import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { unauthorized, forbidden, badRequest } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { normalizePhone } from "@/lib/crm";
import { leadCheckSeesEveryone } from "@/lib/crm-lead-check-dashboard-data";
import { sendLeadCheckTest } from "@/lib/crm-lead-check-data";

export const dynamic = "force-dynamic";

const Body = z.object({ to: z.string().trim().min(6).max(30), template: z.string().trim().min(3).max(200) });

/** Send the check-in to one number so an admin can try it on a phone. Never counted on the dashboard. */
export const POST = withApiHandler(async (req: Request) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!leadCheckSeesEveryone(access, perms.roleName)) throw forbidden();

  const { to, template } = Body.parse(await req.json().catch(() => null));
  const toE164 = normalizePhone(to);
  if (!toE164) throw badRequest("That doesn't look like a phone number. Include the country code.");
  return NextResponse.json(await sendLeadCheckTest({ toE164, template, userId }));
});
