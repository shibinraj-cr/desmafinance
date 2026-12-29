import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { fromDecimal } from "@/lib/bank/money";
import { fromPrismaDate, toPrismaDate, todayIst } from "@/lib/lead-pulse-dates";
import { billFlags, type AdSetLine, type BillFlag } from "./core";
import { tokenStatus } from "./sync";

export type BillRow = {
  id: string;
  date: string;
  account: string;
  transactionId: string;
  invoiceNumber: string | null;
  net: number;
  tax: number;
  total: number;
  apiNet: number | null;
  paymentMethod: string | null;
  referenceNumber: string | null;
  supplierGstin: string | null;
  buyerGstin: string | null;
  warning: string | null;
  flags: BillFlag[];
  upload: { id: string; page: number | null } | null;
  campaigns: { name: string; from: string | null; to: string | null; amount: number; adSets: AdSetLine[] }[];
};

export type AccountRow = {
  id: string;
  adAccountId: string;
  name: string;
  active: boolean;
  importFrom: string;
  lastSyncAt: string | null;
  lastError: string | null;
  syncNote: string | null;
  metaStatus: string | null;
};

export type UploadRow = { id: string; name: string; at: string; by: string | null; found: number; added: number; matched: number; unchanged: number; problems: string[] };

export type MetaBillsView = {
  month: string;
  months: string[];
  show: "all" | "missing";
  accountId: string | null;
  bills: BillRow[];
  totals: { net: number; tax: number; total: number; count: number; missing: number };
  /** Bills from every month still without an invoice. */
  missingEver: number;
  accounts: AccountRow[];
  uploads: UploadRow[];
  token: { set: boolean; savedAt: string | null };
};

const LIMIT = 1000;
const rupees = (d: Prisma.Decimal | null) => (fromDecimal(d) ?? 0) / 100;

export function monthOf(raw: string | undefined): string {
  return raw && /^20\d{2}-(0[1-9]|1[0-2])$/.test(raw) ? raw : todayIst().slice(0, 7);
}

export async function metaBillsView(q: { month?: string; show?: string; account?: string }): Promise<MetaBillsView> {
  const month = monthOf(q.month);
  const show = q.show === "missing" ? "missing" : "all";
  const [y, m] = month.split("-").map(Number);
  const accounts = await prisma.metaBillAccount.findMany({ orderBy: { createdAt: "asc" } });
  const accountId = accounts.some((a) => a.id === q.account) ? q.account! : null;
  const scope: Prisma.MetaBillWhereInput = accountId ? { accountId } : {};
  // "Without an invoice" is a to-do list, so it runs across months.
  const where: Prisma.MetaBillWhereInput =
    show === "missing"
      ? { ...scope, invoiceNumber: null }
      : { ...scope, billDate: { gte: toPrismaDate(`${month}-01`), lt: new Date(Date.UTC(y, m, 1)) } };

  const [rows, sums, missing, missingEver, oldest, uploads, token] = await Promise.all([
    prisma.metaBill.findMany({
      where,
      include: { account: { select: { name: true } }, campaigns: { orderBy: { position: "asc" } } },
      orderBy: [{ billDate: "desc" }, { transactionId: "desc" }],
      take: LIMIT,
    }),
    prisma.metaBill.aggregate({ where, _sum: { net: true, tax: true, total: true }, _count: true }),
    prisma.metaBill.count({ where: { AND: [where, { invoiceNumber: null }] } }),
    prisma.metaBill.count({ where: { ...scope, invoiceNumber: null } }),
    prisma.metaBill.findFirst({ orderBy: { billDate: "asc" }, select: { billDate: true } }),
    prisma.metaBillUpload.findMany({ orderBy: { createdAt: "desc" }, take: 10 }),
    tokenStatus(),
  ]);
  const people = new Map(
    (
      await prisma.user.findMany({
        where: { id: { in: uploads.flatMap((u) => (u.uploadedById ? [u.uploadedById] : [])) } },
        select: { id: true, username: true },
      })
    ).map((u) => [u.id, u.username]),
  );

  return {
    month,
    months: monthList(oldest ? fromPrismaDate(oldest.billDate).slice(0, 7) : month, month),
    show,
    accountId,
    bills: rows.map((b) => ({
      id: b.id,
      date: fromPrismaDate(b.billDate),
      account: b.account.name,
      transactionId: b.transactionId,
      invoiceNumber: b.invoiceNumber,
      net: rupees(b.net),
      tax: rupees(b.tax),
      total: rupees(b.total),
      apiNet: b.apiNet ? rupees(b.apiNet) : null,
      paymentMethod: b.paymentMethod,
      referenceNumber: b.referenceNumber,
      supplierGstin: b.supplierGstin,
      buyerGstin: b.buyerGstin,
      warning: b.warning,
      flags: billFlags({ invoiceNumber: b.invoiceNumber, net: fromDecimal(b.net) ?? 0, apiNet: fromDecimal(b.apiNet), warning: b.warning }),
      upload: b.uploadId ? { id: b.uploadId, page: b.uploadPage } : null,
      campaigns: b.campaigns.map((c) => ({
        name: c.name,
        from: c.periodFrom ? fromPrismaDate(c.periodFrom) : null,
        to: c.periodTo ? fromPrismaDate(c.periodTo) : null,
        amount: rupees(c.amount),
        adSets: c.adSets as AdSetLine[],
      })),
    })),
    totals: { net: rupees(sums._sum.net), tax: rupees(sums._sum.tax), total: rupees(sums._sum.total), count: sums._count, missing },
    missingEver,
    accounts: accounts.map((a) => ({
      id: a.id,
      adAccountId: a.adAccountId,
      name: a.name,
      active: a.active,
      importFrom: fromPrismaDate(a.importFrom),
      lastSyncAt: a.lastSyncAt?.toISOString() ?? null,
      lastError: a.lastError,
      syncNote: a.syncNote,
      metaStatus: a.metaStatus,
    })),
    uploads: uploads.map((u) => ({
      id: u.id,
      name: u.name,
      at: u.createdAt.toISOString(),
      by: u.uploadedById ? (people.get(u.uploadedById) ?? null) : null,
      found: u.found,
      added: u.added,
      matched: u.matched,
      unchanged: u.unchanged,
      problems: u.problems,
    })),
    token,
  };
}

/** Newest first, from this month back to the first bill, always including the one shown. */
export function monthList(first: string, shown: string, now = todayIst().slice(0, 7)): string[] {
  const start = [first, shown, now].sort()[0];
  const end = [shown, now].sort()[1];
  const out: string[] = [];
  let [y, m] = end.split("-").map(Number);
  for (let key = end; key >= start && out.length < 240; key = `${y}-${String(m).padStart(2, "0")}`) {
    out.push(key);
    m -= 1;
    if (m === 0) {
      m = 12;
      y -= 1;
    }
  }
  return out;
}
