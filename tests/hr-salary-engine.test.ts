/**
 * Payroll math tests (src/lib/hr-salary-engine.ts).
 *
 * These are the pure salary-calculation functions — the code that decides how
 * much money lands in each employee's account. Worth pinning down precisely:
 * the allowance split, the Kerala PT slab, the ESI eligibility ceiling, the
 * statutory PF wage cap, and the loss-of-pay (LOP) arithmetic for absences,
 * half-days, and paid leave covered (or not) by a carried balance.
 *
 * computeSalaryRun() is DB-coupled and covered separately; here we test the
 * pure engine with no mocking.
 */
import { describe, it, expect } from "vitest";

// hr-salary-engine imports the Prisma client at module load; stub it so no
// PrismaClient is instantiated for these pure-function tests.
import { vi } from "vitest";
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import {
  deriveBreakdown,
  suggestProfessionalTax,
  isEsiApplicable,
  isTraineeDesignation,
  isOwnerDesignation,
  bucketAttendance,
  leaveUsedInYear,
  countAlHalfDays,
  summarizeAdjustments,
  calcLine,
  daysBeforeJoining,
  daysAfterRelieving,
  DEFAULT_ALLOWANCE_PCTS,
  ESI_EMPLOYEE_RATE,
  ESI_EMPLOYER_RATE,
  PF_RATE,
  PF_CONTRIBUTION_CAP,
  TRAINEE_DESIGNATION_NAME,
  OWNER_DESIGNATION_NAMES,
} from "@/lib/hr-salary-engine";
import { pfSegmentsForWindow } from "@/lib/hr-pf";

describe("deriveBreakdown", () => {
  it("defaults the allowance split to 40/20/25/15 → gross = basic × 2", () => {
    const b = deriveBreakdown(10000);
    expect(b).toEqual({
      basic: 10000,
      hra: 4000,
      conveyance: 2000,
      medical: 2500,
      special: 1500,
      gross: 20000,
    });
    // Sanity: the default pcts sum to 100% of basic.
    const sumPct =
      DEFAULT_ALLOWANCE_PCTS.hra +
      DEFAULT_ALLOWANCE_PCTS.conveyance +
      DEFAULT_ALLOWANCE_PCTS.medical +
      DEFAULT_ALLOWANCE_PCTS.special;
    expect(sumPct).toBe(100);
  });

  it("honours custom percentages (50/25/35/40 → gross = basic × 2.5)", () => {
    const b = deriveBreakdown(10000, { hraPct: 50, conveyancePct: 25, medicalPct: 35, specialPct: 40 });
    expect(b.hra).toBe(5000);
    expect(b.conveyance).toBe(2500);
    expect(b.medical).toBe(3500);
    expect(b.special).toBe(4000);
    expect(b.gross).toBe(25000);
  });
});

describe("isTraineeDesignation", () => {
  it("matches 'Trainee' case-insensitively and trimmed", () => {
    expect(isTraineeDesignation("Trainee")).toBe(true);
    expect(isTraineeDesignation("trainee")).toBe(true);
    expect(isTraineeDesignation("  TRAINEE  ")).toBe(true);
  });
  it("does not match other designations or empty values", () => {
    expect(isTraineeDesignation("Executive")).toBe(false);
    expect(isTraineeDesignation("Sr. Trainee")).toBe(false); // exact name only
    expect(isTraineeDesignation(null)).toBe(false);
    expect(isTraineeDesignation(undefined)).toBe(false);
    expect(isTraineeDesignation("")).toBe(false);
  });
  it("exposes the canonical name constant", () => {
    expect(TRAINEE_DESIGNATION_NAME).toBe("Trainee");
  });
});

describe("calcLine — trainee override (basic only)", () => {
  // Mirrors exactly the args computeSalaryRun passes for a trainee: allowance
  // pcts 0, ESI/PF off, PT 0. The saved structure had basic 10000 and would
  // normally carry allowances + ESI + PF + PT, all of which must be suppressed.
  it("full attendance: gross = basic, no ESI/PF/PT, net = basic", () => {
    const c = calcLine({
      workingDaysBase: 30,
      basic: 10000,
      hraPct: 0,
      conveyancePct: 0,
      medicalPct: 0,
      specialPct: 0,
      esiApplicable: false,
      pfApplicable: false,
      professionalTax: 0,
      daysPresent: 30,
      daysHalfDay: 0,
      daysAbsent: 0,
      daysPaidLeave: 0,
      carriedBalanceBefore: 0,
    });
    expect(c.gross).toBe(10000);
    expect(c.hra).toBe(0);
    expect(c.conveyance).toBe(0);
    expect(c.medical).toBe(0);
    expect(c.special).toBe(0);
    expect(c.salaryBeforeEsi).toBe(10000);
    expect(c.esiEmployee).toBe(0);
    expect(c.esiEmployer).toBe(0);
    expect(c.pfEmployee).toBe(0);
    expect(c.pfEmployer).toBe(0);
    expect(c.professionalTax).toBe(0);
    expect(c.netSalary).toBe(10000);
  });

  it("prorates basic for LOP exactly as a normal line would", () => {
    // 5 unpaid absent days out of 30. gross = basic = 10000,
    // dailyBasis = 10000/30, salaryBeforeEsi = 10000 − (10000/30)*5.
    const c = calcLine({
      workingDaysBase: 30,
      basic: 10000,
      hraPct: 0,
      conveyancePct: 0,
      medicalPct: 0,
      specialPct: 0,
      esiApplicable: false,
      pfApplicable: false,
      professionalTax: 0,
      daysPresent: 25,
      daysHalfDay: 0,
      daysAbsent: 5,
      daysPaidLeave: 0,
      carriedBalanceBefore: 0,
    });
    expect(c.gross).toBe(10000);
    expect(c.totalLeaveForLop).toBe(5);
    expect(c.salaryBeforeEsi).toBeCloseTo(8333.35, 2);
    expect(c.netSalary).toBe(8333); // round(8333.35 − 0 − 0 − 0)
  });
});

