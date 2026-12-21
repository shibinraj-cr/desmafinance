/**
 * What a DESMA LEARN learner's consent means for their lead. Pure: no I/O.
 *
 * Four lists on the learner row decide everything:
 *
 *   channels         what DESMA LEARN last said the learner agrees to;
 *   stoppedChannels  what DesGro itself stopped (a WhatsApp STOP, a counsellor's
 *                    "Stop contact") and DESMA LEARN has not confirmed yet;
 *   deniedChannels   what the learner withdrew and has not given again;
 *   heldChannels     which of the lead's opt-out stamps this hand-off owns.
 *
 * Which channels may be used depends on the lead (usableChannels):
 *
 *   - On the lead DESMA LEARN made (its own lead), only what the learner agreed
 *     to: `channels` less `stoppedChannels`. They came to DESMA through the app
 *     and agreed to nothing else.
 *   - On a lead the learner was matched to (someone already in the CRM: an
 *     enquiry, a candidate, a family number), the person's existing
 *     relationship stands on the details that lead already held. Only what
 *     they withdrew, or DesGro stopped, is held back; a channel merely not
 *     ticked in DESMA LEARN is left alone. While DESMA LEARN reports no
 *     channel at all (everything withdrawn, refused as under 18, an
 *     unreadable change) nothing is used.
 *
 * Which detail is being used matters too (usableAt): a number or address the
 * learner gave DESMA LEARN serves only the channels they ticked, unless it was
 * already on the matched lead; and on the learner's own lead only the number
 * and address they gave may be used at all.
 *
 * That is enforced through the lead's own opt-out stamps, which every automated
 * sender already honours: `whatsappOptedOutAt` (intro, broadcasts, re-marketing,
 * task reminders, Lead Check, agreement invites) and `emailOptedOutAt` (bulk
 * email, email reminders, the lead page's Email, agreement invites), and by the
 * guards (guards.ts) for what a person does by hand. Calls have no automated
 * sender; every call link checks the guards and shows the 140/1600 rule.
 */
import { CHANNELS, channelList, type Channel, type ConsentRecord } from "./events";

/** The channels the learner agrees to now: what DESMA LEARN reports, less DesGro's own unconfirmed stops. */
export function allowedChannels(learner: { channels: readonly string[]; stoppedChannels: readonly string[] }): Channel[] {
  return CHANNELS.filter((c) => learner.channels.includes(c) && !learner.stoppedChannels.includes(c));
}

export type LearnerChannels = {
  channels: readonly string[];
  stoppedChannels: readonly string[];
  deniedChannels?: readonly string[] | null;
};

/**
 * The channels DesGro may use for this person now. `own`: the lead is the one
 * DESMA LEARN made for the learner (or there is no lead). See the top of this
 * file for why a matched lead differs.
 */
export function usableChannels(learner: LearnerChannels, own: boolean): Channel[] {
  const allowed = allowedChannels(learner);
  if (own) return allowed;
  if (learner.channels.length === 0) return [];
  const denied = learner.deniedChannels ?? [];
  return CHANNELS.filter((c) => allowed.includes(c) || (!denied.includes(c) && !learner.stoppedChannels.includes(c)));
}

/** The learner's own details, and which of them were already on the existing lead they were matched to. */
export type LearnerDetails = {
  phoneE164: string | null;
  emailKey: string | null;
  sharedPhoneE164: string | null;
  sharedEmailKey: string | null;
};

/**
 * The channels DesGro may use for this person on this number and address
 * (either may be unknown): usableChannels, narrowed by which detail it is.
 *
 *   - The learner's own DESMA LEARN number (address) serves only what they
 *     ticked there: they gave it for those channels alone. On a matched lead
 *     the exception is a detail that was already on that lead when it was
 *     matched, which keeps the lead's usual rules.
 *   - Any other number (address) on the learner's own lead is not theirs to
 *     give (one they replaced, one typed in by hand): nothing by it.
 *   - Any other detail on a matched lead is the lead's own: its usual rules.
 */
export function usableAt(
  learner: LearnerChannels & LearnerDetails,
  own: boolean,
  at: { phoneE164?: string | null; emailKey?: string | null },
): Channel[] {
  const ticked = allowedChannels(learner);
  return usableChannels(learner, own).filter((c) => {
    const email = c === "email";
    const value = (email ? at.emailKey : at.phoneE164) ?? null;
    const theirs = email ? learner.emailKey : learner.phoneE164;
    if (!value || !theirs) return true;
    if (value !== theirs) return !own;
    return own || value === (email ? learner.sharedEmailKey : learner.sharedPhoneE164) || ticked.includes(c);
  });
}

/**
 * The withdrawn channels after DESMA LEARN reports `reported` as consented:
 * whatever was denied before, was consented before and is no longer, or is
 * named as withdrawn now — less anything consented now (given again).
 */
export function nextDenied(input: {
  denied: readonly string[];
  previous: readonly string[];
  reported: readonly Channel[];
  withdrawn?: readonly Channel[];
}): Channel[] {
  return CHANNELS.filter(
    (c) => !input.reported.includes(c) && (input.denied.includes(c) || input.previous.includes(c) || !!input.withdrawn?.includes(c)),
  );
}

/**
 * When the learner last gave this channel (a grant listing it, or a change
 * that changed it), from the consent log; null when the log does not say.
 */
