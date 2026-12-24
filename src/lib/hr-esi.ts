/**
 * Statutory ESI (ESIC) contribution — pure, Prisma-free.
 *
 * ESI is governed by EFFECTIVE-DATED rules (HrEsiRule rows), edited by HR
 * under Payroll → Statutory Settings, never in code. Each rule carries the
 * employee and employer contribution rates and the gross-wage ceiling up to
 * which ESI applies, plus an [effectiveFrom, effectiveTo] validity window.
 *
 * Like PF (see hr-pf.ts), the payroll engine selects rules by SALARY-PERIOD
 * DATE. A cycle (26th → 25th) that straddles a rule boundary is split into
 * per-rule segments: the month's ESI wage (salary before ESI, i.e. gross
 * after loss-of-pay and pre-statutory penalties) is apportioned to each
 * segment by calendar-day fraction, each segment is charged at its own
 * rule's rates, and the sums are rounded to the rupee at the month level.
 * A single-rule month is therefore exactly round(wage × rate).
 *
 * Coverage: ESI applies to a segment when the structure flag is on AND the
 * month's full (unprorated) gross is within that rule's ceiling.
 */
import {
  activeRuleOn,
  ruleSegmentsForWindow,
  ruleStatus,
  type RuleSegment,
} from "./hr-statutory-rules";

/** An effective-dated statutory ESI rule (mirrors the HrEsiRule model). */
export type EsiRule = {
  id: string | null;
  code: string;
  /** ESI applies when monthly gross is at or below this, ₹/month. */
  wageCeiling: number;
  /** Employee contribution % of the ESI wage. */
  employeeRatePct: number;
  /** Employer contribution % of the ESI wage. */
  employerRatePct: number;
  /** Date-only UTC. */
  effectiveFrom: Date;
  /** Date-only UTC; null = open-ended (currently active). */
  effectiveTo: Date | null;
};

/**
 * Built-in fallback matching the engine's hard-coded behaviour before ESI
 * rules existed (₹21,000 ceiling, employee 0.75%, employer 3.75%). Used only
 * when no HrEsiRule row covers a day of the payroll window, e.g. a deploy
 * racing the seed migration. computeSalaryRun surfaces a warning whenever it
 * is applied.
 */
export const LEGACY_ESI_RULE: EsiRule = {
  id: null,
  code: "ESI_LEGACY_375",
  wageCeiling: 21000,
  employeeRatePct: 0.75,
  employerRatePct: 3.75,
  effectiveFrom: new Date(Date.UTC(1952, 1, 24)), // ESI scheme inception
  effectiveTo: null,
};

export type EsiSegment = RuleSegment<EsiRule>;

const round = (n: number) => Math.round(n);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Split a payroll window into ESI rule segments (LEGACY_ESI_RULE fills gaps). */
export function esiSegmentsForWindow(
  rules: EsiRule[],
  start: Date,
  end: Date,
): { segments: EsiSegment[]; usedFallback: boolean } {
  return ruleSegmentsForWindow(rules, start, end, LEGACY_ESI_RULE);
}

/** Per-segment audit detail — frozen onto the payroll line as JSON. */
export type EsiSegmentCalc = {
  ruleId: string | null;
  ruleCode: string;
  /** ISO yyyy-mm-dd, inclusive. */
  from: string;
  to: string;
  days: number;
  wageCeiling: number;
  /** Whether ESI applied in this segment (flag on and gross ≤ ceiling). */
  covered: boolean;
  /** ESI wage apportioned to this segment. */
  segmentWage: number;
  employeeEsi: number;
  employerEsi: number;
  employeeRatePct: number;
  employerRatePct: number;
};

export type EsiCalc = {
  /** ESI applied for at least part of the month. */
  covered: boolean;
  /** ESI wage the contributions were charged on (covered segments only). */
  esiWage: number;
  /** Whole rupees. */
  employee: number;
  /** Whole rupees. */
  employer: number;
  segments: EsiSegmentCalc[];
};

/** Compute one month's ESI from its ESI wage and the rule segments of its cycle. */
export function computeEsi(args: {
  /** Structure flag (already false for trainees). */
  applicable: boolean;
  /** The month's full structured gross, which decides coverage. */
  gross: number;
  /** The month's ESI wage (salary before ESI). */
  wage: number;
  segments: EsiSegment[];
  /** Total calendar days of the payroll window (Σ segment days). */
  totalDays: number;
}): EsiCalc {
  if (!args.applicable || args.segments.length === 0 || args.totalDays <= 0) {
    return { covered: false, esiWage: 0, employee: 0, employer: 0, segments: [] };
  }
  const wage = Math.max(0, args.wage);
  let covered = false;
  let wageSum = 0;
  let eeSum = 0;
  let erSum = 0;
  const segments: EsiSegmentCalc[] = [];

  for (const seg of args.segments) {
    const r = seg.rule;
    const segCovered = args.gross <= r.wageCeiling;
    // A single-segment month keeps the wage unscaled, so it is exactly
    // round(wage × rate) — the figure every pre-rules run produced.
    const segmentWage = seg.days === args.totalDays ? wage : (wage * seg.days) / args.totalDays;
    const ee = segCovered ? (segmentWage * r.employeeRatePct) / 100 : 0;
    const er = segCovered ? (segmentWage * r.employerRatePct) / 100 : 0;
    if (segCovered) {
      covered = true;
      wageSum += segmentWage;
    }
    eeSum += ee;
    erSum += er;
    segments.push({
      ruleId: r.id,
      ruleCode: r.code,
      from: seg.from.toISOString().slice(0, 10),
      to: seg.to.toISOString().slice(0, 10),
      days: seg.days,
      wageCeiling: r.wageCeiling,
      covered: segCovered,
      segmentWage: round2(segmentWage),
      employeeEsi: round2(ee),
      employerEsi: round2(er),
      employeeRatePct: r.employeeRatePct,
      employerRatePct: r.employerRatePct,
    });
  }

  return {
    covered,
    esiWage: round2(wageSum),
    employee: round(eeSum),
    employer: round(erSum),
    segments,
  };
}

/** Rule in force on a given date (for settings display / previews). */
export function activeEsiRule(rules: EsiRule[], on: Date): EsiRule | null {
  return activeRuleOn(rules, on);
}

/** Display status of a rule relative to today: active / superseded / scheduled. */
export function esiRuleStatus(rule: EsiRule, today: Date): "active" | "superseded" | "scheduled" {
  return ruleStatus(rule, today);
}

/** Shape a Prisma HrEsiRule row (Decimal fields) into the pure EsiRule type. */
export function toEsiRule(row: {
  id: string;
  code: string;
  wageCeiling: unknown;
  employeeRatePct: unknown;
  employerRatePct: unknown;
  effectiveFrom: Date;
  effectiveTo: Date | null;
}): EsiRule {
  return {
    id: row.id,
    code: row.code,
    wageCeiling: Number(row.wageCeiling),
    employeeRatePct: Number(row.employeeRatePct),
    employerRatePct: Number(row.employerRatePct),
    effectiveFrom: row.effectiveFrom,
    effectiveTo: row.effectiveTo,
  };
}