describe("isOwnerDesignation", () => {
  it("matches Managing Director / Director case-insensitively and trimmed", () => {
    expect(isOwnerDesignation("Managing Director")).toBe(true);
    expect(isOwnerDesignation("managing director")).toBe(true);
    expect(isOwnerDesignation("  Director  ")).toBe(true);
    expect(isOwnerDesignation("DIRECTOR")).toBe(true);
  });
  it("does not match other designations or empty values", () => {
    expect(isOwnerDesignation("Manager")).toBe(false);
    expect(isOwnerDesignation("Asst. Director")).toBe(false); // exact name only
    expect(isOwnerDesignation("Trainee")).toBe(false);
    expect(isOwnerDesignation(null)).toBe(false);
    expect(isOwnerDesignation(undefined)).toBe(false);
    expect(isOwnerDesignation("")).toBe(false);
  });
  it("exposes the canonical owner names", () => {
    expect(OWNER_DESIGNATION_NAMES).toEqual(["Managing Director", "Director"]);
  });
});

describe("calcLine — owner full pay (zero buckets, no LOP)", () => {
  // computeSalaryRun feeds owners all-zero attendance buckets, so daysAttended
  // derives to the full working-days base and there is no loss-of-pay. ESI/PF/PT
  // still follow the saved structure (here: ESI off, PF on, PT 208).
  it("pays the full structured salary regardless of attendance", () => {
    const c = calcLine({
      workingDaysBase: 30,
      basic: 50000, // default split → gross 100000
      esiApplicable: false,
      pfApplicable: true,
      professionalTax: 208,
      daysPresent: 0,
      daysHalfDay: 0,
      daysAbsent: 0,
      daysPaidLeave: 0,
      carriedBalanceBefore: 0,
    });
    expect(c.gross).toBe(100000);
    expect(c.totalLeaveForLop).toBe(0);
    expect(c.daysAttended).toBe(30);
    expect(c.salaryBeforeEsi).toBe(100000); // no LOP despite zero present days
    expect(c.esiEmployee).toBe(0); // ESI off per structure
    expect(c.pfEmployee).toBe(1800); // PF on, capped at ₹15k base
    expect(c.professionalTax).toBe(208);
    expect(c.netSalary).toBe(97992); // 100000 − 0 − 1800 − 208
  });
});

describe("suggestProfessionalTax (Kerala half-yearly slab, per month)", () => {
  it("returns 125 below the ₹100k half-yearly slab", () => {
    expect(suggestProfessionalTax(10000)).toBe(125); // 60k/half-year
  });
  it("returns 167 in the 100k–124,999 half-yearly slab", () => {
    expect(suggestProfessionalTax(18000)).toBe(167); // 108k/half-year
    expect(suggestProfessionalTax(16667)).toBe(167); // 100,002 — just over the boundary
  });
  it("returns 208 at or above the 125k half-yearly slab", () => {
    expect(suggestProfessionalTax(30000)).toBe(208); // 180k/half-year
  });
  it("treats the 100k boundary by strict >= on the half-yearly figure", () => {
    expect(suggestProfessionalTax(16666)).toBe(125); // 99,996 — just under
  });
});

describe("isEsiApplicable", () => {
  it("applies at or below the ₹21,000 gross ceiling", () => {
    expect(isEsiApplicable(21000)).toBe(true);
    expect(isEsiApplicable(15000)).toBe(true);
  });
  it("does not apply above the ceiling", () => {
    expect(isEsiApplicable(21001)).toBe(false);
  });
});

describe("bucketAttendance", () => {
  it("counts P/OD/REG as present, A as absent, HD as half, LV as paid leave; ignores unknown", () => {
    const buckets = bucketAttendance(
      [
        { status: "P" },
        { status: "OD" },
        { status: "REG" },
        { status: "P" },
        { status: "A" },
        { status: "HD" },
        { status: "HD" },
        { status: "LV" },
        { status: "WO" }, // weekly off / unknown — ignored
      ],
    );
    expect(buckets).toEqual({
      daysPresent: 4,
      daysAbsent: 1,
      daysHalfDay: 2,
      // Neither HD carries a pay ruling, so neither is paid leave.
      daysHalfDayPaid: 0,
      daysPaidLeave: 1,
    });
  });

  it("counts a half-day granted as PAID leave in its own bucket, and still in the HD total", () => {
    const buckets = bucketAttendance([
      { status: "HD", halfPaid: true },
      { status: "HD", halfPaid: false },
      { status: "HD", halfPaid: null },
      { status: "HD" },
    ]);
    // daysHalfDay stays the raw count (what happened, for the payslip);
    // daysHalfDayPaid is the subset charged to the leave balance instead.
    expect(buckets.daysHalfDay).toBe(4);
    expect(buckets.daysHalfDayPaid).toBe(1);
  });
});

