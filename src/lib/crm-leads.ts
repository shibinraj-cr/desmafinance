import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { ageFromDob, dobRangeForAge } from "./age";
import { isOtherQualification, normalizeTemperature, type LeadTemperature } from "./crm";
import { normalizeQuality, QUALITY_UNRATED_BUCKETS, LEAD_QUALITY_RATINGS, type LeadQualityRating } from "./crm-lead-quality";
import { listParam, oneOf, oneParam } from "./filter-params";
import { parseAgeParam } from "./age";
import { parsePeriod, rangeFor } from "./period";
import { istDayStart, utcMidnightToIst } from "./dates";
import { toPrismaDate } from "./lead-pulse-dates";

// Kept as a literal rather than importing REMARKETING_STATUS_CODE from
// crm-reinquiry: this module is type-imported by client components, and
// crm-reinquiry pulls in the mailer (nodemailer), which breaks the client
// bundle. Must stay in sync with crm-reinquiry.REMARKETING_STATUS_CODE.
const REMARKETING_STATUS_CODE = "re_marketing";

// Shared include + serialiser so the list API, detail page and import flow all
// emit the same plain (serialisable) row shape to client components.
export const leadRowInclude = Prisma.validator<Prisma.LeadInclude>()({
  source: { select: { id: true, label: true } },
  service: { select: { id: true, name: true, isStudyAbroad: true } },
  qualification: { select: { id: true, label: true } },
  status: { select: { id: true, code: true, label: true, kind: true, color: true } },
  // The cross-stage STATUS (see crm.ts). Separate axis from `status` above,
  // which is the pipeline STAGE.
  subStatus: { select: { id: true, code: true, label: true, group: true, color: true } },
  assignedTo: {
    select: { id: true, username: true, leadPulseRole: { select: { displayName: true, phone: true } } },
  },
  party: { select: { id: true, name: true } },
  pipeline: { select: { status: true } },
  qualityReason: { select: { id: true, label: true } },
  qualityRatedBy: { select: { username: true, leadPulseRole: { select: { displayName: true } } } },
});

export type LeadWithRels = Prisma.LeadGetPayload<{ include: typeof leadRowInclude }>;

export type LeadRow = {
  id: string;
  createdAt: string;
  lastActivityAt: string;
  candidateName: string;
  email: string | null;
  phone: string | null;
  phoneE164: string | null;
  altPhone: string | null;
  altPhoneE164: string | null;
  source: { id: string; label: string } | null;
  service: { id: string; name: string } | null;
  qualification: { id: string; label: string } | null;
  /**
   * Free-text detail, set only while `qualification` is the "Others" catch-all.
   * Render via `qualificationText(lead.qualification?.label, lead.qualificationOther)`
   * rather than the bare label, so "Others" never reads as an answer in itself.
   */
  qualificationOther: string | null;
  status: { id: string; code: string; label: string; kind: string; color: string | null };
  /** The cross-stage status ("Call connected", "Waiting for English test"), or null. */
  subStatus: { id: string; code: string; label: string; group: string; color: string | null } | null;
  /** When the lead entered `subStatus`. Null on leads the backfill placed. */
  subStatusSince: string | null;
  assignedTo: { id: string; name: string; phone: string | null } | null;
  assignedAt: string | null;
  party: { id: string; name: string } | null;
  campaign: string | null;
  /** Hot / Warm / Cold rating (`'hot' | 'warm' | 'cold'`), or null if unrated. */
  temperature: LeadTemperature | null;
  /** The candidate asked us not to share their progress with Meta. */
  metaShareOptOut: boolean;
  /** The consultant's verdict on the enquiry — see crm-lead-quality.ts. */
  quality: {
    rating: LeadQualityRating | null;
    /** Why it was Poor / Junk. */
    reason: { id: string; label: string } | null;
    note: string | null;
    ratedAt: string | null;
    ratedBy: string | null;
    /** When rating becomes mandatory; null = never (pre-rule and re-enrollment leads). */
    dueAt: string | null;
  };
  /** Official date of birth as `YYYY-MM-DD` (date-only), or null. */
  dob: string | null;
  /** Age in whole years, derived from `dob` at serialize time (always current). */
  age: number | null;
  /** Nursing experience in years (0 = fresher), or null when unknown. */
  experienceYears: number | null;
  /** Experience as the candidate put it, e.g. "2 yrs ICU, Aster Medcity". */
  experienceText: string | null;
  country: string | null;
  studyDestination: string | null;
  expectedValue: number | null;
  expectedCloseDate: string | null;
  pipelineStatus: string | null; // 'open' | 'closed_won' | 'lost' (from the linked pipeline)
  dedupeKey: string | null;
  importBatchId: string | null;
  extra: Record<string, string> | null;
};

export function serializeLead(l: LeadWithRels): LeadRow {
  return {
    id: l.id,
    createdAt: l.createdAt.toISOString(),
    lastActivityAt: l.lastActivityAt.toISOString(),
    candidateName: l.candidateName,
    email: l.email,
    phone: l.phone,
    phoneE164: l.phoneE164,
    altPhone: l.altPhone,
    altPhoneE164: l.altPhoneE164,
    source: l.source ? { id: l.source.id, label: l.source.label } : null,
    service: l.service ? { id: l.service.id, name: l.service.name } : null,
    qualification: l.qualification ? { id: l.qualification.id, label: l.qualification.label } : null,
    qualificationOther: l.qualificationOther,
    status: {
      id: l.status.id,
      code: l.status.code,
      label: l.status.label,
      kind: l.status.kind,
      color: l.status.color,
    },
    assignedTo: l.assignedTo
      ? {
          id: l.assignedTo.id,
          name: l.assignedTo.leadPulseRole?.displayName ?? l.assignedTo.username,
          phone: l.assignedTo.leadPulseRole?.phone ?? null,
        }
      : null,
    subStatus: l.subStatus
      ? {
          id: l.subStatus.id,
          code: l.subStatus.code,
          label: l.subStatus.label,
          group: l.subStatus.group,
          color: l.subStatus.color,
        }
      : null,
    subStatusSince: l.subStatusSince ? l.subStatusSince.toISOString() : null,
    assignedAt: l.assignedAt ? l.assignedAt.toISOString() : null,
    party: l.party ? { id: l.party.id, name: l.party.name } : null,
    campaign: l.campaign,
    temperature: normalizeTemperature(l.temperature),
    metaShareOptOut: l.metaShareOptOut,
    quality: {
      rating: normalizeQuality(l.qualityRating),
      reason: l.qualityReason ? { id: l.qualityReason.id, label: l.qualityReason.label } : null,
      note: l.qualityNote,
      ratedAt: l.qualityRatedAt ? l.qualityRatedAt.toISOString() : null,
      ratedBy: l.qualityRatedBy ? (l.qualityRatedBy.leadPulseRole?.displayName ?? l.qualityRatedBy.username) : null,
      dueAt: l.qualityDueAt ? l.qualityDueAt.toISOString() : null,
    },
    // Date-only ISO (drop the time) + age derived relative to now.
    dob: l.dob ? l.dob.toISOString().slice(0, 10) : null,
    age: ageFromDob(l.dob, new Date()),
    experienceYears: l.experienceYears != null ? Number(l.experienceYears) : null,
    experienceText: l.experienceText ?? null,
    country: l.country,
    studyDestination: l.studyDestination,
    expectedValue: l.expectedValue ? Number(l.expectedValue) : null,
    expectedCloseDate: l.expectedCloseDate ? l.expectedCloseDate.toISOString() : null,
    pipelineStatus: l.pipeline?.status ?? null,
    dedupeKey: l.dedupeKey,
    importBatchId: l.importBatchId,
    extra: (l.extra as Record<string, string> | null) ?? null,
  };
}

