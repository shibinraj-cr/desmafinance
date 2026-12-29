import type { MetaBillAccount } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { logger } from "@/lib/logger";
import { getSetting, setSetting } from "@/lib/app-settings";
import { addDays, fromPrismaDate, istDateString, toPrismaDate, todayIst } from "@/lib/lead-pulse-dates";
import { toDecimalString } from "@/lib/bank/money";
import { redact, seal, unseal } from "@/lib/bank/secrets";
import { META_BILLS_PAGE, gstOn, isHealthyStatus } from "./core";
import { MetaGraphError, checkToken, fetchActivities, readActivities, type ApiCharge } from "./graph";

/**
 * The daily import. For each active ad account it reads Meta's activity log
 * from a fortnight before the last day covered (charges surface late) up to
 * today, a week at a time. Everything is keyed on the transaction id, so a
 * re-read or two overlapping runs change nothing.
 */

const TOKEN_KEY = "meta_bills_token_sealed";
const REREAD_DAYS = 14;
const CHUNK_DAYS = 7;

export async function tokenStatus(): Promise<{ set: boolean; savedAt: string | null }> {
  const row = await prisma.appSetting.findUnique({ where: { key: TOKEN_KEY }, select: { value: true, updatedAt: true } });
  return { set: !!row?.value, savedAt: row?.value ? row.updatedAt.toISOString() : null };
}

export async function saveToken(token: string, userId: string): Promise<void> {
  await checkToken(token);
  await setSetting(TOKEN_KEY, seal(token, "meta-ads-token"), userId);
}

export async function removeToken(userId: string): Promise<void> {
  await setSetting(TOKEN_KEY, "", userId);
}

/** The saved token, or null when there is none. */
export async function readToken(): Promise<string | null> {
  const sealed = await getSetting(TOKEN_KEY);
  if (!sealed) return null;
  try {
    return unseal(sealed, "meta-ads-token");
  } catch {
    throw new MetaGraphError("The saved Meta token can no longer be opened. Save it again.", true);
  }
}

export type AccountResult = { name: string; added: number; charges: number; error: string | null; finished: boolean };
export type SyncResult = { connected: boolean; accounts: AccountResult[] };

export async function syncMetaBills(deadline: number): Promise<SyncResult> {
  const accounts = await prisma.metaBillAccount.findMany({ where: { active: true }, orderBy: { createdAt: "asc" } });
  let token: string | null = null;
  let tokenError: string | null = null;
  try {
    token = await readToken();
  } catch (e) {
    tokenError = e instanceof Error ? e.message : String(e);
  }
  if (!token && !tokenError) return { connected: false, accounts: [] };

  const results: AccountResult[] = [];
  for (const a of accounts) {
    const r = token
      ? await syncAccount(a, token, deadline)
      : { name: a.name, added: 0, charges: 0, error: tokenError, finished: false };
    await prisma.metaBillAccount.update({
      where: { id: a.id },
      data: { lastError: r.error, ...(r.error ? {} : { lastSyncAt: new Date() }) },
    });
    // Once per breakage, not every day it stays broken: the page keeps showing it.
    if (r.error && !a.lastError) {
      await alertManagers("Meta bills are not updating", `The daily import for ${a.name} failed. ${r.error}`);
    }
    results.push(r);
  }
  return { connected: true, accounts: results };
}

