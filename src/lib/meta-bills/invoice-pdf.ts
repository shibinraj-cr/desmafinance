import { groupLines, type TextItem } from "@/lib/bank/parsers/base";
import { parseAmount, type Paise } from "@/lib/bank/money";
import { normalizeInvoiceNumber } from "./core";

/**
 * Reads Meta's Indian tax-invoice PDF ("Tax invoice for …") from positioned
 * text. One file may hold one invoice or a month of them: a page headed "Tax
 * invoice for" starts an invoice and the pages after it belong to it until the
 * next such heading.
 *
 * An invoice is only returned when it is complete and its own arithmetic holds
 * (subtotal + GST = total). Anything less comes back as a problem with a
 * reason, never as a half-filled bill.
 */

export type InvoiceCampaign = {
  name: string;
  periodFrom: string | null;
  periodTo: string | null;
  amount: Paise;
  adSets: { name: string; result: string | null; amount: Paise }[];
};

export type MetaInvoice = {
  page: number;
  adAccountId: string;
  invoiceNumber: string;
  transactionId: string;
  /** YYYY-MM-DD as printed. */
  date: string;
  net: Paise;
  tax: Paise;
  total: Paise;
  paymentMethod: string | null;
  referenceNumber: string | null;
  supplierGstin: string | null;
  buyerGstin: string | null;
  campaigns: InvoiceCampaign[];
  warning: string | null;
};

export type InvoiceProblem = { page: number; label: string; reason: string };

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const START = /^Tax invoice for\b/i;
const MONEY = /^(-?[\d,]+\.\d{2})\s+([A-Z]{3})$/;

