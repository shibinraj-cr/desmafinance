"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import {
  type LeadRow,
  isActionOnlyStatus,
  isCentralisedStatus,
  LEAD_TASK_FILTERS,
  LEAD_IDLE_BUCKETS,
  NO_SOURCE,
  NO_QUALIFICATION,
} from "@/lib/crm-leads";
import { DEFAULT_STATUS_COLOR, BULK_EMAIL_COOLDOWN_DAYS, BULK_EMAIL_MERGE_FIELDS, fillTemplate, LEAD_TEMPERATURES, leadTemperatureMeta, isOtherQualification, qualificationText, QUALIFICATION_OTHER_MAX, daysInStatus, STATUS_STALE_DAYS, type MessageTemplateDTO } from "@/lib/crm";
import { ageFromDob } from "@/lib/age";
import { COUNTRIES, countryCodeFor } from "@/lib/countries";
import { MultiSelect } from "@/components/MultiSelect";
import { LeadSearchPicker, type LeadPick } from "@/components/crm/LeadSearchPicker";
import { listParam, applyFilterPatch } from "@/lib/filter-params";
import { QualityPill } from "@/components/crm/LeadQualityPicker";
import { LEAD_QUALITIES, QUALITY_UNRATED_BUCKETS, qualityBucket } from "@/lib/crm-lead-quality";
import { CallRuleHint, NotAgreed, callRuleApplies, mayUse, type DesmaLearnContactRules } from "@/components/crm/DesmaLearnContact";

// ── Shared prop shapes ──────────────────────────────────────────────────────
export type StatusOpt = { id: string; code: string; label: string; kind: string; color: string | null };
export type Opt = { id: string; label: string };
export type BdeOpt = { userId: string; displayName: string; username: string; role: string };
export type Masters = {
  statuses: StatusOpt[];
  sources: Opt[];
  /** The Candidate Referral source: picking it asks who referred the lead. */
  referralSourceId: string | null;
  services: Opt[];
  qualifications: Opt[];
  /** Cross-stage statuses, ordered; `group` is the heading they sit under. */
  subStatuses: { id: string; label: string; group: string; color: string | null }[];
  bdes: BdeOpt[];
  campaigns: string[];
  /** Distinct, non-empty country values present in the data (drives the filter). */
  countries: string[];
  /** Distinct, non-empty study-destination values present in the data (drives the filter). */
  studyDestinations: string[];
};
export type LeadsAccess = {
  canCreate: boolean;
  /**
   * May create candidate referrals only (CrmAccess.referralLeadsOnly): the form
   * shows the source fixed and drops Stage/Status, which the server ignores.
   */
  referralLeadsOnly: boolean;
  canAssign: boolean;
  canBulkImport: boolean;
  canBulkEmail: boolean;
  /** Move many selected leads to one stage at once (admin / Marketing Admin). */
  canBulkStatus: boolean;
  emailConfigured: boolean;
  isAdmin: boolean;
  isBde: boolean;
  userId: string;
  /** Count of fresh (Not Yet Started) leads assigned to the signed-in BDE. */
  newLeadsCount: number;
};

// ── Reusable class strings (verbatim from the design system) ────────────────
const inputCls =
  "w-full h-10 px-md rounded-lg border border-outline-variant bg-surface-container-lowest focus:border-primary focus:ring-2 focus:ring-primary/20 outline-none transition text-body-md";
const selectClass =
  "h-9 px-md rounded-lg border border-outline-variant bg-surface-container-lowest text-on-surface text-label-sm focus:border-primary focus:ring-2 focus:ring-primary/30 outline-none transition";
const primaryBtn =
  "h-10 px-lg rounded-lg bg-primary text-on-primary font-semibold hover:bg-primary-container transition disabled:opacity-60";
const secondaryBtn =
  "h-10 px-lg rounded-lg border border-outline-variant text-on-surface-variant hover:bg-surface-container-low transition";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="block text-label-sm text-on-surface-variant mb-xs">{label}</span>
      {children}
    </label>
  );
}

function Th({ children, className = "" }: { children?: React.ReactNode; className?: string }) {
  return <th className={"px-md py-sm text-label-sm uppercase tracking-wider " + className}>{children}</th>;
}
function Td({ children, className = "" }: { children?: React.ReactNode; className?: string }) {
  return <td className={"px-md py-sm align-middle " + className}>{children}</td>;
}

