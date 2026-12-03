import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { withApiHandler } from "@/lib/api";
import { unauthorized, forbidden } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { buildInboxWhere, inboxOwnerWhere, inboxStageWhere, normalizeInboxFilter, serializeInboxRow } from "@/lib/wa/inbox";
import { conversationVisibilityWhere } from "@/lib/wa/access";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

/**
 * GET /api/crm/wa/conversations — the inbox list.
 *
 * Ordered by `lastMessageAt` desc, which is the only order an inbox can have:
 * the thread that moved most recently is the one a consultant is looking for.
 * Threads that have never carried a message sort last rather than first, since
 * a null would otherwise float an empty conversation above live ones.
 *
 * Viewing is open to every CRM user, matching the leads list — the CRM has never
 * scoped viewing by assignee. What a BDE gets instead is a personal DEFAULT
 * filter, applied in normalizeInboxFilter/buildInboxWhere.
 */
export const GET = withApiHandler(async (req: Request) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();

  const access = await getCrmAccess(userId, perms);
  if (!access.canViewLeads) throw forbidden();

  const sp = new URL(req.url).searchParams;
  const filter = normalizeInboxFilter(sp.get("filter"), { isBde: access.isBde });
  const search = sp.get("q");
  // Oversight-only consultant filter (admin / supervisor / CRM team lead — see
  // canViewAllConversations). Harmless to read for anyone else too: a
  // consultant's `visibility` already hard-scopes them to their own threads, so
  // this can only narrow further, never widen.
  const owner = sp.getAll("owner");
  // Broadcast-reply narrowing: "__any__" = any campaign, else one campaign name.
  const campaign = sp.get("campaign");
  // Lead-stage narrowing (CrmLeadStatus ids and/or "no_lead"). Open to every
  // CRM user — it only narrows within what `visibility` already allows.
  const stage = sp.getAll("stage");
  // Floored and floored-at-1: Prisma requires an Int, and a negative `take`
  // means "page backwards", which the hasMore/slice arithmetic below cannot
  // express — an unvalidated `?limit=-5` would silently return the wrong page.
  const requested = Math.floor(Number(sp.get("limit")));
  const take = Number.isFinite(requested) && requested > 0 ? Math.min(requested, MAX_PAGE_SIZE) : PAGE_SIZE;
  const cursor = sp.get("cursor");

  const visibility = conversationVisibilityWhere(access, userId);
  const where = buildInboxWhere(filter, { userId, isBde: access.isBde, visibility, owner, campaign, stage }, search);

  const rows = await prisma.waConversation.findMany({
    where,
    orderBy: [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
    take: take + 1, // one extra row is how we know there is a next page
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    select: {
      id: true,
      phoneE164: true,
      status: true,
      unreadCount: true,
      lastMessageAt: true,
      lastInboundAt: true,
      sessionExpiresAt: true,
      awaitingReply: true,
      autoReplied: true,
      lead: {
        select: { id: true, candidateName: true, status: { select: { label: true, color: true } } },
      },
      assignedTo: { select: { id: true, username: true, leadPulseRole: { select: { displayName: true } } } },
      sourceCampaign: true,
      // Newest message only — the list shows a one-line preview, not a thread.
      messages: {
        orderBy: { occurredAt: "desc" },
        take: 1,
        select: { body: true, type: true, unsupportedType: true, direction: true },
      },
    },
  });

  const hasMore = rows.length > take;
  const page = hasMore ? rows.slice(0, take) : rows;

  // Counts for the filter chips. Deliberately independent of the CURRENT filter —
  // the point of a badge is to say what is waiting in the tab you are not looking
  // at — but they must exclude closed threads exactly as the lists do, or a badge
  // will promise work that clicking through cannot show.
  // Counts obey the same visibility scope as the list — a badge promising work
  // that clicking through cannot show is worse than no badge. They also obey
  // the owner filter, so picking a consultant re-scopes the badges to their
  // threads rather than leaving them showing the whole desk's numbers.
  // Same for the stage filter.
  const ownerScope = inboxOwnerWhere(owner);
  // The campaign lens, as a where-clause — folded into BOTH the list (via
  // buildInboxWhere) and the badge counts below, so a badge never promises work
  // the campaign-narrowed list cannot show (the same reason ownerScope is folded
  // in).
  const campaignScope: Prisma.WaConversationWhereInput | null =
    campaign === "__any__" ? { sourceCampaign: { not: null } } : campaign ? { sourceCampaign: campaign } : null;
  const stageScope = inboxStageWhere(stage);
  // AND, not object spread: visibility, owner and stage can each be an `OR`, and
  // spreading two of them would silently drop one.
  const open: Prisma.WaConversationWhereInput = {
    AND: [{ status: { not: "closed" } }, visibility, ownerScope, campaignScope, stageScope].filter(
      (w): w is Prisma.WaConversationWhereInput => !!w && Object.keys(w).length > 0,
    ),
  };
  const [needsReply, autoReplied, unread, unassigned] = await Promise.all([
    prisma.waConversation.count({ where: { ...open, awaitingReply: true } }),
    prisma.waConversation.count({ where: { ...open, autoReplied: true } }),
    prisma.waConversation.count({ where: { ...open, unreadCount: { gt: 0 } } }),
    prisma.waConversation.count({ where: { ...open, assignedToId: null } }),
  ]);

  // Distinct campaigns with at least one reply, for the filter dropdown. Scoped
  // to what this user may see, so the options never promise threads the list
  // then hides.
  const campaignGroups = await prisma.waConversation.groupBy({
    by: ["sourceCampaign"],
    // Match the working lists: exclude closed threads, so the dropdown never
    // offers a campaign whose only visible replies have been closed (picking it
    // would then show nothing).
    where: { sourceCampaign: { not: null }, status: { not: "closed" }, ...(visibility ?? {}) },
  });
  const campaigns = campaignGroups
    .map((g) => g.sourceCampaign)
    .filter((c): c is string => !!c)
    .sort((a, b) => a.localeCompare(b));

  return NextResponse.json({
    conversations: page.map(serializeInboxRow),
    nextCursor: hasMore ? page[page.length - 1]?.id ?? null : null,
    counts: { needsReply, autoReplied, unread, unassigned },
    campaigns,
    filter,
  });
});
