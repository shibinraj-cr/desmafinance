/**
 * GET / POST /api/crm/rotation — the Meta round-robin's status, pause / resume
 * (anyone who can assign leads) and the admin save (CRM settings only).
 *
 * The real rotation library runs against an in-memory AppSetting store; the
 * `$transaction` mock hands its callback a client reading that store, so the
 * save's stale check under the lock sees what is actually stored.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

type UserRow = {
  id: string;
  username: string;
  isActive: boolean;
  leadPulseRole: { active: boolean; role: string; displayName: string } | null;
};

const store = vi.hoisted(() => new Map<string, string>());
const access = vi.hoisted(() => ({ canAssign: true, canManageSettings: true }));
const session = vi.hoisted(() => ({ userId: "admin1" as string | null }));
const tx = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  appSetting: { findUnique: vi.fn(), upsert: vi.fn() },
}));
const db = vi.hoisted(() => ({
  $transaction: vi.fn(),
  leadImportBatch: { groupBy: vi.fn() },
  user: { findMany: vi.fn(), findUnique: vi.fn() },
  leadActivity: { findMany: vi.fn() },
  lead: { findMany: vi.fn() },
}));
const getSetting = vi.hoisted(() => vi.fn());
const getAssignableBdes = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/permissions", () => ({
  getCurrentUserAndPermissions: vi.fn(async () =>
    session.userId ? { userId: session.userId, perms: { isAdmin: false, pages: [] } } : { userId: null, perms: null },
  ),
}));
vi.mock("@/lib/crm-rbac", () => ({ getCrmAccess: vi.fn(async () => access) }));
vi.mock("@/lib/crm-leads", () => ({
  getAssignableBdes,
  resolveDefaultStatus: vi.fn(async () => ({ id: "status-new" })),
}));
vi.mock("@/lib/app-settings", async (orig) => ({
  ...(await orig<typeof import("@/lib/app-settings")>()),
  getSetting,
}));
vi.mock("@/lib/crm-assign", () => ({ assignLeadTo: vi.fn(), lastCentralPoolOwners: vi.fn() }));
vi.mock("@/lib/crm-notify", () => ({ notifyRotationUnplaced: vi.fn() }));
vi.mock("@/lib/logger", async (orig) => ({
  ...(await orig<typeof import("@/lib/logger")>()),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { GET, POST } from "@/app/api/crm/rotation/route";
import { SHEET_LEADS_ROTATION_KEY, SHEET_LEADS_ROTATION_STATE_KEY, SHEET_LEADS_ROUTES_KEY } from "@/lib/app-settings";
import { parseRotationConfig, type RotationConfig, type RotationStatus } from "@/lib/crm-sheet-rotation";

const A = "bde-a";
const B = "bde-b";
const C = "bde-c";
const D = "bde-d";
const NOW = new Date("2026-12-22T06:00:00.000Z"); // 11:30 on 22 Dec in India
const SAVED_AT = "2026-12-01T00:00:00.000Z";

const role = (r: string, displayName: string, active = true) => ({ active, role: r, displayName });
const USERS: Record<string, UserRow> = {
  [A]: { id: A, username: "bde.a", isActive: true, leadPulseRole: role("l2", "BDE A") },
  [B]: { id: B, username: "bde.b", isActive: true, leadPulseRole: role("l2", "BDE B") },
  [C]: { id: C, username: "bde.c", isActive: true, leadPulseRole: role("l1", "BDE C") },
  [D]: { id: D, username: "bde.d", isActive: true, leadPulseRole: role("l2", "BDE D") },
  // Left the company: can't sign in, still on the roster.
  "bde-gone": { id: "bde-gone", username: "bde.gone", isActive: false, leadPulseRole: role("l2", "BDE Gone") },
  // On the roster as an active L2, but their login is switched off.
  "bde-locked": { id: "bde-locked", username: "bde.locked", isActive: false, leadPulseRole: role("l2", "BDE Locked") },
};
/** getAssignableBdes: the active L1/L2 roster (it doesn't look at User.isActive). */
const ROSTER = [A, B, C, D, "bde-locked"].map((id) => ({
  userId: id,
  displayName: USERS[id].leadPulseRole!.displayName,
  username: USERS[id].username,
  role: USERS[id].leadPulseRole!.role,
}));

