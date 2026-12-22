import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { canApproveHr, isHrUser } from "@/lib/hr-rbac";
import { recordAudit } from "@/lib/audit";

/**
 * Statutory ESI rule master (HrEsiRule).
 *
 * An ESIC rate or ceiling change is made HERE — by adding a new
 * effective-dated rule — never by changing application code. Creating a rule
 * closes the currently open one the day before the new effectiveFrom, so the
 * history stays gap-free and historical payroll periods keep resolving the
 * rule that governed them.
 */

const DAY = 86_400_000;

const CreateSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^[A-Z0-9_]{3,40}$/, "code must be A–Z, 0–9 and _")
    .optional(),
  wageCeiling: z.number().positive().max(10_000_000),
  employeeRatePct: z.number().min(0).max(100),
  employerRatePct: z.number().positive().max(100),
  /** yyyy-mm-dd */
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  notes: z.string().trim().max(500).nullable().optional(),
});

export async function GET() {
  const { perms } = await getCurrentUserAndPermissions();
  if (!isHrUser(perms)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const rules = await prisma.hrEsiRule.findMany({ orderBy: { effectiveFrom: "desc" } });
  return NextResponse.json({ rules });
}

export async function POST(req: Request) {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!canApproveHr(perms)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const parsed = CreateSchema.safeParse(await req.json());
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid", issues: parsed.error.issues }, { status: 400 });
  }
  const d = parsed.data;
  const effectiveFrom = new Date(`${d.effectiveFrom}T00:00:00.000Z`);
  if (isNaN(effectiveFrom.getTime())) {
    return NextResponse.json({ error: "invalid effectiveFrom" }, { status: 400 });
  }

  // Append-only, as for PF: the new rule must start strictly after every
  // existing rule. Rewriting the past would silently change what a historical
  // recompute pays.
  const latest = await prisma.hrEsiRule.findFirst({ orderBy: { effectiveFrom: "desc" } });
  if (latest && effectiveFrom.getTime() <= latest.effectiveFrom.getTime()) {
    return NextResponse.json(
      {
        error: `Effective-from must be after ${latest.effectiveFrom.toISOString().slice(0, 10)} (rule ${latest.code}). Statutory history is append-only.`,
      },
      { status: 400 },
    );
  }

  const code = d.code ?? `ESI_RULE_${d.effectiveFrom.replaceAll("-", "")}`;
  const dup = await prisma.hrEsiRule.findUnique({ where: { code } });
  if (dup) return NextResponse.json({ error: `code ${code} already exists` }, { status: 400 });

  const rule = await prisma.$transaction(async (tx) => {
    if (latest && latest.effectiveTo === null) {
      await tx.hrEsiRule.update({
        where: { id: latest.id },
        data: { effectiveTo: new Date(effectiveFrom.getTime() - DAY) },
      });
    }
    return tx.hrEsiRule.create({
      data: {
        code,
        wageCeiling: d.wageCeiling,
        employeeRatePct: d.employeeRatePct,
        employerRatePct: d.employerRatePct,
        effectiveFrom,
        effectiveTo: null,
        notes: d.notes ?? null,
        createdById: userId,
      },
    });
  });
  await recordAudit({
    entityType: "HrEsiRule",
    entityId: rule.id,
    action: "CREATE",
    userId,
    changes: {
      code,
      wageCeiling: d.wageCeiling,
      employeeRatePct: d.employeeRatePct,
      employerRatePct: d.employerRatePct,
      effectiveFrom: d.effectiveFrom,
      closedRule: latest && latest.effectiveTo === null ? latest.code : null,
    },
  });
  return NextResponse.json({ rule });
}
