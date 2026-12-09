/**
 * WhatsApp details auto-ask ("chase") — the pure rules, pinned by
 * tests/crm-wa-chase.test.ts.
 *
 * When a number the CRM has never seen messages the company WhatsApp, the
 * mirror creates a lead named after the number (src/lib/wa/mirror.ts). This
 * asks that candidate for what the lead is missing:
 *
 *   Day 0   an immediate free-text ask for name, email and qualification —
 *           legal without a template, because she wrote to us seconds ago;
 *   then    up to three approved templates, one every `gapHours` (default two
 *           days), sent inside her daytime window;
 *   finally with no reply `graceHours` after the last one, the lead moves to a
 *           configured stage ("Contacted but not connected").
 *
 * Any reply ends the chase — a person picks the conversation up from there —
 * and the details in it fill the lead's blanks. A partial answer gets one
 * free-text "could you also share …", a complete one a thank-you.
 *
 * Like Instagram's auto-ask (src/lib/ig/auto-ask.ts) everything leans toward
 * silence: an automated message speaks as DESMA in a conversation a person
 * may already be having. The chase stops for good when anyone on the team
 * replies on WhatsApp, logs a call, or moves the lead's stage.
 *
 * Database work: ./crm-wa-chase-data.ts. Model: WaDetailsChase.
 */
import { fillTemplate } from "./crm";

// ── Settings ────────────────────────────────────────────────────────────────

export const WA_CHASE_ENABLED_KEY = "wa_chase_enabled";
export const WA_CHASE_INTRO_KEY = "wa_chase_intro";
export const WA_CHASE_MISSING_KEY = "wa_chase_missing";
export const WA_CHASE_THANKS_KEY = "wa_chase_thanks";
/** JSON array of approved templates, `name:language`, one per follow-up, in order. */
export const WA_CHASE_TEMPLATES_KEY = "wa_chase_templates";
export const WA_CHASE_GAP_HOURS_KEY = "wa_chase_gap_hours";
export const WA_CHASE_GRACE_HOURS_KEY = "wa_chase_grace_hours";
/** CrmLeadStatus id the lead moves to when nobody replied. */
export const WA_CHASE_TARGET_STATUS_KEY = "wa_chase_target_status";

export const WA_CHASE_SETTING_KEYS = [
  WA_CHASE_ENABLED_KEY,
  WA_CHASE_INTRO_KEY,
  WA_CHASE_MISSING_KEY,
  WA_CHASE_THANKS_KEY,
  WA_CHASE_TEMPLATES_KEY,
  WA_CHASE_GAP_HOURS_KEY,
  WA_CHASE_GRACE_HOURS_KEY,
  WA_CHASE_TARGET_STATUS_KEY,
] as const;

export const WA_CHASE_MAX_FOLLOW_UPS = 3;
export const DEFAULT_WA_CHASE_GAP_HOURS = 48;
export const DEFAULT_WA_CHASE_GRACE_HOURS = 48;
/** Hours, so a test run can use 1 instead of waiting two days. */
export const WA_CHASE_MIN_HOURS = 1;
export const WA_CHASE_MAX_HOURS = 168;

/**
 * A due follow-up this late was not delayed by quiet hours or the contact
 * limit — the chase was switched off for a while. Messaging a candidate who
 * wrote a week ago "reminder 2 of 3" reads as a robot gone wrong, so it stops.
 */
export const WA_CHASE_STALE_HOURS = 72;

/** Replies keep filling the lead's blanks for this long after the first one. */
export const WA_CHASE_FILL_WINDOW_DAYS = 7;

export const DEFAULT_WA_CHASE_INTRO =
  "Hi! Thank you for contacting DESMA International 😊\n" +
  "So that our counsellor can guide you, please reply with your:\n" +
  "1. Full name\n2. Email ID\n3. Qualification (e.g. GNM, BSc Nursing)";
export const DEFAULT_WA_CHASE_MISSING = "Thank you {first_name}! Could you also share your {missing}?";
export const DEFAULT_WA_CHASE_THANKS =
  "Thank you {first_name}! We've received your details. A DESMA counsellor will contact you soon.";

export type WaChaseConfig = {
  enabled: boolean;
  intro: string;
  missingAsk: string;
  thanks: string;
  /** One approved template per follow-up, in order. Empty = no follow-ups configured. */
  templates: string[];
  gapHours: number;
  graceHours: number;
  targetStatusId: string | null;
};

