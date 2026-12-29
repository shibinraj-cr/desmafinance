/**
 * Who counts as an inactive consultant (login off, or switched off on the Team
 * Roster), and the bells meant for them going to the Marketing Admin instead.
 * Prisma is mocked; the rule and crm-notify run for real.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  lead: { findMany: vi.fn() },
  leadPulseRole: { findUnique: vi.fn() },
  user: { findUnique: vi.fn(), findMany: vi.fn(), count: vi.fn() },
  waConversation: { findUnique: vi.fn() },
  crmNotification: { create: vi.fn(), createMany: vi.fn(), findMany: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));

import { ACTIVE_CONSULTANT_WHERE, isInactiveConsultant } from "@/lib/crm-consultant-active";
import { bellRecipients, notifyAutoAssignBlocked, notifyEnrollment, notifyLeadAssigned, notifyUnownedBroadcastReply } from "@/lib/crm-notify";

const ACTIVE = { isActive: true, leadPulseRole: { active: true } };
const LOGIN_OFF = { isActive: false, leadPulseRole: { active: true } };
const ROSTER_OFF = { isActive: true, leadPulseRole: { active: false } };

const bells = () =>
  db.crmNotification.createMany.mock.calls.flatMap((c) => (c[0] as { data: { userId: string; title: string; body: string }[] }).data);

beforeEach(() => {
  vi.clearAllMocks();
  db.user.findMany.mockResolvedValue([{ id: "ma1" }, { id: "ma2" }]);
  db.crmNotification.findMany.mockResolvedValue([]);
});

describe("isInactiveConsultant", () => {
  it("is true when either switch is off", () => {
    expect(isInactiveConsultant(ACTIVE)).toBe(false);
    expect(isInactiveConsultant(LOGIN_OFF)).toBe(true);
    expect(isInactiveConsultant(ROSTER_OFF)).toBe(true);
    expect(isInactiveConsultant({ isActive: false, leadPulseRole: null })).toBe(true);
  });
  it("is false for a login with no roster row, and for no owner at all", () => {
    expect(isInactiveConsultant({ isActive: true, leadPulseRole: null })).toBe(false);
    expect(isInactiveConsultant(null)).toBe(false);
    expect(isInactiveConsultant(undefined)).toBe(false);
  });
});

describe("bellRecipients", () => {
  it("is the owner while active, or with no roster row", async () => {
    db.user.findUnique.mockResolvedValue(ACTIVE);
    expect(await bellRecipients("bde1")).toEqual({ userIds: ["bde1"], note: "" });
    db.user.findUnique.mockResolvedValue({ isActive: true, leadPulseRole: null });
    expect(await bellRecipients("bde1")).toEqual({ userIds: ["bde1"], note: "" });
  });
  it("is the Marketing Admins, with a note, when the owner is inactive", async () => {
    for (const owner of [LOGIN_OFF, ROSTER_OFF]) {
      db.user.findUnique.mockResolvedValue(owner);
      const r = await bellRecipients("bde1");
      expect(r.userIds).toEqual(["ma1", "ma2"]);
      expect(r.note).toContain("not active");
    }
  });
  it("falls back to the owner when the check fails", async () => {
    db.user.findUnique.mockRejectedValue(new Error("db down"));
    expect(await bellRecipients("bde1")).toEqual({ userIds: ["bde1"], note: "" });
  });
});

describe("notifyLeadAssigned", () => {
  const opts = { assigneeUserId: "bde1", actorUserId: "someone", leadId: "lead1", candidateName: "Sample Lead" };
  const role = (active: boolean, isActive: boolean, notifyOnAssign = true) => ({ active, notifyOnAssign, user: { isActive } });

  it("tells an active assignee, and respects their switch", async () => {
    db.leadPulseRole.findUnique.mockResolvedValue(role(true, true));
    await notifyLeadAssigned(opts);
    expect(db.crmNotification.create.mock.calls[0][0].data).toMatchObject({ userId: "bde1", kind: "lead_assigned" });
    db.leadPulseRole.findUnique.mockResolvedValue(role(true, true, false));
    await notifyLeadAssigned(opts);
    db.leadPulseRole.findUnique.mockResolvedValue(null);
    await notifyLeadAssigned(opts);
    expect(db.crmNotification.create).toHaveBeenCalledTimes(1);
    expect(bells()).toEqual([]);
  });

  it("tells the Marketing Admins instead when the assignee is inactive", async () => {
    for (const r of [role(false, true), role(true, false)]) {
      db.crmNotification.createMany.mockClear();
      db.leadPulseRole.findUnique.mockResolvedValue(r);
      await notifyLeadAssigned(opts);
      expect(bells().map((b) => b.userId)).toEqual(["ma1", "ma2"]);
    }
    expect(db.crmNotification.create).not.toHaveBeenCalled();
    db.crmNotification.createMany.mockClear();
    await notifyLeadAssigned({ ...opts, actorUserId: "ma1" });
    expect(bells().map((b) => b.userId)).toEqual(["ma2"]);
  });
});

describe("notifyAutoAssignBlocked", () => {
  it("tells each Marketing Admin once while the same text is unread, or was sent today", async () => {
    const opts = { body: "Leads from the tab are not being assigned.", linkUrl: "/crm/leads" };
    await notifyAutoAssignBlocked(opts);
    expect(bells().map((b) => b.userId)).toEqual(["ma1", "ma2"]);
    db.crmNotification.createMany.mockClear();
    db.crmNotification.findMany.mockResolvedValue([{ userId: "ma1" }]);
    await notifyAutoAssignBlocked(opts);
    expect(bells().map((b) => b.userId)).toEqual(["ma2"]);
    db.crmNotification.createMany.mockClear();
    db.crmNotification.findMany.mockResolvedValue([{ userId: "ma1" }, { userId: "ma2" }]);
    await notifyAutoAssignBlocked(opts);
    expect(db.crmNotification.createMany).not.toHaveBeenCalled();
    // 01:00 IST on the 23rd: "today" began at midnight in India, not UTC.
    vi.useFakeTimers({ now: new Date("2026-12-22T19:30:00Z") });
    await notifyAutoAssignBlocked(opts);
    vi.useRealTimers();
    expect(db.crmNotification.findMany.mock.lastCall![0].where).toMatchObject({
      body: opts.body,
      OR: [{ readAt: null }, { createdAt: { gte: new Date("2026-12-22T18:30:00Z") } }],
    });
  });
});

describe("notifyEnrollment", () => {
  const people: Record<string, unknown> = {};
  const send = async (userIds: (string | null)[], actorUserId: string | null = "finance1", toSalesHeads = false) => {
    db.crmNotification.createMany.mockClear();
    await notifyEnrollment({ userIds, actorUserId, toSalesHeads, leadId: "lead1", title: "Enrollment verified", body: "Verified." });
    return bells().map((b) => b.userId).sort();
  };
  beforeEach(() => {
    Object.assign(people, { bde1: ACTIVE, bde2: ACTIVE });
    db.user.findMany.mockImplementation(async (a: { where: { id?: { in: string[] } } }) =>
      a.where.id ? a.where.id.in.filter((id) => people[id]).map((id) => ({ id, ...(people[id] as object) })) : [{ id: "ma1" }, { id: "ma2" }],
    );
  });

  it("tells active recipients only, roster row or not", async () => {
    people.bde2 = { isActive: true, leadPulseRole: null };
    expect(await send(["bde1", "bde2", "bde1", null])).toEqual(["bde1", "bde2"]);
  });
  it("swaps one who can't sign in for the Marketing Admins: no duplicates, never the actor", async () => {
    people.bde1 = LOGIN_OFF;
    expect(await send(["bde1", "bde2", "ma1"])).toEqual(["bde2", "ma1", "ma2"]);
    expect(await send(["bde1"], "ma1")).toEqual(["ma2"]);
  });
  it("tells the Marketing Admins as well as one who is off the roster but still signs in", async () => {
    people.bde1 = ROSTER_OFF;
    expect(await send(["bde1", "bde2"])).toEqual(["bde1", "bde2", "ma1", "ma2"]);
  });
  it("never swaps a sales head, who may have an old roster row", async () => {
    people.bde1 = ROSTER_OFF;
    expect(await send(["bde1"], "finance1", true)).toEqual(["bde1"]);
  });
  it("still tells the active ones when the Marketing Admin lookup fails", async () => {
    people.bde1 = LOGIN_OFF;
    const lookup = db.user.findMany.getMockImplementation()!;
    db.user.findMany.mockImplementation(async (a) => {
      if (!a.where.id) throw new Error("db down");
      return lookup(a);
    });
    expect(await send(["bde1", "bde2"])).toEqual(["bde2"]);
  });
});

describe("notifyUnownedBroadcastReply", () => {
  const send = async (owners: (string | null)[], active: number) => {
    db.crmNotification.createMany.mockClear();
    db.lead.findMany.mockResolvedValue(owners.map((assignedToId) => ({ assignedToId })));
    db.user.count.mockResolvedValue(active);
    db.waConversation.findUnique.mockResolvedValue({ leadId: "lead1", lead: { candidateName: "Sample Lead" } });
    await notifyUnownedBroadcastReply({ conversationId: "c1", phoneE164: "+919800000000", campaignName: "Intake" });
    return bells();
  };

  it("counts only active owners", async () => {
    expect(await send(["bde1", "bde2"], 1)).toEqual([]);
    expect(db.user.count).toHaveBeenCalledWith({ where: { id: { in: ["bde1", "bde2"] }, ...ACTIVE_CONSULTANT_WHERE } });
    const gone = await send(["bde1"], 0);
    expect(gone.map((b) => b.userId)).toEqual(["ma1", "ma2"]);
    expect(gone[0].body).toContain("has no active consultant");
    expect((await send([null], 0))[0].body).toContain("has no owner");
  });
});
