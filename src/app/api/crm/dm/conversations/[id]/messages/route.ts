import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { unauthorized, forbidden, notFound } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { canActOnConversation } from "@/lib/wa/access";
import { canUseDmInbox, loadVisibleDm } from "@/lib/ig/access";
import { sendDmReply } from "@/lib/ig/send";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const SendSchema = z.object({ body: z.string().max(4000) });

const HTTP_STATUS = { invalid: 400, session_closed: 409, not_connected: 503, send_failed: 502, unconfirmed: 502 } as const;

/** POST /api/crm/dm/conversations/[id]/messages — reply on Instagram / Messenger. */
export const POST = withApiHandler(async (req: Request, { params }: { params: { id: string } }) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!canUseDmInbox(access, perms)) throw forbidden();

  const visible = await loadVisibleDm(params.id, access, userId);
  if (!visible) throw notFound();
  if (!canActOnConversation(access, visible.actor, userId)) throw forbidden();

  const { body } = SendSchema.parse(await req.json().catch(() => null));
  const result = await sendDmReply(visible.contact, userId, body);
  if (!result.ok) {
    return NextResponse.json({ error: result.reason, message: result.detail }, { status: HTTP_STATUS[result.reason] });
  }
  return NextResponse.json({ ok: true, messageId: result.messageId });
});
