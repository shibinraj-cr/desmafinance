/**
 * The DESMA LEARN contact rules, as every list and page that offers a Call,
 * WhatsApp or Email link shows them (src/lib/desma-learn/guards.ts decides
 * them on the server, desmaLearnRules):
 *
 *   - a channel the learner did not agree to, or withdrew, has no link at all;
 *   - a call link on a DESMA LEARN lead carries the calling rule: India's TRAI
 *     telemarketing rules apply, so only DESMA's registered 140- or
 *     1600-series numbers, never a counsellor's own mobile, until DESMA's legal
 *     review says otherwise (CRM-HANDOFF.md, "Calls").
 *
 * No hooks, so server and client components can both use it.
 */
import { CHANNEL_LABEL, channelList, type Channel } from "@/lib/desma-learn/events";

/** Lead id → the channels that may be used, for the leads a DESMA LEARN learner is involved in. */
export type DesmaLearnContactRules = Record<string, Channel[]>;

export const TRAI_CALL_RULE =
  "DESMA LEARN lead: call only from DESMA's TRAI-registered 140-series or 1600-series number, never from a personal mobile, until DESMA's legal review says otherwise.";

/** May this channel be used for this lead? `allowed` null: not a DESMA LEARN lead, so yes. */
export function mayUse(allowed: readonly Channel[] | null | undefined, channel: Channel): boolean {
  return !allowed || allowed.includes(channel);
}

/** Why a channel has no link on a DESMA LEARN lead. */
export function notAgreedTitle(channel: Channel, allowed: readonly Channel[]): string {
  const instead = allowed.length ? `Contact only by ${channelList(allowed)}.` : "Do not contact this learner by any channel.";
  return `${CHANNEL_LABEL[channel]}: not agreed to in DESMA LEARN, or withdrawn. ${instead}`;
}

/** The full rule, in an amber box: the lead page's card and the call dialog. */
export function CallRuleNote() {
  return (
    <div className="rounded-lg bg-amber-50 text-amber-900 border border-amber-200 px-md py-sm text-label-sm flex gap-xs">
      <span className="material-symbols-outlined shrink-0" style={{ fontSize: 16 }} aria-hidden="true">
        gpp_maybe
      </span>
      <span>
        Call only from DESMA&apos;s TRAI-registered <strong>140-series or 1600-series</strong> number, never from a personal
        mobile, until DESMA&apos;s legal review says otherwise.
      </span>
    </div>
  );
}

/** The rule in a few characters, next to a call link in a list (the whole rule on hover). */
export function CallRuleHint() {
  return (
    <span
      title={TRAI_CALL_RULE}
      className="inline-flex items-center rounded px-[3px] text-[10px] font-bold leading-4 bg-amber-100 text-amber-900 whitespace-nowrap"
    >
      140/1600 only
    </span>
  );
}

/** In place of a link the learner did not agree to: says so, and offers nothing to click. */
export function NotAgreed({ channel, allowed, compact = false }: { channel: Channel; allowed: readonly Channel[]; compact?: boolean }) {
  const title = notAgreedTitle(channel, allowed);
  if (compact) {
    const icon = channel === "whatsapp" ? "chat" : channel === "call" ? "call" : "mail";
    return (
      <span className="inline-flex p-xs text-on-surface-variant/30" title={title} aria-label={title}>
        <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
          {icon}
        </span>
      </span>
    );
  }
  return (
    <span title={title} className="text-caption text-on-surface-variant whitespace-nowrap">
      {CHANNEL_LABEL[channel]} not agreed (DESMA LEARN)
    </span>
  );
}