function Chip({
  label,
  count,
  active,
  onClick,
}: {
  label: string;
  count?: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        "inline-flex items-center gap-xs h-8 px-md rounded-full border text-label-sm font-semibold transition " +
        (active
          ? "bg-primary text-on-primary border-primary"
          : "border-outline-variant text-on-surface-variant hover:bg-surface-container-low")
      }
    >
      {label}
      {typeof count === "number" && count > 0 && (
        <span
          className={
            "text-[10px] font-bold px-xs py-[1px] rounded-full min-w-[18px] text-center " +
            (active ? "bg-on-primary/20" : "bg-primary text-on-primary")
          }
        >
          {count}
        </span>
      )}
    </button>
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

export function StatusPill({ status }: { status: { label: string; color: string | null } }) {
  const color = status.color || DEFAULT_STATUS_COLOR;
  return (
    <span
      className="px-xs py-[2px] rounded-full text-[10px] font-bold uppercase tracking-wider whitespace-nowrap"
      style={{ backgroundColor: `${color}22`, color, border: `1px solid ${color}66` }}
    >
      {status.label}
    </span>
  );
}

/** Hot / Warm / Cold pill. Renders nothing (an em dash) when unrated. */
export function TemperaturePill({ temperature }: { temperature: string | null }) {
  const meta = leadTemperatureMeta(temperature);
  if (!meta) return <span className="text-on-surface-variant">—</span>;
  return (
    <span
      className="px-xs py-[2px] rounded-full text-[10px] font-bold uppercase tracking-wider whitespace-nowrap"
      style={{ backgroundColor: `${meta.color}22`, color: meta.color, border: `1px solid ${meta.color}66` }}
    >
      {meta.label}
    </span>
  );
}

function waLink(phoneE164: string): string {
  return `https://wa.me/${phoneE164.replace(/[^0-9]/g, "")}`;
}

// Best-effort logging for the list-grid quick actions: fire the comms POST
// without blocking, so the anchor's deep link still opens natively (no popup
// block). Only used for rows the current user may edit.
function logQuickComm(leadId: string, channel: "email" | "whatsapp") {
  void fetch(`/api/crm/leads/${leadId}/comms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ channel }),
  }).catch(() => {});
}

/** A Lead Handover the New lead form opens pre-filled from (`/crm/leads?handover=<id>`). */
export type HandoverPrefill = {
  handoverId: string;
  candidateName: string;
  phone: string;
  sourceId: string | null;
  channelLabel: string;
  note: string | null;
};

// ── Toolbar: New lead + Import (lives in the TopBar action) ─────────────────
export function LeadsToolbar({
  masters,
  access,
  prefill,
}: {
  masters: Masters;
  access: LeadsAccess;
  prefill?: HandoverPrefill | null;
}) {
  return (
    <div className="flex items-center gap-base">
      {access.canBulkImport && <ImportControl />}
      {access.canCreate && <NewLeadButton masters={masters} access={access} prefill={prefill ?? null} />}
    </div>
  );
}

function ImportControl() {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [busy, startTransition] = useTransition();
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  function onUpload(file: File) {
    setMsg(null);
    setErr(null);
    const fd = new FormData();
    fd.append("file", file);
    startTransition(async () => {
      const res = await fetch("/api/crm/leads/import", { method: "POST", body: fd });
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
        setErr(d.message || d.error || "Import failed.");
        return;
      }
      const d = (await res.json()) as {
        totalRows: number;
        insertedRows: number;
        duplicateRows: number;
        errorRows: number;
      };
      setMsg(
        `Imported ${d.totalRows.toLocaleString("en-IN")} — ${d.insertedRows.toLocaleString("en-IN")} new, ` +
          `${d.duplicateRows.toLocaleString("en-IN")} duplicate${d.duplicateRows === 1 ? "" : "s"}` +
          (d.errorRows ? `, ${d.errorRows} error${d.errorRows === 1 ? "" : "s"}` : "") +
          ".",
      );
      router.refresh();
    });
  }

  return (
    <div className="relative flex items-center gap-xs">
      <input
        ref={fileRef}
        type="file"
        accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) onUpload(f);
          e.target.value = "";
        }}
      />
      <button
        type="button"
        onClick={() => fileRef.current?.click()}
        disabled={busy}
        className="inline-flex items-center gap-xs h-9 px-md rounded-lg border border-outline-variant text-on-surface-variant text-label-sm font-semibold hover:bg-surface-container-low transition disabled:opacity-60"
        title="Import leads from .xlsx or .csv"
      >
        <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
          upload
        </span>
        {busy ? "Importing…" : "Import"}
      </button>
      {(msg || err) && (
        <div className="absolute right-0 top-11 z-40 w-80 rounded-lg border px-md py-sm text-label-sm shadow-lg bg-surface-container-lowest border-outline-variant">
          <div className="flex items-start gap-xs">
            <span className={err ? "text-error" : "text-green-700"}>{err || msg}</span>
            <button
              type="button"
              className="ml-auto text-on-surface-variant hover:text-on-surface"
              onClick={() => {
                setMsg(null);
                setErr(null);
              }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
                close
              </span>
            </button>
          </div>
          <a
            href="/api/crm/leads/import/template"
            className="mt-xs inline-block text-primary hover:underline text-label-sm"
          >
            Download import template
          </a>
        </div>
      )}
    </div>
  );
}

function NewLeadButton({
  masters,
  access,
  prefill,
}: {
  masters: Masters;
  access: LeadsAccess;
  prefill: HandoverPrefill | null;
}) {
  const router = useRouter();
  // Opened straight away when the BDE came from a handover's "Create lead".
  const [open, setOpen] = useState(!!prefill);
  const [mounted, setMounted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({
    candidateName: prefill?.candidateName ?? "",
    email: "",
    phone: prefill?.phone ?? "",
    altPhone: "",
    sourceId: prefill?.sourceId ?? "",
    serviceId: "",
    qualificationId: "",
    qualificationOther: "",
    subStatusId: "",
    dob: "",
    country: "",
    studyDestination: "",
    temperature: "",
    statusId: "",
    assignedToId: "",
  });
  // Who referred them — asked only on a Candidate Referral lead, where it earns
  // that candidate the referral reward if this lead enrols.
  const [referredBy, setReferredBy] = useState<LeadPick | null>(null);
  const asksReferrer =
    access.referralLeadsOnly || (!!masters.referralSourceId && form.sourceId === masters.referralSourceId);

  // Live age preview from the entered DOB (auto-derived; never sent to the server).
  const dobAge = ageFromDob(form.dob || null, new Date());

  // The study-destination field only applies to the Study Abroad service.
  const selectedServiceLabel = masters.services.find((s) => s.id === form.serviceId)?.label ?? "";
  const isStudyAbroad = /study abroad/i.test(selectedServiceLabel);

  // "Others" is the only qualification that asks for free text.
  const isOtherQual = isOtherQualification(
    masters.qualifications.find((q) => q.id === form.qualificationId)?.label,
  );

  useEffect(() => setMounted(true), []);
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!form.candidateName.trim()) {
      setError("Candidate name is required.");
      return;
    }
    setBusy(true);
    const res = await fetch("/api/crm/leads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        candidateName: form.candidateName.trim(),
        email: form.email.trim() || undefined,
        phone: form.phone.trim() || undefined,
        altPhone: form.altPhone.trim() || undefined,
        sourceId: form.sourceId || undefined,
        serviceId: form.serviceId || undefined,
        qualificationId: form.qualificationId || undefined,
        qualificationOther: isOtherQual ? form.qualificationOther.trim() || undefined : undefined,
        subStatusId: form.subStatusId || undefined,
        dob: form.dob || undefined,
        country: form.country || undefined,
        studyDestination: isStudyAbroad ? form.studyDestination || undefined : undefined,
        temperature: form.temperature || undefined,
        statusId: form.statusId || undefined,
        assignedToId: access.canAssign ? form.assignedToId || undefined : undefined,
        handoverId: prefill?.handoverId,
        referredByLeadId: asksReferrer ? referredBy?.id : undefined,
      }),
    });
    setBusy(false);
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      setError(d.message || (d.error === "validation_error" ? "Please check the fields." : "Failed to create lead."));
      return;
    }
    // From a handover: go to the lead (new, or the existing one the number
    // belongs to) so the BDE can contact them straight away.
    if (prefill) {
      const d = (await res.json().catch(() => ({}))) as { lead?: { id: string } };
      if (d.lead?.id) {
        router.push(`/crm/leads/${d.lead.id}`);
        return;
      }
    }
    setForm({
      candidateName: "",
      email: "",
      phone: "",
      altPhone: "",
      sourceId: "",
      serviceId: "",
      qualificationId: "",
      qualificationOther: "",
      subStatusId: "",
      dob: "",
      country: "",
      studyDestination: "",
      temperature: "",
      statusId: "",
      assignedToId: "",
    });
    setReferredBy(null);
    setOpen(false);
    router.refresh();
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex items-center gap-xs h-9 px-md rounded-lg bg-primary text-on-primary text-label-sm font-semibold hover:bg-primary-container transition"
      >
        <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
          add
        </span>
        {access.referralLeadsOnly ? "New referral" : "New lead"}
      </button>
      {open &&
        mounted &&
        createPortal(
          <div
            className="fixed inset-0 z-[1000] grid place-items-center bg-black/50 p-md"
            onClick={() => !busy && setOpen(false)}
          >
            <form
              onClick={(e) => e.stopPropagation()}
              onSubmit={submit}
              className="w-full max-w-md max-h-[90vh] overflow-y-auto bg-surface-container-lowest border border-outline-variant rounded-xl shadow-lg p-lg space-y-md"
            >
              <h3 className="text-h3 text-on-surface">{access.referralLeadsOnly ? "New referral lead" : "New lead"}</h3>
              {prefill && (
                <div className="rounded-lg bg-surface-container-low px-md py-sm text-label-sm text-on-surface-variant">
                  From a handover · <span className="font-semibold text-on-surface">{prefill.channelLabel}</span>
                  {prefill.note ? ` · ${prefill.note}` : ""}
                </div>
              )}
              {error && <div className="rounded-lg bg-error-container text-on-error-container px-md py-sm">{error}</div>}
              <Field label="Candidate name *">
                <input
                  className={inputCls}
                  value={form.candidateName}
                  onChange={(e) => setForm({ ...form, candidateName: e.target.value })}
                  autoFocus
                />
              </Field>
              <div className="grid grid-cols-2 gap-md">
                <Field label="Email">
                  <input
                    className={inputCls}
                    type="email"
                    value={form.email}
                    onChange={(e) => setForm({ ...form, email: e.target.value })}
                  />
                </Field>
                <Field label="Phone">
                  <input
                    className={inputCls}
                    value={form.phone}
                    onChange={(e) => setForm({ ...form, phone: e.target.value })}
                  />
                </Field>
              </div>
              <Field label="Alternative phone">
                <input
                  className={inputCls}
                  value={form.altPhone}
                  onChange={(e) => setForm({ ...form, altPhone: e.target.value })}
                />
              </Field>
              <div className="grid grid-cols-2 gap-md">
                <Field label="Source">
                  {access.referralLeadsOnly ? (
                    <input className={inputCls} value="Candidate Referral" disabled readOnly />
                  ) : (
                    <select
                      className={inputCls}
                      value={form.sourceId}
                      onChange={(e) => setForm({ ...form, sourceId: e.target.value })}
                    >
                      <option value="">—</option>
                      {masters.sources.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.label}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
                <Field label="Service">
                  <select
                    className={inputCls}
                    value={form.serviceId}
                    onChange={(e) => setForm({ ...form, serviceId: e.target.value })}
                  >
                    <option value="">—</option>
                    {masters.services.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              {asksReferrer && (
                // Not a <label>: the picker holds its own buttons.
                <div>
                  <span className="block text-label-sm text-on-surface-variant mb-xs">
                    Referred by — the candidate who sent them
                  </span>
                  <LeadSearchPicker value={referredBy} onChange={setReferredBy} inputClassName={inputCls} />
                  <span className="block text-label-sm text-on-surface-variant mt-xs">
                    They earn the referral reward if this lead enrols.
                  </span>
                </div>
              )}
              <div className="grid grid-cols-2 gap-md">
                <Field label="Qualification">
                  <select
                    className={inputCls}
                    value={form.qualificationId}
                    onChange={(e) => setForm({ ...form, qualificationId: e.target.value })}
                  >
                    <option value="">—</option>
                    {masters.qualifications.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </Field>
                {/* "Others" on its own says nothing — ask what it actually is.
                    Short by design (QUALIFICATION_OTHER_MAX): this lands in a
                    list column and a template merge field. */}
                {isOtherQual && (
                  <Field label={`Which qualification? (max ${QUALIFICATION_OTHER_MAX} chars)`}>
                    <input
                      className={inputCls}
                      value={form.qualificationOther}
                      maxLength={QUALIFICATION_OTHER_MAX}
                      placeholder="e.g. MBA"
                      onChange={(e) => setForm({ ...form, qualificationOther: e.target.value })}
                    />
                  </Field>
                )}
                {!access.referralLeadsOnly && (
                  <Field label="Stage">
                    <select
                      className={inputCls}
                      value={form.statusId}
                      onChange={(e) => setForm({ ...form, statusId: e.target.value })}
                    >
                      <option value="">Default</option>
                      {/* Pipeline & Enrolled are set by actions (Set deal / Enroll), not at
                          creation — exclude them here (server also rejects them). */}
                      {masters.statuses
                        .filter((s) => !isActionOnlyStatus(s.code))
                        .map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.label}
                          </option>
                        ))}
                    </select>
                  </Field>
                )}
                {/* The other axis: where they are in the pipeline vs what is
                    actually happening to them. Left blank, the server assigns
                    the default status. */}
                {!access.referralLeadsOnly && (
                  <Field label="Status">
                    <select
                      className={inputCls}
                      value={form.subStatusId}
                      onChange={(e) => setForm({ ...form, subStatusId: e.target.value })}
                    >
                      <option value="">Default</option>
                      {groupedSubStatuses(masters.subStatuses).map(([group, rows]) => (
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
                )}
                <Field label="Temperature">
                  <select
                    className={inputCls}
                    value={form.temperature}
                    onChange={(e) => setForm({ ...form, temperature: e.target.value })}
                  >
                    <option value="">— Unrated</option>
                    {LEAD_TEMPERATURES.map((t) => (
                      <option key={t.value} value={t.value}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              <Field label={`Date of birth${dobAge !== null ? ` — age ${dobAge}` : ""}`}>
                <input
                  className={inputCls}
                  type="date"
                  value={form.dob}
                  max={new Date().toISOString().slice(0, 10)}
                  onChange={(e) => setForm({ ...form, dob: e.target.value })}
                />
              </Field>
              <Field label="Country">
                <select
                  className={inputCls}
                  value={form.country}
                  onChange={(e) => setForm({ ...form, country: e.target.value })}
                >
                  <option value="">—</option>
                  {COUNTRIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </Field>
              {/* Auto-derived ISO alpha-2 code for the selected country (AU, IN, …).
                  Display-only: disabled, not held in form state, never submitted. */}
              <Field label="Country Code">
                <input
                  className={inputCls}
                  value={countryCodeFor(form.country)}
                  readOnly
                  disabled
                  placeholder="—"
                  aria-label="Country code (auto-filled from the selected country)"
                />
              </Field>
              {isStudyAbroad && (
                <Field label="Study Destination">
                  <select
                    className={inputCls}
                    value={form.studyDestination}
                    onChange={(e) => setForm({ ...form, studyDestination: e.target.value })}
                  >
                    <option value="">—</option>
                    {COUNTRIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
              {access.canAssign && (
                <Field label="Consultant (BDE)">
                  <select
                    className={inputCls}
                    value={form.assignedToId}
                    onChange={(e) => setForm({ ...form, assignedToId: e.target.value })}
                  >
                    <option value="">Unassigned</option>
                    {masters.bdes.map((b) => (
                      <option key={b.userId} value={b.userId}>
                        {b.displayName}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
              <div className="flex justify-end gap-base pt-xs">
                <button
                  type="button"
                  className={secondaryBtn}
                  onClick={() => {
                    setOpen(false);
                    if (prefill) router.replace("/crm/leads");
                  }}
                  disabled={busy}
                >
                  Cancel
                </button>
                <button type="submit" className={primaryBtn} disabled={busy}>
                  {busy ? "Saving…" : "Create lead"}
                </button>
              </div>
            </form>
          </div>,
          document.body,
        )}
    </>
  );
}

// ── Filters + table ─────────────────────────────────────────────────────────
const SORT_OPTIONS: { value: string; label: string }[] = [
  { value: "created_desc", label: "Newest first" },
  { value: "created_asc", label: "Oldest first" },
  { value: "activity_desc", label: "Recent activity" },
  { value: "assigned_desc", label: "Recently assigned" },
  { value: "name_asc", label: "Name A–Z" },
];

// Reorderable leads-table data columns (the selection + Actions columns stay
// fixed). Order is remembered per browser in localStorage.
const LEADS_COL_ORDER_KEY = "crm.leads.columnOrder.v1";
const LEADS_DEFAULT_COLUMNS = [
  "created", "source", "campaign", "status", "substatus", "temperature", "quality", "candidate", "email", "phone", "age", "country", "code", "studyDestination", "service", "qualification", "consultant", "assigned",
] as const;


/**
 * Group statuses by their `group` heading, preserving the order they arrived in
 * (the API sorts by displayOrder, which is the journey order). Used for
 * `<optgroup>`s — a flat list of twenty statuses is unreadable in a dropdown.
 */
function groupedSubStatuses<T extends { group: string }>(rows: T[]): [string, T[]][] {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const g = r.group || "";
    const bucket = out.get(g);
    if (bucket) bucket.push(r);
    else out.set(g, [r]);
  }
  return [...out.entries()];
}

/** Statuses older than this read as stale — long enough that nobody is "just waiting". */

/**
 * Status plus how long it has been that way. The day-count is the point of the
 * column: "Details Sent and Not Responding" says something is wrong, and
 * "· 94d" says how long it has been wrong for. Sorting the worst to the top is
 * the whole job of a chase list.
 */
function StatusCell({ lead }: { lead: LeadRow }) {
  if (!lead.subStatus) return <span className="text-on-surface-variant">—</span>;
  const days = daysInStatus(lead.subStatusSince);
  return (
    <span className="inline-flex items-center gap-xs whitespace-nowrap">
      {lead.subStatus.color && (
        <span className="inline-block w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: lead.subStatus.color }} />
      )}
      <span>{lead.subStatus.label}</span>
      {days !== null && (
        <span
          className={days >= STATUS_STALE_DAYS ? "text-amber-700" : "text-on-surface-variant"}
          title={`In this status for ${days} day${days === 1 ? "" : "s"}`}
        >
          · {days}d
        </span>
      )}
    </span>
  );
}

export function LeadsTable({
  leads,
  total,
  page,
  pageSize,
  masters,
  access,
  templates,
  contactRules = {},
}: {
  leads: LeadRow[];
  total: number;
  page: number;
  pageSize: number;
  masters: Masters;
  access: LeadsAccess;
  templates: MessageTemplateDTO[];
  /** DESMA LEARN leads on this page: the only channels their row links may offer (guards.ts, desmaLearnRules). */
  contactRules?: DesmaLearnContactRules;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const [q, setQ] = useState(search.get("q") ?? "");

  useEffect(() => {
    setQ(search.get("q") ?? "");
  }, [search]);

  // A patch value may be a list (every categorical filter is a multi-select, so
  // it round-trips as repeated query keys) or a scalar (sort, a date, the page).
  function update(patch: Record<string, string | string[] | null>, keepPage = false) {
    const params = new URLSearchParams(search.toString());
    applyFilterPatch(params, patch);
    if (!keepPage && !("page" in patch)) params.delete("page");
    const qs = params.toString();
    router.push(qs ? `${pathname}?${qs}` : pathname);
  }

  /** Current selection for a multi-select filter, straight off the query string. */
  function picked(key: string): string[] {
    return listParam(search.getAll(key));
  }

  // ── Bulk selection ─────────────────────────────────────────────────────────
  // One selection, several actions: "Send email" (CRM admins), "Change stage"
  // (admin / Marketing Admin) and "Assign to BDE" (anyone who may assign).
  // Rows are therefore selectable regardless of whether they have an email —
  // each action reports what it had to skip.
  const bulk = access.canBulkEmail || access.canBulkStatus || access.canAssign;
  // Stage and assign sweeps want every matching lead; only an email-only admin
  // selects the emailable ones (see selectAllMatching).
  const selectsAll = access.canBulkStatus || access.canAssign;
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [matchedAll, setMatchedAll] = useState<{ selected: number; emailable: number; total: number; truncated: boolean } | null>(null);
  const [selectingAll, setSelectingAll] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);
  const [stageOpen, setStageOpen] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);

  // Reset the selection whenever the FILTER (not just the page) changes, so a
  // "select all matching" set can never leak onto a different filter.
  const filterKey = useMemo(() => {
    const p = new URLSearchParams(search.toString());
    p.delete("page");
    return p.toString();
  }, [search]);
  useEffect(() => {
    setSelected(new Set());
    setMatchedAll(null);
  }, [filterKey]);

  const pageIds = useMemo(() => leads.map((l) => l.id), [leads]);
  const allPageSelected = pageIds.length > 0 && pageIds.every((id) => selected.has(id));
  const somePageSelected = pageIds.some((id) => selected.has(id));
  // What each action would have to skip. Selection spans pages, so the rows in
  // hand only give a FLOOR — except for no-email after a select-all, where the
  // server counted the whole match. Both modals word it accordingly.
  const selectedEnrolledOnPage = useMemo(
    () => leads.filter((l) => selected.has(l.id) && l.status.code === "enrolled").length,
    [leads, selected],
  );
  const selectedNoEmailOnPage = useMemo(
    () => leads.filter((l) => selected.has(l.id) && !l.email).length,
    [leads, selected],
  );
  const selectedNoEmail = matchedAll ? Math.max(0, matchedAll.selected - matchedAll.emailable) : selectedNoEmailOnPage;
  const selectedOwnedOnPage = useMemo(
    () => leads.filter((l) => selected.has(l.id) && !!l.assignedTo).length,
    [leads, selected],
  );

  // ── Reorderable columns (drag headers; persisted per browser) ───────────────
  const [colOrder, setColOrder] = useState<string[]>([...LEADS_DEFAULT_COLUMNS]);
  const [dragCol, setDragCol] = useState<string | null>(null);
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(LEADS_COL_ORDER_KEY) || "null");
      if (Array.isArray(saved)) {
        const known = new Set<string>(LEADS_DEFAULT_COLUMNS);
        const kept = saved.filter((id: unknown): id is string => typeof id === "string" && known.has(id));
        const missing = LEADS_DEFAULT_COLUMNS.filter((id) => !kept.includes(id));
        setColOrder([...kept, ...missing]);
      }
    } catch {
      /* ignore malformed localStorage */
    }
  }, []);
  function saveColOrder(order: string[]) {
    setColOrder(order);
    try {
      localStorage.setItem(LEADS_COL_ORDER_KEY, JSON.stringify(order));
    } catch {
      /* ignore */
    }
  }
  function dropCol(targetId: string) {
    if (!dragCol || dragCol === targetId) {
      setDragCol(null);
      return;
    }
    const next = colOrder.filter((id) => id !== dragCol);
    next.splice(next.indexOf(targetId), 0, dragCol);
    saveColOrder(next);
    setDragCol(null);
  }

  function toggleOne(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setMatchedAll(null);
  }
  function togglePage() {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allPageSelected) pageIds.forEach((id) => next.delete(id));
      else pageIds.forEach((id) => next.add(id));
      return next;
    });
    setMatchedAll(null);
  }
  function clearSelection() {
    setSelected(new Set());
    setMatchedAll(null);
  }
  async function selectAllMatching() {
    setSelectingAll(true);
    const params = new URLSearchParams(search.toString());
    params.delete("page");
    params.delete("pageSize");
    // "all" while the user can change stages or assign — neither sweep has a
    // reason to skip leads without an email. Email-only admins keep the
    // emailable scope so the 5,000-id cap can't fill up with leads they could
    // never email.
    params.set("scope", selectsAll ? "all" : "emailable");
    const res = await fetch(`/api/crm/leads/ids?${params.toString()}`);
    setSelectingAll(false);
    if (!res.ok) return;
    const d = (await res.json()) as { ids: string[]; emailable: number; total: number; truncated: boolean };
    setSelected(new Set(d.ids));
    setMatchedAll({ selected: d.ids.length, emailable: d.emailable, total: d.total, truncated: d.truncated });
  }

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  // "all" is the BDE "All leads" opt-out, not a narrowing filter, so it doesn't
  // count toward anyFilter (which gates the "Clear filters" affordance).
  const rawAssignee = picked("assignee");
  const assigneeIsFilter = rawAssignee.length > 0 && !rawAssignee.includes("all");
  const anyFilter =
    picked("status").length > 0 ||
    picked("source").length > 0 ||
    picked("service").length > 0 ||
    picked("qualification").length > 0 ||
    assigneeIsFilter ||
    picked("campaign").length > 0 ||
    picked("temperature").length > 0 ||
    picked("quality").length > 0 ||
    picked("substatus").length > 0 ||
    picked("country").length > 0 ||
    picked("studyDestination").length > 0 ||
    picked("task").length > 0 ||
    picked("idle").length > 0 ||
    !!search.get("ageMin") ||
    !!search.get("ageMax") ||
    !!search.get("assignedOn") ||
    !!search.get("from") ||
    !!search.get("to") ||
    !!search.get("enrolledFrom") ||
    !!search.get("enrolledTo") ||
    !!search.get("q");

  // Created-date range filter ("from"/"to" + period=custom — shared with the
  // TopBar's period-preset DateFilter so the two controls always stay in sync).
  const createdFrom = search.get("from") ?? "";
  const createdTo = search.get("to") ?? "";
  function updateCreatedRange(patch: { from?: string; to?: string }) {
    const nextFrom = patch.from ?? createdFrom;
    const nextTo = patch.to ?? createdTo;
    update({
      from: nextFrom || null,
      to: nextTo || null,
      period: nextFrom || nextTo ? "custom" : null,
    });
  }

  // Export link mirrors the current filters (drop pagination — export all matches).
  const exportParams = new URLSearchParams(search.toString());
  exportParams.delete("page");
  exportParams.delete("pageSize");
  const exportHref = "/api/crm/leads/export" + (exportParams.toString() ? `?${exportParams.toString()}` : "");

  // "My leads" / "My new leads" quick filters for BDEs. "New" = Not Yet Started
  // leads assigned to me (fresh, not-yet-worked).
  // Effective assignee mirrors the server default: a BDE with no explicit
  // assignee lands on their own queue, so the list opens on "my leads". Non-BDEs
  // (and the explicit "All leads" / "all" choice) see everyone.
  const effectiveAssignee = rawAssignee.length > 0 ? rawAssignee : [access.isBde ? access.userId : "all"];
  const newStatusId = masters.statuses.find((s) => s.code === "not_yet_started")?.id ?? null;
  // The quick-filter chips describe one exact selection each, so they only light
  // up when that's the *whole* selection — not when it's one of several picks.
  const onlyAssignee = effectiveAssignee.length === 1 ? effectiveAssignee[0] : null;
  const mineAssignee = onlyAssignee === access.userId;
  const isAllLeads = onlyAssignee === "all";
  const pickedStatuses = picked("status");
  const isMyNew =
    mineAssignee && !!newStatusId && pickedStatuses.length === 1 && pickedStatuses[0] === newStatusId;
  const isMyLeads = mineAssignee && !isMyNew;
  const showMine = access.isBde;

  // Column definitions (selection + Actions are rendered separately and fixed).
  const dataColumns: {
    id: string;
    label: string;
    className: string;
    render: (lead: LeadRow, canEdit: boolean) => React.ReactNode;
  }[] = [
    { id: "created", label: "Created", className: "whitespace-nowrap font-mono tabular-nums text-on-surface-variant", render: (l) => fmtDateTime(l.createdAt) },
    { id: "source", label: "Source", className: "whitespace-nowrap", render: (l) => l.source?.label ?? "—" },
    {
      id: "campaign",
      label: "Campaign",
      className: "whitespace-nowrap text-on-surface-variant",
      render: (l) =>
        l.campaign ? (
          <button type="button" onClick={() => update({ campaign: l.campaign })} className="hover:text-primary hover:underline" title={`Filter by ${l.campaign}`}>
            {l.campaign}
          </button>
        ) : (
          "—"
        ),
    },
    { id: "status", label: "Stage", className: "", render: (l) => <StatusPill status={l.status} /> },
    { id: "substatus", label: "Status", className: "", render: (l) => <StatusCell lead={l} /> },
    {
      id: "temperature",
      label: "Temperature",
      className: "whitespace-nowrap",
      render: (l) =>
        l.temperature ? (
          <button
            type="button"
            onClick={() => update({ temperature: l.temperature })}
            title={`Filter by ${leadTemperatureMeta(l.temperature)?.label ?? l.temperature}`}
          >
            <TemperaturePill temperature={l.temperature} />
          </button>
        ) : (
          <TemperaturePill temperature={null} />
        ),
    },
    {
      id: "quality",
      label: "Quality",
      className: "whitespace-nowrap",
      render: (l) => {
        const bucket = qualityBucket(
          {
            qualityRating: l.quality.rating,
            qualityDueAt: l.quality.dueAt,
            assignedToId: l.assignedTo?.id ?? null,
            statusCode: l.status.code,
          },
          new Date(),
        );
        if (l.quality.rating) {
          return (
            <button
              type="button"
              onClick={() => update({ quality: bucket })}
              title={l.quality.reason ? `${l.quality.reason.label} (click to filter)` : "Filter by this rating"}
            >
              <QualityPill rating={l.quality.rating} />
            </button>
          );
        }
        // Unrated: only the overdue ones are worth the ink.
        return bucket === "overdue" ? (
          <button
            type="button"
            onClick={() => update({ quality: "overdue" })}
            className="text-label-sm font-semibold text-error hover:underline"
            title="Rating overdue: click to list every overdue lead"
          >
            Overdue
          </button>
        ) : (
          <span className="text-on-surface-variant">—</span>
        );
      },
    },
    {
      id: "candidate",
      label: "Candidate",
      className: "whitespace-nowrap font-semibold",
      render: (l) => (
        <Link href={`/crm/leads/${l.id}`} className="text-on-surface hover:text-primary hover:underline">
          {l.candidateName}
        </Link>
      ),
    },
    { id: "email", label: "Email", className: "whitespace-nowrap text-on-surface-variant", render: (l) => l.email ?? "—" },
    { id: "phone", label: "Phone", className: "whitespace-nowrap text-on-surface-variant", render: (l) => l.phone ?? "—" },
    {
      id: "age",
      label: "Age",
      className: "whitespace-nowrap tabular-nums text-on-surface-variant",
      render: (l) =>
        l.age !== null ? (
          <span title={l.dob ? `DOB ${l.dob}` : undefined}>{l.age}</span>
        ) : (
          "—"
        ),
    },
    {
      id: "country",
      label: "Country",
      className: "whitespace-nowrap text-on-surface-variant",
      render: (l) =>
        l.country ? (
          <button type="button" onClick={() => update({ country: l.country })} className="hover:text-primary hover:underline" title={`Filter by ${l.country}`}>
            {l.country}
          </button>
        ) : (
          "—"
        ),
    },
    {
      // Derived ISO alpha-2 code for the row's country (AU, IN, …). Display-only:
      // computed from `country`, not stored, and not a server-side filter.
      id: "code",
      label: "Code",
      className: "whitespace-nowrap font-mono text-on-surface-variant",
      render: (l) => countryCodeFor(l.country ?? "") || "—",
    },
    {
      id: "studyDestination",
      label: "Study Destination",
      className: "whitespace-nowrap text-on-surface-variant",
      render: (l) =>
        l.studyDestination ? (
          <button type="button" onClick={() => update({ studyDestination: l.studyDestination })} className="hover:text-primary hover:underline" title={`Filter by ${l.studyDestination}`}>
            {l.studyDestination}
          </button>
        ) : (
          "—"
        ),
    },
    { id: "service", label: "Service", className: "whitespace-nowrap", render: (l) => l.service?.name ?? "—" },
    { id: "qualification", label: "Qualification", className: "whitespace-nowrap", render: (l) => qualificationText(l.qualification?.label, l.qualificationOther) ?? "—" },
    {
      id: "consultant",
      label: "Consultant",
      className: "whitespace-nowrap",
      render: (l, canEdit) =>
        access.canAssign ? (
          <AssignSelect lead={l} bdes={masters.bdes} />
        ) : (
          <span className="inline-flex items-center gap-xs">
            {l.assignedTo?.name ?? <span className="text-on-surface-variant">Unassigned</span>}
            {!canEdit && access.isBde && (
              <span className="material-symbols-outlined text-on-surface-variant" style={{ fontSize: 14 }} title={l.assignedTo ? `Assigned to ${l.assignedTo.name}` : "Unassigned"}>
                lock
              </span>
            )}
          </span>
        ),
    },
    {
      id: "assigned",
      label: "Assigned",
      className: "whitespace-nowrap font-mono tabular-nums text-on-surface-variant",
      render: (l) => (l.assignedAt ? fmtDateTime(l.assignedAt) : "—"),
    },
  ];
  const orderedColumns = colOrder
    .map((id) => dataColumns.find((c) => c.id === id))
    .filter((c): c is (typeof dataColumns)[number] => !!c);
  const columnsCustomized = colOrder.join(",") !== [...LEADS_DEFAULT_COLUMNS].join(",");

  return (
    <div className="space-y-md">
      {showMine && (
        <div className="flex flex-wrap items-center gap-xs">
          <Chip label="All leads" active={isAllLeads} onClick={() => update({ assignee: "all", status: null })} />
          <Chip label="My leads" active={isMyLeads} onClick={() => update({ assignee: access.userId, status: null })} />
          <Chip
            label="My new leads"
            count={access.newLeadsCount}
            active={isMyNew}
            onClick={() => update({ assignee: access.userId, status: newStatusId })}
          />
        </div>
      )}
      {/* Filter band */}
      <div className="flex flex-wrap items-center gap-base">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            update({ q: q.trim() || null });
          }}
          className="flex items-center"
        >
          <div className="relative">
            <span
              className="material-symbols-outlined absolute left-sm top-1/2 -translate-y-1/2 text-on-surface-variant"
              style={{ fontSize: 18 }}
            >
              search
            </span>
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search name, email, phone…"
              className="h-9 pl-9 pr-md rounded-lg border border-outline-variant bg-surface-container-lowest text-label-sm focus:border-primary focus:ring-2 focus:ring-primary/30 outline-none transition w-64"
            />
          </div>
        </form>

        <MultiSelect
          placeholder="All stages"
          options={masters.statuses.map((s) => ({ value: s.id, label: s.label }))}
          selected={pickedStatuses}
          onChange={(next) => update({ status: next })}
        />

        <MultiSelect
          placeholder="All sources"
          options={[
            { value: NO_SOURCE, label: "(Blank) — no source" },
            ...masters.sources.map((s) => ({ value: s.id, label: s.label })),
          ]}
          selected={picked("source")}
          onChange={(next) => update({ source: next })}
        />

        <MultiSelect
          placeholder="All services"
          options={masters.services.map((s) => ({ value: s.id, label: s.label }))}
          selected={picked("service")}
          onChange={(next) => update({ service: next })}
        />

        <MultiSelect
          placeholder="All qualifications"
          options={[
            { value: NO_QUALIFICATION, label: "(Blank) — no qualification" },
            ...masters.qualifications.map((q) => ({ value: q.id, label: q.label })),
          ]}
          selected={picked("qualification")}
          onChange={(next) => update({ qualification: next })}
        />

        {/* "All consultants" is a real option rather than the empty state: a BDE
            with nothing picked defaults to their own queue, so clearing the
            selection would bounce them back to "my leads" instead of everyone. */}
        <MultiSelect
          placeholder="All consultants"
          options={[
            { value: "all", label: "All consultants" },
            { value: "unassigned", label: "Unassigned" },
            ...masters.bdes.map((b) => ({ value: b.userId, label: b.displayName })),
          ]}
          selected={effectiveAssignee}
          onChange={(next) => update({ assignee: next.length ? next : "all" })}
        />

        {/* Sits next to the consultant picker on purpose: the two together are
            the chase list — "Priya's leads with no open task". */}
        <MultiSelect
          placeholder="Any task"
          icon="task_alt"
          title="Whether the lead has an open (not yet completed) task"
          options={LEAD_TASK_FILTERS.map((t) => ({ value: t.value, label: t.label }))}
          selected={picked("task")}
          onChange={(next) => update({ task: next })}
        />

        {/* Days since the lead was last worked (lastActivityAt) — the same
            clock the Team Activity page ages leads by. */}
        <MultiSelect
          placeholder="Any last update"
          icon="hourglass_empty"
          title="How long the lead has gone without an update"
          options={LEAD_IDLE_BUCKETS.map((b) => ({ value: b.value, label: b.label }))}
          selected={picked("idle")}
          onChange={(next) => update({ idle: next })}
        />

        <label
          className={selectClass + " inline-flex items-center gap-xs text-on-surface-variant"}
          title="Show only leads assigned (to a consultant) on this date"
        >
          <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
            person_add
          </span>
          <span className="whitespace-nowrap">Assigned</span>
          <input
            type="date"
            value={search.get("assignedOn") ?? ""}
            onChange={(e) => update({ assignedOn: e.target.value || null })}
            className="bg-transparent outline-none text-on-surface"
          />
        </label>

        <label
          className={selectClass + " inline-flex items-center gap-xs text-on-surface-variant"}
          title="Show only leads created within this date range"
        >
          <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
            event
          </span>
          <span className="whitespace-nowrap">Created</span>
          <input
            type="date"
            value={createdFrom}
            onChange={(e) => updateCreatedRange({ from: e.target.value })}
            className="bg-transparent outline-none text-on-surface"
          />
          <span aria-hidden>–</span>
          <input
            type="date"
            value={createdTo}
            onChange={(e) => updateCreatedRange({ to: e.target.value })}
            className="bg-transparent outline-none text-on-surface"
          />
        </label>

        <label
          className={selectClass + " inline-flex items-center gap-xs text-on-surface-variant"}
          title="Show only leads enrolled within this date range (the enrollment date on the deal)"
        >
          <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
            school
          </span>
          <span className="whitespace-nowrap">Enrolled</span>
          <input
            type="date"
            value={search.get("enrolledFrom") ?? ""}
            onChange={(e) => update({ enrolledFrom: e.target.value || null })}
            className="bg-transparent outline-none text-on-surface"
          />
          <span aria-hidden>–</span>
          <input
            type="date"
            value={search.get("enrolledTo") ?? ""}
            onChange={(e) => update({ enrolledTo: e.target.value || null })}
            className="bg-transparent outline-none text-on-surface"
          />
        </label>

        {masters.campaigns.length > 0 && (
          <MultiSelect
            placeholder="All campaigns"
            options={masters.campaigns.map((c) => ({ value: c, label: c }))}
            selected={picked("campaign")}
            onChange={(next) => update({ campaign: next })}
          />
        )}

        <MultiSelect
          placeholder="All temperatures"
          options={LEAD_TEMPERATURES.map((t) => ({ value: t.value, label: t.label }))}
          selected={picked("temperature")}
          onChange={(next) => update({ temperature: next })}
        />

        <MultiSelect
          placeholder="All quality"
          options={[
            ...LEAD_QUALITIES.map((q) => ({ value: q.value, label: q.label })),
            ...QUALITY_UNRATED_BUCKETS.map((b) => ({ value: b.value, label: b.label })),
          ]}
          selected={picked("quality")}
          onChange={(next) => update({ quality: next })}
        />

        {/* The cross-stage filter. Picking "Details Sent and Not Responding"
            here returns those leads from EVERY stage — the reason the field
            exists. The group rides along as a hint so a long list stays
            navigable, and the search box makes a two-dozen list typeable. */}
        <MultiSelect
          placeholder="All statuses"
          searchable
          options={masters.subStatuses.map((r) => ({ value: r.id, label: r.label, hint: r.group }))}
          selected={picked("substatus")}
          onChange={(next) => update({ substatus: next })}
        />

        {masters.countries.length > 0 && (
          <MultiSelect
            placeholder="All countries"
            options={masters.countries.map((c) => ({ value: c, label: c }))}
            selected={picked("country")}
            onChange={(next) => update({ country: next })}
          />
        )}

        {masters.studyDestinations.length > 0 && (
          <MultiSelect
            placeholder="All destinations"
            options={masters.studyDestinations.map((c) => ({ value: c, label: c }))}
            selected={picked("studyDestination")}
            onChange={(next) => update({ studyDestination: next })}
          />
        )}

        <label
          className={selectClass + " inline-flex items-center gap-xs text-on-surface-variant"}
          title="Filter candidates by age (years)"
        >
          <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
            cake
          </span>
          <span className="whitespace-nowrap">Age</span>
          <input
            type="number"
            min={0}
            max={120}
            inputMode="numeric"
            placeholder="min"
            value={search.get("ageMin") ?? ""}
            onChange={(e) => update({ ageMin: e.target.value || null })}
            className="w-12 bg-transparent outline-none text-on-surface text-center"
          />
          <span aria-hidden>–</span>
          <input
            type="number"
            min={0}
            max={120}
            inputMode="numeric"
            placeholder="max"
            value={search.get("ageMax") ?? ""}
            onChange={(e) => update({ ageMax: e.target.value || null })}
            className="w-12 bg-transparent outline-none text-on-surface text-center"
          />
        </label>

        <select className={selectClass} value={search.get("sort") ?? "created_desc"} onChange={(e) => update({ sort: e.target.value })}>
          {SORT_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>

        {anyFilter && (
          <button
            type="button"
            onClick={() => update({ status: null, substatus: null, source: null, service: null, qualification: null, assignee: null, campaign: null, temperature: null, quality: null, country: null, studyDestination: null, task: null, idle: null, ageMin: null, ageMax: null, assignedOn: null, from: null, to: null, period: null, enrolledFrom: null, enrolledTo: null, q: null })}
            className="h-9 px-md rounded-lg border border-outline-variant text-label-sm text-on-surface-variant hover:text-on-surface hover:bg-surface-container-low transition"
          >
            Clear all
          </button>
        )}

        <a
          href={exportHref}
          className="ml-auto h-9 px-md rounded-lg border border-outline-variant text-label-sm font-semibold text-on-surface-variant hover:text-on-surface hover:bg-surface-container-low transition inline-flex items-center gap-xs"
          title="Download the filtered leads as an Excel file"
        >
          <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
            download
          </span>
          Export Excel
        </a>

        {columnsCustomized && (
          <button
            type="button"
            onClick={() => saveColOrder([...LEADS_DEFAULT_COLUMNS])}
            className="h-9 px-md rounded-lg border border-outline-variant text-label-sm text-on-surface-variant hover:text-on-surface hover:bg-surface-container-low transition inline-flex items-center gap-xs"
            title="Reset the column order to default"
          >
            <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
              restart_alt
            </span>
            Reset columns
          </button>
        )}
      </div>

      {/* Bulk action bar */}
      {bulk && selected.size > 0 && (
        <div className="flex flex-wrap items-center gap-base rounded-xl border border-primary/40 bg-primary/5 px-md py-sm">
          <span className="text-label-md font-semibold text-on-surface">
            {selected.size.toLocaleString()} selected
          </span>
          {!matchedAll && total > pageIds.length && (
            <button type="button" onClick={selectAllMatching} disabled={selectingAll} className="text-label-sm text-primary hover:underline disabled:opacity-60">
              {selectingAll
                ? "Selecting…"
                : selectsAll
                  ? `Select all ${total.toLocaleString()} leads matching the filter`
                  : "Select every emailable lead matching the filter"}
            </button>
          )}
          {matchedAll && (
            <span className="text-label-sm text-on-surface-variant">
              {matchedAll.truncated
                ? `First ${matchedAll.selected.toLocaleString()} of ${matchedAll.total.toLocaleString()} matching leads selected (capped)`
                : `All ${matchedAll.selected.toLocaleString()}${selectsAll ? "" : " emailable"} lead${matchedAll.selected === 1 ? "" : "s"} matching the filter selected`}
              {selectedNoEmail > 0 ? ` · ${selectedNoEmail.toLocaleString()} have no email` : ""}
            </span>
          )}
          <div className="ml-auto flex items-center gap-base">
            <button type="button" onClick={clearSelection} className="text-label-sm text-on-surface-variant hover:text-on-surface">
              Clear
            </button>
            {access.canAssign && (
              <button
                type="button"
                onClick={() => setAssignOpen(true)}
                className="inline-flex items-center gap-xs h-9 px-md rounded-lg border border-primary/50 text-primary text-label-sm font-semibold hover:bg-primary/10 transition"
              >
                <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
                  person_add
                </span>
                Assign to BDE
              </button>
            )}
            {access.canBulkStatus && (
              <button
                type="button"
                onClick={() => setStageOpen(true)}
                className="inline-flex items-center gap-xs h-9 px-md rounded-lg border border-primary/50 text-primary text-label-sm font-semibold hover:bg-primary/10 transition"
              >
                <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
                  move_down
                </span>
                Change stage
              </button>
            )}
            {access.canBulkEmail && (
              <button
                type="button"
                onClick={() => setComposeOpen(true)}
                className="inline-flex items-center gap-xs h-9 px-md rounded-lg bg-primary text-on-primary text-label-sm font-semibold hover:bg-primary-container transition"
              >
                <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
                  mail
                </span>
                Send email
              </button>
            )}
          </div>
        </div>
      )}

      {stageOpen && (
        <BulkStatusModal
          leadIds={Array.from(selected)}
          statuses={masters.statuses}
          knownEnrolled={selectedEnrolledOnPage}
          truncated={matchedAll?.truncated ?? false}
          onClose={() => setStageOpen(false)}
          onDone={() => {
            setStageOpen(false);
            clearSelection();
            router.refresh();
          }}
        />
      )}

      {assignOpen && (
        <BulkAssignModal
          leadIds={Array.from(selected)}
          bdes={masters.bdes}
          knownOwned={selectedOwnedOnPage}
          truncated={matchedAll?.truncated ?? false}
          onClose={() => setAssignOpen(false)}
          onDone={() => {
            setAssignOpen(false);
            clearSelection();
            router.refresh();
          }}
        />
      )}

      {composeOpen && (
        <BulkEmailModal
          leadIds={Array.from(selected)}
          noEmail={selectedNoEmail}
          noEmailExact={!!matchedAll}
          truncated={matchedAll?.truncated ?? false}
          emailConfigured={access.emailConfigured}
          templates={templates}
          onClose={() => setComposeOpen(false)}
          onDone={() => {
            setComposeOpen(false);
            clearSelection();
            router.refresh();
          }}
        />
      )}

      {/* Table */}
      <div className="relative bg-surface-container-lowest border border-outline-variant rounded-xl shadow-sm overflow-hidden before:content-[''] before:absolute before:inset-x-0 before:top-0 before:h-1 before:z-20 before:bg-gradient-to-r before:from-indigo-400 before:via-primary before:to-emerald-400">
        <div className="overflow-auto scrollbar-thin max-h-[calc(100vh-240px)]">
          <table className="w-full text-body-md">
            <thead className="bg-surface-container-low text-on-surface-variant sticky top-0 z-10 shadow-[0_1px_0_0_var(--lp-outline-variant)]">
              <tr>
                {bulk && (
                  <Th className="w-10">
                    <Checkbox
                      checked={allPageSelected}
                      indeterminate={somePageSelected && !allPageSelected}
                      disabled={pageIds.length === 0}
                      onChange={togglePage}
                      title="Select all on this page"
                    />
                  </Th>
                )}
                {orderedColumns.map((col) => (
                  <th
                    key={col.id}
                    draggable
                    onDragStart={() => setDragCol(col.id)}
                    onDragEnd={() => setDragCol(null)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={() => dropCol(col.id)}
                    title="Drag to reorder"
                    className={
                      "px-md py-sm text-label-sm uppercase tracking-wider text-left whitespace-nowrap cursor-move select-none hover:bg-surface-container transition " +
                      (dragCol === col.id ? "opacity-40" : "")
                    }
                  >
                    <span className="inline-flex items-center gap-xs">
                      <span className="material-symbols-outlined opacity-40" style={{ fontSize: 14 }}>
                        drag_indicator
                      </span>
                      {col.label}
                    </span>
                  </th>
                ))}
                <Th className="text-right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {leads.length === 0 ? (
                <tr>
                  <td colSpan={(bulk ? 1 : 0) + orderedColumns.length + 1} className="px-md py-lg text-center text-on-surface-variant">
                    No leads match this filter.
                  </td>
                </tr>
              ) : (
                leads.map((lead) => {
                  const canEdit = access.isAdmin || (access.isBde && lead.assignedTo?.id === access.userId);
                  // A DESMA LEARN learner: no link for a channel they did not agree to.
                  const rule = contactRules[lead.id] ?? null;
                  return (
                    <tr key={lead.id} className={"border-t border-outline-variant/60 hover:bg-surface-container-low" + (bulk && selected.has(lead.id) ? " bg-primary/5" : "")}>
                      {bulk && (
                        <Td>
                          <Checkbox
                            checked={selected.has(lead.id)}
                            onChange={() => toggleOne(lead.id)}
                            title="Select"
                          />
                        </Td>
                      )}
                      {orderedColumns.map((col) => (
                        <Td key={col.id} className={col.className}>
                          {col.render(lead, canEdit)}
                        </Td>
                      ))}
                      <Td>
                        <div className="flex items-center justify-end gap-xs">
                          {rule && !mayUse(rule, "email") ? (
                            <NotAgreed channel="email" allowed={rule.allowed} compact />
                          ) : (
                            <CommLink
                              href={lead.email ? `mailto:${lead.email}` : undefined}
                              icon="mail"
                              title="Email"
                              onClick={canEdit && lead.email ? () => logQuickComm(lead.id, "email") : undefined}
                            />
                          )}
                          {rule && !mayUse(rule, "whatsapp") ? (
                            <NotAgreed channel="whatsapp" allowed={rule.allowed} compact />
                          ) : (
                            <CommLink
                              href={lead.phoneE164 ? waLink(lead.phoneE164) : undefined}
                              icon="chat"
                              title="WhatsApp"
                              external
                              onClick={canEdit && lead.phoneE164 ? () => logQuickComm(lead.id, "whatsapp") : undefined}
                            />
                          )}
                          {rule && !mayUse(rule, "call") ? (
                            <NotAgreed channel="call" allowed={rule.allowed} compact />
                          ) : (
                            <>
                              <CommLink href={lead.phone ? `tel:${lead.phone}` : undefined} icon="call" title="Call" />
                              {callRuleApplies(rule) && lead.phone && <CallRuleHint />}
                            </>
                          )}
                          <Link
                            href={`/crm/leads/${lead.id}`}
                            className="inline-flex p-xs text-on-surface-variant hover:text-accent transition"
                            title="Open"
                          >
                            <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
                              open_in_new
                            </span>
                          </Link>
                        </div>
                      </Td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Pagination */}
      <div className="flex items-center justify-between text-label-sm text-on-surface-variant">
        <span>
          {total === 0 ? "No leads" : `Showing ${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, total)} of ${total}`}
        </span>
        <div className="flex items-center gap-base">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => update({ page: String(page - 1) }, true)}
            className="h-8 px-md rounded-lg border border-outline-variant disabled:opacity-40 hover:bg-surface-container-low transition"
          >
            Prev
          </button>
          <span>
            Page {page} of {totalPages}
          </span>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => update({ page: String(page + 1) }, true)}
            className="h-8 px-md rounded-lg border border-outline-variant disabled:opacity-40 hover:bg-surface-container-low transition"
          >
            Next
          </button>
        </div>
      </div>
    </div>
  );
}

function CommLink({
  href,
  icon,
  title,
  external,
  onClick,
}: {
  href?: string;
  icon: string;
  title: string;
  external?: boolean;
  onClick?: () => void;
}) {
  if (!href) {
    return (
      <span className="inline-flex p-xs text-on-surface-variant/30" title={`${title} (no contact)`}>
        <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
          {icon}
        </span>
      </span>
    );
  }
  // Each channel keeps its familiar hue on hover (mail = blue, WhatsApp =
  // green, call = indigo) so the action column reads at a glance.
  const hoverColor =
    icon === "chat"
      ? "hover:text-emerald-600"
      : icon === "mail"
        ? "hover:text-blue-600"
        : "hover:text-indigo-600";
  return (
    <a
      href={href}
      title={title}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      onClick={onClick}
      className={"inline-flex p-xs text-on-surface-variant transition " + hoverColor}
    >
      <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
        {icon}
      </span>
    </a>
  );
}

function AssignSelect({ lead, bdes }: { lead: LeadRow; bdes: BdeOpt[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function onChange(value: string) {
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
    <select
      disabled={busy}
      value={lead.assignedTo?.id ?? ""}
      onChange={(e) => onChange(e.target.value)}
      className="h-8 px-sm rounded-lg border border-outline-variant bg-surface-container-lowest text-label-sm focus:border-primary outline-none disabled:opacity-50"
    >
      <option value="">Unassigned</option>
      {bdes.map((b) => (
        <option key={b.userId} value={b.userId}>
          {b.displayName}
        </option>
      ))}
    </select>
  );
}

// ── Bulk email ──────────────────────────────────────────────────────────────
function Checkbox({
  checked,
  indeterminate,
  disabled,
  onChange,
  title,
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  onChange: () => void;
  title?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = !!indeterminate && !checked;
  }, [indeterminate, checked]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      onChange={onChange}
      title={title}
      className="h-4 w-4 rounded border-outline-variant text-primary focus:ring-2 focus:ring-primary/40 cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed align-middle"
    />
  );
}

// "Blank" is the only built-in; all real templates are DB-managed on
// /crm/templates and appended below (seeded via db:seed-crm-templates).
const BULK_TEMPLATES: { id: string; label: string; subject: string; body: string }[] = [
  { id: "blank", label: "Blank", subject: "", body: "" },
];

const SAMPLE_VARS: Record<string, string> = {
  name: "Priya Menon",
  first_name: "Priya",
  service: "AHPRA Direct",
  consultant: "Your name",
  consultant_phone: "+91 79949 20775",
  campaign: "Meta — RN Australia",
  qualification: "BSN",
};

type BulkProgress = { done: number; sent: number; failed: number; skippedNoEmail: number; skippedRecent: number; skippedOptedOut: number; skippedCap: number; capReached: boolean };

const ZERO_PROGRESS: BulkProgress = { done: 0, sent: 0, failed: 0, skippedNoEmail: 0, skippedRecent: 0, skippedOptedOut: 0, skippedCap: 0, capReached: false };

function BulkEmailModal({
  leadIds,
  noEmail,
  noEmailExact,
  truncated,
  emailConfigured,
  templates,
  onClose,
  onDone,
}: {
  leadIds: string[];
  /**
   * Selected leads with no email address — the server skips these. Exact when
   * `noEmailExact` (it counted the whole filter match), otherwise a floor from
   * the rows on screen, since the selection can span pages.
   */
  noEmail: number;
  noEmailExact: boolean;
  truncated: boolean;
  emailConfigured: boolean;
  templates: MessageTemplateDTO[];
  onClose: () => void;
  onDone: () => void;
}) {
  const [mounted, setMounted] = useState(false);
  // Built-in defaults first, then the team's saved email templates.
  const options = [
    ...BULK_TEMPLATES,
    ...templates
      .filter((t) => t.channel === "email")
      .map((t) => ({ id: t.id, label: t.name, subject: t.subject ?? "", body: t.body })),
  ];
  const [tpl, setTpl] = useState("blank");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [showPreview, setShowPreview] = useState(false);
  const [status, setStatus] = useState<"idle" | "sending" | "done" | "error">("idle");
  const [progress, setProgress] = useState<BulkProgress>(ZERO_PROGRESS);
  const [cursor, setCursor] = useState(0); // next leadIds index to attempt (enables Retry remaining)
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setMounted(true), []);
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  function applyTemplate(id: string) {
    setTpl(id);
    const t = options.find((x) => x.id === id);
    if (t) {
      setSubject(t.subject);
      setBody(t.body);
    }
  }

  // Send leadIds[startIdx..] in chunks, accumulating onto `base`. On any chunk
  // failure it stops at that index (so "Retry remaining" can resume) and never
  // shows a false success.
  async function runFrom(startIdx: number, base: BulkProgress) {
    setError(null);
    setStatus("sending");
    const agg: BulkProgress = { ...base };
    const CHUNK = 50; // must stay ≤ MAX_PER_REQUEST on the server
    let i = startIdx;
    for (; i < leadIds.length; i += CHUNK) {
      const chunk = leadIds.slice(i, i + CHUNK);
      let res: Response | null = null;
      try {
        res = await fetch("/api/crm/leads/bulk-email", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ leadIds: chunk, subject, body }),
        });
      } catch {
        res = null; // network error
      }
      if (!res || !res.ok) {
        const d = res ? ((await res.json().catch(() => ({}))) as { message?: string; error?: string }) : {};
        setError(
          (d.message || d.error || "Sending was interrupted.") +
            ` Some emails in this batch may already have been sent. Retrying skips anyone emailed in the last ${BULK_EMAIL_COOLDOWN_DAYS} days, so they won't get it twice.`,
        );
        setProgress({ ...agg });
        setCursor(i); // resume here
        setStatus("error");
        return;
      }
      const d = (await res.json()) as { sent: number; failed: number; skippedNoEmail: number; skippedRecent: number; skippedOptedOut?: number; skippedCap: number; capReached: boolean; rateLimited: boolean; remaining: number };
      agg.done += chunk.length;
      agg.sent += d.sent;
      agg.failed += d.failed;
      agg.skippedNoEmail += d.skippedNoEmail;
      agg.skippedRecent += d.skippedRecent;
      agg.skippedOptedOut += d.skippedOptedOut ?? 0;
      agg.skippedCap += d.skippedCap;
      agg.capReached = agg.capReached || d.capReached;
      setProgress({ ...agg });
      // remaining<=0 → daily cap or a throttle was hit; stop sending further chunks.
      if (d.remaining <= 0) {
        agg.capReached = agg.capReached || agg.done < leadIds.length;
        setProgress({ ...agg });
        break;
      }
    }
    setCursor(leadIds.length);
    setStatus("done");
  }

  function start() {
    if (!subject.trim() || !body.trim()) {
      setError("Both a subject and a message are required.");
      return;
    }
    setProgress(ZERO_PROGRESS);
    void runFrom(0, ZERO_PROGRESS);
  }

  if (!mounted) return null;
  const total = leadIds.length;
  const pct = total === 0 ? 0 : Math.round((progress.done / total) * 100);
  const terminal = status === "done" || status === "error";

  return createPortal(
    <div className="fixed inset-0 z-[1000] grid place-items-center bg-black/50 p-md" onClick={() => (status === "idle" ? onClose() : terminal ? onDone() : undefined)}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg max-h-[90vh] overflow-y-auto bg-surface-container-lowest border border-outline-variant rounded-xl shadow-lg p-lg space-y-md"
      >
        <div className="flex items-center justify-between">
          <h3 className="text-h3 text-on-surface">Send email to {total.toLocaleString()} lead{total === 1 ? "" : "s"}</h3>
          <span className="material-symbols-outlined text-on-surface-variant" style={{ fontSize: 24 }}>
            mail
          </span>
        </div>

        {!emailConfigured && (
          <div className="rounded-lg bg-amber-50 text-amber-800 border border-amber-200 px-md py-sm text-label-sm">
            No email sender is configured. Ask an admin to set it up in <span className="font-semibold">CRM → Settings → Integrations → Email sender</span> before sending.
          </div>
        )}

        {status === "idle" && (
          <>
            <p className="text-label-sm text-on-surface-variant">
              Each lead receives its own individual email (no shared To/CC). A copy lands in the team mailbox&apos;s Sent
              folder and on each lead&apos;s timeline. Anyone already emailed in the last {BULK_EMAIL_COOLDOWN_DAYS} days is
              skipped automatically.
            </p>
            {noEmail > 0 && (
              <p className="text-label-sm text-on-surface-variant">
                {noEmailExact ? "" : "At least "}
                <span className="font-semibold">{noEmail.toLocaleString()}</span> of these {noEmail === 1 ? "has" : "have"} no
                email address and will be skipped.
              </p>
            )}
            {truncated && (
              <div className="rounded-lg bg-amber-50 text-amber-800 border border-amber-200 px-md py-sm text-label-sm">
                More than 5,000 leads match this filter; only the first 5,000 are selected. Narrow the filter to reach the rest.
              </div>
            )}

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
              <input className={inputCls} value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Subject line…" />
            </Field>

            <Field label="Message">
              <textarea
                className="w-full px-md py-sm rounded-lg border border-outline-variant bg-surface-container-lowest outline-none focus:border-primary text-body-md resize-y"
                rows={8}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="Write your message…"
              />
            </Field>

            <div className="text-label-sm text-on-surface-variant">
              Merge fields:{" "}
              {BULK_EMAIL_MERGE_FIELDS.map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setBody((b) => `${b}{${f}}`)}
                  className="inline-block mr-xs mb-xs px-xs py-[1px] rounded bg-surface-container-high font-mono text-[11px] hover:bg-surface-container-highest"
                  title={`Insert {${f}}`}
                >
                  {`{${f}}`}
                </button>
              ))}
            </div>

            <button type="button" onClick={() => setShowPreview((v) => !v)} className="text-label-sm text-primary hover:underline">
              {showPreview ? "Hide" : "Show"} preview (sample data)
            </button>
            {showPreview && (
              <div className="rounded-lg border border-outline-variant bg-surface-container-low p-md space-y-xs">
                <div className="text-label-sm font-semibold text-on-surface">{fillTemplate(subject, SAMPLE_VARS) || "(no subject)"}</div>
                <div className="text-body-md text-on-surface whitespace-pre-wrap">{fillTemplate(body, SAMPLE_VARS) || "(empty)"}</div>
              </div>
            )}

            {error && <div className="rounded-lg bg-error-container text-on-error-container px-md py-sm text-label-sm">{error}</div>}

            <div className="flex justify-end gap-base pt-xs">
              <button type="button" className={secondaryBtn} onClick={onClose}>
                Cancel
              </button>
              <button type="button" className={primaryBtn} disabled={!emailConfigured || !subject.trim() || !body.trim()} onClick={start}>
                Send to {total.toLocaleString()}
              </button>
            </div>
          </>
        )}

        {status === "sending" && (
          <div className="space-y-sm py-md">
            <p className="text-body-md text-on-surface">
              Sending… {progress.done.toLocaleString()} / {total.toLocaleString()}
            </p>
            <div className="h-2 w-full rounded-full bg-surface-container-high overflow-hidden">
              <div className="h-full bg-primary transition-all" style={{ width: `${pct}%` }} />
            </div>
            <p className="text-label-sm text-on-surface-variant">
              {progress.sent.toLocaleString()} sent{progress.failed ? `, ${progress.failed} failed` : ""}. Please keep this window open.
            </p>
          </div>
        )}

        {status === "done" && (
          <div className="space-y-md py-sm">
            <div className="flex items-center gap-sm">
              <span className="material-symbols-outlined text-green-600" style={{ fontSize: 28 }}>
                check_circle
              </span>
              <div>
                <p className="text-body-md font-semibold text-on-surface">{progress.sent.toLocaleString()} email{progress.sent === 1 ? "" : "s"} sent</p>
                <p className="text-label-sm text-on-surface-variant">
                  {progress.failed > 0 && `${progress.failed} failed · `}
                  {progress.skippedNoEmail > 0 && `${progress.skippedNoEmail} had no email · `}
                  {progress.skippedRecent > 0 && `${progress.skippedRecent} skipped (emailed in the last ${BULK_EMAIL_COOLDOWN_DAYS} days) · `}
                  {progress.skippedOptedOut > 0 && `${progress.skippedOptedOut} skipped (DESMA LEARN: no consent to email, or to marketing) · `}
                  {progress.skippedCap > 0 && `${progress.skippedCap} skipped (daily limit) · `}
                  logged on each lead&apos;s timeline.
                </p>
              </div>
            </div>
            {progress.capReached && (
              <div className="rounded-lg bg-amber-50 text-amber-800 border border-amber-200 px-md py-sm text-label-sm">
                The daily send limit (or a Gmail throttle) was reached, so some leads weren&apos;t emailed. Send to the same
                selection later: anyone already emailed is skipped.
              </div>
            )}
            <div className="flex justify-end">
              <button type="button" className={primaryBtn} onClick={onDone}>
                Done
              </button>
            </div>
          </div>
        )}

        {status === "error" && (
          <div className="space-y-md py-sm">
            <div className="flex items-start gap-sm">
              <span className="material-symbols-outlined text-error" style={{ fontSize: 28 }}>
                error
              </span>
              <div>
                <p className="text-body-md font-semibold text-on-surface">Sending stopped</p>
                <p className="text-label-sm text-on-surface-variant">
                  {progress.sent.toLocaleString()} of {total.toLocaleString()} sent so far
                  {progress.failed > 0 ? ` · ${progress.failed} failed` : ""}. {total - cursor} not yet attempted.
                </p>
              </div>
            </div>
            {error && <div className="rounded-lg bg-error-container text-on-error-container px-md py-sm text-label-sm">{error}</div>}
            <div className="flex justify-end gap-base">
              <button type="button" className={secondaryBtn} onClick={onDone}>
                Close
              </button>
              <button type="button" className={primaryBtn} onClick={() => void runFrom(cursor, progress)}>
                Retry remaining ({(total - cursor).toLocaleString()})
              </button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

// ── Bulk stage change ───────────────────────────────────────────────────────
// Moves the whole selection to one pipeline stage in chunks, mirroring the
// bulk-email modal's shape (idle → sending → done/error, resumable). The server
// enforces the rules; this only explains them up front and reports the outcome.

// A literal for the same reason crm-leads.ts keeps one: crm-reinquiry (which
// owns REMARKETING_STATUS_CODE) pulls in the mailer, which can't be bundled for
// the client. Must stay in sync with crm-reinquiry.REMARKETING_STATUS_CODE.
const REMARKETING_CODE = "re_marketing";

type StageProgress = {
  done: number;
  moved: number;
  skippedEnrolled: number;
  skippedUnchanged: number;
  skippedMissing: number;
  /** Leads whose consultant was released by the move (Centralised pool only). */
  unassigned: number;
};

const ZERO_STAGE: StageProgress = { done: 0, moved: 0, skippedEnrolled: 0, skippedUnchanged: 0, skippedMissing: 0, unassigned: 0 };

function BulkStatusModal({
  leadIds,
  statuses,
  knownEnrolled,
  truncated,
  onClose,
  onDone,
}: {
  leadIds: string[];
  statuses: StatusOpt[];
  /** Enrolled leads among the selection that are visible on this page — a floor, not a total. */
  knownEnrolled: number;
  /** The "select all matching" set hit the 5,000-id cap, so leads are left behind. */
  truncated: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const [mounted, setMounted] = useState(false);
  // Action-only stages (Set deal / Enroll / the importer's Duplicate flag) are
  // never reachable from a picker — the server rejects them too.
  const options = useMemo(() => statuses.filter((s) => !isActionOnlyStatus(s.code)), [statuses]);
  const [statusId, setStatusId] = useState("");
  const [status, setStatus] = useState<"idle" | "saving" | "done" | "error">("idle");
  const [progress, setProgress] = useState<StageProgress>(ZERO_STAGE);
  const [cursor, setCursor] = useState(0); // next leadIds index to attempt (enables Retry remaining)
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setMounted(true), []);
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  const target = options.find((s) => s.id === statusId) ?? null;

  // Move leadIds[startIdx..] in chunks, accumulating onto `base`. On any chunk
  // failure it stops at that index so "Retry remaining" can resume from there
  // without re-moving the leads that already landed.
  async function runFrom(startIdx: number, base: StageProgress) {
    setError(null);
    setStatus("saving");
    const agg: StageProgress = { ...base };
    const CHUNK = 200; // must stay ≤ MAX_PER_REQUEST on the server
    let i = startIdx;
    for (; i < leadIds.length; i += CHUNK) {
      const chunk = leadIds.slice(i, i + CHUNK);
      let res: Response | null = null;
      try {
        res = await fetch("/api/crm/leads/bulk-status", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ leadIds: chunk, statusId }),
        });
      } catch {
        res = null; // network error
      }
      if (!res || !res.ok) {
        const d = res ? ((await res.json().catch(() => ({}))) as { message?: string; error?: string }) : {};
        setError(d.message || d.error || "The stage change was interrupted. The leads already moved are unchanged by retrying.");
        setProgress({ ...agg });
        setCursor(i); // resume here
        setStatus("error");
        return;
      }
      const d = (await res.json()) as {
        moved: number;
        skippedEnrolled: number;
        skippedUnchanged: number;
        skippedMissing: number;
        unassigned?: number;
      };
      agg.done += chunk.length;
      agg.moved += d.moved;
      agg.skippedEnrolled += d.skippedEnrolled;
      agg.skippedUnchanged += d.skippedUnchanged;
      agg.skippedMissing += d.skippedMissing;
      agg.unassigned += d.unassigned ?? 0;
      setProgress({ ...agg });
    }
    setCursor(leadIds.length);
    setStatus("done");
  }

  function start() {
    if (!statusId) {
      setError("Pick the stage to move these leads to.");
      return;
    }
    setProgress(ZERO_STAGE);
    void runFrom(0, ZERO_STAGE);
  }

  if (!mounted) return null;
  const total = leadIds.length;
  const pct = total === 0 ? 0 : Math.round((progress.done / total) * 100);
  const terminal = status === "done" || status === "error";

  return createPortal(
    <div className="fixed inset-0 z-[1000] grid place-items-center bg-black/50 p-md" onClick={() => (status === "idle" ? onClose() : terminal ? onDone() : undefined)}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md max-h-[90vh] overflow-y-auto bg-surface-container-lowest border border-outline-variant rounded-xl shadow-lg p-lg space-y-md"
      >
        <div className="flex items-center justify-between">
          <h3 className="text-h3 text-on-surface">
            Change stage for {total.toLocaleString()} lead{total === 1 ? "" : "s"}
          </h3>
          <span className="material-symbols-outlined text-on-surface-variant" style={{ fontSize: 24 }}>
            move_down
          </span>
        </div>

        {status === "idle" && (
          <>
            <Field label="Move to stage">
              <select className={inputCls} value={statusId} onChange={(e) => setStatusId(e.target.value)}>
                <option value="">Select a stage…</option>
                {options.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
            </Field>

            {target && (
              <div className="flex items-center gap-xs text-label-sm text-on-surface-variant">
                Each lead lands on <StatusPill status={target} /> and gets a timeline entry.
              </div>
            )}

            <p className="text-label-sm text-on-surface-variant">
              Leads already on that stage are left alone. <span className="font-semibold">Enrolled</span> leads are never
              moved — their candidate, finance and Operations records own that stage
              {knownEnrolled > 0 ? `, and at least ${knownEnrolled.toLocaleString()} of this selection ${knownEnrolled === 1 ? "is" : "are"} Enrolled` : ""}.
            </p>

            {truncated && (
              <div className="rounded-lg bg-amber-50 text-amber-800 border border-amber-200 px-md py-sm text-label-sm">
                More than 5,000 leads match this filter; only the first 5,000 are selected. Narrow the filter and repeat to
                reach the rest.
              </div>
            )}

            {target?.code === REMARKETING_CODE && (
              <div className="rounded-lg bg-amber-50 text-amber-800 border border-amber-200 px-md py-sm text-label-sm">
                Re-marketing starts a WhatsApp nurturing drip for every lead moved here. Only sweep leads you want
                contacted on that schedule.
              </div>
            )}

            {target && isCentralisedStatus(target) && (
              <div className="rounded-lg bg-amber-50 text-amber-800 border border-amber-200 px-md py-sm text-label-sm">
                {target.label} is the central pool, so every lead moved here is <span className="font-semibold">released
                from its consultant</span> — their open tasks and WhatsApp threads come off them too. Re-assign a lead to
                bring it back out.
              </div>
            )}

            {error && <div className="rounded-lg bg-error-container text-on-error-container px-md py-sm text-label-sm">{error}</div>}

            <div className="flex justify-end gap-base pt-xs">
              <button type="button" className={secondaryBtn} onClick={onClose}>
                Cancel
              </button>
              <button type="button" className={primaryBtn} disabled={!statusId} onClick={start}>
                Move {total.toLocaleString()} lead{total === 1 ? "" : "s"}
              </button>
            </div>
          </>
        )}

        {status === "saving" && (
          <div className="space-y-sm py-md">
            <p className="text-body-md text-on-surface">
              Moving… {progress.done.toLocaleString()} / {total.toLocaleString()}
            </p>
            <div className="h-2 w-full rounded-full bg-surface-container-high overflow-hidden">
              <div className="h-full bg-primary transition-all" style={{ width: `${pct}%` }} />
            </div>
            <p className="text-label-sm text-on-surface-variant">Please keep this window open.</p>
          </div>
        )}

        {status === "done" && (
          <div className="space-y-md py-sm">
            <div className="flex items-center gap-sm">
              <span className="material-symbols-outlined text-green-600" style={{ fontSize: 28 }}>
                check_circle
              </span>
              <div>
                <p className="text-body-md font-semibold text-on-surface">
                  {progress.moved.toLocaleString()} lead{progress.moved === 1 ? "" : "s"} moved to {target?.label}
                </p>
                <p className="text-label-sm text-on-surface-variant">
                  {progress.skippedUnchanged > 0 && `${progress.skippedUnchanged.toLocaleString()} already there · `}
                  {progress.skippedEnrolled > 0 && `${progress.skippedEnrolled.toLocaleString()} Enrolled (not moved) · `}
                  {progress.skippedMissing > 0 && `${progress.skippedMissing.toLocaleString()} no longer exist · `}
                  {progress.unassigned > 0 && `${progress.unassigned.toLocaleString()} released from their consultant · `}
                  logged on each lead&apos;s timeline.
                </p>
              </div>
            </div>
            <div className="flex justify-end">
              <button type="button" className={primaryBtn} onClick={onDone}>
                Done
              </button>
            </div>
          </div>
        )}

        {status === "error" && (
          <div className="space-y-md py-sm">
            <div className="flex items-start gap-sm">
              <span className="material-symbols-outlined text-error" style={{ fontSize: 28 }}>
                error
              </span>
              <div>
                <p className="text-body-md font-semibold text-on-surface">Stage change stopped</p>
                <p className="text-label-sm text-on-surface-variant">
                  {progress.moved.toLocaleString()} of {total.toLocaleString()} moved so far. {(total - cursor).toLocaleString()} not yet
                  attempted.
                </p>
              </div>
            </div>
            {error && <div className="rounded-lg bg-error-container text-on-error-container px-md py-sm text-label-sm">{error}</div>}
            <div className="flex justify-end gap-base">
              <button type="button" className={secondaryBtn} onClick={onDone}>
                Close
              </button>
              <button type="button" className={primaryBtn} onClick={() => void runFrom(cursor, progress)}>
                Retry remaining ({(total - cursor).toLocaleString()})
              </button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

// ── Bulk assign ─────────────────────────────────────────────────────────────
type AssignProgress = {
  done: number;
  assigned: number;
  reassigned: number;
  skippedUnchanged: number;
  skippedRevival: number;
  skippedMissing: number;
};

const ZERO_ASSIGN: AssignProgress = { done: 0, assigned: 0, reassigned: 0, skippedUnchanged: 0, skippedRevival: 0, skippedMissing: 0 };

function BulkAssignModal({
  leadIds,
  bdes,
  knownOwned,
  truncated,
  onClose,
  onDone,
}: {
  leadIds: string[];
  bdes: BdeOpt[];
  /** Selected leads on this page that already have a consultant — a floor, not a total. */
  knownOwned: number;
  /** The "select all matching" set hit the 5,000-id cap, so leads are left behind. */
  truncated: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const [mounted, setMounted] = useState(false);
  const [bdeId, setBdeId] = useState("");
  const [status, setStatus] = useState<"idle" | "saving" | "done" | "error">("idle");
  const [progress, setProgress] = useState<AssignProgress>(ZERO_ASSIGN);
  const [cursor, setCursor] = useState(0); // next leadIds index to attempt (enables Retry remaining)
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setMounted(true), []);
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  const target = bdes.find((b) => b.userId === bdeId) ?? null;

  // Assign leadIds[startIdx..] in chunks, accumulating onto `base`. On any chunk
  // failure it stops at that index so "Retry remaining" can resume from there;
  // leads that already landed come back as "already with them", never twice.
  async function runFrom(startIdx: number, base: AssignProgress) {
    setError(null);
    setStatus("saving");
    const agg: AssignProgress = { ...base };
    const CHUNK = 50; // must stay ≤ MAX_PER_REQUEST on the server
    let i = startIdx;
    for (; i < leadIds.length; i += CHUNK) {
      const chunk = leadIds.slice(i, i + CHUNK);
      let res: Response | null = null;
      try {
        res = await fetch("/api/crm/leads/bulk-assign", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ leadIds: chunk, assignedToId: bdeId }),
        });
      } catch {
        res = null; // network error
      }
      if (!res || !res.ok) {
        const d = res ? ((await res.json().catch(() => ({}))) as { message?: string; error?: string }) : {};
        setError(d.message || d.error || "The assignment was interrupted. Retrying won't touch the leads already assigned.");
        setProgress({ ...agg });
        setCursor(i); // resume here
        setStatus("error");
        return;
      }
      const d = (await res.json()) as Omit<AssignProgress, "done">;
      agg.done += chunk.length;
      agg.assigned += d.assigned;
      agg.reassigned += d.reassigned;
      agg.skippedUnchanged += d.skippedUnchanged;
      agg.skippedRevival += d.skippedRevival;
      agg.skippedMissing += d.skippedMissing;
      setProgress({ ...agg });
    }
    setCursor(leadIds.length);
    setStatus("done");
  }

  function start() {
    if (!bdeId) {
      setError("Pick the BDE to assign these leads to.");
      return;
    }
    setProgress(ZERO_ASSIGN);
    void runFrom(0, ZERO_ASSIGN);
  }

  if (!mounted) return null;
  const total = leadIds.length;
  const pct = total === 0 ? 0 : Math.round((progress.done / total) * 100);
  const terminal = status === "done" || status === "error";
  const landed = progress.assigned + progress.reassigned;

  return createPortal(
    <div className="fixed inset-0 z-[1000] grid place-items-center bg-black/50 p-md" onClick={() => (status === "idle" ? onClose() : terminal ? onDone() : undefined)}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md max-h-[90vh] overflow-y-auto bg-surface-container-lowest border border-outline-variant rounded-xl shadow-lg p-lg space-y-md"
      >
        <div className="flex items-center justify-between">
          <h3 className="text-h3 text-on-surface">
            Assign {total.toLocaleString()} lead{total === 1 ? "" : "s"}
          </h3>
          <span className="material-symbols-outlined text-on-surface-variant" style={{ fontSize: 24 }}>
            person_add
          </span>
        </div>

        {status === "idle" && (
          <>
            <Field label="Assign to">
              <select className={inputCls} value={bdeId} onChange={(e) => setBdeId(e.target.value)}>
                <option value="">Select a BDE…</option>
                {bdes.map((b) => (
                  <option key={b.userId} value={b.userId}>
                    {b.displayName}
                  </option>
                ))}
              </select>
            </Field>

            <p className="text-label-sm text-on-surface-variant">
              Same as assigning each lead from its row: open tasks and WhatsApp threads move to {target ? target.displayName : "the BDE"},
              they get a notification per lead, and L2 consultants&apos; candidates get the WhatsApp intro. Leads already with them
              are left alone.
              {knownOwned > 0
                ? ` At least ${knownOwned.toLocaleString()} of this selection already ${knownOwned === 1 ? "has" : "have"} a consultant and will be reassigned.`
                : ""}
            </p>

            {truncated && (
              <div className="rounded-lg bg-amber-50 text-amber-800 border border-amber-200 px-md py-sm text-label-sm">
                More than 5,000 leads match this filter; only the first 5,000 are selected. Narrow the filter and repeat to
                reach the rest.
              </div>
            )}

            {error && <div className="rounded-lg bg-error-container text-on-error-container px-md py-sm text-label-sm">{error}</div>}

            <div className="flex justify-end gap-base pt-xs">
              <button type="button" className={secondaryBtn} onClick={onClose}>
                Cancel
              </button>
              <button type="button" className={primaryBtn} disabled={!bdeId} onClick={start}>
                Assign {total.toLocaleString()} lead{total === 1 ? "" : "s"}
              </button>
            </div>
          </>
        )}

        {status === "saving" && (
          <div className="space-y-sm py-md">
            <p className="text-body-md text-on-surface">
              Assigning… {progress.done.toLocaleString()} / {total.toLocaleString()}
            </p>
            <div className="h-2 w-full rounded-full bg-surface-container-high overflow-hidden">
              <div className="h-full bg-primary transition-all" style={{ width: `${pct}%` }} />
            </div>
            <p className="text-label-sm text-on-surface-variant">Please keep this window open.</p>
          </div>
        )}

        {status === "done" && (
          <div className="space-y-md py-sm">
            <div className="flex items-center gap-sm">
              <span className="material-symbols-outlined text-green-600" style={{ fontSize: 28 }}>
                check_circle
              </span>
              <div>
                <p className="text-body-md font-semibold text-on-surface">
                  {landed.toLocaleString()} lead{landed === 1 ? "" : "s"} assigned to {target?.displayName}
                </p>
                <p className="text-label-sm text-on-surface-variant">
                  {progress.reassigned > 0 && `${progress.reassigned.toLocaleString()} taken from another consultant · `}
                  {progress.skippedUnchanged > 0 && `${progress.skippedUnchanged.toLocaleString()} already with them · `}
                  {progress.skippedRevival > 0 &&
                    `${progress.skippedRevival.toLocaleString()} back from the central pool, whose last owner was ${target?.displayName} (not assigned — pick someone else) · `}
                  {progress.skippedMissing > 0 && `${progress.skippedMissing.toLocaleString()} no longer exist · `}
                  logged on each lead&apos;s timeline.
                </p>
              </div>
            </div>
            <div className="flex justify-end">
              <button type="button" className={primaryBtn} onClick={onDone}>
                Done
              </button>
            </div>
          </div>
        )}

        {status === "error" && (
          <div className="space-y-md py-sm">
            <div className="flex items-start gap-sm">
              <span className="material-symbols-outlined text-error" style={{ fontSize: 28 }}>
                error
              </span>
              <div>
                <p className="text-body-md font-semibold text-on-surface">Assignment stopped</p>
                <p className="text-label-sm text-on-surface-variant">
                  {landed.toLocaleString()} of {total.toLocaleString()} assigned so far. {(total - cursor).toLocaleString()} not yet
                  attempted.
                </p>
              </div>
            </div>
            {error && <div className="rounded-lg bg-error-container text-on-error-container px-md py-sm text-label-sm">{error}</div>}
            <div className="flex justify-end gap-base">
              <button type="button" className={secondaryBtn} onClick={onDone}>
                Close
              </button>
              <button type="button" className={primaryBtn} onClick={() => void runFrom(cursor, progress)}>
                Retry remaining ({(total - cursor).toLocaleString()})
              </button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
