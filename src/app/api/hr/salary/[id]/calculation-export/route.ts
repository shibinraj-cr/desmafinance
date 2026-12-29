import { NextResponse } from "next/server";
import * as XLSX from "xlsx";
import { prisma } from "@/lib/prisma";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { canDownloadSalaryCalculation } from "@/lib/hr-rbac";
import { effectiveDesignation } from "@/lib/hr-salary-engine";
import { buildCalculationWorkbook, calculationFilename } from "@/lib/hr-salary-calculation-sheet";

export const dynamic = "force-dynamic";

/**
 * Salary calculation sheet (.xlsx) for cross-verification. Unlike the Axis file
 * and the statutory returns it is available while the run is still a DRAFT:
 * checking the figures is what HR does before Approve & lock.
 */
export async function GET(_req: Request, { params }: { params: { id: string } }) {
  const { perms, userId } = await getCurrentUserAndPermissions();
  if (!canDownloadSalaryCalculation(perms)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const run = await prisma.hrSalaryRun.findUnique({
    where: { id: params.id },
    include: {
      lines: {
        include: {
          employee: {
            select: {
              empCode: true,
              name: true,
              designation: true,
              designationRef: { select: { name: true } },
            },
          },
        },
        orderBy: { employee: { empCode: "asc" } },
      },
      adjustments: { orderBy: { createdAt: "asc" } },
    },
  });
  if (!run) return NextResponse.json({ error: "not found" }, { status: 404 });

  const wb = buildCalculationWorkbook({
    monthKey: run.monthKey,
    status: run.status,
    // Every compute rebuilds the lines, so their creation time is the run's.
    computedAt: run.lines[0]?.createdAt ?? null,
    lines: run.lines.map((l) => ({
      employeeId: l.employeeId,
      empCode: l.employee.empCode,
      name: l.employee.name,
      designation: effectiveDesignation(l.employee),
      basicSalary: Number(l.basicSalary),
      monthlySalary: Number(l.monthlySalary),
      totalWorkingDays: Number(l.totalWorkingDays),
      dailyBasis: Number(l.dailyBasis),
      daysAttended: Number(l.daysAttended),
      paidLeave: Number(l.paidLeave),
      unpaidLeave: Number(l.unpaidLeave),
      halfDayLeave: Number(l.halfDayLeave),
      totalLeaveForLop: Number(l.totalLeaveForLop),
      salaryBeforeEsi: Number(l.salaryBeforeEsi),
      basicAfterLop: Number(l.basicAfterLop),
      pfWage: Number(l.pfWage),
      esiEmployee: Number(l.esiEmployee),
      pfEmployee: Number(l.pfEmployee),
      professionalTax: Number(l.professionalTax),
      netSalary: Number(l.netSalary),
      adjustments: Number(l.adjustments),
      esiEmployer: Number(l.esiEmployer),
      pfEmployer: Number(l.pfEmployer),
      bankName: l.bankName,
      bankAccount: l.bankAccount,
      bankIfsc: l.bankIfsc,
    })),
    adjustments: run.adjustments.map((a) => ({
      employeeId: a.employeeId,
      kind: a.kind,
      category: a.category,
      amount: Number(a.amount),
      note: a.note,
    })),
  });
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

  const filename = calculationFilename(run.monthKey, run.status);
  await prisma.hrAuditLog.create({
    data: {
      actorUserId: userId,
      eventType: "salary_calculation_downloaded",
      entityType: "HrSalaryRun",
      entityId: run.id,
      metadata: { monthKey: run.monthKey, status: run.status, filename, lines: run.lines.length },
    },
  });

  return new NextResponse(buf, {
    status: 200,
    headers: {
      "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "no-store",
    },
  });
}
