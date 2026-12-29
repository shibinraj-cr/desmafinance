/**
 * WhatsApp details auto-ask ("chase") — the pure rules, pinned by
 * tests/crm-wa-chase.test.ts.
 *
 * When a number the CRM has never seen messages the company WhatsApp, the
 * mirror creates a lead named after the number (src/lib/wa/mirror.ts). This
 * asks that candidate for what the lead is missing, in two short steps:
 *
 *   Day 0   an immediate free-text ask for name, qualification and experience —
 *           legal without a template, because she wrote to us seconds ago;
 *   reply   a few quiet minutes after her answer, one "just a little more" for
 *           what is still missing (usually email ID and date of birth), or a
 *           thank-you once everything is in;
 *   no reply up to three approved templates, one every `gapHours` (default two
 *           days), sent inside her daytime window; then, `graceHours` after the
 *           last one, the lead moves to a configured stage.
 *
 * Any reply ends the reminders — a person picks the conversation up from there
 * — and the details in it fill the lead's blanks (or become one-click
 * suggestions, per field, in settings). A question gets one "a counsellor will
 * reply personally" and never an answer from the robot.
 *
 * Three modes: `off`; `shadow` — replies are read and stored as suggestions but
 * nothing is sent and nothing is written to the lead, so the reading can be
 * checked against what counsellors enter; `live`. A pilot share sends only to a
 * slice of new numbers, the rest kept as a comparison group ("holdout").
 *
 * Like Instagram's auto-ask (src/lib/ig/auto-ask.ts) everything leans toward
 * silence: an automated message speaks as DESMA in a conversation a person
 * may already be having. It stops for good when anyone on the team replies on
 * WhatsApp, logs a call, or moves the lead's stage.
 *
 * Database work: ./crm-wa-chase-data.ts. Model: WaDetailsChase.
 */
import { fillTemplate } from "./crm";

// ── Settings ────────────────────────────────────────────────────────────────

export const WA_CHASE_MODE_KEY = "wa_chase_mode";
export const WA_CHASE_INTRO_KEY = "wa_chase_intro";
export const WA_CHASE_MISSING_KEY = "wa_chase_missing";
export const WA_CHASE_THANKS_KEY = "wa_chase_thanks";
export const WA_CHASE_HOLDING_KEY = "wa_chase_holding";
/** JSON array of approved templates, `name:language`, one per follow-up, in order. */
export const WA_CHASE_TEMPLATES_KEY = "wa_chase_templates";
export const WA_CHASE_GAP_HOURS_KEY = "wa_chase_gap_hours";
export const WA_CHASE_GRACE_HOURS_KEY = "wa_chase_grace_hours";
/** CrmLeadStatus id the lead moves to when nobody replied. */
export const WA_CHASE_TARGET_STATUS_KEY = "wa_chase_target_status";
/** JSON array of the fields to ask for. */
export const WA_CHASE_FIELDS_KEY = "wa_chase_fields";
/** JSON array of the fields written straight onto the lead; the rest become suggestions. */
export const WA_CHASE_AUTOFILL_KEY = "wa_chase_autofill";
/** 0–100: the share of new numbers the chase runs for (live mode). */
export const WA_CHASE_PILOT_PCT_KEY = "wa_chase_pilot_pct";
/** Set when the breaker switched the auto-ask off after repeated send failures. */
export const WA_CHASE_BREAKER_NOTE_KEY = "wa_chase_breaker_note";
/**
 * Automatic sends that failed in a row, across chases and sweeps. Kept in a
 * setting because one sweep rarely holds three follow-ups. Not part of the
 * config: the engine writes it, an admin never edits it.
 */
export const WA_CHASE_FAIL_STREAK_KEY = "wa_chase_fail_streak";

