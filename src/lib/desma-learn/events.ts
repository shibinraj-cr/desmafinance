/**
 * Reading DESMA LEARN's events (CRM-HANDOFF.md, "Events"). Pure: no I/O.
 *
 * Every event is checked field by field and rebuilt from the fields we know, so
 * nothing unexpected (least of all a contact detail in the wrong place) is ever
 * stored. Three rules shape the reading:
 *
 *   - An event that cannot be tied to a learner (no type we know, no learner
 *     id or sequence, a body that disagrees with its signed headers) is refused
 *     (400). Nothing can be applied to it, and refusing keeps it in DESMA
 *     LEARN's outbox, where an operator is alerted, instead of losing it.
 *   - A change or a withdrawal for a known learner is always taken (the
 *     contract: "Answer 4xx only for a bad signature"). If its channels cannot
 *     be read, it is read as stopping EVERY channel: stopping contact is the
 *     safe way to be wrong, and the learner's next event puts it right.
 *   - A new lead must be well formed, or it is refused (400): DESMA LEARN
 *     retries it and then dead-letters it, a fault someone looks at. Nothing
 *     half-read is turned into a lead somebody might call.
 */
import { normalizePhone } from "../crm";

export const CHANNELS = ["whatsapp", "call", "email"] as const;
export type Channel = (typeof CHANNELS)[number];

