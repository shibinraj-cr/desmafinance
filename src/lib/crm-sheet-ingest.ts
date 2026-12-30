// Generic Google-Sheets → CRM lead ingestion, shared by every spreadsheet
// source (Meta lead-ads, Website/SEO form, …). Each source declares its own
// column aliases; the core (dedupe + create + activity) is identical.
//
// Column headers vary wildly between sources ("Name" vs "Full Name" vs the
// Contact-Form-7 tag "your-name"; "Phone" vs "phonetext-354"), so fields are
// resolved by a per-source, case-insensitive alias list rather than fixed
// indexes. Phone often arrives as a number from Sheets — normalizePhone digests it.
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { badRequest, HttpError } from "./http-error";
import { normalizePhone, emailKeyOf, computeDedupeKey, phoneMatchKeys } from "./crm";
import { resolveDefaultStatus } from "./crm-leads";
import { getSheetLeadsDateFloor } from "./app-settings";
import { qualificationFromForm } from "./crm-form-qualification";
import { applySheetRoute, findSheetRoute, getSheetRoutesOrNull, type RouteOutcome, type SheetRoute } from "./crm-sheet-routes";
import {
  applyRotation,
  getSheetRotation,
  isTabExcluded,
  INLINE_ROTATION_BUDGET_MS,
  INLINE_ROTATION_MAX_PICKS,
  META_ROTATION_SOURCE,
  type RotationConfig,
  type RotationOutcome,
} from "./crm-sheet-rotation";
import { linkMetaLeadIds, noteNumericMetaLeadIds, readMetaLeadId } from "./crm-meta-lead-id";
import {
  recordReInquiry,
  resolveReInquiryContext,
  notifySupervisorOfReInquiries,
  type ReInquiryOutcome,
} from "./crm-reinquiry";

const GENERIC_NAME = ["name", "full name", "candidate name", "candidate", "fullname"];
const GENERIC_EMAIL = ["email", "email address", "e-mail", "mail", "email id"];
const GENERIC_PHONE = ["phone", "phone number", "phone no", "mobile", "mobile number", "contact", "contact number", "number", "whatsapp"];
const GENERIC_DATE = ["date", "created", "created time", "created_time", "lead date", "timestamp"];

export type SheetSourceConfig = {
  /** Payload key (what the Apps Script sends as `source`). */
  key: string;
  /** LeadPulseSource.code to stamp on created leads. */
  sourceCode: string;
  /** Human label for the timeline summary. */
  label: string;
  nameKeys: string[];
  emailKeys: string[];
  phoneKeys: string[];
  dateKeys: string[];
};

export const SHEET_SOURCES: Record<string, SheetSourceConfig> = {
  meta: {
    key: "meta",
    sourceCode: "meta",
    label: "Meta",
    nameKeys: GENERIC_NAME,
    emailKeys: GENERIC_EMAIL,
    phoneKeys: GENERIC_PHONE,
    dateKeys: GENERIC_DATE,
  },
  website: {
    key: "website",
    sourceCode: "website",
    label: "Website (SEO)",
    // WordPress / Contact Form 7 field tags first, then generic fallbacks.
    nameKeys: ["your-name", ...GENERIC_NAME],
    emailKeys: ["your-email", ...GENERIC_EMAIL],
    phoneKeys: ["phonetext-354", "your-phone", ...GENERIC_PHONE],
    dateKeys: GENERIC_DATE,
  },
};

export type SheetRow = Record<string, unknown>;

export type MappedLead = {
  candidateName: string;
  email: string | null;
  phone: string | null;
  phoneE164: string | null;
  emailKey: string | null;
  createdAt: Date | null;
  extra: Record<string, string>;
  externalKey: string;
  /** Meta's id for this form entry, or null when the sheet has none usable. */
  metaLeadId: string | null;
};

function cell(row: SheetRow, lowerToActual: Map<string, string>, keys: string[]): string {
  for (const k of keys) {
    const actual = lowerToActual.get(k);
    if (actual !== undefined) {
      const v = row[actual];
      const s = v == null ? "" : String(v).trim();
      if (s) return s;
    }
  }
  return "";
}