describe("leaveUsedInYear", () => {
  it("counts full-day paid leave (LV) only; HD does not consume the balance", () => {
    const days = [
      { date: new Date(Date.UTC(2026, 3, 2)), status: "LV" },
      { date: new Date(Date.UTC(2026, 3, 11)), status: "LV" },
      { date: new Date(Date.UTC(2026, 3, 20)), status: "HD" }, // half-day = LOP, not leave used
      { date: new Date(Date.UTC(2026, 3, 12)), status: "A" }, // absence — not paid leave
      { date: new Date(Date.UTC(2026, 3, 1)), status: "P" }, // present — ignored
    ];
    expect(leaveUsedInYear(days, 2026)).toBe(2); // LV only
  });

  it("buckets by LEAVE year: 26–31 Dec belong to the next year (Dec→Jan cycle)", () => {
    // A January cycle spans 26 Dec (prev year) → 25 Jan, and the leave engine
    // charges all of it to the new leave year — so must the add-back.
    const days = [
      { date: new Date(Date.UTC(2025, 11, 20)), status: "LV" }, // 20 Dec 2025 — leave year 2025, excluded
      { date: new Date(Date.UTC(2025, 11, 29)), status: "LV" }, // 29 Dec 2025 — leave year 2026, counted
      { date: new Date(Date.UTC(2026, 0, 5)), status: "LV" }, // Jan 2026 — counted
      { date: new Date(Date.UTC(2026, 0, 10)), status: "HD" }, // Jan 2026 — unpaid HD not counted
    ];
    expect(leaveUsedInYear(days, 2026)).toBe(2); // 29 Dec + 5 Jan
    expect(leaveUsedInYear(days, 2025)).toBe(1); // 20 Dec only
  });
});

describe("calcLine — paid-leave double-count regression (Sivapriya, Apr 2026)", () => {
  // Sivapriya accrued 4 leave days for 2026 (1/mo) and took exactly 4 LV in the
  // April cycle, plus 1 genuine absence. The canonical leave engine had already
  // deducted those 4 from her balance (accrued 4 − used 4 = 0), so the salary
  // run read balance 0 and re-charged all 4 LV as LOP → LOP 5 instead of 1.
  //
  // The fix lives in computeSalaryRun (DB-coupled): it reconstructs the
  // before-cycle balance as `storedBalance + leaveUsedInYear(cycle)`. Here we
  // reproduce that arithmetic against the pure calcLine to pin the behaviour.
  it("covers leave earned-and-taken in the same year: only the absence is LOP", () => {
    const storedBalance = 0; // accrued 4 − used 4 (the 4 April LV days)
    const cycleDays = [
      { date: new Date(Date.UTC(2026, 3, 2)), status: "LV" },
      { date: new Date(Date.UTC(2026, 3, 11)), status: "LV" },
      { date: new Date(Date.UTC(2026, 3, 13)), status: "LV" },
      { date: new Date(Date.UTC(2026, 3, 20)), status: "LV" },
      { date: new Date(Date.UTC(2026, 3, 12)), status: "A" },
    ];
    const carriedBefore = storedBalance + leaveUsedInYear(cycleDays, 2026); // 0 + 4
    expect(carriedBefore).toBe(4);

    const c = calcLine({
      workingDaysBase: 30,
      basic: 13000,
      esiApplicable: false,
      pfApplicable: true,
      professionalTax: 125,
      daysPresent: 20,
      daysHalfDay: 0,
      daysAbsent: 1,
      daysPaidLeave: 4,
      carriedBalanceBefore: carriedBefore,
    });
    expect(c.totalLeaveForLop).toBe(1); // just the absence — NOT 5
    expect(c.unpaidLeave).toBe(1);
    expect(c.paidLeave).toBe(4);
    expect(c.daysAttended).toBe(29);
  });

  it("still charges paid leave taken beyond the year's entitlement", () => {
    // Took 4 LV but only 1 day of entitlement remained before the cycle
    // (storedBalance −3 + 4 added back = 1 available) → 3 of the 4 are LOP.
    const storedBalance = -3;
    const cycleDays = [
      { date: new Date(Date.UTC(2026, 3, 2)), status: "LV" },
      { date: new Date(Date.UTC(2026, 3, 11)), status: "LV" },
      { date: new Date(Date.UTC(2026, 3, 13)), status: "LV" },
      { date: new Date(Date.UTC(2026, 3, 20)), status: "LV" },
    ];
    const carriedBefore = storedBalance + leaveUsedInYear(cycleDays, 2026); // 1
    const c = calcLine({
      workingDaysBase: 30,
      basic: 13000,
      esiApplicable: false,
      pfApplicable: true,
      professionalTax: 125,
      daysPresent: 26,
      daysHalfDay: 0,
      daysAbsent: 0,
      daysPaidLeave: 4,
      carriedBalanceBefore: carriedBefore,
    });
    expect(c.totalLeaveForLop).toBe(3); // 4 taken − 1 covered
  });
});

