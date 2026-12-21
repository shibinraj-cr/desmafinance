/**
 * Applying one DESMA LEARN event (already signature-checked and read by
 * events.ts) to the CRM. CRM-HANDOFF.md is the contract; DESMA_LEARN.md says
 * what DesGro does with it.
 *
 * One transaction per event, holding a lock on the learner, so a learner's
 * events are applied one at a time and in order:
 *
 *   1. A key already stored is a repeat: answered, never applied again.
 *   2. An event at or below a sequence already seen for this learner is stale:
 *      stored and ignored (a late retry, or a dead-lettered event re-sent).
 *   3. Otherwise it is applied, the lead's opt-out stamps are brought into line
 *      with what the learner allows, the timeline says what changed, and the
 *      event is stored with what was done.
 *
 * What only informs people (the bell for Marketing Admins, the re-inquiry task
 * for an existing lead's consultant) runs after the commit and never undoes it.
 *
 * Nothing logged here ever holds a contact detail or the body: ids, types,
 * sequences and outcomes only.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { logger } from "../logger";
import { safeError } from "./log";
import { computeDedupeKey, emailKeyOf } from "../crm";
import { resolveDefaultStatus } from "../crm-leads";
import { marketingAdminUserIds } from "../crm-notify";
import { notifySupervisorOfReInquiries, recordReInquiry, resolveReInquiryContext } from "../crm-reinquiry";
import {
  REFUSED_SUMMARY,
  allowedChannels,
  changedSummary,
  contactNowLine,
  grantedSummary,
  planStamps,
  stopsStillPending,
  withdrawnSummary,
} from "./consent";
import {
  LEAD_SOURCE_CODE,
  LEAD_SOURCE_LABEL,
  ageRule,
  channelList,
  latestLogRow,
  type Channel,
  type ConsentRecord,
  type Contact,
  type DesmaLearnEvent,
  type LeadRequestedData,
} from "./events";

export const CONSENT_ACTIVITY = "CONSENT_CHANGED" as const;
export const FALLBACK_LEAD_NAME = "DESMA LEARN learner";
export const NOTIFICATION_KIND = "desma_learn_lead";

export type IngestOutcome = "applied" | "stale" | "unknown_learner" | "refused_under_18";
export type IngestResult = { duplicate: boolean; outcome: IngestOutcome; leadId: string | null; createdLead: boolean };

/** The lead this hand-off made for a learner carries this key; a lead it was matched to does not. */
export function leadExternalKey(learnerId: string): string {
  return `desma-learn:${learnerId}`;
}

const LEAD_SELECT = {
  id: true,
  externalKey: true,
  candidateName: true,
  phoneE164: true,
  altPhoneE164: true,
  email: true,
  whatsappOptedOutAt: true,
  emailOptedOutAt: true,
} satisfies Prisma.LeadSelect;
type LinkedLead = Prisma.LeadGetPayload<{ select: typeof LEAD_SELECT }>;

const LEARNER_SELECT = {
  id: true,
  leadId: true,
  lastSequence: true,
  channels: true,
  stoppedChannels: true,
  heldChannels: true,
  lead: { select: LEAD_SELECT },
} satisfies Prisma.DesmaLearnLearnerSelect;
type LearnerRow = Prisma.DesmaLearnLearnerGetPayload<{ select: typeof LEARNER_SELECT }>;

/** Work for after the commit. */
type After =
  | { kind: "new_lead"; leadId: string; name: string; allowed: Channel[] }
  | { kind: "re_inquiry"; leadId: string; occurredAt: Date }
  | null;

type Applied = { outcome: IngestOutcome; leadId: string | null; createdLead: boolean; after: After };

/** The masters a new lead needs, read before the transaction to keep it short. */
type LeadMasters = { statusId: string; subStatusId: string | null; sourceId: string | null };

/**
 * The "DESMA LEARN" source: by its code, else an admin-made source with the same
 * label (the migration seeds one only where neither exists).
 */
export async function resolveDesmaLearnSourceId(): Promise<string | null> {
  const byCode = await prisma.leadPulseSource.findUnique({ where: { code: LEAD_SOURCE_CODE }, select: { id: true } });
  if (byCode) return byCode.id;
  const byLabel = await prisma.leadPulseSource.findFirst({
    where: { label: { equals: LEAD_SOURCE_LABEL, mode: "insensitive" } },
    select: { id: true },
  });
  return byLabel?.id ?? null;
}

