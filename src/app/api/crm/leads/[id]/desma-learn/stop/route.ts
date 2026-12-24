import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { withApiHandler } from "@/lib/api";
import { badRequest, forbidden, notFound, unauthorized } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { canEditLead, getCrmAccess } from "@/lib/crm-rbac";
import { counsellorStop } from "@/lib/desma-learn/stop";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const BodySchema = z.object({ channel: z.enum(["whatsapp", "call", "email", "all"]) });

/**
 * POST /api/crm/leads/[id]/desma-learn/stop — a counsellor's "Stop contact" on
 * a DESMA LEARN lead, for one channel or all of them. Contact stops in DesGro
 * at once; DESMA LEARN is told (signed, from the outbox) so the learner's own
 * record shows it. Anyone who may edit the lead may stop contact.
 */
export const POST = withApiHandler(async (req: Request, { params }: { params: { id: string } }) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  const lead = await prisma.lead.findUnique({ where: { id: params.id }, select: { id: true, assignedToId: true } });
  if (!lead) throw notFound();
  if (!canEditLead(access, lead, userId)) throw forbidden();

  const { channel } = BodySchema.parse(await req.json().catch(() => null));
  const result = await counsellorStop({ leadId: lead.id, channels: channel === "all" ? "all" : [channel], actorId: userId });
  if (!result) throw badRequest("This lead did not come from DESMA LEARN.", "not_desma_learn");
  return NextResponse.json({ stopped: result.stopped, allowed: result.allowed });
});
