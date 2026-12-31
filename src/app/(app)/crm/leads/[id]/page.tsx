import { COUNSELLED_STATUS_CODE, isAgreedNextStep, missingDetails } from "@/lib/crm-qualified";
import type { Prisma } from "@prisma/client";
import Link from "next/link";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { TopBar } from "@/components/TopBar";
import { prisma } from "@/lib/prisma";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess, canEditLead, canAddTask, canAddNote, visibleTasksWhere } from "@/lib/crm-rbac";
import { WA_UI_ADMIN_ONLY, canSeePage, isCrmLeadsOnly } from "@/lib/rbac";
import { canSeeLeadInstagram } from "@/lib/ig/access";
import { AGREEMENTS_PAGE } from "@/lib/esign/requests";
import { recordLeadOpenedOncePerDay } from "@/lib/crm-activity";
import {
  leadRowInclude,
  serializeLead,
  noteInclude,
  serializeNote,
  activityInclude,
  serializeActivity,
  getAssignableBdes,
  taskInclude,
  serializeTask,
  taskOrderBy,
} from "@/lib/crm-leads";
import { isEmailConfigured } from "@/lib/mailer";
import { listMessageTemplates } from "@/lib/crm-message-templates";
import { STUDY_ABROAD_EVENT } from "@/lib/crm-webhook";
import { previewTaskReminders } from "@/lib/crm-task-reminders-engine";
import { TASK_TYPES } from "@/lib/crm";
import { activeQualityReasons } from "@/lib/crm-lead-quality-data";
import { loadLeadReferral } from "@/lib/crm-referral";
import { siteBaseUrlFromHeaders } from "@/lib/site-url";
import { partyViewerAccess } from "@/lib/invoices/server";
import { leadEnrollment } from "@/lib/crm-enrollment";
import { leadWaDetails } from "@/lib/crm-wa-chase-data";
import { callSummary } from "@/lib/call-recording";
import { canReviewCalls } from "@/lib/call-recording-data";
import { LeadDetail } from "./client";

export const dynamic = "force-dynamic";

// Activities shown directly as note cards (NOTE_*) or that are passive
// (LEAD_OPENED) are excluded from the center Timeline; the full set lives in
// the admin History tab.
const TIMELINE_EXCLUDE = ["LEAD_OPENED", "NOTE_ADDED", "OVERSIGHT_NOTE_ADDED", "NOTE_EDITED", "NOTE_DELETED"];