/**
 * Decide what `qualificationOther` should be for a lead that is about to end up
 * on `qualificationId`, given whatever free text the caller sent.
 *
 * Both write paths (create and edit) go through this so the invariant holds in
 * one place: the detail survives ONLY while the qualification is the "Others"
 * catch-all. Move the lead to BSN and the stale "MBA" is dropped rather than
 * left behind to contradict the master on the next export.
 */
export async function resolveQualificationOther(
  qualificationId: string | null | undefined,
  raw: string | null | undefined,
): Promise<string | null> {
  const detail = (raw ?? "").trim();
  if (!qualificationId || !detail) return null;
  const qual = await prisma.crmQualification.findUnique({
    where: { id: qualificationId },
    select: { label: true },
  });
  return isOtherQualification(qual?.label) ? detail : null;
}

/**
 * Every categorical filter takes one value or many: pass a bare string for a
 * single pick (a drill-down link, a saved bookmark) or an array for a
 * multi-select, and the builder emits `=` or `IN (...)` accordingly.
 */
export type MultiFilterValue = string | string[] | undefined;

export type LeadFilterParams = {
  status?: MultiFilterValue;
  source?: MultiFilterValue;
  service?: MultiFilterValue;
  /** Qualification master ids; {@link NO_QUALIFICATION} matches leads with none set. */
  qualification?: MultiFilterValue;
  /**
   * Consultant filter. UserIds restrict to those BDEs; `"unassigned"` matches
   * leads with no consultant (and combines with userIds as an OR); `"all"` (or
   * undefined) applies no assignee filter. Resolve the raw query value through
   * {@link resolveAssigneeFilter} first so the BDE "my leads" default is
   * applied consistently.
   */
  assignee?: MultiFilterValue;
  campaign?: MultiFilterValue;
  /** Lead temperature codes (`'hot' | 'warm' | 'cold'`). Invalid values are ignored. */
  temperature?: MultiFilterValue;
  /**
   * Cross-stage STATUS ids. Deliberately independent of `status` (the STAGE)
   * above — filtering "Waiting for English test" is meant to reach into every
   * stage at once, which is the entire point of the field.
   */
  substatus?: MultiFilterValue;
  /**
   * Lead quality — any of the four ratings plus the unrated piles
   * (`overdue` | `pending` | `exempt`, see QUALITY_UNRATED_BUCKETS). Several
   * picks union, so "Junk + overdue" is one list of both.
   */
  quality?: MultiFilterValue;
  /** Qualified in the last N days, or ever ("any"). Admin and Marketing Admin only. */
  qualified?: string;
  country?: MultiFilterValue;
  studyDestination?: MultiFilterValue;
  /**
   * Open-task presence — see {@link LEAD_TASK_FILTERS}. `"none"` is the chase
   * list ("nothing scheduled to move this lead forward"), `"open"` its
   * complement. Picking both is the same as picking neither.
   */
  task?: MultiFilterValue;
  /**
   * How long the lead has gone without an update — one or more of the
   * {@link LEAD_IDLE_BUCKETS} codes. Several picks union as an OR, so
   * "21–30" + "over 40" is one list of both piles.
   */
  idle?: MultiFilterValue;
  /** Inclusive minimum age in years (translated to a `dob` upper bound). */
  ageMin?: number;
  /** Inclusive maximum age in years (translated to a `dob` lower bound). */
  ageMax?: number;
  q?: string;
  /** Resolved half-open createdAt range (e.g. from `rangeFor(parsePeriod(...))`). `to` is exclusive. */
  from?: Date;
  to?: Date;
  /** Half-open assignedAt range — "leads assigned on/within these dates". `assignedTo` is exclusive. */
  assignedFrom?: Date;
  assignedTo?: Date;
  /**
   * Half-open enrollment-date range — "leads enrolled on/within these dates".
   * Matched on the deal's `closedDate` (a pure `@db.Date`, so UTC-midnight
   * bounds from {@link enrolledDateRange}), the same field Lead Pulse and the
   * BDE Enrollment page count enrollments by. `enrolledTo` is exclusive.
   */
  enrolledFrom?: Date;
  enrolledTo?: Date;
  /** Injected "now" so the age→dob translation is stable within a request/test. */
  now?: Date;
};

/**
 * Half-open `[start, nextDay)` range for the IST calendar day `YYYY-MM-DD`,
 * used by the "assigned on <date>" filter. Returns null if unparseable.
 * IST, not server-local: the server runs in UTC, while the leads list renders
 * assigned/created timestamps in the viewer's (Indian) clock.
 */
export function assignedDayRange(day: string | undefined): { from: Date; to: Date } | null {
  const from = istDayStart(day);
  if (!from) return null;
  return { from, to: istDayStart(day, 1)! };
}

/**
 * Half-open `[from, to)` range on the deal's enrollment date (`closedDate`, a
 * pure `@db.Date`) from the two calendar days the Leads "Enrolled" filter
 * offers. Either side may be blank. Bounds are UTC midnight on purpose: a
 * `@db.Date` value is stored as UTC midnight, so no IST shift applies here
 * (unlike the created/assigned filters, which bound real timestamps). An
 * inverted range is a half-typed state and is ignored.
 */
export function enrolledDateRange(
  from: string | undefined,
  to: string | undefined,
): { from?: Date; to?: Date } {
  const day = (v: string | undefined, offsetDays = 0): Date | undefined => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((v ?? "").trim());
    if (!m) return undefined;
    const d = toPrismaDate(`${m[1]}-${m[2]}-${m[3]}`);
    if (Number.isNaN(d.getTime())) return undefined;
    d.setUTCDate(d.getUTCDate() + offsetDays);
    return d;
  };
  const start = day(from);
  const end = day(to, 1);
  if (start && end && start >= end) return {};
  return { from: start, to: end };
}

/**
 * Local midnight for the calendar day `YYYY-MM-DD`, optionally `offsetDays`
 * later. `undefined` when the string is absent or unparseable. The day-offset
 * goes through the Date constructor rather than adding 24h of milliseconds, so
 * it stays correct across month ends (and any DST boundary).
 */
function localDay(day: string | undefined, offsetDays = 0): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((day ?? "").trim());
  if (!m) return undefined;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + offsetDays);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/**
 * Half-open `[from, to)` due-date range from the two calendar days the tasks
 * board's "Due" filter offers. Either end may be left blank — each side applies
 * on its own, so "from 01 Jul" (everything due since July) and "until 31 Jul"
 * (everything due up to month end) are both valid narrowings.
 *
 * `to` is the last day the user wants *included*, so it resolves to the
 * following midnight. Boundaries are server-local midnight, matching the
 * overdue/today/this-week buckets this range intersects with. An inverted range
 * (from after to) is a half-typed state, not a request for zero rows, so it is
 * ignored until it makes sense.
 */
