"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

type Mode = "off" | "shadow" | "live";
type FieldId = "name" | "qualification" | "experience" | "email" | "dob";
type TemplateOption = {
  ref: string;
  name: string;
  language: string;
  category: string;
  body: string | null;
  usable: boolean;
  problem: string | null;
};
type StageOption = { id: string; label: string; kind: string };
type FieldOption = { id: FieldId; label: string; opening: boolean };
type ByField<T> = Record<FieldId, T>;
type Stats = {
  total: number;
  running: number;
  replied: number;
  moved: number;
  stopped: number;
  failed: number;
  shadow: number;
  holdout: number;
  detailsCaptured: number;
  filled: ByField<{ filled: number; changed: number }>;
  shadowAccuracy: ByField<{ compared: number; matched: number }>;
};
type Recent = {
  id: string;
  leadId: string;
  candidateName: string;
  status: string;
  stopReason: string | null;
  detail: string | null;
  sentCount: number;
  filledFields: string[];
  suggestedFields: string[];
  nextActionAt: string | null;
  createdAt: string;
};
type OwnerOption = { userId: string; displayName: string; role: string };
type Settings = {
  mode: Mode;
  newLeadOwnerId: string | null;
  ownerOptions: OwnerOption[];
  ownerProblem: string | null;
  texts: { intro: string; missingAsk: string; thanks: string; holding: string };
  defaults: { intro: string; missingAsk: string; thanks: string; holding: string; gapHours: number; graceHours: number };
  templates: string[];
  gapHours: number;
  graceHours: number;
  targetStatusId: string | null;
  fields: FieldId[];
  autoFill: FieldId[];
  pilotPct: number;
  breakerNote: string | null;
  fieldOptions: FieldOption[];
  maxFollowUps: number;
  templateOptions: TemplateOption[];
  stageOptions: StageOption[];
  providerIsCloud: boolean;
  privacyLink: string;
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
  under_18: "may be under 18",
  duplicate_lead: "email on another owned lead",
  not_interested: "not interested",
  never_sent: "opening never went out",
  switched_off: "switched off",
};

const MODES: { id: Mode; label: string; hint: string }[] = [
  { id: "off", label: "Off", hint: "Nothing is read or sent." },
  {
    id: "shadow",
    label: "Shadow (try it safely)",
    hint: "Replies from new numbers are read and stored as suggestions only. Nothing is sent and nothing is written on leads. Compare the readings with what counsellors enter, below.",
  },
  { id: "live", label: "Live", hint: "Messages go out and details are filled on leads." },
];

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
    case "shadow":
      return "Shadow (read only)";
    case "holdout":
      return "Comparison group (not asked)";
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

function pct(n: number, of: number): string {
  return of ? `${Math.round((n / of) * 100)}%` : "—";
}

