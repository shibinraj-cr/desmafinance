import { prisma } from "./prisma";

/**
 * The CRM activity taxonomy. Every lead state change writes one of these to
 * `LeadActivity`, which is the single source of truth for the per-lead
 * Timeline (everyone) and the admin History tab.
 */
export const CRM_ACTIVITY_TYPES = [
  "LEAD_CREATED",
  "LEAD_IMPORTED",
  "LEAD_OPENED",
  "STATUS_CHANGED",
  // The cross-stage STATUS (Lead.subStatusId) — distinct from STATUS_CHANGED,
  // which is the pipeline stage.
  "SUB_STATUS_CHANGED",
  "FIELD_UPDATED",
  // Lead quality rated or re-rated (src/lib/crm-lead-quality.ts).
  "QUALITY_RATED",
  "ASSIGNED",
  "REASSIGNED",
  "UNASSIGNED",
  "RE_INQUIRY",
  "NOTE_ADDED",
  // A note from someone who can't edit the lead (CRM_NOTES_ALL_PAGE). Its own
  // type because NOTE_ADDED is work on the lead and resets the SLA / abandoned
  // clocks; a sales head's comment on a neglected lead must not clear its flags.
  "OVERSIGHT_NOTE_ADDED",
  "NOTE_EDITED",
  "NOTE_DELETED",
  "EMAIL_SENT",
  "WHATSAPP_SENT",
  // A reply sent from the CRM inbox on Instagram or Messenger.
  "DM_SENT",
  "CALL_LOGGED",
  // A call Voxbay reported through its webhook (src/lib/voxbay-webhook-ingest.ts).
  // Its own type because CALL_LOGGED is the BDE's logged outcome and counts as
  // work; a telephony record must not double-count it or reset any SLA clock.
  "VOXBAY_CALL",
  "PARTY_LINKED",
  "TASK_CREATED",
  "TASK_COMPLETED",
  "TASK_REOPENED",
  "TASK_UPDATED",
  "TASK_DELETED",
  "DEAL_UPDATED",
  "ENROLLED",
  // The dedicated undo for an enrollment (src/lib/crm-unenroll.ts) — reverses the
  // closed-won tick, the revenue draft and the operations project.
  "UNENROLLED",
  "REVENUE_DRAFTED",
  // The enrollment confirmation's life with Finance (src/lib/crm-enrollment.ts):
  // submitted, edited (by the BDE or Finance, with the changes), checked, sent back,
  // verified, money not received, and the sales head's call on a first payment
  // under the minimum.
  "ENROLLMENT_SUBMITTED",
  "ENROLLMENT_EDITED",
  // Finance's executive checked it and sent it to the Finance Manager.
  "ENROLLMENT_CHECKED",
  "ENROLLMENT_SENT_BACK",
  "ENROLLMENT_VERIFIED",
  "ENROLLMENT_NOT_RECEIVED",
  "ENROLLMENT_EXCEPTION",
  "OPS_PROJECT_CREATED",
  // Re-marketing nurturing campaign (src/lib/crm-remarketing.ts).
  "REMARKETING_STARTED",
  "REMARKETING_TOUCH_SENT",
  "REMARKETING_TOUCH_FAILED",
  "REMARKETING_RESPONSE",
  "REMARKETING_ENDED",
  // Agreements (e-sign): the client finished signing, or declined.
  "AGREEMENT_SIGNED",
  "AGREEMENT_DECLINED",
  // A referral reward was raised, paid, cancelled or reopened
  // (src/lib/crm-referral-reward.ts). Written on both the referred lead and the
  // referring candidate's.
  "REFERRAL_REWARD",
  // Someone already in the CRM messaged us from a Meta click-to-WhatsApp ad
  // (src/lib/wa/mirror.ts). Attribution evidence only: a new lead carries the
  // ad in its `extra` instead.
  "AD_REFERRAL",
  // Lead Handling Check (src/lib/crm-lead-check.ts): the 24-hour WhatsApp
  // question to the candidate, and their answer. Neither is the BDE's work, so
  // neither moves the lead's activity clock.
  "LEAD_CHECKIN_SENT",
  "LEAD_CHECKIN_ANSWER",
  // WhatsApp details auto-ask (src/lib/crm-wa-chase.ts): an automatic message
  // asking a new WhatsApp lead for their details, and the chase ending (a reply,
  // a stop, or no reply). Automation, not the BDE's work: neither moves the
  // lead's activity clock.
  "WA_DETAILS_ASK_SENT",
  "WA_DETAILS_ASK_ENDED",
  // Something in the candidate's WhatsApp reply a counsellor should look at:
  // a detail that differs from what the lead holds (offered as a suggestion),
  // a possible duplicate, a possible minor, a request for a call.
  "WA_DETAILS_FLAG",
] as const;

export type CrmActivityType = (typeof CRM_ACTIVITY_TYPES)[number];

// Passive events that should NOT bump `lastActivityAt` (would otherwise make a
// merely-viewed lead look freshly worked, defeating stale-lead sorting).
const NON_BUMPING_TYPES: ReadonlySet<CrmActivityType> = new Set<CrmActivityType>([
  "LEAD_OPENED",
  // The inbound message itself already moves the lead's activity clock.
  "AD_REFERRAL",
  // Finance paying a candidate is not work on their lead; it must not make a
  // neglected lead look freshly worked.
  "REFERRAL_REWARD",
  "LEAD_CHECKIN_SENT",
  "LEAD_CHECKIN_ANSWER",
  "WA_DETAILS_ASK_SENT",
  "WA_DETAILS_ASK_ENDED",
  "WA_DETAILS_FLAG",
]);

/**
 * Record one lead activity and (by default) bump `lead.lastActivityAt`.
 * Best-effort: wrapped in try/catch like `recordAudit` so a logging failure
 * never breaks the user's action. Fire-and-forget — returns `void`.
 */
export async function recordLeadActivity(opts: {
  leadId: string;
  actorId?: string | null;
  type: CrmActivityType;
  summary?: string | null;
  metadata?: unknown;
  /** Override the default lastActivityAt bump (defaults to true except for passive types). */
  bumpLastActivity?: boolean;
}): Promise<void> {
  try {
    const bump = opts.bumpLastActivity ?? !NON_BUMPING_TYPES.has(opts.type);
    await prisma.$transaction(async (tx) => {
      await tx.leadActivity.create({
        data: {
          leadId: opts.leadId,
          actorId: opts.actorId ?? null,
          type: opts.type,
          summary: opts.summary ?? null,
          metadata: opts.metadata ? (opts.metadata as object) : undefined,
        },
      });
      if (bump) {
        await tx.lead.update({
          where: { id: opts.leadId },
          data: { lastActivityAt: new Date() },
        });
      }
    });
  } catch (e) {
    console.error("[crm-activity] failed to record activity:", e);
  }
}

/**
 * Record a LEAD_OPENED activity at most once per (user, lead, calendar day) to
 * avoid flooding the History with page reloads. Does not bump lastActivityAt.
 */
export async function recordLeadOpenedOncePerDay(
  leadId: string,
  actorId: string,
): Promise<void> {
  try {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const existing = await prisma.leadActivity.findFirst({
      where: {
        leadId,
        actorId,
        type: "LEAD_OPENED",
        occurredAt: { gte: startOfDay },
      },
      select: { id: true },
    });
    if (existing) return;
    await recordLeadActivity({
      leadId,
      actorId,
      type: "LEAD_OPENED",
      summary: "Opened the lead",
      bumpLastActivity: false,
    });
  } catch (e) {
    console.error("[crm-activity] failed to record open:", e);
  }
}
