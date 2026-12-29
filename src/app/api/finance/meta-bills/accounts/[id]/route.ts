import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { withApiHandler } from "@/lib/api";
import { notFound } from "@/lib/http-error";
import { recordAudit } from "@/lib/audit";
import { requireMetaBills } from "@/lib/meta-bills/access";

export const dynamic = "force-dynamic";

const Schema = z.object({ active: z.boolean() });

/** PATCH — pause or resume the daily import. Bills already recorded stay. */
export const PATCH = withApiHandler(async (req: Request, { params }: { params: { id: string } }) => {
  const { userId } = await requireMetaBills("manage");
  const { active } = Schema.parse(await req.json());
  const { count } = await prisma.metaBillAccount.updateMany({ where: { id: params.id }, data: { active, lastError: null } });
  if (!count) throw notFound("That ad account is no longer on the list");
  await recordAudit({ entityType: "MetaBillAccount", entityId: params.id, action: "UPDATE", userId, changes: { active } });
  return NextResponse.json({ ok: true });
});
