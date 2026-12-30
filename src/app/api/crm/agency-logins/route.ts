import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { generateAgencyPassword, hashAgencyPassword } from "@/lib/agency-auth";
import { getCrmAccess } from "@/lib/crm-rbac";
import { conflict, forbidden, unauthorized } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

const CreateSchema = z.object({
  name: z.string().trim().min(2).max(80),
  username: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9._-]{2,39}$/),
});

async function requireAdmin(): Promise<string> {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  if (!(await getCrmAccess(userId, perms)).canManageSettings) throw forbidden();
  return userId;
}

export const GET = withApiHandler(async () => {
  await requireAdmin();
  const logins = await prisma.agencyLogin.findMany({
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true, username: true, active: true, lastLoginAt: true },
  });
  return NextResponse.json({ logins });
});

/** Creates the login and returns its password once. Only the hash is kept. */
export const POST = withApiHandler(async (req: Request) => {
  const createdById = await requireAdmin();
  const d = CreateSchema.parse(await req.json().catch(() => null));
  if (await prisma.agencyLogin.findUnique({ where: { username: d.username }, select: { id: true } })) {
    throw conflict("That username is taken.", "username_taken");
  }
  const password = generateAgencyPassword();
  await prisma.agencyLogin.create({ data: { ...d, createdById, passwordHash: await hashAgencyPassword(password) } });
  return NextResponse.json({ username: d.username, password }, { headers: { "Cache-Control": "no-store" } });
});
