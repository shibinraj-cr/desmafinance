import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  crmLeadCheckin: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  waMessage: { findMany: vi.fn() },
  user: { findMany: vi.fn() },
  waTemplate: { findMany: vi.fn() },
  leadPulseRole: { findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
  leadPulseAuditLog: { create: vi.fn() },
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

const intro = vi.hoisted(() => ({ on: true }));
vi.mock("@/lib/crm-webhook", () => ({
  isLeadAssignedCloudEnabled: vi.fn(async () => intro.on),
  getWabisWebhookConfig: vi.fn(async () => ({ enabled: false, secret: null })),
}));
import {
  isAutomationApprover,
  listAutomationConsultants,
  pendingAutomationApprovals,
  setAutomationDecision,
} from "@/lib/crm-consultant-automations";
import type { Permissions } from "@/lib/rbac";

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

describe("per-consultant decisions", () => {
  const now = new Date("2026-12-29T08:00:00Z");
  beforeEach(() => {
    intro.on = true;
    settings.values = { lead_check_enabled: "1" };
  });

  it("lists every L2, active first, and calls either switched-off flag inactive", async () => {
    const r = (userId: string, active: boolean, isActive: boolean, leadCheck: string, assignIntroPending = false, sendAssignIntro = true) => ({
      userId, displayName: userId.toUpperCase(), active, leadCheck, assignIntroPending, sendAssignIntro, user: { username: userId, isActive },
    });
    db.leadPulseRole.findMany.mockResolvedValue([r("a", true, false, "on"), r("b", true, true, "on", false, false), r("c", false, true, "off"), r("d", true, true, "odd", true)]);
    expect(await listAutomationConsultants()).toEqual([
      { userId: "b", name: "B", active: true, intro: "off", leadCheck: "on" },
      { userId: "d", name: "D", active: true, intro: "pending", leadCheck: "pending" },
      { userId: "a", name: "A", active: false, intro: "on", leadCheck: "on" },
      { userId: "c", name: "C", active: false, intro: "on", leadCheck: "off" },
    ]);
    expect(db.leadPulseRole.findMany.mock.calls[0][0].where).toEqual({ role: "l2" });
  });

  it("asks each open question about active L2s only", async () => {
    db.leadPulseRole.findMany.mockResolvedValue([
      { userId: "b", displayName: "", leadCheck: "pending", assignIntroPending: true, user: { username: "bina" } },
      { userId: "c", displayName: "C", leadCheck: "on", assignIntroPending: true, user: { username: "c" } },
    ]);
    expect(await pendingAutomationApprovals()).toEqual([
      { userId: "b", name: "bina", automation: "intro" },
      { userId: "b", name: "bina", automation: "leadCheck" },
      { userId: "c", name: "C", automation: "intro" },
    ]);
    expect(db.leadPulseRole.findMany.mock.calls[0][0].where).toEqual({
      role: "l2", active: true, user: { isActive: true }, OR: [{ assignIntroPending: true }, { leadCheck: "pending" }],
    });
  });

  it("doesn't ask about a message that is switched off for everyone", async () => {
    db.leadPulseRole.findMany.mockResolvedValue([{ userId: "b", displayName: "B", leadCheck: "pending", assignIntroPending: true, user: { username: "b" } }]);
    settings.values = {};
    expect(await pendingAutomationApprovals()).toEqual([{ userId: "b", name: "B", automation: "intro" }]);
    intro.on = false;
    db.leadPulseRole.findMany.mockClear();
    expect(await pendingAutomationApprovals()).toEqual([]);
    expect(db.leadPulseRole.findMany).not.toHaveBeenCalled();
  });

  it("asks the Marketing Admin, never a system admin or a BDE", async () => {
    const perms = (p: Partial<Permissions>) => ({ isAdmin: false, roleName: "X", ...p }) as Permissions;
    db.leadPulseRole.findUnique.mockResolvedValue(null);
    expect(await isAutomationApprover("u", perms({ roleName: "Marketing Admin" }))).toBe(true);
    expect(await isAutomationApprover("u", perms({ isAdmin: true, roleName: "Admin" }))).toBe(false);
    db.leadPulseRole.findUnique.mockResolvedValue({ role: "l2", active: true });
    expect(await isAutomationApprover("u", perms({}))).toBe(false);
  });

  it("records a decision and who made it", async () => {
    db.leadPulseRole.updateMany.mockResolvedValue({ count: 1 });
    expect(await setAutomationDecision({ userId: "b", automation: "leadCheck", decision: "on", actorId: "ma", now })).toBe(true);
    expect(db.leadPulseRole.updateMany).toHaveBeenCalledWith({
      where: { userId: "b", role: "l2", leadCheck: { not: "on" } },
      data: { leadCheck: "on", leadCheckDecidedAt: now },
    });
    expect(db.leadPulseAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ actorUserId: "ma", eventType: "automation_decided", targetId: "b" }),
    });
    await setAutomationDecision({ userId: "b", automation: "intro", decision: "off", actorId: "ma", now });
    expect(db.leadPulseRole.updateMany).toHaveBeenLastCalledWith({
      where: { userId: "b", role: "l2", OR: [{ assignIntroPending: true }, { sendAssignIntro: true }] },
      data: { assignIntroPending: false, sendAssignIntro: false },
    });
  });

  it.each([
    ["leadCheck", { leadCheck: "pending" }],
    ["intro", { assignIntroPending: true }],
  ] as const)("does not let a stale pop-up overturn an answer on %s, or log it", async (automation, where) => {
    db.leadPulseRole.updateMany.mockResolvedValue({ count: 0 });
    expect(await setAutomationDecision({ userId: "b", automation, decision: "off", actorId: "ma", onlyIfPending: true, now })).toBe(false);
    expect(db.leadPulseRole.updateMany.mock.calls[0][0].where).toEqual({ userId: "b", role: "l2", ...where });
    expect(db.leadPulseAuditLog.create).not.toHaveBeenCalled();
  });
});