/** Parse a sheet date — ISO ("2026-05-27T05:47:32+0000") or human ("October 14, 2025"). */
export function parseSheetDate(raw: string): Date | null {
  if (!raw) return null;
  const t = Date.parse(raw);
  return Number.isNaN(t) ? null : new Date(t);
}

/**
 * Stable idempotency key for a sheet row, namespaced by source + campaign so the
 * same row always hashes the same (re-sends skip), while the same person in a
 * different campaign/source yields a new lead (then flagged duplicate by email/phone).
 */
export function computeExternalKey(parts: {
  source: string;
  campaign: string;
  dateISO: string | null;
  emailKey: string | null;
  phoneE164: string | null;
  name: string;
}): string {
  const basis = [
    parts.source,
    parts.campaign.trim().toLowerCase(),
    parts.dateISO ?? "",
    parts.emailKey ?? "",
    parts.phoneE164 ?? "",
    parts.name.trim().toLowerCase().replace(/\s+/g, " "),
  ].join("|");
  return parts.source + "_" + createHash("sha1").update(basis).digest("hex");
}

/** Map one spreadsheet row to a lead, or null when it has no candidate name. */
export function mapSheetRow(config: SheetSourceConfig, campaign: string, row: SheetRow): MappedLead | null {
  const lowerToActual = new Map<string, string>();
  for (const key of Object.keys(row)) {
    const norm = key.trim().toLowerCase();
    if (norm && !lowerToActual.has(norm)) lowerToActual.set(norm, key);
  }

  const candidateName = cell(row, lowerToActual, config.nameKeys);
  if (!candidateName) return null;

  const email = cell(row, lowerToActual, config.emailKeys) || null;
  const phone = cell(row, lowerToActual, config.phoneKeys) || null;
  const phoneE164 = normalizePhone(phone);
  const emailKey = emailKeyOf(email);
  const dateRaw = cell(row, lowerToActual, config.dateKeys);
  const createdAt = parseSheetDate(dateRaw);

  // Core fields are folded into first-class columns; everything else (the
  // questionnaire answers, message, campaign/adset, the sheet's own status
  // columns, etc.) is kept as context on the lead.
  const coreLower = new Set([...config.nameKeys, ...config.emailKeys, ...config.phoneKeys]);
  const extra: Record<string, string> = { campaign };
  for (const key of Object.keys(row)) {
    const norm = key.trim().toLowerCase();
    if (!norm || coreLower.has(norm)) continue;
    const v = row[key];
    const s = v == null ? "" : String(v).trim();
    if (s) extra[key.trim()] = s;
  }

  const externalKey = computeExternalKey({
    source: config.key,
    campaign,
    dateISO: createdAt ? createdAt.toISOString() : dateRaw || null,
    emailKey,
    phoneE164,
    name: candidateName,
  });

  // Not part of externalKey: adding the column to a sheet must not make old rows look new.
  const metaLeadId = config.key === META_ROTATION_SOURCE ? readMetaLeadId(row).id : null;

  return { candidateName, email, phone, phoneE164, emailKey, createdAt, extra, externalKey, metaLeadId };
}

/**
 * The latest submission we already hold for a lead — its own creation, or the
 * last re-inquiry folded onto it, whichever is later.
 *
 * `createdAt` is the ORIGINAL lead date for a sheet-imported lead (the ingest
 * preserves it) and the import/keying date for every other route, which is
 * exactly what makes it the right watermark: a row dated before it describes
 * something that had already reached us by the time that lead was made.
 */
export function knownThrough(lead: { createdAt: Date; lastInquiryAt: Date | null }): Date {
  const last = lead.lastInquiryAt;
  return last && last.getTime() > lead.createdAt.getTime() ? last : lead.createdAt;
}

/**
 * Drop rows dated strictly before the floor — leads that predate the moment an
 * admin said "start fresh from here".
 *
 * UNDATED rows pass through. A row we cannot date cannot be judged old, and
 * silently discarding a genuinely new lead because its sheet has no timestamp
 * column is the worse failure. The Apps Script cursor still bounds those.
 */
