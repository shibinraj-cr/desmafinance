"use client";

import { useEffect, useState } from "react";
import { MetaRotationCard } from "./meta-rotation";
import { QualifiedCard } from "./qualified";
import { MetaCapiCard } from "./meta-capi";
import { MetaDirectCard } from "./meta-direct";

type Source = {
  key: string;
  label: string;
  sourceCode: string;
  nameColumns: string[];
  emailColumns: string[];
  phoneColumns: string[];
  leadCount: number;
  lastSyncAt: string | null;
  /** Last time this sheet reached us AT ALL — including with nothing to send. */
  lastContactAt: string | null;
  lastContact: { rows: number; inserted: number; reInquiries: number; skipped: number; errorRows: number; campaign: string | null } | null;
  verdict: "ok" | "idle" | "stale" | "rejected" | "never";
  verdictNote: string;
};
type Rejection = { at: string; reason: string; count: number };
type Batch = {
  id: string;
  fileName: string | null;
  totalRows: number;
  insertedRows: number;
  duplicateRows: number;
  errorRows: number;
  createdAt: string;
};
type Route = { source: string; campaign: string; assigneeUserId: string; serviceId: string | null };
type RouteOptions = {
  bdes: { userId: string; displayName: string; role: string }[];
  services: { id: string; name: string }[];
  /** Tab names each source has sent, newest first. */
  tabs: Record<string, string[]>;
};
type Data = {
  webhookUrl: string;
  secret: string | null;
  secretSet: boolean;
  envFallback: boolean;
  sources: Source[];
  appsScript: string;
  recentBatches: Batch[];
  rejected: Rejection | null;
  dateFloor: string | null;
  routes: Route[];
  routeOptions: RouteOptions;
};

const card = "bg-surface-container-lowest border border-outline-variant rounded-xl shadow-sm";
const btn = "h-9 px-md rounded-lg text-label-sm font-semibold transition disabled:opacity-60";
const primary = btn + " bg-primary text-on-primary hover:bg-primary-container";
const ghost = btn + " border border-outline-variant text-on-surface-variant hover:bg-surface-container-low";

// A sheet that is talking to us but being turned away is the loudest state
// here: it is the one failure an admin can fix from this page in ten seconds.
const VERDICT: Record<Source["verdict"], { dot: string; text: string; tone: "bad" | "warn" | "good" | "muted" }> = {
  ok: { dot: "bg-green-500", text: "Importing", tone: "good" },
  idle: { dot: "bg-green-500", text: "Connected — nothing new", tone: "good" },
  stale: { dot: "bg-red-500", text: "Not calling in", tone: "bad" },
  rejected: { dot: "bg-red-500", text: "Rejected — wrong secret", tone: "bad" },
  never: { dot: "bg-outline", text: "Never connected", tone: "muted" },
};

