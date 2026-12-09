import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  crmLeadCheckin: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  waMessage: { findMany: vi.fn() },
  user: { findMany: vi.fn() },
  waTemplate: { findMany: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
const settings = vi.hoisted(() => ({ values: {} as Record<string, string> }));
vi.mock("@/lib/app-settings", () => ({
  getSetting: vi.fn(async (k: string) => settings.values[k] ?? null),
  setSetting: vi.fn(async (k: string, v: string) => void (settings.values[k] = v)),
}));
vi.mock("@/lib/wa/registry", () => ({ getWaProvider: vi.fn(async () => ({ key: "cloud" })) }));

import {
  leadCheckSeesEveryone,
  loadLeadCheckDashboard,
  saveLeadCheckSettings,
  setCheckinHandled,
} from "@/lib/crm-lead-check-dashboard-data";

const thanks = { satisfied: "a", need_info: "b", not_contacted: "c" };
const range = { key: "7d", from: Date.parse("2026-12-03T00:00:00Z"), to: Date.parse("2026-12-09T00:00:00Z") };

function raw(patch: Record<string, unknown> = {}) {
  return {
    id: "c1",
    leadId: "l1",
    userId: "bde1",
    status: "sent",
    detail: null,
    sentAt: new Date("2026-12-05T06:00:00Z"),
    conversationId: "conv1",
    providerMessageId: "wamid.1",
    answer: "not_contacted",
    answeredAt: new Date("2026-12-05T07:00:00Z"),
    crmContactedAtAnswer: true,
    handledAt: null,
    handledById: null,
    createdAt: new Date("2026-12-05T06:00:00Z"),
    assignment: { assignedAt: new Date("2026-12-04T06:00:00Z") },
    lead: { candidateName: "Anu", phoneE164: "+919800000000", phone: null, source: { label: "Meta" } },
    ...patch,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  settings.values = {};
  db.waMessage.findMany.mockResolvedValue([{ providerMessageId: "wamid.1", waStatus: "read" }]);
  db.user.findMany.mockResolvedValue([{ id: "bde1", username: "arya", leadPulseRole: { displayName: "Arya M" } }]);
});

describe("leadCheckSeesEveryone", () => {
  it("is Admin, Marketing Admin or a supervisor — never a plain BDE", () => {
    expect(leadCheckSeesEveryone({ isAdmin: true, isSupervisor: false }, "Admin")).toBe(true);
    expect(leadCheckSeesEveryone({ isAdmin: false, isSupervisor: false }, "Marketing Admin")).toBe(true);
    expect(leadCheckSeesEveryone({ isAdmin: false, isSupervisor: true }, "Sales")).toBe(true);
    expect(leadCheckSeesEveryone({ isAdmin: false, isSupervisor: false }, "BDE")).toBe(false);
  });
});

describe("loadLeadCheckDashboard", () => {
  it("scopes a BDE to their own check-ins and adds the team's numbers", async () => {
    db.crmLeadCheckin.findMany
      .mockResolvedValueOnce([raw()])
      .mockResolvedValueOnce([raw()])
      .mockResolvedValueOnce([
        { status: "sent", answer: "satisfied", crmContactedAtAnswer: true },
        { status: "skipped", answer: null, crmContactedAtAnswer: null },
      ]);
    const d = await loadLeadCheckDashboard({ range, scopeUserId: "bde1", now: range.to });
    expect(db.crmLeadCheckin.findMany.mock.calls[0][0].where.userId).toBe("bde1");
    expect(db.crmLeadCheckin.findMany.mock.calls[1][0].where.userId).toBe("bde1");
    expect(db.crmLeadCheckin.findMany.mock.calls[2][0].where.userId).toBeUndefined();
    expect(d.rows[0]).toMatchObject({ delivery: "read", answer: "not_contacted", crmContacted: true, source: "Meta" });
    expect(d.people.bde1).toBe("Arya M");
    expect(d.team).toMatchObject({ sent: 1, satisfied: 1, skipped: 1 });
  });

  it("does not filter by user for someone who sees everyone", async () => {
    db.crmLeadCheckin.findMany.mockResolvedValue([]);
    db.waMessage.findMany.mockResolvedValue([]);
    db.user.findMany.mockResolvedValue([]);
    settings.values.lead_check_enabled = "1";
    const d = await loadLeadCheckDashboard({ range, scopeUserId: null, now: range.to });
    expect(db.crmLeadCheckin.findMany).toHaveBeenCalledTimes(2);
    expect(db.crmLeadCheckin.findMany.mock.calls[0][0].where.userId).toBeUndefined();
    expect(d.team).toBeNull();
    expect(d.enabled).toBe(true);
  });
});

describe("setCheckinHandled", () => {
  it("lets the BDE mark their own answer", async () => {
    db.crmLeadCheckin.findUnique.mockResolvedValue({ userId: "bde1", answer: "need_info" });
    const at = new Date("2026-12-09T05:00:00Z");
    expect(await setCheckinHandled({ checkinId: "c1", handled: true, userId: "bde1", seesEveryone: false, now: at })).toEqual({ handledAt: at });
    expect(db.crmLeadCheckin.update).toHaveBeenCalledWith({ where: { id: "c1" }, data: { handledAt: at, handledById: "bde1" } });
  });

  it("refuses another BDE's answer, and unanswered check-ins", async () => {
    db.crmLeadCheckin.findUnique.mockResolvedValue({ userId: "bde2", answer: "need_info" });
    expect(await setCheckinHandled({ checkinId: "c1", handled: true, userId: "bde1", seesEveryone: false })).toBeNull();
    db.crmLeadCheckin.findUnique.mockResolvedValue({ userId: "bde1", answer: null });
    expect(await setCheckinHandled({ checkinId: "c1", handled: true, userId: "bde1", seesEveryone: true })).toBeNull();
    expect(db.crmLeadCheckin.update).not.toHaveBeenCalled();
  });

  it("lets a manager undo it", async () => {
    db.crmLeadCheckin.findUnique.mockResolvedValue({ userId: "bde2", answer: "not_contacted" });
    expect(await setCheckinHandled({ checkinId: "c1", handled: false, userId: "ma1", seesEveryone: true })).toEqual({ handledAt: null });
    expect(db.crmLeadCheckin.update).toHaveBeenCalledWith({ where: { id: "c1" }, data: { handledAt: null, handledById: null } });
  });
});

describe("saveLeadCheckSettings", () => {
  const input = { enabled: true, template: "lead_check_24h:en", delayHours: 24, thanks, callTask: true };

  it("restarts the clock when switched on, so the backlog is never asked", async () => {
    settings.values.lead_check_since = "2026-12-01T00:00:00.000Z";
    const now = new Date("2026-12-09T05:00:00Z");
    await saveLeadCheckSettings(input, "admin1", now);
    expect(settings.values).toMatchObject({
      lead_check_enabled: "1",
      lead_check_since: now.toISOString(),
      lead_check_delay_hours: "24",
      lead_check_call_task: "1",
      lead_check_thanks: JSON.stringify(thanks),
    });
  });

  it("keeps the clock when it was already on", async () => {
    settings.values = { lead_check_enabled: "1", lead_check_since: "2026-12-01T00:00:00.000Z" };
    await saveLeadCheckSettings({ ...input, delayHours: 36 }, "admin1", new Date("2026-12-09T05:00:00Z"));
    expect(settings.values.lead_check_since).toBe("2026-12-01T00:00:00.000Z");
    expect(settings.values.lead_check_delay_hours).toBe("36");
  });
});
