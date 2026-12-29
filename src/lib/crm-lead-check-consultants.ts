/**
 * Which consultants the Lead Handling Check runs for — the database side.
 *
 * L2 only, active only, and only once the Marketing Admin has said yes. The
 * answer lives on the roster row (`LeadPulseRole.leadCheck`), which starts
 * 'pending' however the row is created, so a path that forgets to ask still
 * sends nothing.
 */
import { prisma } from "./prisma";
import { uncontactedAlarmScope } from "./crm-uncontacted-alarm";
import type { Permissions } from "./rbac";
import { parseLeadCheckDecision, type LeadCheckDecision } from "./crm-lead-check";

/** The roster filter every Lead Check send goes through. */
export const LEAD_CHECK_CONSULTANT_WHERE = {
  isActive: true,
  leadPulseRole: { is: { role: "l2", active: true, leadCheck: "on" } },
} as const;

export type LeadCheckConsultant = {
  userId: string;
  name: string;
  /** On the roster and able to sign in. Nothing is sent for anyone else. */
  active: boolean;
  decision: LeadCheckDecision;
};

/** Every L2 on the roster, active first, for the Settings panel. */
export async function listLeadCheckConsultants(): Promise<LeadCheckConsultant[]> {
  const rows = await prisma.leadPulseRole.findMany({
    where: { role: "l2" },
    orderBy: { displayName: "asc" },
    select: { userId: true, displayName: true, active: true, leadCheck: true, user: { select: { username: true, isActive: true } } },
  });
  return rows
    .map((r) => ({
      userId: r.userId,
      name: r.displayName || r.user.username,
      active: r.active && r.user.isActive,
      decision: parseLeadCheckDecision(r.leadCheck),
    }))
    .sort((a, b) => Number(b.active) - Number(a.active));
}

export type LeadCheckApproval = { userId: string; name: string };

/** Active L2 consultants still waiting for the Marketing Admin's yes or no. */
export async function pendingLeadCheckApprovals(): Promise<LeadCheckApproval[]> {
  const rows = await prisma.leadPulseRole.findMany({
    where: { role: "l2", active: true, leadCheck: "pending", user: { isActive: true } },
    orderBy: { createdAt: "asc" },
    select: { userId: true, displayName: true, user: { select: { username: true } } },
  });
  return rows.map((r) => ({ userId: r.userId, name: r.displayName || r.user.username }));
}

/** The person the pop-up asks: the Marketing Admin, never a system admin. */
export async function isLeadCheckApprover(userId: string, perms: Permissions | null): Promise<boolean> {
  const role = await prisma.leadPulseRole.findUnique({ where: { userId }, select: { role: true, active: true } });
  return uncontactedAlarmScope(perms, role) === "team";
}

/**
 * Record a yes or no for one L2 consultant. `onlyIfPending` is the pop-up's: a
 * tab left open must not overturn a decision someone has made since. Returns
 * false when nothing matched.
 */
export async function setLeadCheckDecision(opts: {
  userId: string;
  decision: "on" | "off";
  actorId: string;
  onlyIfPending?: boolean;
  now?: Date;
}): Promise<boolean> {
  const { count } = await prisma.leadPulseRole.updateMany({
    // Repeating the current answer changes nothing, so it must not move the date.
    where: { userId: opts.userId, role: "l2", leadCheck: opts.onlyIfPending ? "pending" : { not: opts.decision } },
    data: { leadCheck: opts.decision, leadCheckDecidedAt: opts.now ?? new Date() },
  });
  if (count === 0) return false;
  await prisma.leadPulseAuditLog.create({
    data: {
      actorUserId: opts.actorId,
      eventType: "lead_check_decided",
      targetId: opts.userId,
      metadata: { userId: opts.userId, decision: opts.decision },
    },
  });
  return true;
}
