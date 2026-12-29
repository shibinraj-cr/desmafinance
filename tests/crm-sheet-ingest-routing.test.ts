/**
 * The sheet ingest hands a routed tab's leads to applySheetRoute: the leads it
 * just created plus the existing leads candidates re-enquired on (each with the
 * stage it was in before the re-enquiry) — and not the rows it skipped as
 * already known.
 *
 * A Meta tab WITHOUT a rule goes to the round-robin instead (applyRotation),
 * when it is on and the tab isn't left out — and only when the rules could be
 * read at all. It runs before the re-enquiries are folded, so the fold sees
 * the new owner.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  leadPulseSource: { findUnique: vi.fn() },
  crmQualification: { findMany: vi.fn() },
  lead: { findMany: vi.fn(), createMany: vi.fn() },
  leadImportBatch: { create: vi.fn(), update: vi.fn() },
  leadActivity: { createMany: vi.fn() },
}));
const routes = vi.hoisted(() => ({ applySheetRoute: vi.fn(), getSheetRoutesOrNull: vi.fn() }));
const rot = vi.hoisted(() => ({ applyRotation: vi.fn(), getSheetRotation: vi.fn() }));
const reinq = vi.hoisted(() => ({
  recordReInquiry: vi.fn(),
  resolveReInquiryContext: vi.fn(),
  notifySupervisorOfReInquiries: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/crm-leads", () => ({ resolveDefaultStatus: vi.fn(async () => ({ id: "status-new" })) }));
vi.mock("@/lib/crm-reinquiry", () => reinq);
vi.mock("@/lib/crm-sheet-routes", async (orig) => ({
  ...(await orig<typeof import("@/lib/crm-sheet-routes")>()),
  applySheetRoute: routes.applySheetRoute,
  getSheetRoutesOrNull: routes.getSheetRoutesOrNull,
}));
vi.mock("@/lib/crm-sheet-rotation", async (orig) => ({
  ...(await orig<typeof import("@/lib/crm-sheet-rotation")>()),
  applyRotation: rot.applyRotation,
  getSheetRotation: rot.getSheetRotation,
}));

import { ingestSheetLeads } from "@/lib/crm-sheet-ingest";
import type { SheetRoute } from "@/lib/crm-sheet-routes";
import { emptyRotationOutcome, type RotationConfig } from "@/lib/crm-sheet-rotation";

const TAB = "GF | Nursing  | Study Abroad | Plus Two | AUG 24";
const RULE: SheetRoute = { source: "meta", campaign: TAB, assigneeUserId: "bde-sa", serviceId: "svc-sa" };
const OTHER_TAB = "GF | EXP GCC NEW MAY 2026";

const ROTATION: RotationConfig = {
  enabled: true,
  enabledAt: "2026-11-01T00:00:00.000Z",
  members: ["bde-a", "bde-b"].map((userId) => ({ userId, paused: false, pausedUntil: null })),
  excludedTabs: [],
  updatedAt: "2026-11-01T00:00:00.000Z",
  settingsUpdatedAt: "2026-11-01T00:00:00.000Z",
};
const OFF: RotationConfig = { ...ROTATION, enabled: false };

const rows = [
  // A — someone the CRM has never seen.
  { Date: "2026-11-15T09:00:00+0000", Name: "New Person", Phone: 919000000101, Email: "new@x.com" },
  // B — an old dead lead re-enquiring through this tab.
  { Date: "2026-11-13T16:00:00+0000", Name: "Came Back", Phone: 919000000102, Email: "back@x.com" },
  // C — the same enquiry a Voxbay call already created 21 seconds later: not news.
  { Date: "2026-11-14T23:00:00+0000", Name: "Called In", Phone: 919000000103, Email: "called@x.com" },
];

beforeEach(() => {
  vi.clearAllMocks();
  db.leadPulseSource.findUnique.mockResolvedValue({ id: "src-meta" });
  db.crmQualification.findMany.mockResolvedValue([]);
  db.lead.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) => {
    if ("externalKey" in args.where) return [];
    if ("importBatchId" in args.where) {
      return [{ id: "lead-new", emailKey: "new@x.com", phoneE164: "+919000000101", createdAt: new Date("2026-11-15T09:00:00Z") }];
    }
    return [
      { id: "lead-old", emailKey: "back@x.com", phoneE164: "+919000000102", altPhoneE164: null, createdAt: new Date("2025-11-16T08:00:00Z"), lastInquiryAt: null },
      { id: "lead-voxbay", emailKey: null, phoneE164: "+919000000103", altPhoneE164: null, createdAt: new Date("2026-11-14T23:00:21Z"), lastInquiryAt: null },
    ];
  });
  db.lead.createMany.mockResolvedValue({ count: 1 });
  db.leadImportBatch.create.mockResolvedValue({ id: "batch-1" });
  db.leadImportBatch.update.mockResolvedValue({});
  db.leadActivity.createMany.mockResolvedValue({ count: 1 });
  reinq.resolveReInquiryContext.mockResolvedValue({});
  reinq.recordReInquiry.mockImplementation(async (ev: { leadId: string }) => ({ leadId: ev.leadId, revived: true, fromStatusCode: "not_eligible" }));
  reinq.notifySupervisorOfReInquiries.mockResolvedValue(undefined);
  routes.applySheetRoute.mockResolvedValue({ assigned: 1, takenOver: 1, leftWithOwner: 0, failed: 0 });
  routes.getSheetRoutesOrNull.mockResolvedValue([]);
  rot.getSheetRotation.mockResolvedValue(OFF);
  rot.applyRotation.mockResolvedValue({ ...emptyRotationOutcome(), assigned: 1 });
});

describe("ingestSheetLeads — tab rules", () => {
  it("routes the new lead and the re-enquired lead, not the already-known one", async () => {
    const res = await ingestSheetLeads({ sourceKey: "meta", campaign: TAB, rows, dateFloor: null, routes: [RULE] });
    expect(res).toMatchObject({ inserted: 1, reInquiries: 1, skippedAlreadyKnown: 1 });
    expect(routes.applySheetRoute).toHaveBeenCalledTimes(1);
    // The re-enquired lead carries the stage it had BEFORE the re-enquiry revived it.
    expect(routes.applySheetRoute).toHaveBeenCalledWith(
      RULE,
      [
        { leadId: "lead-new", fromStatusCode: null },
        { leadId: "lead-old", fromStatusCode: "not_eligible" },
      ],
      TAB,
      "Meta",
    );
    expect(res.routing).toEqual({ assigned: 1, takenOver: 1, leftWithOwner: 0, failed: 0 });
  });

  it("reads the stored rules when none are passed in", async () => {
    routes.getSheetRoutesOrNull.mockResolvedValue([{ ...RULE, campaign: "gf | nursing | study abroad | plus two | aug 24" }]);
    await ingestSheetLeads({ sourceKey: "meta", campaign: TAB, rows, dateFloor: null });
    expect(routes.getSheetRoutesOrNull).toHaveBeenCalledTimes(1);
    expect(routes.applySheetRoute).toHaveBeenCalledTimes(1);
  });

  it("leaves other tabs' leads unassigned, as before", async () => {
    const res = await ingestSheetLeads({ sourceKey: "meta", campaign: OTHER_TAB, rows, dateFloor: null, routes: [RULE] });
    expect(routes.applySheetRoute).not.toHaveBeenCalled();
    expect(res.routing).toBeUndefined();
  });

  it("does not apply a meta tab's rule to the website sheet", async () => {
    await ingestSheetLeads({ sourceKey: "website", campaign: TAB, rows, dateFloor: null, routes: [RULE] });
    expect(routes.applySheetRoute).not.toHaveBeenCalled();
  });
});

describe("ingestSheetLeads — round-robin", () => {
  it("lets a tab rule win: the round-robin never sees a routed tab", async () => {
    const res = await ingestSheetLeads({ sourceKey: "meta", campaign: TAB, rows, dateFloor: null, routes: [RULE], rotation: ROTATION });
    expect(routes.applySheetRoute).toHaveBeenCalledTimes(1);
    expect(rot.applyRotation).not.toHaveBeenCalled();
    expect(res.rotation).toBeUndefined();
  });

  it("lets an all-tabs Meta rule win too: every Meta tab goes to its consultant, none to the round-robin", async () => {
    const ALL_META = { source: "meta", campaign: "", assigneeUserId: "bde-all", serviceId: null };
    const res = await ingestSheetLeads({ sourceKey: "meta", campaign: OTHER_TAB, rows, dateFloor: null, routes: [ALL_META], rotation: ROTATION });
    expect(routes.applySheetRoute).toHaveBeenCalledWith(ALL_META, expect.any(Array), OTHER_TAB, "Meta");
    expect(rot.applyRotation).not.toHaveBeenCalled();
    expect(res.rotation).toBeUndefined();
  });

  it("keeps a named tab's own rule over the all-tabs rule", async () => {
    const ALL_META = { source: "meta", campaign: "", assigneeUserId: "bde-all", serviceId: null };
    await ingestSheetLeads({ sourceKey: "meta", campaign: TAB, rows, dateFloor: null, routes: [ALL_META, RULE], rotation: ROTATION });
    expect(routes.applySheetRoute).toHaveBeenCalledWith(RULE, expect.any(Array), TAB, "Meta");
  });

  it("hands a rule-less Meta tab's new and re-enquired leads to the round-robin, before the re-enquiries are folded", async () => {
    // A repeat of the new person in the same payload folds onto the lead being created — not a target of its own.
    const withRepeat = [...rows, { Date: "2026-11-15T10:00:00+0000", Name: "New Person", Phone: 919000000101, Email: "new@x.com" }];
    const res = await ingestSheetLeads({ sourceKey: "meta", campaign: OTHER_TAB, rows: withRepeat, dateFloor: null, routes: [RULE], rotation: ROTATION });

    expect(rot.applyRotation).toHaveBeenCalledTimes(1);
    const arg = rot.applyRotation.mock.calls[0][0];
    expect(arg).toMatchObject({ source: "meta", tabLabel: OTHER_TAB, config: ROTATION, budgetMs: 45_000, maxPicks: 50 });
    // Inline, a failed NEW lead rings no bell — the sweep retries it within minutes.
    expect(arg.bellFailedNew).toBeFalsy();
    expect(arg.targets).toEqual([
      { leadId: "lead-new", occurredAt: new Date("2026-11-15T09:00:00Z"), kind: "new" },
      { leadId: "lead-old", occurredAt: new Date("2026-11-13T16:00:00Z"), kind: "reinquiry" },
    ]);
    // The fold runs after, so its task and bell go to whoever the round-robin chose.
    expect(rot.applyRotation.mock.invocationCallOrder[0]).toBeLessThan(reinq.recordReInquiry.mock.invocationCallOrder[0]);
    expect(routes.applySheetRoute).not.toHaveBeenCalled();
    expect(res.rotation).toEqual({ ...emptyRotationOutcome(), assigned: 1 });
    expect(res.routing).toBeUndefined();
  });

  it("reads the stored round-robin when none is passed in", async () => {
    rot.getSheetRotation.mockResolvedValue(ROTATION);
    await ingestSheetLeads({ sourceKey: "meta", campaign: OTHER_TAB, rows, dateFloor: null, routes: [RULE] });
    expect(rot.getSheetRotation).toHaveBeenCalledWith("meta");
    expect(rot.applyRotation).toHaveBeenCalledTimes(1);
  });

  it("leaves a tab on the 'Not in round-robin' list unassigned, however it is spaced", async () => {
    const config = { ...ROTATION, excludedTabs: ["gf | exp gcc new may 2026"] };
    const res = await ingestSheetLeads({ sourceKey: "meta", campaign: "GF | EXP  GCC NEW MAY 2026", rows, dateFloor: null, routes: [], rotation: config });
    expect(rot.applyRotation).not.toHaveBeenCalled();
    expect(res.rotation).toBeUndefined();
  });

  it("does nothing while the round-robin is off", async () => {
    await ingestSheetLeads({ sourceKey: "meta", campaign: OTHER_TAB, rows, dateFloor: null, routes: [], rotation: OFF });
    await ingestSheetLeads({ sourceKey: "meta", campaign: OTHER_TAB, rows, dateFloor: null, routes: [], rotation: null });
    expect(rot.applyRotation).not.toHaveBeenCalled();
  });

  it("never touches the website sheet", async () => {
    rot.getSheetRotation.mockResolvedValue(ROTATION);
    await ingestSheetLeads({ sourceKey: "website", campaign: "Sheet1", rows, dateFloor: null, routes: [] });
    expect(rot.getSheetRotation).not.toHaveBeenCalled();
    expect(rot.applyRotation).not.toHaveBeenCalled();
  });

  it("sits the batch out when the tab rules can't be read — it can't tell which tabs are a specialist's", async () => {
    routes.getSheetRoutesOrNull.mockResolvedValue(null);
    rot.getSheetRotation.mockResolvedValue(ROTATION);
    const res = await ingestSheetLeads({ sourceKey: "meta", campaign: OTHER_TAB, rows, dateFloor: null });
    expect(rot.applyRotation).not.toHaveBeenCalled();
    expect(routes.applySheetRoute).not.toHaveBeenCalled();
    expect(res).toMatchObject({ inserted: 1, reInquiries: 1 });
  });

  it("imports as before when the round-robin's own setting can't be read", async () => {
    rot.getSheetRotation.mockRejectedValue(new Error("db blip"));
    const res = await ingestSheetLeads({ sourceKey: "meta", campaign: OTHER_TAB, rows, dateFloor: null, routes: [] });
    expect(rot.applyRotation).not.toHaveBeenCalled();
    expect(res).toMatchObject({ inserted: 1, reInquiries: 1 });
  });
});
