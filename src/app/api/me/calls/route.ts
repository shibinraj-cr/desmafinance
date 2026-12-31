import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { unauthorized } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { recorderFor, syncCalls } from "@/lib/call-recording-data";

export const dynamic = "force-dynamic";

const Body = z.object({
  callLog: z.boolean(),
  audio: z.boolean(),
  calls: z
    .array(
      z.object({
        phone: z.string().trim().max(40).nullable(),
        direction: z.enum(["incoming", "outgoing"]),
        startedAt: z.number().int().positive().max(8.64e15),
        durationSec: z.number().int().min(0).max(24 * 60 * 60),
      }),
    )
    .max(1000),
});

/**
 * POST /api/me/calls — the phone sends its recent calls and hears back which
 * recordings are still wanted. Safe to repeat: a call is filed once.
 */
export const POST = withApiHandler(async (req: Request) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const body = Body.parse(await req.json());

  const { since } = await recorderFor(userId);
  if (!since) return NextResponse.json({ enabled: false, wanted: [] });

  const wanted = await syncCalls(userId, since, body.calls.map((c) => ({ ...c, phone: c.phone || null, startedAt: new Date(c.startedAt) })));
  await prisma.callRecorder.update({
    where: { userId },
    data: { callLogOk: body.callLog, audioOk: body.audio, lastSyncAt: new Date() },
  });
  return NextResponse.json({ enabled: true, wanted });
});
