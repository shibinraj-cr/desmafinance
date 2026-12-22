/**
 * Made-up DESMA LEARN events for the hand-off tests, shaped as CRM-HANDOFF.md
 * gives them, and a signed POST to the inbound endpoint. No real person's
 * details: +91 90000 0000x numbers and example.com addresses only.
 */
import { randomUUID } from "node:crypto";
import { signatureHeaderFor } from "@/lib/desma-learn/signing";

export const SECRET = "desma-learn-test-secret-0123456789abcdef0123";
export const LEARNER = "0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9";
export const OTHER_LEARNER = "5d6e7f80-9102-4a3b-8c4d-5e6f70819203";
export const PHONE = "+919000000001";
export const EMAIL = "learner@example.com";
export const NAME = "Example Learner";

type Channel = "whatsapp" | "call" | "email";

export function consentRecord(
  channels: Channel[],
  over: {
    ageBasis?: string | null;
    parentConsent?: { verifier: string; verifiedAt: string } | null;
    action?: string;
    noticeVersion?: string;
    /** When the learner gave (or changed) it. */
    at?: string;
  } = {},
) {
  return {
    channels,
    purposes: ["counsellor-call"],
    ageBasis: over.ageBasis === undefined ? "adult" : over.ageBasis,
    parentConsent: over.parentConsent ?? null,
    log: [
      {
        id: randomUUID(),
        sequence: 1,
        at: over.at ?? "2026-12-21T09:30:00.000Z",
        action: over.action ?? "granted",
        channels,
        changed: channels,
        purposes: ["counsellor-call"],
        noticeVersion: over.noticeVersion ?? "2026-12-21.1",
        language: "en",
        appVersion: "0.1.0",
        source: { kind: "pathway-stop", stopId: "one-exam-three-countries" },
        parentConsent: !!over.parentConsent,
      },
    ],
  };
}

export type TestEvent = {
  specVersion: string;
  id: string;
  type: string;
  idempotencyKey: string;
  occurredAt: string;
  learner: { id: string; sequence: number };
  data: Record<string, unknown>;
};

function envelope(type: string, data: Record<string, unknown>, o: { learnerId?: string; sequence?: number }): TestEvent {
  return {
    specVersion: "1",
    id: randomUUID(),
    type,
    idempotencyKey: `desma-learn:${type}:${randomUUID()}`,
    occurredAt: "2026-12-21T09:30:00.000Z",
    learner: { id: o.learnerId ?? LEARNER, sequence: o.sequence ?? 1 },
    data: { leadSource: "DESMA LEARN", ...data },
  };
}

export function leadRequested(
  o: {
    learnerId?: string;
    sequence?: number;
    channels?: Channel[];
    contact?: Record<string, string>;
    name?: string | null;
    consent?: ReturnType<typeof consentRecord>;
  } = {},
): TestEvent {
  const channels = o.channels ?? ["whatsapp", "email"];
  const contact =
    o.contact ??
    Object.fromEntries(channels.map((c) => [c, c === "email" ? EMAIL : PHONE]));
  return envelope(
    "lead.requested",
    {
      name: o.name === undefined ? NAME : o.name,
      contact,
      destination: "ireland",
      yearOfStudy: "year-4",
      track: "nclex-rn",
      readinessCoverage: {
        track: "nclex-rn",
        perAreaNeeded: 20,
        areasNeeded: 6,
        areasWithEnoughEvidence: 1,
        areas: [
          { area: "Management of Care", answered: 22 },
          { area: "Safety and Infection Prevention and Control", answered: 9 },
        ],
      },
      requestedFrom: { kind: "pathway-stop", stopId: "one-exam-three-countries" },
      consent: o.consent ?? consentRecord(channels),
    },
    o,
  );
}

export function consentChanged(o: {
  learnerId?: string;
  sequence: number;
  channels: Channel[];
  contact?: Record<string, string>;
  changed?: Channel[];
  /** When the learner made the change (the consent log's time). */
  at?: string;
}): TestEvent {
  const contact = o.contact ?? Object.fromEntries(o.channels.map((c) => [c, c === "email" ? EMAIL : PHONE]));
  return envelope(
    "consent.changed",
    { contact, changedChannels: o.changed ?? o.channels, consent: consentRecord(o.channels, { action: "changed", at: o.at }) },
    o,
  );
}

export function consentWithdrawn(o: { learnerId?: string; sequence: number; withdrawn: Channel[]; remaining: Channel[]; via?: string }): TestEvent {
  return envelope(
    "consent.withdrawn",
    {
      withdrawnChannels: o.withdrawn,
      remainingChannels: o.remaining,
      via: o.via ?? "privacy-page",
      consent: consentRecord(o.remaining, { action: "withdrawn" }),
    },
    o,
  );
}

/** A POST to the inbound endpoint, signed as DESMA LEARN signs it unless told otherwise. */
export function signedRequest(
  event: TestEvent | string,
  o: { secret?: string; ts?: number; signature?: string | null; key?: string | null; eventHeader?: string | null } = {},
): Request {
  const raw = typeof event === "string" ? event : JSON.stringify(event);
  const key = o.key === undefined ? (typeof event === "string" ? "desma-learn:x:1" : event.idempotencyKey) : o.key;
  const ts = o.ts ?? Math.floor(Date.now() / 1000);
  const headers: Record<string, string> = { "content-type": "application/json", "x-desma-timestamp": String(ts) };
  if (key !== null) headers["idempotency-key"] = key;
  const signature = o.signature === undefined ? signatureHeaderFor([o.secret ?? SECRET], ts, key ?? "", raw) : o.signature;
  if (signature !== null) headers["x-desma-signature"] = signature;
  const eventHeader = o.eventHeader === undefined ? (typeof event === "string" ? null : event.type) : o.eventHeader;
  if (eventHeader) headers["x-desma-event"] = eventHeader;
  return new Request("http://localhost/api/integrations/desma-learn", { method: "POST", headers, body: raw });
}
