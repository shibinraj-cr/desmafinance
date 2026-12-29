// Server half of the Re-marketing entry rule (see crm-remarketing-rule.ts).
import { prisma } from "./prisma";
import { getSetting, setSetting } from "./app-settings";
import { unprocessable } from "./http-error";
import {
  ATTEMPT_ACTIVITY_TYPES,
  REMARKETING_NOTE_CODE,
  REMARKETING_NOTE_MESSAGE,
  REMARKETING_NOT_READY_CODE,
  remarketingNotReadyMessage,
  remarketingReadiness,
  validRemarketingNote,
} from "./crm-remarketing-rule";

/** AppSetting: "0" = off. On unless someone switched it off on Lead Lifecycle. */
export const REMARKETING_RULE_KEY = "crm_remarketing_entry_rule_enabled";

export async function isRemarketingRuleOn(): Promise<boolean> {
  return (await getSetting(REMARKETING_RULE_KEY)) !== "0";
}

export async function setRemarketingRule(on: boolean, userId: string): Promise<void> {
  await setSetting(REMARKETING_RULE_KEY, on ? "1" : "0", userId);
}

/** Refuse (422) a consultant's move into a parking stage that breaks the rule. */
export async function assertMayPark(opts: {
  lead: { id: string; assignedAt: Date | null; createdAt: Date };
  userId: string;
  stageLabel: string;
  note: string | null | undefined;
  now?: Date;
}): Promise<void> {
  if (!(await isRemarketingRuleOn())) return;
  const since = opts.lead.assignedAt ?? opts.lead.createdAt;
  const attempts = await prisma.leadActivity.findMany({
    where: {
      leadId: opts.lead.id,
      actorId: opts.userId,
      type: { in: [...ATTEMPT_ACTIVITY_TYPES] },
      occurredAt: { gte: since },
    },
    select: { type: true, metadata: true, occurredAt: true },
  });
  const r = remarketingReadiness(since, attempts, opts.now ?? new Date());
  if (!r.ready) throw unprocessable(remarketingNotReadyMessage(r, opts.stageLabel), REMARKETING_NOT_READY_CODE);
  if (!validRemarketingNote(opts.note)) throw unprocessable(REMARKETING_NOTE_MESSAGE, REMARKETING_NOTE_CODE);
}
