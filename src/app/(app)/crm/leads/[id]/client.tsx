"use client";

import { COUNSELLED_RULE, MISSING_LABEL, type MissingDetail } from "@/lib/crm-qualified";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import Link from "next/link";
import type { LeadRow, NoteRow, ActivityRow, TaskRow, TaskReminderRow } from "@/lib/crm-leads";
import { isActionOnlyStatus, canUnenrollInto } from "@/lib/crm-leads";
import { buildLeadMergeVars, DEFAULT_STATUS_COLOR, fillTemplate, LEAD_TEMPERATURES, TASK_TYPES, isOtherQualification, qualificationText, QUALIFICATION_OTHER_MAX, daysInStatus, STATUS_STALE_DAYS, type MessageTemplateDTO } from "@/lib/crm";
import { ageFromDob } from "@/lib/age";
import type { LeadWaDetails } from "@/lib/crm-wa-chase-data";
import { COUNTRIES, countryCodeFor } from "@/lib/countries";
import {
  REFERRED_LIST_LIMIT,
  referralShareMessage,
  referrerFirstName,
  whatsappShareHref,
  type LeadReferralDTO,
} from "@/lib/crm-referral-link";
import { MultiSelect } from "@/components/MultiSelect";
import { LeadSearchPicker, type LeadPick } from "@/components/crm/LeadSearchPicker";
import { StatusPill, TemperaturePill, type StatusOpt, type Opt, type BdeOpt } from "../client";
import { EnrollCelebration } from "@/components/EnrollCelebration";
import { EnrollSheet } from "@/components/crm/EnrollSheet";
import type { EnrollmentDTO } from "@/lib/crm-enrollment";
import { ENROLLMENT_STATUS_LABEL, MIN_FIRST_PAYMENT } from "@/lib/crm-enroll-confirm";
import { formatEnrollDate } from "@/lib/crm-enroll-date";
import { RemarketingDialog, remarketingAskFrom, type RemarketingAsk } from "@/components/crm/RemarketingDialog";
import { NextStepDialog, type NextStepPayload } from "@/components/crm/NextStepDialog";
import { TouchTracker } from "@/components/crm/TouchTracker";
import { touchDayLabel, type TouchPlan } from "@/lib/crm-touch-plan";
import { TaskReminderFields, type TaskReminderPreviewDTO } from "@/components/crm/TaskReminderFields";
import { reminderStatusLabel, type TaskReminderChannel } from "@/lib/crm-task-reminders";
import { WaComposer, type WaTemplateOpt } from "@/components/crm/WaComposer";
import { WaAttachment } from "@/components/crm/WaAttachment";
import { WaMessageText } from "@/components/crm/WaMessageText";
import { statusTooltip } from "@/lib/wa/status-label";
import { WaStartComposer } from "@/components/crm/WaStartComposer";
import { TaskEditDialog, type TaskEditPayload } from "@/components/crm/TaskEditDialog";
import {
  LeadQualityDialog,
  LeadQualityPicker,
  QualityDot,
  qualityChipStyle,
  qualityDraftError,
  qualityDraftFrom,
  qualityPayload,
  type QualityDraft,
} from "@/components/crm/LeadQualityPicker";
import {
  LEAD_QUALITIES,
  QUALITY_GATE_MESSAGE,
  QUALITY_REQUIRED_CODE,
  daysUntilQualityDue,
  isQualityOverdue,
  qualityGate,
  qualityPending,
  type LeadQualityRating,
  type QualityGate,
  type QualityReasonOpt,
  type QualitySubject,
} from "@/lib/crm-lead-quality";
import {
  CALL_OUTCOMES,
  CALL_OUTCOME_LABEL,
  NEW_STAGE_CODE,
  followUpPreset,
  suggestedFollowUpSubject,
  type CallOutcome,
} from "@/lib/crm-outcome";
import { dayKeyDiff, fromIstWallClock, istDayKey, toIstWallClock } from "@/lib/dates";
import { TransactionsPanel } from "@/components/invoices/transactions-panel";

export type PartyOpt = { id: string; label: string; phone: string | null };
export type DetailMasters = {
  statuses: StatusOpt[];
  sources: Opt[];
  services: Opt[];
  qualifications: Opt[];
  subStatuses: { id: string; label: string; group: string; color: string | null }[];
  /** Active Poor / Junk reasons for the quality picker. */
  qualityReasons: QualityReasonOpt[];
  bdes: BdeOpt[];
  parties: PartyOpt[];
};
export type DetailAccess = {
  isAdmin: boolean;
  canAssign: boolean;
  canViewHistory: boolean;
  /**
   * Show the WhatsApp thread tab. Admin-only while the conversation mirror is in
   * testing — see WA_UI_ADMIN_ONLY in src/lib/rbac.ts, which is the single line
   * that opens the whole module to the team.
   */
  canSeeWhatsApp: boolean;
  /**
   * Show the DMs tab: the lead came from (or was matched by) an Instagram or
   * Messenger DM, and this user may read that conversation (see
   * canSeeLeadInstagram).
   */
  canSeeInstagram: boolean;
  /** The tab's name: "Instagram", "Messenger" or "Instagram & Messenger". */
  instagramTabLabel: string;
  /** BDE or CRM admin — may create leads, so may re-enroll an existing candidate. */
  canReEnroll: boolean;
  /**
   * May add tasks here even without `canEdit` — an enrolled-lead task-taker on
   * an enrolled lead (see canAddTask in crm-rbac). They work only their own.
   */
  canAddTask: boolean;
  /**
   * May add notes here even without `canEdit` — a whole-team note-taker on
   * someone else's lead (see canAddNote in crm-rbac). They edit only their own.
   */
  canAddNote: boolean;
  /**
   * Admin / supervisor / CRM-admin — may undo an accidental enrollment. A tier
   * above `canEdit`, because un-enrolling reaches into Finance, Marketing
   * numbers and Operations. See CrmAccess.canUnenroll.
   */
  canUnenroll: boolean;
  /** Has the Agreements grant — may send this lead an agreement for e-signature. */
  canSendAgreements: boolean;
  /** May see the candidate's payments and download their invoices (Transactions tab). */
  canSeeTransactions: boolean;
  userId: string;
};

// ── class strings ───────────────────────────────────────────────────────────
const inputCls =
  "w-full h-10 px-md rounded-lg border border-outline-variant bg-surface-container-lowest focus:border-primary focus:ring-2 focus:ring-primary/20 outline-none transition text-body-md";
const primaryBtn =
  "h-10 px-lg rounded-lg bg-primary text-on-primary font-semibold hover:bg-primary-container transition disabled:opacity-60";
const secondaryBtn =
  "h-10 px-lg rounded-lg border border-outline-variant text-on-surface-variant hover:bg-surface-container-low transition";
const cardCls =
  "relative bg-surface-container-lowest border border-outline-variant rounded-xl shadow-sm p-lg space-y-md " +
  "before:content-[''] before:absolute before:left-5 before:right-5 before:top-0 before:h-[3px] before:rounded-full " +
  "before:bg-gradient-to-r before:from-indigo-400 before:via-primary before:to-emerald-400";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="block text-label-sm text-on-surface-variant mb-xs">{label}</span>
      {children}
    </label>
  );
}

// Card heading with a colour-coded leading icon — gives each panel its own hue.
function CardHeading({ icon, color, children }: { icon: string; color: string; children: React.ReactNode }) {
  return (
    <h3 className="text-h3 text-on-surface inline-flex items-center gap-xs">
      <span
        className="material-symbols-outlined grid place-items-center h-7 w-7 rounded-lg"
        style={{ fontSize: 18, color, backgroundColor: `${color}1a` }}
      >
        {icon}
      </span>
      {children}
    </h3>
  );
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  const dd = String(d.getDate()).padStart(2, "0");
  const yy = String(d.getFullYear()).slice(2);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${dd} ${MONTHS[d.getMonth()]} ${yy}, ${hh}:${mm}`;
}
function fmtRelative(iso: string): string {
  const then = new Date(iso).getTime();
  const secs = Math.round((Date.now() - then) / 1000);
  if (secs < 60) return "just now";
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return fmtDateTime(iso);
}

const ACTIVITY_ICON: Record<string, string> = {
  LEAD_CREATED: "add_circle",
  LEAD_IMPORTED: "upload",
  LEAD_OPENED: "visibility",
  STATUS_CHANGED: "flag",
  FIELD_UPDATED: "edit",
  QUALITY_RATED: "grade",
  ASSIGNED: "person_add",
  REASSIGNED: "swap_horiz",
  UNASSIGNED: "person_remove",
  RE_INQUIRY: "replay",
  NOTE_ADDED: "sticky_note_2",
  OVERSIGHT_NOTE_ADDED: "sticky_note_2",
  NOTE_EDITED: "edit_note",
  NOTE_DELETED: "delete",
  EMAIL_SENT: "mail",
  WHATSAPP_SENT: "chat",
  DM_SENT: "chat",
  CALL_LOGGED: "call",
  VOXBAY_CALL: "phone_in_talk",
  PARTY_LINKED: "link",
  TASK_CREATED: "add_task",
  TASK_COMPLETED: "task_alt",
  TASK_REOPENED: "restart_alt",
  TASK_UPDATED: "edit",
  TASK_DELETED: "delete",
  DEAL_UPDATED: "handshake",
  ENROLLED: "verified",
  UNENROLLED: "undo",
  REFERRAL_REWARD: "card_giftcard",
  REVENUE_DRAFTED: "request_quote",
  ENROLLMENT_SUBMITTED: "send_money",
  ENROLLMENT_EDITED: "edit_note",
  ENROLLMENT_CHECKED: "fact_check",
  ENROLLMENT_SENT_BACK: "undo",
  ENROLLMENT_VERIFIED: "task_alt",
  ENROLLMENT_NOT_RECEIVED: "money_off",
  ENROLLMENT_EXCEPTION: "gavel",
  AD_REFERRAL: "campaign",
  LEAD_CHECKIN_SENT: "fact_check",
  LEAD_CHECKIN_ANSWER: "rate_review",
  WA_DETAILS_ASK_SENT: "contact_mail",
  WA_DETAILS_ASK_ENDED: "contact_mail",
  WA_DETAILS_FLAG: "flag",
};

function Avatar({ name }: { name: string | null }) {
  const initials = (name ?? "?")
    .split(/\s+/)
    .map((w) => w[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
  return (
    <span className="inline-grid place-items-center h-7 w-7 rounded-full bg-surface-container-high text-on-surface-variant text-[11px] font-bold flex-shrink-0">
      {initials}
    </span>
  );
}

// ── Modal ────────────────────────────────────────────────────────────────────
function Modal({
  title,
  onClose,
  children,
  busy,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  busy?: boolean;
}) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);
  if (!mounted) return null;
  return createPortal(
    <div className="fixed inset-0 z-[1000] grid place-items-center bg-black/50 p-md" onClick={() => !busy && onClose()}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md max-h-[90vh] overflow-y-auto bg-surface-container-lowest border border-outline-variant rounded-xl shadow-lg p-lg space-y-md"
      >
        <h3 className="text-h3 text-on-surface">{title}</h3>
        {children}
      </div>
    </div>,
    document.body,
  );
}

export type DuplicateRow = {
  id: string;
  candidateName: string;
  email: string | null;
  phone: string | null;
  createdAt: string;
  source: string | null;
  service?: string | null;
  /** The consultant who owns that record now. */
  owner?: string | null;
  status: { label: string; color: string | null };
  matchedOn: string; // "email", "phone", "candidate record", joined with " + "
};

/** A note written on one of the candidate's OTHER records. */
export type StoryNoteRow = {
  id: string;
  leadId: string;
  body: string;
  createdAt: string;
  author: string | null;
  service: string | null;
};

// Banner shown on a lead that shares an email or phone with other lead(s) — so a
// "Duplicate"-flagged lead reveals exactly which record(s) it matches.
function DuplicatesBanner({ duplicates, notes = [] }: { duplicates: DuplicateRow[]; notes?: StoryNoteRow[] }) {
  const fields = Array.from(new Set(duplicates.flatMap((d) => d.matchedOn.split(" + ")).filter(Boolean)));
  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 p-md">
      <div className="flex items-center gap-xs text-amber-800 font-semibold">
        <span className="material-symbols-outlined" style={{ fontSize: 20 }}>
          content_copy
        </span>
        {duplicates.length} other record{duplicates.length === 1 ? "" : "s"} for this candidate
        {fields.length > 0 && <span className="font-normal text-amber-700">— same {fields.join(" / ")}</span>}
      </div>
      <ul className="mt-sm space-y-xs">
        {duplicates.map((d) => (
          <li key={d.id} className="flex flex-wrap items-center gap-xs text-body-md">
            <Link href={`/crm/leads/${d.id}`} className="font-semibold text-on-surface hover:text-primary hover:underline">
              {d.candidateName}
            </Link>
            <span className="text-on-surface-variant">· {d.phone ?? d.email ?? "—"}</span>
            {d.source && <span className="text-on-surface-variant">· {d.source}</span>}
            <span
              className="px-xs py-[1px] rounded-full text-[10px] font-bold"
              style={{ backgroundColor: (d.status.color ?? "#9aa0a6") + "22", color: d.status.color ?? "#6b7280" }}
            >
              {d.status.label}
            </span>
            {d.service && <span className="text-on-surface-variant">· {d.service}</span>}
            {d.owner && <span className="text-on-surface-variant">· with {d.owner}</span>}
            <span className="text-label-sm text-on-surface-variant">matched on {d.matchedOn}</span>
          </li>
        ))}
      </ul>
      {notes.length > 0 && (
        <div className="mt-md border-t border-amber-200 pt-sm">
          <div className="text-label-sm font-semibold text-amber-800">Latest notes on those records</div>
          <ul className="mt-xs space-y-xs">
            {notes.map((n) => (
              <li key={n.id} className="text-body-md text-on-surface">
                <span className="whitespace-pre-line">{n.body}</span>
                <span className="text-label-sm text-on-surface-variant">
                  {" "}
                  — {n.author ?? "someone"}, {n.createdAt.slice(0, 10)}
                  {n.service ? ` · ${n.service}` : ""} ·{" "}
                  <Link href={`/crm/leads/${n.leadId}`} className="hover:underline">
                    open
                  </Link>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ── Root ──────────────────────────────────────────────────────────────────────
export function LeadDetail({
  lead,
  notes,
  timeline,
  tasks,
  duplicates,
  storyNotes = [],
  masters,
  canEdit,
  emailConfigured,
  templates,
  access,
  studyAbroad,
  taskReminders,
  referral,
  enrollment = null,
  waDetails = null,
  touchPlan = null,
  counsellingMissing = null,
}: {
  lead: LeadRow;
  notes: NoteRow[];
  timeline: ActivityRow[];
  tasks: TaskRow[];
  duplicates: DuplicateRow[];
  storyNotes?: StoryNoteRow[];
  masters: DetailMasters;
  canEdit: boolean;
  emailConfigured: boolean;
  templates: MessageTemplateDTO[];
  access: DetailAccess;
  studyAbroad: { eligible: boolean; alreadySent: boolean };
  taskReminders: TaskReminderPreviewDTO;
  referral: LeadReferralDTO;
  /** The enrollment confirmation and where Finance is with it (src/lib/crm-enrollment.ts). */
  enrollment?: EnrollmentDTO | null;
  /** What the WhatsApp details auto-ask filled or suggests (src/lib/crm-wa-chase-data.ts). */
  waDetails?: LeadWaDetails | null;
  /** Touch points so far and the next date (src/lib/crm-touch-plan.ts). */
  touchPlan?: TouchPlan | null;
  /** Set while the status is Counselling Done: what the lead still lacks (may be empty). */
  counsellingMissing?: MissingDetail[] | null;
}) {
  const router = useRouter();
  const [tab, setTab] = useState<"overview" | "tasks" | "transactions" | "whatsapp" | "instagram" | "history">("overview");
  const [comm, setComm] = useState<null | "email" | "whatsapp" | "call">(null);
  // The quality dialog: opened by the band, or forced by the rule (`required`) —
  // on arrival when the rating is overdue, or when the API refuses a stage
  // change / task completion until the lead is rated.
  const [qualityDialog, setQualityDialog] = useState<null | { required: boolean; message?: string; rating?: LeadQualityRating }>(null);
  const requireQuality = useCallback(
    (gate: QualityGate = "overdue") => setQualityDialog({ required: true, message: QUALITY_GATE_MESSAGE[gate] }),
    [],
  );
  const overdueForMe =
    canEdit && qualityGate(qualitySubjectOf(lead), { actorId: access.userId, now: new Date() }) === "overdue";
  // Ask on arrival: the BDE meets the rating before anything else on the page.
  // "Not now" closes it to look around, but nothing on the lead moves until
  // it's rated (the API holds stage changes and task completions).
  useEffect(() => {
    if (overdueForMe) requireQuality("overdue");
    // Once per lead visit, not on every refresh of the same lead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lead.id]);
  const openTaskCount = tasks.filter((t) => t.status === "open").length;
  const overdueCount = tasks.filter((t) => t.status === "open" && t.dueAt && new Date(t.dueAt).getTime() < Date.now()).length;

  return (
    <div className="space-y-lg">
      {/* Action bar */}
      <div className="flex flex-wrap items-center justify-between gap-base">
        <div className="inline-flex rounded-lg border border-outline-variant overflow-hidden">
          <button
            type="button"
            onClick={() => setTab("overview")}
            className={
              "px-md h-9 text-label-sm font-semibold transition " +
              (tab === "overview"
                ? "bg-primary text-on-primary"
                : "bg-surface-container-lowest text-on-surface-variant hover:bg-surface-container-low")
            }
          >
            Overview
          </button>
          <button
            type="button"
            onClick={() => setTab("tasks")}
            className={
              "px-md h-9 text-label-sm font-semibold transition inline-flex items-center gap-xs " +
              (tab === "tasks"
                ? "bg-primary text-on-primary"
                : "bg-surface-container-lowest text-on-surface-variant hover:bg-surface-container-low")
            }
          >
            Tasks
            {openTaskCount > 0 && (
              <span
                className={
                  "inline-grid place-items-center min-w-[18px] h-[18px] px-[5px] rounded-full text-[10px] font-bold " +
                  (overdueCount > 0 ? "bg-error text-white" : "bg-accent text-on-primary")
                }
                title={overdueCount > 0 ? `${overdueCount} overdue` : `${openTaskCount} open`}
              >
                {openTaskCount}
              </span>
            )}
          </button>
          {access.canSeeTransactions && (
            <button
              type="button"
              onClick={() => setTab("transactions")}
              className={
                "px-md h-9 text-label-sm font-semibold transition " +
                (tab === "transactions"
                  ? "bg-primary text-on-primary"
                  : "bg-surface-container-lowest text-on-surface-variant hover:bg-surface-container-low")
              }
            >
              Transactions
            </button>
          )}
          {access.canSeeWhatsApp && (
            <button
              type="button"
              onClick={() => setTab("whatsapp")}
              className={
                "px-md h-9 text-label-sm font-semibold transition " +
                (tab === "whatsapp"
                  ? "bg-primary text-on-primary"
                  : "bg-surface-container-lowest text-on-surface-variant hover:bg-surface-container-low")
              }
            >
              WhatsApp
            </button>
          )}
          {access.canSeeInstagram && (
            <button
              type="button"
              onClick={() => setTab("instagram")}
              className={
                "px-md h-9 text-label-sm font-semibold transition " +
                (tab === "instagram"
                  ? "bg-primary text-on-primary"
                  : "bg-surface-container-lowest text-on-surface-variant hover:bg-surface-container-low")
              }
            >
              {access.instagramTabLabel}
            </button>
          )}
          {access.canViewHistory && (
            <button
              type="button"
              onClick={() => setTab("history")}
              className={
                "px-md h-9 text-label-sm font-semibold transition " +
                (tab === "history"
                  ? "bg-primary text-on-primary"
                  : "bg-surface-container-lowest text-on-surface-variant hover:bg-surface-container-low")
              }
            >
              History
            </button>
          )}
        </div>
        {(canEdit || access.canSendAgreements) && (
          <div className="flex items-center gap-base">
            {canEdit && (
              <>
                <CommButton icon="mail" label="Email" onClick={() => setComm("email")} />
                <CommButton icon="chat" label="WhatsApp" onClick={() => setComm("whatsapp")} />
                <CommButton icon="call" label="Call" onClick={() => setComm("call")} />
              </>
            )}
            {access.canSendAgreements && (
              <Link
                href={`/operations/agreements/new?leadId=${lead.id}`}
                className="inline-flex items-center gap-xs h-9 px-md rounded-lg border border-outline-variant text-on-surface-variant text-label-sm font-semibold hover:bg-surface-container-low transition"
              >
                <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
                  contract
                </span>
                Send agreement
              </Link>
            )}
            {canEdit && studyAbroad.eligible && <StudyAbroadButton leadId={lead.id} alreadySent={studyAbroad.alreadySent} />}
          </div>
        )}
      </div>

      {duplicates.length > 0 && <DuplicatesBanner duplicates={duplicates} notes={storyNotes} />}

      {tab === "overview" && (
        <>
          <StageBar lead={lead} statuses={masters.statuses} canEdit={canEdit} onQualityRequired={requireQuality} />
          {touchPlan && <TouchTracker plan={touchPlan} />}
          <StatusBar lead={lead} subStatuses={masters.subStatuses} canEdit={canEdit} />
          {canEdit && counsellingMissing && <CounsellingNote missing={counsellingMissing} />}
          <QualityBar
            lead={lead}
            canEdit={canEdit}
            overdueForMe={overdueForMe}
            onRate={(rating) => setQualityDialog({ required: false, rating })}
          />
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-lg">
            <div className="lg:col-span-1">
              <SummaryCard lead={lead} masters={masters} canEdit={canEdit} userId={access.userId} waDetails={waDetails} />
            </div>
            <div className="lg:col-span-1">
              <Timeline lead={lead} notes={notes} timeline={timeline} canEdit={canEdit} access={access} />
            </div>
            <div className="lg:col-span-1 space-y-lg">
              <DealCard
                lead={lead}
                masters={masters}
                userId={access.userId}
                canEdit={canEdit}
                canReEnroll={access.canReEnroll}
                canUnenroll={access.canUnenroll}
                enrollment={enrollment}
              />
              <AssignmentCard lead={lead} masters={masters} canAssign={access.canAssign} />
              <LeadInfoCard
                lead={lead}
                masters={masters}
                canEdit={canEdit}
                referredBy={referral.referredBy}
                rewardEarned={referral.rewardEarned}
                canSetReferrer={access.canAssign}
              />
              <ReferralCard lead={lead} referral={referral} canSwitch={access.canAssign} />
            </div>
          </div>
        </>
      )}

      {tab === "tasks" && (
        <TasksPanel
          leadId={lead.id}
          leadName={lead.candidateName}
          tasks={tasks}
          canEdit={canEdit}
          canAddTask={access.canAddTask}
          bdes={masters.bdes}
          defaultAssigneeId={lead.assignedTo?.id ?? null}
          currentUserId={access.userId}
          reminders={taskReminders}
          onQualityRequired={requireQuality}
        />
      )}

      {tab === "transactions" && access.canSeeTransactions && (
        <TransactionsPanel url={`/api/crm/leads/${lead.id}/transactions`} />
      )}

      {tab === "whatsapp" && access.canSeeWhatsApp && (
        <WhatsAppThreadPanel leadId={lead.id} leadName={lead.candidateName} phoneE164={lead.phoneE164} />
      )}

      {tab === "instagram" && access.canSeeInstagram && <InstagramPanel leadId={lead.id} />}
      {tab === "history" && <HistoryPanel leadId={lead.id} bdes={masters.bdes} />}

      {comm === "email" && (
        <EmailModal lead={lead} emailConfigured={emailConfigured} templates={templates} onClose={() => setComm(null)} />
      )}
      {comm === "whatsapp" && <WhatsAppModal lead={lead} templates={templates} onClose={() => setComm(null)} />}
      {comm === "call" && (
        <CallModal
          lead={lead}
          touchPlan={touchPlan}
          subStatuses={masters.subStatuses}
          onClose={() => setComm(null)}
          onQualityRequired={requireQuality}
        />
      )}
      {qualityDialog && (
        <LeadQualityDialog
          leadId={lead.id}
          leadName={lead.candidateName}
          initial={{ ...qualityDraftFrom(lead.quality), ...(qualityDialog.rating ? { rating: qualityDialog.rating } : {}) }}
          reasons={masters.qualityReasons}
          required={qualityDialog.required}
          requiredMessage={qualityDialog.message}
          onClose={() => setQualityDialog(null)}
          onSaved={() => {
            setQualityDialog(null);
            router.refresh();
          }}
        />
      )}
    </div>
  );
}

function CommButton({ icon, label, onClick }: { icon: string; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex items-center gap-xs h-9 px-md rounded-lg border border-outline-variant text-on-surface-variant text-label-sm font-semibold hover:bg-surface-container-low transition"
    >
      <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
        {icon}
      </span>
      {label}
    </button>
  );
}

/**
 * Fires the study-abroad counsellor intro over WhatsApp, through the assigned
 * consultant's Wabis study-abroad workflow. Shown only for study-abroad services
 * on an assigned lead. One send per lead+consultant: once sent it settles into a
 * "Sent" state, and a second click reports it was already sent rather than
 * re-messaging the candidate.
 */
function StudyAbroadButton({ leadId, alreadySent }: { leadId: string; alreadySent: boolean }) {
  const [sent, setSent] = useState(alreadySent);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  async function send() {
    if (busy) return;
    if (sent && !confirm("The study-abroad intro was already sent to this lead. Send it again anyway?")) return;
    setBusy(true);
    setNote(null);
    try {
      const res = await fetch(`/api/crm/leads/${leadId}/wabis/study-abroad`, { method: "POST" });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        state?: string;
        message?: string;
      };
      // Any outcome that means "Wabis has it" flips the button to Sent.
      if (data.ok && (data.state === "sent" || data.state === "queued" || data.state === "already_sent")) setSent(true);
      setNote(data.message ?? (res.ok ? "Done." : "Couldn't send."));
    } catch {
      setNote("Couldn't reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="relative inline-flex flex-col items-start">
      <button
        type="button"
        onClick={send}
        disabled={busy}
        title="Send the study-abroad counsellor intro over WhatsApp"
        className={
          "inline-flex items-center gap-xs h-9 px-md rounded-lg text-label-sm font-semibold transition disabled:opacity-60 " +
          (sent
            ? "border border-green-300 bg-green-50 text-green-800 hover:bg-green-100"
            : "border border-primary bg-primary text-on-primary hover:bg-primary-container")
        }
      >
        <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
          {sent ? "check_circle" : "travel_explore"}
        </span>
        {busy ? "Sending…" : sent ? "Study-abroad sent" : "Study-abroad WhatsApp"}
      </button>
      {note && (
        <span className="absolute top-full mt-xs right-0 z-10 whitespace-nowrap rounded-md bg-surface-container-highest px-sm py-[2px] text-label-sm text-on-surface shadow">
          {note}
        </span>
      )}
    </span>
  );
}

// ── Stage bar (Dynamics BPF style) ──────────────────────────────────────────
// Vivid fallback palette so stages without an explicit colour still read in
// colour — cycles by position across the pipeline.
const STAGE_PALETTE = ["#3b82f6", "#8b5cf6", "#ec4899", "#f59e0b", "#10b981", "#06b6d4", "#ef4444", "#14b8a6"];
function stageColor(s: StatusOpt, idx: number): string {
  return s.color || STAGE_PALETTE[idx % STAGE_PALETTE.length];
}

function StageBar({
  lead,
  statuses,
  canEdit,
  onQualityRequired,
}: {
  lead: LeadRow;
  statuses: StatusOpt[];
  canEdit: boolean;
  /** The API refused the move until the lead's quality is rated. */
  onQualityRequired: (gate: QualityGate) => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  /** A refused move into Re-marketing, and the stage it was for. */
  const [parkAsk, setParkAsk] = useState<(RemarketingAsk & { statusId: string }) | null>(null);
  const active = statuses.filter((s) => s.kind === "active");
  const currentIdx = active.findIndex((s) => s.id === lead.status.id);
  const isEndState = lead.status.kind === "won" || lead.status.kind === "lost";

  async function setStatus(statusId: string, stageNote?: string) {
    if (!canEdit || busy || statusId === lead.status.id) return;
    setBusy(true);
    const res = await fetch(`/api/crm/leads/${lead.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ statusId, stageNote }),
    });
    setBusy(false);
    if (res.ok) {
      setParkAsk(null);
      router.refresh();
      return;
    }
    const j = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
    const ask = remarketingAskFrom(j);
    setParkAsk(ask && { ...ask, statusId });
    if (j?.error === QUALITY_REQUIRED_CODE) onQualityRequired("overdue");
  }

  return (
    <div className="bg-surface-container-lowest border border-outline-variant rounded-xl shadow-sm p-md flex flex-wrap items-center gap-xs">
      {parkAsk && (
        <RemarketingDialog
          key={parkAsk.kind}
          ask={parkAsk}
          busy={busy}
          onClose={() => setParkAsk(null)}
          onSubmit={(note) => void setStatus(parkAsk.statusId, note)}
        />
      )}
      {active.map((s, i) => {
        const reached = !isEndState && currentIdx >= 0 && i <= currentIdx;
        const isCurrent = !isEndState && i === currentIdx;
        const color = stageColor(s, i);
        // "Pipeline" shows on the bar as a milestone but is set only by the
        // Set-deal action — never clickable. Once the lead itself is Enrolled, every
        // stage button is locked too — the backend now rejects any statusId change away
        // from "enrolled" (see PATCH /api/crm/leads/[id]), and without this the buttons
        // for ordinary stages (Qualify, Follow-Up, ...) would stay clickable and silently
        // no-op on that 400 with no feedback, same as the Stage field in the Summary card.
        const lockedByEnrollment = lead.status.code === "enrolled";
        const locked = isActionOnlyStatus(s.code) || lockedByEnrollment;
        // Reached stages wear their stage colour; the current stage gets a
        // brighter fill + glow ring; upcoming stages stay tinted-but-muted.
        const style: React.CSSProperties = reached
          ? {
              backgroundColor: color,
              color: "#fff",
              boxShadow: isCurrent ? `0 0 0 3px ${color}40, 0 4px 12px ${color}55` : `0 2px 6px ${color}33`,
            }
          : { backgroundColor: `${color}14`, color, border: `1px solid ${color}40` };
        return (
          <button
            key={s.id}
            type="button"
            disabled={!canEdit || busy || locked}
            onClick={() => {
              if (!locked) setStatus(s.id);
            }}
            style={style}
            className={
              "inline-flex items-center gap-xs h-9 px-md text-label-sm font-semibold rounded-lg transition disabled:cursor-default " +
              (canEdit && !locked ? " cursor-pointer hover:brightness-105" : "")
            }
            title={
              lockedByEnrollment
                ? "Lead is Enrolled — use Un-enroll on the Deal card to undo it"
                : locked
                  ? `${s.label} is set by an action (Set deal), not the stage picker`
                  : canEdit
                    ? `Set stage: ${s.label}`
                    : s.label
            }
          >
            {reached && (
              <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
                {isCurrent ? "radio_button_checked" : "check_circle"}
              </span>
            )}
            {i + 1}. {s.label}
          </button>
        );
      })}
      {isEndState && (
        <span className="ml-auto">
          <StatusPill status={lead.status} />
        </span>
      )}
    </div>
  );
}