function hoursOr(raw: string | null | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= WA_CHASE_MIN_HOURS && n <= WA_CHASE_MAX_HOURS ? n : fallback;
}

/** `name:language` lines, blanks dropped, at most WA_CHASE_MAX_FOLLOW_UPS. */
export function parseTemplateList(raw: string | null | undefined): string[] {
  let list: unknown = null;
  try {
    list = JSON.parse(raw ?? "null");
  } catch {
    list = null;
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean)
    .slice(0, WA_CHASE_MAX_FOLLOW_UPS);
}

export function parseWaChaseConfig(raw: Partial<Record<string, string | null>>): WaChaseConfig {
  return {
    enabled: raw[WA_CHASE_ENABLED_KEY] === "1",
    intro: raw[WA_CHASE_INTRO_KEY]?.trim() || DEFAULT_WA_CHASE_INTRO,
    missingAsk: raw[WA_CHASE_MISSING_KEY]?.trim() || DEFAULT_WA_CHASE_MISSING,
    thanks: raw[WA_CHASE_THANKS_KEY]?.trim() || DEFAULT_WA_CHASE_THANKS,
    templates: parseTemplateList(raw[WA_CHASE_TEMPLATES_KEY]),
    gapHours: hoursOr(raw[WA_CHASE_GAP_HOURS_KEY], DEFAULT_WA_CHASE_GAP_HOURS),
    graceHours: hoursOr(raw[WA_CHASE_GRACE_HOURS_KEY], DEFAULT_WA_CHASE_GRACE_HOURS),
    targetStatusId: raw[WA_CHASE_TARGET_STATUS_KEY]?.trim() || null,
  };
}

/**
 * What stops the chase from being switched on, in words an admin can act on.
 * Without follow-up templates or a target stage it would ask once and then sit
 * forever, so neither may be missing while it is on.
 */
export function waChaseConfigProblems(
  cfg: Pick<WaChaseConfig, "templates" | "targetStatusId">,
  ctx: {
    targetStage: { label: string; active: boolean; actionOnly: boolean } | null;
    /** Templates in the list that DesGro does not know as approved. */
    unapprovedTemplates: string[];
  },
): string[] {
  const out: string[] = [];
  if (cfg.templates.length === 0) out.push("Choose at least one approved follow-up template.");
  if (ctx.unapprovedTemplates.length) {
    out.push(`Not an approved template: ${ctx.unapprovedTemplates.join(", ")}.`);
  }
  if (!cfg.targetStatusId || !ctx.targetStage) {
    out.push("Choose the stage a lead moves to when nobody replies.");
  } else if (!ctx.targetStage.active) {
    out.push(`The stage "${ctx.targetStage.label}" is inactive.`);
  } else if (ctx.targetStage.actionOnly) {
    out.push(`"${ctx.targetStage.label}" is set only by an action (Set deal / Enroll), so a lead can't be moved there.`);
  }
  return out;
}

// ── The details ─────────────────────────────────────────────────────────────

/** What the chase asks for. The phone is never one: WhatsApp already gave it. */
export type ChaseField = "name" | "email" | "qualification";

const FIELD_WORDS: Record<ChaseField, string> = {
  name: "full name",
  email: "email ID",
  qualification: "qualification",
};

