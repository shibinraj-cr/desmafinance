/**
 * A DESMA LEARN learner withdrawing through DesGro rather than in the app:
 *
 *   - they reply STOP on WhatsApp (src/lib/wa/mirror.ts calls
 *     recordWhatsAppStop), which withdraws WhatsApp;
 *   - they ask a counsellor to stop, who presses "Stop contact" on the lead
 *     page, for one channel or all of them.
 *
 * Either way contact stops in DesGro at once, in one transaction: the channel
 * goes on the learner's `stoppedChannels`, the lead's opt-out stamps follow,
 * the timeline says so, and a withdrawal is queued for DESMA LEARN
 * (outbox.ts). DESMA LEARN answers with its own `consent.withdrawn` (via
 * "crm"), which ingest.ts treats as the confirmation; the stop stays in force
 * until then, whatever older event might still arrive.
 */
import { prisma } from "../prisma";
import { logger } from "../logger";
import { safeError } from "./log";
import { allowedChannels, channelGrantedAt, planStamps, stoppedSummary, usableChannels } from "./consent";
import { CHANNELS, leadExternalKey, readConsent, type Channel } from "./events";
import { attemptWithdrawal, enqueueWithdrawal, type WithdrawalReason } from "./outbox";

export type StopResult = {
  learnerId: string;
  /** Channels this stop took away (empty: none of them was allowed). */
  stopped: Channel[];
  /** What may still be used afterwards. */
  allowed: Channel[];
  withdrawalId: string | null;
};

/**
 * Stop contact on a DESMA LEARN lead. Null when the lead has no DESMA LEARN
 * learner. Nothing is queued when none of the channels was allowed: there is
 * nothing for the app to withdraw.
 */
export async function stopDesmaLearnContact(input: {
  leadId: string;
  channels: readonly Channel[] | "all";
  reason: WithdrawalReason;
  actorId: string | null;
  now?: Date;
}): Promise<StopResult | null> {
  const now = input.now ?? new Date();
  const link = await prisma.desmaLearnLearner.findUnique({ where: { leadId: input.leadId }, select: { id: true } });
  if (!link) return null;

  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`desma-learn:${link.id}`}))`;
      const learner = await tx.desmaLearnLearner.findUniqueOrThrow({
        where: { id: link.id },
        select: {
          id: true,
          leadId: true,
          channels: true,
          stoppedChannels: true,
          deniedChannels: true,
          heldChannels: true,
          lead: { select: { id: true, externalKey: true, whatsappOptedOutAt: true, emailOptedOutAt: true } },
        },
      });
      const own = !learner.lead || learner.lead.externalKey === leadExternalKey(learner.id);
      // Only what the learner agreed to in DESMA LEARN is theirs to withdraw there.
      const before = allowedChannels(learner);
      const asked = input.channels === "all" ? [...CHANNELS] : CHANNELS.filter((c) => input.channels.includes(c));
      const stopped = before.filter((c) => asked.includes(c));
      if (stopped.length === 0) return { learnerId: learner.id, stopped, allowed: usableChannels(learner, own), withdrawalId: null };

      const stoppedChannels = CHANNELS.filter((c) => learner.stoppedChannels.includes(c) || stopped.includes(c));
      const allowed = usableChannels({ channels: learner.channels, stoppedChannels, deniedChannels: learner.deniedChannels }, own);
      let held = CHANNELS.filter((c) => learner.heldChannels.includes(c));
      if (learner.lead) {
        const plan = planStamps({ usable: allowed, held, lead: learner.lead, now });
        if (Object.keys(plan.data).length > 0) await tx.lead.update({ where: { id: learner.lead.id }, data: plan.data });
        held = plan.held;
        // The STOP itself stamped the number a moment ago (wa/mirror.ts). The
        // learner's own later "yes" to WhatsApp in DESMA LEARN is a fresh
        // consent that may lift it, so the hand-off takes that stamp over.
        if (input.reason === "whatsapp-stop" && !held.includes("whatsapp")) held = CHANNELS.filter((c) => held.includes(c) || c === "whatsapp");
      }
      await tx.desmaLearnLearner.update({ where: { id: learner.id }, data: { stoppedChannels, heldChannels: held } });

      // Every channel at once is sent as "all", as the app's contract allows.
      const sendChannels = input.channels === "all" ? "all" : stopped;
      const withdrawal = await enqueueWithdrawal(tx, {
        learnerId: learner.id,
        leadId: learner.leadId,
        channels: sendChannels,
        reason: input.reason,
        requestedById: input.actorId,
        now,
      });
      if (learner.leadId) {
        await tx.leadActivity.create({
          data: {
            leadId: learner.leadId,
            actorId: input.actorId,
            type: "CONSENT_CHANGED",
            summary: stoppedSummary(stopped, input.reason, allowed),
            metadata: { source: "desma_learn", event: "desgro.stop", reason: input.reason, stopped, allowed, withdrawalId: withdrawal.id },
          },
        });
      }
      return { learnerId: learner.id, stopped, allowed, withdrawalId: withdrawal.id };
    },
    { maxWait: 10_000, timeout: 20_000 },
  );
}

/**
 * A counsellor's "Stop contact": stopped here at once, and one try to tell
 * DESMA LEARN straight away (the cron retries if it does not land).
 */
export async function counsellorStop(input: { leadId: string; channels: readonly Channel[] | "all"; actorId: string }): Promise<StopResult | null> {
  const result = await stopDesmaLearnContact({ ...input, reason: "counsellor-request" });
  if (result?.withdrawalId) {
    await attemptWithdrawal(result.withdrawalId).catch((e) =>
      logger.warn("desma_learn_withdrawal_inline_failed", { withdrawalId: result.withdrawalId, ...safeError(e) }),
    );
  }
  return result;
}

/**
 * A STOP on WhatsApp from this number: withdraw WhatsApp for every DESMA LEARN
 * learner whose lead holds it (as either number, or as the learner's own) and
 * still allows it. Sent to DESMA LEARN by the cron, not here: this runs inside
 * the WhatsApp webhook.
 *
 * Throws when the stop cannot be recorded: the mirror then answers the webhook
 * with an error, so Meta redelivers the STOP and the stop is tried again (it
 * is idempotent). Swallowing the error would answer 200 and lose the learner's
 * withdrawal for good.
 *
 * A learner who gave WhatsApp again in DESMA LEARN after this STOP was sent
 * (an old STOP redelivered late) is left alone: their fresh consent is not
 * withdrawn in their name.
 */
export async function recordWhatsAppStop(phoneE164: string, occurredAt: Date): Promise<number> {
  try {
    const learners = await prisma.desmaLearnLearner.findMany({
      where: { OR: [{ phoneE164 }, { lead: { is: { OR: [{ phoneE164 }, { altPhoneE164: phoneE164 }] } } }] },
      select: { leadId: true, channels: true, stoppedChannels: true, consent: true },
    });
    let stopped = 0;
    for (const l of learners) {
      if (!l.leadId || !allowedChannels(l).includes("whatsapp")) continue;
      const grantedAt = channelGrantedAt(readConsent(l.consent), "whatsapp");
      if (grantedAt && grantedAt.getTime() > occurredAt.getTime()) continue;
      const r = await stopDesmaLearnContact({ leadId: l.leadId, channels: ["whatsapp"], reason: "whatsapp-stop", actorId: null, now: occurredAt });
      if (r?.stopped.length) stopped++;
    }
    return stopped;
  } catch (e) {
    logger.error("desma_learn_whatsapp_stop_failed", safeError(e));
    throw e;
  }
}
