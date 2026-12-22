"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Section } from "@/components/Cards";

export type EsiRuleRow = {
  id: string;
  code: string;
  wageCeiling: number;
  employeeRatePct: number;
  employerRatePct: number;
  effectiveFrom: string; // yyyy-mm-dd
  effectiveTo: string | null;
  notes: string | null;
  status: "active" | "superseded" | "scheduled";
};

function inr(n: number) {
  return "₹" + n.toLocaleString("en-IN", { maximumFractionDigits: 0 });
}

function longDate(iso: string) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

const STATUS_TONE: Record<EsiRuleRow["status"], string> = {
  active: "bg-green-50 text-green-800",
  superseded: "bg-surface-container text-on-surface-variant",
  scheduled: "bg-blue-50 text-blue-800",
};

const INPUT = "px-sm py-xs rounded border border-outline-variant bg-surface";

/**
 * Payroll → Statutory Settings → ESI. Rates and the gross ceiling are
 * effective-dated rules: a change is a new rule from a date, and the rule a
 * payroll period used never changes under it.
 */
export function EsiSettingsClient({ rules, canEdit }: { rules: EsiRuleRow[]; canEdit: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);

  const active = rules.find((r) => r.status === "active") ?? null;
  const scheduled = rules.filter((r) => r.status === "scheduled");
  const history = rules.filter((r) => r.status === "superseded");
  const latest = scheduled[0] ?? active;

  // New rules start from the latest rule's figures, so changing one rate
  // means typing one number.
  const emptyDraft = () => ({
    code: "",
    wageCeiling: String(latest?.wageCeiling ?? 21000),
    employeeRatePct: String(latest?.employeeRatePct ?? 0.75),
    employerRatePct: String(latest?.employerRatePct ?? 3.25),
    effectiveFrom: "",
    notes: "",
  });
  const [draft, setDraft] = useState(emptyDraft);

  async function addRule() {
    setError(null);
    const wageCeiling = Number(draft.wageCeiling);
    const employeeRatePct = Number(draft.employeeRatePct);
    const employerRatePct = Number(draft.employerRatePct);
    if (!(wageCeiling > 0)) {
      setError("Enter a gross ceiling greater than zero.");
      return;
    }
    if (draft.employeeRatePct.trim() === "" || !(employeeRatePct >= 0) || employeeRatePct > 100) {
      setError("Enter the employee % (0–100).");
      return;
    }
    if (!(employerRatePct > 0) || employerRatePct > 100) {
      setError("Enter the employer % (more than 0, up to 100).");
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.effectiveFrom)) {
      setError("Enter the effective-from date.");
      return;
    }
    setBusy(true);
    const res = await fetch("/api/hr/salary/esi-rules", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: draft.code.trim() || undefined,
        wageCeiling,
        employeeRatePct,
        employerRatePct,
        effectiveFrom: draft.effectiveFrom,
        notes: draft.notes.trim() || null,
      }),
    });
    setBusy(false);
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      setError(j.error || "save failed");
      return;
    }
    setShowAdd(false);
    start(() => router.refresh());
  }

  async function deleteRule(rule: EsiRuleRow) {
    if (
      !confirm(
        `Delete the scheduled rule ${rule.code} (employer ${rule.employerRatePct}% from ${rule.effectiveFrom})? The previous rule becomes open-ended again.`,
      )
    )
      return;
    setError(null);
    setBusy(true);
    const res = await fetch(`/api/hr/salary/esi-rules/${rule.id}`, { method: "DELETE" });
    setBusy(false);
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      setError(j.error || "delete failed");
      return;
    }
    start(() => router.refresh());
  }

  return (
    <div className="space-y-lg">
      <Section title="">
        {active ? (
          <div className="rounded-lg border border-primary/30 bg-primary/10 p-md">
            <p className="text-h3 font-extrabold">
              Current ESI rates: Employee {active.employeeRatePct}% · Employer {active.employerRatePct}%
            </p>
            <p className="text-label-sm font-bold mt-xs">
              Effective from: {longDate(active.effectiveFrom)}
            </p>
            <p className="text-label-sm text-on-surface-variant mt-sm">
              Applies when monthly gross is {inr(active.wageCeiling)} or less · rule {active.code}
            </p>
          </div>
        ) : (
          <div className="rounded-lg border border-red-200 bg-red-50 p-md text-red-800 text-label-sm">
            No ESI rule is active today — payroll falls back to the built-in 0.75% / 3.75% rates.
            Run the pending database migration or add a rule below.
          </div>
        )}
        {scheduled.length > 0 && (
          <p className="text-label-sm mt-sm">
            Scheduled: employee {scheduled[0].employeeRatePct}% · employer{" "}
            {scheduled[0].employerRatePct}% from {longDate(scheduled[0].effectiveFrom)}.
          </p>
        )}
        <p className="text-caption text-on-surface-variant mt-sm">
          ESI is charged on the <b>salary before ESI</b> (gross after loss-of-pay). Payroll picks the
          rule by <b>salary-period date</b>, so a change applies from its effective date only. To
          change a whole salary month, use the first day of its cycle — the 26th of the previous
          month (e.g. 26 Nov for the December run). A cycle that crosses the date is split by
          calendar days. Runs already computed keep their figures until they are recomputed.
        </p>
        {error && <p className="text-red-700 text-label-sm mt-sm">{error}</p>}
      </Section>

      <Section title="ESI rules">
        <div className="overflow-x-auto">
          <table className="w-full text-label-sm">
            <thead className="text-left text-on-surface-variant border-b border-outline-variant">
              <tr>
                <th className="py-sm pr-md">Rule</th>
                <th className="py-sm pr-md">Employee %</th>
                <th className="py-sm pr-md">Employer %</th>
                <th className="py-sm pr-md">Gross ceiling</th>
                <th className="py-sm pr-md">Effective From</th>
                <th className="py-sm pr-md">Effective To</th>
                <th className="py-sm pr-md">Status</th>
                {canEdit && <th />}
              </tr>
            </thead>
            <tbody>
              {[...scheduled, ...(active ? [active] : []), ...history].map((r) => (
                <tr key={r.id} className="border-b border-outline-variant last:border-0">
                  <td className="py-sm pr-md font-semibold whitespace-nowrap">
                    {r.code}
                    {r.notes && (
                      <div className="text-caption text-on-surface-variant font-normal whitespace-normal max-w-[320px]">
                        {r.notes}
                      </div>
                    )}
                  </td>
                  <td className="py-sm pr-md">{r.employeeRatePct}%</td>
                  <td className="py-sm pr-md font-bold">{r.employerRatePct}%</td>
                  <td className="py-sm pr-md">{inr(r.wageCeiling)}</td>
                  <td className="py-sm pr-md whitespace-nowrap">{r.effectiveFrom}</td>
                  <td className="py-sm pr-md whitespace-nowrap">{r.effectiveTo ?? "Active"}</td>
                  <td className="py-sm pr-md">
                    <span
                      className={
                        "inline-block px-sm py-xs rounded font-bold text-caption capitalize " +
                        STATUS_TONE[r.status]
                      }
                    >
                      {r.status}
                    </span>
                  </td>
                  {canEdit && (
                    <td className="py-sm pr-md text-right">
                      {r.status === "scheduled" && r.id === scheduled[0]?.id && (
                        <button
                          onClick={() => deleteRule(r)}
                          disabled={busy || pending}
                          className="text-red-700 underline text-caption disabled:opacity-50"
                        >
                          Delete
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
              {rules.length === 0 && (
                <tr>
                  <td colSpan={canEdit ? 8 : 7} className="py-lg text-center text-on-surface-variant">
                    No rules on file.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {canEdit && (
          <div className="mt-md">
            {!showAdd ? (
              <button
                onClick={() => {
                  setDraft(emptyDraft());
                  setShowAdd(true);
                }}
                className="px-md py-sm rounded bg-primary text-on-primary font-bold"
              >
                Change ESI rates
              </button>
            ) : (
              <div className="rounded-lg border border-outline-variant bg-surface-container-low p-md space-y-sm max-w-[840px]">
                <p className="text-label-sm font-bold">New ESI rule</p>
                <p className="text-caption text-on-surface-variant">
                  The new rates apply from the effective-from date; the current rule is closed the
                  day before automatically. History is append-only — the date must be after{" "}
                  {latest ? latest.effectiveFrom : "every existing rule's"}.
                </p>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-sm">
                  <label className="flex flex-col gap-xs text-label-sm">
                    <span className="text-caption text-on-surface-variant">Employee % *</span>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      className={INPUT}
                      value={draft.employeeRatePct}
                      onChange={(e) => setDraft({ ...draft, employeeRatePct: e.target.value })}
                    />
                  </label>
                  <label className="flex flex-col gap-xs text-label-sm">
                    <span className="text-caption text-on-surface-variant">Employer % *</span>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      className={INPUT}
                      value={draft.employerRatePct}
                      onChange={(e) => setDraft({ ...draft, employerRatePct: e.target.value })}
                    />
                  </label>
                  <label className="flex flex-col gap-xs text-label-sm">
                    <span className="text-caption text-on-surface-variant">Gross ceiling (₹/mo) *</span>
                    <input
                      type="number"
                      min="0"
                      className={INPUT}
                      value={draft.wageCeiling}
                      onChange={(e) => setDraft({ ...draft, wageCeiling: e.target.value })}
                    />
                  </label>
                  <label className="flex flex-col gap-xs text-label-sm">
                    <span className="text-caption text-on-surface-variant">Effective from *</span>
                    <input
                      type="date"
                      className={INPUT}
                      value={draft.effectiveFrom}
                      onChange={(e) => setDraft({ ...draft, effectiveFrom: e.target.value })}
                    />
                  </label>
                  <label className="flex flex-col gap-xs text-label-sm">
                    <span className="text-caption text-on-surface-variant">Code (optional)</span>
                    <input
                      placeholder="ESI_RULE_…"
                      className={INPUT}
                      value={draft.code}
                      onChange={(e) => setDraft({ ...draft, code: e.target.value.toUpperCase() })}
                    />
                  </label>
                  <label className="flex flex-col gap-xs text-label-sm col-span-2 md:col-span-3">
                    <span className="text-caption text-on-surface-variant">Notes</span>
                    <input
                      className={INPUT}
                      value={draft.notes}
                      onChange={(e) => setDraft({ ...draft, notes: e.target.value })}
                    />
                  </label>
                </div>
                <div className="flex items-center gap-sm">
                  <button
                    onClick={addRule}
                    disabled={busy || pending}
                    className="px-md py-sm rounded bg-primary text-on-primary font-bold disabled:opacity-50"
                  >
                    Save rule
                  </button>
                  <button
                    onClick={() => setShowAdd(false)}
                    className="px-md py-sm rounded border border-outline-variant"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </Section>
    </div>
  );
}
