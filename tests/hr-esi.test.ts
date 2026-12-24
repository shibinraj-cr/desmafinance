/**
 * Statutory ESI rule engine tests (src/lib/hr-esi.ts).
 *
 * ESI rates and the gross ceiling are effective-dated HrEsiRule rows edited
 * by HR. Pins: rule selection by salary-period date, a single-rule month is
 * exactly round(wage × rate), a cycle crossing a rate change is split by
 * calendar days, the ceiling decides coverage, and the built-in fallback
 * reproduces the pre-rules 0.75% / 3.75% figures.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import {
  computeEsi,
  esiSegmentsForWindow,
  activeEsiRule,
  esiRuleStatus,
  LEGACY_ESI_RULE,
  type EsiRule,
} from "@/lib/hr-esi";
import { calcLine } from "@/lib/hr-salary-engine";

const d = (y: number, m: number, day: number) => new Date(Date.UTC(y, m - 1, day));

/** Mirrors the seeded row (see 20261221100000_esi_statutory_rules). */
const RULE_375: EsiRule = {
  id: "esi_rule_desgro_375",
  code: "ESI_RULE_DESGRO_375",
  wageCeiling: 21000,
  employeeRatePct: 0.75,
  employerRatePct: 3.75,
  effectiveFrom: d(2017, 1, 1),
  effectiveTo: d(2026, 11, 25),
};
/** The corrected statutory employer rate, from the December 2026 cycle. */
const RULE_325: EsiRule = {
  id: "esi_rule_325",
  code: "ESI_RULE_20261126",
  wageCeiling: 21000,
  employeeRatePct: 0.75,
  employerRatePct: 3.25,
  effectiveFrom: d(2026, 11, 26),
  effectiveTo: null,
};
const RULES = [RULE_375, RULE_325];

describe("esiSegmentsForWindow — rule selection by salary-period date", () => {
  it("November 2026 cycle (26 Oct – 25 Nov) is wholly under the old rule", () => {
    const { segments, usedFallback } = esiSegmentsForWindow(RULES, d(2026, 10, 26), d(2026, 11, 25));
    expect(usedFallback).toBe(false);
    expect(segments).toHaveLength(1);
    expect(segments[0].rule.code).toBe("ESI_RULE_DESGRO_375");
    expect(segments[0].days).toBe(31);
  });

  it("December 2026 cycle (26 Nov – 25 Dec) is wholly under the new rule", () => {
    const { segments } = esiSegmentsForWindow(RULES, d(2026, 11, 26), d(2026, 12, 25));
    expect(segments).toHaveLength(1);
    expect(segments[0].rule.code).toBe("ESI_RULE_20261126");
    expect(segments[0].days).toBe(30);
  });

  it("a mid-cycle effective date splits the cycle by calendar days", () => {
    const mid = [
      { ...RULE_375, effectiveTo: d(2026, 11, 30) },
      { ...RULE_325, effectiveFrom: d(2026, 12, 1) },
    ];
    const { segments } = esiSegmentsForWindow(mid, d(2026, 11, 26), d(2026, 12, 25));
    expect(segments.map((s) => [s.rule.code, s.days])).toEqual([
      ["ESI_RULE_DESGRO_375", 5],
      ["ESI_RULE_20261126", 25],
    ]);
  });

  it("falls back to the built-in rule when no rule covers the window", () => {
    const { segments, usedFallback } = esiSegmentsForWindow([], d(2026, 11, 26), d(2026, 12, 25));
    expect(usedFallback).toBe(true);
    expect(segments[0].rule).toBe(LEGACY_ESI_RULE);
  });
});

