/**
 * Lead-form entries read straight from Meta, every five minutes.
 *
 * Two modes. "silent": the sheet still brings every lead in; this only records
 * each entry, ties Meta's id to the lead, and notes whether the sheet delivered
 * it. "live": entries filled in from that moment on also go through the sheet
 * ingest here. The sheet can keep running beside it: both build the same row, so
 * whichever comes second is recognised and skipped.
 *
 * It asks Meta rather than waiting for a webhook because Meta holds webhooks
 * back from apps without App Review, and because asking again picks up anything
 * an outage missed.
 */
import { Prisma } from "@prisma/client";
import {
  IG_PAGE_ID_KEY,
  META_DIRECT_CONFIG_KEY,
  META_DIRECT_RUN_KEY,
  META_DIRECT_TOKEN_KEY,
  getSetting,
  setSetting,
} from "./app-settings";
import { redact, seal, unseal } from "./bank/secrets";
import { SHEET_SOURCES, ingestSheetLeads, knownThrough, mapSheetRow, type MappedLead, type SheetRow } from "./crm-sheet-ingest";
import { linkMetaLeadIds } from "./crm-meta-lead-id";
import { logger } from "./logger";
import { isTestLead, tabFor, toSheetRow, type GraphLead } from "./meta-direct";
import { prisma } from "./prisma";
import { parseGraphError } from "./wa/cloud-provider";

const HOST = "https://graph.facebook.com/v27.0";
const TIMEOUT_MS = 20_000;
const BUDGET_MS = 200_000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** How far back the first run reads, so there is something to compare at once. */
const LOOK_BACK_MS = 7 * DAY;
/** Each run re-reads this much: Meta can list an entry a little late. */
const OVERLAP_MS = 2 * HOUR;
/** The sheet gets this long before an entry counts as missing. */
export const GRACE_MS = 30 * 60 * 1000;
const KEEP_ANSWERS_MS = 30 * DAY;
const LEAD_FIELDS = "id,created_time,field_data,ad_id";
const AD_FIELDS = "ad_name,adset_name,campaign_name,platform";

export type DirectMode = "off" | "silent" | "live";
export type DirectConfig = { mode: DirectMode; pageId: string | null; pageName: string | null; since: string | null; liveSince: string | null };
export type DirectRun = {
  at: string;
  forms: number;
  read: number;
  added: number;
  /** Meta gave ad ids but no campaign names: the token can't see the ad account. */
  noAdNames: boolean;
  error: string | null;
  /** Form id → when it was last read in full. */
  cursors: Record<string, string>;
};

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function readConfig(): Promise<DirectConfig> {
  const c = parseJson<Partial<DirectConfig>>(await getSetting(META_DIRECT_CONFIG_KEY));
  return {
    mode: c?.mode === "silent" || c?.mode === "live" ? c.mode : "off",
    pageId: c?.pageId ?? null,
    pageName: c?.pageName ?? null,
    since: c?.since ?? null,
    liveSince: c?.liveSince ?? null,
  };
}

const writeConfig = (c: DirectConfig, userId: string) => setSetting(META_DIRECT_CONFIG_KEY, JSON.stringify(c), userId);
const readRun = async () => parseJson<DirectRun>(await getSetting(META_DIRECT_RUN_KEY));

async function readToken(): Promise<string | null> {
  const sealed = await getSetting(META_DIRECT_TOKEN_KEY);
  if (!sealed) return null;
  try {
    return unseal(sealed, "meta-leads-token");
  } catch {
    return null;
  }
}

// ───────────────────────── Meta ─────────────────────────

type Got = { ok: true; json: Record<string, unknown> } | { ok: false; code: string | null; message: string };

