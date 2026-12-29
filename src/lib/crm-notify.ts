import { prisma } from "@/lib/prisma";
import { leadOwnersForPhone } from "@/lib/wa/identity";
import { ACTIVE_CONSULTANT_WHERE, CONSULTANT_ACTIVE_SELECT, isInactiveConsultant } from "@/lib/crm-consultant-active";
import { MARKETING_ADMIN_ROLE_NAME } from "@/lib/crm-uncontacted-alarm";
import { istDayStart } from "@/lib/dates";
import { todayIst } from "@/lib/lead-pulse-dates";

/**
 * Best-effort: write an in-app notification when a lead is assigned or
 * reassigned to a user. Never throws — a notification failure must not break the
 * assignment that triggered it (mirrors `recordLeadActivity` and
 * `notifySupervisorOfReInquiries`). Fire-and-forget; returns void.
 *
 * No-ops when:
 *  - the actor is assigning to themselves (a BDE creating their own lead already
 *    knows — pinging them is just noise),
 *  - the assignee has no LeadPulseRole, or has turned off `notifyOnAssign`
 *    (their per-user notification setting).
 *
 * An inactive assignee won't read it, so the Marketing Admin is told instead.
 */
export async function notifyLeadAssigned(opts: {
  assigneeUserId: string;
  actorUserId?: string | null;
  leadId: string;
  candidateName?: string | null;
  isReassignment?: boolean;
}): Promise<void> {
  try {
    // Self-assignment produces no notification.
    if (opts.actorUserId && opts.actorUserId === opts.assigneeUserId) return;

    const role = await prisma.leadPulseRole.findUnique({
      where: { userId: opts.assigneeUserId },
      select: { active: true, notifyOnAssign: true, user: { select: { isActive: true } } },
    });
    if (!role) return;

    const name = opts.candidateName?.trim() || "A lead";
    if (!role.active || !role.user.isActive) {
      const admins = (await marketingAdminUserIds()).filter((id) => id !== opts.actorUserId);
      if (admins.length === 0) return;
      await prisma.crmNotification.createMany({
        data: admins.map((userId) => ({
          userId,
          kind: "lead_assigned",
          title: "Lead assigned to an inactive consultant",
          body: `${name} is assigned to a consultant who is not active. Assign another one.`,
          linkUrl: `/crm/leads/${opts.leadId}`,
          leadId: opts.leadId,
        })),
      });
      return;
    }
    if (!role.notifyOnAssign) return;

    await prisma.crmNotification.create({
      data: {
        userId: opts.assigneeUserId,
        kind: "lead_assigned",
        title: opts.isReassignment ? "Lead reassigned to you" : "New lead assigned to you",
        body: `${name} is now assigned to you.`,
        // Relative path — rendered as an in-app link on the Notifications page.
        linkUrl: `/crm/leads/${opts.leadId}`,
        leadId: opts.leadId,
      },
    });
  } catch (e) {
    console.error("[crm-notify] failed to write lead-assignment notification:", e);
  }
}

/**
 * The people who hand out leads: anyone with the Marketing Admin role, or any
 * active Lead Pulse supervisor — the population the uncontacted-lead alarm
 * nags. Active users only.
 */
export async function marketingAdminUserIds(): Promise<string[]> {
  const users = await prisma.user.findMany({
    where: {
      isActive: true,
      OR: [{ roleRef: { name: MARKETING_ADMIN_ROLE_NAME } }, { leadPulseRole: { role: "supervisor", active: true } }],
    },
    select: { id: true },
  });
  return users.map((u) => u.id);
}

/**
 * Who should hear about something that happened on this owner's lead: the owner,
 * or the Marketing Admin when the owner is an inactive consultant and nobody
 * would read it. `note` is then the sentence to add to the text, else empty.
 * Never throws: if the check fails, the owner is told as usual.
 */
