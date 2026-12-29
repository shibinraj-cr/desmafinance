"use client";

import { useEffect, useState } from "react";
import { AUTOMATION_LABEL, CHECKIN_ANSWER_LABEL, CHECKIN_BUTTON_ORDER, type CheckinAnswer, type ConsultantAutomation } from "@/lib/crm-lead-check";
import { AUTOMATION_DECIDED_EVENT } from "@/components/AutomationApprovalPrompt";
import type { AutomationConsultant } from "@/lib/crm-consultant-automations";
import type { LeadCheckSettingsView } from "@/lib/crm-lead-check-dashboard-data";

const DELAYS = [12, 24, 36, 48];
const input =
  "h-9 px-md rounded-lg border border-outline-variant bg-surface-container-lowest text-on-surface text-body-md w-full";

/**
 * Admin / Marketing Admin settings for the Lead Handling Check. Reads and
 * writes /api/crm/lead-check/settings; the server re-checks who may.
 */
export function LeadCheckSettings({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [view, setView] = useState<LeadCheckSettingsView | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [template, setTemplate] = useState("");
  const [delayHours, setDelayHours] = useState(24);
  const [thanks, setThanks] = useState<Record<CheckinAnswer, string>>({ satisfied: "", need_info: "", not_contacted: "" });
  const [callTask, setCallTask] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [testTo, setTestTo] = useState("");
  const [testing, setTesting] = useState(false);
  const [deciding, setDeciding] = useState<string | null>(null);
  const [consultantError, setConsultantError] = useState<string | null>(null);

  function load(v: LeadCheckSettingsView) {
    setView(v);
    setEnabled(v.config.enabled);
    setTemplate(v.config.template);
    setDelayHours(v.config.delayHours);
    setThanks(v.config.thanks);
    setCallTask(v.config.callTask);
  }

  useEffect(() => {
    fetch("/api/crm/lead-check/settings")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error())))
      .then(load)
      .catch(() => setMessage({ ok: false, text: "Couldn't load the settings." }));
  }, []);

  // An answer given in the pop-up updates the list here, and only the list: the
  // rest of the panel may hold unsaved edits.
  useEffect(() => {
    const refresh = () =>
      void fetch("/api/crm/lead-check/settings")
        .then((r) => (r.ok ? r.json() : null))
        .then((v: LeadCheckSettingsView | null) => v && setView((cur) => cur && { ...cur, consultants: v.consultants }))
        .catch(() => undefined);
    window.addEventListener(AUTOMATION_DECIDED_EVENT, refresh);
    return () => window.removeEventListener(AUTOMATION_DECIDED_EVENT, refresh);
  }, []);

  const chosen = view?.templates.find((t) => t.value === template);
  const problems = chosen ? chosen.problems : view ? ["No template with this name and language."] : [];
  const ready = !!view?.cloudReady && problems.length === 0;

  async function save() {
    if (enabled && !ready && !window.confirm("The template isn't ready, so every send will fail. Turn the check on anyway?")) return;
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch("/api/crm/lead-check/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled, template, delayHours, thanks, callTask }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.error?.message ?? body?.message ?? "Couldn't save.");
      load(body);
      setMessage({ ok: true, text: "Saved." });
      onSaved();
    } catch (e) {
      setMessage({ ok: false, text: e instanceof Error ? e.message : "Couldn't save." });
    } finally {
      setSaving(false);
    }
  }

  // Saved on the click, apart from the Save button: it must not carry along
  // half-edited wording from the rest of the panel.
  async function decide(userId: string, automation: ConsultantAutomation, decision: "on" | "off") {
    setDeciding(userId);
    setConsultantError(null);
    try {
      const res = await fetch("/api/crm/consultant-automations", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, automation, decision }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.error?.message ?? body?.message ?? "Couldn't save that.");
      setView((v) => v && { ...v, consultants: body.consultants });
    } catch (e) {
      setConsultantError(e instanceof Error ? e.message : "Couldn't save that.");
    } finally {
      setDeciding(null);
    }
  }

  async function sendTest() {
    setTesting(true);
    setMessage(null);
    try {
      const res = await fetch("/api/crm/lead-check/settings/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to: testTo, template }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.error?.message ?? body?.message ?? "Couldn't send.");
      setMessage({ ok: !!body?.ok, text: body?.detail ?? (body?.ok ? "Sent." : "WhatsApp refused it.") });
    } catch (e) {
      setMessage({ ok: false, text: e instanceof Error ? e.message : "Couldn't send." });
    } finally {
      setTesting(false);
    }
  }

  return (
    <section className="rounded-xl border border-outline-variant bg-surface-container-lowest p-lg flex flex-col gap-md">
      <div className="flex items-center justify-between gap-sm">
        <h3 className="text-body-lg font-semibold text-on-surface">Settings</h3>
        <button type="button" onClick={onClose} className="material-symbols-outlined text-on-surface-variant" aria-label="Close settings">
          close
        </button>
      </div>

      {!view ? (
        <div className="text-body-md text-on-surface-variant">{message?.text ?? "Loading…"}</div>
      ) : (
        <>
          <label className="flex items-start gap-sm cursor-pointer">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="mt-[3px] h-4 w-4" />
            <span>
              <span className="text-body-md font-semibold text-on-surface">Send the check-in</span>
              <span className="block text-caption text-on-surface-variant">
                Turning it on starts from now: only leads assigned after that are asked, never the backlog.
                {view.config.enabled && view.config.since && ` On since ${new Date(view.config.since).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}.`}
              </span>
            </span>
          </label>

          <Consultants list={view.consultants} busyId={deciding} error={consultantError} onDecide={decide} />

          <div className="grid grid-cols-1 md:grid-cols-2 gap-md">
            <label className="flex flex-col gap-xs">
              <span className="text-label-sm text-on-surface-variant">WhatsApp template</span>
              <select value={template} onChange={(e) => setTemplate(e.target.value)} className={input}>
                {!chosen && <option value={template}>{template} (not found)</option>}
                {view.templates.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label} — {t.problems.length === 0 ? "ready" : t.status.toLowerCase()}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-xs">
              <span className="text-label-sm text-on-surface-variant">Send after assignment</span>
              <select value={delayHours} onChange={(e) => setDelayHours(Number(e.target.value))} className={input}>
                {[...new Set([...DELAYS, delayHours])]
                  .sort((a, b) => a - b)
                  .map((h) => (
                    <option key={h} value={h}>
                      {h} hours
                    </option>
                  ))}
              </select>
            </label>
          </div>

          {!view.cloudReady && (
            <p className="text-caption text-red-700 bg-red-50 rounded-lg px-sm py-xs">
              WhatsApp isn&apos;t on the Cloud API, so the check can&apos;t send anything.
            </p>
          )}
          {problems.length > 0 ? (
            <ul className="text-caption text-amber-900 bg-amber-50 rounded-lg px-md py-sm list-disc pl-lg">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          ) : (
            <p className="text-caption text-green-700">The template is approved and fits: {"{{1}}"} candidate&apos;s first name, {"{{2}}"} consultant&apos;s first name, three quick-reply buttons.</p>
          )}

          <div className="flex flex-col gap-sm">
            <span className="text-label-sm text-on-surface-variant">
              Thank-you reply after each button. {"{first_name}"} is the candidate, {"{consultant}"} the consultant.
            </span>
            {CHECKIN_BUTTON_ORDER.map((a) => (
              <label key={a} className="flex flex-col gap-xs">
                <span className="text-label-sm font-semibold text-on-surface">{CHECKIN_ANSWER_LABEL[a]}</span>
                <textarea
                  value={thanks[a]}
                  onChange={(e) => setThanks((t) => ({ ...t, [a]: e.target.value }))}
                  rows={2}
                  maxLength={1000}
                  className="px-md py-sm rounded-lg border border-outline-variant bg-surface-container-lowest text-on-surface text-body-md"
                />
              </label>
            ))}
          </div>

          <label className="flex items-start gap-sm cursor-pointer">
            <input type="checkbox" checked={callTask} onChange={(e) => setCallTask(e.target.checked)} className="mt-[3px] h-4 w-4" />
            <span>
              <span className="text-body-md font-semibold text-on-surface">“Not contacted” creates a call task</span>
              <span className="block text-caption text-on-surface-variant">A high-priority “Call now” task for the consultant, due in an hour.</span>
            </span>
          </label>

          <div className="flex flex-wrap items-center gap-sm">
            <button
              type="button"
              disabled={saving}
              onClick={save}
              className="h-9 px-lg rounded-lg bg-primary text-on-primary text-label-sm font-semibold disabled:opacity-50"
            >
              {saving ? "Saving…" : "Save"}
            </button>
            <span className="flex-1" />
            <input
              value={testTo}
              onChange={(e) => setTestTo(e.target.value)}
              placeholder="+91 98xxxxxxxx"
              className="h-9 px-md rounded-lg border border-outline-variant bg-surface-container-lowest text-body-md w-[180px]"
            />
            <button
              type="button"
              disabled={testing || !testTo.trim() || !view.cloudReady}
              onClick={sendTest}
              className="h-9 px-md rounded-lg border border-outline-variant text-label-sm font-semibold disabled:opacity-50"
              title="Sends the check-in to this number. Tap a button on it to get the thank-you. It shows in the Inbox but is never counted on this dashboard."
            >
              {testing ? "Sending…" : "Send me a test"}
            </button>
          </div>
          {message && <p className={"text-caption " + (message.ok ? "text-green-700" : "text-red-700")}>{message.text}</p>}
        </>
      )}
    </section>
  );
}

