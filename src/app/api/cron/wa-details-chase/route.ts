import { NextResponse } from "next/server";
import { runDetailsChaseSweep } from "@/lib/crm-wa-chase-data";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * WhatsApp details auto-ask sweep, every five minutes (vercel.json): answers
 * replies once the candidate has gone quiet, sends the follow-up templates
 * that are due, stops chases a person has taken over, and moves leads that
 * never replied to the configured stage. Sends nothing unless the mode is live
 * (`wa_chase_mode`). See runDetailsChaseSweep in src/lib/crm-wa-chase-data.ts.
 *
 * Auth matches the other crons: Vercel sends `Authorization: Bearer $CRON_SECRET`,
 * and `?key=` is accepted for manual triggering. Fail-closed when unset.
 */
async function handle(req: Request): Promise<NextResponse> {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "CRON_SECRET not set — details auto-ask disabled" }, { status: 503 });
  }
  const url = new URL(req.url);
  const authed =
    req.headers.get("authorization") === `Bearer ${secret}` || url.searchParams.get("key") === secret;
  if (!authed) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const summary = await runDetailsChaseSweep(new Date());
  return NextResponse.json({ ok: true, ...summary });
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
