import { redirect } from "next/navigation";
import { TopBar } from "@/components/TopBar";
import { DateFilter } from "@/components/DateFilter";
import { prisma } from "@/lib/prisma";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess, CANDIDATE_REFERRAL_SOURCE_CODE } from "@/lib/crm-rbac";
import {
  buildLeadWhere,
  leadOrderBy,
  leadRowInclude,
  serializeLead,
  getAssignableBdes,
  countNewLeadsAssignedTo,
  leadFilterParamsFromQuery,
  leadSortFromQuery,
} from "@/lib/crm-leads";
import { isEmailConfigured } from "@/lib/mailer";
import { listMessageTemplates } from "@/lib/crm-message-templates";
import { handoverPrefill } from "@/lib/crm-handover-data";
import { LeadsToolbar, LeadsTable } from "./client";
import { RotationStrip } from "./rotation-strip";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;

type SP = { [k: string]: string | string[] | undefined };

function str(sp: SP, k: string): string | undefined {
  const v = sp[k];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

export default async function LeadsPage({ searchParams }: { searchParams: SP }) {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) redirect("/login");

  const access = await getCrmAccess(userId, perms);
  if (!access.canViewLeads) {
    return (
      <>
        <TopBar title="Leads" subtitle="CRM" />
        <div className="p-margin">
          <div className="rounded-xl border border-outline-variant bg-surface-container-lowest p-lg text-on-surface-variant">
            You don&apos;t have access to the CRM. Ask an administrator to grant you the Leads page.
          </div>
        </div>
      </>
    );
  }

  const requestedPage = Math.max(1, parseInt(str(searchParams, "page") || "1", 10) || 1);
  const sort = leadSortFromQuery(searchParams);
  const filters = leadFilterParamsFromQuery(searchParams, { isBde: access.isBde, userId, canSeeQualified: access.canBulkStatus });
  const where = buildLeadWhere(filters);

  // Clamp the page against the result size so a stale `page` (e.g. left over
  // after narrowing the date range) never renders an empty out-of-range page.
  const total = await prisma.lead.count({ where });
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(requestedPage, totalPages);

  const [rows, statuses, sources, services, qualifications, subStatuses, bdes, campaignGroups, countryGroups, destinationGroups, emailConfigured, emailTemplates] = await Promise.all([
    prisma.lead.findMany({
      where,
      orderBy: leadOrderBy(sort),
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: leadRowInclude,
    }),
    prisma.crmLeadStatus.findMany({
      where: { active: true },
      orderBy: [{ displayOrder: "asc" }, { label: "asc" }],
      select: { id: true, code: true, label: true, kind: true, color: true },
    }),
    prisma.leadPulseSource.findMany({
      where: { active: true },
      orderBy: [{ displayOrder: "asc" }, { label: "asc" }],
      select: { id: true, label: true, code: true },
    }),
    prisma.service.findMany({
      where: { isActive: true },
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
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
    prisma.lead.groupBy({
      by: ["campaign"],
      where: { campaign: { not: null } },
      orderBy: { campaign: "asc" },
    }),
    prisma.lead.groupBy({
      by: ["country"],
      where: { country: { not: null } },
      orderBy: { country: "asc" },
    }),
    prisma.lead.groupBy({
      by: ["studyDestination"],
      where: { studyDestination: { not: null } },
      orderBy: { studyDestination: "asc" },
    }),
    isEmailConfigured(),
    listMessageTemplates({ channel: "email", activeOnly: true }),
  ]);

  // Fresh leads assigned to the signed-in BDE — drives the "My new leads" chip
  // count (only the BDE's own queue matters; 0 for non-assignees).
  const newLeadsCount = access.isBde ? await countNewLeadsAssignedTo(userId) : 0;
  // A handover's "Create lead" lands here with ?handover=<id>: open New lead pre-filled.
  const handoverId = str(searchParams, "handover");
  const prefill = handoverId && access.canCreateLeads ? await handoverPrefill(handoverId, userId) : null;

  const masters = {
    statuses,
    sources: sources.map((s) => ({ id: s.id, label: s.label })),
    // The source whose leads name a referring candidate ("Referred by").
    referralSourceId: sources.find((s) => s.code === CANDIDATE_REFERRAL_SOURCE_CODE)?.id ?? null,
    services: services.map((s) => ({ id: s.id, label: s.name })),
    qualifications,
    subStatuses,
    bdes,
    campaigns: campaignGroups.map((g) => g.campaign).filter((c): c is string => !!c),
    countries: countryGroups.map((g) => g.country).filter((c): c is string => !!c),
    studyDestinations: destinationGroups.map((g) => g.studyDestination).filter((c): c is string => !!c),
  };
  // Kept out of the lead rows themselves, so consultants' pages never carry it.
  const qualifiedOn: Record<string, string> = {};
  if (access.canBulkStatus) {
    const q = await prisma.crmQualifiedLead.findMany({ where: { leadId: { in: rows.map((r) => r.id) } }, select: { leadId: true, qualifiedAt: true } });
    for (const x of q) qualifiedOn[x.leadId] = x.qualifiedAt.toISOString();
  }
  const accessProps = {
    canCreate: access.canCreateLeads,
    referralLeadsOnly: access.referralLeadsOnly,
    canAssign: access.canAssign,
    canBulkImport: access.canBulkImport,
    canBulkEmail: access.canBulkEmail,
    canBulkStatus: access.canBulkStatus,
    emailConfigured,
    isAdmin: access.isAdmin,
    isBde: access.isBde,
    userId,
    newLeadsCount,
  };

  return (
    <>
      <TopBar
        title="Leads"
        subtitle={
          filters.assignedFrom
            ? `${total} lead${total === 1 ? "" : "s"} assigned on ${filters.assignedFrom.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })}`
            : `${total} lead${total === 1 ? "" : "s"}`
        }
        action={
          <div className="flex items-center gap-base">
            <DateFilter />
            <LeadsToolbar masters={masters} access={accessProps} prefill={prefill} />
          </div>
        }
      />
      <div className="p-margin space-y-lg">
        {access.canAssign && <RotationStrip />}
        <LeadsTable
          leads={rows.map(serializeLead)}
          total={total}
          page={page}
          pageSize={PAGE_SIZE}
          masters={masters}
          access={accessProps}
          templates={emailTemplates}
          qualifiedOn={qualifiedOn}
        />
      </div>
    </>
  );
}
