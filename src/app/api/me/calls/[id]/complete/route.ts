import { NextResponse } from "next/server";
import { del } from "@vercel/blob";
import { withApiHandler } from "@/lib/api";
import { conflict, notFound, unauthorized } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { storedSize } from "@/lib/call-recording-data";

export const dynamic = "force-dynamic";

/** POST /api/me/calls/[id]/complete — the phone finished; believe the storage, not the phone. */
export const POST = withApiHandler(async (_req: Request, { params }: { params: { id: string } }) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();

  const call = await prisma.phoneCall.findFirst({ where: { id: params.id, userId } });
  if (!call) throw notFound();
  if (call.status === "uploaded") return NextResponse.json({ ok: true });
  const size = call.blobPathname ? await storedSize(call.blobPathname) : null;
  if (!call.blobPathname || !size) throw conflict("The recording didn't arrive.", "not_stored");

  const { count } = await prisma.phoneCall.updateMany({
    where: { id: call.id, status: { in: ["waiting", "missing"] } },
    data: { status: "uploaded", sizeBytes: size, uploadedAt: new Date() },
  });
  // Deleted while the phone was still uploading: the audio must not stay behind.
  if (!count) {
    const now = await prisma.phoneCall.findUnique({ where: { id: call.id }, select: { status: true } });
    if (now?.status === "deleted") await del(call.blobPathname);
  }
  return NextResponse.json({ ok: true });
});