// ── Summary card (inline editable) ──────────────────────────────────────────
/** The Summary card's edit form, filled from the lead. */
function summaryDraftFrom(lead: LeadRow) {
  return {
    candidateName: lead.candidateName,
    email: lead.email ?? "",
    phone: lead.phone ?? "",
    altPhone: lead.altPhone ?? "",
    sourceId: lead.source?.id ?? "",
    serviceId: lead.service?.id ?? "",
    qualificationId: lead.qualification?.id ?? "",
    qualificationOther: lead.qualificationOther ?? "",
    subStatusId: lead.subStatus?.id ?? "",
    dob: lead.dob ?? "",
    experienceYears: lead.experienceYears != null ? String(lead.experienceYears) : "",
    experienceText: lead.experienceText ?? "",
    country: lead.country ?? "",
    studyDestination: lead.studyDestination ?? "",
    temperature: lead.temperature ?? "",
    metaShareOptOut: lead.metaShareOptOut,
    statusId: lead.status.id,
  };
}
type SummaryDraft = ReturnType<typeof summaryDraftFrom>;

function SummaryCard({
  lead,
  masters,
  canEdit,
  userId,
  waDetails,
}: {
  lead: LeadRow;
  masters: DetailMasters;
  canEdit: boolean;
  userId: string;
  waDetails: LeadWaDetails | null;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [quality, setQuality] = useState<QualityDraft>(() => qualityDraftFrom(lead.quality));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The form starts from the lead as it is when Edit is pressed, and saves only
  // what the counsellor changed: a detail the WhatsApp auto-ask filled while
  // the page was open is never blanked by an unrelated save.
  const [base, setBase] = useState(() => summaryDraftFrom(lead));
  const [draft, setDraft] = useState(base);
  function startEditing() {
    const fresh = summaryDraftFrom(lead);
    setBase(fresh);
    setDraft(fresh);
    setEditing(true);
  }

  // Live age preview from the entered DOB (auto-derived; never sent to the server).
  /** A refused move into Re-marketing: what is missing, or the reason to give. */
  const [parkAsk, setParkAsk] = useState<RemarketingAsk | null>(null);
  const draftAge = ageFromDob(draft.dob || null, new Date());

  // Study destination only applies to the Study Abroad service.
  const selectedServiceLabel = masters.services.find((s) => s.id === draft.serviceId)?.label ?? "";
  const isStudyAbroad = /study abroad/i.test(selectedServiceLabel);

  // "Others" is the only qualification that asks for free text.
  const isOtherQual = isOtherQualification(
    masters.qualifications.find((q) => q.id === draft.qualificationId)?.label,
  );

  // Moving the stage on an unrated lead may need the rating in the same save:
  // closing it (won / lost), or any move once the rating is overdue.
  const nextStage = masters.statuses.find((s) => s.id === draft.statusId);
  const qualityAsk =
    draft.statusId !== lead.status.id && nextStage
      ? qualityGate(qualitySubjectOf(lead), { actorId: userId, now: new Date(), nextStage })
      : null;

  async function save(stageNote?: string) {
    setError(null);
    if (!draft.candidateName.trim()) {
      setError("Name is required.");
      return;
    }
    const qualityProblem = qualityAsk ? qualityDraftError(quality) : null;
    if (qualityProblem) {
      setError(qualityProblem);
      return;
    }
    const full: Record<keyof SummaryDraft, unknown> = {
      candidateName: draft.candidateName.trim(),
      email: draft.email.trim(),
      phone: draft.phone.trim(),
      altPhone: draft.altPhone.trim(),
      sourceId: draft.sourceId,
      serviceId: draft.serviceId,
      qualificationId: draft.qualificationId,
      // The server clears it when the qualification is no longer "Others", so
      // a correction away from Others can't leave stale text.
      qualificationOther: isOtherQual ? draft.qualificationOther.trim() : null,
      subStatusId: draft.subStatusId || null,
      dob: draft.dob,
      experienceYears: draft.experienceYears.trim() === "" ? null : Number(draft.experienceYears),
      experienceText: draft.experienceText.trim(),
      country: draft.country,
      studyDestination: isStudyAbroad ? draft.studyDestination : undefined,
      temperature: draft.temperature,
      metaShareOptOut: draft.metaShareOptOut,
      statusId: draft.statusId,
    };
    // Only what changed since Edit was pressed. The qualification's free text
    // travels with the qualification, the destination with the service.
    const changed = (k: keyof SummaryDraft) => draft[k] !== base[k];
    const body: Record<string, unknown> = {};
    for (const k of Object.keys(full) as (keyof SummaryDraft)[]) {
      const along =
        (k === "qualificationOther" && changed("qualificationId")) || (k === "studyDestination" && changed("serviceId"));
      if (changed(k) || along) body[k] = full[k];
    }
    if (qualityAsk) body.quality = qualityPayload(quality);
    if (stageNote) body.stageNote = stageNote;
    if (!Object.keys(body).length) {
      setEditing(false);
      return;
    }
    setBusy(true);
    const res = await fetch(`/api/crm/leads/${lead.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    setBusy(false);
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
      const ask = remarketingAskFrom(j);
      setParkAsk(ask);
      if (!ask) setError(j.message || "Failed to save changes.");
      return;
    }
    setParkAsk(null);
    setEditing(false);
    router.refresh();
  }

  return (
    <div className={cardCls}>
      <div className="flex items-center justify-between">
        {parkAsk && (
          <RemarketingDialog
            key={parkAsk.kind}
            ask={parkAsk}
            busy={busy}
            onClose={() => setParkAsk(null)}
            onSubmit={(note) => void save(note)}
          />
        )}
        <CardHeading icon="person" color="#6366f1">Summary</CardHeading>
        {canEdit && !editing && (
          <button
            type="button"
            onClick={startEditing}
            className="inline-flex p-xs text-on-surface-variant hover:text-accent transition"
            title="Edit details"
          >
            <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
              edit
            </span>
          </button>
        )}
      </div>
      {error && <div className="rounded-lg bg-error-container text-on-error-container px-md py-sm">{error}</div>}

      {editing ? (
        <div className="space-y-md">
          <Field label="Candidate name">
            <input className={inputCls} value={draft.candidateName} onChange={(e) => setDraft({ ...draft, candidateName: e.target.value })} />
          </Field>
          <Field label="Email">
            <input className={inputCls} value={draft.email} onChange={(e) => setDraft({ ...draft, email: e.target.value })} />
          </Field>
          <Field label="Phone">
            <input className={inputCls} value={draft.phone} onChange={(e) => setDraft({ ...draft, phone: e.target.value })} />
          </Field>
          <Field label="Alternative phone">
            <input className={inputCls} value={draft.altPhone} onChange={(e) => setDraft({ ...draft, altPhone: e.target.value })} />
          </Field>
          <Field label="Source">
            <select className={inputCls} value={draft.sourceId} onChange={(e) => setDraft({ ...draft, sourceId: e.target.value })}>
              <option value="">—</option>
              {masters.sources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Service">
            <select className={inputCls} value={draft.serviceId} onChange={(e) => setDraft({ ...draft, serviceId: e.target.value })}>
              <option value="">—</option>
              {masters.services.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Qualification">
            <select
              className={inputCls}
              value={draft.qualificationId}
              onChange={(e) => setDraft({ ...draft, qualificationId: e.target.value })}
            >
              <option value="">—</option>
              {masters.qualifications.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </Field>
          {/* "Others" on its own says nothing — ask what it actually is. */}
          {isOtherQual && (
            <Field label={`Which qualification? (max ${QUALIFICATION_OTHER_MAX} chars)`}>
              <input
                className={inputCls}
                value={draft.qualificationOther}
                maxLength={QUALIFICATION_OTHER_MAX}
                placeholder="e.g. MBA"
                onChange={(e) => setDraft({ ...draft, qualificationOther: e.target.value })}
              />
            </Field>
          )}
          <Field label={`Date of birth${draftAge !== null ? ` — age ${draftAge}` : ""}`}>
            <input
              className={inputCls}
              type="date"
              value={draft.dob}
              max={new Date().toISOString().slice(0, 10)}
              onChange={(e) => setDraft({ ...draft, dob: e.target.value })}
            />
          </Field>
          <Field label="Experience (years, 0 = fresher)">
            <input
              className={inputCls}
              type="number"
              min={0}
              max={60}
              step={0.5}
              value={draft.experienceYears}
              placeholder="—"
              onChange={(e) => setDraft({ ...draft, experienceYears: e.target.value })}
            />
          </Field>
          <Field label="Experience details (max 120 chars)">
            <input
              className={inputCls}
              value={draft.experienceText}
              maxLength={120}
              placeholder="e.g. 2 yrs ICU, Aster Medcity"
              onChange={(e) => setDraft({ ...draft, experienceText: e.target.value })}
            />
          </Field>
          <Field label="Country">
            <select className={inputCls} value={draft.country} onChange={(e) => setDraft({ ...draft, country: e.target.value })}>
              <option value="">—</option>
              {COUNTRIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          {/* Auto-derived ISO alpha-2 code for the selected country (AU, IN, …).
              Display-only: disabled, not held in draft state, never saved. */}
          <Field label="Country Code">
            <input
              className={inputCls}
              value={countryCodeFor(draft.country)}
              readOnly
              disabled
              placeholder="—"
              aria-label="Country code (auto-filled from the selected country)"
            />
          </Field>
          {isStudyAbroad && (
            <Field label="Study Destination">
              <select className={inputCls} value={draft.studyDestination} onChange={(e) => setDraft({ ...draft, studyDestination: e.target.value })}>
                <option value="">—</option>
                {COUNTRIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <Field label="Stage">
            {lead.status.code === "enrolled" ? (
              // Enrolled is more than a label — it has a Party record / LeadPulsePipeline row /
              // Finance TransactionDraft / Operations project already created off the back of it.
              // Leaving "enrolled" from the plain picker would desync the CRM's display from those
              // systems of record with no unwinding, so the field is locked instead of editable
              // (the API rejects the change server-side too — this is belt and suspenders).
              // Undoing an enrollment needs the dedicated Un-enroll action on the Deal card
              // (src/lib/crm-unenroll.ts), which unwinds all of it, not this form.
              <div
                className={`${inputCls} flex items-center gap-xs bg-surface-container-low text-on-surface-variant cursor-not-allowed`}
                aria-disabled="true"
              >
                <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
                  lock
                </span>
                <span className="text-body-md">Enrolled — use &ldquo;Un-enroll&rdquo; on the Deal card</span>
              </div>
            ) : (
              <select className={inputCls} value={draft.statusId} onChange={(e) => setDraft({ ...draft, statusId: e.target.value })}>
                {/* Pipeline & Enrolled are set by actions (Set deal / Enroll), not here.
                    If the lead is already in one, show it as a disabled current value. */}
                {isActionOnlyStatus(lead.status.code) && (
                  <option value={lead.status.id} disabled>
                    {lead.status.label} (set by action)
                  </option>
                )}
                {masters.statuses
                  .filter((s) => !isActionOnlyStatus(s.code))
                  .map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
              </select>
            )}
          </Field>
          {qualityAsk && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-md space-y-sm">
              <p className="text-label-sm font-semibold text-amber-900">
                {qualityAsk === "closing" ? "Rate this lead's quality to close it" : "This lead's quality rating is overdue"}
              </p>
              <LeadQualityPicker value={quality} onChange={setQuality} reasons={masters.qualityReasons} disabled={busy} />
            </div>
          )}
          {/* The other axis. Stage is where they sit in the pipeline; Status is
              what is actually happening — edited together, saved together. */}
          <Field label="Status">
            <select
              className={inputCls}
              value={draft.subStatusId}
              onChange={(e) => setDraft({ ...draft, subStatusId: e.target.value })}
            >
              <option value="">—</option>
              {groupedStatuses(masters.subStatuses).map(([group, rows]) => (
                <optgroup key={group} label={group || "Other"}>
                  {rows.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </Field>
          <Field label="Temperature">
            <select className={inputCls} value={draft.temperature} onChange={(e) => setDraft({ ...draft, temperature: e.target.value })}>
              <option value="">— Unrated</option>
              {LEAD_TEMPERATURES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </Field>
          <label className="flex items-center gap-sm text-body-sm text-on-surface">
            <input type="checkbox" checked={draft.metaShareOptOut} onChange={(e) => setDraft({ ...draft, metaShareOptOut: e.target.checked })} />
            Don&apos;t share with Meta (the candidate asked)
          </label>
          <div className="flex justify-end gap-base">
            <button type="button" className={secondaryBtn} disabled={busy} onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button type="button" className={primaryBtn} disabled={busy} onClick={() => void save()}>
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      ) : (
        <dl className="space-y-sm text-body-md">
          {waDetails && Object.keys(waDetails.suggestions).length > 0 && (
            <WaSuggestions leadId={lead.id} details={waDetails} canEdit={canEdit} />
          )}
          <Row label="Candidate" value={<WaValue leadId={lead.id} field="name" details={waDetails} canEdit={canEdit}>{lead.candidateName}</WaValue>} />
          <Row label="Email" value={<WaValue leadId={lead.id} field="email" details={waDetails} canEdit={canEdit}>{lead.email ?? "—"}</WaValue>} />
          <Row label="Phone" value={lead.phone ?? "—"} />
          <Row label="Alt. phone" value={lead.altPhone ?? "—"} />
          <Row label="Source" value={lead.source?.label ?? "—"} />
          <Row label="Service" value={lead.service?.name ?? "—"} />
          <Row
            label="Qualification"
            value={
              <WaValue leadId={lead.id} field="qualification" details={waDetails} canEdit={canEdit}>
                {qualificationText(lead.qualification?.label, lead.qualificationOther) ?? "—"}
              </WaValue>
            }
          />
          <Row
            label="Experience"
            value={
              <WaValue leadId={lead.id} field="experience" details={waDetails} canEdit={canEdit}>
                {experienceText(lead) ?? "—"}
              </WaValue>
            }
          />
          <Row label="Status" value={summaryStatusText(lead)} />
          <Row label="Temperature" value={<TemperaturePill temperature={lead.temperature} />} />
          {lead.dob && (
            <Row
              label="Date of birth"
              value={
                <WaValue leadId={lead.id} field="dob" details={waDetails} canEdit={canEdit}>
                  {lead.dob}
                </WaValue>
              }
            />
          )}
          {lead.metaShareOptOut && <Row label="Sharing" value="Not shared with Meta" />}
          {lead.age !== null && <Row label="Age" value={`${lead.age} yrs`} />}
          <Row label="Country" value={lead.country ?? "—"} />
          <Row label="Country Code" value={countryCodeFor(lead.country ?? "") || "—"} />
          {(/study abroad/i.test(lead.service?.name ?? "") || lead.studyDestination) && (
            <Row label="Study Destination" value={lead.studyDestination ?? "—"} />
          )}
          <Row label="Consultant" value={lead.assignedTo?.name ?? "Unassigned"} />
          {lead.assignedTo && lead.assignedAt && (
            <Row label="Assigned on" value={fmtDateTime(lead.assignedAt)} />
          )}
          <Row label="Created" value={fmtDateTime(lead.createdAt)} />
          {lead.extra &&
            Object.entries(lead.extra).map(([k, v]) => <Row key={k} label={k} value={String(v)} />)}
        </dl>
      )}
    </div>
  );
}

function experienceText(lead: Pick<LeadRow, "experienceYears" | "experienceText">): string | null {
  if (lead.experienceText) return lead.experienceText;
  if (lead.experienceYears == null) return null;
  return lead.experienceYears === 0 ? "Fresher" : `${lead.experienceYears} yr${lead.experienceYears === 1 ? "" : "s"}`;
}

type WaField = keyof LeadWaDetails["unverified"];

const WA_FIELD_LABEL: Record<WaField, string> = {
  name: "Name",
  qualification: "Qualification",
  experience: "Experience",
  email: "Email",
  dob: "Date of birth",
};

async function postWaDetail(leadId: string, field: WaField, action: "confirm" | "used" | "dismiss"): Promise<boolean> {
  const r = await fetch(`/api/crm/leads/${leadId}/wa-details`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, field }),
  }).catch(() => null);
  return !!r?.ok;
}

/**
 * A value the WhatsApp auto-ask filled from the candidate's own reply: shown
 * with a "WhatsApp · unverified" chip until someone confirms it (or edits it).
 */
function WaValue({
  leadId,
  field,
  details,
  canEdit,
  children,
}: {
  leadId: string;
  field: WaField;
  details: LeadWaDetails | null;
  canEdit: boolean;
  children: React.ReactNode;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const info = details?.unverified[field];
  if (!info) return <>{children}</>;
  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-xs">
      <span>{children}</span>
      <span
        className="inline-flex items-center gap-xs px-xs rounded-full border border-amber-300 bg-amber-50 text-amber-800 text-[11px] font-semibold"
        title={`Filled from the candidate's WhatsApp reply on ${fmtDateTime(info.at)}. Check it on the call.`}
      >
        WhatsApp · unverified
        {canEdit && (
          <button
            type="button"
            disabled={busy}
            className="hover:text-amber-950 disabled:opacity-60"
            title="Confirm it is right"
            aria-label={`Confirm ${WA_FIELD_LABEL[field].toLowerCase()}`}
            onClick={async () => {
              setBusy(true);
              await postWaDetail(leadId, field, "confirm");
              setBusy(false);
              router.refresh();
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: 14 }}>
              check
            </span>
          </button>
        )}
      </span>
    </span>
  );
}

function suggestionPatch(
  field: WaField,
  s: LeadWaDetails["suggestions"][WaField] & object,
): Record<string, unknown> {
  switch (field) {
    case "name":
      return { candidateName: String(s.value ?? "").trim() };
    case "email":
      return { email: String(s.value ?? "").trim() };
    case "qualification":
      return { qualificationId: String(s.value ?? "") };
    case "dob":
      return { dob: String(s.value ?? "") };
    case "experience":
      return { experienceYears: s.value == null ? null : Number(s.value), experienceText: s.text ?? "" };
  }
}

/**
 * Details from the candidate's WhatsApp reply that were not written on the
 * lead — the lead already had something different, or the field is set to
 * suggest only. One click uses it (through the normal lead edit), or dismisses it.
 */
function WaSuggestions({ leadId, details, canEdit }: { leadId: string; details: LeadWaDetails; canEdit: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rows = (Object.keys(details.suggestions) as WaField[]).filter((f) => details.suggestions[f]);

  async function use(field: WaField) {
    const s = details.suggestions[field];
    if (!s) return;
    setBusy(field);
    setError(null);
    const r = await fetch(`/api/crm/leads/${leadId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(suggestionPatch(field, s)),
    }).catch(() => null);
    if (!r?.ok) {
      const j = (await r?.json().catch(() => ({}))) as { message?: string } | undefined;
      setError(j?.message || "Couldn't save that.");
      setBusy(null);
      return;
    }
    await postWaDetail(leadId, field, "used");
    setBusy(null);
    router.refresh();
  }

  async function dismiss(field: WaField) {
    setBusy(field);
    setError(null);
    if (!(await postWaDetail(leadId, field, "dismiss"))) setError("Couldn't dismiss that.");
    setBusy(null);
    router.refresh();
  }

  return (
    <div className="rounded-lg border border-amber-300 bg-amber-50 p-sm space-y-xs">
      <p className="text-label-sm font-semibold text-amber-900">From the candidate&apos;s WhatsApp reply — check before using</p>
      {rows.map((f) => {
        const s = details.suggestions[f]!;
        return (
          <div key={f} className="flex flex-wrap items-center justify-between gap-sm text-label-sm">
            <span className="text-amber-950">
              <b>{WA_FIELD_LABEL[f]}:</b> {s.display}
              {s.current ? <span className="text-amber-800"> (lead has: {s.current})</span> : null}
            </span>
            {canEdit && (
              <span className="flex gap-xs">
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void use(f)}
                  className="h-7 px-sm rounded-md bg-amber-600 text-white font-semibold hover:bg-amber-700 disabled:opacity-60"
                >
                  {busy === f ? "Saving…" : "Use"}
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void dismiss(f)}
                  className="h-7 px-sm rounded-md border border-amber-400 text-amber-900 font-semibold hover:bg-amber-100 disabled:opacity-60"
                >
                  Dismiss
                </button>
              </span>
            )}
          </div>
        );
      })}
      {error && <p className="text-label-sm text-error">{error}</p>}
    </div>
  );
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-md">
      <dt className="text-on-surface-variant">{label}</dt>
      <dd className="text-on-surface text-right font-medium break-words">{value}</dd>
    </div>
  );
}

// ── Timeline ─────────────────────────────────────────────────────────────────
type FeedItem =
  | { kind: "note"; at: string; note: NoteRow }
  | { kind: "activity"; at: string; activity: ActivityRow };

function Timeline({
  lead,
  notes,
  timeline,
  canEdit,
  access,
}: {
  lead: LeadRow;
  notes: NoteRow[];
  timeline: ActivityRow[];
  canEdit: boolean;
  access: DetailAccess;
}) {
  const items = useMemo<FeedItem[]>(() => {
    const merged: FeedItem[] = [
      ...notes.map((n) => ({ kind: "note" as const, at: n.createdAt, note: n })),
      ...timeline.map((a) => ({ kind: "activity" as const, at: a.occurredAt, activity: a })),
    ];
    merged.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    return merged;
  }, [notes, timeline]);

  return (
    <div className={cardCls}>
      <CardHeading icon="timeline" color="#06b6d4">Timeline</CardHeading>
      {access.canAddNote && <NoteComposer leadId={lead.id} />}
      {items.length === 0 ? (
        <p className="text-on-surface-variant text-body-md">No activity yet.</p>
      ) : (
        <ul className="space-y-md">
          {items.map((it) =>
            it.kind === "note" ? (
              <NoteCard
                key={`note-${it.note.id}`}
                leadId={lead.id}
                note={it.note}
                canEdit={canEdit || (access.canAddNote && it.note.authorId === access.userId)}
                access={access}
              />
            ) : (
              <ActivityCard key={`act-${it.activity.id}`} activity={it.activity} />
            ),
          )}
        </ul>
      )}
    </div>
  );
}

function NoteComposer({ leadId }: { leadId: string }) {
  const router = useRouter();
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);

  async function add() {
    if (!body.trim() || busy) return;
    setBusy(true);
    const res = await fetch(`/api/crm/leads/${leadId}/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: body.trim() }),
    });
    setBusy(false);
    if (res.ok) {
      setBody("");
      router.refresh();
    }
  }

  return (
    <div className="space-y-xs">
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        placeholder="Enter a note…"
        rows={2}
        className="w-full px-md py-sm rounded-lg border border-outline-variant bg-surface-container-lowest focus:border-primary focus:ring-2 focus:ring-primary/20 outline-none transition text-body-md resize-y"
      />
      <div className="flex justify-end">
        <button type="button" disabled={!body.trim() || busy} onClick={add} className={primaryBtn + " h-9"}>
          {busy ? "Adding…" : "Add note"}
        </button>
      </div>
    </div>
  );
}

