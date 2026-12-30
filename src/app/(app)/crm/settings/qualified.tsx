"use client";

/**
 * "Qualified leads": Settings → Lead Capture. Read-only numbers for the trial:
 * how many Meta leads carry Meta's id, and how many meet the Qualified rule
 * (src/lib/crm-qualified.ts). Nothing on this card, or behind it, sends to Meta.
 */
import { useEffect, useState } from "react";
import type { QualifiedReport } from "@/lib/crm-qualified-data";

const REASONS: [keyof QualifiedReport["waiting"], string][] = [
  ["service", "No service"],
  ["qualification", "No qualification"],
  ["follow_up", "No next follow-up"],
  ["settling", "In the 24-hour wait"],
  ["poor_or_junk", "Rated Poor or Junk"],
  ["closed", "Closed as lost"],
  ["already_won", "Already in Pipeline or Enrolled"],
];

const pct = (n: number, of: number) => (of > 0 ? `${Math.round((n / of) * 100)}%` : "—");
const when = (iso: string) =>
  new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
const weekLabel = (ymd: string) =>
  new Date(`${ymd}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });

export function QualifiedCard() {
  const [r, setR] = useState<QualifiedReport | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let live = true;
    fetch("/api/crm/qualified")
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((d: QualifiedReport) => live && setR(d))
      .catch(() => live && setError(true));
    return () => {
      live = false;
    };
  }, []);

  const reasons = r ? REASONS.filter(([k]) => r.waiting[k] > 0) : [];

  return (
    <div className="rounded-lg border border-outline-variant p-md space-y-sm">
      <div>
        <div className="text-label-sm text-on-surface font-semibold">Qualified leads (trial)</div>
        <p className="text-label-sm text-on-surface-variant mt-[2px]">
          DesGro marks a lead Qualified by itself, 24 hours after it has all of these: status Counselling Done, a
          service, a qualification and a next follow-up. Leads rated Poor or Junk are left out. Nothing is sent to Meta.
        </p>
      </div>

      {error && <p className="text-label-sm text-error">Couldn&apos;t load the numbers. Reload the page to try again.</p>}
      {!r && !error && <p className="text-label-sm text-on-surface-variant">Loading…</p>}

      {r && (
        <>
          <p className="text-label-sm text-on-surface">
            <span className="font-semibold">Meta lead IDs:</span> {r.ids.withId} of {r.ids.leads} Meta leads in the last 7
            days have one ({pct(r.ids.withId, r.ids.leads)}).
            {!r.ids.lastCapturedAt && " None has ever arrived: add Meta's id column to the lead sheet, formatted as plain text."}
          </p>
          {r.ids.problem && (
            <p className="text-label-sm text-error">
              The tab “{r.ids.problem.campaign}” sent IDs as numbers on {when(r.ids.problem.at)}. Sheets rounds long
              numbers, so they were not saved. Format that column as plain text.
            </p>
          )}

          {!r.run ? (
            <p className="text-label-sm text-on-surface-variant">Recording hasn&apos;t run yet. It runs every hour.</p>
          ) : (
            <>
              <p className="text-label-sm text-on-surface-variant">
                Recording since {when(r.run.startedAt)}. Last run {when(r.run.at)}.
              </p>
              <Table title="Meta leads by week of arrival" first="Week of" rows={r.weeks.map((w) => ({ ...w, name: weekLabel(w.week) }))} />
              <Table title="By first consultant" first="Consultant" rows={r.bdes} />
              {reasons.length > 0 && (
                <p className="text-label-sm text-on-surface-variant">
                  <span className="font-semibold text-on-surface">Counselled, not Qualified:</span>{" "}
                  {reasons.map(([k, label]) => `${label} ${r.waiting[k]}`).join(" · ")}
                </p>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

function Table({ title, first, rows }: { title: string; first: string; rows: { name: string; leads: number; counselled: number; qualified: number }[] }) {
  if (rows.length === 0) return null;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-label-sm">
        <caption className="text-left font-semibold text-on-surface pb-xs">{title}</caption>
        <thead>
          <tr className="text-left text-on-surface-variant border-b border-outline-variant">
            <th className="py-xs pr-md font-medium">{first}</th>
            <th className="py-xs pr-md font-medium text-right">Leads</th>
            <th className="py-xs pr-md font-medium text-right">Counselled</th>
            <th className="py-xs pr-md font-medium text-right">Qualified</th>
            <th className="py-xs font-medium text-right">Qualified %</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((x, i) => (
            <tr key={i} className="border-b border-outline-variant last:border-0 text-on-surface">
              <td className="py-xs pr-md">{x.name}</td>
              <td className="py-xs pr-md text-right tabular-nums">{x.leads}</td>
              <td className="py-xs pr-md text-right tabular-nums">{x.counselled}</td>
              <td className="py-xs pr-md text-right tabular-nums">{x.qualified}</td>
              <td className="py-xs text-right tabular-nums">{pct(x.qualified, x.leads)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
