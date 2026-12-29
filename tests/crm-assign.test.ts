/**
 * assignLeadTo's two options for the system's own assignments (the Meta
 * round-robin): `expectOwnerId`, which refuses to assign a lead a person got to
 * first, and `rotation`, the mark the round-robin's counts read back. Plus
 * lastCentralPoolOwners, the batch form of lastCentralPoolOwner, which must
 * apply exactly the same rule.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "@/lib/http-error";

const tx = vi.hoisted(() => ({
  lead: { update: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  crmTask: { updateMany: vi.fn() },
}));
const db = vi.hoisted(() => ({
  lead: { findUnique: vi.fn() },
  leadPulseRole: { findUnique: vi.fn() },
  leadActivity: { findFirst: vi.fn(), findMany: vi.fn() },
  crmTask: { updateMany: vi.fn() },
  $transaction: vi.fn(),
}));
const recordLeadActivity = vi.hoisted(() => vi.fn());
const notifyLeadAssigned = vi.hoisted(() => vi.fn());
const enqueueLeadAssignedWebhook = vi.hoisted(() => vi.fn());
const syncConversationAssignee = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/crm-activity", () => ({ recordLeadActivity }));
vi.mock("@/lib/crm-notify", () => ({ notifyLeadAssigned }));
vi.mock("@/lib/crm-webhook", () => ({ enqueueLeadAssignedWebhook }));
vi.mock("@/lib/wa/mirror", () => ({ syncConversationAssignee }));
vi.mock("@/lib/crm-lead-quality", () => ({ qualityDueAtOnAssign: vi.fn(() => undefined) }));
vi.mock("@/lib/crm-contact-data", () => ({ recordAssignmentChange: vi.fn(async () => {}) }));
vi.mock("@/lib/crm-leads", () => ({
  leadRowInclude: {},
  crmTaskFollowAssignmentWhere: (prev: string | null) =>
    prev ? { OR: [{ assignedToId: null }, { assignedToId: prev }] } : { assignedToId: null },
}));

import { assignLeadTo, lastCentralPoolOwner, lastCentralPoolOwners } from "@/lib/crm-assign";

const ROW = { id: "lead1", candidateName: "Test Candidate", phoneE164: null, phone: null, email: null, assignedAt: new Date(), assignedTo: null };

function existing(assignedToId: string | null) {
  db.lead.findUnique.mockResolvedValue({ id: "lead1", assignedToId, assignedTo: assignedToId ? { username: assignedToId } : null, qualityDueAt: null, qualityRating: null });
}

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (fn: (t: typeof tx) => unknown) => fn(tx));
  db.leadPulseRole.findUnique.mockResolvedValue({
    role: "l2",
    active: true,
    displayName: "BDE A",
    sendAssignIntro: true,
    assignIntroPending: false,
    user: { isActive: true },
  });
  db.leadActivity.findFirst.mockResolvedValue(null);
  tx.lead.update.mockResolvedValue(ROW);
  tx.lead.updateMany.mockResolvedValue({ count: 1 });
  tx.lead.findUniqueOrThrow.mockResolvedValue(ROW);
  tx.crmTask.updateMany.mockResolvedValue({ count: 0 });
  existing(null);
});

describe("assignLeadTo — expectOwnerId", () => {
  it("assigns when the lead is still as expected, with the owner check inside the write", async () => {
    await assignLeadTo("lead1", "bde-a", null, { via: "Meta round-robin", rotation: "meta", expectOwnerId: null });
    expect(tx.lead.updateMany).toHaveBeenCalledWith({
      where: { id: "lead1", assignedToId: null },
      data: expect.objectContaining({ assignedToId: "bde-a" }),
    });
    expect(tx.lead.findUniqueOrThrow).toHaveBeenCalledWith({ where: { id: "lead1" }, include: {} });
    expect(tx.lead.update).not.toHaveBeenCalled();
    expect(recordLeadActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: null,
        type: "ASSIGNED",
        summary: "Assigned to BDE A — Meta round-robin",
        metadata: { fromUserId: null, toUserId: "bde-a", rotation: "meta" },
      }),
    );
    expect(notifyLeadAssigned).toHaveBeenCalledTimes(1);
  });

  it("refuses up front, before anything else, when someone already owns the lead", async () => {
    existing("bde-b");
    const err = await assignLeadTo("lead1", "bde-a", null, { expectOwnerId: null }).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 409, code: "owner_changed" });
    expect(db.leadPulseRole.findUnique).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(recordLeadActivity).not.toHaveBeenCalled();
  });

  it("refuses even when a person already gave the lead to the same consultant — not counted as ours", async () => {
    existing("bde-a");
    await expect(assignLeadTo("lead1", "bde-a", null, { expectOwnerId: null })).rejects.toMatchObject({ code: "owner_changed" });
    expect(syncConversationAssignee).not.toHaveBeenCalled();
  });

  it("refuses when the owner changes between the read and the write — no timeline entry, bell or intro", async () => {
    tx.lead.updateMany.mockResolvedValue({ count: 0 });
    await expect(assignLeadTo("lead1", "bde-a", null, { expectOwnerId: null })).rejects.toMatchObject({ status: 409, code: "owner_changed" });
    expect(tx.lead.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(recordLeadActivity).not.toHaveBeenCalled();
    expect(notifyLeadAssigned).not.toHaveBeenCalled();
    expect(enqueueLeadAssignedWebhook).not.toHaveBeenCalled();
  });

  it("takes over from the expected (inactive) owner, moving that owner's open tasks as usual", async () => {
    existing("bde-gone");
    await assignLeadTo("lead1", "bde-a", null, { expectOwnerId: "bde-gone", rotation: "meta" });
    expect(tx.lead.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "lead1", assignedToId: "bde-gone" } }));
    expect(tx.crmTask.updateMany).toHaveBeenCalledWith({
      where: { leadId: "lead1", status: "open", OR: [{ assignedToId: null }, { assignedToId: "bde-gone" }] },
      data: { assignedToId: "bde-a" },
    });
    expect(recordLeadActivity).toHaveBeenCalledWith(expect.objectContaining({ type: "REASSIGNED", metadata: expect.objectContaining({ rotation: "meta" }) }));
  });

  it("without expectOwnerId, assigns exactly as before — no owner check, no rotation mark", async () => {
    existing("bde-b");
    await assignLeadTo("lead1", "bde-a", "admin1");
    expect(tx.lead.update).toHaveBeenCalledWith({
      where: { id: "lead1" },
      data: expect.objectContaining({ assignedToId: "bde-a" }),
      include: {},
    });
    expect(tx.lead.updateMany).not.toHaveBeenCalled();
    expect(recordLeadActivity).toHaveBeenCalledWith(expect.objectContaining({ metadata: { fromUserId: "bde-b", toUserId: "bde-a" } }));
  });
});

describe("lastCentralPoolOwners", () => {
  type Row = { leadId: string; occurredAt: Date; metadata: unknown };
  const at = (h: number) => new Date(Date.UTC(2026, 11, 1, h));
  const ROWS: Row[] = [
    // Released into the pool by bde-a — the latest UNASSIGNED says so.
    { leadId: "pool", occurredAt: at(1), metadata: { fromUserId: "bde-old", centralPool: true } },
    { leadId: "pool", occurredAt: at(5), metadata: { fromUserId: "bde-a", centralPool: true } },
    // A pool release followed by a plain unassign: the latest one decides, and it isn't a pool release.
    { leadId: "later-plain", occurredAt: at(2), metadata: { fromUserId: "bde-b", centralPool: true } },
    { leadId: "later-plain", occurredAt: at(6), metadata: { fromUserId: "bde-c" } },
    // A plain unassign only.
    { leadId: "plain", occurredAt: at(3), metadata: { fromUserId: "bde-d" } },
    // Malformed metadata.
    { leadId: "junk", occurredAt: at(4), metadata: { centralPool: true, fromUserId: 42 } },
  ];
  const IDS = ["pool", "later-plain", "plain", "junk", "never"];

  beforeEach(() => {
    const byNewest = [...ROWS].sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime());
    db.leadActivity.findFirst.mockImplementation(async (args: { where: { leadId: string } }) => byNewest.find((r) => r.leadId === args.where.leadId) ?? null);
    db.leadActivity.findMany.mockImplementation(async (args: { where: { leadId: { in: string[] } } }) =>
      byNewest.filter((r) => args.where.leadId.in.includes(r.leadId)),
    );
  });

  it("agrees with lastCentralPoolOwner for every lead, in one query", async () => {
    const batch = await lastCentralPoolOwners(IDS);
    for (const id of IDS) expect(batch.get(id) ?? null).toBe(await lastCentralPoolOwner(id));
    expect(Object.fromEntries(batch)).toEqual({ pool: "bde-a" });
    expect(db.leadActivity.findMany).toHaveBeenCalledTimes(1);
    expect(db.leadActivity.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { leadId: { in: IDS }, type: "UNASSIGNED" }, orderBy: { occurredAt: "desc" } }),
    );
  });

  it("doesn't query for an empty list", async () => {
    expect((await lastCentralPoolOwners([])).size).toBe(0);
    expect(db.leadActivity.findMany).not.toHaveBeenCalled();
  });
});
