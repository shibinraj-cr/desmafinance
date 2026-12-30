/**
 * The Qualified rule. Pure, so the lead page and the hourly job agree.
 *
 * A lead is Qualified once a consultant has marked it Counselling Done AND the
 * lead holds a service, a qualification and a follow-up with a date. DesGro
 * works this out; nobody ticks it. Sending it to Meta is separate, and off
 * unless an admin turns it on (meta-capi.ts).
 */

import { istDayKey } from "./dates";

export const COUNSELLED_STATUS_CODE = "counselling_done";

/** What "Counselling Done" means. Shown on the lead page and in the CRM guide. */
export const COUNSELLED_RULE = [
  "You had a real two-way call or chat. A template, a brochure or a voicemail doesn't count.",
  "You confirmed the candidate's qualification, and it fits a service we offer.",
  "The candidate said they want that service.",
  "You agreed a next step, with a date.",
] as const;

/** Time to fix a wrong click before the record is written. */
export const QUALIFIED_SETTLE_MS = 24 * 3_600_000;
/** A mark moved back to an earlier status this soon was a slip, not a counselling. */
export const MARK_UNDO_MS = 3_600_000;
/** How long after the mark the missing details can still be filled in. */
export const QUALIFIED_WINDOW_MS = 30 * 24 * 3_600_000;

export type MissingDetail = "service" | "qualification" | "follow_up";
export const MISSING_LABEL: Record<MissingDetail, string> = {
  service: "service",
  qualification: "qualification",
  follow_up: "next follow-up date",
};

export type FollowUpTask = { dueAt: Date | null; createdAt: Date; byPerson: boolean };

/**
 * A follow-up counts when a person booked it for after the counselling. A task
 * for "today" is stored as 05:30 IST, before most calls, so a same-day one
 * counts if it was booked with the mark rather than being the call itself.
 */
export function isAgreedNextStep(t: FollowUpTask, counselledAt: Date): boolean {
  if (!t.byPerson || !t.dueAt) return false;
  if (t.dueAt.getTime() >= counselledAt.getTime()) return true;
  return istDayKey(t.dueAt) === istDayKey(counselledAt) && t.createdAt.getTime() >= counselledAt.getTime() - MARK_UNDO_MS;
}

export function missingDetails(l: { hasService: boolean; hasQualification: boolean; hasNextStep: boolean }): MissingDetail[] {
  const out: MissingDetail[] = [];
  if (!l.hasService) out.push("service");
  if (!l.hasQualification) out.push("qualification");
  if (!l.hasNextStep) out.push("follow_up");
  return out;
}

export type StatusChange = { at: Date; actorId: string | null; code: string | null; order: number | null };

/** The first Counselling Done that wasn't taken back within the hour. `changes` oldest first. */
export function firstCounselled(changes: StatusChange[]): StatusChange | null {
  return firstLastingMark(changes, COUNSELLED_STATUS_CODE);
}

/** The first time a status was set and not taken back within the hour. */
export function firstLastingMark(changes: StatusChange[], code: string): StatusChange | null {
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    if (c.code !== code) continue;
    const next = changes[i + 1];
    const undone =
      !!next &&
      next.at.getTime() - c.at.getTime() <= MARK_UNDO_MS &&
      (next.order === null || (c.order !== null && next.order < c.order));
    if (!undone) return c;
  }
  return null;
}

export type QualifiedFacts = {
  statusChanges: StatusChange[];
  hasService: boolean;
  hasQualification: boolean;
  /** When each was first filled in by hand; null when it came in with the lead. */
  serviceSetAt: Date | null;
  qualificationSetAt: Date | null;
  tasks: FollowUpTask[];
  qualityRating: string | null;
  stageKind: string;
  /** When the lead first reached Pipeline or Enrolled. */
  wonAt: Date | null;
};

export type QualifiedVerdict =
  | { state: "qualified"; counselledAt: Date; qualifiedAt: Date; markedById: string | null }
  | { state: "settling"; counselledAt: Date }
  | { state: "missing"; counselledAt: Date; missing: MissingDetail[] }
  | { state: "excluded"; counselledAt: Date; reason: "poor_or_junk" | "closed" | "already_won" }
  | { state: "not_counselled" };

export function qualifiedVerdict(f: QualifiedFacts, now: Date): QualifiedVerdict {
  const mark = firstCounselled(f.statusChanges);
  if (!mark) return { state: "not_counselled" };
  const counselledAt = mark.at;

  if (f.qualityRating === "poor" || f.qualityRating === "junk") return { state: "excluded", counselledAt, reason: "poor_or_junk" };
  if (f.stageKind === "lost") return { state: "excluded", counselledAt, reason: "closed" };

  const steps = f.tasks.filter((t) => isAgreedNextStep(t, counselledAt));
  const missing = missingDetails({
    hasService: f.hasService,
    hasQualification: f.hasQualification,
    hasNextStep: steps.length > 0,
  });
  if (missing.length > 0) {
    // Already sold: the details filled in afterwards say nothing new.
    if (f.wonAt) return { state: "excluded", counselledAt, reason: "already_won" };
    return { state: "missing", counselledAt, missing };
  }

  const qualifiedAt = new Date(
    Math.max(
      counselledAt.getTime(),
      Math.min(...steps.map((t) => t.createdAt.getTime())),
      f.serviceSetAt?.getTime() ?? 0,
      f.qualificationSetAt?.getTime() ?? 0,
    ),
  );
  // It has to come BEFORE the sale to say anything about it.
  if (f.wonAt && f.wonAt.getTime() <= qualifiedAt.getTime()) return { state: "excluded", counselledAt, reason: "already_won" };
  if (now.getTime() - qualifiedAt.getTime() < QUALIFIED_SETTLE_MS) return { state: "settling", counselledAt };
  return { state: "qualified", counselledAt, qualifiedAt, markedById: mark.actorId };
}