describe("computeEsi", () => {
  const month = (rule: EsiRule) => ({
    segments: [{ rule, from: d(2026, 11, 26), to: d(2026, 12, 25), days: 30 }],
    totalDays: 30,
  });

  it("employer 3.25% on ₹20,000 → ₹650; employee 0.75% → ₹150", () => {
    const c = computeEsi({ applicable: true, gross: 20000, wage: 20000, ...month(RULE_325) });
    expect(c.covered).toBe(true);
    expect(c.employee).toBe(150);
    expect(c.employer).toBe(650);
    expect(c.esiWage).toBe(20000);
    expect(c.segments[0]).toMatchObject({ ruleCode: "ESI_RULE_20261126", employerRatePct: 3.25 });
  });

  it("charges the wage after loss-of-pay, not the structured gross", () => {
    const c = computeEsi({ applicable: true, gross: 20000, wage: 18000, ...month(RULE_325) });
    expect(c.employee).toBe(135);
    expect(c.employer).toBe(585);
  });

  it("gross above the rule's ceiling is not covered", () => {
    const c = computeEsi({ applicable: true, gross: 21001, wage: 21001, ...month(RULE_325) });
    expect(c.covered).toBe(false);
    expect(c.employee).toBe(0);
    expect(c.employer).toBe(0);
  });

  it("follows an edited ceiling", () => {
    const raised = { ...RULE_325, wageCeiling: 30000 };
    const c = computeEsi({ applicable: true, gross: 25000, wage: 25000, ...month(raised) });
    expect(c.covered).toBe(true);
    expect(c.employer).toBe(813); // round(25000 × 3.25%) = round(812.5)
  });

  it("structure flag off → nothing, whatever the gross", () => {
    const c = computeEsi({ applicable: false, gross: 15000, wage: 15000, ...month(RULE_325) });
    expect(c).toMatchObject({ covered: false, employee: 0, employer: 0, segments: [] });
  });

  it("a split cycle charges each slice at its own rate and rounds the month once", () => {
    const segments = [
      { rule: RULE_375, from: d(2026, 11, 26), to: d(2026, 11, 30), days: 5 },
      { rule: RULE_325, from: d(2026, 12, 1), to: d(2026, 12, 25), days: 25 },
    ];
    const c = computeEsi({ applicable: true, gross: 18000, wage: 18000, segments, totalDays: 30 });
    // 3000 × 3.75% + 15000 × 3.25% = 112.5 + 487.5 = 600
    expect(c.employer).toBe(600);
    expect(c.employee).toBe(135);
    expect(c.segments.map((s) => s.employerEsi)).toEqual([112.5, 487.5]);
  });
});

describe("calcLine — ESI rules", () => {
  const base = {
    workingDaysBase: 30,
    basic: 10000,
    esiApplicable: true,
    pfApplicable: false,
    professionalTax: 125,
    daysPresent: 30,
    daysHalfDay: 0,
    daysAbsent: 0,
    daysPaidLeave: 0,
    carriedBalanceBefore: 0,
  };
  const dec = esiSegmentsForWindow(RULES, d(2026, 11, 26), d(2026, 12, 25)).segments;
  const nov = esiSegmentsForWindow(RULES, d(2026, 10, 26), d(2026, 11, 25)).segments;

  it("December 2026 under the 3.25% rule: employer ESI ₹650, net unchanged", () => {
    const c = calcLine({ ...base, esi: { segments: dec, totalDays: 30 } });
    expect(c.gross).toBe(20000);
    expect(c.esiEmployee).toBe(150);
    expect(c.esiEmployer).toBe(650);
    expect(c.esiTotal).toBe(800);
    expect(c.esiCovered).toBe(true);
    expect(c.esiSegments[0].ruleCode).toBe("ESI_RULE_20261126");
    expect(c.netSalary).toBe(20000 - 150 - 125);
  });

  it("November 2026 recomputed today still uses the old rule", () => {
    const c = calcLine({ ...base, esi: { segments: nov, totalDays: 31 } });
    expect(c.esiEmployer).toBe(750);
    expect(c.esiSegments[0].ruleCode).toBe("ESI_RULE_DESGRO_375");
  });

  it("no esi argument → the built-in pre-rules figures", () => {
    const c = calcLine(base);
    expect(c.esiEmployee).toBe(150);
    expect(c.esiEmployer).toBe(750);
    expect(c.esiSegments[0].ruleCode).toBe("ESI_LEGACY_375");
  });
});

describe("activeEsiRule / esiRuleStatus", () => {
  it("picks the rule in force on a date", () => {
    expect(activeEsiRule(RULES, d(2026, 11, 25))?.code).toBe("ESI_RULE_DESGRO_375");
    expect(activeEsiRule(RULES, d(2026, 11, 26))?.code).toBe("ESI_RULE_20261126");
  });

  it("labels rules relative to today", () => {
    const today = d(2026, 12, 21);
    expect(esiRuleStatus(RULE_375, today)).toBe("superseded");
    expect(esiRuleStatus(RULE_325, today)).toBe("active");
    expect(esiRuleStatus({ ...RULE_325, effectiveFrom: d(2027, 1, 26) }, today)).toBe("scheduled");
  });
});
