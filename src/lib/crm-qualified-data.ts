/**
 * The database side of the Qualified rule (crm-qualified.ts): the hourly job
 * that records it, and the numbers on the settings card. Nothing here sends to
 * Meta; meta-capi-data.ts does, when it is on.
 */
import type { Prisma } from "@prisma/client";
import { CRM_QUALIFIED_RUN_KEY, META_LEAD_ID_PROBLEM_KEY, getSetting, setSetting } from "./app-settings";
import { istDayKey, istDayStart } from "./dates";
import { prisma } from "./prisma";
import {
  COUNSELLED_STATUS_CODE,
  QUALIFIED_WINDOW_MS,
  qualifiedVerdict,
  type MissingDetail,
  type QualifiedFacts,
  type QualifiedVerdict,
} from "./crm-qualified";

const DAY = 86_400_000;
const CHUNK = 500;

type Meta = Record<string, unknown>;
const metaOf = (v: unknown): Meta => (v && typeof v === "object" && !Array.isArray(v) ? (v as Meta) : {});
const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** Only marks saved with the status CODE count: older ones predate the written rule. */
const markWhere = (since: Date): Prisma.LeadActivityWhereInput => ({
  type: "SUB_STATUS_CHANGED",
  occurredAt: { gte: since },
  metadata: { path: ["toCode"], equals: COUNSELLED_STATUS_CODE },
});

/**
 * When `field` was first filled in, or null when the lead arrived with it.
 * Reads the lead page's {field: {from, to}} and the tab rule's {field: id}.
 */
function firstSetAt(acts: { type: string; occurredAt: Date; metadata: unknown }[], field: "serviceId" | "qualificationId"): Date | null {
  for (const a of acts) {
    if (a.type !== "FIELD_UPDATED") continue;
    const v = metaOf(a.metadata)[field];
    if (typeof v === "string" && v) return a.occurredAt;
    const diff = metaOf(v);
    if (text(diff.from)) return null;
    if (text(diff.to)) return a.occurredAt;
  }
  // Set deal and Enroll fill the service in as part of the sale, with no field
  // entry. Nothing shows it was known sooner, so it counts from the sale.
  if (field === "serviceId") return acts.find((a) => a.type === "DEAL_UPDATED" || a.type === "ENROLLED")?.occurredAt ?? null;
  return null;
}

/** Judge a set of leads against the rule. */
async function verdictsFor(leadIds: string[], now: Date): Promise<Map<string, QualifiedVerdict>> {
  const out = new Map<string, QualifiedVerdict>();
  if (leadIds.length === 0) return out;
  const [statuses, pipelineStage] = await Promise.all([
    prisma.crmLeadSubStatus.findMany({ select: { code: true, displayOrder: true } }),
    prisma.crmLeadStatus.findUnique({ where: { code: "pipeline" }, select: { label: true } }),
  ]);
  const order = new Map(statuses.map((s) => [s.code, s.displayOrder]));
  // Stage history holds the label on the lead page and the code from Set deal.
  const pipelineNames = new Set(["pipeline", pipelineStage?.label.toLowerCase() ?? "pipeline"]);

  for (let i = 0; i < leadIds.length; i += CHUNK) {
    const leads = await prisma.lead.findMany({
      where: { id: { in: leadIds.slice(i, i + CHUNK) } },
      select: {
        id: true,
        serviceId: true,
        qualificationId: true,
        qualityRating: true,
        status: { select: { kind: true } },
        tasks: { where: { dueAt: { not: null } }, select: { dueAt: true, createdAt: true, createdById: true } },
        activities: {
          where: { type: { in: ["SUB_STATUS_CHANGED", "FIELD_UPDATED", "STATUS_CHANGED", "DEAL_UPDATED", "ENROLLED"] } },
          orderBy: { occurredAt: "asc" },
          select: { type: true, actorId: true, occurredAt: true, metadata: true },
        },
      },
    });
    for (const l of leads) {
      const won = l.activities.find(
        (a) =>
          a.type === "DEAL_UPDATED" ||
          a.type === "ENROLLED" ||
          (a.type === "STATUS_CHANGED" && pipelineNames.has((text(metaOf(a.metadata).to) ?? "").toLowerCase())),
      );
      const facts: QualifiedFacts = {
        statusChanges: l.activities
          .filter((a) => a.type === "SUB_STATUS_CHANGED")
          .map((a) => {
            const code = text(metaOf(a.metadata).toCode);
            return { at: a.occurredAt, actorId: a.actorId, code, order: code ? (order.get(code) ?? null) : null };
          }),
        hasService: !!l.serviceId,
        hasQualification: !!l.qualificationId,
        serviceSetAt: firstSetAt(l.activities, "serviceId"),
        qualificationSetAt: firstSetAt(l.activities, "qualificationId"),
        tasks: l.tasks.map((t) => ({ dueAt: t.dueAt, createdAt: t.createdAt, byPerson: !!t.createdById })),
        qualityRating: l.qualityRating,
        stageKind: l.status.kind,
        wonAt: won?.occurredAt ?? null,
      };
      out.set(l.id, qualifiedVerdict(facts, now));
    }
  }
  return out;
}

export type QualifiedRun = { startedAt: string; at: string; checked: number; recorded: number };

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * Record every lead that has newly met the rule. Safe to run twice: a lead is
 * recorded once, and the record is never rewritten.
 */
