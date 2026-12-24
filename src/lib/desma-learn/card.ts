/**
 * What the lead page's DESMA LEARN card shows: where the lead came from, what
 * the learner agreed to and when, what they withdrew, and the readiness
 * COVERAGE they brought (questions answered per area — never a score, a level
 * or a prediction, CRM-HANDOFF.md).
 */
import { prisma } from "../prisma";
import { allowedChannels } from "./consent";
import { CHANNELS, leadExternalKey, readConsent, type Channel, type ReadinessCoverage } from "./events";
import type { DesmaLearnRule } from "./guards";

export type DesmaLearnCardDTO = {
  /** What the learner agreed to, as DESMA LEARN last said. */
  consented: Channel[];
  /** What the learner agrees to now (consented, less anything stopped here). */
  allowed: Channel[];
  /**
   * What DesGro may use on this lead's number and address now (guards.ts, the
   * same rule every sender checks). The same as `allowed` on the lead DESMA
   * LEARN made; on a lead the learner was matched to, everything but what they
   * withdrew or DesGro stopped (consent.ts, usableAt).
   */
  usable: Channel[];
  /** The learner was linked to a lead that was already in the CRM. */
  matched: boolean;
  /** The learner's name and contact details as DESMA LEARN last sent them. */
  learnerName: string | null;
  learnerPhone: string | null;
  learnerEmail: string | null;
  /**
   * A matched lead, and the learner's DESMA LEARN number or address was not
   * already on it when it was matched: that detail is kept here (never copied
   * onto the lead) and may be used only for the channels marked Agreed.
   */
  tickedOnlyDetails: boolean;
  /** Stopped in DesGro, waiting for DESMA LEARN to confirm. */
  stopped: Channel[];
  /** Never agreed to in DESMA LEARN, and stopped on this (matched) lead in DesGro. */
  stoppedHere: Channel[];
  /** Agreed to at some point and since withdrawn. */
  withdrawn: Channel[];
  purposes: string[];
  consentedAt: string | null;
  noticeVersion: string | null;
  noticeLanguage: string | null;
  ageBasis: string | null;
  /** Under 18 with a verified parent's consent. */
  parentVerified: boolean;
  withdrawnAt: string | null;
  refusedAt: string | null;
  coverage: ReadinessCoverage | null;
  track: string | null;
  destination: string | null;
  yearOfStudy: string | null;
  /** The newest withdrawals sent (or still being sent) to DESMA LEARN. */
  withdrawals: { id: string; channels: string[]; reason: string; status: string; attempts: number; createdAt: string; sentAt: string | null }[];
};

function readCoverage(v: unknown): ReadinessCoverage | null {
  if (!v || typeof v !== "object") return null;
  const c = v as Partial<ReadinessCoverage>;
  if (typeof c.perAreaNeeded !== "number" || typeof c.areasNeeded !== "number" || typeof c.areasWithEnoughEvidence !== "number") return null;
  return {
    track: typeof c.track === "string" ? c.track : null,
    perAreaNeeded: c.perAreaNeeded,
    areasNeeded: c.areasNeeded,
    areasWithEnoughEvidence: c.areasWithEnoughEvidence,
    areas: Array.isArray(c.areas)
      ? c.areas.filter((a): a is { area: string; answered: number } => !!a && typeof a.area === "string" && typeof a.answered === "number")
      : [],
  };
}

/**
 * The card for this lead, or null when no DESMA LEARN learner is linked to it.
 * `rule` is the lead's own (guards.ts desmaLearnRule, for its id, number and
 * address), so the card says what every sender will do.
 */
export async function loadDesmaLearnCard(leadId: string, rule: DesmaLearnRule): Promise<DesmaLearnCardDTO | null> {
  const learner = await prisma.desmaLearnLearner.findUnique({
    where: { leadId },
    select: {
      id: true,
      channels: true,
      stoppedChannels: true,
      deniedChannels: true,
      name: true,
      phoneE164: true,
      email: true,
      emailKey: true,
      sharedPhoneE164: true,
      sharedEmailKey: true,
      lead: { select: { externalKey: true } },
      purposes: true,
      ageBasis: true,
      parentVerifier: true,
      parentVerifiedAt: true,
      noticeVersion: true,
      noticeLanguage: true,
      consentedAt: true,
      withdrawnAt: true,
      refusedAt: true,
      consent: true,
      coverage: true,
      track: true,
      destination: true,
      yearOfStudy: true,
      withdrawals: {
        orderBy: { createdAt: "desc" },
        take: 5,
        select: { id: true, channels: true, reason: true, status: true, attempts: true, createdAt: true, sentAt: true },
      },
    },
  });
  if (!learner) return null;
  const consented = CHANNELS.filter((c) => learner.channels.includes(c));
  const record = readConsent(learner.consent);
  const ever = new Set<string>(consented);
  for (const row of record?.log ?? []) if (row.action !== "withdrawn") row.channels.forEach((c) => ever.add(c));
  const matched = !!learner.lead && learner.lead.externalKey !== leadExternalKey(learner.id);
  const newPhone = !!learner.phoneE164 && learner.phoneE164 !== learner.sharedPhoneE164;
  const newEmail = !!learner.emailKey && learner.emailKey !== learner.sharedEmailKey;
  const denied = CHANNELS.filter((c) => learner.deniedChannels.includes(c) && !consented.includes(c));
  return {
    consented,
    allowed: allowedChannels(learner),
    usable: rule.allowed,
    matched,
    learnerName: learner.name,
    learnerPhone: learner.phoneE164,
    learnerEmail: learner.email,
    tickedOnlyDetails: matched && (newPhone || newEmail),
    stopped: CHANNELS.filter((c) => learner.stoppedChannels.includes(c) && consented.includes(c)),
    stoppedHere: denied.filter((c) => !ever.has(c)),
    withdrawn: CHANNELS.filter((c) => ever.has(c) && !consented.includes(c)),
    purposes: learner.purposes,
    consentedAt: learner.consentedAt?.toISOString() ?? null,
    noticeVersion: learner.noticeVersion,
    noticeLanguage: learner.noticeLanguage,
    ageBasis: learner.ageBasis,
    parentVerified: learner.ageBasis === "parent-consent" && !!learner.parentVerifier && !!learner.parentVerifiedAt,
    withdrawnAt: learner.withdrawnAt?.toISOString() ?? null,
    refusedAt: learner.refusedAt?.toISOString() ?? null,
    coverage: readCoverage(learner.coverage),
    track: learner.track,
    destination: learner.destination,
    yearOfStudy: learner.yearOfStudy,
    withdrawals: learner.withdrawals.map((w) => ({
      id: w.id,
      channels: w.channels,
      reason: w.reason,
      status: w.status,
      attempts: w.attempts,
      createdAt: w.createdAt.toISOString(),
      sentAt: w.sentAt?.toISOString() ?? null,
    })),
  };
}
