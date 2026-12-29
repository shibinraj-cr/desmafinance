/**
 * Which consultants the automated WhatsApp messages run for — the database side.
 *
 * Two messages go to a candidate in a consultant's name: the intro when a lead
 * is assigned, and the Lead Handling Check a day later. Both are for active L2s
 * only, and only once the Marketing Admin has said yes for that person. The
 * answers live on the roster row, which starts undecided however it is created,
 * so a path that forgets to ask still sends nothing.
 */
import { prisma } from "./prisma";
import { getSetting } from "./app-settings";
import { getWabisWebhookConfig, isLeadAssignedCloudEnabled } from "./crm-webhook";
import { uncontactedAlarmScope } from "./crm-uncontacted-alarm";
import type { Permissions } from "./rbac";
import {
  LEAD_CHECK_ENABLED_KEY,
  introDecision,
  parseLeadCheckDecision,
  type AutomationDecision,
  type ConsultantAutomation,
} from "./crm-lead-check";

/** The roster filter every Lead Check send goes through. */
export const LEAD_CHECK_CONSULTANT_WHERE = {
  isActive: true,
  leadPulseRole: { is: { role: "l2", active: true, leadCheck: "on" } },
} as const;

export type AutomationConsultant = {
  userId: string;
  name: string;
  /** On the roster and able to sign in. Nothing is sent for anyone else. */
  active: boolean;
  intro: AutomationDecision;
  leadCheck: AutomationDecision;
};

/** Every L2 on the roster, active first, for the Settings panel. */
export async function listAutomationConsultants(): Promise<AutomationConsultant[]> {
  const rows = await prisma.leadPulseRole.findMany({
    where: { role: "l2" },
    orderBy: { displayName: "asc" },
    select: {
      userId: true,
      displayName: true,
      active: true,
      leadCheck: true,
      sendAssignIntro: true,
      assignIntroPending: true,
      user: { select: { username: true, isActive: true } },
    },
  });
  return rows
    .map((r) => ({
      userId: r.userId,
      name: r.displayName || r.user.username,
      active: r.active && r.user.isActive,
      intro: introDecision(r),
      leadCheck: parseLeadCheckDecision(r.leadCheck),
    }))
    .sort((a, b) => Number(b.active) - Number(a.active));
}

/** One question for the Marketing Admin: this message, for this person. */
export type AutomationApproval = { userId: string; name: string; automation: ConsultantAutomation };

/**
 * What is still waiting for the Marketing Admin's yes or no. A message that is
 * switched off for everyone is not asked about until it is switched on.
 */
export async function pendingAutomationApprovals(): Promise<AutomationApproval[]> {
  const [checkOn, introOn] = await Promise.all([
    getSetting(LEAD_CHECK_ENABLED_KEY).then((v) => v === "1"),
    isLeadAssignedCloudEnabled().then(async (cloud) => cloud || (await getWabisWebhookConfig()).enabled),
  ]);
  if (!checkOn && !introOn) return [];
  const rows = await prisma.leadPulseRole.findMany({
    where: {
      role: "l2",
      active: true,
      user: { isActive: true },
      OR: [...(introOn ? [{ assignIntroPending: true }] : []), ...(checkOn ? [{ leadCheck: "pending" }] : [])],
    },
    orderBy: { createdAt: "asc" },
    select: { userId: true, displayName: true, leadCheck: true, assignIntroPending: true, user: { select: { username: true } } },
  });
  return rows.flatMap((r) => {
    const who = { userId: r.userId, name: r.displayName || r.user.username };
    return [
      ...(introOn && r.assignIntroPending ? [{ ...who, automation: "intro" as const }] : []),
      ...(checkOn && parseLeadCheckDecision(r.leadCheck) === "pending" ? [{ ...who, automation: "leadCheck" as const }] : []),
    ];
  });
}

/** The person the pop-up asks: the Marketing Admin, never a system admin. */
export async function isAutomationApprover(userId: string, perms: Permissions | null): Promise<boolean> {
  const role = await prisma.leadPulseRole.findUnique({ where: { userId }, select: { role: true, active: true } });
  return uncontactedAlarmScope(perms, role) === "team";
}

/**
 * Record a yes or no for one message and one L2 consultant. `onlyIfPending` is
 * the pop-up's: a tab left open must not overturn a decision someone has made
 * since. Returns false when nothing changed.
 */
export async function setAutomationDecision(opts: {
  userId: string;
  automation: ConsultantAutomation;
  decision: "on" | "off";
  actorId: string;
  onlyIfPending?: boolean;
  now?: Date;
}): Promise<boolean> {
  const l2 = { userId: opts.userId, role: "l2" };
  const on = opts.decision === "on";
  // Repeating the current answer changes nothing, so it must not move the date.
  const { count } =
    opts.automation === "intro"
      ? await prisma.leadPulseRole.updateMany({
          where: opts.onlyIfPending
            ? { ...l2, assignIntroPending: true }
            : { ...l2, OR: [{ assignIntroPending: true }, { sendAssignIntro: !on }] },
          data: { assignIntroPending: false, sendAssignIntro: on },
        })
      : await prisma.leadPulseRole.updateMany({
          where: { ...l2, leadCheck: opts.onlyIfPending ? "pending" : { not: opts.decision } },
          data: { leadCheck: opts.decision, leadCheckDecidedAt: opts.now ?? new Date() },
        });
  if (count === 0) return false;
  await prisma.leadPulseAuditLog.create({
    data: {
      actorUserId: opts.actorId,
      eventType: "automation_decided",
      targetId: opts.userId,
      metadata: { userId: opts.userId, automation: opts.automation, decision: opts.decision },
    },
  });
  return true;
}
