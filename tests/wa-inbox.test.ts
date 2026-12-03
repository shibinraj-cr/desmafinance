import { describe, it, expect } from "vitest";
import {
  buildInboxWhere,
  isAwaitingReply,
  normalizeInboxFilter,
  WA_INBOX_FILTERS,
} from "@/lib/wa/inbox";
import { canActOnConversation, canAssignConversation, canViewConversation } from "@/lib/wa/access";
import type { CrmAccess } from "@/lib/crm-rbac";

/** Minimal CrmAccess; each test overrides only the flags it cares about. */
function access(over: Partial<CrmAccess> = {}): CrmAccess {
  return {
    userId: "u1",
    isAdmin: false,
    isBde: false,
    isSupervisor: false,
    isCrmTeamLead: false,
    canManageCrm: false,
    canManageTemplates: false,
    bdeDisplayName: null,
    canViewLeads: true,
    canCreateLeads: false,
    referralLeadsOnly: false,
    canReEnroll: false,
    canTaskEnrolledLeads: false,
    ownTasksOnly: false,
    canNoteAnyLead: false,
    canBulkImport: false,
    canBulkEmail: false,
    canBulkStatus: false,
    canAssign: false,
    canViewHistory: false,
    canManageSettings: false,
    canUnenroll: false,
    ...over,
  };
}

describe("normalizeInboxFilter", () => {
  it("accepts every declared filter", () => {
    for (const f of WA_INBOX_FILTERS) expect(normalizeInboxFilter(f, { isBde: true })).toBe(f);
  });

  it("lands a BDE on their own threads", () => {
    expect(normalizeInboxFilter(null, { isBde: true })).toBe("mine");
    expect(normalizeInboxFilter("../../etc/passwd", { isBde: true })).toBe("mine");
  });

  // An admin or supervisor owns no conversations, so defaulting them to "mine"
  // would open the inbox on an empty list.
  it("lands a non-BDE on the work that needs answering", () => {
    expect(normalizeInboxFilter(null, { isBde: false })).toBe("needs_reply");
    expect(normalizeInboxFilter("", { isBde: false })).toBe("needs_reply");
  });

  it("an explicit choice always beats the role default", () => {
    expect(normalizeInboxFilter("all", { isBde: true })).toBe("all");
  });
});