export async function runQualifiedSweep(now: Date): Promise<QualifiedRun> {
  const marks = await prisma.leadActivity.findMany({
    where: { ...markWhere(new Date(now.getTime() - QUALIFIED_WINDOW_MS)), lead: { qualified: null } },
    select: { leadId: true },
  });
  const ids = Array.from(new Set(marks.map((m) => m.leadId)));
  const verdicts = await verdictsFor(ids, now);
  const data = Array.from(verdicts).flatMap(([leadId, v]) =>
    v.state === "qualified" ? [{ leadId, counselledAt: v.counselledAt, qualifiedAt: v.qualifiedAt, markedById: v.markedById }] : [],
  );
  const recorded = data.length ? (await prisma.crmQualifiedLead.createMany({ data, skipDuplicates: true })).count : 0;

  const before = parseJson<QualifiedRun>(await getSetting(CRM_QUALIFIED_RUN_KEY));
  const run: QualifiedRun = { startedAt: before?.startedAt ?? now.toISOString(), at: now.toISOString(), checked: ids.length, recorded };
  await setSetting(CRM_QUALIFIED_RUN_KEY, JSON.stringify(run));
  return run;
}

export type QualifiedReport = {
  run: QualifiedRun | null;
  /** Meta sheet leads of the last 7 days, and how many carry Meta's id. */
  ids: { leads: number; withId: number; lastCapturedAt: string | null; problem: { at: string; rows: number; campaign: string } | null };
  /** Meta leads by the week they arrived (Monday, India time), newest first. */
  weeks: { week: string; leads: number; counselled: number; qualified: number }[];
  /** By the consultant who had the lead first. */
  bdes: { name: string; leads: number; counselled: number; qualified: number }[];
  /** Counselled Meta leads that aren't Qualified, by why. */
  waiting: Record<MissingDetail | "settling" | "poor_or_junk" | "closed" | "already_won", number>;
};

const REPORT_WEEKS = 12;

function weekOf(at: Date): string {
  const key = istDayKey(at);
  const d = new Date(`${key}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

export async function getQualifiedReport(now: Date): Promise<QualifiedReport> {
  const [runRaw, problemRaw, leads7, withId7, lastLink] = await Promise.all([
    getSetting(CRM_QUALIFIED_RUN_KEY),
    getSetting(META_LEAD_ID_PROBLEM_KEY),
    prisma.lead.count({ where: { externalKey: { startsWith: "meta_" }, createdAt: { gte: new Date(now.getTime() - 7 * DAY) } } }),
    prisma.lead.count({
      where: { externalKey: { startsWith: "meta_" }, createdAt: { gte: new Date(now.getTime() - 7 * DAY) }, metaLeadLinks: { some: {} } },
    }),
    prisma.metaLeadLink.findFirst({ orderBy: { capturedAt: "desc" }, select: { capturedAt: true } }),
  ]);
  const run = parseJson<QualifiedRun>(runRaw);
  // Old news once the sheet has been right for a week.
  const problem = parseJson<NonNullable<QualifiedReport["ids"]["problem"]>>(problemRaw);
  const recentProblem = problem && now.getTime() - new Date(problem.at).getTime() < 7 * DAY ? problem : null;
  const report: QualifiedReport = {
    run,
    ids: { leads: leads7, withId: withId7, lastCapturedAt: lastLink?.capturedAt.toISOString() ?? null, problem: recentProblem },
    weeks: [],
    bdes: [],
    waiting: { service: 0, qualification: 0, follow_up: 0, settling: 0, poor_or_junk: 0, closed: 0, already_won: 0 },
  };
  if (!run) return report;

  // Leads from the day recording began: earlier ones were worked before the rule.
  const oldest = new Date(now.getTime() - REPORT_WEEKS * 7 * DAY);
  const began = istDayStart(istDayKey(run.startedAt)) ?? new Date(run.startedAt);
  const since = began > oldest ? began : oldest;
  const leads = await prisma.lead.findMany({
    where: { source: { code: "meta" }, createdAt: { gte: since } },
    select: {
      id: true,
      createdAt: true,
      qualified: { select: { leadId: true } },
      contactAssignments: { orderBy: { assignedAt: "asc" }, take: 1, select: { userId: true, user: { select: { username: true, leadPulseRole: { select: { displayName: true } } } } } },
      activities: { where: markWhere(since), take: 1, select: { id: true } },
    },
  });

  const verdicts = await verdictsFor(leads.filter((l) => l.activities.length > 0 && !l.qualified).map((l) => l.id), now);
  const weeks = new Map<string, QualifiedReport["weeks"][number]>();
  const bdes = new Map<string, QualifiedReport["bdes"][number]>();
  for (const l of leads) {
    const v = verdicts.get(l.id);
    const qualified = l.qualified ? 1 : 0;
    // A mark taken back within the hour isn't a counselling.
    const counselled = l.qualified || (v && v.state !== "not_counselled") ? 1 : 0;
    const wk = weekOf(l.createdAt);
    const w = weeks.get(wk) ?? { week: wk, leads: 0, counselled: 0, qualified: 0 };
    w.leads++;
    w.counselled += counselled;
    w.qualified += qualified;
    weeks.set(wk, w);

    const first = l.contactAssignments[0];
    const key = first?.userId ?? "";
    const b = bdes.get(key) ?? { name: first ? (first.user.leadPulseRole?.displayName ?? first.user.username) : "Not assigned yet", leads: 0, counselled: 0, qualified: 0 };
    b.leads++;
    b.counselled += counselled;
    b.qualified += qualified;
    bdes.set(key, b);

    if (v?.state === "missing") for (const m of v.missing) report.waiting[m]++;
    else if (v?.state === "excluded") report.waiting[v.reason]++;
    // "qualified" here means the next hourly run will record it.
    else if (v?.state === "settling" || v?.state === "qualified") report.waiting.settling++;
  }
  report.weeks = Array.from(weeks.values()).sort((a, b) => b.week.localeCompare(a.week));
  report.bdes = Array.from(bdes.values()).sort((a, b) => b.leads - a.leads);
  return report;
}
