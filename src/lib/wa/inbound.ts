/**
 * Parsing inbound WhatsApp webhooks into one normalised event shape.
 *
 * This is pure and has no database access, because it is the part most likely to
 * be wrong and the only part we can test without a live number. Everything that
 * touches Prisma lives in ./mirror.
 *
 * Three envelope styles have to work, and the first one is why this file is
 * cheap insurance:
 *
 *   - Meta's NATIVE webhook, `entry[].changes[].value.messages[]`, batched. This
 *     is what the Cloud API sends us after cutover — and also what Wabis relays
 *     today through its global hooks, which is why the existing delivery-status
 *     parser (extractDeliveryEvents, crm-remarketing.ts) is already written
 *     against this exact shape. Pointing Meta straight at us changes the auth,
 *     not the parsing.
 *   - A flat `{ phone, message, ... }` body, which is what a per-workflow Wabis
 *     HTTP API block sends.
 *   - A bare test curl with query params.
 *
 * Field names are read leniently for the same reason the re-marketing inbound
 * hook reads them leniently: a BSP's field naming is configuration, not contract.
 */

/** One inbound message, normalised out of whatever envelope carried it. */
export type WaInboundMessage = {
  /** Sender's number as the provider gave it — normalised downstream. */
  from: string | null;
  /** Provider message id (`wamid.…`). The idempotency key; null means we cannot dedupe. */
  providerMessageId: string | null;
  type: WaMessageType;
  /** Text body or media caption — or, on a reaction, the emoji. */
  body: string | null;
  mediaId: string | null;
  mediaMime: string | null;
  fileName: string | null;
  /** Provider timestamp, or null when it sent none (caller stamps `now`). */
  occurredAt: Date | null;
  /** Echoed from our own outbound payload, when the flow passes it back. */
  leadId: string | null;
  /**
   * On an `unsupported` message, WHAT the candidate actually did — see
   * readUnsupportedType. Null on every other type.
   */
  unsupportedType: string | null;
  /**
   * Set when the candidate tapped a Meta click-to-WhatsApp ad (or a boosted
   * post) to send this message — Meta attaches it to that first message only.
   * Optional so the other places that build messages need not mention it.
   */
  adReferral?: WaAdReferral | null;
  /**
   * A tapped button's machine value: a template quick reply's `button.payload`
   * (what we attached at send time, or the button text when we attached none),
   * or an interactive reply's `id`. Null for anything that is not a tap.
   */
  buttonPayload?: string | null;
  /** The wamid of OUR message this one answers (Meta's `context.id`). */
  contextId?: string | null;
  /**
   * Which of our numbers it was sent to — Meta's `value.metadata.phone_number_id`
   * on the native envelope. Null from a relay that doesn't say. The details
   * auto-ask answers only on the number it sends from (src/lib/crm-wa-chase.ts).
   */
  receivedOn?: string | null;
};

/**
 * Meta's `referral` object on a message sent from a click-to-WhatsApp ad.
 * Meta documents it on the Cloud API message; a relay may forward it under the
 * same name. Kept as plain strings: it is attribution evidence, not logic.
 */
export type WaAdReferral = {
  /** "ad" or "post". */
  sourceType: string | null;
  /** The ad id when sourceType is "ad", the post id when "post". */
  sourceId: string | null;
  sourceUrl: string | null;
  headline: string | null;
  /** Click id Meta issues per ad click — the key for any later conversion upload. */
  ctwaClid: string | null;
};

export function readAdReferral(raw: Record<string, unknown>): WaAdReferral | null {
  const r = asObject(raw.referral) ?? asObject(raw.ad_referral) ?? asObject(raw.adReferral);
  if (!r) return null;
  const ref: WaAdReferral = {
    sourceType: pick(r, "source_type", "sourceType")?.toLowerCase() ?? null,
    sourceId: pick(r, "source_id", "sourceId", "ad_id", "adId"),
    sourceUrl: pick(r, "source_url", "sourceUrl"),
    headline: pick(r, "headline", "ad_title", "title"),
    ctwaClid: pick(r, "ctwa_clid", "ctwaClid"),
  };
  return Object.values(ref).some(Boolean) ? ref : null;
}

