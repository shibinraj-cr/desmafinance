import { prisma } from "@/lib/prisma";
import { withApiHandler } from "@/lib/api";
import { unauthorized, forbidden, notFound } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { canUseDmInbox, loadVisibleDm } from "@/lib/ig/access";
import { parseDmAttachments } from "@/lib/ig/inbox";
import { openDmMedia } from "@/lib/ig/media";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/crm/dm/media/[messageId]?i=0 — one attachment on a DM, streamed
 * through us. Authorised through the chat it belongs to, like the thread
 * itself. 404 once Meta's link has expired.
 */
export const GET = withApiHandler(async (req: Request, { params }: { params: { messageId: string } }) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!canUseDmInbox(access, perms)) throw forbidden();

  const message = await prisma.igMessage.findUnique({
    where: { id: params.messageId },
    select: { contactId: true, attachments: true },
  });
  if (!message || !(await loadVisibleDm(message.contactId, access, userId))) throw notFound();

  const index = Number(new URL(req.url).searchParams.get("i") ?? "0");
  const attachment = parseDmAttachments(message.attachments)[index];
  if (!attachment) throw notFound();
  const upstream = await openDmMedia(attachment.url, req.headers.get("range"));
  if (!upstream) {
    // Words, not JSON: a shared post or file opens in its own tab.
    return new Response("This file is no longer available here. Open the chat in Business Suite to see it.", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  const type = upstream.headers.get("content-type") ?? "application/octet-stream";
  const headers = new Headers({
    "content-type": type,
    "content-disposition": "inline",
    "cache-control": "private, max-age=300",
    // A candidate's file of unknown provenance, served from our origin: never
    // sniffed into a page, and sandboxed. PDFs are the exception Chrome needs
    // to open them at all — see the WhatsApp media route.
    "x-content-type-options": "nosniff",
    "accept-ranges": "bytes",
  });
  if (type.split(";")[0].trim().toLowerCase() !== "application/pdf") {
    headers.set("content-security-policy", "default-src 'none'; sandbox");
  }
  for (const h of ["content-length", "content-range"]) {
    const v = upstream.headers.get(h);
    // A compressed body arrives decoded, so its length no longer matches.
    if (v && !(h === "content-length" && upstream.headers.get("content-encoding"))) headers.set(h, v);
  }
  return new Response(upstream.body, { status: upstream.status === 206 ? 206 : 200, headers });
});
