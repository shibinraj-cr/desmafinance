/**
 * Who may answer for a new L2's automated WhatsApp messages, and what a roster
 * edit may do to an answer: the roster routes, the decision route, and the send
 * paths that read the result.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  leadPulseRole: { findUnique: vi.fn(), update: vi.fn(), upsert: vi.fn(), updateMany: vi.fn(), findMany: vi.fn() },
  leadPulseRegion: { findMany: vi.fn() },
  leadPulseAuditLog: { create: vi.fn() },
  user: { findUnique: vi.fn() },
  lead: { findUnique: vi.fn() },
  crmWebhookDelivery: { updateMany: vi.fn(), findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
}));
const me = vi.hoisted(() => ({ userId: "ma", roleName: "Marketing Admin", isAdmin: false }));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/permissions", () => ({
  getCurrentUserAndPermissions: vi.fn(async () => ({
    userId: me.userId,
    perms: { isAdmin: me.isAdmin, roleName: me.roleName, canApprove: false, needsApproval: false, draftFirst: false, pages: [] },
  })),
}));
vi.mock("@/lib/lead-pulse-rbac", async (real) => ({
  ...(await real<typeof import("@/lib/lead-pulse-rbac")>()),
  getLeadPulseAccess: vi.fn(async () => ({ canSupervise: true })),
}));
vi.mock("@/lib/crm-rbac", () => ({ getCrmAccess: vi.fn(async () => ({ isAdmin: me.isAdmin, canViewOthers: me.isAdmin })) }));

import { POST } from "@/app/api/marketing/lead-pulse/roles/route";
import { PATCH } from "@/app/api/marketing/lead-pulse/roles/[id]/route";
import { PUT } from "@/app/api/crm/consultant-automations/route";
import { attemptDelivery } from "@/lib/crm-webhook";

const req = (body: unknown) => new Request("http://localhost/x", { method: "POST", body: JSON.stringify(body) }) as never;
const as = (roleName: string, isAdmin = false) => Object.assign(me, { roleName, isAdmin });
const patch = (body: unknown) => PATCH(req(body), { params: { id: "r1" } });
const written = () => db.leadPulseRole.update.mock.calls[0][0].data;
const L2 = { id: "r1", userId: "u1", role: "l2", active: true, displayName: "Priya", sendAssignIntro: true, assignIntroPending: false, leadCheck: "on" };

beforeEach(() => {
  vi.clearAllMocks();
  as("Marketing Admin");
  db.leadPulseRole.update.mockResolvedValue(L2);
  db.leadPulseRole.upsert.mockResolvedValue(L2);
  db.leadPulseRole.findMany.mockResolvedValue([]);
  db.user.findUnique.mockResolvedValue({ id: "u1", username: "priya", isActive: true });
});

describe("editing a roster row", () => {
  it("asks again on a promotion, whatever the form says about the intro", async () => {
    db.leadPulseRole.findUnique.mockResolvedValue({ ...L2, role: "l1", assignIntroPending: true });
    await patch({ role: "l2", sendAssignIntro: true });
    expect(written()).toMatchObject({ assignIntroPending: true, leadCheck: "pending" });
    expect(written()).not.toHaveProperty("sendAssignIntro");
  });

  it("doesn't answer an open question, and leaves a given answer alone when something else is edited", async () => {
    db.leadPulseRole.findUnique.mockResolvedValue({ ...L2, assignIntroPending: true });
    await patch({ role: "l2", phone: "123", sendAssignIntro: true });
    expect(written()).toEqual({ role: "l2", phone: "123" });
    db.leadPulseRole.update.mockClear();
    db.leadPulseRole.findUnique.mockResolvedValue({ ...L2, sendAssignIntro: false });
    await patch({ role: "l2", phone: "123" });
    expect(written()).toEqual({ role: "l2", phone: "123" });
  });
});

describe("adding an L2", () => {
  const add = () => POST(req({ userId: "u1", role: "l2", displayName: "Priya", assignIntro: "on", leadCheck: "off" }));

  it("takes the Marketing Admin's answers", async () => {
    db.leadPulseRole.findUnique.mockResolvedValue(null);
    expect((await add()).status).toBe(200);
    expect(db.leadPulseRole.upsert.mock.calls[0][0].create).toMatchObject({ assignIntroPending: false, sendAssignIntro: true, leadCheck: "off" });
  });

  it("ignores an Admin's, so the Marketing Admin is asked", async () => {
    as("Admin", true);
    db.leadPulseRole.findUnique.mockResolvedValue(null);
    expect((await add()).status).toBe(200);
    expect(db.leadPulseRole.upsert.mock.calls[0][0].create).toMatchObject({ assignIntroPending: true, leadCheck: "pending" });
  });
});

it("a BDE can't decide", async () => {
  as("Sales");
  const res = await PUT(req({ userId: "u1", automation: "intro", decision: "on" }));
  expect(res.status).toBe(403);
  expect(db.leadPulseRole.updateMany).not.toHaveBeenCalled();
});

describe("a queued intro", () => {
  it.each([
    ["turned off since", { sendAssignIntro: false }, /switched off/],
    ["left since", { user: { isActive: false } }, /not active/],
    ["made L1 since", { role: "l1" }, /L1 BDE/],
    ["not decided", { assignIntroPending: true }, /hasn't yet decided/],
  ])("is not sent for a consultant %s", async (_n, change, why) => {
    db.crmWebhookDelivery.updateMany.mockResolvedValue({ count: 1 });
    db.crmWebhookDelivery.findUnique.mockResolvedValue({ id: "d1", event: "lead_assigned", leadId: null, assigneeUserId: "u1", payload: {} });
    db.leadPulseRole.findUnique.mockResolvedValue({ ...L2, user: { isActive: true }, ...change });
    expect(await attemptDelivery("d1")).toBe(false);
    expect(db.crmWebhookDelivery.update.mock.calls[0][0].data).toMatchObject({ status: "failed", nextAttemptAt: null, responseBody: expect.stringMatching(why) });
  });
});
