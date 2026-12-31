import Link from "next/link";
import { redirect } from "next/navigation";
import { TopBar } from "@/components/TopBar";
import { prisma } from "@/lib/prisma";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { VERDICT_LABEL, dialerLabel, phoneName, recordingVerdict, type PhoneVerdict } from "@/lib/phone-check";
import { RecordingSwitch } from "./recording-switch";

export const dynamic = "force-dynamic";

const PILL: Record<PhoneVerdict, string> = {
  likely: "bg-emerald-100 text-emerald-800",
  test: "bg-amber-100 text-amber-800",
  no: "bg-red-100 text-red-800",
};

const dateTime = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });

type Recorder = { enabled: boolean; acceptedAt: Date | null; callLogOk: boolean | null; audioOk: boolean | null; lastSyncAt: Date | null };

/** What still stands between "on" and recordings arriving. */
function recordingState(r: Recorder | null): string {
  if (!r?.enabled) return "Off";
  if (!r.acceptedAt) return "On. Waiting for the BDE to agree in the app";
  if (!r.lastSyncAt) return "Agreed. Waiting for the first call";
  if (r.callLogOk === false) return "Call log permission is off on the phone";
  if (r.audioOk === false) return "Audio files permission is off on the phone";
  return `Working. Phone last checked in ${dateTime.format(r.lastSyncAt)}`;
}

/** Which phone each active BDE uses the DesGro app on, and whether it can record calls. */
export default async function PhonesPage() {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) redirect("/login");

  const access = await getCrmAccess(userId, perms);
  if (!access.canManageSettings) {
    return (
      <>
        <TopBar title="BDE phones" subtitle="Admin" />
        <div className="p-margin">
          <div className="rounded-xl border border-outline-variant bg-surface-container-lowest p-lg text-on-surface-variant">
            CRM settings are available to administrators only.
          </div>
        </div>
      </>
    );
  }

  const bdes = await prisma.leadPulseRole.findMany({
    where: { active: true, role: { in: ["l1", "l2"] }, user: { isActive: true } },
    select: { userId: true, displayName: true, role: true, user: { select: { phoneCheck: true, callRecorder: true } } },
    orderBy: { displayName: "asc" },
  });
  const rows = bdes.map((b) => {
    const phone = b.user.phoneCheck;
    return { ...b, phone, result: phone ? recordingVerdict(phone) : null };
  });
  const count = (v: PhoneVerdict) => rows.filter((r) => r.result?.verdict === v).length;
  const waiting = rows.filter((r) => !r.phone).length;

  return (
    <>
      <TopBar title="BDE phones" subtitle="Which phones can record calls" />
      <div className="p-margin space-y-lg">
        <p className="text-body-md text-on-surface-variant">
          {rows.length} active BDEs: {count("likely")} likely to work, {count("test")} to test, {count("no")} can&apos;t
          record, {waiting} not reported. A phone reports itself when the BDE opens the DesGro app. Only a test call proves a
          phone works. Recording is on for {rows.filter((r) => r.user.callRecorder?.enabled).length}.{" "}
          <Link href="/crm/call-recordings" className="font-semibold text-primary hover:underline">
            See the recordings →
          </Link>
        </p>
        <div className="overflow-x-auto rounded-xl border border-outline-variant bg-surface-container-lowest">
          <table className="w-full text-left text-body-md">
            <thead className="border-b border-outline-variant text-label-sm text-on-surface-variant">
              <tr>
                <th className="p-md">BDE</th>
                <th className="p-md">Phone</th>
                <th className="p-md">Version</th>
                <th className="p-md">Phone app</th>
                <th className="p-md">Can record?</th>
                <th className="p-md">Reported</th>
                <th className="p-md">Recording</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.userId} className="border-b border-outline-variant align-top last:border-0">
                  <td className="p-md font-semibold">
                    {r.displayName} <span className="font-normal text-on-surface-variant">{r.role.toUpperCase()}</span>
                  </td>
                  {r.phone && r.result ? (
                    <>
                      <td className="p-md">{phoneName(r.phone)}</td>
                      <td className="p-md whitespace-nowrap">
                        {r.phone.platform === "ios" ? "iOS" : "Android"} {r.phone.osVersion ?? ""}
                      </td>
                      <td className="p-md">{dialerLabel(r.phone.dialerPackage) ?? "Not reported"}</td>
                      <td className="p-md">
                        <span className={`inline-block rounded-full px-2 py-0.5 text-label-sm font-semibold ${PILL[r.result.verdict]}`}>
                          {VERDICT_LABEL[r.result.verdict]}
                        </span>
                        <div className="mt-1 max-w-sm text-label-sm text-on-surface-variant">{r.result.reason}</div>
                      </td>
                      <td className="p-md whitespace-nowrap">{dateTime.format(r.phone.reportedAt)}</td>
                    </>
                  ) : (
                    <td className="p-md text-on-surface-variant" colSpan={5}>
                      No report yet. Ask them to close and reopen the DesGro app.
                    </td>
                  )}
                  <td className="p-md">
                    <div className="mb-1 max-w-[14rem] text-label-sm text-on-surface-variant">{recordingState(r.user.callRecorder)}</div>
                    <RecordingSwitch userId={r.userId} name={r.displayName} enabled={!!r.user.callRecorder?.enabled} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
