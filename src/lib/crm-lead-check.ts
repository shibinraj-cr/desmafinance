/**
 * Lead Handling Check — the pure rules (unit-tested in tests/crm-lead-check.test.ts).
 *
 * A set time (default 24 h) after a lead reaches an active BDE, DESMA's WhatsApp
 * number asks the candidate one question with three quick-reply buttons: were
 * they contacted by the consultant, and are they satisfied with the details?
 * The answer feeds a dashboard and, for "not contacted", an alert.
 *
 * Database work (the sweep that sends, and the hook that records an answer):
 * ./crm-lead-check-data.ts. Model: CrmLeadCheckin in prisma/schema.prisma.
 */

// ── Answers ─────────────────────────────────────────────────────────────────

export const CHECKIN_ANSWERS = ["satisfied", "need_info", "not_contacted"] as const;
export type CheckinAnswer = (typeof CHECKIN_ANSWERS)[number];

/**
 * The approved template's quick-reply buttons, in order. Button 0 must be the
 * "satisfied" answer, 1 "need more info", 2 "not contacted" — each send
 * attaches a payload per index, so the order IS the meaning.
 */
export const CHECKIN_BUTTON_ORDER: readonly CheckinAnswer[] = CHECKIN_ANSWERS;

export const CHECKIN_ANSWER_LABEL: Record<CheckinAnswer, string> = {
  satisfied: "Satisfied",
  need_info: "Need more info",
  not_contacted: "Not contacted",
};

const PAYLOAD_PREFIX = "lhc";

/** The payload attached to one button of one check-in: `lhc:<checkinId>:<answer>`. */
export function checkinPayload(checkinId: string, answer: CheckinAnswer): string {
  return `${PAYLOAD_PREFIX}:${checkinId}:${answer}`;
}

export function parseCheckinPayload(
  payload: string | null | undefined,
): { checkinId: string; answer: CheckinAnswer } | null {
  const parts = (payload ?? "").trim().split(":");
  if (parts.length !== 3 || parts[0] !== PAYLOAD_PREFIX || !parts[1]) return null;
  const answer = parts[2] as CheckinAnswer;
  return CHECKIN_ANSWERS.includes(answer) ? { checkinId: parts[1], answer } : null;
}

/**
 * A test send from Settings has no check-in row, so its payload names the admin
 * who sent it instead: `lhc:test-<userId>:<answer>`. Enough for a tap to get the
 * same thank-you a candidate gets, while nothing reaches the dashboard.
 */
const TEST_ID_PREFIX = "test-";

export function testCheckinId(userId: string): string {
  return `${TEST_ID_PREFIX}${userId}`;
}

/** The admin behind a test send, or null for a real check-in. */
export function testCheckinSender(checkinId: string | null | undefined): string | null {
  return checkinId?.startsWith(TEST_ID_PREFIX) ? checkinId.slice(TEST_ID_PREFIX.length) || null : null;
}

/** Stands in for the candidate's name in a test message and its thank-you. */
export const TEST_CANDIDATE_NAME = "Test";

/**
 * Read an answer from a button's TEXT — the fallback when a tap arrives without
 * our payload (a relay that drops it, or a template edited in Business Manager).
 * "Not contacted" is tested first: "Yes, need more info" and "Not contacted yet"
 * must never be read as a plain yes.
 */
export function answerFromText(text: string | null | undefined): CheckinAnswer | null {
  const t = (text ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!t) return null;
  if (/\bnot\b.*\bcontact/.test(t) || /\bno(t)? call/.test(t)) return "not_contacted";
  if (/\binfo|\bmore detail|\bdetails?\b.*\bmore/.test(t)) return "need_info";
  if (/\bsatisf|\bhappy\b/.test(t)) return "satisfied";
  return null;
}

/** "Not contacted" while the CRM already shows the BDE reaching the candidate. */
export function isCrmMismatch(answer: string | null | undefined, crmContacted: boolean | null | undefined): boolean {
  return answer === "not_contacted" && crmContacted === true;
}

// ── Settings ────────────────────────────────────────────────────────────────

export const LEAD_CHECK_ENABLED_KEY = "lead_check_enabled";
/**
 * Only assignments made at or after this instant are ever asked. Stamped the
 * first time the sweep runs while enabled, so switching the campaign on never
 * messages the backlog of leads assigned before it existed.
 */
