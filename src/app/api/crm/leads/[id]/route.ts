import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { withApiHandler } from "@/lib/api";
import { unauthorized, forbidden, notFound, badRequest, unprocessable, conflict } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess, canAddNote, canEditLead } from "@/lib/crm-rbac";
import { recordLeadActivity } from "@/lib/crm-activity";
import { recordAudit } from "@/lib/audit";
import { normalizePhone, computeDedupeKey, emailKeyOf, LEAD_TEMPERATURE_VALUES, QUALIFICATION_OTHER_MAX } from "@/lib/crm";
import { parseDobInput } from "@/lib/age";
import {
  leadRowInclude,
  serializeLead,
  isActionOnlyStatus,
  isCentralisedStatus,
  resolveQualificationOther,
} from "@/lib/crm-leads";
import { openRemarketingCampaign, stopRemarketingCampaigns } from "@/lib/crm-remarketing";
import { syncPipelineToLeadStatus } from "@/lib/crm-enroll";
import { leadEnrollment } from "@/lib/crm-enrollment";
import { REMARKETING_STATUS_CODE } from "@/lib/crm-reinquiry";
import { assignLeadTo } from "@/lib/crm-assign";
import { QualityInputSchema, resolveQualityChange, type QualityChange } from "@/lib/crm-lead-quality-data";
import { entersParking, REMARKETING_NOTE_MAX } from "@/lib/crm-remarketing-rule";
import { assertMayPark } from "@/lib/crm-remarketing-rule-data";
import { QUALITY_GATE_MESSAGE, QUALITY_REQUIRED_CODE, qualityGate } from "@/lib/crm-lead-quality";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

// ── GET /api/crm/leads/[id] ─────────────────────────────────────────────────
export const GET = withApiHandler(async (_req: Request, { params }: Ctx) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!access.canViewLeads) throw forbidden();

  const lead = await prisma.lead.findUnique({ where: { id: params.id }, include: leadRowInclude });
  if (!lead) throw notFound();
  // Where Finance is with the enrollment, as the web lead page shows it, so the
  // app can show it too and let the BDE fix one Finance sent back.
  const enrollment = lead.status.code === "enrolled" ? await leadEnrollment(lead.id) : null;
  return NextResponse.json({
    lead: serializeLead(lead),
    canEdit: canEditLead(access, lead, userId),
    canAddNote: canAddNote(access, lead, userId),
    // Whoever may reverse an enrollment may also date one in an earlier month (as on the web).
    canBackdate: access.canUnenroll,
    // The web lead page's "Assign / reassign" control, so the app can offer it
    // too (POST /api/crm/leads/[id]/assign checks the same flag).
    canAssign: access.canAssign,
    enrollment: enrollment
      ? {
          status: enrollment.status,
          exception: enrollment.exception,
          exceptionNote: enrollment.exceptionNote,
          financeNote: enrollment.financeNote,
          fields: enrollment.fields,
          verifiedAt: enrollment.verifiedAt,
          invoiceNumber: enrollment.invoice?.number ?? null,
        }
      : null,
  });
});

