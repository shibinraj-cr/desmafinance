import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { unauthorized } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { notifyRecorderOwner } from "@/lib/call-recording-data";

export const dynamic = "force-dynamic";

const Body = z.object({ ids: z.array(z.string().max(40)).min(1).max(1000) });

/** POST /api/me/calls/missing — answered calls the phone found no recording for. */
export const POST = withApiHandler(async (req: Request) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const { ids } = Body.parse(await req.json());
  const { count } = await prisma.phoneCall.updateMany({
    where: { id: { in: ids }, userId, status: "waiting" },
    data: { status: "missing" },
  });
  if (count) await notifyRecorderOwner(userId, "call_recording_missing");
  return NextResponse.json({ ok: true, count });
});