describe("buildInboxWhere", () => {
  const scope = { userId: "u1", isBde: true };
  const OPEN = { status: { not: "closed" } };

  it("scopes 'mine' to the caller", () => {
    expect(buildInboxWhere("mine", scope)).toEqual({ AND: [OPEN, { assignedToId: "u1" }] });
  });
  it("finds the unassigned queue", () => {
    expect(buildInboxWhere("unassigned", scope)).toEqual({ AND: [OPEN, { assignedToId: null }] });
  });
  it("reads the maintained flag for needs-reply, not a column comparison", () => {
    expect(buildInboxWhere("needs_reply", scope)).toEqual({ AND: [OPEN, { awaitingReply: true }] });
    expect(buildInboxWhere("auto_replied", scope)).toEqual({ AND: [OPEN, { autoReplied: true }] });
  });
  it("filters unread on the counter", () => {
    expect(buildInboxWhere("unread", scope)).toEqual({ AND: [OPEN, { unreadCount: { gt: 0 } }] });
  });

  // Closing is the only way to get a thread out of the way, so a working filter
  // that ignores `status` makes the button do nothing.
  it("hides closed threads from EVERY working filter", () => {
    for (const f of ["mine", "unassigned", "unread", "needs_reply", "all"] as const) {
      const and = buildInboxWhere(f, scope).AND as Record<string, unknown>[];
      expect(and).toContainEqual(OPEN);
    }
  });

  it("shows only closed threads in the closed view, so a mistake is recoverable", () => {
    expect(buildInboxWhere("closed", scope)).toEqual({ AND: [{ status: "closed" }] });
  });

  it("searches number, name and email together", () => {
    const where = buildInboxWhere("all", scope, "priya");
    const and = where.AND as Record<string, unknown>[];
    const or = and[and.length - 1].OR as Record<string, unknown>[];
    expect(or).toHaveLength(3);
    expect(or[0]).toEqual({ phoneE164: { contains: "priya", mode: "insensitive" } });
  });
  it("ignores a whitespace-only search rather than matching everything", () => {
    expect(buildInboxWhere("all", scope, "   ")).toEqual({ AND: [OPEN] });
  });
  it("combines a filter with a search", () => {
    expect((buildInboxWhere("needs_reply", scope, "98765").AND as unknown[])).toHaveLength(3);
  });

  // The oversight-only consultant filter (admin/Suhaina picking a BDE to
  // check) ANDs on top of whichever status chip is active rather than
  // replacing it.
  it("narrows to one consultant when an owner is given", () => {
    expect(buildInboxWhere("all", { ...scope, owner: "u2" })).toEqual({
      AND: [OPEN, { assignedToId: "u2" }],
    });
  });
  it("combines an owner with a status filter", () => {
    expect(buildInboxWhere("needs_reply", { ...scope, owner: "u2" })).toEqual({
      AND: [OPEN, { assignedToId: "u2" }, { awaitingReply: true }],
    });
  });

  // The broadcast-reply filter ANDs on top like the owner filter.
  it("narrows to any broadcast reply with the __any__ sentinel", () => {
    expect(buildInboxWhere("all", { ...scope, campaign: "__any__" })).toEqual({
      AND: [OPEN, { sourceCampaign: { not: null } }],
    });
  });
  it("narrows to one campaign by name", () => {
    expect(buildInboxWhere("all", { ...scope, campaign: "T2" })).toEqual({
      AND: [OPEN, { sourceCampaign: "T2" }],
    });
  });
  it("adds no campaign clause when unset or empty", () => {
    expect(buildInboxWhere("all", { ...scope, campaign: "" })).toEqual({ AND: [OPEN] });
    expect(buildInboxWhere("all", { ...scope, campaign: null })).toEqual({ AND: [OPEN] });
  });
  it("combines a campaign with an owner and a status chip", () => {
    expect(buildInboxWhere("needs_reply", { ...scope, owner: "u2", campaign: "T2" })).toEqual({
      AND: [OPEN, { assignedToId: "u2" }, { sourceCampaign: "T2" }, { awaitingReply: true }],
    });
  });
  it("resolves the 'unassigned' owner sentinel to a null assignee", () => {
    expect(buildInboxWhere("all", { ...scope, owner: "unassigned" })).toEqual({
      AND: [OPEN, { assignedToId: null }],
    });
  });
  it("turns several picked consultants into an IN", () => {
    expect(buildInboxWhere("all", { ...scope, owner: ["u2", "u3"] })).toEqual({
      AND: [OPEN, { assignedToId: { in: ["u2", "u3"] } }],
    });
  });
  it("ORs the unassigned pile together with picked consultants", () => {
    expect(buildInboxWhere("all", { ...scope, owner: ["unassigned", "u2"] })).toEqual({
      AND: [OPEN, { OR: [{ assignedToId: null }, { assignedToId: "u2" }] }],
    });
  });

  // The lead-stage filter ANDs on top like the owner and campaign filters.
  it("narrows to one lead stage", () => {
    expect(buildInboxWhere("all", { ...scope, stage: "s1" })).toEqual({
      AND: [OPEN, { lead: { statusId: "s1" } }],
    });
  });
  it("turns several picked stages into an IN", () => {
    expect(buildInboxWhere("all", { ...scope, stage: ["s1", "s2"] })).toEqual({
      AND: [OPEN, { lead: { statusId: { in: ["s1", "s2"] } } }],
    });
  });
  it("resolves the 'no_lead' stage sentinel to threads with no linked lead", () => {
    expect(buildInboxWhere("all", { ...scope, stage: ["no_lead"] })).toEqual({
      AND: [OPEN, { leadId: null }],
    });
  });
  it("ORs unlinked threads together with picked stages", () => {
    expect(buildInboxWhere("all", { ...scope, stage: ["no_lead", "s1"] })).toEqual({
      AND: [OPEN, { OR: [{ leadId: null }, { lead: { statusId: "s1" } }] }],
    });
  });
  it("adds no stage clause when nothing is picked", () => {
    expect(buildInboxWhere("all", { ...scope, stage: [] })).toEqual({ AND: [OPEN] });
    expect(buildInboxWhere("all", { ...scope, stage: null })).toEqual({ AND: [OPEN] });
  });
  it("combines a stage with an owner and a status chip", () => {
    expect(buildInboxWhere("needs_reply", { ...scope, owner: "u2", stage: "s1" })).toEqual({
      AND: [OPEN, { assignedToId: "u2" }, { lead: { statusId: "s1" } }, { awaitingReply: true }],
    });
  });
});

