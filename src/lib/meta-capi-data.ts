/**
 * The hourly job that queues each step a Meta lead reaches and sends it to
 * Meta's Conversions API. The rules are in meta-capi.ts.
 *
 * Off until an admin turns it on. Only form entries that arrived after that
 * first moment are ever shared, so nobody who answered under the old privacy
 * wording is included.
 */
import {
  META_CAPI_CONFIG_KEY,
  META_CAPI_RUN_KEY,
  META_CAPI_TOKEN_KEY,
  getSetting,
  setSetting,
} from "./app-settings";
import { redact, seal, unseal } from "./bank/secrets";
import { logger } from "./logger";
import { MAX_AGE_MS, MILESTONES, buildBody, entryFor, eventIdFor, reachedSteps, refusalKind, type Milestone, type OutgoingEvent } from "./meta-capi";
import { prisma } from "./prisma";
import { parseGraphError } from "./wa/cloud-provider";

const HOST = "https://graph.facebook.com/v27.0";
const TIMEOUT_MS = 20_000;
const BATCH = 100;
const LEAD_CHUNK = 500;
/** Leave the function's 300 seconds room to finish its bookkeeping. */
const BUDGET_MS = 200_000;

export type CapiConfig = { datasetId: string | null; enabled: boolean; liveSince: string | null };
export type CapiRun = { at: string; queued: number; sent: number; failed: number; expired: number; withheld: number; error: string | null };

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function readConfig(): Promise<CapiConfig> {
  const c = parseJson<Partial<CapiConfig>>(await getSetting(META_CAPI_CONFIG_KEY));
  return { datasetId: c?.datasetId ?? null, enabled: c?.enabled === true, liveSince: c?.liveSince ?? null };
}

const writeConfig = (c: CapiConfig, userId: string) => setSetting(META_CAPI_CONFIG_KEY, JSON.stringify(c), userId);

/** Save where to send. The token is sealed and never read back to the browser. */
export async function saveConnection(datasetId: string, token: string | null, userId: string): Promise<void> {
  if (token) await setSetting(META_CAPI_TOKEN_KEY, seal(token, "meta-capi-token"), userId);
  await writeConfig({ ...(await readConfig()), datasetId }, userId);
}

/** Forget the token. Sending can't go on without it, so it is paused too. */
export async function removeToken(userId: string): Promise<void> {
  await writeConfig({ ...(await readConfig()), enabled: false }, userId);
  await setSetting(META_CAPI_TOKEN_KEY, "", userId);
}

export async function setEnabled(enabled: boolean, userId: string, now: Date): Promise<void> {
  const c = await readConfig();
  await writeConfig({ ...c, enabled, liveSince: c.liveSince ?? (enabled ? now.toISOString() : null) }, userId);
}

export const hasToken = async () => !!(await getSetting(META_CAPI_TOKEN_KEY));

async function readToken(): Promise<string | null> {
  const sealed = await getSetting(META_CAPI_TOKEN_KEY);
  if (!sealed) return null;
  try {
    return unseal(sealed, "meta-capi-token");
  } catch {
    return null;
  }
}

type SendResult = { ok: true } | { ok: false; kind: "auth" | "retry" | "refused"; message: string };