export async function bellRecipients(ownerId: string): Promise<{ userIds: string[]; note: string }> {
  const owner = await prisma.user
    .findUnique({ where: { id: ownerId }, select: CONSULTANT_ACTIVE_SELECT })
    .catch(() => null);
  if (!isInactiveConsultant(owner)) return { userIds: [ownerId], note: "" };
  return {
    userIds: await marketingAdminUserIds().catch(() => []),
    note: " The lead's consultant is not active — assign another one.",
  };
}

/**
 * Best-effort: tell the Marketing Admin that an automatic assignment was refused
 * because the consultant is not active, so the lead is waiting for a person.
 * An admin who has the same text unread, or already had it today, isn't told
 * again: one sheet import arrives as many batches, and Voxbay redelivers calls.
 */
export async function notifyAutoAssignBlocked(opts: { body: string; linkUrl: string; leadId?: string }): Promise<void> {
  try {
    const kind = "auto_assign_blocked";
    const admins = await marketingAdminUserIds();
    const earlier = await prisma.crmNotification.findMany({
      where: {
        userId: { in: admins },
        kind,
        body: opts.body,
        OR: [{ readAt: null }, { createdAt: { gte: istDayStart(todayIst()) } }],
      },
      select: { userId: true },
    });
    const told = new Set(earlier.map((n) => n.userId));
    const to = admins.filter((id) => !told.has(id));
    if (to.length === 0) return;
    await prisma.crmNotification.createMany({
      data: to.map((userId) => ({
        userId,
        kind,
        title: "Not assigned — the consultant is not active",
        body: opts.body,
        linkUrl: opts.linkUrl,
        leadId: opts.leadId ?? null,
      })),
    });
  } catch (e) {
    console.error("[crm-notify] failed to write blocked auto-assignment notification:", e);
  }
}

/** The bell text for a re-inquiry, worded for the lead's owner or for the Marketing Admin. */
export function buildReInquiryNotification(
  p: { candidateName: string; source?: string | null; campaign?: string | null; revived: boolean; owned: boolean; ownerInactive?: boolean },
  forOwner: boolean,
): { title: string; body: string } {
  const name = p.candidateName.trim() || "A lead";
  const via = p.campaign ? ` via ${p.campaign}` : p.source ? ` via ${p.source}` : "";
  const parts = [`${name} enquired again${via}.`];
  if (p.revived) parts.push("Re-opened to Re-marketing.");
  if (!p.owned) parts.push("Nobody owns this lead — assign a consultant.");
  else if (p.ownerInactive) parts.push("Its consultant is not active — assign another one.");
  return { title: forOwner ? "Your lead enquired again" : "Re-inquiry", body: parts.join(" ") };
}

/**
 * Best-effort: a bell notification for every re-inquiry, from any source (form
 * webhook, import, manual entry, Instagram, a Voxbay call…), to the lead's
 * owner and the Marketing Admin. Never throws. The person who triggered it (an
 * importing user re-entering a lead) isn't told about their own action, and an
 * inactive owner is skipped, with the Marketing Admin told to assign another.
 */
export async function notifyReInquiry(opts: {
  leadId: string;
  candidateName: string;
  ownerId: string | null;
  actorId?: string | null;
  source?: string | null;
  campaign?: string | null;
  revived: boolean;
  /** The Marketing Admin ids, when the caller resolved them once for a batch. */
  marketingAdminIds?: string[];
}): Promise<void> {
  try {
    const [admins, owner] = await Promise.all([
      opts.marketingAdminIds ?? marketingAdminUserIds(),
      opts.ownerId
        ? prisma.user.findFirst({ where: { id: opts.ownerId, ...ACTIVE_CONSULTANT_WHERE }, select: { id: true } })
        : Promise.resolve(null),
    ]);
    const recipients = new Set([...(owner ? [owner.id] : []), ...admins]);
    if (opts.actorId) recipients.delete(opts.actorId);
    if (recipients.size === 0) return;

    const text = { ...opts, owned: !!opts.ownerId, ownerInactive: !!opts.ownerId && !owner };
    await prisma.crmNotification.createMany({
      data: [...recipients].map((userId) => ({
        userId,
        kind: "re_inquiry",
        ...buildReInquiryNotification(text, userId === owner?.id),
        linkUrl: `/crm/leads/${opts.leadId}`,
        leadId: opts.leadId,
      })),
    });
  } catch (e) {
    console.error("[crm-notify] failed to write re-inquiry notifications:", e);
  }
}

