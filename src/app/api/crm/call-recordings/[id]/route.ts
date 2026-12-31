import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api";
import { forbidden, notFound, unauthorized } from "@/lib/http-error";
import { canReviewCalls, deleteRecording } from "@/lib/call-recording-data";
import { getCrmAccess } from "@/lib/crm-rbac";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

/** DELETE /api/crm/call-recordings/[id] — remove a recording for good. */
export const DELETE = withApiHandler(async (_req: Request, { params }: { params: { id: string } }) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  if (!canReviewCalls(await getCrmAccess(userId, perms), perms)) throw forbidden();
  const call = await prisma.phoneCall.findUnique({ where: { id: params.id } });
  if (!call || call.status === "deleted") throw notFound();
  await deleteRecording(call, userId);
  return NextResponse.json({ ok: true });
});
