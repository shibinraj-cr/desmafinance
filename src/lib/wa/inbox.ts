/**
 * The conversation list behind /crm/inbox.
 *
 * The filter rules live here as a pure function for the same reason
 * buildLeadWhere does: "which conversations is this consultant shown" is a rule
 * worth testing directly, not something to infer from a rendered page.
 *
 * Visibility mirrors the leads list exactly. Every CRM user may SEE every
 * conversation — the CRM has never scoped viewing by assignee — but a BDE
 * defaults to their own, because an inbox that opens on 4,000 threads belonging
 * to other people is not an inbox. Mutating (send, assign, close) is stricter
 * and gated per-conversation by canEditLead at the route.
 */
import type { Prisma } from "@prisma/client";
import { listParam, oneOf } from "../filter-params";
import { waMessageText } from "./message-label";
import { isSessionOpen } from "./mirror";

/** Which slice of the inbox to show. */
export const WA_INBOX_FILTERS = ["mine", "unassigned", "unread", "needs_reply", "auto_replied", "needs_l2", "all", "closed"] as const;
export type WaInboxFilter = (typeof WA_INBOX_FILTERS)[number];

/**
 * Resolve the landing filter.
 *
 * Takes the scope, because the default is role-dependent: a BDE opens on their
 * own threads, while an admin or supervisor opening on "mine" would see an empty
 * inbox — they own no conversations. Same shape as resolveAssigneeFilter on the
 * leads list, where an explicit choice always wins over the role default.
 */
export function normalizeInboxFilter(raw: string | null | undefined, scope?: { isBde: boolean }): WaInboxFilter {
  const v = (raw ?? "").trim();
  if ((WA_INBOX_FILTERS as readonly string[]).includes(v)) return v as WaInboxFilter;
  return scope?.isBde ? "mine" : "needs_reply";
}

export type InboxScope = {
  userId: string;
  /** A BDE defaults to their own threads; everyone else defaults to all. */
  isBde: boolean;
  /**
   * Hard visibility restriction from conversationVisibilityWhere — empty for
   * oversight roles, own-threads-only for a consultant. Applied to EVERY filter,
   * so "all" means "all I am allowed to see" rather than the whole desk.
   */
  visibility?: Prisma.WaConversationWhereInput;
  /**
   * Oversight-only narrowing to one consultant's threads — a userId, or the
   * `"unassigned"` sentinel. Independent of `filter` (e.g. "needs_reply" +
   * owner lets admin/Suhaina check what one BDE still owes a reply on) so it
   * ANDs on top rather than replacing the chip.
   */
  owner?: string | string[] | null;
  /**
   * Broadcast-reply narrowing: `"__any__"` for every thread that replied to any
   * campaign, or a specific campaign name. Independent of `filter`/`owner`, so it
   * ANDs on top. Empty/undefined = no campaign narrowing.
   */
  campaign?: string | null;
};

/**
 * "Need to Assign to L2": a lead the WhatsApp auto-ask handled whose basics are
 * in and who still has no L2 counsellor. The L1 who owns new WhatsApp numbers
 * (see wa/new-lead-owner) works this list, handing each lead on; it leaves the
 * list the moment an active L2 (roster and login both on) owns it.
 *
 * Basics in = the auto-ask stamped `basicsAt` (her name, qualification and
 * experience read from the chat, live mode), or a person has put all three on
 * the lead — so a thread the L1 took over by hand still arrives. A name still
 * equal to the number (how the mirror names a new lead) is no name. Lost and
 * won stages are left out: a Not Eligible lead needs no counsellor.
 *
 * Exported so the chip count and the list use one rule.
 */
export const NEEDS_L2_WHERE: Prisma.WaConversationWhereInput = {
  lead: {
    is: {
      detailsChase: { isNot: null },
      status: { kind: "active" },
      NOT: { assignedTo: { is: { isActive: true, leadPulseRole: { is: { role: "l2", active: true } } } } },
      OR: [
        { detailsChase: { is: { basicsAt: { not: null } } } },
        {
          qualificationId: { not: null },
          OR: [{ experienceYears: { not: null } }, { experienceText: { not: null } }],
          NOT: { candidateName: { startsWith: "+" } },
        },
      ],
    },
  },
};

/** The `status` constraint a filter implies — exported so the chip counts agree with the list. */
export function inboxStatusWhere(filter: WaInboxFilter): Prisma.WaConversationWhereInput {
  return filter === "closed" ? { status: "closed" } : { status: { not: "closed" } };
}

/**
 * The consultant ("owner") narrowing, shared by the conversation list and the
 * unread/needs-reply badge counts so a badge can never promise threads the list
 * won't show. Several owners union; "unassigned" is a sentinel that ORs in the
 * no-owner pile alongside any explicitly picked consultants. Returns null when
 * nothing is picked.
 */
export function inboxOwnerWhere(
  owner: string | string[] | null | undefined,
): Prisma.WaConversationWhereInput | null {
  const owners = listParam(owner);
  if (owners.length === 0) return null;
  const unassigned = owners.includes("unassigned");
  const userIds = owners.filter((o) => o !== "unassigned");
  if (unassigned && userIds.length > 0) {
    return { OR: [{ assignedToId: null }, { assignedToId: oneOf(userIds) }] };
  }
  return { assignedToId: unassigned ? null : oneOf(userIds) };
}

/**
 * Build the `where` for the conversation list.
 *
 * `needs_reply` is the one that earns its place: a thread whose LAST message came
 * from the candidate is one nobody has answered. That is a different question
 * from "unread", which only records whether someone opened the tab, and it is
 * the question an inbox exists to answer.
 *
 * It reads a maintained `awaitingReply` column rather than comparing
 * `lastInboundAt` to `lastMessageAt`, because Prisma cannot compare two columns
 * in a `where` and post-filtering the fetched page would silently break
 * pagination — a page of 50 would arrive holding however many survived. The
 * column is set on every inbound message and cleared on every outbound send, so
 * it is derived from exactly one rule in exactly two places.
 */
