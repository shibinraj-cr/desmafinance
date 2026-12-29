"use client";

/**
 * "Round-robin for Meta leads": Settings → Lead Capture, directly under
 * "Auto-assign by tab" (a tab's own rule wins over the round-robin).
 *
 * The on/off switch, the members and the left-out tabs are a draft until Save,
 * which sends `expectedUpdatedAt` so two admins can't silently overwrite each
 * other. Pause / Resume act at once; anyone who can assign leads may use them,
 * here and on the Leads page strip (../leads/rotation-strip.tsx).
 */
import { useEffect, useRef, useState } from "react";
import { istDayTime, istTime } from "@/components/crm/LeadReportParts";
import { istDayKey, istDayKeyFrom } from "@/lib/dates";

// ── API shape (GET / POST /api/crm/rotation) ────────────────────────────────
// Re-declared from the server's RotationStatus so this client file never
// imports the server-side rotation lib.

export type RotationMemberStatus = "available" | "paused_today" | "paused" | "not_active_bde";

export type RotationMemberView = {
  userId: string;
  displayName: string;
  role: string;
  status: RotationMemberStatus;
  pausedUntil: string | null;
  nextUp: boolean;
  lastAt: string | null;
  /** Round-robin leads today / over the last 7 days, India time. */
  today: number;
  week: number;
};

export type RotationStatusView = {
  source: "meta";
  enabled: boolean;
  enabledAt: string | null;
  updatedAt: string | null;
  canManage: boolean;
  members: RotationMemberView[];
  excludedTabs: string[];
  /** Meta tabs that have their own "Auto-assign by tab" rule. */
  ruledTabs: string[];
  /** An "All tabs" Meta rule takes every Meta lead, leaving the round-robin nothing. */
  allTabsRule?: { assigneeName: string } | null;
  /** Meta tabs seen, with no rule and not left out: these are rotated. */
  uncoveredTabs: string[];
  /** Sheet Meta leads from the last 24 hours that nobody owns. */
  waitingUnassigned: number;
  lastRun?: { at: string; outcome: Record<string, unknown> } | null;
  /** Only when canManage. */
  options?: { bdes: { userId: string; displayName: string; role: string }[]; tabs: string[] };
};

export type RotationAction =
  | { action: "pause"; userId: string; mode: "today" | "until_resumed" }
  | { action: "resume"; userId: string }
  | { action: "save"; enabled: boolean; members: string[]; excludedTabs: string[]; expectedUpdatedAt: string | null };

type ActionResult = { ok: true; status: RotationStatusView } | { ok: false; code: string; message: string };

const MAX_MEMBERS = 20;
const MAX_EXCLUDED_TABS = 50;

const STALE_TEXT = "Someone else changed the round-robin meanwhile. The latest settings are loaded now — make your change again.";
const ERROR_TEXT: Record<string, string> = {
  duplicate_member: "A consultant is in the list twice.",
  invalid_assignee: "A consultant you added isn't an active L1/L2 BDE.",
  empty_rotation: "Add at least one consultant before switching the round-robin on.",
};

function isStatus(x: unknown): x is RotationStatusView {
  const s = x as RotationStatusView | null;
  return !!s && typeof s === "object" && typeof s.enabled === "boolean" && Array.isArray(s.members);
}

/** GET /api/crm/rotation. null when it can't be read. Never throws. */
export async function fetchRotation(): Promise<RotationStatusView | null> {
  try {
    const r = await fetch("/api/crm/rotation", { cache: "no-store" });
    if (!r.ok) return null;
    const json: unknown = await r.json();
    return isStatus(json) ? json : null;
  } catch {
    return null;
  }
}

