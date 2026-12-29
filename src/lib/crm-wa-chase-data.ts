/**
 * WhatsApp details auto-ask — the database side. Rules: ./crm-wa-chase.ts.
 *
 *   startDetailsChase       called by the WhatsApp mirror when a message from a
 *                           new number has just created a lead: read what the
 *                           message already says, then ask for the rest.
 *   handleDetailsChaseReply called by the mirror for every later message on
 *                           that thread: the first reply ends the reminders,
 *                           every one fills the lead's blanks (or suggests).
 *   runDetailsChaseSweep    every 5 minutes (/api/cron/wa-details-chase): the
 *                           answer to a reply once she has gone quiet, the
 *                           follow-ups that are due, chases a person took over,
 *                           and leads nobody answered.
 *
 * Nothing is sent unless the mode is `live` (re-read right before each send, so
 * switching it off stops everything at once) and the provider is the Cloud API.
 * Every send is claimed in the database BEFORE it goes, and a failed send is
 * never retried: a candidate missing one reminder beats one getting it twice.
 * Every write to the lead is conditional on the field still holding what was
 * read, so a counsellor's edit landing in between is never overwritten.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { logger } from "./logger";
import { getSetting, setSetting } from "./app-settings";
import { recordLeadActivity } from "./crm-activity";
import { computeDedupeKey, emailKeyOf } from "./crm";
import {
  CHASE_FIELDS,
  CHASE_FIELD_LABELS,
  WA_CHASE_ANSWER_STALE_MINUTES,
  WA_CHASE_BREAKER_FAILURES,
  WA_CHASE_BREAKER_NOTE_KEY,
  WA_CHASE_BURST_MAX,
  WA_CHASE_BURST_MINUTES,
  WA_CHASE_FAIL_STREAK_KEY,
  WA_CHASE_MODE_KEY,
  WA_CHASE_SETTING_KEYS,
  WA_CHASE_SETTLE_MINUTES,
  WA_CHASE_STOP_REASONS,
  WA_CHASE_STUCK_MINUTES,
  callCountsAsContact,
  decideAnswer,
  decideSweep,
  describeChaseFields,
  followUpTemplateParams,
  greetingName,
  holdsExactly,
  inFillWindow,
  inPilot,
  isCallRequest,
  basicChaseFields,
  hasChaseBasics,
  isExampleEcho,
  isMediaMessage,
  isNotInterestedReply,
  isPlaceholderName,
  isReplyToAsk,
  isUnverifiedFill,
  leadFieldKey,
  missingChaseFields,
  nextActionAfterSend,
  openingAsk,
  openingMessage,
  OPENING_FIELDS,
  parseFieldRecords,
  parseWaChaseConfig,
  parseWaChaseMode,
  purposeForCategory,
  recordFieldKey,
  renderChaseText,
  roundYears,
  stageChangedSince,
  suggestionMatches,
  templateSendProblem,
  type ChaseAnswer,
  type ChaseField,
  type ChaseFieldRecord,
  type ChaseFieldRecords,
  type WaChaseConfig,
  type WaChaseStopReason,
} from "./crm-wa-chase";
import { extractWaDetails, type QualOption, type WaDetailsExtract } from "./ig/extract";
import { isOptOutMessage, type WaInboundMessage } from "./wa/inbound";
import { getWaProvider } from "./wa/registry";
import { sendWaMessage } from "./wa/send";
import { checkAutomatedSend, logAutomatedSend } from "./wa/send-policy";
import { getCloudConfig, renderTemplatePreview } from "./wa/cloud-provider";
import { patchChaseRecords, setLeadExtraIfAbsent, type ChasePatch } from "./crm-wa-chase-store";

/** Sends per sweep. A 5-minute cadence makes this ~480/hour, far above real volume. */
const SEND_BATCH = 40;
/** Due chases read per sweep — more than SEND_BATCH, since deferred rows are read and passed over. */
const SCAN_BATCH = 300;
/** Calls on the lead after the chase began mean a person has it (incoming calls nobody answered excepted). */
const CALL_ACTIVITY_TYPES = ["CALL_LOGGED", "VOXBAY_CALL"];
/** Where a stated age is kept on the lead (Lead.extra), as she said it. */
const STATED_AGE_KEY = "Age (stated)";

export async function getWaChaseConfig(): Promise<WaChaseConfig> {
  const values = await Promise.all(WA_CHASE_SETTING_KEYS.map((k) => getSetting(k).catch(() => null)));
  return parseWaChaseConfig(Object.fromEntries(WA_CHASE_SETTING_KEYS.map((k, i) => [k, values[i]])));
}

/**
 * Still live? Read fresh before every send: a sweep can run for minutes, and
 * an admin switching the auto-ask off after a misfire means nothing more goes.
 */
async function isLiveNow(): Promise<boolean> {
  return parseWaChaseMode(await getSetting(WA_CHASE_MODE_KEY).catch(() => null)) === "live";
}

