import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { withApiHandler } from "@/lib/api";
import { unauthorized, forbidden, notFound, badRequest } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { assignLeadTo } from "@/lib/crm-assign";
import { assertActiveBde, inboxLeadSelect, loadInboxLeadContext, serializeInboxLead } from "@/lib/crm-inbox-lead";
import { canActOnConversation, canAssignConversation } from "@/lib/wa/access";
import { canUseDmInbox, loadVisibleDm } from "@/lib/ig/access";
import { dmDisplayName, parseDmAttachments } from "@/lib/ig/inbox";
import { channelOf } from "@/lib/ig/ingest";
import { dmWindowExpiresAt, isDmWindowOpen } from "@/lib/ig/thread-state";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MESSAGE_LIMIT = 200;

const person = { select: { id: true, username: true, leadPulseRole: { select: { displayName: true } } } } as const;
const personName = (u: { username: string; leadPulseRole: { displayName: string } | null }) =>
  u.leadPulseRole?.displayName ?? u.username;

/** GET /api/crm/dm/conversations/[id] — one Instagram / Messenger chat, with its lead. */
export const GET = withApiHandler(async (_req: Request, { params }: { params: { id: string } }) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!canUseDmInbox(access, perms)) throw forbidden();

  const visible = await loadVisibleDm(params.id, access, userId);
  if (!visible) throw notFound();
  const canAct = canActOnConversation(access, visible.actor, userId);

  const c = await prisma.igContact.findUnique({
    where: { id: params.id },
    select: {
      id: true,
      channel: true,
      username: true,
      name: true,
      typedName: true,
      email: true,
      phone: true,
      status: true,
      unreadCount: true,
      awaitingReply: true,
      lastInboundAt: true,
      lead: { select: { ...inboxLeadSelect, assignedTo: person } },
      assignedTo: person,
      messages: {
        // Newest slice, put back in reading order below.
        orderBy: { occurredAt: "desc" },
        take: MESSAGE_LIMIT,
        select: {
          id: true,
          direction: true,
          sender: true,
          body: true,
          attachmentType: true,
          attachments: true,
          sendStatus: true,
          sendError: true,
          occurredAt: true,
          sentBy: person,
        },
      },
    },
  });
  if (!c) throw notFound();

  const { duplicates, activity } = await loadInboxLeadContext(c.lead);

  // Only for someone who owns the work — unreadCount is shared, not per user.
  if (c.unreadCount > 0 && canAct) {
    await prisma.igContact.update({ where: { id: c.id }, data: { unreadCount: 0 } }).catch(() => undefined);
  }

  const owner = c.lead ? c.lead.assignedTo : c.assignedTo;
  return NextResponse.json({
    conversation: {
      id: c.id,
      channel: channelOf(c.channel),
      title: dmDisplayName(c),
      username: c.username,
      // What auto-ask and the candidate have given so far, for a chat with no lead.
      contact: { name: c.typedName ?? c.name, email: c.email, phone: c.phone },
      status: c.status,
      awaitingReply: c.awaitingReply,
      lastInboundAt: c.lastInboundAt,
      sessionExpiresAt: dmWindowExpiresAt(c.lastInboundAt),
      sessionOpen: isDmWindowOpen(c.lastInboundAt),
      lead: c.lead ? serializeInboxLead(c.lead) : null,
      duplicates,
      activity,
      assignedTo: owner ? { id: owner.id, name: personName(owner) } : null,
      messages: [...c.messages].reverse().map((m) => ({
        id: m.id,
        direction: m.direction,
        body: m.body,
        attachmentType: m.attachmentType,
        // Types only. The files come from /api/crm/dm/media, which authorises.
        attachments: parseDmAttachments(m.attachments).map((a) => a.type),
        sendStatus: m.sendStatus,
        sendError: m.sendError,
        occurredAt: m.occurredAt,
        sentByName:
          m.direction !== "out" ? null : m.sender === "auto" ? "Auto-reply" : m.sentBy ? personName(m.sentBy) : "Business Suite",
      })),
      truncated: c.messages.length === MESSAGE_LIMIT,
    },
    canAct,
  });
});

const PatchSchema = z.object({
  assignedToId: z.string().nullable().optional(),
  status: z.enum(["open", "closed"]).optional(),
});

/**
 * PATCH /api/crm/dm/conversations/[id] — hand the chat over, or close it. With
 * a lead, the hand-over is the lead's own assignment, as on WhatsApp; without
 * one it is the contact's.
 */
export const PATCH = withApiHandler(async (req: Request, { params }: { params: { id: string } }) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!canUseDmInbox(access, perms)) throw forbidden();

  const patch = PatchSchema.parse(await req.json().catch(() => null));
  if (patch.assignedToId === undefined && patch.status === undefined) {
    throw badRequest("Nothing to update", "empty_patch");
  }

  const visible = await loadVisibleDm(params.id, access, userId);
  if (!visible) throw notFound();
  const { contact, actor } = visible;

  // Both checked before either is written, so a refusal changes nothing.
  if (patch.assignedToId !== undefined && !canAssignConversation(access, actor, patch.assignedToId, userId)) throw forbidden();
  if (patch.status !== undefined && !canActOnConversation(access, actor, userId)) throw forbidden();

  if (patch.assignedToId !== undefined) {
    if (contact.leadId) {
      await assignLeadTo(contact.leadId, patch.assignedToId, userId);
    } else {
      if (patch.assignedToId) await assertActiveBde(patch.assignedToId);
      await prisma.igContact.update({ where: { id: contact.id }, data: { assignedToId: patch.assignedToId } });
    }
  }
  if (patch.status !== undefined) {
    await prisma.igContact.update({ where: { id: contact.id }, data: { status: patch.status } });
  }
  return NextResponse.json({ ok: true });
});
