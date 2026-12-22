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
 *
 * On a lead the learner was matched to, a channel they never ticked in DESMA
 * LEARN can still be in use under that lead's usual rules. A stop holds it back
 * too: it goes on `deniedChannels` at once, as a withdrawal would, and stays
 * there until the learner gives that channel in DESMA LEARN. DESMA LEARN has
 * nothing to withdraw for it, so it is not told about that channel (a "stop
 * all" is still sent as "all"). Because DESMA LEARN never hears of it, when
 * it was made is kept (`stoppedHereAt`): only a grant made after it lifts it,
 * and an older grant that reaches DesGro late leaves it in force and has
 * DESMA LEARN told then (consent.ts, settleStopsHere; ingest.ts).
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { logger } from "../logger";
import { safeError } from "./log";
import { allowedChannels, channelGrantedAt, planStamps, readStopsHere, stoppedSummary, usableChannels } from "./consent";
import { CHANNELS, leadExternalKey, readConsent, type Channel } from "./events";
import { attemptWithdrawal, enqueueWithdrawal, type WithdrawalReason } from "./outbox";

export type StopResult = {
  learnerId: string;
  /** Channels this stop took away (empty: none of them could be used). */
  stopped: Channel[];
  /** What may still be used afterwards. */
  allowed: Channel[];
  withdrawalId: string | null;
};

/**
 * Stop contact on a DESMA LEARN lead. Null when the lead has no DESMA LEARN
 * learner. Nothing is queued when none of the channels was one the learner
 * agreed to in DESMA LEARN: there is nothing for the app to withdraw.
 */
export async function stopDesmaLearnContact(input: {
  leadId: string;
  channels: readonly Channel[] | "all";
  reason: WithdrawalReason;
  actorId: string | null;
  /** A WhatsApp STOP: the number that sent it. */
  fromPhoneE164?: string | null;
  now?: Date;
  /**
   * When the stop counts as made, when not `now` (a WhatsApp STOP, stopTimeOf):
   * recorded for a stop held here and sent as the withdrawal's requestedAt.
   * The withdrawal is still due from `now`.
   */
  stoppedAt?: Date;
}): Promise<StopResult | null> {
  const now = input.now ?? new Date();
  const stoppedAt = input.stoppedAt ?? now;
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
          stoppedHereAt: true,
          phoneE164: true,
          lead: { select: { id: true, externalKey: true, whatsappOptedOutAt: true, emailOptedOutAt: true } },
        },
      });
      const own = !learner.lead || learner.lead.externalKey === leadExternalKey(learner.id);
      const asked = input.channels === "all" ? [...CHANNELS] : CHANNELS.filter((c) => input.channels.includes(c));
      // Only what the learner agreed to in DESMA LEARN is theirs to withdraw there…
      const told = allowedChannels(learner).filter((c) => asked.includes(c));
      // …and on a matched lead, a channel still in use under its usual rules is held back here.
      const usableBefore = usableChannels(learner, own);
      const heldHere = own ? [] : usableBefore.filter((c) => asked.includes(c) && !told.includes(c));
      const stopped = CHANNELS.filter((c) => told.includes(c) || heldHere.includes(c));
      if (stopped.length === 0) return { learnerId: learner.id, stopped, allowed: usableBefore, withdrawalId: null };

      const stoppedChannels = CHANNELS.filter((c) => learner.stoppedChannels.includes(c) || told.includes(c));
      const deniedChannels = CHANNELS.filter((c) => learner.deniedChannels.includes(c) || heldHere.includes(c));
      const allowed = usableChannels({ channels: learner.channels, stoppedChannels, deniedChannels }, own);
      // When each channel held here was stopped: DESMA LEARN is not told of
      // it, so only a grant made after this lifts it (consent.ts, settleStopsHere).
      const stopsHere = readStopsHere(learner.stoppedHereAt);
      const sentAll = input.channels === "all" && told.length > 0;
      for (const c of heldHere) stopsHere[c] = { at: stoppedAt.toISOString(), reason: input.reason, sentAll };
      let held = CHANNELS.filter((c) => learner.heldChannels.includes(c));
      if (learner.lead) {
        const plan = planStamps({ usable: allowed, held, lead: learner.lead, now });
        if (Object.keys(plan.data).length > 0) await tx.lead.update({ where: { id: learner.lead.id }, data: plan.data });
        held = plan.held;
        // The STOP itself stamped the number a moment ago (wa/mirror.ts). When
        // it came from the learner (their own lead, or the number they gave
        // DESMA LEARN), their own later "yes" to WhatsApp there is a fresh
        // consent that may lift it, so the hand-off takes that stamp over. A
        // STOP from another number on a matched lead (a family number) is
        // that number's own opt-out: a grant in DESMA LEARN covers only the
        // learner's own number, so the stamp stays the mirror's, never lifted.
        const fromLearner = own || (!!input.fromPhoneE164 && input.fromPhoneE164 === learner.phoneE164);
        if (input.reason === "whatsapp-stop" && fromLearner && !held.includes("whatsapp")) {
          held = CHANNELS.filter((c) => held.includes(c) || c === "whatsapp");
        }
      }
      await tx.desmaLearnLearner.update({
        where: { id: learner.id },
        data: {
          stoppedChannels,
          deniedChannels,
          heldChannels: held,
          ...(heldHere.length ? { stoppedHereAt: stopsHere as Prisma.InputJsonValue } : {}),
        },
      });

      // Every channel at once is sent as "all", as the app's contract allows.
      const withdrawal =
        told.length > 0
          ? await enqueueWithdrawal(tx, {
              learnerId: learner.id,
              leadId: learner.leadId,
              channels: input.channels === "all" ? "all" : told,
              reason: input.reason,
              requestedById: input.actorId,
              now,
              requestedAt: stoppedAt,
            })
          : null;
      if (learner.leadId) {
        await tx.leadActivity.create({
          data: {
            leadId: learner.leadId,
            actorId: input.actorId,
            type: "CONSENT_CHANGED",
            summary: stoppedSummary(stopped, input.reason, allowed, told),
            metadata: {
              source: "desma_learn",
              event: "desgro.stop",
              reason: input.reason,
              stopped,
              told,
              allowed,
              withdrawalId: withdrawal?.id ?? null,
            },
          },
        });
      }
      return { learnerId: learner.id, stopped, allowed, withdrawalId: withdrawal?.id ?? null };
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
 * When a WhatsApp STOP counts as sent. Meta gives a message's time in whole
 * seconds, rounded down: a STOP sent at 10:05:00.700 arrives as 10:05:00, so a
 * "yes" to WhatsApp given in DESMA LEARN at 10:05:00.300 would look newer than
 * it, and the STOP would be dropped as an old one. A whole-second time is read
 * as the end of that second instead: within that second the STOP wins (fail
 * closed), both here and when a later grant is weighed against a stop held in
 * DesGro (consent.ts, settleStopsHere). A time with milliseconds is exact.
 */