function NoteCard({
  leadId,
  note,
  canEdit,
  access,
}: {
  leadId: string;
  note: NoteRow;
  canEdit: boolean;
  access: DetailAccess;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(note.body);
  const [busy, setBusy] = useState(false);
  const canDelete = access.isAdmin || note.authorId === access.userId;

  async function save() {
    if (!draft.trim() || busy) return;
    setBusy(true);
    const res = await fetch(`/api/crm/leads/${leadId}/notes/${note.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: draft.trim() }),
    });
    setBusy(false);
    if (res.ok) {
      setEditing(false);
      router.refresh();
    }
  }
  async function remove() {
    if (!confirm("Delete this note?") || busy) return;
    setBusy(true);
    const res = await fetch(`/api/crm/leads/${leadId}/notes/${note.id}`, { method: "DELETE" });
    setBusy(false);
    if (res.ok) router.refresh();
  }

  return (
    <li className="rounded-lg border border-outline-variant bg-surface-container-low p-md space-y-xs">
      <div className="flex items-center gap-xs">
        <Avatar name={note.authorName} />
        <span className="text-label-sm font-semibold text-on-surface">{note.authorName}</span>
        <span className="text-label-sm text-on-surface-variant">· {fmtRelative(note.createdAt)}</span>
        {note.editedAt && <span className="text-label-sm text-on-surface-variant italic">(edited)</span>}
        {canEdit && !editing && (
          <span className="ml-auto flex items-center gap-xs">
            <button type="button" onClick={() => setEditing(true)} className="text-on-surface-variant hover:text-accent" title="Edit">
              <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
                edit
              </span>
            </button>
            {canDelete && (
              <button type="button" onClick={remove} disabled={busy} className="text-on-surface-variant hover:text-error" title="Delete">
                <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
                  delete
                </span>
              </button>
            )}
          </span>
        )}
      </div>
      {editing ? (
        <div className="space-y-xs">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={2}
            className="w-full px-md py-sm rounded-lg border border-outline-variant bg-surface-container-lowest outline-none focus:border-primary text-body-md resize-y"
          />
          <div className="flex justify-end gap-base">
            <button type="button" className={secondaryBtn + " h-9"} disabled={busy} onClick={() => { setEditing(false); setDraft(note.body); }}>
              Cancel
            </button>
            <button type="button" className={primaryBtn + " h-9"} disabled={busy} onClick={save}>
              Save
            </button>
          </div>
        </div>
      ) : (
        <p className="text-body-md text-on-surface whitespace-pre-wrap">{note.body}</p>
      )}
    </li>
  );
}

function ActivityCard({ activity }: { activity: ActivityRow }) {
  return (
    <li className="flex items-start gap-sm">
      <span className="inline-grid place-items-center h-7 w-7 rounded-full bg-surface-container-high text-on-surface-variant flex-shrink-0">
        <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
          {ACTIVITY_ICON[activity.type] ?? "bolt"}
        </span>
      </span>
      <div className="min-w-0">
        <p className="text-body-md text-on-surface">{activity.summary ?? activity.type}</p>
        {activity.note && (
          <p className="mt-xs border-l-2 border-outline-variant pl-sm text-body-md text-on-surface-variant whitespace-pre-wrap">
            {activity.note}
          </p>
        )}
        {activity.recordingUrl && (
          <a
            href={activity.recordingUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-xs inline-flex items-center gap-xs text-label-sm font-semibold text-primary hover:underline"
          >
            <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
              play_circle
            </span>
            Play recording
          </a>
        )}
        <p className="text-label-sm text-on-surface-variant">
          {activity.actorName ? `${activity.actorName} · ` : ""}
          {fmtRelative(activity.occurredAt)}
        </p>
      </div>
    </li>
  );
}

// ── Assignment ────────────────────────────────────────────────────────────────
// ── Status band ─────────────────────────────────────────────────────────────
/**
 * The second band under the stage bar: where the CONVERSATION stands.
 *
 * Shows only the statuses in the current one's group, because the change made
 * most often is a flip inside a group — "Details Sent and Awaiting
 * Confirmation" to "…and Not Responding" — and that should cost one click in
 * the same place the stage bar sits. The full list of 24 is a click away under
 * "More"; laying all of them out as pills the way stages are would run to
 * eight rows and push the lead's actual details off the screen.
 */
function StatusBar({
  lead,
  subStatuses,
  canEdit,
}: {
  lead: LeadRow;
  subStatuses: DetailMasters["subStatuses"];
  canEdit: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);

  async function setSubStatus(subStatusId: string) {
    if (!canEdit || busy || subStatusId === lead.subStatus?.id) return;
    setBusy(true);
    const res = await fetch(`/api/crm/leads/${lead.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subStatusId }),
    });
    setBusy(false);
    setOpen(false);
    if (res.ok) router.refresh();
  }

  // With no status yet, show the first group so the band is never empty — a
  // brand-new lead still gets somewhere to click.
  const currentGroup = lead.subStatus?.group ?? subStatuses[0]?.group ?? "";
  const inGroup = subStatuses.filter((s) => (s.group || "") === currentGroup);
  const days = daysInStatus(lead.subStatusSince);

  return (
    <div className="relative bg-surface-container-lowest border border-outline-variant rounded-xl shadow-sm p-md flex flex-wrap items-center gap-xs">
      <span className="text-label-sm uppercase tracking-wider text-on-surface-variant mr-xs">
        {currentGroup || "Status"}
      </span>

      {inGroup.map((s) => {
        const isCurrent = s.id === lead.subStatus?.id;
        const color = s.color ?? DEFAULT_STATUS_COLOR;
        const style: React.CSSProperties = isCurrent
          ? { backgroundColor: color, color: "#fff", boxShadow: `0 0 0 3px ${color}40, 0 4px 12px ${color}55` }
          : { backgroundColor: `${color}14`, color, border: `1px solid ${color}40` };
        return (
          <button
            key={s.id}
            type="button"
            disabled={!canEdit || busy}
            onClick={() => setSubStatus(s.id)}
            style={style}
            className={
              "inline-flex items-center gap-xs h-9 px-md text-label-sm font-semibold rounded-lg transition disabled:cursor-default" +
              (canEdit ? " cursor-pointer hover:brightness-105" : "")
            }
            title={canEdit ? `Set status: ${s.label}` : s.label}
          >
            {isCurrent && (
              <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
                radio_button_checked
              </span>
            )}
            {s.label}
          </button>
        );
      })}

      {/* How long they have been sitting here. The number is the point: the same
          status at 2 days and at 94 days are different problems. */}
      {days !== null && (
        <span className={"text-label-sm " + (days >= STATUS_STALE_DAYS ? "text-amber-700 font-semibold" : "text-on-surface-variant")}>
          · {days}d
        </span>
      )}
      {lead.subStatus && days === null && (
        <span className="text-label-sm text-on-surface-variant" title="Set before this lead was tracked">
          · not timed yet
        </span>
      )}

      {canEdit && (
        <button
          type="button"
          disabled={busy}
          onClick={() => setOpen((v) => !v)}
          className="ml-auto inline-flex items-center gap-xs h-9 px-md text-label-sm font-semibold rounded-lg border border-outline-variant text-on-surface-variant hover:text-primary hover:border-primary transition"
        >
          More
          <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
            {open ? "expand_less" : "expand_more"}
          </span>
        </button>
      )}

      {open && (
        <>
          {/* Backdrop catches the outside click; transparent so the band stays visible. */}
          <button
            type="button"
            aria-label="Close status picker"
            onClick={() => setOpen(false)}
            className="fixed inset-0 z-40 cursor-default"
          />
          <div className="absolute right-md top-full mt-xs z-50 w-[min(28rem,calc(100vw-2rem))] max-h-[60vh] overflow-auto bg-surface-container-lowest border border-outline-variant rounded-xl shadow-lg p-sm">
            {groupedStatuses(subStatuses).map(([group, rows]) => (
              <div key={group} className="mb-sm last:mb-0">
                <div className="px-sm py-xs text-label-sm uppercase tracking-wider text-on-surface-variant">
                  {group || "Other"}
                </div>
                {rows.map((s) => {
                  const isCurrent = s.id === lead.subStatus?.id;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      disabled={busy}
                      onClick={() => setSubStatus(s.id)}
                      className={
                        "w-full text-left flex items-center gap-sm px-sm py-xs rounded-lg text-body-md hover:bg-surface-container-low transition " +
                        (isCurrent ? "font-semibold text-on-surface" : "text-on-surface-variant")
                      }
                    >
                      <span
                        className="inline-block w-2.5 h-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: s.color ?? DEFAULT_STATUS_COLOR }}
                      />
                      {s.label}
                      {isCurrent && (
                        <span className="material-symbols-outlined ml-auto text-primary" style={{ fontSize: 18 }}>
                          check
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/** Under the status band on a Counselling Done lead: what the status means, and what is still blank. */
function CounsellingNote({ missing }: { missing: MissingDetail[] }) {
  return (
    <div className="mb-md rounded-xl border border-outline-variant bg-surface-container-lowest px-md py-sm text-label-sm text-on-surface-variant">
      {missing.length > 0 && (
        <p className="mb-xs font-semibold text-on-surface">
          Counselling Done still needs: {missing.map((m) => MISSING_LABEL[m]).join(", ")}.
        </p>
      )}
      <details>
        <summary className="cursor-pointer">When to use Counselling Done</summary>
        <ul className="mt-xs list-disc pl-lg space-y-[2px]">
          {COUNSELLED_RULE.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}

/** The quality rule's view of a lead (see crm-lead-quality.ts). */
function qualitySubjectOf(lead: LeadRow): QualitySubject {
  return {
    qualityRating: lead.quality.rating,
    qualityDueAt: lead.quality.dueAt,
    assignedToId: lead.assignedTo?.id ?? null,
    statusCode: lead.status.code,
  };
}

function fmtDay(iso: string): string {
  const d = new Date(iso);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

// ── Quality band ────────────────────────────────────────────────────────────
// The lead's quality rating under the stage and status bands: the four
// ratings as pills (the current one filled), why, who said so, and — while
// unrated — when it falls due. Clicking a pill opens the rating dialog with
// that rating picked; nothing saves on a single click.
function QualityBar({
  lead,
  canEdit,
  overdueForMe,
  onRate,
}: {
  lead: LeadRow;
  canEdit: boolean;
  /** Overdue AND this viewer is the BDE who owes it — the band turns red. */
  overdueForMe: boolean;
  onRate: (rating: LeadQualityRating) => void;
}) {
  const q = lead.quality;
  const subject = qualitySubjectOf(lead);
  const now = new Date();
  const overdue = isQualityOverdue(subject, now);
  const days = daysUntilQualityDue(q.dueAt, now);

  let dueText: React.ReactNode = null;
  if (!q.rating) {
    if (!qualityPending(subject)) {
      dueText = <span className="text-on-surface-variant">Not required for this lead</span>;
    } else if (overdue) {
      dueText = <span className="text-error font-semibold">Overdue, was due {fmtDay(q.dueAt!)}</span>;
    } else {
      dueText = (
        <span className="text-on-surface-variant">
          Due by {fmtDay(q.dueAt!)}
          {days !== null && days <= 1 ? (days <= 0 ? " (today)" : " (tomorrow)") : ""}
        </span>
      );
    }
  }

  return (
    <div
      className={
        "bg-surface-container-lowest rounded-xl shadow-sm p-md flex flex-wrap items-center gap-xs border " +
        (overdueForMe ? "border-2 border-error" : "border-outline-variant")
      }
    >
      <span className="text-label-sm uppercase tracking-wider text-on-surface-variant mr-xs">Lead quality</span>
      {LEAD_QUALITIES.map((opt) => {
        const isCurrent = q.rating === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            disabled={!canEdit}
            onClick={() => onRate(opt.value)}
            style={qualityChipStyle(opt, isCurrent)}
            className={
              "inline-flex items-center gap-xs h-9 px-md text-label-sm font-semibold rounded-lg transition text-on-surface disabled:cursor-default" +
              (canEdit ? " cursor-pointer hover:brightness-105" : "")
            }
            title={canEdit ? `${opt.label}: ${opt.hint}` : opt.hint}
          >
            {isCurrent ? (
              <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
                radio_button_checked
              </span>
            ) : (
              <QualityDot color={opt.color} />
            )}
            {opt.label}
          </button>
        );
      })}
      {q.rating ? (
        <span className="text-label-sm text-on-surface-variant min-w-0">
          {q.reason ? <b className="text-on-surface">{q.reason.label}</b> : null}
          {q.reason && q.note ? " · " : ""}
          {q.note ? <span className="italic">&ldquo;{q.note}&rdquo;</span> : null}
          {q.ratedBy || q.ratedAt ? (
            <>
              {q.reason || q.note ? " · " : ""}
              rated{q.ratedBy ? ` by ${q.ratedBy}` : ""}
              {q.ratedAt ? `, ${fmtDay(q.ratedAt)}` : ""}
            </>
          ) : null}
        </span>
      ) : (
        <span className="text-label-sm">{dueText}</span>
      )}
    </div>
  );
}

/** "Details Sent and Not Responding · 45d" for the Summary read-only row. */
function summaryStatusText(lead: LeadRow): string {
  if (!lead.subStatus) return "—";
  const days = daysInStatus(lead.subStatusSince);
  return days === null ? lead.subStatus.label : `${lead.subStatus.label} · ${days}d`;
}

/** Group statuses by heading, preserving the masters' journey order. */
function groupedStatuses(rows: DetailMasters["subStatuses"]): [string, DetailMasters["subStatuses"]][] {
  const out: [string, DetailMasters["subStatuses"]][] = [];
  for (const r of rows) {
    const last = out[out.length - 1];
    if (last && last[0] === (r.group || "")) last[1].push(r);
    else out.push([r.group || "", [r]]);
  }
  return out;
}

function AssignmentCard({ lead, masters, canAssign }: { lead: LeadRow; masters: DetailMasters; canAssign: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function assign(value: string) {
    setBusy(true);
    const res = await fetch(`/api/crm/leads/${lead.id}/assign`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ assignedToId: value || null }),
    });
    setBusy(false);
    if (res.ok) router.refresh();
  }

  return (
    <div className={cardCls}>
      <CardHeading icon="badge" color="#8b5cf6">Consultant</CardHeading>
      <div className="flex items-center gap-sm">
        <Avatar name={lead.assignedTo?.name ?? null} />
        <div className="flex flex-col">
          <span className="text-body-md text-on-surface font-medium">{lead.assignedTo?.name ?? "Unassigned"}</span>
          {lead.assignedTo && lead.assignedAt && (
            <span className="text-label-sm text-on-surface-variant">Assigned {fmtDateTime(lead.assignedAt)}</span>
          )}
        </div>
      </div>
      {canAssign && (
        <Field label="Assign / reassign">
          <select className={inputCls} disabled={busy} value={lead.assignedTo?.id ?? ""} onChange={(e) => assign(e.target.value)}>
            <option value="">Unassigned</option>
            {masters.bdes.map((b) => (
              <option key={b.userId} value={b.userId}>
                {b.displayName}
              </option>
            ))}
          </select>
        </Field>
      )}
    </div>
  );
}


// ── Deal & enrollment ───────────────────────────────────────────────────────
function pipelineBadgeStyle(status: string): React.CSSProperties {
  const c = status === "closed_won" ? "#16a34a" : status === "lost" ? "#dc2626" : "#3b82f6";
  return { backgroundColor: `${c}22`, color: c, border: `1px solid ${c}66` };
}
function DealRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-base">
      <dt className="text-label-sm text-on-surface-variant">{label}</dt>
      <dd className="text-on-surface text-right">{value}</dd>
    </div>
  );
}

function DealCard({
  lead,
  masters,
  userId,
  canEdit,
  canReEnroll,
  canUnenroll,
  enrollment,
}: {
  lead: LeadRow;
  masters: DetailMasters;
  userId: string;
  canEdit: boolean;
  /** Any consultant (BDE/CRM admin) — may enroll this candidate in a further service. */
  canReEnroll: boolean;
  /** Admin / supervisor / CRM-admin — may undo an accidental enrollment. */
  canUnenroll: boolean;
  enrollment: EnrollmentDTO | null;
}) {
  const router = useRouter();
  const [modal, setModal] = useState<null | "deal" | "enroll" | "fix">(null);
  const [reopenOpen, setReopenOpen] = useState(false);
  const [unenrollOpen, setUnenrollOpen] = useState(false);
  const [celebrateName, setCelebrateName] = useState<string | null>(null);
  const isEnrolled = lead.status.code === "enrolled";
  const hasDeal = lead.expectedValue != null || lead.expectedCloseDate != null;

  return (
    <div className={cardCls}>
      <div className="flex items-center justify-between">
        <CardHeading icon="handshake" color="#10b981">Deal</CardHeading>
        {lead.pipelineStatus && (
          <span
            className="px-xs py-[2px] rounded-full text-[10px] font-bold uppercase tracking-wider"
            style={pipelineBadgeStyle(lead.pipelineStatus)}
          >
            {lead.pipelineStatus === "closed_won" ? "Won" : lead.pipelineStatus === "lost" ? "Lost" : "In forecast"}
          </span>
        )}
      </div>

      <dl className="space-y-xs">
        <DealRow label="Service" value={lead.service?.name ?? "—"} />
        <DealRow
          label="Expected value"
          value={lead.expectedValue != null ? `₹${lead.expectedValue.toLocaleString("en-IN")}` : "—"}
        />
        <DealRow
          label="Expected close"
          value={lead.expectedCloseDate ? new Date(lead.expectedCloseDate).toLocaleDateString("en-IN") : "—"}
        />
        <DealRow
          label="Candidate"
          value={
            lead.party ? (
              <span className="inline-flex items-center gap-xs text-green-700">
                {lead.party.name}
                <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
                  verified
                </span>
              </span>
            ) : (
              "Not enrolled"
            )
          }
        />
      </dl>

      {canEdit && (
        <div className="flex flex-wrap items-center gap-base pt-xs">
          {/* Once enrolled with the sheet, the deal is the enrollment's: its total and
              date change through Edit details, and Finance's check (never here). */}
          {!(isEnrolled && enrollment) && (
            <button type="button" className={secondaryBtn + " h-9"} onClick={() => setModal("deal")}>
              {hasDeal ? "Edit deal" : "Set deal"}
            </button>
          )}
          {isEnrolled ? (
            <span className="inline-flex items-center gap-xs text-green-700 font-semibold text-label-sm">
              <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
                verified
              </span>
              {enrollment ? `Enrolled · ${ENROLLMENT_STATUS_LABEL[enrollment.status]}` : "Enrolled"}
            </span>
          ) : (
            <button type="button" className={primaryBtn + " h-9"} onClick={() => setModal("enroll")}>
              Enroll
            </button>
          )}
        </div>
      )}

      {isEnrolled && enrollment && (
        <EnrollmentStatusPanel
          enrollment={enrollment}
          canEdit={canEdit}
          canDecide={canUnenroll}
          onFix={() => setModal("fix")}
          onChanged={() => router.refresh()}
        />
      )}

      {/* Post-enrollment actions. */}
      {isEnrolled && (canReEnroll || canUnenroll) && (
        <div className="pt-xs flex flex-wrap items-center gap-base">
          {/* Re-enrollment: a candidate whose service is done comes back for another.
              Opens a follow-up lead for the second service (worked + enrolled via the
              normal flow). Available to any consultant, not just this lead's owner. */}
          {canReEnroll && (
            <button
              type="button"
              className={secondaryBtn + " h-9 inline-flex items-center gap-xs"}
              onClick={() => setReopenOpen(true)}
            >
              <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
                replay
              </span>
              Reopen for another service
            </button>
          )}
          {/* The "dedicated action" the stage picker and the lead PATCH API both
              point at: an enrollment recorded in Finance / Marketing / Operations
              can only be left through an undo that unwinds all three. */}
          {canUnenroll && (
            <button
              type="button"
              className={secondaryBtn + " h-9 inline-flex items-center gap-xs text-red-700 border-red-200 hover:bg-red-50"}
              onClick={() => setUnenrollOpen(true)}
            >
              <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
                undo
              </span>
              Un-enroll
            </button>
          )}
        </div>
      )}

      {modal === "deal" && <DealModal lead={lead} masters={masters} onClose={() => setModal(null)} />}
      {modal === "enroll" && (
        <EnrollFlow
          lead={lead}
          masters={masters}
          userId={userId}
          canBackdate={canUnenroll}
          onClose={() => setModal(null)}
          onEnrolled={(name) => {
            setModal(null);
            setCelebrateName(name);
          }}
        />
      )}
      {modal === "fix" && enrollment && (
        <EnrollSheet
          mode="edit"
          leadId={lead.id}
          candidateName={lead.candidateName}
          leadCountry={lead.country}
          services={masters.services}
          serviceId={lead.service?.id ?? null}
          expectedValue={lead.expectedValue}
          canBackdate={canUnenroll}
          initial={enrollment.fields}
          financeNote={enrollment.status === "verified" ? null : enrollment.financeNote}
          onClose={() => setModal(null)}
          onDone={() => {
            setModal(null);
            router.refresh();
          }}
        />
      )}

      {unenrollOpen && (
        <UnenrollModal
          lead={lead}
          masters={masters}
          onClose={() => setUnenrollOpen(false)}
          onDone={() => {
            setUnenrollOpen(false);
            router.refresh();
          }}
        />
      )}

      {reopenOpen && (
        <ReopenServiceModal
          lead={lead}
          masters={masters}
          onClose={() => setReopenOpen(false)}
          onReopened={(leadId) => {
            setReopenOpen(false);
            // Land the consultant on the new follow-up lead so they can work it.
            router.push(`/crm/leads/${leadId}`);
          }}
        />
      )}

      {celebrateName && (
        <EnrollCelebration
          name={celebrateName}
          onDone={() => {
            setCelebrateName(null);
            router.refresh();
          }}
        />
      )}
    </div>
  );
}

// Undo an accidental enrollment. Enrolling wrote across Finance (a revenue
// draft), Marketing (a closed-won tick in the owner's month) and Operations (a
// project with its full step list), so this dialog fetches a server-computed
// plan first and shows exactly what will be reversed, what is deliberately kept,
// and — when the money has already moved past the draft stage — why it refuses.
function UnenrollModal({
  lead,
  masters,
  onClose,
  onDone,
}: {
  lead: LeadRow;
  masters: DetailMasters;
  onClose: () => void;
  onDone: () => void;
}) {
  type Plan = {
    candidateName: string;
    serviceName: string | null;
    enrolledValue: number | null;
    enrolledAt: string | null;
    blockers: { code: string; message: string }[];
    warnings: { code: string; message: string }[];
    effects: string[];
    retained: string[];
  };
  const [plan, setPlan] = useState<Plan | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [reason, setReason] = useState("");

  // Stages the lead may land in. Unlike the ordinary stage picker this DOES
  // offer "Pipeline", and prefers it: the deal survives the undo (its pipeline
  // row goes back to `open`), so a previously-enrolled lead belongs back in the
  // forecast rather than dropped to a generic working status.
  const targets = useMemo(() => masters.statuses.filter((st) => canUnenrollInto(st.code)), [masters.statuses]);
  const [statusId, setStatusId] = useState(
    () =>
      targets.find((st) => st.code === "pipeline")?.id ??
      targets.find((st) => st.code === "follow_up")?.id ??
      targets[0]?.id ??
      "",
  );

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const res = await fetch(`/api/crm/leads/${lead.id}/unenroll`, { cache: "no-store" });
        const j = await res.json().catch(() => null);
        if (!live) return;
        if (!res.ok) setError(j?.message || j?.error || "Couldn't work out what this enrollment created.");
        else setPlan(j.plan as Plan);
      } catch {
        if (live) setError("Couldn't reach the server.");
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => {
      live = false;
    };
  }, [lead.id]);

  const blocked = !!plan && plan.blockers.length > 0;
  const needsAck = !!plan && plan.warnings.length > 0;

  async function submit() {
    if (!statusId) return setError("Pick the status to move the lead to.");
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/crm/leads/${lead.id}/unenroll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ toStatusId: statusId, reason: reason.trim() || null, acknowledge: acknowledged }),
    });
    if (!res.ok) {
      const j = await res.json().catch(() => null);
      setBusy(false);
      return setError(j?.message || j?.error || "Couldn't undo the enrollment.");
    }
    setBusy(false);
    onDone();
  }

  return (
    <Modal title="Undo enrollment" onClose={onClose} busy={busy}>
      {loading ? (
        <p className="text-body-sm text-on-surface-variant">Working out what this enrollment created…</p>
      ) : (
        <div className="space-y-md">
          {plan && (
            <p className="text-body-sm text-on-surface-variant">
              <b>{plan.candidateName}</b>
              {plan.serviceName ? ` · ${plan.serviceName}` : ""}
              {plan.enrolledValue != null ? ` · ₹${plan.enrolledValue.toLocaleString("en-IN")}` : ""}
              {plan.enrolledAt ? ` · enrolled ${new Date(plan.enrolledAt).toLocaleDateString("en-IN")}` : ""}
            </p>
          )}

          {plan?.blockers.map((b) => (
            <p key={b.code} className="text-body-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-md">
              {b.message}
            </p>
          ))}

          {!blocked && plan && plan.effects.length > 0 && (
            <div>
              <span className="block text-label-sm text-on-surface-variant mb-xs">This will reverse</span>
              <ul className="text-body-sm text-on-surface space-y-xs list-disc pl-lg">
                {plan.effects.map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            </div>
          )}

          {!blocked &&
            plan?.warnings.map((w) => (
              <label
                key={w.code}
                className="flex items-start gap-xs text-body-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-lg p-md cursor-pointer"
              >
                <input
                  type="checkbox"
                  className="mt-[3px]"
                  checked={acknowledged}
                  onChange={(e) => setAcknowledged(e.target.checked)}
                />
                <span>{w.message}</span>
              </label>
            ))}

          {!blocked && plan && plan.retained.length > 0 && (
            <div>
              <span className="block text-label-sm text-on-surface-variant mb-xs">Left as it is</span>
              <ul className="text-body-sm text-on-surface-variant space-y-xs list-disc pl-lg">
                {plan.retained.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            </div>
          )}

          {!blocked && (
            <>
              <Field label="Move the lead to">
                <select className={inputCls} value={statusId} onChange={(e) => setStatusId(e.target.value)}>
                  {targets.map((st) => (
                    <option key={st.id} value={st.id}>
                      {st.label}
                    </option>
                  ))}
                </select>
                <span className="block text-label-sm text-on-surface-variant mt-xs">
                  The deal itself survives the undo, so <b>Pipeline</b> is usually right — the lead goes back to being a
                  live deal in the forecast. Pick a working status instead if the candidate has actually gone cold.
                </span>
              </Field>
              <Field label="Reason (optional)">
                <input
                  className={inputCls}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g. enrolled by mistake — candidate is still deciding"
                  maxLength={500}
                />
              </Field>
            </>
          )}

          {error && <p className="text-body-sm text-red-600">{error}</p>}

          <div className="flex justify-end gap-base">
            <button type="button" className={secondaryBtn} disabled={busy} onClick={onClose}>
              {blocked ? "Close" : "Cancel"}
            </button>
            {!blocked && (
              <button
                type="button"
                className={primaryBtn}
                disabled={busy || !plan || (needsAck && !acknowledged)}
                onClick={submit}
              >
                {busy ? "Undoing…" : "Undo enrollment"}
              </button>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

function DealModal({ lead, masters, onClose }: { lead: LeadRow; masters: DetailMasters; onClose: () => void }) {
  const router = useRouter();
  const l2Bdes = masters.bdes.filter((b) => b.role === "l2");
  const assigneeIsL2 = !!lead.assignedTo && l2Bdes.some((b) => b.userId === lead.assignedTo!.id);
  const [serviceId, setServiceId] = useState(lead.service?.id ?? "");
  const [value, setValue] = useState(lead.expectedValue != null ? String(lead.expectedValue) : "");
  const [closeDate, setCloseDate] = useState(lead.expectedCloseDate ? lead.expectedCloseDate.slice(0, 10) : "");
  const [ownerId, setOwnerId] = useState(assigneeIsL2 ? lead.assignedTo!.id : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setError(null);
    if (!serviceId) return setError("Pick a service.");
    if (!(Number(value) > 0)) return setError("Enter an expected value.");
    if (!closeDate) return setError("Pick an expected close date.");
    if (!assigneeIsL2 && !ownerId) return setError("Choose an L2 BDE as the deal owner.");
    setBusy(true);
    const res = await fetch(`/api/crm/leads/${lead.id}/deal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        serviceId,
        expectedValue: Number(value),
        expectedCloseDate: closeDate || undefined,
        ownerUserId: assigneeIsL2 ? undefined : ownerId,
      }),
    });
    setBusy(false);
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
      setError(d.message || d.error || "Could not save.");
      return;
    }
    onClose();
    router.refresh();
  }

  return (
    <Modal title="Set deal" onClose={onClose} busy={busy}>
      <Field label="Service">
        <select className={inputCls} value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
          <option value="">Select…</option>
          {masters.services.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Expected value (₹)">
        <input className={inputCls} type="number" min={0} value={value} onChange={(e) => setValue(e.target.value)} />
      </Field>
      <Field label="Expected close date">
        <input className={inputCls} type="date" value={closeDate} onChange={(e) => setCloseDate(e.target.value)} />
      </Field>
      {!assigneeIsL2 && (
        <Field label="Deal owner (L2 BDE)">
          <select className={inputCls} value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
            <option value="">Select an L2 BDE…</option>
            {l2Bdes.map((b) => (
              <option key={b.userId} value={b.userId}>
                {b.displayName}
              </option>
            ))}
          </select>
        </Field>
      )}
      {error && <p className="text-label-sm text-error">{error}</p>}
      <div className="flex justify-end gap-base pt-xs">
        <button type="button" className={secondaryBtn} disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className={primaryBtn} disabled={busy} onClick={submit}>
          {busy ? "Saving…" : "Save deal"}
        </button>
      </div>
    </Modal>
  );
}

// Enroll: the Enroll sheet (src/components/crm/EnrollSheet.tsx), plus the two
// things only this page knows: the deal owner when the lead's consultant isn't
// an L2, and the lead quality rating enrolling may require.
function EnrollFlow({
  lead,
  masters,
  userId,
  canBackdate,
  onClose,
  onEnrolled,
}: {
  lead: LeadRow;
  masters: DetailMasters;
  userId: string;
  canBackdate: boolean;
  onClose: () => void;
  onEnrolled: (name: string) => void;
}) {
  const l2Bdes = masters.bdes.filter((b) => b.role === "l2");
  const assigneeIsL2 = !!lead.assignedTo && l2Bdes.some((b) => b.userId === lead.assignedTo!.id);
  const [ownerId, setOwnerId] = useState(assigneeIsL2 ? lead.assignedTo!.id : "");
  // Enrolling closes the lead, so an unrated one is rated here too.
  const [quality, setQuality] = useState<QualityDraft>(() => qualityDraftFrom(lead.quality));
  const qualityAsk = qualityGate(qualitySubjectOf(lead), { actorId: userId, now: new Date(), nextStage: { code: "enrolled", kind: "won" } });
  const node = (
    <>
      {!assigneeIsL2 && (
        <Field label="Deal owner (L2 BDE)">
          <select className={inputCls} value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
            <option value="">Select an L2 BDE…</option>
            {l2Bdes.map((b) => (
              <option key={b.userId} value={b.userId}>
                {b.displayName}
              </option>
            ))}
          </select>
        </Field>
      )}
      {qualityAsk && (
        <Field label="Lead quality (required to enroll)">
          <LeadQualityPicker value={quality} onChange={setQuality} reasons={masters.qualityReasons} disabled={false} />
        </Field>
      )}
    </>
  );
  const problem = !assigneeIsL2 && !ownerId ? "Choose an L2 BDE as the deal owner." : qualityAsk ? qualityDraftError(quality) : null;
  return (
    <EnrollSheet
      mode="enroll"
      leadId={lead.id}
      candidateName={lead.candidateName}
      leadCountry={lead.country}
      services={masters.services}
      serviceId={lead.service?.id ?? null}
      expectedValue={lead.expectedValue}
      canBackdate={canBackdate}
      extra={{
        node,
        problem,
        payload: { ownerUserId: assigneeIsL2 ? undefined : ownerId, ...(qualityAsk ? { quality: qualityPayload(quality) } : {}) },
      }}
      onClose={onClose}
      onDone={() => onEnrolled(lead.candidateName)}
    />
  );
}

const inrAmount = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

// Where Finance is with this enrollment, and what the BDE or the sales head can
// do about it: fix and resend, decide a first payment under the minimum.
function EnrollmentStatusPanel({
  enrollment: e,
  canEdit,
  canDecide,
  onFix,
  onChanged,
}: {
  enrollment: EnrollmentDTO;
  canEdit: boolean;
  /** The sales head: may approve a smaller first payment, and un-enroll. */
  canDecide: boolean;
  onFix: () => void;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const f = e.fields;
  const open = e.status === "pending" || e.status === "sent_back" || e.status === "not_received";

  async function decide(approve: boolean) {
    const note = window.prompt(approve ? "Approve the smaller first payment. Note (optional):" : "Reject the smaller first payment. Why?") ;
    if (note === null) return;
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/crm/leads/${e.leadId}/enrollment/exception`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ approve, note, expectedFirstAmount: f.firstAmount }),
    });
    setBusy(false);
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { message?: string };
      setError(d.message ?? "Couldn't save the decision.");
      return;
    }
    onChanged();
  }

  const tone =
    e.status === "verified" ? "border-green-200 bg-green-50" : e.status === "pending" ? "border-outline-variant bg-surface-container-low" : "border-red-200 bg-red-50";
  return (
    <div className={`rounded-lg border p-sm text-label-sm flex flex-col gap-xs ${tone}`} data-testid="enrollment-status">
      <div className="font-semibold text-on-surface">{ENROLLMENT_STATUS_LABEL[e.status]}</div>
      {f.firstAmount != null && f.paidOn ? (
        <div className="text-on-surface-variant">
          First payment {inrAmount(f.firstAmount)} into {f.paymentMode} on {formatEnrollDate(f.paidOn)}
          {f.utr ? ` · UTR ${f.utr}` : ""}
        </div>
      ) : (
        <div className="text-on-surface-variant">No payment details yet (enrolled from an older app). Add them so Finance can verify.</div>
      )}
      {e.status === "pending" && <div className="text-on-surface-variant">Finance is checking the payment against the bank.</div>}
      {e.status === "verified" && (
        <div className="text-green-800">
          Verified{e.verifiedByName ? ` by ${e.verifiedByName}` : ""}
          {e.verifiedAt ? ` on ${formatEnrollDate(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(e.verifiedAt)))}` : ""}
          {e.invoice ? ` · invoice ${e.invoice.number}` : ""}
        </div>
      )}
      {(e.status === "sent_back" || e.status === "not_received") && e.financeNote && (
        <div className="text-red-800">
          <b>Finance:</b> {e.financeNote}
          {e.status === "not_received" ? " An un-enroll was requested from the sales head." : ""}
        </div>
      )}
      {e.exception === "pending" && (
        <div className="text-amber-800">
          The first payment is under {inrAmount(MIN_FIRST_PAYMENT)}: waiting for the sales head to approve it.
        </div>
      )}
      {e.exception === "rejected" && (
        <div className="text-red-800">The sales head rejected the smaller first payment{e.exceptionNote ? `: ${e.exceptionNote}` : ""}. The enrollment should be undone.</div>
      )}
      {e.exception === "approved" && (
        <div className="text-on-surface-variant">
          Smaller first payment approved{e.exceptionByName ? ` by ${e.exceptionByName}` : ""}.
        </div>
      )}
      <div className="flex flex-wrap gap-xs pt-xs">
        {open && canEdit && (
          <button type="button" className={secondaryBtn + " h-8"} onClick={onFix} disabled={busy}>
            {e.status === "pending" ? (f.firstAmount == null ? "Add payment details" : "Edit details") : "Fix and send again"}
          </button>
        )}
        {open && canDecide && e.exception === "pending" && (
          <>
            <button type="button" className={primaryBtn + " h-8"} onClick={() => decide(true)} disabled={busy}>
              Approve smaller payment
            </button>
            <button type="button" className={secondaryBtn + " h-8"} onClick={() => decide(false)} disabled={busy}>
              Reject
            </button>
          </>
        )}
      </div>
      {error && <p className="text-error">{error}</p>}
    </div>
  );
}

// Reopen an existing candidate for a FURTHER service. Does NOT enroll — it opens
// a new Follow-up lead for the second service (pre-linked to the same candidate,
// primary source "Existing Candidate", original source preserved) plus a
// follow-up task. The consultant then works it and enrolls via the normal
// Set-deal → Enroll flow, which is where counts + the finance draft happen.
function ReopenServiceModal({
  lead,
  masters,
  onClose,
  onReopened,
}: {
  lead: LeadRow;
  masters: DetailMasters;
  onClose: () => void;
  /** Fired on success — hands the NEW follow-up lead id so the caller can navigate. */
  onReopened: (newLeadId: string) => void;
}) {
  const [serviceId, setServiceId] = useState("");
  // Preserved original source — defaults to the candidate's current source.
  const [originalSourceId, setOriginalSourceId] = useState(lead.source?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setError(null);
    if (!serviceId) return setError("Pick a service.");
    setBusy(true);
    const res = await fetch(`/api/crm/leads/${lead.id}/reenroll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        serviceId,
        originalSourceId: originalSourceId || undefined,
      }),
    });
    setBusy(false);
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
      setError(d.message || d.error || "Could not reopen.");
      return;
    }
    const d = (await res.json().catch(() => ({}))) as { leadId?: string };
    if (d.leadId) onReopened(d.leadId);
    else onClose();
  }

  return (
    <Modal title="Reopen for another service" onClose={onClose} busy={busy}>
      <p className="text-label-sm text-on-surface-variant">
        Opens a <b>new follow-up lead</b> for {lead.candidateName} in the chosen service and raises a follow-up task — work
        it like any lead and <b>Enroll</b> it once the deal closes (that&apos;s when it counts as an enrollment and drafts
        the revenue). The new lead&apos;s source is recorded as <b>&ldquo;Existing Candidate,&rdquo;</b> keeping their
        original source for attribution.
      </p>
      <Field label="Service">
        <select className={inputCls} value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
          <option value="">Select…</option>
          {masters.services
            .filter((s) => s.id !== lead.service?.id)
            .map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
        </select>
      </Field>
      <Field label="Original source (kept for attribution)">
        <select className={inputCls} value={originalSourceId} onChange={(e) => setOriginalSourceId(e.target.value)}>
          <option value="">— None —</option>
          {masters.sources.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
      </Field>
      {error && <p className="text-label-sm text-error">{error}</p>}
      <div className="flex justify-end gap-base pt-xs">
        <button type="button" className={secondaryBtn} disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className={primaryBtn} disabled={busy} onClick={submit}>
          {busy ? "Reopening…" : "Reopen for follow-up"}
        </button>
      </div>
    </Modal>
  );
}

// ── Lead info (right rail) ──────────────────────────────────────────────────
// `canEdit` (admin OR the assigned consultant) may link/unlink the lead to an
// existing candidate record — e.g. a husband's enquiry for his wife, whose
// candidate record already exists, gets linked to her.
function LeadInfoCard({
  lead,
  masters,
  canEdit,
  referredBy,
  rewardEarned,
  canSetReferrer,
}: {
  lead: LeadRow;
  masters: DetailMasters;
  canEdit: boolean;
  referredBy: LeadReferralDTO["referredBy"];
  rewardEarned: LeadReferralDTO["rewardEarned"];
  /** Whoever hands out leads may set or change who referred one. */
  canSetReferrer: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [editingReferrer, setEditingReferrer] = useState(false);

  async function linkParty(value: string | null) {
    setBusy(true);
    const res = await fetch(`/api/crm/leads/${lead.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ partyId: value || null }),
    });
    setBusy(false);
    if (res.ok) router.refresh();
  }

  return (
    <div className={cardCls}>
      <CardHeading icon="info" color="#3b82f6">Lead detail</CardHeading>
      <dl className="space-y-sm text-body-md">
        <div className="flex justify-between gap-md">
          <dt className="text-on-surface-variant">Stage</dt>
          <dd>
            <StatusPill status={lead.status} />
          </dd>
        </div>
        <Row label="Source" value={lead.source?.label ?? "—"} />
        {/* Only a lead referred when it was created has a referrer. One already
            in the CRM is never counted, so there is no way to add one later —
            only to correct it. */}
        {referredBy && !editingReferrer && (
          <Row
            label="Referred by"
            value={
              <span className="inline-flex flex-wrap items-center justify-end gap-xs">
                <Link href={`/crm/leads/${referredBy.id}`} className="font-semibold text-on-surface hover:text-primary hover:underline">
                  {referredBy.candidateName}
                </Link>
                {rewardEarned && <RewardPill reward={rewardEarned} />}
                {canSetReferrer && rewardEarned?.status !== "paid" && (
                  <button
                    type="button"
                    onClick={() => setEditingReferrer(true)}
                    className="text-label-sm font-semibold text-primary hover:underline"
                  >
                    Change
                  </button>
                )}
              </span>
            }
          />
        )}
        {referredBy && editingReferrer && (
          <ReferredByEditor leadId={lead.id} current={referredBy} onClose={() => setEditingReferrer(false)} />
        )}
        <Row label="Service" value={lead.service?.name ?? "—"} />
        <Row label="Qualification" value={qualificationText(lead.qualification?.label, lead.qualificationOther) ?? "—"} />
        {lead.status.code === "duplicate" && (
          <div className="rounded-lg bg-amber-50 text-amber-800 border border-amber-200 px-md py-sm text-label-sm">
            Flagged as a possible duplicate.
          </div>
        )}
      </dl>
      <div className="pt-xs border-t border-outline-variant">
        <div className="flex justify-between gap-md text-body-md">
          <span className="text-on-surface-variant">Linked candidate</span>
          <span className="text-on-surface font-medium">{lead.party?.name ?? "Not linked"}</span>
        </div>
        {canEdit && (
          <CandidateLinkPicker
            current={lead.party ? { id: lead.party.id, name: lead.party.name } : null}
            parties={masters.parties}
            busy={busy}
            onLink={linkParty}
          />
        )}
      </div>
    </div>
  );
}

// ── Referral link ───────────────────────────────────────────────────────────
// The candidate's personal /r/<code> link, made on first ask by anyone who can
// open the lead, and what it has brought in. A consultant copies it (or sends it
// straight to the candidate's WhatsApp) for them to share with friends and
// groups; every new lead from it is filed under this candidate.
const linkBtn =
  "inline-flex items-center gap-xs h-9 px-md rounded-lg border border-outline-variant text-on-surface-variant text-label-sm font-semibold hover:bg-surface-container-low transition disabled:opacity-60";

function ReferralCard({ lead, referral, canSwitch }: { lead: LeadRow; referral: LeadReferralDTO; canSwitch: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<null | "link" | "message">(null);
  const [error, setError] = useState<string | null>(null);
  const { link, tally, referred } = referral;
  const message = link ? referralShareMessage({ firstName: referrerFirstName(lead.candidateName), url: link.url }) : "";

  async function copy(text: string, what: "link" | "message") {
    setError(null);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setError("Couldn't copy. Select the link and copy it by hand.");
    }
  }

  async function send(method: "POST" | "PATCH", body?: { active: boolean }) {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/crm/leads/${lead.id}/referral-link`, {
      method,
      headers: { "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    setBusy(false);
    if (!res.ok) {
      const payload = (await res.json().catch(() => ({}))) as { message?: string };
      setError(payload.message || "Couldn't update the referral link.");
      return;
    }
    router.refresh();
  }

  return (
    <div className={cardCls}>
      <CardHeading icon="share" color="#f59e0b">Referral link</CardHeading>
      {!link ? (
        <>
          <p className="text-body-md text-on-surface-variant">
            A personal link for {lead.candidateName} to share with friends and in WhatsApp groups. Everyone who registers
            through it becomes a new lead filed under their name.
          </p>
          <button type="button" className={primaryBtn} disabled={busy} onClick={() => send("POST")}>
            {busy ? "Creating…" : "Get referral link"}
          </button>
        </>
      ) : (
        <>
          {!link.active && (
            <div className="rounded-lg bg-amber-50 text-amber-800 border border-amber-200 px-md py-sm text-label-sm">
              Switched off. The form still takes enquiries, but they aren&apos;t credited to {lead.candidateName}.
            </div>
          )}
          <input
            readOnly
            value={link.url}
            aria-label="Referral link"
            onFocus={(e) => e.currentTarget.select()}
            className={inputCls + " font-mono text-label-sm"}
          />
          <div className="flex flex-wrap gap-xs">
            <button type="button" className={linkBtn} onClick={() => copy(link.url, "link")}>
              <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
                {copied === "link" ? "check" : "content_copy"}
              </span>
              {copied === "link" ? "Copied" : "Copy link"}
            </button>
            <button type="button" className={linkBtn} onClick={() => copy(message, "message")}>
              <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
                {copied === "message" ? "check" : "chat"}
              </span>
              {copied === "message" ? "Copied" : "Copy message"}
            </button>
            <a
              href={whatsappShareHref(lead.phoneE164, message)}
              target="_blank"
              rel="noopener noreferrer"
              className={linkBtn}
              title={lead.phoneE164 ? `Opens WhatsApp to ${lead.phoneE164} with the message ready` : "Opens WhatsApp to pick a chat"}
            >
              <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
                send
              </span>
              WhatsApp
            </a>
          </div>
        </>
      )}

      {(link || referred.length > 0) && (
        <div className="grid grid-cols-4 gap-xs text-center">
          {[
            { label: "Visits", value: tally.visits, hint: "Times the link was opened (link previews don't count)" },
            { label: "Leads", value: tally.leads, hint: "New leads credited to this candidate" },
            { label: "Enrolled", value: tally.enrolled, hint: "Of those leads, how many have enrolled" },
            { label: "In CRM", value: tally.existing, hint: "People who were already in the CRM — not credited" },
          ].map((t) => (
            <div key={t.label} className="rounded-lg bg-surface-container-low px-xs py-sm" title={t.hint}>
              <div className="text-h3 text-on-surface">{t.value}</div>
              <div className="text-[11px] text-on-surface-variant">{t.label}</div>
            </div>
          ))}
        </div>
      )}

      {(tally.rewardDue > 0 || tally.rewardPaid > 0) && (
        <div className="flex flex-wrap items-center gap-xs text-label-sm text-on-surface-variant">
          <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
            card_giftcard
          </span>
          Referral rewards:
          {tally.rewardDue > 0 && <span className="font-semibold text-amber-700">{inr(tally.rewardDue)} due</span>}
          {tally.rewardDue > 0 && tally.rewardPaid > 0 && "·"}
          {tally.rewardPaid > 0 && <span className="font-semibold text-emerald-700">{inr(tally.rewardPaid)} paid</span>}
        </div>
      )}

      {referred.length > 0 && (
        <div className="space-y-xs">
          <div className="text-label-sm text-on-surface-variant">
            Referred leads{tally.leads > referred.length ? ` (latest ${REFERRED_LIST_LIMIT} of ${tally.leads})` : ""}
          </div>
          <ul className="divide-y divide-outline-variant">
            {referred.map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-sm py-xs">
                <Link
                  href={`/crm/leads/${r.id}`}
                  className="text-body-md font-semibold text-on-surface hover:text-primary hover:underline truncate"
                >
                  {r.candidateName}
                </Link>
                <span className="flex items-center gap-xs flex-shrink-0">
                  <span className="text-label-sm text-on-surface-variant">{fmtDateTime(r.createdAt).split(",")[0]}</span>
                  {r.reward && <RewardPill reward={r.reward} />}
                  <StatusPill status={r.status} />
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {link && canSwitch && (
        <button
          type="button"
          disabled={busy}
          onClick={() => send("PATCH", { active: !link.active })}
          className="text-label-sm text-on-surface-variant hover:text-error underline disabled:opacity-60"
        >
          {link.active ? "Switch off this link" : "Switch the link back on"}
        </button>
      )}
      {error && <p className="text-label-sm text-error">{error}</p>}
    </div>
  );
}

const inr = (n: number) => `₹${n.toLocaleString("en-IN")}`;

/** A referral reward's state, small enough to sit beside a stage pill. */
function RewardPill({ reward }: { reward: { status: string; amount: number } }) {
  const style =
    reward.status === "paid"
      ? "bg-emerald-50 text-emerald-700 border-emerald-200"
      : reward.status === "due"
        ? "bg-amber-50 text-amber-800 border-amber-200"
        : "bg-surface-container-low text-on-surface-variant border-outline-variant";
  const text = reward.status === "cancelled" ? "Reward cancelled" : `${inr(reward.amount)} ${reward.status}`;
  return (
    <span className={`px-xs py-[2px] rounded-full text-[10px] font-bold uppercase tracking-wider whitespace-nowrap border ${style}`}>
      {text}
    </span>
  );
}

// Correct who referred this lead (Marketing Admin): pick someone else, or
// remove it. The server keeps the reward in step: an unpaid one follows the
// change, a paid one pins it. Removing can't be undone — a lead without a
// referrer can't be given one, so it is never counted as a referral again.
function ReferredByEditor({
  leadId,
  current,
  onClose,
}: {
  leadId: string;
  current: { id: string; candidateName: string };
  onClose: () => void;
}) {
  const router = useRouter();
  const [pick, setPick] = useState<LeadPick | null>({ id: current.id, name: current.candidateName });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(referredByLeadId: string | null) {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/crm/leads/${leadId}/referred-by`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ referredByLeadId }),
    });
    setBusy(false);
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { message?: string };
      setError(d.message || "Couldn't save who referred them.");
      return;
    }
    onClose();
    router.refresh();
  }

  return (
    <div className="rounded-lg border border-outline-variant p-sm space-y-sm">
      <div className="text-label-sm text-on-surface-variant">Referred by — the candidate who sent them</div>
      <LeadSearchPicker value={pick} onChange={setPick} inputClassName={inputCls} excludeId={leadId} disabled={busy} />
      <p className="text-label-sm text-on-surface-variant">
        Removing it means this lead is no longer a referral, and it can&apos;t be added back.
      </p>
      {error && <p className="text-label-sm text-error">{error}</p>}
      <div className="flex flex-wrap items-center justify-end gap-xs">
        <button
          type="button"
          className="mr-auto text-label-sm text-on-surface-variant hover:text-error underline"
          disabled={busy}
          onClick={() => save(null)}
        >
          Remove
        </button>
        <button type="button" className={linkBtn} disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className={linkBtn + " !bg-primary !text-on-primary !border-primary"}
          disabled={busy || !pick || pick.id === current.id}
          onClick={() => pick && save(pick.id)}
        >
          Save
        </button>
      </div>
    </div>
  );
}