export function dueDateRange(
  from: string | undefined,
  to: string | undefined,
): { from?: Date; to?: Date } {
  const start = localDay(from);
  const end = localDay(to, 1);
  if (start && end && start >= end) return {};
  return { from: start, to: end };
}

/**
 * The two ways to cut the leads list by what is scheduled on a lead.
 *
 * `"none"` is the one that earns the filter: paired with the consultant
 * multi-select it answers "which of Priya's leads have nothing planned to move
 * them forward" — the same question the Team Activity page's no-next-step
 * bucket asks per BDE, asked here as a working list instead of a count. An
 * "active" task is an OPEN one (`CrmTask.status = 'open'`); a completed task is
 * history, not a next step, and a task's due date is deliberately not part of
 * this — an overdue task is still a plan, just a late one.
 */
export const LEAD_TASK_FILTERS = [
  { value: "none", label: "No open task" },
  { value: "open", label: "Has an open task" },
] as const;

/**
 * "No updates for N days" buckets, measured against `lastActivityAt` — the same
 * clock the Team Activity page ages a lead by, bumped by every meaningful
 * activity and deliberately NOT by passive ones (see crm-activity.ts), so an
 * idle lead is one nobody has actually worked.
 *
 * Contiguous and non-overlapping, so every lead falls in exactly one and the
 * five together partition the list: a lead touched today sits below the first
 * bucket and matches none of them. `maxDays: null` is the open-ended top.
 *
 * Ages are rolling elapsed time, not calendar days — 10 days means 240 hours,
 * matching `ageInDays` in crm-team rather than the local-midnight boundaries
 * the created/assigned date filters use (those bound a *date*; this bounds an
 * *age*).
 */
export const LEAD_IDLE_BUCKETS = [
  { value: "1_10", label: "No update 1–10 days", minDays: 1, maxDays: 10 },
  { value: "11_20", label: "No update 11–20 days", minDays: 11, maxDays: 20 },
  { value: "21_30", label: "No update 21–30 days", minDays: 21, maxDays: 30 },
  { value: "31_40", label: "No update 31–40 days", minDays: 31, maxDays: 40 },
  { value: "40_plus", label: "No update over 40 days", minDays: 41, maxDays: null },
] as const satisfies ReadonlyArray<{ value: string; label: string; minDays: number; maxDays: number | null }>;

const DAY_MS = 86_400_000;

/**
 * Codes the Centralised (Re-)marketing stage may carry, plus the label shape
 * that identifies one an admin created by hand — the *same* test the
 * `crm_status_parked` migration used to find (or create) the stage, so code and
 * migration can never disagree about which stage this is. Renaming a stage in
 * /crm/settings is allowed, so the label test is a fallback, never the primary.
 */
const CENTRALISED_STATUS_CODES: ReadonlySet<string> = new Set([
  "centralised_marketing",
  "centralized_marketing",
  "central_marketing",
]);

/**
 * Is this stage the central pool? A lead that lands there is nurtured centrally
 * by marketing rather than worked by a consultant, which is why entering it
 * releases the lead's owner (see `releaseLeads` and the two stage-change paths).
 */
export function isCentralisedStatus(status: { code: string; label?: string | null }): boolean {
  if (CENTRALISED_STATUS_CODES.has(status.code)) return true;
  return /central.*market/.test((status.label ?? "").toLowerCase());
}

/**
 * Apply the consultant filter. Unlike the other multi-selects this one mixes
 * real userIds with two sentinels, so it can't collapse to a plain `IN`:
 *
 *  - `"all"` anywhere in the selection is the BDE "All leads" opt-out and wins
 *    outright — no assignee filter at all.
 *  - `"unassigned"` matches `assignedToId IS NULL`, which combines with picked
 *    userIds as an OR ("Unassigned + Priya" = both piles).
 *
 * The OR joins the shared `and` list rather than `where.OR`, which the
 * free-text `q` search already owns — the two must intersect, not union.
 */
function assignedToFilter(
  where: Prisma.LeadWhereInput,
  and: Prisma.LeadWhereInput[],
  raw: MultiFilterValue,
): void {
  const values = listParam(raw);
  if (values.length === 0 || values.includes("all")) return;
  const unassigned = values.includes("unassigned");
  const userIds = values.filter((v) => v !== "unassigned");
  if (unassigned && userIds.length > 0) {
    and.push({ OR: [{ assignedToId: null }, { assignedToId: oneOf(userIds) }] });
    return;
  }
  where.assignedToId = unassigned ? null : oneOf(userIds);
}

/** Source-filter sentinel for leads with no source mapped (`sourceId IS NULL`). */
export const NO_SOURCE = "none";

/** Qualification-filter sentinel for leads with no qualification set (`qualificationId IS NULL`). */
export const NO_QUALIFICATION = "none";

/**
 * Apply a filter on a nullable master-id column (source, qualification).
 * Picked ids collapse to `=` / `IN`; the `blank` sentinel matches leads with
 * the column unset, and alongside picked ids it ORs that pile in ("Blank +
 * Meta" = both). Like the consultant filter, the OR joins the shared `and`
 * list because `where.OR` belongs to the `q` search.
 */
function blankableIdFilter(
  where: Prisma.LeadWhereInput,
  and: Prisma.LeadWhereInput[],
  field: "sourceId" | "qualificationId",
  blankValue: string,
  raw: MultiFilterValue,
): void {
  const values = listParam(raw);
  if (values.length === 0) return;
  const blank = values.includes(blankValue);
  const ids = values.filter((v) => v !== blankValue);
  if (blank && ids.length > 0) {
    and.push({ OR: [{ [field]: null }, { [field]: oneOf(ids) }] });
    return;
  }
  where[field] = blank ? null : oneOf(ids);
}

/**
 * Open-task predicate for the `task` filter, or null when nothing (or both
 * options, which is the same thing) is picked.
 */
function openTaskFilter(raw: MultiFilterValue): Prisma.LeadWhereInput | null {
  const values = listParam(raw).filter((v) => v === "none" || v === "open");
  if (values.length !== 1) return null;
  return values[0] === "none"
    ? { tasks: { none: { status: "open" } } }
    : { tasks: { some: { status: "open" } } };
}

/**
 * One clause per picked quality bucket, to be OR-ed. The unrated piles mirror
 * `qualityBucket()` in crm-lead-quality.ts exactly: a lead with no rating is
 * "exempt" when it was never due (no due date, no owner, or a duplicate),
 * otherwise overdue or pending by its due date.
 */
function qualityClauses(raw: MultiFilterValue, now: Date): Prisma.LeadWhereInput[] {
  const out: Prisma.LeadWhereInput[] = [];
  const tracked: Prisma.LeadWhereInput = {
    qualityRating: null,
    assignedToId: { not: null },
    status: { code: { not: "duplicate" } },
  };
  for (const value of listParam(raw)) {
    const rating = normalizeQuality(value);
    if (rating) out.push({ qualityRating: rating });
    else if (value === "overdue") out.push({ ...tracked, qualityDueAt: { lte: now } });
    else if (value === "pending") out.push({ ...tracked, qualityDueAt: { gt: now } });
    else if (value === "exempt")
      out.push({
        qualityRating: null,
        OR: [{ qualityDueAt: null }, { assignedToId: null }, { status: { code: "duplicate" } }],
      });
  }
  return out;
}

