import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api";
import { forbidden, unauthorized } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { getQualifiedReport } from "@/lib/crm-qualified-data";

export const dynamic = "force-dynamic";

/** GET /api/crm/qualified — the "Qualified leads" settings card. CRM admins only. */
export const GET = withApiHandler(async () => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!access.canManageSettings) throw forbidden();
  return NextResponse.json(await getQualifiedReport(new Date()));
});
