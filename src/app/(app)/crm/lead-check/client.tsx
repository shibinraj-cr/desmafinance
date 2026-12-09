"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { MultiSelect } from "@/components/MultiSelect";
import { applyFilterPatch } from "@/lib/filter-params";
import { TRACKER_RANGES } from "@/lib/wa/reply-tracker";
import {
  OUTCOME_FILTERS,
  OUTCOME_LABEL,
  byConsultant,
  isMismatch,
  needsAction,
  outcomeOf,
  pctLabel,
  rate,
  sortRows,
  summarise,
  type CheckinOutcome,
  type CheckinRow,
  type CheckinSummary,
} from "@/lib/crm-lead-check-view";
import type { LeadCheckDashboard } from "@/lib/crm-lead-check-dashboard-data";
import { LeadCheckSettings } from "./settings";

/** The page is a live monitor: re-read the server this often while the tab is visible. */
const AUTO_REFRESH_MS = 15_000;
const PAGE = 50;
const HOUR_MS = 3_600_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** IST by hand rather than toLocaleString: server and browser ICU data differ (hydration). */
function fmtWhen(ts: number | null): string {
  if (ts === null) return "–";
  const d = new Date(ts + 5.5 * HOUR_MS);
  const h = d.getUTCHours();
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${h12}:${String(d.getUTCMinutes()).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}
function ago(ts: number | null, now: number): string {
  if (ts === null) return "";
  const m = Math.max(0, Math.round((now - ts) / 60_000));
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}
const n = (x: number) => x.toLocaleString("en-IN");

type Tone = "red" | "amber" | "green" | "gray" | "blue";
const PILL: Record<Tone, string> = {
  red: "bg-red-50 text-red-700",
  amber: "bg-amber-50 text-amber-800",
  green: "bg-green-50 text-green-700",
  gray: "bg-surface-container text-on-surface-variant",
  blue: "bg-blue-50 text-blue-700",
};
const TONE_TEXT = { green: "text-green-700", amber: "text-amber-700", red: "text-red-700" } as const;
const OUTCOME_TONE: Record<CheckinOutcome, Tone> = {
  satisfied: "green",
  need_info: "amber",
  not_contacted: "red",
  waiting: "blue",
  not_delivered: "gray",
  skipped: "gray",
};

function Pill({ tone, children, title }: { tone: Tone; children: React.ReactNode; title?: string }) {
  return (
    <span title={title} className={"inline-flex items-center gap-xs whitespace-nowrap rounded-full px-base py-[2px] text-label-sm font-semibold " + PILL[tone]}>
      {children}
    </span>
  );
}

function Panel({ title, sub, children, right }: { title: string; sub?: React.ReactNode; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-outline-variant bg-surface-container-lowest p-lg min-w-0">
      <div className="flex flex-wrap items-baseline justify-between gap-base mb-md">
        <div className="flex flex-wrap items-baseline gap-base">
          <h3 className="text-body-lg font-semibold text-on-surface">{title}</h3>
          {sub && <span className="text-caption text-on-surface-variant">{sub}</span>}
        </div>
        {right}
      </div>
      {children}
    </section>
  );
}

function Tile({ label, value, note, tone }: { label: string; value: string; note?: string; tone?: "red" | "amber" | "green" }) {
  return (
    <div className="rounded-xl border border-outline-variant bg-surface-container-lowest p-md min-w-0">
      <div className="text-label-sm text-on-surface-variant">{label}</div>
      <div className={"text-[28px] leading-tight font-bold tabular-nums " + (tone ? TONE_TEXT[tone] : "text-on-surface")}>{value}</div>
      {note && <div className="text-caption text-on-surface-variant mt-xs">{note}</div>}
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <div className="text-body-md text-on-surface-variant py-md text-center">{text}</div>;
}

/** Green at 80%+ satisfied, amber at 60%+, else red. */
function satisfactionTone(p: number | null): "green" | "amber" | "red" | undefined {
  if (p === null) return undefined;
  return p >= 80 ? "green" : p >= 60 ? "amber" : "red";
}

function teamNote(team: CheckinSummary | null, pick: (s: CheckinSummary) => string): string | undefined {
  return team ? `Team: ${pick(team)}` : undefined;
}

function deliveryLabel(r: CheckinRow): { text: string; tone: Tone } | null {
  if (r.status === "skipped") return null;
  if (r.status === "failed" || r.delivery === "failed") return { text: "Failed", tone: "red" };
  if (r.delivery === "read") return { text: "Read", tone: "green" };
  if (r.delivery === "delivered") return { text: "Delivered", tone: "gray" };
  if (r.status === "sending") return { text: "Sending", tone: "gray" };
  return { text: "Sent", tone: "gray" };
}

export function LeadCheckClient({
  data,
  seesEveryone,
  initialOutcome,
}: {
  data: LeadCheckDashboard;
  seesEveryone: boolean;
  initialOutcome: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [owners, setOwners] = useState<string[]>([]);
  const [outcome, setOutcome] = useState<CheckinOutcome | "all">(
    OUTCOME_FILTERS.some((f) => f.key === initialOutcome) ? (initialOutcome as CheckinOutcome | "all") : "all",
  );
  const [limit, setLimit] = useState(PAGE);
  const [showSettings, setShowSettings] = useState(false);
  /** Optimistic "handled" marks, until the next refresh brings the server's word. */
  const [handled, setHandled] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const now = data.generatedAt;
  const person = (id: string | null) => (id ? data.people[id] ?? "Unknown user" : "–");

  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === "visible") router.refresh();
    };
    const id = window.setInterval(tick, AUTO_REFRESH_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [router]);

  // The server's answer has arrived: drop optimistic marks it now agrees with.
  useEffect(() => setHandled({}), [data]);

  function syncUrl(patch: Record<string, string | string[] | null>) {
    const params = new URLSearchParams(window.location.search);
    applyFilterPatch(params, patch);
    const qs = params.toString();
    window.history.replaceState(null, "", qs ? `${pathname}?${qs}` : pathname);
  }
  function pushRange(key: string) {
    const params = new URLSearchParams(window.location.search);
    params.set("range", key);
    router.push(`${pathname}?${params.toString()}`);
  }
  function pickOutcome(key: CheckinOutcome | "all") {
    setOutcome(key);
    setLimit(PAGE);
    syncUrl({ outcome: key === "all" ? null : key });
  }

  const applyHandled = (r: CheckinRow): CheckinRow =>
    r.id in handled ? { ...r, handledAt: handled[r.id] ? now : null } : r;

  const view = useMemo(() => {
    const keep = (r: CheckinRow) => owners.length === 0 || owners.includes(r.userId);
    const rows = data.rows.filter(keep);
    const open = needsAction(data.open.filter(keep).map(applyHandled));
    const list = sortRows(rows).filter((r) => outcome === "all" || outcomeOf(r) === outcome);
    return { rows, open, list, summary: summarise(rows), lines: byConsultant(rows, person) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, owners, outcome, handled]);

  const ownerOptions = useMemo(
    () =>
      [...new Set(data.rows.map((r) => r.userId))]
        .map((id) => ({ value: id, label: person(id) }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data],
  );

  async function markHandled(id: string, value: boolean) {
    setBusy(id);
    setError(null);
    setHandled((h) => ({ ...h, [id]: value }));
    try {
      const res = await fetch(`/api/crm/lead-check/${id}/handled`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ handled: value }),
      });
      if (!res.ok) throw new Error(res.status === 404 ? "You can't change this one." : "Couldn't save. Try again.");
      router.refresh();
    } catch (e) {
      setHandled((h) => {
        const next = { ...h };
        delete next[id];
        return next;
      });
      setError(e instanceof Error ? e.message : "Couldn't save. Try again.");
    } finally {
      setBusy(null);
    }
  }

  const s = view.summary;
  const team = data.team;
  const rangeLabel = TRACKER_RANGES.find((r) => r.key === data.range.key)?.label ?? "";
  const satisfaction = rate(s.satisfied, s.answered);

  return (
    <div className="p-md md:p-margin flex flex-col gap-md">
      {!data.enabled && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-md text-body-md text-amber-900 flex flex-wrap items-center gap-sm">
          <span className="material-symbols-outlined" style={{ fontSize: 20 }}>
            pause_circle
          </span>
          <span className="flex-1">
            The check is switched off, so no new messages are going out.
            {seesEveryone ? " Turn it on in Settings once Meta has approved the template." : " An admin turns it on."}
          </span>
          {seesEveryone && (
            <button type="button" onClick={() => setShowSettings(true)} className="h-8 px-md rounded-lg bg-amber-600 text-white text-label-sm font-semibold">
              Open settings
            </button>
          )}
        </div>
      )}

      {/* Filters */}
      <section className="rounded-xl border border-outline-variant bg-surface-container-lowest p-md flex flex-col gap-sm">
        <div className="flex flex-wrap items-center gap-sm">
          <label className="flex items-center gap-base text-label-sm text-on-surface-variant">
            Checked
            <select
              value={data.range.key}
              onChange={(e) => pushRange(e.target.value)}
              className="h-9 px-md rounded-lg border border-outline-variant bg-surface-container-lowest text-on-surface text-label-sm font-semibold"
            >
              {TRACKER_RANGES.map((o) => (
                <option key={o.key} value={o.key}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          {seesEveryone && (
            <MultiSelect options={ownerOptions} selected={owners} onChange={setOwners} placeholder="Every consultant" icon="person" title="Consultant" />
          )}
          <span className="flex-1" />
          {seesEveryone && (
            <button
              type="button"
              onClick={() => setShowSettings((v) => !v)}
              className="inline-flex items-center gap-xs h-9 px-md rounded-lg border border-outline-variant text-on-surface text-label-sm font-semibold hover:bg-surface-container-low"
            >
              <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
                settings
              </span>
              Settings
            </button>
          )}
        </div>
        <p className="text-caption text-on-surface-variant">
          As of {fmtWhen(now)} · refreshes every 15 seconds ·{" "}
          <button type="button" onClick={() => router.refresh()} className="text-accent hover:underline">
            Refresh now
          </button>
          {!seesEveryone && " · Showing your candidates, with the team's numbers for comparison."}
        </p>
        {data.truncated && (
          <p className="text-caption text-amber-800 bg-amber-50 rounded-lg px-sm py-xs">
            This period holds more check-ins than one page loads, so some totals may be short. Pick a shorter period.
          </p>
        )}
      </section>

      {showSettings && seesEveryone && <LeadCheckSettings onClose={() => setShowSettings(false)} onSaved={() => router.refresh()} />}

      {/* Headline */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-md">
        <Tile label={`Asked · ${rangeLabel}`} value={n(s.sent)} note={s.notDelivered ? `${n(s.notDelivered)} not delivered` : teamNote(team, (t) => n(t.sent))} />
        <Tile
          label="Answered"
          value={pctLabel(s.answered, s.delivered)}
          note={`${n(s.answered)} of ${n(s.delivered)}` + (team ? ` · team ${pctLabel(team.answered, team.delivered)}` : "")}
        />
        <Tile
          label="Satisfied"
          value={satisfaction === null ? "–" : `${satisfaction}%`}
          tone={satisfactionTone(satisfaction)}
          note={`${n(s.satisfied)} of ${n(s.answered)} answers` + (team ? ` · team ${pctLabel(team.satisfied, team.answered)}` : "")}
        />
        <Tile label="Need more info" value={n(s.needInfo)} tone={s.needInfo ? "amber" : undefined} note={teamNote(team, (t) => pctLabel(t.needInfo, t.answered) + " of answers")} />
        <Tile label="Say not contacted" value={n(s.notContacted)} tone={s.notContacted ? "red" : "green"} note={teamNote(team, (t) => pctLabel(t.notContacted, t.answered) + " of answers")} />
        <Tile
          label="CRM says contacted"
          value={n(s.mismatch)}
          tone={s.mismatch ? "red" : undefined}
          note="Of the “not contacted”: the lead shows a contact logged before the answer"
        />
      </div>

      {error && <div className="rounded-lg bg-red-50 text-red-700 text-body-md px-md py-sm">{error}</div>}

      <Panel
        title="Needs action"
        sub={view.open.length ? `${n(view.open.length)} open · last 30 days, any period` : undefined}
      >
        {view.open.length === 0 ? (
          <Empty text="Nothing to follow up. Every “not contacted” and “need more info” answer is handled." />
        ) : (
          <ul className="flex flex-col divide-y divide-outline-variant">
            {view.open.map((r) => {
              const o = outcomeOf(r);
              return (
                <li key={r.id} className="py-sm flex flex-wrap items-center gap-sm">
                  <Pill tone={OUTCOME_TONE[o]}>{OUTCOME_LABEL[o]}</Pill>
                  <div className="min-w-0 flex-1">
                    <Link href={`/crm/leads/${r.leadId}`} className="text-body-md font-semibold text-on-surface hover:underline">
                      {r.candidateName}
                    </Link>
                    <div className="text-caption text-on-surface-variant">
                      {seesEveryone && <>{person(r.userId)} · </>}
                      answered {ago(r.answeredAt, now)}
                      {isMismatch(r) && <span className="text-red-700 font-semibold"> · CRM shows a contact was logged</span>}
                    </div>
                  </div>
                  {r.conversationId && (
                    <Link href={`/crm/inbox?conversation=${r.conversationId}`} className="text-label-sm text-accent hover:underline">
                      Open chat
                    </Link>
                  )}
                  <button
                    type="button"
                    disabled={busy === r.id}
                    onClick={() => markHandled(r.id, true)}
                    className="h-8 px-md rounded-lg bg-primary text-on-primary text-label-sm font-semibold disabled:opacity-50"
                  >
                    Mark handled
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>

      {seesEveryone && (
        <Panel title="By consultant" sub="Best satisfaction first. Click a row to filter.">
          {view.lines.length === 0 ? (
            <Empty text="No check-ins in this period." />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-body-md">
                <thead>
                  <tr className="text-left text-label-sm text-on-surface-variant">
                    <th className="px-sm py-base font-semibold">Consultant</th>
                    <th className="px-sm py-base font-semibold text-right">Asked</th>
                    <th className="px-sm py-base font-semibold text-right">Answered</th>
                    <th className="px-sm py-base font-semibold text-right">Satisfied</th>
                    <th className="px-sm py-base font-semibold text-right">Need info</th>
                    <th className="px-sm py-base font-semibold text-right">Not contacted</th>
                    <th className="px-sm py-base font-semibold text-right" title="Answered “not contacted” while the CRM shows a contact was logged">
                      CRM mismatch
                    </th>
                    <th className="px-sm py-base font-semibold text-right">Not sent</th>
                  </tr>
                </thead>
                <tbody>
                  {view.lines.map((l) => {
                    const on = owners.includes(l.userId);
                    const t = satisfactionTone(l.satisfaction);
                    return (
                      <tr
                        key={l.userId}
                        onClick={() => setOwners(on ? owners.filter((k) => k !== l.userId) : [...owners, l.userId])}
                        className={"border-t border-outline-variant cursor-pointer hover:bg-surface-container-low " + (on ? "bg-primary-fixed/40" : "")}
                      >
                        <td className="px-sm py-base font-medium">{person(l.userId)}</td>
                        <td className="px-sm py-base text-right tabular-nums">{n(l.summary.sent)}</td>
                        <td className="px-sm py-base text-right tabular-nums">{pctLabel(l.summary.answered, l.summary.delivered)}</td>
                        <td className={"px-sm py-base text-right tabular-nums font-semibold " + (t ? TONE_TEXT[t] : "")}>
                          {l.satisfaction === null ? "–" : `${l.satisfaction}%`}
                        </td>
                        <td className="px-sm py-base text-right tabular-nums">{n(l.summary.needInfo)}</td>
                        <td className={"px-sm py-base text-right tabular-nums " + (l.summary.notContacted ? "text-red-700 font-semibold" : "")}>{n(l.summary.notContacted)}</td>
                        <td className={"px-sm py-base text-right tabular-nums " + (l.summary.mismatch ? "text-red-700" : "text-on-surface-variant")}>{n(l.summary.mismatch)}</td>
                        <td className="px-sm py-base text-right tabular-nums text-on-surface-variant">{n(l.summary.skipped)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      )}

      <Panel
        title="All check-ins"
        sub={rangeLabel}
        right={
          <div className="flex flex-wrap gap-xs">
            {OUTCOME_FILTERS.map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => pickOutcome(f.key)}
                className={
                  "h-8 px-md rounded-full text-label-sm font-semibold border " +
                  (outcome === f.key ? "bg-primary text-on-primary border-primary" : "border-outline-variant text-on-surface-variant hover:bg-surface-container-low")
                }
              >
                {f.label}
              </button>
            ))}
          </div>
        }
      >
        {view.list.length === 0 ? (
          <Empty text={data.rows.length ? "Nothing matches this filter." : "No check-ins in this period yet."} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-body-md">
              <thead>
                <tr className="text-left text-label-sm text-on-surface-variant">
                  <th className="px-sm py-base font-semibold">Candidate</th>
                  {seesEveryone && <th className="px-sm py-base font-semibold">Consultant</th>}
                  <th className="px-sm py-base font-semibold">Assigned</th>
                  <th className="px-sm py-base font-semibold">Message</th>
                  <th className="px-sm py-base font-semibold">Answer</th>
                  <th className="px-sm py-base font-semibold">Follow-up</th>
                </tr>
              </thead>
              <tbody>
                {view.list.slice(0, limit).map((raw) => {
                  const r = applyHandled(raw);
                  const o = outcomeOf(r);
                  const d = deliveryLabel(r);
                  const actionable = r.answer === "not_contacted" || r.answer === "need_info";
                  return (
                    <tr key={r.id} className="border-t border-outline-variant align-top">
                      <td className="px-sm py-base">
                        <Link href={`/crm/leads/${r.leadId}`} className="font-medium text-on-surface hover:underline">
                          {r.candidateName}
                        </Link>
                        <div className="text-caption text-on-surface-variant">{[r.phone, r.source].filter(Boolean).join(" · ")}</div>
                      </td>
                      {seesEveryone && <td className="px-sm py-base">{person(r.userId)}</td>}
                      <td className="px-sm py-base text-on-surface-variant whitespace-nowrap">{fmtWhen(r.assignedAt)}</td>
                      <td className="px-sm py-base">
                        {d ? (
                          <div className="flex flex-col gap-xs items-start">
                            <Pill tone={d.tone} title={r.detail ?? undefined}>
                              {d.text}
                            </Pill>
                            <span className="text-caption text-on-surface-variant">{fmtWhen(r.sentAt ?? r.createdAt)}</span>
                          </div>
                        ) : (
                          <span className="text-caption text-on-surface-variant">{r.detail ?? "Not sent."}</span>
                        )}
                      </td>
                      <td className="px-sm py-base">
                        <div className="flex flex-col gap-xs items-start">
                          <Pill tone={OUTCOME_TONE[o]}>{OUTCOME_LABEL[o]}</Pill>
                          {r.answeredAt && <span className="text-caption text-on-surface-variant">{fmtWhen(r.answeredAt)}</span>}
                          {isMismatch(r) && <span className="text-caption text-red-700 font-semibold">CRM shows a contact was logged</span>}
                        </div>
                      </td>
                      <td className="px-sm py-base">
                        {actionable &&
                          (r.handledAt ? (
                            <div className="flex flex-col gap-xs items-start">
                              <span className="text-caption text-green-700">
                                Handled{r.handledById ? ` by ${person(r.handledById)}` : ""}
                              </span>
                              <button
                                type="button"
                                disabled={busy === r.id}
                                onClick={() => markHandled(r.id, false)}
                                className="text-caption text-accent hover:underline disabled:opacity-50"
                              >
                                Undo
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={busy === r.id}
                              onClick={() => markHandled(r.id, true)}
                              className="h-7 px-sm rounded-lg border border-outline-variant text-label-sm font-semibold hover:bg-surface-container-low disabled:opacity-50"
                            >
                              Mark handled
                            </button>
                          ))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {view.list.length > limit && (
              <div className="pt-md text-center">
                <button type="button" onClick={() => setLimit((l) => l + PAGE)} className="text-label-sm text-accent hover:underline">
                  Show more ({n(view.list.length - limit)} left)
                </button>
              </div>
            )}
          </div>
        )}
      </Panel>
    </div>
  );
}
