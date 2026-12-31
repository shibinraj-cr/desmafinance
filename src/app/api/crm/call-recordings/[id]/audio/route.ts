import { withApiHandler } from "@/lib/api";
import { forbidden, notFound, unauthorized } from "@/lib/http-error";
import { audioRange } from "@/lib/call-recording";
import { canReviewCalls, openRecording } from "@/lib/call-recording-data";
import { getCrmAccess } from "@/lib/crm-rbac";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/call-recordings/[id]/audio — play a recording: whoever reviews
 * calls, and the BDE who made it. Always a partial response (see audioRange).
 */
export const GET = withApiHandler(async (req: Request, { params }: { params: { id: string } }) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const call = await prisma.phoneCall.findUnique({ where: { id: params.id } });
  if (!call) throw notFound();
  if (call.userId !== userId && !canReviewCalls(await getCrmAccess(userId, perms), perms)) throw forbidden();
  if (call.status !== "uploaded" || !call.blobPathname || !call.sizeBytes) throw notFound("There is no recording of this call.");

  const range = audioRange(req.headers.get("range"), call.sizeBytes);
  if (!range) return new Response(null, { status: 416, headers: { "content-range": `bytes */${call.sizeBytes}` } });
  const body = await openRecording(call.blobPathname, range);
  if (!body) throw notFound("That recording is no longer in storage.");

  // A player fetches one listen in many pieces: log it once per person per hour.
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const logged = await prisma.callRecordingAccess.count({
    where: { callId: call.id, userId, action: "play", at: { gte: hourAgo } },
  });
  if (!logged) await prisma.callRecordingAccess.create({ data: { callId: call.id, userId, action: "play" } });

  return new Response(body as ReadableStream, {
    status: 206,
    headers: {
      "content-type": call.contentType ?? "application/octet-stream",
      "content-length": String(range.end - range.start + 1),
      "content-range": `bytes ${range.start}-${range.end}/${call.sizeBytes}`,
      "accept-ranges": "bytes",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
});
