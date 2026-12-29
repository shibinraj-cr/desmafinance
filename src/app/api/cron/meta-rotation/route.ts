import { NextResponse } from "next/server";
import { runRotationSweep } from "@/lib/crm-sheet-rotation";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * The Meta round-robin's recovery sweep, every five minutes (vercel.json),
 * every day — leads arrive around the clock. Places the sheet leads the
 * webhook didn't (out of time, a DB blip, everyone paused) once someone can
 * take them. See runRotationSweep for exactly which leads it touches; it does
 * nothing while the round-robin is off.
 *
 * Auth matches the other crons: Vercel sends `Authorization: Bearer $CRON_SECRET`,
 * and `?key=` is accepted for manual triggering. Fail-closed when unset.
 */
async function handle(req: Request): Promise<NextResponse> {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "CRON_SECRET not set — Meta round-robin sweep disabled" }, { status: 503 });
  }
  const url = new URL(req.url);
  const authed =
    req.headers.get("authorization") === `Bearer ${secret}` || url.searchParams.get("key") === secret;
  if (!authed) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const result = await runRotationSweep(new Date());
  return NextResponse.json({ ok: result.reason !== "error", ...result });
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