describe("countAlHalfDays — AL present-days docked as half-days", () => {
  it("counts P+AL days; ignores LCE, untagged, and HD(AL) days", () => {
    const tags = new Map<string, "LCE" | "AL" | null>([
      ["d1", "AL"], // present + late beyond allowance → docked
      ["d2", "LCE"], // within allowance → not docked
      ["d3", "AL"], // AL but already a half-day → not double-docked
      ["d4", null], // on-time → not docked
      ["d5", "AL"], // present + AL → docked
    ]);
    const days = [
      { id: "d1", status: "P" },
      { id: "d2", status: "P" },
      { id: "d3", status: "HD" },
      { id: "d4", status: "P" },
      { id: "d5", status: "P" },
    ];
    expect(countAlHalfDays(days, tags)).toBe(2);
  });
});

describe("calcLine", () => {
  const base = {
    workingDaysBase: 30,
    basic: 10000, // default split → gross 20000
    esiApplicable: true,
    pfApplicable: true,
    professionalTax: 125,
    daysHalfDay: 0,
    daysAbsent: 0,
    daysPaidLeave: 0,
    carriedBalanceBefore: 0,
  };

  it("full-attendance month: no LOP, ESI on both sides, PF below the cap", () => {
    const c = calcLine({ ...base, daysPresent: 30 });
    expect(c.gross).toBe(20000);
    expect(c.dailyBasis).toBeCloseTo(666.67, 2);
    expect(c.daysAttended).toBe(30);
    expect(c.totalLeaveForLop).toBe(0);
    expect(c.basicAfterLop).toBe(10000);
    expect(c.salaryBeforeEsi).toBe(20000);
    // No ESI rule passed → the built-in fallback (0.75% / 3.75%, the rates
    // hard-coded before HrEsiRule); real runs pass the period's rule.
    expect(c.esiEmployee).toBe(150);
    expect(c.esiEmployer).toBe(750);
    expect(c.esiEmployee).toBe(Math.round(20000 * ESI_EMPLOYEE_RATE));
    expect(c.esiEmployer).toBe(Math.round(20000 * ESI_EMPLOYER_RATE));
    // PF 12% of basic-after-LOP (10000 < 15000 cap).
    expect(c.pfEmployee).toBe(1200);
    expect(c.pfEmployer).toBe(1200);
    expect(c.netSalary).toBe(18525); // 20000 − 150 − 1200 − 125
  });

  it("unpaid absence drives LOP, and PF is capped at the ₹15,000 wage ceiling", () => {
    // basic 20000 → gross 40000 (> 21000, so ESI does not apply).
    const c = calcLine({
      ...base,
      basic: 20000,
      esiApplicable: false,
      professionalTax: 208,
      daysPresent: 25,
      daysAbsent: 5,
    });
    expect(c.gross).toBe(40000);
    expect(c.daysAttended).toBe(25);
    expect(c.totalLeaveForLop).toBe(5);
    expect(c.salaryBeforeEsi).toBeCloseTo(33333.35, 2);
    expect(c.esiEmployee).toBe(0);
    expect(c.esiEmployer).toBe(0);
    // basicAfterLop = 16666.67 > 15000 → PF capped at 1800 each side.
    expect(c.pfEmployee).toBe(1800);
    expect(c.pfEmployer).toBe(1800);
    expect(c.pfEmployee).toBe(Math.round(PF_CONTRIBUTION_CAP));
    expect(c.netSalary).toBe(31325); // 33333.35 − 0 − 1800 − 208 → round
  });

  it("ignores a stale esiApplicable=true when gross exceeds the ₹21,000 ceiling", () => {
    // Regression: Devika & Shibin Raj (Directors, ₹1.5L+ gross) had Jan-2026
    // structures with esiApplicable=true, so the Apr-2026 run wrongly deducted
    // ESI. The engine must enforce the statutory ceiling regardless of the flag.
    const c = calcLine({
      ...base,
      basic: 96000, // default split → gross 192000, well above ₹21k
      esiApplicable: true, // stale/incorrect flag from the saved structure
      professionalTax: 208,
      daysPresent: 30,
    });
    expect(c.gross).toBe(192000);
    expect(c.esiEmployee).toBe(0);
    expect(c.esiEmployer).toBe(0);
  });

  it("paid leave fully covered by the carried balance: no LOP", () => {
    const c = calcLine({
      ...base,
      daysPresent: 20,
      daysPaidLeave: 5,
      carriedBalanceBefore: 10, // covers all 5
    });
    expect(c.daysAttended).toBe(30); // paid days = base − LOP (0 LOP); PF on full basic
    expect(c.totalLeaveForLop).toBe(0);
    expect(c.unpaidLeave).toBe(0);
    expect(c.paidLeave).toBe(5);
    expect(c.salaryBeforeEsi).toBe(20000); // no deduction
    expect(c.netSalary).toBe(18525); // 20000 − 150 − 1200 − 125 (PF on full basic)
  });

  it("paid leave only partly covered: the uncovered remainder becomes LOP", () => {
    const c = calcLine({
      ...base,
      daysPresent: 20,
      daysPaidLeave: 5,
      carriedBalanceBefore: 2, // covers 2, leaves 3 unpaid
    });
    expect(c.daysAttended).toBe(27); // paid days = base − 3 LOP
    expect(c.totalLeaveForLop).toBe(3); // 3 uncovered
    expect(c.unpaidLeave).toBe(3);
    expect(c.salaryBeforeEsi).toBeCloseTo(17999.99, 2);
    expect(c.netSalary).toBe(16660); // 17999.99 − 135 − 1080 (PF on 27/30) − 125 → round
  });

  it("half-days count as 0.5 attended and 0.5 LOP", () => {
    const c = calcLine({ ...base, daysPresent: 28, daysHalfDay: 2 });
    expect(c.halfDayLeave).toBe(2);
    expect(c.daysAttended).toBe(29); // 28 + 2×0.5
    expect(c.totalLeaveForLop).toBe(1); // 2×0.5
    expect(c.salaryBeforeEsi).toBeCloseTo(19333.33, 2);
  });

  it("Greeshma K X, April 2026: PF accrues on paid days (base − LOP), not present-count", () => {
    // Regression for the Apr-2026 line that showed net ₹24,001 in the UI.
    // Her attendance import was short ~6 present rows, so the old engine
    // summed only 22.5 present days and accrued PF on 22.5/30 of basic —
    // while paying salary for 28.5 days. Paid days must be base − LOP = 28.5.
    const c = calcLine({
      workingDaysBase: 30,
      basic: 13375, // default 40/20/25/15 split → gross 26750
      esiApplicable: false, // gross 26750 > ₹21k ceiling → no ESI
      pfApplicable: true,
      professionalTax: 208, // Kerala top slab
      daysPresent: 21, // incomplete import — intentionally irrelevant now
      daysHalfDay: 1, // 20 Apr
      daysAbsent: 1, // 13 Apr
      daysPaidLeave: 1, // covered by the carried balance below → not LOP
      carriedBalanceBefore: 1,
    });
    expect(c.gross).toBe(26750);
    expect(c.totalLeaveForLop).toBe(1.5); // 1 absent + 0.5 half-day
    expect(c.daysAttended).toBe(28.5); // base − LOP, NOT the 22.5 present-count
    expect(c.basicAfterLop).toBe(12706.25); // 13375 × 28.5/30
    expect(c.esiEmployee).toBe(0);
    expect(c.pfEmployee).toBe(1525); // 12% × 12706.25, whole-rupee rounded
    expect(c.salaryBeforeEsi).toBe(25412.5);
    // Net ₹23,680 — matches HR's April sheet (₹23,680.25) to the rupee; the
    // 25-paise gap is the engine's whole-rupee rounding of PF, not the LOP bug.
    expect(c.netSalary).toBe(23680);
  });

  it("zeroes ESI and PF when neither is applicable", () => {
    const c = calcLine({ ...base, daysPresent: 30, esiApplicable: false, pfApplicable: false });
    expect(c.esiEmployee).toBe(0);
    expect(c.esiEmployer).toBe(0);
    expect(c.pfEmployee).toBe(0);
    expect(c.pfEmployer).toBe(0);
    expect(c.netSalary).toBe(19875); // 20000 − 0 − 0 − 125
  });

  it("exposes the documented statutory constants", () => {
    expect(ESI_EMPLOYEE_RATE).toBe(0.0075);
    expect(ESI_EMPLOYER_RATE).toBe(0.0375);
    expect(PF_RATE).toBe(0.12);
    expect(PF_CONTRIBUTION_CAP).toBe(1800);
  });
});