export function filterRowsFromFloor<T extends { createdAt: Date | null }>(rows: T[], floor: Date | null): T[] {
  if (!floor) return rows;
  return rows.filter((r) => !r.createdAt || r.createdAt.getTime() >= floor.getTime());
}

export type IngestResult = {
  received: number;
  inserted: number;
  /** Existing candidates who re-submitted — folded onto their canonical lead. */
  reInquiries: number;
  /** How many of those re-inquiries revived a lost lead to Re-marketing. */
  revived: number;
  skippedAlreadyImported: number;
  /**
   * Rows describing a submission we already hold on the matched lead — the same
   * inquiry reaching us twice by two routes, not a candidate coming back.
   */
  skippedAlreadyKnown: number;
  /** Rows older than the configured "import nothing before this" floor. */
  skippedBeforeFloor: number;
  errorRows: number;
  /** Present when the tab has an auto-assign rule — what the rule did. See crm-sheet-routes.ts. */
  routing?: RouteOutcome;
  /** Present when the round-robin handled the batch — what it did. See crm-sheet-rotation.ts. */
  rotation?: RotationOutcome;
};

/**
 * Ingest a batch of spreadsheet rows for one source + campaign: map → dedupe on
 * email OR phone → create unassigned leads (source-stamped, original date
 * preserved) → write a timeline entry each. Idempotent via Lead.externalKey.
 * When the tab has an auto-assign rule, the leads it touched then go to the
 * rule's consultant (see applySheetRoute). A Meta tab without one goes to the
 * round-robin instead, when that is on (see applyRotation).
 */
