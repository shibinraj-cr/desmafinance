import type { Paise } from "@/lib/bank/money";

/**
 * Meta Bills — the pure rules shared by the API import, the PDF reader and the
 * page. No I/O.
 *
 * A bill is one card charge. Meta's own transaction id is the key both sources
 * agree on: the API gives it with the pre-GST amount, the tax invoice prints it
 * beside everything else.
 */

export const META_BILLS_PAGE = "/finance/meta-bills";
export const META_BILLS_BLOB_PREFIX = "meta-bills/";
/** A month's combined PDF runs to roughly 1 MB a bill; reading one takes several times its size in memory. */
export const MAX_META_PDF_BYTES = 120 * 1024 * 1024;

/** GST on Meta ads in India. Only used until the invoice states the real figure. */
export const GST_PERCENT = 18;

export function gstOn(net: Paise): Paise {
  return Math.round((net * GST_PERCENT) / 100);
}

/** "act_123", " 123 " → "123"; null when it is not an ad account id. */
export function cleanAdAccountId(raw: string): string | null {
  const id = raw.trim().replace(/^act_/i, "");
  return /^\d{6,20}$/.test(id) ? id : null;
}

/**
 * The same invoice is printed "ADS111-222333444" at the top and
 * "FBADS-111-222333444" in the legal block. The legal form is the one kept.
 */
export function normalizeInvoiceNumber(raw: string): string {
  const s = raw.trim().toUpperCase();
  const m = /^(?:FB)?ADS-?(\d+)-(\d+)$/.exec(s);
  return m ? `FBADS-${m[1]}-${m[2]}` : s;
}

export type BillFlag = "missing_invoice" | "mismatch" | "warning";

/** What a person should look at on a bill. */
export function billFlags(b: { invoiceNumber: string | null; net: Paise; apiNet: Paise | null; warning: string | null }): BillFlag[] {
  const flags: BillFlag[] = [];
  if (!b.invoiceNumber) flags.push("missing_invoice");
  if (b.invoiceNumber && b.apiNet !== null && b.apiNet !== b.net) flags.push("mismatch");
  if (b.warning) flags.push("warning");
  return flags;
}

export type AdSetLine = { name: string; result: string | null; amount: number };

/** One file directly under our folder. Storage's own random suffix has capitals. */
export function isMetaBillsUploadPath(pathname: string): boolean {
  if (!pathname.startsWith(META_BILLS_BLOB_PREFIX)) return false;
  const rest = pathname.slice(META_BILLS_BLOB_PREFIX.length);
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rest) && !rest.includes("..");
}

/** Anything Meta calls healthy; every other status means ads may stop. */
export function isHealthyStatus(status: string | null): boolean {
  return !status || /^active$/i.test(status.trim());
}
