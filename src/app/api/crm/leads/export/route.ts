import { NextResponse } from "next/server";
import * as XLSX from "xlsx";
import { prisma } from "@/lib/prisma";
import { withApiHandler } from "@/lib/api";
import { unauthorized, forbidden } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { leadTemperatureMeta, qualificationText, daysInStatus } from "@/lib/crm";
import { qualityBucket, qualityBucketLabel } from "@/lib/crm-lead-quality";
import { countryCodeFor } from "@/lib/countries";
import {
  buildLeadWhere,
  leadFilterParamsFromQuery,
  leadSortFromQuery,
  leadOrderBy,
  leadRowInclude,
  serializeLead,
} from "@/lib/crm-leads";

export const dynamic = "force-dynamic";
export const runtime = "nodejs"; // xlsx + Buffer

const MAX_ROWS = 50000; // safety cap

// GET /api/crm/leads/export — download the *filtered* leads as an .xlsx.
// Accepts the same query params as the leads list, so the export always matches
// what the user is currently looking at.
export const GET = withApiHandler(async (req: Request) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!access.canViewLeads) throw forbidden();

  const sp = new URL(req.url).searchParams;
  const where = buildLeadWhere(leadFilterParamsFromQuery(sp, { isBde: access.isBde, userId, canSeeQualified: access.canBulkStatus }));

  const rows = await prisma.lead.findMany({
    where,
    orderBy: leadOrderBy(leadSortFromQuery(sp)),
    take: MAX_ROWS,
    include: leadRowInclude,
  });

  const now = new Date();
  const data = rows.map((r) => {
    const l = serializeLead(r);
    return {
      Created: new Date(l.createdAt).toLocaleString("en-IN"),
      Source: l.source?.label ?? "",
      Campaign: l.campaign ?? "",
      // "Stage" is the pipeline position; "Status" the cross-stage state. Both
      // ship, because a report that has one without the other can't answer
      // "who is waiting on an English test inside Follow-Up".
      Stage: l.status.label,
      Status: l.subStatus?.label ?? "",
      "Days In Status": daysInStatus(l.subStatusSince) ?? "",
      Temperature: leadTemperatureMeta(l.temperature)?.label ?? "",
      // The rating, or which unrated pile the lead is in ("Not rated (overdue)").
      Quality: qualityBucketLabel(
        qualityBucket(
          { qualityRating: l.quality.rating, qualityDueAt: l.quality.dueAt, assignedToId: l.assignedTo?.id ?? null, statusCode: l.status.code },
          now,
        ),
      ),
      "Quality Reason": l.quality.reason?.label ?? "",
      "Quality Note": l.quality.note ?? "",
      Candidate: l.candidateName,
      Email: l.email ?? "",
      Phone: l.phone ?? "",
      "Alt Phone": l.altPhone ?? "",
      DOB: l.dob ?? "",
      Age: l.age ?? "",
      Country: l.country ?? "",
      // Derived ISO alpha-2 code (AU, IN, …); "" when the country is blank or unresolved.
      "Country Code": countryCodeFor(l.country ?? ""),
      "Study Destination": l.studyDestination ?? "",
      Service: l.service?.name ?? "",
      Qualification: qualificationText(l.qualification?.label, l.qualificationOther) ?? "",
      Experience: l.experienceText ?? (l.experienceYears != null ? `${l.experienceYears} yrs` : ""),
      Consultant: l.assignedTo?.name ?? "",
      Assigned: l.assignedAt ? new Date(l.assignedAt).toLocaleString("en-IN") : "",
    };
  });

  const ws = XLSX.utils.json_to_sheet(data, {
    header: ["Created", "Source", "Campaign", "Stage", "Status", "Days In Status", "Temperature", "Quality", "Quality Reason", "Quality Note", "Candidate", "Email", "Phone", "Alt Phone", "DOB", "Age", "Country", "Country Code", "Study Destination", "Service", "Qualification", "Experience", "Consultant", "Assigned"],
  });
  // Reasonable column widths.
  ws["!cols"] = [
    { wch: 20 }, { wch: 14 }, { wch: 22 }, { wch: 14 }, { wch: 38 }, { wch: 13 }, { wch: 12 }, { wch: 22 }, { wch: 28 }, { wch: 30 }, { wch: 22 },
    { wch: 26 }, { wch: 16 }, { wch: 16 }, { wch: 12 }, { wch: 6 }, { wch: 16 }, { wch: 6 }, { wch: 18 }, { wch: 22 }, { wch: 16 }, { wch: 22 }, { wch: 18 }, { wch: 20 },
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Leads");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  const body = new Uint8Array(buf);

  const stamp = new Date().toISOString().slice(0, 10);
  return new NextResponse(body, {
    status: 200,
    headers: {
      "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "content-disposition": `attachment; filename="leads-${stamp}.xlsx"`,
      "cache-control": "no-store",
    },
  });
});
