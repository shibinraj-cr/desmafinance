/**
 * When a consultant may park a lead in Re-marketing: only after the lead has had
 * a fair chance — {@link REMARKETING_MIN_DAYS} days with them, touch points on
 * {@link REMARKETING_MIN_ATTEMPT_DAYS} different days (some of them calls, and two
 * of them a week apart after the first week), and a note saying why. However many
 * contacts happen in one day, that day is one touch point.
 *
 * The suggested days (1, 2, 4, 7, the weekend, a week later) are guidance, in
 * crm-touch-plan.ts: a hard "day 2" could never be repaired once missed.
 *
 * Leads assigned before the rule started are held to a lighter one, because
 * their early touch days had already passed.
 *
 * "Real" means the CRM can tell the attempt happened. Opening a WhatsApp chat
 * (wa.me) or a mail draft (mailto) proves only that a link was clicked, and an
 * automated or bulk send isn't the consultant trying, so none of those count.
 *
 * The central pool counts as parking too; otherwise it would be the way round
 * the rule. Binds consultants only: admins and the Marketing Admin (who may move
 * any lead) are exempt, and automations never come through here.
 *
 * Pure and client-safe: the reads live in crm-remarketing-rule-data.ts.
 */
import { dayKeyDiff, istDayKey } from "./dates";
import { isCentralisedStatus } from "./crm-leads";

export const REMARKETING_MIN_DAYS = 21;
/** Touch points: different (India) days with at least one real attempt. */
export const REMARKETING_MIN_ATTEMPT_DAYS = 6;
/** The same, for a lead assigned before the rule started. */
export const REMARKETING_LIGHT_ATTEMPT_DAYS = 3;
/** Day 1 is the day of assignment, so the first week is days 1-7. */
export const REMARKETING_FIRST_WEEK_DAYS = 7;
/** Two touch points after the first week must be at least this many days apart. */
export const REMARKETING_LATE_GAP_DAYS = 7;
/** Of those, days with a call. */
export const REMARKETING_MIN_CALL_DAYS = 2;
export const REMARKETING_NOTE_MIN = 10;
export const REMARKETING_NOTE_MAX = 1000;

/** API error codes: not allowed yet / allowed once a reason is given. */
export const REMARKETING_NOT_READY_CODE = "remarketing_not_ready";
export const REMARKETING_NOTE_CODE = "remarketing_note_required";

// Same literal as crm-reinquiry.REMARKETING_STATUS_CODE, which can't be imported
// client-side (it pulls in the mailer).
const REMARKETING_CODE = "re_marketing";

type Stage = { code: string; label?: string | null };

export function isParkingStage(s: Stage): boolean {
  return s.code === REMARKETING_CODE || isCentralisedStatus(s);
}

/** Is this move one the rule judges? A lead already parked has been through it. */
export function entersParking(from: Stage | null, to: Stage): boolean {
  return isParkingStage(to) && !(from && isParkingStage(from));
}

export const ATTEMPT_ACTIVITY_TYPES = ["CALL_LOGGED", "VOXBAY_CALL", "WHATSAPP_SENT", "DM_SENT", "EMAIL_SENT"] as const;

export function attemptKind(row: { type: string; metadata: unknown }): "call" | "message" | null {
  const m = (row.metadata ?? {}) as Record<string, unknown>;
  switch (row.type) {
    case "CALL_LOGGED":
      // A wrong number never reached the candidate; close the lead instead.
      return m.outcome === "wrong_number" ? null : "call";
    case "VOXBAY_CALL":
      // Dialling out is an attempt whatever came of it; an incoming call counts only if answered.
      return m.direction === "incoming" && m.outcome !== "answered" ? null : "call";
    case "WHATSAPP_SENT":
      return m.via === "wa_me" ? null : "message";
    case "DM_SENT":
      return "message";
    case "EMAIL_SENT":
      return m.bulk === true || m.delivery === "mailto" || m.via === "esign" ? null : "message";
    default:
      return null;
  }
}

/** "full" for leads assigned once the rule had started, "light" for older ones. */
export type RemarketingRuleKind = "full" | "light";