describe("summarizeAdjustments — split by how each row moves pay", () => {
  it("separates additions, penalty, and other deductions", () => {
    const s = summarizeAdjustments([
      { kind: "deduction", category: "penalty", amount: 5000 }, // pre-statutory
      { kind: "deduction", category: "advance", amount: 2000 }, // post-net
      { kind: "addition", category: "incentive", amount: 3000 }, // on top of net
    ]);
    expect(s.penaltyTotal).toBe(5000);
    expect(s.otherDeductions).toBe(2000);
    expect(s.additions).toBe(3000);
    expect(s.flatNet).toBe(1000); // additions − otherDeductions = 3000 − 2000
  });

  it("keeps penalty OUT of flatNet (it lives in the recomputed statutory net)", () => {
    const s = summarizeAdjustments([
      { kind: "deduction", category: "penalty", amount: 10000 },
    ]);
    expect(s.penaltyTotal).toBe(10000);
    expect(s.flatNet).toBe(0); // penalty is not a post-net flat deduction
  });

  it("treats a lone addition as pure top-up and an empty list as zeroes", () => {
    expect(summarizeAdjustments([{ kind: "addition", category: "bonus", amount: 2500 }]).flatNet).toBe(2500);
    const empty = summarizeAdjustments([]);
    expect(empty).toEqual({ additions: 0, penaltyTotal: 0, otherDeductions: 0, flatNet: 0 });
  });

  it("coerces Decimal-like string amounts and ignores non-numeric junk", () => {
    const s = summarizeAdjustments([
      { kind: "addition", category: "incentive", amount: "1500.50" }, // Prisma Decimal → string
      { kind: "deduction", category: "loan", amount: "500.25" },
      { kind: "addition", category: "other", amount: "not-a-number" }, // skipped, not NaN-poisoned
    ]);
    expect(s.additions).toBe(1500.5);
    expect(s.otherDeductions).toBe(500.25);
    expect(s.flatNet).toBe(1000.25);
  });
});