function member(userId: string, paused = false, pausedUntil: string | null = null) {
  return { userId, paused, pausedUntil };
}
function config(over: Partial<RotationConfig> = {}): RotationConfig {
  return {
    enabled: true,
    enabledAt: SAVED_AT,
    members: [member(A), member(B), member(C)],
    excludedTabs: [],
    updatedAt: SAVED_AT,
    settingsUpdatedAt: SAVED_AT,
    ...over,
  };
}
const storeConfig = (c: RotationConfig) => store.set(SHEET_LEADS_ROTATION_KEY, JSON.stringify({ meta: c }));
const stored = () => parseRotationConfig(store.get(SHEET_LEADS_ROTATION_KEY));

function post(body: unknown): Request {
  return new Request("http://localhost/api/crm/rotation", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
const get = () => GET(new Request("http://localhost/api/crm/rotation"));

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  store.clear();
  access.canAssign = true;
  access.canManageSettings = true;
  session.userId = "admin1";
  storeConfig(config());

  getSetting.mockImplementation(async (k: string) => store.get(k) ?? null);
  db.$transaction.mockImplementation(async (fn: (t: typeof tx) => unknown) => fn(tx));
  tx.$executeRaw.mockResolvedValue(1);
  tx.appSetting.findUnique.mockImplementation(async (args: { where: { key: string } }) =>
    store.has(args.where.key) ? { value: store.get(args.where.key)! } : null,
  );
  tx.appSetting.upsert.mockImplementation(async (args: { where: { key: string }; create: { value: string } }) => {
    store.set(args.where.key, args.create.value);
    return {};
  });
  getAssignableBdes.mockResolvedValue(ROSTER);
  db.user.findMany.mockImplementation(async (args: { where: { id: { in: string[] }; isActive?: boolean } }) =>
    args.where.id.in
      .map((id) => USERS[id])
      .filter((u): u is UserRow => !!u && (args.where.isActive === undefined || u.isActive === args.where.isActive)),
  );
  db.leadImportBatch.groupBy.mockResolvedValue([]);
  db.leadActivity.findMany.mockResolvedValue([]);
  db.lead.findMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("GET /api/crm/rotation", () => {
  it("needs a signed-in user who can assign leads", async () => {
    session.userId = null;
    expect((await get()).status).toBe(401);
    session.userId = "sup1";
    access.canAssign = false;
    const res = await get();
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("forbidden");
  });

  it("shows each member's status, who is next, and their counts — without the admin options for a supervisor", async () => {
    access.canManageSettings = false;
    storeConfig(
      config({
        members: [member(A), member(B, true, "2026-12-22T18:30:00.000Z"), member(C, true, null), member(D), member("bde-gone")],
        // A pause moved updatedAt; the admin's stale check uses settingsUpdatedAt.
        updatedAt: "2026-12-22T05:00:00.000Z",
      }),
    );
    store.set(
      SHEET_LEADS_ROTATION_STATE_KEY,
      JSON.stringify({ meta: { seq: 4, last: { [A]: { seq: 4, at: "2026-12-22T05:40:00.000Z" }, [B]: { seq: 1, at: null }, [C]: { seq: 2, at: null }, "bde-gone": { seq: 3, at: null } } } }),
    );
    db.leadActivity.findMany.mockResolvedValue([
      { metadata: { toUserId: A, rotation: "meta" }, occurredAt: new Date("2026-12-22T05:40:00.000Z") },
      { metadata: { toUserId: A, rotation: "meta" }, occurredAt: new Date("2026-12-22T01:00:00.000Z") },
      { metadata: { toUserId: D, rotation: "meta" }, occurredAt: new Date("2026-12-18T10:00:00.000Z") },
    ]);

    const res = await get();
    expect(res.status).toBe(200);
    const body = (await res.json()) as RotationStatus;
    expect(body).toMatchObject({ source: "meta", enabled: true, enabledAt: SAVED_AT, updatedAt: SAVED_AT, canManage: false, lastRun: null });
    expect(body.options).toBeUndefined();
    expect(body.members).toEqual([
      { userId: A, displayName: "BDE A", role: "l2", status: "available", pausedUntil: null, nextUp: false, lastAt: "2026-12-22T05:40:00.000Z", today: 2, week: 2 },
      { userId: B, displayName: "BDE B", role: "l2", status: "paused_today", pausedUntil: "2026-12-22T18:30:00.000Z", nextUp: false, lastAt: null, today: 0, week: 0 },
      { userId: C, displayName: "BDE C", role: "l1", status: "paused", pausedUntil: null, nextUp: false, lastAt: null, today: 0, week: 0 },
      // Never had a round-robin lead and available → next.
      { userId: D, displayName: "BDE D", role: "l2", status: "available", pausedUntil: null, nextUp: true, lastAt: null, today: 0, week: 1 },
      { userId: "bde-gone", displayName: "BDE Gone", role: "l2", status: "not_active_bde", pausedUntil: null, nextUp: false, lastAt: null, today: 0, week: 0 },
    ]);
    expect(db.leadActivity.findMany).toHaveBeenCalledWith({
      where: {
        actorId: null,
        occurredAt: { gte: new Date("2026-12-15T18:30:00.000Z") },
        type: { in: ["ASSIGNED", "REASSIGNED"] },
        metadata: { path: ["rotation"], equals: "meta" },
      },
      select: { metadata: true, occurredAt: true },
    });
  });

  it("shows nobody as next up while the round-robin is off", async () => {
    storeConfig(config({ enabled: false }));
    const body = (await (await get()).json()) as RotationStatus;
    expect(body.enabled).toBe(false);
    expect(body.members.map((m) => m.nextUp)).toEqual([false, false, false]);
    storeConfig(config());
    expect(((await (await get()).json()) as RotationStatus).members.map((m) => m.nextUp)).toEqual([true, false, false]);
  });

  it("reports an all-tabs Meta rule: nothing is left for the round-robin to hand out", async () => {
    store.set(
      SHEET_LEADS_ROUTES_KEY,
      JSON.stringify([
        { source: "meta", campaign: "", assigneeUserId: "bde-all" },
        { source: "meta", campaign: "Ruled Tab", assigneeUserId: "bde-sa" },
      ]),
    );
    db.user.findUnique.mockResolvedValue({ username: "bde.all", leadPulseRole: { displayName: "BDE All" } });
    db.leadImportBatch.groupBy.mockResolvedValue([{ fileName: "Meta: Tab One", _max: { createdAt: new Date("2026-12-22T05:00:00.000Z") } }]);
    db.lead.findMany.mockResolvedValue([{ campaign: "Tab One" }]);

    const body = (await (await get()).json()) as RotationStatus;
    expect(body.allTabsRule).toEqual({ assigneeName: "BDE All" });
    expect(body.ruledTabs).toEqual(["Ruled Tab"]); // the all-tabs rule isn't listed as a tab
    expect(body.uncoveredTabs).toEqual([]);
    expect(body.waitingUnassigned).toBe(0);
    expect(db.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "bde-all" } }));
  });

  it("splits the Meta tabs into ruled / left out / included and counts the leads waiting", async () => {
    storeConfig(config({ excludedTabs: ["Left Out"] }));
    store.set(SHEET_LEADS_ROUTES_KEY, JSON.stringify([{ source: "meta", campaign: "ruled  tab", assigneeUserId: "bde-sa" }]));
    const batch = (fileName: string, at: string) => ({ fileName, _max: { createdAt: new Date(at) } });
    db.leadImportBatch.groupBy.mockResolvedValue([
      batch("Meta: Tab One", "2026-12-22T05:00:00.000Z"),
      batch("Meta: tab  one", "2026-12-21T05:00:00.000Z"),
      batch("Meta: Ruled Tab", "2026-12-20T05:00:00.000Z"),
      batch("Meta: LEFT OUT", "2026-12-19T05:00:00.000Z"),
    ]);
    db.lead.findMany.mockResolvedValue([{ campaign: "Tab One" }, { campaign: "TAB ONE" }, { campaign: "Ruled Tab" }, { campaign: "left out" }, { campaign: null }]);

    const body = (await (await get()).json()) as RotationStatus;
    expect(body.ruledTabs).toEqual(["ruled  tab"]);
    expect(body.excludedTabs).toEqual(["Left Out"]);
    expect(body.uncoveredTabs).toEqual(["Tab One"]);
    expect(body.waitingUnassigned).toBe(2);
    expect(body.options).toEqual({
      bdes: [A, B, C, D].map((id) => ({ userId: id, displayName: USERS[id].leadPulseRole!.displayName, role: USERS[id].leadPulseRole!.role })),
      tabs: ["Tab One", "Ruled Tab", "LEFT OUT"],
    });
    expect(db.lead.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ assignedToId: null, statusId: "status-new", importBatch: { fileName: { startsWith: "Meta: " } } }),
      }),
    );
    // Grouped in the database, newest first — not every batch pulled and de-duplicated in memory.
    expect(db.leadImportBatch.groupBy).toHaveBeenCalledWith({
      by: ["fileName"],
      where: { fileName: { startsWith: "Meta: " } },
      _max: { createdAt: true },
      orderBy: { _max: { createdAt: "desc" } },
      take: 300,
    });
  });
});

