import { NextResponse } from "next/server";
import { runLeadCheckSweep } from "@/lib/crm-lead-check-data";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Lead Handling Check sweep, every five minutes (vercel.json): sends the
 * WhatsApp check-in to candidates whose lead reached a BDE the configured hours
 * ago. Does nothing until switched on (`lead_check_enabled`). See
 * runLeadCheckSweep in src/lib/crm-lead-check-data.ts.
 *
 * Auth matches the other crons: Vercel sends `Authorization: Bearer $CRON_SECRET`,
 * and `?key=` is accepted for manual triggering. Fail-closed when unset.
 */
async function handle(req: Request): Promise<NextResponse> {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "CRON_SECRET not set — lead check disabled" }, { status: 503 });
  }
  const url = new URL(req.url);
  const authed =
    req.headers.get("authorization") === `Bearer ${secret}` || url.searchParams.get("key") === secret;
  if (!authed) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const summary = await runLeadCheckSweep(new Date());
  return NextResponse.json({ ok: true, ...summary });
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
