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
const setting = vi.hoisted(() => ({ value: null as string | null, since: "2020-01-01T00:00:00Z" as string | null }));
const activity = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/app-settings", () => ({ getSetting: vi.fn(async (k: string) => (k.endsWith("_since") ? setting.since : setting.value)), setSetting: vi.fn() }));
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
import { attemptKind, entersParking, remarketingReadiness as readiness, ruleKindFor, type RemarketingRuleKind } from "@/lib/crm-remarketing-rule";

const remarketingReadiness = (since: Date, a: Parameters<typeof readiness>[1], end: Date, rule: RemarketingRuleKind = "full") => readiness(since, a, end, rule);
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
// Lead assigned 30 days ago, unless a test says otherwise.
const worked = [call(20), wa(19), call(17), wa(14), wa(12), wa(5)];
const reason = "Wants to start next year";

beforeEach(() => {
  vi.clearAllMocks();
  access.canBulkStatus = false;
  setting.value = null;
  setting.since = "2020-01-01T00:00:00Z";
});

describe("the rule", () => {
  it("is ready at 21 days, 6 touch days and 2 call days, not a moment before", () => {
    expect(remarketingReadiness(ago(21), worked, now).ready).toBe(true);
    expect(remarketingReadiness(new Date(ago(21).getTime() + 1000), worked, now)).toMatchObject({ days: 20, ready: false });
    expect(remarketingReadiness(ago(30), [call(20), wa(19), wa(17), wa(14), wa(12), wa(5)], now)).toMatchObject({ callDays: 1, ready: false });
  });

  it("needs six different days, however many contacts each has", () => {
    expect(remarketingReadiness(ago(30), worked.slice(1).concat(wa(5), call(5), call(17)), now)).toMatchObject({ attemptDays: 5, ready: false });
    // Day 2 missed and made up later.
    expect(remarketingReadiness(ago(21), [call(21), call(18), wa(16), wa(12), wa(9), wa(2)], now).ready).toBe(true);
  });

  it("doesn't accept six days in one burst", () => {
    const burst = (first: number) => [0, 1, 2, 3, 4, 5].map((i) => call(first - i));
    expect(remarketingReadiness(ago(25), burst(25), now)).toMatchObject({ attemptDays: 6, spaced: false, ready: false });
    expect(remarketingReadiness(ago(25), burst(17), now)).toMatchObject({ attemptDays: 6, spaced: false, ready: false });
    // Day 7 isn't "after the first week", day 8 is; six days apart isn't enough, seven is.
    const base = [call(25), call(24), call(23), call(22)];
    expect(remarketingReadiness(ago(25), [...base, wa(19), wa(12)], now).spaced).toBe(false);
    expect(remarketingReadiness(ago(25), [...base, wa(18), wa(12)], now).spaced).toBe(false);
    expect(remarketingReadiness(ago(25), [...base, wa(18), wa(11)], now).ready).toBe(true);
  });

  it("holds leads assigned before the rule started to the lighter one", () => {
    const start = ago(10);
    expect(ruleKindFor(ago(11), start)).toBe("light");
    expect(ruleKindFor(start, start)).toBe("full");
    expect(ruleKindFor(ago(1), null)).toBe("light");
    expect(remarketingReadiness(ago(30), [call(20), call(19), wa(18)], now, "light").ready).toBe(true);
    expect(remarketingReadiness(ago(30), [call(20), call(19)], now, "light").ready).toBe(false);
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
    expect(attemptKind({ type: "EMAIL_SENT", metadata: { delivery: "gmail", via: "esign" } })).toBeNull();
    expect(attemptKind({ type: "CALL_LOGGED", metadata: { outcome: "wrong_number" } })).toBeNull();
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
    expect(r.body.message).toContain("Contact on 6 different days (0 so far)");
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

  it("asks less of a lead assigned before the rule started", async () => {
    setting.since = ago(1).toISOString();
    const light = [call(20), call(10), wa(5)];
    expect((await move(RM, { events: light, note: reason })).status).toBe(200);
    setting.since = ago(60).toISOString();
    expect((await move(RM, { events: light, note: reason })).body.error).toBe("remarketing_not_ready");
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