/** One request. Never throws: a transport failure is a result. */
async function post(datasetId: string, token: string, events: OutgoingEvent[], testCode?: string): Promise<SendResult> {
  let res: Response;
  let text: string;
  try {
    // The token travels in the header, so it can never end up in a logged URL.
    res = await fetch(`${HOST}/${datasetId}/events`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: buildBody(events, testCode),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await res.text();
  } catch {
    // Meta may have stored them. The event ids make sending again safe.
    return { ok: false, kind: "retry", message: "Could not reach Meta" };
  }
  if (res.ok) return { ok: true };
  const { code, message } = parseGraphError(text);
  return { ok: false, kind: refusalKind(res.status, code, message), message: redact(`Meta said: ${message || `HTTP ${res.status}`}`, [token]).slice(0, 300) };
}

const metaOf = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const text = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * Entries that arrived after sending was first turned on. The direct connection
 * links some entries days after they were filled in, so the form's own date has
 * to be after it too.
 */
const sharedFrom = (liveSince: Date, captured: Date = liveSince) => ({
  capturedAt: { gte: captured },
  OR: [{ submittedAt: null }, { submittedAt: { gte: liveSince } }],
});

/** Queue what has newly happened. A step already queued for an entry is skipped by its id. */
async function queueNew(liveSince: Date, now: Date): Promise<number> {
  const since = new Date(Math.max(liveSince.getTime(), now.getTime() - MAX_AGE_MS));
  const rows: { id: string; metaLeadId: string; milestone: Milestone; occurredAt: Date }[] = [];
  const push = (metaLeadId: string, milestone: Milestone, occurredAt: Date) =>
    rows.push({ id: eventIdFor(metaLeadId, milestone), metaLeadId, milestone, occurredAt });

  const fresh = await prisma.metaLeadLink.findMany({ where: sharedFrom(liveSince, since), select: { metaLeadId: true, capturedAt: true } });
  for (const l of fresh) push(l.metaLeadId, "lead", l.capturedAt);

  const types = ["SUB_STATUS_CHANGED", "STATUS_CHANGED", "QUALITY_RATED", "ENROLLED"];
  const [touched, pipelineStage, statuses] = await Promise.all([
    prisma.lead.findMany({
      where: {
        metaLeadLinks: { some: sharedFrom(liveSince) },
        OR: [{ qualified: { qualifiedAt: { gte: since } } }, { activities: { some: { type: { in: types }, occurredAt: { gte: since } } } }],
      },
      select: { id: true },
    }),
    prisma.crmLeadStatus.findUnique({ where: { code: "pipeline" }, select: { label: true } }),
    prisma.crmLeadSubStatus.findMany({ select: { code: true, displayOrder: true } }),
  ]);
  const order = new Map(statuses.map((s) => [s.code, s.displayOrder]));
  // Stage history holds the label on the lead page and the code from Set deal.
  const pipelineNames = new Set(["pipeline", pipelineStage?.label.toLowerCase() ?? "pipeline"]);

  for (let i = 0; i < touched.length; i += LEAD_CHUNK) {
    const leads = await prisma.lead.findMany({
      where: { id: { in: touched.slice(i, i + LEAD_CHUNK).map((l) => l.id) } },
      select: {
        qualityRating: true,
        status: { select: { code: true } },
        qualified: { select: { qualifiedAt: true } },
        metaLeadLinks: { where: sharedFrom(liveSince), select: { metaLeadId: true, capturedAt: true } },
        activities: {
          where: { type: { in: types }, occurredAt: { gte: since } },
          orderBy: { occurredAt: "asc" },
          select: { type: true, actorId: true, occurredAt: true, metadata: true },
        },
      },
    });
    for (const l of leads) {
      const of = (type: string) => l.activities.filter((a) => a.type === type);
      const steps = reachedSteps(
        {
          stageCode: l.status.code,
          qualityRating: l.qualityRating,
          qualifiedAt: l.qualified?.qualifiedAt ?? null,
          statusChanges: of("SUB_STATUS_CHANGED").map((a) => {
            const code = text(metaOf(a.metadata).toCode) || null;
            return { at: a.occurredAt, actorId: a.actorId, code, order: code ? (order.get(code) ?? null) : null };
          }),
          stageChanges: of("STATUS_CHANGED").map((a) => ({ at: a.occurredAt, to: text(metaOf(a.metadata).to) })),
          ratings: of("QUALITY_RATED").map((a) => ({ at: a.occurredAt, to: text(metaOf(a.metadata).to) })),
          enrolledAt: of("ENROLLED")[0]?.occurredAt ?? null,
        },
        pipelineNames,
        now,
      );
      for (const s of steps) {
        const entry = s.at >= since ? entryFor(l.metaLeadLinks, s.at) : null;
        if (entry) push(entry.metaLeadId, s.milestone, s.at);
      }
    }
  }
  return rows.length ? (await prisma.metaCapiEvent.createMany({ data: rows, skipDuplicates: true })).count : 0;
}

/** People who asked us not to share, or to stop messaging them. */
const NOT_SHARED = { OR: [{ metaShareOptOut: true }, { whatsappOptedOutAt: { not: null } }] };

export type SweepOutcome = CapiRun | { skipped: string };

export async function runCapiSweep(now: Date): Promise<SweepOutcome> {
  // A preview or a laptop can hold a copy of the live database.
  if (process.env.VERCEL_ENV !== "production") return { skipped: "not production" };
  const config = await readConfig();
  if (!config.enabled || !config.datasetId || !config.liveSince) return { skipped: "off" };

  const started = Date.now();
  const run: CapiRun = { at: now.toISOString(), queued: 0, sent: 0, failed: 0, expired: 0, withheld: 0, error: null };
  run.queued = await queueNew(new Date(config.liveSince), now);
  run.withheld = (await prisma.metaCapiEvent.updateMany({ where: { status: "pending", link: { lead: NOT_SHARED } }, data: { status: "withheld" } })).count;
  run.expired = (
    await prisma.metaCapiEvent.updateMany({
      where: { status: "pending", occurredAt: { lt: new Date(now.getTime() - MAX_AGE_MS) } },
      data: { status: "expired" },
    })
  ).count;

  const token = await readToken();
  if (!token) run.error = "The saved Meta token can't be opened. Save it again.";
  while (!run.error && Date.now() - started < BUDGET_MS) {
    // Asked again every time: Pause has to work while a run is going.
    if (!(await readConfig()).enabled) break;
    const events = await prisma.metaCapiEvent.findMany({
      where: { status: "pending", link: { lead: { NOT: NOT_SHARED } } },
      orderBy: { occurredAt: "asc" },
      take: BATCH,
      select: { id: true, metaLeadId: true, milestone: true, occurredAt: true },
    });
    if (events.length === 0) break;
    const r = await post(config.datasetId, token!, events);
    if (r.ok) {
      run.sent += await markSent(events.map((e) => e.id));
    } else if (r.kind !== "refused") {
      run.error = r.message;
    } else {
      // One bad event can sink the whole request, so find it one by one.
      const refused: { id: string; message: string }[] = [];
      let accepted = 0;
      for (const e of events) {
        if (Date.now() - started >= BUDGET_MS) break;
        const one = await post(config.datasetId, token!, [e]);
        if (one.ok) accepted += await markSent([e.id]);
        else if (one.kind === "refused") refused.push({ id: e.id, message: one.message });
        else {
          run.error = one.message;
          break;
        }
      }
      run.sent += accepted;
      if (accepted === 0 && refused.length >= 5) {
        // Not one got through: the setup is wrong, not the events. Keep them for the next run.
        run.error ??= refused[0].message;
      } else {
        for (const x of refused) await prisma.metaCapiEvent.update({ where: { id: x.id }, data: { status: "failed", error: x.message } });
        run.failed += refused.length;
      }
    }
  }

  const before = parseJson<CapiRun>(await getSetting(META_CAPI_RUN_KEY));
  await setSetting(META_CAPI_RUN_KEY, JSON.stringify(run));
  if (run.error) logger.error("meta_capi_send_failed", { message: run.error });
  if (run.error && before?.error) await alertAdmins(run.error, now);
  return run;
}

async function markSent(ids: string[]): Promise<number> {
  return (await prisma.metaCapiEvent.updateMany({ where: { id: { in: ids } }, data: { status: "sent", sentAt: new Date(), error: null } })).count;
}

/** After two failed runs in a row, and at most once a day. */
async function alertAdmins(message: string, now: Date): Promise<void> {
  try {
    const recent = await prisma.crmNotification.findFirst({
      where: { kind: "meta_capi_alert", createdAt: { gte: new Date(now.getTime() - 86_400_000) } },
      select: { id: true },
    });
    if (recent) return;
    const users = await prisma.user.findMany({ where: { isActive: true }, select: { id: true, role: true, roleRef: { select: { isAdmin: true } } } });
    await prisma.crmNotification.createMany({
      data: users
        .filter((u) => (u.roleRef ? u.roleRef.isAdmin : u.role === "admin"))
        .map((u) => ({ userId: u.id, kind: "meta_capi_alert", title: "Lead steps are not reaching Meta", body: message.slice(0, 1000), linkUrl: "/crm/settings" })),
    });
  } catch (e) {
    logger.error("meta_capi_alert_failed", { message: e instanceof Error ? e.message : String(e) });
  }
}

/**
 * Check the connection with a TEST lead made in Meta's Lead Ads Testing Tool.
 * Meta keeps test events, so a real candidate's id is refused.
 */
export async function sendTest(metaLeadId: string, testCode: string, now: Date): Promise<{ ok: true } | { ok: false; message: string }> {
  const [config, token] = await Promise.all([readConfig(), readToken()]);
  if (!config.datasetId || !token) return { ok: false, message: "Save the dataset ID and token first." };
  if (await prisma.metaLeadLink.findUnique({ where: { metaLeadId }, select: { metaLeadId: true } }))
    return { ok: false, message: "That ID belongs to a lead in DesGro. Use a test lead from Meta's Lead Ads Testing Tool." };
  const r = await post(config.datasetId, token, [{ id: `dg:test:${now.getTime()}`, metaLeadId, milestone: "lead", occurredAt: now }], testCode);
  return r.ok ? { ok: true } : { ok: false, message: r.message };
}

export type CapiReport = {
  config: CapiConfig;
  hasToken: boolean;
  run: CapiRun | null;
  steps: { milestone: Milestone; sent: number; pending: number; failed: number; expired: number; withheld: number }[];
  lastFailure: string | null;
};

export async function getCapiReport(): Promise<CapiReport> {
  const [config, token, run, groups, failure] = await Promise.all([
    readConfig(),
    hasToken(),
    getSetting(META_CAPI_RUN_KEY),
    prisma.metaCapiEvent.groupBy({ by: ["milestone", "status"], _count: { _all: true } }),
    prisma.metaCapiEvent.findFirst({ where: { status: "failed" }, orderBy: { createdAt: "desc" }, select: { error: true } }),
  ]);
  const count = (m: string, s: string) => groups.find((g) => g.milestone === m && g.status === s)?._count._all ?? 0;
  return {
    config,
    hasToken: token,
    run: parseJson<CapiRun>(run),
    steps: MILESTONES.map((m) => ({
      milestone: m,
      sent: count(m, "sent"),
      pending: count(m, "pending"),
      failed: count(m, "failed"),
      expired: count(m, "expired"),
      withheld: count(m, "withheld"),
    })),
    lastFailure: failure?.error ?? null,
  };
}