const AUTOMATIONS: ConsultantAutomation[] = ["intro", "leadCheck"];

/** Every L2 consultant and which automated messages go to their candidates. L1s get neither, so they aren't listed. */
function Consultants({
  list,
  busyId,
  error,
  onDecide,
}: {
  list: AutomationConsultant[];
  busyId: string | null;
  error: string | null;
  onDecide: (userId: string, automation: ConsultantAutomation, decision: "on" | "off") => void;
}) {
  return (
    <div className="flex flex-col gap-xs">
      <div className="text-body-md font-semibold text-on-surface">L2 consultants</div>
      <p className="text-caption text-on-surface-variant">
        The WhatsApp intro goes out when a lead is assigned, Lead Check after the delay below. Saves as you click. L1 and inactive
        consultants never get either.
      </p>
      {list.length === 0 ? (
        <p className="text-body-md text-on-surface-variant">No L2 consultants on the Team Roster.</p>
      ) : (
        <ul className="rounded-lg border border-outline-variant divide-y divide-outline-variant">
          {list.map((c) => (
            <li key={c.userId} className="flex flex-wrap items-center gap-x-lg gap-y-sm px-md py-sm">
              <span className={"text-body-md flex-1 min-w-[140px] " + (c.active ? "text-on-surface" : "text-on-surface-variant")}>{c.name}</span>
              {!c.active ? (
                <span className="text-caption text-on-surface-variant">Inactive, nothing is sent</span>
              ) : (
                <div className="flex flex-wrap items-center gap-x-lg gap-y-sm">
                  {AUTOMATIONS.map((a) => (
                    <span key={a} className="inline-flex items-center gap-sm">
                      <span className="text-caption text-on-surface-variant">
                        {AUTOMATION_LABEL[a]}
                        {c[a] === "pending" && <span className="block font-semibold text-amber-900">Not decided</span>}
                      </span>
                      <span role="group" aria-label={`${AUTOMATION_LABEL[a]} for ${c.name}`} className="inline-flex rounded-lg border border-outline-variant overflow-hidden">
                        {(["on", "off"] as const).map((d) => (
                          <button
                            key={d}
                            type="button"
                            disabled={busyId !== null}
                            aria-pressed={c[a] === d}
                            onClick={() => c[a] !== d && onDecide(c.userId, a, d)}
                            className={
                              "h-8 px-md text-label-sm font-semibold disabled:opacity-60 " +
                              (c[a] === d ? "bg-primary text-on-primary" : "text-on-surface-variant")
                            }
                          >
                            {d === "on" ? "On" : "Off"}
                          </button>
                        ))}
                    </span>
                  </span>
                ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && <p className="text-caption text-red-700">{error}</p>}
    </div>
  );
}
