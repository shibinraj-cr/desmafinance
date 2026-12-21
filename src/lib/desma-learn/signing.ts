/**
 * The signature on every call between DESMA LEARN and DesGro, both ways — the
 * contract is DESMA LEARN's docs/CRM-HANDOFF.md ("Transport"):
 *
 *   X-Desma-Timestamp: unix time in whole seconds when the call was signed
 *   Idempotency-Key:   the call's key, exactly as sent
 *   X-Desma-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<idempotency key>.<raw body>">
 *
 * The timestamp and the key are inside the signed string, so an old body cannot
 * be replayed under a fresh timestamp, nor a captured call under a fresh key.
 * The header may carry several comma-separated `v1=` values while the secret is
 * being changed; one match is enough.
 *
 * Pure (no I/O), so both directions are unit-tested against a vector computed
 * with DESMA LEARN's own signing code (tests/desma-learn-signing.test.ts).
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "x-desma-signature";
export const TIMESTAMP_HEADER = "x-desma-timestamp";
export const IDEMPOTENCY_HEADER = "idempotency-key";
export const EVENT_HEADER = "x-desma-event";
export const SIGNATURE_SCHEME = "v1";
/** Five minutes either way of our own clock. */
export const REPLAY_WINDOW_SECONDS = 300;

/** The exact string a signature covers. */
export function signedString(timestamp: number | string, idempotencyKey: string, rawBody: string): string {
  return `${timestamp}.${idempotencyKey}.${rawBody}`;
}

/** Hex HMAC-SHA256 of the signed string, the body taken as UTF-8. */
export function signatureHex(secret: string, timestamp: number | string, idempotencyKey: string, rawBody: string): string {
  return createHmac("sha256", secret).update(signedString(timestamp, idempotencyKey, rawBody), "utf8").digest("hex");
}

/**
 * The X-Desma-Signature value for a call signed with every secret given (one
 * `v1=` per secret, comma-separated), so the receiver accepts it whichever of
 * the two it holds while the secret is being changed.
 */
export function signatureHeaderFor(secrets: readonly string[], timestamp: number, idempotencyKey: string, rawBody: string): string {
  return secrets.map((s) => `${SIGNATURE_SCHEME}=${signatureHex(s, timestamp, idempotencyKey, rawBody)}`).join(",");
}

/** Unix seconds for `now`, as the timestamp header carries it. */
export function unixSeconds(now: Date): number {
  return Math.floor(now.getTime() / 1000);
}

export type SignatureVerdict =
  | { ok: true; timestamp: number }
  /** missing: no timestamp, signature or Idempotency-Key. malformed: not whole seconds, or no readable v1. */
  | { ok: false; problem: "missing" | "malformed" | "mismatch" | "stale" };

/** Every well-formed `v1=` value in the header, as bytes. */
function givenSignatures(header: string): Buffer[] {
  return header
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.startsWith(`${SIGNATURE_SCHEME}=`))
    .map((p) => p.slice(SIGNATURE_SCHEME.length + 1))
    .filter((hex) => /^[0-9a-f]{64}$/i.test(hex))
    .map((hex) => Buffer.from(hex.toLowerCase(), "hex"));
}

/**
 * Check a signed call against every secret we accept (the current one, and the
 * next one while the secret is being changed).
 *
 * Steps as the contract gives them: the raw body exactly as received (before any
 * JSON parsing), the Idempotency-Key exactly as received, every `v1=` value
 * compared in constant time. The window is judged only once a signature is known
 * to be right, so a forger learns nothing about our clock (DESMA LEARN's own
 * verifier does the same); both failures are a 401 either way.
 */
export function verifySignature(input: {
  secrets: readonly string[];
  rawBody: string;
  idempotencyKey: string | null;
  timestampHeader: string | null;
  signatureHeader: string | null;
  now: Date;
}): SignatureVerdict {
  const timestampHeader = input.timestampHeader?.trim() ?? "";
  const signatureHeader = input.signatureHeader ?? "";
  const key = input.idempotencyKey ?? "";
  if (!timestampHeader || !signatureHeader.trim() || !key || input.secrets.length === 0) return { ok: false, problem: "missing" };
  if (!/^\d{1,12}$/.test(timestampHeader)) return { ok: false, problem: "malformed" };
  const given = givenSignatures(signatureHeader);
  if (given.length === 0) return { ok: false, problem: "malformed" };

  const timestamp = Number(timestampHeader);
  let match = false;
  // Every pair is compared, without stopping at the first match, so how long
  // this takes says nothing about which value (or which secret) matched.
  for (const secret of input.secrets) {
    const expected = Buffer.from(signatureHex(secret, timestampHeader, key, input.rawBody), "hex");
    for (const g of given) {
      if (g.length === expected.length && timingSafeEqual(g, expected)) match = true;
    }
  }
  if (!match) return { ok: false, problem: "mismatch" };
  if (Math.abs(unixSeconds(input.now) - timestamp) > REPLAY_WINDOW_SECONDS) return { ok: false, problem: "stale" };
  return { ok: true, timestamp };
}
