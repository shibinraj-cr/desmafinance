import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { withApiHandler } from "@/lib/api";
import { unauthorized, forbidden, notFound } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess, canEditLead } from "@/lib/crm-rbac";
import { CHASE_FIELDS } from "@/lib/crm-wa-chase";
import { resolveLeadWaDetail } from "@/lib/crm-wa-chase-data";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

/**
 * A counsellor acting on what the WhatsApp details auto-ask read
 * (src/lib/crm-wa-chase-data.ts): `confirm` a value it filled (the
 * "WhatsApp · unverified" chip goes), mark a suggestion `used` (the value
 * itself was saved through the normal lead edit just before), or `dismiss` a
 * suggestion so it is never offered again. Same permission as editing the lead.
 */
const BodySchema = z.object({
  action: z.enum(["confirm", "used", "dismiss"]),
  field: z.enum(CHASE_FIELDS),
});

export const POST = withApiHandler(async (req: Request, { params }: Ctx) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  const lead = await prisma.lead.findUnique({ where: { id: params.id }, select: { id: true, assignedToId: true } });
  if (!lead) throw notFound();
  if (!canEditLead(access, lead, userId)) throw forbidden();

  const d = BodySchema.parse(await req.json().catch(() => null));
  const ok = await resolveLeadWaDetail({ leadId: lead.id, field: d.field, action: d.action, userId });
  if (!ok) throw notFound("Nothing from WhatsApp to act on for that detail.");
  return NextResponse.json({ ok: true });
});
