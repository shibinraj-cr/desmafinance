import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api";
import { forbidden, unauthorized } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { recorderFor } from "@/lib/call-recording-data";

export const dynamic = "force-dynamic";

async function me(): Promise<string> {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  return userId;
}

/** GET /api/me/call-recording — does this person's phone send its calls, and since when. */
export const GET = withApiHandler(async () => {
  const userId = await me();
  const { recorder, since } = await recorderFor(userId);
  // The person's own recorded calls, so they can point out a personal one.
  const calls = recorder?.enabled
    ? await prisma.phoneCall.findMany({
        where: { userId, durationSec: { gt: 0 }, status: { not: "deleted" } },
        orderBy: { startedAt: "desc" },
        take: 50,
        select: {
          id: true,
          phone: true,
          direction: true,
          startedAt: true,
          durationSec: true,
          status: true,
          deleteRequestedAt: true,
          lead: { select: { candidateName: true } },
        },
      })
    : [];
  return NextResponse.json({
    enabled: !!recorder?.enabled,
    accepted: !!recorder?.acceptedAt,
    since: since?.getTime() ?? null,
    calls: calls.map(({ lead, deleteRequestedAt, ...c }) => ({
      ...c,
      leadName: lead?.candidateName ?? null,
      deleteRequested: !!deleteRequestedAt,
    })),
  });
});

/** POST /api/me/call-recording — the person agrees to the notice shown in the app. */
export const POST = withApiHandler(async () => {
  const userId = await me();
  const { recorder } = await recorderFor(userId);
  if (!recorder?.enabled) throw forbidden("Call recording isn't switched on for you.");
  if (!recorder.acceptedAt) await prisma.callRecorder.update({ where: { userId }, data: { acceptedAt: new Date() } });
  const { since } = await recorderFor(userId);
  return NextResponse.json({ ok: true, since: since?.getTime() ?? null });
});
