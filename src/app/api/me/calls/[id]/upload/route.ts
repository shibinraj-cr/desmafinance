import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { badRequest, conflict, forbidden, notFound, unauthorized } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { MAX_RECORDING_BYTES } from "@/lib/call-recording";
import { recorderFor, recordingUpload } from "@/lib/call-recording-data";

export const dynamic = "force-dynamic";

const Body = z.object({
  contentType: z.string().trim().toLowerCase().max(60),
  sizeBytes: z.number().int().positive().max(MAX_RECORDING_BYTES),
});

/** POST /api/me/calls/[id]/upload — where the phone may put this call's recording. */
export const POST = withApiHandler(async (req: Request, { params }: { params: { id: string } }) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const body = Body.parse(await req.json());
  if (!(await recorderFor(userId)).since) throw forbidden("Call recording isn't switched on for you.");

  const call = await prisma.phoneCall.findFirst({ where: { id: params.id, userId } });
  if (!call) throw notFound();
  if (call.status !== "waiting" && call.status !== "missing") throw conflict("This call doesn't need a recording.");

  const target = await recordingUpload(call, body.contentType, body.sizeBytes);
  if (!target) throw badRequest("Not an audio type we accept.", "unsupported_audio");
  return NextResponse.json(target);
});