describe("isAwaitingReply", () => {
  const t = (s: string) => new Date(s);

  it("is false when the candidate has never written", () => {
    expect(isAwaitingReply({ lastInboundAt: null, lastMessageAt: t("2026-08-13T09:00:00Z") })).toBe(false);
  });
  it("is true when an inbound message is the newest thing on the thread", () => {
    expect(
      isAwaitingReply({ lastInboundAt: t("2026-08-13T09:00:00Z"), lastMessageAt: t("2026-08-13T09:00:00Z") }),
    ).toBe(true);
  });
  it("is false once we have replied — an outbound send bumps lastMessageAt alone", () => {
    expect(
      isAwaitingReply({ lastInboundAt: t("2026-08-13T09:00:00Z"), lastMessageAt: t("2026-08-13T09:05:00Z") }),
    ).toBe(false);
  });
  it("is true for an inbound-only thread with no lastMessageAt at all", () => {
    expect(isAwaitingReply({ lastInboundAt: t("2026-08-13T09:00:00Z"), lastMessageAt: null })).toBe(true);
  });
});

describe("canActOnConversation", () => {
  const linkedToOther = { leadOwnerIds: ["u2"], conversationAssignedToId: null, hasLead: true };
  const linkedToMe = { leadOwnerIds: ["u1"], conversationAssignedToId: null, hasLead: true };

  it("applies the lead's own edit rule when the thread is linked", () => {
    expect(canActOnConversation(access({ isBde: true }), linkedToMe, "u1")).toBe(true);
    expect(canActOnConversation(access({ isBde: true }), linkedToOther, "u1")).toBe(false);
  });

  it("lets admins and supervisors act on any linked thread", () => {
    expect(canActOnConversation(access({ isAdmin: true }), linkedToOther, "u1")).toBe(true);
    expect(canActOnConversation(access({ isSupervisor: true }), linkedToOther, "u1")).toBe(true);
  });

  // The bug this rule exists for: the mirror binds a thread to the OLDEST lead
  // on the number, which for a Meta-imported candidate is the parked duplicate
  // nobody owns — leaving the consultant who owns the live lead read-only on
  // their own candidate's thread, with the 24-hour window running down.
  it("lets the consultant act when ANY lead on the number is theirs", () => {
    const boundToUnownedDuplicate = {
      leadOwnerIds: ["u1"],
      conversationAssignedToId: null,
      hasLead: true,
    };
    expect(canActOnConversation(access({ isBde: true }), boundToUnownedDuplicate, "u1")).toBe(true);
  });

  it("still keeps a consultant out when every lead on the number is someone else's", () => {
    const conv = { leadOwnerIds: ["u2", "u3"], conversationAssignedToId: null, hasLead: true };
    expect(canActOnConversation(access({ isBde: true }), conv, "u1")).toBe(false);
  });

  // The whole identity group unassigned is not an invitation: a linked thread
  // belongs to the pipeline, and claiming it is an assignment, not a reply.
  it("does not open a linked thread to any BDE just because nobody owns the leads", () => {
    const conv = { leadOwnerIds: [], conversationAssignedToId: null, hasLead: true };
    expect(canActOnConversation(access({ isBde: true }), conv, "u1")).toBe(false);
    expect(canActOnConversation(access({ isAdmin: true }), conv, "u1")).toBe(true);
  });

  // Deliberately NOT trusted on a linked thread: it is derived from the last
  // assignment on the number, while the leads are the record of ownership.
  it("ignores the conversation's own assignee on a linked thread", () => {
    const conv = { leadOwnerIds: ["u2"], conversationAssignedToId: "u1", hasLead: true };
    expect(canActOnConversation(access({ isBde: true }), conv, "u1")).toBe(false);
  });

  it("gives an UNLINKED assigned thread to its assignee", () => {
    const conv = { leadOwnerIds: [], conversationAssignedToId: "u1", hasLead: false };
    expect(canActOnConversation(access({ isBde: true }), conv, "u1")).toBe(true);
  });

  it("keeps another consultant out of an unlinked thread that is already owned", () => {
    const conv = { leadOwnerIds: [], conversationAssignedToId: "u2", hasLead: false };
    expect(canActOnConversation(access({ isBde: true }), conv, "u1")).toBe(false);
  });

  // A stranger's first message has no lead and no owner. Locking it to admins
  // would leave exactly the messages the inbox exists to catch sitting unanswered.
  it("lets any BDE pick up an unlinked, unassigned thread", () => {
    const conv = { leadOwnerIds: [], conversationAssignedToId: null, hasLead: false };
    expect(canActOnConversation(access({ isBde: true }), conv, "u1")).toBe(true);
  });

  it("does not let a non-BDE CRM viewer act on that same thread", () => {
    const conv = { leadOwnerIds: [], conversationAssignedToId: null, hasLead: false };
    expect(canActOnConversation(access({ isCrmTeamLead: true }), conv, "u1")).toBe(false);
  });
});