describe("calcLine — penalty reduces the salary before ESI/PF/PT (Option B)", () => {
  const base = {
    workingDaysBase: 30,
    basic: 9000, // gross 18,000 at the 2× default → within the ₹21k ESI ceiling
    esiApplicable: true,
    pfApplicable: true,
    professionalTax: 125,
    daysPresent: 30,
    daysHalfDay: 0,
    daysAbsent: 0,
    daysPaidLeave: 0,
    carriedBalanceBefore: 0,
  };

  it("reproduces the ₹10,000 penalty case: 18,000→8,000, basic→4,000, PF 480, ESI 60, net 7,335", () => {
    const c = calcLine({ ...base, penaltyBeforeStatutory: 10000 });
    expect(c.penalty).toBe(10000);
    expect(c.salaryBeforeEsi).toBe(8000); // 18,000 − 10,000
    expect(c.basicAfterLop).toBe(4000); // basic scales proportionally 9000×8000/18000
    expect(c.esiEmployee).toBe(60); // 0.75% × 8,000 (recomputed, was 135)
    expect(c.pfEmployee).toBe(480); // 12% × 4,000 (recomputed, was 1,080)
    expect(c.professionalTax).toBe(125); // flat slab, unchanged
    expect(c.netSalary).toBe(7335); // 8,000 − 60 − 480 − 125
  });

  it("with no penalty is identical to the pre-penalty calc", () => {
    const c = calcLine({ ...base, penaltyBeforeStatutory: 0 });
    expect(c.penalty).toBe(0);
    expect(c.salaryBeforeEsi).toBe(18000);
    expect(c.basicAfterLop).toBe(9000);
    expect(c.esiEmployee).toBe(135);
    expect(c.pfEmployee).toBe(1080);
    expect(c.netSalary).toBe(16660);
  });

  it("caps the penalty at the available salary (never goes negative)", () => {
    const c = calcLine({ ...base, penaltyBeforeStatutory: 999999 });
    expect(c.salaryBeforeEsi).toBe(0);
    expect(c.basicAfterLop).toBe(0);
    expect(c.pfEmployee).toBe(0);
    expect(c.esiEmployee).toBe(0);
    expect(c.netSalary).toBe(-125); // only PT remains
  });
});

