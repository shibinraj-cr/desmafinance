import { prisma } from "@/lib/prisma";
import { withApiHandler } from "@/lib/api";
import { notFound } from "@/lib/http-error";
import { serveFinanceDoc } from "@/lib/finance-docs-store";
import { requireMetaBills } from "@/lib/meta-bills/access";

export const dynamic = "force-dynamic";

/** GET /api/finance/meta-bills/uploads/[id]/file — the PDF as Meta issued it. */
export const GET = withApiHandler(async (_req: Request, { params }: { params: { id: string } }) => {
  await requireMetaBills("view");
  const u = await prisma.metaBillUpload.findUnique({ where: { id: params.id }, select: { name: true, blobPathname: true, size: true } });
  if (!u) throw notFound("That file no longer exists");
  return serveFinanceDoc({ ...u, contentType: "application/pdf" }, "inline");
});
