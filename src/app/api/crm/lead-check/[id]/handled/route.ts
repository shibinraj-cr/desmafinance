import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { unauthorized, forbidden, notFound } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { leadCheckSeesEveryone, setCheckinHandled } from "@/lib/crm-lead-check-dashboard-data";

export const dynamic = "force-dynamic";

const Body = z.object({ handled: z.boolean() });

/**
 * Mark a check-in answer as dealt with — or undo that. The BDE it is about may,
 * and so may anyone who sees every BDE on the Lead Check dashboard.
 */
export const POST = withApiHandler(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!access.canViewLeads) throw forbidden();

  const { id } = await ctx.params;
  const { handled } = Body.parse(await req.json().catch(() => null));
  const result = await setCheckinHandled({
    checkinId: id,
    handled,
    userId,
    seesEveryone: leadCheckSeesEveryone(access, perms.roleName),
  });
  if (!result) throw notFound();
  return NextResponse.json({ handledAt: result.handledAt?.toISOString() ?? null });
});