export const LEAD_CHECK_SINCE_KEY = "lead_check_since";
/** `name:language`, as every Cloud template send in this codebase is addressed. */
export const LEAD_CHECK_TEMPLATE_KEY = "lead_check_template";
export const LEAD_CHECK_DELAY_HOURS_KEY = "lead_check_delay_hours";
/** JSON `{ satisfied, need_info, not_contacted }` — the automatic thank-you texts. */
export const LEAD_CHECK_THANKS_KEY = "lead_check_thanks";
/** "0" turns off the "Call now" task raised on a not-contacted answer. */
export const LEAD_CHECK_CALL_TASK_KEY = "lead_check_call_task";

export const LEAD_CHECK_SETTING_KEYS = [
  LEAD_CHECK_ENABLED_KEY,
  LEAD_CHECK_SINCE_KEY,
  LEAD_CHECK_TEMPLATE_KEY,
  LEAD_CHECK_DELAY_HOURS_KEY,
  LEAD_CHECK_THANKS_KEY,
  LEAD_CHECK_CALL_TASK_KEY,
] as const;

export const DEFAULT_LEAD_CHECK_TEMPLATE = "lead_check_24h:en";
export const DEFAULT_LEAD_CHECK_DELAY_HOURS = 24;
export const LEAD_CHECK_MIN_DELAY_HOURS = 1;
export const LEAD_CHECK_MAX_DELAY_HOURS = 72;

/** `{first_name}` = the candidate, `{consultant}` = the BDE. */
export const DEFAULT_LEAD_CHECK_THANKS: Record<CheckinAnswer, string> = {
  satisfied: "Thank you, {first_name}! Glad {consultant} could help. Reply here anytime if you have more questions.",
  need_info: "Thanks, {first_name}. We've asked {consultant} to call you back with more details today.",
  not_contacted: "Sorry about that, {first_name}. We've alerted {consultant} and our team. You'll get a call shortly.",
};

export type LeadCheckConfig = {
  enabled: boolean;
  since: Date | null;
  template: string;
  delayHours: number;
  thanks: Record<CheckinAnswer, string>;
  callTask: boolean;
};

export function parseLeadCheckConfig(raw: Partial<Record<string, string | null>>): LeadCheckConfig {
  const since = raw[LEAD_CHECK_SINCE_KEY] ? new Date(raw[LEAD_CHECK_SINCE_KEY]!) : null;
  const delay = Number(raw[LEAD_CHECK_DELAY_HOURS_KEY]);
  const thanks = { ...DEFAULT_LEAD_CHECK_THANKS };
  try {
    const parsed = JSON.parse(raw[LEAD_CHECK_THANKS_KEY] ?? "null") as Record<string, unknown> | null;
    if (parsed && typeof parsed === "object") {
      for (const a of CHECKIN_ANSWERS) {
        const v = parsed[a];
        if (typeof v === "string" && v.trim()) thanks[a] = v.trim();
      }
    }
  } catch {
    // A malformed value keeps the defaults rather than sending nothing.
  }
  return {
    enabled: raw[LEAD_CHECK_ENABLED_KEY] === "1",
    since: since && !Number.isNaN(since.getTime()) ? since : null,
    template: raw[LEAD_CHECK_TEMPLATE_KEY]?.trim() || DEFAULT_LEAD_CHECK_TEMPLATE,
    delayHours:
      Number.isFinite(delay) && delay >= LEAD_CHECK_MIN_DELAY_HOURS && delay <= LEAD_CHECK_MAX_DELAY_HOURS
        ? delay
        : DEFAULT_LEAD_CHECK_DELAY_HOURS,
    thanks,
    callTask: raw[LEAD_CHECK_CALL_TASK_KEY] !== "0",
  };
}

// ── Who gets asked ──────────────────────────────────────────────────────────

/**
 * A check-in that would go out more than this long after its time is skipped,
 * not sent: "yesterday our consultant was assigned" is wrong three days on, and
 * a cron outage must not end in a burst of stale questions.
 */
export const CHECKIN_STALE_AFTER_MS = 48 * 3_600_000;

// ── Which consultants ───────────────────────────────────────────────────────

/** The two automated WhatsApp messages that name a consultant, each decided per L2. */
export type ConsultantAutomation = "intro" | "leadCheck";

