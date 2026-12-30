import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { recordAudit } from "@/lib/audit";
import { getCrmAccess } from "@/lib/crm-rbac";
import { badRequest, forbidden, unauthorized } from "@/lib/http-error";
import { getCapiReport, hasToken, readConfig, removeToken, saveConnection, sendTest, setEnabled } from "@/lib/meta-capi-data";
import { getCurrentUserAndPermissions } from "@/lib/permissions";

export const dynamic = "force-dynamic";

async function requireAdmin(): Promise<string> {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  if (!(await getCrmAccess(userId, perms)).canManageSettings) throw forbidden();
  return userId;
}

/** GET /api/crm/meta-capi — the "Send to Meta" settings card. The token is never returned. */
export const GET = withApiHandler(async () => {
  await requireAdmin();
  return NextResponse.json(await getCapiReport());
});

const Schema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("connect"),
    datasetId: z.string().trim().regex(/^\d{10,20}$/),
    token: z.string().trim().min(20).max(1000).regex(/^\S+$/).nullable(),
  }),
  z.object({ action: z.literal("remove_token") }),
  z.object({ action: z.literal("turn_on"), privacyUpdated: z.literal(true) }),
  z.object({ action: z.literal("pause") }),
  z.object({
    action: z.literal("test"),
    metaLeadId: z.string().trim().regex(/^\d{15,17}$/),
    testCode: z.string().trim().regex(/^[A-Za-z0-9_-]{3,40}$/),
  }),
]);

const PROBLEM: Record<string, string> = {
  connect: "Check the dataset ID (digits only) and the token.",
  turn_on: "Confirm the privacy wording first.",
  test: "Check the test lead ID (15 to 17 digits) and the test code.",
};

export const POST = withApiHandler(async (req: Request) => {
  const userId = await requireAdmin();
  const body = (await req.json().catch(() => null)) as { action?: unknown } | null;
  const parsed = Schema.safeParse(body);
  if (!parsed.success) throw badRequest(PROBLEM[String(body?.action)] ?? "Unknown action");
  const d = parsed.data;
  const now = new Date();

  if (d.action === "test") {
    const r = await sendTest(d.metaLeadId, d.testCode, now);
    if (!r.ok) throw badRequest(r.message);
    return NextResponse.json(await getCapiReport());
  }
  if (d.action === "connect") {
    if (!d.token && !(await hasToken())) throw badRequest("Paste the token from Events Manager.");
    await saveConnection(d.datasetId, d.token, userId);
  } else if (d.action === "remove_token") await removeToken(userId);
  else if (d.action === "pause") await setEnabled(false, userId, now);
  else {
    if (!(await readConfig()).datasetId || !(await hasToken())) throw badRequest("Save the dataset ID and token first.");
    await setEnabled(true, userId, now);
  }
  await recordAudit({ entityType: "MetaCapi", entityId: "config", action: "UPDATE", userId, changes: { action: d.action } });
  return NextResponse.json(await getCapiReport());
});
