import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { withApiHandler } from "@/lib/api";
import { unauthorized, forbidden } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { normalizeInboxFilter } from "@/lib/wa/inbox";
import { canUseDmInbox, DM_UNOWNED_WHERE, dmSharedLeadIds, dmVisibilityWhere } from "@/lib/ig/access";
import { buildDmInboxWhere, dmInboxRowSelect, dmOwnerWhere, serializeDmInboxRow } from "@/lib/ig/inbox";
import { refreshStaleDmThreads } from "@/lib/ig/thread-state";
import type { DmChannel } from "@/lib/ig/webhook";
import { logger } from "@/lib/logger";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 500;

/**
 * GET /api/crm/dm/conversations — the Instagram and Messenger chats in the
 * inbox. `channel` narrows the list; the counts always cover both, so each
 * channel's tab can say what is waiting behind it.
 */
export const GET = withApiHandler(async (req: Request) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!canUseDmInbox(access, perms)) throw forbidden();

  const sp = new URL(req.url).searchParams;
  const filter = normalizeInboxFilter(sp.get("filter"), { isBde: access.isBde });
  const raw = sp.get("channel");
  const channel: DmChannel | null = raw === "instagram" || raw === "messenger" ? raw : null;
  const owner = sp.getAll("owner");
  const requested = Math.floor(Number(sp.get("limit")));
  const take = requested > 0 ? Math.min(requested, MAX_PAGE_SIZE) : PAGE_SIZE;
  const [visibility, mine, ownerShared] = await Promise.all([
    dmVisibilityWhere(access, userId),
    filter === "mine" ? dmSharedLeadIds([userId]) : [],
    dmSharedLeadIds(owner.filter((o) => o !== "unassigned")),
  ]);

  await refreshStaleDmThreads().catch((e) =>
    logger.warn("dm_stale_refresh_failed", { message: e instanceof Error ? e.message : String(e) }),
  );

  const rows = await prisma.igContact.findMany({
    where: buildDmInboxWhere(filter, { userId, visibility, owner, shared: { mine, owner: ownerShared } }, { channel, search: sp.get("q") }),
    orderBy: [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
    take: take + 1,
    select: dmInboxRowSelect,
  });

  // The same scope as the list, minus the chosen filter: a badge must not
  // promise a chat that clicking through cannot show.
  const ownerScope = dmOwnerWhere(owner, ownerShared);
  const open: Prisma.IgContactWhereInput[] = [{ status: { not: "closed" } }, visibility, ...(ownerScope ? [ownerScope] : [])];
  const countBy = async (extra: Prisma.IgContactWhereInput) => {
    const groups = await prisma.igContact.groupBy({ by: ["channel"], where: { AND: [...open, extra] }, _count: { _all: true } });
    const of = (c: DmChannel) => groups.find((g) => g.channel === c)?._count._all ?? 0;
    return { instagram: of("instagram"), messenger: of("messenger") };
  };
  const [needsReply, autoReplied, unread, unassigned] = await Promise.all([
    countBy({ awaitingReply: true }),
    countBy({ autoReplied: true }),
    countBy({ unreadCount: { gt: 0 } }),
    countBy(DM_UNOWNED_WHERE),
  ]);
  const countsFor = (c: DmChannel) => ({
    needsReply: needsReply[c],
    autoReplied: autoReplied[c],
    unread: unread[c],
    unassigned: unassigned[c],
  });

  return NextResponse.json({
    conversations: rows.slice(0, take).map(serializeDmInboxRow),
    hasMore: rows.length > take,
    counts: { instagram: countsFor("instagram"), messenger: countsFor("messenger") },
  });
});
