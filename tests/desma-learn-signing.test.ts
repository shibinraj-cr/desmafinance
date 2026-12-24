/**
 * The signature between DESMA LEARN and DesGro (CRM-HANDOFF.md, "Transport").
 *
 * The three VECTOR_* values were computed with DESMA LEARN's own signing code
 * (apps/web/src/server/crm/signing.ts, `signatureFor`, which `signedHeaders`
 * uses for every call it signs) on these exact inputs,
 * and DESMA LEARN's own verifier accepted the first. Matching them byte for
 * byte is what proves the two sides agree; everything else here is behaviour.
 * The secret is a made-up test value.
 */
import { describe, expect, it } from "vitest";
import {
  REPLAY_WINDOW_SECONDS,
  signatureHeaderFor,
  signatureHex,
  signedString,
  verifySignature,
} from "@/lib/desma-learn/signing";
import { desmaLearnSecrets, withdrawalTarget, withdrawalUrlFrom } from "@/lib/desma-learn/config";
import { withdrawalBody } from "@/lib/desma-learn/outbox";

const SECRET = "desma-learn-test-vector-secret-0123456789abcdef";
const NEXT = "desma-learn-test-vector-secret-NEXT-9876543210fedcba";
const TS = 1766311200;
const AT = new Date(TS * 1000);

const KEY = "desma-learn:lead.requested:9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const BODY =
  '{"specVersion":"1","id":"3f6b0c1e-2a4d-4c5e-9f10-6a7b8c9d0e1f","type":"lead.requested","idempotencyKey":"desma-learn:lead.requested:9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d","occurredAt":"2026-12-21T09:30:00.000Z","learner":{"id":"0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9","sequence":1},"data":{"leadSource":"DESMA LEARN","name":"Example Learner","contact":{"whatsapp":"+919000000001"}}}';
const VECTOR_LEAD = "v1=d8b4b0634ccfd721ce553fbc39a65101f887359c39a93bfd4a5f74756411d239";

// Non-ASCII, so the body is hashed as UTF-8 bytes on both sides.
const UNICODE_KEY = "desma-learn:consent.changed:1b2c3d4e-5f60-4718-9a2b-3c4d5e6f7081";
const UNICODE_BODY = JSON.stringify({ name: "Lérner മല" });
const VECTOR_UNICODE = "v1=a0a1fa3f29ae8d4ada70c1ad44480b0b08bb9f58dcda91b1ef74011d84796f17";

// DesGro → DESMA LEARN: a withdrawal, as outbox.ts builds and signs it.
const OUT_TS = 1766311500;
const OUT_KEY = "desgro-withdrawal:test-0001";
const OUT_BODY =
  '{"learnerId":"0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9","channels":["whatsapp"],"reason":"whatsapp-stop","requestedAt":"2026-12-21T10:05:00.000Z"}';
const VECTOR_OUT = "v1=40420dab9207c7cc2469f5545f2ee5729a8b682f68f889b58181d4a33362b220";

function verify(over: Partial<Parameters<typeof verifySignature>[0]> = {}) {
  return verifySignature({
    secrets: [SECRET],
    rawBody: BODY,
    idempotencyKey: KEY,
    timestampHeader: String(TS),
    signatureHeader: VECTOR_LEAD,
    now: AT,
    ...over,
  });
}

describe("the vectors from DESMA LEARN's own signing code", () => {
  it("signs a lead.requested exactly as DESMA LEARN does", () => {
    expect(signedString(TS, KEY, BODY)).toBe(`${TS}.${KEY}.${BODY}`);
    expect(signatureHeaderFor([SECRET], TS, KEY, BODY)).toBe(VECTOR_LEAD);
  });

  it("hashes a non-ASCII body as UTF-8, as DESMA LEARN does", () => {
    expect(UNICODE_BODY).toBe('{"name":"Lérner മല"}');
    expect(signatureHeaderFor([SECRET], TS, UNICODE_KEY, UNICODE_BODY)).toBe(VECTOR_UNICODE);
  });

  it("builds and signs the outbound withdrawal exactly as DESMA LEARN expects", () => {
    const body = withdrawalBody({
      learnerId: "0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9",
      channels: ["whatsapp"],
      reason: "whatsapp-stop",
      requestedAt: new Date("2026-12-21T10:05:00.000Z"),
    });
    expect(body).toBe(OUT_BODY);
    expect(signatureHeaderFor([SECRET], OUT_TS, OUT_KEY, body)).toBe(VECTOR_OUT);
  });

  it("accepts DESMA LEARN's signature", () => {
    expect(verify()).toEqual({ ok: true, timestamp: TS });
    expect(verify({ rawBody: UNICODE_BODY, idempotencyKey: UNICODE_KEY, signatureHeader: VECTOR_UNICODE }).ok).toBe(true);
  });
});