export const EVENT_TYPES = ["lead.requested", "consent.changed", "consent.withdrawn"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const LEAD_SOURCE_LABEL = "DESMA LEARN";

/**
 * The consent purpose that would let DesGro send a learner marketing. DESMA
 * LEARN asks only for "counsellor-call" today, so no learner has it: they are
 * kept out of every marketing send (wa/send-policy.ts) until DESMA's legal
 * review decides otherwise and the app asks for it.
 */
export const MARKETING_PURPOSE = "marketing";
export const LEAD_SOURCE_CODE = "desma_learn";

export const CHANNEL_LABEL: Record<Channel, string> = { whatsapp: "WhatsApp", call: "Phone call", email: "Email" };

/** The lead this hand-off made for a learner carries this key; a lead it was matched to does not. */
export function leadExternalKey(learnerId: string): string {
  return `desma-learn:${learnerId}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T/;
const MAX_LOG_ROWS = 500;
const MAX_AREAS = 20;

export function isChannel(v: unknown): v is Channel {
  return typeof v === "string" && (CHANNELS as readonly string[]).includes(v);
}

/** Known channels only, each once, in the order WhatsApp, call, email. */
export function inChannelOrder(values: readonly unknown[]): Channel[] {
  return CHANNELS.filter((c) => values.includes(c));
}

/** "WhatsApp, Phone call and Email". */
export function channelList(channels: readonly Channel[]): string {
  const names = inChannelOrder(channels).map((c) => CHANNEL_LABEL[c]);
  if (names.length <= 1) return names[0] ?? "no channel";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// ── Shapes ──────────────────────────────────────────────────────────────────

export type ConsentLogRow = {
  id: string;
  sequence: number;
  at: string;
  action: "granted" | "changed" | "withdrawn";
  channels: Channel[];
  changed: Channel[];
  purposes: string[];
  noticeVersion: string | null;
  language: string | null;
  appVersion: string | null;
  source: { kind: string; stopId?: string; reason?: string | null };
};

export type ConsentRecord = {
  channels: Channel[];
  purposes: string[];
  /** As sent. Anything but "adult" or a verified "parent-consent" is refused (see ageRule). */
  ageBasis: string | null;
  parentConsent: { verifier: string; verifiedAt: string } | null;
  log: ConsentLogRow[];
};

export type ReadinessCoverage = {
  track: string | null;
  perAreaNeeded: number;
  areasNeeded: number;
  areasWithEnoughEvidence: number;
  areas: { area: string; answered: number }[];
};

/** Contact details, one per ticked channel. Phones are E.164. */
export type Contact = Partial<Record<Channel, string>>;

export type Envelope = {
  specVersion: string;
  id: string;
  type: EventType;
  idempotencyKey: string;
  occurredAt: Date;
  learnerId: string;
  sequence: number;
};

export type LeadRequestedData = {
  type: "lead.requested";
  name: string | null;
  contact: Contact;
  /**
   * The channels that may be used: those in consent.channels that still carry
   * a contact detail (see usableReported). The record itself is kept as sent.
   */
  channels: Channel[];
  destination: string | null;
  yearOfStudy: string | null;
  track: string | null;
  coverage: ReadinessCoverage | null;
  requestedFrom: { kind: string; stopId?: string } | null;
  consent: ConsentRecord;
};

export type ConsentChangedData = {
  type: "consent.changed";
  contact: Contact;
  /** As for lead.requested: the consented channels that still carry a contact detail. Empty when unreadable. */
  channels: Channel[];
  changedChannels: Channel[];
  /** Null when the record could not be read: then every channel is stopped. */
  consent: ConsentRecord | null;
};

export type ConsentWithdrawnData = {
  type: "consent.withdrawn";
  withdrawnChannels: Channel[];
  remainingChannels: Channel[];
  /** privacy-page | crm | dob-correction (anything else is read as the learner's own withdrawal). */
  via: string;
  consent: ConsentRecord | null;
  /** The channel lists could not be read: treated as a withdrawal of every channel. */
  readAsAll: boolean;
};

export type DesmaLearnEvent = { envelope: Envelope; data: LeadRequestedData | ConsentChangedData | ConsentWithdrawnData };

export type ParseResult = { ok: true; event: DesmaLearnEvent } | { ok: false; problem: string };

// ── Small readers ───────────────────────────────────────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

function str(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
}

function isoDate(v: unknown): string | null {
  const s = str(v, 40);
  return s && ISO_RE.test(s) && !Number.isNaN(Date.parse(s)) ? s : null;
}

function nonNegInt(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
}

function channelArray(v: unknown): Channel[] | null {
  return Array.isArray(v) ? inChannelOrder(v) : null;
}

function stringArray(v: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x) => str(x, maxLen) ?? []).slice(0, maxItems);
}

function readLogRow(v: unknown): ConsentLogRow | null {
  if (!isObj(v)) return null;
  const action = v.action;
  if (action !== "granted" && action !== "changed" && action !== "withdrawn") return null;
  const at = isoDate(v.at);
  const sequence = nonNegInt(v.sequence);
  if (!at || sequence === null) return null;
  const src = isObj(v.source) ? v.source : {};
  const source: ConsentLogRow["source"] = { kind: str(src.kind, 40) ?? "unknown" };
  const stopId = str(src.stopId, 120);
  if (stopId) source.stopId = stopId;
  if ("reason" in src) source.reason = str(src.reason, 40);
  return {
    id: str(v.id, 64) ?? "",
    sequence,
    at,
    action,
    channels: channelArray(v.channels) ?? [],
    changed: channelArray(v.changed) ?? [],
    purposes: stringArray(v.purposes, 10, 60),
    noticeVersion: str(v.noticeVersion, 40),
    language: str(v.language, 10),
    appVersion: str(v.appVersion, 40),
    source,
  };
}

/** The consent record, or null when its channel list cannot be read. */
export function readConsent(v: unknown): ConsentRecord | null {
  if (!isObj(v)) return null;
  const channels = channelArray(v.channels);
  if (!channels) return null;
  const pc = isObj(v.parentConsent) ? v.parentConsent : null;
  const verifier = pc ? str(pc.verifier, 120) : null;
  const verifiedAt = pc ? isoDate(pc.verifiedAt) : null;
  const log = Array.isArray(v.log) ? v.log.slice(-MAX_LOG_ROWS).flatMap((r) => readLogRow(r) ?? []) : [];
  return {
    channels,
    purposes: stringArray(v.purposes, 10, 60),
    ageBasis: str(v.ageBasis, 40),
    parentConsent: verifier && verifiedAt ? { verifier, verifiedAt } : null,
    log,
  };
}

function readCoverage(v: unknown): ReadinessCoverage | null {
  if (!isObj(v)) return null;
  const perAreaNeeded = nonNegInt(v.perAreaNeeded);
  const areasNeeded = nonNegInt(v.areasNeeded);
  const areasWithEnoughEvidence = nonNegInt(v.areasWithEnoughEvidence);
  if (perAreaNeeded === null || areasNeeded === null || areasWithEnoughEvidence === null) return null;
  const areas = Array.isArray(v.areas)
    ? v.areas.slice(0, MAX_AREAS).flatMap((a) => {
        if (!isObj(a)) return [];
        const area = str(a.area, 120);
        const answered = nonNegInt(a.answered);
        return area && answered !== null ? [{ area, answered }] : [];
      })
    : [];
  return { track: str(v.track, 60), perAreaNeeded, areasNeeded, areasWithEnoughEvidence, areas };
}

/** A plausible email address, or null. Deliberately loose: DESMA LEARN validated it. */
function emailOf(v: unknown): string | null {
  const s = str(v, 254);
  return s && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
}

/**
 * The contact details, kept only for channels the learner ticked (a detail for
 * an unticked channel is dropped, never stored). Phones normalised to E.164.
 */
export function readContact(v: unknown, consented: readonly Channel[]): Contact {
  const out: Contact = {};
  if (!isObj(v)) return out;
  for (const c of consented) {
    const value = c === "email" ? emailOf(v[c]) : normalizePhone(str(v[c], 40));
    if (value) out[c] = value;
  }
  return out;
}

/**
 * The consented channels that carry a usable contact detail. DESMA LEARN
 * removes a withdrawn channel's detail from every event not yet sent, but
 * leaves the event's consent.channels as they were when it was made
 * (scrubWithdrawnContact). So a ticked channel with no detail was withdrawn
 * after the event was made, and must not be used — even though WhatsApp and
 * call share one number, and the call's number is still there.
 */
export function usableReported(consented: readonly Channel[], contact: Contact): Channel[] {
  return CHANNELS.filter((c) => consented.includes(c) && !!contact[c]);
}

// ── The event ───────────────────────────────────────────────────────────────

/**
 * Read one event. `headers` are the Idempotency-Key and X-Desma-Event as
 * received: the body must agree with both (they are what was signed and what
 * the sender says it sent).
 */
export function parseEvent(body: unknown, headers: { idempotencyKey: string; eventHeader: string | null }): ParseResult {
  if (!isObj(body)) return { ok: false, problem: "The body is not a JSON object." };
  const type = body.type;
  if (typeof type !== "string" || !(EVENT_TYPES as readonly string[]).includes(type)) {
    return { ok: false, problem: "type must be lead.requested, consent.changed or consent.withdrawn." };
  }
  const eventType = type as EventType;
  if (headers.eventHeader && headers.eventHeader.trim() !== eventType) {
    return { ok: false, problem: "X-Desma-Event does not match the body's type." };
  }
  if (body.idempotencyKey !== headers.idempotencyKey) {
    return { ok: false, problem: "The body's idempotencyKey does not match the Idempotency-Key header." };
  }
  if (headers.idempotencyKey.length > 200) return { ok: false, problem: "The Idempotency-Key is longer than 200 characters." };
  const learner = isObj(body.learner) ? body.learner : null;
  const learnerId = learner ? str(learner.id, 64) : null;
  const sequence = learner ? nonNegInt(learner.sequence) : null;
  if (!learnerId || !UUID_RE.test(learnerId)) return { ok: false, problem: "learner.id must be the learner's UUID." };
  if (sequence === null || sequence < 1) return { ok: false, problem: "learner.sequence must be a whole number from 1." };
  const occurred = isoDate(body.occurredAt);
  const id = str(body.id, 64);
  const specVersion = str(body.specVersion, 10);
  // A change or a withdrawal is taken whatever else is off about it; a new lead is not.
  if (eventType === "lead.requested") {
    if (specVersion !== "1") return { ok: false, problem: 'specVersion must be "1".' };
    if (!id) return { ok: false, problem: "id is missing." };
    if (!occurred) return { ok: false, problem: "occurredAt must be an ISO 8601 time." };
  }
  const envelope: Envelope = {
    specVersion: specVersion ?? "",
    id: id ?? "",
    type: eventType,
    idempotencyKey: headers.idempotencyKey,
    occurredAt: occurred ? new Date(occurred) : new Date(),
    learnerId: learnerId.toLowerCase(),
    sequence,
  };
  const data = isObj(body.data) ? body.data : {};

  if (eventType === "consent.withdrawn") {
    const withdrawn = channelArray(data.withdrawnChannels);
    const remaining = channelArray(data.remainingChannels);
    const consent = readConsent(data.consent);
    const readable = !!withdrawn && withdrawn.length > 0 && !!remaining;
    // What is still consented: the narrower of the two lists the app sends, so
    // a disagreement between them can only ever stop more contact, not less.
    const stillConsented = readable ? remaining!.filter((c) => !withdrawn!.includes(c) && (!consent || consent.channels.includes(c))) : [];
    return {
      ok: true,
      event: {
        envelope,
        data: {
          type: "consent.withdrawn",
          withdrawnChannels: readable ? withdrawn! : [...CHANNELS],
          remainingChannels: stillConsented,
          via: str(data.via, 40) ?? "privacy-page",
          consent,
          readAsAll: !readable,
        },
      },
    };
  }

  const consent = readConsent(data.consent);

  if (eventType === "consent.changed") {
    // A change that leaves no channel, or whose channels cannot be read, stops
    // everything until a readable event arrives.
    const usable = consent && consent.channels.length > 0 ? consent : null;
    const contact = usable ? readContact(data.contact, usable.channels) : {};
    return {
      ok: true,
      event: {
        envelope,
        data: {
          type: "consent.changed",
          contact,
          channels: usable ? usableReported(usable.channels, contact) : [],
          changedChannels: channelArray(data.changedChannels) ?? [],
          consent: usable,
        },
      },
    };
  }

  // lead.requested
  if (!consent) return { ok: false, problem: "data.consent is missing or its channels cannot be read." };
  if (consent.channels.length === 0) return { ok: false, problem: "A lead must have at least one channel." };
  if (consent.purposes.length === 0) return { ok: false, problem: "data.consent.purposes is empty." };
  const contact = readContact(data.contact, consent.channels);
  if (Object.keys(contact).length === 0) return { ok: false, problem: "No usable contact detail for the ticked channels." };
  const from = isObj(data.requestedFrom) ? data.requestedFrom : null;
  const requestedFrom = from ? { kind: str(from.kind, 40) ?? "unknown", ...(str(from.stopId, 120) ? { stopId: str(from.stopId, 120)! } : {}) } : null;
  return {
    ok: true,
    event: {
      envelope,
      data: {
        type: "lead.requested",
        name: str(data.name, 200),
        contact,
        channels: usableReported(consent.channels, contact),
        destination: str(data.destination, 60),
        yearOfStudy: str(data.yearOfStudy, 40),
        track: str(data.track, 60),
        coverage: readCoverage(data.readinessCoverage),
        requestedFrom,
        consent,
      },
    },
  };
}

// ── Consent rules ───────────────────────────────────────────────────────────

/**
 * The age rule (CRM-HANDOFF.md, "Under 18"): contact is allowed for a learner
 * of 18 or over, or for one under 18 whose record names a verifier and the time
 * a parent's consent was verified. Anything else — a parent-consent basis with
 * no verification, or a basis we do not know — is refused.
 */
export function ageRule(consent: Pick<ConsentRecord, "ageBasis" | "parentConsent">): "adult" | "verified-parent" | "refused" {
  if (consent.ageBasis === "adult") return "adult";
  if (consent.ageBasis === "parent-consent" && consent.parentConsent?.verifier && consent.parentConsent.verifiedAt) return "verified-parent";
  return "refused";
}

/** The newest log row of these actions, or null. */
export function latestLogRow(consent: ConsentRecord | null, actions: ConsentLogRow["action"][]): ConsentLogRow | null {
  if (!consent) return null;
  for (let i = consent.log.length - 1; i >= 0; i--) {
    if (actions.includes(consent.log[i].action)) return consent.log[i];
  }
  return null;
}
