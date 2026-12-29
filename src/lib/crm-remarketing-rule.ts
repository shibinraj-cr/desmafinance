/**
 * When a consultant may park a lead in Re-marketing: only after the lead has had
 * a fair chance — {@link REMARKETING_MIN_DAYS} days with them, real contact
 * attempts on different days (some of them calls), and a note saying why.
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
import { istDayKey } from "./dates";
import { isCentralisedStatus } from "./crm-leads";

export const REMARKETING_MIN_DAYS = 21;
/** Different (India) days with at least one real attempt. */
export const REMARKETING_MIN_ATTEMPT_DAYS = 3;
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
      return "call";
    case "VOXBAY_CALL":
      // Dialling out is an attempt whatever came of it; an incoming call counts only if answered.
      return m.direction === "incoming" && m.outcome !== "answered" ? null : "call";
    case "WHATSAPP_SENT":
      return m.via === "wa_me" ? null : "message";
    case "DM_SENT":
      return "message";
    case "EMAIL_SENT":
      return m.bulk === true || m.delivery === "mailto" ? null : "message";
    default:
      return null;
  }
}

export type RemarketingReadiness = { days: number; attemptDays: number; callDays: number; ready: boolean };

/** `attempts` = the consultant's own activity since the lead was assigned to them. */
export function remarketingReadiness(
  since: Date,
  attempts: { type: string; metadata: unknown; occurredAt: Date }[],
  now: Date,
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
  return {
    days,
    attemptDays: any.size,
    callDays: calls.size,
    ready:
      days >= REMARKETING_MIN_DAYS &&
      any.size >= REMARKETING_MIN_ATTEMPT_DAYS &&
      calls.size >= REMARKETING_MIN_CALL_DAYS,
  };
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What is still missing, in the consultant's words. */
export function remarketingNotReadyMessage(r: RemarketingReadiness, stageLabel: string): string {
  const missing: string[] = [];
  if (r.days < REMARKETING_MIN_DAYS) {
    missing.push(
      `it has been with you ${plural(r.days, "day")}; it needs ${REMARKETING_MIN_DAYS} (${REMARKETING_MIN_DAYS - r.days} to go)`,
    );
  }
  if (r.attemptDays < REMARKETING_MIN_ATTEMPT_DAYS) {
    missing.push(`you have contact attempts on ${plural(r.attemptDays, "day")}; it needs ${REMARKETING_MIN_ATTEMPT_DAYS} different days`);
  }
  if (r.callDays < REMARKETING_MIN_CALL_DAYS) {
    missing.push(`you have calls on ${plural(r.callDays, "day")}; it needs ${REMARKETING_MIN_CALL_DAYS} different days`);
  }
  return (
    `This lead can't move to ${stageLabel} yet: ${missing.join("; ")}. ` +
    "Log every call with Log call. Opening a WhatsApp chat doesn't count, because the CRM can't see whether a message was sent. " +
    "If the candidate refused, isn't eligible or the number is wrong, close the lead with the right stage instead."
  );
}

export const REMARKETING_NOTE_MESSAGE =
  `Say why this lead is going to Re-marketing (at least ${REMARKETING_NOTE_MIN} characters). ` +
  "If you're on the mobile app and see no box for it, make this move on the DesGro website.";

export const REMARKETING_CREATE_MESSAGE =
  "A new lead can't start in Re-marketing. Create it in its normal stage and work it first.";

export function validRemarketingNote(note: string | null | undefined): boolean {
  return (note ?? "").trim().length >= REMARKETING_NOTE_MIN;
}
