import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { latestRunRange } from "@/lib/team-performance";

describe("latestRunRange (Unanswered page default)", () => {
  it("opens on the latest report day on the 1st, when month-to-date would be empty", () => {
    const r = latestRunRange("2026-11-30", "2026-12-01");
    expect(r.start).toBe("2026-11-30");
    expect(r.end).toBe("2026-12-01");
    expect(r.label).toContain("30 Nov 2026");
  });

  it("stays on the old report day when a run is missed, so the gap is visible", () => {
    const r = latestRunRange("2026-11-27", "2026-12-01");
    expect(r).toMatchObject({ start: "2026-11-27", end: "2026-12-01" });
  });

  it("never ends before the report day", () => {
    const r = latestRunRange("2026-12-02", "2026-12-01");
    expect(r).toMatchObject({ start: "2026-12-02", end: "2026-12-02" });
  });

  it("falls back to today when nothing has been ingested", () => {
    expect(latestRunRange(null, "2026-12-01")).toMatchObject({ start: "2026-12-01", end: "2026-12-01" });
  });
});
