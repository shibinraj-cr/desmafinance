import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { recordAudit } from "@/lib/audit";
import { getCrmAccess } from "@/lib/crm-rbac";
import { badRequest, forbidden, unauthorized } from "@/lib/http-error";
import { connect, getDirectReport, readConfig, removeToken, runDirectSweep, setMode } from "@/lib/meta-direct-data";
import { getCurrentUserAndPermissions } from "@/lib/permissions";

export const dynamic = "force-dynamic";
/** "Check now" runs the same job as the cron. */
export const maxDuration = 300;

async function requireAdmin(): Promise<string> {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  if (!(await getCrmAccess(userId, perms)).canManageSettings) throw forbidden();
  return userId;
}

/** GET /api/crm/meta-direct — the "Leads straight from Meta" settings card. The token is never returned. */
export const GET = withApiHandler(async () => {
  await requireAdmin();
  return NextResponse.json(await getDirectReport(new Date()));
});

const Schema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("connect"),
    pageId: z.string().trim().regex(/^\d{5,20}$/),
    token: z.string().trim().min(20).max(1000).regex(/^\S+$/).nullable(),
  }),
  z.object({ action: z.literal("mode"), mode: z.enum(["off", "silent", "live"]) }),
  z.object({ action: z.literal("check_now") }),
  z.object({ action: z.literal("remove_token") }),
]);

export const POST = withApiHandler(async (req: Request) => {
  const userId = await requireAdmin();
  const parsed = Schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) throw badRequest("Check the Page ID (digits only) and the token.");
  const d = parsed.data;
  const now = new Date();

  if (d.action === "check_now") {
    const r = await runDirectSweep(now);
    if ("skipped" in r) throw badRequest(r.skipped === "off" ? "Connect to Meta first." : "This only runs on the live site.");
    return NextResponse.json(await getDirectReport(now));
  }
  if (d.action === "connect") {
    const r = await connect(d.pageId, d.token, userId, now);
    if (!r.ok) throw badRequest(r.message);
  } else if (d.action === "remove_token") await removeToken(userId);
  else {
    const { pageId } = await readConfig();
    if (d.mode !== "off") {
      const report = await getDirectReport(now);
      if (!pageId || !report.hasToken) throw badRequest("Connect to Meta first.");
      if (d.mode === "live" && (!report.run || report.run.error)) throw badRequest("The last check has to work before you switch over.");
    }
    await setMode(d.mode, userId, now);
  }
  await recordAudit({
    entityType: "MetaDirect",
    entityId: "config",
    action: "UPDATE",
    userId,
    changes: { action: d.action, ...(d.action === "mode" ? { mode: d.mode } : {}) },
  });
  return NextResponse.json(await getDirectReport(now));
});
