import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { getCurrentUserAndPermissions } from "@/lib/permissions";

export const dynamic = "force-dynamic";

const text = z.string().trim().max(120).transform((s) => s || null).nullish().transform((s) => s ?? null);

const Body = z.object({
  platform: z.enum(["android", "ios"]),
  manufacturer: text,
  model: text,
  osVersion: text,
  dialerPackage: text,
});

/**
 * PUT /api/me/phone — the DesGro app says what phone it is running on, for the
 * list at /crm/settings/phones. Always the caller's own row.
 */
export async function PUT(req: Request) {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid" }, { status: 400 });

  const data = { ...parsed.data, reportedAt: new Date() };
  await prisma.mobilePhoneCheck.upsert({ where: { userId }, create: { userId, ...data }, update: data });
  return NextResponse.json({ ok: true });
}
