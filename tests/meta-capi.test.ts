import { describe, expect, it } from "vitest";
import { buildBody, entryFor, reachedSteps, refusalKind, type LeadFacts } from "@/lib/meta-capi";

const T = Date.parse("2027-01-10T06:00:00Z");
const h = (n: number) => new Date(T + n * 3_600_000);
const base: LeadFacts = { stageCode: "follow_up", qualityRating: null, qualifiedAt: null, statusChanges: [], stageChanges: [], ratings: [], enrolledAt: null };
const names = new Set(["pipeline"]);
const steps = (f: Partial<LeadFacts>, now = h(48)) => reachedSteps({ ...base, ...f }, names, now).map((s) => s.milestone);

describe("reachedSteps", () => {
  it("reports each of the agreed signals", () => {
    expect(steps({ qualifiedAt: h(0) })).toEqual(["qualified"]);
    expect(steps({ statusChanges: [{ at: h(0), actorId: null, code: "documents_received", order: 120 }] })).toEqual(["documents"]);
    expect(steps({ qualityRating: "good", ratings: [{ at: h(0), to: "good" }] })).toEqual(["good"]);
    expect(steps({ stageCode: "pipeline", stageChanges: [{ at: h(0), to: "Pipeline" }] })).toEqual(["pipeline"]);
  });
  it("adds Pipeline to a lead that went straight to Enrolled", () => {
    expect(steps({ stageCode: "enrolled", enrolledAt: h(0) })).toEqual(["pipeline", "enrolled"]);
  });
  it("waits an hour, so a wrong click is never sent", () => {
    expect(steps({ stageCode: "pipeline", stageChanges: [{ at: h(0), to: "pipeline" }] }, h(0.5))).toEqual([]);
    expect(steps({ stageCode: "follow_up", stageChanges: [{ at: h(0), to: "pipeline" }] })).toEqual([]);
    expect(steps({ stageCode: "follow_up", enrolledAt: h(0) })).toEqual([]);
    expect(steps({ qualityRating: "average", ratings: [{ at: h(0), to: "good" }, { at: h(1), to: "average" }] })).toEqual([]);
  });
});

it("credits a step to the last form entry before it", () => {
  const a = { capturedAt: h(0) };
  const b = { capturedAt: h(10) };
  expect(entryFor([a, b], h(5))).toBe(a);
  expect(entryFor([b, a], h(11))).toBe(b);
  expect(entryFor([a], h(-1))).toBeNull();
});

describe("buildBody", () => {
  const e = { id: "dg:12345678901234567:good", metaLeadId: "12345678901234567", milestone: "good", occurredAt: h(0) };
  it("matches Meta's shape and keeps all 17 digits", () => {
    const body = buildBody([e]);
    expect(body).toContain('"lead_id":12345678901234567}');
    // Exactly these fields. Anything more would be sharing more about a person.
    expect(body).toBe(
      `{"data":[{"event_name":"good_lead","event_time":${T / 1000},"event_id":"${e.id}","action_source":"system_generated","user_data":{"lead_id":12345678901234567},"custom_data":{"event_source":"crm","lead_event_source":"DesGro"}}]}`,
    );
  });
  it("adds the test code only when given, and refuses a bad id", () => {
    expect(JSON.parse(buildBody([e], "TEST1")).test_event_code).toBe("TEST1");
    expect(() => buildBody([{ ...e, metaLeadId: "abc" }])).toThrow();
  });
});

it("tells a broken token from a busy Meta from a bad event", () => {
  expect(refusalKind(400, "190")).toBe("auth");
  expect(refusalKind(403, "200")).toBe("auth");
  expect(refusalKind(400, "4")).toBe("retry");
  expect(refusalKind(503, null)).toBe("retry");
  expect(refusalKind(400, "100", "Invalid parameter")).toBe("refused");
  expect(refusalKind(400, "100", "Unsupported post request. Object with ID '1' does not exist")).toBe("auth");
});