async function loadMasters(): Promise<LeadMasters> {
  const [status, subStatus, sourceId] = await Promise.all([
    resolveDefaultStatus(),
    prisma.crmLeadSubStatus.findFirst({ where: { isDefault: true, active: true }, select: { id: true } }),
    resolveDesmaLearnSourceId(),
  ]);
  if (!status) throw new Error("No lead stages are configured");
  if (!sourceId) logger.warn("desma_learn_source_missing", { code: LEAD_SOURCE_CODE });
  return { statusId: status.id, subStatusId: subStatus?.id ?? null, sourceId };
}

export async function ingestDesmaLearnEvent(
  event: DesmaLearnEvent,
  opts: { now?: Date; baseUrl?: string } = {},
): Promise<IngestResult> {
  const now = opts.now ?? new Date();
  const { envelope } = event;
  const masters = event.data.type === "lead.requested" ? await loadMasters() : null;

  const result = await prisma.$transaction(
    async (tx): Promise<Applied & { duplicate: boolean }> => {
      // One learner at a time: two deliveries of one event, or two of a
      // learner's events, never interleave.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`desma-learn:${envelope.learnerId}`}))`;

      const seen = await tx.desmaLearnEvent.findUnique({
        where: { idempotencyKey: envelope.idempotencyKey },
        select: { outcome: true },
      });
      if (seen) return { duplicate: true, outcome: seen.outcome as IngestOutcome, leadId: null, createdLead: false, after: null };

      const learner = await tx.desmaLearnLearner.findUnique({ where: { id: envelope.learnerId }, select: LEARNER_SELECT });
      // Any event already seen for this learner at this sequence or later —
      // applied or not — makes this one stale. Kept per learner even when there
      // is no lead yet, so a withdrawal that arrived first is never undone by
      // its older lead arriving late.
      const newer = await tx.desmaLearnEvent.findFirst({
        where: { learnerId: envelope.learnerId, sequence: { gte: envelope.sequence } },
        select: { sequence: true },
      });
      const stale = !!newer || (!!learner && envelope.sequence <= learner.lastSequence);

      const applied: Applied = stale
        ? { outcome: "stale", leadId: learner?.leadId ?? null, createdLead: false, after: null }
        : await apply(tx, event, learner, masters, now);

      await tx.desmaLearnEvent.create({
        data: {
          idempotencyKey: envelope.idempotencyKey,
          eventId: envelope.id,
          type: envelope.type,
          learnerId: envelope.learnerId,
          sequence: envelope.sequence,
          occurredAt: envelope.occurredAt,
          outcome: applied.outcome,
        },
      });
      return { duplicate: false, ...applied };
    },
    { maxWait: 10_000, timeout: 20_000 },
  );

  logger.info("desma_learn_event", {
    eventId: envelope.id,
    type: envelope.type,
    sequence: envelope.sequence,
    outcome: result.outcome,
    duplicate: result.duplicate,
  });
  if (result.after) await afterCommit(result.after, opts.baseUrl);
  return { duplicate: result.duplicate, outcome: result.outcome, leadId: result.leadId, createdLead: result.createdLead };
}

// ── Applying ────────────────────────────────────────────────────────────────