describe("canViewConversation", () => {
  it("shows the thread to a consultant who owns any lead on the number", () => {
    const conv = { leadOwnerIds: ["u2", "u1"], conversationAssignedToId: "u2" };
    expect(canViewConversation(access({ isBde: true }), conv, "u1")).toBe(true);
  });

  it("keeps a consultant out of a thread for a candidate who is not theirs", () => {
    const conv = { leadOwnerIds: ["u2"], conversationAssignedToId: "u2" };
    expect(canViewConversation(access({ isBde: true }), conv, "u1")).toBe(false);
  });

  it("lets oversight roles read the whole desk", () => {
    const conv = { leadOwnerIds: ["u2"], conversationAssignedToId: "u2" };
    expect(canViewConversation(access({ isCrmTeamLead: true }), conv, "u1")).toBe(true);
  });
});

describe("canAssignConversation", () => {
  /** An unowned thread: no lead, nobody assigned. */
  const unowned = { leadOwnerIds: [], conversationAssignedToId: null, hasLead: false };

  it("lets anyone with the assign capability hand a thread over", () => {
    const conv = { leadOwnerIds: [], conversationAssignedToId: "u2", hasLead: false };
    expect(canAssignConversation(access({ canAssign: true }), conv, "u3", "u1")).toBe(true);
  });

  it("lets a BDE claim an unowned thread for themselves", () => {
    expect(canAssignConversation(access({ isBde: true }), unowned, "u1", "u1")).toBe(true);
  });

  it("does NOT let a BDE take a thread that already has an owner", () => {
    const conv = { leadOwnerIds: [], conversationAssignedToId: "u2", hasLead: false };
    expect(canAssignConversation(access({ isBde: true }), conv, "u1", "u1")).toBe(false);
  });

  it("does NOT let a BDE push work onto someone else", () => {
    expect(canAssignConversation(access({ isBde: true }), unowned, "u2", "u1")).toBe(false);
  });

  // A conversation's own assignedToId can be null on a thread that is plainly
  // somebody's, so "conversation unassigned" does not mean "unowned" — the leads
  // have to be checked too, or a BDE could quietly pull a colleague's candidate
  // onto themselves.
  it("does NOT let a BDE claim a thread whose LEAD belongs to another consultant", () => {
    const conv = { leadOwnerIds: ["u2"], conversationAssignedToId: null, hasLead: true };
    expect(canAssignConversation(access({ isBde: true }), conv, "u1", "u1")).toBe(false);
  });

  // Read across the group: one unowned duplicate row must not make a candidate
  // who plainly belongs to a colleague look unclaimed.
  it("does NOT let a BDE claim a thread when a SIBLING lead on the number is owned", () => {
    const conv = { leadOwnerIds: ["u2"], conversationAssignedToId: null, hasLead: true };
    expect(canAssignConversation(access({ isBde: true }), conv, "u1", "u1")).toBe(false);
  });

  it("still lets a BDE claim a thread whose lead is theirs but unassigned on the conversation", () => {
    const conv = { leadOwnerIds: ["u1"], conversationAssignedToId: null, hasLead: true };
    expect(canAssignConversation(access({ isBde: true }), conv, "u1", "u1")).toBe(true);
  });

  it("still lets a BDE claim a lead-linked thread nobody owns", () => {
    const conv = { leadOwnerIds: [], conversationAssignedToId: null, hasLead: true };
    expect(canAssignConversation(access({ isBde: true }), conv, "u1", "u1")).toBe(true);
  });
});
