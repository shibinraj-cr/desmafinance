/**
 * Meta Bills (src/lib/meta-bills): the invoice PDF reader, the activity-log
 * reader and the rules between them. Every name, number and id is made up.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/permissions", () => ({ getCurrentUserAndPermissions: async () => ({ userId: null, perms: null }) }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import type { TextItem } from "@/lib/bank/parsers/base";
import { billFlags, cleanAdAccountId, gstOn, isMetaBillsUploadPath, normalizeInvoiceNumber } from "@/lib/meta-bills/core";
import { parseInvoiceDate, parseMetaInvoices } from "@/lib/meta-bills/invoice-pdf";
import { fetchActivities, readActivities } from "@/lib/meta-bills/graph";
import { metaBillCaps } from "@/lib/meta-bills/access";
import { monthList } from "@/lib/meta-bills/data";
import type { Permissions } from "@/lib/rbac";

type Opts = Partial<{ n: string; txn: string; total: string; sub: string; tax: string[]; status: string; legal: string; currency: string; campaign2: string; account: string }>;

/** Two pages laid out like Meta's: header + campaign table, then the legal block. */
function invoice(page: number, o: Opts = {}): TextItem[] {
  const n = o.n ?? "111-222333444";
  const cur = o.currency ?? "INR";
  const at = (x: number, y: number, str: string, p = page): TextItem => ({ str, x, y, w: 10, page: p });
  return [
    at(50, 56, "Tax invoice for Example Co"),
    at(50, 67, `Account ID: ${o.account ?? "1000000001"}`),
    at(50, 115, "Tax invoice ID"),
    at(50, 125, `ADS${n}`),
    at(50, 145, "Document date"),
    at(50, 155, "05 Mar 2026, 06:46"),
    at(50, 176, "Payment method"),
    at(50, 186, "Visa ···· 0000"),
    at(50, 196, "Reference number: ABC123"),
    at(50, 216, "Transaction ID"),
    at(50, 226, o.txn ?? "900-901"),
    at(523, 163, o.status ?? "Paid"),
    at(418, 194, `${o.total ?? "1,180.00"} ${cur}`),
    at(474, 212, `Subtotal: ${o.sub ?? "1,000.00"} ${cur}`),
    ...(o.tax ?? ["IGST (18%): 180.00 INR"]).map((t, i) => at(469, 222 + i * 6, t)),
    at(50, 321, "Line no."),
    at(100, 321, "Campaigns – Advertising service"),
    at(50, 345, "1"),
    at(100, 345, "Leads | North"),
    at(510, 352, "600.00 INR"),
    at(100, 358, "From 1 Mar 2026, 00:00 to 4 Mar 2026, 23:59"),
    at(100, 381, "Open audience with a very long name"),
    at(342, 381, "1,234 Impressions"),
    at(510, 381, "450.50 INR"),
    at(100, 391, "that wraps"),
    at(100, 407, "Paid"),
    at(342, 407, "20 Clicks"),
    at(510, 407, "149.50 INR"),
    at(50, 429, "2"),
    at(100, 429, "Traffic"),
    at(510, 436, `${o.campaign2 ?? "400.00"} INR`),
    at(100, 443, "From 1 Mar 2026, 00:00 to 4 Mar 2026, 23:59"),
    at(50, 692, "Example Ads Seller Ltd", page + 1),
    at(50, 731, "GSTIN : 99AAAAA0000A1Z5", page + 1),
    at(431, 662, "Example Co", page + 1),
    at(455, 722, "GSTIN: 98BBBBB1111B1Z6", page + 1),
    at(435, 742, `Invoice no. ${o.legal ?? `FBADS-${n}`}`, page + 1),
  ];
}

