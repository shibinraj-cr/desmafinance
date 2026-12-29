import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { badRequest } from "@/lib/http-error";
import { recordAudit } from "@/lib/audit";
import { requireMetaBills } from "@/lib/meta-bills/access";
import { MetaGraphError } from "@/lib/meta-bills/graph";
import { removeToken, saveToken } from "@/lib/meta-bills/sync";

export const dynamic = "force-dynamic";

const Schema = z.object({ token: z.string().trim().min(20).max(1000).regex(/^\S+$/) });

/** POST — check a token with Meta and save it encrypted. It is never sent back. */
export const POST = withApiHandler(async (req: Request) => {
  const { userId } = await requireMetaBills("manage");
  const parsed = Schema.safeParse(await req.json());
  if (!parsed.success) throw badRequest("That does not look like a Meta token");
  try {
    await saveToken(parsed.data.token, userId);
  } catch (e) {
    if (e instanceof MetaGraphError) throw badRequest(e.message);
    throw e;
  }
  await recordAudit({ entityType: "MetaBillsToken", entityId: "token", action: "UPDATE", userId });
  return NextResponse.json({ ok: true });
});

export const DELETE = withApiHandler(async () => {
  const { userId } = await requireMetaBills("manage");
  await removeToken(userId);
  await recordAudit({ entityType: "MetaBillsToken", entityId: "token", action: "DELETE", userId });
  return NextResponse.json({ ok: true });
});