/**
 * Best-effort: tell the Marketing Admin that someone replied to a broadcast and
 * nobody owns them. Never throws.
 *
 * Campaigns often go to leads with no owner — Centralised Marketing unassigns
 * on entry — and a reply on such a lead notifies nobody: there is no BDE to
 * ping, and the inbox's needs-reply badge only counts for whoever looks. So the
 * people who hand out unowned leads hear about it, once per campaign send (the
 * caller only calls on the first reply to a send).
 *
 * "Nobody owns them" reads the whole identity group, like reply rights do: a
 * duplicate row with no owner does not make a candidate whose live lead belongs
 * to a BDE look unowned. An inactive consultant won't answer, so a number only
 * they own counts as unowned.
 *
 * Recipients are the Marketing Admin population the uncontacted-lead alarm
 * uses: the Marketing Admin role, or any active Lead Pulse supervisor.
 */
export async function notifyUnownedBroadcastReply(opts: {
  conversationId: string;
  phoneE164: string;
  campaignName: string;
}): Promise<void> {
  try {
    const owners = await leadOwnersForPhone(opts.phoneE164);
    if (owners.length > 0) {
      const active = await prisma.user.count({ where: { id: { in: owners }, ...ACTIVE_CONSULTANT_WHERE } });
      if (active > 0) return;
    }

    const recipients = await marketingAdminUserIds();
    if (recipients.length === 0) return;

    const conversation = await prisma.waConversation.findUnique({
      where: { id: opts.conversationId },
      select: { leadId: true, lead: { select: { candidateName: true } } },
    });
    const name = conversation?.lead?.candidateName?.trim() || "A candidate";
    await prisma.crmNotification.createMany({
      data: recipients.map((userId) => ({
        userId,
        kind: "broadcast_reply",
        title: owners.length ? "Broadcast reply with no active consultant" : "Broadcast reply with no owner",
        body: `${name} replied to "${opts.campaignName}" and has no ${owners.length ? "active consultant" : "owner"}. Assign them so someone answers.`,
        linkUrl: `/crm/inbox?conversation=${opts.conversationId}`,
        leadId: conversation?.leadId ?? null,
      })),
    });
  } catch (e) {
    console.error("[crm-notify] failed to write unowned broadcast-reply notification:", e);
  }
}

export const ROTATION_UNPLACED_KIND = "rotation_unplaced";

/** One lead the round-robin could not give anyone, and why. */
export type RotationUnplacedLead = {
  leadId: string;
  candidateName: string | null;
  /** "unavailable": nobody in the round-robin could take it; "failed": the assignment itself went wrong. */
  reason: "unavailable" | "failed";
};

/**
 * Best-effort: tell the people who hand out leads (marketingAdminUserIds) that
 * the round-robin could not place these leads, so a person assigns them. Never
 * throws — the leads are already in the CRM, and a failed bell must not fail
 * the sheet batch.
 *
 * Once per lead, ever: the recovery sweep retries an unplaced lead every five
 * minutes, and without this each retry would ring the bell again.
 */