export function channelGrantedAt(consent: ConsentRecord | null, channel: Channel): Date | null {
  if (!consent) return null;
  for (let i = consent.log.length - 1; i >= 0; i--) {
    const row = consent.log[i];
    if (row.action === "withdrawn" || !row.channels.includes(channel)) continue;
    if (row.action === "granted" || row.changed.includes(channel)) return new Date(row.at);
  }
  return null;
}

/**
 * Which of DesGro's own stops stay in force after DESMA LEARN reports
 * `channels`. A stop is lifted once DESMA LEARN no longer lists the channel as
 * consented (it has recorded the withdrawal, or the learner withdrew it
 * themselves) — never merely because the call to tell it went through, since an
 * older event may still be on its way.
 */
export function stopsStillPending(stopped: readonly string[], reportedChannels: readonly string[]): Channel[] {
  return CHANNELS.filter((c) => stopped.includes(c) && reportedChannels.includes(c));
}

/** The lead's opt-out stamp for each channel that has one. */
export const STAMP_FIELD = { whatsapp: "whatsappOptedOutAt", email: "emailOptedOutAt" } as const;
type StampChannel = keyof typeof STAMP_FIELD;
const STAMPED: StampChannel[] = ["whatsapp", "email"];

export type LeadStamps = { whatsappOptedOutAt: Date | null; emailOptedOutAt: Date | null };

/**
 * The writes that make the lead's stamps match the usable channels (usableChannels).
 *
 *   - Not usable, no stamp: stamp it now, and own it.
 *   - Not usable, already stamped: leave it (whoever set it, it already says "do not").
 *   - Usable, stamped by this hand-off: lift it.
 *   - Usable, stamped by someone else (the candidate's own STOP on an older
 *     lead this learner was matched to): leave it. A grant in DESMA LEARN is
 *     not ours to turn into a lifted opt-out given elsewhere.
 */
export function planStamps(input: { usable: readonly Channel[]; held: readonly string[]; lead: LeadStamps; now: Date }): {
  data: Partial<LeadStamps>;
  held: Channel[];
} {
  const data: Partial<LeadStamps> = {};
  const held = new Set<Channel>(CHANNELS.filter((c) => input.held.includes(c)));
  for (const c of STAMPED) {
    const field = STAMP_FIELD[c];
    const stamped = input.lead[field] !== null;
    const usable = input.usable.includes(c);
    if (!usable && !stamped) {
      data[field] = input.now;
      held.add(c);
    } else if (usable && stamped && held.has(c)) {
      data[field] = null;
      held.delete(c);
    } else if (usable && !stamped) {
      held.delete(c);
    }
  }
  return { data, held: CHANNELS.filter((c) => held.has(c)) };
}

// ── Timeline wording ────────────────────────────────────────────────────────

const VIA: Record<string, string> = {
  "privacy-page": "in DESMA LEARN (Me › Privacy)",
  crm: "— DESMA LEARN confirmed the stop sent from DesGro",
  "dob-correction": "— DESMA corrected the learner's date of birth to under 18",
};

export function contactNowLine(allowed: readonly Channel[]): string {
  return allowed.length ? `Contact only by ${channelList(allowed)}.` : "Do not contact this learner by any channel.";
}

export function grantedSummary(allowed: readonly Channel[], noticeVersion: string | null): string {
  const notice = noticeVersion ? ` (privacy notice ${noticeVersion})` : "";
  return `DESMA LEARN: the learner asked for a counsellor call${notice}. ${contactNowLine(allowed)}`;
}

export function changedSummary(allowed: readonly Channel[], changed: readonly Channel[]): string {
  const what = changed.length ? ` (${channelList(changed)} changed)` : "";
  return `DESMA LEARN: the learner changed their contact channels${what}. ${contactNowLine(allowed)}`;
}

export function withdrawnSummary(withdrawn: readonly Channel[], via: string, allowed: readonly Channel[], readAsAll: boolean): string {
  if (readAsAll) return `DESMA LEARN: a withdrawal arrived that could not be read in full, so every channel is stopped. ${contactNowLine(allowed)}`;
  const how = VIA[via] ?? VIA["privacy-page"];
  const what = withdrawn.length === CHANNELS.length || allowed.length === 0 ? "every channel" : channelList(withdrawn);
  return `DESMA LEARN: the learner withdrew ${what} ${how}. ${contactNowLine(allowed)}`;
}

export const REFUSED_SUMMARY =
  "DESMA LEARN: request not accepted — the learner is under 18 and the record shows no verified parent's consent. Do not contact this learner by any channel.";

/**
 * `told`: the channels DESMA LEARN is being told about (the ones the learner
 * ticked there); the rest of `channels` were stopped in DesGro only.
 */
export function stoppedSummary(
  channels: readonly Channel[],
  reason: "whatsapp-stop" | "counsellor-request",
  allowed: readonly Channel[],
  told: readonly Channel[] = channels,
): string {
  const who = reason === "whatsapp-stop" ? "The learner replied STOP on WhatsApp" : "A counsellor marked Stop contact";
  const what = channels.length === CHANNELS.length ? "every channel" : channelList(channels);
  const tell = told.length ? " DESMA LEARN is being told." : "";
  return `${who}: ${what} stopped.${tell} ${contactNowLine(allowed)}`;
}