/**
 * The keys a referral adds to a NEW lead's `extra`. `ad_id` is the key Meta's
 * lead sheets already use, so Sales Analysis's ad dimension (meta-ad-fields.ts)
 * groups WhatsApp-ad leads with no other change. A boosted post's id is kept
 * under its own key so it is never mistaken for an ad.
 */
export function adReferralExtra(ref: WaAdReferral): Record<string, string> {
  const out: Record<string, string> = {};
  if (ref.sourceId) out[ref.sourceType === "post" ? "post_id" : "ad_id"] = ref.sourceId;
  if (ref.sourceType) out.ad_source_type = ref.sourceType;
  if (ref.headline) out.ad_headline = ref.headline;
  if (ref.sourceUrl) out.ad_source_url = ref.sourceUrl;
  if (ref.ctwaClid) out.ctwa_clid = ref.ctwaClid;
  return out;
}

/** "Messaged from a Meta ad: <headline>" — or the ad id when there is no headline. */
export function adReferralSummary(ref: WaAdReferral): string {
  const what = ref.sourceType === "post" ? "a boosted Meta post" : "a Meta ad";
  const name = ref.headline ?? (ref.sourceId ? `id ${ref.sourceId}` : null);
  return name ? `Messaged from ${what}: ${name}` : `Messaged from ${what}`;
}

export const WA_MESSAGE_TYPES = [
  "text",
  "image",
  "document",
  "audio",
  "video",
  "sticker",
  "location",
  "contacts",
  "interactive",
  "button",
  "template",
  "reaction",
  "system",
  "unsupported",
] as const;

export type WaMessageType = (typeof WA_MESSAGE_TYPES)[number];

const KNOWN_TYPES = new Set<string>(WA_MESSAGE_TYPES);

/**
 * Words that mean "stop messaging me".
 *
 * Deliberately matched as the WHOLE message, trimmed, not as a substring: "stop
 * sending me the wrong course details" is a complaint to answer, not an opt-out,
 * and treating it as one would silently drop a live candidate out of every
 * future campaign. WhatsApp itself surfaces these as one-tap replies, so the
 * exact-match case is the one that actually occurs.
 */
const OPT_OUT_WORDS: ReadonlySet<string> = new Set([
  "stop",
  "unsubscribe",
  "opt out",
  "optout",
  "remove me",
  "do not message",
  "dont message",
  "don't message",
  // The label on Meta's own opt-out quick-reply button under marketing
  // templates — the one-tap case, so the one that actually arrives.
  "stop promotions",
  "stop promotion",
]);

/** Is this message the candidate asking to be left alone? */
export function isOptOutMessage(text: string | null | undefined): boolean {
  const t = (text ?? "").trim().toLowerCase().replace(/[.!]+$/, "");
  if (!t) return false;
  return OPT_OUT_WORDS.has(t);
}

/** Read a string-ish field under any of several names. */
function pick(o: Record<string, unknown>, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return null;
}