export function ruleKindFor(since: Date, ruleStart: Date | null): RemarketingRuleKind {
  return ruleStart && since.getTime() >= ruleStart.getTime() ? "full" : "light";
}

export type RemarketingReadiness = {
  rule: RemarketingRuleKind;
  days: number;
  /** Touch points so far, and how many this lead needs. */
  attemptDays: number;
  needDays: number;
  callDays: number;
  /** First touch day after the first week, YYYY-MM-DD. */
  firstLateDay: string | null;
  /** Two touch points after the first week, far enough apart (always true on the light rule). */
  spaced: boolean;
  /** Was there a touch on the day of `now`? */
  touchedToday: boolean;
  ready: boolean;
};

/** `attempts` = the consultant's own activity since the lead was assigned to them. */
export function remarketingReadiness(
  since: Date,
  attempts: { type: string; metadata: unknown; occurredAt: Date }[],
  now: Date,
  rule: RemarketingRuleKind,
): RemarketingReadiness {
  const any = new Set<string>();
  const calls = new Set<string>();
  for (const a of attempts) {
    const kind = attemptKind(a);
    if (!kind || a.occurredAt.getTime() < since.getTime()) continue;
    const day = istDayKey(a.occurredAt);
    any.add(day);
    if (kind === "call") calls.add(day);
  }
  const days = Math.max(0, Math.floor((now.getTime() - since.getTime()) / 86_400_000));
  const sinceKey = istDayKey(since);
  const late = Array.from(any).filter((d) => dayKeyDiff(sinceKey, d) >= REMARKETING_FIRST_WEEK_DAYS).sort();
  const spaced =
    rule === "light" || (late.length > 1 && dayKeyDiff(late[0], late[late.length - 1]) >= REMARKETING_LATE_GAP_DAYS);
  const needDays = rule === "light" ? REMARKETING_LIGHT_ATTEMPT_DAYS : REMARKETING_MIN_ATTEMPT_DAYS;
  return {
    rule,
    days,
    attemptDays: any.size,
    needDays,
    callDays: calls.size,
    firstLateDay: late[0] ?? null,
    spaced,
    touchedToday: any.has(istDayKey(now)),
    ready: days >= REMARKETING_MIN_DAYS && any.size >= needDays && calls.size >= REMARKETING_MIN_CALL_DAYS && spaced,
  };
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What is still missing, in the consultant's words. One point per line. */
export function remarketingNotReadyMessage(r: RemarketingReadiness, stageLabel: string): string {
  const lines = [`This lead can't move to ${stageLabel} yet. Still needed:`];
  if (r.days < REMARKETING_MIN_DAYS) {
    lines.push(`• ${plural(REMARKETING_MIN_DAYS - r.days, "more day")} with you (${r.days} of ${REMARKETING_MIN_DAYS} so far)`);
  }
  if (r.attemptDays < r.needDays) {
    lines.push(`• Contact on ${r.needDays} different days (${r.attemptDays} so far)`);
  }
  if (!r.spaced) {
    lines.push(`• Contact on two days after the first week, at least ${REMARKETING_LATE_GAP_DAYS} days apart`);
  }
  if (r.callDays < REMARKETING_MIN_CALL_DAYS) {
    lines.push(`• Calls on ${REMARKETING_MIN_CALL_DAYS} different days (${r.callDays} so far)`);
  }
  lines.push(
    "",
    "Several contacts on the same day count once. Log each call with the Call button. Opening a WhatsApp chat doesn't count, because the CRM can't see whether a message was sent.",
    "",
    "Refused, not eligible or wrong number? Close the lead with the right stage instead.",
  );
  return lines.join("\n");
}

export const REMARKETING_NOTE_MESSAGE =
  `Say why this lead is going to Re-marketing (at least ${REMARKETING_NOTE_MIN} characters). ` +
  "If you're on the mobile app and see no box for it, make this move on the DesGro website.";

export const REMARKETING_CREATE_MESSAGE =
  "A new lead can't start in Re-marketing. Create it in its normal stage and work it first.";

export function validRemarketingNote(note: string | null | undefined): boolean {
  return (note ?? "").trim().length >= REMARKETING_NOTE_MIN;
}
