import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api";
import { badRequest } from "@/lib/http-error";
import { requireMetaBills } from "@/lib/meta-bills/access";
import { syncMetaBills } from "@/lib/meta-bills/sync";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** POST /api/finance/meta-bills/sync — run the daily import now. */
export const POST = withApiHandler(async () => {
  await requireMetaBills("manage");
  const r = await syncMetaBills(Date.now() + 240_000);
  if (!r.connected) throw badRequest("Save a Meta token first");
  if (r.accounts.length === 0) throw badRequest("Add an ad account first");
  return NextResponse.json(r);
});