describe("invoice PDF", () => {
  it("reads every field, the campaigns and their ad sets", () => {
    const { invoices, problems } = parseMetaInvoices(invoice(1));
    expect(problems).toEqual([]);
    expect(invoices).toEqual([
      {
        page: 1,
        adAccountId: "1000000001",
        invoiceNumber: "FBADS-111-222333444",
        transactionId: "900-901",
        date: "2026-03-05",
        net: 100000,
        tax: 18000,
        total: 118000,
        paymentMethod: "Visa ···· 0000",
        referenceNumber: "ABC123",
        supplierGstin: "99AAAAA0000A1Z5",
        buyerGstin: "98BBBBB1111B1Z6",
        campaigns: [
          {
            name: "Leads | North",
            periodFrom: "2026-03-01",
            periodTo: "2026-03-04",
            amount: 60000,
            adSets: [
              { name: "Open audience with a very long name that wraps", result: "1,234 Impressions", amount: 45050 },
              { name: "Paid", result: "20 Clicks", amount: 14950 },
            ],
          },
          { name: "Traffic", periodFrom: "2026-03-01", periodTo: "2026-03-04", amount: 40000, adSets: [] },
        ],
        warning: null,
      },
    ]);
  });

  it("splits a month's file into its invoices and keeps the good ones when one is bad", () => {
    const items = [
      ...invoice(1),
      ...invoice(3, { n: "111-5", txn: "902-903", total: "1,181.00" }),
      ...invoice(5, { n: "111-6", txn: "904-905" }),
    ];
    const { invoices, problems } = parseMetaInvoices(items);
    expect(invoices.map((i) => [i.page, i.transactionId])).toEqual([[1, "900-901"], [5, "904-905"]]);
    expect(problems).toEqual([{ page: 3, label: "FBADS-111-5", reason: "does not add up: subtotal plus GST is not the total" }]);
  });

  it("adds CGST and SGST together", () => {
    const { invoices } = parseMetaInvoices(invoice(1, { tax: ["CGST (9%): 90.00 INR", "SGST (9%): 90.00 INR"] }));
    expect(invoices[0].tax).toBe(18000);
  });

  it.each([
    [{ status: "Failed" }, "is not marked Paid"],
    [{ currency: "USD" }, "is in USD, not rupees"],
    [{ legal: "FBADS-999-1" }, "shows two different invoice numbers"],
    [{ txn: "Pending" }, "has no transaction ID that could be read"],
  ] as [Opts, string][])("refuses %o", (o, reason) => {
    const r = parseMetaInvoices(invoice(1, o));
    expect(r.invoices).toEqual([]);
    expect(r.problems[0].reason).toBe(reason);
  });

  it("warns when the campaign lines do not reach the subtotal", () => {
    expect(parseMetaInvoices(invoice(1, { campaign2: "300.00" })).invoices[0].warning).toMatch(/do not add up to the subtotal/);
  });

  it("reports a file that is something else", () => {
    const r = parseMetaInvoices([{ str: "Bank statement", x: 50, y: 50, w: 10, page: 1 }]);
    expect(r).toEqual({ invoices: [], problems: [{ page: 1, label: "Page 1", reason: "is not a Meta tax invoice" }] });
  });

  it("rejects dates that do not exist", () => {
    expect(parseInvoiceDate("31 Feb 2026, 10:00")).toBeNull();
    expect(parseInvoiceDate("1 September 2026")).toBe("2026-09-01");
  });
});

const charge = (id: string, paise: unknown, time = "2026-03-07T02:31:00+0000", currency = "INR") => ({
  event_type: "ad_account_billing_charge",
  event_time: time,
  extra_data: JSON.stringify({ currency, new_value: paise, transaction_id: id, action: 67, type: "payment_amount" }),
});

