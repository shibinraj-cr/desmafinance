import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import { desmaLearnSecrets } from "@/lib/desma-learn/config";
import { parseEvent } from "@/lib/desma-learn/events";
import { ingestDesmaLearnEvent } from "@/lib/desma-learn/ingest";
import { EVENT_HEADER, IDEMPOTENCY_HEADER, SIGNATURE_HEADER, TIMESTAMP_HEADER, verifySignature } from "@/lib/desma-learn/signing";
import { safeError } from "@/lib/desma-learn/log";
import { siteBaseUrlFromHeaders } from "@/lib/site-url";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;

/** An event is a few kilobytes; the consent log is the only part that grows. */
const MAX_BODY_BYTES = 256 * 1024;

/**
 * DESMA LEARN → CRM: one signed event per POST (lead.requested,
 * consent.changed, consent.withdrawn). The contract is DESMA LEARN's
 * docs/CRM-HANDOFF.md; DESMA_LEARN.md says what DesGro does with each.
 *
 * Public (src/middleware.ts lets /api/integrations through the session gate);
 * the only credential is X-Desma-Signature, an HMAC of the timestamp, the
 * Idempotency-Key and the RAW body with DESMA_LEARN_CRM_SECRET (or, while the
 * secret is being changed, DESMA_LEARN_CRM_SECRET_NEXT).
 *
 *   404  DESMA_LEARN_CRM_SECRET is not set (or too short): the endpoint is off
 *   413  the body is too large to be an event (checked before anything else is read)
 *   401  invalid_signature — missing or wrong timestamp, key or signature
 *        stale_request    — signed correctly, but more than 300 s from our clock
 *   400  invalid_body — signed correctly, but not an event that can be tied to
 *        a learner, or a new lead that cannot be read. Never for a change or a
 *        withdrawal of a learner we can identify: those are always taken.
 *   200  { ok, duplicate, outcome } — applied, a repeat (applied once only),
 *        stale (an older sequence), unknown_learner (nothing to apply) or
 *        refused_under_18 (no verified parent's consent: nothing created)
 *   500  the database failed — DESMA LEARN retries, and the retry is safe
 *
 * Nothing logged here holds the body or a contact detail.
 */
export async function POST(req: Request) {
  const secrets = desmaLearnSecrets();
  if (!secrets) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "payload_too_large" }, { status: 413 });
  }
  const rawBody = await req.text().catch(() => null);
  if (rawBody === null) return NextResponse.json({ error: "invalid_body" }, { status: 400 });
  if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "payload_too_large" }, { status: 413 });
  }

  // The key exactly as received: it is inside the signed string.
  const idempotencyKey = req.headers.get(IDEMPOTENCY_HEADER);
  const verdict = verifySignature({
    secrets,
    rawBody,
    idempotencyKey,
    timestampHeader: req.headers.get(TIMESTAMP_HEADER),
    signatureHeader: req.headers.get(SIGNATURE_HEADER),
    now: new Date(),
  });
  if (!verdict.ok) {
    logger.warn("desma_learn_bad_signature", { problem: verdict.problem });
    const error = verdict.problem === "stale" ? "stale_request" : "invalid_signature";
    return NextResponse.json({ error }, { status: 401 });
  }

  // Only now is the body parsed.
  let body: unknown;
  try {
    body = JSON.parse(rawBody) as unknown;
  } catch {
    logger.warn("desma_learn_invalid_body", { problem: "not JSON" });
    return NextResponse.json({ error: "invalid_body", message: "The body is not JSON." }, { status: 400 });
  }
  const parsed = parseEvent(body, { idempotencyKey: idempotencyKey!, eventHeader: req.headers.get(EVENT_HEADER) });
  if (!parsed.ok) {
    logger.warn("desma_learn_invalid_body", { problem: parsed.problem });
    return NextResponse.json({ error: "invalid_body", message: parsed.problem }, { status: 400 });
  }

  try {
    const result = await ingestDesmaLearnEvent(parsed.event, { baseUrl: siteBaseUrlFromHeaders(req.headers) });
    return NextResponse.json({ ok: true, duplicate: result.duplicate, outcome: result.outcome });
  } catch (e) {
    logger.error("desma_learn_ingest_failed", {
      eventId: parsed.event.envelope.id,
      type: parsed.event.envelope.type,
      ...safeError(e),
    });
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
