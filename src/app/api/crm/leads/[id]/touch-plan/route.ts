import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api";
import { forbidden, notFound, unauthorized } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { prisma } from "@/lib/prisma";
import { loadTouchPlan } from "@/lib/crm-remarketing-rule-data";

export const dynamic = "force-dynamic";

// GET /api/crm/leads/[id]/touch-plan — the lead's touch-point count and next
// suggested date, for the "Schedule the next step" dialog. `plan` is null when
// the lead has no tracker.
export const GET = withApiHandler(async (_req: Request, { params }: { params: { id: string } }) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!access.canViewLeads) throw forbidden();
  const lead = await prisma.lead.findUnique({
    where: { id: params.id },
    select: {
      id: true, assignedToId: true, assignedAt: true, createdAt: true, statusId: true,
      status: { select: { code: true, label: true, kind: true } },
    },
  });
  if (!lead) throw notFound("Lead not found");
  return NextResponse.json({ plan: await loadTouchPlan(lead) });
});