function asObject(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * WhatsApp sends epoch SECONDS as a string; our own flat shapes send ISO. Both
 * are accepted, and anything implausible is discarded rather than guessed — a
 * message stamped 1970 would sort to the top of the thread forever.
 */
export function parseWaTimestamp(raw: unknown): Date | null {
  if (raw == null) return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;

  const s = String(raw).trim();
  if (!s) return null;

  if (/^\d{9,11}$/.test(s)) return plausible(new Date(Number(s) * 1000));
  // Milliseconds, in case a relay normalises for us.
  if (/^\d{12,14}$/.test(s)) return plausible(new Date(Number(s)));

  return plausible(new Date(s));
}

/**
 * WhatsApp launched in 2009 and a message cannot be from the future, so anything
 * outside those bounds is a misparse rather than a timestamp — a 9-digit epoch
 * (the 1970s-90s) or an 11-digit one (the year 2500) both satisfy the digit
 * patterns above while being obvious nonsense. Rejecting rather than guessing
 * matters because `occurredAt` drives thread ordering AND the 24-hour reply
 * window: one bad value either pins a message to the top of the thread forever
 * or holds a closed session open.
 */
function plausible(d: Date): Date | null {
  if (Number.isNaN(d.getTime())) return null;
  if (d.getUTCFullYear() < 2009) return null;
  // A day's grace absorbs ordinary clock skew between us and the provider.
  if (d.getTime() > Date.now() + 24 * 60 * 60 * 1000) return null;
  return d;
}

export function normalizeMessageType(raw: unknown): WaMessageType {
  const t = String(raw ?? "").trim().toLowerCase();
  if (!t) return "text";
  return KNOWN_TYPES.has(t) ? (t as WaMessageType) : "unsupported";
}

/**
 * Pull the text out of a message object, wherever this envelope keeps it.
 *
 * Meta nests it by type (`text.body`, `image.caption`, and for a tapped button
 * `interactive.button_reply.title`), while flat relays put it at the top level.
 * A button reply IS the candidate's answer — dropping it would silently discard
 * exactly the "Interested" taps the re-marketing keyword gate depends on.
 */
export function extractBody(msg: Record<string, unknown>, type: WaMessageType): string | null {
  const nested = asObject(msg[type]);
  if (nested) {
    // `emoji` is a reaction's whole content (`reaction: {message_id, emoji}`).
    const v = pick(nested, "body", "caption", "text", "emoji");
    if (v) return v;
  }

  const interactive = asObject(msg.interactive);
  if (interactive) {
    for (const k of ["button_reply", "list_reply", "nfm_reply"]) {
      const reply = asObject(interactive[k]);
      const v = reply && pick(reply, "title", "description", "id");
      if (v) return v;
    }
  }

  const button = asObject(msg.button);
  if (button) {
    const v = pick(button, "text", "payload");
    if (v) return v;
  }

  return pick(msg, "body", "text", "message", "caption", "reply", "keyword");
}

/**
 * What an `unsupported` message actually was.
 *
 * Meta files everything the Cloud API cannot carry — an edit, a poll, a pin, a
 * view-once photo, some reactions — as `type: "unsupported"`, and names the real
 * kind in `unsupported.type`. Without it the thread can only say "[unsupported]",
 * which reads as our bug and leaves the consultant guessing whether the candidate
 * said yes. Error 131060 is the other flavour: the content exists but has not
 * reached the API yet.
 *
 * A type WE do not model (Meta's `order`, `request_welcome`, …) is also filed as
 * unsupported, so its raw name is kept for the same reason.
 */
function readUnsupportedType(raw: Record<string, unknown>, rawType: string): string | null {
  const declared = pick(asObject(raw.unsupported) ?? {}, "type");
  if (declared) return declared.toLowerCase();

  const errors = Array.isArray(raw.errors) ? raw.errors : [];
  if (errors.some((e) => String(asObject(e)?.code ?? "") === "131060")) return "unavailable";

  return rawType && rawType !== "unsupported" && rawType !== "unknown" ? rawType : null;
}

function readMessage(raw: Record<string, unknown>): WaInboundMessage {
  const rawType = String(raw.type ?? raw.message_type ?? raw.messageType ?? "").trim().toLowerCase();
  const type = normalizeMessageType(rawType);
  const media = asObject(raw[type]);

  return {
    from: pick(raw, "from", "phone", "mobile", "wa_id", "waId", "sender", "subscriber", "msisdn"),
    providerMessageId: pick(raw, "id", "message_id", "messageId", "wamid"),
    type,
    body: extractBody(raw, type),
    mediaId: (media && pick(media, "id", "media_id")) ?? pick(raw, "media_id", "mediaId"),
    mediaMime: (media && pick(media, "mime_type", "mimeType")) ?? pick(raw, "mime_type", "mimeType"),
    fileName: (media && pick(media, "filename", "file_name")) ?? pick(raw, "filename", "file_name"),
    occurredAt: parseWaTimestamp(raw.timestamp ?? raw.occurredAt ?? raw.created_at ?? raw.time),
    leadId: pick(raw, "lead_id", "leadId"),
    unsupportedType: type === "unsupported" ? readUnsupportedType(raw, rawType) : null,
    adReferral: readAdReferral(raw),
    buttonPayload: readButtonPayload(raw),
    contextId: (() => {
      const ctx = asObject(raw.context);
      return ctx ? pick(ctx, "id", "message_id") : null;
    })(),
  };
}

/** See WaInboundMessage.buttonPayload. */
export function readButtonPayload(raw: Record<string, unknown>): string | null {
  const button = asObject(raw.button);
  if (button) {
    const v = pick(button, "payload");
    if (v) return v;
  }
  const interactive = asObject(raw.interactive);
  const reply = interactive && asObject(interactive.button_reply);
  return reply ? pick(reply, "id") : null;
}

/**
 * A reaction with no emoji is the candidate taking a reaction BACK. It says
 * nothing, and storing it would put an empty bubble in the thread and flag it
 * as needing a reply.
 */
function isReactionRemoved(m: WaInboundMessage): boolean {
  return m.type === "reaction" && !m.body;
}

/**
 * Extract every inbound message from a webhook body.
 *
 * Statuses are deliberately NOT handled here — they already have a home in
 * handleWabisDeliveryStatus, and a body carrying only statuses correctly yields
 * an empty array so the caller can hand it to the existing path instead.
 *
 * A message with no sender is dropped: without a number there is no thread to
 * attach it to, and inventing one would corrupt the mirror.
 */
export function extractInboundMessages(body: unknown): WaInboundMessage[] {
  const b = asObject(body);
  if (!b) return [];

  const raw: Record<string, unknown>[] = [];
  // The receiving number of each native message, by object identity — the
  // metadata sits on the envelope, not on the message.
  const receivedOn = new Map<Record<string, unknown>, string>();

  // Native Meta envelope, batched: entry[].changes[].value.messages[]
  const entries = Array.isArray(b.entry) ? (b.entry as unknown[]) : [];
  for (const e of entries) {
    const entry = asObject(e);
    const changes = entry && Array.isArray(entry.changes) ? (entry.changes as unknown[]) : [];
    for (const c of changes) {
      const change = asObject(c);
      const value = change && asObject(change.value);
      const messages = value && Array.isArray(value.messages) ? (value.messages as unknown[]) : [];
      const metadata = value && asObject(value.metadata);
      const numberId = metadata ? pick(metadata, "phone_number_id") : null;
      for (const m of messages) {
        const msg = asObject(m);
        if (msg) {
          raw.push(msg);
          if (numberId) receivedOn.set(msg, numberId);
        }
      }
    }
  }

  // Top-level arrays some relays use. `statuses` is excluded on purpose.
  if (raw.length === 0) {
    for (const key of ["messages", "data"]) {
      const v = b[key];
      if (Array.isArray(v)) {
        for (const it of v) {
          const o = asObject(it);
          if (o) raw.push(o);
        }
      } else {
        const o = key === "data" ? asObject(v) : null;
        if (o) raw.push(o);
      }
    }
  }

  // A flat body IS the message — but only when it is not a status callback
  // wearing a different hat, which the statuses key gives away.
  if (raw.length === 0 && !("statuses" in b)) raw.push(b);

  return raw
    .filter((r) => !isStatusCallback(r))
    .map((r) => ({ ...readMessage(r), receivedOn: receivedOn.get(r) ?? null }))
    .filter((m) => !!m.from && !isReactionRemoved(m));
}

/**
 * Is this object a DELIVERY STATUS rather than a message?
 *
 * The top-level `statuses` key only catches Meta's own shape. The sibling parser
 * (extractDeliveryEvents in crm-remarketing.ts) proves three more are in use — a
 * flat `{phone, status, …}`, a `{data:{…}}` wrapper, and a top-level `messages[]`
 * of statuses — and all three slip past a key check. Left unfiltered they are
 * read as inbound messages and mirrored into the thread as empty bubbles, which
 * is worse than dropping them: the delivery-status hook already owns this data.
 *
 * The discriminator is a status verb with no message content. Requiring BOTH
 * keeps a genuine message whose text happens to be the word "read" from being
 * mistaken for a status.
 */
const STATUS_VERBS = new Set(["sent", "delivered", "read", "failed", "deleted", "warning"]);

function isStatusCallback(o: Record<string, unknown>): boolean {
  const status = pick(o, "status", "message_status", "messageStatus", "delivery_status");
  if (!status || !STATUS_VERBS.has(status.toLowerCase())) return false;
  // A real message always carries a type or a body; a status carries neither.
  const hasContent = !!extractBody(o, normalizeMessageType(o.type)) || !!asObject(o.text) || !!asObject(o.image);
  return !hasContent;
}
