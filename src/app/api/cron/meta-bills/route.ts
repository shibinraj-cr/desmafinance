import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import { redact } from "@/lib/bank/secrets";
import { syncMetaBills } from "@/lib/meta-bills/sync";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Meta Bills import — daily at 08:30 IST (vercel.json). Does nothing until a
 * token and an ad account are saved on /finance/meta-bills. A long first
 * import that runs out of time carries on from where it stopped next run.
 *
 * Auth matches the other crons; fail-closed when CRON_SECRET is unset.
 */
async function handle(req: Request): Promise<NextResponse> {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "CRON_SECRET not set — Meta bills import disabled" }, { status: 503 });
  const url = new URL(req.url);
  const authed = req.headers.get("authorization") === `Bearer ${secret}` || url.searchParams.get("key") === secret;
  if (!authed) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  try {
    const r = await syncMetaBills(Date.now() + 240_000);
    const failed = r.accounts.some((a) => a.error);
    return NextResponse.json({ ok: !failed, ...r }, { status: failed ? 500 : 200 });
  } catch (e) {
    logger.error("meta_bills_cron_failed", { message: redact(e instanceof Error ? e.message : String(e)) });
    return NextResponse.json({ ok: false, error: "meta bills import failed" }, { status: 500 });
  }
}

export const GET = handle;
export const POST = handle;
