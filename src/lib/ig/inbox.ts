/**
 * The Instagram and Messenger half of /crm/inbox: which chats a filter shows,
 * and how one reads in the list. The WhatsApp half is src/lib/wa/inbox.ts; the
 * filters mean the same thing in both, and src/lib/inbox-merge.ts puts the two
 * lists together.
 */
import type { Prisma } from "@prisma/client";
import { listParam } from "../filter-params";
import type { WaInboxFilter } from "../wa/inbox";
import { DM_UNOWNED_WHERE, dmOwnedByWhere } from "./access";
import { channelOf } from "./ingest";
import { dmAttachmentLabel } from "./labels";
import { isDmWindowOpen } from "./thread-state";
import type { DmAttachment, DmChannel } from "./webhook";

export type DmInboxScope = {
  userId: string;
  /** From dmVisibilityWhere — applied to every filter, "all" included. */
  visibility: Prisma.IgContactWhereInput;
  /** Consultant ids and/or the "unassigned" sentinel. */
  owner?: string | string[] | null;
  /** dmSharedLeadIds for this user ("mine") and for the picked owners. */
  shared?: { mine: string[]; owner: string[] };
};

/** The consultant filter. Null when nothing is picked. */
export function dmOwnerWhere(
  owner: string | string[] | null | undefined,
  sharedLeadIds: string[] = [],
): Prisma.IgContactWhereInput | null {
  const owners = listParam(owner);
  if (owners.length === 0) return null;
  const ids = owners.filter((o) => o !== "unassigned");
  const or: Prisma.IgContactWhereInput[] = [];
  if (ids.length > 0) or.push(dmOwnedByWhere(ids, sharedLeadIds));
  if (owners.includes("unassigned")) or.push(DM_UNOWNED_WHERE);
  return { OR: or };
}

export function buildDmInboxWhere(
  filter: WaInboxFilter,
  scope: DmInboxScope,
  opts: { channel?: DmChannel | null; search?: string | null } = {},
): Prisma.IgContactWhereInput {
  const and: Prisma.IgContactWhereInput[] = [
    filter === "closed" ? { status: "closed" } : { status: { not: "closed" } },
    scope.visibility,
  ];
  if (opts.channel) and.push({ channel: opts.channel });
  const owner = dmOwnerWhere(scope.owner, scope.shared?.owner);
  if (owner) and.push(owner);

  if (filter === "mine") and.push(dmOwnedByWhere([scope.userId], scope.shared?.mine));
  else if (filter === "unassigned") and.push(DM_UNOWNED_WHERE);
  else if (filter === "unread") and.push({ unreadCount: { gt: 0 } });
  else if (filter === "needs_reply") and.push({ awaitingReply: true });
  else if (filter === "auto_replied") and.push({ autoReplied: true });
  // The WhatsApp auto-ask's list: no DM belongs on it, and unfiltered they all would.
  else if (filter === "needs_l2") and.push({ id: { in: [] } });

  // A handle is searched the way people write it, with or without the @.
  const q = (opts.search ?? "").replace(/\0/g, "").trim().replace(/^@/, "");
  if (q) {
    const has = { contains: q, mode: "insensitive" as const };
    and.push({
      OR: [
        { name: has },
        { typedName: has },
        { username: has },
        { email: has },
        { phoneE164: has },
        { lead: { candidateName: has } },
        { lead: { email: has } },
        { lead: { phoneE164: has } },
      ],
    });
  }
  return { AND: and };
}

/** What to call someone in a DM: the lead's name, else theirs, else their handle. */
export function dmDisplayName(c: {
  channel: string;
  name: string | null;
  typedName: string | null;
  username: string | null;
  lead?: { candidateName: string } | null;
}): string {
  return (
    c.lead?.candidateName ||
    c.typedName?.trim() ||
    c.name?.trim() ||
    (c.username ? `@${c.username}` : "") ||
    (channelOf(c.channel) === "messenger" ? "Messenger user" : "Instagram user")
  );
}

/** The stored attachments column, read defensively. */
export function parseDmAttachments(v: unknown): DmAttachment[] {
  if (!Array.isArray(v)) return [];
  return v.filter(
    (a): a is DmAttachment => !!a && typeof a === "object" && typeof a.type === "string" && typeof a.url === "string",
  );
}

export const dmInboxRowSelect = {
  id: true,
  channel: true,
  name: true,
  typedName: true,
  username: true,
  status: true,
  unreadCount: true,
  lastMessageAt: true,
  lastInboundAt: true,
  awaitingReply: true,
  autoReplied: true,
  lead: {
    select: {
      id: true,
      candidateName: true,
      status: { select: { label: true, color: true } },
      assignedTo: { select: { id: true, username: true, leadPulseRole: { select: { displayName: true } } } },
    },
  },
  assignedTo: { select: { id: true, username: true, leadPulseRole: { select: { displayName: true } } } },
  messages: {
    orderBy: { occurredAt: "desc" },
    take: 1,
    select: { body: true, attachmentType: true, direction: true },
  },
} satisfies Prisma.IgContactSelect;

type DmInboxDbRow = Prisma.IgContactGetPayload<{ select: typeof dmInboxRowSelect }>;

/** Same shape as the WhatsApp row (InboxRow), plus which channel it is. */
export function serializeDmInboxRow(c: DmInboxDbRow) {
  const newest = c.messages[0] ?? null;
  const owner = c.lead ? c.lead.assignedTo : c.assignedTo;
  return {
    id: c.id,
    channel: channelOf(c.channel),
    title: dmDisplayName(c),
    status: c.status,
    unreadCount: c.unreadCount,
    lastMessageAt: c.lastMessageAt?.toISOString() ?? null,
    lastInboundAt: c.lastInboundAt?.toISOString() ?? null,
    sessionOpen: isDmWindowOpen(c.lastInboundAt),
    awaitingReply: c.awaitingReply,
    autoReplied: c.autoReplied,
    preview: newest ? newest.body || dmAttachmentLabel(newest.attachmentType) : null,
    previewDirection: newest?.direction ?? null,
    lead: c.lead
      ? {
          id: c.lead.id,
          candidateName: c.lead.candidateName,
          statusLabel: c.lead.status?.label ?? null,
          statusColor: c.lead.status?.color ?? null,
        }
      : null,
    assignedTo: owner ? { id: owner.id, name: owner.leadPulseRole?.displayName ?? owner.username } : null,
    sourceCampaign: null,
  };
}