/** Every value the quality filter understands, in picker order. */
export const LEAD_QUALITY_FILTER_VALUES: readonly string[] = [
  ...LEAD_QUALITY_RATINGS,
  ...QUALITY_UNRATED_BUCKETS.map((b) => b.value),
];

/**
 * Turn the picked {@link LEAD_IDLE_BUCKETS} into one `lastActivityAt` clause per
 * bucket, to be OR-ed together. A bucket of [min, max] days of age is the
 * half-open window `(now - (max+1)d, now - min d]` — upper bound inclusive so a
 * lead exactly `min` days idle counts as `min`, lower bound exclusive so it
 * belongs to the next bucket up and to no other.
 */
function idleClauses(raw: MultiFilterValue, now: Date): Prisma.LeadWhereInput[] {
  const out: Prisma.LeadWhereInput[] = [];
  for (const value of listParam(raw)) {
    const bucket = LEAD_IDLE_BUCKETS.find((b) => b.value === value);
    if (!bucket) continue; // stray/legacy query value — ignored, never matches everything
    const lastActivityAt: Prisma.DateTimeFilter = {
      lte: new Date(now.getTime() - bucket.minDays * DAY_MS),
    };
    if (bucket.maxDays !== null) {
      lastActivityAt.gt = new Date(now.getTime() - (bucket.maxDays + 1) * DAY_MS);
    }
    out.push({ lastActivityAt });
  }
  return out;
}

/**
 * The free-text lead search — name, email or phone in one box — as OR clauses.
 * Shared by the Leads list and anywhere else a lead is picked by search (e.g.
 * linking a Partner Commissions enrollment), so both find the same leads.
 */
export function leadSearchClauses(q: string): Prisma.LeadWhereInput[] {
  // An "@" makes this unambiguously an email search — match the email only.
  // Otherwise the query's stray digits leak into the phone match below: e.g.
  // "srisubha1703@gmail.com" reduces to "1703", which is a substring of every
  // number stored as "91703…" (9[1703]…), so the email search would pull in
  // every candidate whose number starts with 703.
  if (q.includes("@")) return [{ email: { contains: q, mode: "insensitive" } }];
  const or: Prisma.LeadWhereInput[] = [
    { candidateName: { contains: q, mode: "insensitive" } },
    { email: { contains: q, mode: "insensitive" } },
    { phone: { contains: q } },
    { phoneE164: { contains: q } },
    { altPhone: { contains: q } },
    { altPhoneE164: { contains: q } },
  ];
  // Format-agnostic phone search: match the bare digits against the
  // normalized phoneE164 (and raw phone), so "+91 78142 95082" also finds a
  // lead stored as "917814295082" / "7814295082" and vice-versa. Only run it
  // when the query is *predominantly* digits (an actual phone), so a name or
  // partial email that merely contains a few digits doesn't match unrelated
  // numbers by substring.
  const digits = q.replace(/\D/g, "");
  const compact = q.replace(/\s/g, "");
  const isPhoneish = digits.length >= 4 && digits.length / compact.length >= 0.6;
  if (isPhoneish) {
    or.push({ phoneE164: { contains: digits } });
    or.push({ phone: { contains: digits } });
    or.push({ altPhoneE164: { contains: digits } });
    or.push({ altPhone: { contains: digits } });
  }
  return or;
}

/** Build the Prisma `where` for the leads list. Shared by the list page and the GET API so they never drift. */
export function buildLeadWhere(p: LeadFilterParams): Prisma.LeadWhereInput {
  const where: Prisma.LeadWhereInput = {};
  // Predicates that can't collapse to a column `=`/`IN` land here so they
  // intersect with the free-text search rather than joining its OR.
  const and: Prisma.LeadWhereInput[] = [];
  const now = p.now ?? new Date();
  // Each of these is `=` for one pick, `IN (...)` for several, absent for none.
  const statusId = oneOf(listParam(p.status));
  if (statusId !== undefined) where.statusId = statusId;
  blankableIdFilter(where, and, "sourceId", NO_SOURCE, p.source);
  const serviceId = oneOf(listParam(p.service));
  if (serviceId !== undefined) where.serviceId = serviceId;
  blankableIdFilter(where, and, "qualificationId", NO_QUALIFICATION, p.qualification);
  assignedToFilter(where, and, p.assignee);
  const campaign = oneOf(listParam(p.campaign));
  if (campaign !== undefined) where.campaign = campaign;
  // Only apply the temperature filter for recognised codes (guards against a
  // stray/legacy query value silently matching nothing).
  const temperature = oneOf(
    listParam(p.temperature)
      .map(normalizeTemperature)
      .filter((t): t is LeadTemperature => !!t),
  );
  if (temperature !== undefined) where.temperature = temperature;
  const subStatusId = oneOf(listParam(p.substatus));
  if (subStatusId !== undefined) where.subStatusId = subStatusId;
  const country = oneOf(listParam(p.country));
  if (country !== undefined) where.country = country;
  const studyDestination = oneOf(listParam(p.studyDestination));
  if (studyDestination !== undefined) where.studyDestination = studyDestination;
  // Age filter → indexed `dob` range. A candidate with no dob never matches an
  // age filter (dob IS NULL is excluded by a gte/lte bound), which is intended.
  if (p.ageMin !== undefined || p.ageMax !== undefined) {
    const dob = dobRangeForAge(p.ageMin, p.ageMax, now);
    if (dob) where.dob = dob;
  }
  // "Which of this consultant's leads have nothing scheduled" — a relation
  // predicate, so it can't be a column filter.
  const taskClause = openTaskFilter(p.task);
  if (taskClause) and.push(taskClause);
  // Staleness buckets union as an OR: picking two age bands means "either".
  const idle = idleClauses(p.idle, now);
  if (idle.length > 0) and.push({ OR: idle });
  const quality = qualityClauses(p.quality, now);
  if (quality.length > 0) and.push({ OR: quality });
  if (p.qualified === "any") and.push({ qualified: { isNot: null } });
  else if (p.qualified === "7" || p.qualified === "30") {
    and.push({ qualified: { is: { qualifiedAt: { gte: new Date(now.getTime() - Number(p.qualified) * 86_400_000) } } } });
  }
  const q = p.q?.trim();
  if (q) where.OR = leadSearchClauses(q);
  if (p.from || p.to) {
    const createdAt: Prisma.DateTimeFilter = {};
    if (p.from) createdAt.gte = p.from;
    if (p.to) createdAt.lt = p.to;
    where.createdAt = createdAt;
  }
  if (p.assignedFrom || p.assignedTo) {
    const assignedAt: Prisma.DateTimeFilter = {};
    if (p.assignedFrom) assignedAt.gte = p.assignedFrom;
    if (p.assignedTo) assignedAt.lt = p.assignedTo;
    where.assignedAt = assignedAt;
  }
  // Enrolled date lives on the linked deal: only a won deal has one, so this
  // also drops leads that were never enrolled (or were un-enrolled, which
  // flips the deal back to open).
  if (p.enrolledFrom || p.enrolledTo) {
    const closedDate: Prisma.DateTimeNullableFilter = {};
    if (p.enrolledFrom) closedDate.gte = p.enrolledFrom;
    if (p.enrolledTo) closedDate.lt = p.enrolledTo;
    where.pipeline = { is: { status: "closed_won", closedDate } };
  }
  if (and.length > 0) where.AND = and;
  return where;
}

