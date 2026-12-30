import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  crmLeadStatus: { findMany: vi.fn() },
  lead: { groupBy: vi.fn(), count: vi.fn(), findMany: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));

import { agencyFiltersFromQuery, getAgencyDashboard } from "@/lib/agency-dashboard";
import { generateAgencyPassword } from "@/lib/agency-auth";
import { config } from "@/middleware";

beforeEach(() => {
  vi.clearAllMocks();
  db.crmLeadStatus.findMany.mockResolvedValue([{ id: "new", label: "New", kind: "active" }, { id: "won", label: "Enrolled", kind: "won" }]);
  db.lead.groupBy.mockImplementation(async (a: { by: string[] }) =>
    a.by.includes("statusId")
      ? [{ campaign: "A", statusId: "new", _count: { _all: 3 } }, { campaign: null, statusId: "won", _count: { _all: 1 } }]
      : a.by.includes("qualityRating")
        ? [{ campaign: "A", qualityRating: "poor", _count: { _all: 2 } }, { campaign: "A", qualityRating: null, _count: { _all: 1 } }]
        : [{ campaign: "A" }, { campaign: null }],
  );
  db.lead.count.mockResolvedValue(4);
  db.lead.findMany.mockResolvedValue([]);
});

describe("getAgencyDashboard", () => {
  it("adds up campaigns and the total", async () => {
    const d = await getAgencyDashboard({ days: 30, campaign: null, stage: null, page: 9 });
    expect(d.total).toMatchObject({ leads: 4, byStage: { new: 3, won: 1 }, quality: { poor: 2, good: 0 } });
    expect(d.campaigns.map((c) => [c.campaign, c.leads])).toEqual([["A", 3], ["(no campaign)", 1]]);
    expect(d.page).toBe(1);
  });
  it("reads only the sheet's leads, from midnight India time", async () => {
    await getAgencyDashboard({ days: 7, campaign: "A", stage: null, page: 1 }, new Date("2026-12-30T20:00:00Z")); // 31 Dec, 1:30 am IST
    expect(db.lead.count.mock.calls[0][0].where).toEqual({
      externalKey: { startsWith: "meta_" }, createdAt: { gte: new Date("2026-12-24T18:30:00Z") }, campaign: "A",
    });
  });
  it("never asks the database for anything that identifies a person", async () => {
    await getAgencyDashboard({ days: 30, campaign: null, stage: null, page: 1 });
    expect(Object.keys(db.lead.findMany.mock.calls[0][0].select).sort()).toEqual(["campaign", "createdAt", "lastActivityAt", "qualityRating", "status", "subStatus"]);
  });
  it("falls back to safe filters", () => {
    expect(agencyFiltersFromQuery({ days: "99999", page: "-4", campaign: ["A", "B"] })).toEqual({ days: 30, campaign: "A", stage: null, page: 1 });
  });
});

describe("the portal's reach", () => {
  const gated = (path: string) => new RegExp(`^${config.matcher[0]}$`).test(path);
  it("opens only the portal without a DesGro session", () => {
    for (const p of ["/agency", "/api/agency/login", "/api/agency/logout"]) expect(gated(p)).toBe(false);
    for (const p of ["/agency-x", "/agency/x", "/api/agency-logins", "/api/crm/agency-logins", "/crm/leads", "/api/crm/leads"]) expect(gated(p)).toBe(true);
  });
  it("makes long passwords with no look-alikes", () => {
    const p = generateAgencyPassword();
    expect(p).toMatch(/^([A-HJKMNP-Za-hjkmnp-z2-9]{4}-){3}[A-HJKMNP-Za-hjkmnp-z2-9]{4}$/);
    expect(generateAgencyPassword()).not.toBe(p);
  });
});