async function syncAccount(a: MetaBillAccount, token: string, deadline: number): Promise<AccountResult> {
  const result: AccountResult = { name: a.name, added: 0, charges: 0, error: null, finished: false };
  const today = todayIst();
  const importFrom = fromPrismaDate(a.importFrom);
  let from = importFrom;
  if (a.syncedThrough) {
    const reread = addDays(fromPrismaDate(a.syncedThrough), -REREAD_DAYS);
    if (reread > from) from = reread;
  }
  const other: Record<string, number> = {};
  let status: { value: string; at: Date } | null = null;

  try {
    while (from <= today) {
      if (Date.now() > deadline) return result;
      const last = minDate(addDays(from, CHUNK_DAYS - 1), today);
      // `until` is exclusive, and Meta's day is not ours: a day either side.
      const read = readActivities(await fetchActivities(token, a.adAccountId, addDays(from, -1), addDays(last, 2)));
      const charges = read.charges.filter((c) => istDateString(c.chargedAt) >= importFrom);
      result.added += await recordCharges(a.id, charges);
      result.charges += charges.length;
      for (const [k, n] of Object.entries(read.other)) other[k] = Math.max(other[k] ?? 0, n);
      if (read.status && (!status || read.status.at > status.at)) status = read.status;
      // Never moves back: a re-read of old days must not undo later ones.
      await prisma.metaBillAccount.updateMany({
        where: { id: a.id, OR: [{ syncedThrough: null }, { syncedThrough: { lt: toPrismaDate(last) } }] },
        data: { syncedThrough: toPrismaDate(last) },
      });
      from = addDays(last, 1);
    }
    result.finished = true;
    await prisma.metaBillAccount.update({ where: { id: a.id }, data: { syncNote: describeOther(other) } });
    if (status && (!a.metaStatusAt || status.at > a.metaStatusAt)) {
      await prisma.metaBillAccount.update({ where: { id: a.id }, data: { metaStatus: status.value, metaStatusAt: status.at } });
      if (!isHealthyStatus(status.value) && status.value !== a.metaStatus) {
        await alertManagers("Meta ad account needs attention", `Meta now shows ${a.name} as "${status.value}". Ads may stop until it is settled in Meta's billing page.`);
      }
    }
  } catch (e) {
    const message = redact(e instanceof Error ? e.message : String(e), [token]);
    logger.error("meta_bills_sync_failed", { account: a.id, message });
    result.error = e instanceof MetaGraphError ? message : "The import stopped unexpectedly. It will try again tomorrow.";
  }
  return result;
}

/** Adds new charges; refreshes the ones that have no invoice yet. Returns how many were new. */
export async function recordCharges(accountId: string, charges: ApiCharge[]): Promise<number> {
  if (charges.length === 0) return 0;
  const known = new Map(
    (
      await prisma.metaBill.findMany({
        where: { accountId, transactionId: { in: charges.map((c) => c.transactionId) } },
        select: { transactionId: true, apiNet: true },
      })
    ).map((b) => [b.transactionId, b.apiNet]),
  );
  const figures = (c: ApiCharge) => {
    const tax = gstOn(c.net);
    return {
      billDate: toPrismaDate(istDateString(c.chargedAt)),
      net: toDecimalString(c.net),
      tax: toDecimalString(tax),
      total: toDecimalString(c.net + tax),
    };
  };
  const fromApi = (c: ApiCharge) => ({ apiNet: toDecimalString(c.net), apiChargedAt: c.chargedAt });

  const fresh = charges.filter((c) => !known.has(c.transactionId));
  const { count } = await prisma.metaBill.createMany({
    data: fresh.map((c) => ({ accountId, transactionId: c.transactionId, ...figures(c), ...fromApi(c) })),
    skipDuplicates: true,
  });
  for (const c of charges) {
    const before = known.get(c.transactionId);
    if (before === undefined || (before !== null && before.toFixed(2) === toDecimalString(c.net))) continue;
    const key = { accountId, transactionId: c.transactionId };
    await prisma.metaBill.updateMany({ where: key, data: fromApi(c) });
    // The invoice's own figures win once there is one.
    await prisma.metaBill.updateMany({ where: { ...key, invoiceNumber: null }, data: figures(c) });
  }
  return count;
}

function minDate(a: string, b: string): string {
  return a < b ? a : b;
}

export function describeOther(other: Record<string, number>): string | null {
  const parts = Object.entries(other).map(([k, n]) => `${n} × ${k.replace(/_/g, " ")}`);
  return parts.length ? parts.join(", ").slice(0, 500) : null;
}

/** Active admins, and approvers granted the page. Names no amounts. */
async function alertManagers(title: string, body: string): Promise<void> {
  try {
    const users = await prisma.user.findMany({
      where: { isActive: true },
      select: { id: true, role: true, roleRef: { select: { isAdmin: true, canApprove: true, pages: true } } },
    });
    const ids = users
      .filter((u) => (u.roleRef ? u.roleRef.isAdmin || (u.roleRef.canApprove && u.roleRef.pages.includes(META_BILLS_PAGE)) : u.role === "admin"))
      .map((u) => u.id);
    await prisma.crmNotification.createMany({
      data: ids.map((userId) => ({ userId, kind: "meta_bills_alert", title, body: body.slice(0, 1000), linkUrl: META_BILLS_PAGE })),
    });
  } catch (e) {
    logger.error("meta_bills_alert_failed", { message: e instanceof Error ? e.message : String(e) });
  }
}