// ── PATCH /api/crm/leads/[id] — edit fields / change status ─────────────────
const PatchSchema = z.object({
  candidateName: z.string().trim().min(1).max(200).optional(),
  email: z.string().trim().max(200).nullable().optional(),
  phone: z.string().trim().max(60).nullable().optional(),
  altPhone: z.string().trim().max(60).nullable().optional(),
  sourceId: z.string().nullable().optional(),
  serviceId: z.string().nullable().optional(),
  qualificationId: z.string().nullable().optional(),
  // Free text for the "Others" qualification; "" / null clears it. Only kept
  // while the lead's qualification IS "Others" — see below.
  qualificationOther: z.string().trim().max(QUALIFICATION_OTHER_MAX).nullable().optional(),
  statusId: z.string().optional(),
  /** Cross-stage status. "" / null clears it back to no status. */
  subStatusId: z.string().nullable().optional(),
  partyId: z.string().nullable().optional(),
  // Official date of birth as YYYY-MM-DD; "" / null clears it (age is derived).
  dob: z.preprocess(
    (v) => (v === "" ? null : v),
    z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date of birth must be YYYY-MM-DD").nullable().optional(),
  ),
  // Nursing experience in years (0 = fresher); "" / null clears it.
  experienceYears: z.preprocess(
    (v) => (v === "" ? null : v),
    z.number().min(0).max(60).nullable().optional(),
  ),
  // Experience as the candidate put it ("2 yrs ICU, Aster Medcity"); "" / null clears it.
  experienceText: z.string().trim().max(120).nullable().optional(),
  country: z.string().trim().max(100).nullable().optional(),
  studyDestination: z.string().trim().max(100).nullable().optional(),
  // Hot / Warm / Cold rating; "" / null clears it.
  temperature: z.preprocess(
    (v) => (v === "" ? null : v),
    z.enum(LEAD_TEMPERATURE_VALUES as [string, ...string[]]).nullable().optional(),
  ),
  extra: z.record(z.string()).nullable().optional(),
  /** The candidate asked us not to share their progress with Meta. */
  metaShareOptOut: z.boolean().optional(),
  /**
   * Lead quality (see crm-lead-quality.ts). Sent alone by the rating band, or
   * together with `statusId` by the close dialog, so closing a lead and rating
   * it is one request that passes the quality gate below.
   */
  quality: QualityInputSchema.optional(),
  /** Why the lead is being parked (see crm-remarketing-rule.ts). Saved as a note; ignored on any other move. */
  stageNote: z.string().trim().max(REMARKETING_NOTE_MAX).optional(),
});

const FIELD_LABELS: Record<string, string> = {
  candidateName: "Name",
  email: "Email",
  phone: "Phone",
  altPhone: "Alternative phone",
  sourceId: "Source",
  serviceId: "Service",
  qualificationId: "Qualification",
  subStatusId: "Status",
  qualificationOther: "Qualification (other)",
  dob: "Date of birth",
  experienceYears: "Experience (years)",
  experienceText: "Experience",
  country: "Country",
  studyDestination: "Study Destination",
  temperature: "Temperature",
  extra: "Extra info",
  metaShareOptOut: "Don't share with Meta",
};

