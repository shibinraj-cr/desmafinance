import { redirect } from "next/navigation";
import { TopBar } from "@/components/TopBar";
import { KpiCard } from "@/components/Cards";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { metaBillCaps } from "@/lib/meta-bills/access";
import { metaBillsView } from "@/lib/meta-bills/data";
import { MetaBillsClient } from "./client";

export const dynamic = "force-dynamic";

const inr = (n: number) => `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Meta Bills — every ad charge Meta took, from its API each morning, completed
 * by the GST invoices Finance uploads. A register: it posts nothing to the ledger.
 */
export default async function MetaBillsPage({ searchParams }: { searchParams: Record<string, string | string[] | undefined> }) {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) redirect("/login");
  const caps = metaBillCaps(perms);
  if (!caps.view) redirect("/finance/overview");
  const one = (k: string) => (typeof searchParams[k] === "string" ? (searchParams[k] as string) : undefined);
  const view = await metaBillsView({ month: one("month"), show: one("show"), account: one("account") });
  const t = view.totals;

  return (
    <>
      <TopBar title="Meta Bills" subtitle="Finance" />
      <div className="p-margin space-y-lg">
        <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-gutter">
          <KpiCard label="Billed" value={inr(t.total)} hint={`${t.count} ${t.count === 1 ? "bill" : "bills"}, GST included`} />
          <KpiCard label="Ad spend" value={inr(t.net)} hint="Before GST" />
          <KpiCard label="GST" value={inr(t.tax)} hint={t.missing ? `Worked out at 18% on ${t.missing} without an invoice` : "As printed on the invoices"} />
          <KpiCard label="Without an invoice" value={String(view.missingEver)} tone={view.missingEver ? "danger" : "default"} hint="Across every month" />
        </section>
        <MetaBillsClient view={view} caps={caps} />
      </div>
    </>
  );
}