describe("POST /api/crm/rotation — pause / resume", () => {
  beforeEach(() => {
    // A supervisor: may assign, not manage settings.
    access.canManageSettings = false;
    session.userId = "sup1";
  });

  it("'Pause for today' ends at the next 00:00 in India and leaves the admin's settingsUpdatedAt alone", async () => {
    const res = await POST(post({ action: "pause", userId: B, mode: "today" }));
    expect(res.status).toBe(200);
    const c = stored();
    expect(c.members[1]).toEqual({ userId: B, paused: true, pausedUntil: "2026-12-22T18:30:00.000Z" });
    expect(c.updatedAt).toBe(NOW.toISOString());
    expect(c.settingsUpdatedAt).toBe(SAVED_AT);
    const body = (await res.json()) as RotationStatus;
    expect(body.members.find((m) => m.userId === B)).toMatchObject({ status: "paused_today", pausedUntil: "2026-12-22T18:30:00.000Z" });
    expect(body.updatedAt).toBe(SAVED_AT);
    expect(tx.appSetting.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: expect.objectContaining({ updatedById: "sup1" }) }));
  });

  it("'until resumed' has no end, and resume clears it", async () => {
    await POST(post({ action: "pause", userId: C, mode: "until_resumed" }));
    expect(stored().members[2]).toEqual({ userId: C, paused: true, pausedUntil: null });
    const res = await POST(post({ action: "resume", userId: C }));
    expect(res.status).toBe(200);
    expect(stored().members[2]).toEqual({ userId: C, paused: false, pausedUntil: null });
    expect(((await res.json()) as RotationStatus).members[2].status).toBe("available");
  });

  it("refuses someone who isn't in the round-robin (not_a_member) and writes nothing", async () => {
    const before = store.get(SHEET_LEADS_ROTATION_KEY);
    const res = await POST(post({ action: "pause", userId: D, mode: "today" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("not_a_member");
    expect(tx.appSetting.upsert).not.toHaveBeenCalled();
    expect(store.get(SHEET_LEADS_ROTATION_KEY)).toBe(before);
  });

  it("needs canAssign", async () => {
    access.canAssign = false;
    expect((await POST(post({ action: "resume", userId: A }))).status).toBe(403);
    expect((await POST(post({ action: "pause", userId: A, mode: "today" }))).status).toBe(403);
    expect(tx.appSetting.upsert).not.toHaveBeenCalled();
  });

  it("refuses an unknown action or mode", async () => {
    const res = await POST(post({ action: "pause", userId: A, mode: "forever" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("validation_error");
    expect((await POST(post({ action: "nuke" }))).status).toBe(400);
  });
});

describe("POST /api/crm/rotation — save", () => {
  const save = (over: Record<string, unknown> = {}) =>
    POST(post({ action: "save", enabled: true, members: [A, B, C], excludedTabs: [], expectedUpdatedAt: SAVED_AT, ...over }));
  const refused = async (res: Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect((await res.json()).error).toBe(code);
    expect(tx.appSetting.upsert).not.toHaveBeenCalled();
  };

  it("needs canManageSettings — canAssign alone is not enough", async () => {
    access.canManageSettings = false;
    await refused(await save({ members: [A] }), 403, "forbidden");
  });

  it("stores the members in order, on/off and the tabs left out, and returns the new status", async () => {
    const res = await save({ members: [D, A, B, C], excludedTabs: ["OET  Batch", "oet batch"] });
    expect(res.status).toBe(200);
    const c = stored();
    expect(c.members.map((m) => m.userId)).toEqual([D, A, B, C]);
    expect(c.excludedTabs).toEqual(["OET  Batch"]);
    expect(c.settingsUpdatedAt).toBe(NOW.toISOString());
    const body = (await res.json()) as RotationStatus;
    expect(body.updatedAt).toBe(NOW.toISOString());
    expect(body.members.map((m) => m.userId)).toEqual([D, A, B, C]);
    // The turn state is left alone.
    expect(store.has(SHEET_LEADS_ROTATION_STATE_KEY)).toBe(false);
  });

  it("refuses a member listed twice (duplicate_member)", async () => {
    await refused(await save({ members: [A, B, A] }), 400, "duplicate_member");
  });

  it("refuses switching on with nobody in it (empty_rotation) — off with nobody is fine", async () => {
    await refused(await save({ members: [] }), 400, "empty_rotation");
    const off = await save({ enabled: false, members: [] });
    expect(off.status).toBe(200);
    expect(stored()).toMatchObject({ enabled: false, members: [] });
  });

  it("checks only NEWLY added members: someone who has since left may stay listed", async () => {
    storeConfig(config({ members: [member(A), member("bde-gone")] }));
    const res = await save({ members: [A, "bde-gone", B] });
    expect(res.status).toBe(200);
    expect(stored().members.map((m) => m.userId)).toEqual([A, "bde-gone", B]);
  });

  it("refuses adding someone not on the active L1/L2 roster (invalid_assignee)", async () => {
    await refused(await save({ members: [A, B, C, "supervisor1"] }), 400, "invalid_assignee");
  });

  it("refuses adding a roster BDE whose login is switched off (invalid_assignee)", async () => {
    await refused(await save({ members: [A, B, C, "bde-locked"] }), 400, "invalid_assignee");
  });

  it("refuses a save made on a stale view (stale_config, 409)", async () => {
    await refused(await save({ expectedUpdatedAt: "2026-11-30T00:00:00.000Z" }), 409, "stale_config");
    await refused(await save({ expectedUpdatedAt: null }), 409, "stale_config");
  });

  it("compares the moment, not the spelling; two never-saved configs match", async () => {
    expect((await save({ expectedUpdatedAt: "2026-12-01T05:30:00+05:30" })).status).toBe(200);
    store.clear();
    expect((await save({ expectedUpdatedAt: null })).status).toBe(200);
    store.clear();
    expect((await save({ expectedUpdatedAt: undefined })).status).toBe(200);
  });

  it("is not made stale by a pause since the admin loaded the page", async () => {
    access.canManageSettings = false;
    await POST(post({ action: "pause", userId: A, mode: "today" }));
    access.canManageSettings = true;
    tx.appSetting.upsert.mockClear();
    expect((await save({ expectedUpdatedAt: SAVED_AT })).status).toBe(200);
  });

  it("re-checks under the lock: someone else's save landing in between is refused", async () => {
    // The first (unlocked) read still sees the old save; the locked read sees a newer one.
    getSetting.mockImplementationOnce(async (k: string) => {
      const v = store.get(k) ?? null;
      storeConfig(config({ settingsUpdatedAt: "2026-12-22T05:59:00.000Z" }));
      return v;
    });
    await refused(await save(), 409, "stale_config");
  });

  it("keeps a staying member's pause; a new member starts available", async () => {
    storeConfig(config({ members: [member(A), member(B, true, "2026-12-22T18:30:00.000Z"), member(C, true, null)] }));
    await save({ members: [A, B, C, D] });
    expect(stored().members).toEqual([
      member(A),
      member(B, true, "2026-12-22T18:30:00.000Z"),
      member(C, true, null),
      member(D),
    ]);
  });

  it("stamps enabledAt when switched from off to on, and only then", async () => {
    storeConfig(config({ enabled: false, enabledAt: "2026-11-01T00:00:00.000Z" }));
    await save();
    expect(stored()).toMatchObject({ enabled: true, enabledAt: NOW.toISOString() });

    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    await save({ expectedUpdatedAt: NOW.toISOString() });
    expect(stored().enabledAt).toBe(NOW.toISOString());

    await save({ enabled: false, expectedUpdatedAt: new Date(NOW.getTime() + 60_000).toISOString() });
    expect(stored()).toMatchObject({ enabled: false, enabledAt: NOW.toISOString() });
  });

  it("refuses more than 20 members or 50 tabs", async () => {
    const res = await save({ members: Array.from({ length: 21 }, (_, i) => `bde-${i}`) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("validation_error");
    const tabs = await save({ excludedTabs: Array.from({ length: 51 }, (_, i) => `Tab ${i}`) });
    expect((await tabs.json()).error).toBe("validation_error");
  });
});
