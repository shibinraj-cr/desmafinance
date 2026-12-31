import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { forbidden, notFound, unauthorized } from "@/lib/http-error";
import { getCrmAccess } from "@/lib/crm-rbac";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

const Body = z.object({ enabled: z.boolean() });

/** PUT /api/crm/call-recorders/[userId] — switch call recording on or off for one BDE. */
export const PUT = withApiHandler(async (req: Request, { params }: { params: { userId: string } }) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  if (!(await getCrmAccess(userId, perms)).canManageSettings) throw forbidden();
  const { enabled } = Body.parse(await req.json());

  const bde = await prisma.leadPulseRole.findUnique({ where: { userId: params.userId }, select: { role: true } });
  if (!bde || !["l1", "l2"].includes(bde.role)) throw notFound("Not a BDE.");

  // Switching on again starts afresh, so calls made while it was off stay private.
  const on = { enabled: true, enabledAt: new Date(), enabledById: userId };
  const current = await prisma.callRecorder.findUnique({ where: { userId: params.userId } });
  if (enabled && !current?.enabled) {
    await prisma.callRecorder.upsert({ where: { userId: params.userId }, create: { userId: params.userId, ...on }, update: on });
  } else if (!enabled && current?.enabled) {
    await prisma.callRecorder.update({ where: { userId: params.userId }, data: { enabled: false } });
  }
  return NextResponse.json({ ok: true });
});
