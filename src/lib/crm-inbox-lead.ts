/**
 * The lead beside an inbox chat — the right-hand panel of /crm/inbox. The same
 * for every channel, so WhatsApp and Instagram / Messenger threads load it from
 * here.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { badRequest } from "./http-error";
import { findLeadDuplicates } from "./crm-leads";
import { normalizeQuality } from "./crm-lead-quality";

export const inboxLeadSelect = {
  id: true,
  candidateName: true,
  email: true,
  phone: true,
  assignedToId: true,
  // The ids, not just the labels: the rail edits these in place, and a
  // dropdown cannot preselect what it was only given the label of.
  statusId: true,
  serviceId: true,
  sourceId: true,
  qualificationId: true,
  qualificationOther: true,
  subStatusId: true,
  subStatusSince: true,
  country: true,
  studyDestination: true,
  temperature: true,
  qualityRating: true,
  qualityReasonId: true,
  qualityNote: true,
  qualityDueAt: true,
  qualityReason: { select: { label: true } },
  emailKey: true,
  phoneE164: true,
  status: { select: { label: true, color: true } },
  service: { select: { name: true } },
  source: { select: { label: true } },
  qualification: { select: { label: true } },
  subStatus: { select: { label: true } },
} satisfies Prisma.LeadSelect;

export type InboxLead = Prisma.LeadGetPayload<{ select: typeof inboxLeadSelect }>;

export function serializeInboxLead(lead: InboxLead) {
  return {
    id: lead.id,
    candidateName: lead.candidateName,
    email: lead.email,
    phone: lead.phone,
    statusId: lead.statusId,
    serviceId: lead.serviceId,
    sourceId: lead.sourceId,
    qualificationId: lead.qualificationId,
    qualificationOther: lead.qualificationOther,
    subStatusId: lead.subStatusId,
    subStatusLabel: lead.subStatus?.label ?? null,
    subStatusSince: lead.subStatusSince,
    country: lead.country,
    studyDestination: lead.studyDestination,
    temperature: lead.temperature,
    quality: {
      rating: normalizeQuality(lead.qualityRating),
      reason: lead.qualityReasonId ? { id: lead.qualityReasonId, label: lead.qualityReason?.label ?? "" } : null,
      note: lead.qualityNote,
      dueAt: lead.qualityDueAt,
    },
    statusLabel: lead.status?.label ?? null,
    statusColor: lead.status?.color ?? null,
    serviceName: lead.service?.name ?? null,
    sourceLabel: lead.source?.label ?? null,
    qualificationLabel: lead.qualification?.label ?? null,
  };
}

/**
 * Duplicates and recent activity. Fetched with the thread rather than on
 * demand: both are things you want to know BEFORE replying, and a panel that
 * loads them after the first keystroke tells you too late.
 */
export async function loadInboxLeadContext(lead: InboxLead | null) {
  if (!lead) return { duplicates: [], activity: [] };
  const [duplicates, activity] = await Promise.all([
    findLeadDuplicates({ id: lead.id, emailKey: lead.emailKey, phoneE164: lead.phoneE164 }).catch(() => []),
    prisma.leadActivity.findMany({
      where: { leadId: lead.id },
      orderBy: { occurredAt: "desc" },
      take: 3,
      select: {
        id: true,
        type: true,
        summary: true,
        occurredAt: true,
        actor: { select: { username: true, leadPulseRole: { select: { displayName: true } } } },
      },
    }),
  ]);
  return {
    duplicates,
    activity: activity.map((a) => ({
      id: a.id,
      type: a.type,
      summary: a.summary,
      occurredAt: a.occurredAt,
      actorName: a.actor?.leadPulseRole?.displayName ?? a.actor?.username ?? null,
    })),
  };
}

/**
 * The roster rule the lead assign route enforces, for a chat with no lead yet:
 * it can never be parked on someone who is not an active consultant.
 */
export async function assertActiveBde(userId: string): Promise<void> {
  const role = await prisma.leadPulseRole.findUnique({ where: { userId }, select: { role: true, active: true } });
  if (!role || !role.active || (role.role !== "l1" && role.role !== "l2")) {
    throw badRequest("Assignee must be an active L1/L2 BDE", "invalid_assignee");
  }
}
