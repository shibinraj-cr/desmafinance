/**
 * Who owns a lead the moment a new number writes to the company WhatsApp API
 * number (CRM → Settings → WhatsApp Auto-ask → "Owner for new numbers").
 *
 * The mirror creates such a lead with nobody on it; before this, it sat
 * unassigned until someone picked it up by hand. With an owner set, the lead is
 * assigned straight away through the same path a person's assignment takes
 * (assignLeadTo): a timeline entry, the owner's notification, and the WhatsApp
 * thread moved to them — so the auto-ask's "Question on WhatsApp" / "Details in
 * — call now" notices reach a person from the first message.
 *
 * Main API number only, the number the auto-ask runs on. The second
 * (Business-app) number is answered by hand, so its new leads arrive as before.
 * Fails closed: a message whose receiving number is unknown (the relay formats
 * carry none) is not assigned. Best-effort throughout — an owner who has left
 * the roster must never cost us the message, so a failed assignment is logged
 * and the lead stays unassigned. An inactive owner (login or roster off) is given
 * nothing, like every other automation, and the Marketing Admin is told.
 */

import { prisma } from "../prisma";
import { getSetting } from "../app-settings";
import { logger } from "../logger";
import { CONSULTANT_ACTIVE_SELECT, isInactiveConsultant } from "../crm-consultant-active";
import { getCloudConfig } from "./cloud-provider";

/** AppSetting key: the user id new API-number leads go to; blank = nobody (the old behaviour). */
export const WA_NEW_LEAD_OWNER_KEY = "wa_new_lead_owner";

/** Was this message sent to the main API number? False whenever either side is unknown. */
export function isMainNumberMessage(receivedOn: string | null | undefined, cloudPhoneNumberId: string | null | undefined): boolean {
  return !!receivedOn && !!cloudPhoneNumberId && receivedOn === cloudPhoneNumberId;
}

export async function getNewLeadOwnerId(): Promise<string | null> {
  const raw = await getSetting(WA_NEW_LEAD_OWNER_KEY).catch(() => null);
  return raw?.trim() || null;
}

/** The consultants a new lead may go to: active L1/L2 who can sign in. */
export async function newLeadOwnerOptions(): Promise<{ userId: string; displayName: string; role: string }[]> {
  const rows = await prisma.leadPulseRole.findMany({
    where: { active: true, role: { in: ["l1", "l2"] }, user: { isActive: true } },
    orderBy: [{ role: "asc" }, { displayName: "asc" }],
    select: { userId: true, displayName: true, role: true },
  });
  return rows;
}

/**
 * Assign a lead the mirror has just created. Returns the new owner's id, or null
 * when no owner is set, the message did not come to the main number, or the
 * assignment failed.
 */
export async function assignNewWaLead(input: { leadId: string; receivedOn: string | null | undefined }): Promise<string | null> {
  const ownerId = await getNewLeadOwnerId();
  if (!ownerId) return null;
  const cloud = await getCloudConfig().catch(() => null);
  if (!isMainNumberMessage(input.receivedOn, cloud?.phoneNumberId)) return null;
  try {
    const owner = await prisma.user.findUnique({ where: { id: ownerId }, select: CONSULTANT_ACTIVE_SELECT });
    if (isInactiveConsultant(owner)) {
      const { notifyAutoAssignBlocked } = await import("../crm-notify");
      await notifyAutoAssignBlocked({
        body: "New WhatsApp leads are not being assigned, because the owner chosen for new numbers is not active. Assign them by hand, and ask an admin to choose another owner.",
        linkUrl: "/crm/leads?assignee=unassigned",
      });
      return null;
    }
    // Imported here: crm-assign imports the mirror, which imports this module.
    const { assignLeadTo } = await import("../crm-assign");
    const lead = await assignLeadTo(input.leadId, ownerId, null, { via: "new WhatsApp number rule" });
    return lead.assignedToId ?? null;
  } catch (e) {
    logger.warn("wa_new_lead_assign_failed", {
      leadId: input.leadId,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}
