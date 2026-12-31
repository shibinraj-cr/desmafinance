import type { Prisma } from "@prisma/client";
import Link from "next/link";
import { redirect } from "next/navigation";
import { TopBar } from "@/components/TopBar";
import { talkTime } from "@/lib/call-recording";
import { CALL_RECORDINGS_PAGE, callListInclude, canReviewCalls, linkNewLeads } from "@/lib/call-recording-data";
import { getCrmAccess } from "@/lib/crm-rbac";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { DeleteRecording } from "./delete-button";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;
const VIEWS = {
  all: { label: "All calls", where: { durationSec: { gt: 0 } } },
  unmatched: { label: "Not in DesGro", where: { leadId: null, durationSec: { gt: 0 } } },
  missing: { label: "No recording", where: { status: "missing" } },
  requests: { label: "Asked to delete", where: { deleteRequestedAt: { not: null }, status: { not: "deleted" } } },
} satisfies Record<string, { label: string; where: Prisma.PhoneCallWhereInput }>;
type View = keyof typeof VIEWS;

const STATUS: Record<string, string> = {
  waiting: "Waiting for the phone",
  missing: "No recording found",
  deleted: "Deleted",
};

const dateTime = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const share = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "–");

/** Every answered call from the recorded work phones, for the people who review them. */
export default async function CallRecordingsPage({ searchParams }: { searchParams: Record<string, string | string[] | undefined> }) {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) redirect("/login");
  const access = await getCrmAccess(userId, perms);
  if (!canReviewCalls(access, perms)) {
    return (
      <>
        <TopBar title="Call Recordings" subtitle="CRM" />
        <div className="p-margin">
          <div className="rounded-xl border border-outline-variant bg-surface-container-lowest p-lg text-on-surface-variant">
            Call recordings are available to managers only.
          </div>
        </div>
      </>
    );
  }

  await linkNewLeads();

  const wantedView = one(searchParams.view) ?? "all";
  const view: View = wantedView in VIEWS ? (wantedView as View) : "all";
  const bde = one(searchParams.bde) || null;
  const page = Math.max(1, Math.floor(Number(one(searchParams.page))) || 1);
  const mine: Prisma.PhoneCallWhereInput = bde ? { userId: bde } : {};
  const where: Prisma.PhoneCallWhereInput = { ...mine, ...VIEWS[view].where };

  // How well it works: answered calls of the last 14 days, leaving the phone half an hour to upload.
  const now = Date.now();
  const settled: Prisma.PhoneCallWhereInput = {
    ...mine,
    durationSec: { gt: 0 },
    startedAt: { gte: new Date(now - 14 * 86_400_000), lt: new Date(now - 30 * 60_000) },
  };

  const [calls, total, recorders, answered, arrived, matched, missing, requests] = await Promise.all([
    prisma.phoneCall.findMany({
      where,
      orderBy: { startedAt: "desc" },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: {
        ...callListInclude,
        deletedBy: { select: { username: true } },
        accessLog: {
          where: { action: "play" },
          orderBy: { at: "desc" },
          select: { at: true, user: { select: { username: true, leadPulseRole: { select: { displayName: true } } } } },
        },
      },
    }),
    prisma.phoneCall.count({ where }),
    prisma.callRecorder.findMany({
      select: { userId: true, user: { select: { username: true, leadPulseRole: { select: { displayName: true } } } } },
    }),
    prisma.phoneCall.count({ where: settled }),
    prisma.phoneCall.count({ where: { ...settled, uploadedAt: { not: null } } }),
    prisma.phoneCall.count({ where: { ...settled, leadId: { not: null } } }),
    prisma.phoneCall.count({ where: { ...mine, ...VIEWS.missing.where } }),
    prisma.phoneCall.count({ where: { ...mine, ...VIEWS.requests.where } }),
  ]);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const link = (o: { view?: View; bde?: string | null; page?: number }) => {
    const q = new URLSearchParams();
    const v = o.view ?? view;
    const b = o.bde === undefined ? bde : o.bde;
    if (v !== "all") q.set("view", v);
    if (b) q.set("bde", b);
    if (o.page && o.page > 1) q.set("page", String(o.page));
    return `${CALL_RECORDINGS_PAGE}${q.size ? `?${q}` : ""}`;
  };
  const badge: Partial<Record<View, number>> = { missing, requests };
  const pill = (on: boolean) =>
    `inline-flex h-9 items-center rounded-lg px-md text-label-sm font-semibold ${on ? "bg-surface-container-high text-on-surface" : "text-on-surface-variant hover:bg-surface-container-low"}`;

  return (
    <>
      <TopBar title="Call Recordings" subtitle="Calls on the BDEs' work phones" />
      <div className="p-margin space-y-lg">
        <p className="text-body-md text-on-surface-variant">
          Last 14 days: {answered} answered calls, {share(arrived, answered)} with a recording, {share(matched, answered)} matched to
          a lead. Every play is logged.{" "}
          {access.canManageSettings && (
            <Link href="/crm/settings/phones" className="font-semibold text-primary hover:underline">
              Choose which BDEs are recorded →
            </Link>
          )}
        </p>

        <div className="flex flex-wrap items-center gap-xs">
          {(Object.keys(VIEWS) as View[]).map((v) => (
            <Link key={v} href={link({ view: v })} className={pill(v === view)}>
              {VIEWS[v].label}
              {badge[v] ? ` (${badge[v]})` : ""}
            </Link>
          ))}
        </div>
        {recorders.length > 1 && (
          <div className="flex flex-wrap items-center gap-xs">
            <Link href={link({ bde: null })} className={pill(!bde)}>
              All BDEs
            </Link>
            {recorders.map((r) => (
              <Link key={r.userId} href={link({ bde: r.userId })} className={pill(bde === r.userId)}>
                {r.user.leadPulseRole?.displayName ?? r.user.username}
              </Link>
            ))}
          </div>
        )}

        {calls.length === 0 ? (
          <div className="rounded-xl border border-outline-variant bg-surface-container-lowest p-lg text-on-surface-variant">
            {recorders.length ? "No calls here." : "No BDE's phone is being recorded yet."}
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-outline-variant bg-surface-container-lowest">
            <table className="w-full text-left text-body-md">
              <thead className="border-b border-outline-variant text-label-sm text-on-surface-variant">
                <tr>
                  <th className="p-md">When</th>
                  <th className="p-md">BDE</th>
                  <th className="p-md">Lead</th>
                  <th className="p-md">Call</th>
                  <th className="p-md">Recording</th>
                  <th className="p-md" />
                </tr>
              </thead>
              <tbody>
                {calls.map((c) => {
                  const listeners = Array.from(
                    new Set(c.accessLog.map((a) => a.user?.leadPulseRole?.displayName ?? a.user?.username ?? "Former user")),
                  );
                  return (
                    <tr key={c.id} className="border-b border-outline-variant align-top last:border-0">
                      <td className="whitespace-nowrap p-md">{dateTime.format(c.startedAt)}</td>
                      <td className="p-md">{c.user.leadPulseRole?.displayName ?? c.user.username}</td>
                      <td className="p-md">
                        {c.lead ? (
                          <Link href={`/crm/leads/${c.lead.id}`} className="font-semibold text-primary hover:underline">
                            {c.lead.candidateName}
                          </Link>
                        ) : (
                          <>
                            {c.phoneE164 ?? c.phone ?? "Hidden number"}
                            <div className="text-label-sm text-on-surface-variant">Not in DesGro</div>
                          </>
                        )}
                      </td>
                      <td className="whitespace-nowrap p-md">
                        {c.direction === "incoming" ? "Incoming" : "Outgoing"}
                        <div className="text-label-sm text-on-surface-variant">{talkTime(c.durationSec)}</div>
                      </td>
                      <td className="p-md">
                        {c.status === "uploaded" ? (
                          <audio controls preload="none" src={`/api/crm/call-recordings/${c.id}/audio`} className="h-9 w-64" />
                        ) : (
                          <span className="text-on-surface-variant">
                            {STATUS[c.status] ?? c.status}
                            {c.deletedBy ? ` by ${c.deletedBy.username}` : ""}
                          </span>
                        )}
                        {listeners.length > 0 && (
                          <div className="mt-1 text-label-sm text-on-surface-variant">Played by {listeners.join(", ")}</div>
                        )}
                        {c.deleteRequestedAt && c.status !== "deleted" && (
                          <div className="mt-1 text-label-sm font-semibold text-error">The BDE says this was personal</div>
                        )}
                      </td>
                      <td className="p-md">{c.status !== "deleted" && <DeleteRecording id={c.id} />}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {pages > 1 && (
          <div className="flex items-center gap-md text-label-sm text-on-surface-variant">
            {page > 1 && <Link href={link({ page: page - 1 })} className="font-semibold text-primary hover:underline">← Newer</Link>}
            Page {page} of {pages}
            {page < pages && <Link href={link({ page: page + 1 })} className="font-semibold text-primary hover:underline">Older →</Link>}
          </div>
        )}
      </div>
    </>
  );
}