export const WA_CHASE_SETTING_KEYS = [
  WA_CHASE_MODE_KEY,
  WA_CHASE_INTRO_KEY,
  WA_CHASE_MISSING_KEY,
  WA_CHASE_THANKS_KEY,
  WA_CHASE_HOLDING_KEY,
  WA_CHASE_TEMPLATES_KEY,
  WA_CHASE_GAP_HOURS_KEY,
  WA_CHASE_GRACE_HOURS_KEY,
  WA_CHASE_TARGET_STATUS_KEY,
  WA_CHASE_FIELDS_KEY,
  WA_CHASE_AUTOFILL_KEY,
  WA_CHASE_PILOT_PCT_KEY,
  WA_CHASE_BREAKER_NOTE_KEY,
] as const;

export const WA_CHASE_MODES = ["off", "shadow", "live"] as const;
export type WaChaseMode = (typeof WA_CHASE_MODES)[number];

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

/**
 * Quiet minutes after her latest message before the automatic answer goes out,
 * so details typed over three messages get one answer instead of three, and the
 * "just a little more" never lands while she is still typing.
 */
export const WA_CHASE_SETTLE_MINUTES = 3;
/** Her messages read together as one answer: since our last message, at most this many, this recent. */
export const WA_CHASE_BURST_MINUTES = 15;
export const WA_CHASE_BURST_MAX = 10;
/** An opening still unsent this long after the claim (a crash in between) is given up, not sent late. */
export const WA_CHASE_STUCK_MINUTES = 10;
/** Follow-up sends failing in a row, across chases, before the auto-ask switches itself off. */
export const WA_CHASE_BREAKER_FAILURES = 3;
/** An automatic answer due longer ago than this (the auto-ask was off, or the sweep stalled) is dropped, not sent late. */
export const WA_CHASE_ANSWER_STALE_MINUTES = 60;

// ── The details ─────────────────────────────────────────────────────────────

/** What the chase asks for, in the order it asks. The phone is never one: WhatsApp already gave it. */
export const CHASE_FIELDS = ["name", "qualification", "experience", "email", "dob"] as const;
export type ChaseField = (typeof CHASE_FIELDS)[number];

/** Asked at once; whatever is left goes in the one "just a little more". */
export const OPENING_FIELDS: readonly ChaseField[] = ["name", "qualification", "experience"];

/**
 * Written straight onto the lead by default. Name, experience and date of
 * birth start as suggestions a counsellor accepts with one click, until shadow
 * mode has shown how well they are read.
 */
export const DEFAULT_AUTOFILL_FIELDS: readonly ChaseField[] = ["email", "qualification"];

/** Labels for settings, chips and the timeline. */
export const CHASE_FIELD_LABELS: Record<ChaseField, string> = {
  name: "Full name",
  qualification: "Qualification",
  experience: "Experience",
  email: "Email ID",
  dob: "Date of birth",
};

/** Inside a sentence: "Could you also share your {missing}?" */
const FIELD_WORDS: Record<ChaseField, string> = {
  name: "full name",
  qualification: "qualification",
  experience: "nursing experience",
  email: "email ID",
  dob: "date of birth",
};

/** One line each in a list ({ask_list} numbered, {missing_list} bulleted). */
const FIELD_LINES: Record<ChaseField, string> = {
  name: "Full name",
  qualification: "Qualification (GNM / BSc / Post BSc / MSc)",
  experience: 'Experience (years + department, or "Fresher")',
  email: "Email ID",
  dob: "Date of birth (DD/MM/YYYY) – used only to check age limits for licensing and visas",
};

/** The {example} line, in the shape the extractor reads best. */
const FIELD_EXAMPLES: Record<ChaseField, string> = {
  name: "Anu Joseph",
  qualification: "BSc Nursing",
  experience: "2 yrs ICU",
  email: "anu@gmail.com",
  dob: "15/06/1998",
};

export const DEFAULT_WA_CHASE_INTRO =
  "Hi! Thank you for contacting DESMA International 😊\n" +
  "To guide you properly, please reply with your:\n" +
  "{ask_list}\n" +
  "e.g. {example}\n\n" +
  "വിവരങ്ങൾ അയച്ചാൽ ഞങ്ങളുടെ കൗൺസിലർ നിങ്ങളെ വിളിക്കും.\n" +
  "Prefer to talk? Reply CALL.\n" +
  "Your details are used only to guide you: {privacy_link}";
