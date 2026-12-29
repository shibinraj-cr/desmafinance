"use client";

import { Fragment, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { upload } from "@vercel/blob/client";
import { Section } from "@/components/Cards";
import { MULTIPART_THRESHOLD_BYTES, formatBytes, safeBlobFileName } from "@/lib/finance-docs";
import { MAX_META_PDF_BYTES, META_BILLS_BLOB_PREFIX, isHealthyStatus } from "@/lib/meta-bills/core";
import type { MetaBillCaps } from "@/lib/meta-bills/access";
import type { AccountRow, BillRow, MetaBillsView } from "@/lib/meta-bills/data";
import type { SyncResult } from "@/lib/meta-bills/sync";
import type { UploadResult } from "@/lib/meta-bills/upload";
import { Notice, api, day, inputCls, money, primaryBtn, secondaryBtn, td, th, when } from "../bank-statements/_ui";

type Msg = { tone: "ok" | "warn" | "error"; text: string; list?: string[] };

const monthName = (ym: string) => new Date(`${ym}-01T00:00:00Z`).toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function MetaBillsClient({ view, caps }: { view: MetaBillsView; caps: MetaBillCaps }) {
  const router = useRouter();
  const pathname = usePathname();
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const go = (next: Partial<{ month: string; show: string; account: string }>) => {
    const q = { month: view.month, show: view.show, account: view.accountId ?? "", ...next };
    const p = new URLSearchParams({ month: q.month });
    if (q.show !== "all") p.set("show", q.show);
    if (q.account) p.set("account", q.account);
    router.push(`${pathname}?${p.toString()}`);
  };

  async function run(label: string, fn: () => Promise<Msg>) {
    setBusy(label);
    setMsg(null);
    try {
      setMsg(await fn());
      router.refresh();
      return true;
    } catch (e) {
      setMsg({ tone: "error", text: e instanceof Error ? e.message : "Something went wrong. Try again." });
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function onFile(file: File | undefined) {
    if (fileRef.current) fileRef.current.value = "";
    if (!file) return;
    if (!/\.pdf$/i.test(file.name)) return setMsg({ tone: "error", text: "Choose the PDF downloaded from Meta" });
    if (file.size > MAX_META_PDF_BYTES) return setMsg({ tone: "error", text: `That file is over ${formatBytes(MAX_META_PDF_BYTES)}. Download a shorter period.` });
    await run("Uploading…", async () => {
      // A last progress event can land after the upload has resolved.
      let sent = false;
      const blob = await upload(`${META_BILLS_BLOB_PREFIX}${safeBlobFileName(file.name)}`, file, {
        access: "private",
        handleUploadUrl: "/api/finance/meta-bills/upload",
        contentType: "application/pdf",
        multipart: file.size > MULTIPART_THRESHOLD_BYTES,
        onUploadProgress: ({ percentage }) => {
          if (!sent) setBusy(`Uploading ${Math.round(percentage)}%`);
        },
      });
      sent = true;
      setBusy("Reading invoices…");
      const r = await api<UploadResult>("/api/finance/meta-bills/uploads", "POST", { pathname: blob.pathname, name: file.name });
      return { tone: r.problems.length ? "warn" : "ok", text: summary(r), list: r.problems };
    });
  }

  const broken = view.accounts.filter((a) => a.active && a.lastError);
  const unhealthy = view.accounts.filter((a) => a.active && !isHealthyStatus(a.metaStatus));

  return (
    <div className="space-y-md">
      {msg && (
        <Notice tone={msg.tone}>
          {msg.text}
          {!!msg.list?.length && <Problems list={msg.list} />}
        </Notice>
      )}
      {broken.map((a) => (
        <Notice key={a.id} tone="error">
          {a.name}: the daily import is failing. {a.lastError}
        </Notice>
      ))}
      {unhealthy.map((a) => (
        <Notice key={a.id} tone="warn">
          Meta shows {a.name} as &ldquo;{a.metaStatus}&rdquo;. Check its billing page.
        </Notice>
      ))}

      <div className="flex flex-wrap items-end gap-sm">
        <label className="space-y-xs">
          <span className="text-label-sm font-semibold block">Month</span>
          <select className={`${inputCls} w-48`} value={view.month} onChange={(e) => go({ month: e.target.value, show: "all" })}>
            {view.months.map((m) => (
              <option key={m} value={m}>
                {monthName(m)}
              </option>
            ))}
          </select>
        </label>
        {view.accounts.length > 1 && (
          <label className="space-y-xs">
            <span className="text-label-sm font-semibold block">Ad account</span>
            <select className={`${inputCls} w-56`} value={view.accountId ?? ""} onChange={(e) => go({ account: e.target.value })}>
              <option value="">All accounts</option>
              {view.accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <button type="button" className={secondaryBtn} onClick={() => go({ show: view.show === "missing" ? "all" : "missing" })}>
          {view.show === "missing" ? "Show the month" : "Show all without an invoice"}
        </button>
        {caps.upload && (
          <div className="sm:ml-auto">
            <input ref={fileRef} type="file" accept="application/pdf,.pdf" className="hidden" aria-label="Meta invoice PDF" onChange={(e) => onFile(e.target.files?.[0])} />
            <button type="button" className={primaryBtn} disabled={!!busy} onClick={() => fileRef.current?.click()}>
              <span className="material-symbols-outlined text-[18px]">upload_file</span>
              {busy ?? "Upload invoice PDF"}
            </button>
          </div>
        )}
      </div>

      <Section title={view.show === "missing" ? "Bills without an invoice" : `Bills for ${monthName(view.month)}`}>
        {view.bills.length === 0 ? (
          <p className="py-md text-on-surface-variant">
            {view.accounts.length === 0
              ? caps.manage
                ? "Add your ad account below, then upload an invoice PDF or connect Meta."
                : "An approver needs to add the ad account first."
              : view.show === "missing"
                ? "Every bill has its invoice."
                : "No bills in this month."}
          </p>
        ) : (
          <div className="overflow-x-auto -mx-lg">
            <table className="w-full text-body-md" data-testid="meta-bills">
              <thead className="bg-surface-container text-on-surface-variant text-caption uppercase tracking-wide">
                <tr>
                  <th className={th}>Date</th>
                  <th className={th}>Invoice</th>
                  <th className={`${th} text-right`}>Ad spend</th>
                  <th className={`${th} text-right`}>GST</th>
                  <th className={`${th} text-right`}>Billed</th>
                  <th className={th}>Check</th>
                  <th className={th} />
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant">
                {view.bills.map((b) => (
                  <Fragment key={b.id}>
                    <tr>
                      <td className={`${td} whitespace-nowrap`}>
                        {day(b.date)}
                        {view.accounts.length > 1 && <div className="text-caption text-on-surface-variant">{b.account}</div>}
                      </td>
                      <td className={`${td} min-w-[220px]`}>
                        {b.invoiceNumber ?? <span className="text-on-surface-variant">Not uploaded yet</span>}
                        <div className="text-caption text-on-surface-variant break-all">{b.transactionId}</div>
                      </td>
                      <td className={`${td} text-right whitespace-nowrap`}>{money(b.net)}</td>
                      <td className={`${td} text-right whitespace-nowrap`}>{money(b.tax)}</td>
                      <td className={`${td} text-right whitespace-nowrap font-semibold`}>{money(b.total)}</td>
                      <td className={td}>
                        <Check bill={b} />
                      </td>
                      <td className={`${td} text-right whitespace-nowrap`}>
                        {b.invoiceNumber && (
                          <button
                            type="button"
                            className="text-primary font-semibold hover:underline"
                            aria-expanded={open === b.id}
                            onClick={() => setOpen(open === b.id ? null : b.id)}
                          >
                            {open === b.id ? "Hide" : "Details"}
                          </button>
                        )}
                      </td>
                    </tr>
                    {open === b.id && (
                      <tr className="bg-surface-container-low">
                        <td colSpan={7} className="px-md py-md">
                          <Details bill={b} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {view.totals.count > view.bills.length && (
          <p className="text-caption text-on-surface-variant mt-sm">Showing the newest {view.bills.length} of {view.totals.count}. The totals cover all of them.</p>
        )}
        {view.totals.missing > 0 && (
          <p className="text-caption text-on-surface-variant mt-sm">
            Until its invoice is uploaded, a bill shows the day Meta logged the charge, which can be a couple of days after the bill date, and GST worked out at 18%.
          </p>
        )}
      </Section>

      {view.uploads.length > 0 && (
        <Section title="Recent uploads">
          <ul className="divide-y divide-outline-variant">
            {view.uploads.map((u) => (
              <li key={u.id} className="py-sm">
                <a className="text-primary font-semibold hover:underline break-all" href={`/api/finance/meta-bills/uploads/${u.id}/file`} target="_blank" rel="noreferrer">
                  {u.name}
                </a>
                <div className="text-caption text-on-surface-variant">
                  {[when(u.at), u.by, summary(u)].filter(Boolean).join(" · ")}
                </div>
                {u.problems.length > 0 && (
                  <div className="text-caption text-amber-800">
                    <Problems list={u.problems} />
                  </div>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {caps.manage && <Connection view={view} busy={busy} run={run} />}
    </div>
  );
}

function summary(r: { found: number; added: number; matched: number; unchanged: number; problems: string[] }): string {
  const parts = [
    r.matched && `${r.matched} matched to a charge`,
    r.added && `${r.added} new`,
    r.unchanged && `${r.unchanged} already on record`,
    r.problems.length && `${r.problems.length} not recorded`,
  ].filter(Boolean);
  return `${plural(r.found, "invoice")} read${parts.length ? `: ${parts.join(", ")}` : ""}`;
}

function Problems({ list }: { list: string[] }) {
  return (
    <ul className="list-disc pl-lg mt-xs">
      {list.slice(0, 20).map((p, i) => (
        <li key={i}>{p}</li>
      ))}
      {list.length > 20 && <li>and {list.length - 20} more</li>}
    </ul>
  );
}

function Check({ bill }: { bill: BillRow }) {
  if (bill.flags.length === 0) return <span className="text-green-700">OK</span>;
  return (
    <div className="space-y-xs">
      {bill.flags.includes("missing_invoice") && <div className="text-amber-800">Needs invoice</div>}
      {bill.flags.includes("mismatch") && <div className="text-red-700">Meta&apos;s API said {money(bill.apiNet)}</div>}
      {bill.flags.includes("warning") && <div className="text-amber-800">{bill.warning}</div>}
    </div>
  );
}

function Details({ bill }: { bill: BillRow }) {
  const facts: [string, string | null][] = [
    ["Paid with", bill.paymentMethod],
    ["Reference", bill.referenceNumber],
    ["Meta's GSTIN", bill.supplierGstin],
    ["Our GSTIN", bill.buyerGstin],
  ];
  return (
    <div className="space-y-md">
      <dl className="flex flex-wrap gap-x-lg gap-y-sm">
        {facts.map(([k, v]) => (
          <div key={k}>
            <dt className="text-caption text-on-surface-variant">{k}</dt>
            <dd>{v ?? "—"}</dd>
          </div>
        ))}
        {bill.upload && (
          <div className="self-end">
            <a
              className="text-primary font-semibold hover:underline"
              href={`/api/finance/meta-bills/uploads/${bill.upload.id}/file${bill.upload.page ? `#page=${bill.upload.page}` : ""}`}
              target="_blank"
              rel="noreferrer"
            >
              Open the invoice
            </a>
          </div>
        )}
      </dl>
      {bill.campaigns.length > 0 && (
        <table className="w-full">
          <tbody>
            {bill.campaigns.map((c, i) => (
              <Fragment key={i}>
                <tr className="border-t border-outline-variant">
                  <td className="py-xs pr-md font-semibold break-words">
                    {c.name}
                    {c.from && <span className="text-caption font-normal text-on-surface-variant"> {day(c.from)}{c.to && c.to !== c.from ? ` to ${day(c.to)}` : ""}</span>}
                  </td>
                  <td />
                  <td className="py-xs text-right whitespace-nowrap font-semibold">{money(c.amount)}</td>
                </tr>
                {c.adSets.map((s, j) => (
                  <tr key={j} className="text-on-surface-variant">
                    <td className="py-[2px] pl-md pr-md break-words">{s.name}</td>
                    <td className="py-[2px] pr-md whitespace-nowrap text-right">{s.result}</td>
                    <td className="py-[2px] text-right whitespace-nowrap">{money(s.amount)}</td>
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function Connection({ view, busy, run }: { view: MetaBillsView; busy: string | null; run: (label: string, fn: () => Promise<Msg>) => Promise<boolean> }) {
  const [token, setToken] = useState("");
  const [acc, setAcc] = useState({ adAccountId: "", name: "", importFrom: `${view.months[0]}-01` });
  const t = view.token;

  const syncNow = () =>
    run("Importing…", async () => {
      const r = await api<SyncResult>("/api/finance/meta-bills/sync", "POST");
      const failed = r.accounts.filter((a) => a.error);
      const text = r.accounts
        .filter((a) => !a.error)
        .map((a) => `${a.name}: ${plural(a.added, "new bill")}${a.finished ? "" : " so far. Run it again to continue"}`)
        .join(". ");
      return failed.length
        ? { tone: "error", text: [text, ...failed.map((a) => `${a.name}: ${a.error}`)].filter(Boolean).join(". ") }
        : { tone: "ok", text: `${text}.` };
    });

  return (
    <Section title="Meta connection">
      <div className="space-y-md">
        <p className="text-on-surface-variant">
          {t.set
            ? `Connected. The token was saved ${when(t.savedAt)}. New charges are imported every morning at 8:30.`
            : "Not connected. Until a token is saved, bills come only from the PDFs you upload."}
        </p>
        <form
          className="flex flex-wrap items-end gap-sm"
          onSubmit={async (e) => {
            e.preventDefault();
            const saved = await run("Checking…", async () => {
              await api("/api/finance/meta-bills/token", "POST", { token });
              return { tone: "ok", text: "Meta accepted the token and it is saved." };
            });
            if (saved) setToken("");
          }}
        >
          <label className="space-y-xs flex-1 min-w-[240px]">
            <span className="text-label-sm font-semibold block">{t.set ? "Replace the Meta token" : "Meta token (ads_read only)"}</span>
            <input type="password" autoComplete="off" className={inputCls} value={token} onChange={(e) => setToken(e.target.value)} />
          </label>
          <button type="submit" className={secondaryBtn} disabled={!!busy || !token.trim()}>
            Save token
          </button>
          {t.set && (
            <>
              <button
                type="button"
                className={secondaryBtn}
                disabled={!!busy}
                onClick={() => {
                  if (!window.confirm("Remove the Meta token? The daily import stops until a new one is saved.")) return;
                  void run("Removing…", async () => {
                    await api("/api/finance/meta-bills/token", "DELETE");
                    return { tone: "ok", text: "Token removed. The daily import has stopped." };
                  });
                }}
              >
                Remove
              </button>
              <button type="button" className={primaryBtn} disabled={!!busy || !view.accounts.some((a) => a.active)} onClick={syncNow}>
                {busy === "Importing…" ? busy : "Import now"}
              </button>
            </>
          )}
        </form>

        {view.accounts.length > 0 && (
          <ul className="divide-y divide-outline-variant border-y border-outline-variant">
            {view.accounts.map((a) => (
              <li key={a.id} className="py-sm flex flex-wrap items-center gap-sm">
                <div className="flex-1 min-w-[220px]">
                  <span className="font-semibold">{a.name}</span> <span className="text-on-surface-variant">{a.adAccountId}</span>
                  <div className="text-caption text-on-surface-variant">{accountLine(a)}</div>
                </div>
                <button
                  type="button"
                  className={secondaryBtn}
                  disabled={!!busy}
                  onClick={() =>
                    run("Saving…", async () => {
                      await api(`/api/finance/meta-bills/accounts/${a.id}`, "PATCH", { active: !a.active });
                      return { tone: "ok", text: a.active ? `The daily import is paused for ${a.name}.` : `The daily import is on for ${a.name}.` };
                    })
                  }
                >
                  {a.active ? "Pause import" : "Resume import"}
                </button>
              </li>
            ))}
          </ul>
        )}

        <form
          className="flex flex-wrap items-end gap-sm"
          onSubmit={async (e) => {
            e.preventDefault();
            const added = await run("Adding…", async () => {
              await api("/api/finance/meta-bills/accounts", "POST", acc);
              return { tone: "ok", text: `${acc.name} added.` };
            });
            if (added) setAcc({ ...acc, adAccountId: "", name: "" });
          }}
        >
          <label className="space-y-xs">
            <span className="text-label-sm font-semibold block">Ad account ID</span>
            <input className={`${inputCls} w-56`} inputMode="numeric" value={acc.adAccountId} onChange={(e) => setAcc({ ...acc, adAccountId: e.target.value })} />
          </label>
          <label className="space-y-xs">
            <span className="text-label-sm font-semibold block">Name</span>
            <input className={`${inputCls} w-56`} value={acc.name} onChange={(e) => setAcc({ ...acc, name: e.target.value })} />
          </label>
          <label className="space-y-xs">
            <span className="text-label-sm font-semibold block">Import charges from</span>
            <input type="date" className={`${inputCls} w-44`} value={acc.importFrom} onChange={(e) => setAcc({ ...acc, importFrom: e.target.value })} />
          </label>
          <button type="submit" className={secondaryBtn} disabled={!!busy || !acc.adAccountId.trim() || !acc.name.trim() || !acc.importFrom}>
            Add ad account
          </button>
        </form>
        <p className="text-caption text-on-surface-variant">
          Only add ad accounts whose bills are the company&apos;s. An invoice for any other account is refused.{" "}
          <Link className="text-primary hover:underline" href="/finance/expenses">
            Expenses
          </Link>{" "}
          are not created from here.
        </p>
      </div>
    </Section>
  );
}

function accountLine(a: AccountRow): string {
  return [
    a.active ? null : "Import paused",
    a.lastSyncAt ? `Last imported ${when(a.lastSyncAt)}` : "Not imported yet",
    `from ${day(a.importFrom)}`,
    a.metaStatus && `Meta status: ${a.metaStatus}`,
    a.syncNote && `Meta also reported ${a.syncNote}, not recorded here`,
  ]
    .filter(Boolean)
    .join(" · ");
}
