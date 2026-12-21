/**
 * The checks a sender makes before contacting someone who came from DESMA
 * LEARN. Contact only by the channels the learner ticked, and never by one
 * they withdrew (India's DPDP Act, and CRM-HANDOFF.md, "What a yes does").
 *
 * Automated senders are already held back by the lead's opt-out stamps (see
 * consent.ts). These checks cover what a person does by hand — a WhatsApp from
 * the inbox or the lead page, a wa.me chat, a call — where no stamp was ever
 * consulted before, because a WhatsApp STOP only ever meant "no marketing".
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { allowedChannels } from "./consent";
import { CHANNELS, channelList, type Channel } from "./events";

export type DesmaLearnRule = {
  /** The channels DesGro may use for this person now. */
  allowed: Channel[];
};

/**
 * The DESMA LEARN rule for a lead, or for a phone number (any lead holding it,
 * as either number). Null when no DESMA LEARN learner is involved. When several
 * learners match, a channel is allowed only if every one of them allows it.
 */
export async function desmaLearnRule(input: { leadId?: string | null; phoneE164?: string | null }): Promise<DesmaLearnRule | null> {
  const or: Prisma.DesmaLearnLearnerWhereInput[] = [];
  if (input.leadId) or.push({ leadId: input.leadId });
  if (input.phoneE164) {
    or.push({ lead: { is: { OR: [{ phoneE164: input.phoneE164 }, { altPhoneE164: input.phoneE164 }] } } });
  }
  if (or.length === 0) return null;
  const learners = await prisma.desmaLearnLearner.findMany({
    where: { OR: or },
    select: { channels: true, stoppedChannels: true },
  });
  if (learners.length === 0) return null;
  const allowed = CHANNELS.filter((c) => learners.every((l) => allowedChannels(l).includes(c)));
  return { allowed };
}

/** What a counsellor is told when a channel is not allowed. */
export function notConsentedMessage(channel: Channel, rule: DesmaLearnRule): string {
  const what = channel === "whatsapp" ? "WhatsApp" : channel === "call" ? "a phone call" : "email";
  const instead = rule.allowed.length ? ` Contact only by ${channelList(rule.allowed)}.` : " Do not contact them by any channel.";
  return `This DESMA LEARN learner has not agreed to ${what}, or withdrew it.${instead}`;
}

/** Null when this channel may be used for this lead or number; otherwise why not. */
export async function desmaLearnBlocks(
  channel: Channel,
  input: { leadId?: string | null; phoneE164?: string | null },
): Promise<string | null> {
  const rule = await desmaLearnRule(input);
  if (!rule || rule.allowed.includes(channel)) return null;
  return notConsentedMessage(channel, rule);
}
