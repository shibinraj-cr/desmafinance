import { NextResponse } from "next/server";
import { runQualifiedSweep } from "@/lib/crm-qualified-data";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Records the leads that have newly met the Qualified rule, hourly
 * (vercel.json). The rule waits 24 hours before it counts a lead, so there is
 * nothing to gain from running it more often. Writes to our own table only;
 * nothing is sent to Meta.
 *
 * Auth matches the other crons: Vercel sends `Authorization: Bearer $CRON_SECRET`,
 * and `?key=` is accepted for manual triggering. Fail-closed when unset.
 */
async function handle(req: Request): Promise<NextResponse> {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "CRON_SECRET not set — Qualified recording disabled" }, { status: 503 });
  }
  const url = new URL(req.url);
  const authed =
    req.headers.get("authorization") === `Bearer ${secret}` || url.searchParams.get("key") === secret;
  if (!authed) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const run = await runQualifiedSweep(new Date());
  return NextResponse.json({ ok: true, ...run });
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
