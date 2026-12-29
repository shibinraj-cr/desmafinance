import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { withApiHandler } from "@/lib/api";
import { badRequest, conflict } from "@/lib/http-error";
import { recordAudit } from "@/lib/audit";
import { toPrismaDate, todayIst } from "@/lib/lead-pulse-dates";
import { requireMetaBills } from "@/lib/meta-bills/access";
import { cleanAdAccountId } from "@/lib/meta-bills/core";
import { MetaGraphError, readAdAccount } from "@/lib/meta-bills/graph";
import { readToken } from "@/lib/meta-bills/sync";

export const dynamic = "force-dynamic";

const Schema = z.object({
  adAccountId: z.string().max(40),
  name: z.string().trim().min(1).max(100),
  importFrom: z.string().regex(/^20\d{2}-\d{2}-\d{2}$/),
});

/**
 * POST /api/finance/meta-bills/accounts — put an ad account on the list.
 * With a token saved, Meta must confirm we can read it and that it bills in
 * rupees; without one it still counts for PDF uploads.
 */
export const POST = withApiHandler(async (req: Request) => {
  const { userId } = await requireMetaBills("manage");
  const b = Schema.parse(await req.json());
  const adAccountId = cleanAdAccountId(b.adAccountId);
  if (!adAccountId) throw badRequest("Enter the ad account ID, digits only");
  if (Number.isNaN(Date.parse(b.importFrom)) || b.importFrom > todayIst()) throw badRequest("Pick a start date that is not in the future");
  if (await prisma.metaBillAccount.findUnique({ where: { adAccountId }, select: { id: true } })) throw conflict("That ad account is already on the list");
  try {
    const token = await readToken();
    if (token) {
      const { currency } = await readAdAccount(token, adAccountId);
      if (currency && currency !== "INR") throw badRequest(`That ad account bills in ${currency}, not rupees`);
    }
  } catch (e) {
    if (e instanceof MetaGraphError) throw badRequest(e.message);
    throw e;
  }
  const a = await prisma.metaBillAccount.create({
    data: { adAccountId, name: b.name, importFrom: toPrismaDate(b.importFrom), createdById: userId },
    select: { id: true },
  });
  await recordAudit({ entityType: "MetaBillAccount", entityId: a.id, action: "CREATE", userId, changes: { adAccountId, name: b.name, importFrom: b.importFrom } });
  return NextResponse.json({ id: a.id });
});