// Searchable candidate linker. Filters the (already-loaded) candidate list by
// name or phone so a consultant can quickly find an existing record to link.
function CandidateLinkPicker({
  current,
  parties,
  busy,
  onLink,
}: {
  current: { id: string; name: string } | null;
  parties: PartyOpt[];
  busy: boolean;
  onLink: (id: string | null) => void | Promise<void>;
  }) {
  const [editing, setEditing] = useState(false);
  const [query, setQuery] = useState("");

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return parties.slice(0, 25);
    const digits = q.replace(/\D/g, "");
    return parties
      .filter((p) => {
        if (p.label.toLowerCase().includes(q)) return true;
        return digits.length >= 3 && (p.phone ?? "").replace(/\D/g, "").includes(digits);
      })
      .slice(0, 25);
  }, [query, parties]);

  if (!editing) {
    return (
      <div className="mt-sm flex items-center gap-base">
        <button
          type="button"
          className={secondaryBtn + " h-9 text-label-sm"}
          disabled={busy}
          onClick={() => {
            setEditing(true);
            setQuery("");
          }}
        >
          {current ? "Change linked candidate" : "Link a candidate"}
        </button>
        {current && (
          <button
            type="button"
            className="h-9 px-md text-label-sm text-error hover:underline disabled:opacity-60"
            disabled={busy}
            onClick={() => onLink(null)}
          >
            Unlink
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="mt-sm space-y-xs">
      <input
        autoFocus
        className={inputCls}
        placeholder="Search candidate by name or phone…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="max-h-56 overflow-auto rounded-lg border border-outline-variant divide-y divide-outline-variant/60">
        {matches.length === 0 ? (
          <p className="px-md py-sm text-label-sm text-on-surface-variant">No matching candidates.</p>
        ) : (
          matches.map((p) => (
            <button
              key={p.id}
              type="button"
              disabled={busy || p.id === current?.id}
              onClick={async () => {
                await onLink(p.id);
                setEditing(false);
              }}
              className="w-full text-left px-md py-sm hover:bg-surface-container-low disabled:opacity-50 flex items-center justify-between gap-md"
            >
              <span className="text-body-md text-on-surface">
                {p.label}
                {p.id === current?.id && <span className="text-label-sm text-on-surface-variant"> · linked</span>}
              </span>
              {p.phone && <span className="text-label-sm text-on-surface-variant font-mono whitespace-nowrap">{p.phone}</span>}
            </button>
          ))
        )}
      </div>
      <div className="flex justify-end">
        <button type="button" className="text-label-sm text-on-surface-variant hover:text-on-surface" onClick={() => setEditing(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// ── Comms modals ──────────────────────────────────────────────────────────────

/** Merge-field values for a single lead's email / WhatsApp templates. */
function leadCommsVars(lead: LeadRow) {
  return buildLeadMergeVars({
    candidateName: lead.candidateName,
    service: lead.service?.name,
    consultant: lead.assignedTo?.name,
    consultantPhone: lead.assignedTo?.phone,
    campaign: lead.campaign,
    qualification: qualificationText(lead.qualification?.label, lead.qualificationOther),
  });
}

// "Blank" is the only built-in; all real templates are DB-managed on
// /crm/templates and appended below (seeded via db:seed-crm-templates).
const EMAIL_TEMPLATES: { id: string; label: string; subject: string; body: string }[] = [
  { id: "blank", label: "Blank", subject: "", body: "" },
];

function EmailModal({
  lead,
  emailConfigured,
  templates,
  onClose,
}: {
  lead: LeadRow;
  emailConfigured: boolean;
  templates: MessageTemplateDTO[];
  onClose: () => void;
}) {
  const router = useRouter();
  const vars = leadCommsVars(lead);
  // Built-in defaults first, then the team's saved email templates.
  const options = [
    ...EMAIL_TEMPLATES,
    ...templates
      .filter((t) => t.channel === "email")
      .map((t) => ({ id: t.id, label: t.name, subject: t.subject ?? "", body: t.body })),
  ];
  const [tpl, setTpl] = useState("blank");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function applyTemplate(id: string) {
    setTpl(id);
    const t = options.find((x) => x.id === id);
    if (t) {
      setSubject(fillTemplate(t.subject, vars));
      setBody(fillTemplate(t.body, vars));
    }
  }

  async function send() {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/crm/leads/${lead.id}/comms`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: "email", subject, body }),
    });
    if (!res.ok) {
      setBusy(false);
      const d = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
      setError(d.message || (d.error === "no_email" ? "This lead has no email address." : "Failed."));
      return;
    }
    // delivery==="gmail": sent server-side (a copy is in the mailbox's Sent).
    // Otherwise we got a mailto: link to open the desktop mail client.
    const d = (await res.json()) as { mailtoUrl?: string; delivery?: string };
    setBusy(false);
    if (d.mailtoUrl) window.location.href = d.mailtoUrl;
    onClose();
    router.refresh();
  }

  return (
    <Modal title="Email lead" onClose={onClose} busy={busy}>
      {error && <div className="rounded-lg bg-error-container text-on-error-container px-md py-sm">{error}</div>}
      {!emailConfigured && (
        <div className="rounded-lg bg-amber-50 text-amber-800 border border-amber-200 px-md py-sm text-label-sm">
          No email sender is configured, so this opens your desktop mail app. Admins can enable in-app sending in Settings → Integrations.
        </div>
      )}
      <Field label="To">
        <input className={inputCls} value={lead.email ?? ""} disabled />
      </Field>
      <Field label="Template">
        <select className={inputCls} value={tpl} onChange={(e) => applyTemplate(e.target.value)}>
          {options.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Subject">
        <input className={inputCls} value={subject} onChange={(e) => setSubject(e.target.value)} />
      </Field>
      <Field label="Body">
        <textarea
          className="w-full px-md py-sm rounded-lg border border-outline-variant bg-surface-container-lowest outline-none focus:border-primary text-body-md resize-y"
          rows={6}
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />
      </Field>
      <div className="flex justify-end gap-base">
        <button type="button" className={secondaryBtn} disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className={primaryBtn}
          disabled={busy || (emailConfigured && !subject.trim() && !body.trim())}
          onClick={send}
        >
          {busy ? "Sending…" : emailConfigured ? "Send email" : "Open email"}
        </button>
      </div>
    </Modal>
  );
}

function WhatsAppModal({
  lead,
  templates,
  onClose,
}: {
  lead: LeadRow;
  templates: MessageTemplateDTO[];
  onClose: () => void;
}) {
  const router = useRouter();
  const vars = leadCommsVars(lead);
  // Blank + the team's saved WhatsApp templates (DB-managed on /crm/templates).
  const options = [
    { id: "blank", label: "Blank", body: "" },
    ...templates.filter((t) => t.channel === "whatsapp").map((t) => ({ id: t.id, label: t.name, body: t.body })),
  ];
  // Pre-select the first real template if there is one; otherwise start blank.
  const initial = options.find((o) => o.id !== "blank") ?? options[0];
  const [tpl, setTpl] = useState(initial.id);
  const [message, setMessage] = useState(fillTemplate(initial.body, vars));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function applyTemplate(id: string) {
    setTpl(id);
    const t = options.find((x) => x.id === id);
    if (t) setMessage(fillTemplate(t.body, vars));
  }

  async function send() {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/crm/leads/${lead.id}/comms`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: "whatsapp", body: message }),
    });
    setBusy(false);
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
      setError(d.message || (d.error === "no_phone" ? "This lead has no usable phone number." : "Failed."));
      return;
    }
    const d = (await res.json()) as { url?: string };
    if (d.url) window.open(d.url, "_blank", "noopener,noreferrer");
    onClose();
    router.refresh();
  }

  return (
    <Modal title="WhatsApp lead" onClose={onClose} busy={busy}>
      {error && <div className="rounded-lg bg-error-container text-on-error-container px-md py-sm">{error}</div>}
      {options.length > 1 && (
        <Field label="Template">
          <select className={inputCls} value={tpl} onChange={(e) => applyTemplate(e.target.value)}>
            {options.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </Field>
      )}
      <Field label="To">
        <input className={inputCls} value={lead.phoneE164 ?? ""} disabled placeholder="No WhatsApp-capable number" />
      </Field>
      {!lead.phoneE164 && (
        <p className="text-label-sm text-on-surface-variant">
          This lead has no normalised phone number, so WhatsApp can&apos;t be opened. Add a valid phone first.
        </p>
      )}
      <Field label="Message">
        <textarea
          className="w-full px-md py-sm rounded-lg border border-outline-variant bg-surface-container-lowest outline-none focus:border-primary text-body-md resize-y"
          rows={12}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
        />
      </Field>
      <div className="flex justify-end gap-base">
        <button type="button" className={secondaryBtn} disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className={primaryBtn} disabled={busy || !lead.phoneE164} onClick={send}>
          {busy ? "Opening…" : "Open WhatsApp"}
        </button>
      </div>
    </Modal>
  );
}

const OUTCOME_CHOICES: { value: CallOutcome; label: string }[] = CALL_OUTCOMES.map((value) => ({
  value,
  label: CALL_OUTCOME_LABEL[value],
}));

const FOLLOW_UP_PRESETS: { value: "later_today" | "tomorrow" | "in_3_days" | "next_week"; label: string }[] = [
  { value: "later_today", label: "Later today" },
  { value: "tomorrow", label: "Tomorrow" },
  { value: "in_3_days", label: "In 3 days" },
  { value: "next_week", label: "Next week" },
];

/**
 * `datetime-local` value for a Date, on India's wall clock. The picker shows
 * and is read back (fromIstWallClock in save) as IST, so a laptop on another
 * timezone still books the time the consultant typed.
 */
function toLocalInput(d: Date): string {
  return toIstWallClock(d);
}

/**
 * Log a call — and, in the same step, what it changed: the conversation Status,
 * the next follow-up, and (when the candidate was reached) a New lead moving to
 * Follow-Up. One save instead of four (POST /api/crm/leads/[id]/outcome).
 */
function CallModal({
  lead,
  touchPlan,
  subStatuses,
  onClose,
  onQualityRequired,
}: {
  lead: LeadRow;
  touchPlan: TouchPlan | null;
  subStatuses: DetailMasters["subStatuses"];
  onClose: () => void;
  onQualityRequired: (gate?: QualityGate) => void;
}) {
  const router = useRouter();
  const [outcome, setOutcome] = useState<CallOutcome>("connected");
  const [minutes, setMinutes] = useState("");
  const [note, setNote] = useState("");
  const [subStatusId, setSubStatusId] = useState("");
  const [book, setBook] = useState(true);
  // This call is itself today's touch point, so what gets booked is the one after.
  const touchDate = touchPlan?.afterToday?.date ?? null;
  const planned = () => (touchDate ? `${touchDate}T10:00` : toLocalInput(followUpPreset("tomorrow", new Date())));
  const [dueAt, setDueAt] = useState(planned);
  const [dueTouched, setDueTouched] = useState(false);
  const [subject, setSubject] = useState(suggestedFollowUpSubject("connected"));
  const [subjectTouched, setSubjectTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function pickOutcome(o: CallOutcome) {
    setOutcome(o);
    if (!subjectTouched) setSubject(suggestedFollowUpSubject(o));
    if (dueTouched) return;
    // Not reached: try again today, unless today already had its touch point.
    const retryToday = o !== "connected" && !(touchDate && touchPlan?.touchedToday);
    setDueAt(retryToday ? toLocalInput(followUpPreset("later_today", new Date())) : planned());
  }

  async function save() {
    setBusy(true);
    setError(null);
    const mins = minutes.trim() ? Math.max(0, parseInt(minutes, 10) || 0) : undefined;
    const nextDue = dueAt ? fromIstWallClock(dueAt) : null;
    const res = await fetch(`/api/crm/leads/${lead.id}/outcome`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        outcome,
        durationMin: mins,
        note: note.trim() || undefined,
        subStatusId: subStatusId || undefined,
        next: book && nextDue && subject.trim() ? { dueAt: nextDue.toISOString(), subject: subject.trim() } : undefined,
      }),
    });
    setBusy(false);
    if (res.ok) {
      onClose();
      router.refresh();
      return;
    }
    const data = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
    if (data.error === QUALITY_REQUIRED_CODE) {
      onClose();
      onQualityRequired("overdue");
      return;
    }
    // Shown, never swallowed: a call that silently failed to log is a call the
    // consultant thinks is on the record.
    setError(data.message || `The call was not logged (HTTP ${res.status}).`);
  }

  return (
    <Modal title="Log call" onClose={onClose} busy={busy}>
      {lead.phone ? (
        <a href={`tel:${lead.phone}`} className={primaryBtn + " inline-flex items-center gap-xs w-full justify-center"}>
          <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
            call
          </span>
          Call {lead.phone}
        </a>
      ) : (
        <p className="text-on-surface-variant text-body-md">No phone number on file.</p>
      )}
      <Field label="Outcome">
        <div className="flex flex-wrap gap-xs">
          {OUTCOME_CHOICES.map((o) => (
            <button
              key={o.value}
              type="button"
              onClick={() => pickOutcome(o.value)}
              className={
                "h-8 rounded-full border px-md text-label-sm font-semibold " +
                (outcome === o.value
                  ? "border-primary bg-primary text-on-primary"
                  : "border-outline-variant text-on-surface hover:bg-surface-container-low")
              }
            >
              {o.label}
            </button>
          ))}
        </div>
      </Field>
      <Field label="Status after this call">
        <select className={inputCls} value={subStatusId} onChange={(e) => setSubStatusId(e.target.value)}>
          <option value="">Keep “{lead.subStatus?.label ?? "—"}”</option>
          {groupedStatuses(subStatuses).map(([group, rows]) => (
            <optgroup key={group || "—"} label={group || "Status"}>
              {rows.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </Field>
      <Field label="Next follow-up">
        <label className="flex items-center gap-xs text-label-sm text-on-surface">
          <input type="checkbox" checked={book} onChange={(e) => setBook(e.target.checked)} /> Book it now
        </label>
        {book && (
          <div className="mt-xs space-y-xs">
            <div className="flex flex-wrap gap-xs">
              {touchDate && touchPlan?.afterToday && (
                <button
                  type="button"
                  onClick={() => {
                    setDueAt(`${touchDate}T10:00`);
                    setDueTouched(true);
                  }}
                  className="h-7 rounded-md border border-primary px-sm text-label-sm font-bold text-on-surface hover:bg-surface-container-low"
                >
                  Touch {touchPlan.afterToday.number} · {touchDayLabel(touchDate, istDayKey(new Date()))}
                </button>
              )}
              {FOLLOW_UP_PRESETS.map((p) => (
                <button
                  key={p.value}
                  type="button"
                  onClick={() => {
                    setDueAt(toLocalInput(followUpPreset(p.value, new Date())));
                    setDueTouched(true);
                  }}
                  className="h-7 rounded-md border border-outline-variant px-sm text-label-sm hover:bg-surface-container-low"
                >
                  {p.label}
                </button>
              ))}
            </div>
            <input className={inputCls} type="datetime-local"
              value={dueAt}
              onChange={(e) => {
                setDueAt(e.target.value);
                setDueTouched(true);
              }}
            />
            <input
              className={inputCls}
              value={subject}
              onChange={(e) => {
                setSubject(e.target.value);
                setSubjectTouched(true);
              }}
              placeholder="What the follow-up is for"
            />
          </div>
        )}
      </Field>
      <div className="grid grid-cols-3 gap-sm">
        <Field label="Minutes">
          <input className={inputCls} type="number" min={0} value={minutes} onChange={(e) => setMinutes(e.target.value)} />
        </Field>
        <div className="col-span-2">
          <Field label="Note">
            <textarea
              className="w-full px-md py-sm rounded-lg border border-outline-variant bg-surface-container-lowest outline-none focus:border-primary text-body-md resize-y"
              rows={2}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </Field>
        </div>
      </div>
      {outcome === "connected" && lead.status.code === NEW_STAGE_CODE && (
        <p className="text-caption text-on-surface-variant">The lead moves from New to Follow-Up.</p>
      )}
      {error && <p className="text-label-sm font-semibold text-error">{error}</p>}
      <div className="flex justify-end gap-base">
        <button type="button" className={secondaryBtn} disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className={primaryBtn} disabled={busy} onClick={save}>
          {busy ? "Saving…" : "Log call"}
        </button>
      </div>
    </Modal>
  );
}

// ── WhatsApp thread tab ────────────────────────────────────────────────────
//
// Phase 1 of moving the shared inbox into the CRM: the conversation is READ
// here, still replied to in Wabis. That split is stated on screen rather than
// hidden, because a thread you can read but not answer looks broken unless the
// UI says why.

type WaMessageRow = {
  id: string;
  direction: string;
  type: string;
  body: string | null;
  unsupportedType: string | null;
  mediaMime: string | null;
  fileName: string | null;
  hasMedia: boolean;
  templateName: string | null;
  waStatus: string | null;
  waErrorCode: string | null;
  waErrorMessage: string | null;
  waStatusAt: string | null;
  occurredAt: string;
  sentByName: string | null;
};

type WaConversationDTO = {
  id: string;
  phoneE164: string;
  status: string;
  lastMessageAt: string | null;
  lastInboundAt: string | null;
  sessionExpiresAt: string | null;
  sessionOpen: boolean;
  messages: WaMessageRow[];
  truncated: boolean;
};

/** Meta's delivery states, shown as a single glyph so they never crowd the text. */
const WA_STATUS_GLYPH: Record<string, { icon: string; cls: string; label: string }> = {
  sent: { icon: "done", cls: "text-on-surface-variant", label: "Sent" },
  delivered: { icon: "done_all", cls: "text-on-surface-variant", label: "Delivered" },
  read: { icon: "done_all", cls: "text-primary", label: "Read" },
  failed: { icon: "error", cls: "text-error", label: "Failed" },
};

type WaPanelData = {
  conversation: WaConversationDTO | null;
  canReply: boolean;
  /** A conversation exists but belongs to someone else's thread hand-off — don't offer to start one. */
  restricted?: boolean;
  send?: {
    providerLabel: string;
    canSendText: boolean;
    canSendTemplate: boolean;
    templates: WaTemplateOpt[];
  };
};

type IgPanelMessage = {
  id: string;
  direction: "in" | "out";
  sender: string | null;
  body: string | null;
  attachmentType: string | null;
  sendStatus: string | null;
  occurredAt: string;
};
type IgPanelContact = {
  id: string;
  channel: "instagram" | "messenger";
  username: string | null;
  name: string | null;
  leadCreated: boolean;
  messages: IgPanelMessage[];
};

/**
 * The Instagram and Messenger DMs behind this lead. Read here, answered in the
 * CRM inbox.
 */
function InstagramPanel({ leadId }: { leadId: string }) {
  const [contacts, setContacts] = useState<IgPanelContact[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    void (async () => {
      const res = await fetch(`/api/crm/leads/${leadId}/ig`).catch(() => null);
      if (!live) return;
      if (!res?.ok) {
        setFailed(true);
        return;
      }
      setContacts(((await res.json()) as { contacts: IgPanelContact[] }).contacts);
    })();
    return () => {
      live = false;
    };
  }, [leadId]);

  if (failed) {
    return <div className={cardCls + " p-lg text-error text-label-sm"}>Couldn&apos;t load the messages.</div>;
  }
  if (!contacts) {
    return <div className={cardCls + " p-lg text-on-surface-variant text-label-sm"}>Loading…</div>;
  }
  if (contacts.length === 0) {
    return <div className={cardCls + " p-lg text-on-surface-variant text-label-sm"}>No Instagram or Messenger messages for this lead.</div>;
  }

  return (
    <div className="space-y-lg">
      {contacts.map((c) => (
        <section key={c.id} className={cardCls + " overflow-hidden"}>
          <div className="flex flex-wrap items-center justify-between gap-base px-lg py-md border-b border-outline-variant">
            <div>
              <h3 className="text-h3 text-on-surface">
                {c.name ?? (c.username ? `@${c.username}` : c.channel === "messenger" ? "Messenger contact" : "Instagram contact")}
              </h3>
              <p className="text-label-sm text-on-surface-variant">
                {c.channel === "messenger" ? "Messenger · " : "Instagram · "}
                {c.username ? `@${c.username} · ` : ""}
                {c.leadCreated ? "This lead was created from their DMs" : "Matched to this lead from their DMs"}
              </p>
            </div>
            <div className="flex flex-wrap gap-sm">
            <Link
              href={`/crm/inbox?dm=${c.id}`}
              className="h-9 px-md inline-flex items-center rounded-lg bg-primary text-on-primary text-label-sm font-semibold"
            >
              Open in Inbox
            </Link>
            {c.username && (
              // The profile, not a DM link: ig.me/m/… would open a chat from
              // whatever account the BDE is signed into — usually their own.
              <a
                href={`https://www.instagram.com/${encodeURIComponent(c.username)}/`}
                target="_blank"
                rel="noreferrer"
                className="h-9 px-md inline-flex items-center rounded-lg border border-outline-variant text-label-sm font-semibold text-on-surface-variant hover:bg-surface-container-low"
              >
                View profile
              </a>
            )}
            </div>
          </div>
          <IgThread>
            {c.messages.map((m) => {
              const mine = m.direction === "out";
              return (
                <div key={m.id} className={"flex " + (mine ? "justify-end" : "justify-start")}>
                  <div
                    className={
                      "max-w-[75%] rounded-xl px-md py-sm text-body-md whitespace-pre-wrap break-words " +
                      (mine ? "bg-primary/10 text-on-surface" : "bg-surface-container-low text-on-surface")
                    }
                  >
                    {m.body ?? <span className="italic text-on-surface-variant">[{m.attachmentType ?? "attachment"}]</span>}
                    <div className="mt-xs text-[11px] text-on-surface-variant">
                      {mine ? (m.sender === "auto" ? "Auto-reply · " : "Team · ") : ""}
                      {new Date(m.occurredAt).toLocaleString()}
                      {m.sendStatus === "failed" && <span className="text-error"> · not delivered</span>}
                    </div>
                  </div>
                </div>
              );
            })}
          </IgThread>
        </section>
      ))}
    </div>
  );
}

/** A scrolling thread that opens on the newest message, as a chat should. */
function IgThread({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, []);
  return (
    <div ref={ref} className="p-lg space-y-sm max-h-[520px] overflow-auto">
      {children}
    </div>
  );
}

function WhatsAppThreadPanel({
  leadId,
  leadName,
  phoneE164,
}: {
  leadId: string;
  leadName: string;
  phoneE164: string | null;
}) {
  const [data, setData] = useState<WaPanelData | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  // Named so the composer can refresh the thread after sending, rather than
  // leaving the message the consultant just sent invisible until a reload.
  const load = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    const res = await fetch(`/api/crm/leads/${leadId}/wa`).catch(() => null);
    setLoading(false);
    if (!res?.ok) {
      setFailed(true);
      return;
    }
    setData((await res.json()) as WaPanelData);
  }, [leadId]);

  useEffect(() => {
    void load();
  }, [load]);

  const conversation = data?.conversation ?? null;

  return (
    <div className={cardCls}>
      <div className="flex flex-wrap items-center justify-between gap-base">
        <CardHeading icon="chat" color="#25a244">
          WhatsApp
        </CardHeading>
        {conversation && (
          <span className="text-label-sm text-on-surface-variant font-mono tabular-nums">{conversation.phoneE164}</span>
        )}
      </div>

      {loading && <p className="text-body-md text-on-surface-variant">Loading conversation…</p>}

      {failed && !loading && (
        <p className="text-body-md text-error">
          Couldn’t load the conversation. Refresh the page to try again.
        </p>
      )}

      {!loading && !failed && !conversation && (
        <div className="space-y-xs">
          <p className="text-body-md text-on-surface-variant">No WhatsApp conversation yet.</p>
          <p className="text-label-sm text-on-surface-variant">
            Messages appear here once {leadName || "this candidate"} writes to the business number and the conversation
            mirror is switched on in CRM → Settings.
          </p>
          {!data?.restricted && phoneE164 && data?.send && (
            <div className="pt-sm border-t border-outline-variant">
              <WaStartComposer
                leadId={leadId}
                leadName={leadName}
                canAct={data.canReply}
                canSendTemplate={data.send.canSendTemplate}
                providerLabel={data.send.providerLabel}
                templates={data.send.templates}
                onSent={load}
              />
            </div>
          )}
        </div>
      )}

      {conversation && (
        <>
          <div className="flex flex-wrap items-center gap-sm text-label-sm">
            {conversation.sessionOpen ? (
              <span className="inline-flex items-center gap-xs px-sm h-6 rounded-full bg-emerald-500/10 text-emerald-600 font-semibold">
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>
                  schedule
                </span>
                Reply window open
              </span>
            ) : (
              <span className="inline-flex items-center gap-xs px-sm h-6 rounded-full bg-surface-container-low text-on-surface-variant font-semibold">
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>
                  lock_clock
                </span>
                Reply window closed — template only
              </span>
            )}
            {conversation.lastInboundAt && (
              <span className="text-on-surface-variant">Last reply {fmtRelative(conversation.lastInboundAt)}</span>
            )}
          </div>

          {conversation.truncated && (
            <p className="text-label-sm text-on-surface-variant">
              Showing the most recent {conversation.messages.length} messages.
            </p>
          )}

          <div className="overflow-auto scrollbar-thin max-h-[calc(100vh-420px)] rounded-lg border border-outline-variant bg-surface-container-low p-md space-y-sm">
            {conversation.messages.length === 0 && (
              <p className="text-body-md text-on-surface-variant text-center py-lg">This thread has no messages yet.</p>
            )}
            {conversation.messages.map((m) => (
              <WaBubble key={m.id} message={m} />
            ))}
          </div>

          {/* The same composer the inbox uses — one implementation, so the
              24-hour window rule and template handling cannot drift between the
              two places a consultant might reply from. */}
          {data?.send && (
            <WaComposer
              conversationId={conversation.id}
              sessionOpen={conversation.sessionOpen}
              canAct={data.canReply}
              canSendText={data.send.canSendText}
              canSendTemplate={data.send.canSendTemplate}
              providerLabel={data.send.providerLabel}
              templates={data.send.templates}
              onSent={load}
            />
          )}
        </>
      )}
    </div>
  );
}

function WaBubble({ message }: { message: WaMessageRow }) {
  const outbound = message.direction === "out";
  const status = message.waStatus ? WA_STATUS_GLYPH[message.waStatus] : null;
  return (
    <div className={"flex " + (outbound ? "justify-end" : "justify-start")}>
      <div
        className={
          "max-w-[80%] rounded-xl px-md py-sm space-y-xs " +
          (outbound
            ? "bg-primary/10 border border-primary/20"
            : "bg-surface-container-lowest border border-outline-variant")
        }
      >
        {message.templateName && (
          <span className="block text-label-sm text-on-surface-variant font-mono">{message.templateName}</span>
        )}
        {message.hasMedia && (
          <WaAttachment
            messageId={message.id}
            mediaMime={message.mediaMime}
            fileName={message.fileName}
            type={message.type}
          />
        )}
        <WaMessageText message={message} />
        {message.fileName && message.mediaMime && !message.mediaMime.startsWith("audio/") && (
          <span className="block text-label-sm text-on-surface-variant">{message.fileName}</span>
        )}
        <div className="flex items-center justify-end gap-xs text-label-sm text-on-surface-variant">
          {outbound && message.sentByName && <span>{message.sentByName}</span>}
          <span className="tabular-nums">{fmtDateTime(message.occurredAt)}</span>
          {status && (
            <span
              className={"material-symbols-outlined " + status.cls}
              style={{ fontSize: 14 }}
              title={statusTooltip(status.label, message)}
            >
              {status.icon}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Admin History tab ──────────────────────────────────────────────────────
const HISTORY_TYPES = [
  "LEAD_CREATED",
  "LEAD_IMPORTED",
  "LEAD_OPENED",
  "STATUS_CHANGED",
  "FIELD_UPDATED",
  "QUALITY_RATED",
  "ASSIGNED",
  "REASSIGNED",
  "UNASSIGNED",
  "RE_INQUIRY",
  "NOTE_ADDED",
  "OVERSIGHT_NOTE_ADDED",
  "NOTE_EDITED",
  "NOTE_DELETED",
  "EMAIL_SENT",
  "WHATSAPP_SENT",
  "DM_SENT",
  "CALL_LOGGED",
  "VOXBAY_CALL",
  "PARTY_LINKED",
  "TASK_CREATED",
  "TASK_COMPLETED",
  "TASK_REOPENED",
  "TASK_UPDATED",
  "TASK_DELETED",
];

function HistoryPanel({ leadId, bdes }: { leadId: string; bdes: BdeOpt[] }) {
  const [rows, setRows] = useState<ActivityRow[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [actor, setActor] = useState<string[]>([]);
  const [type, setType] = useState<string[]>([]);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);

  const inputSm =
    "h-9 px-md rounded-lg border border-outline-variant bg-surface-container-lowest text-label-sm focus:border-primary outline-none";

  async function load() {
    setLoading(true);
    const qs = new URLSearchParams({ scope: "history" });
    for (const a of actor) qs.append("actor", a);
    for (const t of type) qs.append("type", t);
    if (from) qs.set("from", from);
    if (to) qs.set("to", to);
    const res = await fetch(`/api/crm/leads/${leadId}/activities?${qs.toString()}`);
    setLoading(false);
    if (res.ok) {
      const d = (await res.json()) as { activities: ActivityRow[] };
      setRows(d.activities);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actor, type, from, to]);

  return (
    <div className={cardCls}>
      <div className="flex items-center justify-between">
        <CardHeading icon="history" color="#f59e0b">History</CardHeading>
        <span className="text-label-sm text-on-surface-variant">Full audit log (admin only)</span>
      </div>
      <div className="flex flex-wrap items-center gap-base">
        <MultiSelect
          placeholder="All actors"
          options={bdes.map((b) => ({ value: b.userId, label: b.displayName }))}
          selected={actor}
          onChange={setActor}
        />
        <MultiSelect
          placeholder="All event types"
          options={HISTORY_TYPES.map((t) => ({ value: t, label: t }))}
          selected={type}
          onChange={setType}
        />
        <input type="date" className={inputSm} value={from} onChange={(e) => setFrom(e.target.value)} />
        <input type="date" className={inputSm} value={to} onChange={(e) => setTo(e.target.value)} />
        {(actor.length > 0 || type.length > 0 || from || to) && (
          <button
            type="button"
            onClick={() => {
              setActor([]);
              setType([]);
              setFrom("");
              setTo("");
            }}
            className="h-9 px-md rounded-lg border border-outline-variant text-label-sm text-on-surface-variant hover:bg-surface-container-low"
          >
            Clear
          </button>
        )}
      </div>

      <div className="overflow-auto scrollbar-thin max-h-[calc(100vh-320px)] rounded-lg border border-outline-variant">
        <table className="w-full text-body-md">
          <thead className="bg-surface-container-low text-on-surface-variant sticky top-0 z-10">
            <tr>
              <th className="px-md py-sm text-label-sm uppercase tracking-wider text-left">When</th>
              <th className="px-md py-sm text-label-sm uppercase tracking-wider text-left">Actor</th>
              <th className="px-md py-sm text-label-sm uppercase tracking-wider text-left">Event</th>
              <th className="px-md py-sm text-label-sm uppercase tracking-wider text-left">Summary</th>
              <th className="px-md py-sm text-label-sm uppercase tracking-wider"></th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={5} className="px-md py-lg text-center text-on-surface-variant">
                  Loading…
                </td>
              </tr>
            )}
            {!loading && rows && rows.length === 0 && (
              <tr>
                <td colSpan={5} className="px-md py-lg text-center text-on-surface-variant">
                  No history matches these filters.
                </td>
              </tr>
            )}
            {!loading &&
              rows?.map((a) => {
                const hasMeta = a.metadata != null && Object.keys(a.metadata as object).length > 0;
                return (
                  <Fragment key={a.id}>
                    <tr className="border-t border-outline-variant/60 hover:bg-surface-container-low">
                      <td className="px-md py-sm whitespace-nowrap font-mono tabular-nums text-on-surface-variant">
                        {fmtDateTime(a.occurredAt)}
                      </td>
                      <td className="px-md py-sm whitespace-nowrap">{a.actorName ?? "System"}</td>
                      <td className="px-md py-sm whitespace-nowrap">
                        <span className="inline-flex items-center gap-xs">
                          <span className="material-symbols-outlined text-on-surface-variant" style={{ fontSize: 16 }}>
                            {ACTIVITY_ICON[a.type] ?? "bolt"}
                          </span>
                          {a.type}
                        </span>
                      </td>
                      <td className="px-md py-sm">{a.summary ?? "—"}</td>
                      <td className="px-md py-sm text-right">
                        {hasMeta && (
                          <button
                            type="button"
                            onClick={() => setExpanded(expanded === a.id ? null : a.id)}
                            className="text-on-surface-variant hover:text-accent"
                            title="Details"
                          >
                            <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
                              {expanded === a.id ? "expand_less" : "expand_more"}
                            </span>
                          </button>
                        )}
                      </td>
                    </tr>
                    {expanded === a.id && hasMeta && (
                      <tr className="bg-surface-container-low">
                        <td colSpan={5} className="px-md py-sm">
                          <pre className="text-label-sm text-on-surface-variant whitespace-pre-wrap break-words">
                            {JSON.stringify(a.metadata, null, 2)}
                          </pre>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── Tasks ─────────────────────────────────────────────────────────────────────
const PRIORITY_META: Record<string, { label: string; color: string }> = {
  high: { label: "High", color: "#dc2626" },
  normal: { label: "Normal", color: "#3b82f6" },
  low: { label: "Low", color: "#6b7280" },
};

/**
 * Days are India calendar days, not the browser's: a due date is stored as
 * 00:00 UTC (05:30 IST) of the picked day, which a laptop on a US timezone
 * would read as the evening before — "Due today" a day early.
 */
function taskDueLabel(iso: string | null): { text: string; overdue: boolean } | null {
  if (!iso) return null;
  const dueKey = istDayKey(iso);
  if (!dueKey) return null;
  const diff = dayKeyDiff(istDayKey(new Date()), dueKey);
  const base = `${Number(dueKey.slice(8, 10))} ${MONTHS[Number(dueKey.slice(5, 7)) - 1]}`;
  if (diff < 0) return { text: `Overdue · ${base}`, overdue: true };
  if (diff === 0) return { text: "Due today", overdue: false };
  if (diff === 1) return { text: "Due tomorrow", overdue: false };
  return { text: `Due ${base}`, overdue: false };
}

function PriorityPill({ priority }: { priority: string }) {
  const meta = PRIORITY_META[priority] ?? PRIORITY_META.normal;
  return (
    <span
      className="px-xs py-[1px] rounded-full text-[10px] font-bold"
      style={{ backgroundColor: `${meta.color}1f`, color: meta.color }}
    >
      {meta.label}
    </span>
  );
}

function TasksPanel({
  leadId,
  leadName,
  tasks,
  canEdit,
  canAddTask,
  bdes,
  defaultAssigneeId,
  currentUserId,
  reminders,
  onQualityRequired,
}: {
  leadId: string;
  leadName: string;
  tasks: TaskRow[];
  canEdit: boolean;
  /** May add tasks without `canEdit` — and then work only those assigned to them. */
  canAddTask: boolean;
  bdes: BdeOpt[];
  defaultAssigneeId: string | null;
  currentUserId: string | null;
  reminders: TaskReminderPreviewDTO;
  /** The API refused a completion until the lead's quality is rated. */
  onQualityRequired: (gate: QualityGate) => void;
}) {
  const open = tasks.filter((t) => t.status === "open");
  // The next-step dialog books a task for the lead's owner (or, unassigned, the
  // person completing it) — the same fallback the PATCH route applies. Whether
  // THAT person is enrolled decides if the dialog may offer reminders at all.
  const nextStepAssignee = defaultAssigneeId || currentUserId;
  const nextStepEnrolled =
    reminders.enabled && !!nextStepAssignee && reminders.consultantIds.includes(nextStepAssignee);
  const done = tasks.filter((t) => t.status === "done");

  return (
    <div className={cardCls}>
      <div className="flex items-center justify-between">
        <CardHeading icon="checklist" color="#ec4899">Tasks</CardHeading>
        <span className="text-label-sm text-on-surface-variant">
          {open.length} open · {done.length} completed
        </span>
      </div>

      {canEdit || canAddTask ? (
        <TaskComposer
          leadId={leadId}
          bdes={bdes}
          defaultAssigneeId={defaultAssigneeId}
          currentUserId={currentUserId}
          selfAssign={!canEdit}
          reminders={reminders}
        />
      ) : (
        <p className="text-label-sm text-on-surface-variant inline-flex items-center gap-xs">
          <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
            lock
          </span>
          Read-only — this lead isn&apos;t assigned to you.
        </p>
      )}

      <div className="space-y-xs">
        <div className="text-label-sm uppercase tracking-wider text-on-surface-variant">Open</div>
        {open.length === 0 ? (
          <p className="text-body-md text-on-surface-variant">No open tasks.</p>
        ) : (
          <ul className="space-y-base">
            {open.map((t) => (
              <TaskItem
                key={t.id}
                leadId={leadId}
                leadName={leadName}
                task={t}
                canEdit={canEdit || (canAddTask && t.assignedToId === currentUserId)}
                bdes={bdes}
                reminders={reminders}
                nextStepEnrolled={nextStepEnrolled}
                onQualityRequired={onQualityRequired}
              />
            ))}
          </ul>
        )}
      </div>

      {done.length > 0 && (
        <div className="space-y-xs">
          <div className="text-label-sm uppercase tracking-wider text-on-surface-variant">Completed</div>
          <ul className="space-y-base">
            {done.map((t) => (
              <TaskItem
                key={t.id}
                leadId={leadId}
                leadName={leadName}
                task={t}
                canEdit={canEdit || (canAddTask && t.assignedToId === currentUserId)}
                bdes={bdes}
                reminders={reminders}
                nextStepEnrolled={nextStepEnrolled}
                onQualityRequired={onQualityRequired}
              />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function TaskComposer({
  leadId,
  bdes,
  defaultAssigneeId,
  currentUserId,
  selfAssign,
  reminders,
}: {
  leadId: string;
  bdes: BdeOpt[];
  defaultAssigneeId: string | null;
  /** Falls to the creator when the lead is unassigned — as the API does. */
  currentUserId: string | null;
  /**
   * The creator isn't this lead's consultant (an enrolled-lead task-taker), so
   * the task is theirs by default and "Me" heads the assignee list.
   */
  selfAssign: boolean;
  reminders: TaskReminderPreviewDTO;
}) {
  const router = useRouter();
  const [subject, setSubject] = useState("");
  const [due, setDue] = useState("");
  const [priority, setPriority] = useState("normal");
  const [assignee, setAssignee] = useState((selfAssign ? currentUserId : defaultAssigneeId) ?? "");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  // Ticked by default — the tasks that get forgotten are precisely the ones
  // nobody stopped to configure. Unavailable channels are filtered out so the
  // request never asks for a send that was never going to happen.
  const [reminderChannels, setReminderChannels] = useState<TaskReminderChannel[]>(
    reminders.defaultChannels,
  );

  // Mirrors the create route's own fallback: an explicit pick, else the lead's
  // owner, else the creator. Getting this wrong would show a reminder for a task
  // that ends up belonging to somebody who is not enrolled.
  const effectiveAssignee = assignee || defaultAssigneeId || currentUserId;
  const enrolled = !!effectiveAssignee && reminders.consultantIds.includes(effectiveAssignee);

  const availableForType = useMemo(() => {
    const forType = reminders.byTaskType[subject];
    if (!forType || !enrolled) return [] as TaskReminderChannel[];
    return reminderChannels.filter((c) => forType[c]?.available);
  }, [reminders, subject, reminderChannels, enrolled]);

  async function add() {
    if (!subject.trim() || busy) return;
    setBusy(true);
    const res = await fetch(`/api/crm/leads/${leadId}/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subject: subject.trim(),
        dueAt: due || null,
        priority,
        assignedToId: assignee || null,
        note: note.trim() || null,
        reminderChannels: availableForType,
      }),
    });
    setBusy(false);
    if (res.ok) {
      setSubject("");
      setDue("");
      setPriority("normal");
      setNote("");
      setReminderChannels(reminders.defaultChannels);
      router.refresh();
    }
  }

  return (
    <div className="rounded-lg border border-outline-variant bg-surface-container-low p-md space-y-sm">
      <select value={subject} onChange={(e) => setSubject(e.target.value)} className={inputCls}>
        <option value="">Select a task…</option>
        {TASK_TYPES.map((t) => (
          <option key={t} value={t}>
            {t}
          </option>
        ))}
      </select>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-base">
        <Field label="Due date">
          <input type="date" value={due} onChange={(e) => setDue(e.target.value)} className={inputCls} />
        </Field>
        <Field label="Priority">
          <select value={priority} onChange={(e) => setPriority(e.target.value)} className={inputCls}>
            <option value="low">Low</option>
            <option value="normal">Normal</option>
            <option value="high">High</option>
          </select>
        </Field>
        <Field label="Assign to">
          <select value={assignee} onChange={(e) => setAssignee(e.target.value)} className={inputCls}>
            {selfAssign && currentUserId && !bdes.some((b) => b.userId === currentUserId) && (
              <option value={currentUserId}>Me</option>
            )}
            <option value="">Lead owner</option>
            {bdes.map((b) => (
              <option key={b.userId} value={b.userId}>
                {b.displayName}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <textarea
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Note (optional)…"
        rows={2}
        className="w-full px-md py-sm rounded-lg border border-outline-variant bg-surface-container-lowest focus:border-primary focus:ring-2 focus:ring-primary/20 outline-none transition text-body-md resize-y"
      />
      {due ? (
        <TaskReminderFields
          preview={reminders}
          taskType={subject}
          dueDate={due}
          assigneeId={effectiveAssignee}
          selected={reminderChannels}
          onChange={setReminderChannels}
        />
      ) : (
        reminders.enabled &&
        !!subject && (
          // Without a due date there is no moment to fire at, so the net cannot
          // be armed at all — said here rather than discovered by its absence.
          <p className="text-label-sm text-on-surface-variant inline-flex items-center gap-xs">
            <span className="material-symbols-outlined" style={{ fontSize: 16 }} aria-hidden>
              info
            </span>
            Set a due date to have the candidate reminded automatically if this isn’t done.
          </p>
        )
      )}

      <div className="flex justify-end">
        <button type="button" disabled={!subject.trim() || busy} onClick={add} className={primaryBtn + " h-9"}>
          {busy ? "Adding…" : "Add task"}
        </button>
      </div>
    </div>
  );
}

/**
 * Where this task's auto-reminders stand.
 *
 * Only the states worth a line get one. A pending reminder is the useful case —
 * it tells a consultant a message is queued behind them, which is the whole
 * point of arming it — and `sent` / `skipped` / `failed` are worth showing
 * because someone will ask why a candidate did or did not hear from us.
 * `cancelled` is silent: it is the ordinary outcome of doing the job.
 */
function TaskReminderNote({ reminders }: { reminders: TaskReminderRow[] }) {
  const shown = reminders.filter((r) => r.status !== "cancelled");
  if (shown.length === 0) return null;

  return (
    <div className="mt-xs flex flex-col gap-[2px]">
      {shown.map((r) => (
        <span
          key={r.channel}
          className={
            "inline-flex items-center gap-xs text-label-sm " +
            (r.status === "failed" ? "text-error" : "text-on-surface-variant")
          }
        >
          <span className="material-symbols-outlined" style={{ fontSize: 14 }} aria-hidden>
            {r.status === "sent" ? "mark_email_read" : r.status === "failed" ? "error" : "schedule_send"}
          </span>
          {reminderStatusLabel(r)}
        </span>
      ))}
    </div>
  );
}

function TaskItem({
  leadId,
  task,
  canEdit,
  leadName,
  bdes,
  reminders,
  nextStepEnrolled,
  onQualityRequired,
}: {
  leadId: string;
  task: TaskRow;
  canEdit: boolean;
  leadName?: string | null;
  bdes: BdeOpt[];
  reminders: TaskReminderPreviewDTO;
  /** Whether the consultant the next task would go to may send reminders. */
  nextStepEnrolled: boolean;
  onQualityRequired: (gate: QualityGate) => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [showNext, setShowNext] = useState(false);
  const [nextError, setNextError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const done = task.status === "done";
  const due = taskDueLabel(task.dueAt);
  // A task can belong to someone off the BDE roster (an admin, or an
  // enrolled-lead task-taker who took it themselves); list them so the edit
  // dialog's picker shows who has it rather than falling back to "Unassigned".
  const editAssignees =
    task.assignedToId && !bdes.some((b) => b.userId === task.assignedToId)
      ? [...bdes, { userId: task.assignedToId, displayName: task.assignedToName ?? "Current assignee" }]
      : bdes;

  // Complete the task; if it's the active lead's last open task the API returns
  // 422 next_task_required, so we collect the next follow-up and retry with it.
  async function complete(nextTask?: NextStepPayload) {
    setBusy(true);
    setNextError(null);
    const res = await fetch(`/api/crm/leads/${leadId}/tasks/${task.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(nextTask ? { status: "done", nextTask } : { status: "done" }),
    });
    if (res.status === 422) {
      const j = await res.json().catch(() => null);
      if (j?.error === "next_task_required") {
        setBusy(false);
        if (nextTask) setNextError("Couldn’t complete the task. Please try again.");
        else setShowNext(true);
        return;
      }
      // The lead's quality rating is overdue: rate it, then tick this off.
      if (j?.error === QUALITY_REQUIRED_CODE) {
        setBusy(false);
        setShowNext(false);
        onQualityRequired("overdue");
        return;
      }
    }
    setBusy(false);
    if (res.ok) {
      setShowNext(false);
      router.refresh();
    }
  }

  async function toggle() {
    if (!canEdit || busy) return;
    if (!done) {
      await complete();
      return;
    }
    setBusy(true);
    const res = await fetch(`/api/crm/leads/${leadId}/tasks/${task.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "open" }),
    });
    setBusy(false);
    if (res.ok) router.refresh();
  }
  async function remove() {
    if (!canEdit || busy) return;
    if (!confirm("Delete this task?")) return;
    setBusy(true);
    const res = await fetch(`/api/crm/leads/${leadId}/tasks/${task.id}`, { method: "DELETE" });
    setBusy(false);
    if (res.ok) router.refresh();
  }
  async function saveEdit(payload: TaskEditPayload) {
    if (!canEdit) return;
    setEditBusy(true);
    setEditError(null);
    const res = await fetch(`/api/crm/leads/${leadId}/tasks/${task.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    setEditBusy(false);
    if (res.ok) {
      setEditing(false);
      router.refresh();
    } else {
      setEditError("Couldn’t save changes. Please try again.");
    }
  }

  return (
    <li className="flex items-start gap-sm rounded-lg border border-outline-variant bg-surface-container-low p-md">
      {showNext && (
        <NextStepDialog
          leadId={leadId}
          leadName={leadName}
          reminders={{ enabled: nextStepEnrolled, defaultChannels: reminders.defaultChannels }}
          busy={busy}
          error={nextError}
          onCancel={() => {
            setShowNext(false);
            setNextError(null);
          }}
          onSubmit={(p) => complete(p)}
        />
      )}
      {editing && (
        <TaskEditDialog
          task={{ subject: task.subject, dueAt: task.dueAt, priority: task.priority, assignedToId: task.assignedToId, note: task.note }}
          bdes={editAssignees}
          reminders={task.reminders}
          busy={editBusy}
          error={editError}
          onCancel={() => {
            setEditing(false);
            setEditError(null);
          }}
          onSubmit={saveEdit}
        />
      )}
      <button
        type="button"
        onClick={toggle}
        disabled={!canEdit || busy}
        title={canEdit ? (done ? "Reopen" : "Mark complete") : "Read-only"}
        className="mt-[2px] flex-shrink-0 disabled:cursor-default"
      >
        <span
          className={"material-symbols-outlined " + (done ? "text-primary-container" : "text-on-surface-variant hover:text-accent")}
          style={{ fontSize: 22 }}
        >
          {done ? "check_box" : "check_box_outline_blank"}
        </span>
      </button>
      <div className="flex-1 min-w-0">
        <p className={"text-body-md " + (done ? "line-through text-on-surface-variant" : "text-on-surface")}>{task.subject}</p>
        <div className="flex items-center flex-wrap gap-sm mt-[3px] text-label-sm">
          {done ? (
            <span className="text-on-surface-variant">
              Completed{task.completedAt ? ` ${fmtRelative(task.completedAt)}` : ""}
            </span>
          ) : (
            due && (
              <span className={due.overdue ? "text-error font-semibold" : "text-on-surface-variant"}>{due.text}</span>
            )
          )}
          <PriorityPill priority={task.priority} />
          {task.assignedToName && (
            <span className="inline-flex items-center gap-xs text-on-surface-variant">
              <Avatar name={task.assignedToName} />
              {task.assignedToName}
            </span>
          )}
        </div>
        {task.note && <p className="mt-xs text-label-sm text-on-surface-variant whitespace-pre-wrap">{task.note}</p>}
        <TaskReminderNote reminders={task.reminders} />
      </div>
      {canEdit && (
        <span className="flex items-center gap-xs flex-shrink-0">
          <button
            type="button"
            onClick={() => setEditing(true)}
            disabled={busy}
            className="text-on-surface-variant hover:text-accent"
            title="Edit task"
          >
            <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
              edit
            </span>
          </button>
          <button
            type="button"
            onClick={remove}
            disabled={busy}
            className="text-on-surface-variant hover:text-error"
            title="Delete task"
          >
            <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
              delete
            </span>
          </button>
        </span>
      )}
    </li>
  );
}
