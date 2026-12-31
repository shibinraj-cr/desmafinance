"use client";

/**
 * "Send to Meta": Settings → Lead Capture. Where to send, on/off, and what has
 * gone (src/lib/meta-capi-data.ts).
 */
import { useEffect, useState } from "react";
import type { CapiReport } from "@/lib/meta-capi-data";
import { MILESTONE_INFO } from "@/lib/meta-capi";

const input = "w-full h-9 px-sm rounded-lg border border-outline-variant bg-surface text-body-sm text-on-surface";
const primary = "h-9 px-md rounded-lg bg-primary text-on-primary text-label-sm font-semibold disabled:opacity-60";
const secondary = "h-9 px-md rounded-lg border border-outline-variant text-label-sm text-on-surface disabled:opacity-60";
const when = (iso: string) =>
  new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });

export function MetaCapiCard() {
  const [r, setR] = useState<CapiReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dataset, setDataset] = useState("");
  const [token, setToken] = useState("");
  const [privacy, setPrivacy] = useState(false);
  const [testLead, setTestLead] = useState("");
  const [testCode, setTestCode] = useState("");

  useEffect(() => {
    let live = true;
    fetch("/api/crm/meta-capi")
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((d: CapiReport) => {
        if (!live) return;
        setR(d);
        setDataset(d.config.datasetId ?? "");
      })
      .catch(() => live && setError("Couldn't load this card. Reload the page to try again."));
    return () => {
      live = false;
    };
  }, []);

  async function act(body: Record<string, unknown>, ok: string): Promise<void> {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const res = await fetch("/api/crm/meta-capi", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const d = await res.json().catch(() => null);
      if (!res.ok) {
        setError(d?.message ?? "That didn't work. Try again.");
        return;
      }
      setR(d as CapiReport);
      setDone(ok);
      setToken("");
    } catch {
      setError("Couldn't reach DesGro. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const ready = !!r?.config.datasetId && !!r.hasToken;
  const on = !!r?.config.enabled;

  return (
    <div className="rounded-lg border border-outline-variant p-md space-y-md">
      <div>
        <div className="text-label-sm text-on-surface font-semibold">
          Send to Meta {r && <span className={on ? "text-on-surface" : "text-on-surface-variant"}>· {on ? "On" : "Off"}</span>}
        </div>
        <p className="text-label-sm text-on-surface-variant mt-[2px]">
          Tells Meta which form leads went further, so its ads can look for more like them. Each message holds only Meta&apos;s
          own lead ID, the step and the time. Never a name, phone, email or note. Only leads with a Meta lead ID that arrive
          after you turn this on are sent.
        </p>
      </div>

      {error && <p role="alert" className="text-label-sm text-error">{error}</p>}
      {done && <p role="status" className="text-label-sm text-on-surface font-semibold">{done}</p>}
      {!r && !error && <p className="text-label-sm text-on-surface-variant">Loading…</p>}

      {r && (
        <>
          <form
            className="grid gap-sm sm:grid-cols-[1fr_1fr_auto] sm:items-end"
            onSubmit={(e) => {
              e.preventDefault();
              void act({ action: "connect", datasetId: dataset, token: token.trim() || null }, "Saved.");
            }}
          >
            <label className="text-label-sm text-on-surface">
              Dataset ID
              <input className={input} inputMode="numeric" value={dataset} onChange={(e) => setDataset(e.target.value)} />
            </label>
            <label className="text-label-sm text-on-surface">
              Token {r.hasToken && <span className="text-on-surface-variant">(saved; paste to replace)</span>}
              <input className={input} type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
            </label>
            <button className={secondary} disabled={busy || !dataset.trim()}>Save</button>
          </form>

          {ready && (
            <details className="text-label-sm text-on-surface">
              <summary className="cursor-pointer">Send a test event</summary>
              <p className="text-on-surface-variant my-xs">
                Use a test lead from Meta&apos;s Lead Ads Testing Tool, not a real candidate, and the code from Events Manager → Test events.
              </p>
              <form
                className="grid gap-sm sm:grid-cols-[1fr_1fr_auto] sm:items-end"
                onSubmit={(e) => {
                  e.preventDefault();
                  void act({ action: "test", metaLeadId: testLead, testCode }, "Meta accepted the test. Check it in Events Manager → Test events.");
                }}
              >
                <label>
                  Test lead ID
                  <input className={input} inputMode="numeric" value={testLead} onChange={(e) => setTestLead(e.target.value)} />
                </label>
                <label>
                  Test code
                  <input className={input} value={testCode} onChange={(e) => setTestCode(e.target.value)} />
                </label>
                <button className={secondary} disabled={busy || !testLead.trim() || !testCode.trim()}>Send test</button>
              </form>
            </details>
          )}

          {on ? (
            <button type="button" className={secondary} disabled={busy} onClick={() => act({ action: "pause" }, "Paused. Nothing more is sent.")}>
              Pause sending
            </button>
          ) : (
            ready && (
              <div className="space-y-sm">
                <label className="flex items-start gap-sm text-label-sm text-on-surface">
                  <input type="checkbox" className="mt-[2px]" checked={privacy} onChange={(e) => setPrivacy(e.target.checked)} />
                  Our privacy policy and the Meta lead form now say we share enquiry progress with Meta.
                </label>
                <button type="button" className={primary} disabled={busy || !privacy} onClick={() => act({ action: "turn_on", privacyUpdated: true }, "On. The first events go within the hour.")}>
                  Turn on sending
                </button>
              </div>
            )
          )}
          {r.hasToken && (
            <button type="button" className="block text-label-sm text-error underline" disabled={busy} onClick={() => act({ action: "remove_token" }, "Token removed. Sending is off.")}>
              Remove token
            </button>
          )}

          {r.run && (
            <p className={`text-label-sm ${r.run.error ? "text-error" : "text-on-surface-variant"}`}>
              Last run {when(r.run.at)}: {r.run.sent} sent{r.run.error ? `. ${r.run.error}` : "."}
            </p>
          )}
          {r.config.liveSince && (
            <div className="overflow-x-auto">
              <table className="w-full text-label-sm text-on-surface">
                <caption className="text-left font-semibold pb-xs">Since {when(r.config.liveSince)}</caption>
                <thead>
                  <tr className="text-left text-on-surface-variant border-b border-outline-variant">
                    <th className="py-xs pr-md font-medium">Step</th>
                    {["Sent", "Waiting", "Refused", "Too late", "Not shared"].map((h) => (
                      <th key={h} className="py-xs pr-md font-medium text-right">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {r.steps.map((s) => (
                    <tr key={s.milestone} className="border-b border-outline-variant last:border-0">
                      <td className="py-xs pr-md">{MILESTONE_INFO[s.milestone].label}</td>
                      {[s.sent, s.pending, s.failed, s.expired, s.withheld].map((n, i) => (
                        <td key={i} className="py-xs pr-md text-right tabular-nums">{n}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {r.lastFailure && <p className="text-label-sm text-error">Last refusal: {r.lastFailure}</p>}
        </>
      )}
    </div>
  );
}
