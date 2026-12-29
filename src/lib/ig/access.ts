/**
 * Who may read, answer and hand over Instagram and Messenger DMs.
 *
 * The same line the WhatsApp thread draws (src/lib/wa/access.ts): a lead is
 * visible across the CRM, but a conversation is the candidate's own words, so
 * it is shown to oversight roles and to the consultant who owns the lead — not
 * to every colleague who can open the record. Leads-only users see neither.
 *
 * One difference from WhatsApp: a DM's owner is never stored twice. While it
 * has no lead the contact's own `assignedToId` says who has it; from the moment
 * a lead is linked, the lead's assignee does, and the contact's is ignored.
 */
import { Prisma } from "@prisma/client";
import type { CrmAccess } from "../crm-rbac";
import { prisma } from "../prisma";
import { isCrmLeadsOnly } from "../rbac";
import { canViewAllConversations, canViewConversation, type ConversationActor } from "../wa/access";
import { leadOwnersForPhone } from "../wa/identity";

export function canSeeLeadInstagram(
  access: CrmAccess,
  perms: Parameters<typeof isCrmLeadsOnly>[0],
  lead: { assignedToId: string | null },
  userId: string,
): boolean {
  if (isCrmLeadsOnly(perms)) return false;
  return canViewAllConversations(access) || lead.assignedToId === userId;
}

/** Whether this user may use the DM inbox at all. Which chats is a separate question. */
export function canUseDmInbox(access: CrmAccess, perms: Parameters<typeof isCrmLeadsOnly>[0]): boolean {
  return access.canViewLeads && !isCrmLeadsOnly(perms);
}

/**
 * Chats owned by these consultants: their leads', or handed to them before there
 * is a lead. `sharedLeadIds` (from dmSharedLeadIds) adds chats tied to another
 * lead on the same candidate's number.
 */
export function dmOwnedByWhere(userIds: string[], sharedLeadIds: string[] = []): Prisma.IgContactWhereInput {
  return {
    OR: [
      { lead: { assignedToId: { in: userIds } } },
      { leadId: null, assignedToId: { in: userIds } },
      ...(sharedLeadIds.length > 0 ? [{ leadId: { in: sharedLeadIds } }] : []),
    ],
  };
}

/**
 * Leads that have a DM chat, belong to someone else or nobody, and share their
 * number with a lead one of these consultants owns.
 *
 * A DM is tied to the OLDEST lead on the number, often a parked duplicate, so
 * going by that lead alone would hide the chat from whoever works the live one,
 * though dmActor lets them open and answer it. WhatsApp closes the same gap by
 * stamping its thread on every assignment; a DM's owner is never stored, so it
 * is looked up.
 */
export async function dmSharedLeadIds(userIds: string[]): Promise<string[]> {
  if (userIds.length === 0) return [];
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT linked."id"
    FROM "IgContact" c
    JOIN "Lead" linked ON linked."id" = c."leadId"
    JOIN "Lead" own ON own."phoneE164" = linked."phoneE164" OR own."altPhoneE164" = linked."phoneE164"
    WHERE own."assignedToId" IN (${Prisma.join(userIds)})
      AND linked."assignedToId" IS DISTINCT FROM own."assignedToId"`;
  return rows.map((r) => r.id);
}

/** Chats nobody owns. */
export const DM_UNOWNED_WHERE: Prisma.IgContactWhereInput = {
  OR: [{ lead: { assignedToId: null } }, { leadId: null, assignedToId: null }],
};

/** The hard scope on every DM list and count: everything for oversight, their own for a consultant. */
export async function dmVisibilityWhere(access: CrmAccess, userId: string): Promise<Prisma.IgContactWhereInput> {
  return canViewAllConversations(access) ? {} : dmOwnedByWhere([userId], await dmSharedLeadIds([userId]));
}

type DmOwnership = {
  assignedToId: string | null;
  lead: { assignedToId: string | null; phoneE164: string | null } | null;
};

/** The contact in the shape the WhatsApp rules take, so both inboxes obey the same ones. */
export async function dmActor(contact: DmOwnership): Promise<ConversationActor> {
  if (!contact.lead) {
    return { leadOwnerIds: [], conversationAssignedToId: contact.assignedToId, hasLead: false };
  }
  // Every consultant with a lead on the candidate's number, as on WhatsApp: a
  // chat tied to a parked duplicate must not lock out whoever works the live
  // lead.
  const owners = new Set(await leadOwnersForPhone(contact.lead.phoneE164));
  if (contact.lead.assignedToId) owners.add(contact.lead.assignedToId);
  return { leadOwnerIds: [...owners], conversationAssignedToId: contact.lead.assignedToId, hasLead: true };
}

/**
 * One chat and this user's standing on it, or null when it doesn't exist or
 * isn't theirs to read. The two are deliberately indistinguishable: that a chat
 * exists for someone else's candidate is itself something they may not learn.
 */
export async function loadVisibleDm(contactId: string, access: CrmAccess, userId: string) {
  const contact = await prisma.igContact.findUnique({
    where: { id: contactId },
    select: {
      id: true,
      channel: true,
      igsid: true,
      leadId: true,
      assignedToId: true,
      lastInboundAt: true,
      lead: { select: { assignedToId: true, phoneE164: true } },
    },
  });
  if (!contact) return null;
  const actor = await dmActor(contact);
  return canViewConversation(access, actor, userId) ? { contact, actor } : null;
}
