import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import { buildCandidateInvoicePdf, inr, plain, stampWatermark, totalText, type InvoicePdfInput } from "@/lib/invoices/pdf";
import { amountInWords, splitGst } from "@/lib/invoices/core";
import { issuedGstin, pdfInputFromIssued, type InvoiceSnapshot } from "@/lib/invoices/rebuild";

const font = new Uint8Array(readFileSync(join(__dirname, "..", "public", "fonts", "esign", "NotoSans-Regular.ttf")));

/** The page's text layer, joined, as pdf.js reads it. */
async function pageText(bytes: Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(require.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs")).href;
  const page = await (await pdfjs.getDocument({ data: bytes, isEvalSupported: false }).promise).getPage(1);
  const { items } = await page.getTextContent();
  return items.map((i) => ("str" in i ? i.str : "")).join("");
}

function input(over: Partial<InvoicePdfInput> = {}): InvoicePdfInput {
  const s = splitGst(34220, true);
  return {
    layout: "dipl-dom",
    title: "Domestic Invoice",
    number: "D/DIPL/26-27/0001",
    invoiceDate: "2026-12-01",
    paymentTerm: "Immediate",
    currency: "INR",
    issuer: { legalName: "Example Pvt Ltd", headerLines: "1 Sample Road\nSample Town", signFor: "For Example Pvt Ltd", thanksLine: "Thank you!", signatoryName: "Signatory" },
    billTo: { name: "Test Candidate", lines: ["House 1", "PIN: 600001, Kerala, India"] },
    description: "AHPRA 2nd Instalment of Initial Payment",
    intakeMonth: null,
    hsn: "998311",
    amount: s.taxable,
    tax: { ...s, ratePct: 18 },
    total: 34220,
    receivedInr: 34220,
    words: amountInWords(34220, "INR"),
    note: "Note: fees extra.",
    bankLines: ["Example Pvt Ltd", "Account No : 0000"],
    lutLine: null,
    placeOfSupply: "Kerala (32)",
    signature: null,
    logoPng: null,
    unicodeFont: font,
    ...over,
  };
}

describe("candidate invoice PDF", () => {
  it("renders each layout as a one-page PDF without embedding the 600 KB font for Latin text", async () => {
    for (const layout of ["dipl-dom", "dipl-exp", "dllc"] as const) {
      const bytes = await buildCandidateInvoicePdf(input({ layout, tax: layout === "dipl-dom" ? input().tax : null }));
      const doc = await PDFDocument.load(bytes);
      expect(doc.getPageCount()).toBe(1);
      expect(doc.getTitle()).toBe("Invoice D/DIPL/26-27/0001");
      // The ₹ sign is a vector shape, so the file stays small.
      expect(bytes.byteLength).toBeLessThan(60_000);
    }
  });

  it("embeds Noto Sans only when a name needs it", async () => {
    const bytes = await buildCandidateInvoicePdf(input({ billTo: { name: "ശ്രീ Test", lines: ["House 1"] } }));
    expect(bytes.byteLength).toBeGreaterThan(200_000);
  });

  it("still renders without the font, writing Rs. for the rupee", async () => {
    const bytes = await buildCandidateInvoicePdf(input({ unicodeFont: null }));
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
  });

  it("prints the India company's GSTIN on domestic and export invoices, and none on the UAE one", async () => {
    const gstin = "32ABCDE1234F1Z5";
    for (const layout of ["dipl-dom", "dipl-exp"] as const) {
      const bytes = await buildCandidateInvoicePdf(
        input({ layout, tax: layout === "dipl-dom" ? input().tax : null, issuer: { ...input().issuer, gstin } }),
      );
      expect(await pageText(bytes)).toContain(`GSTIN: ${gstin}`);
    }
    const uae = await buildCandidateInvoicePdf(input({ layout: "dllc", tax: null, currency: "AED", issuer: { ...input().issuer, gstin: null } }));
    expect(await pageText(uae)).not.toContain("GSTIN");
  });

  it("doesn't print the GSTIN twice when the lines under the name already carry it", async () => {
    const gstin = "32ABCDE1234F1Z5";
    const bytes = await buildCandidateInvoicePdf(
      input({ issuer: { ...input().issuer, headerLines: `1 Sample Road\nGSTIN: ${gstin.toLowerCase()}`, gstin } }),
    );
    expect((await pageText(bytes)).toUpperCase().split(gstin).length - 1).toBe(1);
  });

  it("rebuilds an issued invoice from its snapshot: same text, plus the GSTIN when it was issued without one", async () => {
    const issued = input();
    const snap: InvoiceSnapshot = {
      layout: issued.layout,
      title: issued.title,
      issuer: issued.issuer,
      hsn: issued.hsn,
      intakeMonth: issued.intakeMonth,
      note: issued.note,
      bankLines: issued.bankLines,
      lutLine: issued.lutLine,
      words: issued.words,
    };
    const row = {
      entityCode: "DIPL",
      currency: issued.currency,
      billToName: issued.billTo.name,
      billToAddress: issued.billTo.lines.join("\n"),
      description: issued.description,
      placeOfSupply: issued.placeOfSupply,
      taxableAmount: issued.amount,
      cgst: issued.tax!.cgst,
      sgst: issued.tax!.sgst,
      igst: issued.tax!.igst,
      totalAmount: issued.total,
      receivedInr: issued.receivedInr,
    };
    const at = { number: issued.number, invoiceDate: issued.invoiceDate, entityGstin: "32ABCDE1234F1Z5", signature: null, logoPng: null, unicodeFont: font };
    const before = await pageText(await buildCandidateInvoicePdf(issued));
    const after = await pageText(await buildCandidateInvoicePdf(pdfInputFromIssued(row, snap, at)));
    expect(after.replace("GSTIN: 32ABCDE1234F1Z5", "")).toBe(before);
    expect(after).toContain("GSTIN: 32ABCDE1234F1Z5");
  });

  it("takes the GSTIN an issued invoice froze, else the company's, and never for the UAE company", () => {
    const snap = (gstin?: string) => ({ issuer: { ...input().issuer, gstin } }) as InvoiceSnapshot;
    expect(issuedGstin("DIPL", snap("32AAAAA0000A1Z5"), "32BBBBB0000B1Z5")).toBe("32AAAAA0000A1Z5");
    expect(issuedGstin("DIPL", snap(), "32BBBBB0000B1Z5")).toBe("32BBBBB0000B1Z5");
    expect(issuedGstin("DIPL", snap(), null)).toBeNull();
    expect(issuedGstin("DLLC", snap("32AAAAA0000A1Z5"), "32BBBBB0000B1Z5")).toBeNull();
  });

  it("prints the currency's name and the exchange rate on a foreign-currency export invoice", async () => {
    const exp = { layout: "dipl-exp", tax: null, currency: "CAD", amount: 624.06, total: 624.06, receivedInr: 41300 } as const;
    const text = await pageText(await buildCandidateInvoicePdf(input({ ...exp, exchangeRate: 66.18 })));
    expect(text).toContain("CAD (Canadian Dollar)");
    expect(text).toContain("1 CAD = INR 66.18");
    // Issued before the rate was printed: a rebuild must not add it.
    expect(await pageText(await buildCandidateInvoicePdf(input(exp)))).not.toContain("Exchange Rate");
    expect(await pageText(await buildCandidateInvoicePdf(input({ ...exp, currency: "INR", exchangeRate: null })))).not.toContain("Exchange Rate");
  });

  it("stamps a copy and leaves the original untouched", async () => {
    const original = await buildCandidateInvoicePdf(input());
    const before = Buffer.from(original).toString("base64");
    const stamped = await stampWatermark(original, "CANCELLED", "CANCELLED on 02/12/2026: wrong address");
    expect(Buffer.from(original).toString("base64")).toBe(before);
    expect(stamped.byteLength).toBeGreaterThan(original.byteLength);
    expect((await PDFDocument.load(stamped)).getPageCount()).toBe(1);
  });

  it("formats totals like the samples", () => {
    expect(inr(29000)).toBe("29,000");
    expect(inr(2610, true)).toBe("2,610.00");
    expect(inr(150000)).toBe("1,50,000");
    expect(plain(1400)).toBe("1400");
    expect(totalText({ layout: "dipl-dom", currency: "INR", total: 34220, receivedInr: 34220 })).toBe("34,220");
    expect(totalText({ layout: "dllc", currency: "AED", total: 1400, receivedInr: 31500 })).toBe("AED1,400.00");
    expect(totalText({ layout: "dipl-exp", currency: "CAD", total: 624.08, receivedInr: 41300 })).toBe("624.08(41300)");
  });
});