describe("calcLine — statutory PF rules (17 Sep 2026 ceiling revision)", () => {
  // Mirrors the seeded HrPfRule rows; computeSalaryRun passes segments built
  // from them via pfSegmentsForWindow for the run's cycle window.
  const RULE_OLD = {
    id: "pf_rule_old_15000",
    code: "PF_RULE_OLD",
    wageCeiling: 15000,
    employeeRatePct: 12,
    employerRatePct: 12,
    epsRatePct: 8.33,
    epsApplicable: true,
    effectiveFrom: new Date(Date.UTC(1952, 10, 1)),
    effectiveTo: new Date(Date.UTC(2026, 8, 16)),
  };
  const RULE_2026 = {
    id: "pf_rule_2026_25000",
    code: "PF_RULE_2026",
    wageCeiling: 25000,
    employeeRatePct: 12,
    employerRatePct: 12,
    epsRatePct: 8.33,
    epsApplicable: true,
    effectiveFrom: new Date(Date.UTC(2026, 8, 17)),
    effectiveTo: null,
  };
  // Sep-2026 cycle 26 Aug → 25 Sep: 22 days old rule + 9 days new rule.
  const sepPf = {
    segments: pfSegmentsForWindow(
      [RULE_OLD, RULE_2026],
      new Date(Date.UTC(2026, 7, 26)),
      new Date(Date.UTC(2026, 8, 25)),
    ).segments,
    totalDays: 31,
    basis: "ceiling" as const,
  };
  // Oct-2026 cycle 26 Sep → 25 Oct: fully under the new rule.
  const octPf = {
    segments: pfSegmentsForWindow(
      [RULE_OLD, RULE_2026],
      new Date(Date.UTC(2026, 8, 26)),
      new Date(Date.UTC(2026, 9, 25)),
    ).segments,
    totalDays: 30,
    basis: "ceiling" as const,
  };
  const base = {
    workingDaysBase: 30,
    esiApplicable: false,
    pfApplicable: true,
    professionalTax: 208,
    daysPresent: 30,
    daysHalfDay: 0,
    daysAbsent: 0,
    daysPaidLeave: 0,
    carriedBalanceBefore: 0,
  };

  it("October 2026 (post-transition): PF wage capped at ₹25,000 → employee PF ₹3,000", () => {
    const c = calcLine({ ...base, basic: 30000, pf: octPf });
    expect(c.pfWage).toBe(25000);
    expect(c.pfEmployee).toBe(3000);
    expect(c.pfEmployer).toBe(3000);
    expect(c.pfEmployerEps).toBe(2083); // round(25000 × 8.33%)
    expect(c.pfEmployerEpf).toBe(917); // remainder — never the whole 12% to EPF
    expect(c.pfCeilingApplied).toBe(true);
    expect(c.pfSegments).toHaveLength(1);
    expect(c.pfSegments[0].ruleCode).toBe("PF_RULE_2026");
    expect(c.netSalary).toBe(60000 - 3000 - 208); // gross 60000, no ESI
  });

  it("October 2026: ₹20,000 basic now contributes on the full wage → ₹2,400", () => {
    const c = calcLine({ ...base, basic: 20000, pf: octPf });
    expect(c.pfWage).toBe(20000);
    expect(c.pfEmployee).toBe(2400);
    expect(c.pfCeilingApplied).toBe(false);
  });

  it("September 2026 transition cycle: both slices prorated and combined into one line", () => {
    const c = calcLine({ ...base, basic: 30000, pf: sepPf });
    const combined = (15000 * 22) / 31 + (25000 * 9) / 31;
    expect(c.pfWage).toBeCloseTo(combined, 2); // 17,903.23
    expect(c.pfEmployee).toBe(2148); // round(12% × combined)
    expect(c.pfEmployer).toBe(2148);
    expect(c.pfEmployerEpf + c.pfEmployerEps).toBe(c.pfEmployer);
    expect(c.pfSegments.map((s) => s.ruleCode)).toEqual(["PF_RULE_OLD", "PF_RULE_2026"]);
    expect(c.pfSegments.map((s) => s.days)).toEqual([22, 9]);
  });

  it("September 2026 with loss-of-pay: the LOP-reduced basic feeds the split", () => {
    // 5 absent days → basicAfterLop = 30000 × 25/30 = 25000; both prorated
    // ceilings still bind (25000 > 15000 and > 25000×9/31 per-slice shares).
    const c = calcLine({ ...base, basic: 30000, daysPresent: 25, daysAbsent: 5, pf: sepPf });
    expect(c.basicAfterLop).toBeCloseTo(25000, 0);
    const combined = (15000 * 22) / 31 + (25000 * 9) / 31;
    expect(c.pfWage).toBeCloseTo(combined, 1); // ceilings bind in both slices
    expect(c.pfEmployee).toBe(Math.round(combined * 0.12));
  });

  it("higher-wage (actual basis) member is preserved through the transition", () => {
    const c = calcLine({ ...base, basic: 30000, pf: { ...octPf, basis: "actual" } });
    expect(c.pfWage).toBe(30000);
    expect(c.pfEmployee).toBe(3600); // never auto-reduced to ₹3,000
    expect(c.pfBasisApplied).toBe("actual");
    expect(c.pfEmployerEps).toBe(2083); // EPS stays ceiling-capped
  });

  it("voluntary PF deducts from the employee only", () => {
    const c = calcLine({ ...base, basic: 20000, pf: { ...octPf, voluntaryPct: 5 } });
    expect(c.pfEmployeeStatutory).toBe(2400);
    expect(c.pfEmployeeVpf).toBe(1000);
    expect(c.pfEmployee).toBe(3400);
    expect(c.pfEmployer).toBe(2400); // no employer match on VPF
    expect(c.netSalary).toBe(40000 - 3400 - 208);
  });

  it("without pf args the legacy ₹15,000 single-rule month applies unchanged", () => {
    const c = calcLine({ ...base, basic: 20000 });
    expect(c.pfWage).toBe(15000);
    expect(c.pfEmployee).toBe(1800);
    expect(c.pfSegments[0].ruleCode).toBe("PF_LEGACY_15000");
    // The employer split is still recorded on the legacy path.
    expect(c.pfEmployerEps).toBe(1250);
    expect(c.pfEmployerEpf).toBe(550);
  });

  it("pfApplicable=false zeroes every PF figure including the audit detail", () => {
    const c = calcLine({ ...base, basic: 20000, pfApplicable: false, pf: octPf });
    expect(c.pfEmployee).toBe(0);
    expect(c.pfEmployer).toBe(0);
    expect(c.pfWage).toBe(0);
    expect(c.pfSegments).toHaveLength(0);
  });
});

describe("daysBeforeJoining — mid-cycle joiner", () => {
  // Sep-2026 cycle: 26 Aug → 25 Sep (31 calendar days).
  const start = new Date(Date.UTC(2026, 7, 26));
  const end = new Date(Date.UTC(2026, 8, 25));
  const d = (m: number, day: number) => new Date(Date.UTC(2026, m - 1, day));

  it("counts the calendar days from the cycle start up to the day before joining", () => {
    expect(daysBeforeJoining(d(9, 1), start, end)).toBe(6); // 26–31 Aug
    expect(daysBeforeJoining(d(8, 27), start, end)).toBe(1);
    expect(daysBeforeJoining(d(9, 25), start, end)).toBe(30);
  });

  it("is 0 with no join date, or one on/before the cycle start", () => {
    expect(daysBeforeJoining(null, start, end)).toBe(0);
    expect(daysBeforeJoining(undefined, start, end)).toBe(0);
    expect(daysBeforeJoining(d(8, 26), start, end)).toBe(0);
    expect(daysBeforeJoining(new Date(Date.UTC(2025, 0, 1)), start, end)).toBe(0);
  });

  it("covers the whole cycle when the join date is after it", () => {
    expect(daysBeforeJoining(d(10, 3), start, end)).toBe(31);
  });
});

