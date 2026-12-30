// Server half of the Re-marketing entry rule (see crm-remarketing-rule.ts).
import { prisma } from "./prisma";
import { getSetting, setSetting } from "./app-settings";
import { unprocessable } from "./http-error";
import { loadHolidaySet } from "./ops-dates";
import { touchPlan, type TouchPlan } from "./crm-touch-plan";
import {
  ATTEMPT_ACTIVITY_TYPES,
  REMARKETING_NOTE_CODE,
  REMARKETING_NOTE_MESSAGE,
  REMARKETING_NOT_READY_CODE,
  isParkingStage,
  remarketingNotReadyMessage,
  remarketingReadiness,
  ruleKindFor,
  validRemarketingNote,
  type RemarketingReadiness,
} from "./crm-remarketing-rule";

/** AppSetting: "0" = off. On unless someone switched it off on Lead Lifecycle. */
export const REMARKETING_RULE_KEY = "crm_remarketing_entry_rule_enabled";
/** AppSetting: when the six-touch rule started (ISO). Leads assigned before it are on the lighter rule. */
export const REMARKETING_RULE_SINCE_KEY = "crm_remarketing_entry_rule_since";

export async function isRemarketingRuleOn(): Promise<boolean> {
  return (await getSetting(REMARKETING_RULE_KEY)) !== "0";
}

export async function setRemarketingRule(on: boolean, userId: string): Promise<void> {
  // Switched back on: leads assigned while it was off had no tracker, so the
  // full rule starts again from now rather than reaching back over them.
  if (on && !(await isRemarketingRuleOn())) {
    await setSetting(REMARKETING_RULE_SINCE_KEY, new Date().toISOString(), userId);
  }
  await setSetting(REMARKETING_RULE_KEY, on ? "1" : "0", userId);
}

/**
 * When the rule started. It is on from the first deploy, so production stamps the
 * moment the first time anything asks; `skipDuplicates` keeps the earliest when
 * two requests race. Previews and laptops may share the production database, so
 * they never stamp it: unstamped means every lead is on the lighter rule.
 */
export async function remarketingRuleStart(): Promise<Date | null> {
  let raw = await getSetting(REMARKETING_RULE_SINCE_KEY);
  if (!raw && process.env.VERCEL_ENV === "production") {
    await prisma.appSetting.createMany({
      data: [{ key: REMARKETING_RULE_SINCE_KEY, value: new Date().toISOString() }],
      skipDuplicates: true,
    });
    raw = await getSetting(REMARKETING_RULE_SINCE_KEY);
  }
  const t = raw ? Date.parse(raw) : NaN;
  return Number.isNaN(t) ? null : new Date(t);
}

type RuleLead = { id: string; assignedToId: string | null; assignedAt: Date | null; createdAt: Date };

/** Where the lead stands with its consultant (`ownerId`): the one reading the tracker and the refusal share. */
async function readReadiness(lead: RuleLead, ownerId: string, now: Date): Promise<{ since: Date; r: RemarketingReadiness }> {
  const since = lead.assignedAt ?? lead.createdAt;
  const [start, attempts] = await Promise.all([
    remarketingRuleStart(),
    prisma.leadActivity.findMany({
      where: {
        leadId: lead.id,
        actorId: ownerId,
        type: { in: [...ATTEMPT_ACTIVITY_TYPES] },
        occurredAt: { gte: since },
      },
      select: { type: true, metadata: true, occurredAt: true },
    }),
  ]);
  return { since, r: remarketingReadiness(since, attempts, now, ruleKindFor(since, start)) };
}

/** Refuse (422) a consultant's move into a parking stage that breaks the rule. */
export async function assertMayPark(opts: {
  lead: RuleLead;
  userId: string;
  stageLabel: string;
  note: string | null | undefined;
  now?: Date;
}): Promise<void> {
  if (!(await isRemarketingRuleOn())) return;
  const { r } = await readReadiness(opts.lead, opts.lead.assignedToId ?? opts.userId, opts.now ?? new Date());
  if (!r.ready) throw unprocessable(remarketingNotReadyMessage(r, opts.stageLabel), REMARKETING_NOT_READY_CODE);
  if (!validRemarketingNote(opts.note)) throw unprocessable(REMARKETING_NOTE_MESSAGE, REMARKETING_NOTE_CODE);
}

/** The lead's touch-point tracker, or null where it means nothing (closed, parked, unassigned, rule off). */
export async function loadTouchPlan(
  lead: RuleLead & { statusId: string; status: { code: string; label: string; kind: string } },
  now = new Date(),
): Promise<TouchPlan | null> {
  if (lead.status.kind !== "active" || !lead.assignedToId || isParkingStage(lead.status)) return null;
  const [on, stage] = await Promise.all([
    isRemarketingRuleOn(),
    prisma.crmLeadStatus.findUnique({ where: { id: lead.statusId }, select: { parked: true, pacedByTask: true } }),
  ]);
  if (!on || stage?.parked) return null;
  const [{ since, r }, holidays] = await Promise.all([readReadiness(lead, lead.assignedToId, now), loadHolidaySet(prisma)]);
  const plan = touchPlan(r, since, now, holidays);
  // A task-paced stage runs on the date the candidate gave, so none is suggested.
  return stage?.pacedByTask ? { ...plan, next: null, afterToday: null, bookDate: null } : plan;
}
