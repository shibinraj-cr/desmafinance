/**
 * When a consultant may park a lead in Re-marketing: the rule itself, then the
 * lead PATCH enforcing it. Prisma is mocked; the route and rule run for real.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  lead: { findUnique: vi.fn(), update: vi.fn() },
  crmLeadStatus: { findFirst: vi.fn() },
  leadActivity: { findMany: vi.fn() },
}));
const access = vi.hoisted(() => ({ canBulkStatus: false }));
const setting = vi.hoisted(() => ({ value: null as string | null }));
const activity = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/app-settings", () => ({ getSetting: vi.fn(async () => setting.value), setSetting: vi.fn() }));
vi.mock("@/lib/permissions", () => ({
  getCurrentUserAndPermissions: vi.fn(async () => ({ userId: "bde1", perms: { isAdmin: false } })),
}));
vi.mock("@/lib/crm-rbac", () => ({ getCrmAccess: vi.fn(async () => access), canEditLead: vi.fn(() => true), canAddNote: vi.fn(() => true) }));
vi.mock("@/lib/crm-activity", () => ({ recordLeadActivity: activity }));
vi.mock("@/lib/crm-remarketing", () => ({ openRemarketingCampaign: vi.fn(), stopRemarketingCampaigns: vi.fn() }));
vi.mock("@/lib/crm-enroll", () => ({ syncPipelineToLeadStatus: vi.fn() }));
vi.mock("@/lib/crm-reinquiry", () => ({ REMARKETING_STATUS_CODE: "re_marketing" }));
vi.mock("@/lib/crm-assign", () => ({ assignLeadTo: vi.fn(async () => row({})) }));
vi.mock("@/lib/audit", () => ({ recordAudit: vi.fn() }));
vi.mock("@/lib/crm-leads", async (orig) => ({ ...(await orig<object>()), serializeLead: (l: { id: string }) => ({ id: l.id }) }));

import { PATCH } from "@/app/api/crm/leads/[id]/route";
import { attemptKind, entersParking, remarketingReadiness } from "@/lib/crm-remarketing-rule";

const DAY = 86_400_000;
const now = new Date();
const ago = (d: number) => new Date(now.getTime() - d * DAY);
const call = (d: number) => ({ type: "CALL_LOGGED", metadata: { outcome: "no_answer" }, occurredAt: ago(d) });
const wa = (d: number, via = "inbox") => ({ type: "WHATSAPP_SENT", metadata: { via }, occurredAt: ago(d) });

const RM = { id: "rm", code: "re_marketing", label: "Re-marketing", kind: "active", active: true };
const POOL = { id: "pool", code: "centralised_marketing", label: "Centralised Marketing", kind: "active", active: true };
const LOST = { id: "lost", code: "not_eligible", label: "Not Eligible", kind: "lost", active: true };

function row(p: Record<string, unknown>) {
  return {
    id: "lead1", candidateName: "Test", statusId: "fu", assignedToId: "bde1", assignedAt: ago(30), createdAt: ago(40),
    qualityRating: "good", qualityDueAt: null, status: { id: "fu", code: "follow_up", label: "Follow Up" }, subStatus: null, ...p,
  };
}
async function move(target: typeof RM, opts: { lead?: object; events?: object[]; note?: string } = {}) {
  db.lead.findUnique.mockResolvedValue(row({ ...opts.lead }));
  db.lead.update.mockResolvedValue(row({ ...opts.lead }));
  db.crmLeadStatus.findFirst.mockResolvedValue(target);
  db.leadActivity.findMany.mockResolvedValue(opts.events ?? []);
  const res = await PATCH(
    new Request("http://x", { method: "PATCH", body: JSON.stringify({ statusId: target.id, stageNote: opts.note }) }),
    { params: { id: "lead1" } },
  );
  return { status: res.status, body: await res.json() };
}
const worked = [call(20), call(10), wa(5)];
const reason = "Wants to start next year";

beforeEach(() => {
  vi.clearAllMocks();
  access.canBulkStatus = false;
  setting.value = null;
});

describe("the rule", () => {
  it("is ready at 21 days, 3 attempt days and 2 call days, not a moment before", () => {
    expect(remarketingReadiness(ago(21), worked, now).ready).toBe(true);
    expect(remarketingReadiness(new Date(ago(21).getTime() + 1000), worked, now)).toMatchObject({ days: 20, ready: false });
    expect(remarketingReadiness(ago(30), [call(20), wa(10), wa(5)], now)).toMatchObject({ callDays: 1, ready: false });
  });

  it("counts days, not attempts, by the India calendar", () => {
    const at = (iso: string) => ({ ...call(0), occurredAt: new Date(iso) });
    const since = new Date("2026-11-01T00:00:00Z");
    const end = new Date("2026-12-20T00:00:00Z");
    // 18:00Z and 19:00Z are the same UTC day but either side of midnight in India.
    expect(remarketingReadiness(since, [at("2026-12-01T18:00:00Z"), at("2026-12-01T19:00:00Z")], end).callDays).toBe(2);
    expect(remarketingReadiness(since, [at("2026-12-01T05:00:00Z"), at("2026-12-01T06:00:00Z")], end).callDays).toBe(1);
  });

  it("ignores what the CRM can't vouch for, and earlier owners' time", () => {
    expect(attemptKind(wa(1, "wa_me"))).toBeNull();
    expect(attemptKind({ type: "EMAIL_SENT", metadata: { delivery: "mailto" } })).toBeNull();
    expect(attemptKind({ type: "EMAIL_SENT", metadata: { bulk: true } })).toBeNull();
    expect(attemptKind({ type: "EMAIL_SENT", metadata: { delivery: "gmail" } })).toBe("message");
    expect(attemptKind({ type: "VOXBAY_CALL", metadata: { direction: "incoming", outcome: "missed" } })).toBeNull();
    expect(attemptKind({ type: "VOXBAY_CALL", metadata: { direction: "outgoing", outcome: "missed" } })).toBe("call");
    expect(remarketingReadiness(ago(22), [call(25), ...worked], now).callDays).toBe(2);
  });

  it("judges entry only", () => {
    expect(entersParking(RM, POOL)).toBe(false);
    expect(entersParking(LOST, RM)).toBe(true);
    expect(entersParking(RM, LOST)).toBe(false);
  });
});

describe("PATCH /api/crm/leads/[id]", () => {
  it("refuses an early or unworked move and changes nothing", async () => {
    const r = await move(RM, { lead: { assignedAt: ago(5) }, events: [wa(1, "wa_me")], note: reason });
    expect(r.status).toBe(422);
    expect(r.body.error).toBe("remarketing_not_ready");
    expect(r.body.message).toContain("16 more days with you (5 of 21 so far)");
    expect(db.lead.update).not.toHaveBeenCalled();
    expect(activity).not.toHaveBeenCalled();
  });

  it("asks for the reason, then moves and saves it as a note in the same write", async () => {
    expect((await move(RM, { events: worked, note: "later" })).body.error).toBe("remarketing_note_required");
    expect(db.lead.update).not.toHaveBeenCalled();
    expect((await move(RM, { events: worked, note: reason })).status).toBe(200);
    expect(db.lead.update.mock.calls[0][0].data).toMatchObject({
      statusId: "rm",
      notes: { create: { authorId: "bde1", body: `Moved to Re-marketing: ${reason}` } },
    });
  });

  it("covers the central pool, but not closing a lead", async () => {
    expect((await move(POOL)).body.error).toBe("remarketing_not_ready");
    expect((await move(LOST)).status).toBe(200);
  });

  it("exempts whoever may move any lead, and stops when switched off", async () => {
    access.canBulkStatus = true;
    expect((await move(RM)).status).toBe(200);
    access.canBulkStatus = false;
    setting.value = "0";
    expect((await move(RM)).status).toBe(200);
  });
});