export const PATCH = withApiHandler(async (req: Request, { params }: Ctx) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);

  const existing = await prisma.lead.findUnique({
    where: { id: params.id },
    include: {
      status: { select: { id: true, label: true, code: true } },
      subStatus: { select: { label: true } },
    },
  });
  if (!existing) throw notFound();
  if (!canEditLead(access, existing, userId)) throw forbidden();

  const body = await req.json().catch(() => null);
  const d = PatchSchema.parse(body);

  // coerce "" → null for clearable string fields
  const clean = <T extends string | null | undefined>(v: T): string | null | undefined =>
    v === "" ? null : v;

  const update: Record<string, unknown> = {};
  const fieldDiff: Record<string, { from: unknown; to: unknown }> = {};

  if (d.candidateName !== undefined && d.candidateName !== existing.candidateName) {
    update.candidateName = d.candidateName;
    fieldDiff.candidateName = { from: existing.candidateName, to: d.candidateName };
  }
  if (d.email !== undefined && clean(d.email) !== existing.email) {
    update.email = clean(d.email);
    fieldDiff.email = { from: existing.email, to: clean(d.email) };
  }
  if (d.phone !== undefined && clean(d.phone) !== existing.phone) {
    update.phone = clean(d.phone);
    fieldDiff.phone = { from: existing.phone, to: clean(d.phone) };
  }
  if (d.altPhone !== undefined && clean(d.altPhone) !== existing.altPhone) {
    update.altPhone = clean(d.altPhone);
    fieldDiff.altPhone = { from: existing.altPhone, to: clean(d.altPhone) };
  }
  if (d.sourceId !== undefined && clean(d.sourceId) !== existing.sourceId) {
    update.sourceId = clean(d.sourceId);
    fieldDiff.sourceId = { from: existing.sourceId, to: clean(d.sourceId) };
  }
  if (d.serviceId !== undefined && clean(d.serviceId) !== existing.serviceId) {
    update.serviceId = clean(d.serviceId);
    fieldDiff.serviceId = { from: existing.serviceId, to: clean(d.serviceId) };
  }
  if (d.qualificationId !== undefined && clean(d.qualificationId) !== existing.qualificationId) {
    update.qualificationId = clean(d.qualificationId);
    fieldDiff.qualificationId = { from: existing.qualificationId, to: clean(d.qualificationId) };
  }
  // The free-text detail is resolved against whichever qualification the lead
  // ENDS UP on, so a move off "Others" clears it even when this request never
  // mentions the text — otherwise a lead corrected from Others (MBA) to BSN
  // would keep exporting "MBA" forever.
  if (d.qualificationOther !== undefined || update.qualificationId !== undefined) {
    const nextQualificationId =
      update.qualificationId !== undefined
        ? (update.qualificationId as string | null)
        : existing.qualificationId;
    const nextOther = await resolveQualificationOther(
      nextQualificationId,
      d.qualificationOther !== undefined ? clean(d.qualificationOther) : existing.qualificationOther,
    );
    if (nextOther !== existing.qualificationOther) {
      update.qualificationOther = nextOther;
      fieldDiff.qualificationOther = { from: existing.qualificationOther, to: nextOther };
    }
  }
  if (d.dob !== undefined) {
    const nextDob = parseDobInput(d.dob); // Date | null (date-only)
    const prevStr = existing.dob ? existing.dob.toISOString().slice(0, 10) : null;
    const nextStr = nextDob ? nextDob.toISOString().slice(0, 10) : null;
    if (nextStr !== prevStr) {
      update.dob = nextDob;
      fieldDiff.dob = { from: prevStr, to: nextStr };
    }
  }
  if (d.experienceYears !== undefined) {
    const prev = existing.experienceYears != null ? Number(existing.experienceYears) : null;
    // One decimal place, as the column stores it ("1 yr 4 months" → 1.3).
    const next = d.experienceYears == null ? null : Math.round(d.experienceYears * 10) / 10;
    if (next !== prev) {
      update.experienceYears = next;
      fieldDiff.experienceYears = { from: prev == null ? null : String(prev), to: next == null ? null : String(next) };
    }
  }
  if (d.experienceText !== undefined && clean(d.experienceText) !== existing.experienceText) {
    update.experienceText = clean(d.experienceText);
    fieldDiff.experienceText = { from: existing.experienceText, to: clean(d.experienceText) };
  }
  if (d.country !== undefined && clean(d.country) !== existing.country) {
    update.country = clean(d.country);
    fieldDiff.country = { from: existing.country, to: clean(d.country) };
  }
  if (d.studyDestination !== undefined && clean(d.studyDestination) !== existing.studyDestination) {
    update.studyDestination = clean(d.studyDestination);
    fieldDiff.studyDestination = { from: existing.studyDestination, to: clean(d.studyDestination) };
  }
  if (d.temperature !== undefined && clean(d.temperature) !== existing.temperature) {
    update.temperature = clean(d.temperature);
    fieldDiff.temperature = { from: existing.temperature, to: clean(d.temperature) };
  }
  if (d.metaShareOptOut !== undefined && d.metaShareOptOut !== existing.metaShareOptOut) {
    update.metaShareOptOut = d.metaShareOptOut;
    fieldDiff.metaShareOptOut = { from: existing.metaShareOptOut, to: d.metaShareOptOut };
  }
  if (d.extra !== undefined) {
    const next = d.extra ?? null;
    const prev = (existing.extra as Record<string, string> | null) ?? null;
    if (JSON.stringify(next) !== JSON.stringify(prev)) {
      // Prisma needs JsonNull (not undefined) to actually clear a nullable Json column.
      update.extra = next === null ? Prisma.JsonNull : next;
      fieldDiff.extra = { from: prev, to: next };
    }
  }

  // Cross-stage STATUS. Kept out of `fieldDiff` because it gets its own, more
  // readable timeline entry below — and because the two clocks it resets are the
  // interesting part, not the id.
  // `toCode` is what the Qualified rule reads: an admin can rename a status, never its code.
  let subStatusChange: { fromLabel: string; toLabel: string; toCode: string | null } | null = null;
  if (d.subStatusId !== undefined && clean(d.subStatusId) !== existing.subStatusId) {
    const nextId = clean(d.subStatusId);
    let nextLabel = "—";
    let nextCode: string | null = null;
    if (nextId) {
      const next = await prisma.crmLeadSubStatus.findFirst({
        where: { id: nextId, active: true },
        select: { label: true, code: true },
      });
      if (!next) throw badRequest("Unknown or inactive status", "invalid_sub_status");
      nextLabel = next.label;
      nextCode = next.code;
    }
    update.subStatusId = nextId;
    // The clock restarts: time-in-status is measured from this moment, so an
    // ageing "Not Responding" resets the day the consultant changes it.
    update.subStatusSince = nextId ? new Date() : null;
    subStatusChange = { fromLabel: existing.subStatus?.label ?? "—", toLabel: nextLabel, toCode: nextCode };
  }

  // Recompute the normalized phone + dedupe key if email or phone changed.
  if ("email" in update || "phone" in update) {
    const finalEmail = "email" in update ? (update.email as string | null) : existing.email;
    const finalPhone = "phone" in update ? (update.phone as string | null) : existing.phone;
    const e164 = normalizePhone(finalPhone);
    update.phoneE164 = e164;
    update.emailKey = emailKeyOf(finalEmail);
    update.dedupeKey = computeDedupeKey(finalEmail, e164);
    // A corrected number has no delivery history: the dead-number flag belonged
    // to the old one, and keeping it would block every send to the fixed number.
    if (e164 !== existing.phoneE164) {
      update.whatsappUndeliverableAt = null;
      update.whatsappUndeliverableReason = null;
    }
  }
  // Re-normalize the alternate number on change. It doesn't feed dedupe keys.
  if ("altPhone" in update) {
    update.altPhoneE164 = normalizePhone(update.altPhone as string | null);
  }

  // Party linkage.
  let partyLinked = false;
  if (d.partyId !== undefined && clean(d.partyId) !== existing.partyId) {
    const pid = clean(d.partyId);
    if (pid) {
      const party = await prisma.party.findUnique({ where: { id: pid }, select: { id: true } });
      if (!party) throw badRequest("Unknown party", "invalid_party");
    }
    update.partyId = pid;
    partyLinked = !!pid;
  }

  // Status change.
  let statusChange: { from: string; to: string } | null = null;
  let statusCodeChange: { fromCode: string; toCode: string } | null = null;
  let nextStageKind: string | null = null;
  if (d.statusId !== undefined && d.statusId !== existing.statusId) {
    // Enrolled leads have a Party record / LeadPulsePipeline row / Finance TransactionDraft /
    // Operations project already created off the back of enrollment. Leaving "enrolled" via the
    // plain status picker would desync the CRM's own display from those systems of record without
    // unwinding any of it, so it's blocked here entirely — undoing an enrollment goes through the
    // dedicated Un-enroll action (POST /api/crm/leads/[id]/unenroll, src/lib/crm-unenroll.ts), not
    // this endpoint. Note this guard is intentionally specific to "enrolled": leaving
    // "duplicate" (un-flagging a false positive) and "pipeline" (no linked records) via this picker
    // are both fine and must keep working.
    if (existing.status.code === "enrolled") {
      throw badRequest(
        "This lead is Enrolled — its status can't be changed from here. Use the Un-enroll action on the lead's Deal card, which also reverses the closed-won tick, the revenue draft and the operations project.",
        "cannot_leave_enrolled",
      );
    }
    const newStatus = await prisma.crmLeadStatus.findFirst({ where: { id: d.statusId, active: true } });
    if (!newStatus) throw badRequest("Unknown or inactive status", "invalid_status");
    if (isActionOnlyStatus(newStatus.code)) {
      throw badRequest(
        `"${newStatus.label}" is set by an action (Set deal / Enroll), not the status picker.`,
        "status_action_only",
      );
    }
    update.statusId = d.statusId;
    nextStageKind = newStatus.kind;
    statusChange = { from: existing.status.label, to: newStatus.label };
    statusCodeChange = { fromCode: existing.status.code, toCode: newStatus.code };
  }

  // Lead quality. Resolved BEFORE the gate so a request that rates the lead and
  // moves its stage together passes it.
  let qualityChange: QualityChange | null = null;
  if (d.quality) {
    qualityChange = await resolveQualityChange(existing, d.quality, userId);
    if (qualityChange) Object.assign(update, qualityChange.data);
  }

  // The rating comes first: the lead's own BDE can't move an overdue lead's
  // stage, or close any tracked lead, while it is unrated. Thrown before the
  // write, so a refused request changes nothing at all.
  if (statusCodeChange) {
    const gate = qualityGate(
      {
        qualityRating: qualityChange?.data.qualityRating ?? existing.qualityRating,
        qualityDueAt: existing.qualityDueAt,
        assignedToId: existing.assignedToId,
        statusCode: existing.status.code,
      },
      { actorId: userId, now: new Date(), nextStage: { code: statusCodeChange.toCode, kind: nextStageKind ?? "active" } },
    );
    if (gate) throw unprocessable(QUALITY_GATE_MESSAGE[gate], QUALITY_REQUIRED_CODE);
  }

  // Re-marketing is for leads that had a fair chance first. Binds consultants;
  // whoever may move any lead (admins, the Marketing Admin) is exempt.
  const parking =
    !!statusCodeChange && !!statusChange &&
    entersParking(existing.status, { code: statusCodeChange.toCode, label: statusChange.to });
  if (parking && !access.canBulkStatus) {
    await assertMayPark({ lead: existing, userId, stageLabel: statusChange!.to, note: d.stageNote });
  }
  // Written with the stage itself, so a parked lead can't be left without its reason.
  if (parking && d.stageNote) {
    update.notes = { create: { authorId: userId, body: `Moved to ${statusChange!.to}: ${d.stageNote}` } };
  }

  if (Object.keys(update).length === 0) {
    const unchanged = await prisma.lead.findUnique({ where: { id: params.id }, include: leadRowInclude });
    return NextResponse.json({ lead: serializeLead(unchanged!) });
  }

  // A stage change is conditional on the stage this request read. Two people
  // moving the same lead at once (or a bulk sweep / enroll landing in between)
  // would otherwise have the second write silently undo the first — and an
  // Enrolled lead moved back out of Enrolled desyncs its party, pipeline,
  // finance draft and operations project.
  const updated = await prisma.lead
    .update({
      where: { id: params.id, ...("statusId" in update ? { statusId: existing.statusId } : {}) },
      data: update,
      include: leadRowInclude,
    })
    .catch((e: unknown) => {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2025") {
        throw conflict("Someone else changed this lead's stage just now — reload and try again.", "stage_changed");
      }
      throw e;
    });

  // Activity logging. recordLeadActivity bumps lastActivityAt.
  if (statusChange) {
    await recordLeadActivity({
      leadId: updated.id,
      actorId: userId,
      type: "STATUS_CHANGED",
      summary: `Status changed: ${statusChange.from} → ${statusChange.to}`,
      metadata: statusChange,
    });
    if (parking && d.stageNote) {
      await recordLeadActivity({ leadId: updated.id, actorId: userId, type: "NOTE_ADDED", summary: "Added a note" });
    }
  }
  if (Object.keys(fieldDiff).length > 0) {
    const fields = Object.keys(fieldDiff)
      .map((k) => FIELD_LABELS[k] ?? k)
      .join(", ");
    await recordLeadActivity({
      leadId: updated.id,
      actorId: userId,
      type: "FIELD_UPDATED",
      summary: `Updated ${fields}`,
      metadata: fieldDiff,
    });
  }
  if (subStatusChange) {
    await recordLeadActivity({
      leadId: updated.id,
      actorId: userId,
      type: "SUB_STATUS_CHANGED",
      summary: `Status: ${subStatusChange.fromLabel} → ${subStatusChange.toLabel}`,
      metadata: subStatusChange,
    });
  }
  if (qualityChange) {
    await recordLeadActivity({
      leadId: updated.id,
      actorId: userId,
      type: "QUALITY_RATED",
      summary: qualityChange.summary,
      metadata: qualityChange.metadata,
    });
  }
  if (partyLinked) {
    await recordLeadActivity({
      leadId: updated.id,
      actorId: userId,
      type: "PARTY_LINKED",
      summary: "Linked to candidate record",
      metadata: { partyId: update.partyId },
    });
  }

  // Re-marketing campaign lifecycle: entering the stage opens a nurturing
  // campaign (idempotent); leaving it by this manual path closes a running one.
  // Both helpers are best-effort and never throw.
  if (statusCodeChange) {
    if (statusCodeChange.toCode === REMARKETING_STATUS_CODE) {
      await openRemarketingCampaign({ leadId: updated.id, actorId: userId });
    } else if (statusCodeChange.fromCode === REMARKETING_STATUS_CODE) {
      await stopRemarketingCampaigns({ leadId: updated.id, actorId: userId });
    }
    // Keep the Marketing forecast in step: a lost lead's deal drops out of the
    // pipeline, a revived one comes back. Same best-effort contract as above.
    await syncPipelineToLeadStatus({ leadId: updated.id, toCode: statusCodeChange.toCode });
  }

  // Centralised (Re-)marketing is the central pool: a lead resting there is
  // nurtured by marketing on its own cadence, not worked by a consultant. So
  // entering the stage releases the owner — otherwise a BDE keeps a lead they
  // are no longer expected to touch, and it keeps counting toward their queue.
  // Routed through assignLeadTo so the release is logged, sweeps the lead's open
  // tasks and moves its WhatsApp thread exactly like any other unassignment.
  let lead = updated;
  if (
    statusCodeChange &&
    updated.assignedToId &&
    isCentralisedStatus({ code: statusCodeChange.toCode, label: statusChange?.to })
  ) {
    lead = await assignLeadTo(updated.id, null, userId, { centralPool: true });
  }

  return NextResponse.json({ lead: serializeLead(lead) });
});

// ── DELETE /api/crm/leads/[id] — admin only ─────────────────────────────────
export const DELETE = withApiHandler(async (_req: Request, { params }: Ctx) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!access.isAdmin) throw forbidden();

  const existing = await prisma.lead.findUnique({
    where: { id: params.id },
    select: { id: true, candidateName: true },
  });
  if (!existing) throw notFound();

  // Notes + activities cascade-delete with the lead.
  await prisma.lead.delete({ where: { id: params.id } });
  await recordAudit({
    entityType: "Lead",
    entityId: params.id,
    action: "DELETE",
    userId,
    changes: { candidateName: existing.candidateName },
  });

  return NextResponse.json({ ok: true });
});
