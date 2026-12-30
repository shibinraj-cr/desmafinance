import { cookies } from "next/headers";
import { AGENCY_COOKIE, resolveAgencySession } from "@/lib/agency-auth";
import { AGENCY_PERIODS, agencyFiltersFromQuery, getAgencyDashboard, type AgencyCampaignRow } from "@/lib/agency-dashboard";
import { LEAD_QUALITIES, leadQualityMeta } from "@/lib/crm-lead-quality";

export const dynamic = "force-dynamic";
export const metadata = { title: "Meta lead status", robots: { index: false, follow: false } };

const field = "h-10 px-md rounded-lg border border-outline-variant bg-surface-container-lowest text-body-md text-on-surface";
const button = "h-10 px-lg rounded-lg bg-primary text-on-primary text-label-sm font-semibold";
const th = "px-md py-sm font-medium whitespace-nowrap";
const td = "px-md py-sm";

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
const pct = (n: number, of: number) => (of ? `${Math.round((n / of) * 1000) / 10}%` : "—");

/**
 * The marketing agency's dashboard. Outside the DesGro shell on purpose: it can
 * only reach getAgencyDashboard(), which never reads a candidate's details.
 */
export default async function AgencyPage({ searchParams }: { searchParams: Record<string, string | string[] | undefined> }) {
  const agency = await resolveAgencySession(cookies().get(AGENCY_COOKIE)?.value);
  if (!agency) return <SignIn error={searchParams.error} />;

  const f = agencyFiltersFromQuery(searchParams);
  const d = await getAgencyDashboard(f);
  const link = (page: number) => {
    const q = new URLSearchParams({ days: String(f.days), page: String(page) });
    if (f.campaign) q.set("campaign", f.campaign);
    if (f.stage) q.set("stage", f.stage);
    return `/agency?${q}`;
  };

  return (
    <Shell name={agency.name}>
      <div>
        <h1 className="text-h1 text-on-surface">Meta lead status</h1>
        <p className="text-body-md text-on-surface-variant">
          Leads from your Meta lead sheet, by the day they came in, and where each one stands now. A person who enquires
          again is counted once.
        </p>
      </div>

      <form method="get" action="/agency" className="flex flex-wrap items-end gap-sm">
        <Pick label="Period" name="days" value={String(f.days)} options={AGENCY_PERIODS.map((p) => [p.value, p.label])} />
        <Pick label="Campaign" name="campaign" value={f.campaign ?? ""} options={[["", "All campaigns"], ...d.campaignNames.map((c): [string, string] => [c, c])]} />
        <Pick label="Stage (lead list)" name="stage" value={f.stage ?? ""} options={[["", "All stages"], ...d.stages.map((s): [string, string] => [s.id, s.label])]} />
        <button className={button}>Show</button>
      </form>

      <section className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-sm">
        <Tile label="Leads" value={d.total.leads} />
        {d.stages.map((s) => (
          <Tile key={s.id} label={s.label} value={d.total.byStage[s.id] ?? 0} note={pct(d.total.byStage[s.id] ?? 0, d.total.leads)} />
        ))}
      </section>

      <Card title="By campaign">
        {d.campaigns.length === 0 ? (
          <p className="p-md text-body-md text-on-surface-variant">No leads in this period.</p>
        ) : (
          <table className="w-full text-body-sm">
            <thead className="text-left text-on-surface-variant border-b border-outline-variant">
              <tr>
                <th className={th}>Campaign</th>
                <th className={th + " text-right"}>Leads</th>
                {d.stages.map((s) => <th key={s.id} className={th + " text-right"}>{s.label}</th>)}
                {LEAD_QUALITIES.map((q) => <th key={q.value} className={th + " text-right"}>Rated {q.label}</th>)}
              </tr>
            </thead>
            <tbody>
              {[...d.campaigns, ...(d.campaigns.length > 1 ? [d.total] : [])].map((r: AgencyCampaignRow) => (
                <tr key={r.campaign} className={"border-b border-outline-variant last:border-0 text-on-surface " + (r === d.total ? "font-semibold" : "")}>
                  <td className={td + " min-w-[14rem]"}>{r.campaign}</td>
                  <td className={td + " text-right tabular-nums"}>{r.leads}</td>
                  {d.stages.map((s) => <td key={s.id} className={td + " text-right tabular-nums"}>{r.byStage[s.id] ?? 0}</td>)}
                  {LEAD_QUALITIES.map((q) => <td key={q.value} className={td + " text-right tabular-nums"}>{r.quality[q.value]}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Card title={`Leads (${d.leadCount})`}>
        {d.leads.length === 0 ? (
          <p className="p-md text-body-md text-on-surface-variant">No leads match these filters.</p>
        ) : (
          <table className="w-full text-body-sm">
            <thead className="text-left text-on-surface-variant border-b border-outline-variant">
              <tr>
                {["Submitted (IST)", "Campaign", "Stage", "Status", "Quality", "Last update (IST)"].map((h) => <th key={h} className={th}>{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {d.leads.map((l, i) => (
                <tr key={i} className="border-b border-outline-variant last:border-0 text-on-surface">
                  <td className={td + " whitespace-nowrap"}>{when(l.submittedAt)}</td>
                  <td className={td}>{l.campaign}</td>
                  <td className={td}>{l.stage}</td>
                  <td className={td}>{l.status ?? "—"}</td>
                  <td className={td}>{leadQualityMeta(l.quality)?.label ?? "Not rated"}</td>
                  <td className={td + " whitespace-nowrap"}>{when(l.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {d.pages > 1 && (
        <nav className="flex items-center gap-md text-label-sm text-on-surface" aria-label="Pages">
          {d.page > 1 && <a className="underline" href={link(d.page - 1)}>Previous</a>}
          <span>Page {d.page} of {d.pages}</span>
          {d.page < d.pages && <a className="underline" href={link(d.page + 1)}>Next</a>}
        </nav>
      )}
    </Shell>
  );
}

function SignIn({ error }: { error: string | string[] | undefined }) {
  return (
    <Shell>
      <form method="post" action="/api/agency/login" className="mx-auto max-w-sm space-y-md rounded-xl border border-outline-variant bg-surface-container-lowest p-lg">
        <h1 className="text-h2 text-on-surface">Agency sign in</h1>
        {error && (
          <p role="alert" className="text-body-sm text-error">
            {error === "wait" ? "Too many tries. Wait 10 minutes, then try again." : "Wrong username or password. After several wrong tries, sign-in pauses for 15 minutes."}
          </p>
        )}
        <label className="block text-label-sm text-on-surface-variant">
          Username
          <input name="username" autoComplete="username" autoCapitalize="none" required className={field + " mt-xs w-full"} />
        </label>
        <label className="block text-label-sm text-on-surface-variant">
          Password
          <input name="password" type="password" autoComplete="current-password" required className={field + " mt-xs w-full"} />
        </label>
        <button className={button + " w-full"}>Sign in</button>
      </form>
    </Shell>
  );
}

function Shell({ name, children }: { name?: string; children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-surface">
      <header className="border-b border-outline-variant bg-surface-container-lowest">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-sm px-md sm:px-lg py-md">
          <span className="text-h3 font-extrabold text-on-surface">DESMA International</span>
          {name && (
            <form method="post" action="/api/agency/logout" className="ml-auto flex items-center gap-md text-label-sm text-on-surface-variant">
              <span>{name}</span>
              <button className="underline">Sign out</button>
            </form>
          )}
        </div>
      </header>
      <main className="mx-auto max-w-7xl px-md sm:px-lg py-lg space-y-lg">{children}</main>
    </div>
  );
}

function Pick({ label, name, value, options }: { label: string; name: string; value: string; options: (readonly [string, string])[] }) {
  return (
    <label className="block max-w-full text-label-sm text-on-surface-variant">
      {label}
      <select key={value} name={name} defaultValue={value} className={field + " mt-xs block max-w-full sm:max-w-xs"}>
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </label>
  );
}

function Tile({ label, value, note }: { label: string; value: number; note?: string }) {
  return (
    <div className="rounded-xl border border-outline-variant bg-surface-container-lowest p-md">
      <div className="text-label-sm text-on-surface-variant">{label}</div>
      <div className="text-h2 text-on-surface tabular-nums">{value.toLocaleString("en-IN")}</div>
      {note && <div className="text-label-sm text-on-surface-variant">{note}</div>}
    </div>
  );
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-outline-variant bg-surface-container-lowest">
      <h2 className="border-b border-outline-variant px-md py-sm text-h3 text-on-surface">{title}</h2>
      <div className="overflow-x-auto">{children}</div>
    </section>
  );
}
