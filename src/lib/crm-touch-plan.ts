/**
 * The suggested touch-point days for a lead, and where its consultant is on them:
 * day 1 (assignment), 2, 4, 7, the Saturday after that, and a week later.
 *
 * Guidance only. What actually lets a lead into Re-marketing is
 * remarketingReadiness (crm-remarketing-rule.ts); this turns the same reading
 * into "3 of 6, next Mon 11 Jan", so the two can never disagree.
 *
 * Pure: the reads live in crm-remarketing-rule-data.ts.
 */
import { dayKeyDiff, istDayKey } from "./dates";
import { addDays } from "./lead-pulse-dates";
import { isWorkingDay } from "./ops-dates";
import {
  REMARKETING_FIRST_WEEK_DAYS,
  REMARKETING_LATE_GAP_DAYS,
  REMARKETING_MIN_CALL_DAYS,
  REMARKETING_MIN_DAYS,
  type RemarketingReadiness,
} from "./crm-remarketing-rule";

const FIRST_WEEK_DAYS = [1, 2, 4, 7] as const;

function toWorkingDay(key: string, holidays: ReadonlySet<string>): string {
  let k = key;
  // Bounded: a mis-filled holiday calendar must not hang the lead page.
  for (let i = 0; i < 31 && !isWorkingDay(k, holidays); i++) k = addDays(k, 1);
  return k;
}

const later = (a: string, b: string) => (a > b ? a : b);

/** The six suggested days, YYYY-MM-DD, on working days and never two on one day. */
export function touchSchedule(sinceKey: string, holidays: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const push = (key: string) => {
    const last = out[out.length - 1];
    out.push(toWorkingDay(last ? later(key, addDays(last, 1)) : key, holidays));
  };
  for (const n of FIRST_WEEK_DAYS) push(addDays(sinceKey, n - 1));
  // The first Saturday after the fourth touch.
  let sat = addDays(out[3], 1);
  while (new Date(`${sat}T00:00:00Z`).getUTCDay() !== 6) sat = addDays(sat, 1);
  push(sat);
  push(addDays(out[4], REMARKETING_LATE_GAP_DAYS));
  return out;
}

export type TouchDue = { number: number; date: string };

export type TouchPlan = {
  done: number;
  need: number;
  callsDone: number;
  callsNeed: number;
  /** Days with the consultant, and the minimum. */
  days: number;
  daysNeed: number;
  touchedToday: boolean;
  /** Next touch due; `number` is its place in the count. null = none left to make. */
  next: TouchDue | null;
  /** The one after, if the consultant calls today. */
  afterToday: TouchDue | null;
  /** A date to book the next follow-up for: `next`, but never today. */
  bookDate: string | null;
  /** The first day the lead could go to Re-marketing on time alone. */
  earliestMove: string;
  ready: boolean;
};

function nextTouch(
  r: Pick<RemarketingReadiness, "rule" | "attemptDays" | "needDays" | "callDays" | "firstLateDay" | "spaced" | "touchedToday">,
  schedule: string[],
  today: string,
  holidays: ReadonlySet<string>,
): TouchDue | null {
  const lateLeft = r.spaced ? 0 : r.firstLateDay ? 1 : 2;
  const left = Math.max(r.needDays - r.attemptDays, lateLeft, REMARKETING_MIN_CALL_DAYS - r.callDays);
  if (left <= 0) return null;
  // The old leads' lighter rule has no schedule: just the next day that can count.
  let due = r.touchedToday ? addDays(today, 1) : today;
  if (r.rule === "full") {
    due = later(due, schedule[Math.max(0, schedule.length - left)]);
    // The last spaced touch counts only a week after the first one.
    if (left === lateLeft && r.firstLateDay) due = later(due, addDays(r.firstLateDay, REMARKETING_LATE_GAP_DAYS));
  }
  return { number: r.attemptDays + 1, date: toWorkingDay(due, holidays) };
}

export function touchPlan(
  r: RemarketingReadiness,
  since: Date,
  now: Date,
  holidays: ReadonlySet<string>,
): TouchPlan {
  const today = istDayKey(now);
  const sinceKey = istDayKey(since);
  const schedule = touchSchedule(sinceKey, holidays);
  const next = nextTouch(r, schedule, today, holidays);

  // The same lead once today's call is logged. A second call on a day that
  // already had one changes nothing.
  const lateToday = dayKeyDiff(sinceKey, today) >= REMARKETING_FIRST_WEEK_DAYS;
  const afterToday = r.touchedToday
    ? next
    : nextTouch(
        {
          ...r,
          touchedToday: true,
          attemptDays: r.attemptDays + 1,
          callDays: r.callDays + 1,
          spaced:
            r.spaced ||
            (lateToday && !!r.firstLateDay && dayKeyDiff(r.firstLateDay, today) >= REMARKETING_LATE_GAP_DAYS),
          firstLateDay: r.firstLateDay ?? (lateToday ? today : null),
        },
        schedule,
        today,
        holidays,
      );
  return {
    done: r.attemptDays,
    need: r.needDays,
    callsDone: r.callDays,
    callsNeed: REMARKETING_MIN_CALL_DAYS,
    days: r.days,
    daysNeed: REMARKETING_MIN_DAYS,
    touchedToday: r.touchedToday,
    next,
    afterToday,
    bookDate: next && (next.date > today ? next.date : toWorkingDay(addDays(today, 1), holidays)),
    earliestMove: istDayKey(since.getTime() + REMARKETING_MIN_DAYS * 86_400_000),
    ready: r.ready,
  };
}

/** "Mon 11 Jan" for a YYYY-MM-DD day, or "today" / "tomorrow". */
export function touchDayLabel(key: string, todayKey: string): string {
  const diff = dayKeyDiff(todayKey, key);
  if (diff === 0) return "today";
  if (diff === 1) return "tomorrow";
  return new Date(`${key}T00:00:00Z`)
    .toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })
    .replace(",", "");
}
