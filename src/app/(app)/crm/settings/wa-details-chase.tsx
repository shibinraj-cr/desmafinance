"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

type TemplateOption = { ref: string; name: string; language: string; category: string; body: string | null; usable: boolean };
type StageOption = { id: string; label: string; kind: string };
type Stats = { total: number; running: number; replied: number; moved: number; stopped: number; failed: number; detailsCaptured: number };
type Recent = {
  id: string;
  leadId: string;
  candidateName: string;
  status: string;
  stopReason: string | null;
  detail: string | null;
  sentCount: number;
  filledFields: string[];
  nextActionAt: string | null;
  createdAt: string;
};
type Settings = {
  enabled: boolean;
  texts: { intro: string; missingAsk: string; thanks: string };
  defaults: { intro: string; missingAsk: string; thanks: string; gapHours: number; graceHours: number };
  templates: string[];
  gapHours: number;
  graceHours: number;
  targetStatusId: string | null;
  maxFollowUps: number;
  templateOptions: TemplateOption[];
  stageOptions: StageOption[];
  providerIsCloud: boolean;
  stats: Stats;
  recent: Recent[];
};

const card = "bg-surface-container-lowest border border-outline-variant rounded-xl shadow-sm";
const btn = "h-9 px-md rounded-lg text-label-sm font-semibold transition disabled:opacity-60";
const primary = btn + " bg-primary text-on-primary hover:bg-primary-container";
const ghost = btn + " border border-outline-variant text-on-surface-variant hover:bg-surface-container-low";
const input =
  "h-9 px-md rounded-lg border border-outline-variant bg-surface-container-lowest text-body-md outline-none focus:border-primary";
const textarea =
  "w-full px-md py-sm rounded-lg border border-outline-variant bg-surface-container-lowest text-body-md outline-none focus:border-primary";

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="block text-label-sm text-on-surface-variant mb-xs">{label}</span>
      {children}
      {hint && <span className="block text-label-sm text-on-surface-variant mt-xs">{hint}</span>}
    </label>
  );
}

const STOP_LABEL: Record<string, string> = {
  stage_changed: "stage changed",
  team_replied: "team replied",
  called: "call logged",
  opted_out: "opted out",
  undeliverable: "number not on WhatsApp",
  stale: "overdue while switched off",
  details_given: "gave every detail at once",
  thread_taken: "thread belongs to another lead",
};

function statusLabel(r: Recent): string {
  switch (r.status) {
    case "running":
      return r.sentCount <= 1 ? "Asked, waiting" : `Follow-up ${r.sentCount - 1} sent`;
    case "replied":
      return "Replied";
    case "moved":
      return "No reply — moved";
    case "failed":
      return "Send failed";
    case "stopped":
      return `Stopped: ${STOP_LABEL[r.stopReason ?? ""] ?? r.stopReason ?? "—"}`;
    default:
      return r.status;
  }
}

