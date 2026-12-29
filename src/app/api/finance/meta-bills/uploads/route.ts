import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api";
import { requireMetaBills } from "@/lib/meta-bills/access";
import { ingestInvoicePdf } from "@/lib/meta-bills/upload";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const Schema = z.object({ pathname: z.string().max(300), name: z.string().max(300) });

/** POST /api/finance/meta-bills/uploads — read an uploaded PDF and file its invoices. */
export const POST = withApiHandler(async (req: Request) => {
  const { userId } = await requireMetaBills("upload");
  const b = Schema.parse(await req.json());
  return NextResponse.json(await ingestInvoicePdf(b.pathname, b.name, userId));
});