export async function ingestSheetLeads(opts: {
  sourceKey: string;
  campaign: string;
  rows: SheetRow[];
  /** Overrides the stored floor; omit to read it from settings. */
  dateFloor?: Date | null;
  /** Overrides the stored tab rules; omit to read them from settings. */
  routes?: SheetRoute[];
  /** Overrides the stored round-robin config (null = none); omit to read it from settings. */
  rotation?: RotationConfig | null;
}): Promise<IngestResult> {
  const config = SHEET_SOURCES[opts.sourceKey];
  if (!config) throw badRequest(`Unknown source "${opts.sourceKey}"`, "unknown_source");

  const received = opts.rows.length;
  const all: MappedLead[] = [];
  let errorRows = 0;
  for (const row of opts.rows) {
    const m = mapSheetRow(config, opts.campaign, row);
    if (!m) errorRows++;
    else all.push(m);
  }

  // Before anything else: an admin may have drawn a line under the backlog. A
  // row older than that line is not imported, deduped, or counted as a
  // re-inquiry — it is simply not ours to take. See SHEET_LEADS_DATE_FLOOR_KEY.
  const floor = opts.dateFloor !== undefined ? opts.dateFloor : await getSheetLeadsDateFloor();
  const mapped = filterRowsFromFloor(all, floor);
  const skippedBeforeFloor = all.length - mapped.length;

  if (mapped.length === 0) {
    return {
      received,
      inserted: 0,
      reInquiries: 0,
      revived: 0,
      skippedAlreadyImported: 0,
      skippedAlreadyKnown: 0,
      skippedBeforeFloor,
      errorRows,
    };
  }

  // Every row's Meta id, whatever became of the row: a repeat enquiry's id is as
  // real as a new lead's. Last, and never throws, so it can't cost us a lead.
  const saveMetaLeadIds = async () => {
    if (config.key !== META_ROTATION_SOURCE) return;
    await linkMetaLeadIds(mapped, opts.campaign);
    await noteNumericMetaLeadIds(opts.rows.filter((row) => readMetaLeadId(row).wasNumber).length, opts.campaign);
  };

  const [defStatus, source, quals] = await Promise.all([
    resolveDefaultStatus(),
    prisma.leadPulseSource.findUnique({ where: { code: config.sourceCode }, select: { id: true } }),
    prisma.crmQualification.findMany({ where: { active: true }, select: { id: true, label: true } }),
  ]);
  if (!defStatus) throw new HttpError(500, "No lead statuses configured — run db:seed-crm", "no_status_configured");

  const externalKeys = mapped.map((m) => m.externalKey);
  const emailKeys = mapped.map((m) => m.emailKey).filter(Boolean) as string[];
  const phones = mapped.map((m) => m.phoneE164).filter(Boolean) as string[];

  // Incoming sheet rows only carry a primary number, but it must still match an
  // existing lead's ALTERNATE number — so we look the incoming phones up against
  // both phone fields, and register both of each existing lead's numbers.
  const dupWhere: Prisma.LeadWhereInput[] = [];
  if (emailKeys.length) dupWhere.push({ emailKey: { in: emailKeys } });
  if (phones.length) {
    dupWhere.push({ phoneE164: { in: phones } });
    dupWhere.push({ altPhoneE164: { in: phones } });
  }

  const [existingExt, existingDup] = await Promise.all([
    prisma.lead.findMany({ where: { externalKey: { in: externalKeys } }, select: { externalKey: true } }),
    dupWhere.length
      ? prisma.lead.findMany({
          where: { OR: dupWhere },
          select: { id: true, emailKey: true, phoneE164: true, altPhoneE164: true, createdAt: true, lastInquiryAt: true },
          orderBy: { createdAt: "asc" },
        })
      : Promise.resolve(
          [] as {
            id: string;
            emailKey: string | null;
            phoneE164: string | null;
            altPhoneE164: string | null;
            createdAt: Date;
            lastInquiryAt: Date | null;
          }[],
        ),
  ]);
  const alreadyImported = new Set(existingExt.map((e) => e.externalKey).filter(Boolean) as string[]);
  // Oldest existing lead per key = the canonical lead a re-inquiry folds onto.
  const existingByEmail = new Map<string, string>();
  const existingByPhone = new Map<string, string>();
  // Latest submission we already hold for each existing lead. See `knownThrough`.
  const knownThroughByLead = new Map<string, Date>();
  for (const e of existingDup) {
    if (e.emailKey && !existingByEmail.has(e.emailKey)) existingByEmail.set(e.emailKey, e.id);
    for (const ph of phoneMatchKeys(e.phoneE164, e.altPhoneE164)) {
      if (!existingByPhone.has(ph)) existingByPhone.set(ph, e.id);
    }
    knownThroughByLead.set(e.id, knownThrough(e));
  }

  const seenExternal = new Set<string>();
  const seenEmail = new Set<string>();
  const seenPhone = new Set<string>();
  let skippedAlreadyImported = 0;
  let skippedAlreadyKnown = 0;
  const toCreate: Prisma.LeadCreateManyInput[] = [];
  const reInquiriesExisting: { leadId: string; occurredAt: Date | null }[] = [];
  const reInquiriesWithinBatch: { emailKey: string | null; phoneE164: string | null; occurredAt: Date | null }[] = [];

  for (const m of mapped) {
    if (alreadyImported.has(m.externalKey) || seenExternal.has(m.externalKey)) {
      skippedAlreadyImported++;
      continue;
    }
    seenExternal.add(m.externalKey);

    // Existing candidate → re-inquiry on their canonical lead (no new row) —
    // but only when the row is NEWS. A submission dated no later than what we
    // already hold for that lead is the same inquiry arriving by a second route
    // (the Meta reconcile tool imported it, someone keyed it in by hand, the
    // same person sits in two campaign tabs), and folding it would manufacture
    // a re-inquiry — high-priority task, supervisor oversight task, digest
    // email, and a revive out of a lost stage — for a candidate who never came
    // back. Undated rows keep the old behaviour: with nothing to compare, the
    // fold is still the safer read.
    const existingId =
      (m.emailKey && existingByEmail.get(m.emailKey)) || (m.phoneE164 && existingByPhone.get(m.phoneE164)) || null;
    if (existingId) {
      const seen = knownThroughByLead.get(existingId);
      if (m.createdAt && seen && m.createdAt.getTime() <= seen.getTime()) {
        skippedAlreadyKnown++;
        continue;
      }
      reInquiriesExisting.push({ leadId: existingId, occurredAt: m.createdAt });
      continue;
    }
    // Same person twice in this payload → re-inquiry on the row we're creating.
    const withinBatchDup = (!!m.emailKey && seenEmail.has(m.emailKey)) || (!!m.phoneE164 && seenPhone.has(m.phoneE164));
    if (withinBatchDup) {
      reInquiriesWithinBatch.push({ emailKey: m.emailKey, phoneE164: m.phoneE164, occurredAt: m.createdAt });
      continue;
    }
    if (m.emailKey) seenEmail.add(m.emailKey);
    if (m.phoneE164) seenPhone.add(m.phoneE164);

    toCreate.push({
      candidateName: m.candidateName,
      email: m.email,
      phone: m.phone,
      phoneE164: m.phoneE164,
      emailKey: m.emailKey,
      dedupeKey: computeDedupeKey(m.email, m.phoneE164),
      externalKey: m.externalKey,
      sourceId: source?.id ?? null,
      statusId: defStatus.id,
      campaign: opts.campaign,
      // The form's "What is your qualification?" answer, so the BDE doesn't re-ask.
      qualificationId: qualificationFromForm(m.extra, quals)?.id ?? null,
      extra: m.extra,
      ...(m.createdAt ? { createdAt: m.createdAt, lastActivityAt: m.createdAt } : {}),
    });
  }

  const reInquiryTotal = reInquiriesExisting.length + reInquiriesWithinBatch.length;
  if (toCreate.length === 0 && reInquiryTotal === 0) {
    await saveMetaLeadIds();
    return {
      received,
      inserted: 0,
      reInquiries: 0,
      revived: 0,
      skippedAlreadyImported,
      skippedAlreadyKnown,
      skippedBeforeFloor,
      errorRows,
    };
  }

  let inserted = 0;
  const createdIds: string[] = [];
  const createdByEmail = new Map<string, string>();
  const createdByPhone = new Map<string, string>();
  // The row's own date (the ingest stamps it as createdAt), for the round-robin's backlog check.
  const createdAtById = new Map<string, Date | null>();
  if (toCreate.length > 0) {
    const batch = await prisma.leadImportBatch.create({
      data: {
        fileName: `${config.label}: ${opts.campaign}`,
        totalRows: received,
        duplicateRows: reInquiryTotal + skippedAlreadyKnown + skippedBeforeFloor,
        errorRows,
        status: "completed",
      },
    });

    const CHUNK = 500;
    for (let i = 0; i < toCreate.length; i += CHUNK) {
      const res = await prisma.lead.createMany({
        data: toCreate.slice(i, i + CHUNK).map((d) => ({ ...d, importBatchId: batch.id })),
        skipDuplicates: true, // race-safe against the unique externalKey
      });
      inserted += res.count;
    }

    const created = await prisma.lead.findMany({
      where: { importBatchId: batch.id },
      select: { id: true, emailKey: true, phoneE164: true, createdAt: true },
      // Oldest enquiry first: the round-robin hands these out in this order.
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    if (created.length) {
      await prisma.leadActivity.createMany({
        data: created.map((l) => ({ leadId: l.id, type: "LEAD_IMPORTED", summary: `Imported from ${config.label} — ${opts.campaign}` })),
      });
    }
    for (const l of created) {
      createdIds.push(l.id);
      createdAtById.set(l.id, l.createdAt ?? null);
      if (l.emailKey && !createdByEmail.has(l.emailKey)) createdByEmail.set(l.emailKey, l.id);
      if (l.phoneE164 && !createdByPhone.has(l.phoneE164)) createdByPhone.set(l.phoneE164, l.id);
    }
    await prisma.leadImportBatch.update({ where: { id: batch.id }, data: { insertedRows: inserted } });
  }

  // Who hands this batch out: the tab's own rule, else (Meta only) the
  // round-robin. Rules are read once, tri-state — null means they couldn't be
  // read, and then the round-robin sits the batch out rather than risk handing
  // a specialist tab's leads to the general consultants. The rule lookup itself
  // treats null as "no rules", exactly as before.
  const routes = opts.routes !== undefined ? opts.routes : await getSheetRoutesOrNull();
  const route = findSheetRoute(routes ?? [], config.key, opts.campaign);
  let rotation: RotationOutcome | undefined;
  if (!route && routes !== null && config.key === META_ROTATION_SOURCE) {
    const rot = opts.rotation !== undefined ? opts.rotation : await getSheetRotation(config.key).catch(() => null);
    if (rot?.enabled && !isTabExcluded(rot, opts.campaign)) {
      // BEFORE the re-enquiries are folded, so the fold sees the new owner: the
      // high-priority re-enquiry task goes to the consultant just given the
      // lead, the bell reads "Your lead enquired again", and the supervisor's
      // digest doesn't call it unassigned. Within-batch repeats fold onto a
      // lead created (and so already placed) above. Never throws.
      rotation = await applyRotation({
        source: config.key,
        tabLabel: opts.campaign,
        config: rot,
        targets: [
          ...createdIds.map((leadId) => ({ leadId, occurredAt: createdAtById.get(leadId) ?? null, kind: "new" as const })),
          ...reInquiriesExisting.map((r) => ({ leadId: r.leadId, occurredAt: r.occurredAt, kind: "reinquiry" as const })),
        ],
        now: new Date(),
        budgetMs: INLINE_ROTATION_BUDGET_MS,
        maxPicks: INLINE_ROTATION_MAX_PICKS,
      });
    }
  }

  // Fold the re-inquiries onto their canonical leads.
  const outcomes: ReInquiryOutcome[] = [];
  if (reInquiryTotal > 0) {
    const ctx = await resolveReInquiryContext();
    for (const r of reInquiriesExisting) {
      const o = await recordReInquiry({ leadId: r.leadId, source: config.label, campaign: opts.campaign, occurredAt: r.occurredAt }, ctx);
      if (o) outcomes.push(o);
    }
    for (const r of reInquiriesWithinBatch) {
      const leadId = (r.emailKey && createdByEmail.get(r.emailKey)) || (r.phoneE164 && createdByPhone.get(r.phoneE164)) || null;
      if (!leadId) continue;
      const o = await recordReInquiry({ leadId, source: config.label, campaign: opts.campaign, occurredAt: r.occurredAt }, ctx);
      if (o) outcomes.push(o);
    }
    await notifySupervisorOfReInquiries(outcomes, ctx, process.env.NEXTAUTH_URL);
  }

  // The tab's auto-assign rule, if it has one: new leads, and the existing leads
  // candidates re-enquired on, go to the rule's consultant as decideRoute says.
  // Each existing lead carries the stage it was in BEFORE this batch — its first
  // re-enquiry outcome, since a later row for the same lead sees the revived
  // stage. applySheetRoute never throws — a throw here would fail the batch and
  // stall the tab.
  let routing: RouteOutcome | undefined;
  if (route) {
    const stageBefore = new Map<string, string>();
    for (const o of outcomes) if (!stageBefore.has(o.leadId)) stageBefore.set(o.leadId, o.fromStatusCode);
    routing = await applySheetRoute(
      route,
      [
        ...createdIds.map((leadId) => ({ leadId, fromStatusCode: null })),
        ...reInquiriesExisting.map((r) => ({ leadId: r.leadId, fromStatusCode: stageBefore.get(r.leadId) ?? null })),
      ],
      opts.campaign,
      config.label,
    );
  }

  await saveMetaLeadIds();

  return {
    received,
    inserted,
    reInquiries: reInquiryTotal,
    revived: outcomes.filter((o) => o.revived).length,
    skippedAlreadyImported,
    skippedAlreadyKnown,
    skippedBeforeFloor,
    errorRows,
    ...(routing ? { routing } : {}),
    ...(rotation ? { rotation } : {}),
  };
}