describe("verifySignature", () => {
  it("refuses a wrong signature", () => {
    const flipped = VECTOR_LEAD.slice(0, -1) + (VECTOR_LEAD.endsWith("9") ? "8" : "9");
    expect(verify({ signatureHeader: flipped })).toEqual({ ok: false, problem: "mismatch" });
    expect(verify({ secrets: ["another-secret-that-is-long-enough-000000"] })).toEqual({ ok: false, problem: "mismatch" });
  });

  it("refuses a body changed by one byte", () => {
    expect(verify({ rawBody: BODY.replace("Example", "Exbmple") })).toEqual({ ok: false, problem: "mismatch" });
    // Re-serialised JSON is a different body: the RAW bytes are what was signed.
    expect(verify({ rawBody: JSON.stringify(JSON.parse(BODY), null, 1) })).toEqual({ ok: false, problem: "mismatch" });
  });

  it("refuses a stale timestamp either side of the 300-second window, and takes one inside it", () => {
    expect(REPLAY_WINDOW_SECONDS).toBe(300);
    expect(verify({ now: new Date((TS + 301) * 1000) })).toEqual({ ok: false, problem: "stale" });
    expect(verify({ now: new Date((TS - 301) * 1000) })).toEqual({ ok: false, problem: "stale" });
    expect(verify({ now: new Date((TS + 300) * 1000) }).ok).toBe(true);
    expect(verify({ now: new Date((TS - 300) * 1000) }).ok).toBe(true);
  });

  it("refuses a replay under a fresh timestamp or a fresh key", () => {
    // A captured signature resent with a new timestamp no longer matches…
    expect(verify({ timestampHeader: String(TS + 60), now: new Date((TS + 60) * 1000) })).toEqual({ ok: false, problem: "mismatch" });
    // …nor under another Idempotency-Key.
    expect(verify({ idempotencyKey: `${KEY}-2` })).toEqual({ ok: false, problem: "mismatch" });
  });

  it("refuses a request missing the key, the timestamp or the signature", () => {
    expect(verify({ idempotencyKey: null })).toEqual({ ok: false, problem: "missing" });
    expect(verify({ idempotencyKey: "" })).toEqual({ ok: false, problem: "missing" });
    expect(verify({ timestampHeader: null })).toEqual({ ok: false, problem: "missing" });
    expect(verify({ signatureHeader: null })).toEqual({ ok: false, problem: "missing" });
    expect(verify({ secrets: [] })).toEqual({ ok: false, problem: "missing" });
  });

  it("refuses a timestamp that is not whole seconds, and a signature that is not v1 hex", () => {
    expect(verify({ timestampHeader: "1766311200.5" })).toEqual({ ok: false, problem: "malformed" });
    expect(verify({ timestampHeader: "-1766311200" })).toEqual({ ok: false, problem: "malformed" });
    expect(verify({ signatureHeader: VECTOR_LEAD.replace("v1=", "v2=") })).toEqual({ ok: false, problem: "malformed" });
    expect(verify({ signatureHeader: "v1=zz" })).toEqual({ ok: false, problem: "malformed" });
  });

  it("takes either secret while it is being changed, and any matching v1 value", () => {
    const withNext = `v1=${signatureHex(NEXT, TS, KEY, BODY)}`;
    expect(verify({ secrets: [SECRET, NEXT], signatureHeader: withNext }).ok).toBe(true);
    expect(verify({ secrets: [SECRET], signatureHeader: withNext })).toEqual({ ok: false, problem: "mismatch" });
    // Two values in one header (the sender mid-rotation): one match is enough.
    expect(verify({ signatureHeader: `v1=${"0".repeat(64)}, ${VECTOR_LEAD}` }).ok).toBe(true);
    // DesGro's own calls carry one value per secret.
    expect(signatureHeaderFor([SECRET, NEXT], TS, KEY, BODY)).toBe(`${VECTOR_LEAD},${withNext}`);
  });
});

describe("settings", () => {
  it("is off without a secret of at least 32 characters, and the next secret alone switches nothing on", () => {
    expect(desmaLearnSecrets({})).toBeNull();
    expect(desmaLearnSecrets({ DESMA_LEARN_CRM_SECRET: "too-short" })).toBeNull();
    expect(desmaLearnSecrets({ DESMA_LEARN_CRM_SECRET_NEXT: NEXT })).toBeNull();
    expect(desmaLearnSecrets({ DESMA_LEARN_CRM_SECRET: SECRET })).toEqual([SECRET]);
    expect(desmaLearnSecrets({ DESMA_LEARN_CRM_SECRET: SECRET, DESMA_LEARN_CRM_SECRET_NEXT: NEXT })).toEqual([SECRET, NEXT]);
  });

  it("sends withdrawals only to an https origin (http for localhost), with no credentials in it", () => {
    expect(withdrawalUrlFrom("https://learn.example.com")).toBe("https://learn.example.com/api/crm/inbound/withdrawal");
    expect(withdrawalUrlFrom("https://learn.example.com/")).toBe("https://learn.example.com/api/crm/inbound/withdrawal");
    expect(withdrawalUrlFrom("http://localhost:3100")).toBe("http://localhost:3100/api/crm/inbound/withdrawal");
    expect(withdrawalUrlFrom("http://learn.example.com")).toBeNull();
    expect(withdrawalUrlFrom("https://user:pass@learn.example.com")).toBeNull();
    expect(withdrawalUrlFrom("https://learn.example.com?x=1")).toBeNull();
    expect(withdrawalUrlFrom("not a url")).toBeNull();
    expect(withdrawalTarget({ DESMA_LEARN_BASE_URL: "https://learn.example.com" })).toBeNull();
    expect(withdrawalTarget({ DESMA_LEARN_BASE_URL: "https://learn.example.com", DESMA_LEARN_CRM_SECRET: SECRET })).toEqual({
      url: "https://learn.example.com/api/crm/inbound/withdrawal",
      secrets: [SECRET],
    });
  });
});