/**
 * Either shape a query string arrives in: `URLSearchParams` in a route handler,
 * or Next's plain `searchParams` object in a server component.
 */
export type LeadQuerySource = URLSearchParams | { [k: string]: string | string[] | undefined };

function readAll(sp: LeadQuerySource, key: string): string[] {
  return listParam(sp instanceof URLSearchParams ? sp.getAll(key) : sp[key]);
}

function readOne(sp: LeadQuerySource, key: string): string | undefined {
  return oneParam(sp instanceof URLSearchParams ? sp.getAll(key) : sp[key]);
}


/**
 * Turn a leads query string into {@link LeadFilterParams}.
 *
 * The list page, the GET list API, the export and the bulk-ids endpoint all
 * parse the identical set of params, so they share this one reader — otherwise
 * "Export Excel" or "select all matching" can quietly disagree with the table
 * the user is looking at.
 */
export function leadFilterParamsFromQuery(
  sp: LeadQuerySource,
  opts: { isBde: boolean; userId: string; canSeeQualified?: boolean },
): LeadFilterParams {
  const range = rangeFor(
    parsePeriod({
      period: readOne(sp, "period"),
      from: readOne(sp, "from"),
      to: readOne(sp, "to"),
    }),
  );
  // `rangeFor` cuts days at UTC midnight (right for the finance pages' stored
  // dates), but createdAt is a real timestamp shown in IST — so a "01 Nov" range
  // would run until 02 Nov 05:29 IST. Re-anchor both ends to IST midnight.
  const createdFrom = range.from && utcMidnightToIst(range.from);
  const createdTo = range.to && utcMidnightToIst(range.to);
  const assigned = assignedDayRange(readOne(sp, "assignedOn"));
  const enrolled = enrolledDateRange(readOne(sp, "enrolledFrom"), readOne(sp, "enrolledTo"));
  return {
    status: readAll(sp, "status"),
    source: readAll(sp, "source"),
    service: readAll(sp, "service"),
    qualification: readAll(sp, "qualification"),
    // BDEs default to their own queue ("my leads") until they pick a consultant
    // or explicitly choose "All leads"; everyone else sees all leads.
    assignee: resolveAssigneeFilter(readAll(sp, "assignee"), opts),
    campaign: readAll(sp, "campaign"),
    temperature: readAll(sp, "temperature"),
    substatus: readAll(sp, "substatus"),
    quality: readAll(sp, "quality"),
    // The label stays off consultants' screens during the trial, typed URLs included.
    qualified: opts.canSeeQualified ? readOne(sp, "qualified") : undefined,
    country: readAll(sp, "country"),
    studyDestination: readAll(sp, "studyDestination"),
    task: readAll(sp, "task"),
    idle: readAll(sp, "idle"),
    ageMin: parseAgeParam(readOne(sp, "ageMin")),
    ageMax: parseAgeParam(readOne(sp, "ageMax")),
    q: readOne(sp, "q"),
    from: createdFrom,
    to: createdTo,
    assignedFrom: assigned?.from,
    assignedTo: assigned?.to,
    enrolledFrom: enrolled.from,
    enrolledTo: enrolled.to,
  };
}

/** Sort key for the leads list — single-valued, unlike every categorical filter. */
export function leadSortFromQuery(sp: LeadQuerySource): string | undefined {
  return readOne(sp, "sort");
}

/**
 * Resolve the effective `assignee` filter from the raw query value, applying the
 * BDE default: a BDE who hasn't picked an assignee sees their own queue, so the
 * leads list lands on "my leads" by default. They can still view everyone by
 * explicitly choosing "All leads" (the `"all"` sentinel) or another consultant.
 * Non-BDEs (admins / CRM managers / supervisors) keep seeing all leads.
 *
 * Shared by the list page, the GET list API, and the export / ids endpoints so
 * the default view never drifts between them.
 */
export function resolveAssigneeFilter(
  raw: MultiFilterValue,
  opts: { isBde: boolean; userId: string },
): string | string[] | undefined {
  const picked = listParam(raw);
  // Explicit choice: userIds, "unassigned", and/or "all". A single pick is
  // returned as a bare string so callers that compare it still work.
  if (picked.length === 1) return picked[0];
  if (picked.length > 1) return picked;
  return opts.isBde ? opts.userId : undefined;
}

export function leadOrderBy(sort?: string): Prisma.LeadOrderByWithRelationInput {
  switch (sort) {
    case "created_asc":
      return { createdAt: "asc" };
    case "activity_desc":
      return { lastActivityAt: "desc" };
    case "assigned_desc":
      // Most-recently-assigned first; never-assigned leads sort last.
      return { assignedAt: { sort: "desc", nulls: "last" } };
    case "name_asc":
      return { candidateName: "asc" };
    default:
      return { createdAt: "desc" };
  }
}

/**
 * Statuses that are set ONLY by an action, never the manual status dropdown or
 * the stage bar: `pipeline` (via "Set deal"), `enrolled` (via "Enroll"), and
 * `duplicate` (via the importer's dedup flagging). Enforced in the lead PATCH
 * API and hidden from the detail UI's status picker.
 */
export const ACTION_ONLY_STATUS_CODES = ["pipeline", "enrolled", "duplicate"] as const;

export function isActionOnlyStatus(code: string | null | undefined): boolean {
  return !!code && (ACTION_ONLY_STATUS_CODES as readonly string[]).includes(code);
}

/**
 * Statuses an Un-enroll (src/lib/crm-unenroll.ts) may NOT move a lead into.
 *
 * Note this is deliberately narrower than {@link ACTION_ONLY_STATUS_CODES}:
 * "Pipeline" IS a valid landing state even though it is action-only, because
 * un-enrolling is precisely the action that puts a lead back there. The deal
 * survives the undo — the LeadPulsePipeline row goes from `closed_won` back to
 * `open` — so a lead that had a deal belongs in Pipeline, not dropped to a
 * generic working status. Only "enrolled" (the state being left) and
 * "duplicate" (set by the importer's dedup flagging, nothing to do with deals)
 * are off-limits.
 */
export const UNENROLL_FORBIDDEN_STATUS_CODES = ["enrolled", "duplicate"] as const;

export function canUnenrollInto(code: string | null | undefined): boolean {
  return !!code && !(UNENROLL_FORBIDDEN_STATUS_CODES as readonly string[]).includes(code);
}

/**
 * Why a lead swept up in a bulk stage change can't be moved — `null` when it
 * can. Data rules only: the caller still has to check that the actor may edit
 * the lead at all. Kept here (not inline in the route) so the bulk path and the
 * single-lead PATCH can't drift apart on what "movable" means.
 */
export type BulkStageSkip = "enrolled" | "unchanged";

export function bulkStageSkipReason(
  lead: { statusId: string; status: { code: string } },
  targetStatusId: string,
): BulkStageSkip | null {
  // Enrolled is owned by the records enrollment created (Party, pipeline row,
  // finance draft, Ops project). Leaving it needs the dedicated Un-enroll
  // action, so no stage picker — single or bulk — ever moves it.
  if (lead.status.code === "enrolled") return "enrolled";
  // Already there: a no-op, not a change. Keeps a broad sweep from writing a
  // timeline entry (and bumping lastActivityAt) for leads nothing happened to.
  if (lead.statusId === targetStatusId) return "unchanged";
  return null;
}