export const DEFAULT_WA_CHASE_MISSING = "Thank you {first_name}! Just a little more and you're done:\n{missing_list}";
export const DEFAULT_WA_CHASE_THANKS =
  "Thank you {first_name}, we have everything we need 🙏\n" +
  "A DESMA counsellor will call you during working hours. If you have questions meanwhile, just type them here.";
export const DEFAULT_WA_CHASE_HOLDING =
  "Thank you {first_name}! A DESMA counsellor will get back to you on this personally during working hours.";

export type WaChaseConfig = {
  mode: WaChaseMode;
  intro: string;
  missingAsk: string;
  thanks: string;
  holding: string;
  /** One approved template per follow-up, in order. Empty = no follow-ups configured. */
  templates: string[];
  gapHours: number;
  graceHours: number;
  targetStatusId: string | null;
  /** Fields asked for, in CHASE_FIELDS order. Never empty. */
  fields: ChaseField[];
  /** Fields written straight onto the lead; the others become suggestions. */
  autoFill: ChaseField[];
  /** 0–100. */
  pilotPct: number;
  /** Why the breaker switched it off, or null. */
  breakerNote: string | null;
};

function hoursOr(raw: string | null | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= WA_CHASE_MIN_HOURS && n <= WA_CHASE_MAX_HOURS ? n : fallback;
}

function parseJsonArray(raw: string | null | undefined): unknown[] | null {
  if (raw == null || raw.trim() === "") return null;
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** `name:language` lines, blanks dropped, at most WA_CHASE_MAX_FOLLOW_UPS. */
export function parseTemplateList(raw: string | null | undefined): string[] {
  const list = parseJsonArray(raw);
  if (!list) return [];
  return list
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean)
    .slice(0, WA_CHASE_MAX_FOLLOW_UPS);
}

export function isChaseField(v: unknown): v is ChaseField {
  return typeof v === "string" && (CHASE_FIELDS as readonly string[]).includes(v);
}

/** Known fields only, de-duplicated, in CHASE_FIELDS order. Unsaved (null) → `fallback`. */
export function parseFieldList(raw: string | null | undefined, fallback: readonly ChaseField[]): ChaseField[] {
  const list = parseJsonArray(raw);
  const set = new Set(list ? list.filter(isChaseField) : fallback);
  return CHASE_FIELDS.filter((f) => set.has(f));
}

export function parseWaChaseMode(raw: string | null | undefined): WaChaseMode {
  const v = (raw ?? "").trim();
  return (WA_CHASE_MODES as readonly string[]).includes(v) ? (v as WaChaseMode) : "off";
}

export function parseWaChaseConfig(raw: Partial<Record<string, string | null>>): WaChaseConfig {
  const fields = parseFieldList(raw[WA_CHASE_FIELDS_KEY], CHASE_FIELDS);
  const pct = Number(raw[WA_CHASE_PILOT_PCT_KEY]);
  return {
    mode: parseWaChaseMode(raw[WA_CHASE_MODE_KEY]),
    intro: raw[WA_CHASE_INTRO_KEY]?.trim() || DEFAULT_WA_CHASE_INTRO,
    missingAsk: raw[WA_CHASE_MISSING_KEY]?.trim() || DEFAULT_WA_CHASE_MISSING,
    thanks: raw[WA_CHASE_THANKS_KEY]?.trim() || DEFAULT_WA_CHASE_THANKS,
    holding: raw[WA_CHASE_HOLDING_KEY]?.trim() || DEFAULT_WA_CHASE_HOLDING,
    templates: parseTemplateList(raw[WA_CHASE_TEMPLATES_KEY]),
    gapHours: hoursOr(raw[WA_CHASE_GAP_HOURS_KEY], DEFAULT_WA_CHASE_GAP_HOURS),
    graceHours: hoursOr(raw[WA_CHASE_GRACE_HOURS_KEY], DEFAULT_WA_CHASE_GRACE_HOURS),
    targetStatusId: raw[WA_CHASE_TARGET_STATUS_KEY]?.trim() || null,
    // An empty list would ask for nothing, which is "off" by another name.
    fields: fields.length ? fields : [...CHASE_FIELDS],
    autoFill: parseFieldList(raw[WA_CHASE_AUTOFILL_KEY], DEFAULT_AUTOFILL_FIELDS),
    pilotPct:
      raw[WA_CHASE_PILOT_PCT_KEY] == null || raw[WA_CHASE_PILOT_PCT_KEY] === "" || !Number.isFinite(pct)
        ? 100
        : Math.min(100, Math.max(0, Math.round(pct))),
    breakerNote: raw[WA_CHASE_BREAKER_NOTE_KEY]?.trim() || null,
  };
}

