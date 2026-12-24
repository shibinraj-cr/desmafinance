/**
 * The checks a sender makes before contacting someone who came from DESMA
 * LEARN. Contact only by the channels the learner ticked, and never by one
 * they withdrew (India's DPDP Act, and CRM-HANDOFF.md, "What a yes does").
 *
 * Automated senders are held back by the lead's opt-out stamps (see
 * consent.ts) and, per number and per address, by these same rules
 * (wa/send-policy.ts isPhoneOptedOut, email-consent.ts). These checks also
 * cover what a person does by hand — a WhatsApp from the inbox or the lead
 * page, a wa.me chat, a call or mail link on any list — where no stamp was
 * ever consulted before, because a WhatsApp STOP only ever meant "no
 * marketing".
 *
 * Which channels a learner allows depends on their lead and on the detail
 * being used (consent.ts, usableAt): on the lead DESMA LEARN made, only what
 * they ticked, on the number and address they gave; on an existing lead they
 * were matched to, everything but what they withdrew on that lead's own
 * details, and only what they ticked on the details they gave DESMA LEARN.
 *
 * A learner is involved in a lead, a number or an address when they are
 * linked to that lead, or the number is theirs or either of their lead's, or
 * the address is theirs or their lead's. A phone channel (WhatsApp, call) is
 * decided by the learners involved through the lead or the number; email by
 * every learner involved.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { emailKeyOf } from "../crm";
import { usableAt } from "./consent";
import { CHANNELS, MARKETING_PURPOSE, channelList, leadExternalKey, type Channel } from "./events";

export type DesmaLearnRule = {
  /** The channels DesGro may use for this person now. */
  allowed: Channel[];
  /** Every learner involved agreed to marketing (none has, today: DESMA LEARN asks only for a counsellor call). */
  marketing: boolean;
  /**
   * A learner is involved through the lead itself or its number, not only by
   * sharing its address. Only then are the lead's numbers a learner's to
   * rule: the 140/1600 calling rule is shown, DesGro Mobile gets no number,
   * and the referral WhatsApp share is held back. A lead that only shares a
   * learner's address keeps its numbers as they were; the rule then decides
   * email alone.
   */
  phoneInvolved: boolean;
};

/** What a list page, or DesGro Mobile, needs of a lead's rule. */
export type ContactRule = Pick<DesmaLearnRule, "allowed" | "phoneInvolved">;

const RULE_SELECT = {
  id: true,
  leadId: true,
  channels: true,
  stoppedChannels: true,
  deniedChannels: true,
  phoneE164: true,
  emailKey: true,
  sharedPhoneE164: true,
  sharedEmailKey: true,
  purposes: true,
  lead: { select: { externalKey: true, phoneE164: true, altPhoneE164: true, emailKey: true } },
} satisfies Prisma.DesmaLearnLearnerSelect;
type RuleLearner = Prisma.DesmaLearnLearnerGetPayload<{ select: typeof RULE_SELECT }>;

type Query = { leadId?: string | null; phoneE164?: string | null; email?: string | null };

/** The learners linked to a lead, or holding a number or an address (as theirs, or as their lead's). */
async function learnersFor(queries: readonly Query[]): Promise<RuleLearner[]> {
  const leadIds = Array.from(new Set(queries.map((q) => q.leadId).filter((v): v is string => !!v)));
  const phones = Array.from(new Set(queries.map((q) => q.phoneE164).filter((v): v is string => !!v)));
  const emailKeys = Array.from(new Set(queries.map((q) => emailKeyOf(q.email)).filter((v): v is string => !!v)));
  const or: Prisma.DesmaLearnLearnerWhereInput[] = [];
  if (leadIds.length) or.push({ leadId: { in: leadIds } });
  if (phones.length) {
    or.push({ phoneE164: { in: phones } });
    or.push({ lead: { is: { OR: [{ phoneE164: { in: phones } }, { altPhoneE164: { in: phones } }] } } });
  }
  if (emailKeys.length) {
    or.push({ emailKey: { in: emailKeys } });
    or.push({ lead: { is: { emailKey: { in: emailKeys } } } });
  }
  if (or.length === 0) return [];
  return prisma.desmaLearnLearner.findMany({ where: { OR: or }, select: RULE_SELECT });
}

function byLeadOrPhone(l: RuleLearner, q: Query): boolean {
  if (q.leadId && l.leadId === q.leadId) return true;
  const p = q.phoneE164;
  return !!p && (l.phoneE164 === p || l.lead?.phoneE164 === p || l.lead?.altPhoneE164 === p);
}