/**
 * CRM → Settings → WhatsApp Auto-ask. A new number messaging the company
 * WhatsApp is asked for its details in two short steps, followed up with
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

  const [mode, setMode] = useState<Mode>("off");
  const [ownerId, setOwnerId] = useState("");
  const [templates, setTemplates] = useState<string[]>(["", "", ""]);
  const [gapHours, setGapHours] = useState(48);
  const [graceHours, setGraceHours] = useState(48);
  const [targetStatusId, setTargetStatusId] = useState("");
  const [fields, setFields] = useState<FieldId[]>([]);
  const [autoFill, setAutoFill] = useState<FieldId[]>([]);
  const [pilotPct, setPilotPct] = useState(100);
  const [intro, setIntro] = useState("");
  const [missingAsk, setMissingAsk] = useState("");
  const [thanks, setThanks] = useState("");
  const [holding, setHolding] = useState("");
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
      setMode(d.mode);
      setOwnerId(d.newLeadOwnerId ?? "");
      setTemplates(Array.from({ length: d.maxFollowUps }, (_, i) => d.templates[i] ?? ""));
      setGapHours(d.gapHours);
      setGraceHours(d.graceHours);
      setTargetStatusId(d.targetStatusId ?? "");
      setFields(d.fields);
      setAutoFill(d.autoFill);
      setPilotPct(d.pilotPct);
      setIntro(d.texts.intro);
      setMissingAsk(d.texts.missingAsk);
      setThanks(d.texts.thanks);
      setHolding(d.texts.holding);
    }
    setLoading(false);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  function toggle(list: FieldId[], id: FieldId, on: boolean): FieldId[] {
    return on ? Array.from(new Set([...list, id])) : list.filter((f) => f !== id);
  }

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
        mode,
        intro,
        missingAsk,
        thanks,
        holding,
        templates,
        gapHours,
        graceHours,
        targetStatusId: targetStatusId || null,
        fields,
        autoFill: autoFill.filter((f) => fields.includes(f)),
        pilotPct,
        newLeadOwnerId: ownerId || null,
      }),
    });
    const p = (await r.json().catch(() => ({}))) as { message?: string; warnings?: string[] };
    setBusy(false);
    if (!r.ok) {
      setError(p.message ?? "That didn't work.");
      return;
    }
    setNote(
      mode === "live"
        ? "Saved. New WhatsApp numbers will be asked for their details."
        : p.warnings?.length
          ? `Saved (${mode}). Before going live: ${p.warnings.join(" ")}`
          : `Saved (${mode}).`,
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
      answered?: number;
      moved?: number;
      stopped?: number;
      failed?: number;
      deferred?: number;
      breaker?: boolean;
      message?: string;
    };
    setBusy(false);
    if (!r.ok) {
      setRunResult(p.message ?? "That didn't work.");
      return;
    }
    setRunResult(
      p.note ??
        `Answers: ${p.answered ?? 0} · follow-ups sent: ${p.sent ?? 0} · moved: ${p.moved ?? 0} · stopped: ${p.stopped ?? 0} · failed: ${p.failed ?? 0} · waiting: ${p.deferred ?? 0}${p.breaker ? " · switched itself off after repeated failures" : ""}`,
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
  const opening = (s?.fieldOptions ?? []).filter((f) => f.opening && fields.includes(f.id)).map((f) => f.label.toLowerCase());
  const later = (s?.fieldOptions ?? []).filter((f) => !f.opening && fields.includes(f.id)).map((f) => f.label.toLowerCase());

  return (
    <div className="space-y-lg">
      <div className={card + " p-lg space-y-sm"}>
        <h3 className="text-h3 text-on-surface">WhatsApp auto-ask for details</h3>
        <p className="text-label-sm text-on-surface-variant">
          When a number DesGro has never seen messages the company WhatsApp, a lead is created with source <b>WA API</b>.
          Live, DesGro replies at once asking for their {opening.join(", ") || "details"}
          {later.length ? `, then — once they answer — their ${later.join(" and ")}` : ""}. It follows up with your
          approved templates every {days(gapHours)}, and if nobody answers, moves the lead to{" "}
          <b>{target?.label ?? "the stage you choose"}</b> {days(graceHours)} after the last one. Any reply stops the
          follow-ups. Details go onto the lead&apos;s blank fields (or wait as a suggestion for a counsellor, per field
          below); nothing a counsellor entered is ever replaced. It stops when someone on the team replies on WhatsApp,
          logs a call or changes the lead&apos;s stage. Existing leads are never asked, and only messages to the API number
          (not the Business-app number) are answered.
        </p>
        {s?.breakerNote && (
          <p className="text-label-sm text-error">
            <b>Switched itself off:</b> {s.breakerNote}
          </p>
        )}
        {!s?.providerIsCloud && (
          <p className="text-label-sm text-error">
            The WhatsApp provider is not the Cloud API, so nothing will be sent (CRM → Settings → WhatsApp Inbox). Shadow
            mode still works.
          </p>
        )}
        {note && <p className="text-label-sm text-primary">{note}</p>}
        {error && <p className="text-label-sm text-error">{error}</p>}
      </div>

      <div className={card + " p-lg space-y-md"}>
        <div className="space-y-sm">
          <h4 className="text-body-md font-semibold text-on-surface">Owner for new numbers</h4>
          <Field
            label="Assign every new lead from the API number to"
            hint={
              ownerId
                ? "Assigned the moment the lead is created, whatever the mode below — they get the lead's notifications, and the chat moves to them. Leads from the Business-app number are not assigned. Once the basics are in, the chat shows under “Need to Assign to L2” in the WhatsApp inbox until an L2 owns it."
                : "Nobody: new leads arrive unassigned, as before."
            }
          >
            <select value={ownerId} onChange={(e) => setOwnerId(e.target.value)} className={input + " max-w-sm"}>
              <option value="">— nobody —</option>
              {(s?.ownerOptions ?? []).map((o) => (
                <option key={o.userId} value={o.userId}>
                  {o.displayName} ({o.role.toUpperCase()})
                </option>
              ))}
              {ownerId && !(s?.ownerOptions ?? []).some((o) => o.userId === ownerId) && (
                <option value={ownerId}>No longer in the roster</option>
              )}
            </select>
          </Field>
          {s?.ownerProblem && <p className="text-label-sm text-error">{s.ownerProblem}</p>}
        </div>

        <div className="space-y-sm">
          <h4 className="text-body-md font-semibold text-on-surface">Mode</h4>
          {MODES.map((m) => (
            <label key={m.id} className="flex items-start gap-sm cursor-pointer">
              <input type="radio" name="wa-chase-mode" checked={mode === m.id} onChange={() => setMode(m.id)} className="mt-1" />
              <span>
                <span className="block text-body-md text-on-surface">{m.label}</span>
                <span className="block text-label-sm text-on-surface-variant">{m.hint}</span>
              </span>
            </label>
          ))}
          <Field
            label="Pilot: share of new numbers asked (live)"
            hint={
              pilotPct >= 100
                ? "Everyone."
                : `${pilotPct}% are asked; the rest are not messaged and kept as a comparison group. The same number always lands in the same group.`
            }
          >
            <input
              type="number"
              min={0}
              max={100}
              value={pilotPct}
              onChange={(e) => setPilotPct(Math.max(0, Math.min(100, Math.round(Number(e.target.value) || 0))))}
              className={input + " w-32"}
            />
          </Field>
        </div>

        <div className="space-y-sm">
          <h4 className="text-body-md font-semibold text-on-surface">Details</h4>
          <p className="text-label-sm text-on-surface-variant">
            The first three are asked at once; email and date of birth in one short follow-up after they answer. A
            detail that isn&apos;t filled automatically waits on the lead as a suggestion a counsellor accepts with one
            click. Start with only email and qualification filled automatically until shadow mode shows the others are
            read well.
          </p>
          <table className="text-body-md">
            <thead className="text-label-sm text-on-surface-variant">
              <tr>
                <th className="text-left pr-lg py-xs">Detail</th>
                <th className="text-left pr-lg py-xs">Ask for it</th>
                <th className="text-left pr-lg py-xs">Fill automatically</th>
              </tr>
            </thead>
            <tbody>
              {s?.fieldOptions.map((f) => (
                <tr key={f.id}>
                  <td className="pr-lg py-xs">{f.label}</td>
                  <td className="pr-lg py-xs">
                    <input
                      type="checkbox"
                      aria-label={`Ask for ${f.label}`}
                      checked={fields.includes(f.id)}
                      onChange={(e) => setFields((l) => toggle(l, f.id, e.target.checked))}
                    />
                  </td>
                  <td className="pr-lg py-xs">
                    <input
                      type="checkbox"
                      aria-label={`Fill ${f.label} automatically`}
                      disabled={!fields.includes(f.id)}
                      checked={fields.includes(f.id) && autoFill.includes(f.id)}
                      onChange={(e) => setAutoFill((l) => toggle(l, f.id, e.target.checked))}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="space-y-sm">
          <h4 className="text-body-md font-semibold text-on-surface">Follow-up templates</h4>
          <p className="text-label-sm text-on-surface-variant">
            After 24 hours WhatsApp only allows approved templates. Write and submit them in{" "}
            <Link href="/crm/templates" className="text-primary hover:underline">
              Templates
            </Link>
            ; once Meta approves them they appear here. A template may use <code className="font-mono">{"{{1}}"}</code> in
            its text for the candidate&apos;s first name (&quot;there&quot; until we know it), and no variable anywhere
            else (header or button link). Marketing templates count toward the contact limit (3 a week); utility ones
            don&apos;t.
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
                        ? `${chosen.category.toLowerCase()}${chosen.problem ? ` · can't be used: ${chosen.problem}` : ""}`
                        : i === 0
                          ? "Required to go live."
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
          <Field
            label="No reply: move the lead to"
            hint="Nobody has called these leads (a call stops the asks), so pick a stage that says so. Create it first in the Stages tab if it doesn't exist."
          >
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
          Leave a box blank to use the default shown. Merge fields: <code className="font-mono">{"{first_name}"}</code>,{" "}
          <code className="font-mono">{"{ask_list}"}</code> (numbered list of what the first message asks),{" "}
          <code className="font-mono">{"{example}"}</code>, <code className="font-mono">{"{missing_list}"}</code> (bulleted
          list of what is still missing), <code className="font-mono">{"{missing}"}</code> (the same, in a sentence) and{" "}
          <code className="font-mono">{"{privacy_link}"}</code> ({s?.privacyLink}). Have the Malayalam line proofread
          before going live.
        </p>
        <Field label="First message (sent at once)">
          <textarea rows={9} value={intro} onChange={(e) => setIntro(e.target.value)} placeholder={s?.defaults.intro} className={textarea} />
        </Field>
        <Field label="After their first answer, for what is still missing (once)">
          <textarea
            rows={3}
            value={missingAsk}
            onChange={(e) => setMissingAsk(e.target.value)}
            placeholder={s?.defaults.missingAsk}
            className={textarea}
          />
        </Field>
        <Field label="Thank-you (everything received)">
          <textarea rows={3} value={thanks} onChange={(e) => setThanks(e.target.value)} placeholder={s?.defaults.thanks} className={textarea} />
        </Field>
        <Field label="When they ask a question or send a voice note or file (once; the counsellor is notified)">
          <textarea rows={2} value={holding} onChange={(e) => setHolding(e.target.value)} placeholder={s?.defaults.holding} className={textarea} />
        </Field>
        <div className="flex flex-wrap items-center gap-sm">
          <button type="button" className={primary} disabled={busy} onClick={() => void save()}>
            Save
          </button>
          <button type="button" className={ghost} disabled={busy} onClick={() => void runNow()}>
            Run now
          </button>
          {runResult && <span className="text-label-sm text-on-surface-variant">{runResult}</span>}
        </div>
      </div>

      {st && (
        <div className={card + " p-lg space-y-sm"}>
          <h3 className="text-h3 text-on-surface">How well it reads</h3>
          <p className="text-label-sm text-on-surface-variant">
            <b>Shadow match</b>: of the shadow readings where the lead now has a value (normally typed by a counsellor),
            how many agree. <b>Changed by the team</b>: live fills a counsellor has since edited — the wrong-fill rate. Turn
            on &quot;Fill automatically&quot; for a detail once its match is 95% or better.
          </p>
          <table className="text-body-md">
            <thead className="text-label-sm text-on-surface-variant">
              <tr>
                <th className="text-left pr-lg py-xs">Detail</th>
                <th className="text-left pr-lg py-xs">Shadow match</th>
                <th className="text-left pr-lg py-xs">Filled live</th>
                <th className="text-left pr-lg py-xs">Changed by the team</th>
              </tr>
            </thead>
            <tbody>
              {s?.fieldOptions.map((f) => {
                const a = st.shadowAccuracy[f.id];
                const l = st.filled[f.id];
                return (
                  <tr key={f.id}>
                    <td className="pr-lg py-xs">{f.label}</td>
                    <td className="pr-lg py-xs">
                      {pct(a.matched, a.compared)} {a.compared ? <span className="text-on-surface-variant">({a.matched}/{a.compared})</span> : null}
                    </td>
                    <td className="pr-lg py-xs">{l.filled}</td>
                    <td className="pr-lg py-xs">
                      {l.changed} {l.filled ? <span className="text-on-surface-variant">({pct(l.changed, l.filled)})</span> : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className={card + " overflow-hidden"}>
        <div className="flex flex-wrap items-center justify-between gap-base px-lg py-md border-b border-outline-variant">
          <div>
            <h3 className="text-h3 text-on-surface">Recent</h3>
            {st && (
              <p className="text-label-sm text-on-surface-variant">
                {st.total} new numbers · {st.running} waiting · {st.replied} replied · {st.detailsCaptured} gave details ·{" "}
                {st.moved} moved (no reply) · {st.stopped} stopped · {st.failed} failed · {st.shadow} shadow ·{" "}
                {st.holdout} comparison group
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
                  <th className="text-left px-md py-sm">Filled</th>
                  <th className="text-left px-md py-sm">Suggested</th>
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
                    <td className="px-md py-sm text-label-sm">
                      {r.filledFields.filter((f) => f !== "under_18").join(", ") || "—"}
                    </td>
                    <td className="px-md py-sm text-label-sm">{r.suggestedFields.join(", ") || "—"}</td>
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