/** The public privacy-policy page, for the {privacy_link} merge field. */
export function privacyLink(): string {
  const base = (process.env.APP_BASE_URL || "https://desgro.in").replace(/\/$/, "");
  return `${base}/privacy-policy`;
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: string }).code === "P2002";
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function activeQualifications(): Promise<QualOption[]> {
  return prisma.crmQualification.findMany({
    where: { active: true },
    orderBy: [{ displayOrder: "asc" }, { label: "asc" }],
    select: { id: true, label: true },
  });
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "1998-03-12" → "12 Mar 1998". */
export function formatDay(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return m >= 1 && m <= 12 ? `${d} ${MONTHS[m - 1]} ${y}` : iso;
}

const LEAD_DETAIL_SELECT = {
  id: true,
  candidateName: true,
  email: true,
  phone: true,
  phoneE164: true,
  altPhoneE164: true,
  qualificationId: true,
  dob: true,
  experienceYears: true,
  experienceText: true,
  extra: true,
  assignedToId: true,
  statusId: true,
  stageEnteredAt: true,
  whatsappUndeliverableAt: true,
} satisfies Prisma.LeadSelect;

type LeadDetails = Prisma.LeadGetPayload<{ select: typeof LEAD_DETAIL_SELECT }>;

async function loadLead(leadId: string): Promise<LeadDetails | null> {
  return prisma.lead.findUnique({ where: { id: leadId }, select: LEAD_DETAIL_SELECT });
}

// ── Reading her messages ────────────────────────────────────────────────────

type Burst = {
  /** Her messages joined, oldest first — details typed over several messages read as one answer. */
  text: string;
  /** Her newest message alone, for corrections ("sorry, DOB is 13/03"). */
  newest: string | null;
  newestId: string | null;
  /** A voice note, photo or file was among them. */
  media: boolean;
  count: number;
};

/**
 * Her messages since `since` (our last message), at most WA_CHASE_BURST_MAX
 * and none older than WA_CHASE_BURST_MINUTES. A message that only repeats our
 * example line is left out.
 */
async function readBurst(conversationId: string, since: Date | null, now: Date, exampleFields: readonly ChaseField[]): Promise<Burst> {
  const floor = new Date(now.getTime() - WA_CHASE_BURST_MINUTES * 60_000);
  const from = since && since > floor ? since : floor;
  const rows = await prisma.waMessage.findMany({
    where: { conversationId, direction: "in", occurredAt: { gt: from } },
    orderBy: { occurredAt: "desc" },
    take: WA_CHASE_BURST_MAX,
    select: { id: true, body: true, type: true },
  });
  rows.reverse();
  const texts = rows.map((r) => r.body?.trim() ?? "").filter((t) => t && !isExampleEcho(t, exampleFields));
  const newestRow = rows[rows.length - 1];
  const newest = newestRow?.body?.trim() || null;
  return {
    text: texts.join("\n"),
    newest: newest && !isExampleEcho(newest, exampleFields) ? newest : null,
    newestId: newestRow?.id ?? null,
    media: rows.some((r) => isMediaMessage(r.type)),
    count: rows.length,
  };
}

/**
 * The fields our last ask listed, in order, so a numbered reply's bare values
 * map by position. Close enough by design: it is a fallback for a bare "2"
 * on line 3, never the main way a value is read.
 */
function askedOrder(cfg: WaChaseConfig, chase: { missingAskedAt: Date | null } | null, lead: LeadDetails): ChaseField[] {
  if (chase?.missingAskedAt) return missingChaseFields(lead, { asked: cfg.fields });
  return openingAsk(cfg.fields);
}

/** What the extractor found, as one record per field. */
function readingsFrom(ex: WaDetailsExtract, quals: QualOption[], at: Date, messageId: string | null): ChaseFieldRecords {
  const base = { at: at.toISOString(), messageId };
  const out: ChaseFieldRecords = {};
  const name = ex.typedName?.trim();
  if (name) out.name = { ...base, value: name, display: name };
  if (ex.email) out.email = { ...base, value: ex.email, display: ex.email };
  if (ex.qualificationId) {
    const q = quals.find((o) => o.id === ex.qualificationId);
    if (q) out.qualification = { ...base, value: q.id, display: q.label };
  }
  if (ex.dob && !ex.under18) out.dob = { ...base, value: ex.dob.date, text: ex.dob.raw, display: formatDay(ex.dob.date) };
  if (ex.experience && (ex.experience.years != null || ex.experience.text.trim())) {
    // At the precision the lead stores, so what was read and what was saved compare equal.
    const years = ex.experience.years == null ? null : roundYears(ex.experience.years);
    const text = ex.experience.text.trim().slice(0, 120) || null;
    out.experience = {
      ...base,
      value: years,
      text,
      display: text || (years === 0 ? "Fresher" : `${years} yr${years === 1 ? "" : "s"}`),
    };
  }
  return out;
}

// ── Writing what she gave ───────────────────────────────────────────────────

type ApplyResult = {
  lead: LeadDetails;
  /** Fields written onto the lead (CHASE_FIELDS), plus "alternate phone" / "age". */
  filled: string[];
  /** Fields offered to a counsellor instead. */
  suggested: ChaseField[];
  /** Written over a value the chase itself had written, on her correction. */
  corrected: ChaseField[];
  under18: boolean;
  /** The chase ended inside (a minor, a duplicate with an owner). */
  stopped: WaChaseStopReason | null;
};

/**
 * Write one field, conditional on it still holding `expect` (the blank or the
 * value the chase wrote earlier). False when someone changed it in between.
 */
async function writeField(lead: LeadDetails, field: ChaseField, rec: ChaseFieldRecord, expectBlank: boolean): Promise<boolean> {
  const id = lead.id;
  switch (field) {
    case "name": {
      const r = await prisma.lead.updateMany({
        where: { id, candidateName: lead.candidateName },
        data: { candidateName: String(rec.value) },
      });
      return r.count > 0;
    }
    case "email": {
      const email = String(rec.value);
      const r = await prisma.lead.updateMany({
        where: expectBlank ? { id, OR: [{ email: null }, { email: "" }] } : { id, email: lead.email },
        data: { email, emailKey: emailKeyOf(email), dedupeKey: computeDedupeKey(email, lead.phoneE164) },
      });
      return r.count > 0;
    }
    case "qualification": {
      const r = await prisma.lead.updateMany({
        where: { id, qualificationId: expectBlank ? null : lead.qualificationId },
        data: { qualificationId: String(rec.value), qualificationOther: null },
      });
      return r.count > 0;
    }
    case "dob": {
      const r = await prisma.lead.updateMany({
        where: { id, dob: expectBlank ? null : lead.dob },
        data: { dob: new Date(`${String(rec.value)}T00:00:00.000Z`) },
      });
      return r.count > 0;
    }
    case "experience": {
      const years = rec.value == null ? null : Number(rec.value);
      const r = await prisma.lead.updateMany({
        where: expectBlank
          ? { id, experienceYears: null, experienceText: null }
          : { id, experienceYears: lead.experienceYears, experienceText: lead.experienceText },
        data: { experienceYears: years, experienceText: rec.text ?? null },
      });
      return r.count > 0;
    }
  }
}

function applyToLeadCopy(lead: LeadDetails, field: ChaseField, rec: ChaseFieldRecord): LeadDetails {
  switch (field) {
    case "name":
      return { ...lead, candidateName: String(rec.value) };
    case "email":
      return { ...lead, email: String(rec.value) };
    case "qualification":
      return { ...lead, qualificationId: String(rec.value) };
    case "dob":
      return { ...lead, dob: new Date(`${String(rec.value)}T00:00:00.000Z`) };
    case "experience":
      return {
        ...lead,
        experienceYears: (rec.value == null ? null : rec.value) as unknown as LeadDetails["experienceYears"],
        experienceText: rec.text ?? null,
      };
  }
}

function sameRecord(field: ChaseField, a: ChaseFieldRecord | undefined, b: ChaseFieldRecord): boolean {
  return !!a && recordFieldKey(field, a) === recordFieldKey(field, b);
}

/** Fields she gave that were not written: pending suggestions, or an age instead of a date of birth. */
export function answeredFields(chase: { suggestions: unknown; filledFields: string[] }): ChaseField[] {
  const sugg = parseFieldRecords(chase.suggestions);
  const out = CHASE_FIELDS.filter((f) => sugg[f] && !sugg[f]!.dismissedAt && !sugg[f]!.usedAt);
  if (chase.filledFields.includes("age") && !out.includes("dob")) out.push("dob");
  return out;
}

type ChaseRow = {
  id: string;
  leadId: string;
  conversationId: string;
  status: string;
  provenance: Prisma.JsonValue;
  suggestions: Prisma.JsonValue;
  filledFields: string[];
};

/**
 * Copy what she wrote onto the lead. A blank field is filled when settings say
 * that field fills automatically; otherwise — and whenever the lead already
 * holds something different — it becomes a suggestion a counsellor accepts or
 * dismisses. A marked correction replaces only a value the chase wrote and
 * nobody has touched since. `write: false` (shadow) records suggestions only.
 */
async function applyReadings(input: {
  chase: ChaseRow;
  lead: LeadDetails;
  ex: WaDetailsExtract;
  /** Her newest message alone, read separately: only it can carry a correction. */
  newestEx: WaDetailsExtract | null;
  quals: QualOption[];
  cfg: WaChaseConfig;
  write: boolean;
  now: Date;
  messageId: string | null;
}): Promise<ApplyResult> {
  const { chase, cfg, now } = input;
  let lead = input.lead;
  const provenance = parseFieldRecords(chase.provenance);
  const suggestions = parseFieldRecords(chase.suggestions);
  const readings = readingsFrom(input.ex, input.quals, now, input.messageId);
  const newest = input.newestEx?.correction ? readingsFrom(input.newestEx, input.quals, now, input.messageId) : {};
  const filled: string[] = [];
  const suggested: ChaseField[] = [];
  const corrected: ChaseField[] = [];
  const filledValues: string[] = [];
  // Only what changed goes back, merged per field in the database: another of
  // her messages may be handled at this same moment.
  const patch = { provenance: {} as ChaseFieldRecords, suggestions: {} as ChaseFieldRecords, dropSuggestions: [] as ChaseField[], addFilled: [] as string[] };
  let stopped: WaChaseStopReason | null = null;

  for (const field of CHASE_FIELDS) {
    if (!cfg.fields.includes(field)) continue;
    // A correction in her newest message outranks the burst's first reading.
    const rec = newest[field] ?? readings[field];
    if (!rec) continue;
    const want = recordFieldKey(field, rec);
    if (!want) continue;

    if (!input.write) {
      // Shadow keeps every reading — one that matches what the lead already
      // holds too, or the accuracy figures would count only the misses.
      if (!sameRecord(field, suggestions[field], rec)) {
        suggestions[field] = patch.suggestions[field] = rec;
        suggested.push(field);
      }
      continue;
    }

    const have = leadFieldKey(field, lead);
    if (have === want) continue;

    if (have == null && cfg.autoFill.includes(field)) {
      if (await writeField(lead, field, rec, true)) {
        lead = applyToLeadCopy(lead, field, rec);
        provenance[field] = patch.provenance[field] = rec;
        if (suggestions[field]) {
          delete suggestions[field];
          patch.dropSuggestions.push(field);
        }
        filled.push(field);
        filledValues.push(field === "dob" ? "date of birth (added)" : `${describeChaseFields([field])} "${rec.display}"`);
      }
      continue;
    }

    // Her correction replaces only a value the chase wrote that nobody has
    // confirmed or touched since — exactly, not merely the same in meaning.
    const mine = provenance[field];
    if (have != null && newest[field] && mine && !mine.confirmedAt && holdsExactly(field, mine, lead)) {
      if (await writeField(lead, field, rec, false)) {
        lead = applyToLeadCopy(lead, field, rec);
        provenance[field] = patch.provenance[field] = rec;
        corrected.push(field);
      }
      continue;
    }

    // Different from what the lead holds, or a suggestion-only field: offer it.
    // Never the same value twice, and never one a counsellor dismissed.
    const prev = suggestions[field];
    if (prev && recordFieldKey(field, prev) === want) continue;
    suggestions[field] = patch.suggestions[field] = rec;
    suggested.push(field);
  }

  // A second number she typed goes in the alternate phone, if empty. Always
  // automatic: it is a number to try, and nothing on the lead is replaced.
  if (input.write && input.ex.phoneE164 && input.ex.phoneE164 !== lead.phoneE164 && !lead.altPhoneE164) {
    const r = await prisma.lead.updateMany({
      where: { id: lead.id, altPhoneE164: null, OR: [{ altPhone: null }, { altPhone: "" }] },
      data: { altPhone: input.ex.phone ?? input.ex.phoneE164, altPhoneE164: input.ex.phoneE164 },
    });
    if (r.count > 0) {
      lead = { ...lead, altPhoneE164: input.ex.phoneE164 };
      filled.push("alternate phone");
    }
  }

  // An age instead of a date of birth: kept as she said it, never turned into
  // a made-up date (the Age column would show it as fact). Counts as answered.
  const age = input.ex.statedAge;
  if (age && !input.ex.under18 && cfg.fields.includes("dob") && !lead.dob && !chase.filledFields.includes("age")) {
    if (input.write) {
      const value = `${age.years} (WhatsApp, ${formatDay(now.toISOString().slice(0, 10))})`;
      if (await setLeadExtraIfAbsent(lead.id, STATED_AGE_KEY, value)) {
        const extra = lead.extra && typeof lead.extra === "object" && !Array.isArray(lead.extra) ? (lead.extra as Record<string, string>) : {};
        lead = { ...lead, extra: { ...extra, [STATED_AGE_KEY]: value } };
        filledValues.push(`age ${age.years} (as stated)`);
      }
    }
    filled.push("age");
  }

  const under18 = input.ex.under18;
  patch.addFilled = [...filled, ...(under18 ? ["under_18"] : [])];
  await patchChaseRecords(chase.id, patch);
  chase.provenance = provenance as Prisma.JsonValue;
  chase.suggestions = suggestions as Prisma.JsonValue;
  chase.filledFields = Array.from(new Set([...chase.filledFields, ...filled]));

  // A possible minor ends a real chase whatever the mode — a live chase while
  // the mode is shadow included, or switching back to live would message her.
  if (under18 && (chase.status === "running" || chase.status === "replied")) {
    stopped = "under_18";
    await stopChase(chase.id, lead.id, "under_18", ["running", "replied"]);
    await notifyLeadOwner(lead, {
      kind: "wa_details_minor",
      title: "Candidate may be under 18",
      body: `${leadLabel(lead)} gave an age or date of birth under 18 on WhatsApp. It was not stored, and the automatic messages stopped. Speak to a parent or guardian before going further.`,
    });
  }

  if (!input.write) return { lead, filled, suggested, corrected, under18, stopped };

  if (filledValues.length || filled.includes("alternate phone")) {
    const parts = [...filledValues, ...(filled.includes("alternate phone") ? ["alternate phone"] : [])];
    await recordLeadActivity({
      leadId: lead.id,
      type: "FIELD_UPDATED",
      summary: `Filled from the candidate's WhatsApp reply (unverified): ${parts.join(", ")}`,
      metadata: { channel: "whatsapp", fields: filled, via: "wa_details_ask" },
      bumpLastActivity: false,
    });
  }
  if (corrected.length) {
    await recordLeadActivity({
      leadId: lead.id,
      type: "FIELD_UPDATED",
      summary: `The candidate corrected on WhatsApp: ${describeChaseFields(corrected)}`,
      metadata: { channel: "whatsapp", fields: corrected, via: "wa_details_ask", correction: true },
      bumpLastActivity: false,
    });
  }
  if (suggested.length) {
    await recordLeadActivity({
      leadId: lead.id,
      type: "WA_DETAILS_FLAG",
      summary: `WhatsApp reply has details to check — accept or dismiss them on the lead: ${suggested
        .map((f) => (f === "dob" ? "date of birth" : `${describeChaseFields([f])} "${suggestions[f]!.display}"`))
        .join(", ")}`,
      metadata: { channel: "whatsapp", fields: suggested, via: "wa_details_ask", suggestion: true },
      bumpLastActivity: false,
    });
  }

  // Flag, never merge: a shared email may be a duplicate lead, or a family
  // address. When the other lead already has an owner, the robot steps back
  // (an existing candidate is never interviewed twice) and tells that owner.
  if (filled.includes("email") && lead.email && !stopped) {
    const other = await prisma.lead
      .findFirst({
        where: { emailKey: emailKeyOf(lead.email), id: { not: lead.id } },
        select: { id: true, candidateName: true, assignedToId: true },
      })
      .catch(() => null);
    if (other) {
      await recordLeadActivity({
        leadId: lead.id,
        type: "WA_DETAILS_FLAG",
        summary: `Possible duplicate: the email ${lead.email} is also on the lead "${other.candidateName}"`,
        metadata: { possibleDuplicateOf: other.id, email: lead.email },
        bumpLastActivity: false,
      });
      if (other.assignedToId && other.assignedToId !== lead.assignedToId) {
        stopped = "duplicate_lead";
        await stopChase(chase.id, lead.id, "duplicate_lead", ["running", "replied"]);
        const { bellRecipients } = await import("./crm-notify");
        const { userIds, note } = await bellRecipients(other.assignedToId);
        await notifyUsers(userIds, {
          kind: "wa_details_duplicate",
          title: `${note ? "A" : "Your"} candidate wrote from a new WhatsApp number`,
          body: `A new WhatsApp lead gave the email ${lead.email}, which is on ${note ? "the" : "your"} lead "${other.candidateName}". Check whether it is the same person.${note}`,
          leadId: lead.id,
        });
      }
    }
  }

  return { lead, filled, suggested, corrected, under18, stopped };
}

// ── Messages and notifications ──────────────────────────────────────────────

function leadLabel(lead: { candidateName: string; phoneE164: string | null }): string {
  return isPlaceholderName(lead.candidateName, lead.phoneE164) ? "A new WhatsApp lead" : lead.candidateName;
}

async function notifyUsers(
  userIds: string[],
  n: { kind: string; title: string; body: string; leadId: string },
): Promise<void> {
  const ids = Array.from(new Set(userIds.filter(Boolean)));
  if (!ids.length) return;
  await prisma.crmNotification
    .createMany({
      data: ids.map((userId) => ({ userId, kind: n.kind, title: n.title, body: n.body, linkUrl: `/crm/leads/${n.leadId}`, leadId: n.leadId })),
    })
    .catch((e) => logger.warn("wa_chase_notify_failed", { leadId: n.leadId, message: errorText(e) }));
}

/** The lead's owner — or, for a lead nobody owns yet or whose owner is inactive, whoever assigns leads. */
async function notifyLeadOwner(
  lead: { id: string; assignedToId: string | null },
  n: { kind: string; title: string; body: string },
): Promise<void> {
  const { bellRecipients, marketingAdminUserIds } = await import("./crm-notify");
  const { userIds, note } = lead.assignedToId
    ? await bellRecipients(lead.assignedToId)
    : { userIds: await marketingAdminUserIds().catch(() => []), note: "" };
  await notifyUsers(userIds, { ...n, body: n.body + note, leadId: lead.id });
}

/** Has anyone on the team written in this thread since the chase began? */
async function teamRepliedSince(conversationId: string, since: Date): Promise<boolean> {
  const n = await prisma.waMessage.count({
    where: { conversationId, direction: "out", sentById: { not: null }, createdAt: { gte: since } },
  });
  return n > 0;
}

/** A call a person made or answered since `since` (her own unanswered call does not count). */
async function calledSince(leadId: string, since: Date): Promise<boolean> {
  const rows = await prisma.leadActivity.findMany({
    where: { leadId, type: { in: CALL_ACTIVITY_TYPES }, occurredAt: { gte: since } },
    select: { type: true, metadata: true },
    take: 20,
  });
  return rows.some((r) => callCountsAsContact(r.type, r.metadata));
}

/**
 * Send a free-text message for the chase. The thread stays in Needs reply: an
 * automatic answer to what she wrote is not a person answering her. Returns
 * the moment Meta accepted it — the chase's clock, so a double-text sent while
 * ours was on its way is not taken for a reply.
 */
async function sendText(conversationId: string, body: string): Promise<{ ok: true; at: Date } | { ok: false; detail: string }> {
  const sent = await sendWaMessage({ conversationId, sentById: null, body, recordActivity: false, keepAwaitingReply: true });
  return sent.ok ? { ok: true, at: new Date() } : { ok: false, detail: sent.detail || "WhatsApp did not accept the message." };
}

async function stopChase(chaseId: string, leadId: string, reason: WaChaseStopReason, from: string[] = ["running"]): Promise<boolean> {
  const done = await prisma.waDetailsChase.updateMany({
    where: { id: chaseId, status: { in: from } },
    data: { status: "stopped", stopReason: reason, nextActionAt: null, answerDueAt: null },
  });
  if (done.count > 0) await recordEnded(leadId, chaseId, reason);
  return done.count > 0;
}

async function recordEnded(leadId: string, chaseId: string, reason: WaChaseStopReason): Promise<void> {
  await recordLeadActivity({
    leadId,
    type: "WA_DETAILS_ASK_ENDED",
    summary: `Automatic WhatsApp messages stopped: ${WA_CHASE_STOP_REASONS[reason]}`,
    metadata: { channel: "whatsapp", chaseId, outcome: "stopped", reason },
  });
}

/** Once every asked detail is in, tell the owner it is time to call — once. */
async function notifyIfComplete(chaseId: string, lead: LeadDetails, cfg: WaChaseConfig, chase: { suggestions: unknown; filledFields: string[] }, now: Date): Promise<void> {
  if (missingChaseFields(lead, { asked: cfg.fields, answered: answeredFields(chase) }).length) return;
  const claim = await prisma.waDetailsChase.updateMany({ where: { id: chaseId, detailsNotifiedAt: null }, data: { detailsNotifiedAt: now } });
  if (claim.count === 0) return;
  await notifyLeadOwner(lead, {
    kind: "wa_details_complete",
    title: "Details in — call now",
    body: `${leadLabel(lead)} sent their details on WhatsApp. They are waiting for a counsellor's call.`,
  });
}

/**
 * Stamp `basicsAt` once her name, qualification and experience are all in, or
 * clear it when they no longer are (a counsellor dismissed a wrong reading). The
 * inbox's "Need to Assign to L2" list reads it. Conditional writes, so a stamp
 * keeps its first time and the common case — nothing changed — writes nothing.
 */
async function syncBasics(chaseId: string, lead: LeadDetails, cfg: WaChaseConfig, chase: { suggestions: unknown; filledFields: string[] }, now: Date): Promise<void> {
  if (!basicChaseFields(cfg.fields).length) return;
  if (hasChaseBasics(lead, { asked: cfg.fields, answered: answeredFields(chase) })) {
    await prisma.waDetailsChase.updateMany({ where: { id: chaseId, basicsAt: null }, data: { basicsAt: now } });
  } else {
    await prisma.waDetailsChase.updateMany({ where: { id: chaseId, basicsAt: { not: null } }, data: { basicsAt: null } });
  }
}

// ── Start ───────────────────────────────────────────────────────────────────

export type StartOutcome =
  | "disabled"
  | "not_cloud"
  | "other_number"
  | "opt_out"
  | "exists"
  | "no_lead"
  | "holdout"
  | "shadow"
  | "opted_out"
  | "under_18"
  | "stopped"
  | "asked"
  | "thanked"
  | "failed";

/**
 * A message from a new number just created this lead. Read it, fill what it
 * gives, and send the opening message. Called by the mirror after the message
 * is safely stored; best-effort, and the caller swallows anything it throws.
 */
export async function startDetailsChase(input: {
  leadId: string;
  conversationId: string;
  phoneE164: string;
  msg: WaInboundMessage;
  now?: Date;
}): Promise<StartOutcome> {
  const now = input.now ?? new Date();
  const cfg = await getWaChaseConfig();
  if (cfg.mode === "off") return "disabled";
  // "STOP" as somebody's very first message is not an enquiry to answer.
  if (isOptOutMessage(input.msg.body)) return "opt_out";
  const provider = await getWaProvider();
  if (cfg.mode === "live" && provider.key !== "cloud") return "not_cloud";
  // Only on the number the chase sends from. A message to the second
  // (Business-app) number would be answered from this one, where she has no
  // open window — and the team's replies typed on that phone never reach us.
  // Fails closed: when the receiving number is unknown (a relay's format) or no
  // Cloud number is set up, the message is left alone too.
  const cloud = await getCloudConfig().catch(() => null);
  if (!cloud || !input.msg.receivedOn || cloud.phoneNumberId !== input.msg.receivedOn) return "other_number";

  const lead = await loadLead(input.leadId);
  if (!lead) return "no_lead";

  const status = cfg.mode === "shadow" ? "shadow" : inPilot(input.phoneE164, cfg.pilotPct) ? "running" : "holdout";

  // The claim. Unique on leadId, so a second delivery of the same first
  // message (or a race between two) cannot start a second chase.
  let chase: ChaseRow & { missingAskedAt: Date | null };
  try {
    chase = await prisma.waDetailsChase.create({
      data: {
        leadId: lead.id,
        conversationId: input.conversationId,
        phoneE164: input.phoneE164,
        startStatusId: lead.statusId,
        status,
      },
      select: { id: true, leadId: true, conversationId: true, status: true, provenance: true, suggestions: true, filledFields: true, missingAskedAt: true },
    });
  } catch (e) {
    if (isUniqueViolation(e)) return "exists";
    throw e;
  }
  if (status === "holdout") return "holdout";

  const quals = await activeQualifications();
  const order = askedOrder(cfg, null, lead);
  // Every message of her opening so far, not just this one: a second message
  // that landed while this ran must not be asked for again.
  const burst = await readBurst(input.conversationId, null, now, order);
  const ex = extractWaDetails({ text: burst.text, quickReplyPayload: input.msg.buttonPayload }, quals, { now, askedOrder: order });

  if (status === "shadow") {
    await applyReadings({ chase, lead, ex, newestEx: null, quals, cfg, write: false, now, messageId: burst.newestId });
    return "shadow";
  }

  const verdict = await checkAutomatedSend({ phoneE164: input.phoneE164, purpose: "service", quietHours: false, now });
  if (!verdict.ok && verdict.reason === "opted_out") {
    await prisma.waDetailsChase.update({ where: { id: chase.id }, data: { status: "stopped", stopReason: "opted_out", nextActionAt: null } });
    return "opted_out";
  }

  const applied = await applyReadings({ chase, lead, ex, newestEx: null, quals, cfg, write: true, now, messageId: burst.newestId });
  if (applied.stopped === "under_18") return "under_18";
  if (applied.stopped) return "stopped";
  const after = applied.lead;
  await syncBasics(chase.id, after, cfg, chase, now);
  const missing = missingChaseFields(after, { asked: cfg.fields, answered: answeredFields(chase) });
  const added = applied.filled.some((f) => f !== "alternate phone") || applied.suggested.length > 0;
  const kind = openingMessage({ missing, addedField: added });
  const firstName = greetingName(after.candidateName, after.phoneE164) ?? suggestedFirstName(chase);
  const text =
    kind === "intro"
      ? renderChaseText(cfg.intro, { firstName, missing, ask: openingAsk(missing), privacyLink: privacyLink() })
      : renderChaseText(kind === "missing" ? cfg.missingAsk : cfg.thanks, { firstName, missing, privacyLink: privacyLink() });

  if (!(await isLiveNow())) {
    await prisma.waDetailsChase.update({ where: { id: chase.id }, data: { status: "stopped", stopReason: "switched_off" } });
    return "disabled";
  }
  const sent = await sendText(input.conversationId, text).catch((e) => ({ ok: false as const, detail: errorText(e) }));
  if (!sent.ok) {
    await prisma.waDetailsChase.update({
      where: { id: chase.id },
      data: { status: "failed", detail: sent.detail.slice(0, 500), nextActionAt: null },
    });
    logger.warn("wa_chase_start_failed", { leadId: lead.id, detail: sent.detail });
    await noteSendOutcome(false);
    return "failed";
  }
  await noteSendOutcome(true);

  // With no follow-ups configured the opening is also the last message.
  const noFollowUps = cfg.templates.length === 0;
  await prisma.waDetailsChase.update({
    where: { id: chase.id },
    data:
      kind === "thanks"
        ? { status: "stopped", stopReason: "details_given", thankedAt: sent.at, sentCount: 1, lastSentAt: sent.at }
        : {
            sentCount: 1,
            lastSentAt: sent.at,
            ...(kind === "missing" ? { missingAskedAt: sent.at } : {}),
            nextActionAt: nextActionAfterSend(sent.at, noFollowUps, cfg),
          },
  });

  await logAutomatedSend({ phoneE164: input.phoneE164, purpose: "service", source: "details_ask", leadId: lead.id, at: now });
  await recordLeadActivity({
    leadId: lead.id,
    type: "WA_DETAILS_ASK_SENT",
    summary:
      kind === "thanks"
        ? "WhatsApp auto-reply: thanked the candidate — their first message had every detail"
        : `WhatsApp auto-reply: asked for their ${describeChaseFields(kind === "intro" ? openingAsk(missing) : missing)}`,
    metadata: { channel: "whatsapp", chaseId: chase.id, step: 0, message: kind },
  });
  if (kind === "thanks") await notifyIfComplete(chase.id, after, cfg, chase, now);
  return kind === "thanks" ? "thanked" : "asked";
}

// ── Replies ─────────────────────────────────────────────────────────────────

/**
 * A later message from the candidate on a chased thread. The first one written
 * after our ask ends the reminders ("replied"); every one inside the fill
 * window copies new details onto the lead (or suggests them), and the answer to
 * her — if any — is scheduled for when she has gone quiet (the sweep sends it).
 * Returns true when the message belonged to a chase.
 */
export async function handleDetailsChaseReply(input: {
  conversationId: string;
  leadId: string;
  msg: WaInboundMessage;
  now?: Date;
}): Promise<boolean> {
  const now = input.now ?? new Date();
  const messageAt = input.msg.occurredAt ?? now;
  const cfg = await getWaChaseConfig();
  // Off means off: no reading, no writing, no answers.
  if (cfg.mode === "off") return false;
  const chase = await prisma.waDetailsChase.findUnique({ where: { leadId: input.leadId } });
  if (!chase || chase.conversationId !== input.conversationId) return false;
  if (!["running", "replied", "shadow"].includes(chase.status)) return true;
  const shadow = chase.status === "shadow";
  // A live chase while the mode is shadow reads into suggestions only.
  const write = !shadow && cfg.mode === "live";

  // She wrote to the second (Business-app) number: the team answers that phone
  // by hand, and what they type there never reaches DesGro — so a robot
  // answering, filling or chasing from here could talk over a person.
  if (input.msg.receivedOn) {
    const cloud = await getCloudConfig().catch(() => null);
    if (cloud && cloud.phoneNumberId !== input.msg.receivedOn) {
      await stopChase(chase.id, chase.leadId, "other_number", ["running", "replied", "shadow"]);
      return true;
    }
  }

  if (isOptOutMessage(input.msg.body)) {
    // The mirror already recorded the opt-out; this only ends the messages.
    await stopChase(chase.id, chase.leadId, "opted_out", ["running", "replied", "shadow"]);
    return true;
  }

  let status = chase.status;
  let repliedAt = chase.repliedAt;
  const isReply = isReplyToAsk(messageAt, chase.lastSentAt);
  if (status === "running" && isReply) {
    if (await markReplied(chase.id, chase.leadId, now)) {
      status = "replied";
      repliedAt = now;
    }
  }

  if (!shadow && isNotInterestedReply(input.msg.body, input.msg.buttonPayload)) {
    await stopChase(chase.id, chase.leadId, "not_interested", ["running", "replied"]);
    return true;
  }

  if (!shadow && status === "replied" && isCallRequest(input.msg.body, input.msg.buttonPayload)) {
    const claim = await prisma.waDetailsChase.updateMany({
      where: { id: chase.id, callRequestedAt: null },
      data: { callRequestedAt: now, answerDueAt: null },
    });
    if (claim.count > 0) {
      const lead = await loadLead(chase.leadId);
      if (lead) {
        await recordLeadActivity({
          leadId: lead.id,
          type: "WA_DETAILS_FLAG",
          summary: "The candidate asked for a call on WhatsApp",
          metadata: { channel: "whatsapp", chaseId: chase.id, callRequested: true },
          bumpLastActivity: false,
        });
        await notifyLeadOwner(lead, {
          kind: "wa_details_call_request",
          title: "Asked for a call",
          body: `${leadLabel(lead)} replied CALL on WhatsApp — please ring them.`,
        });
      }
    }
    return true;
  }

  if (!inFillWindow(status, repliedAt, now, chase.createdAt)) return true;

  const lead = await loadLead(chase.leadId);
  if (!lead) return true;
  const quals = await activeQualifications();
  const order = askedOrder(cfg, chase, lead);
  const burst = await readBurst(chase.conversationId, isReply ? chase.lastSentAt : null, now, order);
  const ex = extractWaDetails({ text: burst.text, quickReplyPayload: input.msg.buttonPayload }, quals, { now, askedOrder: order });
  const newestEx =
    burst.count > 1 && burst.newest ? extractWaDetails({ text: burst.newest }, quals, { now, askedOrder: order }) : ex;
  const applied = await applyReadings({ chase, lead, ex, newestEx, quals, cfg, write, now, messageId: burst.newestId });
  if (!write || applied.stopped) return true;

  await notifyIfComplete(chase.id, applied.lead, cfg, chase, now);
  await syncBasics(chase.id, applied.lead, cfg, chase, now);

  // The answer waits until she has gone quiet; each new message pushes it on.
  // A still-running chase only reaches here with her opening's second message,
  // which the opening already answers.
  if (status === "replied" && !chase.callRequestedAt) {
    await prisma.waDetailsChase.updateMany({
      where: { id: chase.id, status: "replied" },
      data: { answerDueAt: new Date(Math.max(now.getTime(), messageAt.getTime()) + WA_CHASE_SETTLE_MINUTES * 60_000) },
    });
  }
  return true;
}

/** End a running chase because the candidate answered. False when something else ended it first. */
async function markReplied(chaseId: string, leadId: string, now: Date): Promise<boolean> {
  const won = await prisma.waDetailsChase.updateMany({
    where: { id: chaseId, status: "running" },
    data: { status: "replied", repliedAt: now, nextActionAt: null },
  });
  if (won.count === 0) return false;
  await recordLeadActivity({
    leadId,
    type: "WA_DETAILS_ASK_ENDED",
    summary: "The candidate replied on WhatsApp — automatic reminders stopped",
    metadata: { channel: "whatsapp", chaseId, outcome: "replied" },
  });
  return true;
}

// ── Sweep ───────────────────────────────────────────────────────────────────

export type ChaseSweepSummary = {
  mode: WaChaseConfig["mode"];
  /** Why nothing was attempted, when nothing was. */
  note: string | null;
  sent: number;
  /** Automatic answers to replies (just a little more / thank-you / a counsellor will reply). */
  answered: number;
  moved: number;
  stopped: number;
  failed: number;
  /** Due, but inside the candidate's quiet hours or contact limit — tried again next sweep. */
  deferred: number;
  /** The breaker switched the auto-ask off during this sweep. */
  breaker: boolean;
};

type DueChase = {
  id: string;
  leadId: string;
  conversationId: string;
  phoneE164: string;
  startStatusId: string;
  sentCount: number;
  lastSentAt: Date | null;
  nextActionAt: Date | null;
  createdAt: Date;
  lead: {
    candidateName: string;
    phoneE164: string | null;
    statusId: string;
    stageEnteredAt: Date | null;
    assignedToId: string | null;
    whatsappUndeliverableAt: Date | null;
    status: { label: string };
  };
};

const DUE_SELECT = {
  id: true,
  leadId: true,
  conversationId: true,
  phoneE164: true,
  startStatusId: true,
  sentCount: true,
  lastSentAt: true,
  nextActionAt: true,
  createdAt: true,
  lead: {
    select: {
      candidateName: true,
      phoneE164: true,
      statusId: true,
      stageEnteredAt: true,
      assignedToId: true,
      whatsappUndeliverableAt: true,
      status: { select: { label: true } },
    },
  },
} as const;

export async function runDetailsChaseSweep(now: Date = new Date()): Promise<ChaseSweepSummary> {
  const cfg = await getWaChaseConfig();
  const out: ChaseSweepSummary = { mode: cfg.mode, note: null, sent: 0, answered: 0, moved: 0, stopped: 0, failed: 0, deferred: 0, breaker: false };
  if (cfg.mode === "off") return { ...out, note: "The WhatsApp details auto-ask is switched off." };
  if (cfg.mode === "shadow") return { ...out, note: "Shadow mode: replies are read into suggestions; nothing is sent." };

  const provider = await getWaProvider();
  if (provider.key !== "cloud") {
    return { ...out, note: "The WhatsApp provider is not the Cloud API, so nothing can be sent." };
  }

  // An opening claimed but never sent (a crash in between) is given up: sent
  // late it would greet someone who wrote long ago, and while it sits there
  // her messages would keep filling the lead with no end.
  const stuck = await prisma.waDetailsChase.findMany({
    where: { status: "running", lastSentAt: null, createdAt: { lt: new Date(now.getTime() - WA_CHASE_STUCK_MINUTES * 60_000) } },
    select: { id: true, leadId: true },
    take: SCAN_BATCH,
  });
  for (const s of stuck) {
    if (await stopChase(s.id, s.leadId, "never_sent")) out.stopped++;
  }

  // Answers to replies first: she is waiting right now.
  const answers = await prisma.waDetailsChase.findMany({
    where: { status: "replied", answerDueAt: { lte: now } },
    orderBy: { answerDueAt: "asc" },
    take: SCAN_BATCH,
  });
  for (const row of answers) {
    if (out.breaker || out.sent + out.answered + out.failed + out.moved >= SEND_BATCH) break;
    try {
      const r = await answerOne(row, cfg, now);
      if (r === "answered") out.answered++;
      else if (r === "tripped") out.breaker = true;
    } catch (e) {
      logger.error("wa_chase_answer_failed", { chaseId: row.id, message: errorText(e) });
    }
  }

  const rows: DueChase[] = await prisma.waDetailsChase.findMany({
    where: { status: "running", nextActionAt: { lte: now } },
    orderBy: { nextActionAt: "asc" },
    take: SCAN_BATCH,
    select: DUE_SELECT,
  });

  for (const row of rows) {
    if (out.breaker || out.sent + out.answered + out.failed + out.moved >= SEND_BATCH) break;
    try {
      const result = await sweepOne(row, cfg, now);
      out[result]++;
      if (result === "sent") await noteSendOutcome(true);
      else if (result === "failed" && (await noteSendOutcome(false))) out.breaker = true;
    } catch (e) {
      // One bad row must not stall the rest; it is retried next sweep unless
      // its send was already claimed (then it is marked failed inside).
      logger.error("wa_chase_sweep_row_failed", { chaseId: row.id, message: errorText(e) });
    }
  }

  if (out.sent || out.answered || out.moved || out.stopped || out.failed) logger.info("wa_chase_sweep", { ...out });
  return out;
}

/**
 * Repeated failures mean something is wrong for everyone — a paused template,
 * an expired token — not for one candidate. Switch the auto-ask off and tell
 * the people who can fix it, instead of failing every running chase in turn.
 */
async function tripBreaker(note: string): Promise<void> {
  await setSetting(WA_CHASE_MODE_KEY, "off");
  await setSetting(WA_CHASE_BREAKER_NOTE_KEY, note);
  // Switched back on, it starts counting afresh.
  await setSetting(WA_CHASE_FAIL_STREAK_KEY, "0").catch(() => undefined);
  logger.error("wa_chase_breaker_tripped", { note });
  const { marketingAdminUserIds } = await import("./crm-notify");
  const ids = await marketingAdminUserIds().catch(() => []);
  if (ids.length) {
    await prisma.crmNotification
      .createMany({
        data: ids.map((userId) => ({
          userId,
          kind: "wa_details_breaker",
          title: "WhatsApp auto-ask switched itself off",
          body: note,
          linkUrl: "/crm/settings",
        })),
      })
      .catch(() => undefined);
  }
}

/**
 * Count one automatic send. The failures-in-a-row count lives in a setting, so
 * it runs across chases and sweeps: at normal volume one sweep holds a follow-up
 * or two, and a count kept inside the sweep would never reach the limit.
 * True when this failure switched the auto-ask off.
 */
async function noteSendOutcome(ok: boolean): Promise<boolean> {
  const prev = Number(await getSetting(WA_CHASE_FAIL_STREAK_KEY).catch(() => null)) || 0;
  if (ok) {
    if (prev) await setSetting(WA_CHASE_FAIL_STREAK_KEY, "0").catch(() => undefined);
    return false;
  }
  const streak = prev + 1;
  await setSetting(WA_CHASE_FAIL_STREAK_KEY, String(streak)).catch(() => undefined);
  if (streak < WA_CHASE_BREAKER_FAILURES) return false;
  await tripBreaker(
    `${streak} automatic WhatsApp messages in a row could not be sent (the last at ${new Date().toISOString()}). ` +
      "Check the follow-up templates in CRM → Templates and the WhatsApp connection, then switch it back on. Each failed chase shows WhatsApp's reason.",
  );
  return true;
}

type AnswerRow = Awaited<ReturnType<typeof prisma.waDetailsChase.findMany>>[number];

/** The one automatic answer to her latest burst, now that she has gone quiet. */
async function answerOne(row: AnswerRow, cfg: WaChaseConfig, now: Date): Promise<"answered" | "none" | "tripped"> {
  // Claimed by its due time, so two overlapping sweeps cannot both answer.
  const claim = await prisma.waDetailsChase.updateMany({
    where: { id: row.id, status: "replied", answerDueAt: row.answerDueAt },
    data: { answerDueAt: null },
  });
  if (claim.count === 0) return "none";
  // Due long ago — the auto-ask was off, or the sweep stalled: "just a little
  // more" hours after she wrote reads like a robot that lost track. Dropped.
  if (row.answerDueAt && now.getTime() - row.answerDueAt.getTime() > WA_CHASE_ANSWER_STALE_MINUTES * 60_000) return "none";

  const lead = await loadLead(row.leadId);
  if (!lead) return "none";
  const conversation = await prisma.waConversation.findUnique({ where: { id: row.conversationId }, select: { leadId: true } });
  if (!conversation || conversation.leadId !== row.leadId) return "none";
  // The same checks a follow-up passes: a dead number or an opt-out is never written to.
  if (lead.whatsappUndeliverableAt) {
    await stopChase(row.id, row.leadId, "undeliverable", ["replied"]);
    return "none";
  }
  const verdict = await checkAutomatedSend({ phoneE164: row.phoneE164, purpose: "service", quietHours: false, now });
  if (!verdict.ok && verdict.reason === "opted_out") {
    await stopChase(row.id, row.leadId, "opted_out", ["replied"]);
    return "none";
  }

  const since = row.lastSentAt ?? row.createdAt;
  const burst = await prisma.waMessage.findMany({
    where: { conversationId: row.conversationId, direction: "in", occurredAt: { gt: since } },
    orderBy: { occurredAt: "asc" },
    take: WA_CHASE_BURST_MAX,
    select: { body: true, type: true },
  });
  const quals = await activeQualifications();
  const asked = burst.some(
    (m) => isMediaMessage(m.type) || (!!m.body && extractWaDetails({ text: m.body }, quals, { now }).questionOnly),
  );
  const records = { ...parseFieldRecords(row.suggestions), ...parseFieldRecords(row.provenance) };
  const sinceIso = since.toISOString();
  const added = CHASE_FIELDS.some((f) => records[f] && records[f]!.at > sinceIso);

  const [humanReplied, called] = await Promise.all([teamRepliedSince(row.conversationId, row.createdAt), calledSince(row.leadId, row.createdAt)]);
  const missing = missingChaseFields(lead, { asked: cfg.fields, answered: answeredFields(row) });
  const decision: ChaseAnswer | null = decideAnswer({
    added,
    asked,
    missing,
    missingAskedAt: row.missingAskedAt,
    thankedAt: row.thankedAt,
    heldAt: row.heldAt,
    humanReplied,
    called,
    stageChanged: stageChangedSince(lead, row),
    callRequested: !!row.callRequestedAt,
  });
  if (!decision) return "none";

  const flag = decision === "thanks" ? "thankedAt" : decision === "missing" ? "missingAskedAt" : "heldAt";
  const won = await prisma.waDetailsChase.updateMany({ where: { id: row.id, [flag]: null }, data: { [flag]: now } });
  if (won.count === 0) return "none";

  if (!(await isLiveNow())) return "none";
  const firstName = greetingName(lead.candidateName, lead.phoneE164) ?? suggestedFirstName(row);
  const wording = decision === "thanks" ? cfg.thanks : decision === "missing" ? cfg.missingAsk : cfg.holding;
  const text = renderChaseText(wording, { firstName, missing, privacyLink: privacyLink() });
  const sent = await sendText(row.conversationId, text).catch((e) => ({ ok: false as const, detail: errorText(e) }));
  if (!sent.ok) {
    logger.warn("wa_chase_answer_send_failed", { chaseId: row.id, detail: sent.detail });
    await prisma.waDetailsChase.update({ where: { id: row.id }, data: { detail: `Answer: ${sent.detail}`.slice(0, 500) } });
    return (await noteSendOutcome(false)) ? "tripped" : "none";
  }
  await noteSendOutcome(true);
  await prisma.waDetailsChase.update({ where: { id: row.id }, data: { lastSentAt: sent.at } });
  await logAutomatedSend({ phoneE164: row.phoneE164, purpose: "service", source: "details_ask", leadId: row.leadId, at: now });
  await recordLeadActivity({
    leadId: row.leadId,
    type: "WA_DETAILS_ASK_SENT",
    summary:
      decision === "thanks"
        ? "WhatsApp auto-reply: thanked the candidate for their details"
        : decision === "missing"
          ? `WhatsApp auto-reply: asked for their ${describeChaseFields(missing)}`
          : "WhatsApp auto-reply: said a counsellor will answer their question personally",
    metadata: { channel: "whatsapp", chaseId: row.id, message: decision },
  });
  if (decision === "holding") {
    await notifyLeadOwner(lead, {
      kind: "wa_details_question",
      title: "Question on WhatsApp",
      body: `${leadLabel(lead)} asked a question or sent a voice note or file on WhatsApp. Please reply personally.`,
    });
  }
  return "answered";
}

/** Her first name from a pending name suggestion, for the greeting only. */
function suggestedFirstName(row: { suggestions: unknown }): string | null {
  const name = parseFieldRecords(row.suggestions).name;
  if (!name || name.dismissedAt || typeof name.value !== "string") return null;
  return greetingName(name.value, null);
}

async function sweepOne(
  row: DueChase,
  cfg: WaChaseConfig,
  now: Date,
): Promise<"sent" | "moved" | "stopped" | "failed" | "deferred"> {
  const [inbound, teamReplied, called] = await Promise.all([
    // A safety net under the mirror's reply hook: a reply it missed must still
    // stop the reminders.
    row.lastSentAt
      ? prisma.waMessage.count({
          where: { conversationId: row.conversationId, direction: "in", occurredAt: { gt: row.lastSentAt } },
        })
      : 0,
    teamRepliedSince(row.conversationId, row.createdAt),
    calledSince(row.leadId, row.createdAt),
  ]);
  const decision = decideSweep({
    status: "running",
    sentCount: row.sentCount,
    nextActionAt: row.nextActionAt,
    followUps: cfg.templates.length,
    now,
    candidateReplied: inbound > 0,
    stageChanged: stageChangedSince(row.lead, row),
    teamReplied,
    called,
    undeliverable: !!row.lead.whatsappUndeliverableAt,
  });

  if (decision.action === "wait") return "deferred";
  if (decision.action === "replied") {
    await markReplied(row.id, row.leadId, now);
    return "stopped";
  }
  if (decision.action === "stop") {
    await stopChase(row.id, row.leadId, decision.reason);
    return "stopped";
  }
  if (decision.action === "move") return moveToTarget(row, cfg, now);
  return followUp(row, cfg, decision.step, decision.of, now);
}

async function followUp(
  row: DueChase,
  cfg: WaChaseConfig,
  step: number,
  of: number,
  now: Date,
): Promise<"sent" | "stopped" | "failed" | "deferred"> {
  const templateRef = cfg.templates[step - 1];
  const [name, lang] = templateRef.split(":");
  const tpl = await prisma.waTemplate.findFirst({
    where: { name, ...(lang ? { language: lang } : {}) },
    select: { category: true, spec: true, status: true },
  });
  // A template Meta paused, or one the chase can't fill, waits rather than
  // failing every chase at this step. Days of waiting end as "stale".
  const problem = tpl ? templateSendProblem(tpl.spec, tpl.status) : "DesGro doesn't know it";
  if (problem) {
    await prisma.waDetailsChase.update({
      where: { id: row.id },
      data: { detail: `Follow-up ${step} is waiting: the template ${templateRef} can't be sent — ${problem}.` },
    });
    return "deferred";
  }
  const spec = tpl!.spec as Record<string, unknown>;
  const body = typeof spec.body === "string" ? spec.body : null;
  const purpose = purposeForCategory(tpl!.category);

  const verdict = await checkAutomatedSend({ phoneE164: row.phoneE164, purpose, now });
  if (!verdict.ok) {
    if (verdict.reason === "opted_out") {
      await stopChase(row.id, row.leadId, "opted_out");
      return "stopped";
    }
    return "deferred";
  }

  const conversation = await prisma.waConversation.findUnique({
    where: { id: row.conversationId },
    select: { leadId: true },
  });
  if (!conversation || conversation.leadId !== row.leadId) {
    await stopChase(row.id, row.leadId, "thread_taken");
    return "stopped";
  }

  // The claim: advance the counter first, so two overlapping sweeps cannot
  // both send this step.
  const isLast = step >= of;
  const claimed = await prisma.waDetailsChase.updateMany({
    where: { id: row.id, status: "running", sentCount: row.sentCount },
    data: { sentCount: row.sentCount + 1, nextActionAt: nextActionAfterSend(now, isLast, cfg) },
  });
  if (claimed.count === 0) return "deferred";
  if (!(await isLiveNow())) {
    // Switched off between the claim and the send: put the step back.
    await prisma.waDetailsChase.updateMany({
      where: { id: row.id, sentCount: row.sentCount + 1 },
      data: { sentCount: row.sentCount, nextActionAt: row.nextActionAt },
    });
    return "deferred";
  }

  const firstName = greetingName(row.lead.candidateName, row.lead.phoneE164);
  const params = followUpTemplateParams(body, firstName);
  let result: { ok: true } | { ok: false; detail: string };
  try {
    const sent = await sendWaMessage({
      conversationId: row.conversationId,
      sentById: null,
      template: templateRef,
      templateParams: params,
      renderedBody: renderTemplatePreview(body, params) || null,
      recordActivity: false,
    });
    result = sent.ok ? { ok: true } : { ok: false, detail: sent.detail || "WhatsApp did not accept the message." };
  } catch (e) {
    result = { ok: false, detail: `Unexpected error: ${errorText(e)}` };
  }

  if (!result.ok) {
    // Never retried: the request may have reached Meta. And no stage move
    // either — a lead we failed to message has not "not replied".
    await prisma.waDetailsChase.update({
      where: { id: row.id },
      data: { status: "failed", detail: `Follow-up ${step}: ${result.detail}`.slice(0, 500), nextActionAt: null },
    });
    await recordLeadActivity({
      leadId: row.leadId,
      type: "WA_DETAILS_ASK_ENDED",
      summary: `Automatic WhatsApp follow-up ${step} of ${of} could not be sent — follow-ups stopped`,
      metadata: { channel: "whatsapp", chaseId: row.id, outcome: "failed", detail: result.detail.slice(0, 300) },
    });
    return "failed";
  }

  // The clock starts when Meta took it, not when the sweep began.
  const sentAt = new Date();
  await prisma.waDetailsChase.update({
    where: { id: row.id },
    data: { lastSentAt: sentAt, nextActionAt: nextActionAfterSend(sentAt, isLast, cfg), detail: null },
  });
  await logAutomatedSend({ phoneE164: row.phoneE164, purpose, source: "details_ask", leadId: row.leadId, at: now });
  await recordLeadActivity({
    leadId: row.leadId,
    type: "WA_DETAILS_ASK_SENT",
    summary: `WhatsApp auto follow-up ${step} of ${of} sent (template ${name})`,
    metadata: { channel: "whatsapp", chaseId: row.id, step, template: templateRef },
  });
  return "sent";
}

/** Nobody replied to any message: move the lead to the configured stage. */
async function moveToTarget(row: DueChase, cfg: WaChaseConfig, now: Date): Promise<"moved" | "stopped" | "deferred"> {
  // Switched off (or the breaker tripped) during this sweep: no more moves.
  if (!(await isLiveNow())) return "deferred";
  const { isActionOnlyStatus } = await import("./crm-leads");
  const target = cfg.targetStatusId
    ? await prisma.crmLeadStatus.findUnique({
        where: { id: cfg.targetStatusId },
        select: { id: true, code: true, label: true, active: true },
      })
    : null;
  if (!target || !target.active || isActionOnlyStatus(target.code)) {
    // Left running, not failed: once an admin picks a valid stage the next
    // sweep moves it. The note says why it is waiting.
    await prisma.waDetailsChase.update({
      where: { id: row.id },
      data: { detail: "Waiting for a valid target stage in CRM Settings → WhatsApp Auto-ask." },
    });
    return "deferred";
  }

  // One transaction: the chase is claimed as moved only if it is still
  // running (a reply landing in between wins), and the lead moves only from
  // the stage the chase started at (a counsellor's move wins).
  const result = await prisma.$transaction(async (tx) => {
    const claimed = await tx.waDetailsChase.updateMany({
      where: { id: row.id, status: "running" },
      data: { status: "moved", movedAt: now, movedToStatusId: target.id, nextActionAt: null },
    });
    if (claimed.count === 0) return "lost" as const;
    const moved = await tx.lead.updateMany({
      where: { id: row.leadId, statusId: row.startStatusId },
      data: { statusId: target.id },
    });
    if (moved.count === 0) {
      await tx.waDetailsChase.update({
        where: { id: row.id },
        data: { status: "stopped", stopReason: "stage_changed", movedAt: null, movedToStatusId: null },
      });
      return "stage_changed" as const;
    }
    return "moved" as const;
  });
  if (result === "lost") return "stopped";
  if (result === "stage_changed") {
    await recordEnded(row.leadId, row.id, "stage_changed");
    return "stopped";
  }

  const messages = row.sentCount;
  await recordLeadActivity({
    leadId: row.leadId,
    type: "STATUS_CHANGED",
    summary: `Status changed: ${row.lead.status.label} → ${target.label} (no reply to ${messages} automatic WhatsApp message${messages === 1 ? "" : "s"})`,
    metadata: { from: row.lead.status.label, to: target.label, via: "wa_details_ask", chaseId: row.id },
    // The robot moving a lead is not anyone working it: the activity clock stays.
    bumpLastActivity: false,
  });

  // The same side effects a manual move has (src/app/api/crm/leads/[id]/route.ts).
  const { REMARKETING_STATUS_CODE } = await import("./crm-reinquiry");
  if (target.code === REMARKETING_STATUS_CODE) {
    const { openRemarketingCampaign } = await import("./crm-remarketing");
    await openRemarketingCampaign({ leadId: row.leadId, actorId: null });
  }
  const { syncPipelineToLeadStatus } = await import("./crm-enroll");
  await syncPipelineToLeadStatus({ leadId: row.leadId, toCode: target.code });

  if (row.lead.assignedToId) {
    await notifyLeadOwner({ id: row.leadId, assignedToId: row.lead.assignedToId }, {
      kind: "wa_details_no_reply",
      title: "No reply on WhatsApp",
      body: `${leadLabel(row.lead)} didn't answer ${messages} automatic messages and was moved to ${target.label}. Nobody has called them yet.`,
    });
  }
  return "moved";
}

// ── Lead detail ─────────────────────────────────────────────────────────────

export type LeadWaDetails = {
  chaseId: string;
  conversationId: string;
  status: string;
  /** Fields the chase wrote that the lead still holds unconfirmed — the "WhatsApp · unverified" chip. */
  unverified: Partial<Record<ChaseField, { display: string; at: string }>>;
  /** Values offered for a counsellor to Use or Dismiss. */
  suggestions: Partial<Record<ChaseField, { display: string; at: string; value: string | number | null; text: string | null; current: string | null }>>;
};

/** What the lead detail shows of the chase, or null when there is nothing to show. */
export async function leadWaDetails(leadId: string): Promise<LeadWaDetails | null> {
  const chase = await prisma.waDetailsChase.findUnique({
    where: { leadId },
    select: { id: true, conversationId: true, status: true, provenance: true, suggestions: true },
  });
  // Holdout and shadow are invisible to counsellors: the comparison group gets
  // nothing, and shadow measures the reading against counsellors working as
  // usual — a suggestion they could Use would mark its own homework.
  if (!chase || chase.status === "holdout" || chase.status === "shadow") return null;
  const lead = await loadLead(leadId);
  if (!lead) return null;
  const prov = parseFieldRecords(chase.provenance);
  const sugg = parseFieldRecords(chase.suggestions);
  const unverified: LeadWaDetails["unverified"] = {};
  const suggestions: LeadWaDetails["suggestions"] = {};
  const quals = lead.qualificationId ? await prisma.crmQualification.findMany({ where: { id: lead.qualificationId }, select: { id: true, label: true } }) : [];
  for (const f of CHASE_FIELDS) {
    const p = prov[f];
    if (p && isUnverifiedFill(f, p, lead)) unverified[f] = { display: p.display, at: p.at };
    const s = sugg[f];
    if (s && !s.dismissedAt && !s.usedAt && recordFieldKey(f, s) !== leadFieldKey(f, lead)) {
      suggestions[f] = { display: s.display, at: s.at, value: s.value, text: s.text ?? null, current: currentDisplay(f, lead, quals) };
    }
  }
  if (!Object.keys(unverified).length && !Object.keys(suggestions).length) return null;
  return { chaseId: chase.id, conversationId: chase.conversationId, status: chase.status, unverified, suggestions };
}

function currentDisplay(field: ChaseField, lead: LeadDetails, quals: QualOption[]): string | null {
  switch (field) {
    case "name":
      return isPlaceholderName(lead.candidateName, lead.phoneE164) ? null : lead.candidateName;
    case "email":
      return lead.email || null;
    case "qualification":
      return quals.find((q) => q.id === lead.qualificationId)?.label ?? null;
    case "dob":
      return lead.dob ? formatDay(lead.dob.toISOString().slice(0, 10)) : null;
    case "experience":
      return lead.experienceText || (lead.experienceYears != null ? `${Number(lead.experienceYears)} yrs` : null);
  }
}

/**
 * A counsellor confirmed a filled value (the chip goes), used a suggestion
 * (already saved through the normal lead edit; this marks it consumed and the
 * value confirmed), or dismissed one (it is never offered again).
 */
export async function resolveLeadWaDetail(input: {
  leadId: string;
  field: ChaseField;
  action: "confirm" | "used" | "dismiss";
  userId: string;
  now?: Date;
}): Promise<boolean> {
  const now = (input.now ?? new Date()).toISOString();
  const chase = await prisma.waDetailsChase.findUnique({
    where: { leadId: input.leadId },
    select: { id: true, provenance: true, suggestions: true },
  });
  if (!chase) return false;
  const prov = parseFieldRecords(chase.provenance);
  const sugg = parseFieldRecords(chase.suggestions);
  const f = input.field;
  // Only this field's records change, merged in the database: a reply being
  // read at this moment may be writing the others.
  let patch: ChasePatch;
  if (input.action === "confirm") {
    if (!prov[f]) return false;
    patch = { provenance: { [f]: { ...prov[f]!, confirmedAt: now } } };
  } else if (input.action === "used") {
    if (!sugg[f]) return false;
    // Kept, marked used, so the accuracy figures still count it.
    patch = { provenance: { [f]: { ...sugg[f]!, confirmedAt: now } }, suggestions: { [f]: { ...sugg[f]!, usedAt: now } } };
  } else {
    if (!sugg[f]) return false;
    patch = { suggestions: { [f]: { ...sugg[f]!, dismissedAt: now } } };
  }
  await patchChaseRecords(chase.id, patch);
  if (input.action === "dismiss") {
    await recordLeadActivity({
      leadId: input.leadId,
      actorId: input.userId,
      type: "WA_DETAILS_FLAG",
      summary: `Dismissed the candidate's WhatsApp ${describeChaseFields([f])}`,
      metadata: { field: f, via: "wa_details_ask", dismissed: true },
      bumpLastActivity: false,
    });
    // A wrong reading dismissed may leave one of the basics missing again, which
    // takes the thread back out of "Need to Assign to L2". (Not on "used": the
    // value is then on the lead, so the basics only stay as they were.)
    const [fresh, lead, cfg] = await Promise.all([
      prisma.waDetailsChase.findUnique({ where: { id: chase.id }, select: { suggestions: true, filledFields: true } }),
      loadLead(input.leadId),
      getWaChaseConfig(),
    ]);
    if (fresh && lead) await syncBasics(chase.id, lead, cfg, fresh, new Date(now));
  }
  return true;
}

// ── Settings page ───────────────────────────────────────────────────────────

export type FieldAccuracy = { compared: number; matched: number };

export type ChaseStats = {
  total: number;
  running: number;
  replied: number;
  moved: number;
  stopped: number;
  failed: number;
  shadow: number;
  holdout: number;
  /** Chases where the candidate's replies gave at least one detail (written or suggested). */
  detailsCaptured: number;
  /** Per field: live chases that wrote it, and how many of those a counsellor has since changed. */
  filled: Record<ChaseField, { filled: number; changed: number }>;
  /** Per field: shadow readings against what the lead holds now. */
  shadowAccuracy: Record<ChaseField, FieldAccuracy>;
};

function emptyByField<T>(make: () => T): Record<ChaseField, T> {
  return Object.fromEntries(CHASE_FIELDS.map((f) => [f, make()])) as Record<ChaseField, T>;
}

export async function chaseStats(): Promise<ChaseStats> {
  const [groups, recent] = await Promise.all([
    prisma.waDetailsChase.groupBy({ by: ["status"], _count: true }),
    // The latest 1,000 are plenty to judge the reading by, and bound the work.
    prisma.waDetailsChase.findMany({
      where: { status: { not: "holdout" } },
      orderBy: { createdAt: "desc" },
      take: 1000,
      select: {
        status: true,
        provenance: true,
        suggestions: true,
        filledFields: true,
        lead: { select: { candidateName: true, phoneE164: true, email: true, qualificationId: true, dob: true, experienceYears: true, experienceText: true } },
      },
    }),
  ]);
  const by = (s: string) => groups.find((g) => g.status === s)?._count ?? 0;
  const filled = emptyByField(() => ({ filled: 0, changed: 0 }));
  const shadowAccuracy = emptyByField<FieldAccuracy>(() => ({ compared: 0, matched: 0 }));
  let detailsCaptured = 0;
  for (const r of recent) {
    const prov = parseFieldRecords(r.provenance);
    const sugg = parseFieldRecords(r.suggestions);
    if (Object.keys(prov).length || Object.keys(sugg).length || r.filledFields.includes("age")) detailsCaptured++;
    for (const f of CHASE_FIELDS) {
      if (r.status === "shadow") {
        const s = sugg[f];
        if (!s) continue;
        const m = suggestionMatches(f, s, r.lead);
        if (m == null) continue;
        shadowAccuracy[f].compared++;
        if (m) shadowAccuracy[f].matched++;
      } else if (prov[f]) {
        filled[f].filled++;
        if (recordFieldKey(f, prov[f]!) !== leadFieldKey(f, r.lead)) filled[f].changed++;
      }
    }
  }
  return {
    total: groups.reduce((n, g) => n + g._count, 0),
    running: by("running"),
    replied: by("replied"),
    moved: by("moved"),
    stopped: by("stopped"),
    failed: by("failed"),
    shadow: by("shadow"),
    holdout: by("holdout"),
    detailsCaptured,
    filled,
    shadowAccuracy,
  };
}

export type RecentChase = {
  id: string;
  leadId: string;
  candidateName: string;
  status: string;
  stopReason: string | null;
  detail: string | null;
  sentCount: number;
  filledFields: string[];
  suggestedFields: string[];
  nextActionAt: string | null;
  createdAt: string;
};

export async function recentChases(limit = 25): Promise<RecentChase[]> {
  const rows = await prisma.waDetailsChase.findMany({
    orderBy: { createdAt: "desc" },
    take: limit,
    select: {
      id: true,
      leadId: true,
      status: true,
      stopReason: true,
      detail: true,
      sentCount: true,
      filledFields: true,
      suggestions: true,
      nextActionAt: true,
      createdAt: true,
      lead: { select: { candidateName: true } },
    },
  });
  return rows.map((r) => ({
    id: r.id,
    leadId: r.leadId,
    candidateName: r.lead.candidateName,
    status: r.status,
    stopReason: r.stopReason,
    detail: r.detail,
    sentCount: r.sentCount,
    filledFields: r.filledFields,
    suggestedFields: Object.entries(parseFieldRecords(r.suggestions))
      .filter(([, s]) => !s!.dismissedAt && !s!.usedAt)
      .map(([f]) => f),
    nextActionAt: r.nextActionAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  }));
}

export type { ChaseField };
