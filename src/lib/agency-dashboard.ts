/**
 * Everything the marketing agency can see. This is the ONLY data the portal
 * reads, and it holds no name, phone, email, consultant, note or amount.
 *
 * It covers the leads that came through the agency's own Meta lead sheet
 * (externalKey `meta_…`), not ones a consultant typed in as "Meta".
 */
import type { Prisma } from "@prisma/client";
import { normalizeQuality, type LeadQualityRating } from "./crm-lead-quality";
import { istDayKeyFrom, istDayStart } from "./dates";
import { prisma } from "./prisma";

export const AGENCY_PERIODS = [
  { value: "7", label: "Last 7 days" },
  { value: "30", label: "Last 30 days" },
  { value: "90", label: "Last 90 days" },
  { value: "365", label: "Last 12 months" },
] as const;
export const AGENCY_PAGE_SIZE = 50;
export const NO_CAMPAIGN = "(no campaign)";

export type AgencyFilters = { days: number; campaign: string | null; stage: string | null; page: number };

type Query = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() || null;

export function agencyFiltersFromQuery(q: Query): AgencyFilters {
  const period = AGENCY_PERIODS.find((p) => p.value === one(q.days));
  return {
    days: Number(period?.value ?? 30),
    campaign: one(q.campaign),
    stage: one(q.stage),
    page: Math.min(10_000, Math.max(1, parseInt(one(q.page) ?? "1", 10) || 1)),
  };
}

export type AgencyCampaignRow = { campaign: string; leads: number; byStage: Record<string, number>; quality: Record<LeadQualityRating, number> };

export type AgencyDashboard = {
  stages: { id: string; label: string; kind: string }[];
  campaigns: AgencyCampaignRow[];
  /** The same figures over every campaign. */
  total: AgencyCampaignRow;
  /** Every campaign in the period, for the filter, whatever is picked. */
  campaignNames: string[];
  leads: { submittedAt: string; campaign: string; stage: string; status: string | null; quality: LeadQualityRating | null; updatedAt: string }[];
  leadCount: number;
  page: number;
  pages: number;
};

const blank = (campaign: string): AgencyCampaignRow => ({ campaign, leads: 0, byStage: {}, quality: { good: 0, average: 0, poor: 0, junk: 0 } });

export async function getAgencyDashboard(f: AgencyFilters, now = new Date()): Promise<AgencyDashboard> {
  // Whole India days, today included.
  const since = istDayStart(istDayKeyFrom(now, -(f.days - 1)));
  const period: Prisma.LeadWhereInput = { externalKey: { startsWith: "meta_" }, createdAt: { gte: since } };
  const scope: Prisma.LeadWhereInput = { ...period, ...(f.campaign ? { campaign: f.campaign === NO_CAMPAIGN ? null : f.campaign } : {}) };
  const listWhere: Prisma.LeadWhereInput = { ...scope, ...(f.stage ? { statusId: f.stage } : {}) };

  const [stageRows, names, byStage, byQuality, leadCount] = await Promise.all([
    prisma.crmLeadStatus.findMany({ orderBy: [{ displayOrder: "asc" }, { label: "asc" }], select: { id: true, label: true, kind: true } }),
    prisma.lead.groupBy({ by: ["campaign"], where: period }),
    prisma.lead.groupBy({ by: ["campaign", "statusId"], where: scope, _count: { _all: true } }),
    prisma.lead.groupBy({ by: ["campaign", "qualityRating"], where: scope, _count: { _all: true } }),
    prisma.lead.count({ where: listWhere }),
  ]);
  const pages = Math.max(1, Math.ceil(leadCount / AGENCY_PAGE_SIZE));
  const page = Math.min(f.page, pages);
  const leads = await prisma.lead.findMany({
    where: listWhere,
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    skip: (page - 1) * AGENCY_PAGE_SIZE,
    take: AGENCY_PAGE_SIZE,
    // Add nothing here that identifies the candidate or the consultant.
    select: {
      createdAt: true,
      campaign: true,
      qualityRating: true,
      lastActivityAt: true,
      status: { select: { label: true } },
      subStatus: { select: { label: true } },
    },
  });

  const rows = new Map<string, AgencyCampaignRow>();
  const total = blank("All campaigns");
  const rowFor = (campaign: string | null) => {
    const name = campaign ?? NO_CAMPAIGN;
    let r = rows.get(name);
    if (!r) rows.set(name, (r = blank(name)));
    return r;
  };
  for (const g of byStage) {
    for (const r of [rowFor(g.campaign), total]) {
      r.leads += g._count._all;
      r.byStage[g.statusId] = (r.byStage[g.statusId] ?? 0) + g._count._all;
    }
  }
  for (const g of byQuality) {
    const q = normalizeQuality(g.qualityRating);
    if (q) for (const r of [rowFor(g.campaign), total]) r.quality[q] += g._count._all;
  }

  return {
    stages: stageRows.filter((s) => total.byStage[s.id] || s.id === f.stage),
    campaigns: Array.from(rows.values()).sort((a, b) => b.leads - a.leads || a.campaign.localeCompare(b.campaign)),
    total,
    campaignNames: names.map((n) => n.campaign ?? NO_CAMPAIGN).sort((a, b) => a.localeCompare(b)),
    leads: leads.map((l) => ({
      submittedAt: l.createdAt.toISOString(),
      campaign: l.campaign ?? NO_CAMPAIGN,
      stage: l.status.label,
      status: l.subStatus?.label ?? null,
      quality: normalizeQuality(l.qualityRating),
      updatedAt: l.lastActivityAt.toISOString(),
    })),
    leadCount,
    page,
    pages,
  };
}