describe("activity log", () => {
  it("keeps charges, ignores campaign edits, and counts what it cannot record", () => {
    const r = readActivities([
      charge("1-2", 123456),
      charge("1-2", 123456),
      { event_type: "update_ad_set_duration", event_time: "2026-03-07T02:31:00+0000", extra_data: "{}" },
      { event_type: "ad_account_billing_refund", event_time: "2026-03-07T02:31:00+0000", extra_data: "{}" },
      charge("", 100),
      charge("3-4", 12.5),
      charge("5-6", 100, undefined, "USD"),
    ]);
    expect(r.charges).toEqual([{ transactionId: "1-2", net: 123456, chargedAt: new Date("2026-03-07T02:31:00Z") }]);
    expect(r.other).toEqual({ refund: 1, "unreadable charge": 3 });
  });

  it("takes the newest account status", () => {
    const s = (v: string, t: string) => ({ event_type: "ad_account_update_status", event_time: t, extra_data: { new_value: v } });
    expect(readActivities([s("Active", "2026-03-02T00:00:00+0000"), s("Payment Needed", "2026-03-03T00:00:00+0000")]).status?.value).toBe("Payment Needed");
  });

  describe("fetching", () => {
    afterEach(() => vi.unstubAllGlobals());
    const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

    it("follows every page and keeps the token out of the URL", async () => {
      const calls: string[] = [];
      vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
        calls.push(String(url));
        expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok-secret-1");
        return String(url).includes("after=c1")
          ? answer({ data: [charge("3-4", 2)], paging: { cursors: { after: "c2" } } })
          : answer({ data: [charge("1-2", 1)], paging: { cursors: { after: "c1" }, next: "https://x" } });
      });
      expect(await fetchActivities("tok-secret-1", "1000000001", "2026-03-01", "2026-03-08")).toHaveLength(2);
      expect(calls).toHaveLength(2);
      expect(calls.join()).not.toContain("tok-secret-1");
    });

    it("reports an expired token as an auth failure, without the token", async () => {
      vi.stubGlobal("fetch", async () => answer({ error: { code: 190, message: "Session expired for tok-secret-1" } }, 400));
      const e = await fetchActivities("tok-secret-1", "1", "2026-03-01", "2026-03-08").catch((x) => x);
      expect(e.auth).toBe(true);
      expect(e.message).toContain("Session expired");
      expect(e.message).not.toContain("tok-secret-1");
    });
  });
});

describe("rules", () => {
  it("rounds GST to the nearest paisa", () => {
    expect(100003 + gstOn(100003)).toBe(118004);
    expect(33333 + gstOn(33333)).toBe(39333);
  });

  it("treats both printed forms of an invoice number as one", () => {
    expect(normalizeInvoiceNumber("ADS111-222")).toBe("FBADS-111-222");
    expect(normalizeInvoiceNumber("FBADS-111-222")).toBe("FBADS-111-222");
  });

  it("flags a missing invoice and a figure the API disagrees with", () => {
    expect(billFlags({ invoiceNumber: null, net: 1, apiNet: 1, warning: null })).toEqual(["missing_invoice"]);
    expect(billFlags({ invoiceNumber: "A", net: 1, apiNet: 2, warning: null })).toEqual(["mismatch"]);
    expect(billFlags({ invoiceNumber: "A", net: 1, apiNet: null, warning: null })).toEqual([]);
  });

  it("accepts an ad account id with or without act_", () => {
    expect(cleanAdAccountId(" act_1000000001 ")).toBe("1000000001");
    expect(cleanAdAccountId("me/adaccounts")).toBeNull();
  });

  it("only accepts uploads under its own folder", () => {
    expect(isMetaBillsUploadPath("meta-bills/dec.pdf")).toBe(true);
    expect(isMetaBillsUploadPath("meta-bills/dec-aB3xYz.pdf")).toBe(true);
    expect(isMetaBillsUploadPath("finance-docs/dec.pdf")).toBe(false);
    expect(isMetaBillsUploadPath("meta-bills/../x.pdf")).toBe(false);
  });

  it("lists months newest first, across a year end", () => {
    expect(monthList("2026-11", "2027-01", "2027-01")).toEqual(["2027-01", "2026-12", "2026-11"]);
  });

  it("gives viewing, uploading and managing to the right roles", () => {
    const role = (p: Partial<Permissions>): Permissions => ({ isAdmin: false, canApprove: false, needsApproval: true, draftFirst: false, pages: ["/finance/meta-bills"], roleName: "x", ...p });
    expect(metaBillCaps(role({ pages: ["/finance/expenses"], canApprove: true }))).toEqual({ view: false, upload: false, manage: false });
    expect(metaBillCaps(role({}))).toEqual({ view: true, upload: false, manage: false });
    expect(metaBillCaps(role({ needsApproval: false }))).toEqual({ view: true, upload: true, manage: false });
    expect(metaBillCaps(role({ canApprove: true }))).toEqual({ view: true, upload: true, manage: true });
  });
});
