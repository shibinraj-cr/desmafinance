import { NextResponse } from "next/server";
import { sendDueWithdrawals } from "@/lib/desma-learn/outbox";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * DESMA LEARN withdrawal outbox, every five minutes (vercel.json): sends the
 * withdrawals that are due (a WhatsApp STOP, a counsellor's "Stop contact") to
 * DESMA LEARN, signed, with backoff. Does nothing but count until
 * DESMA_LEARN_BASE_URL and DESMA_LEARN_CRM_SECRET are set. Answers counts only;
 * `stuck` above 0 means a withdrawal has failed 17 tries or more. See
 * src/lib/desma-learn/outbox.ts.
 *
 * Auth matches the other crons: Vercel sends `Authorization: Bearer $CRON_SECRET`,
 * and `?key=` is accepted for manual triggering. Fail-closed when unset.
 */
async function handle(req: Request): Promise<NextResponse> {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "CRON_SECRET not set — DESMA LEARN outbox disabled" }, { status: 503 });
  }
  const url = new URL(req.url);
  const authed =
    req.headers.get("authorization") === `Bearer ${secret}` || url.searchParams.get("key") === secret;
  if (!authed) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  // The real clock, read afresh for each try (never one time for the batch).
  const summary = await sendDueWithdrawals();
  return NextResponse.json({ ok: true, ...summary });
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
