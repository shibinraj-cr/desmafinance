import * as XLSX from "xlsx";
import { ADJUSTMENT_CATEGORY_LABELS, type AdjustmentCategory } from "./hr-adjustment-types";

/**
 * Salary calculation workbook (.xlsx) for one run, so HR can cross-verify every
 * step BEFORE approving. Pure and Prisma-free: it lays out the figures stored
 * on the run's lines and never recalculates pay.
 *
 * Each row reads left to right as the payroll maths:
 *   gross − loss of pay − penalty = salary before ESI
 *   salary before ESI − ESI − PF − PT = net before adjustments
 *   + additions − other deductions = net payable
 */

export type CalculationLine = {
  employeeId: string;
  empCode: string;
  name: string;
  designation: string | null;
  basicSalary: number;
  monthlySalary: number;
  totalWorkingDays: number;
  dailyBasis: number;
  daysAttended: number;
  paidLeave: number;
  unpaidLeave: number;
  halfDayLeave: number;
  totalLeaveForLop: number;
  salaryBeforeEsi: number;
  basicAfterLop: number;
  pfWage: number;
  esiEmployee: number;
  pfEmployee: number;
  professionalTax: number;
  netSalary: number;
  /** Cached net of the non-penalty adjustments; what payroll actually pays. */
  adjustments: number;
  esiEmployer: number;
  pfEmployer: number;
  bankName: string | null;
  bankAccount: string | null;
  bankIfsc: string | null;
};