async function get(path: string, token: string, query: Record<string, string>): Promise<Got> {
  const url = new URL(`${HOST}/${path}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  try {
    // The token travels in the header, so it can never end up in a logged URL.
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await res.text();
    if (res.ok) return { ok: true, json: JSON.parse(text) as Record<string, unknown> };
    const { code, message } = parseGraphError(text);
    return { ok: false, code, message: redact(`Meta said: ${message || `HTTP ${res.status}`}`, [token]).slice(0, 300) };
  } catch {
    return { ok: false, code: null, message: "Could not reach Meta" };
  }
}

/** Every page of a list. A page that fails fails the list, so nothing is half read. */
async function getAll<T>(path: string, token: string, query: Record<string, string>): Promise<{ ok: true; data: T[] } | Extract<Got, { ok: false }>> {
  const data: T[] = [];
  let after: string | undefined;
  do {
    const r = await get(path, token, { ...query, limit: "100", ...(after ? { after } : {}) });
    if (!r.ok) return r;
    data.push(...((r.json.data as T[] | undefined) ?? []));
    const paging = r.json.paging as { next?: string; cursors?: { after?: string } } | undefined;
    after = paging?.next ? paging.cursors?.after : undefined;
  } while (after);
  return { ok: true, data };
}

type Form = { id: string; name?: string; status?: string };

async function openPage(pageId: string, token: string) {
  const page = await get(pageId, token, { fields: "id,name,access_token" });
  if (!page.ok) return page;
  // A system user's token reads the Page's own; a Page token pasted directly is used as it is.
  const pageToken = typeof page.json.access_token === "string" ? page.json.access_token : token;
  const forms = await getAll<Form>(`${pageId}/leadgen_forms`, pageToken, { fields: "id,name,status" });
  if (!forms.ok) return forms;
  return {
    ok: true as const,
    name: typeof page.json.name === "string" ? page.json.name : null,
    pageToken,
    forms: forms.data.filter((f) => f.status !== "ARCHIVED" && f.status !== "DELETED"),
  };
}

async function readForm(formId: string, token: string, from: Date) {
  const filtering = JSON.stringify([{ field: "time_created", operator: "GREATER_THAN", value: Math.floor(from.getTime() / 1000) }]);
  const read = (fields: string) => getAll<GraphLead>(`${formId}/leads`, token, { fields, filtering });
  const full = await read(`${LEAD_FIELDS},${AD_FIELDS}`);
  // Without access to the ad account Meta may refuse the names; the lead itself is still readable.
  return full.ok || !["10", "100", "200"].includes(full.code ?? "") ? full : read(LEAD_FIELDS);
}

// ───────────────────────── The run ─────────────────────────

const META = SHEET_SOURCES.meta;
type Waiting = { metaLeadId: string; formId: string; formName: string | null; campaign: string | null; submittedAt: Date; answers: Prisma.JsonValue };

/** Entries not seen on a lead yet, oldest first. */
const waitingEntries = (from?: Date): Promise<Waiting[]> =>
  prisma.metaFormEntry.findMany({
    where: { arrivedAt: null, isTest: false, ...(from ? { submittedAt: { gte: from } } : {}) },
    orderBy: { submittedAt: "asc" },
    select: { metaLeadId: true, formId: true, formName: true, campaign: true, submittedAt: true, answers: true },
  });

/**
 * Tie each waiting entry's id to its lead, and mark those whose enquiry is on
 * it. A candidate who enquired before has a lead already, so finding the lead is
 * not enough: the lead has to know about an enquiry at least this recent.
 */
async function settle(entries: Waiting[], now: Date, viaDirect: boolean): Promise<void> {
  const mapped: MappedLead[] = [];
  for (const e of entries) {
    const m = e.answers ? mapSheetRow(META, e.campaign ?? "", e.answers as SheetRow) : null;
    if (m) mapped.push(m);
  }
  await linkMetaLeadIds(mapped, "Direct from Meta");
  const links = await prisma.metaLeadLink.findMany({
    where: { metaLeadId: { in: entries.map((e) => e.metaLeadId) } },
    select: { metaLeadId: true, lead: { select: { createdAt: true, lastInquiryAt: true, campaign: true, externalKey: true } } },
  });
  const byId = new Map(links.map((l) => [l.metaLeadId, l.lead]));
  for (const e of entries) {
    const lead = byId.get(e.metaLeadId);
    if (!lead || knownThrough(lead).getTime() < e.submittedAt.getTime()) continue;
    const madeByThisRow = !!lead.externalKey?.startsWith("meta_") && Math.abs(lead.createdAt.getTime() - e.submittedAt.getTime()) < 1000;
    await prisma.metaFormEntry.updateMany({
      where: { metaLeadId: e.metaLeadId, arrivedAt: null },
      data: { arrivedAt: now, viaDirect, tab: !viaDirect && madeByThisRow ? lead.campaign : null, answers: Prisma.DbNull },
    });
  }
}

async function bringIn(entries: Waiting[]): Promise<string | null> {
  const samples = await prisma.metaFormEntry.findMany({
    where: { tab: { not: null } },
    orderBy: { submittedAt: "desc" },
    take: 2000,
    select: { formId: true, campaign: true, tab: true },
  });
  const tabs = new Map<string, SheetRow[]>();
  for (const e of entries) {
    if (!e.answers) continue;
    const tab = tabFor(e, samples.map((s) => ({ ...s, tab: s.tab! })));
    tabs.set(tab, [...(tabs.get(tab) ?? []), e.answers as SheetRow]);
  }
  let error: string | null = null;
  for (const [campaign, rows] of tabs) {
    try {
      await ingestSheetLeads({ sourceKey: META.key, campaign, rows });
    } catch (e) {
      logger.error("meta_direct_ingest_failed", { rows: rows.length, error: e instanceof Error ? e.message : String(e) });
      error = "Some leads could not be saved. DesGro tries again in five minutes.";
    }
  }
  return error;
}

export type SweepOutcome = Omit<DirectRun, "cursors"> | { skipped: string };

export async function runDirectSweep(now: Date): Promise<SweepOutcome> {
  // A preview or a laptop can hold a copy of the live database.
  if (process.env.VERCEL_ENV !== "production") return { skipped: "not production" };
  const config = await readConfig();
  if (config.mode === "off" || !config.pageId || !config.since) return { skipped: "off" };

  const started = Date.now();
  const run: DirectRun = { at: now.toISOString(), forms: 0, read: 0, added: 0, noAdNames: false, error: null, cursors: (await readRun())?.cursors ?? {} };
  const token = await readToken();
  const page = token ? await openPage(config.pageId, token) : null;
  if (!page) run.error = "The saved Meta token can't be opened. Save it again.";
  else if (!page.ok) run.error = page.message;
  else {
    run.forms = page.forms.length;
    for (const form of page.forms) {
      if (Date.now() - started > BUDGET_MS) {
        run.error = "Ran out of time. DesGro carries on in five minutes.";
        break;
      }
      const cursor = run.cursors[form.id];
      const from = new Date(Math.max(Date.parse(config.since), cursor ? Date.parse(cursor) - OVERLAP_MS : 0));
      const r = await readForm(form.id, page.pageToken, from);
      if (!r.ok) {
        // This form's cursor stays put, so the next run reads the same stretch.
        run.error = `${form.name ?? form.id}: ${r.message}`;
        continue;
      }
      run.read += r.data.length;
      run.noAdNames ||= r.data.some((l) => l.ad_id && !l.campaign_name);
      const data = r.data
        .filter((l) => !Number.isNaN(Date.parse(l.created_time)))
        .map((l) => {
          const isTest = isTestLead(l);
          return {
            metaLeadId: l.id,
            formId: form.id,
            formName: form.name ?? null,
            campaign: l.campaign_name ?? null,
            submittedAt: new Date(l.created_time),
            isTest,
            ...(isTest ? {} : { answers: toSheetRow(l) as Prisma.InputJsonObject }),
          };
        });
      if (data.length) run.added += (await prisma.metaFormEntry.createMany({ data, skipDuplicates: true })).count;
      run.cursors[form.id] = now.toISOString();
    }
  }

  // Even when Meta didn't answer: the sheet may have delivered earlier entries since.
  await settle(await waitingEntries(), now, false);
  // Read again: going back to silent has to work while a run is going.
  const current = await readConfig();
  if (current.mode === "live" && current.liveSince) {
    const due = await waitingEntries(new Date(current.liveSince));
    if (due.length) {
      run.error = (await bringIn(due)) ?? run.error;
      await settle(due, now, true);
    }
  }
  await prisma.$executeRaw`UPDATE "MetaFormEntry" SET "answers" = NULL WHERE "answers" IS NOT NULL AND "submittedAt" < (${new Date(now.getTime() - KEEP_ANSWERS_MS)}::timestamptz AT TIME ZONE 'UTC')`;

  await setSetting(META_DIRECT_RUN_KEY, JSON.stringify(run));
  const { cursors: _cursors, ...outcome } = run;
  if (run.error) logger.error("meta_direct_run_failed", { error: run.error });
  return outcome;
}

// ───────────────────────── Settings card ─────────────────────────

/** Check the token can really read leads, then save it. Nothing is saved when it can't. */
export async function connect(pageId: string, token: string | null, userId: string, now: Date): Promise<{ ok: true } | { ok: false; message: string }> {
  const use = token ?? (await readToken());
  if (!use) return { ok: false, message: "Paste the token from Meta." };
  const page = await openPage(pageId, use);
  if (!page.ok) return page;
  if (page.forms.length === 0) return { ok: false, message: "Meta shows no lead forms on this Page. Check the Page ID." };
  const probe = await get(`${page.forms[0].id}/leads`, page.pageToken, { fields: "id", limit: "1" });
  if (!probe.ok) return { ok: false, message: `The token can see your forms but not the leads. ${probe.message}` };

  if (token) await setSetting(META_DIRECT_TOKEN_KEY, seal(token, "meta-leads-token"), userId);
  const c = await readConfig();
  const samePage = c.pageId === pageId;
  await writeConfig(
    {
      mode: c.mode === "live" && samePage ? "live" : "silent",
      pageId,
      pageName: page.name,
      since: (samePage ? c.since : null) ?? new Date(now.getTime() - LOOK_BACK_MS).toISOString(),
      liveSince: samePage ? c.liveSince : null,
    },
    userId,
  );
  return { ok: true };
}

/** `liveSince` moves every time it goes live: what came in while silent was the sheet's to bring. */
export async function setMode(mode: DirectMode, userId: string, now: Date): Promise<void> {
  const c = await readConfig();
  await writeConfig({ ...c, mode, liveSince: mode === "live" ? (c.mode === "live" ? c.liveSince : now.toISOString()) : null }, userId);
}

export async function removeToken(userId: string): Promise<void> {
  await setMode("off", userId, new Date());
  await setSetting(META_DIRECT_TOKEN_KEY, "", userId);
}

export type DirectReport = {
  config: DirectConfig;
  hasToken: boolean;
  /** The Page saved for Instagram and Messenger, offered as the default. */
  suggestedPageId: string | null;
  run: Omit<DirectRun, "cursors"> | null;
  /** The last seven days, or since it was connected. */
  from: string | null;
  forms: { formId: string; name: string; meta: number; sheet: number; direct: number; missing: number; tab: string | null }[];
  missing: { metaLeadId: string; form: string; submittedAt: string }[];
  /** New leads the sheet brought that Meta didn't show us. */
  sheetOnly: number;
};

export async function getDirectReport(now: Date): Promise<DirectReport> {
  const [config, token, suggestedPageId, run] = await Promise.all([readConfig(), getSetting(META_DIRECT_TOKEN_KEY), getSetting(IG_PAGE_ID_KEY), readRun()]);
  const base = { config, hasToken: !!token, suggestedPageId, run: run ? { ...run, cursors: undefined } : null };
  if (!config.since || !run) return { ...base, from: null, forms: [], missing: [], sheetOnly: 0 };

  const from = new Date(Math.max(Date.parse(config.since), now.getTime() - 7 * DAY));
  const settledBy = new Date(now.getTime() - GRACE_MS);
  const [entries, sheetOnly] = await Promise.all([
    prisma.metaFormEntry.findMany({
      where: { submittedAt: { gte: from }, isTest: false },
      orderBy: { submittedAt: "desc" },
      select: { metaLeadId: true, formId: true, formName: true, submittedAt: true, arrivedAt: true, viaDirect: true, tab: true },
    }),
    prisma.lead.count({
      where: { externalKey: { startsWith: "meta_" }, createdAt: { gte: from, lte: settledBy }, metaLeadLinks: { none: {} } },
    }),
  ]);
  const isMissing = (e: (typeof entries)[number]) => !e.arrivedAt && e.submittedAt <= settledBy;
  const forms = new Map<string, DirectReport["forms"][number]>();
  for (const e of entries) {
    const f = forms.get(e.formId) ?? { formId: e.formId, name: e.formName ?? e.formId, meta: 0, sheet: 0, direct: 0, missing: 0, tab: null };
    f.meta++;
    if (e.arrivedAt) f[e.viaDirect ? "direct" : "sheet"]++;
    else if (isMissing(e)) f.missing++;
    f.tab ??= e.tab;
    forms.set(e.formId, f);
  }
  return {
    ...base,
    from: from.toISOString(),
    forms: [...forms.values()].sort((a, b) => b.meta - a.meta),
    missing: entries.filter(isMissing).slice(0, 20).map((e) => ({ metaLeadId: e.metaLeadId, form: e.formName ?? e.formId, submittedAt: e.submittedAt.toISOString() })),
    sheetOnly,
  };
}
