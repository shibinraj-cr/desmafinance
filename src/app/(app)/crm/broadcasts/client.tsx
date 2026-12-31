"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { MultiSelect } from "@/components/MultiSelect";
import { listParam } from "@/lib/filter-params";
import { istDay } from "@/lib/wa/broadcast-report";
import type { HoldoutComparison } from "@/lib/wa/broadcast-holdout";

type TemplateOpt = {
  name: string;
  language: string;
  category: string | null;
  status: string;
  /** 'TEXT' | 'IMAGE' | 'VIDEO' | 'DOCUMENT' | null — a media header needs a URL. */
  headerFormat?: string | null;
  body?: string | null;
  /** Header text, for a TEXT header. */
  header?: string | null;
  footer?: string | null;
  buttons?: string[];
};
type Opt = { id: string; label?: string; name?: string };

/** Mirrors HEADER_MEDIA_MIMES in lib/wa/broadcast-media.ts, which the server enforces. */
const HEADER_ACCEPT = {
  image: "image/jpeg,image/png",
  video: "video/mp4,video/3gpp",
  document: "application/pdf",
} as const;
const HEADER_FORMATS = { image: "JPG or PNG", video: "MP4", document: "PDF" } as const;
type MergeField = { token: string; label: string };

type BroadcastRow = {
  id: string;
  name: string;
  templateName: string;
  status: string;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  totalRecipients: number;
  sentCount: number;
  failedCount: number;
  skippedCount: number;
  createdAt: string;
  createdByName: string | null;
};

/** Pre-fill values for the form — empty for a new campaign, a draft's own for edit. */
type FormInitial = {
  name: string;
  templateName: string;
  status: string[];
  service: string[];
  source: string[];
  /** Consultant userIds, plus "unassigned" for leads with no consultant. */
  assignee: string[];
  /** Country names as stored on the lead ("India", "Australia"). */
  country: string[];
  variableMap: Record<string, string>;
  engagedWithinDays: string;
  headerMediaType: "image" | "video" | "document" | null;
  headerMediaUrl: string;
};

/** Human meaning for the Meta/WhatsApp error codes broadcasts hit in practice. */
const ERROR_MEANING: Record<string, string> = {
  "131026": "Undeliverable — not on WhatsApp / bad number",
  "131049": "Frequency-capped — Meta cold-marketing limit",
  "131047": "Re-engagement outside the 24h window",
  "131048": "Spam rate limit hit on this number",
  "130472": "In a Meta experiment group — not delivered",
  "131056": "Pair rate limit — too many to this recipient",
  "132000": "Template params don't match the template",
  "132001": "Template not found / not approved",
  "133010": "Number not registered on the WABA",
};
function errMeaning(code: string | null): string {
  if (!code) return "No code reported";
  return ERROR_MEANING[code] ?? `Error ${code}`;
}

const STATUS_TONE: Record<string, string> = {
  draft: "bg-surface-container text-on-surface-variant",
  scheduled: "bg-amber-500/15 text-amber-600",
  sending: "bg-primary/15 text-primary",
  sent: "bg-emerald-500/15 text-emerald-600",
  cancelled: "bg-surface-container text-on-surface-variant",
  failed: "bg-error/15 text-error",
};