async function apply(
  tx: Prisma.TransactionClient,
  event: DesmaLearnEvent,
  learner: LearnerRow | null,
  masters: LeadMasters | null,
  now: Date,
): Promise<Applied> {
  const { envelope, data } = event;
  if (data.type === "lead.requested") return applyLeadRequested(tx, envelope, data, learner, masters!, now);

  // A change or a withdrawal for a learner we hold nothing for: taken, and
  // nothing applied (its lead may have been dead-lettered, or cancelled by the
  // withdrawal itself).
  if (!learner) return { outcome: "unknown_learner", leadId: null, createdLead: false, after: null };

  if (data.type === "consent.changed") {
    const reported = data.consent?.channels ?? [];
    const { allowed, stopped } = nextChannels(learner, reported);
    const held = await syncStamps(tx, learner.lead, allowed, learner.heldChannels, now);
    if (learner.lead && data.consent) await applyContact(tx, learner.lead, data.contact, isOwnLead(learner), false);
    await tx.desmaLearnLearner.update({
      where: { id: learner.id },
      data: {
        lastSequence: envelope.sequence,
        channels: reported,
        stoppedChannels: stopped,
        heldChannels: held,
        ...(data.consent ? consentFields(data.consent, envelope.occurredAt) : { consent: undefined }),
      },
    });
    if (learner.lead) {
      await timeline(tx, learner.lead.id, data.consent ? changedSummary(allowed, data.changedChannels) : unreadableSummary(allowed), {
        event: envelope.type,
        sequence: envelope.sequence,
        channels: reported,
        changedChannels: data.changedChannels,
        allowed,
        noticeVersion: latestLogRow(data.consent, ["granted", "changed"])?.noticeVersion ?? null,
      });
    }
    return { outcome: "applied", leadId: learner.leadId, createdLead: false, after: null };
  }

  // consent.withdrawn
  const reported = data.remainingChannels;
  const { allowed, stopped } = nextChannels(learner, reported);
  const held = await syncStamps(tx, learner.lead, allowed, learner.heldChannels, now);
  const withdrawal = latestLogRow(data.consent, ["withdrawn"]);
  await tx.desmaLearnLearner.update({
    where: { id: learner.id },
    data: {
      lastSequence: envelope.sequence,
      channels: reported,
      stoppedChannels: stopped,
      heldChannels: held,
      withdrawnAt: withdrawal ? new Date(withdrawal.at) : envelope.occurredAt,
      ...(data.consent ? { consent: data.consent as unknown as Prisma.InputJsonValue } : {}),
    },
  });
  if (learner.lead) {
    await timeline(tx, learner.lead.id, withdrawnSummary(data.withdrawnChannels, data.via, allowed, data.readAsAll), {
      event: envelope.type,
      sequence: envelope.sequence,
      withdrawnChannels: data.withdrawnChannels,
      remainingChannels: reported,
      via: data.via,
      allowed,
    });
  }
  return { outcome: "applied", leadId: learner.leadId, createdLead: false, after: null };
}

async function applyLeadRequested(
  tx: Prisma.TransactionClient,
  envelope: DesmaLearnEvent["envelope"],
  data: LeadRequestedData,
  learner: LearnerRow | null,
  masters: LeadMasters,
  now: Date,
): Promise<Applied> {
  // Under 18 without a verified parent's consent: no lead, no contact. A known
  // learner's existing lead is stopped on every channel.
  if (ageRule(data.consent) === "refused") {
    if (learner) {
      const { stopped } = nextChannels(learner, []);
      const held = await syncStamps(tx, learner.lead, [], learner.heldChannels, now);
      await tx.desmaLearnLearner.update({
        where: { id: learner.id },
        data: { lastSequence: envelope.sequence, channels: [], stoppedChannels: stopped, heldChannels: held, refusedAt: now },
      });
      if (learner.lead) await timeline(tx, learner.lead.id, REFUSED_SUMMARY, { event: envelope.type, sequence: envelope.sequence, allowed: [] });
    }
    logger.warn("desma_learn_refused_under_18", { eventId: envelope.id });
    return { outcome: "refused_under_18", leadId: learner?.leadId ?? null, createdLead: false, after: null };
  }

  const phone = data.contact.whatsapp ?? data.contact.call ?? null;
  const email = data.contact.email ?? null;
  const reported = data.consent.channels;
  const learnerData = {
    lastSequence: envelope.sequence,
    channels: reported,
    ...consentFields(data.consent, envelope.occurredAt),
    coverage: data.coverage ? (data.coverage as unknown as Prisma.InputJsonValue) : undefined,
    track: data.track,
    destination: data.destination,
    yearOfStudy: data.yearOfStudy,
    requestedFrom: data.requestedFrom ? (data.requestedFrom as unknown as Prisma.InputJsonValue) : undefined,
    refusedAt: null,
  };

  // 1. A learner we already have a lead for (they said yes, withdrew, and said
  //    yes again): that lead is updated, never a second one made.
  if (learner?.lead) {
    const { allowed, stopped } = nextChannels(learner, reported);
    await applyContact(tx, learner.lead, data.contact, isOwnLead(learner), true, data.name);
    const fresh = await tx.lead.findUniqueOrThrow({ where: { id: learner.lead.id }, select: LEAD_SELECT });
    const held = await syncStamps(tx, fresh, allowed, learner.heldChannels, now);
    await tx.desmaLearnLearner.update({
      where: { id: learner.id },
      data: { ...learnerData, stoppedChannels: stopped, heldChannels: held },
    });
    await timeline(tx, fresh.id, grantedSummary(allowed, learnerData.noticeVersion), grantMeta(envelope, data, allowed));
    return { outcome: "applied", leadId: fresh.id, createdLead: false, after: { kind: "re_inquiry", leadId: fresh.id, occurredAt: envelope.occurredAt } };
  }

  // 2. Someone already in the CRM (the same number, as either of a lead's two,
  //    or the same address): the normal dedupe — the learner is linked to the
  //    oldest such lead, which keeps its source, and it is a re-inquiry. A lead
  //    already linked to another learner is skipped (two learners, one phone).
  const emailKey = emailKeyOf(email);
  const identity: Prisma.LeadWhereInput[] = [];
  if (phone) identity.push({ phoneE164: phone }, { altPhoneE164: phone });
  if (emailKey) identity.push({ emailKey });
  const existing = identity.length
    ? await tx.lead.findFirst({
        where: { OR: identity, desmaLearn: { is: null } },
        orderBy: { createdAt: "asc" },
        select: LEAD_SELECT,
      })
    : null;

  let lead: LinkedLead;
  let createdLead = false;
  if (existing) {
    await applyContact(tx, existing, data.contact, false, true, data.name);
    lead = await tx.lead.findUniqueOrThrow({ where: { id: existing.id }, select: LEAD_SELECT });
  } else {
    // 3. A new lead, born unassigned: a Marketing Admin assigns it as any other.
    lead = await tx.lead.create({
      data: {
        candidateName: data.name ?? FALLBACK_LEAD_NAME,
        phone,
        phoneE164: phone,
        email,
        emailKey,
        dedupeKey: computeDedupeKey(email, phone),
        externalKey: leadExternalKey(envelope.learnerId),
        sourceId: masters.sourceId,
        statusId: masters.statusId,
        subStatusId: masters.subStatusId,
        subStatusSince: masters.subStatusId ? now : null,
      },
      select: LEAD_SELECT,
    });
    createdLead = true;
    await tx.leadActivity.create({
      data: {
        leadId: lead.id,
        type: "LEAD_CREATED",
        summary: "Created from DESMA LEARN: the learner asked for a counsellor call",
        metadata: { channel: "desma_learn", eventId: envelope.id },
      },
    });
  }

  const stopped = stopsStillPending(learner?.stoppedChannels ?? [], reported);
  const allowed = allowedChannels({ channels: reported, stoppedChannels: stopped });
  const held = await syncStamps(tx, lead, allowed, learner?.heldChannels ?? [], now);
  if (learner) {
    await tx.desmaLearnLearner.update({
      where: { id: learner.id },
      data: { ...learnerData, leadId: lead.id, stoppedChannels: stopped, heldChannels: held },
    });
  } else {
    await tx.desmaLearnLearner.create({
      data: { id: envelope.learnerId, ...learnerData, leadId: lead.id, stoppedChannels: stopped, heldChannels: held },
    });
  }
  await timeline(tx, lead.id, grantedSummary(allowed, learnerData.noticeVersion), grantMeta(envelope, data, allowed));
  return {
    outcome: "applied",
    leadId: lead.id,
    createdLead,
    after: createdLead
      ? { kind: "new_lead", leadId: lead.id, name: lead.candidateName, allowed }
      : { kind: "re_inquiry", leadId: lead.id, occurredAt: envelope.occurredAt },
  };
}

