import type { Prisma } from "@prisma/client";
import { GST_RATE_PCT } from "./core";
import type { InvoicePdfInput } from "./pdf";

/**
 * Building an issued invoice's PDF again from what was frozen when it was
 * issued: `Invoice.snapshot` plus the invoice row. "Correct number" uses it,
 * and so do admin scripts that reprint stored files, so a rebuilt file matches
 * the issued one except for what the caller changes on purpose.
 */

export const PAYMENT_TERM = "Immediate";

/** What issueInvoice freezes in `Invoice.snapshot`. */
export type InvoiceSnapshot = {
  layout: InvoicePdfInput["layout"];
  title: string;
  /** `gstin` is absent on invoices issued before the GSTIN was printed. */
  issuer: InvoicePdfInput["issuer"];
  hsn: string | null;
  intakeMonth: string | null;
  note: string;
  bankLines: string[];
  lutLine: string | null;
  words: string;
  /** Export in a foreign currency. Absent on invoices issued before the rate was printed, so a rebuild leaves it out. */
  exchangeRate?: number | null;
};

type Money = Prisma.Decimal | number;

export type IssuedInvoiceRow = {
  entityCode: string;
  currency: string;
  billToName: string;
  billToAddress: string;
  description: string;
  placeOfSupply: string | null;
  taxableAmount: Money;
  cgst: Money;
  sgst: Money;
  igst: Money;
  totalAmount: Money;
  receivedInr: Money;
};

/**
 * The GSTIN an issued invoice prints: the one it froze, else the company's
 * current one (for invoices issued before it was printed). DIPL only; the UAE
 * company has none.
 */
export function issuedGstin(entityCode: string, snap: InvoiceSnapshot, entityGstin: string | null | undefined): string | null {
  if (entityCode !== "DIPL") return null;
  return snap.issuer.gstin?.trim() || entityGstin?.trim() || null;
}

export function pdfInputFromIssued(
  row: IssuedInvoiceRow,
  snap: InvoiceSnapshot,
  at: {
    number: string;
    invoiceDate: string; // YYYY-MM-DD
    entityGstin: string | null | undefined;
    signature: InvoicePdfInput["signature"];
    logoPng: Uint8Array | null;
    unicodeFont: Uint8Array | null;
  },
): InvoicePdfInput {
  const dom = snap.layout === "dipl-dom";
  return {
    layout: snap.layout,
    title: snap.title,
    number: at.number,
    invoiceDate: at.invoiceDate,
    paymentTerm: PAYMENT_TERM,
    currency: row.currency,
    exchangeRate: snap.exchangeRate ?? null,
    issuer: { ...snap.issuer, gstin: issuedGstin(row.entityCode, snap, at.entityGstin) },
    billTo: { name: row.billToName, lines: row.billToAddress.split("\n").filter(Boolean) },
    description: row.description,
    intakeMonth: snap.intakeMonth,
    hsn: snap.hsn,
    amount: dom ? Number(row.taxableAmount) : Number(row.totalAmount),
    tax: dom ? { cgst: Number(row.cgst), sgst: Number(row.sgst), igst: Number(row.igst), ratePct: GST_RATE_PCT } : null,
    total: Number(row.totalAmount),
    receivedInr: Number(row.receivedInr),
    words: snap.words,
    note: snap.note,
    bankLines: snap.bankLines,
    lutLine: snap.lutLine,
    placeOfSupply: row.placeOfSupply,
    signature: at.signature,
    logoPng: at.logoPng,
    unicodeFont: at.unicodeFont,
  };
}
