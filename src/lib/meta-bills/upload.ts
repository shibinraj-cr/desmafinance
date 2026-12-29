import { createHash } from "node:crypto";
import { get } from "@vercel/blob";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { badRequest } from "@/lib/http-error";
import { recordAudit } from "@/lib/audit";
import { cleanName } from "@/lib/finance-docs";
import { deleteFinanceBlob, headFinanceBlob } from "@/lib/finance-docs-store";
import { toPrismaDate } from "@/lib/lead-pulse-dates";
import { toDecimalString } from "@/lib/bank/money";
import { BankAutomationError } from "@/lib/bank/errors";
import { extractTextItems } from "@/lib/bank/pdf";
import { MAX_META_PDF_BYTES, isMetaBillsUploadPath } from "./core";
import { parseMetaInvoices, type InvoiceProblem, type MetaInvoice } from "./invoice-pdf";

export type UploadResult = { id: string; found: number; added: number; matched: number; unchanged: number; problems: string[] };

/**
 * Read a PDF the browser has already put in storage and file every invoice in
 * it. Safe to repeat: the same file, or an invoice already on record, changes
 * nothing — which is also how a run that was cut short is finished.
 */
export async function ingestInvoicePdf(pathname: string, rawName: string, userId: string): Promise<UploadResult> {
  if (!isMetaBillsUploadPath(pathname)) throw badRequest("Invalid upload path");
  const known = await prisma.metaBillUpload.findUnique({ where: { blobPathname: pathname }, select: { id: true } });
  if (known) throw badRequest("That upload has already been read");
  const info = await headFinanceBlob(pathname);
  if (!info) throw badRequest("The upload did not finish. Try again.");

  let bytes: Uint8Array;
  let parsed: { invoices: MetaInvoice[]; problems: InvoiceProblem[] };
  try {
    if (info.size > MAX_META_PDF_BYTES) throw badRequest("That file is too large");
    const blob = await get(pathname, { access: "private" });
    if (!blob || blob.statusCode !== 200 || !blob.stream) throw badRequest("The upload did not finish. Try again.");
    bytes = new Uint8Array(await new Response(blob.stream as ReadableStream).arrayBuffer());
    parsed = parseMetaInvoices((await extractTextItems(bytes, null, MAX_META_PDF_BYTES)).items);
    if (parsed.invoices.length === 0) {
      const p = parsed.problems[0];
      throw badRequest(p ? `No invoice could be read: ${p.label} ${p.reason}.` : "No Meta tax invoice was found in that file");
    }
  } catch (e) {
    await deleteFinanceBlob(pathname);
    if (e instanceof BankAutomationError) {
      throw badRequest(e.code === "PDF_PASSWORD" ? "That PDF is password protected" : "That file is not a PDF that can be read");
    }
    throw e;
  }

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const name = cleanName(rawName) ?? "Meta invoices.pdf";
  const same = await prisma.metaBillUpload.findUnique({ where: { sha256 }, select: { id: true } });
  if (same) await deleteFinanceBlob(pathname);
  const upload =
    same ??
    (await prisma.metaBillUpload.create({
      data: { name, blobPathname: pathname, size: info.size, sha256, found: 0, added: 0, matched: 0, unchanged: 0, uploadedById: userId },
      select: { id: true },
    }));

  const accounts = new Map((await prisma.metaBillAccount.findMany({ select: { id: true, adAccountId: true } })).map((a) => [a.adAccountId, a.id]));
  const counts = { added: 0, matched: 0, unchanged: 0 };
  const problems = parsed.problems.map((p) => `${p.label} ${p.reason}`);
  for (const inv of parsed.invoices) {
    const accountId = accounts.get(inv.adAccountId);
    if (!accountId) {
      problems.push(`${inv.invoiceNumber} is for ad account ${inv.adAccountId}, which is not set up here`);
      continue;
    }
    const r = await fileInvoice(accountId, upload.id, inv);
    if (typeof r === "string") problems.push(`${inv.invoiceNumber} ${r}`);
    else counts[r.outcome] += 1;
  }

  const found = parsed.invoices.length + parsed.problems.length;
  await prisma.metaBillUpload.update({ where: { id: upload.id }, data: { found, ...counts, problems } });
  await recordAudit({ entityType: "MetaBillUpload", entityId: upload.id, action: "CREATE", userId, changes: { name, found, ...counts, problems: problems.length } });
  return { id: upload.id, found, ...counts, problems };
}

/** Files one invoice, or returns why it could not be. */
async function fileInvoice(accountId: string, uploadId: string, inv: MetaInvoice): Promise<{ outcome: "added" | "matched" | "unchanged" } | string> {
  const key = { accountId, transactionId: inv.transactionId };
  const figures = {
    billDate: toPrismaDate(inv.date),
    net: toDecimalString(inv.net),
    tax: toDecimalString(inv.tax),
    total: toDecimalString(inv.total),
  };
  try {
    return await prisma.$transaction(
      async (tx) => {
        const { count: created } = await tx.metaBill.createMany({ data: [{ ...key, ...figures }], skipDuplicates: true });
        // Claimed by "no invoice yet", so a second copy can never overwrite the first.
        const { count: claimed } = await tx.metaBill.updateMany({
          where: { ...key, invoiceNumber: null },
          data: {
            ...figures,
            invoiceNumber: inv.invoiceNumber,
            uploadId,
            uploadPage: inv.page,
            paymentMethod: inv.paymentMethod,
            referenceNumber: inv.referenceNumber,
            supplierGstin: inv.supplierGstin,
            buyerGstin: inv.buyerGstin,
            warning: inv.warning,
          },
        });
        const bill = await tx.metaBill.findUniqueOrThrow({ where: { accountId_transactionId: key }, select: { id: true, invoiceNumber: true } });
        if (!claimed) {
          return bill.invoiceNumber === inv.invoiceNumber
            ? { outcome: "unchanged" as const }
            : `has the same transaction as ${bill.invoiceNumber}, already on record`;
        }
        await tx.metaBillCampaign.createMany({
          data: inv.campaigns.map((c, i) => ({
            billId: bill.id,
            position: i + 1,
            name: c.name,
            periodFrom: c.periodFrom ? toPrismaDate(c.periodFrom) : null,
            periodTo: c.periodTo ? toPrismaDate(c.periodTo) : null,
            amount: toDecimalString(c.amount),
            adSets: c.adSets.map((s) => ({ name: s.name, result: s.result, amount: s.amount / 100 })),
          })),
        });
        return { outcome: created ? ("added" as const) : ("matched" as const) };
      },
      { timeout: 20_000, maxWait: 10_000 },
    );
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return "is already on record against another transaction";
    throw e;
  }
}