export type CalculationAdjustment = {
  employeeId: string;
  kind: string;
  category: string;
  amount: number;
  note: string | null;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

type Column = {
  header: string;
  width: number;
  total?: boolean;
  value: (l: CalculationLine, adj: CalculationAdjustment[]) => string | number;
};

const lopAmount = (l: CalculationLine) =>
  round2(Math.min(l.monthlySalary, l.dailyBasis * l.totalLeaveForLop));
const additions = (adj: CalculationAdjustment[]) =>
  round2(adj.filter((a) => a.kind === "addition").reduce((s, a) => s + a.amount, 0));

export const CALCULATION_COLUMNS: Column[] = [
  { header: "Emp Code", width: 10, value: (l) => l.empCode },
  { header: "Name", width: 24, value: (l) => l.name },
  { header: "Designation", width: 22, value: (l) => l.designation ?? "" },
  { header: "Basic", width: 11, total: true, value: (l) => l.basicSalary },
  { header: "Monthly Gross", width: 14, total: true, value: (l) => l.monthlySalary },
  { header: "Working Days Base", width: 17, value: (l) => l.totalWorkingDays },
  { header: "Per Day", width: 10, value: (l) => l.dailyBasis },
  { header: "Paid Days", width: 10, value: (l) => l.daysAttended },
  { header: "Paid Leave", width: 10, value: (l) => l.paidLeave },
  { header: "Unpaid Leave", width: 12, value: (l) => l.unpaidLeave },
  { header: "Half Days", width: 10, value: (l) => l.halfDayLeave },
  { header: "Total LOP Days", width: 14, value: (l) => l.totalLeaveForLop },
  { header: "LOP Amount", width: 12, total: true, value: lopAmount },
  {
    // What came off beyond loss of pay — the penalty as payroll applied it,
    // which is capped at the salary available.
    header: "Penalty",
    width: 10,
    total: true,
    value: (l) => Math.max(0, round2(l.monthlySalary - lopAmount(l) - l.salaryBeforeEsi)),
  },
  { header: "Salary Before ESI", width: 16, total: true, value: (l) => l.salaryBeforeEsi },
  { header: "Basic After LOP", width: 15, total: true, value: (l) => l.basicAfterLop },
  { header: "PF Wage", width: 11, total: true, value: (l) => l.pfWage },
  { header: "ESI (Employee)", width: 14, total: true, value: (l) => l.esiEmployee },
  { header: "PF (Employee)", width: 14, total: true, value: (l) => l.pfEmployee },
  { header: "Professional Tax", width: 15, total: true, value: (l) => l.professionalTax },
  { header: "Net Before Adjustments", width: 21, total: true, value: (l) => l.netSalary },
  { header: "Additions", width: 11, total: true, value: (_l, adj) => additions(adj) },
  {
    header: "Other Deductions",
    width: 16,
    total: true,
    value: (l, adj) => round2(additions(adj) - l.adjustments),
  },
  { header: "Net Payable", width: 13, total: true, value: (l) => round2(l.netSalary + l.adjustments) },
  { header: "ESI (Employer)", width: 14, total: true, value: (l) => l.esiEmployer },
  { header: "PF (Employer)", width: 14, total: true, value: (l) => l.pfEmployer },
  { header: "Bank", width: 16, value: (l) => l.bankName ?? "" },
  // Text, so long account numbers keep every digit.
  { header: "Account No", width: 20, value: (l) => l.bankAccount ?? "" },
  { header: "IFSC", width: 14, value: (l) => l.bankIfsc ?? "" },
];

export function calculationFilename(monthKey: string, status: string): string {
  return `Salary-Calculation-${monthKey}${status === "draft" ? "-DRAFT" : ""}.xlsx`;
}

export function buildCalculationWorkbook(args: {
  monthKey: string;
  status: string;
  /** When the lines were last computed. */
  computedAt: Date | null;
  lines: CalculationLine[];
  adjustments: CalculationAdjustment[];
}): XLSX.WorkBook {
  const byEmployee = new Map<string, CalculationAdjustment[]>();
  for (const a of args.adjustments) {
    byEmployee.set(a.employeeId, [...(byEmployee.get(a.employeeId) ?? []), a]);
  }

  const computed = args.computedAt
    ? args.computedAt.toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "—";
  const title = [
    `Salary calculation ${args.monthKey}`,
    args.status === "draft" ? "DRAFT, NOT APPROVED" : args.status.replace("_", " "),
    `computed ${computed} IST`,
  ].join(" · ");

  const body = args.lines.map((l) =>
    CALCULATION_COLUMNS.map((c) => c.value(l, byEmployee.get(l.employeeId) ?? [])),
  );
  const HEADER_ROWS = 2;
  const firstRow = HEADER_ROWS + 1;
  const lastRow = HEADER_ROWS + body.length;
  const totals = CALCULATION_COLUMNS.map((c, i): string | XLSX.CellObject => {
    if (i === 0) return "TOTAL";
    if (!c.total || body.length === 0) return "";
    const col = XLSX.utils.encode_col(i);
    return {
      t: "n",
      v: round2(body.reduce((s, r) => s + Number(r[i]), 0)),
      f: `SUM(${col}${firstRow}:${col}${lastRow})`,
    };
  });

  const ws = XLSX.utils.aoa_to_sheet([
    [title],
    CALCULATION_COLUMNS.map((c) => c.header),
    ...body,
    totals,
  ]);
  ws["!cols"] = CALCULATION_COLUMNS.map((c) => ({ wch: c.width }));

  const people = new Map(args.lines.map((l) => [l.employeeId, l]));
  const adjWs = XLSX.utils.aoa_to_sheet([
    ["Emp Code", "Name", "Type", "Category", "Amount", "Applied", "Note"],
    ...args.adjustments.flatMap((a) => {
      const p = people.get(a.employeeId);
      if (!p) return []; // no line this month, so it pays nothing
      const penalty = a.kind === "deduction" && a.category === "penalty";
      return [[
        p.empCode,
        p.name,
        a.kind === "addition" ? "Addition" : "Deduction",
        ADJUSTMENT_CATEGORY_LABELS[a.category as AdjustmentCategory] ?? a.category,
        a.amount,
        penalty ? "Before ESI/PF" : "After net",
        a.note ?? "",
      ]];
    }),
  ]);
  adjWs["!cols"] = [10, 24, 11, 18, 11, 14, 40].map((wch) => ({ wch }));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Calculation");
  XLSX.utils.book_append_sheet(wb, adjWs, "Adjustments");
  return wb;
}
