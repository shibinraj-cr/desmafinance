/**
 * Effective-dated statutory rule helpers shared by PF (HrPfRule, see
 * hr-pf.ts) and ESI (HrEsiRule, see hr-esi.ts) — pure, Prisma-free.
 *
 * A rule is in force over an inclusive [effectiveFrom, effectiveTo] window of
 * date-only UTC dates; effectiveTo = null means open-ended (the current rule).
 * Payroll selects rules by SALARY-PERIOD DATE: a cycle that straddles a rule
 * boundary is split into per-rule segments, prorated by calendar days.
 */

export type DatedRule = {
  /** Date-only UTC. */
  effectiveFrom: Date;
  /** Date-only UTC; null = open-ended (currently active). */
  effectiveTo: Date | null;
};

/** One slice of a payroll window governed by a single rule. */
export type RuleSegment<R> = {
  rule: R;
  /** Inclusive date-only UTC bounds. */
  from: Date;
  to: Date;
  /** Calendar days in [from, to]. */
  days: number;
};

const DAY = 86_400_000;

/** Inclusive calendar days between two date-only UTC dates. */
function daysInclusive(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / DAY) + 1;
}

/**
 * Split the payroll window [start, end] (inclusive, date-only UTC) into
 * per-rule segments, selecting each rule by the dates it was in force.
 * Rules must not overlap; any day no rule covers falls back to `fallback`
 * and is reported via `usedFallback`.
 */
export function ruleSegmentsForWindow<R extends DatedRule>(
  rules: R[],
  start: Date,
  end: Date,
  fallback: R,
): { segments: RuleSegment<R>[]; usedFallback: boolean } {
  const sorted = [...rules].sort(
    (a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime(),
  );
  const segments: RuleSegment<R>[] = [];
  let usedFallback = false;
  let cursor = start.getTime();
  const endMs = end.getTime();

  const push = (rule: R, fromMs: number, toMs: number) => {
    const from = new Date(fromMs);
    const to = new Date(toMs);
    segments.push({ rule, from, to, days: daysInclusive(from, to) });
  };

  while (cursor <= endMs) {
    const covering = sorted.find(
      (r) =>
        r.effectiveFrom.getTime() <= cursor &&
        (r.effectiveTo === null || r.effectiveTo.getTime() >= cursor),
    );
    if (covering) {
      const to = Math.min(endMs, covering.effectiveTo?.getTime() ?? endMs);
      push(covering, cursor, to);
      cursor = to + DAY;
    } else {
      // Gap: fall back until the next rule starts (or the window ends).
      usedFallback = true;
      const nextStart = sorted
        .map((r) => r.effectiveFrom.getTime())
        .filter((t) => t > cursor)
        .sort((a, b) => a - b)[0];
      const to = Math.min(endMs, nextStart !== undefined ? nextStart - DAY : endMs);
      push(fallback, cursor, to);
      cursor = to + DAY;
    }
  }
  return { segments, usedFallback };
}

/** Rule in force on a given date (for settings display / previews). */
export function activeRuleOn<R extends DatedRule>(rules: R[], on: Date): R | null {
  const t = Date.UTC(on.getUTCFullYear(), on.getUTCMonth(), on.getUTCDate());
  return (
    rules.find(
      (r) =>
        r.effectiveFrom.getTime() <= t &&
        (r.effectiveTo === null || r.effectiveTo.getTime() >= t),
    ) ?? null
  );
}

/** Display status of a rule relative to today: active / superseded / scheduled. */
export function ruleStatus(rule: DatedRule, today: Date): "active" | "superseded" | "scheduled" {
  const t = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  if (rule.effectiveFrom.getTime() > t) return "scheduled";
  if (rule.effectiveTo !== null && rule.effectiveTo.getTime() < t) return "superseded";
  return "active";
}