/** The status new leads start in: the explicit default, else the first active by order. */
export async function resolveDefaultStatus() {
  const def = await prisma.crmLeadStatus.findFirst({
    where: { isDefault: true, active: true },
    orderBy: { displayOrder: "asc" },
  });
  if (def) return def;
  return prisma.crmLeadStatus.findFirst({
    where: { active: true },
    orderBy: { displayOrder: "asc" },
  });
}

export type LeadDuplicate = {
  id: string;
  candidateName: string;
  email: string | null;
  phone: string | null;
  createdAt: string;
  source: string | null;
  status: { label: string; color: string | null };
  /** Which identity matched — "email", "phone", or both. */
  matchedOn: string;
};

/**
 * Other leads sharing this one's email or phone identity.
 *
 * Extracted from the lead detail page so the WhatsApp inbox can warn with the
 * same rule. It matters more there: the mirror creates a lead for any unknown
 * number, so a candidate who already exists under a second number, or whose
 * email only surfaces later in the conversation, silently becomes two records.
 * A duplicate found while reading the message is fixable; one found in a report
 * three weeks later is an argument about which row is real.
 */
export async function findLeadDuplicates(lead: {
  id: string;
  emailKey: string | null;
  phoneE164: string | null;
}): Promise<LeadDuplicate[]> {
  const or: Prisma.LeadWhereInput[] = [];
  if (lead.emailKey) or.push({ emailKey: lead.emailKey });
  if (lead.phoneE164) or.push({ phoneE164: lead.phoneE164 });
  if (or.length === 0) return [];

  const rows = await prisma.lead.findMany({
    where: { id: { not: lead.id }, OR: or },
    orderBy: { createdAt: "asc" },
    take: 25,
    select: {
      id: true,
      candidateName: true,
      email: true,
      phone: true,
      emailKey: true,
      phoneE164: true,
      createdAt: true,
      source: { select: { label: true } },
      status: { select: { label: true, color: true } },
    },
  });

  return rows.map((d) => {
    const on: string[] = [];
    if (lead.emailKey && d.emailKey === lead.emailKey) on.push("email");
    if (lead.phoneE164 && d.phoneE164 === lead.phoneE164) on.push("phone");
    return {
      id: d.id,
      candidateName: d.candidateName,
      email: d.email,
      phone: d.phone,
      createdAt: d.createdAt.toISOString(),
      source: d.source?.label ?? null,
      status: { label: d.status.label, color: d.status.color },
      matchedOn: on.join(" + "),
    };
  });
}

export function getDuplicateStatus() {
  return prisma.crmLeadStatus.findUnique({ where: { code: "duplicate" } });
}

/**
 * The status code that marks a freshly-assigned, not-yet-worked lead. A lead
 * leaves this bucket the moment the BDE moves it forward, so "new leads
 * assigned to me" is self-maintaining.
 */
export const NEW_LEAD_STATUS_CODE = "not_yet_started";

/**
 * Count of fresh leads currently assigned to `userId` (status "not_yet_started").
 * Powers the CRM nav badge and the "My new leads" quick filter so a BDE knows
 * when new leads land in their queue. Returns 0 on any error (badge is
 * best-effort, must never break a page render).
 */
export async function countNewLeadsAssignedTo(userId: string): Promise<number> {
  return prisma.lead
    .count({ where: { assignedToId: userId, status: { code: NEW_LEAD_STATUS_CODE } } })
    .catch(() => 0);
}

// ── Notes ───────────────────────────────────────────────────────────────────
export const noteInclude = Prisma.validator<Prisma.LeadNoteInclude>()({
  author: { select: { id: true, username: true, leadPulseRole: { select: { displayName: true } } } },
});
export type NoteWithAuthor = Prisma.LeadNoteGetPayload<{ include: typeof noteInclude }>;

export type NoteRow = {
  id: string;
  body: string;
  authorId: string | null;
  authorName: string;
  editedAt: string | null;
  createdAt: string;
};

export function serializeNote(n: NoteWithAuthor): NoteRow {
  return {
    id: n.id,
    body: n.body,
    authorId: n.authorId,
    authorName: n.author?.leadPulseRole?.displayName ?? n.author?.username ?? "Unknown",
    editedAt: n.editedAt ? n.editedAt.toISOString() : null,
    createdAt: n.createdAt.toISOString(),
  };
}

// ── Activities (Timeline + admin History) ──────────────────────────────────
export const activityInclude = Prisma.validator<Prisma.LeadActivityInclude>()({
  actor: { select: { id: true, username: true, leadPulseRole: { select: { displayName: true } } } },
});
export type ActivityWithActor = Prisma.LeadActivityGetPayload<{ include: typeof activityInclude }>;

export type ActivityRow = {
  id: string;
  type: string;
  summary: string | null;
  /** Task note text lifted out of `metadata`, shown as a sub-block on the Timeline. */
  note: string | null;
  /** A Voxbay call's recording, lifted out of `metadata` like `note`; http(s) only. */
  recordingUrl: string | null;
  actorName: string | null;
  occurredAt: string;
  metadata?: unknown;
};

/** Activity types hidden from the lighter Timeline (passive/admin-only noise). */
export const TIMELINE_HIDDEN_TYPES: ReadonlySet<string> = new Set(["LEAD_OPENED"]);

export function serializeActivity(
  a: ActivityWithActor,
  opts: { includeMetadata: boolean },
): ActivityRow {
  // Task activities stash the task's note in `metadata.note`; lift it out so the
  // Timeline can render it even when the raw metadata is withheld from the client.
  const meta = a.metadata && typeof a.metadata === "object" ? (a.metadata as Record<string, unknown>) : null;
  const note = meta && typeof meta.note === "string" && meta.note.trim() ? meta.note : null;
  // Rendered as a link, so anything but a web URL (a javascript: one) is dropped.
  const recordingUrl =
    meta && typeof meta.recordingUrl === "string" && /^https?:\/\//i.test(meta.recordingUrl) ? meta.recordingUrl : null;
  return {
    id: a.id,
    type: a.type,
    summary: a.summary,
    note,
    recordingUrl,
    actorName: a.actor?.leadPulseRole?.displayName ?? a.actor?.username ?? null,
    occurredAt: a.occurredAt.toISOString(),
    ...(opts.includeMetadata ? { metadata: a.metadata ?? null } : {}),
  };
}

// ── Tasks (per-lead follow-ups) ─────────────────────────────────────────────
export const taskInclude = Prisma.validator<Prisma.CrmTaskInclude>()({
  assignedTo: { select: { id: true, username: true, leadPulseRole: { select: { displayName: true } } } },
  // The armed auto-reminders, so a task row can say whether a candidate-facing
  // message is still waiting behind it — the state nobody would otherwise see
  // until it had already gone out.
  reminders: {
    select: { channel: true, status: true, fireAt: true, sentAt: true, skipReason: true },
    orderBy: { channel: "asc" },
  },
});
export type TaskWithRels = Prisma.CrmTaskGetPayload<{ include: typeof taskInclude }>;

export type TaskRow = {
  id: string;
  subject: string;
  dueAt: string | null;
  priority: string; // 'low' | 'normal' | 'high'
  status: string; // 'open' | 'done'
  note: string | null;
  assignedToId: string | null;
  assignedToName: string | null;
  completedAt: string | null;
  createdAt: string;
  reminders: TaskReminderRow[];
};

