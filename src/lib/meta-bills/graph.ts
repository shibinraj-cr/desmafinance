import type { Paise } from "@/lib/bank/money";
import { redact } from "@/lib/bank/secrets";
import { parseGraphError } from "@/lib/wa/cloud-provider";

/**
 * Meta's ad-account activity log, read-only (`ads_read`). It is the only place
 * the Marketing API reports card charges: `ad_account_billing_charge` events
 * carry the transaction id and the amount in paise BEFORE GST. A charge shows
 * up only once paid, up to a couple of days after its bill date.
 */

const HOST = "https://graph.facebook.com/v27.0";
const TIMEOUT_MS = 30_000;
const PAGE_SIZE = 200;
const MAX_PAGES = 100;

export class MetaGraphError extends Error {
  constructor(
    message: string,
    readonly auth: boolean,
  ) {
    super(message);
    this.name = "MetaGraphError";
  }
}

async function graphGet(path: string, query: Record<string, string>, token: string): Promise<Record<string, unknown>> {
  const url = new URL(`${HOST}/${path}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  let res: Response;
  try {
    // The token travels in the header, so it can never end up in a logged URL.
    res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new MetaGraphError(e instanceof Error && e.name === "TimeoutError" ? "Meta did not answer in time" : "Could not reach Meta", false);
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    const { code, message } = parseGraphError(text);
    const auth = code === "190" || code === "102" || code === "10" || code === "200" || res.status === 401;
    throw new MetaGraphError(redact(`Meta said: ${message || `HTTP ${res.status}`}`, [token]).slice(0, 300), auth);
  }
  try {
    const json = JSON.parse(text) as unknown;
    if (json && typeof json === "object") return json as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new MetaGraphError("Meta sent an answer that could not be read", false);
}

export type RawActivity = { event_type?: unknown; event_time?: unknown; extra_data?: unknown };

/** Every activity from `since` up to, not including, `until` (YYYY-MM-DD). */
export async function fetchActivities(token: string, adAccountId: string, since: string, until: string): Promise<RawActivity[]> {
  const out: RawActivity[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const json: Record<string, unknown> = await graphGet(
      `act_${adAccountId}/activities`,
      { fields: "event_type,event_time,extra_data", since, until, limit: String(PAGE_SIZE), ...(after ? { after } : {}) },
      token,
    );
    if (!Array.isArray(json.data)) throw new MetaGraphError("Meta sent an answer that could not be read", false);
    out.push(...(json.data as RawActivity[]));
    const paging = json.paging as { next?: unknown; cursors?: { after?: unknown } } | undefined;
    const next = paging?.cursors?.after;
    if (!paging?.next) return out;
    if (typeof next !== "string" || next === after) throw new MetaGraphError("Meta's list could not be read to the end", false);
    after = next;
  }
  // Stopping early would silently lose charges.
  throw new MetaGraphError("Meta returned more activity than expected for these days", false);
}

/** Throws unless the token works and carries `ads_read`. */
export async function checkToken(token: string): Promise<void> {
  const json = await graphGet("me/permissions", {}, token);
  const rows = Array.isArray(json.data) ? (json.data as { permission?: string; status?: string }[]) : [];
  if (!rows.some((r) => r.permission === "ads_read" && r.status === "granted")) {
    throw new MetaGraphError("This token does not have the ads_read permission", true);
  }
}

export async function readAdAccount(token: string, adAccountId: string): Promise<{ name: string | null; currency: string | null }> {
  const json = await graphGet(`act_${adAccountId}`, { fields: "name,currency" }, token);
  return {
    name: typeof json.name === "string" ? json.name : null,
    currency: typeof json.currency === "string" ? json.currency : null,
  };
}

export type ApiCharge = { transactionId: string; net: Paise; chargedAt: Date };
export type ReadActivities = {
  charges: ApiCharge[];
  /** The newest account-status change in the batch. */
  status: { value: string; at: Date } | null;
  /** Billing events that are not charges, by type, and charges that could not be read. */
  other: Record<string, number>;
};

const BILLING = "ad_account_billing_";
const CHARGE = "ad_account_billing_charge";

export function readActivities(rows: RawActivity[]): ReadActivities {
  const charges = new Map<string, ApiCharge>();
  const other: Record<string, number> = {};
  let status: ReadActivities["status"] = null;
  const count = (k: string) => (other[k] = (other[k] ?? 0) + 1);

  for (const r of rows) {
    const type = typeof r.event_type === "string" ? r.event_type : "";
    if (!type.startsWith(BILLING) && type !== "ad_account_update_status") continue;
    const at = eventTime(r.event_time);
    const extra = parseExtra(r.extra_data);

    if (type === "ad_account_update_status") {
      const value = typeof extra?.new_value === "string" ? extra.new_value.trim() : "";
      if (value && at && (!status || at > status.at)) status = { value: value.slice(0, 60), at };
      continue;
    }
    if (type !== CHARGE) {
      count(type.slice(BILLING.length));
      continue;
    }
    const id = typeof extra?.transaction_id === "string" ? extra.transaction_id.trim() : "";
    const net = typeof extra?.new_value === "string" && /^\d+$/.test(extra.new_value) ? Number(extra.new_value) : extra?.new_value;
    const readable = /^\d+(-\d+)*$/.test(id) && typeof net === "number" && Number.isSafeInteger(net) && net > 0 && at && extra?.currency === "INR";
    if (!readable) {
      count("unreadable charge");
      continue;
    }
    const seen = charges.get(id);
    if (seen && seen.net !== net) count("charge listed twice with different amounts");
    if (!seen || at > seen.chargedAt) charges.set(id, { transactionId: id, net, chargedAt: at });
  }
  return { charges: Array.from(charges.values()), status, other };
}

function parseExtra(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw !== "string") return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Graph writes "+0000", which not every parser takes. */
function eventTime(raw: unknown): Date | null {
  if (typeof raw !== "string") return null;
  const d = new Date(raw.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isNaN(d.getTime()) ? null : d;
}