/** POST /api/crm/rotation. Never throws. */
export async function postRotation(body: RotationAction): Promise<ActionResult> {
  try {
    const r = await fetch("/api/crm/rotation", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json: unknown = await r.json().catch(() => null);
    if (r.ok && isStatus(json)) return { ok: true, status: json };
    const err = (json ?? {}) as { error?: string; message?: string };
    const code = err.error ?? "error";
    if (code === "stale_config") return { ok: false, code, message: STALE_TEXT };
    return { ok: false, code, message: err.message ?? ERROR_TEXT[code] ?? "Could not save. Try again." };
  } catch {
    return { ok: false, code: "network", message: "Could not reach the CRM. Try again." };
  }
}

// ── Display helpers (shared with the Leads strip) ───────────────────────────

/** "2:40 pm" today, "Mon 5:00 pm" this week, "12 Dec" before that — India time. */
export function istWhen(iso: string, now: Date = new Date()): string {
  const day = istDayKey(iso);
  if (day === istDayKey(now)) return istTime(iso);
  if (day >= istDayKeyFrom(now, -6)) return istDayTime(iso);
  return new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
}

/** "A, B and C". */
function joinNames(xs: string[]): string {
  if (xs.length <= 1) return xs.join("");
  return `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

/** Same matching as tab rules: case and extra spaces are ignored. */
const tabKey = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

function uniqueTabs(xs: string[]): string[] {
  const seen = new Set<string>();
  return xs.filter((t) => {
    const k = tabKey(t);
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

const btn = "h-9 px-md rounded-lg text-label-sm font-semibold transition disabled:opacity-60";
const primary = btn + " bg-primary text-on-primary hover:bg-primary-container";
const ghost = btn + " border border-outline-variant text-on-surface-variant hover:bg-surface-container-low";
export const smallBtn =
  "h-7 px-sm rounded-lg border border-outline-variant text-label-sm font-semibold text-on-surface-variant transition hover:bg-surface-container-low disabled:opacity-60";
const chip = "inline-flex items-center px-xs py-[1px] rounded-full text-[10px] font-bold whitespace-nowrap";
const greyChip = chip + " bg-surface-container-high text-on-surface-variant";

const MEMBER_STATUS: Record<RotationMemberStatus, { label: string; cls: string }> = {
  available: { label: "Available", cls: "bg-green-100 text-green-800" },
  paused_today: { label: "Paused today", cls: "bg-amber-100 text-amber-800" },
  paused: { label: "Paused", cls: "bg-amber-100 text-amber-800" },
  not_active_bde: { label: "Not an active BDE — skipped", cls: "bg-red-100 text-red-800" },
};

function RoleBadge({ role }: { role: string }) {
  // An L1's lead gets no WhatsApp assignment intro, so say so where it's picked.
  if (role.toLowerCase() === "l1") return <span className={greyChip}>L1 — no WhatsApp intro</span>;
  return <span className={greyChip}>{role.toUpperCase()}</span>;
}

function MemberChips({ m }: { m: RotationMemberView }) {
  const st = MEMBER_STATUS[m.status] ?? { label: String(m.status), cls: "bg-surface-container-high text-on-surface-variant" };
  return (
    <>
      {m.nextUp && <span className={chip + " bg-primary text-on-primary"}>Next up</span>}
      <span
        className={chip + " " + st.cls}
        title={m.status === "paused_today" && m.pausedUntil ? `Back in the round-robin ${istDayTime(m.pausedUntil)}` : undefined}
      >
        {st.label}
      </span>
      {m.status === "paused_today" && m.pausedUntil && (
        <span className="text-label-sm text-on-surface-variant">back {istDayTime(m.pausedUntil)}</span>
      )}
    </>
  );
}

/** Pause today / Pause until resumed / Resume, by where the member stands. */
function PauseButtons({
  m,
  busy,
  onAct,
}: {
  m: RotationMemberView;
  busy: boolean;
  onAct: (body: RotationAction) => void;
}) {
  if (m.status === "not_active_bde") return null;
  const pauseToday = (
    <button type="button" className={smallBtn} disabled={busy} onClick={() => onAct({ action: "pause", userId: m.userId, mode: "today" })} aria-label={`Pause ${m.displayName} for today`}>
      Pause today
    </button>
  );
  const pauseLong = (
    <button type="button" className={smallBtn} disabled={busy} onClick={() => onAct({ action: "pause", userId: m.userId, mode: "until_resumed" })} aria-label={`Pause ${m.displayName} until resumed`}>
      Pause until resumed
    </button>
  );
  const resume = (
    <button type="button" className={smallBtn} disabled={busy} onClick={() => onAct({ action: "resume", userId: m.userId })} aria-label={`Resume ${m.displayName}`}>
      Resume
    </button>
  );
  if (m.status === "paused") return resume;
  if (m.status === "paused_today") return <>{resume}{pauseLong}</>;
  return <>{pauseToday}{pauseLong}</>;
}

const OUTCOME_LABEL: [string, string][] = [
  ["assigned", "assigned"],
  ["takenOver", "taken over"],
  ["leftWithOwner", "left with their owner"],
  ["skippedStudyAbroad", "Study Abroad, skipped"],
  ["tooOld", "too old"],
  ["noOneEligible", "nobody available"],
  ["onlyExcludedEligible", "only their last owner available"],
  ["changedMeanwhile", "assigned by someone else meanwhile"],
  ["deferred", "left for the next run"],
  ["failed", "failed"],
];

function outcomeText(outcome: Record<string, unknown>): string {
  const parts = OUTCOME_LABEL.flatMap(([k, label]) => {
    const v = outcome[k];
    const n = typeof v === "number" ? v : Array.isArray(v) ? v.length : 0;
    return n > 0 ? [`${n} ${label}`] : [];
  });
  return parts.length ? parts.join(" · ") : "nothing to assign";
}

// ── The card ────────────────────────────────────────────────────────────────

type Config = { enabled: boolean; members: string[]; excludedTabs: string[] };

const configOf = (s: RotationStatusView): Config => ({
  enabled: s.enabled,
  members: s.members.map((m) => m.userId),
  excludedTabs: s.excludedTabs,
});
const tabSetKey = (xs: string[]) => [...new Set(xs.map(tabKey))].sort().join("\n");
const sameConfig = (a: Config, b: Config) =>
  a.enabled === b.enabled && a.members.join("\n") === b.members.join("\n") && tabSetKey(a.excludedTabs) === tabSetKey(b.excludedTabs);

/**
 * `refreshKey` changes when the tab rules above are saved: those rules decide
 * which tabs the round-robin covers, so the status is re-read — keeping any
 * unsaved draft here.
 */
export function MetaRotationCard({ refreshKey }: { refreshKey?: string } = {}) {
  const [status, setStatus] = useState<RotationStatusView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Config | null>(null);
  // The saved config the draft started from, and its version for expectedUpdatedAt.
  const [base, setBase] = useState<{ updatedAt: string | null; config: Config } | null>(null);
  const [adding, setAdding] = useState("");

  const dirty = !!draft && !!base && !sameConfig(draft, base.config);

  function apply(next: RotationStatusView, keepDraft: boolean) {
    const cfg = configOf(next);
    setStatus(next);
    if (keepDraft && dirty && base) {
      // A pause/resume of our own changed only pause fields: the unsaved draft
      // still stands on the new version. Anything else → Save gets stale_config.
      if (sameConfig(cfg, base.config)) setBase({ updatedAt: next.updatedAt, config: cfg });
      return;
    }
    setDraft(cfg);
    setBase({ updatedAt: next.updatedAt, config: cfg });
  }

  /** (Re)load from the server; drops any unsaved draft. Setters only, so the mount effect can call it. */
  async function load() {
    setLoading(true);
    const next = await fetchRotation();
    if (next) {
      const cfg = configOf(next);
      setLoadFailed(false);
      setStatus(next);
      setDraft(cfg);
      setBase({ updatedAt: next.updatedAt, config: cfg });
    } else {
      setLoadFailed(true);
    }
    setLoading(false);
  }
  useEffect(() => {
    void load();
  }, []);

  const firstRefresh = useRef(true);
  useEffect(() => {
    if (firstRefresh.current) {
      firstRefresh.current = false;
      return;
    }
    void fetchRotation().then((next) => {
      if (next) apply(next, true);
    });
    // Only a change of the tab rules should refetch; `apply` reads this render's draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  async function act(body: RotationAction) {
    setBusy(true);
    setError(null);
    const res = await postRotation(body);
    setBusy(false);
    if (res.ok) {
      apply(res.status, true);
      return;
    }
    setError(res.message);
    // E.g. not_a_member after another admin's save: show where things stand now.
    const next = await fetchRotation();
    if (next) apply(next, true);
  }

  const s = status;
  const nameOf = (userId: string) =>
    s?.members.find((m) => m.userId === userId)?.displayName ??
    s?.options?.bdes.find((b) => b.userId === userId)?.displayName ??
    "Unknown consultant";

  const ruled = new Set((s?.ruledTabs ?? []).map(tabKey));
  // Who an "All tabs" Meta rule sends every Meta lead to; then nothing is left to rotate.
  const allTabsTaker = s?.allTabsRule?.assigneeName ?? null;
  const excludedNow = draft && s?.canManage ? draft.excludedTabs : (s?.excludedTabs ?? []);
  const excludedKeys = new Set(excludedNow.map(tabKey));
  const allTabs = uniqueTabs([...(s?.options?.tabs ?? []), ...(s?.uncoveredTabs ?? []), ...(s?.excludedTabs ?? []), ...excludedNow]);
  const includedTabs = allTabsTaker
    ? []
    : s?.canManage
      ? allTabs.filter((t) => !ruled.has(tabKey(t)) && !excludedKeys.has(tabKey(t)))
      : (s?.uncoveredTabs ?? []);
  // A tab with its own rule isn't offered, unless it was left out earlier: then it stays so it can be unticked.
  const tabChoices = allTabs.filter((t) => !ruled.has(tabKey(t)) || excludedKeys.has(tabKey(t)));

  function toggleTab(t: string) {
    if (!draft) return;
    const k = tabKey(t);
    if (excludedKeys.has(k)) {
      setDraft({ ...draft, excludedTabs: draft.excludedTabs.filter((x) => tabKey(x) !== k) });
      return;
    }
    if (draft.excludedTabs.length >= MAX_EXCLUDED_TABS) {
      setError(`At most ${MAX_EXCLUDED_TABS} tabs can be left out.`);
      return;
    }
    setDraft({ ...draft, excludedTabs: [...draft.excludedTabs, t] });
  }

  function addMember() {
    if (!draft || !adding) return;
    if (draft.members.includes(adding)) return;
    if (draft.members.length >= MAX_MEMBERS) {
      setError(`At most ${MAX_MEMBERS} consultants can be in the round-robin.`);
      return;
    }
    setDraft({ ...draft, members: [...draft.members, adding] });
    setAdding("");
  }

  async function save() {
    if (!draft || !base) return;
    setError(null);
    if (draft.enabled && draft.members.length === 0) {
      setError(ERROR_TEXT.empty_rotation);
      return;
    }
    if (draft.enabled && !base.config.enabled) {
      // Say who will really get leads: a paused or skipped member is named as such.
      const names = draft.members.map((id) => {
        const st = s?.members.find((m) => m.userId === id)?.status;
        const suffix = st === "paused" || st === "paused_today" ? " (paused)" : st === "not_active_bde" ? " (skipped — not an active BDE)" : "";
        return nameOf(id) + suffix;
      });
      const who =
        names.length === 1
          ? `Give every new Meta lead to ${names[0]}, starting with the next lead?`
          : `Share new Meta leads in turn between ${joinNames(names)}, starting with the next lead?`;
      const tabs = includedTabs.length ? includedTabs.join(", ") : "any Meta tab without its own rule (none seen yet)";
      const msg = allTabsTaker
        ? `Every Meta lead goes to ${allTabsTaker} by the "All tabs" rule above, so the round-robin will hand out nothing until that rule is removed. Switch it on anyway?`
        : `${who} A repeat enquiry on a lead nobody is working goes the same way. Tabs that will be included: ${tabs}.`;
      if (!confirm(msg)) return;
    } else if (!draft.enabled && base.config.enabled) {
      if (!confirm("Stop the round-robin? New Meta leads will arrive unassigned again for the Marketing Admin to hand out.")) return;
    }
    setBusy(true);
    setSaving(true);
    const res = await postRotation({
      action: "save",
      enabled: draft.enabled,
      members: draft.members,
      excludedTabs: draft.excludedTabs,
      expectedUpdatedAt: base.updatedAt,
    });
    setBusy(false);
    setSaving(false);
    if (res.ok) {
      apply(res.status, false);
      return;
    }
    setError(res.message);
    if (res.code === "stale_config") await load();
  }

  const canManage = !!s?.canManage;
  const rows = s ? (canManage && draft ? draft.members : s.members.map((m) => m.userId)) : [];
  const addable = (s?.options?.bdes ?? []).filter((b) => !draft?.members.includes(b.userId));
  const nobodyAvailable = !!s && s.enabled && !s.members.some((m) => m.status === "available");

  return (
    <div className="rounded-lg border border-outline-variant p-md space-y-sm">
      <div className="flex items-start justify-between gap-base">
        <div className="flex-1">
          <div className="text-label-sm text-on-surface font-semibold">Round-robin for Meta leads</div>
          <p className="text-label-sm text-on-surface-variant mt-[2px]">
            Each new Meta lead goes to the next consultant below, in turn. Tabs with their own rule above are not
            included. Leads already in the CRM are not touched.
            {s?.enabled && s.enabledAt && <> On since {istWhen(s.enabledAt)}.</>}
          </p>
        </div>
        {s && draft && canManage && (
          <button
            type="button"
            role="switch"
            aria-checked={draft.enabled}
            aria-label="Round-robin for Meta leads"
            disabled={busy}
            onClick={() => setDraft({ ...draft, enabled: !draft.enabled })}
            className="inline-flex shrink-0 items-center gap-xs text-label-sm font-semibold text-on-surface disabled:opacity-60"
          >
            <span
              aria-hidden
              className={"relative inline-flex h-5 w-9 rounded-full transition " + (draft.enabled ? "bg-primary" : "bg-outline-variant")}
            >
              <span
                className={
                  "absolute top-0.5 h-4 w-4 rounded-full bg-surface-container-lowest shadow-sm transition-all " +
                  (draft.enabled ? "left-[18px]" : "left-0.5")
                }
              />
            </span>
            {draft.enabled ? "On" : "Off"}
          </button>
        )}
        {s && !canManage && (
          <span className={chip + " " + (s.enabled ? "bg-green-100 text-green-800" : "bg-surface-container-high text-on-surface-variant")}>
            {s.enabled ? "ON" : "OFF"}
          </span>
        )}
      </div>

      {loading && !s && <p className="text-label-sm text-on-surface-variant">Loading…</p>}
      {!loading && loadFailed && !s && (
        <div className="flex items-center gap-base">
          <p className="text-label-sm text-error flex-1">Could not load the round-robin.</p>
          <button type="button" className={ghost} onClick={() => void load()}>
            Retry
          </button>
        </div>
      )}

      {s && (
        <>
          {allTabsTaker && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-md">
              <div className="flex items-start gap-xs">
                <span className="material-symbols-outlined text-amber-700" style={{ fontSize: 20 }} aria-hidden>
                  info
                </span>
                <p className="text-body-md text-on-surface">
                  <span className="font-semibold">Every Meta lead goes to {allTabsTaker}</span> by the &quot;All tabs&quot; rule
                  above, so the round-robin has nothing to hand out. Remove that rule to use the round-robin.
                </p>
              </div>
            </div>
          )}
          {nobodyAvailable && !allTabsTaker && (
            <div className="rounded-lg border border-error/40 bg-error-container/40 p-md">
              <div className="flex items-start gap-xs">
                <span className="material-symbols-outlined text-error" style={{ fontSize: 20 }} aria-hidden>
                  error
                </span>
                <p className="text-body-md text-on-surface">
                  <span className="font-semibold">Nobody in the round-robin can take a lead.</span> New Meta leads arrive
                  unassigned until a consultant is resumed or added.
                </p>
              </div>
            </div>
          )}
          {s.waitingUnassigned > 0 && (
            <div className="rounded-lg bg-amber-50 border border-amber-200 text-amber-900 px-md py-sm text-label-sm">
              <span className="font-semibold">
                {s.waitingUnassigned.toLocaleString()} Meta lead{s.waitingUnassigned === 1 ? "" : "s"} waiting unassigned
              </span>{" "}
              (last 24 hours). Assign them from Leads.
            </div>
          )}

          {/* Members, in tie order */}
          {rows.length === 0 ? (
            <p className="text-label-sm text-on-surface-variant">
              {canManage ? "No consultants yet. Add the BDEs who should share Meta leads." : "No consultants in the round-robin."}
            </p>
          ) : (
            <div className="rounded-lg border border-outline-variant overflow-x-auto">
              <table className="w-full text-label-sm">
                <thead className="bg-surface-container-low text-on-surface-variant">
                  <tr className="text-left">
                    <th className="px-md py-xs w-8">#</th>
                    <th className="px-md py-xs">Consultant</th>
                    <th className="px-md py-xs">Round-robin leads</th>
                    <th className="px-md py-xs">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((userId, i) => {
                    const m = s.members.find((x) => x.userId === userId) ?? null;
                    const opt = s.options?.bdes.find((b) => b.userId === userId) ?? null;
                    const role = m?.role ?? opt?.role ?? "";
                    return (
                      <tr key={userId} className="border-t border-outline-variant/60 align-top">
                        <td className="px-md py-xs text-on-surface-variant">{i + 1}</td>
                        <td className="px-md py-xs">
                          <div className="font-medium text-on-surface">{m?.displayName ?? opt?.displayName ?? "Unknown consultant"}</div>
                          <div className="mt-[2px] flex flex-wrap items-center gap-xs">
                            {role && <RoleBadge role={role} />}
                            {m ? <MemberChips m={m} /> : <span className={greyChip}>New — Save to add</span>}
                          </div>
                        </td>
                        <td className="px-md py-xs text-on-surface-variant whitespace-nowrap">
                          {m ? (
                            <>
                              Today {m.today} · 7 days {m.week} · last {m.lastAt ? istWhen(m.lastAt) : "none yet"}
                            </>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="px-md py-xs">
                          <div className="flex flex-wrap justify-end gap-xs">
                            {m && <PauseButtons m={m} busy={busy} onAct={(body) => void act(body)} />}
                            {canManage && draft && (
                              <button
                                type="button"
                                className={smallBtn}
                                disabled={busy}
                                onClick={() => setDraft({ ...draft, members: draft.members.filter((x) => x !== userId) })}
                                aria-label={`Remove ${m?.displayName ?? opt?.displayName ?? "consultant"} from the round-robin`}
                              >
                                Remove
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {canManage && draft && (
            <div className="flex flex-wrap items-end gap-sm">
              <label className="text-label-sm text-on-surface-variant">
                Add consultant
                <select
                  className="mt-[2px] block w-64 max-w-full h-9 px-xs rounded-lg border border-outline-variant bg-surface-container-lowest text-body-md"
                  value={adding}
                  disabled={busy}
                  onChange={(e) => setAdding(e.target.value)}
                >
                  <option value="">{addable.length ? "Choose consultant…" : "Every active BDE is in the list"}</option>
                  {addable.map((b) => (
                    <option key={b.userId} value={b.userId}>
                      {b.displayName} ({b.role.toUpperCase()})
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" className={ghost} disabled={busy || !adding} onClick={addMember}>
                Add
              </button>
            </div>
          )}

          {/* Tabs */}
          {allTabsTaker ? null : canManage && draft ? (
            <fieldset className="space-y-xs" disabled={busy}>
              <legend className="text-label-sm text-on-surface font-semibold">Not in round-robin</legend>
              <p className="text-label-sm text-on-surface-variant">
                Tick a tab to leave its leads out of the round-robin; they arrive unassigned, as before.
              </p>
              {tabChoices.length === 0 ? (
                <p className="text-label-sm text-on-surface-variant">No Meta tabs have sent leads yet.</p>
              ) : (
                <div className="flex flex-wrap gap-xs max-h-40 overflow-y-auto">
                  {tabChoices.map((t) => {
                    const on = excludedKeys.has(tabKey(t));
                    return (
                      <label
                        key={tabKey(t)}
                        className={
                          "inline-flex items-center gap-xs h-8 px-sm rounded-lg border text-label-sm cursor-pointer " +
                          (on ? "border-primary bg-primary/10 text-on-surface" : "border-outline-variant text-on-surface-variant")
                        }
                      >
                        <input type="checkbox" checked={on} onChange={() => toggleTab(t)} />
                        {t}
                      </label>
                    );
                  })}
                </div>
              )}
            </fieldset>
          ) : (
            <p className="text-label-sm text-on-surface-variant">
              <span className="font-medium text-on-surface">Not in round-robin:</span>{" "}
              {s.excludedTabs.length ? s.excludedTabs.join(", ") : "none"}
            </p>
          )}
          <p className="text-label-sm text-on-surface-variant">
            <span className="font-medium text-on-surface">Tabs with their own rule:</span>{" "}
            {s.ruledTabs.length ? s.ruledTabs.join(", ") : "none"}
          </p>
          <p className="text-label-sm text-on-surface-variant">
            <span className="font-medium text-on-surface">Tabs included:</span>{" "}
            {allTabsTaker
              ? "none — the \"All tabs\" rule takes every Meta lead"
              : includedTabs.length
                ? includedTabs.join(", ")
                : "none seen yet. Any new Meta tab without a rule is included."}
          </p>
          {s.lastRun && (
            <p className="text-label-sm text-on-surface-variant">
              Last run {istWhen(s.lastRun.at)}: {outcomeText(s.lastRun.outcome)}.
            </p>
          )}

          {canManage && (
            <div className="flex flex-wrap items-center gap-sm">
              <button type="button" className={primary} disabled={busy || !dirty} onClick={() => void save()}>
                {saving ? "Saving…" : "Save"}
              </button>
              {dirty && base && (
                <>
                  <button type="button" className={ghost} disabled={busy} onClick={() => setDraft(base.config)}>
                    Discard changes
                  </button>
                  <span className="text-label-sm text-on-surface-variant">Unsaved changes</span>
                </>
              )}
            </div>
          )}
        </>
      )}

      {error && (
        <p className="text-label-sm text-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
