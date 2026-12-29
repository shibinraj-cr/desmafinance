import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { unauthorized, forbidden, badRequest, conflict } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { prisma } from "@/lib/prisma";
import { getAssignableBdes, resolveDefaultStatus } from "@/lib/crm-leads";
import { campaignKey, findSheetRoute, getSheetRoutes, isActiveBde, isAllTabsRoute } from "@/lib/crm-sheet-routes";
import {
  countRotationAssignments,
  eligibleMembers,
  getSheetRotation,
  getSheetRotationState,
  isTabExcluded,
  pauseStatusOf,
  planRotation,
  rotationWeekStart,
  updateRotationConfig,
  withPause,
  withResume,
  withSavedSettings,
  MAX_ROTATION_EXCLUDED_TABS,
  MAX_ROTATION_MEMBERS,
  META_ROTATION_SOURCE,
  ROTATION_MAX_AGE_MS,
  ROTATION_SOURCES,
  type RotationBdeOption,
  type RotationStatus,
} from "@/lib/crm-sheet-rotation";

export const dynamic = "force-dynamic";

// The Meta round-robin's own endpoint, kept apart from /api/crm/integrations
// because its audience is wider: pausing and resuming a consultant is a
// day-to-day call for whoever hands out leads (canAssign), while who is IN the
// round-robin, whether it is on and which tabs it leaves out stay with the CRM
// admin (canManageSettings), like the rest of Lead capture.

const SOURCE = META_ROTATION_SOURCE;

/** Who can be added to the round-robin: an active L1/L2 on the roster (getAssignableBdes) who can still sign in. */
async function addableBdes(): Promise<RotationBdeOption[]> {
  const bdes = await getAssignableBdes();
  if (bdes.length === 0) return [];
  const active = new Set(
    (await prisma.user.findMany({ where: { id: { in: bdes.map((b) => b.userId) }, isActive: true }, select: { id: true } })).map(
      (u) => u.id,
    ),
  );
  return bdes.filter((b) => active.has(b.userId)).map((b) => ({ userId: b.userId, displayName: b.displayName, role: b.role }));
}

/** Everything the settings card and the Leads page strip show. */
async function rotationStatus(canManage: boolean, now: Date): Promise<RotationStatus> {
  const meta = ROTATION_SOURCES[SOURCE];
  const prefix = `${meta.label}: `;
  const [config, state, routes, batches, defStatus] = await Promise.all([
    getSheetRotation(SOURCE),
    getSheetRotationState(SOURCE),
    getSheetRoutes(),
    // The tab names the Meta sheet has sent, newest first — the same source as
    // the "Auto-assign by tab" editor's list (routesSummary in /api/crm/integrations).
    // groupBy, not findMany+distinct: Prisma does `distinct` in memory, so that
    // would pull every batch the sheet ever sent on each Leads-page load.
    prisma.leadImportBatch.groupBy({
      by: ["fileName"],
      where: { fileName: { startsWith: prefix } },
      _max: { createdAt: true },
      orderBy: { _max: { createdAt: "desc" } },
      take: 300,
    }),
    resolveDefaultStatus(),
  ]);

  const memberIds = config.members.map((m) => m.userId);
  const [users, assignments, waiting] = await Promise.all([
    memberIds.length
      ? prisma.user.findMany({
          where: { id: { in: memberIds } },
          select: { id: true, username: true, isActive: true, leadPulseRole: { select: { active: true, role: true, displayName: true } } },
        })
      : Promise.resolve([]),
    // System assignments only (actorId null) — that keeps the scan on the
    // [actorId, occurredAt] index — carrying the round-robin's mark.
    prisma.leadActivity.findMany({
      where: {
        actorId: null,
        occurredAt: { gte: rotationWeekStart(now) },
        type: { in: ["ASSIGNED", "REASSIGNED"] },
        metadata: { path: ["rotation"], equals: SOURCE },
      },
      select: { metadata: true, occurredAt: true },
    }),
    prisma.lead.findMany({
      where: {
        assignedToId: null,
        source: { code: meta.sourceCode },
        importBatch: { fileName: { startsWith: prefix } },
        createdAt: { gte: new Date(now.getTime() - ROTATION_MAX_AGE_MS) },
        ...(defStatus ? { statusId: defStatus.id } : {}),
      },
      select: { campaign: true },
      take: 1000,
    }),
  ]);

  const covers = (tab: string) => !findSheetRoute(routes, SOURCE, tab) && !isTabExcluded(config, tab);
  const tabs: string[] = [];
  const seenTabs = new Set<string>();
  for (const b of batches) {
    const tab = (b.fileName ?? "").slice(prefix.length);
    const key = campaignKey(tab);
    if (!key || seenTabs.has(key)) continue;
    seenTabs.add(key);
    tabs.push(tab);
  }

  // An "All tabs" Meta rule beats the round-robin on every tab without its own rule.
  const allTabs = routes.find((r) => r.source === SOURCE && isAllTabsRoute(r)) ?? null;
  const allTabsUser = allTabs
    ? await prisma.user.findUnique({
        where: { id: allTabs.assigneeUserId },
        select: { username: true, leadPulseRole: { select: { displayName: true } } },
      })
    : null;

  const userById = new Map(users.map((u) => [u.id, u]));
  const eligible = eligibleMembers(config, users, now);
  // A dry run of the next pick, from the real state and who is available now.
  const next = planRotation({ members: memberIds, eligible, state, leads: [{ leadId: "next", exclude: null }], now }).picks[0];
  const counts = countRotationAssignments(assignments, now);

  return {
    source: SOURCE,
    enabled: config.enabled,
    enabledAt: config.enabledAt,
    updatedAt: config.settingsUpdatedAt,
    canManage,
    members: config.members.map((m) => {
      const u = userById.get(m.userId) ?? null;
      const pause = pauseStatusOf(m, now);
      const last = Object.prototype.hasOwnProperty.call(state.last, m.userId) ? state.last[m.userId] : null;
      return {
        userId: m.userId,
        displayName: u?.leadPulseRole?.displayName ?? u?.username ?? "Unknown user",
        role: u?.leadPulseRole?.role ?? "",
        status: isActiveBde(u) ? pause : "not_active_bde",
        pausedUntil: pause === "paused_today" ? m.pausedUntil : null,
        // Only meaningful while it's on — an Off round-robin has nobody "next".
        nextUp: config.enabled && !!next?.userId && next.userId === m.userId,
        lastAt: last?.at ?? null,
        today: counts.get(m.userId)?.today ?? 0,
        week: counts.get(m.userId)?.week ?? 0,
      };
    }),
    excludedTabs: config.excludedTabs,
    ruledTabs: routes.filter((r) => r.source === SOURCE && !isAllTabsRoute(r)).map((r) => r.campaign),
    allTabsRule: allTabs
      ? { assigneeName: allTabsUser?.leadPulseRole?.displayName ?? allTabsUser?.username ?? "a consultant who is no longer active" }
      : null,
    uncoveredTabs: tabs.filter(covers),
    waitingUnassigned: waiting.filter((l) => !!l.campaign && covers(l.campaign)).length,
    lastRun: null,
    ...(canManage ? { options: { bdes: await addableBdes(), tabs } } : {}),
  };
}