export async function notifyRotationUnplaced(leads: RotationUnplacedLead[]): Promise<void> {
  try {
    const byLead = new Map<string, RotationUnplacedLead>();
    for (const l of leads) if (!byLead.has(l.leadId)) byLead.set(l.leadId, l);
    if (byLead.size === 0) return;

    const [admins, already] = await Promise.all([
      marketingAdminUserIds(),
      prisma.crmNotification.findMany({
        where: { kind: ROTATION_UNPLACED_KIND, leadId: { in: [...byLead.keys()] } },
        select: { leadId: true },
      }),
    ]);
    for (const n of already) if (n.leadId) byLead.delete(n.leadId);
    if (byLead.size === 0 || admins.length === 0) return;

    await prisma.crmNotification.createMany({
      data: [...byLead.values()].flatMap((l) => {
        const name = l.candidateName?.trim() || "A lead";
        const body =
          l.reason === "unavailable"
            ? `${name} — nobody in the round-robin is available. Assign a consultant.`
            : `${name} — the round-robin couldn't assign this lead. Assign a consultant.`;
        return admins.map((userId) => ({
          userId,
          kind: ROTATION_UNPLACED_KIND,
          title: "Round-robin couldn't assign a Meta lead",
          body,
          linkUrl: `/crm/leads/${l.leadId}`,
          leadId: l.leadId,
        }));
      }),
    });
  } catch (e) {
    console.error("[crm-notify] failed to write round-robin unplaced notifications:", e);
  }
}

/** The user's unread CRM-notification count. Best-effort — 0 on any error. */
export async function countUnreadCrmNotifications(userId: string): Promise<number> {
  return prisma.crmNotification.count({ where: { userId, readAt: null } }).catch(() => 0);
}

/**
 * The sales heads: whoever may un-enroll a candidate and date an enrollment
 * back (src/lib/crm-rbac.ts canUnenroll), minus system admins: active Lead
 * Pulse supervisors and CRM admins (roles granted /crm/settings). They decide
 * a first payment under the minimum and an enrollment Finance found no money
 * for. With none set up, the system admins stand in, so the ask isn't lost.
 */
export async function salesHeadUserIds(): Promise<string[]> {
  const heads = await prisma.user.findMany({
    where: {
      isActive: true,
      OR: [{ leadPulseRole: { role: "supervisor", active: true } }, { roleRef: { pages: { has: "/crm/settings" } } }],
    },
    select: { id: true },
  });
  if (heads.length) return heads.map((u) => u.id);
  const admins = await prisma.user.findMany({ where: { isActive: true, roleRef: { isAdmin: true } }, select: { id: true } });
  return admins.map((u) => u.id);
}

/**
 * Best-effort: tell people about an enrollment's progress (Finance sent it
 * back, corrected it, verified it, found no money; a first payment needs the
 * sales head). Never throws, and never pings the person who acted. An inactive
 * consultant won't act on it, so the Marketing Admin is told too, and instead of
 * them if they can't sign in.
 */
export async function notifyEnrollment(opts: {
  userIds: Array<string | null | undefined>;
  /** `userIds` come from salesHeadUserIds: only they can decide, so nobody stands in. */
  toSalesHeads?: boolean;
  actorUserId?: string | null;
  leadId: string;
  title: string;
  body: string;
}): Promise<void> {
  try {
    const to = Array.from(new Set(opts.userIds.filter((u): u is string => !!u && u !== opts.actorUserId)));
    if (!to.length) return;
    const recipients = new Set(to);
    if (!opts.toSalesHeads) {
      const people = await prisma.user
        .findMany({ where: { id: { in: to } }, select: { id: true, ...CONSULTANT_ACTIVE_SELECT } })
        .catch(() => []);
      const inactive = people.filter((u) => isInactiveConsultant(u));
      for (const u of inactive) if (!u.isActive) recipients.delete(u.id);
      const admins = inactive.length ? await marketingAdminUserIds().catch(() => []) : [];
      for (const id of admins) if (id !== opts.actorUserId) recipients.add(id);
    }
    if (!recipients.size) return;
    await prisma.crmNotification.createMany({
      data: [...recipients].map((userId) => ({
        userId,
        kind: "enrollment",
        title: opts.title,
        body: opts.body,
        linkUrl: `/crm/leads/${opts.leadId}`,
        leadId: opts.leadId,
      })),
    });
  } catch (e) {
    console.error("[crm-notify] failed to write enrollment notification:", e);
  }
}