/** One armed auto-reminder, as the task row shows it. */
export type TaskReminderRow = {
  channel: string;
  status: string;
  fireAt: string;
  sentAt: string | null;
  skipReason: string | null;
};

export function serializeTask(t: TaskWithRels): TaskRow {
  return {
    id: t.id,
    subject: t.subject,
    dueAt: t.dueAt ? t.dueAt.toISOString() : null,
    priority: t.priority,
    status: t.status,
    note: t.note,
    assignedToId: t.assignedToId,
    assignedToName: t.assignedTo
      ? t.assignedTo.leadPulseRole?.displayName ?? t.assignedTo.username
      : null,
    completedAt: t.completedAt ? t.completedAt.toISOString() : null,
    createdAt: t.createdAt.toISOString(),
    reminders: t.reminders.map((r) => ({
      channel: r.channel,
      status: r.status,
      fireAt: r.fireAt.toISOString(),
      sentAt: r.sentAt ? r.sentAt.toISOString() : null,
      skipReason: r.skipReason,
    })),
  };
}

/**
 * The "active leads always have a next step" rule. Completing a task must be
 * accompanied by a new follow-up when ALL of these hold:
 *   - it is a completion (not a reopen or a plain field edit),
 *   - the lead is still ACTIVE (won/lost leads need no further action),
 *   - the lead's stage is NOT parked, and
 *   - no other open task remains once this one is done.
 *
 * A parked stage (`CrmLeadStatus.parked` — Re-marketing, Centralised Marketing,
 * anything an admin ticks in `/crm/settings`) is exempt because those leads are
 * nurtured centrally on their own cadence — by the automated drip campaign
 * (crm-remarketing) or the marketing desk — so the "never idle" guarantee is met
 * there, not by a BDE's manual task. A BDE can close the last task without
 * booking a follow-up. Both inputs are optional: `parked` is the real flag,
 * `statusCode` keeps the original Re-marketing carve-out for callers that only
 * have the code, and a caller that passes neither keeps the original behaviour.
 *
 * Enforced in the task-complete route; pure so the exact exemptions are testable.
 */
export function requiresNextStepOnComplete(opts: {
  completing: boolean;
  leadKind: string; // 'active' | 'won' | 'lost'
  remainingOpenTasks: number; // open tasks on the lead EXCLUDING the one being completed
  statusCode?: string;
  parked?: boolean;
}): boolean {
  if (opts.parked ?? opts.statusCode === REMARKETING_STATUS_CODE) return false;
  return opts.completing && opts.leadKind === "active" && opts.remainingOpenTasks === 0;
}

/** Open tasks first (by due date, soonest first), then completed. */
export const taskOrderBy: Prisma.CrmTaskOrderByWithRelationInput[] = [
  { status: "desc" }, // 'open' > 'done' alphabetically, so desc lists open first
  { dueAt: "asc" },
  { createdAt: "desc" },
];

// ── Cross-lead task board (the "Tasks" tab) ─────────────────────────────────
// A flat, filterable list of every lead's tasks for all BDEs + admins. Shares
// the per-lead task mutation routes; only the listing lives here.

export const crmTaskListInclude = Prisma.validator<Prisma.CrmTaskInclude>()({
  assignedTo: { select: { id: true, username: true, leadPulseRole: { select: { displayName: true } } } },
  lead: {
    select: {
      id: true,
      candidateName: true,
      phone: true,
      phoneE164: true,
      // Drives the canEdit rule (admin, or the lead's own BDE) — identical to
      // the per-task PATCH route's `canEditLead(access, task.lead, userId)`.
      assignedToId: true,
      status: { select: { code: true, label: true, color: true } },
    },
  },
  // Same reason as taskInclude: the board is where an overdue task is worked, so
  // it is where "a message is queued behind this one" has to be visible.
  reminders: {
    select: { channel: true, status: true, fireAt: true, sentAt: true, skipReason: true },
    orderBy: { channel: "asc" },
  },
});
export type CrmTaskWithRels = Prisma.CrmTaskGetPayload<{ include: typeof crmTaskListInclude }>;

export type CrmTaskListRow = {
  id: string;
  leadId: string;
  subject: string;
  dueAt: string | null;
  priority: string; // 'low' | 'normal' | 'high'
  status: string; // 'open' | 'done'
  note: string | null;
  assignedToId: string | null;
  assignedToName: string | null;
  completedAt: string | null;
  createdAt: string;
  reminders: TaskReminderRow[];
  lead: {
    id: string;
    candidateName: string;
    phone: string | null;
    phoneE164: string | null;
    assignedToId: string | null;
    /** `code` drives the enrolled-lead task-taker's edit rule (see canEditTask). */
    status: { code: string; label: string; color: string | null };
  };
};

export function serializeCrmTaskListRow(t: CrmTaskWithRels): CrmTaskListRow {
  return {
    id: t.id,
    leadId: t.leadId,
    subject: t.subject,
    dueAt: t.dueAt ? t.dueAt.toISOString() : null,
    priority: t.priority,
    status: t.status,
    note: t.note,
    assignedToId: t.assignedToId,
    assignedToName: t.assignedTo
      ? t.assignedTo.leadPulseRole?.displayName ?? t.assignedTo.username
      : null,
    completedAt: t.completedAt ? t.completedAt.toISOString() : null,
    createdAt: t.createdAt.toISOString(),
    reminders: t.reminders.map((r) => ({
      channel: r.channel,
      status: r.status,
      fireAt: r.fireAt.toISOString(),
      sentAt: r.sentAt ? r.sentAt.toISOString() : null,
      skipReason: r.skipReason,
    })),
    lead: {
      id: t.lead.id,
      candidateName: t.lead.candidateName,
      phone: t.lead.phone,
      phoneE164: t.lead.phoneE164,
      assignedToId: t.lead.assignedToId,
      status: { code: t.lead.status.code, label: t.lead.status.label, color: t.lead.status.color },
    },
  };
}

export type CrmTaskFilterParams = {
  status?: MultiFilterValue; // 'open' | 'done' (undefined/both = all)
  assignee?: MultiFilterValue; // userIds | 'unassigned' | 'all'
  priority?: MultiFilterValue; // 'low' | 'normal' | 'high'
  due?: MultiFilterValue; // 'overdue' | 'today' | 'week' | 'no_date'
  /** Half-open `dueAt` range (e.g. from {@link dueDateRange}). `dueTo` is exclusive. */
  dueFrom?: Date;
  dueTo?: Date;
  kind?: MultiFilterValue; // 'reinquiry' — re-inquiry / re-engage follow-ups
  q?: string; // matches task subject OR lead name
  /** Injected "now" so date math is stable within a request. */
  now?: Date;
};

// Re-inquiry follow-up tasks have no dedicated column — they're identified by a
// "re-inquiry" subject, shared by every creator: the live action + oversight
// tasks (`Re-inquiry — …` / `Re-inquiry oversight — …`) and the rescue script's
// `Re-engage — re-inquiry via …`. Same needle the rescue script counts on.
export const REINQUIRY_TASK_SUBJECT_NEEDLE = "re-inquiry";

