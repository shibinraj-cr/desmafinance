import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api";
import { notFound, unauthorized } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { notifyRecorderOwner } from "@/lib/call-recording-data";

export const dynamic = "force-dynamic";

/** POST /api/me/calls/[id]/delete-request — "this was a personal call, please delete it". */
export const POST = withApiHandler(async (_req: Request, { params }: { params: { id: string } }) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const call = await prisma.phoneCall.findFirst({ where: { id: params.id, userId, status: { not: "deleted" } } });
  if (!call) throw notFound();
  if (!call.deleteRequestedAt) {
    await prisma.phoneCall.update({ where: { id: call.id }, data: { deleteRequestedAt: new Date() } });
    await notifyRecorderOwner(userId, "call_delete_request");
  }
  return NextResponse.json({ ok: true });
});