/** "27 Dec 2026, 06:46" → "2026-12-27". */
export function parseInvoiceDate(s: string): string | null {
  const m = /(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{4})/.exec(s);
  if (!m) return null;
  const month = MONTHS.indexOf(m[2].toLowerCase());
  if (month < 0) return null;
  const iso = `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso ? iso : null;
}

// Column edges on Meta's page (595pt wide).
const NAME_X = 90;
const RESULT_X = 330;
const AMOUNT_X = 450;

export function parseMetaInvoices(items: TextItem[]): { invoices: MetaInvoice[]; problems: InvoiceProblem[] } {
  const byPage = new Map<number, TextItem[]>();
  for (const it of items) {
    const list = byPage.get(it.page);
    if (list) list.push(it);
    else byPage.set(it.page, [it]);
  }

  const docs: { page: number; items: TextItem[] }[] = [];
  const problems: InvoiceProblem[] = [];
  for (const page of Array.from(byPage.keys()).sort((a, b) => a - b)) {
    const pageItems = byPage.get(page)!;
    if (pageItems.some((i) => START.test(i.str.trim()))) docs.push({ page, items: [...pageItems] });
    else if (docs.length) docs[docs.length - 1].items.push(...pageItems);
    else problems.push({ page, label: `Page ${page}`, reason: "is not a Meta tax invoice" });
  }

  const invoices: MetaInvoice[] = [];
  for (const d of docs) {
    const r = parseOne(d.page, d.items);
    if ("reason" in r) problems.push(r);
    else invoices.push(r);
  }
  return { invoices, problems };
}

function parseOne(page: number, items: TextItem[]): MetaInvoice | InvoiceProblem {
  const lines = groupLines(items);
  const texts = items.map((i) => i.str.trim());
  const first = (re: RegExp) => {
    for (const t of texts) {
      const m = re.exec(t);
      if (m) return m;
    }
    return null;
  };

  // Labels sit above their values in the left column of the first page.
  const left = lines
    .filter((l) => l.page === page)
    .map((l) => l.items.filter((i) => i.x < NAME_X).map((i) => i.str.trim()).join(" ").trim())
    .filter(Boolean);
  const under = (label: RegExp): string | null => {
    const i = left.findIndex((t) => label.test(t));
    return i >= 0 ? (left[i + 1] ?? null) : null;
  };

  const legalNumber = first(/^Invoice no\.?\s*:?\s*(\S+)$/i)?.[1];
  const headNumber = under(/^Tax invoice ID$/i);
  const rawNumber = legalNumber ?? headNumber;
  const invoiceNumber = rawNumber ? normalizeInvoiceNumber(rawNumber) : null;
  const label = invoiceNumber ?? `Page ${page}`;
  const fail = (reason: string): InvoiceProblem => ({ page, label, reason });

  if (!invoiceNumber || !/\d/.test(invoiceNumber)) return fail("has no invoice number that could be read");
  if (legalNumber && headNumber && normalizeInvoiceNumber(headNumber) !== invoiceNumber) {
    return fail("shows two different invoice numbers");
  }
  const adAccountId = first(/^Account ID:?\s*(\d+)$/i)?.[1];
  if (!adAccountId) return fail("has no ad account ID that could be read");
  const transactionId = under(/^Transaction ID$/i);
  if (!transactionId || !/^\d+(-\d+)*$/.test(transactionId)) return fail("has no transaction ID that could be read");
  const date = parseInvoiceDate(under(/^Document date$/i) ?? "");
  if (!date) return fail("has no date that could be read");

  // Paid / total / subtotal / GST, right-aligned at the top.
  if (!items.some((i) => i.page === page && i.x > AMOUNT_X && /^Paid$/i.test(i.str.trim()))) return fail("is not marked Paid");
  const sub = first(/^Subtotal:?\s*([\d,]+\.\d{2})\s+([A-Z]{3})$/i);
  if (!sub) return fail("has no subtotal that could be read");
  if (sub[2].toUpperCase() !== "INR") return fail(`is in ${sub[2].toUpperCase()}, not rupees`);
  const net = parseAmount(sub[1]);
  const subItem = items.find((i) => /^Subtotal/i.test(i.str.trim()))!;
  const totalItem = items
    .filter((i) => i.page === subItem.page && i.y < subItem.y && i.x > RESULT_X && MONEY.test(i.str.trim()))
    .sort((a, b) => b.y - a.y)[0];
  const total = totalItem ? parseAmount(MONEY.exec(totalItem.str.trim())![1]) : null;
  if (net === null || total === null) return fail("has no total that could be read");
  let tax = 0;
  for (const t of texts) {
    const m = /^(?:IGST|CGST|SGST|UTGST|GST)\s*\([\d.]+%\):?\s*([\d,]+\.\d{2})\s+INR$/i.exec(t);
    if (m) tax += parseAmount(m[1]) ?? 0;
  }
  if (net + tax !== total) return fail("does not add up: subtotal plus GST is not the total");

  const gstin = (side: "left" | "right") => {
    for (const i of items) {
      const m = /^GSTIN\s*:\s*([0-9A-Z]{15})$/i.exec(i.str.trim());
      if (m && (side === "left") === i.x < 300) return m[1].toUpperCase();
    }
    return null;
  };

  const campaigns = parseCampaigns(items);
  const campaignSum = campaigns.reduce((a, c) => a + c.amount, 0);
  const badAdSets = campaigns.some((c) => c.adSets.length > 0 && c.adSets.reduce((a, s) => a + s.amount, 0) !== c.amount);
  const warning =
    campaigns.length === 0
      ? "No campaign lines could be read"
      : campaignSum !== net
        ? "The campaign lines do not add up to the subtotal"
        : badAdSets
          ? "The ad set lines do not add up to their campaign"
          : null;

  const method = under(/^Payment method$/i);
  return {
    page,
    adAccountId,
    invoiceNumber,
    transactionId,
    date,
    net,
    tax,
    total,
    paymentMethod: method && !/^(Reference number|Transaction ID)/i.test(method) ? method : null,
    referenceNumber: first(/^Reference number:?\s*(\S+)$/i)?.[1] ?? null,
    supplierGstin: gstin("left"),
    buyerGstin: gstin("right"),
    campaigns,
    warning,
  };
}

/**
 * The table under "Line no.": a number in the first column opens a campaign,
 * whose own amount sits beside its name; every amount after its "From … to …"
 * line is an ad set's. Names may wrap, so any further text in the name column
 * joins whatever was opened last.
 */
function parseCampaigns(items: TextItem[]): InvoiceCampaign[] {
  const header = items.find((i) => /^Line no\.?$/i.test(i.str.trim()));
  if (!header) return [];
  const body = groupLines(items.filter((i) => i.page > header.page || (i.page === header.page && i.y > header.y + 3)));

  type Draft = Omit<InvoiceCampaign, "amount"> & { amount: Paise | null; dated: boolean };
  const out: Draft[] = [];
  for (const line of body) {
    const col = (from: number, to: number) =>
      line.items.filter((i) => i.x >= from && i.x < to).map((i) => i.str.trim()).join(" ").trim();
    const index = col(0, NAME_X);
    const name = col(NAME_X, RESULT_X);
    const result = col(RESULT_X, AMOUNT_X);
    const money = MONEY.exec(col(AMOUNT_X, Infinity));
    const amount = money ? parseAmount(money[1]) : null;

    // The table repeats its heading on a continued page.
    if (/^Line no/i.test(index)) continue;
    if (/^\d+$/.test(index) && name) {
      out.push({ name, periodFrom: null, periodTo: null, amount, adSets: [], dated: false });
      continue;
    }
    const cur = out[out.length - 1];
    // Any other text in the first column is the legal block, not the table.
    if (!cur || index) continue;

    const period = /^From (.+?) to (.+)$/i.exec(name);
    if (period && !cur.dated) {
      cur.periodFrom = parseInvoiceDate(period[1]);
      cur.periodTo = parseInvoiceDate(period[2]);
      cur.dated = true;
      if (amount !== null && cur.amount === null) cur.amount = amount;
      continue;
    }
    if (amount !== null && cur.amount === null) {
      cur.amount = amount;
      if (name) cur.name = `${cur.name} ${name}`;
      continue;
    }
    if (amount !== null) {
      cur.adSets.push({ name: name || "(no name)", result: result || null, amount });
      continue;
    }
    if (!name) continue;
    if (!cur.dated) cur.name = `${cur.name} ${name}`;
    else if (cur.adSets.length) cur.adSets[cur.adSets.length - 1].name += ` ${name}`;
  }
  // An unread campaign amount counts as zero, which the subtotal check reports.
  return out.map((c) => ({ name: c.name, periodFrom: c.periodFrom, periodTo: c.periodTo, amount: c.amount ?? 0, adSets: c.adSets }));
}