export function buildInboxWhere(filter: WaInboxFilter, scope: InboxScope, search?: string | null): Prisma.WaConversationWhereInput {
  const where: Prisma.WaConversationWhereInput = {};
  // Closed threads are hidden from every working view — otherwise the close
  // button changes nothing the consultant can see.
  const and: Prisma.WaConversationWhereInput[] = [inboxStatusWhere(filter)];
  // Visibility is a HARD scope, applied to every filter including "all".
  // Previously a consultant defaulted to their own threads but could switch to
  // the whole desk; a candidate's own words are not something to leave on a
  // dropdown.
  if (scope.visibility && Object.keys(scope.visibility).length > 0) and.push(scope.visibility);

  const ownerWhere = inboxOwnerWhere(scope.owner);
  if (ownerWhere) and.push(ownerWhere);

  // Broadcast-reply narrowing: "__any__" = replied to any campaign, else one
  // campaign by name.
  if (scope.campaign === "__any__") and.push({ sourceCampaign: { not: null } });
  else if (scope.campaign) and.push({ sourceCampaign: scope.campaign });

  switch (filter) {
    case "mine":
      and.push({ assignedToId: scope.userId });
      break;
    case "unassigned":
      and.push({ assignedToId: null });
      break;
    case "unread":
      and.push({ unreadCount: { gt: 0 } });
      break;
    case "needs_reply":
      and.push({ awaitingReply: true });
      break;
    // Nobody answered, but a bot message went after theirs (see wa/reply-state).
    case "auto_replied":
      and.push({ autoReplied: true });
      break;
    case "needs_l2":
      and.push(NEEDS_L2_WHERE);
      break;
    case "all":
    case "closed":
      break;
  }

  // A BDE looking at "all", "unread" or "needs_reply" still sees the whole team
  // by design — matching the leads list, where viewing is open and the default
  // is merely convenient. Only the default landing filter is personal.

  const q = (search ?? "").trim();
  if (q) {
    and.push({
      OR: [
        { phoneE164: { contains: q, mode: "insensitive" } },
        { lead: { candidateName: { contains: q, mode: "insensitive" } } },
        { lead: { email: { contains: q, mode: "insensitive" } } },
      ],
    });
  }

  if (and.length) where.AND = and;
  return where;
}

/**
 * The rule the `awaitingReply` column stores, in one place.
 *
 * Every outbound send bumps `lastMessageAt` and leaves `lastInboundAt` alone, so
 * the two being equal means the newest message on the thread was inbound. Used
 * to compute the column on write and to backfill existing rows; readers use the
 * column.
 */
export function isAwaitingReply(row: { lastInboundAt: Date | null; lastMessageAt: Date | null }): boolean {
  if (!row.lastInboundAt) return false;
  if (!row.lastMessageAt) return true;
  return row.lastInboundAt.getTime() >= row.lastMessageAt.getTime();
}

export type InboxRow = {
  id: string;
  phoneE164: string;
  status: string;
  unreadCount: number;
  lastMessageAt: string | null;
  lastInboundAt: string | null;
  sessionOpen: boolean;
  awaitingReply: boolean;
  /** Nobody answered, but a bot message went after theirs. */
  autoReplied: boolean;
  /** Preview of the newest message, for the list. */
  preview: string | null;
  previewDirection: string | null;
  lead: { id: string; candidateName: string; statusLabel: string | null; statusColor: string | null } | null;
  assignedTo: { id: string; name: string } | null;
  /** The broadcast campaign this thread most recently replied to, if any. */
  sourceCampaign: string | null;
};

type ConversationWithPreview = {
  id: string;
  phoneE164: string;
  status: string;
  unreadCount: number;
  lastMessageAt: Date | null;
  lastInboundAt: Date | null;
  sessionExpiresAt: Date | null;
  awaitingReply: boolean;
  autoReplied: boolean;
  lead: {
    id: string;
    candidateName: string;
    status: { label: string; color: string | null } | null;
  } | null;
  assignedTo: { id: string; username: string; leadPulseRole: { displayName: string } | null } | null;
  messages: { body: string | null; type: string; unsupportedType: string | null; direction: string }[];
  sourceCampaign: string | null;
};

export function serializeInboxRow(c: ConversationWithPreview): InboxRow {
  const newest = c.messages[0] ?? null;
  return {
    id: c.id,
    phoneE164: c.phoneE164,
    status: c.status,
    unreadCount: c.unreadCount,
    lastMessageAt: c.lastMessageAt?.toISOString() ?? null,
    lastInboundAt: c.lastInboundAt?.toISOString() ?? null,
    sessionOpen: isSessionOpen(c.sessionExpiresAt),
    awaitingReply: c.awaitingReply,
    autoReplied: c.autoReplied,
    // A media message with no caption still needs a line in the list.
    preview: newest ? waMessageText(newest) : null,
    previewDirection: newest?.direction ?? null,
    lead: c.lead
      ? {
          id: c.lead.id,
          candidateName: c.lead.candidateName,
          statusLabel: c.lead.status?.label ?? null,
          statusColor: c.lead.status?.color ?? null,
        }
      : null,
    assignedTo: c.assignedTo
      ? {
          id: c.assignedTo.id,
          name: c.assignedTo.leadPulseRole?.displayName ?? c.assignedTo.username,
        }
      : null,
    sourceCampaign: c.sourceCampaign,
  };
}
