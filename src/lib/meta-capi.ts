/**
 * What DesGro tells Meta's Conversions API about a lead. Pure.
 *
 * An event says only "the form entry with this Meta id reached this step, at
 * this time". It never carries a name, phone, email, qualification, note or
 * amount: Meta matches on its own lead id.
 *
 * Shape: Meta's "Conversion Leads" payload specification.
 */
import { firstLastingMark, type StatusChange } from "./crm-qualified";

export const MILESTONES = ["lead", "qualified", "documents", "good", "pipeline", "enrolled"] as const;
export type Milestone = (typeof MILESTONES)[number];

/** `event` is the name Meta sees. Changing one starts a new stage in Events Manager. */
export const MILESTONE_INFO: Record<Milestone, { label: string; event: string }> = {
  lead: { label: "Lead received", event: "initial_lead" },
  qualified: { label: "Qualified (Counselling Done)", event: "qualified_lead" },
  documents: { label: "Documents received", event: "documents_received" },
  good: { label: "Rated Good", event: "good_lead" },
  pipeline: { label: "Pipeline", event: "pipeline" },
  enrolled: { label: "Enrolled", event: "enrolled" },
};

export const DOCUMENTS_STATUS_CODE = "documents_received";

/** Time to fix a wrong click before a step is queued. Qualified has its own 24 hours. */
export const SETTLE_MS = 3_600_000;
/** Meta refuses a whole request holding an event over 7 days old, so stop short of it. */
export const MAX_AGE_MS = 6.5 * 24 * 3_600_000;

export const eventIdFor = (metaLeadId: string, m: Milestone) => `dg:${metaLeadId}:${m}`;

export type LeadFacts = {
  stageCode: string;
  qualityRating: string | null;
  qualifiedAt: Date | null;
  /** Status changes, oldest first. */
  statusChanges: StatusChange[];
  /** Stage changes: the name or code moved to. Oldest first. */
  stageChanges: { at: Date; to: string }[];
  /** Quality ratings given, oldest first. */
  ratings: { at: Date; to: string }[];
  enrolledAt: Date | null;
};

/**
 * The steps a lead has reached and still holds, with when. A step undone before
 * it settled is never told to Meta, because Meta has no way to take it back.
 */
export function reachedSteps(f: LeadFacts, pipelineNames: ReadonlySet<string>, now: Date): { milestone: Milestone; at: Date }[] {
  const out: { milestone: Milestone; at: Date }[] = [];
  const add = (milestone: Milestone, at: Date | null | undefined) => {
    if (at && now.getTime() - at.getTime() >= SETTLE_MS) out.push({ milestone, at });
  };
  if (f.qualifiedAt) out.push({ milestone: "qualified", at: f.qualifiedAt });
  add("documents", firstLastingMark(f.statusChanges, DOCUMENTS_STATUS_CODE)?.at);
  if (f.qualityRating === "good") add("good", f.ratings.find((r) => r.to === "good")?.at);
  const enrolled = f.stageCode === "enrolled" ? f.enrolledAt : null;
  if (f.stageCode === "pipeline" || enrolled) {
    // Straight to Enrolled still passes through Pipeline: Meta expects every earlier step.
    add("pipeline", f.stageChanges.find((s) => pipelineNames.has(s.to.toLowerCase()))?.at ?? enrolled);
  }
  add("enrolled", enrolled);
  return out;
}

/** The form entry a step belongs to: the last one sent in before it. */
export function entryFor<T extends { capturedAt: Date }>(entries: T[], at: Date): T | null {
  let best: T | null = null;
  for (const e of entries) {
    if (e.capturedAt.getTime() <= at.getTime() && (!best || e.capturedAt.getTime() > best.capturedAt.getTime())) best = e;
  }
  return best;
}

export type OutgoingEvent = { id: string; metaLeadId: string; milestone: string; occurredAt: Date };

/** The request body. A 17-digit id is past what a JS number holds, so its digits are written straight in. */
export function buildBody(events: OutgoingEvent[], testCode?: string): string {
  const data = events.map((e) => {
    if (!/^\d{15,17}$/.test(e.metaLeadId)) throw new Error("not a Meta lead id");
    return {
      event_name: MILESTONE_INFO[e.milestone as Milestone].event,
      event_time: Math.floor(e.occurredAt.getTime() / 1000),
      event_id: e.id,
      action_source: "system_generated",
      user_data: { lead_id: e.metaLeadId },
      custom_data: { event_source: "crm", lead_event_source: "DesGro" },
    };
  });
  return JSON.stringify({ data, ...(testCode ? { test_event_code: testCode } : {}) }).replace(/"lead_id":"(\d{15,17})"/g, '"lead_id":$1');
}

/**
 * What to do about a refusal: "auth" stops until someone fixes the token or dataset,
 * "retry" waits for the next run, "refused" means the events themselves are wrong.
 */
export function refusalKind(httpStatus: number, code: string | null, message = ""): "auth" | "retry" | "refused" {
  const c = Number(code);
  if (httpStatus === 401 || [10, 102, 190].includes(c) || (c >= 200 && c <= 299)) return "auth";
  if (httpStatus === 429 || httpStatus >= 500 || [1, 2, 4, 17, 32, 341, 613].includes(c) || (c >= 80000 && c <= 80014)) return "retry";
  // A wrong dataset ID, or one this token can't see, comes back as an ordinary code 100.
  if (/does not exist|missing permissions/i.test(message)) return "auth";
  return "refused";
}