export function stopTimeOf(occurredAt: Date): Date {
  const ms = occurredAt.getTime();
  return ms % 1000 === 0 ? new Date(ms + 999) : occurredAt;
}

/**
 * A STOP on WhatsApp from this number: withdraw WhatsApp for every DESMA LEARN
 * learner whose lead holds it (as either number, or as the learner's own) and
 * still allows it — as ticked in DESMA LEARN, or, on a matched lead, under that
 * lead's usual rules (held back here only; see the top of this file). Sent to
 * DESMA LEARN by the cron, not here: this runs inside the WhatsApp webhook.
 *
 * Throws when the stop cannot be recorded: the mirror then answers the webhook
 * with an error, so Meta redelivers the STOP and the stop is tried again (it
 * is idempotent). Swallowing the error would answer 200 and lose the learner's
 * withdrawal for good.
 *
 * A learner who gave WhatsApp again in DESMA LEARN after this STOP was sent
 * (an old STOP redelivered late) is left alone: their fresh consent is not
 * withdrawn in their name. The STOP counts as sent at stopTimeOf(occurredAt).
 */
export async function recordWhatsAppStop(phoneE164: string, occurredAt: Date): Promise<number> {
  const stopAt = stopTimeOf(occurredAt);
  try {
    const learners = await prisma.desmaLearnLearner.findMany({
      where: { OR: [{ phoneE164 }, { lead: { is: { OR: [{ phoneE164 }, { altPhoneE164: phoneE164 }] } } }] },
      select: { id: true, leadId: true, channels: true, stoppedChannels: true, deniedChannels: true, consent: true, lead: { select: { externalKey: true } } },
    });
    let stopped = 0;
    for (const l of learners) {
      if (!l.leadId) continue;
      const own = !l.lead || l.lead.externalKey === leadExternalKey(l.id);
      if (!usableChannels(l, own).includes("whatsapp")) continue;
      const grantedAt = channelGrantedAt(readConsent(l.consent), "whatsapp");
      if (grantedAt && grantedAt.getTime() > stopAt.getTime()) continue;
      const r = await stopDesmaLearnContact({
        leadId: l.leadId,
        channels: ["whatsapp"],
        reason: "whatsapp-stop",
        actorId: null,
        fromPhoneE164: phoneE164,
        now: occurredAt,
        stoppedAt: stopAt,
      });
      if (r?.stopped.length) stopped++;
    }
    return stopped;
  } catch (e) {
    logger.error("desma_learn_whatsapp_stop_failed", safeError(e));
    throw e;
  }
}