/** Midnight (local) at the start of `d`. */
function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** Build the Prisma `where` for the cross-lead task list. */
export function buildCrmTaskWhere(p: CrmTaskFilterParams): Prisma.CrmTaskWhereInput {
  const where: Prisma.CrmTaskWhereInput = {};
  const and: Prisma.CrmTaskWhereInput[] = [];

  // Picking both 'open' and 'done' is the same as picking neither: no filter.
  const statuses = listParam(p.status).filter((v) => v === "open" || v === "done");
  if (statuses.length === 1) where.status = statuses[0];

  // "all" is the BDE "All tasks" opt-out (not a narrowing filter), so it applies
  // no assignee restriction — mirrors buildLeadWhere.
  const assignees = listParam(p.assignee);
  if (assignees.length > 0 && !assignees.includes("all")) {
    const unassigned = assignees.includes("unassigned");
    const userIds = assignees.filter((v) => v !== "unassigned");
    if (unassigned && userIds.length > 0) {
      and.push({ OR: [{ assignedToId: null }, { assignedToId: oneOf(userIds) }] });
    } else {
      where.assignedToId = unassigned ? null : oneOf(userIds);
    }
  }

  const priority = oneOf(
    listParam(p.priority).filter((v) => v === "low" || v === "normal" || v === "high"),
  );
  if (priority !== undefined) where.priority = priority;

  if (listParam(p.kind).includes("reinquiry")) {
    where.subject = { contains: REINQUIRY_TASK_SUBJECT_NEEDLE, mode: "insensitive" };
  }

  // Due buckets are date predicates rather than column values, so several picks
  // union as an OR rather than an `IN`. "Overdue" carries `status: open` inside
  // its own branch (only an open task can be overdue) instead of overwriting the
  // status filter — so "Done + Overdue" honestly matches nothing.
  const today = startOfDay(p.now ?? new Date());
  const tomorrow = new Date(today.getTime() + 24 * 60 * 60 * 1000);
  const weekEnd = new Date(today.getTime() + 7 * 24 * 60 * 60 * 1000);
  const dueClauses: Prisma.CrmTaskWhereInput[] = [];
  for (const due of listParam(p.due)) {
    if (due === "overdue") dueClauses.push({ dueAt: { lt: today }, status: "open" });
    else if (due === "today") dueClauses.push({ dueAt: { gte: today, lt: tomorrow } });
    else if (due === "week") dueClauses.push({ dueAt: { gte: today, lt: weekEnd } });
    else if (due === "no_date") dueClauses.push({ dueAt: null });
  }
  if (dueClauses.length > 0) and.push({ OR: dueClauses });

  // An explicit due-date range *narrows* the buckets rather than joining their
  // union: "Overdue" + 01–31 Jul is the July slice of the overdue pile, which is
  // the whole point of pairing them. It lands in `AND` alongside the bucket OR
  // (paired with "No due date" it therefore matches nothing, honestly).
  if (p.dueFrom || p.dueTo) {
    const dueAt: Prisma.DateTimeFilter = {};
    if (p.dueFrom) dueAt.gte = p.dueFrom;
    if (p.dueTo) dueAt.lt = p.dueTo;
    and.push({ dueAt });
  }

  const q = p.q?.trim();
  if (q) {
    where.OR = [
      { subject: { contains: q, mode: "insensitive" } },
      { lead: { candidateName: { contains: q, mode: "insensitive" } } },
    ];
  }
  if (and.length > 0) where.AND = and;
  return where;
}

/**
 * Turn a tasks query string into {@link CrmTaskFilterParams}. Shared by the
 * board, the list API and the export so the three never drift.
 *
 * The board opens on OPEN tasks — the actionable view — so an absent `status`
 * defaults to `["open"]`. Ticking both Open and Done (or the legacy
 * `?status=all` link) widens it back to everything.
 */
export function crmTaskFilterParamsFromQuery(
  sp: LeadQuerySource,
  opts: { isBde: boolean; userId: string; now?: Date },
): CrmTaskFilterParams {
  const status = readAll(sp, "status");
  const dueRange = dueDateRange(readOne(sp, "dueFrom"), readOne(sp, "dueTo"));
  return {
    status: status.length > 0 ? status : ["open"],
    assignee: resolveAssigneeFilter(readAll(sp, "assignee"), opts),
    priority: readAll(sp, "priority"),
    due: readAll(sp, "due"),
    dueFrom: dueRange.from,
    dueTo: dueRange.to,
    kind: readAll(sp, "kind"),
    q: readOne(sp, "q"),
    now: opts.now,
  };
}

/**
 * Narrow the Tasks board's stat chips to the same consultants as the list, so
 * the counts can never disagree with the rows underneath them. Sentinel-only
 * selections ("all", "unassigned") and an empty pick leave the counts global.
 */
export function crmTaskAssigneeScope(assignee: MultiFilterValue): Prisma.CrmTaskWhereInput {
  const values = listParam(assignee);
  if (values.includes("all")) return {};
  const userIds = values.filter((v) => v !== "unassigned");
  if (userIds.length === 0) return {};
  return { assignedToId: oneOf(userIds) };
}

/**
 * Owner-match for the open tasks that should follow a lead (re)assignment. The
 * Tasks board filters on each task's own `assignedToId`, so assigning a lead has
 * to be swept down onto its open tasks or they linger in the "Unassigned" view
 * (e.g. a re-inquiry task stamped null while the lead had no consultant). We move
 * tasks that are unassigned or owned by the outgoing assignee, and leave tasks
 * owned by anyone else (e.g. a supervisor's oversight copy) untouched.
 * `previousAssigneeId` is the lead's owner *before* the change (null if none).
 */
export function crmTaskFollowAssignmentWhere(previousAssigneeId: string | null): Prisma.CrmTaskWhereInput {
  return previousAssigneeId
    ? { OR: [{ assignedToId: null }, { assignedToId: previousAssigneeId }] }
    : { assignedToId: null };
}

/** Ordering for the task board. Open-relevant sorts keep null due dates last. */
export function crmTaskListOrderBy(sort?: string): Prisma.CrmTaskOrderByWithRelationInput[] {
  switch (sort) {
    case "due_desc":
      return [{ dueAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }];
    case "created_desc":
      return [{ createdAt: "desc" }];
    case "created_asc":
      return [{ createdAt: "asc" }];
    case "due_asc":
    default:
      // Open first, then soonest due (nulls last), then newest.
      return [{ status: "desc" }, { dueAt: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }];
  }
}

export type BdeOption = {
  userId: string;
  displayName: string;
  username: string;
  role: string;
};

/** True when the user is an active L1/L2 BDE (the only valid lead assignees). */
export async function isActiveBde(userId: string): Promise<boolean> {
  const role = await prisma.leadPulseRole.findUnique({
    where: { userId },
    select: { role: true, active: true },
  });
  return !!role && role.active && (role.role === "l1" || role.role === "l2");
}

/** Assignable consultants — active L1/L2 BDEs from the Lead Pulse roster. */
export async function getAssignableBdes(): Promise<BdeOption[]> {
  const roles = await prisma.leadPulseRole.findMany({
    where: { active: true, role: { in: ["l1", "l2"] } },
    include: { user: { select: { id: true, username: true } } },
    orderBy: [{ displayName: "asc" }],
  });
  return roles.map((r) => ({
    userId: r.userId,
    displayName: r.displayName,
    username: r.user.username,
    role: r.role,
  }));
}
