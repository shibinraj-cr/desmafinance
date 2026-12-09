import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { unauthorized, forbidden } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import {
  leadCheckSeesEveryone,
  readLeadCheckSettings,
  saveLeadCheckSettings,
} from "@/lib/crm-lead-check-dashboard-data";
import { LEAD_CHECK_MAX_DELAY_HOURS, LEAD_CHECK_MIN_DELAY_HOURS } from "@/lib/crm-lead-check";

export const dynamic = "force-dynamic";

/** Admin and Marketing Admin only — the people who see every BDE's check-ins. */
async function authorise() {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!leadCheckSeesEveryone(access, perms.roleName)) throw forbidden();
  return userId;
}

export const GET = withApiHandler(async () => {
  await authorise();
  return NextResponse.json(await readLeadCheckSettings());
});

const Thanks = z.string().trim().min(1).max(1000);
const Body = z.object({
  enabled: z.boolean(),
  template: z.string().trim().regex(/^[a-z0-9_]+:[A-Za-z_]+$/, "Use name:language, e.g. lead_check_24h:en"),
  delayHours: z.number().int().min(LEAD_CHECK_MIN_DELAY_HOURS).max(LEAD_CHECK_MAX_DELAY_HOURS),
  thanks: z.object({ satisfied: Thanks, need_info: Thanks, not_contacted: Thanks }),
  callTask: z.boolean(),
});

export const PUT = withApiHandler(async (req: Request) => {
  const userId = await authorise();
  const input = Body.parse(await req.json().catch(() => null));
  await saveLeadCheckSettings(input, userId);
  return NextResponse.json(await readLeadCheckSettings());
});
