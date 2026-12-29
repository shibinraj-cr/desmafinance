import { describe, it, expect } from "vitest";
import * as XLSX from "xlsx";
import {
  buildCalculationWorkbook,
  calculationFilename,
  type CalculationLine,
} from "@/lib/hr-salary-calculation-sheet";
import { canDownloadSalaryCalculation } from "@/lib/hr-rbac";
import type { Permissions } from "@/lib/rbac";

const line = (over: Partial<CalculationLine> = {}): CalculationLine => ({
  employeeId: "e1", empCode: "0001", name: "Test One", designation: "Executive",
  basicSalary: 10000, monthlySalary: 20000, totalWorkingDays: 30, dailyBasis: 666.67,
  daysAttended: 27, paidLeave: 1, unpaidLeave: 3, halfDayLeave: 0, totalLeaveForLop: 3,
  salaryBeforeEsi: 17499.99, basicAfterLop: 8750, pfWage: 8750, esiEmployee: 131,
  pfEmployee: 1050, professionalTax: 125, netSalary: 16194, adjustments: 200,
  esiEmployer: 569, pfEmployer: 1050, bankName: "Test Bank",
  bankAccount: "001234567890123456", bankIfsc: "TEST0000001", ...over,
});
const adjustments = [
  { employeeId: "e1", kind: "deduction", category: "penalty", amount: 500, note: "late" },
  { employeeId: "e1", kind: "addition", category: "incentive", amount: 500, note: null },
  { employeeId: "e1", kind: "deduction", category: "advance", amount: 300, note: null },
];

/** Round-trip through real .xlsx bytes, as HR would open it. */
function open(status = "draft") {
  const wb = buildCalculationWorkbook({
    monthKey: "2026-12", status, computedAt: new Date("2026-12-26T05:00:00Z"),
    lines: [line(), line({ employeeId: "e2", empCode: "0002", name: "Test Two", adjustments: 0 })],
    adjustments,
  });
  return XLSX.read(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }), { type: "buffer" });
}
const table = (wb: XLSX.WorkBook) =>
  XLSX.utils.sheet_to_json<Record<string, string | number>>(wb.Sheets["Calculation"], { range: 1 });

describe("salary calculation sheet", () => {
  it("each row reconciles from gross to net payable", () => {
    const r = table(open())[0];
    expect(r["LOP Amount"]).toBe(2000.01);
    expect(r["Penalty"]).toBe(500);
    expect(r["Additions"]).toBe(500);
    expect(r["Other Deductions"]).toBe(300);
    expect(r["Net Payable"]).toBe(16394);
    const n = (k: string) => Number(r[k]);
    expect(n("Monthly Gross") - n("LOP Amount") - n("Penalty")).toBeCloseTo(n("Salary Before ESI"), 2);
    expect(n("Net Before Adjustments") + n("Additions") - n("Other Deductions")).toBe(n("Net Payable"));
  });

  it("keeps codes and account numbers as text, and totals as live formulas", () => {
    const wb = open();
    const r = table(wb);
    expect(r[0]["Emp Code"]).toBe("0001");
    expect(r[0]["Account No"]).toBe("001234567890123456");
    expect(r[2]["Emp Code"]).toBe("TOTAL");
    expect(r[2]["Net Payable"]).toBe(16394 + 16194);
    expect(wb.Sheets["Calculation"]["E5"].f).toBe("SUM(E3:E4)");
  });

  it("marks a draft clearly and an approved run as approved", () => {
    expect(open().Sheets["Calculation"]["A1"].v).toContain("DRAFT, NOT APPROVED");
    expect(open("hr_approved").Sheets["Calculation"]["A1"].v).toContain("hr approved");
    expect(calculationFilename("2026-12", "draft")).toBe("Salary-Calculation-2026-12-DRAFT.xlsx");
    expect(calculationFilename("2026-12", "hr_approved")).toBe("Salary-Calculation-2026-12.xlsx");
  });

  it("itemises adjustments on their own sheet", () => {
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(open().Sheets["Adjustments"]);
    expect(rows.map((r) => [r.Type, r.Amount, r.Applied])).toEqual([
      ["Deduction", 500, "Before ESI/PF"],
      ["Addition", 500, "After net"],
      ["Deduction", 300, "After net"],
    ]);
  });
});

describe("canDownloadSalaryCalculation", () => {
  const p = (pages: string[], canApprove = false) =>
    ({ isAdmin: false, canApprove, pages }) as unknown as Permissions;
  it("allows HR approvers and salary-run roles only", () => {
    expect(canDownloadSalaryCalculation(p(["/hr/employees"], true))).toBe(true);
    expect(canDownloadSalaryCalculation(p(["/hr/salary"]))).toBe(true);
    expect(canDownloadSalaryCalculation(p(["/hr/attendance"]))).toBe(false);
    expect(canDownloadSalaryCalculation(p(["/crm/leads"], true))).toBe(false);
    expect(canDownloadSalaryCalculation(null)).toBe(false);
  });
});