export function BroadcastsClient({
  providerLabel,
  canBroadcast,
  broadcastEnabled,
  batchSize,
  templates,
  mergeFields,
  statuses,
  coldStageIds,
  services,
  sources,
  consultants,
  countries,
}: {
  providerLabel: string;
  canBroadcast: boolean;
  broadcastEnabled: boolean;
  batchSize: number;
  templates: TemplateOpt[];
  mergeFields: MergeField[];
  statuses: Opt[];
  coldStageIds: string[];
  services: Opt[];
  sources: Opt[];
  consultants: Opt[];
  countries: string[];
}) {
  const [rows, setRows] = useState<BroadcastRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<{ id: string; initial: FormInitial } | null>(null);
  const [viewing, setViewing] = useState<{ id: string; name: string } | null>(null);
  const [resending, setResending] = useState<{ id: string; name: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const res = await fetch("/api/crm/wa/broadcasts").catch(() => null);
    setLoading(false);
    if (!res?.ok) return;
    const d = (await res.json()) as { broadcasts: BroadcastRow[] };
    setRows(d.broadcasts);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Open the edit form for a draft — fetch its full segment/variableMap first,
  // since the list row doesn't carry them.
  const openEdit = useCallback(async (id: string) => {
    const res = await fetch(`/api/crm/wa/broadcasts/${id}`).catch(() => null);
    if (!res?.ok) return;
    const d = (await res.json()) as {
      broadcast: {
        name: string;
        templateName: string;
        segment: Record<string, unknown> | null;
        variableMap: Record<string, string> | null;
        headerMediaType: string | null;
        headerMediaUrl: string | null;
      };
    };
    const seg = (d.broadcast.segment ?? {}) as Record<string, unknown>;
    const engaged = Number(seg.engagedWithinDays);
    setCreating(false);
    setViewing(null);
    setEditing({
      id,
      initial: {
        name: d.broadcast.name,
        templateName: d.broadcast.templateName,
        // listParam reads both shapes: the scalars saved before filters went
        // multi-value, and the arrays saved since.
        status: listParam(seg.status as string | string[] | undefined),
        service: listParam(seg.service as string | string[] | undefined),
        source: listParam(seg.source as string | string[] | undefined),
        assignee: listParam(seg.assignee as string | string[] | undefined),
        country: listParam(seg.country as string | string[] | undefined),
        variableMap: d.broadcast.variableMap ?? {},
        engagedWithinDays: Number.isFinite(engaged) && engaged > 0 ? String(engaged) : "",
        // Round-trip the persisted kind, not just the URL: it is the fallback
        // that lets an edit preserve the stored media when the template is
        // momentarily unresolvable (paused at Meta / a transient catalogue read).
        headerMediaType:
          d.broadcast.headerMediaType === "image" ||
          d.broadcast.headerMediaType === "video" ||
          d.broadcast.headerMediaType === "document"
            ? d.broadcast.headerMediaType
            : null,
        headerMediaUrl: d.broadcast.headerMediaUrl ?? "",
      },
    });
  }, []);

  const showForm = creating || !!editing;

  return (
    <div className="space-y-lg">
      {!canBroadcast && (
        <div className="rounded-xl border border-outline-variant bg-surface-container-low p-md text-body-md text-on-surface-variant">
          <span className="font-semibold text-on-surface">Broadcasts need the WhatsApp Cloud API.</span>{" "}
          {providerLabel} addresses each template by workflow URL rather than by name, so it cannot send a campaign to a
          segment. Existing campaigns are shown; new ones can be created once the number is on the Cloud API.
        </div>
      )}
      {canBroadcast && !broadcastEnabled && (
        <div className="rounded-xl border border-outline-variant bg-surface-container-low p-md text-body-md text-on-surface-variant">
          <span className="font-semibold text-on-surface">Sending is paused.</span> Campaigns can be built and queued,
          but nothing goes out until <code className="font-mono text-label-sm">wa_broadcast_enabled</code> is switched on
          in CRM → Settings.
        </div>
      )}

      <div className="flex items-center justify-between gap-base">
        <p className="text-label-sm text-on-surface-variant">
          Queued campaigns send automatically every 5 minutes · Send next pushes one chunk of that campaign right away
        </p>
        {canBroadcast && (
          <button
            type="button"
            onClick={() => {
              setEditing(null);
              setViewing(null);
              setCreating(true);
            }}
            className="h-9 px-lg rounded-lg bg-primary text-on-primary text-label-sm font-semibold"
          >
            New campaign
          </button>
        )}
      </div>

      {showForm && (
        <BroadcastForm
          key={editing ? `edit:${editing.id}` : "new"}
          templates={templates}
          mergeFields={mergeFields}
          statuses={statuses}
          coldStageIds={coldStageIds}
          services={services}
          sources={sources}
          consultants={consultants}
          countries={countries}
          broadcastId={editing?.id}
          initial={editing?.initial}
          onReload={load}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}

      {viewing && (
        <FailurePanel
          key={`view:${viewing.id}`}
          broadcastId={viewing.id}
          name={viewing.name}
          onClose={() => setViewing(null)}
        />
      )}

      {resending && (
        <ResendPanel
          key={`resend:${resending.id}`}
          broadcastId={resending.id}
          name={resending.name}
          onClose={() => setResending(null)}
          onReload={load}
        />
      )}

      <div className="rounded-xl border border-outline-variant bg-surface-container-lowest overflow-hidden">
        <div className="overflow-auto scrollbar-thin">
          <table className="w-full text-body-md">
            <thead className="bg-surface-container-low text-on-surface-variant">
              <tr>
                <th className="px-md py-sm text-label-sm uppercase tracking-wider text-left">Campaign</th>
                <th className="px-md py-sm text-label-sm uppercase tracking-wider text-left">Template</th>
                <th className="px-md py-sm text-label-sm uppercase tracking-wider text-left">Status</th>
                <th className="px-md py-sm text-label-sm uppercase tracking-wider text-right">Audience</th>
                <th className="px-md py-sm text-label-sm uppercase tracking-wider text-right">Sent</th>
                <th className="px-md py-sm text-label-sm uppercase tracking-wider text-right">Failed</th>
                <th className="px-md py-sm text-label-sm uppercase tracking-wider text-right">Skipped</th>
                <th className="px-md py-sm"></th>
              </tr>
            </thead>
            <tbody>
              {loading && (
                <tr>
                  <td colSpan={8} className="px-md py-lg text-center text-on-surface-variant">
                    Loading…
                  </td>
                </tr>
              )}
              {!loading && rows.length === 0 && (
                <tr>
                  <td colSpan={8} className="px-md py-lg text-center text-on-surface-variant">
                    No campaigns yet.
                  </td>
                </tr>
              )}
              {rows.map((b) => (
                <BroadcastRowView
                  key={b.id}
                  row={b}
                  batchSize={batchSize}
                  onChanged={load}
                  onEdit={() => void openEdit(b.id)}
                  onViewFailures={() => {
                    setCreating(false);
                    setEditing(null);
                    setResending(null);
                    setViewing({ id: b.id, name: b.name });
                  }}
                  onResend={() => {
                    setCreating(false);
                    setEditing(null);
                    setViewing(null);
                    setResending({ id: b.id, name: b.name });
                  }}
                />
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function BroadcastRowView({
  row,
  batchSize,
  onChanged,
  onEdit,
  onViewFailures,
  onResend,
}: {
  row: BroadcastRow;
  batchSize: number;
  onChanged: () => void;
  onEdit: () => void;
  onViewFailures: () => void;
  onResend: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function act(action: "queue" | "cancel" | "send_now") {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/crm/wa/broadcasts/${row.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action }),
    }).catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      const d = res ? ((await res.json().catch(() => null)) as { message?: string } | null) : null;
      setError(d?.message ?? "That didn’t work.");
      return;
    }
    onChanged();
  }

  async function remove() {
    if (typeof window !== "undefined" && !window.confirm(`Delete campaign “${row.name}”? This can’t be undone.`)) return;
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/crm/wa/broadcasts/${row.id}`, { method: "DELETE" }).catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      const d = res ? ((await res.json().catch(() => null)) as { message?: string } | null) : null;
      setError(d?.message ?? "That didn’t work.");
      return;
    }
    onChanged();
  }

  const remaining = row.totalRecipients - row.sentCount - row.failedCount;

  return (
    <tr className="border-t border-outline-variant">
      <td className="px-md py-sm">
        <span className="font-semibold text-on-surface">{row.name}</span>
        {row.createdByName && <span className="block text-label-sm text-on-surface-variant">{row.createdByName}</span>}
        {error && <span className="block text-label-sm text-error">{error}</span>}
      </td>
      <td className="px-md py-sm font-mono text-label-sm text-on-surface-variant">{row.templateName}</td>
      <td className="px-md py-sm">
        <span
          className={
            "px-sm h-6 inline-flex items-center rounded-full text-label-sm font-semibold " +
            (STATUS_TONE[row.status] ?? STATUS_TONE.draft)
          }
        >
          {row.status}
        </span>
      </td>
      <td className="px-md py-sm text-right tabular-nums">
        {row.totalRecipients}
        {row.status === "draft" && <span className="text-on-surface-variant"> est.</span>}
      </td>
      <td className="px-md py-sm text-right tabular-nums text-emerald-600">{row.sentCount}</td>
      <td className="px-md py-sm text-right tabular-nums text-error">{row.failedCount || ""}</td>
      <td className="px-md py-sm text-right tabular-nums text-on-surface-variant">{row.skippedCount || ""}</td>
      <td className="px-md py-sm text-right whitespace-nowrap">
        {row.sentCount + row.failedCount + row.skippedCount > 0 && (
          <ActionBtn busy={busy} onClick={onViewFailures}>
            Report
          </ActionBtn>
        )}
        {row.startedAt && (
          // Who replied and whether they were answered — the Broadcast Report,
          // opened on this campaign from the day it started sending.
          <Link
            href={`/crm/broadcasts/report?range=custom&from=${istDay(new Date(row.startedAt))}&to=${istDay(new Date())}&campaign=${row.id}`}
            className="h-8 px-md ml-xs rounded-lg border border-outline-variant text-label-sm font-semibold text-on-surface-variant hover:bg-surface-container-low inline-flex items-center"
          >
            Replies
          </Link>
        )}
        {(row.status === "sent" || row.status === "cancelled") && (
          <ActionBtn busy={busy} onClick={onResend}>
            Re-send
          </ActionBtn>
        )}
        {row.status === "draft" && (
          <>
            <ActionBtn busy={busy} onClick={onEdit}>
              Edit
            </ActionBtn>
            <ActionBtn busy={busy} onClick={() => void act("queue")}>
              Queue
            </ActionBtn>
            <ActionBtn busy={busy} danger onClick={() => void remove()}>
              Delete
            </ActionBtn>
          </>
        )}
        {(row.status === "scheduled" || row.status === "sending") && (
          <>
            <ActionBtn busy={busy} onClick={() => void act("send_now")}>
              {remaining > 0 ? `Send next ${Math.min(remaining, batchSize)}` : "Send now"}
            </ActionBtn>
            <ActionBtn busy={busy} danger onClick={() => void act("cancel")}>
              Cancel
            </ActionBtn>
          </>
        )}
        {row.status === "cancelled" && (
          <ActionBtn busy={busy} danger onClick={() => void remove()}>
            Delete
          </ActionBtn>
        )}
      </td>
    </tr>
  );
}

function ActionBtn({
  busy,
  danger,
  onClick,
  children,
}: {
  busy: boolean;
  danger?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={busy}
      onClick={onClick}
      className={
        "h-8 px-md ml-xs rounded-lg border text-label-sm font-semibold disabled:opacity-40 " +
        (danger
          ? "border-error/40 text-error hover:bg-error/10"
          : "border-outline-variant text-on-surface-variant hover:bg-surface-container-low")
      }
    >
      {children}
    </button>
  );
}

/**
 * Build or edit a campaign: pick the audience with the CRM's own lead filters,
 * pick an approved template, map its numbered variables to merge tokens, and see
 * the live audience count. "Save draft" keeps this form open and refreshes the
 * count; "Queue" freezes the audience and starts the send.
 */
function BroadcastForm({
  templates,
  mergeFields,
  statuses,
  coldStageIds,
  services,
  sources,
  consultants,
  countries,
  broadcastId,
  initial,
  onReload,
  onClose,
}: {
  templates: TemplateOpt[];
  mergeFields: MergeField[];
  statuses: Opt[];
  coldStageIds: string[];
  services: Opt[];
  sources: Opt[];
  consultants: Opt[];
  countries: string[];
  broadcastId?: string;
  initial?: FormInitial;
  onReload: () => void;
  onClose: () => void;
}) {
  // `startedInEdit` fixes the heading/labels for the session; `effectiveId` is the
  // campaign the form is bound to — the prop when editing, else the id of the draft
  // this form created on its first save. Once set, later saves UPDATE that draft
  // instead of POSTing another one (the create form now stays open).
  const startedInEdit = !!broadcastId;
  const [createdId, setCreatedId] = useState<string | null>(null);
  // Control group: chosen when the campaign is first saved, fixed after.
  const [holdout, setHoldout] = useState(false);
  const effectiveId = broadcastId ?? createdId;
  const [name, setName] = useState(initial?.name ?? "");
  const [templateName, setTemplateName] = useState(initial?.templateName ?? "");
  const [status, setStatus] = useState<string[]>(initial?.status ?? []);
  const [service, setService] = useState<string[]>(initial?.service ?? []);
  const [source, setSource] = useState<string[]>(initial?.source ?? []);
  const [assignee, setAssignee] = useState<string[]>(initial?.assignee ?? []);
  const [country, setCountry] = useState<string[]>(initial?.country ?? []);
  const [engagedDays, setEngagedDays] = useState<string>(initial?.engagedWithinDays ?? "");
  const [headerMediaUrl, setHeaderMediaUrl] = useState<string>(initial?.headerMediaUrl ?? "");
  const [variableMap, setVariableMap] = useState<Record<string, string>>(initial?.variableMap ?? {});
  const [estimate, setEstimate] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const approved = templates.filter((t) => t.status === "APPROVED");
  const consultantOptions = [
    { value: "unassigned", label: "Unassigned" },
    ...consultants.map((c) => ({ value: c.id, label: c.label ?? c.name ?? c.id })),
    // A draft saved for a consultant who has since left the roster still shows
    // (and can be removed) instead of filtering invisibly.
    ...assignee
      .filter((v) => v !== "unassigned" && !consultants.some((c) => c.id === v))
      .map((v) => ({ value: v, label: "Former consultant" })),
  ];
  // Keep a draft's saved country visible (and removable) even when no lead
  // carries that value any more.
  const countryOptions = [...countries, ...country.filter((c) => !countries.includes(c))].map((c) => ({ value: c, label: c }));
  // Stored as JSON and read back as LeadFilterParams, which takes one value or
  // several per key — so a segment can be "Study Abroad OR Nursing".
  const segment: Record<string, unknown> = {};
  if (status.length) segment.status = status;
  if (service.length) segment.service = service;
  if (source.length) segment.source = source;
  // The Leads page's consultant filter (buildLeadWhere `assignee`): userIds, and
  // "unassigned" for leads nobody owns. Empty = every consultant.
  if (assignee.length) segment.assignee = assignee;
  if (country.length) segment.country = country;
  // Only leads who messaged us within N days — the deliverability lever.
  if (engagedDays) segment.engagedWithinDays = Number(engagedDays);

  // Warn before queuing a Marketing template at a cold audience (re-marketing /
  // lost stages), which mostly fails (131049/131026) and hurts the number's
  // quality rating. Not blocking — just honest.
  const selectedTemplate = approved.find((t) => `${t.name}:${t.language}` === templateName) ?? null;
  const isMarketing = (selectedTemplate?.category ?? "").toUpperCase() === "MARKETING";
  const hasColdStage = status.some((id) => coldStageIds.includes(id));
  const showColdWarning = isMarketing && hasColdStage && !engagedDays;

  // A media-header template needs its header media (image/video/document) on every
  // send — the type is dictated by the template, the URL supplied here.
  const headerFormat = (selectedTemplate?.headerFormat ?? "").toUpperCase();
  const templateHeaderKind =
    headerFormat === "IMAGE" || headerFormat === "VIDEO" || headerFormat === "DOCUMENT"
      ? (headerFormat.toLowerCase() as "image" | "video" | "document")
      : null;
  // When the template resolves, TRUST it (null = a text/header-less template, so
  // a stale URL is correctly dropped). When it does NOT resolve — paused at Meta,
  // dropped from the approved list, or a transient catalogue read — fall back to
  // the kind persisted on the draft, so an ordinary edit does not silently wipe
  // the stored media and reintroduce 132012.
  const headerKind = selectedTemplate ? templateHeaderKind : (initial?.headerMediaType ?? null);
  const headerMissing = !!headerKind && !headerMediaUrl.trim();

  async function uploadHeader(file: File, kind: "image" | "video" | "document") {
    setError(null);
    setNote(null);
    if (file.size > 4 * 1024 * 1024) {
      setError("The file must be 4 MB or smaller.");
      return;
    }
    setUploading(true);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("kind", kind);
      const res = await fetch("/api/crm/wa/broadcasts/media", { method: "POST", body: form }).catch(() => null);
      const d = res ? ((await res.json().catch(() => ({}))) as { url?: string; message?: string }) : {};
      if (!res?.ok || !d.url) {
        setError(
          d.message ?? (res?.status === 413 ? "The file must be 4 MB or smaller." : "The file could not be uploaded."),
        );
        return;
      }
      setHeaderMediaUrl(d.url);
      setNote(`${file.name} uploaded.`);
    } finally {
      setUploading(false);
    }
  }

  async function save(queue: boolean) {
    setBusy(true);
    setError(null);
    setNote(null);
    // Header media only when the template actually has a media header; cleared
    // (null) otherwise so switching to a text template drops a stale URL.
    const headerMediaType = headerKind;
    const headerMediaUrlValue = headerKind ? headerMediaUrl.trim() || null : null;
    try {
      // First save of a brand-new campaign: POST exactly once. Everything after
      // binds to the returned id and takes the update path below.
      if (!effectiveId) {
        const res = await fetch("/api/crm/wa/broadcasts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name,
            templateName,
            segment,
            variableMap,
            headerMediaType,
            headerMediaUrl: headerMediaUrlValue,
            holdoutPct: holdout ? 10 : 0,
            queue,
          }),
        }).catch(() => null);
        const d = res ? ((await res.json().catch(() => ({}))) as { id?: string; estimate?: number; message?: string }) : {};
        if (!res?.ok) {
          setError(d.message ?? "The campaign could not be saved.");
          return;
        }
        onReload();
        if (queue) {
          onClose();
          return;
        }
        // Bind the still-open form to the draft it just created, so the next
        // Save/Queue updates it rather than creating a second one.
        if (d.id) setCreatedId(d.id);
        if (typeof d.estimate === "number") setEstimate(d.estimate);
        setNote("Draft saved.");
        return;
      }

      // Update the existing (or just-created) draft, then optionally queue it.
      const res = await fetch(`/api/crm/wa/broadcasts/${effectiveId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "update",
          name,
          templateName,
          segment,
          variableMap,
          headerMediaType,
          headerMediaUrl: headerMediaUrlValue,
        }),
      }).catch(() => null);
      const d = res ? ((await res.json().catch(() => ({}))) as { estimate?: number; message?: string }) : {};
      if (!res?.ok) {
        setError(d.message ?? "The changes could not be saved.");
        return;
      }
      if (typeof d.estimate === "number") setEstimate(d.estimate);
      onReload();
      if (queue) {
        const q = await fetch(`/api/crm/wa/broadcasts/${effectiveId}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "queue" }),
        }).catch(() => null);
        if (!q?.ok) {
          const qd = q ? ((await q.json().catch(() => ({}))) as { message?: string }) : {};
          setError(qd.message ?? "Saved, but queuing failed.");
          onReload();
          return;
        }
        onReload();
        onClose();
        return;
      }
      setNote(startedInEdit ? "Changes saved." : "Draft saved.");
    } finally {
      setBusy(false);
    }
  }

  const inputCls =
    "h-9 px-md rounded-lg border border-outline-variant bg-surface-container-lowest text-label-sm focus:border-primary outline-none";

  return (
    <div className="rounded-xl border border-outline-variant bg-surface-container-lowest p-lg space-y-md">
      <h3 className="text-h3 text-on-surface">{startedInEdit ? "Edit campaign" : "New campaign"}</h3>
      {error && <p className="text-label-sm text-error">{error}</p>}
      {note && <p className="text-label-sm text-emerald-600">{note}</p>}

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_340px] gap-lg items-start">
        <div className="space-y-md min-w-0">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-base">
            <label className="block">
              <span className="block text-label-sm text-on-surface-variant mb-xs">Campaign name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} className={inputCls + " w-full"} />
            </label>
            <label className="block">
              <span className="block text-label-sm text-on-surface-variant mb-xs">Approved template</span>
              <select
                value={templateName}
                onChange={(e) => {
                  setTemplateName(e.target.value);
                  // The header media belongs to the template that was chosen — drop a
                  // carried-over URL so a switch (e.g. image-header → video-header)
                  // can't persist a link of the wrong kind. Edit pre-fill sets both
                  // directly, so the stored URL survives opening the form.
                  setHeaderMediaUrl("");
                }}
                className={inputCls + " w-full"}
              >
                <option value="">Choose…</option>
                {approved.map((t) => (
                  <option key={`${t.name}:${t.language}`} value={`${t.name}:${t.language}`}>
                    {t.name} ({t.language}){t.category ? ` · ${t.category}` : ""}
                  </option>
                ))}
              </select>
              {approved.length === 0 && (
                <span className="block text-label-sm text-on-surface-variant mt-xs">
                  No approved templates found in the WhatsApp Business Account.
                </span>
              )}
            </label>
          </div>

          {headerKind && (
            <div>
              <span className="block text-label-sm text-on-surface-variant mb-xs">
                Header {headerKind} <span className="text-error">*</span>
              </span>
              <div className="flex gap-base">
                <input
                  value={headerMediaUrl}
                  onChange={(e) => setHeaderMediaUrl(e.target.value)}
                  placeholder={`Upload a ${headerKind}, or paste a public https link`}
                  className={inputCls + " flex-1 min-w-0 font-mono"}
                />
                <label
                  className={
                    "h-9 px-md rounded-lg border border-outline-variant text-label-sm inline-flex items-center whitespace-nowrap " +
                    (uploading ? "opacity-50 cursor-wait" : "cursor-pointer hover:bg-surface-container")
                  }
                >
                  {uploading ? "Uploading…" : `Upload ${headerKind}`}
                  <input
                    type="file"
                    accept={HEADER_ACCEPT[headerKind]}
                    disabled={uploading}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      if (file) void uploadHeader(file, headerKind);
                    }}
                    className="hidden"
                  />
                </label>
              </div>
              <span className="block text-label-sm text-on-surface-variant mt-xs">
                This template has a {headerKind} header — Meta needs the media on every send (same {headerKind} for
                everyone). Upload a {HEADER_FORMATS[headerKind]} file up to 4 MB, or paste a public{" "}
                <span className="font-mono">https</span> URL. Without it, sends fail with error 132012.
              </span>
            </div>
          )}

          <div>
            <span className="block text-label-sm text-on-surface-variant mb-xs">Audience</span>
            <div className="flex flex-wrap gap-base">
              <MultiSelect
                placeholder="Any stage"
                options={statuses.map((s) => ({ value: s.id, label: s.label ?? s.name ?? s.id }))}
                selected={status}
                onChange={setStatus}
              />
              <MultiSelect
                placeholder="Any service"
                options={services.map((s) => ({ value: s.id, label: s.name ?? s.label ?? s.id }))}
                selected={service}
                onChange={setService}
              />
              <MultiSelect
                placeholder="Any source"
                options={sources.map((s) => ({ value: s.id, label: s.label ?? s.name ?? s.id }))}
                selected={source}
                onChange={setSource}
              />
              <MultiSelect
                placeholder="Any consultant"
                options={consultantOptions}
                selected={assignee}
                onChange={setAssignee}
                searchable
              />
              <MultiSelect
                placeholder="Any country"
                options={countryOptions}
                selected={country}
                onChange={setCountry}
                searchable
              />
              <select
                value={engagedDays}
                onChange={(e) => setEngagedDays(e.target.value)}
                className={inputCls}
                aria-label="Only leads who replied recently"
              >
                <option value="">Anyone who matches</option>
                <option value="7">Replied in last 7 days</option>
                <option value="30">Replied in last 30 days</option>
                <option value="90">Replied in last 90 days</option>
              </select>
            </div>
            <p className="text-label-sm text-on-surface-variant mt-xs">
              Opted-out and undeliverable numbers are excluded automatically and reported as skipped.{" "}
              <span className="font-medium">Replied in last N days</span> restricts the send to leads who messaged you — the
              audience a marketing template actually reaches.
              {assignee.length > 0 && (
                <>
                  {" "}
                  <span className="font-medium">Consultant</span> matches the lead&apos;s current owner; leads in the
                  centralised marketing pool have no owner, so they only match <span className="font-medium">Unassigned</span>.
                </>
              )}
              {country.length > 0 && (
                <>
                  {" "}
                  <span className="font-medium">Country</span> matches the country saved on the lead; leads with no country
                  filled in are left out.
                </>
              )}
            </p>
            {showColdWarning && (
              <div className="mt-sm rounded-lg border border-amber-500/40 bg-amber-500/10 px-md py-sm text-label-sm text-amber-700">
                <span className="font-semibold">Heads-up:</span> this is a Marketing template to a cold stage (re-marketing /
                lost). Meta throttles marketing to never-engaged numbers, so most will fail (131049 / 131026) and a high
                failure rate lowers your number&apos;s quality rating. Use a warmer stage, a <span className="font-medium">Utility</span>{" "}
                template, or set <span className="font-medium">“Replied in last N days.”</span>
              </div>
            )}
          </div>

          <div>
            <span className="block text-label-sm text-on-surface-variant mb-xs">
              Template variables — Meta numbers them {"{{1}}"}, {"{{2}}"}, …
            </span>
            <div className="flex flex-wrap gap-base">
              {["1", "2", "3"].map((slot) => (
                <label key={slot} className="block">
                  <span className="block text-label-sm text-on-surface-variant mb-xs">{`{{${slot}}}`}</span>
                  <select
                    value={variableMap[slot] ?? ""}
                    onChange={(e) => setVariableMap((m) => ({ ...m, [slot]: e.target.value }))}
                    className={inputCls}
                  >
                    <option value="">—</option>
                    {mergeFields.map((f) => (
                      <option key={f.token} value={f.token}>
                        {f.label}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          </div>

          {estimate !== null && (
            <p className="text-body-md text-on-surface">
              This audience currently matches <span className="font-semibold tabular-nums">{estimate}</span> leads (before
              opted-out / undeliverable / no-phone are skipped at queue time).
            </p>
          )}

          {!startedInEdit && (
            <label className="flex items-start gap-sm text-body-md text-on-surface">
              <input
                type="checkbox"
                className="mt-1"
                checked={holdout}
                disabled={!!effectiveId}
                onChange={(e) => setHoldout(e.target.checked)}
              />
              <span>
                Hold back 10% as a control group
                <span className="block text-label-sm text-on-surface-variant">
                  They are not messaged. The delivery report then compares enrolments within 30 days — sent vs held back —
                  so you can see whether the campaign itself made a difference.
                </span>
              </span>
            </label>
          )}

          <div className="flex items-center gap-base">
            <button
              type="button"
              disabled={busy || uploading || !name.trim() || !templateName || headerMissing}
              onClick={() => void save(false)}
              className="h-9 px-lg rounded-lg border border-outline-variant text-label-sm font-semibold text-on-surface-variant disabled:opacity-40"
            >
              {startedInEdit ? "Save changes & preview count" : "Save draft & preview count"}
            </button>
            <button
              type="button"
              disabled={busy || uploading || !name.trim() || !templateName || headerMissing}
              onClick={() => void save(true)}
              className="h-9 px-lg rounded-lg bg-primary text-on-primary text-label-sm font-semibold disabled:opacity-40"
            >
              Queue campaign
            </button>
            <button type="button" onClick={onClose} className="h-9 px-md text-label-sm text-on-surface-variant">
              Close
            </button>
          </div>
          <p className="text-label-sm text-on-surface-variant">
            Queuing freezes the audience into a fixed recipient list, so the campaign can be reported on and resumed even if
            leads change afterwards.
          </p>
        </div>

        <aside className="lg:sticky lg:top-md">
          <MessagePreview
            template={selectedTemplate}
            headerKind={headerKind}
            headerMediaUrl={headerMediaUrl.trim()}
            variableMap={variableMap}
            mergeFields={mergeFields}
          />
        </aside>
      </div>
    </div>
  );
}

type PreviewVar = { label: string } | null;

/**
 * Template text as WhatsApp shows it: `{{n}}` becomes the merge field filling
 * it, and *bold*, _italic_ and ~strike~ are applied. Built from React nodes, not
 * HTML, so template text can never inject markup.
 */
function renderWaText(text: string, vars: Record<string, PreviewVar>): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = /\{\{\s*(\d+)\s*\}\}|\*([^*\n]+)\*|_([^_\n]+)_|~([^~\n]+)~/g;
  let last = 0;
  let key = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = key++;
    if (m[1]) {
      const v = vars[m[1]];
      out.push(
        v ? (
          <span key={k} className="rounded bg-[#d9fdd3] px-1 text-[#1f7a4d]">
            {v.label}
          </span>
        ) : (
          <span key={k} className="rounded bg-red-100 px-1 text-red-700" title="No field chosen for this variable">
            {`{{${m[1]}}}`}
          </span>
        ),
      );
    } else if (m[2]) out.push(<strong key={k}>{renderWaText(m[2], vars)}</strong>);
    else if (m[3]) out.push(<em key={k}>{renderWaText(m[3], vars)}</em>);
    else if (m[4]) out.push(<s key={k}>{renderWaText(m[4], vars)}</s>);
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** A WhatsApp-style bubble showing the chosen template as a recipient will see it. */
function MessagePreview({
  template,
  headerKind,
  headerMediaUrl,
  variableMap,
  mergeFields,
}: {
  template: TemplateOpt | null;
  headerKind: "image" | "video" | "document" | null;
  headerMediaUrl: string;
  variableMap: Record<string, string>;
  mergeFields: MergeField[];
}) {
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  const hasMedia = /^https:\/\//.test(headerMediaUrl);
  const mediaBroken = hasMedia && brokenUrl === headerMediaUrl;

  const vars: Record<string, PreviewVar> = {};
  for (const [slot, token] of Object.entries(variableMap)) {
    if (token) vars[slot] = { label: mergeFields.find((f) => f.token === token)?.label ?? token };
  }
  const bodySlots = Array.from((template?.body ?? "").matchAll(/\{\{\s*(\d+)\s*\}\}/g), (x) => x[1]);
  const missingVars = Array.from(new Set(bodySlots)).filter((slot) => !vars[slot]);
  const fileName = hasMedia ? decodeURIComponent(headerMediaUrl.split("?")[0].split("/").pop() ?? "") : "";

  return (
    <div>
      <span className="block text-label-sm text-on-surface-variant mb-xs">Recipient preview</span>
      <div className="rounded-2xl border border-outline-variant overflow-hidden">
        <div className="bg-[#008069] px-md py-sm text-label-sm font-semibold text-white">WhatsApp</div>
        <div className="min-h-[320px] bg-[#efeae2] p-md">
          {!template ? (
            <p className="mt-xl text-center text-label-sm text-[#667781]">Choose a template to see the message.</p>
          ) : (
            <div className="max-w-[300px] rounded-lg rounded-tl-none bg-white text-[14px] leading-[19px] text-[#111b21] shadow-sm">
              {headerKind && (
                <div className="p-[3px] pb-0">
                  {!hasMedia || mediaBroken ? (
                    <div className="flex h-40 items-center justify-center rounded-md bg-[#f0f2f5] px-md text-center text-[12px] text-[#667781]">
                      {mediaBroken
                        ? `This ${headerKind} could not be loaded — check the link`
                        : `No header ${headerKind} yet — upload one or paste a link`}
                    </div>
                  ) : headerKind === "image" ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={headerMediaUrl}
                      alt="Header"
                      onError={() => setBrokenUrl(headerMediaUrl)}
                      className="block max-h-[300px] w-full rounded-md object-cover"
                    />
                  ) : headerKind === "video" ? (
                    <video
                      src={headerMediaUrl}
                      muted
                      controls
                      preload="metadata"
                      onError={() => setBrokenUrl(headerMediaUrl)}
                      className="block max-h-[300px] w-full rounded-md bg-black"
                    />
                  ) : (
                    <div className="flex items-center gap-sm rounded-md bg-[#f0f2f5] p-sm">
                      <span className="rounded bg-red-600 px-1 text-[10px] font-bold text-white">PDF</span>
                      <span className="truncate text-[13px]">{fileName || "document.pdf"}</span>
                    </div>
                  )}
                </div>
              )}
              <div className="px-sm pb-xs pt-sm">
                {template.header && !headerKind && <p className="mb-xs font-bold">{renderWaText(template.header, vars)}</p>}
                <p className="whitespace-pre-wrap break-words">
                  {template.body ? renderWaText(template.body, vars) : <em className="text-[#667781]">No body text</em>}
                </p>
                {template.footer && <p className="mt-xs text-[13px] text-[#667781]">{template.footer}</p>}
                <p className="mt-[2px] text-right text-[11px] text-[#667781]">10:24</p>
              </div>
              {(template.buttons ?? []).map((b, i) => (
                <div key={i} className="border-t border-[#e9edef] py-sm text-center text-[14px] text-[#027eb5]">
                  {b}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      <p className="mt-xs text-label-sm text-on-surface-variant">
        Highlighted words are filled in per lead from the field shown, so each recipient sees their own details.
        {missingVars.length > 0 && (
          <span className="text-error">
            {" "}
            Choose a field for {missingVars.map((v) => `{{${v}}}`).join(", ")} — Meta rejects a send with a blank
            variable.
          </span>
        )}
      </p>
    </div>
  );
}

type RecipientRow = {
  id: string;
  phoneE164: string;
  status: string;
  skipReason: string | null;
  waStatus: string | null;
  waErrorCode: string | null;
  waErrorMessage: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  lead: { id: string; candidateName: string | null } | null;
};

type DeliveryCounts = { accepted: number; delivered: number; read: number; failed: number };

const DELIVERY_TONE: Record<string, string> = {
  read: "bg-emerald-500/15 text-emerald-600",
  delivered: "bg-sky-500/15 text-sky-600",
  accepted: "bg-surface-container text-on-surface-variant",
  failed: "bg-error/15 text-error",
  skipped: "bg-amber-500/15 text-amber-600",
  sending: "bg-primary/15 text-primary",
  pending: "bg-surface-container text-on-surface-variant",
};

/** The one honest per-number outcome, from the async Meta state or the lifecycle. */
function recipientState(r: RecipientRow): string {
  if (r.waStatus === "read") return "read";
  if (r.waStatus === "delivered") return "delivered";
  if (r.waStatus === "failed" || r.status === "failed") return "failed";
  if (r.status === "skipped") return "skipped";
  if (r.status === "pending") return "pending";
  // A row claimed by a drain but not yet confirmed sent — never call it
  // "accepted", which would imply Meta took it. Matches the export's label.
  if (r.status === "sending") return "sending";
  return "accepted"; // sent to Meta, no handset confirmation (yet)
}

function fmtTs(ts: string | null): string {
  if (!ts) return "";
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
}

/**
 * A broadcast's delivery report. Fetches the campaign detail and shows the
 * accepted → delivered → read funnel, a by-error-code breakdown for failures, and
 * the number-by-number outcome. "Sent" alone is only "Meta accepted it" —
 * delivered/read arrive later on the webhook, so this is where "did it actually
 * land" gets answered. The on-screen table pages at 500; the xlsx export carries
 * every recipient.
 */
/**
 * Re-send to the recipients a campaign didn't reach. Creates a DRAFT (never sends
 * here) whose audience is seeded from this campaign's own recipients by delivery
 * outcome, with merge variables re-rendered — so a corrected send reaches only the
 * people the first one missed. The user Queues the resulting draft from the list.
 */
function ResendPanel({
  broadcastId,
  name,
  onClose,
  onReload,
}: {
  broadcastId: string;
  name: string;
  onClose: () => void;
  onReload: () => void;
}) {
  const [scope, setScope] = useState<"not_delivered" | "failed_only">("not_delivered");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  async function create() {
    setBusy(true);
    setError(null);
    setNote(null);
    const res = await fetch(`/api/crm/wa/broadcasts/${broadcastId}/resend`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope }),
    }).catch(() => null);
    setBusy(false);
    const d = res ? ((await res.json().catch(() => ({}))) as { id?: string; estimate?: number; message?: string }) : {};
    if (!res?.ok) {
      setError(d.message ?? "The re-send draft could not be created.");
      return;
    }
    onReload();
    setNote(
      `Draft created for up to ${d.estimate ?? 0} recipient(s). Find “${name} · re-send” in the list and Queue it to send.`,
    );
  }

  return (
    <div className="rounded-xl border border-outline-variant bg-surface-container-lowest p-lg space-y-md">
      <div className="flex items-center justify-between gap-base">
        <h3 className="text-h3 text-on-surface">Re-send — {name}</h3>
        <button type="button" onClick={onClose} className="h-9 px-md text-label-sm text-on-surface-variant">
          Close
        </button>
      </div>
      {error && <p className="text-label-sm text-error">{error}</p>}
      {note && <p className="text-label-sm text-emerald-600">{note}</p>}
      <p className="text-body-md text-on-surface-variant">
        Builds a new draft that re-sends this campaign&apos;s template to the recipients below — seeded from this
        campaign (not a fresh audience), with merge variables re-rendered from current lead data. Opted-out and
        undeliverable numbers are skipped automatically, and anyone already confirmed delivered/read is left out.
      </p>
      <div className="space-y-xs">
        <label className="flex items-start gap-sm">
          <input
            type="radio"
            name="resend-scope"
            checked={scope === "not_delivered"}
            onChange={() => setScope("not_delivered")}
            className="mt-1"
          />
          <span className="text-label-sm text-on-surface-variant">
            <span className="font-semibold text-on-surface">Not delivered / read</span> — everyone the first send
            didn&apos;t confirm reached: accepted-but-unconfirmed, failed, and never-sent. Recommended.
          </span>
        </label>
        <label className="flex items-start gap-sm">
          <input
            type="radio"
            name="resend-scope"
            checked={scope === "failed_only"}
            onChange={() => setScope("failed_only")}
            className="mt-1"
          />
          <span className="text-label-sm text-on-surface-variant">
            <span className="font-semibold text-on-surface">Failed only</span> — just the recipients that errored.
          </span>
        </label>
      </div>
      <button
        type="button"
        disabled={busy}
        onClick={() => void create()}
        className="h-9 px-lg rounded-lg bg-primary text-on-primary text-label-sm font-semibold disabled:opacity-40"
      >
        Create re-send draft
      </button>
    </div>
  );
}

const pct = (n: number, d: number) => (d > 0 ? `${((n / d) * 100).toFixed(1)}%` : "—");

/** Sent vs held back: enrolments within the window, and the difference. */
function HoldoutPanel({ h }: { h: HoldoutComparison }) {
  return (
    <div className="rounded-lg border border-outline-variant p-md">
      <div className="text-label-sm font-semibold text-on-surface">
        Did it change enrolments? — {h.windowDays} days from {h.from.slice(0, 10)}
      </div>
      <div className="mt-xs grid grid-cols-1 gap-sm text-body-md md:grid-cols-3">
        <div>
          Sent: <span className="font-semibold tabular-nums">{h.sent.enrolled}</span> of{" "}
          <span className="tabular-nums">{h.sent.leads}</span> enrolled ({pct(h.sent.enrolled, h.sent.leads)})
        </div>
        <div>
          Held back: <span className="font-semibold tabular-nums">{h.holdout.enrolled}</span> of{" "}
          <span className="tabular-nums">{h.holdout.leads}</span> enrolled ({pct(h.holdout.enrolled, h.holdout.leads)})
        </div>
        <div>
          Difference:{" "}
          <span className="font-semibold tabular-nums">
            {h.liftPts === null ? "—" : `${h.liftPts > 0 ? "+" : ""}${h.liftPts} pts`}
          </span>
        </div>
      </div>
      {!h.readable && (
        <p className="mt-xs text-label-sm text-on-surface-variant">
          Too few leads in one of the groups to read this yet — treat the difference as noise.
        </p>
      )}
    </div>
  );
}

function FailurePanel({ broadcastId, name, onClose }: { broadcastId: string; name: string; onClose: () => void }) {
  const [loading, setLoading] = useState(true);
  const [recipients, setRecipients] = useState<RecipientRow[]>([]);
  const [delivery, setDelivery] = useState<DeliveryCounts | null>(null);
  const [skipped, setSkipped] = useState(0);
  const [holdout, setHoldout] = useState<HoldoutComparison | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      setLoading(true);
      const res = await fetch(`/api/crm/wa/broadcasts/${broadcastId}`).catch(() => null);
      if (!alive) return;
      setLoading(false);
      if (!res?.ok) return;
      const d = (await res.json()) as {
        broadcast: { skippedCount: number };
        delivery: DeliveryCounts;
        recipients: RecipientRow[];
        holdout?: HoldoutComparison | null;
      };
      setDelivery(d.delivery);
      setHoldout(d.holdout ?? null);
      setSkipped(d.broadcast.skippedCount);
      setRecipients(d.recipients);
    })();
    return () => {
      alive = false;
    };
  }, [broadcastId]);

  const byCode = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of recipients) {
      if (recipientState(r) !== "failed") continue;
      const k = r.waErrorCode ?? "none";
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [recipients]);

  const scoreboard: { key: string; label: string; n: number }[] = delivery
    ? [
        { key: "accepted", label: "Accepted", n: delivery.accepted },
        { key: "delivered", label: "Delivered", n: delivery.delivered },
        { key: "read", label: "Read", n: delivery.read },
        { key: "failed", label: "Failed", n: delivery.failed },
        { key: "skipped", label: "Skipped", n: skipped },
      ]
    : [];

  return (
    <div className="rounded-xl border border-outline-variant bg-surface-container-lowest p-lg space-y-md">
      <div className="flex items-center justify-between gap-base">
        <h3 className="text-h3 text-on-surface">Delivery report — {name}</h3>
        <div className="flex items-center gap-base">
          <a
            href={`/api/crm/wa/broadcasts/${broadcastId}/export`}
            className="h-9 px-md inline-flex items-center rounded-lg border border-outline-variant text-label-sm font-semibold text-on-surface-variant hover:bg-surface-container-low"
          >
            Download all (.xlsx)
          </a>
          <button type="button" onClick={onClose} className="h-9 px-md text-label-sm text-on-surface-variant">
            Close
          </button>
        </div>
      </div>

      {loading ? (
        <p className="text-body-md text-on-surface-variant">Loading…</p>
      ) : (
        <>
          <div className="flex flex-wrap gap-base">
            {scoreboard.map((s) => (
              <span
                key={s.key}
                className={
                  "inline-flex items-center gap-xs rounded-lg px-md py-xs text-label-sm font-semibold " +
                  (DELIVERY_TONE[s.key] ?? DELIVERY_TONE.accepted)
                }
              >
                {s.label} <span className="tabular-nums">{s.n}</span>
              </span>
            ))}
          </div>
          {holdout && <HoldoutPanel h={holdout} />}
          <p className="text-label-sm text-on-surface-variant">
            <span className="font-medium">Accepted</span> = Meta took it; <span className="font-medium">Delivered</span>{" "}
            = reached the phone (includes read); <span className="font-medium">Read</span> only counts when the
            recipient has read receipts on. Statuses arrive after sending, so this fills in over minutes/hours. A hard
            failure (131026) flags the number so later sends skip it; 131049 is Meta&apos;s cold-marketing cap.
          </p>

          {byCode.length > 0 && (
            <div className="flex flex-wrap gap-base">
              {byCode.map(([code, n]) => (
                <span
                  key={code}
                  className="inline-flex items-center rounded-lg border border-outline-variant bg-surface-container-low px-md py-xs text-label-sm text-on-surface-variant"
                >
                  <span className="font-semibold text-on-surface">{code === "none" ? "No code" : code}</span>
                  <span className="ml-xs">· {n} · {errMeaning(code === "none" ? null : code)}</span>
                </span>
              ))}
            </div>
          )}

          <div className="rounded-xl border border-outline-variant overflow-hidden">
            <div className="overflow-auto scrollbar-thin max-h-[420px]">
              <table className="w-full text-body-sm">
                <thead className="bg-surface-container-low text-on-surface-variant sticky top-0">
                  <tr>
                    <th className="px-md py-sm text-label-sm uppercase tracking-wider text-left">Candidate</th>
                    <th className="px-md py-sm text-label-sm uppercase tracking-wider text-left">Phone</th>
                    <th className="px-md py-sm text-label-sm uppercase tracking-wider text-left">Status</th>
                    <th className="px-md py-sm text-label-sm uppercase tracking-wider text-left">Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {recipients.length === 0 && (
                    <tr>
                      <td colSpan={4} className="px-md py-lg text-center text-on-surface-variant">
                        No recipients materialised yet.
                      </td>
                    </tr>
                  )}
                  {recipients.map((r) => {
                    const st = recipientState(r);
                    const detail =
                      st === "failed"
                        ? `${r.waErrorCode ?? "—"} · ${errMeaning(r.waErrorCode)}`
                        : st === "skipped"
                          ? r.skipReason ?? "skipped"
                          : st === "read"
                            ? `Read ${fmtTs(r.readAt)}`.trim()
                            : st === "delivered"
                              ? `Delivered ${fmtTs(r.deliveredAt)}`.trim()
                              : st === "accepted"
                                ? `Sent ${fmtTs(r.sentAt)}`.trim()
                                : "—";
                    return (
                      <tr key={r.id} className="border-t border-outline-variant align-top">
                        <td className="px-md py-sm">{r.lead?.candidateName || "(unnamed)"}</td>
                        <td className="px-md py-sm font-mono">{r.phoneE164}</td>
                        <td className="px-md py-sm">
                          <span
                            className={
                              "px-sm h-6 inline-flex items-center rounded-full text-label-sm font-semibold " +
                              (DELIVERY_TONE[st] ?? DELIVERY_TONE.accepted)
                            }
                          >
                            {st}
                          </span>
                        </td>
                        <td className="px-md py-sm text-on-surface-variant">{detail}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
          {recipients.length >= 500 && (
            <p className="text-label-sm text-on-surface-variant">
              Every failed number is listed; delivered/accepted rows are a sample. Use{" "}
              <span className="font-medium">Download all</span> for the complete per-number list.
            </p>
          )}
        </>
      )}
    </div>
  );
}
