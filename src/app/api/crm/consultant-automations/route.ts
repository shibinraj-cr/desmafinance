import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { unauthorized, forbidden } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { leadCheckSeesEveryone } from "@/lib/crm-lead-check-dashboard-data";
import { listAutomationConsultants, setAutomationDecision } from "@/lib/crm-consultant-automations";

export const dynamic = "force-dynamic";

const Body = z.object({
  userId: z.string().min(1).max(60),
  automation: z.enum(["intro", "leadCheck"]),
  decision: z.enum(["on", "off"]),
  /** Sent by the pop-up, so a stale tab can't overturn a decision made since. */
  onlyIfPending: z.boolean().optional(),
});

/** Turn one automated message on or off for one L2 consultant. Admin and Marketing Admin only. */
export const PUT = withApiHandler(async (req: Request) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!leadCheckSeesEveryone(access, perms.roleName)) throw forbidden();
  const input = Body.parse(await req.json().catch(() => null));
  const changed = await setAutomationDecision({ ...input, actorId: userId });
  return NextResponse.json({ changed, consultants: await listAutomationConsultants() });
});