describe("calcLine — pre-joining days", () => {
  const base = {
    workingDaysBase: 30,
    basic: 10000, // gross 20000
    esiApplicable: true,
    pfApplicable: true,
    professionalTax: 125,
    daysPresent: 25,
    daysHalfDay: 0,
    daysAbsent: 0,
    daysPaidLeave: 0,
    carriedBalanceBefore: 0,
  };

  it("a 1-Sep joiner with full attendance after joining is paid 24/30", () => {
    const c = calcLine({ ...base, daysBeforeJoining: 6 });
    expect(c.totalLeaveForLop).toBe(6);
    expect(c.daysAttended).toBe(24);
    expect(c.salaryBeforeEsi).toBeCloseTo(20000 - 666.67 * 6, 2);
    expect(c.basicAfterLop).toBeCloseTo(8000, 0);
  });

  it("the paid-leave allocation never covers the pre-joining days", () => {
    // One absence after joining, allocation covers 1 day: only that absence
    // is forgiven; all 6 pre-joining days stay docked.
    const c = calcLine({ ...base, daysAbsent: 1, paidLeaveCoverForLop: 5, daysBeforeJoining: 6 });
    expect(c.totalLeaveForLop).toBe(6);
  });

  it("stacks on the joiner's own loss-of-pay, capped at the working-days base", () => {
    expect(calcLine({ ...base, daysAbsent: 2, daysHalfDay: 1, daysBeforeJoining: 6 }).totalLeaveForLop).toBe(8.5);
    const all = calcLine({ ...base, daysAbsent: 5, daysBeforeJoining: 31 });
    expect(all.totalLeaveForLop).toBe(30);
    expect(all.daysAttended).toBe(0);
    expect(all.salaryBeforeEsi).toBe(0);
  });

  it("no join date in the cycle → identical to before", () => {
    expect(calcLine({ ...base, daysAbsent: 1 })).toEqual(
      calcLine({ ...base, daysAbsent: 1, daysBeforeJoining: 0 }),
    );
  });
});

describe("daysAfterRelieving — mid-cycle leaver", () => {
  // Sep-2026 cycle: 26 Aug → 25 Sep (31 calendar days).
  const start = new Date(Date.UTC(2026, 7, 26));
  const end = new Date(Date.UTC(2026, 8, 25));
  const d = (m: number, day: number) => new Date(Date.UTC(2026, m - 1, day));

  it("counts the calendar days after the relieving date up to the cycle end", () => {
    expect(daysAfterRelieving(d(9, 10), start, end)).toBe(15); // 11–25 Sep
    expect(daysAfterRelieving(d(9, 24), start, end)).toBe(1);
    expect(daysAfterRelieving(d(8, 26), start, end)).toBe(30); // worked only day 1
  });

  it("is 0 with no relieving date, or one on/after the cycle end", () => {
    expect(daysAfterRelieving(null, start, end)).toBe(0);
    expect(daysAfterRelieving(undefined, start, end)).toBe(0);
    expect(daysAfterRelieving(d(9, 25), start, end)).toBe(0);
    expect(daysAfterRelieving(d(12, 31), start, end)).toBe(0);
  });

  it("covers the whole cycle when relieved before it began", () => {
    expect(daysAfterRelieving(d(8, 20), start, end)).toBe(31);
  });
});

describe("calcLine — post-relieving days", () => {
  const base = {
    workingDaysBase: 30,
    basic: 10000, // gross 20000
    esiApplicable: true,
    pfApplicable: true,
    professionalTax: 125,
    daysPresent: 16,
    daysHalfDay: 0,
    daysAbsent: 0,
    daysPaidLeave: 0,
    carriedBalanceBefore: 0,
  };

  it("a leaver relieved 10 Sep with full attendance is paid 15/30", () => {
    const c = calcLine({ ...base, daysAfterRelieving: 15 });
    expect(c.totalLeaveForLop).toBe(15);
    expect(c.daysAttended).toBe(15);
    expect(c.salaryBeforeEsi).toBeCloseTo(20000 - 666.67 * 15, 2);
  });

  it("the paid-leave allocation never covers the post-relieving days", () => {
    const c = calcLine({ ...base, daysAbsent: 1, paidLeaveCoverForLop: 5, daysAfterRelieving: 15 });
    expect(c.totalLeaveForLop).toBe(15);
  });

  it("stacks with pre-joining days, capped at the working-days base", () => {
    // Joined 1 Sep, relieved 10 Sep: 6 + 15 not employed.
    expect(calcLine({ ...base, daysBeforeJoining: 6, daysAfterRelieving: 15 }).totalLeaveForLop).toBe(21);
    const all = calcLine({ ...base, daysBeforeJoining: 20, daysAfterRelieving: 20 });
    expect(all.totalLeaveForLop).toBe(30);
    expect(all.salaryBeforeEsi).toBe(0);
  });
});
