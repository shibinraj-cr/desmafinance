import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { generateAgencyPassword, hashAgencyPassword } from "@/lib/agency-auth";
import { getCrmAccess } from "@/lib/crm-rbac";
import { forbidden, notFound, unauthorized } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";

const ActionSchema = z.object({ action: z.enum(["reset_password", "disable", "enable"]) });

/** New password, off, or on. The first two also sign the agency out everywhere. */
export const POST = withApiHandler(async (req: Request, { params }: { params: { id: string } }) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  if (!(await getCrmAccess(userId, perms)).canManageSettings) throw forbidden();
  const { action } = ActionSchema.parse(await req.json().catch(() => null));
  const login = await prisma.agencyLogin.findUnique({ where: { id: params.id }, select: { id: true, username: true } });
  if (!login) throw notFound();

  if (action === "enable") {
    await prisma.agencyLogin.update({ where: { id: login.id }, data: { active: true } });
    return NextResponse.json({ ok: true });
  }
  const password = action === "reset_password" ? generateAgencyPassword() : null;
  await prisma.$transaction([
    prisma.agencyLogin.update({
      where: { id: login.id },
      data: password ? { passwordHash: await hashAgencyPassword(password), failedCount: 0, lockedUntil: null } : { active: false },
    }),
    prisma.agencySession.deleteMany({ where: { loginId: login.id } }),
  ]);
  return NextResponse.json(password ? { username: login.username, password } : { ok: true }, { headers: { "Cache-Control": "no-store" } });
});