export default async function LeadDetailPage({ params }: { params: { id: string } }) {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) redirect("/login");

  const access = await getCrmAccess(userId, perms);
  if (!access.canViewLeads) {
    return (
      <>
        <TopBar title="Lead" subtitle="CRM" />
        <div className="p-margin">
          <div className="rounded-xl border border-outline-variant bg-surface-container-lowest p-lg text-on-surface-variant">
            You don&apos;t have access to the CRM.
          </div>
        </div>
      </>
    );
  }

  const lead = await prisma.lead.findUnique({ where: { id: params.id }, include: leadRowInclude });
  if (!lead) notFound();

  // The DMs tab appears only on a lead that came from (or was matched by) an
  // Instagram or Messenger DM, and only for someone allowed to read that
  // conversation. It is named after the channel(s) the DMs came on.
  const dmChannels = canSeeLeadInstagram(access, perms, lead, userId)
    ? (
        await prisma.igContact.findMany({ where: { leadId: lead.id }, distinct: ["channel"], select: { channel: true } })
      ).map((c) => c.channel)
    : [];
  const dmTabLabel = [
    dmChannels.includes("instagram") ? "Instagram" : null,
    dmChannels.includes("messenger") ? "Messenger" : null,
  ]
    .filter(Boolean)
    .join(" & ");

  const [notes, activities, tasks, statuses, sources, services, qualifications, subStatuses, bdes, parties, emailConfigured, templates, qualityReasons] = await Promise.all([
    prisma.leadNote.findMany({ where: { leadId: params.id }, orderBy: { createdAt: "desc" }, include: noteInclude }),
    prisma.leadActivity.findMany({
      where: { leadId: params.id, type: { notIn: TIMELINE_EXCLUDE } },
      orderBy: { occurredAt: "desc" },
      take: 200,
      include: activityInclude,
    }),
    prisma.crmTask.findMany({
      where: { leadId: params.id, ...visibleTasksWhere(access, userId) },
      orderBy: taskOrderBy,
      include: taskInclude,
    }),
    prisma.crmLeadStatus.findMany({
      where: { active: true },
      orderBy: [{ displayOrder: "asc" }, { label: "asc" }],
      select: { id: true, code: true, label: true, kind: true, color: true },
    }),
    prisma.leadPulseSource.findMany({
      where: { active: true },
      orderBy: [{ displayOrder: "asc" }, { label: "asc" }],
      select: { id: true, label: true },
    }),
    prisma.service.findMany({ where: { isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    prisma.crmQualification.findMany({
      where: { active: true },
      orderBy: [{ displayOrder: "asc" }, { label: "asc" }],
      select: { id: true, label: true },
    }),
    prisma.crmLeadSubStatus.findMany({
      where: { active: true },
      orderBy: [{ displayOrder: "asc" }, { label: "asc" }],
      select: { id: true, label: true, group: true, color: true },
    }),
    getAssignableBdes(),
    prisma.party.findMany({
      where: { group: "Candidate", isActive: true },
      orderBy: { name: "asc" },
      select: { id: true, name: true, phone: true },
    }),
    isEmailConfigured(),
    listMessageTemplates({ activeOnly: true }),
    activeQualityReasons(),
  ]);

  // Best-effort: record that this user opened the lead (once per day).
  await recordLeadOpenedOncePerDay(params.id, userId);

  // The same candidate's other records — sharing this lead's email, either of
  // its phone numbers (each side's primary or alternate), or its candidate
  // record. A flagged duplicate shows exactly which record(s) it matches, and a
  // re-enrollment or a reassigned lead shows who worked her before and what
  // they wrote, so she never has to tell the story twice.
  const phones = [lead.phoneE164, lead.altPhoneE164].filter((p): p is string => !!p);
  const dupOr: Prisma.LeadWhereInput[] = [];
  if (lead.emailKey) dupOr.push({ emailKey: lead.emailKey });
  if (phones.length) dupOr.push({ phoneE164: { in: phones } }, { altPhoneE164: { in: phones } });
  if (lead.partyId) dupOr.push({ partyId: lead.partyId });
  const dupRows = dupOr.length
    ? await prisma.lead.findMany({
        where: { id: { not: lead.id }, OR: dupOr },
        orderBy: { createdAt: "asc" },
        take: 25,
        select: {
          id: true,
          candidateName: true,
          email: true,
          phone: true,
          emailKey: true,
          phoneE164: true,
          altPhoneE164: true,
          partyId: true,
          createdAt: true,
          source: { select: { label: true } },
          service: { select: { name: true } },
          status: { select: { label: true, color: true } },
          assignedTo: { select: { username: true, leadPulseRole: { select: { displayName: true } } } },
        },
      })
    : [];
  const duplicates = dupRows.map((d) => {
    const on: string[] = [];
    if (lead.emailKey && d.emailKey === lead.emailKey) on.push("email");
    if ((d.phoneE164 && phones.includes(d.phoneE164)) || (d.altPhoneE164 && phones.includes(d.altPhoneE164))) {
      on.push("phone");
    }
    if (lead.partyId && d.partyId === lead.partyId) on.push("candidate record");
    return {
      id: d.id,
      candidateName: d.candidateName,
      email: d.email,
      phone: d.phone,
      createdAt: d.createdAt.toISOString(),
      source: d.source?.label ?? null,
      service: d.service?.name ?? null,
      owner: d.assignedTo?.leadPulseRole?.displayName ?? d.assignedTo?.username ?? null,
      status: { label: d.status.label, color: d.status.color },
      matchedOn: on.join(" + "),
    };
  });
  // What was written about her on those records — newest first, a handful.
  const storyNotes = dupRows.length
    ? (
        await prisma.leadNote.findMany({
          where: { leadId: { in: dupRows.map((d) => d.id) } },
          orderBy: { createdAt: "desc" },
          take: 6,
          select: {
            id: true,
            leadId: true,
            body: true,
            createdAt: true,
            author: { select: { username: true, leadPulseRole: { select: { displayName: true } } } },
          },
        })
      ).map((n) => ({
        id: n.id,
        leadId: n.leadId,
        body: n.body,
        createdAt: n.createdAt.toISOString(),
        author: n.author?.leadPulseRole?.displayName ?? n.author?.username ?? null,
        service: dupRows.find((d) => d.id === n.leadId)?.service?.name ?? null,
      }))
    : [];

  // Someone who only sees their own tasks mustn't read everyone else's off the
  // Timeline either: drop the task entries (created / completed / edited …) for
  // tasks that aren't theirs. Entries for a task since deleted go with them.
  const ownTaskIds = new Set(tasks.map((t) => t.id));
  const timeline = access.ownTasksOnly
    ? activities.filter((a) => {
        if (!a.type.startsWith("TASK_")) return true;
        const meta = a.metadata && typeof a.metadata === "object" ? (a.metadata as Record<string, unknown>) : null;
        return typeof meta?.taskId === "string" && ownTaskIds.has(meta.taskId);
      })
    : activities;

  // Calls from the BDEs' work phones. Everyone sees that a call happened; only
  // its BDE and the people who review calls can play it. An unlinked call
  // counts too: the lead may have been added after they spoke.
  const phoneCalls = await prisma.phoneCall.findMany({
    where: {
      OR: [{ leadId: lead.id }, ...(phones.length ? [{ leadId: null, phoneE164: { in: phones } }] : [])],
    },
    orderBy: { startedAt: "desc" },
    take: 100,
    include: { user: { select: { username: true, leadPulseRole: { select: { displayName: true } } } } },
  });
  const reviewsCalls = canReviewCalls(access, perms);
  const phoneCallRows = phoneCalls.map((c) => ({
    id: c.id,
    type: "PHONE_CALL",
    summary: callSummary(c),
    note: null,
    recordingUrl:
      c.status === "uploaded" && (reviewsCalls || c.userId === userId) ? `/api/crm/call-recordings/${c.id}/audio` : null,
    actorName: c.user.leadPulseRole?.displayName ?? c.user.username,
    occurredAt: c.startedAt.toISOString(),
  }));

  const masters = {
    statuses,
    sources,
    services: services.map((s) => ({ id: s.id, label: s.name })),
    qualifications,
    subStatuses,
    qualityReasons,
    bdes,
    parties: parties.map((p) => ({ id: p.id, label: p.name, phone: p.phone })),
  };

  // Study-abroad WhatsApp button: shown only for a study-abroad service on an
  // assigned lead, to someone allowed to act on it. `alreadySent` seeds the
  // button's "sent" state (the assigned consultant can only introduce once).
  const saEligible =
    !!lead.service?.isStudyAbroad && !!lead.assignedToId && canEditLead(access, lead, userId);
  const studyAbroad = {
    eligible: saEligible,
    // Only a *delivered* row counts as "sent" — a failed one leaves the button
    // active so the consultant can re-fire it (enqueueStudyAbroadWebhook retries
    // a failed pairing rather than dead-ending).
    alreadySent:
      saEligible &&
      (await prisma.crmWebhookDelivery.count({
        where: { leadId: lead.id, assigneeUserId: lead.assignedToId, event: STUDY_ABROAD_EVENT, status: "sent" },
      })) > 0,
  };

  // What an auto-reminder would send for this lead, per task type. Computed
  // here so the composer can show it before the consultant commits — arming is
  // the only moment anybody looks at it.
  const taskReminders = await previewTaskReminders(lead.id, TASK_TYPES);

  // The lead's own referral link and the leads it brought in, plus who referred
  // this lead, if anyone.
  const referral = await loadLeadReferral(lead, siteBaseUrlFromHeaders(headers()));

  // The candidate's payments and invoices: Finance, the lead's own BDE, CRM
  // supervisors and the candidate's Ops person (src/lib/invoices/server.ts).
  const canSeeTransactions = lead.partyId ? (await partyViewerAccess(userId, perms, lead.partyId)) !== null : false;

  // Where Finance is with the enrollment (Pending Finance, sent back, verified).
  // Finance's internal hand-offs (who checked it, the manager's return note)
  // stay out of the page data the BDE's browser receives.
  const enrollment = lead.status.code === "enrolled" ? await leadEnrollment(lead.id).then((e) => (e ? { ...e, checkedByName: null, returnNote: null } : null)) : null;

  // What the WhatsApp details auto-ask filled or suggests, for the chips and
  // the Use / Dismiss box. Best-effort: never stops the page loading.
  const waDetails = await leadWaDetails(lead.id).catch(() => null);

  // The reminder under the status band. `tasks` holds everything an editor may see.
  const counselledAt = lead.subStatusSince;
  const counsellingMissing =
    lead.subStatus?.code === COUNSELLED_STATUS_CODE && counselledAt
      ? missingDetails({
          hasService: !!lead.serviceId,
          hasQualification: !!lead.qualificationId,
          hasNextStep: tasks.some((t) => isAgreedNextStep({ dueAt: t.dueAt, createdAt: t.createdAt, byPerson: !!t.createdById }, counselledAt)),
        })
      : null;

  return (
    <>
      <TopBar
        title={lead.candidateName}
        subtitle="Lead"
        action={
          <Link
            href="/crm/leads"
            className="inline-flex items-center gap-xs h-9 px-md rounded-lg border border-outline-variant text-on-surface-variant text-label-sm font-semibold hover:bg-surface-container-low transition"
          >
            <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
              arrow_back
            </span>
            All leads
          </Link>
        }
      />
      <div className="p-margin">
        <LeadDetail
          lead={serializeLead(lead)}
          notes={notes.map(serializeNote)}
          timeline={[...timeline.map((a) => serializeActivity(a, { includeMetadata: false })), ...phoneCallRows]}
          tasks={tasks.map(serializeTask)}
          duplicates={duplicates}
      storyNotes={storyNotes}
          masters={masters}
          canEdit={canEditLead(access, lead, userId)}
          emailConfigured={emailConfigured}
          templates={templates}
          studyAbroad={studyAbroad}
          taskReminders={taskReminders}
          referral={referral}
          enrollment={enrollment}
          waDetails={waDetails}
          counsellingMissing={counsellingMissing}
          access={{
            isAdmin: access.isAdmin,
            canAssign: access.canAssign,
            canViewHistory: access.canViewHistory,
            canSeeWhatsApp: (!WA_UI_ADMIN_ONLY || access.isAdmin) && !isCrmLeadsOnly(perms),
            canSeeInstagram: dmChannels.length > 0,
            instagramTabLabel: dmTabLabel || "Instagram",
            canReEnroll: access.canReEnroll,
            canAddTask: canAddTask(access, lead, userId),
            canAddNote: canAddNote(access, lead, userId),
            canUnenroll: access.canUnenroll,
            canSendAgreements: !!perms && canSeePage(perms, AGREEMENTS_PAGE),
            canSeeTransactions,
            userId,
          }}
        />
      </div>
    </>
  );
}