// GET /api/crm/rotation — the round-robin's status (anyone who can assign leads).
export const GET = withApiHandler(async () => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!access.canAssign) throw forbidden();
  return NextResponse.json(await rotationStatus(access.canManageSettings, new Date()));
});

const UserId = z.string().trim().min(1).max(64);

const PostSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("pause"), userId: UserId, mode: z.enum(["today", "until_resumed"]) }),
  z.object({ action: z.literal("resume"), userId: UserId }),
  z.object({
    action: z.literal("save"),
    enabled: z.boolean(),
    /** In order — the order breaks ties, so it is also who goes first. */
    members: z.array(UserId).max(MAX_ROTATION_MEMBERS),
    excludedTabs: z.array(z.string().trim().min(1).max(200)).max(MAX_ROTATION_EXCLUDED_TABS),
    /** The `updatedAt` the editor loaded; a different stored one means someone else saved since. */
    expectedUpdatedAt: z.string().max(64).nullable().optional(),
  }),
]);

/** Same moment, whatever the ISO spelling; two nulls (never saved) match. */
function sameInstant(a: string | null | undefined, b: string | null): boolean {
  const ta = a ? Date.parse(a) : NaN;
  const tb = b ? Date.parse(b) : NaN;
  if (Number.isNaN(ta) && Number.isNaN(tb)) return !a && !b;
  return ta === tb;
}

const staleConfig = () => conflict("Someone else changed the round-robin — reload", "stale_config");

// POST /api/crm/rotation — pause / resume a member (canAssign), or save the
// members, on/off and tabs left out (canManageSettings). Returns the new status.
export const POST = withApiHandler(async (req: Request) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!access.canAssign) throw forbidden();

  const body = PostSchema.parse(await req.json().catch(() => null));
  const now = new Date();

  if (body.action === "pause" || body.action === "resume") {
    await updateRotationConfig(
      SOURCE,
      (current) => {
        if (!current.members.some((m) => m.userId === body.userId)) {
          throw badRequest("That consultant isn't in the round-robin", "not_a_member");
        }
        return body.action === "pause" ? withPause(current, body.userId, body.mode, now) : withResume(current, body.userId, now);
      },
      userId,
    );
    return NextResponse.json(await rotationStatus(access.canManageSettings, now));
  }

  if (!access.canManageSettings) throw forbidden();
  if (new Set(body.members).size !== body.members.length) {
    throw badRequest("A consultant is listed twice — keep one", "duplicate_member");
  }
  if (body.enabled && body.members.length === 0) {
    throw badRequest("Add at least one consultant before switching the round-robin on", "empty_rotation");
  }

  // Checked once here, before the slower assignee lookup, and again under the
  // lock — the one that counts.
  const before = await getSheetRotation(SOURCE);
  if (!sameInstant(body.expectedUpdatedAt, before.settingsUpdatedAt)) throw staleConfig();

  // Only people being ADDED are checked. Someone already in who has since left
  // or come off the roster stays listed (shown "Not an active BDE — skipped")
  // until an admin removes them, rather than blocking every other change.
  const existing = new Set(before.members.map((m) => m.userId));
  const added = body.members.filter((id) => !existing.has(id));
  if (added.length) {
    const ok = new Set((await addableBdes()).map((b) => b.userId));
    if (added.some((id) => !ok.has(id))) {
      throw badRequest("Only an active L1/L2 consultant on the Team Roster can be added", "invalid_assignee");
    }
  }

  await updateRotationConfig(
    SOURCE,
    (current) => {
      if (!sameInstant(body.expectedUpdatedAt, current.settingsUpdatedAt)) throw staleConfig();
      return withSavedSettings(current, body, now);
    },
    userId,
  );
  return NextResponse.json(await rotationStatus(access.canManageSettings, now));
});
