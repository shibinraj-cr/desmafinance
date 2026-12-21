/**
 * Applying one DESMA LEARN event (already signature-checked and read by
 * events.ts) to the CRM. CRM-HANDOFF.md is the contract; DESMA_LEARN.md says
 * what DesGro does with it.
 *
 * One transaction per event, holding a lock on the learner, so a learner's
 * events are applied one at a time and in order:
 *
 *   1. A key already stored is a repeat: answered, never applied again.
 *   2. An event older than one already applied for this learner (or than any
 *      withdrawal already received) is stale: stored and ignored (a late
 *      retry, or a dead-lettered event re-sent with --retry-dead).
 *   3. Otherwise it is applied, the lead's opt-out stamps are brought into line
 *      with what may be used (consent.ts, usableChannels), the timeline says
 *      what changed, and the event is stored with what was done.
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
  nextDenied,
  planStamps,
  stopsStillPending,
  usableChannels,
  withdrawnSummary,
} from "./consent";
import {
  LEAD_SOURCE_CODE,
  LEAD_SOURCE_LABEL,
  ageRule,
  channelList,
  inChannelOrder,
  latestLogRow,
  leadExternalKey,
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

export { leadExternalKey };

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
  deniedChannels: true,
  phoneE164: true,
  lead: { select: LEAD_SELECT },
} satisfies Prisma.DesmaLearnLearnerSelect;
type LearnerRow = Prisma.DesmaLearnLearnerGetPayload<{ select: typeof LEARNER_SELECT }>;

/** Outcomes that make an older event of the same learner stale (see the check in ingestDesmaLearnEvent). */
const BINDING_OUTCOMES: IngestOutcome[] = ["applied", "refused_under_18"];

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
      // A later event already stored for this learner makes this one stale
      // when that later one was applied (or refused as under 18), or when it is
      // a withdrawal, whatever became of it. The last rule holds even with no
      // lead yet: a withdrawal that arrived first is never undone by its older
      // lead arriving late, whose consent.channels may still list the
      // withdrawn channel. A later change that could not be applied (it came
      // before the learner's lead, which was dead-lettered and re-sent with
      // --retry-dead) does not make the lead stale: a change only adds a
      // channel or changes a detail, so applying the older lead never allows
      // more contact than the learner agreed to ("ignore it if a later one was
      // applied", CRM-HANDOFF.md).
      const newer = await tx.desmaLearnEvent.findFirst({
        where: {
          learnerId: envelope.learnerId,
          sequence: { gte: envelope.sequence },
          OR: [{ outcome: { in: BINDING_OUTCOMES } }, { type: "consent.withdrawn" }],
        },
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
  const own = isOwnLead(learner);

  if (data.type === "consent.changed") {
    // The age rule holds for every event that could switch contact on, not
    // only a new lead. The app never sends a change for an unverified minor;
    // if one arrives anyway it stops everything, as a refused lead does.
    if (data.consent && ageRule(data.consent) === "refused") return refuse(tx, envelope, learner, now);

    const reported = data.channels;
    const { stopped } = nextChannels(learner, reported);
    // An unreadable change leaves what was withdrawn as it was: it stops
    // everything by itself (no channel reported), until the next one.
    const denied = data.consent
      ? nextDenied({ denied: learner.deniedChannels, previous: learner.channels, reported })
      : inChannelOrder(learner.deniedChannels);
    const usable = usableChannels({ channels: reported, stoppedChannels: stopped, deniedChannels: denied }, own);
    const held = await syncStamps(tx, learner.lead, usable, learner.heldChannels, now);
    if (learner.lead && data.consent) await applyContact(tx, learner.lead, data.contact, own, { previousPhone: learner.phoneE164 });
    await tx.desmaLearnLearner.update({
      where: { id: learner.id },
      data: {
        lastSequence: envelope.sequence,
        channels: reported,
        stoppedChannels: stopped,
        deniedChannels: denied,
        heldChannels: held,
        ...(data.consent ? { ...contactFields(data.contact), ...consentFields(data.consent, envelope.occurredAt) } : {}),
      },
    });
    if (learner.lead) {
      await timeline(tx, learner.lead.id, data.consent ? changedSummary(usable, data.changedChannels) : unreadableSummary(usable), {
        event: envelope.type,
        sequence: envelope.sequence,
        channels: reported,
        changedChannels: data.changedChannels,
        allowed: usable,
        noticeVersion: latestLogRow(data.consent, ["granted", "changed"])?.noticeVersion ?? null,
      });
    }
    return { outcome: "applied", leadId: learner.leadId, createdLead: false, after: null };
  }

  // consent.withdrawn
  const reported = data.remainingChannels;
  const { stopped } = nextChannels(learner, reported);
  const denied = nextDenied({ denied: learner.deniedChannels, previous: learner.channels, reported, withdrawn: data.withdrawnChannels });
  const usable = usableChannels({ channels: reported, stoppedChannels: stopped, deniedChannels: denied }, own);
  const held = await syncStamps(tx, learner.lead, usable, learner.heldChannels, now);
  const withdrawal = latestLogRow(data.consent, ["withdrawn"]);
  await tx.desmaLearnLearner.update({
    where: { id: learner.id },
    data: {
      lastSequence: envelope.sequence,
      channels: reported,
      stoppedChannels: stopped,
      deniedChannels: denied,
      heldChannels: held,
      withdrawnAt: withdrawal ? new Date(withdrawal.at) : envelope.occurredAt,
      ...(data.consent ? { consent: data.consent as unknown as Prisma.InputJsonValue } : {}),
    },
  });
  if (learner.lead) {
    await timeline(tx, learner.lead.id, withdrawnSummary(data.withdrawnChannels, data.via, usable, data.readAsAll), {
      event: envelope.type,
      sequence: envelope.sequence,
      withdrawnChannels: data.withdrawnChannels,
      remainingChannels: reported,
      via: data.via,
      allowed: usable,
    });
  }
  return { outcome: "applied", leadId: learner.leadId, createdLead: false, after: null };
}

/**
 * Under 18 without a verified parent's consent: no lead, no contact. A known
 * learner's lead is stopped on every channel, whatever lead it is.
 */
async function refuse(
  tx: Prisma.TransactionClient,
  envelope: DesmaLearnEvent["envelope"],
  learner: LearnerRow | null,
  now: Date,
): Promise<Applied> {
  if (learner) {
    const { stopped } = nextChannels(learner, []);
    const held = await syncStamps(tx, learner.lead, [], learner.heldChannels, now);
    await tx.desmaLearnLearner.update({
      where: { id: learner.id },
      data: { lastSequence: envelope.sequence, channels: [], stoppedChannels: stopped, heldChannels: held, refusedAt: now },
    });
    if (learner.lead) await timeline(tx, learner.lead.id, REFUSED_SUMMARY, { event: envelope.type, sequence: envelope.sequence, allowed: [] });
  }
  logger.warn("desma_learn_refused_under_18", { eventId: envelope.id, type: envelope.type });
  return { outcome: "refused_under_18", leadId: learner?.leadId ?? null, createdLead: false, after: null };
}

async function applyLeadRequested(
  tx: Prisma.TransactionClient,
  envelope: DesmaLearnEvent["envelope"],
  data: LeadRequestedData,
  learner: LearnerRow | null,
  masters: LeadMasters,
  now: Date,
): Promise<Applied> {
  if (ageRule(data.consent) === "refused") return refuse(tx, envelope, learner, now);

  const phone = data.contact.whatsapp ?? data.contact.call ?? null;
  const email = data.contact.email ?? null;
  const reported = data.channels;
  const stopped = stopsStillPending(learner?.stoppedChannels ?? [], reported);
  const denied = nextDenied({ denied: learner?.deniedChannels ?? [], previous: learner?.channels ?? [], reported });
  const learnerData = {
    lastSequence: envelope.sequence,
    channels: reported,
    stoppedChannels: stopped,
    deniedChannels: denied,
    ...(data.name ? { name: data.name } : {}),
    ...contactFields(data.contact),
    ...consentFields(data.consent, envelope.occurredAt),
    coverage: data.coverage ? (data.coverage as unknown as Prisma.InputJsonValue) : undefined,
    track: data.track,
    destination: data.destination,
    yearOfStudy: data.yearOfStudy,
    requestedFrom: data.requestedFrom ? (data.requestedFrom as unknown as Prisma.InputJsonValue) : undefined,
    refusedAt: null,
  };
  // A later change reached DesGro first and could not be applied (its learner
  // was not known yet): say so, since the details here are the request's.
  const overtaken = await tx.desmaLearnEvent.findFirst({
    where: { learnerId: envelope.learnerId, sequence: { gt: envelope.sequence }, outcome: "unknown_learner" },
    select: { sequence: true },
  });
  const note = overtaken ? ` ${OVERTAKEN_NOTE}` : "";

  // 1. A learner we already have a lead for (they said yes, withdrew, and said
  //    yes again): that lead is updated, never a second one made.
  if (learner?.lead) {
    const own = isOwnLead(learner);
    await applyContact(tx, learner.lead, data.contact, own, { name: data.name, previousPhone: learner.phoneE164 });
    const fresh = await tx.lead.findUniqueOrThrow({ where: { id: learner.lead.id }, select: LEAD_SELECT });
    const usable = usableChannels({ channels: reported, stoppedChannels: stopped, deniedChannels: denied }, own);
    const held = await syncStamps(tx, fresh, usable, learner.heldChannels, now);
    await tx.desmaLearnLearner.update({ where: { id: learner.id }, data: { ...learnerData, heldChannels: held } });
    await timeline(tx, fresh.id, grantedSummary(usable, learnerData.noticeVersion) + note, grantMeta(envelope, data, usable));
    return { outcome: "applied", leadId: fresh.id, createdLead: false, after: { kind: "re_inquiry", leadId: fresh.id, occurredAt: envelope.occurredAt } };
  }

  // 2. Someone already in the CRM (the same number, as either of a lead's two,
  //    or the same address): the normal dedupe — the learner is linked to the
  //    oldest such lead, which keeps its source, and it is a re-inquiry. A lead
  //    already linked to another learner is skipped (two learners, one phone).
  //    The person's existing relationship stands: only what the learner
  //    withdraws later is held back on it (consent.ts, usableChannels).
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
    await applyContact(tx, existing, data.contact, false, { previousPhone: learner?.phoneE164 ?? null });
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

  const usable = usableChannels({ channels: reported, stoppedChannels: stopped, deniedChannels: denied }, createdLead);
  const held = await syncStamps(tx, lead, usable, learner?.heldChannels ?? [], now);
  if (learner) {
    await tx.desmaLearnLearner.update({ where: { id: learner.id }, data: { ...learnerData, leadId: lead.id, heldChannels: held } });
  } else {
    await tx.desmaLearnLearner.create({ data: { id: envelope.learnerId, ...learnerData, leadId: lead.id, heldChannels: held } });
  }
  const matched = createdLead ? "" : ` ${MATCHED_NOTE}`;
  await timeline(tx, lead.id, grantedSummary(usable, learnerData.noticeVersion) + matched + note, grantMeta(envelope, data, usable));
  return {
    outcome: "applied",
    leadId: lead.id,
    createdLead,
    after: createdLead
      ? { kind: "new_lead", leadId: lead.id, name: lead.candidateName, allowed: usable }
      : { kind: "re_inquiry", leadId: lead.id, occurredAt: envelope.occurredAt },
  };
}

// ── Pieces ──────────────────────────────────────────────────────────────────

const OVERTAKEN_NOTE =
  "A later change from DESMA LEARN reached DesGro before this request and could not be applied, so the details here are the request's; the learner's next change brings them up to date.";
const MATCHED_NOTE =
  "Linked to this existing lead (same number or email): channels the learner did not tick in DESMA LEARN keep this lead's usual rules; any they withdraw are stopped here.";

/** The lead DESMA LEARN made for this learner (or none at all), rather than an existing lead it was matched to. */
function isOwnLead(learner: Pick<LearnerRow, "id" | "lead">): boolean {
  return !learner.lead || learner.lead.externalKey === leadExternalKey(learner.id);
}

/** The allowed channels once DESMA LEARN reports `reported`, and which of DesGro's own stops still stand. */
function nextChannels(learner: Pick<LearnerRow, "stoppedChannels">, reported: readonly Channel[]): { allowed: Channel[]; stopped: Channel[] } {
  const stopped = stopsStillPending(learner.stoppedChannels, reported);
  return { allowed: allowedChannels({ channels: reported, stoppedChannels: stopped }), stopped };
}

/** The learner's own contact details, as last sent (a missing one keeps the last known). */
function contactFields(contact: Contact): { phoneE164?: string; email?: string } {
  const phone = contact.whatsapp ?? contact.call;
  return { ...(phone ? { phoneE164: phone } : {}), ...(contact.email ? { email: contact.email } : {}) };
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
 * Bring the lead's opt-out stamps into line with the usable channels (see
 * planStamps), and return which stamps this hand-off now holds.
 */
async function syncStamps(
  tx: Prisma.TransactionClient,
  lead: Pick<LinkedLead, "id" | "whatsappOptedOutAt" | "emailOptedOutAt"> | null,
  usable: readonly Channel[],
  held: readonly string[],
  now: Date,
): Promise<Channel[]> {
  if (!lead) return (["whatsapp", "email"] as const).filter((c) => held.includes(c));
  const plan = planStamps({ usable, held, lead, now });
  if (Object.keys(plan.data).length > 0) await tx.lead.update({ where: { id: lead.id }, data: plan.data });
  return plan.held;
}

/**
 * Put the learner's contact details on the lead. On the lead this hand-off made
 * they replace what was there (DESMA LEARN is the only source of them); on a
 * lead the learner was matched to they fill a blank, or replace the second
 * number when it holds the learner's previous DESMA LEARN number, so nothing a
 * consultant typed is overwritten. The learner's current details are always on
 * the DESMA LEARN card as well.
 */
async function applyContact(
  tx: Prisma.TransactionClient,
  lead: LinkedLead,
  contact: Contact,
  own: boolean,
  opts: { name?: string | null; previousPhone?: string | null } = {},
): Promise<void> {
  const phone = contact.whatsapp ?? contact.call ?? null;
  const email = contact.email ?? null;
  const data: Prisma.LeadUpdateInput = {};
  if (own) {
    if (phone && phone !== lead.phoneE164) Object.assign(data, { phone, phoneE164: phone });
    if (email && emailKeyOf(email) !== emailKeyOf(lead.email)) Object.assign(data, { email, emailKey: emailKeyOf(email) });
    if (opts.name && opts.name !== lead.candidateName) data.candidateName = opts.name;
  } else {
    if (phone && !lead.phoneE164) Object.assign(data, { phone, phoneE164: phone });
    else if (phone && phone !== lead.phoneE164 && phone !== lead.altPhoneE164) {
      const altIsTheirs = !lead.altPhoneE164 || (!!opts.previousPhone && lead.altPhoneE164 === opts.previousPhone);
      if (altIsTheirs) Object.assign(data, { altPhone: phone, altPhoneE164: phone });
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
    channels: data.channels,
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
    // Never revived into Re-Marketing: the learner agreed to a counsellor call,
    // not to marketing, and that stage starts the marketing drip. The usual
    // re-inquiry task still goes to the lead's consultant.
    const ctx = { ...(await resolveReInquiryContext()), reMarketingStatusId: null };
    const outcome = await recordReInquiry({ leadId: after.leadId, source: LEAD_SOURCE_LABEL, campaign: null, occurredAt: after.occurredAt }, ctx);
    if (outcome) await notifySupervisorOfReInquiries([outcome], ctx, baseUrl);
  } catch (e) {
    logger.warn("desma_learn_after_commit_failed", { kind: after.kind, leadId: after.leadId, ...safeError(e) });
  }
}