export const AUTOMATION_LABEL: Record<ConsultantAutomation, string> = {
  intro: "WhatsApp intro",
  leadCheck: "Lead Check",
};

/** Whether one of them runs for one L2 consultant. 'pending' sends nothing. */
export type AutomationDecision = "pending" | "on" | "off";

export function parseLeadCheckDecision(value: string | null | undefined): AutomationDecision {
  return value === "on" || value === "off" ? value : "pending";
}

export function introDecision(r: { assignIntroPending: boolean; sendAssignIntro: boolean }): AutomationDecision {
  return r.assignIntroPending ? "pending" : r.sendAssignIntro ? "on" : "off";
}

export type AutomationColumns = {
  leadCheck?: AutomationDecision;
  leadCheckDecidedAt?: Date | null;
  assignIntroPending?: boolean;
  sendAssignIntro?: boolean;
};

/**
 * What a roster change does to the two decisions. Becoming L2 always asks
 * afresh; the Marketing Admin's own choices on the form ARE the answers, anyone
 * else's are not. Every other change (a rename, a pause, a return) leaves them.
 */
export function automationsOnRosterChange(opts: {
  previousRole: string | null;
  nextRole: string;
  choices: { intro?: "on" | "off" | null; leadCheck?: "on" | "off" | null };
  byApprover: boolean;
  now: Date;
}): AutomationColumns {
  if (opts.nextRole !== "l2" || opts.previousRole === "l2") return {};
  const { intro, leadCheck } = opts.byApprover ? opts.choices : { intro: null, leadCheck: null };
  return {
    ...(leadCheck ? { leadCheck, leadCheckDecidedAt: opts.now } : { leadCheck: "pending", leadCheckDecidedAt: null }),
    ...(intro ? { assignIntroPending: false, sendAssignIntro: intro === "on" } : { assignIntroPending: true }),
  };
}

/** The pop-up comes back this often until every waiting consultant is decided. */
export const AUTOMATION_ASK_EVERY_MINUTES = 15;

export type CheckinCandidate = {
  assignedAt: Date;
  assignmentUserId: string;
  leadAssignedToId: string | null;
  phoneE164: string | null;
  whatsappUndeliverable: boolean;
  isStudyAbroad: boolean | null;
  stageKind: string | null;
  stageParked: boolean | null;
  bdeUserActive: boolean;
  bdeRosterActive: boolean | null;
  bdeRosterRole: string | null;
  bdeDecision: AutomationDecision;
  /** When the check was turned on for this consultant; null = since the start. */
  bdeDecidedAt: Date | null;
};

/**
 * Why this assignment must NOT be asked about, or null when it may. Checked in
 * this order so the stored reason is the most fundamental one. Quiet hours and
 * opt-out are not here: they are the shared automated-send policy's
 * (wa/send-policy.ts), asked at send time like every other automated sender.
 */
export function checkinSkipReason(c: CheckinCandidate, now: Date, delayHours: number): string | null {
  if (c.leadAssignedToId !== c.assignmentUserId) return "The lead is no longer with this consultant.";
  if (!c.phoneE164) return "The lead has no phone number.";
  if (c.whatsappUndeliverable) return "The number is marked as not on WhatsApp.";
  if (c.stageKind === "won") return "The lead is already enrolled.";
  if (c.stageKind === "lost") return "The lead is closed (lost / not eligible).";
  if (c.stageParked) return "The lead is in a parked stage (centralised or re-marketing).";
  if (c.isStudyAbroad) return "Study Abroad leads are not part of this check.";
  if (!c.bdeUserActive || !c.bdeRosterActive) return "The consultant is no longer active.";
  if ((c.bdeRosterRole ?? "").toLowerCase() !== "l2") return "The lead's owner is not an L2 consultant.";
  if (c.bdeDecision !== "on") return "Lead Check is not turned on for this consultant.";
  const due = checkinDueAt(c.assignedAt, delayHours);
  if (c.bdeDecidedAt && due < c.bdeDecidedAt) return "It fell due before Lead Check was turned on for this consultant.";
  if (now.getTime() - due.getTime() > CHECKIN_STALE_AFTER_MS) return "Its send time passed more than 2 days ago.";
  return null;
}

export function checkinDueAt(assignedAt: Date, delayHours: number): Date {
  return new Date(assignedAt.getTime() + delayHours * 3_600_000);
}

// ── Message content ─────────────────────────────────────────────────────────

