"use client";

/**
 * "Leads straight from Meta": Settings → Lead Capture. Connect, compare with the
 * sheet, and switch over (src/lib/meta-direct-data.ts).
 */
import { useEffect, useState } from "react";
import type { DirectReport } from "@/lib/meta-direct-data";

const input = "w-full h-9 px-sm rounded-lg border border-outline-variant bg-surface text-body-sm text-on-surface";
const primary = "h-9 px-md rounded-lg bg-primary text-on-primary text-label-sm font-semibold disabled:opacity-60";
const secondary = "h-9 px-md rounded-lg border border-outline-variant text-label-sm text-on-surface disabled:opacity-60";
const when = (iso: string) =>
  new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
const MODE = { off: "Off", silent: "Comparing only", live: "On" } as const;

export function MetaDirectCard() {
  const [r, setR] = useState<DirectReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState("");
  const [token, setToken] = useState("");
  const [sure, setSure] = useState(false);

  useEffect(() => {
    let live = true;
    fetch("/api/crm/meta-direct")
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((d: DirectReport) => {
        if (!live) return;
        setR(d);
        setPage(d.config.pageId ?? d.suggestedPageId ?? "");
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
      const res = await fetch("/api/crm/meta-direct", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const d = await res.json().catch(() => null);
      if (!res.ok) {
        setError(d?.message ?? "That didn't work. Try again.");
        return;
      }
      setR(d as DirectReport);
      setDone(ok);
      setToken("");
      setSure(false);
    } catch {
      setError("Couldn't reach DesGro. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const mode = r?.config.mode ?? "off";
  const missing = r?.forms.reduce((n, f) => n + f.missing, 0) ?? 0;

  return (
    <div className="rounded-lg border border-outline-variant p-md space-y-md">
      <div>
        <div className="text-label-sm text-on-surface font-semibold">
          Leads straight from Meta {r && <span className={mode === "off" ? "text-on-surface-variant" : "text-on-surface"}>· {MODE[mode]}</span>}
        </div>
        <p className="text-label-sm text-on-surface-variant mt-[2px]">
          Reads your lead forms from Meta every five minutes, with Meta&apos;s own lead ID. It starts by comparing only: the sheet
          still brings every lead in, and this shows whether both have the same ones.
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
              void act({ action: "connect", pageId: page, token: token.trim() || null }, "Connected. The first check runs within five minutes.");
            }}
          >
            <label className="text-label-sm text-on-surface">
              Facebook Page ID
              <input className={input} inputMode="numeric" value={page} onChange={(e) => setPage(e.target.value)} />
            </label>
            <label className="text-label-sm text-on-surface">
              Token {r.hasToken && <span className="text-on-surface-variant">(saved; paste to replace)</span>}
              <input className={input} type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
            </label>
            <button className={secondary} disabled={busy || !page.trim() || (!token.trim() && !r.hasToken)}>Check and save</button>
          </form>

          {mode !== "off" && (
            <p className={`text-label-sm ${r.run?.error ? "text-error" : "text-on-surface-variant"}`}>
              {r.config.pageName ?? "Page"}:{" "}
              {r.run ? `last check ${when(r.run.at)}, ${r.run.forms} forms${r.run.error ? `. ${r.run.error}` : "."}` : "waiting for the first check."}
            </p>
          )}
          {r.run?.noAdNames && (
            <p className="text-label-sm text-on-surface">
              Meta isn&apos;t giving campaign names. Give the token access to the ad account, or new leads won&apos;t show their campaign.
            </p>
          )}

          {r.from && (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-label-sm text-on-surface">
                  <caption className="text-left font-semibold pb-xs">Leads since {when(r.from)}</caption>
                  <thead>
                    <tr className="text-left text-on-surface-variant border-b border-outline-variant">
                      <th className="py-xs pr-md font-medium">Form</th>
                      {["In Meta", "From sheet", "Direct", "Missing"].map((h) => (
                        <th key={h} className="py-xs pr-md font-medium text-right">{h}</th>
                      ))}
                      <th className="py-xs font-medium">Sheet tab</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.forms.map((f) => (
                      <tr key={f.formId} className="border-b border-outline-variant last:border-0">
                        <td className="py-xs pr-md">{f.name}</td>
                        {[f.meta, f.sheet, f.direct].map((n, i) => (
                          <td key={i} className="py-xs pr-md text-right tabular-nums">{n}</td>
                        ))}
                        <td className={`py-xs pr-md text-right tabular-nums ${f.missing ? "text-error font-semibold" : ""}`}>{f.missing}</td>
                        <td className="py-xs">{f.tab ?? "Not known yet"}</td>
                      </tr>
                    ))}
                    {r.forms.length === 0 && (
                      <tr>
                        <td colSpan={6} className="py-xs text-on-surface-variant">No form leads in this period.</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <p className="text-label-sm text-on-surface-variant">
                Missing means Meta has the lead but DesGro still doesn&apos;t after 30 minutes. New leads the sheet brought that Meta
                didn&apos;t show: <span className={r.sheetOnly ? "text-error font-semibold" : ""}>{r.sheetOnly}</span>.
              </p>
              {r.missing.length > 0 && (
                <details className="text-label-sm text-on-surface">
                  <summary className="cursor-pointer">Show the missing leads</summary>
                  <ul className="mt-xs space-y-[2px]">
                    {r.missing.map((m) => (
                      <li key={m.metaLeadId}>
                        {when(m.submittedAt)} · {m.form} · Meta ID {m.metaLeadId}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </>
          )}

          {r.config.pageId && r.hasToken && (
            <div className="space-y-sm">
              {mode === "silent" && r.run && !r.run.error && (
                <label className="flex items-start gap-sm text-label-sm text-on-surface">
                  <input type="checkbox" className="mt-[2px]" checked={sure} onChange={(e) => setSure(e.target.checked)} />
                  {missing + r.sheetOnly > 0
                    ? "I've looked at the differences above, and new leads should now come straight from Meta."
                    : "New leads should now come straight from Meta."}{" "}
                  The sheet can stay on as a backup; the same lead isn&apos;t added twice.
                </label>
              )}
              <div className="flex flex-wrap gap-sm">
                {mode === "silent" && r.run && !r.run.error && (
                  <button type="button" className={primary} disabled={busy || !sure} onClick={() => act({ action: "mode", mode: "live" }, "On. New leads now come straight from Meta.")}>
                    Bring leads in directly
                  </button>
                )}
                {mode !== "off" && (
                  <button type="button" className={secondary} disabled={busy} onClick={() => act({ action: "check_now" }, "Checked.")}>Check now</button>
                )}
                {mode !== "silent" && (
                  <button type="button" className={secondary} disabled={busy} onClick={() => act({ action: "mode", mode: "silent" }, "Comparing only. New leads come from the sheet.")}>
                    {mode === "live" ? "Go back to comparing only" : "Start comparing"}
                  </button>
                )}
                {mode !== "off" && (
                  <button type="button" className={secondary} disabled={busy} onClick={() => act({ action: "mode", mode: "off" }, "Off. DesGro no longer reads leads from Meta.")}>Turn off</button>
                )}
              </div>
              <button type="button" className="block text-label-sm text-error underline" disabled={busy} onClick={() => act({ action: "remove_token" }, "Token removed. The connection is off.")}>
                Remove token
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
