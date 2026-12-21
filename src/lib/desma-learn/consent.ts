/**
 * What a DESMA LEARN learner's consent means for their lead. Pure: no I/O.
 *
 * Three lists on the learner row decide everything:
 *
 *   channels         what DESMA LEARN last said the learner agrees to;
 *   stoppedChannels  what DesGro itself stopped (a WhatsApp STOP, a counsellor's
 *                    "Stop contact") and DESMA LEARN has not confirmed yet;
 *   heldChannels     which of the lead's opt-out stamps this hand-off owns.
 *
 * A channel may be used only when it is in `channels` and not in
 * `stoppedChannels`. That is enforced through the lead's own opt-out stamps,
 * which every automated sender already honours: `whatsappOptedOutAt` (intro,
 * broadcasts, re-marketing, task reminders, Lead Check, agreement invites) and
 * `emailOptedOutAt` (bulk email, email reminders, the lead page's Email,
 * agreement invites). Calls have no automated sender; the lead page shows the
 * rule and hides the call button instead.
 */
import { CHANNELS, channelList, type Channel } from "./events";

/** The channels DesGro may use now. */
export function allowedChannels(learner: { channels: readonly string[]; stoppedChannels: readonly string[] }): Channel[] {
  return CHANNELS.filter((c) => learner.channels.includes(c) && !learner.stoppedChannels.includes(c));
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
 * The writes that make the lead's stamps match the allowed channels.
 *
 *   - Not allowed, no stamp: stamp it now, and own it.
 *   - Not allowed, already stamped: leave it (whoever set it, it already says "do not").
 *   - Allowed, stamped by this hand-off: lift it.
 *   - Allowed, stamped by someone else (the candidate's own STOP on an older
 *     lead this learner was matched to): leave it. A grant in DESMA LEARN is
 *     not ours to turn into a lifted opt-out given elsewhere.
 */
export function planStamps(input: { allowed: readonly Channel[]; held: readonly string[]; lead: LeadStamps; now: Date }): {
  data: Partial<LeadStamps>;
  held: Channel[];
} {
  const data: Partial<LeadStamps> = {};
  const held = new Set<Channel>(CHANNELS.filter((c) => input.held.includes(c)));
  for (const c of STAMPED) {
    const field = STAMP_FIELD[c];
    const stamped = input.lead[field] !== null;
    const allowed = input.allowed.includes(c);
    if (!allowed && !stamped) {
      data[field] = input.now;
      held.add(c);
    } else if (allowed && stamped && held.has(c)) {
      data[field] = null;
      held.delete(c);
    } else if (allowed && !stamped) {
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

export function stoppedSummary(channels: readonly Channel[], reason: "whatsapp-stop" | "counsellor-request", allowed: readonly Channel[]): string {
  const who = reason === "whatsapp-stop" ? "The learner replied STOP on WhatsApp" : "A counsellor marked Stop contact";
  return `${who}: ${channelList(channels)} stopped. DESMA LEARN is being told. ${contactNowLine(allowed)}`;
}
