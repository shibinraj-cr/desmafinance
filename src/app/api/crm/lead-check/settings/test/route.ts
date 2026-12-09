import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { unauthorized, forbidden, badRequest } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { normalizePhone } from "@/lib/crm";
import { leadCheckSeesEveryone, sendLeadCheckTest } from "@/lib/crm-lead-check-dashboard-data";

export const dynamic = "force-dynamic";

const Body = z.object({ to: z.string().trim().min(6).max(30), template: z.string().trim().min(3).max(200) });

/** Send the check-in template to one number so an admin can see it on a phone. Records nothing. */
export const POST = withApiHandler(async (req: Request) => {
  const { session, userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!leadCheckSeesEveryone(access, perms.roleName)) throw forbidden();

  const { to, template } = Body.parse(await req.json().catch(() => null));
  const toE164 = normalizePhone(to);
  if (!toE164) throw badRequest("That doesn't look like a phone number. Include the country code.");
  const consultant = (access.bdeDisplayName || session?.user?.name || "Your consultant").split(/\s+/)[0];
  return NextResponse.json(await sendLeadCheckTest({ toE164, template, consultantName: consultant }));
});
