import { describe, expect, it } from "vitest";
import { addDays } from "@/lib/lead-pulse-dates";
import { touchDayLabel, touchPlan, touchSchedule } from "@/lib/crm-touch-plan";
import { remarketingReadiness, type RemarketingRuleKind } from "@/lib/crm-remarketing-rule";

const none = new Set<string>();
/** 11:00 IST on a day. */
const at = (key: string) => new Date(`${key}T05:30:00Z`);
const call = (key: string) => ({ type: "CALL_LOGGED", metadata: { outcome: "connected" }, occurredAt: new Date(at(key).getTime() + 60_000) });
const plan = (since: string, touches: string[], today: string, rule: RemarketingRuleKind = "full", hol = none) => {
  const now = new Date(at(today).getTime() + 3_600_000);
  return touchPlan(remarketingReadiness(at(since), touches.map(call), now, rule), at(since), now, hol);
};

describe("touchSchedule", () => {
  it("is day 1, 2, 4, 7, the next Saturday and a week later, off Sundays", () => {
    expect(touchSchedule("2027-01-04", none)).toEqual([
      "2027-01-04", "2027-01-05", "2027-01-07", "2027-01-11", "2027-01-16", "2027-01-23",
    ]);
  });

  it("moves off holidays without putting two touches on one day", () => {
    expect(touchSchedule("2027-01-04", new Set(["2027-01-05", "2027-01-06", "2027-01-16"]))).toEqual([
      "2027-01-04", "2027-01-07", "2027-01-08", "2027-01-11", "2027-01-18", "2027-01-25",
    ]);
  });

  it("satisfies the rule on day 21 whichever weekday the lead arrives", () => {
    for (let i = 0; i < 7; i++) {
      const since = addDays("2027-01-04", i);
      const days = touchSchedule(since, none);
      expect(new Set(days).size).toBe(6);
      expect(plan(since, days, addDays(since, 28)).ready, since).toBe(true);
    }
  });

  it("following each suggested date in turn always gets there, even after a slow start", () => {
    for (const start of [0, 1, 5, 12]) {
      for (let i = 0; i < 7; i++) {
        const since = addDays("2027-01-04", i);
        const touches: string[] = [];
        let today = addDays(since, start);
        for (let n = 0; n < 12; n++) {
          const p = plan(since, touches, today);
          if (!p.next) break;
          today = p.next.date;
          touches.push(today);
        }
        expect(plan(since, touches, addDays(today, 21)).ready, `${since}+${start}`).toBe(true);
        expect(touches).toHaveLength(6);
      }
    }
  });
});

describe("touchPlan", () => {
  it("says what is done and what is next", () => {
    const p = plan("2027-01-04", ["2027-01-04", "2027-01-05", "2027-01-07"], "2027-01-08");
    expect(p).toMatchObject({ done: 3, need: 6, days: 4, next: { number: 4, date: "2027-01-11" }, earliestMove: "2027-01-25", ready: false });
  });

  it("never suggests a second touch on a day that has one, and never books today", () => {
    expect(plan("2027-01-04", ["2027-01-04"], "2027-01-04").next?.date).toBe("2027-01-05");
    const fresh = plan("2027-01-04", [], "2027-01-04");
    expect(fresh.next).toEqual({ number: 1, date: "2027-01-04" });
    expect(fresh.bookDate).toBe("2027-01-05");
    // Booking while logging today's call: the touch after it.
    expect(fresh.afterToday).toEqual({ number: 2, date: "2027-01-05" });
  });

  it("asks for a spaced touch when six days were done in a burst", () => {
    const burst = ["04", "05", "06", "07", "08", "09"].map((d) => `2027-01-${d}`);
    expect(plan("2027-01-04", burst, "2027-01-12").next).toEqual({ number: 7, date: "2027-01-16" });
    expect(plan("2027-01-04", [...burst, "2027-01-20"], "2027-01-21").next?.date).toBe("2027-01-27");
  });

  it("has nothing next once only time is left", () => {
    const p = plan("2027-01-04", touchSchedule("2027-01-04", none), "2027-01-24");
    expect(p).toMatchObject({ next: null, bookDate: null, ready: false });
  });

  it("gives older leads the next day that can count, not a schedule", () => {
    expect(plan("2026-12-01", ["2026-12-02"], "2027-01-09", "light")).toMatchObject({ need: 3, next: { number: 2, date: "2027-01-09" } });
  });
});

it("names days the way people do", () => {
  expect(touchDayLabel("2027-01-04", "2027-01-04")).toBe("today");
  expect(touchDayLabel("2027-01-05", "2027-01-04")).toBe("tomorrow");
  expect(touchDayLabel("2027-01-11", "2027-01-04")).toBe("Mon 11 Jan");
});