function byEmail(l: RuleLearner, key: string | null): boolean {
  return !!key && (l.emailKey === key || l.lead?.emailKey === key);
}

function usableFor(l: RuleLearner, at: { phoneE164: string | null; emailKey: string | null }): Channel[] {
  const own = !l.lead || l.lead.externalKey === leadExternalKey(l.id);
  return usableAt(l, own, at);
}

/** When several learners are involved, a channel is allowed only if every one of them allows it. */
function ruleFrom(learners: readonly RuleLearner[], q: Query): DesmaLearnRule | null {
  const key = emailKeyOf(q.email);
  const phoneSide = learners.filter((l) => byLeadOrPhone(l, q));
  const involved = learners.filter((l) => phoneSide.includes(l) || byEmail(l, key));
  if (involved.length === 0) return null;
  const at = { phoneE164: q.phoneE164 ?? null, emailKey: key };
  return {
    allowed: CHANNELS.filter((c) => (c === "email" ? involved : phoneSide).every((l) => usableFor(l, at).includes(c))),
    marketing: involved.every((l) => l.purposes.includes(MARKETING_PURPOSE)),
    phoneInvolved: phoneSide.length > 0,
  };
}

/**
 * The DESMA LEARN rule for a lead, or for a phone number or an address (any
 * learner or lead holding it). Pass a lead's number and address with its id,
 * so the rule is for the details that would be used. Null when no DESMA LEARN
 * learner is involved.
 */
export async function desmaLearnRule(input: Query): Promise<DesmaLearnRule | null> {
  return ruleFrom(await learnersFor([input]), input);
}

/**
 * The same rule for many leads at once (a list page), in one query. Only leads
 * a DESMA LEARN learner is involved in are in the answer: lead id → the
 * channels that may be used, and whether a learner is involved through the
 * lead or its number (ContactRule). Every other lead is unaffected.
 */
export async function desmaLearnRules(
  leads: readonly { id: string; phoneE164: string | null; email?: string | null }[],
): Promise<Record<string, ContactRule>> {
  const queries = leads.map((l) => ({ leadId: l.id, phoneE164: l.phoneE164, email: l.email ?? null }));
  const learners = await learnersFor(queries);
  const out: Record<string, ContactRule> = {};
  if (learners.length === 0) return out;
  for (const q of queries) {
    const rule = ruleFrom(learners, q);
    if (rule) out[q.leadId] = { allowed: rule.allowed, phoneInvolved: rule.phoneInvolved };
  }
  return out;
}

/**
 * Of these addresses, the match keys (emailKeyOf) a DESMA LEARN learner's
 * consent does not allow emailing: in any send, or — for a mass send such as
 * bulk email (`purpose` "marketing") — also every address of a learner whose
 * consent does not name marketing. One query.
 */
export async function desmaLearnEmailBarred(
  emails: readonly (string | null | undefined)[],
  purpose: "service" | "marketing",
): Promise<Set<string>> {
  const keys = Array.from(new Set(emails.map((e) => emailKeyOf(e)).filter((k): k is string => !!k)));
  const out = new Set<string>();
  if (keys.length === 0) return out;
  const learners = await learnersFor(keys.map((email) => ({ email })));
  if (learners.length === 0) return out;
  for (const key of keys) {
    const rule = ruleFrom(learners, { email: key });
    if (rule && (!rule.allowed.includes("email") || (purpose === "marketing" && !rule.marketing))) out.add(key);
  }
  return out;
}

/** What a counsellor is told when a channel is not allowed. */
export function notConsentedMessage(channel: Channel, rule: Pick<DesmaLearnRule, "allowed">): string {
  const what = channel === "whatsapp" ? "WhatsApp on this number" : channel === "call" ? "a phone call on this number" : "email";
  const instead = rule.allowed.length ? ` Contact only by ${channelList(rule.allowed)}.` : " Do not contact them by any channel.";
  return `This DESMA LEARN learner has not agreed to ${what}, or withdrew it.${instead}`;
}

/** Null when this channel may be used for this lead, number or address; otherwise why not. */
export async function desmaLearnBlocks(channel: Channel, input: Query): Promise<string | null> {
  const rule = await desmaLearnRule(input);
  if (!rule || rule.allowed.includes(channel)) return null;
  return notConsentedMessage(channel, rule);
}
