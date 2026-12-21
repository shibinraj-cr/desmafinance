/**
 * The checks a sender makes before contacting someone who came from DESMA
 * LEARN. Contact only by the channels the learner ticked, and never by one
 * they withdrew (India's DPDP Act, and CRM-HANDOFF.md, "What a yes does").
 *
 * Automated senders are already held back by the lead's opt-out stamps (see
 * consent.ts). These checks cover what a person does by hand — a WhatsApp from
 * the inbox or the lead page, a wa.me chat, a call link on any list — where no
 * stamp was ever consulted before, because a WhatsApp STOP only ever meant "no
 * marketing".
 *
 * Which channels a learner allows depends on their lead (consent.ts,
 * usableChannels): on the lead DESMA LEARN made, only what they ticked; on an
 * existing lead they were matched to, everything but what they withdrew.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { usableChannels } from "./consent";
import { CHANNELS, channelList, leadExternalKey, type Channel } from "./events";

export type DesmaLearnRule = {
  /** The channels DesGro may use for this person now. */
  allowed: Channel[];
};

const RULE_SELECT = {
  id: true,
  leadId: true,
  channels: true,
  stoppedChannels: true,
  deniedChannels: true,
  phoneE164: true,
  lead: { select: { externalKey: true, phoneE164: true, altPhoneE164: true } },
} satisfies Prisma.DesmaLearnLearnerSelect;
type RuleLearner = Prisma.DesmaLearnLearnerGetPayload<{ select: typeof RULE_SELECT }>;

/** One learner's usable channels, for contact on `phoneE164` (when known). */
function usableFor(l: RuleLearner, phoneE164: string | null | undefined): Channel[] {
  const own = !l.lead || l.lead.externalKey === leadExternalKey(l.id);
  const usable = usableChannels(l, own);
  // On the learner's own lead, only the number they gave DESMA LEARN may be
  // called or WhatsApped: not the number they replaced in Me › Privacy (it may
  // be someone else's now), nor one typed in by hand.
  if (own && phoneE164 && l.phoneE164 && phoneE164 !== l.phoneE164) return usable.filter((c) => c === "email");
  return usable;
}

type Query = { leadId?: string | null; phoneE164?: string | null };

/** The learners linked to a lead, or holding a number (as theirs, or as either number of their lead). */
async function learnersFor(queries: readonly Query[]): Promise<RuleLearner[]> {
  const leadIds = Array.from(new Set(queries.map((q) => q.leadId).filter((v): v is string => !!v)));
  const phones = Array.from(new Set(queries.map((q) => q.phoneE164).filter((v): v is string => !!v)));
  const or: Prisma.DesmaLearnLearnerWhereInput[] = [];
  if (leadIds.length) or.push({ leadId: { in: leadIds } });
  if (phones.length) {
    or.push({ phoneE164: { in: phones } });
    or.push({ lead: { is: { OR: [{ phoneE164: { in: phones } }, { altPhoneE164: { in: phones } }] } } });
  }
  if (or.length === 0) return [];
  return prisma.desmaLearnLearner.findMany({ where: { OR: or }, select: RULE_SELECT });
}

function matches(l: RuleLearner, q: Query): boolean {
  if (q.leadId && l.leadId === q.leadId) return true;
  const p = q.phoneE164;
  return !!p && (l.phoneE164 === p || l.lead?.phoneE164 === p || l.lead?.altPhoneE164 === p);
}

/** When several learners match, a channel is allowed only if every one of them allows it. */
function ruleFrom(learners: readonly RuleLearner[], q: Query): DesmaLearnRule | null {
  const hit = learners.filter((l) => matches(l, q));
  if (hit.length === 0) return null;
  return { allowed: CHANNELS.filter((c) => hit.every((l) => usableFor(l, q.phoneE164).includes(c))) };
}

/**
 * The DESMA LEARN rule for a lead, or for a phone number (any learner or lead
 * holding it, as either number). Null when no DESMA LEARN learner is involved.
 */
export async function desmaLearnRule(input: Query): Promise<DesmaLearnRule | null> {
  return ruleFrom(await learnersFor([input]), input);
}

/**
 * The same rule for many leads at once (a list page), in one query. Only leads
 * a DESMA LEARN learner is involved in are in the answer: lead id → the
 * channels that may be used. Every other lead is unaffected.
 */
export async function desmaLearnRules(leads: readonly { id: string; phoneE164: string | null }[]): Promise<Record<string, Channel[]>> {
  const queries = leads.map((l) => ({ leadId: l.id, phoneE164: l.phoneE164 }));
  const learners = await learnersFor(queries);
  const out: Record<string, Channel[]> = {};
  if (learners.length === 0) return out;
  for (const q of queries) {
    const rule = ruleFrom(learners, q);
    if (rule) out[q.leadId] = rule.allowed;
  }
  return out;
}

/** What a counsellor is told when a channel is not allowed. */
export function notConsentedMessage(channel: Channel, rule: DesmaLearnRule): string {
  const what = channel === "whatsapp" ? "WhatsApp on this number" : channel === "call" ? "a phone call on this number" : "email";
  const instead = rule.allowed.length ? ` Contact only by ${channelList(rule.allowed)}.` : " Do not contact them by any channel.";
  return `This DESMA LEARN learner has not agreed to ${what}, or withdrew it.${instead}`;
}

/** Null when this channel may be used for this lead or number; otherwise why not. */
export async function desmaLearnBlocks(channel: Channel, input: Query): Promise<string | null> {
  const rule = await desmaLearnRule(input);
  if (!rule || rule.allowed.includes(channel)) return null;
  return notConsentedMessage(channel, rule);
}