/** "ANU  JOSEPH" → "Anu". Empty → the fallback, so the greeting never reads "Hi ,". */
export function firstName(name: string | null | undefined, fallback: string): string {
  const word = (name ?? "").trim().split(/\s+/)[0]?.replace(/[^\p{L}\p{M}'-]/gu, "") ?? "";
  if (!word) return fallback;
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

/**
 * The template's parameters: {{1}} candidate's first name, {{2}} consultant's
 * first name, and one payload per quick-reply button.
 */
export function checkinTemplateParams(opts: {
  checkinId: string;
  candidateName: string | null;
  consultantName: string | null;
}): Record<string, string> {
  const params: Record<string, string> = {
    "1": firstName(opts.candidateName, "there"),
    "2": firstName(opts.consultantName, "our consultant"),
  };
  CHECKIN_BUTTON_ORDER.forEach((answer, i) => {
    params[`button.${i}.payload`] = checkinPayload(opts.checkinId, answer);
  });
  return params;
}

export function fillThanks(text: string, vars: { candidateName: string | null; consultantName: string | null }): string {
  return text
    .replace(/\{first_name\}/g, firstName(vars.candidateName, "there"))
    .replace(/\{consultant\}/g, firstName(vars.consultantName, "your consultant"));
}

// ── Alerts ──────────────────────────────────────────────────────────────────

export const CHECKIN_NOT_CONTACTED_KIND = "lead_check_not_contacted";
export const CHECKIN_NEED_INFO_KIND = "lead_check_need_info";

export function checkinAlert(opts: {
  answer: CheckinAnswer;
  candidateName: string | null;
  consultantName: string | null;
  crmContacted: boolean;
  forOwner: boolean;
}): { kind: string; title: string; body: string } | null {
  const who = opts.candidateName?.trim() || "A candidate";
  const bde = opts.forOwner ? "you have" : `${opts.consultantName?.trim() || "their consultant"} has`;
  if (opts.answer === "not_contacted") {
    const mismatch = opts.crmContacted ? " The CRM shows contact was made, so please check the number and the call log." : "";
    return {
      kind: CHECKIN_NOT_CONTACTED_KIND,
      title: "Candidate says not contacted",
      body: `${who} says ${bde} not contacted them yet.${mismatch}`,
    };
  }
  if (opts.answer === "need_info") {
    return {
      kind: CHECKIN_NEED_INFO_KIND,
      title: "Candidate needs more info",
      body: `${who} was contacted but needs more details. Please call them back today.`,
    };
  }
  return null;
}

// ── Template fit ────────────────────────────────────────────────────────────

/**
 * What is wrong with a template for this check, in words for the settings
 * screen; empty when it fits. The engine attaches payloads to buttons 0–2 and
 * fills {{1}} and {{2}}, so anything else makes Meta reject every send.
 */
export function checkinTemplateProblems(
  t: {
    status: string;
    spec: { body: string; headerText: string | null; buttons: { type: string; text: string }[] } | null;
  } | null,
): string[] {
  if (!t) return ["No template with this name and language. Create it in CRM › Templates › WhatsApp, or press Sync there."];
  const problems: string[] = [];
  if (t.status !== "APPROVED") problems.push(`Meta has not approved it yet (status: ${t.status}).`);
  if (!t.spec) return problems;
  const vars = new Set([...t.spec.body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => m[1]));
  if (!vars.has("1") || !vars.has("2") || vars.size !== 2) {
    problems.push("The body must use exactly two variables: {{1}} for the candidate's name and {{2}} for the consultant's.");
  }
  if (t.spec.headerText && /\{\{/.test(t.spec.headerText)) problems.push("The header must not have a variable.");
  const quick = t.spec.buttons.filter((b) => b.type === "QUICK_REPLY");
  if (quick.length !== 3 || t.spec.buttons.length !== 3) {
    problems.push("It needs exactly three quick-reply buttons and no other buttons.");
  } else {
    const expected: CheckinAnswer[] = ["satisfied", "need_info", "not_contacted"];
    quick.forEach((b, i) => {
      if (answerFromText(b.text) !== expected[i]) {
        problems.push(`Button ${i + 1} (“${b.text}”) should mean “${CHECKIN_ANSWER_LABEL[expected[i]]}”. The order is satisfied, need more info, not contacted.`);
      }
    });
  }
  return problems;
}
