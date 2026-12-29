import { NextResponse } from "next/server";
import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { withApiHandler } from "@/lib/api";
import { badRequest } from "@/lib/http-error";
import { isBlobConfigured } from "@/lib/finance-docs-store";
import { MAX_META_PDF_BYTES, isMetaBillsUploadPath } from "@/lib/meta-bills/core";
import { requireMetaBills } from "@/lib/meta-bills/access";

export const dynamic = "force-dynamic";

/**
 * POST /api/finance/meta-bills/upload — issue a client-upload token, so a
 * month's PDF goes straight to private storage (a request to us is capped at
 * 4.5 MB). POST /api/finance/meta-bills/uploads then reads it.
 */
export const POST = withApiHandler(async (req: Request) => {
  if (!isBlobConfigured()) throw badRequest("File storage is not set up yet.", "blob_not_configured");
  const body = (await req.json()) as HandleUploadBody;
  const result = await handleUpload({
    body,
    request: req,
    onBeforeGenerateToken: async (pathname) => {
      await requireMetaBills("upload");
      if (!isMetaBillsUploadPath(pathname)) throw badRequest("Invalid upload path");
      return {
        allowedContentTypes: ["application/pdf"],
        maximumSizeInBytes: MAX_META_PDF_BYTES,
        addRandomSuffix: true,
        validUntil: Date.now() + 60 * 60 * 1000,
      };
    },
  });
  return NextResponse.json(result);
});
