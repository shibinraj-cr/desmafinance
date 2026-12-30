import { describe, expect, it } from "vitest";
import { firstCounselled, isAgreedNextStep, qualifiedVerdict, type QualifiedFacts } from "@/lib/crm-qualified";
import { readMetaLeadId } from "@/lib/crm-meta-lead-id";
import { buildLeadWhere, leadFilterParamsFromQuery } from "@/lib/crm-leads";

const at = (s: string) => new Date(s);
const MARK = at("2027-01-04T05:30:00Z"); // 11:00 IST
const NOW = at("2027-01-06T06:00:00Z");
const mark = { at: MARK, actorId: "bde", code: "counselling_done", order: 70 };
const task = { dueAt: at("2027-01-08T00:00:00Z"), createdAt: MARK, byPerson: true };
const base: QualifiedFacts = {
  statusChanges: [mark], hasService: true, hasQualification: true, serviceSetAt: null, qualificationSetAt: null,
  tasks: [task], qualityRating: null, stageKind: "active", wonAt: null,
};
const v = (o: Partial<QualifiedFacts>, now = NOW) => qualifiedVerdict({ ...base, ...o }, now);

describe("qualifiedVerdict", () => {
  it("qualifies a complete lead, dated when the last fact arrived", () => {
    expect(v({})).toEqual({ state: "qualified", counselledAt: MARK, qualifiedAt: MARK, markedById: "bde" });
    const late = at("2027-01-04T20:00:00Z");
    expect(v({ serviceSetAt: late })).toMatchObject({ qualifiedAt: late });
  });
  it("waits 24 hours from the last fact, to the millisecond", () => {
    expect(v({}, new Date(MARK.getTime() + 86_400_000 - 1)).state).toBe("settling");
    expect(v({}, new Date(MARK.getTime() + 86_400_000)).state).toBe("qualified");
  });
  it("names what is missing", () => {
    expect(v({ hasService: false, hasQualification: false, tasks: [] })).toMatchObject({ missing: ["service", "qualification", "follow_up"] });
  });
  it("leaves out Poor, Junk, lost and already-sold leads", () => {
    expect(v({ qualityRating: "poor" }).state).toBe("excluded");
    expect(v({ qualityRating: "junk" }).state).toBe("excluded");
    expect(v({ qualityRating: "average" }).state).toBe("qualified");
    expect(v({ stageKind: "lost" }).state).toBe("excluded");
    expect(v({ wonAt: MARK }).state).toBe("excluded");
    expect(v({ wonAt: new Date(MARK.getTime() + 1) }).state).toBe("qualified");
  });
  it("ignores marks saved before the status code was recorded", () => {
    expect(v({ statusChanges: [{ ...mark, code: null, order: null }] }).state).toBe("not_counselled");
  });
});

describe("firstCounselled", () => {
  const next = (mins: number, order: number) => ({ at: new Date(MARK.getTime() + mins * 60_000), actorId: "bde", code: "x", order });
  it("drops a mark moved back within the hour, keeps one moved on or moved back later", () => {
    expect(firstCounselled([mark, next(10, 20)])).toBeNull();
    expect(firstCounselled([mark, next(10, 90)])).toBe(mark);
    expect(firstCounselled([mark, next(61, 20)])).toBe(mark);
  });
});

describe("isAgreedNextStep", () => {
  it("needs a person and a date after the counselling", () => {
    expect(isAgreedNextStep(task, MARK)).toBe(true);
    expect(isAgreedNextStep({ ...task, byPerson: false }, MARK)).toBe(false);
    expect(isAgreedNextStep({ ...task, dueAt: null }, MARK)).toBe(false);
    expect(isAgreedNextStep({ ...task, dueAt: at("2027-01-03T00:00:00Z") }, MARK)).toBe(false);
  });
  it("counts a same-day task only when it was booked with the mark", () => {
    const today = at("2027-01-04T00:00:00Z");
    expect(isAgreedNextStep({ ...task, dueAt: today }, MARK)).toBe(true);
    expect(isAgreedNextStep({ ...task, dueAt: today, createdAt: at("2027-01-02T05:00:00Z") }, MARK)).toBe(false);
  });
});

describe("readMetaLeadId", () => {
  it("takes text ids, with or without Meta's prefix", () => {
    expect(readMetaLeadId({ id: "l:1234567890123456" })).toEqual({ id: "1234567890123456", wasNumber: false });
    expect(readMetaLeadId({ " Lead ID ": "12345678901234567" }).id).toBe("12345678901234567");
  });
  it("refuses numbers, which Sheets has rounded, and says so", () => {
    expect(readMetaLeadId({ id: 1234567890123456 })).toEqual({ id: null, wasNumber: true });
  });
  it("ignores other columns, prefixes and lengths", () => {
    expect(readMetaLeadId({ Phone: "123456789012345", id: "f:123456789012345", lead_id: "42" })).toEqual({ id: null, wasNumber: false });
    expect(readMetaLeadId({ id: 7 }).wasNumber).toBe(false);
  });
});

describe("the Qualified filter", () => {
  const q = (canSeeQualified: boolean) =>
    JSON.stringify(buildLeadWhere(leadFilterParamsFromQuery(new URLSearchParams("qualified=any"), { isBde: false, userId: "u", canSeeQualified })));
  it("works for those allowed, and is ignored for a consultant typing the URL", () => {
    expect(q(true)).toContain('"qualified"');
    expect(q(false)).not.toContain('"qualified"');
  });
});