/**
 * What stops the chase from being switched to live, in words an admin can act
 * on. Without follow-up templates or a target stage it would ask once and then
 * sit forever, so neither may be missing. Shadow sends nothing and needs neither.
 */
export function waChaseConfigProblems(
  cfg: Pick<WaChaseConfig, "templates" | "targetStatusId">,
  ctx: {
    targetStage: { label: string; active: boolean; actionOnly: boolean } | null;
    /** Templates in the list that DesGro does not know as approved. */
    unapprovedTemplates: string[];
    /** "name:lang — why", for approved templates the chase still can't send. */
    unsendableTemplates?: string[];
  },
): string[] {
  const out: string[] = [];
  if (cfg.templates.length === 0) out.push("Choose at least one approved follow-up template.");
  if (ctx.unapprovedTemplates.length) {
    out.push(`Not an approved template: ${ctx.unapprovedTemplates.join(", ")}.`);
  }
  if (ctx.unsendableTemplates?.length) {
    out.push(`Can't be sent by the auto-ask: ${ctx.unsendableTemplates.join("; ")}.`);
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

/** "email ID", "full name and email ID", "full name, email ID and date of birth". */
export function describeChaseFields(fields: readonly ChaseField[]): string {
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

/** The lead fields the chase reads and fills, as the database gives them. */
export type ChaseLeadFields = {
  candidateName: string | null;
  phoneE164: string | null;
  email: string | null;
  qualificationId: string | null;
  dob: Date | string | null;
  experienceYears: number | string | { toString(): string } | null;
  experienceText: string | null;
};

/** "YYYY-MM-DD" for a date-only column, whatever shape it arrives in. */
export function isoDay(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  if (typeof d === "string") return /^\d{4}-\d{2}-\d{2}/.test(d) ? d.slice(0, 10) : null;
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function yearsNumber(v: ChaseLeadFields["experienceYears"]): number | null {
  if (v == null) return null;
  const n = Number(typeof v === "object" ? v.toString() : v);
  return Number.isFinite(n) ? roundYears(n) : null;
}

/**
 * Years of experience at the precision the lead stores (Decimal(4,1)): "1 yr 4
 * months" reads as 1.33 and is saved as 1.3, so both sides compare as 1.3.
 */
export function roundYears(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Does the lead already hold this field? A name is held only once it is not the phone placeholder. */
export function leadHasField(field: ChaseField, lead: ChaseLeadFields): boolean {
  switch (field) {
    case "name":
      return !isPlaceholderName(lead.candidateName, lead.phoneE164);
    case "email":
      return !!lead.email?.trim();
    case "qualification":
      return !!lead.qualificationId;
    case "dob":
      return !!isoDay(lead.dob);
    case "experience":
      return yearsNumber(lead.experienceYears) != null || !!lead.experienceText?.trim();
  }
}

/**
 * Which asked-for details are still to come, in the order a person would ask.
 * `answered` are fields she gave that were not written on the lead (pending
 * suggestions, or an age given instead of a date of birth) — asking for them
 * again reads like nobody is listening.
 */
export function missingChaseFields(
  lead: ChaseLeadFields,
  opts: { asked: readonly ChaseField[]; answered?: readonly ChaseField[] },
): ChaseField[] {
  const answered = new Set(opts.answered ?? []);
  return CHASE_FIELDS.filter((f) => opts.asked.includes(f) && !answered.has(f) && !leadHasField(f, lead));
}

/**
 * The basics an L2 needs before calling: the opening's name, qualification and
 * experience, limited to those settings still ask for. Empty when none are asked.
 */
export function basicChaseFields(asked: readonly ChaseField[]): ChaseField[] {
  return OPENING_FIELDS.filter((f) => asked.includes(f));
}

/** Are all the basics in — on the lead, or given and waiting as a suggestion? False when no basic is asked. */
export function hasChaseBasics(
  lead: ChaseLeadFields,
  opts: { asked: readonly ChaseField[]; answered?: readonly ChaseField[] },
): boolean {
  const basics = basicChaseFields(opts.asked);
  return basics.length > 0 && missingChaseFields(lead, { asked: basics, answered: opts.answered }).length === 0;
}

/** What the opening asks for: the missing opening fields, or — when those are all known — whatever is left. */
export function openingAsk(missing: readonly ChaseField[]): ChaseField[] {
  const first = missing.filter((f) => OPENING_FIELDS.includes(f));
  return first.length ? first : [...missing];
}

/** First word of a real name, or null while the lead is still named after its number. */
export function greetingName(candidateName: string | null | undefined, phoneE164: string | null | undefined): string | null {
  if (isPlaceholderName(candidateName, phoneE164)) return null;
  const first = (candidateName ?? "").trim().split(/\s+/)[0] ?? "";
  if (!first) return null;
  return first[0].toUpperCase() + first.slice(1).toLowerCase();
}

/** The {example} line for these fields: "Anu Joseph, BSc Nursing, 2 yrs ICU". */
export function exampleLine(fields: readonly ChaseField[]): string {
  return fields.map((f) => FIELD_EXAMPLES[f]).join(", ");
}

function squash(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9@]+/g, "");
}

/** Did she just send our example back ("e.g. Anu Joseph, BSc Nursing, 2 yrs ICU")? Then it is not her details. */
export function isExampleEcho(text: string | null | undefined, fields: readonly ChaseField[]): boolean {
  const t = squash((text ?? "").replace(/^\s*e\.?\s*g\.?\s*[:\-]?/i, ""));
  if (!t) return false;
  const full = squash(exampleLine(fields.length ? fields : OPENING_FIELDS));
  if (t === full) return true;
  // Any single example value on its own ("Anu Joseph") is an echo too.
  return CHASE_FIELDS.some((f) => squash(FIELD_EXAMPLES[f]) === t);
}

/**
 * Fill a wording. Merge fields:
 *   {first_name} (also {name})  her first name, or nothing yet
 *   {missing}                   "email ID and date of birth" — inside a sentence
 *   {missing_list}              one "• line" per missing field
 *   {ask_list}                  "1. line" per field the opening asks for
 *   {example}                   an example reply for those fields
 *   {privacy_link}              the public privacy-policy page
 * An empty name leaves no stray space before punctuation ("Thank you !").
 */
export function renderChaseText(
  template: string,
  vars: { firstName: string | null; missing: readonly ChaseField[]; ask?: readonly ChaseField[]; privacyLink?: string },
): string {
  const ask = vars.ask ?? vars.missing;
  const filled = fillTemplate(template, {
    first_name: vars.firstName?.trim() || "",
    name: vars.firstName?.trim() || "",
    missing: describeChaseFields(vars.missing),
    missing_list: vars.missing.map((f) => `• ${FIELD_LINES[f]}`).join("\n"),
    ask_list: ask.map((f, i) => `${i + 1}. ${FIELD_LINES[f]}`).join("\n"),
    example: exampleLine(ask),
    privacy_link: vars.privacyLink ?? "",
  });
  return filled
    .replace(/[ \t]+([!?.,])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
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

/**
 * Why the chase can't send this template, or null when it can. It fills only
 * the body's {{1}}: a variable anywhere else — the header, a button's link —
 * would go out without a value and Meta rejects the whole send.
 */
export function templateSendProblem(spec: unknown, status?: string | null): string | null {
  if (status != null && status.toUpperCase() !== "APPROVED") return `it is ${status.toUpperCase()} at Meta, not approved`;
  const s = spec && typeof spec === "object" && !Array.isArray(spec) ? (spec as Record<string, unknown>) : null;
  if (!s) return "DesGro has no copy of its wording";
  const body = typeof s.body === "string" ? s.body : null;
  if (!body) return "it has no body text";
  if (hasUnsupportedVariables(body)) return "its text uses variables other than {{1}} (the first name)";
  if (typeof s.headerText === "string" && /\{\{/.test(s.headerText)) return "its header has a variable";
  const buttons = Array.isArray(s.buttons) ? (s.buttons as unknown[]) : [];
  for (const b of buttons) {
    const btn = b && typeof b === "object" ? (b as Record<string, unknown>) : null;
    if (btn && typeof btn.url === "string" && /\{\{/.test(btn.url)) return "a button's link has a variable";
  }
  return null;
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
  missing: readonly ChaseField[];
  /** Her first message filled at least one field. */
  addedField: boolean;
}): "intro" | "missing" | "thanks" {
  if (input.missing.length === 0) return "thanks";
  return input.addedField ? "missing" : "intro";
}

// ── Pilot ───────────────────────────────────────────────────────────────────

/** 0–99, stable per number: the same candidate always lands in the same group. */
export function pilotBucket(phoneE164: string): number {
  // FNV-1a, 32-bit. Not security — an even, repeatable spread.
  let h = 0x811c9dc5;
  for (const ch of phoneE164.replace(/\D/g, "")) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % 100;
}

export function inPilot(phoneE164: string, pct: number): boolean {
  if (pct >= 100) return true;
  if (pct <= 0) return false;
  return pilotBucket(phoneE164) < pct;
}

// ── Replies ─────────────────────────────────────────────────────────────────

/**
 * Is a message from the candidate still read for details? While the chase runs,
 * and for WA_CHASE_FILL_WINDOW_DAYS after her first reply — long enough for
 * "I'll send my email tonight", short enough that a friend's address mentioned
 * a month later is not taken for hers. A shadow chase reads for the same span
 * from its start.
 */
export function inFillWindow(status: string, repliedAt: Date | null, now: Date, createdAt?: Date | null): boolean {
  const windowMs = WA_CHASE_FILL_WINDOW_DAYS * 86_400_000;
  if (status === "running") return true;
  if (status === "shadow") return !createdAt || now.getTime() - createdAt.getTime() <= windowMs;
  if (status !== "replied") return false;
  return !repliedAt || now.getTime() - repliedAt.getTime() <= windowMs;
}

/**
 * Is this message an answer to us, or still part of her opening? Two quick
 * messages ("Hi", then "details about Germany?") both land before our ask goes
 * out; only a message written after it ends the chase. `lastSentAt` is stamped
 * once Meta accepted our message, so a double-text sent while ours was still on
 * its way counts as part of her opening.
 */
export function isReplyToAsk(messageAt: Date, lastSentAt: Date | null): boolean {
  return !!lastSentAt && messageAt.getTime() > lastSentAt.getTime();
}

/** "CALL", "call me", "please call", or a tapped "Please call me" button. */
export function isCallRequest(text: string | null | undefined, buttonPayload?: string | null): boolean {
  const t = `${buttonPayload ?? ""} ${text ?? ""}`.trim();
  if (!t) return false;
  if (/^\s*(?:(?:pls|plz|please|kindly)\s+)?call(?:\s+me)?(?:\s+(?:back|now|please|pls|plz|sir|madam|mam|maam))*\s*[.!]*\s*$/i.test(text ?? "")) return true;
  return /\bplease\s+call\s+me\b|\bcall\s*back\b|\bcall\s+me\b/i.test(buttonPayload ?? "");
}

/** "Not interested" typed, or the template button tapped. */
export function isNotInterestedReply(text: string | null | undefined, buttonPayload?: string | null): boolean {
  return /^\s*(?:i\s*(?:am|'m)\s+)?not\s+interested\b/i.test(buttonPayload || text || "");
}

/** Message types that carry no text to read — a voice note, a photo, a CV. */
export function isMediaMessage(type: string | null | undefined): boolean {
  return ["audio", "voice", "image", "video", "document", "sticker"].includes((type ?? "").toLowerCase());
}

export type ChaseAnswer = "missing" | "thanks" | "holding";

/**
 * The one automatic answer to her latest burst of messages, decided once she
 * has gone quiet for WA_CHASE_SETTLE_MINUTES. Only ever one of each kind.
 *
 * Nothing at all once a person has stepped in — a WhatsApp reply from the team,
 * a call, a stage move — or she asked for a call. Details that left something
 * out get the one "just a little more"; complete details the thank-you. A
 * question (or a voice note, a file) gets "a counsellor will reply personally":
 * the robot never answers fees or eligibility.
 */
export function decideAnswer(s: {
  /** She gave a detail since our last message. */
  added: boolean;
  /** Her burst included a question, a voice note or a file. */
  asked: boolean;
  missing: readonly ChaseField[];
  missingAskedAt: Date | null;
  thankedAt: Date | null;
  heldAt: Date | null;
  humanReplied: boolean;
  called: boolean;
  stageChanged: boolean;
  callRequested: boolean;
}): ChaseAnswer | null {
  if (s.humanReplied || s.called || s.stageChanged || s.callRequested) return null;
  if (s.added) {
    if (s.missing.length === 0) return s.thankedAt ? null : "thanks";
    if (!s.missingAskedAt) return "missing";
  }
  if (s.asked && !s.heldAt) return "holding";
  return null;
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
  under_18: "the candidate may be under 18 — their details were not stored",
  duplicate_lead: "the email they gave is on another lead that already has an owner",
  not_interested: "the candidate said they are not interested",
  never_sent: "the opening message never went out",
  switched_off: "the auto-ask was switched off before the message went out",
  other_number: "the candidate wrote to the second WhatsApp number, which the team answers by hand",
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

/**
 * Does this logged call mean a person reached (or tried to reach) her? Dialling
 * out always does, like Log call with "No answer". Her own incoming call that
 * nobody picked up does not — it is her trying to reach us, and must not stop
 * the asks as if a counsellor had her (the same rule as src/lib/crm-contact.ts).
 */
export function callCountsAsContact(type: string, metadata: unknown): boolean {
  if (type === "CALL_LOGGED") return true;
  if (type !== "VOXBAY_CALL") return false;
  const meta = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>) : {};
  return !(meta.direction === "incoming" && meta.outcome !== "answered");
}

// ── Provenance and suggestions ──────────────────────────────────────────────

/**
 * One detail the chase read. Stored per field in WaDetailsChase.provenance
 * (written on the lead) or .suggestions (offered to a counsellor).
 */
export type ChaseFieldRecord = {
  /** name/email: the text; qualification: the option id; dob: YYYY-MM-DD; experience: years, or null for words only. */
  value: string | number | null;
  /** experience: her words ("2 yrs ICU"). */
  text?: string | null;
  /** What a person reads: the qualification's label, "12 Mar 1998", "2 yrs ICU". */
  display: string;
  /** When it was read. ISO. */
  at: string;
  /** The WaMessage it was read from, when known. */
  messageId?: string | null;
  /** A counsellor confirmed the written value: the chip goes. ISO. */
  confirmedAt?: string | null;
  /** A counsellor dismissed this suggestion: never offered again. ISO. */
  dismissedAt?: string | null;
  /** A counsellor used this suggestion: it was saved on the lead. Kept, not deleted, so shadow and live accuracy still count it. ISO. */
  usedAt?: string | null;
};
export type ChaseFieldRecords = Partial<Record<ChaseField, ChaseFieldRecord>>;

export function parseFieldRecords(raw: unknown): ChaseFieldRecords {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: ChaseFieldRecords = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isChaseField(k) || !v || typeof v !== "object" || Array.isArray(v)) continue;
    const r = v as Record<string, unknown>;
    const value = typeof r.value === "string" || typeof r.value === "number" ? r.value : null;
    if (value == null && typeof r.text !== "string") continue;
    out[k] = {
      value,
      text: typeof r.text === "string" ? r.text : null,
      display: typeof r.display === "string" ? r.display : String(value ?? r.text ?? ""),
      at: typeof r.at === "string" ? r.at : new Date(0).toISOString(),
      messageId: typeof r.messageId === "string" ? r.messageId : null,
      confirmedAt: typeof r.confirmedAt === "string" ? r.confirmedAt : null,
      dismissedAt: typeof r.dismissedAt === "string" ? r.dismissedAt : null,
      usedAt: typeof r.usedAt === "string" ? r.usedAt : null,
    };
  }
  return out;
}

/** A field's value on the lead, in a form two readings can be compared by. Null when blank. */
export function leadFieldKey(field: ChaseField, lead: ChaseLeadFields): string | null {
  switch (field) {
    case "name":
      return isPlaceholderName(lead.candidateName, lead.phoneE164) ? null : normName(lead.candidateName);
    case "email":
      return lead.email?.trim().toLowerCase() || null;
    case "qualification":
      return lead.qualificationId || null;
    case "dob":
      return isoDay(lead.dob);
    case "experience": {
      const y = yearsNumber(lead.experienceYears);
      if (y != null) return `y:${y}`;
      return lead.experienceText?.trim() ? `t:${lead.experienceText.trim().toLowerCase()}` : null;
    }
  }
}

/** The same comparison key for something the chase read. */
export function recordFieldKey(field: ChaseField, rec: ChaseFieldRecord): string | null {
  switch (field) {
    case "name":
      return rec.value == null ? null : normName(String(rec.value));
    case "email":
      return rec.value == null ? null : String(rec.value).trim().toLowerCase();
    case "qualification":
    case "dob":
      return rec.value == null ? null : String(rec.value);
    case "experience":
      if (rec.value != null && Number.isFinite(Number(rec.value))) return `y:${roundYears(Number(rec.value))}`;
      return rec.text?.trim() ? `t:${rec.text.trim().toLowerCase()}` : null;
  }
}

/**
 * Does the lead still hold EXACTLY what the chase wrote — every stored part,
 * case and words included? The comparison keys above are loose on purpose
 * (they judge whether two readings mean the same); this one decides whether a
 * value is still the robot's to replace, so a counsellor's touch-up ("2 yrs
 * ICU" → "2 yrs ICU, Aster Medcity", or fixing a name's capitals) makes it
 * theirs.
 */
export function holdsExactly(field: ChaseField, rec: ChaseFieldRecord, lead: ChaseLeadFields): boolean {
  switch (field) {
    case "name":
      return rec.value != null && lead.candidateName === String(rec.value);
    case "email":
      return rec.value != null && (lead.email ?? null) === String(rec.value);
    case "qualification":
      return rec.value != null && (lead.qualificationId ?? null) === String(rec.value);
    case "dob":
      return rec.value != null && isoDay(lead.dob) === String(rec.value);
    case "experience": {
      const want = rec.value == null ? null : roundYears(Number(rec.value));
      return yearsNumber(lead.experienceYears) === want && (lead.experienceText ?? null) === (rec.text ?? null);
    }
  }
}

function normName(s: string | null | undefined): string | null {
  const t = (s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  return t || null;
}

/**
 * Show the "WhatsApp · unverified" chip? Only while the lead still holds what
 * the chase wrote and no counsellor confirmed it — an edit makes the value
 * theirs, and the chip goes by itself.
 */
export function isUnverifiedFill(field: ChaseField, rec: ChaseFieldRecord | undefined, lead: ChaseLeadFields): boolean {
  if (!rec || rec.confirmedAt) return false;
  return holdsExactly(field, rec, lead);
}

/**
 * Shadow accuracy for one reading: does it match what the lead holds now
 * (normally a counsellor's entry)? Null when the lead has nothing to compare.
 */
export function suggestionMatches(field: ChaseField, rec: ChaseFieldRecord, lead: ChaseLeadFields): boolean | null {
  const actual = leadFieldKey(field, lead);
  if (!actual) return null;
  if (field === "experience") {
    // Years against years when both have them; else words against words.
    const y = yearsNumber(lead.experienceYears);
    if (y != null && rec.value != null) return roundYears(Number(rec.value)) === y;
  }
  return recordFieldKey(field, rec) === actual;
}
