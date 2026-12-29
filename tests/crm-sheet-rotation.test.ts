/**
 * The Meta round-robin (src/lib/crm-sheet-rotation.ts): reading its config and
 * turn state, pausing, who goes next (planRotation), handing a batch out
 * (applyRotation) and the five-minute recovery sweep — plus the "couldn't
 * place" bell (notifyRotationUnplaced in crm-notify.ts).
 *
 * The turn state lives in an in-memory AppSetting store behind a callback
 * `$transaction` mock, so consecutive batches really do continue where the
 * last one stopped.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "@/lib/http-error";

type LeadRow = {
  id: string;
  candidateName: string | null;
  assignedToId: string | null;
  assignedTo: { isActive: boolean; leadPulseRole: { active: boolean; role: string } | null } | null;
  service: { isStudyAbroad: boolean } | null;
  status: { kind: string } | null;
};
type UserRow = { id: string; isActive: boolean; leadPulseRole: { active: boolean; role: string } | null };
type FindManyArgs = {
  where?: { id?: { in?: string[] }; campaign?: { in: string[] } } & Record<string, unknown>;
  distinct?: string[];
  take?: number;
  orderBy?: unknown;
  select?: unknown;
};

const store = vi.hoisted(() => new Map<string, string>());
const tx = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  appSetting: { findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn() },
}));
const db = vi.hoisted(() => ({
  $transaction: vi.fn(),
  lead: { findMany: vi.fn() },
  user: { findMany: vi.fn() },
  crmNotification: { findMany: vi.fn(), createMany: vi.fn() },
}));
const assign = vi.hoisted(() => ({ assignLeadTo: vi.fn(), lastCentralPoolOwners: vi.fn() }));
const notify = vi.hoisted(() => ({ notifyRotationUnplaced: vi.fn() }));
const getSetting = vi.hoisted(() => vi.fn());
const getSheetRoutesOrNull = vi.hoisted(() => vi.fn());
const resolveDefaultStatus = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/app-settings", async (orig) => ({
  ...(await orig<typeof import("@/lib/app-settings")>()),
  getSetting,
}));
vi.mock("@/lib/crm-assign", () => assign);
vi.mock("@/lib/crm-notify", async (orig) => ({
  ...(await orig<typeof import("@/lib/crm-notify")>()),
  notifyRotationUnplaced: notify.notifyRotationUnplaced,
}));
vi.mock("@/lib/crm-sheet-routes", async (orig) => ({
  ...(await orig<typeof import("@/lib/crm-sheet-routes")>()),
  getSheetRoutesOrNull,
}));
vi.mock("@/lib/crm-leads", () => ({ resolveDefaultStatus }));
vi.mock("@/lib/logger", async (orig) => ({
  ...(await orig<typeof import("@/lib/logger")>()),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  applyRotation,
  countRotationAssignments,
  decideRotation,
  eligibleMembers,
  isPausedNow,
  isTabExcluded,
  nextIstMidnight,
  parseRotationConfig,
  parseRotationState,
  pauseStatusOf,
  planRotation,
  rotationFloor,
  rotationVia,
  rotationWeekStart,
  runRotationSweep,
  updateRotationConfig,
  withPause,
  withResume,
  withSavedSettings,
  type RotationConfig,
  type RotationState,
  type RotationTarget,
} from "@/lib/crm-sheet-rotation";
import { SHEET_LEADS_ROTATION_KEY, SHEET_LEADS_ROTATION_STATE_KEY } from "@/lib/app-settings";

const A = "bde-a";
const B = "bde-b";
const C = "bde-c";
const D = "bde-d";
const MEMBERS = [A, B, C, D];

const NOW = new Date("2026-12-22T06:00:00.000Z"); // 11:30 on 22 Dec in India
const HOUR = 60 * 60 * 1000;

function config(over: Partial<RotationConfig> = {}): RotationConfig {
  return {
    enabled: true,
    enabledAt: "2026-12-01T00:00:00.000Z",
    members: MEMBERS.map((userId) => ({ userId, paused: false, pausedUntil: null })),
    excludedTabs: [],
    updatedAt: "2026-12-01T00:00:00.000Z",
    settingsUpdatedAt: "2026-12-01T00:00:00.000Z",
    ...over,
  };
}

const bde = (id: string, over: Partial<UserRow> = {}): UserRow => ({ id, isActive: true, leadPulseRole: { active: true, role: "l2" }, ...over });
const EMPTY: RotationState = { seq: 0, last: {} };

// ── pure: config & state ────────────────────────────────────────────────────

describe("parseRotationConfig", () => {
  it("reads anything missing or malformed as off — never throws", () => {
    for (const raw of [null, undefined, "", "not json", "[]", "42", JSON.stringify({ meta: "on" }), JSON.stringify({ website: { enabled: true } })]) {
      expect(parseRotationConfig(raw)).toEqual({
        enabled: false,
        enabledAt: null,
        members: [],
        excludedTabs: [],
        updatedAt: null,
        settingsUpdatedAt: null,
      });
    }
  });

  it("keeps good members and tabs, drops malformed ones, first mention wins", () => {
    const raw = JSON.stringify({
      meta: {
        enabled: true,
        enabledAt: "2026-12-01T05:30:00+05:30",
        members: [
          { userId: " bde-a ", paused: false, pausedUntil: "2026-12-30T00:00:00Z" },
          { userId: "bde-b", paused: true, pausedUntil: "2026-12-22T18:30:00Z" },
          { userId: "bde-c", paused: true, pausedUntil: "garbage" },
          { userId: "bde-a", paused: true },
          { userId: "" },
          { paused: true },
          "bde-d",
          null,
        ],
        excludedTabs: ["OET  Batch", "oet batch", "", 7, " GF | Plus Two "],
        updatedAt: "nope",
        settingsUpdatedAt: "2026-12-02T00:00:00.000Z",
      },
    });
    expect(parseRotationConfig(raw)).toEqual({
      enabled: true,
      enabledAt: "2026-12-01T00:00:00.000Z",
      members: [
        // Not paused → its pausedUntil is ignored.
        { userId: "bde-a", paused: false, pausedUntil: null },
        { userId: "bde-b", paused: true, pausedUntil: "2026-12-22T18:30:00.000Z" },
        // A bad end date reads as "until resumed", not as "not paused".
        { userId: "bde-c", paused: true, pausedUntil: null },
      ],
      excludedTabs: ["OET  Batch", "GF | Plus Two"],
      updatedAt: null,
      settingsUpdatedAt: "2026-12-02T00:00:00.000Z",
    });
  });

  it("is only on for a literal true", () => {
    expect(parseRotationConfig(JSON.stringify({ meta: { enabled: "true", members: [] } })).enabled).toBe(false);
    expect(parseRotationConfig(JSON.stringify({ meta: { enabled: 1, members: [] } })).enabled).toBe(false);
  });
});

describe("parseRotationState", () => {
  it("reads anything malformed as a fresh state", () => {
    for (const raw of [null, "", "{", JSON.stringify({ meta: [] }), JSON.stringify({ meta: { seq: -4, last: "x" } })]) {
      expect(parseRotationState(raw)).toEqual(EMPTY);
    }
  });

  it("drops bad entries, floors numbers, and ignores a __proto__ key", () => {
    const raw = '{"meta":{"seq":3.7,"last":{"bde-a":{"seq":2,"at":"2026-12-21T10:00:00Z"},"bde-b":{"seq":"9"},"bde-c":5,"__proto__":{"seq":99}}}}';
    const s = parseRotationState(raw);
    expect(s).toEqual({ seq: 3, last: { "bde-a": { seq: 2, at: "2026-12-21T10:00:00.000Z" }, "bde-b": { seq: 0, at: null } } });
    expect(Object.getPrototypeOf(s.last)).toBe(Object.prototype);
  });

  it("repairs a counter that fell behind a member's last value", () => {
    const raw = JSON.stringify({ meta: { seq: 1, last: { [A]: { seq: 5, at: null }, [B]: { seq: 1, at: null } } } });
    expect(parseRotationState(raw).seq).toBe(5);
  });

  it("a damaged state can't hand one member a run of leads", () => {
    // Unrepaired, B (last 1) would take four in a row while the counter crept up to A's 5.
    const raw = JSON.stringify({ meta: { seq: 1, last: { [A]: { seq: 5, at: null }, [B]: { seq: 1, at: null } } } });
    const leads = ["l1", "l2", "l3", "l4"].map((leadId) => ({ leadId, exclude: null }));
    const { picks, state } = planRotation({ members: [A, B], eligible: new Set([A, B]), state: parseRotationState(raw), leads, now: NOW });
    expect(picks.map((p) => p.userId)).toEqual([B, A, B, A]);
    expect(state.seq).toBe(9);
  });

  it("planRotation repairs an unparsed damaged state the same way", () => {
    const damaged: RotationState = { seq: 1, last: { [A]: { seq: 5, at: null }, [B]: { seq: 1, at: null } } };
    const leads = ["l1", "l2", "l3"].map((leadId) => ({ leadId, exclude: null }));
    expect(planRotation({ members: [A, B], eligible: new Set([A, B]), state: damaged, leads, now: NOW }).picks.map((p) => p.userId)).toEqual([B, A, B]);
  });
});

describe("rotationFloor", () => {
  it("is 24 hours ago, or when it was switched on if that is later", () => {
    expect(rotationFloor(config({ enabledAt: null }), NOW)).toEqual(new Date(NOW.getTime() - 24 * HOUR));
    expect(rotationFloor(config({ enabledAt: "2026-11-01T00:00:00.000Z" }), NOW)).toEqual(new Date(NOW.getTime() - 24 * HOUR));
    const on = new Date(NOW.getTime() - 2 * HOUR);
    expect(rotationFloor(config({ enabledAt: on.toISOString() }), NOW)).toEqual(on);
  });
});

describe("isTabExcluded", () => {
  it("compares tab names the way tab rules do", () => {
    const c = config({ excludedTabs: ["OET  Batch"] });
    expect(isTabExcluded(c, "oet batch")).toBe(true);
    expect(isTabExcluded(c, "  OET Batch ")).toBe(true);
    expect(isTabExcluded(c, "OET Batch 2")).toBe(false);
  });
});

// ── pure: pausing ───────────────────────────────────────────────────────────

describe("pausing", () => {
  const member = (paused: boolean, pausedUntil: string | null) => ({ userId: A, paused, pausedUntil });

  it("'today' ends at the next 00:00 in India — even just after midnight IST", () => {
    // 19:00Z on 21 Dec is already 00:30 on 22 Dec in India: the pause runs to the END of 22 Dec IST.
    expect(nextIstMidnight(new Date("2026-12-21T19:00:00.000Z")).toISOString()).toBe("2026-12-22T18:30:00.000Z");
    // 18:00Z on 21 Dec is 23:30 on 21 Dec in India: half an hour.
    expect(nextIstMidnight(new Date("2026-12-21T18:00:00.000Z")).toISOString()).toBe("2026-12-21T18:30:00.000Z");
    expect(nextIstMidnight(NOW).toISOString()).toBe("2026-12-22T18:30:00.000Z");
  });

  it("a 'today' pause holds until its end, then lapses by itself", () => {
    const paused = withPause(config(), A, "today", new Date("2026-12-21T19:00:00.000Z"));
    const m = paused.members.find((x) => x.userId === A)!;
    expect(m).toEqual({ userId: A, paused: true, pausedUntil: "2026-12-22T18:30:00.000Z" });
    expect(isPausedNow(m, new Date("2026-12-22T18:29:59.000Z"))).toBe(true);
    expect(pauseStatusOf(m, new Date("2026-12-22T18:29:59.000Z"))).toBe("paused_today");
    expect(isPausedNow(m, new Date("2026-12-22T18:30:00.000Z"))).toBe(false);
    expect(pauseStatusOf(m, new Date("2026-12-22T18:30:00.000Z"))).toBe("available");
  });

  it("'until resumed' has no end; resume clears it", () => {
    const paused = withPause(config(), B, "until_resumed", NOW);
    expect(paused.members[1]).toEqual({ userId: B, paused: true, pausedUntil: null });
    expect(pauseStatusOf(paused.members[1], new Date("2027-06-01T00:00:00Z"))).toBe("paused");
    const resumed = withResume(paused, B, NOW);
    expect(resumed.members[1]).toEqual({ userId: B, paused: false, pausedUntil: null });
    expect(pauseStatusOf(resumed.members[1], NOW)).toBe("available");
  });

  it("pause and resume touch only that member, and move updatedAt but not settingsUpdatedAt", () => {
    const before = config();
    const paused = withPause(before, C, "today", NOW);
    expect(paused.members.filter((m) => m.paused).map((m) => m.userId)).toEqual([C]);
    expect(paused.updatedAt).toBe(NOW.toISOString());
    expect(paused.settingsUpdatedAt).toBe(before.settingsUpdatedAt);
    expect(withResume(paused, C, NOW).settingsUpdatedAt).toBe(before.settingsUpdatedAt);
  });

  it("isPausedNow: not paused → never", () => {
    expect(isPausedNow(member(false, "2099-01-01T00:00:00Z"), NOW)).toBe(false);
    expect(isPausedNow(member(true, null), NOW)).toBe(true);
  });
});

describe("withSavedSettings", () => {
  it("keeps a staying member's pause, starts a new one available, in the order given", () => {
    const before = withPause(config({ members: [A, B, C].map((userId) => ({ userId, paused: false, pausedUntil: null })) }), B, "today", NOW);
    const later = new Date(NOW.getTime() + HOUR);
    const saved = withSavedSettings(before, { enabled: true, members: [D, B, A], excludedTabs: [] }, later);
    expect(saved.members).toEqual([
      { userId: D, paused: false, pausedUntil: null },
      { userId: B, paused: true, pausedUntil: "2026-12-22T18:30:00.000Z" },
      { userId: A, paused: false, pausedUntil: null },
    ]);
    expect(saved.updatedAt).toBe(later.toISOString());
    expect(saved.settingsUpdatedAt).toBe(later.toISOString());
  });

  it("stamps enabledAt only when switched from off to on", () => {
    const off = config({ enabled: false, enabledAt: "2026-11-01T00:00:00.000Z" });
    expect(withSavedSettings(off, { enabled: true, members: [A], excludedTabs: [] }, NOW).enabledAt).toBe(NOW.toISOString());
    const on = config();
    expect(withSavedSettings(on, { enabled: true, members: [A], excludedTabs: [] }, NOW).enabledAt).toBe(on.enabledAt);
    expect(withSavedSettings(on, { enabled: false, members: [A], excludedTabs: [] }, NOW).enabledAt).toBe(on.enabledAt);
    expect(withSavedSettings(off, { enabled: false, members: [A], excludedTabs: [] }, NOW).enabledAt).toBe(off.enabledAt);
  });

  it("de-duplicates the tabs left out by campaignKey", () => {
    const saved = withSavedSettings(config(), { enabled: true, members: [A], excludedTabs: [" OET  Batch ", "oet batch", "GF | Plus Two"] }, NOW);
    expect(saved.excludedTabs).toEqual(["OET  Batch", "GF | Plus Two"]);
  });
});

describe("eligibleMembers", () => {
  it("is the members who are an active L1/L2 that can sign in, and not paused right now", () => {
    const c = config({
      members: [
        { userId: A, paused: false, pausedUntil: null },
        { userId: B, paused: true, pausedUntil: null },
        { userId: C, paused: true, pausedUntil: "2026-12-22T00:00:00.000Z" }, // a 'today' pause that already ended
        { userId: D, paused: false, pausedUntil: null },
        { userId: "bde-l1", paused: false, pausedUntil: null },
        { userId: "bde-left", paused: false, pausedUntil: null },
        { userId: "bde-off-roster", paused: false, pausedUntil: null },
        { userId: "supervisor", paused: false, pausedUntil: null },
        { userId: "no-role", paused: false, pausedUntil: null },
        { userId: "deleted", paused: false, pausedUntil: null },
      ],
    });
    const users = [
      bde(A),
      bde(B),
      bde(C),
      bde(D),
      bde("bde-l1", { leadPulseRole: { active: true, role: "l1" } }),
      bde("bde-left", { isActive: false }),
      bde("bde-off-roster", { leadPulseRole: { active: false, role: "l2" } }),
      bde("supervisor", { leadPulseRole: { active: true, role: "supervisor" } }),
      bde("no-role", { leadPulseRole: null }),
    ];
    expect([...eligibleMembers(c, users, NOW)]).toEqual([A, C, D, "bde-l1"]);
  });
});

// ── pure: deciding & picking ────────────────────────────────────────────────

describe("decideRotation", () => {
  it.each([
    [{ ownerId: null, ownerIsActiveBde: false, isStudyAbroad: false }, "assign"],
    [{ ownerId: "bde-gone", ownerIsActiveBde: false, isStudyAbroad: false }, "take_over"],
    [{ ownerId: A, ownerIsActiveBde: true, isStudyAbroad: false }, "keep"],
    // An active owner keeps even a Study Abroad lead.
    [{ ownerId: A, ownerIsActiveBde: true, isStudyAbroad: true }, "keep"],
    [{ ownerId: null, ownerIsActiveBde: false, isStudyAbroad: true }, "skip_study_abroad"],
    [{ ownerId: "bde-gone", ownerIsActiveBde: false, isStudyAbroad: true }, "skip_study_abroad"],
    // Already won (Enrolled): never handed out — checked after "keep", before Study Abroad.
    [{ ownerId: null, ownerIsActiveBde: false, isStudyAbroad: false, isWon: true }, "skip_won"],
    [{ ownerId: "bde-gone", ownerIsActiveBde: false, isStudyAbroad: true, isWon: true }, "skip_won"],
    [{ ownerId: A, ownerIsActiveBde: true, isStudyAbroad: false, isWon: true }, "keep"],
    [{ ownerId: null, ownerIsActiveBde: false, isStudyAbroad: false, isWon: false }, "assign"],
  ] as const)("%o → %s", (lead, expected) => {
    expect(decideRotation(lead)).toBe(expected);
  });
});

describe("rotationVia", () => {
  it("reads 'Meta round-robin', with the reason on a take-over", () => {
    expect(rotationVia("meta", "assign")).toBe("Meta round-robin");
    expect(rotationVia("meta", "take_over")).toBe("Meta round-robin, because its owner is no longer an active BDE");
  });
});

describe("planRotation", () => {
  const leads = (n: number, from = 1) => Array.from({ length: n }, (_, i) => ({ leadId: `l${from + i}`, exclude: null as string | null }));
  const plan = (state: RotationState, ls: { leadId: string; exclude: string | null }[], eligible: string[] = MEMBERS, members: string[] = MEMBERS) =>
    planRotation({ members, eligible: new Set(eligible), state, leads: ls, now: NOW });

  it("goes A, B, C, D, A, B from a fresh state", () => {
    const { picks, state } = plan(EMPTY, leads(6));
    expect(picks.map((p) => p.userId)).toEqual([A, B, C, D, A, B]);
    expect(state.seq).toBe(6);
    expect(state.last).toEqual({
      [A]: { seq: 5, at: NOW.toISOString() },
      [B]: { seq: 6, at: NOW.toISOString() },
      [C]: { seq: 3, at: NOW.toISOString() },
      [D]: { seq: 4, at: NOW.toISOString() },
    });
  });

  it("carries on across batches", () => {
    const first = plan(EMPTY, leads(3));
    expect(first.picks.map((p) => p.userId)).toEqual([A, B, C]);
    const second = plan(first.state, leads(3, 4));
    expect(second.picks.map((p) => p.userId)).toEqual([D, A, B]);
    const third = plan(second.state, leads(1, 7));
    expect(third.picks.map((p) => p.userId)).toEqual([C]);
  });

  it("skips a member who isn't eligible", () => {
    expect(plan(EMPTY, leads(5), [A, B, D]).picks.map((p) => p.userId)).toEqual([A, B, D, A, B]);
  });

  it("a member the lead must skip keeps their turn for the next lead", () => {
    const { picks } = plan(EMPTY, [
      { leadId: "pool-revival", exclude: A },
      { leadId: "l2", exclude: null },
      { leadId: "l3", exclude: null },
    ]);
    expect(picks.map((p) => p.userId)).toEqual([B, A, C]);
  });

  it("when only the excluded member is eligible: onlyExcludedEligible, and the turn order doesn't move", () => {
    const state: RotationState = { seq: 4, last: { [A]: { seq: 4, at: null } } };
    const out = plan(state, [{ leadId: "l1", exclude: A }], [A]);
    expect(out.picks).toEqual([{ leadId: "l1", userId: null, reason: "onlyExcludedEligible" }]);
    expect(out.state).toEqual(state);
  });

  it("when nobody is eligible: noOneEligible, and the turn order doesn't move", () => {
    const state: RotationState = { seq: 2, last: { [A]: { seq: 1, at: null }, [B]: { seq: 2, at: null } } };
    const out = plan(state, leads(2), []);
    expect(out.picks).toEqual([
      { leadId: "l1", userId: null, reason: "noOneEligible" },
      { leadId: "l2", userId: null, reason: "noOneEligible" },
    ]);
    expect(out.state).toEqual(state);
  });

  it("a newcomer gets exactly one lead first, then everyone is back in step", () => {
    // Three members a few rounds in; D is added.
    const state: RotationState = { seq: 12, last: { [A]: { seq: 10, at: null }, [B]: { seq: 11, at: null }, [C]: { seq: 12, at: null } } };
    expect(plan(state, leads(6)).picks.map((p) => p.userId)).toEqual([D, A, B, C, D, A]);
  });

  it("a member back from a pause gets one lead, not a burst to catch up", () => {
    // A was paused for a while: B, C and D kept going.
    const state: RotationState = { seq: 9, last: { [A]: { seq: 1, at: null }, [B]: { seq: 7, at: null }, [C]: { seq: 8, at: null }, [D]: { seq: 9, at: null } } };
    expect(plan(state, leads(5)).picks.map((p) => p.userId)).toEqual([A, B, C, D, A]);
  });

  it("keeps a removed member's entry, but never picks them", () => {
    // bde-removed has the oldest turn of all — they would be next if they were still a member.
    const state: RotationState = { seq: 30, last: { [A]: { seq: 28, at: null }, [B]: { seq: 29, at: null }, "bde-removed": { seq: 2, at: "2026-12-01T00:00:00.000Z" } } };
    const out = plan(state, leads(3), [A, B, "bde-removed"], [A, B]);
    expect(out.picks.map((p) => p.userId)).toEqual([A, B, A]);
    expect(out.state.last["bde-removed"]).toEqual({ seq: 2, at: "2026-12-01T00:00:00.000Z" });
    expect(out.state.seq).toBe(33);
  });

  it("a removed member's entry still keeps the counter from falling behind", () => {
    const state: RotationState = { seq: 1, last: { [A]: { seq: 1, at: null }, "bde-removed": { seq: 40, at: null } } };
    const out = plan(state, leads(1), [A, B], [A, B]);
    expect(out.picks).toEqual([{ leadId: "l1", userId: B, seq: 41, prev: null }]);
  });

  it("each pick carries the turn it spent and the member's entry before it", () => {
    const state: RotationState = { seq: 7, last: { [A]: { seq: 6, at: "2026-12-20T10:00:00.000Z" }, [B]: { seq: 7, at: null } } };
    expect(plan(state, leads(3), [A, B], [A, B]).picks).toEqual([
      { leadId: "l1", userId: A, seq: 8, prev: { seq: 6, at: "2026-12-20T10:00:00.000Z" } },
      { leadId: "l2", userId: B, seq: 9, prev: { seq: 7, at: null } },
      { leadId: "l3", userId: A, seq: 10, prev: { seq: 8, at: NOW.toISOString() } },
    ]);
  });

  it("breaks ties by the members' order", () => {
    const state: RotationState = { seq: 5, last: { [A]: { seq: 5, at: null }, [B]: { seq: 3, at: null }, [C]: { seq: 3, at: null } } };
    expect(plan(state, leads(1), [A, B, C], [A, C, B]).picks.map((p) => p.userId)).toEqual([C]);
  });

  it("doesn't change the state it was given", () => {
    const state: RotationState = { seq: 1, last: { [A]: { seq: 1, at: null } } };
    const copy = JSON.parse(JSON.stringify(state));
    plan(state, leads(3));
    expect(state).toEqual(copy);
  });
});

// ── DB: config writes ───────────────────────────────────────────────────────

const storeConfig = (c: RotationConfig) => store.set(SHEET_LEADS_ROTATION_KEY, JSON.stringify({ meta: c }));

function wireStore() {
  db.$transaction.mockImplementation(async (fn: (t: typeof tx) => unknown) => fn(tx));
  tx.$executeRaw.mockResolvedValue(1);
  tx.appSetting.findUnique.mockImplementation(async (args: { where: { key: string } }) =>
    store.has(args.where.key) ? { value: store.get(args.where.key)! } : null,
  );
  tx.appSetting.upsert.mockImplementation(async (args: { where: { key: string }; create: { value: string } }) => {
    store.set(args.where.key, args.create.value);
    return {};
  });
  tx.appSetting.update.mockImplementation(async (args: { where: { key: string }; data: { value: string } }) => {
    store.set(args.where.key, args.data.value);
    return {};
  });
  getSetting.mockImplementation(async (k: string) => store.get(k) ?? null);
}

beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
  wireStore();
});

describe("updateRotationConfig", () => {
  it("locks, reads inside the transaction, writes this source's entry and leaves others alone", async () => {
    store.set(SHEET_LEADS_ROTATION_KEY, JSON.stringify({ meta: config({ enabled: false }), website: { keep: "me" } }));
    const next = await updateRotationConfig("meta", (c) => withPause(c, A, "until_resumed", NOW), "admin1");

    expect(next.members[0]).toEqual({ userId: A, paused: true, pausedUntil: null });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = tx.$executeRaw.mock.calls[0];
    expect((strings as string[]).join("?")).toContain("pg_advisory_xact_lock");
    expect(values).toEqual(["sheet-leads-rotation-config"]);
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.appSetting.findUnique.mock.invocationCallOrder[0]);
    expect(tx.appSetting.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { key: SHEET_LEADS_ROTATION_KEY }, update: expect.objectContaining({ updatedById: "admin1" }) }),
    );
    const saved = JSON.parse(store.get(SHEET_LEADS_ROTATION_KEY)!);
    expect(saved.website).toEqual({ keep: "me" });
    expect(parseRotationConfig(store.get(SHEET_LEADS_ROTATION_KEY)).members[0].paused).toBe(true);
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 20_000, maxWait: 10_000 });
  });

  it("writes nothing when the change throws", async () => {
    await expect(
      updateRotationConfig(
        "meta",
        () => {
          throw new HttpError(409, "stale", "stale_config");
        },
        "admin1",
      ),
    ).rejects.toMatchObject({ code: "stale_config" });
    expect(tx.appSetting.upsert).not.toHaveBeenCalled();
  });
});

// ── DB: applyRotation ───────────────────────────────────────────────────────

describe("applyRotation", () => {
  const leads = new Map<string, LeadRow>();
  let users: UserRow[] = [];

  function unowned(id: string, over: Partial<LeadRow> = {}) {
    leads.set(id, { id, candidateName: `Candidate ${id}`, assignedToId: null, assignedTo: null, service: null, status: { kind: "open" }, ...over });
  }
  const t = (leadId: string, kind: RotationTarget["kind"] = "new", occurredAt: Date | null = NOW): RotationTarget => ({ leadId, occurredAt, kind });
  const many = (n: number, kind: RotationTarget["kind"] = "new") =>
    Array.from({ length: n }, (_, i) => {
      const id = `${kind}-${i + 1}`;
      unowned(id);
      return t(id, kind);
    });
  const assignees = () => assign.assignLeadTo.mock.calls.map((c) => c[1]);
  const state = () => parseRotationState(store.get(SHEET_LEADS_ROTATION_STATE_KEY));
  const setState = (st: RotationState) => store.set(SHEET_LEADS_ROTATION_STATE_KEY, JSON.stringify({ meta: st }));
  const bells = () => notify.notifyRotationUnplaced.mock.calls.flatMap((c) => c[0] as unknown[]);
  const total = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
  const run = (targets: RotationTarget[], over: Partial<Parameters<typeof applyRotation>[0]> = {}) =>
    applyRotation({ source: "meta", tabLabel: "GF | EXP GCC NEW MAY 2026", targets, now: NOW, config: config(), ...over });

  beforeEach(() => {
    leads.clear();
    users = MEMBERS.map((id) => bde(id));
    // The config as stored — what the locked reserve step reads again.
    storeConfig(config());
    db.lead.findMany.mockImplementation(async (args: FindManyArgs) => (args.where?.id?.in ?? []).flatMap((id) => leads.get(id) ?? []));
    db.user.findMany.mockImplementation(async (args: { where: { id: { in: string[] } } }) => users.filter((u) => args.where.id.in.includes(u.id)));
    assign.lastCentralPoolOwners.mockResolvedValue(new Map());
    assign.assignLeadTo.mockResolvedValue({});
    notify.notifyRotationUnplaced.mockResolvedValue(undefined);
  });

  it("hands new leads out A, B, C, D, A, B — as the system, marked as the round-robin", async () => {
    const out = await run(many(6));
    expect(assignees()).toEqual([A, B, C, D, A, B]);
    expect(assign.assignLeadTo).toHaveBeenNthCalledWith(1, "new-1", A, null, { via: "Meta round-robin", rotation: "meta", expectOwnerId: null });
    expect(out).toMatchObject({ assigned: 6, failed: 0, deferred: 0 });
    expect(state().seq).toBe(6);
    expect(bells()).toEqual([]);
  });

  it("carries on where the last batch stopped", async () => {
    await run(many(3));
    assign.assignLeadTo.mockClear();
    unowned("next-1");
    unowned("next-2");
    await run([t("next-1"), t("next-2")]);
    expect(assignees()).toEqual([D, A]);
  });

  it("keeps another source's state as it was", async () => {
    store.set(SHEET_LEADS_ROTATION_STATE_KEY, JSON.stringify({ website: { seq: 7, last: {} } }));
    await run(many(1));
    expect(JSON.parse(store.get(SHEET_LEADS_ROTATION_STATE_KEY)!).website).toEqual({ seq: 7, last: {} });
  });

  it("takes the state lock before re-reading the config and the state, inside a bounded transaction", async () => {
    await run(many(2));
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 20_000, maxWait: 10_000 });
    const [strings, ...values] = tx.$executeRaw.mock.calls[0];
    expect((strings as string[]).join("?")).toContain("pg_advisory_xact_lock");
    expect(values).toEqual(["sheet-leads-rotation-state"]);
    expect(tx.appSetting.findUnique.mock.calls.map((c) => c[0])).toEqual([
      { where: { key: SHEET_LEADS_ROTATION_KEY }, select: { value: true } },
      { where: { key: SHEET_LEADS_ROTATION_STATE_KEY }, select: { value: true } },
    ]);
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.appSetting.findUnique.mock.invocationCallOrder[0]);
    expect(tx.appSetting.findUnique.mock.invocationCallOrder[1]).toBeLessThan(tx.appSetting.upsert.mock.invocationCallOrder[0]);
    // The turns are spent before anyone is assigned.
    expect(tx.appSetting.upsert.mock.invocationCallOrder[0]).toBeLessThan(assign.assignLeadTo.mock.invocationCallOrder[0]);
  });

  it("gives a lead listed twice one turn", async () => {
    unowned("dup");
    unowned("other");
    const out = await run([t("dup"), t("other"), t("dup", "reinquiry")]);
    expect(assign.assignLeadTo.mock.calls.map((c) => c[0])).toEqual(["dup", "other"]);
    expect(assignees()).toEqual([A, B]);
    expect(out.assigned).toBe(2);
    expect(state().seq).toBe(2);
    expect(db.lead.findMany.mock.calls[0][0].where).toEqual({ id: { in: ["dup", "other"] } });
  });

  it("leaves rows dated before it was switched on alone (tooOld), and reads an undated row as now", async () => {
    const enabledAt = new Date(NOW.getTime() - 1 * HOUR);
    unowned("before-on");
    unowned("after-on");
    unowned("undated");
    const out = await run(
      [t("before-on", "new", new Date(NOW.getTime() - 2 * HOUR)), t("after-on", "new", new Date(NOW.getTime() - 30 * 60 * 1000)), t("undated", "new", null)],
      { config: config({ enabledAt: enabledAt.toISOString() }) },
    );
    expect(out).toMatchObject({ tooOld: 1, assigned: 2 });
    expect(assign.assignLeadTo.mock.calls.map((c) => c[0])).toEqual(["after-on", "undated"]);
  });

  it("leaves rows more than 24 hours old alone (tooOld), however long it has been on", async () => {
    unowned("stale");
    unowned("fresh");
    const out = await run(
      [t("stale", "reinquiry", new Date(NOW.getTime() - 25 * HOUR)), t("fresh", "new", new Date(NOW.getTime() - 23 * HOUR))],
      { config: config({ enabledAt: "2026-01-01T00:00:00.000Z" }) },
    );
    expect(out).toMatchObject({ tooOld: 1, assigned: 1 });
    expect(assign.assignLeadTo.mock.calls.map((c) => c[0])).toEqual(["fresh"]);
  });

  it("does no DB work at all when every row is backlog", async () => {
    unowned("old");
    const out = await run([t("old", "new", new Date(NOW.getTime() - 48 * HOUR))]);
    expect(out.tooOld).toBe(1);
    expect(db.lead.findMany).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("reserves turns in chunks of ten: 25 leads → three locked transactions", async () => {
    const out = await run(many(25));
    expect(db.$transaction).toHaveBeenCalledTimes(3);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(3);
    expect(out.assigned).toBe(25);
    expect(assignees()).toEqual(Array.from({ length: 25 }, (_, i) => MEMBERS[i % 4]));
    expect(state().seq).toBe(25);
  });

  it("stops starting chunks at maxPicks — the rest are deferred", async () => {
    const out = await run(many(25), { maxPicks: 12 });
    expect(db.$transaction).toHaveBeenCalledTimes(2); // 10, then the 2 left in the allowance
    expect(out).toMatchObject({ assigned: 12, deferred: 13 });
    expect(state().seq).toBe(12);
  });

  it("stops starting chunks once the time budget has passed — the first chunk always runs", async () => {
    let clock = 1_000_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      assign.assignLeadTo.mockImplementation(async () => {
        clock += 5_000;
        return {};
      });
      const out = await run(many(25), { budgetMs: 30_000 });
      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(out).toMatchObject({ assigned: 10, deferred: 15 });

      vi.clearAllMocks();
      wireStore();
      assign.lastCentralPoolOwners.mockResolvedValue(new Map());
      notify.notifyRotationUnplaced.mockResolvedValue(undefined);
      const zero = await run(many(12), { budgetMs: 0 });
      expect(zero).toMatchObject({ assigned: 10, deferred: 2 });
    } finally {
      spy.mockRestore();
    }
  });

  it("rings the bell for a deferred re-enquiry (the sweep won't retry it), not for a deferred new lead", async () => {
    const targets = [...many(10), ...many(1, "reinquiry")];
    unowned("late-new");
    targets.push(t("late-new"));
    const out = await run(targets, { maxPicks: 10 });
    expect(out).toMatchObject({ assigned: 10, deferred: 2 });
    expect(bells()).toEqual([{ leadId: "reinquiry-1", candidateName: "Candidate reinquiry-1", reason: "failed" }]);
  });

  it("takes over from an owner who is no longer an active BDE, expecting that owner", async () => {
    unowned("orphan", { assignedToId: "bde-gone", assignedTo: { isActive: false, leadPulseRole: { active: true, role: "l2" } } });
    unowned("free");
    const out = await run([t("orphan", "reinquiry"), t("free")]);
    expect(assign.assignLeadTo).toHaveBeenCalledWith("orphan", A, null, {
      via: "Meta round-robin, because its owner is no longer an active BDE",
      rotation: "meta",
      expectOwnerId: "bde-gone",
    });
    expect(assign.assignLeadTo).toHaveBeenCalledWith("free", B, null, { via: "Meta round-robin", rotation: "meta", expectOwnerId: null });
    expect(out).toMatchObject({ takenOver: 1, assigned: 1 });
    // Only an unowned lead can be a central-pool revival.
    expect(assign.lastCentralPoolOwners).toHaveBeenCalledWith(["free"]);
  });

  it("leaves an active owner's lead and an existing Study Abroad lead alone — without a transaction", async () => {
    unowned("owned", { assignedToId: C, assignedTo: { isActive: true, leadPulseRole: { active: true, role: "l1" } } });
    unowned("sa", { service: { isStudyAbroad: true } });
    const out = await run([t("owned", "reinquiry"), t("sa", "reinquiry")]);
    expect(out).toMatchObject({ leftWithOwner: 1, skippedStudyAbroad: 1, assigned: 0 });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(assign.assignLeadTo).not.toHaveBeenCalled();
    expect(bells()).toEqual([]);
  });

  it("never hands out an already-won (Enrolled) lead, even when its consultant has left (skippedWon)", async () => {
    unowned("enrolled", { status: { kind: "won" } });
    unowned("enrolled-orphan", { status: { kind: "won" }, assignedToId: "bde-gone", assignedTo: { isActive: false, leadPulseRole: { active: true, role: "l2" } } });
    unowned("open");
    const out = await run([t("enrolled", "reinquiry"), t("enrolled-orphan", "reinquiry"), t("open", "reinquiry")]);
    expect(out).toMatchObject({ skippedWon: 2, assigned: 1 });
    expect(assign.assignLeadTo.mock.calls.map((c) => c[0])).toEqual(["open"]);
    expect(db.lead.findMany.mock.calls[0][0].select).toMatchObject({ status: { select: { kind: true } } });
    expect(bells()).toEqual([]);
  });

  it("skips a revived lead's last central-pool owner, who keeps their turn", async () => {
    unowned("revived");
    unowned("plain");
    assign.lastCentralPoolOwners.mockResolvedValue(new Map([["revived", A]]));
    await run([t("revived", "reinquiry"), t("plain")]);
    expect(assign.assignLeadTo.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ["revived", B],
      ["plain", A],
    ]);
  });

  it("only the excluded member available → onlyExcludedEligible, a bell, no turn spent", async () => {
    users = [bde(A), ...[B, C, D].map((id) => bde(id, { isActive: false }))];
    unowned("revived");
    assign.lastCentralPoolOwners.mockResolvedValue(new Map([["revived", A]]));
    const out = await run([t("revived", "reinquiry")]);
    expect(out).toMatchObject({ onlyExcludedEligible: 1, assigned: 0 });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(bells()).toEqual([{ leadId: "revived", candidateName: "Candidate revived", reason: "unavailable" }]);
  });

  it("everyone paused → noOneEligible and NO bell: a deliberate hold the sweep releases", async () => {
    const paused = config({
      members: [
        { userId: A, paused: true, pausedUntil: null },
        { userId: B, paused: true, pausedUntil: "2026-12-22T18:30:00.000Z" },
        { userId: C, paused: true, pausedUntil: null },
        { userId: D, paused: true, pausedUntil: null },
      ],
    });
    const out = await run(many(3), { config: paused });
    expect(out).toMatchObject({ noOneEligible: 3, assigned: 0 });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(assign.assignLeadTo).not.toHaveBeenCalled();
    expect(bells()).toEqual([]);
  });

  it("is still a hold (no bell) when every ACTIVE member is paused and the rest have left", async () => {
    users = [bde(A), bde(B), bde(C, { isActive: false }), bde(D, { leadPulseRole: { active: false, role: "l2" } })];
    const c = config({
      members: [
        { userId: A, paused: true, pausedUntil: null },
        { userId: B, paused: true, pausedUntil: "2026-12-22T18:30:00.000Z" },
        { userId: C, paused: false, pausedUntil: null },
        { userId: D, paused: false, pausedUntil: null },
      ],
    });
    const out = await run(many(2), { config: c });
    expect(out).toMatchObject({ noOneEligible: 2 });
    expect(bells()).toEqual([]);
  });

  it("nobody eligible because every member has left → noOneEligible WITH a bell (even if some are paused)", async () => {
    users = MEMBERS.map((id) => bde(id, { isActive: false }));
    const c = config({ members: [{ userId: A, paused: true, pausedUntil: null }, ...[B, C, D].map((userId) => ({ userId, paused: false, pausedUntil: null }))] });
    const out = await run(many(2), { config: c });
    expect(out).toMatchObject({ noOneEligible: 2 });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(bells()).toEqual([
      { leadId: "new-1", candidateName: "Candidate new-1", reason: "unavailable" },
      { leadId: "new-2", candidateName: "Candidate new-2", reason: "unavailable" },
    ]);
  });

  it("someone assigned the lead meanwhile (owner_changed) → changedMeanwhile, no bell, the next lead still goes out", async () => {
    assign.assignLeadTo.mockRejectedValueOnce(new HttpError(409, "The lead's owner changed", "owner_changed"));
    const out = await run(many(2));
    expect(out).toMatchObject({ changedMeanwhile: 1, assigned: 1, failed: 0 });
    expect(bells()).toEqual([]);
  });

  it("gives back the turn of a pick that wasn't used, so that member gets the next lead", async () => {
    assign.assignLeadTo.mockRejectedValueOnce(new HttpError(409, "The lead's owner changed", "owner_changed"));
    await run(many(2)); // new-1 → A (refused), new-2 → B
    expect(state()).toEqual({ seq: 2, last: { [B]: { seq: 2, at: NOW.toISOString() } } });
    // The refund is its own locked transaction, after the reserve one.
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    expect(tx.$executeRaw.mock.calls[1].slice(1)).toEqual(["sheet-leads-rotation-state"]);
    expect(tx.appSetting.update).toHaveBeenCalledWith({ where: { key: SHEET_LEADS_ROTATION_STATE_KEY }, data: { value: expect.any(String) } });

    assign.assignLeadTo.mockClear();
    unowned("next");
    await run([t("next")]);
    expect(assignees()).toEqual([A]);
  });

  it("a refund puts back the member's previous entry", async () => {
    setState({ seq: 8, last: { [A]: { seq: 5, at: "2026-12-21T09:00:00.000Z" }, [B]: { seq: 6, at: null }, [C]: { seq: 7, at: null }, [D]: { seq: 8, at: null } } });
    assign.assignLeadTo.mockRejectedValueOnce(new Error("db blip"));
    const out = await run(many(1));
    expect(out.failed).toBe(1);
    expect(state()).toEqual({ seq: 9, last: { [A]: { seq: 5, at: "2026-12-21T09:00:00.000Z" }, [B]: { seq: 6, at: null }, [C]: { seq: 7, at: null }, [D]: { seq: 8, at: null } } });
  });

  it("no refund when the member has had a later turn since", async () => {
    assign.assignLeadTo.mockImplementationOnce(async () => {
      // Another batch gives A a lead while ours is failing.
      setState({ seq: 5, last: { [A]: { seq: 5, at: NOW.toISOString() } } });
      throw new Error("db blip");
    });
    await run(many(1));
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(tx.appSetting.update).not.toHaveBeenCalled();
    expect(state().last[A]).toEqual({ seq: 5, at: NOW.toISOString() });
  });

  it("a refund that fails costs a turn, never the run", async () => {
    assign.assignLeadTo.mockRejectedValueOnce(new HttpError(409, "changed", "owner_changed"));
    db.$transaction
      .mockImplementationOnce(async (fn: (t: typeof tx) => unknown) => fn(tx)) // reserve
      .mockRejectedValueOnce(new Error("lock timeout")); // refund
    const out = await run(many(2));
    expect(out).toMatchObject({ changedMeanwhile: 1, assigned: 1, failed: 0 });
  });

  it("a failed reserve → those leads failed, the next chunk still runs, never throws; new leads ring only with bellFailedNew", async () => {
    db.$transaction.mockRejectedValueOnce(new Error("lock timeout"));
    const out = await run(many(12));
    expect(out).toMatchObject({ failed: 10, assigned: 2 });
    expect(assign.assignLeadTo).toHaveBeenCalledTimes(2);
    // Inline (the webhook): the sweep retries new leads, so no bell.
    expect(bells()).toEqual([]);

    vi.clearAllMocks();
    wireStore();
    notify.notifyRotationUnplaced.mockResolvedValue(undefined);
    assign.lastCentralPoolOwners.mockResolvedValue(new Map());
    db.$transaction.mockRejectedValueOnce(new Error("lock timeout"));
    const swept = await run(many(12), { bellFailedNew: true });
    expect(swept).toMatchObject({ failed: 10, assigned: 2 });
    expect(bells()).toHaveLength(10);
    expect(bells()[0]).toEqual({ leadId: "new-1", candidateName: "Candidate new-1", reason: "failed" });
  });

  it("a failed reserve always rings for a re-enquiry", async () => {
    db.$transaction.mockRejectedValueOnce(new Error("lock timeout"));
    const targets = [...many(1), ...many(1, "reinquiry")];
    const out = await run(targets);
    expect(out.failed).toBe(2);
    expect(bells()).toEqual([{ leadId: "reinquiry-1", candidateName: "Candidate reinquiry-1", reason: "failed" }]);
  });

  it("an assignment that fails for another reason → failed, the loop carries on; bell for a re-enquiry, or a new lead with bellFailedNew", async () => {
    const boom = () => assign.assignLeadTo.mockRejectedValueOnce(new Error("db blip"));
    boom();
    const out = await run(many(3));
    expect(out).toMatchObject({ failed: 1, assigned: 2 });
    expect(assignees()).toEqual([A, B, C]);
    expect(bells()).toEqual([]);

    notify.notifyRotationUnplaced.mockClear();
    boom();
    await run(many(1), { bellFailedNew: true });
    expect(bells()).toEqual([{ leadId: "new-1", candidateName: "Candidate new-1", reason: "failed" }]);

    notify.notifyRotationUnplaced.mockClear();
    boom();
    await run(many(1, "reinquiry"));
    expect(bells()).toEqual([{ leadId: "reinquiry-1", candidateName: "Candidate reinquiry-1", reason: "failed" }]);
  });

  it("anything unexpected → every lead not yet counted is failed, never throws (bells as above)", async () => {
    db.lead.findMany.mockRejectedValue(new Error("connection reset"));
    const targets = [...many(1), ...many(1, "reinquiry")];
    const out = await run(targets);
    expect(out).toMatchObject({ failed: 2 });
    expect(bells()).toEqual([{ leadId: "reinquiry-1", candidateName: null, reason: "failed" }]);

    notify.notifyRotationUnplaced.mockClear();
    await run(targets, { bellFailedNew: true });
    expect(bells()).toEqual([
      { leadId: "new-1", candidateName: null, reason: "failed" },
      { leadId: "reinquiry-1", candidateName: null, reason: "failed" },
    ]);
  });

  it("a lead deleted since the batch saw it is simply dropped", async () => {
    unowned("kept");
    const out = await run([t("gone"), t("kept")]);
    expect(out).toMatchObject({ assigned: 1, failed: 0 });
    expect(total(out)).toBe(1);
  });

  it("does nothing when the round-robin was switched off before it ran", async () => {
    const out = await run(many(3), { config: config({ enabled: false }) });
    expect(total(out)).toBe(0);
    expect(db.lead.findMany).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(bells()).toEqual([]);
  });

  it("reserves nothing once the stored round-robin is off — the rest are left as they are, uncounted and unbelled", async () => {
    storeConfig(config({ enabled: false }));
    const out = await run(many(25, "reinquiry"));
    expect(total(out)).toBe(0);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.appSetting.upsert).not.toHaveBeenCalled();
    expect(assign.assignLeadTo).not.toHaveBeenCalled();
    expect(bells()).toEqual([]);
  });

  it("switched off between chunks: the first chunk stands, the rest are left alone", async () => {
    assign.assignLeadTo.mockImplementation(async () => {
      if (assign.assignLeadTo.mock.calls.length === 10) storeConfig(config({ enabled: false }));
      return {};
    });
    const out = await run(many(25));
    expect(out).toMatchObject({ assigned: 10, deferred: 0, failed: 0 });
    expect(total(out)).toBe(10);
    expect(db.$transaction).toHaveBeenCalledTimes(2);
  });

  it("uses the members as stored now: someone removed or paused since the run started gets no more", async () => {
    storeConfig(
      config({
        members: [
          { userId: A, paused: false, pausedUntil: null },
          { userId: B, paused: true, pausedUntil: null },
          { userId: D, paused: false, pausedUntil: null },
        ],
      }),
    );
    await run(many(4));
    expect(assignees()).toEqual([A, D, A, D]);
  });

  it("uses the stored order for ties, and doesn't pick someone added since the run started", async () => {
    users = [...MEMBERS, "bde-new"].map((id) => bde(id));
    storeConfig(config({ members: ["bde-new", D, C, B, A].map((userId) => ({ userId, paused: false, pausedUntil: null })) }));
    await run(many(5));
    expect(assignees()).toEqual([D, C, B, A, D]);
  });

  it("reads the stored config when none is passed", async () => {
    storeConfig(config({ members: [{ userId: C, paused: false, pausedUntil: null }] }));
    await run(many(1), { config: undefined });
    expect(getSetting).toHaveBeenCalledWith(SHEET_LEADS_ROTATION_KEY);
    expect(assignees()).toEqual([C]);
  });

  it("returns at once for an empty batch", async () => {
    const out = await run([]);
    expect(total(out)).toBe(0);
    expect(db.lead.findMany).not.toHaveBeenCalled();
  });
});

// ── DB: the recovery sweep ──────────────────────────────────────────────────

describe("runRotationSweep", () => {
  const COVERED = "GF | EXP GCC NEW MAY 2026";
  const RULED_LEAD_TAB = "gf | nursing | study abroad"; // the rule is spelled "GF | Nursing  | Study Abroad"
  const EXCLUDED_LEAD_TAB = "OET Batch"; // left out as "oet  batch"
  const WEBSITE_RULED = "Sheet1"; // a rule for the website sheet doesn't touch a Meta tab of the same name

  const sweepConfig = (over: Partial<RotationConfig> = {}) => config({ excludedTabs: ["oet  batch"], ...over });

  beforeEach(() => {
    storeConfig(sweepConfig());
    getSheetRoutesOrNull.mockResolvedValue([
      { source: "meta", campaign: "GF | Nursing  | Study Abroad", assigneeUserId: "bde-sa", serviceId: null },
      { source: "website", campaign: WEBSITE_RULED, assigneeUserId: "bde-web", serviceId: null },
    ]);
    resolveDefaultStatus.mockResolvedValue({ id: "status-new" });
    db.user.findMany.mockImplementation(async (args: { where: { id: { in: string[] } } }) => args.where.id.in.map((id) => bde(id)));
    assign.lastCentralPoolOwners.mockResolvedValue(new Map());
    assign.assignLeadTo.mockResolvedValue({});
    notify.notifyRotationUnplaced.mockResolvedValue(undefined);
    db.lead.findMany.mockImplementation(async (args: FindManyArgs) => {
      if (args.distinct) return [COVERED, RULED_LEAD_TAB, EXCLUDED_LEAD_TAB, WEBSITE_RULED, null].map((campaign) => ({ campaign }));
      if (args.take) {
        return [
          { id: "s1", createdAt: new Date(NOW.getTime() - 10 * 60 * 1000) },
          { id: "s2", createdAt: new Date(NOW.getTime() - 5 * 60 * 1000) },
        ];
      }
      return (args.where?.id?.in ?? []).map((id) => ({ id, candidateName: `Candidate ${id}`, assignedToId: null, assignedTo: null, service: null }));
    });
  });

  it.each([
    ["off", () => storeConfig(sweepConfig({ enabled: false }))],
    ["no_members", () => storeConfig(sweepConfig({ members: [] }))],
    ["routes_unreadable", () => getSheetRoutesOrNull.mockResolvedValue(null)],
    ["no_default_status", () => resolveDefaultStatus.mockResolvedValue(null)],
  ] as const)("sits the run out: %s", async (reason, arrange) => {
    arrange();
    expect(await runRotationSweep(NOW)).toEqual({ ran: false, reason, candidates: 0 });
    expect(db.lead.findMany).not.toHaveBeenCalled();
    expect(assign.assignLeadTo).not.toHaveBeenCalled();
  });

  it("never throws: an unreadable setting is reason 'error'", async () => {
    getSetting.mockRejectedValue(new Error("db down"));
    expect(await runRotationSweep(NOW)).toEqual({ ran: false, reason: "error", candidates: 0 });
  });

  it("looks only at untouched, unowned Meta sheet leads in the default stage, inside the floor and past the grace period", async () => {
    await runRotationSweep(NOW);
    const where = db.lead.findMany.mock.calls[0][0].where;
    expect(where).toEqual({
      assignedToId: null,
      statusId: "status-new",
      source: { code: "meta" },
      createdAt: { gte: new Date(NOW.getTime() - 24 * HOUR) },
      importBatch: { fileName: { startsWith: "Meta: " }, createdAt: { lt: new Date(NOW.getTime() - 2 * 60 * 1000) } },
      activities: { none: { type: { in: ["ASSIGNED", "REASSIGNED", "UNASSIGNED"] } } },
      OR: [{ serviceId: null }, { service: { isStudyAbroad: false } }],
    });
    expect(db.lead.findMany.mock.calls[0][0]).toMatchObject({ distinct: ["campaign"] });
  });

  it("uses when it was switched on as the floor when that is later than 24 h ago", async () => {
    const on = new Date(NOW.getTime() - 3 * HOUR);
    storeConfig(sweepConfig({ enabledAt: on.toISOString() }));
    await runRotationSweep(NOW);
    expect(db.lead.findMany.mock.calls[0][0].where.createdAt).toEqual({ gte: on });
  });

  it("fetches only tabs the round-robin covers — not a ruled or left-out tab, however spelled — oldest first, 50 at most", async () => {
    await runRotationSweep(NOW);
    const fetch = db.lead.findMany.mock.calls[1][0];
    expect(fetch.where.campaign).toEqual({ in: [COVERED, WEBSITE_RULED] });
    expect(fetch.where.statusId).toBe("status-new");
    expect(fetch).toMatchObject({ orderBy: { createdAt: "asc" }, take: 50, select: { id: true, createdAt: true } });
  });

  it("hands the candidates out through applyRotation as new leads", async () => {
    const res = await runRotationSweep(NOW);
    expect(res).toMatchObject({ ran: true, candidates: 2, outcome: expect.objectContaining({ assigned: 2 }) });
    expect(assign.assignLeadTo.mock.calls.map((c) => [c[0], c[1], c[3].via])).toEqual([
      ["s1", A, "Meta round-robin"],
      ["s2", B, "Meta round-robin"],
    ]);
  });

  it("rings the bell when it can't place a new lead — nothing retries it after the sweep", async () => {
    assign.assignLeadTo.mockRejectedValueOnce(new Error("db blip"));
    const res = await runRotationSweep(NOW);
    expect(res.outcome).toMatchObject({ failed: 1, assigned: 1 });
    expect(notify.notifyRotationUnplaced).toHaveBeenCalledWith([{ leadId: "s1", candidateName: "Candidate s1", reason: "failed" }]);
  });

  it("skips an Enrolled candidate's lead", async () => {
    const base = db.lead.findMany.getMockImplementation()!;
    db.lead.findMany.mockImplementation(async (args: FindManyArgs) => {
      const rows = await base(args);
      return args.where?.id ? rows.map((r: { id: string }) => (r.id === "s1" ? { ...r, status: { kind: "won" } } : r)) : rows;
    });
    const res = await runRotationSweep(NOW);
    expect(res.outcome).toMatchObject({ skippedWon: 1, assigned: 1 });
  });

  it("places nothing while an all-tabs Meta rule takes every tab", async () => {
    getSheetRoutesOrNull.mockResolvedValue([{ source: "meta", campaign: "", assigneeUserId: "bde-all", serviceId: null }]);
    expect(await runRotationSweep(NOW)).toEqual({ ran: true, candidates: 0 });
    expect(assign.assignLeadTo).not.toHaveBeenCalled();
  });

  it("stops after the tab lookup when no tab is covered", async () => {
    db.lead.findMany.mockImplementation(async (args: FindManyArgs) => (args.distinct ? [{ campaign: RULED_LEAD_TAB }, { campaign: null }] : []));
    expect(await runRotationSweep(NOW)).toEqual({ ran: true, candidates: 0 });
    expect(db.lead.findMany).toHaveBeenCalledTimes(1);
  });
});

// ── the "couldn't place" bell ───────────────────────────────────────────────

describe("notifyRotationUnplaced", () => {
  const real = async () => (await vi.importActual<typeof import("@/lib/crm-notify")>("@/lib/crm-notify")).notifyRotationUnplaced;

  beforeEach(() => {
    db.user.findMany.mockResolvedValue([{ id: "admin-1" }, { id: "admin-2" }]);
    db.crmNotification.findMany.mockResolvedValue([]);
    db.crmNotification.createMany.mockResolvedValue({ count: 0 });
  });

  it("writes one row per Marketing Admin per lead, with the reason's wording", async () => {
    const notifyRotation = await real();
    await notifyRotation([
      { leadId: "L1", candidateName: " Test Candidate ", reason: "unavailable" },
      { leadId: "L2", candidateName: null, reason: "failed" },
      { leadId: "L1", candidateName: "Test Candidate", reason: "failed" }, // listed twice: once
    ]);
    expect(db.crmNotification.findMany).toHaveBeenCalledWith({
      where: { kind: "rotation_unplaced", leadId: { in: ["L1", "L2"] } },
      select: { leadId: true },
    });
    const rows = db.crmNotification.createMany.mock.calls[0][0].data;
    expect(rows).toHaveLength(4);
    expect(rows).toEqual(
      expect.arrayContaining([
        {
          userId: "admin-1",
          kind: "rotation_unplaced",
          title: "Round-robin couldn't assign a Meta lead",
          body: "Test Candidate — nobody in the round-robin is available. Assign a consultant.",
          linkUrl: "/crm/leads/L1",
          leadId: "L1",
        },
        expect.objectContaining({ userId: "admin-2", leadId: "L1" }),
        expect.objectContaining({
          userId: "admin-1",
          leadId: "L2",
          body: "A lead — the round-robin couldn't assign this lead. Assign a consultant.",
        }),
        expect.objectContaining({ userId: "admin-2", leadId: "L2" }),
      ]),
    );
  });

  it("skips a lead it has already rung the bell for — once per lead, ever", async () => {
    db.crmNotification.findMany.mockResolvedValue([{ leadId: "L1" }]);
    const notifyRotation = await real();
    await notifyRotation([
      { leadId: "L1", candidateName: "One", reason: "unavailable" },
      { leadId: "L2", candidateName: "Two", reason: "unavailable" },
    ]);
    const rows = db.crmNotification.createMany.mock.calls[0][0].data as { leadId: string }[];
    expect(rows.map((r) => r.leadId)).toEqual(["L2", "L2"]);
  });

  it("writes nothing when every lead was already belled, or there is nobody to tell", async () => {
    const notifyRotation = await real();
    db.crmNotification.findMany.mockResolvedValue([{ leadId: "L1" }]);
    await notifyRotation([{ leadId: "L1", candidateName: "One", reason: "failed" }]);
    db.crmNotification.findMany.mockResolvedValue([]);
    db.user.findMany.mockResolvedValue([]);
    await notifyRotation([{ leadId: "L2", candidateName: "Two", reason: "failed" }]);
    expect(db.crmNotification.createMany).not.toHaveBeenCalled();
  });

  it("does no DB work for an empty list", async () => {
    await (await real())([]);
    expect(db.user.findMany).not.toHaveBeenCalled();
    expect(db.crmNotification.findMany).not.toHaveBeenCalled();
  });

  it("never throws", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const notifyRotation = await real();
      db.crmNotification.createMany.mockRejectedValue(new Error("db down"));
      await expect(notifyRotation([{ leadId: "L1", candidateName: "One", reason: "failed" }])).resolves.toBeUndefined();
      db.user.findMany.mockRejectedValue(new Error("db down"));
      await expect(notifyRotation([{ leadId: "L2", candidateName: "Two", reason: "failed" }])).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});

// ── counts for the settings card ────────────────────────────────────────────

describe("countRotationAssignments / rotationWeekStart", () => {
  it("counts each consultant's round-robin leads today and over the last 7 India days", () => {
    const row = (toUserId: unknown, iso: string) => ({ metadata: { toUserId, rotation: "meta" }, occurredAt: new Date(iso) });
    const counts = countRotationAssignments(
      [
        row(A, "2026-12-21T19:00:00.000Z"), // 00:30 on 22 Dec IST → today
        row(A, "2026-12-21T18:00:00.000Z"), // 23:30 on 21 Dec IST → this week
        row(B, "2026-12-15T18:30:00.000Z"), // 00:00 on 16 Dec IST → first day of the week
        row(B, "2026-12-15T18:29:00.000Z"), // 23:59 on 15 Dec IST → too early
        row(C, "2026-12-22T18:30:00.000Z"), // 00:00 on 23 Dec IST → tomorrow, not counted
        row(42, "2026-12-22T05:00:00.000Z"),
        { metadata: null, occurredAt: new Date("2026-12-22T05:00:00.000Z") },
      ],
      NOW,
    );
    expect(Object.fromEntries(counts)).toEqual({ [A]: { today: 1, week: 2 }, [B]: { today: 0, week: 1 } });
    expect(rotationWeekStart(NOW).toISOString()).toBe("2026-12-15T18:30:00.000Z");
  });
});