/** "email ID", "full name and email ID", "full name, email ID and qualification". */
export function describeChaseFields(fields: ChaseField[]): string {
  const words = fields.map((f) => FIELD_WORDS[f]);
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/**
 * Is this the name the mirror gave the lead — its own phone number — rather
 * than one anybody typed? Compared on digits, so "+91 98765 43210" typed in by
 * hand counts as the number too.
 */
export function isPlaceholderName(candidateName: string | null | undefined, phoneE164: string | null | undefined): boolean {
  const name = (candidateName ?? "").trim();
  if (!name) return true;
  const digits = name.replace(/\D/g, "");
  if (!/^[+\d\s\-().]+$/.test(name)) return false;
  const phoneDigits = (phoneE164 ?? "").replace(/\D/g, "");
  return digits.length >= 7 && (!phoneDigits || phoneDigits.endsWith(digits) || digits.endsWith(phoneDigits));
}

/** Which details the lead still lacks, in the order a person would ask. */
export function missingChaseFields(lead: {
  candidateName: string | null;
  phoneE164: string | null;
  email: string | null;
  qualificationId: string | null;
}): ChaseField[] {
  const out: ChaseField[] = [];
  if (isPlaceholderName(lead.candidateName, lead.phoneE164)) out.push("name");
  if (!lead.email?.trim()) out.push("email");
  if (!lead.qualificationId) out.push("qualification");
  return out;
}

/** First word of a real name, or null while the lead is still named after its number. */
export function greetingName(candidateName: string | null | undefined, phoneE164: string | null | undefined): string | null {
  if (isPlaceholderName(candidateName, phoneE164)) return null;
  const first = (candidateName ?? "").trim().split(/\s+/)[0] ?? "";
  if (!first) return null;
  return first[0].toUpperCase() + first.slice(1).toLowerCase();
}

/**
 * Fill a wording. `{first_name}` (also `{name}`) and `{missing}` are the merge
 * fields; an empty name leaves no stray space before punctuation ("Thank you !").
 */
export function renderChaseText(template: string, vars: { firstName: string | null; missing: ChaseField[] }): string {
  const filled = fillTemplate(template, {
    first_name: vars.firstName?.trim() || "",
    name: vars.firstName?.trim() || "",
    missing: describeChaseFields(vars.missing),
  });
  return filled
    .replace(/[ \t]+([!?.,])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * Parameters for a follow-up template. Only `{{1}}` is supported, and it is the
 * candidate's first name ("there" until we know it): the lead has nothing else
 * worth saying yet. A template without variables gets none — Meta rejects a
 * send whose parameters the template does not declare.
 */
export function followUpTemplateParams(templateBody: string | null | undefined, firstName: string | null): Record<string, string> {
  if (!templateBody || !/\{\{\s*1\s*\}\}/.test(templateBody)) return {};
  return { "1": firstName?.trim() || "there" };
}

/**
 * The send-policy purpose of a follow-up, from Meta's category for its
 * template. Only UTILITY is a service message; anything else (MARKETING, or a
 * category we don't know) is held to the marketing contact limit — the safe
 * side of a limit that exists to protect the number's quality rating.
 */
export function purposeForCategory(category: string | null | undefined): "marketing" | "service" {
  return (category ?? "").trim().toUpperCase() === "UTILITY" ? "service" : "marketing";
}

/** Does this template body use a variable other than {{1}}? Such a template can't be sent by the chase. */
export function hasUnsupportedVariables(templateBody: string | null | undefined): boolean {
  if (!templateBody) return false;
  for (const m of templateBody.matchAll(/\{\{\s*(\d+)\s*\}\}/g)) {
    if (m[1] !== "1") return true;
  }
  return false;
}

// ── The opening message ─────────────────────────────────────────────────────

/**
 * What to say to a brand-new contact. Her first message may already carry some
 * details (a click-to-WhatsApp greeting rarely does, a typed one sometimes
 * does): asking again for what she just wrote reads like nobody is listening,
 * so a first message that gave something is asked only for the rest, and one
 * that gave everything is thanked.
 */
export function openingMessage(input: {
  missing: ChaseField[];
  /** Her first message filled at least one field. */
  addedField: boolean;
}): "intro" | "missing" | "thanks" {
  if (input.missing.length === 0) return "thanks";
  return input.addedField ? "missing" : "intro";
}

// ── Replies ─────────────────────────────────────────────────────────────────

export type ReplyDecision = {
  /** Read the message and copy new details onto the lead. */
  fill: boolean;
  /** One automatic answer, or none. */
  send: "missing" | "thanks" | null;
};

/**
 * What a reply from the candidate does, once the chase has started.
 *
 * Every reply fills the lead's blanks while the chase is live (running, or
 * replied within the fill window). An automatic answer only follows a reply
 * that ADDED something: "what are the fees?" gets no robot — the team answers
 * that. And never once a person on the team has written in the thread.
 */
/**
 * Is a message from the candidate still read for details? While the chase runs,
 * and for WA_CHASE_FILL_WINDOW_DAYS after her first reply — long enough for
 * "I'll send my email tonight", short enough that a friend's address mentioned
 * a month later is not taken for hers.
 */
export function inFillWindow(status: string, repliedAt: Date | null, now: Date): boolean {
  if (status === "running") return true;
  if (status !== "replied") return false;
  return !repliedAt || now.getTime() - repliedAt.getTime() <= WA_CHASE_FILL_WINDOW_DAYS * 86_400_000;
}

/**
 * Is this message an answer to us, or still part of her opening? Two quick
 * messages ("Hi", then "details about Germany?") both land before our ask goes
 * out; only a message written after it ends the chase.
 */
export function isReplyToAsk(messageAt: Date, lastSentAt: Date | null): boolean {
  return !!lastSentAt && messageAt.getTime() > lastSentAt.getTime();
}

export function decideReply(s: {
  status: string;
  repliedAt: Date | null;
  now: Date;
  addedField: boolean;
  missing: ChaseField[];
  missingAskedAt: Date | null;
  thankedAt: Date | null;
  humanReplied: boolean;
}): ReplyDecision {
  if (!inFillWindow(s.status, s.repliedAt, s.now)) return { fill: false, send: null };
  if (!s.addedField || s.humanReplied) return { fill: true, send: null };
  if (s.missing.length === 0) return { fill: true, send: s.thankedAt ? null : "thanks" };
  return { fill: true, send: s.missingAskedAt ? null : "missing" };
}

// ── The sweep ───────────────────────────────────────────────────────────────

export const WA_CHASE_STOP_REASONS = {
  stage_changed: "the lead's stage was changed",
  team_replied: "someone on the team replied on WhatsApp",
  called: "a call was logged",
  opted_out: "the candidate opted out of WhatsApp messages",
  undeliverable: "WhatsApp can't deliver to this number",
  stale: "the follow-up was overdue by days (the auto-ask was switched off)",
  details_given: "the first message already had every detail",
  thread_taken: "this number's WhatsApp thread belongs to a different lead",
} as const;
export type WaChaseStopReason = keyof typeof WA_CHASE_STOP_REASONS;

export type SweepDecision =
  | { action: "wait" }
  /** She wrote after our last message and the reply hook missed it: end the chase as replied. */
  | { action: "replied" }
  | { action: "stop"; reason: WaChaseStopReason }
  /** Send follow-up `step` (1-based) of `of`. */
  | { action: "follow_up"; step: number; of: number }
  | { action: "move" };

/**
 * What a due chase does on this sweep. Stop signals come first: a human who
 * stepped in outranks any schedule.
 */
export function decideSweep(s: {
  status: string;
  sentCount: number;
  nextActionAt: Date | null;
  followUps: number;
  now: Date;
  /** An inbound message arrived after our last send. */
  candidateReplied: boolean;
  stageChanged: boolean;
  teamReplied: boolean;
  called: boolean;
  undeliverable: boolean;
}): SweepDecision {
  if (s.status !== "running" || !s.nextActionAt) return { action: "wait" };
  if (s.candidateReplied) return { action: "replied" };
  if (s.stageChanged) return { action: "stop", reason: "stage_changed" };
  if (s.teamReplied) return { action: "stop", reason: "team_replied" };
  if (s.called) return { action: "stop", reason: "called" };
  if (s.undeliverable) return { action: "stop", reason: "undeliverable" };
  if (s.nextActionAt.getTime() > s.now.getTime()) return { action: "wait" };
  if (s.now.getTime() - s.nextActionAt.getTime() > WA_CHASE_STALE_HOURS * 3_600_000) {
    return { action: "stop", reason: "stale" };
  }
  const followUpsSent = Math.max(0, s.sentCount - 1);
  if (followUpsSent < s.followUps) return { action: "follow_up", step: followUpsSent + 1, of: s.followUps };
  return { action: "move" };
}

/** When the action after this send is due: the next follow-up, or the stage move after the last one. */
export function nextActionAfterSend(sentAt: Date, isLastFollowUp: boolean, cfg: Pick<WaChaseConfig, "gapHours" | "graceHours">): Date {
  const hours = isLastFollowUp ? cfg.graceHours : cfg.gapHours;
  return new Date(sentAt.getTime() + hours * 3_600_000);
}

/**
 * Slack on the stage-clock comparison. The lead's clock is stamped when the
 * lead row is written and the chase's a moment later, possibly by different
 * clocks (database and app server); a few seconds of skew must not read as a
 * BDE moving a lead that is seconds old.
 */
export const STAGE_CLOCK_TOLERANCE_MS = 2 * 60_000;

/** Has the lead left the stage it had when the chase began? */
export function stageChangedSince(
  lead: { statusId: string; stageEnteredAt: Date | null },
  chase: { startStatusId: string; createdAt: Date },
): boolean {
  if (lead.statusId !== chase.startStatusId) return true;
  // Out and back again (A → B → A) leaves the same id; the stage clock still moved.
  return (
    !!lead.stageEnteredAt && lead.stageEnteredAt.getTime() > chase.createdAt.getTime() + STAGE_CLOCK_TOLERANCE_MS
  );
}