function when(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function days(hours: number): string {
  const d = hours / 24;
  return Number.isInteger(d) ? `${d} day${d === 1 ? "" : "s"}` : `${hours} hours`;
}

/**
 * CRM → Settings → WhatsApp Auto-ask. A new number messaging the company
 * WhatsApp is asked for name, email and qualification, followed up with
 * approved templates, and moved to a chosen stage if it never answers.
 * Rules: src/lib/crm-wa-chase.ts.
 */
export function WaDetailsChaseCard() {
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [s, setS] = useState<Settings | null>(null);

  const [enabled, setEnabled] = useState(false);
  const [templates, setTemplates] = useState<string[]>(["", "", ""]);
  const [gapHours, setGapHours] = useState(48);
  const [graceHours, setGraceHours] = useState(48);
  const [targetStatusId, setTargetStatusId] = useState("");
  const [intro, setIntro] = useState("");
  const [missingAsk, setMissingAsk] = useState("");
  const [thanks, setThanks] = useState("");
  const [runResult, setRunResult] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const r = await fetch("/api/crm/wa/details-chase").catch(() => null);
    // A form that never loaded must not be savable: one Save would blank the
    // live configuration.
    setLoadFailed(!r?.ok);
    if (r?.ok) {
      const d = (await r.json()) as Settings;
      setS(d);
      setEnabled(d.enabled);
      setTemplates(Array.from({ length: d.maxFollowUps }, (_, i) => d.templates[i] ?? ""));
      setGapHours(d.gapHours);
      setGraceHours(d.graceHours);
      setTargetStatusId(d.targetStatusId ?? "");
      setIntro(d.texts.intro);
      setMissingAsk(d.texts.missingAsk);
      setThanks(d.texts.thanks);
    }
    setLoading(false);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    if (loadFailed) return;
    setBusy(true);
    setNote(null);
    setError(null);
    const r = await fetch("/api/crm/wa/details-chase", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "save",
        enabled,
        intro,
        missingAsk,
        thanks,
        templates,
        gapHours,
        graceHours,
        targetStatusId: targetStatusId || null,
      }),
    });
    const p = (await r.json().catch(() => ({}))) as { message?: string; warnings?: string[] };
    setBusy(false);
    if (!r.ok) {
      setError(p.message ?? "That didn't work.");
      return;
    }
    setNote(
      p.warnings?.length
        ? `Saved (switched off). Before switching on: ${p.warnings.join(" ")}`
        : enabled
          ? "Saved. New WhatsApp numbers will be asked for their details."
          : "Saved.",
    );
    void load();
  }

  async function runNow() {
    setBusy(true);
    setRunResult(null);
    const r = await fetch("/api/crm/wa/details-chase", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "run_now" }),
    });
    const p = (await r.json().catch(() => ({}))) as {
      note?: string | null;
      sent?: number;
      moved?: number;
      stopped?: number;
      failed?: number;
      deferred?: number;
      message?: string;
    };
    setBusy(false);
    if (!r.ok) {
      setRunResult(p.message ?? "That didn't work.");
      return;
    }
    setRunResult(
      p.note ??
        `Follow-ups sent: ${p.sent ?? 0} · moved: ${p.moved ?? 0} · stopped: ${p.stopped ?? 0} · failed: ${p.failed ?? 0} · waiting: ${p.deferred ?? 0}`,
    );
    void load();
  }

  if (loading && !s) return <div className={card + " p-lg text-on-surface-variant"}>Loading…</div>;
  if (loadFailed) {
    return (
      <div className={card + " p-lg space-y-sm"}>
        <p className="text-error">Couldn&apos;t load these settings.</p>
        <button type="button" className={ghost} onClick={() => void load()}>
          Try again
        </button>
      </div>
    );
  }

  const optionsByRef = new Map((s?.templateOptions ?? []).map((t) => [t.ref, t]));
  const followUps = templates.filter((t) => t.trim()).length;
  const target = s?.stageOptions.find((o) => o.id === targetStatusId);
  const st = s?.stats;

  return (
    <div className="space-y-lg">
      <div className={card + " p-lg space-y-sm"}>
        <h3 className="text-h3 text-on-surface">WhatsApp auto-ask for details</h3>
        <p className="text-label-sm text-on-surface-variant">
          When a number DesGro has never seen messages the company WhatsApp, a lead is created with source <b>WA API</b>.
          With this on, DesGro replies at once asking for their name, email and qualification, follows up with your
          approved templates every {days(gapHours)}, and if nobody answers, moves the lead to{" "}
          <b>{target?.label ?? "the stage you choose"}</b> {days(graceHours)} after the last one. Any reply stops the
          follow-ups, and the details in it are copied onto the lead (blank fields only). It also stops when someone on the
          team replies on WhatsApp, logs a call or changes the lead&apos;s stage. Existing leads are never asked.
        </p>
        {!s?.providerIsCloud && (
          <p className="text-label-sm text-error">
            The WhatsApp provider is not the Cloud API, so nothing will be sent (CRM → Settings → WhatsApp Inbox).
          </p>
        )}
        {note && <p className="text-label-sm text-primary">{note}</p>}
        {error && <p className="text-label-sm text-error">{error}</p>}
      </div>

      <div className={card + " p-lg space-y-md"}>
        <label className="flex items-start gap-sm cursor-pointer">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="mt-1" />
          <span>
            <span className="block text-body-md text-on-surface">Ask new WhatsApp numbers for their details</span>
            <span className="block text-label-sm text-on-surface-variant">
              Needs at least one approved follow-up template and a stage below. Only chats that start after it&apos;s on.
            </span>
          </span>
        </label>

        <div className="space-y-sm">
          <h4 className="text-body-md font-semibold text-on-surface">Follow-up templates</h4>
          <p className="text-label-sm text-on-surface-variant">
            After 24 hours WhatsApp only allows approved templates. Write and submit them in{" "}
            <Link href="/crm/templates" className="text-primary hover:underline">
              Templates
            </Link>
            ; once Meta approves them they appear here. A template may use <code className="font-mono">{"{{1}}"}</code> for
            the candidate&apos;s first name (&quot;there&quot; until we know it), and nothing else. Marketing templates
            count toward the contact limit (3 a week); utility ones don&apos;t.
          </p>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-base">
            {templates.map((ref, i) => {
              const chosen = ref ? optionsByRef.get(ref) : undefined;
              return (
                <Field
                  key={i}
                  label={`Follow-up ${i + 1}`}
                  hint={
                    ref && !chosen
                      ? "Not approved (or no longer in the list)."
                      : chosen
                        ? `${chosen.category.toLowerCase()}${chosen.usable ? "" : " · uses other variables, can't be used"}`
                        : i === 0
                          ? "Required to switch on."
                          : "Optional."
                  }
                >
                  <select
                    value={ref}
                    onChange={(e) => setTemplates((t) => t.map((v, j) => (j === i ? e.target.value : v)))}
                    className={input + " w-full"}
                  >
                    <option value="">— none —</option>
                    {ref && !chosen && <option value={ref}>{ref} (not approved)</option>}
                    {s?.templateOptions.map((o) => (
                      <option key={o.ref} value={o.ref} disabled={!o.usable}>
                        {o.name} ({o.language})
                      </option>
                    ))}
                  </select>
                  {chosen?.body && (
                    <span className="block mt-xs text-label-sm text-on-surface-variant whitespace-pre-line line-clamp-4">
                      {chosen.body}
                    </span>
                  )}
                </Field>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-base">
          <Field label="Hours between messages" hint={`${days(gapHours)}. 48 = every other day.`}>
            <input
              type="number"
              min={1}
              max={168}
              value={gapHours}
              onChange={(e) => setGapHours(Number(e.target.value) || 0)}
              className={input + " w-full"}
            />
          </Field>
          <Field label="Hours after the last follow-up before moving" hint={days(graceHours)}>
            <input
              type="number"
              min={1}
              max={168}
              value={graceHours}
              onChange={(e) => setGraceHours(Number(e.target.value) || 0)}
              className={input + " w-full"}
            />
          </Field>
          <Field label="No reply: move the lead to" hint="Create the stage first in the Stages tab if it doesn't exist.">
            <select value={targetStatusId} onChange={(e) => setTargetStatusId(e.target.value)} className={input + " w-full"}>
              <option value="">— choose a stage —</option>
              {s?.stageOptions.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <p className="text-label-sm text-on-surface-variant">
          Timeline with these settings: first ask at once
          {followUps > 0
            ? `, then ${followUps} follow-up${followUps === 1 ? "" : "s"} ${days(gapHours)} apart`
            : " (no follow-ups chosen)"}
          , then the move {days(graceHours)} after the last message. Follow-ups wait for the candidate&apos;s daytime.
        </p>
      </div>

      <div className={card + " p-lg space-y-md"}>
        <h4 className="text-body-md font-semibold text-on-surface">Wording (sent as free text inside the 24-hour window)</h4>
        <p className="text-label-sm text-on-surface-variant">
          Leave a box blank to use the default shown. Merge fields: <code className="font-mono">{"{first_name}"}</code>{" "}
          and <code className="font-mono">{"{missing}"}</code> (e.g. &quot;email ID and qualification&quot;).
        </p>
        <Field label="First message (sent at once)">
          <textarea rows={5} value={intro} onChange={(e) => setIntro(e.target.value)} placeholder={s?.defaults.intro} className={textarea} />
        </Field>
        <Field label="When they gave some details (once)">
          <textarea
            rows={2}
            value={missingAsk}
            onChange={(e) => setMissingAsk(e.target.value)}
            placeholder={s?.defaults.missingAsk}
            className={textarea}
          />
        </Field>
        <Field label="Thank-you (everything received)">
          <textarea rows={2} value={thanks} onChange={(e) => setThanks(e.target.value)} placeholder={s?.defaults.thanks} className={textarea} />
        </Field>
        <div className="flex flex-wrap items-center gap-sm">
          <button type="button" className={primary} disabled={busy} onClick={() => void save()}>
            Save
          </button>
          <button type="button" className={ghost} disabled={busy} onClick={() => void runNow()}>
            Run follow-ups now
          </button>
          {runResult && <span className="text-label-sm text-on-surface-variant">{runResult}</span>}
        </div>
      </div>

      <div className={card + " overflow-hidden"}>
        <div className="flex flex-wrap items-center justify-between gap-base px-lg py-md border-b border-outline-variant">
          <div>
            <h3 className="text-h3 text-on-surface">Recent</h3>
            {st && (
              <p className="text-label-sm text-on-surface-variant">
                {st.total} asked · {st.running} waiting · {st.replied} replied · {st.detailsCaptured} gave details ·{" "}
                {st.moved} moved (no reply) · {st.stopped} stopped · {st.failed} failed
              </p>
            )}
          </div>
          <button type="button" className={ghost} disabled={loading} onClick={() => void load()}>
            Refresh
          </button>
        </div>
        {s && s.recent.length === 0 ? (
          <p className="px-lg py-md text-label-sm text-on-surface-variant">Nobody has been asked yet.</p>
        ) : (
          <div className="overflow-auto">
            <table className="w-full text-body-md">
              <thead className="bg-surface-container-low text-on-surface-variant text-label-sm">
                <tr>
                  <th className="text-left px-md py-sm">Lead</th>
                  <th className="text-left px-md py-sm">Started</th>
                  <th className="text-left px-md py-sm">State</th>
                  <th className="text-left px-md py-sm">Details filled</th>
                  <th className="text-left px-md py-sm">Next step</th>
                </tr>
              </thead>
              <tbody>
                {s?.recent.map((r) => (
                  <tr key={r.id} className="border-t border-outline-variant align-top">
                    <td className="px-md py-sm">
                      <Link href={`/crm/leads/${r.leadId}`} className="text-primary hover:underline">
                        {r.candidateName}
                      </Link>
                    </td>
                    <td className="px-md py-sm text-label-sm">{when(r.createdAt)}</td>
                    <td className="px-md py-sm text-label-sm">
                      <div>{statusLabel(r)}</div>
                      {r.detail && <div className="text-error max-w-[320px]">{r.detail}</div>}
                    </td>
                    <td className="px-md py-sm text-label-sm">{r.filledFields.length ? r.filledFields.join(", ") : "—"}</td>
                    <td className="px-md py-sm text-label-sm">{r.status === "running" ? when(r.nextActionAt) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
