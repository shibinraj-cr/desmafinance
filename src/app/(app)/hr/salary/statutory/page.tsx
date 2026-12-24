import Link from "next/link";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { isHrUser, canApproveHr } from "@/lib/hr-rbac";
import { TopBar } from "@/components/TopBar";
import { Section } from "@/components/Cards";
import { pfRuleStatus, toPfRule } from "@/lib/hr-pf";
import { esiRuleStatus, toEsiRule } from "@/lib/hr-esi";
import { StatutorySettingsClient } from "./client";
import { EsiSettingsClient } from "./esi";

export const dynamic = "force-dynamic";

const TABS = [
  { key: "pf", label: "Provident Fund" },
  { key: "esi", label: "ESI" },
] as const;

/**
 * HR → Payroll → Statutory Settings: Provident Fund and ESI.
 *
 * Shows the effective-dated statutory rule masters the payroll engine selects
 * from by salary-period date. Future EPFO / ESIC amendments are added HERE as
 * a new rule — never as a code change — and rules that have governed a
 * payroll run are immutable.
 */
export default async function StatutorySettingsPage({
  searchParams,
}: {
  searchParams: { tab?: string };
}) {
  const { perms } = await getCurrentUserAndPermissions();
  if (!perms) redirect("/login");
  if (!isHrUser(perms)) {
    return (
      <>
        <TopBar title="Statutory Settings" />
        <div className="p-margin">
          <Section title="">
            <div className="py-lg text-center text-on-surface-variant">No access.</div>
          </Section>
        </div>
      </>
    );
  }

  const tab = searchParams.tab === "esi" ? "esi" : "pf";
  const today = new Date();
  const canEdit = canApproveHr(perms);

  let body: React.ReactNode;
  if (tab === "esi") {
    const rows = await prisma.hrEsiRule.findMany({ orderBy: { effectiveFrom: "desc" } });
    const rules = rows.map((r) => ({
      id: r.id,
      code: r.code,
      wageCeiling: Number(r.wageCeiling),
      employeeRatePct: Number(r.employeeRatePct),
      employerRatePct: Number(r.employerRatePct),
      effectiveFrom: r.effectiveFrom.toISOString().slice(0, 10),
      effectiveTo: r.effectiveTo ? r.effectiveTo.toISOString().slice(0, 10) : null,
      notes: r.notes,
      status: esiRuleStatus(toEsiRule(r), today),
    }));
    body = <EsiSettingsClient rules={rules} canEdit={canEdit} />;
  } else {
    const rows = await prisma.hrPfRule.findMany({ orderBy: { effectiveFrom: "desc" } });
    const rules = rows.map((r) => {
      const rule = toPfRule(r);
      return {
        id: r.id,
        code: r.code,
        wageCeiling: Number(r.wageCeiling),
        employeeRatePct: Number(r.employeeRatePct),
        employerRatePct: Number(r.employerRatePct),
        epsRatePct: Number(r.epsRatePct),
        epsApplicable: r.epsApplicable,
        higherWageAllowed: r.higherWageAllowed,
        effectiveFrom: r.effectiveFrom.toISOString().slice(0, 10),
        effectiveTo: r.effectiveTo ? r.effectiveTo.toISOString().slice(0, 10) : null,
        notes: r.notes,
        status: pfRuleStatus(rule, today),
      };
    });
    body = <StatutorySettingsClient rules={rules} canEdit={canEdit} />;
  }

  return (
    <>
      <TopBar
        title="Statutory Settings"
        subtitle="Effective-dated PF and ESI rules — payroll picks the rule by salary-period date"
      />
      <div className="p-margin">
        <div className="flex gap-sm border-b border-outline-variant mb-md">
          {TABS.map((t) => (
            <Link
              key={t.key}
              href={t.key === "pf" ? "/hr/salary/statutory" : `/hr/salary/statutory?tab=${t.key}`}
              className={
                "px-md py-sm border-b-2 -mb-[1px] " +
                (tab === t.key
                  ? "border-primary text-on-surface font-semibold"
                  : "border-transparent text-on-surface-variant")
              }
            >
              {t.label}
            </Link>
          ))}
        </div>
        {body}
      </div>
    </>
  );
}