// ── Pieces ──────────────────────────────────────────────────────────────────

function isOwnLead(learner: LearnerRow): boolean {
  return !!learner.lead && learner.lead.externalKey === leadExternalKey(learner.id);
}

/** The allowed channels once DESMA LEARN reports `reported`, and which of DesGro's own stops still stand. */
function nextChannels(learner: Pick<LearnerRow, "stoppedChannels">, reported: readonly Channel[]): { allowed: Channel[]; stopped: Channel[] } {
  const stopped = stopsStillPending(learner.stoppedChannels, reported);
  return { allowed: allowedChannels({ channels: reported, stoppedChannels: stopped }), stopped };
}

function consentFields(consent: ConsentRecord, fallbackAt: Date) {
  const grant = latestLogRow(consent, ["granted", "changed"]);
  return {
    purposes: consent.purposes,
    ageBasis: consent.ageBasis,
    parentVerifier: consent.parentConsent?.verifier ?? null,
    parentVerifiedAt: consent.parentConsent ? new Date(consent.parentConsent.verifiedAt) : null,
    noticeVersion: grant?.noticeVersion ?? null,
    noticeLanguage: grant?.language ?? null,
    consentedAt: grant ? new Date(grant.at) : fallbackAt,
    consent: consent as unknown as Prisma.InputJsonValue,
  };
}

/**
 * Bring the lead's opt-out stamps into line with the allowed channels (see
 * planStamps), and return which stamps this hand-off now holds.
 */