function fmt(iso: string) {
  const d = new Date(iso);
  const M = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${String(d.getDate()).padStart(2, "0")} ${M[d.getMonth()]} ${String(d.getFullYear()).slice(2)}, ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
function rel(iso: string) {
  const s = Math.max(1, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return s + "s ago";
  const m = Math.round(s / 60);
  if (m < 60) return m + "m ago";
  const h = Math.round(m / 60);
  if (h < 24) return h + "h ago";
  return Math.round(h / 24) + "d ago";
}

export function IntegrationsCard() {
  const [data, setData] = useState<Data | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [showScript, setShowScript] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [draft, setDraft] = useState<Route>({ source: "meta", campaign: "", assigneeUserId: "", serviceId: null });
  const [routeError, setRouteError] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    const r = await fetch("/api/crm/integrations");
    if (r.ok) setData((await r.json()) as Data);
    setLoading(false);
  }
  useEffect(() => {
    void load();
  }, []);

  async function generate(regen: boolean) {
    if (regen && !confirm("Regenerate the secret? Existing sheets stop syncing until you update CRM_WEBHOOK_SECRET in each Apps Script.")) return;
    setBusy(true);
    const r = await fetch("/api/crm/integrations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "generate" }),
    });
    setBusy(false);
    if (r.ok) {
      setReveal(true);
      await load();
    }
  }
  async function floor(action: "set_floor" | "clear_floor") {
    if (
      action === "set_floor" &&
      !confirm(
        "Import only leads received from now on?\n\nAnything already sitting in the spreadsheets — including the backlog from an outage — will be skipped, not imported. You can clear this later.",
      )
    )
      return;
    if (action === "clear_floor" && !confirm("Remove the cut-off? The sheets will be free to send older rows again.")) return;
    setBusy(true);
    await fetch("/api/crm/integrations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action }),
    });
    setBusy(false);
    await load();
  }

  async function saveRoutes(routes: Route[]): Promise<boolean> {
    setBusy(true);
    setRouteError(null);
    const r = await fetch("/api/crm/integrations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "set_routes", routes }),
    });
    setBusy(false);
    if (!r.ok) {
      const body = (await r.json().catch(() => null)) as { error?: string; message?: string } | null;
      setRouteError(body?.message ?? body?.error ?? "Could not save the rule.");
      return false;
    }
    await load();
    return true;
  }
  async function addRoute() {
    if (!data) return;
    const campaign = draft.campaign.trim();
    if (!draft.assigneeUserId) {
      setRouteError("Pick a consultant.");
      return;
    }
    const who = data.routeOptions.bdes.find((b) => b.userId === draft.assigneeUserId)?.displayName ?? "this consultant";
    // A blank tab = every tab of the source; a rule for a named tab still wins over it.
    const what = campaign
      ? `every new lead from the tab "${campaign}"`
      : `every new ${draft.source} lead, from any tab that has no rule of its own,`;
    const rrNote =
      !campaign && draft.source === "meta" ? " This also takes over from the Meta round-robin, which will have nothing left to share." : "";
    if (
      !confirm(
        `From now on, ${what} will be assigned to ${who}, and so will a repeat enquiry on a lead that has no active owner or was in Re-marketing or Not Eligible.${rrNote} Save?`,
      )
    )
      return;
    if (await saveRoutes([...data.routes, { ...draft, campaign }])) {
      setDraft({ source: draft.source, campaign: "", assigneeUserId: "", serviceId: null });
    }
  }
  async function removeRoute(i: number) {
    if (!data) return;
    const r = data.routes[i];
    const msg = r.campaign
      ? `Stop auto-assigning leads from "${r.campaign}"? New leads from that tab will arrive unassigned.`
      : `Stop auto-assigning all ${r.source} leads? New ${r.source} leads will follow the other rules, or the round-robin, or arrive unassigned.`;
    if (!confirm(msg)) return;
    await saveRoutes(data.routes.filter((_, j) => j !== i));
  }

  function copy(text: string, what: string) {
    navigator.clipboard?.writeText(text);
    setCopied(what);
    setTimeout(() => setCopied((c) => (c === what ? null : c)), 1500);
  }

  return (
    <section className={card + " p-lg space-y-md"}>
      <div className="flex items-center justify-between gap-base">
        <div>
          <h3 className="text-h3 text-on-surface">Lead capture (Google Sheets → CRM)</h3>
          <p className="text-label-sm text-on-surface-variant">
            Auto-import leads from spreadsheets. Configure once here, then paste the script into each sheet.
          </p>
        </div>
        <span className="material-symbols-outlined text-on-surface-variant" style={{ fontSize: 28 }}>
          sync_alt
        </span>
      </div>

      {loading && <p className="text-body-md text-on-surface-variant">Loading…</p>}

      {data?.rejected && data.rejected.count > 0 && (
        <div className="rounded-lg border border-error/40 bg-error-container/40 p-md">
          <div className="flex items-start gap-xs">
            <span className="material-symbols-outlined text-error" style={{ fontSize: 20 }}>error</span>
            <div className="text-body-md text-on-surface">
              <span className="font-semibold">Leads are being turned away.</span>{" "}
              {data.rejected.reason === "invalid_secret" ? (
                <>
                  A spreadsheet has called {data.rejected.count.toLocaleString()} time
                  {data.rejected.count === 1 ? "" : "s"} with the wrong secret — most recently {rel(data.rejected.at)}. Copy
                  the secret below into <span className="font-mono">CRM_WEBHOOK_SECRET</span> in each sheet&apos;s Apps Script
                  (Project Settings → Script properties), then run <span className="font-mono">selfTest</span> there.
                </>
              ) : (
                <>
                  A spreadsheet is calling but no webhook secret is set here ({data.rejected.count.toLocaleString()} call
                  {data.rejected.count === 1 ? "" : "s"}, most recently {rel(data.rejected.at)}). Generate one below and paste
                  it into each sheet.
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {data && (
        <>
          {/* Webhook URL */}
          <div>
            <div className="text-label-sm text-on-surface-variant mb-xs">Webhook URL</div>
            <div className="flex items-center gap-base">
              <input readOnly value={data.webhookUrl} className="flex-1 h-9 px-md rounded-lg border border-outline-variant bg-surface-container-low text-body-md font-mono" />
              <button className={ghost} onClick={() => copy(data.webhookUrl, "url")}>
                {copied === "url" ? "Copied" : "Copy"}
              </button>
            </div>
          </div>

          {/* Secret */}
          <div>
            <div className="text-label-sm text-on-surface-variant mb-xs flex items-center gap-xs">
              Webhook secret
              {data.secretSet ? (
                <span className="px-xs py-[1px] rounded-full text-[10px] font-bold bg-green-100 text-green-800">SET</span>
              ) : data.envFallback ? (
                <span className="px-xs py-[1px] rounded-full text-[10px] font-bold bg-blue-100 text-blue-800">USING ENV VAR</span>
              ) : (
                <span className="px-xs py-[1px] rounded-full text-[10px] font-bold bg-amber-100 text-amber-800">NOT SET</span>
              )}
            </div>
            {data.secret ? (
              <div className="flex items-center gap-base">
                <input
                  readOnly
                  value={reveal ? data.secret : "•".repeat(Math.min(28, data.secret.length))}
                  className="flex-1 h-9 px-md rounded-lg border border-outline-variant bg-surface-container-low text-body-md font-mono"
                />
                <button className={ghost} onClick={() => setReveal((v) => !v)}>{reveal ? "Hide" : "Reveal"}</button>
                <button className={ghost} onClick={() => copy(data.secret!, "secret")}>{copied === "secret" ? "Copied" : "Copy"}</button>
                <button className={ghost} disabled={busy} onClick={() => generate(true)}>Regenerate</button>
              </div>
            ) : (
              <div className="flex items-center gap-base">
                <p className="text-body-md text-on-surface-variant flex-1">
                  {data.envFallback
                    ? "An env-var secret is active. Generate one here to manage it in-app instead."
                    : "No secret yet — generate one, then paste it into each sheet's Apps Script."}
                </p>
                <button className={primary} disabled={busy} onClick={() => generate(false)}>
                  {busy ? "Generating…" : "Generate secret"}
                </button>
              </div>
            )}
          </div>

          {/* Sources */}
          <div>
            <div className="text-label-sm text-on-surface-variant mb-xs">Sources &amp; column mapping</div>
            <div className="rounded-lg border border-outline-variant overflow-hidden">
              <table className="w-full text-label-sm">
                <thead className="bg-surface-container-low text-on-surface-variant">
                  <tr className="text-left">
                    <th className="px-md py-xs">CRM_SOURCE</th>
                    <th className="px-md py-xs">CRM source</th>
                    <th className="px-md py-xs">Status</th>
                    <th className="px-md py-xs">Name / Email / Phone columns</th>
                  </tr>
                </thead>
                <tbody>
                  {data.sources.map((s) => (
                    <tr key={s.key} className="border-t border-outline-variant/60">
                      <td className="px-md py-xs font-mono">{s.key}</td>
                      <td className="px-md py-xs">{s.label}</td>
                      <td className="px-md py-xs align-top">
                        <span className="inline-flex items-center gap-xs whitespace-nowrap">
                          <span className={"h-2 w-2 rounded-full " + VERDICT[s.verdict].dot} />
                          <span
                            className={
                              "font-medium " + (VERDICT[s.verdict].tone === "bad" ? "text-error" : "text-on-surface")
                            }
                          >
                            {VERDICT[s.verdict].text}
                          </span>
                          {s.lastContactAt && (
                            <span className="text-on-surface-variant">· heard from {rel(s.lastContactAt)}</span>
                          )}
                        </span>
                        <div className="text-on-surface-variant mt-[2px] whitespace-nowrap">
                          {s.leadCount.toLocaleString()} leads
                          {s.lastSyncAt ? <> · last import {rel(s.lastSyncAt)}</> : <> · never imported</>}
                        </div>
                        {s.verdict !== "ok" && s.verdict !== "idle" && (
                          <div className="mt-xs max-w-[34rem] whitespace-normal text-on-surface-variant">{s.verdictNote}</div>
                        )}
                      </td>
                      <td className="px-md py-xs text-on-surface-variant">
                        {s.nameColumns.join(", ")} · {s.emailColumns.join(", ")} · {s.phoneColumns.join(", ")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Import cut-off */}
          <div className="rounded-lg border border-outline-variant p-md">
            <div className="flex items-start justify-between gap-base">
              <div className="flex-1">
                <div className="text-label-sm text-on-surface font-semibold">Import cut-off</div>
                {data.dateFloor ? (
                  <p className="text-label-sm text-on-surface-variant mt-[2px]">
                    Only leads dated after <span className="font-medium text-on-surface">{fmt(data.dateFloor)}</span> are
                    imported. Older rows are skipped even if a sheet sends them — so repairing a broken sheet cannot drag
                    its backlog in.
                  </p>
                ) : (
                  <p className="text-label-sm text-on-surface-variant mt-[2px]">
                    No cut-off: whatever the sheets send is imported. Set one before reconnecting a sheet that has been
                    down, so its backlog stays out.
                  </p>
                )}
              </div>
              {data.dateFloor ? (
                <button className={ghost} disabled={busy} onClick={() => void floor("clear_floor")}>
                  Remove cut-off
                </button>
              ) : (
                <button className={ghost} disabled={busy} onClick={() => void floor("set_floor")}>
                  Only import from now
                </button>
              )}
            </div>
          </div>

          {/* Auto-assign by tab */}
          <div className="rounded-lg border border-outline-variant p-md space-y-sm">
            <div>
              <div className="text-label-sm text-on-surface font-semibold">Auto-assign by tab</div>
              <p className="text-label-sm text-on-surface-variant mt-[2px]">
                Every new lead from a listed tab is assigned to its consultant as soon as it arrives. If the candidate is
                already in the CRM, their existing lead moves to the consultant when nobody owns it, when its owner is no
                longer an active BDE, or when it was in Re-marketing or Not Eligible. Otherwise it stays with the BDE working
                it. The service is only filled in where the lead has none. Leave the tab blank to send every lead from
                that source to one consultant; a rule for a named tab still wins over it.
              </p>
            </div>

            {data.routes.length > 0 && (
              <div className="rounded-lg border border-outline-variant overflow-x-auto">
                <table className="w-full text-label-sm">
                  <thead className="bg-surface-container-low text-on-surface-variant">
                    <tr className="text-left">
                      <th className="px-md py-xs">Source</th>
                      <th className="px-md py-xs">Tab</th>
                      <th className="px-md py-xs">Assign to</th>
                      <th className="px-md py-xs">Service</th>
                      <th className="px-md py-xs" />
                    </tr>
                  </thead>
                  <tbody>
                    {data.routes.map((r, i) => {
                      const bde = data.routeOptions.bdes.find((b) => b.userId === r.assigneeUserId);
                      const svc = data.routeOptions.services.find((x) => x.id === r.serviceId);
                      return (
                        <tr key={r.source + "|" + r.campaign} className="border-t border-outline-variant/60">
                          <td className="px-md py-xs font-mono">{r.source}</td>
                          <td className="px-md py-xs break-words">
                            {r.campaign || <span className="italic text-on-surface-variant">All tabs</span>}
                          </td>
                          <td className="px-md py-xs">
                            {bde ? (
                              bde.displayName
                            ) : (
                              <span className="text-error">Not an active L1/L2 any more — leads arrive unassigned</span>
                            )}
                          </td>
                          <td className="px-md py-xs text-on-surface-variant">{r.serviceId ? (svc?.name ?? "Inactive service") : "—"}</td>
                          <td className="px-md py-xs text-right">
                            <button className={ghost} disabled={busy} onClick={() => void removeRoute(i)}>
                              Remove
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <div className="grid gap-sm sm:grid-cols-[7rem_1fr_12rem_10rem_auto] items-end">
              <label className="text-label-sm text-on-surface-variant">
                Source
                <select
                  className="mt-[2px] w-full h-9 px-xs rounded-lg border border-outline-variant bg-surface-container-lowest text-body-md"
                  value={draft.source}
                  onChange={(e) => setDraft({ ...draft, source: e.target.value })}
                >
                  {data.sources.map((s) => (
                    <option key={s.key} value={s.key}>
                      {s.key}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-label-sm text-on-surface-variant">
                Tab name (optional)
                <input
                  list="sheet-route-tabs"
                  className="mt-[2px] w-full h-9 px-md rounded-lg border border-outline-variant bg-surface-container-lowest text-body-md"
                  placeholder="Blank = all tabs, or pick / type a tab"
                  value={draft.campaign}
                  onChange={(e) => setDraft({ ...draft, campaign: e.target.value })}
                />
                <datalist id="sheet-route-tabs">
                  {(data.routeOptions.tabs[draft.source] ?? []).map((t) => (
                    <option key={t} value={t} />
                  ))}
                </datalist>
              </label>
              <label className="text-label-sm text-on-surface-variant">
                Assign to
                <select
                  className="mt-[2px] w-full h-9 px-xs rounded-lg border border-outline-variant bg-surface-container-lowest text-body-md"
                  value={draft.assigneeUserId}
                  onChange={(e) => setDraft({ ...draft, assigneeUserId: e.target.value })}
                >
                  <option value="">Choose consultant…</option>
                  {data.routeOptions.bdes.map((b) => (
                    <option key={b.userId} value={b.userId}>
                      {b.displayName} ({b.role.toUpperCase()})
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-label-sm text-on-surface-variant">
                Service
                <select
                  className="mt-[2px] w-full h-9 px-xs rounded-lg border border-outline-variant bg-surface-container-lowest text-body-md"
                  value={draft.serviceId ?? ""}
                  onChange={(e) => setDraft({ ...draft, serviceId: e.target.value || null })}
                >
                  <option value="">Leave blank</option>
                  {data.routeOptions.services.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.name}
                    </option>
                  ))}
                </select>
              </label>
              <button className={primary} disabled={busy} onClick={() => void addRoute()}>
                Add rule
              </button>
            </div>
            <p className="text-label-sm text-on-surface-variant">
              Tab names must match exactly; case and extra spaces are ignored. A blank tab covers every tab of the
              source. A rule only affects leads that arrive after it is saved.
            </p>
            {routeError && <p className="text-label-sm text-error">{routeError}</p>}
          </div>

          {/* Round-robin for Meta leads: below the tab rules, which win over it */}
          <MetaRotationCard refreshKey={data.routes.map((r) => `${r.source}|${r.campaign}`).join("\n")} />

          <MetaDirectCard />

          <QualifiedCard />

          <MetaCapiCard />

          {/* Apps Script */}
          <div>
            <div className="flex items-center gap-base mb-xs">
              <div className="text-label-sm text-on-surface-variant flex-1">
                Google Apps Script — paste into each spreadsheet (Extensions → Apps Script)
              </div>
              <button className={ghost} onClick={() => setShowScript((v) => !v)}>{showScript ? "Hide" : "Show"}</button>
              <button className={primary} onClick={() => copy(data.appsScript, "script")}>{copied === "script" ? "Copied" : "Copy script"}</button>
            </div>
            <ol className="text-label-sm text-on-surface-variant list-decimal pl-lg space-y-[2px]">
              <li>In the sheet: Extensions → Apps Script → paste the script → Save.</li>
              <li>Project Settings → Script properties: <span className="font-mono">CRM_WEBHOOK_URL</span>, <span className="font-mono">CRM_WEBHOOK_SECRET</span>, <span className="font-mono">CRM_SOURCE</span> (meta or website).</li>
              <li>Run <span className="font-mono">selfTest</span> → confirms the URL and secret without importing anything.</li>
              <li>Run <span className="font-mono">initBaseline</span> once → add an every-minute <span className="font-mono">syncNewLeads</span> trigger.</li>
            </ol>
            {showScript && (
              <pre className="mt-xs max-h-[320px] overflow-auto rounded-lg border border-outline-variant bg-surface-container-low p-md text-[11px] leading-snug font-mono whitespace-pre">
                {data.appsScript}
              </pre>
            )}
          </div>

          {/* Recent syncs */}
          <div>
            <div className="text-label-sm text-on-surface-variant mb-xs">Recent syncs</div>
            <div className="rounded-lg border border-outline-variant overflow-hidden">
              <table className="w-full text-label-sm">
                <thead className="bg-surface-container-low text-on-surface-variant">
                  <tr className="text-left">
                    <th className="px-md py-xs">When</th>
                    <th className="px-md py-xs">Source / campaign</th>
                    <th className="px-md py-xs text-right">New</th>
                    <th className="px-md py-xs text-right">Dupes</th>
                    <th className="px-md py-xs text-right">Errors</th>
                  </tr>
                </thead>
                <tbody>
                  {data.recentBatches.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-md py-md text-center text-on-surface-variant">
                        No syncs yet. Once the script runs, imports appear here.
                      </td>
                    </tr>
                  ) : (
                    data.recentBatches.map((b) => (
                      <tr key={b.id} className="border-t border-outline-variant/60">
                        <td className="px-md py-xs whitespace-nowrap font-mono">{fmt(b.createdAt)}</td>
                        <td className="px-md py-xs">{b.fileName ?? "—"}</td>
                        <td className="px-md py-xs text-right font-mono">{b.insertedRows}</td>
                        <td className="px-md py-xs text-right font-mono text-on-surface-variant">{b.duplicateRows}</td>
                        <td className={"px-md py-xs text-right font-mono " + (b.errorRows ? "text-error" : "text-on-surface-variant")}>{b.errorRows}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
