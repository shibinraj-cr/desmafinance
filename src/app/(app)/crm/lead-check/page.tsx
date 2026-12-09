import { redirect } from "next/navigation";
import { TopBar } from "@/components/TopBar";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { resolveTrackerRange } from "@/lib/wa/reply-tracker";
import { oneParam } from "@/lib/filter-params";
import { leadCheckSeesEveryone, loadLeadCheckDashboard } from "@/lib/crm-lead-check-dashboard-data";
import { LeadCheckClient } from "./client";

export const dynamic = "force-dynamic";

/**
 * Lead Handling Check — 24 hours after a lead is assigned, the candidate is
 * asked on WhatsApp whether DESMA's consultant contacted them and whether they
 * are satisfied (engine: src/lib/crm-lead-check-data.ts). This page shows the
 * answers as they come in.
 *
 * Admin and Marketing Admin see every BDE and the settings. Any other CRM user
 * sees only the check-ins about themselves — for a BDE, their own candidates —
 * next to the team's numbers.
 */
export default async function LeadCheckPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = (await searchParams) ?? {};
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) redirect("/login");

  const access = await getCrmAccess(userId, perms);
  if (!access.canViewLeads) {
    return (
      <>
        <TopBar title="Lead Check" subtitle="CRM · WhatsApp" />
        <div className="p-margin">
          <div className="rounded-xl border border-outline-variant bg-surface-container-lowest p-lg text-on-surface-variant">
            Lead Check is available to CRM users only.
          </div>
        </div>
      </>
    );
  }

  const seesEveryone = leadCheckSeesEveryone(access, perms.roleName);
  const range = resolveTrackerRange(oneParam(sp.range) ?? "7d", Date.now());
  const data = await loadLeadCheckDashboard({ range, scopeUserId: seesEveryone ? null : userId });

  return (
    <>
      <TopBar
        title="Lead Check"
        subtitle={
          seesEveryone
            ? "What candidates say on WhatsApp a day after assignment: were they contacted, and are they satisfied?"
            : "What your candidates said on WhatsApp a day after you were assigned their lead"
        }
      />
      <LeadCheckClient data={data} seesEveryone={seesEveryone} initialOutcome={oneParam(sp.outcome) ?? "all"} />
    </>
  );
}