async function syncStamps(
  tx: Prisma.TransactionClient,
  lead: Pick<LinkedLead, "id" | "whatsappOptedOutAt" | "emailOptedOutAt"> | null,
  allowed: readonly Channel[],
  held: readonly string[],
  now: Date,
): Promise<Channel[]> {
  if (!lead) return (["whatsapp", "email"] as const).filter((c) => held.includes(c));
  const plan = planStamps({ allowed, held, lead, now });
  if (Object.keys(plan.data).length > 0) await tx.lead.update({ where: { id: lead.id }, data: plan.data });
  return plan.held;
}

/**
 * Put the learner's contact details on the lead. On the lead this hand-off made
 * they replace what was there (DESMA LEARN is the only source of them); on a
 * lead the learner was matched to they only fill a blank, so nothing a
 * consultant typed is overwritten.
 */
async function applyContact(
  tx: Prisma.TransactionClient,
  lead: LinkedLead,
  contact: Contact,
  own: boolean,
  replaceName: boolean,
  name?: string | null,
): Promise<void> {
  const phone = contact.whatsapp ?? contact.call ?? null;
  const email = contact.email ?? null;
  const data: Prisma.LeadUpdateInput = {};
  if (own) {
    if (phone && phone !== lead.phoneE164) Object.assign(data, { phone, phoneE164: phone });
    if (email && emailKeyOf(email) !== emailKeyOf(lead.email)) Object.assign(data, { email, emailKey: emailKeyOf(email) });
    if (replaceName && name && name !== lead.candidateName) data.candidateName = name;
  } else {
    if (phone && !lead.phoneE164) Object.assign(data, { phone, phoneE164: phone });
    else if (phone && phone !== lead.phoneE164 && phone !== lead.altPhoneE164 && !lead.altPhoneE164) {
      Object.assign(data, { altPhone: phone, altPhoneE164: phone });
    }
    if (email && !lead.email) Object.assign(data, { email, emailKey: emailKeyOf(email) });
  }
  if (Object.keys(data).length === 0) return;
  const nextEmail = "email" in data ? (data.email as string) : lead.email;
  const nextPhone = "phoneE164" in data ? (data.phoneE164 as string) : lead.phoneE164;
  data.dedupeKey = computeDedupeKey(nextEmail, nextPhone);
  await tx.lead.update({ where: { id: lead.id }, data });
}

/** A consent entry on the lead's timeline. Never holds a contact detail. */
async function timeline(tx: Prisma.TransactionClient, leadId: string, summary: string, metadata: Record<string, unknown>): Promise<void> {
  await tx.leadActivity.create({
    data: { leadId, type: CONSENT_ACTIVITY, summary, metadata: { source: "desma_learn", ...metadata } as Prisma.InputJsonValue },
  });
}

function grantMeta(envelope: DesmaLearnEvent["envelope"], data: LeadRequestedData, allowed: Channel[]): Record<string, unknown> {
  const grant = latestLogRow(data.consent, ["granted", "changed"]);
  return {
    event: envelope.type,
    sequence: envelope.sequence,
    channels: data.consent.channels,
    allowed,
    purposes: data.consent.purposes,
    noticeVersion: grant?.noticeVersion ?? null,
    language: grant?.language ?? null,
    ageBasis: data.consent.ageBasis,
  };
}

function unreadableSummary(allowed: Channel[]): string {
  return `DESMA LEARN: a consent change arrived that could not be read, so every channel is stopped until the next one. ${contactNowLine(allowed)}`;
}

// ── After the commit ────────────────────────────────────────────────────────

async function afterCommit(after: NonNullable<After>, baseUrl?: string): Promise<void> {
  try {
    if (after.kind === "new_lead") {
      const admins = await marketingAdminUserIds();
      if (admins.length === 0) return;
      await prisma.crmNotification.createMany({
        data: admins.map((userId) => ({
          userId,
          kind: NOTIFICATION_KIND,
          title: "New DESMA LEARN lead",
          body: `${after.name} asked for a counsellor call in DESMA LEARN. Contact only by ${channelList(after.allowed)}. Assign a consultant.`,
          linkUrl: `/crm/leads/${after.leadId}`,
          leadId: after.leadId,
        })),
      });
      return;
    }
    const ctx = await resolveReInquiryContext();
    const outcome = await recordReInquiry({ leadId: after.leadId, source: LEAD_SOURCE_LABEL, campaign: null, occurredAt: after.occurredAt }, ctx);
    if (outcome) await notifySupervisorOfReInquiries([outcome], ctx, baseUrl);
  } catch (e) {
    logger.warn("desma_learn_after_commit_failed", { kind: after.kind, leadId: after.leadId, ...safeError(e) });
  }
}
