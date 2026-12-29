// Round-robin for the lead sheets: "share new Meta leads in turn between these
// consultants". An admin picks the members and switches it on at CRM → Settings
// → Lead capture; anyone who can assign leads can pause or resume a member
// there or from the Leads page. The sheet ingest applies it to each Meta batch
// whose tab has NO "Auto-assign by tab" rule (tab rules always win — see
// crm-sheet-routes.ts), and a five-minute sweep places anything it missed.
//
// Every lead goes through the same `assignLeadTo` as a manual assignment, so the
// timeline entry, the "New lead assigned to you" bell, the WhatsApp intro rules,
// the inbox owner and the lead's open tasks all follow exactly as if a person
// had handed it out.
//
// Whose turn it is lives in its own setting (SHEET_LEADS_ROTATION_STATE_KEY),
// apart from what people configure (SHEET_LEADS_ROTATION_KEY). Both are
// read-modify-write on one JSON row, so every write takes an advisory lock
// first; without it two batches arriving together would both read "A is next"
// and both give A a lead.
import type { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { getSetting, SHEET_LEADS_ROTATION_KEY, SHEET_LEADS_ROTATION_STATE_KEY } from "./app-settings";
import { advisoryLock } from "./db-lock";
import { assignLeadTo, lastCentralPoolOwners } from "./crm-assign";
import { campaignKey, findSheetRoute, getSheetRoutesOrNull, isActiveBde } from "./crm-sheet-routes";
import { notifyRotationUnplaced, type RotationUnplacedLead } from "./crm-notify";
import { resolveDefaultStatus } from "./crm-leads";
import { HttpError } from "./http-error";
import { istDayKey, istDayKeyFrom, istDayStart } from "./dates";
import { logger } from "./logger";

/** The only source with a round-robin today. The settings are keyed by source so a second can be added without a migration. */
export const META_ROTATION_SOURCE = "meta";
export type RotationSource = typeof META_ROTATION_SOURCE;

/**
 * What the round-robin needs to know about each source. A copy of the two
 * fields it uses from SHEET_SOURCES (crm-sheet-ingest.ts), because the ingest
 * imports this module and importing it back would be a cycle.
 */
export const ROTATION_SOURCES: Record<string, { label: string; sourceCode: string }> = {
  meta: { label: "Meta", sourceCode: "meta" },
};

export const MAX_ROTATION_MEMBERS = 20;
export const MAX_ROTATION_EXCLUDED_TABS = 50;

/** Leads per locked "reserve the turns" transaction — small, so the lock is held for milliseconds. */
export const ROTATION_CHUNK = 10;
/** A row dated further back than this is backlog (an outage, a re-sent tab), not a lead to hand out now. */
export const ROTATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Inside the sheet webhook: stop starting new chunks after this long, and after this many leads. */
export const INLINE_ROTATION_BUDGET_MS = 45_000;
export const INLINE_ROTATION_MAX_PICKS = 50;
/** The recovery sweep's share of its five-minute cron run, and how many leads one run may place. */
export const SWEEP_BUDGET_MS = 240_000;
export const SWEEP_LIMIT = 50;
/**
 * The sweep leaves a batch alone this long after it was imported: past the
 * webhook's own 45 s budget, so it never reserves a turn for a lead the
 * in-flight webhook is still placing.
 */
export const SWEEP_GRACE_MS = 2 * 60 * 1000;

const CONFIG_LOCK = "sheet-leads-rotation-config";
const STATE_LOCK = "sheet-leads-rotation-state";
/** Same allowance as the enrollment writes (crm-enrollment.ts): a short wait for the lock, never an open-ended one. */
const TX_OPTS = { timeout: 20_000, maxWait: 10_000 };

// ── config & state ──────────────────────────────────────────────────────────

export type RotationMember = {
  userId: string;
  /** Paused by a person. With `pausedUntil` it ends then ("Pause for today"); without, it lasts until resumed. */
  paused: boolean;
  pausedUntil: string | null;
};

export type RotationConfig = {
  enabled: boolean;
  /** When it was last switched on. Nothing dated before this is handed out — see rotationFloor. */
  enabledAt: string | null;
  /** In order: the order breaks ties, so it is also who goes first. */
  members: RotationMember[];
  /** Meta tabs left out of the round-robin (their leads arrive unassigned, as before). */
  excludedTabs: string[];
  /** Last change of any kind, pauses included. */
  updatedAt: string | null;
  /**
   * Last admin SAVE (members, on/off, tabs left out). The save's stale check
   * compares this, not `updatedAt`, so a supervisor pausing someone while an
   * admin has the settings open doesn't make the admin's save fail — the save
   * keeps the pauses it finds anyway.
   */
  settingsUpdatedAt: string | null;
};

/** Whose turn it is: a counter, and the counter value of each member's last lead. Lowest goes next. */
export type RotationState = {
  seq: number;
  last: Record<string, { seq: number; at: string | null }>;
};

function offConfig(): RotationConfig {
  return { enabled: false, enabledAt: null, members: [], excludedTabs: [], updatedAt: null, settingsUpdatedAt: null };
}

/** A valid timestamp, normalised to ISO; anything else is null. */
function iso(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

function nonNegInt(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

function asObject(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** The whole stored JSON object (every source), or {} when absent or malformed. */
function readAll(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    return asObject(JSON.parse(raw)) ?? {};
  } catch {
    return {};
  }
}

/** The stored JSON with one source's entry replaced, leaving any other source's as it was. */
function writeEntry(raw: string | null | undefined, source: string, entry: unknown): string {
  return JSON.stringify({ ...readAll(raw), [source]: entry });
}

/**
 * Read one source's round-robin config. Tolerant by design, like
 * parseSheetRoutes: this runs inside the sheet webhook, where a throw would
 * stall the tab's import. Anything malformed reads as "off"; a malformed
 * member or tab is dropped; a member listed twice keeps the first entry.
 */
export function parseRotationConfig(raw: string | null | undefined, source: string = META_ROTATION_SOURCE): RotationConfig {
  const e = asObject(readAll(raw)[source]);
  if (!e) return offConfig();

  const members: RotationMember[] = [];
  const seenMembers = new Set<string>();
  for (const item of Array.isArray(e.members) ? e.members : []) {
    const m = asObject(item);
    const userId = typeof m?.userId === "string" ? m.userId.trim() : "";
    if (!m || !userId || seenMembers.has(userId)) continue;
    seenMembers.add(userId);
    const paused = m.paused === true;
    members.push({ userId, paused, pausedUntil: paused ? iso(m.pausedUntil) : null });
  }

  const excludedTabs: string[] = [];
  const seenTabs = new Set<string>();
  for (const t of Array.isArray(e.excludedTabs) ? e.excludedTabs : []) {
    if (typeof t !== "string" || !t.trim()) continue;
    const key = campaignKey(t);
    if (seenTabs.has(key)) continue;
    seenTabs.add(key);
    excludedTabs.push(t.trim());
  }

  return {
    enabled: e.enabled === true,
    enabledAt: iso(e.enabledAt),
    members,
    excludedTabs,
    updatedAt: iso(e.updatedAt),
    settingsUpdatedAt: iso(e.settingsUpdatedAt),
  };
}

/**
 * Read one source's turn state. Tolerant like the config. One repair: the
 * counter is raised to at least every member's last value. A counter that fell
 * behind (a hand-edited or half-restored row) would otherwise hand the member
 * whose last value it passes every lead until it caught up again.
 */
export function parseRotationState(raw: string | null | undefined, source: string = META_ROTATION_SOURCE): RotationState {
  const e = asObject(readAll(raw)[source]);
  let seq = nonNegInt(e?.seq);
  const last: RotationState["last"] = {};
  for (const [userId, v] of Object.entries(asObject(e?.last) ?? {})) {
    const r = asObject(v);
    if (!userId || userId === "__proto__" || !r) continue;
    last[userId] = { seq: nonNegInt(r.seq), at: iso(r.at) };
  }
  for (const v of Object.values(last)) if (v.seq > seq) seq = v.seq;
  return { seq, last };
}

/** The stored config. Throws when the setting can't be read — each caller decides what that means. */
export async function getSheetRotation(source: string = META_ROTATION_SOURCE): Promise<RotationConfig> {
  return parseRotationConfig(await getSetting(SHEET_LEADS_ROTATION_KEY), source);
}

export async function getSheetRotationState(source: string = META_ROTATION_SOURCE): Promise<RotationState> {
  return parseRotationState(await getSetting(SHEET_LEADS_ROTATION_STATE_KEY), source);
}

/** Whether a tab is on the "Not in round-robin" list, compared the way tab rules are (campaignKey). */
export function isTabExcluded(config: RotationConfig, campaign: string): boolean {
  const key = campaignKey(campaign);
  return config.excludedTabs.some((t) => campaignKey(t) === key);
}

/**
 * The oldest row the round-robin will hand out: whichever is later of the
 * moment it was switched on and 24 hours ago. Rows from before it was on were
 * never its business; rows older than a day are backlog — the sheet catching
 * up after an outage, or a tab re-sent — and a consultant handed thirty stale
 * leads at once can't call them all first. Those arrive unassigned, as before.
 */
export function rotationFloor(config: RotationConfig, now: Date): Date {
  const dayAgo = now.getTime() - ROTATION_MAX_AGE_MS;
  const on = config.enabledAt ? Date.parse(config.enabledAt) : Number.NEGATIVE_INFINITY;
  return new Date(Math.max(dayAgo, on));
}

// ── pausing ─────────────────────────────────────────────────────────────────

export type RotationPauseMode = "today" | "until_resumed";

/** Whether a member is paused at `now`. A "today" pause ends by itself at its `pausedUntil`. */
export function isPausedNow(member: RotationMember, now: Date): boolean {
  if (!member.paused) return false;
  if (!member.pausedUntil) return true;
  return now.getTime() < Date.parse(member.pausedUntil);
}

export function pauseStatusOf(member: RotationMember, now: Date): "available" | "paused_today" | "paused" {
  if (!isPausedNow(member, now)) return "available";
  return member.pausedUntil ? "paused_today" : "paused";
}

/** The next 00:00 in India after `now` — when "Pause for today" ends. Worked out here, never by the browser. */
export function nextIstMidnight(now: Date): Date {
  return istDayStart(istDayKey(now), 1)!;
}

/** The config with one member paused. Doesn't touch `settingsUpdatedAt` (see RotationConfig). */
export function withPause(config: RotationConfig, userId: string, mode: RotationPauseMode, now: Date): RotationConfig {
  const pausedUntil = mode === "today" ? nextIstMidnight(now).toISOString() : null;
  return {
    ...config,
    members: config.members.map((m) => (m.userId === userId ? { ...m, paused: true, pausedUntil } : m)),
    updatedAt: now.toISOString(),
  };
}

export function withResume(config: RotationConfig, userId: string, now: Date): RotationConfig {
  return {
    ...config,
    members: config.members.map((m) => (m.userId === userId ? { ...m, paused: false, pausedUntil: null } : m)),
    updatedAt: now.toISOString(),
  };
}

/**
 * The config after an admin's save: the new member list (in the order given),
 * on/off and the tabs left out. A member who stays keeps their pause; a new one
 * starts available. Switching it on stamps `enabledAt`, which is what keeps the
 * leads that came in while it was off from being handed out now.
 */
export function withSavedSettings(
  config: RotationConfig,
  input: { enabled: boolean; members: string[]; excludedTabs: string[] },
  now: Date,
): RotationConfig {
  const before = new Map(config.members.map((m) => [m.userId, m]));
  const excludedTabs: string[] = [];
  const seen = new Set<string>();
  for (const t of input.excludedTabs) {
    const key = campaignKey(t);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    excludedTabs.push(t.trim());
  }
  const at = now.toISOString();
  return {
    enabled: input.enabled,
    enabledAt: input.enabled && !config.enabled ? at : config.enabledAt,
    members: input.members.map((userId) => before.get(userId) ?? { userId, paused: false, pausedUntil: null }),
    excludedTabs,
    updatedAt: at,
    settingsUpdatedAt: at,
  };
}

/**
 * Change the stored config under its lock: read it inside the transaction,
 * apply `change`, write it back. `change` may throw (an HttpError for a stale
 * save, say) to abandon the write.
 */
export async function updateRotationConfig(
  source: string,
  change: (current: RotationConfig) => RotationConfig,
  userId: string | null,
): Promise<RotationConfig> {
  return prisma.$transaction(async (tx) => {
    await advisoryLock(tx, CONFIG_LOCK);
    const row = await tx.appSetting.findUnique({ where: { key: SHEET_LEADS_ROTATION_KEY }, select: { value: true } });
    const next = change(parseRotationConfig(row?.value, source));
    const value = writeEntry(row?.value, source, next);
    await tx.appSetting.upsert({
      where: { key: SHEET_LEADS_ROTATION_KEY },
      create: { key: SHEET_LEADS_ROTATION_KEY, value, updatedById: userId },
      update: { value, updatedById: userId },
    });
    return next;
  }, TX_OPTS);
}

/** Members who can take a lead right now: an active L1/L2 who can sign in (isActiveBde), and not paused. */
export function eligibleMembers(
  config: RotationConfig,
  users: { id: string; isActive: boolean; leadPulseRole: { active: boolean; role: string } | null }[],
  now: Date,
): Set<string> {
  const byId = new Map(users.map((u) => [u.id, u]));
  return new Set(config.members.filter((m) => isActiveBde(byId.get(m.userId) ?? null) && !isPausedNow(m, now)).map((m) => m.userId));
}

// ── deciding & picking ──────────────────────────────────────────────────────

export type RotationDecision =
  /** Nobody owns it: the next consultant in turn. */
  | "assign"
  /** Its owner is no longer an active BDE (left, or off the roster): the next consultant takes it over. */
  | "take_over"
  /** An active consultant owns it — whatever its stage. Their re-enquiry task tells them. */
  | "keep"
  /** Study Abroad has its own specialists; the round-robin's general consultants don't take it. */
  | "skip_study_abroad"
  /**
   * Already won (Enrolled): a customer, not a lead to hand out. A repeat
   * enquiry from them is for whoever looks after enrolled candidates, not the
   * next consultant in turn — even when their old consultant has left.
   */
  | "skip_won";

/**
 * What the round-robin does with one lead. Deliberately narrower than a tab
 * rule's decideRoute: a tab rule is an admin saying "this tab is THIS person's",
 * so it may take a Re-marketing lead from an active consultant. The round-robin
 * only ever fills a gap — an active owner always keeps their lead.
 */
export function decideRotation(lead: {
  ownerId: string | null;
  ownerIsActiveBde: boolean;
  isStudyAbroad: boolean;
  /** The lead's stage is a won one (kind "won", i.e. Enrolled). */
  isWon?: boolean;
}): RotationDecision {
  if (lead.ownerId && lead.ownerIsActiveBde) return "keep";
  if (lead.isWon) return "skip_won";
  if (lead.isStudyAbroad) return "skip_study_abroad";
  return lead.ownerId ? "take_over" : "assign";
}

export type RotationPick =
  | {
      leadId: string;
      userId: string;
      /** The turn number this pick spent, and the member's entry before it — what refundPick puts back. */
      seq: number;
      prev: { seq: number; at: string | null } | null;
    }
  | { leadId: string; userId: null; reason: "noOneEligible" | "onlyExcludedEligible" };

/**
 * Pick a consultant for each lead, in order. Pure.
 *
 * Each lead goes to the eligible member whose last lead is oldest (lowest
 * `last` value; never had one = 0), ties broken by the members' order — so with
 * A, B, C, D it runs A, B, C, D, A, B… and carries on across batches. A member
 * the lead must skip (its last central-pool owner) keeps their turn for the next
 * lead. Someone newly added, or back from a pause, has the oldest value and so
 * gets the next lead — one, after which they are back in step, not a burst to
 * "catch up". When nobody can take a lead the turn order doesn't move.
 *
 * The returned state keeps every entry it was given, including those of
 * people no longer in the list: a run working from a member list read a
 * moment before an admin's save must not wipe the history of someone the save
 * just added (they would get a second "newcomer" lead). Only current members
 * are ever picked; a left-over entry is a few bytes, and if that person is
 * added back they simply carry on from it.
 */
export function planRotation(input: {
  members: readonly string[];
  eligible: ReadonlySet<string>;
  state: RotationState;
  leads: readonly { leadId: string; exclude: string | null }[];
  now: Date;
}): { picks: RotationPick[]; state: RotationState } {
  const last: RotationState["last"] = {};
  let seq = input.state.seq;
  for (const [m, v] of Object.entries(input.state.last)) {
    if (m === "__proto__") continue;
    last[m] = { ...v };
    if (v.seq > seq) seq = v.seq;
  }
  const eligible = input.members.filter((m) => input.eligible.has(m));
  const at = input.now.toISOString();

  const picks: RotationPick[] = [];
  for (const lead of input.leads) {
    const candidates = eligible.filter((m) => m !== lead.exclude);
    if (candidates.length === 0) {
      picks.push({ leadId: lead.leadId, userId: null, reason: eligible.length ? "onlyExcludedEligible" : "noOneEligible" });
      continue;
    }
    let best = candidates[0];
    let bestSeq = last[best]?.seq ?? 0;
    for (const m of candidates.slice(1)) {
      const s = last[m]?.seq ?? 0;
      if (s < bestSeq) {
        best = m;
        bestSeq = s;
      }
    }
    const prev = last[best] ? { ...last[best] } : null;
    seq += 1;
    last[best] = { seq, at };
    picks.push({ leadId: lead.leadId, userId: best, seq, prev });
  }
  return { picks, state: { seq, last } };
}

/**
 * Take the next turns for one chunk of leads, under the state lock: read the
 * state, plan, write it back. The turns are spent here, before assigning, so
 * two batches running at once never pick the same consultant for the same
 * turn. Writes only when it actually picked someone.
 *
 * The config is read again here too, because a run (the sweep, a big batch)
 * can outlast an admin's save or a pause: someone removed or paused since the
 * run started gets no more of its leads, and if the round-robin was switched
 * off meanwhile nothing is reserved (`off`). Someone ADDED since then simply
 * waits for the next run, which has checked they can take leads.
 */
async function reservePicks(
  source: string,
  members: string[],
  eligible: ReadonlySet<string>,
  leads: { leadId: string; exclude: string | null }[],
  now: Date,
): Promise<{ off: boolean; picks: RotationPick[] }> {
  return prisma.$transaction(async (tx) => {
    await advisoryLock(tx, STATE_LOCK);
    const cfgRow = await tx.appSetting.findUnique({ where: { key: SHEET_LEADS_ROTATION_KEY }, select: { value: true } });
    const current = parseRotationConfig(cfgRow?.value, source);
    if (!current.enabled) return { off: true, picks: [] };
    const inRun = new Set(members);
    const live = current.members.filter((m) => inRun.has(m.userId));
    const liveEligible = new Set(live.filter((m) => eligible.has(m.userId) && !isPausedNow(m, now)).map((m) => m.userId));

    const row = await tx.appSetting.findUnique({ where: { key: SHEET_LEADS_ROTATION_STATE_KEY }, select: { value: true } });
    const plan = planRotation({
      members: live.map((m) => m.userId),
      eligible: liveEligible,
      state: parseRotationState(row?.value, source),
      leads,
      now,
    });
    if (plan.picks.some((p) => p.userId)) {
      const value = writeEntry(row?.value, source, plan.state);
      await tx.appSetting.upsert({
        where: { key: SHEET_LEADS_ROTATION_STATE_KEY },
        create: { key: SHEET_LEADS_ROTATION_STATE_KEY, value },
        update: { value },
      });
    }
    return { off: false, picks: plan.picks };
  }, TX_OPTS);
}

/**
 * Give back a turn that was reserved but didn't become an assignment (a person
 * assigned the lead first, or the assignment failed), so that consultant gets
 * the next lead instead of losing their place. Only when their entry still
 * holds the turn just spent — if they've had a later lead since, leave it.
 * Best-effort: a failure here costs one turn, never a lead.
 */
async function refundPick(source: string, pick: { userId: string; seq: number; prev: { seq: number; at: string | null } | null }) {
  try {
    await prisma.$transaction(async (tx) => {
      await advisoryLock(tx, STATE_LOCK);
      const row = await tx.appSetting.findUnique({ where: { key: SHEET_LEADS_ROTATION_STATE_KEY }, select: { value: true } });
      const state = parseRotationState(row?.value, source);
      if (state.last[pick.userId]?.seq !== pick.seq) return;
      const last: RotationState["last"] = {};
      for (const [m, v] of Object.entries(state.last)) if (m !== pick.userId) last[m] = v;
      if (pick.prev) last[pick.userId] = pick.prev;
      await tx.appSetting.update({
        where: { key: SHEET_LEADS_ROTATION_STATE_KEY },
        data: { value: writeEntry(row?.value, source, { seq: state.seq, last }) },
      });
    }, TX_OPTS);
  } catch (e) {
    logger.warn("sheet_rotation_refund_failed", { source, userId: pick.userId, message: e instanceof Error ? e.message : String(e) });
  }
}

/** The timeline's "Assigned to X — …" tail for a round-robin assignment. */
export function rotationVia(source: string, decision: "assign" | "take_over"): string {
  const base = `${ROTATION_SOURCES[source]?.label ?? source} round-robin`;
  return decision === "assign" ? base : `${base}, because its owner is no longer an active BDE`;
}

// ── applying ────────────────────────────────────────────────────────────────

/** One lead a batch (or the sweep) offers the round-robin. */
export type RotationTarget = {
  leadId: string;
  /** The row's own date (null = undated, read as now). Judged against rotationFloor. */
  occurredAt: Date | null;
  /** A lead the batch created, or an existing lead a candidate re-enquired on. */
  kind: "new" | "reinquiry";
};

export type RotationOutcome = {
  /** Unowned leads given to the next consultant. */
  assigned: number;
  /** Leads moved from an owner who is no longer an active BDE. */
  takenOver: number;
  /** Re-enquiries on a lead an active consultant owns — left with them. */
  leftWithOwner: number;
  /** Existing Study Abroad leads — not the round-robin's to hand out. */
  skippedStudyAbroad: number;
  /** Leads already won (Enrolled) — customers, not leads to hand out. */
  skippedWon: number;
  /** Dated before the round-robin was switched on, or more than a day ago. */
  tooOld: number;
  /** Nobody in the round-robin could take a lead (all paused, or none an active BDE). */
  noOneEligible: number;
  /** The only consultant available was the one the lead must skip (its last central-pool owner). */
  onlyExcludedEligible: number;
  /** Someone assigned the lead between our read and our write — theirs stands. */
  changedMeanwhile: number;
  /** Not reached inside the time / lead budget. New leads are picked up by the sweep. */
  deferred: number;
  /** The assignment went wrong (logged); the lead stays unassigned for a person. */
  failed: number;
};

export function emptyRotationOutcome(): RotationOutcome {
  return {
    assigned: 0,
    takenOver: 0,
    leftWithOwner: 0,
    skippedStudyAbroad: 0,
    skippedWon: 0,
    tooOld: 0,
    noOneEligible: 0,
    onlyExcludedEligible: 0,
    changedMeanwhile: 0,
    deferred: 0,
    failed: 0,
  };
}

/**
 * Hand one batch's leads out in turn.
 *
 * 1. One decision per lead (the first mention wins), and backlog left alone
 *    (rotationFloor).
 * 2. decideRotation on the lead as it is now.
 * 3. Who can take a lead: members who are an active BDE and not paused; a lead
 *    revived from the central pool skips its previous owner (the Sales SOP rule
 *    assignLeadTo also enforces).
 * 4. In chunks of ten: reserve the chunk's turns under the lock, then assign each
 *    lead through assignLeadTo, which refuses (owner_changed) if a person got
 *    there first. No new chunk starts once `budgetMs` has passed or `maxPicks`
 *    leads have been picked; the rest are counted `deferred`.
 * 5. The Marketing Admin gets one bell per lead nobody could be given — except
 *    when everyone is paused on purpose, which is a hold, not a problem: the
 *    sweep places those leads as soon as someone is back.
 *
 * Never throws — a throw here would fail the sheet batch and stall the tab. A
 * lead that isn't placed simply stays unassigned, which is where it would have
 * been without the round-robin.
 */
export async function applyRotation(opts: {
  source: string;
  /** The tab, for the logs. */
  tabLabel: string;
  targets: RotationTarget[];
  now?: Date;
  budgetMs?: number;
  maxPicks?: number;
  /** The config the caller already read; omitted = read it here. */
  config?: RotationConfig;
  /**
   * Ring the bell when placing a NEW lead fails. Off inside the webhook, because
   * the sweep retries those within minutes; on in the sweep, whose failure means
   * a person has to step in. A failed re-enquiry always rings (the sweep never
   * retries those).
   */
  bellFailedNew?: boolean;
}): Promise<RotationOutcome> {
  const startedAt = Date.now();
  const now = opts.now ?? new Date();
  const budgetMs = opts.budgetMs ?? INLINE_ROTATION_BUDGET_MS;
  const maxPicks = opts.maxPicks ?? INLINE_ROTATION_MAX_PICKS;
  const outcome = emptyRotationOutcome();

  const byLead = new Map<string, RotationTarget>();
  for (const t of opts.targets) if (!byLead.has(t.leadId)) byLead.set(t.leadId, t);
  if (byLead.size === 0) return outcome;

  // Every lead is counted exactly once; whatever isn't counted when something
  // unexpected throws is counted as failed.
  const settled = new Set<string>();
  const names = new Map<string, string | null>();
  const unplaced: RotationUnplacedLead[] = [];
  const settle = (leadId: string, key: keyof RotationOutcome) => {
    if (settled.has(leadId)) return;
    settled.add(leadId);
    outcome[key]++;
  };
  const bell = (leadId: string, reason: RotationUnplacedLead["reason"]) =>
    unplaced.push({ leadId, candidateName: names.get(leadId) ?? null, reason });
  const bellFailed = (leadId: string) => {
    if (byLead.get(leadId)?.kind === "reinquiry" || opts.bellFailedNew) bell(leadId, "failed");
  };

  const run = async () => {
    const config = opts.config ?? (await getSheetRotation(opts.source));
    if (!config.enabled) {
      // Switched off between the caller's check and now: leave the batch as it is.
      for (const id of byLead.keys()) settled.add(id);
      return;
    }

    const floor = rotationFloor(config, now).getTime();
    const fresh: RotationTarget[] = [];
    for (const t of byLead.values()) {
      if ((t.occurredAt ?? now).getTime() < floor) settle(t.leadId, "tooOld");
      else fresh.push(t);
    }
    if (fresh.length === 0) return;

    const leads = await prisma.lead.findMany({
      where: { id: { in: fresh.map((t) => t.leadId) } },
      select: {
        id: true,
        candidateName: true,
        assignedToId: true,
        assignedTo: { select: { isActive: true, leadPulseRole: { select: { active: true, role: true } } } },
        service: { select: { isStudyAbroad: true } },
        status: { select: { kind: true } },
      },
    });
    const leadById = new Map(leads.map((l) => [l.id, l]));
    type Place = { leadId: string; ownerId: string | null; decision: "assign" | "take_over"; kind: RotationTarget["kind"]; exclude: string | null };
    const toPlace: Place[] = [];
    for (const t of fresh) {
      const lead = leadById.get(t.leadId);
      if (!lead) {
        settled.add(t.leadId); // deleted since the batch saw it — nothing to place
        continue;
      }
      names.set(lead.id, lead.candidateName);
      const decision = decideRotation({
        ownerId: lead.assignedToId,
        ownerIsActiveBde: isActiveBde(lead.assignedTo),
        isStudyAbroad: !!lead.service?.isStudyAbroad,
        isWon: lead.status?.kind === "won",
      });
      if (decision === "keep") settle(lead.id, "leftWithOwner");
      else if (decision === "skip_study_abroad") settle(lead.id, "skippedStudyAbroad");
      else if (decision === "skip_won") settle(lead.id, "skippedWon");
      else toPlace.push({ leadId: lead.id, ownerId: lead.assignedToId, decision, kind: t.kind, exclude: null });
    }
    if (toPlace.length === 0) return;

    const memberIds = config.members.map((m) => m.userId);
    const [users, poolOwners] = await Promise.all([
      memberIds.length
        ? prisma.user.findMany({
            where: { id: { in: memberIds } },
            select: { id: true, isActive: true, leadPulseRole: { select: { active: true, role: true } } },
          })
        : Promise.resolve([]),
      // Only an unowned lead can be a central-pool revival (assignLeadTo checks the same).
      lastCentralPoolOwners(toPlace.filter((p) => !p.ownerId).map((p) => p.leadId)),
    ]);
    const eligible = eligibleMembers(config, users, now);
    // A deliberate hold: everyone who COULD take leads is paused. Members who
    // have left (listed as "Not an active BDE") don't count either way.
    const userById = new Map(users.map((u) => [u.id, u]));
    const activeMembers = config.members.filter((m) => isActiveBde(userById.get(m.userId) ?? null));
    const allPaused = activeMembers.length > 0 && activeMembers.every((m) => isPausedNow(m, now));

    // Leads nobody can take are settled here, without a transaction or a turn.
    const placeable: Place[] = [];
    for (const p of toPlace) {
      p.exclude = p.ownerId ? null : poolOwners.get(p.leadId) ?? null;
      if ([...eligible].some((m) => m !== p.exclude)) placeable.push(p);
      else if (eligible.size > 0) {
        settle(p.leadId, "onlyExcludedEligible");
        bell(p.leadId, "unavailable");
      } else {
        settle(p.leadId, "noOneEligible");
        if (!allPaused) bell(p.leadId, "unavailable");
      }
    }

    let picked = 0;
    let i = 0;
    while (i < placeable.length) {
      if (picked >= maxPicks || (i > 0 && Date.now() - startedAt >= budgetMs)) {
        for (const p of placeable.slice(i)) {
          settle(p.leadId, "deferred");
          // A new lead is the sweep's to retry; a re-enquiry isn't (the sweep
          // only looks at never-assigned leads), so a person has to hear of it.
          if (p.kind === "reinquiry") bell(p.leadId, "failed");
        }
        break;
      }
      const chunk = placeable.slice(i, i + Math.min(ROTATION_CHUNK, maxPicks - picked));
      i += chunk.length;

      let picks: RotationPick[];
      try {
        const res = await reservePicks(opts.source, memberIds, eligible, chunk.map((p) => ({ leadId: p.leadId, exclude: p.exclude })), now);
        if (res.off) {
          // Switched off while this ran: leave the rest exactly as they are.
          for (const p of placeable.slice(i - chunk.length)) settled.add(p.leadId);
          break;
        }
        picks = res.picks;
      } catch (e) {
        logger.warn("sheet_rotation_reserve_failed", {
          source: opts.source,
          campaign: opts.tabLabel,
          leads: chunk.length,
          message: e instanceof Error ? e.message : String(e),
        });
        for (const p of chunk) {
          settle(p.leadId, "failed");
          bellFailed(p.leadId);
        }
        continue;
      }
      picked += chunk.length;

      const byId = new Map(chunk.map((p) => [p.leadId, p]));
      for (const pick of picks) {
        const p = byId.get(pick.leadId);
        if (!p) continue;
        if (pick.userId === null) {
          settle(p.leadId, pick.reason);
          if (pick.reason === "onlyExcludedEligible" || !allPaused) bell(p.leadId, "unavailable");
          continue;
        }
        try {
          await assignLeadTo(p.leadId, pick.userId, null, {
            via: rotationVia(opts.source, p.decision),
            rotation: opts.source,
            expectOwnerId: p.ownerId,
          });
          settle(p.leadId, p.decision === "assign" ? "assigned" : "takenOver");
        } catch (e) {
          // The turn was reserved but not used: give it back.
          await refundPick(opts.source, pick);
          if (e instanceof HttpError && e.code === "owner_changed") {
            settle(p.leadId, "changedMeanwhile");
            continue;
          }
          settle(p.leadId, "failed");
          bellFailed(p.leadId);
          logger.warn("sheet_rotation_assign_failed", {
            leadId: p.leadId,
            userId: pick.userId,
            decision: p.decision,
            message: e instanceof Error ? e.message : String(e),
          });
        }
      }
    }
  };

  try {
    await run();
  } catch (e) {
    logger.warn("sheet_rotation_failed", {
      source: opts.source,
      campaign: opts.tabLabel,
      message: e instanceof Error ? e.message : String(e),
    });
    for (const id of byLead.keys()) {
      if (settled.has(id)) continue;
      settle(id, "failed");
      bellFailed(id);
    }
  }

  await notifyRotationUnplaced(unplaced);
  // Ids and counts only — no candidate or consultant names in the logs.
  logger.info("sheet_rotation_applied", { source: opts.source, campaign: opts.tabLabel, ...outcome });
  return outcome;
}

// ── recovery sweep ──────────────────────────────────────────────────────────

export type RotationSweepResult = {
  ran: boolean;
  /** Why it didn't run. */
  reason?: "off" | "no_members" | "routes_unreadable" | "no_default_status" | "error";
  candidates: number;
  outcome?: RotationOutcome;
};

/**
 * Place the Meta sheet leads the webhook didn't: a batch that ran out of time,
 * a DB blip mid-batch, or leads that came in while every member was paused.
 * Runs every five minutes (cron/meta-rotation).
 *
 * A candidate is exactly a lead the webhook would have offered and nobody has
 * touched since: unowned, from a "Meta: <tab>" sheet batch (not the Meta
 * reconcile tool), still in the stage the import gave it, never assigned or
 * unassigned by anyone, not Study Abroad, dated within rotationFloor, from a
 * tab the round-robin covers (no tab rule, not left out), and imported more
 * than SWEEP_GRACE_MS ago. Anything a person has already acted on — marked
 * Duplicate or Invalid, assigned and taken back — is theirs, not the sweep's.
 *
 * Sits the run out when the tab rules can't be read, for the reason
 * getSheetRoutesOrNull gives. Never throws.
 */
export async function runRotationSweep(now: Date = new Date()): Promise<RotationSweepResult> {
  const source = META_ROTATION_SOURCE;
  const meta = ROTATION_SOURCES[source];
  try {
    const config = await getSheetRotation(source);
    if (!config.enabled) return { ran: false, reason: "off", candidates: 0 };
    if (config.members.length === 0) return { ran: false, reason: "no_members", candidates: 0 };
    const routes = await getSheetRoutesOrNull();
    if (routes === null) return { ran: false, reason: "routes_unreadable", candidates: 0 };
    const defStatus = await resolveDefaultStatus();
    if (!defStatus) return { ran: false, reason: "no_default_status", candidates: 0 };

    const where: Prisma.LeadWhereInput = {
      assignedToId: null,
      statusId: defStatus.id,
      source: { code: meta.sourceCode },
      createdAt: { gte: rotationFloor(config, now) },
      importBatch: {
        fileName: { startsWith: `${meta.label}: ` },
        createdAt: { lt: new Date(now.getTime() - SWEEP_GRACE_MS) },
      },
      activities: { none: { type: { in: ["ASSIGNED", "REASSIGNED", "UNASSIGNED"] } } },
      OR: [{ serviceId: null }, { service: { isStudyAbroad: false } }],
    };
    // Tab rules and the "Not in round-robin" list match tab names by
    // campaignKey (Meta's stray double spaces), which SQL can't — so find the
    // tabs that have candidates, decide each here, then fetch from those only.
    // Filtering after a capped fetch instead would let a pile of left-out-tab
    // leads crowd every real candidate out of the 50.
    const tabs = await prisma.lead.findMany({ where, distinct: ["campaign"], select: { campaign: true } });
    const covered = tabs
      .map((t) => t.campaign)
      .filter((c): c is string => !!c && !findSheetRoute(routes, source, c) && !isTabExcluded(config, c));
    if (covered.length === 0) return { ran: true, candidates: 0 };

    const leads = await prisma.lead.findMany({
      where: { ...where, campaign: { in: covered } },
      orderBy: { createdAt: "asc" },
      take: SWEEP_LIMIT,
      select: { id: true, createdAt: true },
    });
    if (leads.length === 0) return { ran: true, candidates: 0 };

    const outcome = await applyRotation({
      source,
      tabLabel: "recovery sweep",
      targets: leads.map((l) => ({ leadId: l.id, occurredAt: l.createdAt, kind: "new" as const })),
      now,
      budgetMs: SWEEP_BUDGET_MS,
      maxPicks: SWEEP_LIMIT,
      config,
      bellFailedNew: true,
    });
    return { ran: true, candidates: leads.length, outcome };
  } catch (e) {
    logger.warn("sheet_rotation_sweep_failed", { message: e instanceof Error ? e.message : String(e) });
    return { ran: false, reason: "error", candidates: 0 };
  }
}

// ── status (CRM → Settings card and the Leads page strip) ───────────────────

export type RotationMemberStatus = "available" | "paused_today" | "paused" | "not_active_bde";

export type RotationStatusMember = {
  userId: string;
  displayName: string;
  role: "l1" | "l2" | (string & {});
  status: RotationMemberStatus;
  /** When a "Pause for today" ends; null otherwise. */
  pausedUntil: string | null;
  /** Gets the next lead, if it isn't one they must skip. */
  nextUp: boolean;
  /** When the round-robin last gave them a lead. */
  lastAt: string | null;
  /** Round-robin leads today (IST) and over the last 7 IST days, today included. */
  today: number;
  week: number;
};

export type RotationBdeOption = { userId: string; displayName: string; role: string };

/** What GET /api/crm/rotation returns (and every POST, after its change). */
export type RotationStatus = {
  source: RotationSource;
  enabled: boolean;
  enabledAt: string | null;
  /** The last admin save — send it back as `expectedUpdatedAt` when saving. Pauses don't move it. */
  updatedAt: string | null;
  /** May change members, on/off and the tabs left out (CRM settings). Pause / resume only needs canAssign. */
  canManage: boolean;
  members: RotationStatusMember[];
  excludedTabs: string[];
  /** Meta tabs with their own "Auto-assign by tab" rule — not in the round-robin. */
  ruledTabs: string[];
  /**
   * An "All tabs" Meta rule: it takes every Meta lead no named-tab rule takes,
   * so the round-robin has nothing left to hand out while it exists.
   */
  allTabsRule: { assigneeName: string } | null;
  /** Meta tabs seen with no rule and not left out — the round-robin hands these out. */
  uncoveredTabs: string[];
  /** Sheet Meta leads from the round-robin's tabs, last 24 h, still unowned. */
  waitingUnassigned: number;
  /** Not recorded yet — always null for now. */
  lastRun: { at: string; outcome: RotationOutcome } | null;
  /** Only for canManage: who can be added, and the Meta tabs seen. */
  options?: { bdes: RotationBdeOption[]; tabs: string[] };
};

/**
 * Per consultant, how many round-robin leads they got today and over the last
 * seven days, on the India calendar. Pure — the rows are ASSIGNED/REASSIGNED
 * entries carrying the `rotation` mark (see assignLeadTo).
 */
export function countRotationAssignments(
  rows: { metadata: unknown; occurredAt: Date }[],
  now: Date,
): Map<string, { today: number; week: number }> {
  const today = istDayKey(now);
  const weekStart = istDayKeyFrom(now, -6);
  const out = new Map<string, { today: number; week: number }>();
  for (const r of rows) {
    const to = asObject(r.metadata)?.toUserId;
    if (typeof to !== "string") continue;
    const day = istDayKey(r.occurredAt);
    if (!day || day < weekStart || day > today) continue;
    const c = out.get(to) ?? { today: 0, week: 0 };
    c.week++;
    if (day === today) c.today++;
    out.set(to, c);
  }
  return out;
}

/** The instant 00:00 IST six days before `now`'s IST day — the start of the "7 days" count. */
export function rotationWeekStart(now: Date): Date {
  return istDayStart(istDayKey(now), -6)!;
}
