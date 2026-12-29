"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MultiSelect } from "@/components/MultiSelect";
import { RemarketingDialog, remarketingAskFrom, type RemarketingAsk } from "@/components/crm/RemarketingDialog";
import Link from "next/link";
import { WaComposer, type WaTemplateOpt } from "@/components/crm/WaComposer";
import { WaAttachment } from "@/components/crm/WaAttachment";
import { WaMessageText } from "@/components/crm/WaMessageText";
import { DM_CHANNEL_NAME, DmBubble, DmComposer, type DmMessage } from "@/components/crm/DmThread";
import { mergeInboxLists } from "@/lib/inbox-merge";
import { statusTooltip } from "@/lib/wa/status-label";
import { fromIstWallClock, istDayKeyFrom } from "@/lib/dates";
import { isOtherQualification, qualificationText, QUALIFICATION_OTHER_MAX, daysInStatus } from "@/lib/crm";
import { leadQualityMeta, type LeadQualityRating, type QualityReasonOpt } from "@/lib/crm-lead-quality";
import { LeadQualityDialog, QualityPill, qualityDraftFrom } from "@/components/crm/LeadQualityPicker";

/**
 * The three-pane inbox: conversation list | thread | lead context — WhatsApp,
 * Instagram and Messenger together.
 *
 * The channels stay separate underneath (different tables, different sending
 * rules) and meet only here: two lists fetched side by side and merged, and one
 * thread pane that swaps its bubbles and send box by channel.
 *
 * The right-hand rail is the whole argument for reading WhatsApp here instead of
 * in Wabis — stage, service, source and temperature sitting beside the message
 * being answered. Without it this is a worse WhatsApp client.
 */

type Channel = "whatsapp" | "instagram" | "messenger";
type ChannelTab = "all" | Channel;

/** One open chat. WhatsApp and DM ids come from different tables, so an id alone is ambiguous. */
type Selected = { kind: "wa" | "dm"; id: string };

const chatUrl = (s: Selected) => `/api/crm/${s.kind}/conversations/${s.id}`;

const CHANNEL_TABS: { key: ChannelTab; label: string }[] = [
  { key: "all", label: "All" },
  { key: "whatsapp", label: "WhatsApp" },
  { key: "instagram", label: "Instagram" },
  { key: "messenger", label: "Messenger" },
];

const CHANNEL_META: Record<Channel, { label: string; cls: string }> = {
  whatsapp: { label: "WhatsApp", cls: "bg-emerald-500/15 text-emerald-700" },
  instagram: { label: "Instagram", cls: "bg-pink-500/15 text-pink-700" },
  messenger: { label: "Messenger", cls: "bg-blue-500/15 text-blue-700" },
};

/** `needsL2` is WhatsApp only: the auto-ask it follows never runs on the other channels. */
type Counts = { needsReply: number; autoReplied: number; unread: number; unassigned: number; needsL2?: number };
/** Rows per channel, and how many more each "Show more" asks for. The APIs stop at MAX_ROWS. */
const PAGE_SIZE = 50;
const MAX_ROWS = 500;

const NO_COUNTS: Counts = { needsReply: 0, autoReplied: 0, unread: 0, unassigned: 0, needsL2: 0 };

type InboxRow = {
  id: string;
  channel: Channel;
  /** The lead's name, else the number or handle. */
  title: string;
  status: string;
  unreadCount: number;
  lastMessageAt: string | null;
  lastInboundAt: string | null;
  sessionOpen: boolean;
  awaitingReply: boolean;
  autoReplied: boolean;
  preview: string | null;
  previewDirection: string | null;
  lead: { id: string; candidateName: string; statusLabel: string | null; statusColor: string | null } | null;
  assignedTo: { id: string; name: string } | null;
  sourceCampaign: string | null;
};

type ThreadMessage = {
  id: string;
  direction: string;
  type: string;
  body: string | null;
  unsupportedType: string | null;
  mediaMime: string | null;
  fileName: string | null;
  hasMedia: boolean;
  templateName: string | null;
  waStatus: string | null;
  waErrorCode: string | null;
  waErrorMessage: string | null;
  waStatusAt: string | null;
  occurredAt: string;
  sentByName: string | null;
};

type Thread = {
  id: string;
  channel: Channel;
  title: string;
  /** WhatsApp only. */
  phoneE164: string | null;
  /** Instagram only. */
  username: string | null;
  /** DMs only: what the candidate has given so far, for a chat with no lead yet. */
  contact: { name: string | null; email: string | null; phone: string | null } | null;
  status: string;
  awaitingReply: boolean;
  lastInboundAt: string | null;
  sessionExpiresAt: string | null;
  sessionOpen: boolean;
  lead: {
    id: string;
    candidateName: string;
    email: string | null;
    phone: string | null;
    statusId: string | null;
    serviceId: string | null;
    sourceId: string | null;
    qualificationId: string | null;
    qualificationOther: string | null;
    subStatusId: string | null;
    subStatusLabel: string | null;
    subStatusSince: string | null;
    country: string | null;
    studyDestination: string | null;
    temperature: string | null;
    quality: {
      rating: LeadQualityRating | null;
      reason: { id: string; label: string } | null;
      note: string | null;
      /** ISO — when the rating becomes mandatory; null = never. */
      dueAt: string | null;
    };
    statusLabel: string | null;
    statusColor: string | null;
    serviceName: string | null;
    sourceLabel: string | null;
    qualificationLabel: string | null;
  } | null;
  assignedTo: { id: string; name: string } | null;
  /** Exactly one of the two is filled, by channel. */
  messages: ThreadMessage[];
  dmMessages: DmMessage[];
  truncated: boolean;
  duplicates: LeadDuplicate[];
  activity: { id: string; type: string; summary: string | null; occurredAt: string; actorName: string | null }[];
};


/** Group statuses by heading, preserving the API's journey order. */
function groupedByHeading<T extends { group: string }>(rows: T[]): [string, T[]][] {
  const out: [string, T[]][] = [];
  for (const r of rows) {
    const last = out[out.length - 1];
    if (last && last[0] === (r.group || "")) last[1].push(r);
    else out.push([r.group || "", [r]]);
  }
  return out;
}

/** "12d" — how long the lead has been in its current status, for the rail. */
function statusAgeSuffix(since: string | null): string {
  const days = daysInStatus(since);
  return days === null ? "" : `${days}d`;
}

/** The status as one line for the read-only rail. */
function statusSummary(label: string | null, since: string | null): string {
  if (!label) return "—";
  const suffix = statusAgeSuffix(since);
  return suffix ? `${label} · ${suffix}` : label;
}

type LeadDuplicate = {
  id: string;
  candidateName: string;
  email: string | null;
  phone: string | null;
  matchedOn: string;
  status: { label: string; color: string | null };
};

export type InboxMasters = {
  statuses: { id: string; label: string; color: string | null }[];
  services: { id: string; label: string }[];
  sources: { id: string; label: string }[];
  qualifications: { id: string; label: string }[];
  subStatuses: { id: string; label: string; group: string }[];
  qualityReasons: QualityReasonOpt[];
  countries: string[];
};

/** Re-exported so the page can keep importing its prop types from one place. */
type TemplateOpt = WaTemplateOpt;
type BdeOpt = { userId: string; displayName: string };

const FILTERS = [
  { key: "needs_reply", label: "Needs reply", countKey: "needsReply" as const },
  // Nobody answered, but an automated message went after theirs — their turn
  // now, but still worth a person's look (see wa/reply-state).
  { key: "auto_replied", label: "Bot replied", countKey: "autoReplied" as const },
  // WhatsApp leads whose basics are in and who have no L2 yet (see NEEDS_L2_WHERE).
  { key: "needs_l2", label: "Need to Assign to L2", countKey: "needsL2" as const },
  { key: "mine", label: "Mine", countKey: null },
  { key: "unread", label: "Unread", countKey: "unread" as const },
  { key: "unassigned", label: "Unassigned", countKey: "unassigned" as const },
  { key: "all", label: "All", countKey: null },
];

const WA_STATUS_GLYPH: Record<string, { icon: string; cls: string; label: string }> = {
  sent: { icon: "done", cls: "text-on-surface-variant", label: "Sent" },
  delivered: { icon: "done_all", cls: "text-on-surface-variant", label: "Delivered" },
  read: { icon: "done_all", cls: "text-primary", label: "Read" },
  failed: { icon: "error", cls: "text-error", label: "Failed" },
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getDate()).padStart(2, "0")} ${MONTHS[d.getMonth()]}, ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
function fmtRelative(iso: string | null): string {
  if (!iso) return "—";
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.round(hrs / 24)}d`;
}

/** Remaining free-text window, or null once it has closed. */
function windowLeft(sessionExpiresAt: string | null): string | null {
  if (!sessionExpiresAt) return null;
  const ms = new Date(sessionExpiresAt).getTime() - Date.now();
  if (ms <= 0) return null;
  const hrs = Math.floor(ms / 3600000);
  const mins = Math.floor((ms % 3600000) / 60000);
  return hrs > 0 ? `${hrs}h ${mins}m left` : `${mins}m left`;
}

export function InboxClient({
  initialFilter,
  initialConversationId,
  initialDmId,
  initialChannel,
  dmConnected,
  mirrorEnabled,
  providerLabel,
  canSendText,
  canSendTemplate,
  canAssign,
  canFilterByOwner,
  templates,
  bdes,
  masters,
}: {
  /** From ?filter= — the sidebar ticker links to the slice it counted. */
  initialFilter: string | null;
  /** From ?conversation= — opens one thread directly. */
  initialConversationId: string | null;
  /** From ?dm= — opens one Instagram / Messenger chat. */
  initialDmId: string | null;
  /** From ?channel= — which tab to land on. */
  initialChannel: string | null;
  /** Whether replies can be sent on Instagram and Messenger. */
  dmConnected: boolean;
  mirrorEnabled: boolean;
  providerLabel: string;
  canSendText: boolean;
  canSendTemplate: boolean;
  canAssign: boolean;
  /** Whole-desk oversight roles only — see canViewAllConversations. */
  canFilterByOwner: boolean;
  templates: TemplateOpt[];
  bdes: BdeOpt[];
  masters: InboxMasters;
}) {
  // Only accept a filter the UI actually offers — a stray ?filter=foo would
  // otherwise leave the chips showing nothing selected.
  const [filter, setFilter] = useState(
    FILTERS.some((f) => f.key === initialFilter) ? (initialFilter as string) : "needs_reply",
  );
  const [search, setSearch] = useState("");
  // Empty = no consultant narrowing; userIds and/or the "unassigned" sentinel.
  const [owner, setOwner] = useState<string[]>([]);
  // "" = all threads; "__any__" = any broadcast reply; else one campaign name.
  const [campaign, setCampaign] = useState<string>("");
  const [campaigns, setCampaigns] = useState<string[]>([]);
  const [channel, setChannel] = useState<ChannelTab>(
    CHANNEL_TABS.some((t) => t.key === initialChannel) ? (initialChannel as ChannelTab) : "all",
  );
  const [rows, setRows] = useState<InboxRow[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [counts, setCounts] = useState<Record<Channel, Counts>>({
    whatsapp: NO_COUNTS,
    instagram: NO_COUNTS,
    messenger: NO_COUNTS,
  });
  const [listLoading, setListLoading] = useState(true);
  /** Which half of the list couldn't be loaded, so a gap is never read as "nothing there". */
  const [listError, setListError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Selected | null>(
    initialConversationId
      ? { kind: "wa", id: initialConversationId }
      : initialDmId
        ? { kind: "dm", id: initialDmId }
        : null,
  );
  // Switching tabs quickly leaves several requests in flight; only the newest
  // may paint, or a slow "All" lands on top of "Instagram".
  const listSeq = useRef(0);

  const loadList = useCallback(async () => {
    const seq = ++listSeq.current;
    setListLoading(true);
    const qs = new URLSearchParams({ filter, limit: String(limit) });
    if (search.trim()) qs.set("q", search.trim());
    for (const o of owner) qs.append("owner", o);
    const waQs = new URLSearchParams(qs);
    if (campaign) waQs.set("campaign", campaign);
    const dmQs = new URLSearchParams(qs);
    if (channel === "instagram" || channel === "messenger") dmQs.set("channel", channel);

    const get = async <T,>(url: string): Promise<T | null> => {
      const res = await fetch(url).catch(() => null);
      return res?.ok ? ((await res.json().catch(() => null)) as T | null) : null;
    };
    // Both, whichever tab is open: every tab shows what is waiting behind it.
    const [wa, dm] = await Promise.all([
      get<{
        conversations: (Omit<InboxRow, "channel" | "title"> & { phoneE164: string })[];
        nextCursor: string | null;
        counts: Counts;
        campaigns?: string[];
      }>(`/api/crm/wa/conversations?${waQs}`),
      get<{ conversations: InboxRow[]; hasMore: boolean; counts: { instagram: Counts; messenger: Counts } }>(
        `/api/crm/dm/conversations?${dmQs}`,
      ),
    ]);
    if (seq !== listSeq.current) return;
    setListLoading(false);

    const showWa = channel === "all" || channel === "whatsapp";
    // A broadcast campaign is a WhatsApp send, so choosing one leaves no DMs.
    const showDm = channel !== "whatsapp" && !campaign;
    const failed = [showWa && !wa ? "WhatsApp" : null, showDm && !dm ? "Instagram and Messenger" : null].filter(Boolean);
    setListError(failed.length ? `Couldn’t load ${failed.join(" or ")} chats. Refresh to try again.` : null);

    const merged = mergeInboxLists<InboxRow>([
      ...(showWa && wa
        ? [
            {
              rows: wa.conversations.map((c) => ({
                ...c,
                channel: "whatsapp" as const,
                title: c.lead?.candidateName || c.phoneE164,
              })),
              hasMore: !!wa.nextCursor,
            },
          ]
        : []),
      ...(showDm && dm ? [{ rows: dm.conversations, hasMore: dm.hasMore }] : []),
    ]);
    setRows(merged.rows);
    setHasMore(merged.hasMore);
    setCounts((prev) => ({ whatsapp: wa?.counts ?? prev.whatsapp, ...(dm?.counts ?? { instagram: prev.instagram, messenger: prev.messenger }) }));

    if (!wa) return;
    const nextCampaigns = wa.campaigns ?? [];
    setCampaigns(nextCampaigns);
    // If the selected campaign is no longer offered (its last visible thread was
    // reassigned/closed, so the dropdown would vanish), fall back to All — the
    // select is the only control for this state, so leaving it set would strand
    // the user on an empty, uncontrollable filter.
    if (campaign && campaign !== "__any__" && !nextCampaigns.includes(campaign)) setCampaign("");
    else if (campaign === "__any__" && nextCampaigns.length === 0) setCampaign("");
  }, [filter, search, owner, campaign, channel, limit]);

  // A save or send can finish after the tab or filter has changed. It must
  // reload the list on screen now, not the one that was there when it started.
  const latestLoad = useRef(loadList);
  useEffect(() => {
    latestLoad.current = loadList;
  }, [loadList]);
  const reloadList = useCallback(() => void latestLoad.current(), []);

  // A different list starts from the top again.
  useEffect(() => setLimit(PAGE_SIZE), [filter, search, owner, campaign, channel]);

  function pickChannel(next: ChannelTab) {
    setChannel(next);
    // The campaign filter is hidden on the DM tabs; left set, it would empty them.
    if (next === "instagram" || next === "messenger") {
      setCampaign("");
      // So is the L2 list, which only WhatsApp leads can be on.
      if (filter === "needs_l2") setFilter("needs_reply");
    }
  }

  const shownCounts = (channel === "all" ? ((campaign ? ["whatsapp"] : ["whatsapp", "instagram", "messenger"]) as Channel[]) : [channel]).reduce<Counts>(
    (sum, c) => ({
      needsReply: sum.needsReply + counts[c].needsReply,
      autoReplied: sum.autoReplied + counts[c].autoReplied,
      unread: sum.unread + counts[c].unread,
      unassigned: sum.unassigned + counts[c].unassigned,
      needsL2: (sum.needsL2 ?? 0) + (counts[c].needsL2 ?? 0),
    }),
    NO_COUNTS,
  );

  // Debounced so typing in the search box does not fire a request per keystroke.
  useEffect(() => {
    const t = setTimeout(() => void loadList(), search ? 300 : 0);
    return () => clearTimeout(t);
  }, [loadList, search]);

  return (
    <div className="space-y-base">
      {!mirrorEnabled && (channel === "all" || channel === "whatsapp") && (
        <div className="rounded-xl border border-outline-variant bg-surface-container-low p-md text-body-md text-on-surface-variant">
          <span className="font-semibold text-on-surface">The WhatsApp conversation mirror is off.</span> Existing threads are
          shown, but new messages are not being stored. Turn it on in CRM → Settings → Integrations.
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-[320px_minmax(0,1fr)_300px] gap-base h-[calc(100vh-200px)]">
        <ConversationList
          rows={rows}
          hasMore={hasMore}
          onMore={limit < MAX_ROWS ? () => setLimit((n) => n + PAGE_SIZE) : null}
          error={listError}
          channel={channel}
          onChannel={pickChannel}
          waiting={{
            // A campaign is WhatsApp only, so its "All" has no DMs to count.
            all: counts.whatsapp.needsReply + (campaign ? 0 : counts.instagram.needsReply + counts.messenger.needsReply),
            whatsapp: counts.whatsapp.needsReply,
            instagram: counts.instagram.needsReply,
            messenger: counts.messenger.needsReply,
          }}
          counts={shownCounts}
          loading={listLoading}
          filter={filter}
          onFilter={setFilter}
          search={search}
          onSearch={setSearch}
          selectedId={selected?.id ?? null}
          onSelect={(r) => setSelected({ kind: r.channel === "whatsapp" ? "wa" : "dm", id: r.id })}
          canFilterByOwner={canFilterByOwner}
          bdes={bdes}
          owner={owner}
          onOwner={setOwner}
          campaign={campaign}
          onCampaign={setCampaign}
          campaigns={channel === "instagram" || channel === "messenger" ? [] : campaigns}
        />
        <ThreadPane
          // Keyed on the chat: switching remounts the pane, so a slow answer for
          // the last chat can never paint over — or be replied to as — this one.
          key={selected ? `${selected.kind}:${selected.id}` : "none"}
          selected={selected}
          dmConnected={dmConnected}
          providerLabel={providerLabel}
          canSendText={canSendText}
          canSendTemplate={canSendTemplate}
          canAssign={canAssign}
          templates={templates}
          bdes={bdes}
          masters={masters}
          onChanged={reloadList}
        />
      </div>
    </div>
  );
}

function ConversationList({
  rows,
  hasMore,
  onMore,
  error,
  channel,
  onChannel,
  waiting,
  counts,
  loading,
  filter,
  onFilter,
  search,
  onSearch,
  selectedId,
  onSelect,
  canFilterByOwner,
  bdes,
  owner,
  onOwner,
  campaign,
  onCampaign,
  campaigns,
}: {
  rows: InboxRow[];
  hasMore: boolean;
  /** Null once the list is as long as it gets. */
  onMore: (() => void) | null;
  error: string | null;
  channel: ChannelTab;
  onChannel: (c: ChannelTab) => void;
  /** Chats needing a reply, per tab. */
  waiting: Record<ChannelTab, number>;
  counts: Counts;
  loading: boolean;
  filter: string;
  onFilter: (f: string) => void;
  search: string;
  onSearch: (s: string) => void;
  selectedId: string | null;
  onSelect: (row: InboxRow) => void;
  canFilterByOwner: boolean;
  bdes: BdeOpt[];
  owner: string[];
  onOwner: (o: string[]) => void;
  campaign: string;
  onCampaign: (c: string) => void;
  campaigns: string[];
}) {
  return (
    <div className="flex flex-col rounded-xl border border-outline-variant bg-surface-container-lowest overflow-hidden">
      <div className="p-sm border-b border-outline-variant space-y-sm">
        <div role="group" aria-label="Channel" className="grid grid-cols-4 rounded-lg border border-outline-variant overflow-hidden">
          {CHANNEL_TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              aria-pressed={channel === t.key}
              onClick={() => onChannel(t.key)}
              title={waiting[t.key] > 0 ? `${waiting[t.key]} waiting on a reply` : undefined}
              className={
                "min-w-0 px-[2px] py-xs text-[11px] leading-tight font-semibold transition " +
                (channel === t.key
                  ? "bg-primary text-on-primary"
                  : "bg-surface-container-lowest text-on-surface-variant hover:bg-surface-container-low")
              }
            >
              <span className="block truncate">{t.label}</span>
              <span className="block tabular-nums opacity-80">{waiting[t.key]}</span>
            </button>
          ))}
        </div>
        <input
          type="search"
          value={search}
          onChange={(e) => onSearch(e.target.value)}
          placeholder="Search name, number or @username…"
          className="w-full h-9 px-md rounded-lg border border-outline-variant bg-surface-container-lowest text-label-sm focus:border-primary outline-none"
        />
        {/* Oversight-only: lets admin/Suhaina check one consultant's thread
            instead of the whole desk. Independent of the status chips below —
            it ANDs on top, so "Needs reply" + a consultant answers "what does
            this one BDE still owe a reply on". */}
        {canFilterByOwner && (
          <MultiSelect
            className="w-full"
            placeholder="All consultants"
            options={[
              { value: "unassigned", label: "Unassigned" },
              ...bdes.map((b) => ({ value: b.userId, label: b.displayName })),
            ]}
            selected={owner}
            onChange={onOwner}
          />
        )}
        {/* Broadcast-reply filter — a broadcast send never lands in the inbox, so
            without this a campaign reply is indistinguishable from any other
            inbound. Shown only once some thread has actually replied to one. */}
        {campaigns.length > 0 && (
          <select
            value={campaign}
            onChange={(e) => onCampaign(e.target.value)}
            aria-label="Filter by broadcast campaign"
            className="w-full h-9 px-md rounded-lg border border-outline-variant bg-surface-container-lowest text-label-sm focus:border-primary outline-none"
          >
            <option value="">All conversations</option>
            <option value="__any__">Broadcast replies (any)</option>
            {campaigns.map((c) => (
              <option key={c} value={c}>
                Replied to: {c}
              </option>
            ))}
          </select>
        )}
        <div className="flex flex-wrap gap-xs">
          {FILTERS.filter((f) => f.key !== "needs_l2" || channel === "all" || channel === "whatsapp").map((f) => {
            const count = (f.countKey && counts[f.countKey]) || 0;
            return (
              <button
                key={f.key}
                type="button"
                onClick={() => onFilter(f.key)}
                className={
                  "px-sm h-7 rounded-full text-label-sm font-semibold transition inline-flex items-center gap-xs " +
                  (filter === f.key
                    ? "bg-primary text-on-primary"
                    : "bg-surface-container-low text-on-surface-variant hover:bg-surface-container")
                }
              >
                {f.label}
                {f.countKey && count > 0 && (
                  <span className={filter === f.key ? "opacity-80" : "text-primary font-bold"}>{count}</span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex-1 overflow-auto scrollbar-thin">
        {loading && <p className="p-lg text-center text-label-sm text-on-surface-variant">Loading…</p>}
        {error && <p className="px-md py-sm text-label-sm text-error border-b border-outline-variant">{error}</p>}
        {!loading && !error && rows.length === 0 && (
          <p className="p-lg text-center text-label-sm text-on-surface-variant">No conversations here.</p>
        )}
        {rows.map((r) => (
          <button
            key={`${r.channel}:${r.id}`}
            type="button"
            onClick={() => onSelect(r)}
            className={
              "w-full text-left px-md py-sm border-b border-outline-variant/60 transition " +
              (selectedId === r.id ? "bg-primary/10" : "hover:bg-surface-container-low")
            }
          >
            <div className="flex items-baseline justify-between gap-xs">
              <span className="text-body-md font-semibold text-on-surface truncate">
                {r.title}
              </span>
              <span className="text-label-sm text-on-surface-variant shrink-0 tabular-nums">
                {fmtRelative(r.lastMessageAt)}
              </span>
            </div>
            <div className="flex items-center gap-xs mt-[2px]">
              {r.previewDirection === "out" && (
                <span className="material-symbols-outlined text-on-surface-variant shrink-0" style={{ fontSize: 13 }}>
                  reply
                </span>
              )}
              <span className="text-label-sm text-on-surface-variant truncate flex-1">{r.preview ?? "No messages"}</span>
              {r.unreadCount > 0 && (
                <span className="inline-grid place-items-center min-w-[18px] h-[18px] px-[5px] rounded-full text-[10px] font-bold bg-primary text-on-primary shrink-0">
                  {r.unreadCount}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-xs mt-xs">
              <span
                className={
                  "px-[6px] h-[17px] inline-flex items-center rounded-full text-[10px] font-bold " + CHANNEL_META[r.channel].cls
                }
              >
                {CHANNEL_META[r.channel].label}
              </span>
              {r.awaitingReply && (
                <span className="px-[6px] h-[17px] inline-flex items-center rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-600">
                  awaiting reply
                </span>
              )}
              {r.autoReplied && (
                <span
                  title="Nobody has answered them yet, but an automated message went after their last one"
                  className="px-[6px] h-[17px] inline-flex items-center rounded-full text-[10px] font-bold bg-surface-container text-on-surface-variant"
                >
                  bot replied
                </span>
              )}
              {r.lead?.statusLabel && (
                <span
                  className="px-[6px] h-[17px] inline-flex items-center rounded-full text-[10px] font-semibold"
                  style={{
                    backgroundColor: `${r.lead.statusColor ?? "#9aa0a6"}1a`,
                    color: r.lead.statusColor ?? "#9aa0a6",
                  }}
                >
                  {r.lead.statusLabel}
                </span>
              )}
              {!r.lead && (
                <span className="px-[6px] h-[17px] inline-flex items-center rounded-full text-[10px] font-semibold bg-surface-container text-on-surface-variant">
                  no lead
                </span>
              )}
              {r.sourceCampaign && (
                <span
                  className="px-[6px] h-[17px] inline-flex items-center rounded-full text-[10px] font-semibold bg-sky-500/15 text-sky-600 truncate max-w-[120px]"
                  title={`Replied to campaign: ${r.sourceCampaign}`}
                >
                  {r.sourceCampaign}
                </span>
              )}
              {r.assignedTo && <span className="text-[10px] text-on-surface-variant ml-auto">{r.assignedTo.name}</span>}
            </div>
          </button>
        ))}
        {!loading && hasMore && (
          <div className="p-md text-center text-label-sm text-on-surface-variant space-y-xs">
            <p>Older chats aren’t shown yet.</p>
            {onMore ? (
              <button type="button" onClick={onMore} className="font-semibold text-primary hover:underline">
                Show more
              </button>
            ) : (
              <p>Pick a channel or search to find them.</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** The WhatsApp API's thread, in the shape both channels share. */
function waThread(c: Record<string, unknown>): Thread {
  const t = c as unknown as Omit<Thread, "channel" | "title"> & { phoneE164: string };
  return {
    ...t,
    channel: "whatsapp",
    title: t.lead?.candidateName || t.phoneE164,
    username: null,
    contact: null,
    dmMessages: [],
  };
}

function dmThread(c: Record<string, unknown>): Thread {
  const t = c as unknown as Omit<Thread, "messages" | "dmMessages" | "phoneE164"> & { messages: DmMessage[] };
  return { ...t, phoneE164: null, messages: [], dmMessages: t.messages };
}

function ThreadPane({
  selected,
  dmConnected,
  providerLabel,
  canSendText,
  canSendTemplate,
  canAssign,
  templates,
  bdes,
  masters,
  onChanged,
}: {
  selected: Selected | null;
  dmConnected: boolean;
  providerLabel: string;
  canSendText: boolean;
  canSendTemplate: boolean;
  canAssign: boolean;
  templates: TemplateOpt[];
  bdes: BdeOpt[];
  masters: InboxMasters;
  onChanged: () => void;
}) {
  const [thread, setThread] = useState<Thread | null>(null);
  const [canAct, setCanAct] = useState(false);
  const [loading, setLoading] = useState(!!selected);
  /** Text the user highlighted in the thread — the source for "use this as…". */
  const [selection, setSelection] = useState("");
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const url = selected ? chatUrl(selected) : null;
  const isDm = selected?.kind === "dm";
  const load = useCallback(async () => {
    if (!url) return;
    setLoading(true);
    const res = await fetch(url).catch(() => null);
    setLoading(false);
    if (!res?.ok) return;
    const d = (await res.json()) as { conversation: Record<string, unknown>; canAct: boolean };
    setThread(isDm ? dmThread(d.conversation) : waThread(d.conversation));
    setCanAct(d.canAct);
  }, [url, isDm]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [thread?.messages.length, thread?.dmMessages.length]);

  if (!selected) {
    return (
      <div className="lg:col-span-2 grid place-items-center rounded-xl border border-outline-variant bg-surface-container-lowest text-on-surface-variant">
        Select a conversation.
      </div>
    );
  }

  if (loading && !thread) {
    return (
      <div className="lg:col-span-2 grid place-items-center rounded-xl border border-outline-variant bg-surface-container-lowest text-on-surface-variant">
        Loading…
      </div>
    );
  }

  if (!thread) {
    return (
      <div className="lg:col-span-2 grid place-items-center rounded-xl border border-outline-variant bg-surface-container-lowest text-error">
        Couldn’t load this conversation.
      </div>
    );
  }

  return (
    <>
      <div className="flex flex-col rounded-xl border border-outline-variant bg-surface-container-lowest overflow-hidden">
        <div className="px-md py-sm border-b border-outline-variant flex items-center justify-between gap-sm">
          <div className="min-w-0">
            <p className="text-body-md font-semibold text-on-surface truncate">
              {thread.title}
            </p>
            {thread.channel === "whatsapp" ? (
              <p className="text-label-sm text-on-surface-variant font-mono tabular-nums">{thread.phoneE164}</p>
            ) : (
              <p className="text-label-sm text-on-surface-variant truncate">
                {DM_CHANNEL_NAME[thread.channel]}
                {thread.username && (
                  <>
                    {" · "}
                    <a
                      href={`https://www.instagram.com/${encodeURIComponent(thread.username)}/`}
                      target="_blank"
                      rel="noreferrer"
                      className="text-primary hover:underline"
                    >
                      @{thread.username}
                    </a>
                  </>
                )}
              </p>
            )}
          </div>
          <SessionPill
            sessionOpen={thread.sessionOpen}
            sessionExpiresAt={thread.sessionExpiresAt}
            closedLabel={thread.channel === "whatsapp" ? "Template only" : "Window closed"}
          />
        </div>

        {/* Capture-from-message. The candidate types their name, qualification
            and email into the chat; without this a consultant reads it here and
            retypes it on another page, which is why so many auto-created leads
            stay named after their phone number. */}
        {thread.lead && canAct && (
          <CaptureBar
            leadId={thread.lead.id}
            messages={thread.channel === "whatsapp" ? thread.messages : thread.dmMessages}
            selection={selection}
            currentEmail={thread.lead.email}
            onSaved={() => {
              setSelection("");
              void load();
              onChanged();
            }}
          />
        )}

        <div
          className="flex-1 overflow-auto scrollbar-thin bg-surface-container-low p-md space-y-sm"
          onMouseUp={() => setSelection(window.getSelection()?.toString().trim().slice(0, 200) ?? "")}
        >
          {thread.truncated && (
            <p className="text-label-sm text-on-surface-variant text-center">
              Showing the most recent {thread.messages.length + thread.dmMessages.length} messages.
            </p>
          )}
          {thread.messages.length + thread.dmMessages.length === 0 && (
            <p className="text-center text-on-surface-variant py-lg">No messages on this thread yet.</p>
          )}
          {thread.messages.map((m) => (
            <Bubble key={m.id} message={m} />
          ))}
          {thread.dmMessages.map((m) => (
            <DmBubble key={m.id} message={m} time={fmtDateTime(m.occurredAt)} />
          ))}
          <div ref={bottomRef} />
        </div>

        {/* Keyed on the thread so switching conversation REMOUNTS the composer.
            Without this React reuses the instance and a draft typed for one
            candidate stays in the box — and gets sent to the next one opened. */}
        {thread.channel === "whatsapp" ? (
          <WaComposer
            key={thread.id}
            conversationId={thread.id}
            sessionOpen={thread.sessionOpen}
            canAct={canAct}
            canSendText={canSendText}
            canSendTemplate={canSendTemplate}
            providerLabel={providerLabel}
            templates={templates}
            onSent={() => {
              void load();
              onChanged();
            }}
          />
        ) : (
          <DmComposer
            key={thread.id}
            conversationId={thread.id}
            channel={thread.channel}
            sessionOpen={thread.sessionOpen}
            hasInbound={!!thread.lastInboundAt}
            canAct={canAct}
            connected={dmConnected}
            onSent={() => {
              void load();
              onChanged();
            }}
          />
        )}
      </div>

      <ContextRail
        thread={thread}
        canAct={canAct}
        canAssign={canAssign}
        bdes={bdes}
        masters={masters}
        onChanged={() => {
          void load();
          onChanged();
        }}
      />
    </>
  );
}

function SessionPill({
  sessionOpen,
  sessionExpiresAt,
  closedLabel,
}: {
  sessionOpen: boolean;
  sessionExpiresAt: string | null;
  closedLabel: string;
}) {
  const left = windowLeft(sessionExpiresAt);
  if (sessionOpen && left) {
    return (
      <span className="shrink-0 inline-flex items-center gap-xs px-sm h-6 rounded-full bg-emerald-500/10 text-emerald-600 text-label-sm font-semibold">
        <span className="material-symbols-outlined" style={{ fontSize: 14 }}>
          schedule
        </span>
        {left}
      </span>
    );
  }
  return (
    <span className="shrink-0 inline-flex items-center gap-xs px-sm h-6 rounded-full bg-surface-container text-on-surface-variant text-label-sm font-semibold">
      <span className="material-symbols-outlined" style={{ fontSize: 14 }}>
        lock_clock
      </span>
      {closedLabel}
    </span>
  );
}

function Bubble({ message }: { message: ThreadMessage }) {
  const outbound = message.direction === "out";
  const status = message.waStatus ? WA_STATUS_GLYPH[message.waStatus] : null;
  return (
    <div className={"flex " + (outbound ? "justify-end" : "justify-start")}>
      <div
        className={
          "max-w-[78%] rounded-xl px-md py-sm space-y-xs " +
          (outbound ? "bg-primary/10 border border-primary/20" : "bg-surface-container-lowest border border-outline-variant")
        }
      >
        {message.templateName && (
          <span className="block text-label-sm text-on-surface-variant font-mono">{message.templateName}</span>
        )}
        {message.hasMedia && (
          <WaAttachment
            messageId={message.id}
            mediaMime={message.mediaMime}
            fileName={message.fileName}
            type={message.type}
          />
        )}
        <WaMessageText message={message} />
        {message.fileName && message.mediaMime && !message.mediaMime.startsWith("audio/") && (
          <span className="block text-label-sm text-on-surface-variant">{message.fileName}</span>
        )}
        <div className="flex items-center justify-end gap-xs text-label-sm text-on-surface-variant">
          {outbound && message.sentByName && <span>{message.sentByName}</span>}
          <span className="tabular-nums">{fmtDateTime(message.occurredAt)}</span>
          {status && (
            <span
              className={"material-symbols-outlined " + status.cls}
              style={{ fontSize: 14 }}
              title={statusTooltip(status.label, message)}
            >
              {status.icon}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

function ContextRail({
  thread,
  canAct,
  canAssign,
  bdes,
  masters,
  onChanged,
}: {
  thread: Thread;
  canAct: boolean;
  canAssign: boolean;
  bdes: BdeOpt[];
  masters: InboxMasters;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A rejected PATCH used to be swallowed: the request 403'd, onChanged() ran
  // anyway, the list re-fetched unchanged, and the user saw their selection
  // silently revert with no explanation.
  async function patch(body: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    const res = await fetch(chatUrl({ kind: thread.channel === "whatsapp" ? "wa" : "dm", id: thread.id }), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null);
    setBusy(false);

    if (!res) {
      setError("Network error — nothing was changed.");
      return;
    }
    if (!res.ok) {
      const d = (await res.json().catch(() => null)) as { message?: string } | null;
      setError(d?.message ?? "You don’t have permission to change this thread.");
      return;
    }
    onChanged();
  }

  return (
    <div className="rounded-xl border border-outline-variant bg-surface-container-lowest p-md space-y-md overflow-auto scrollbar-thin">
      {thread.lead ? (
        <>
          <div>
            <Link href={`/crm/leads/${thread.lead.id}`} className="text-body-md font-semibold text-primary hover:underline">
              {thread.lead.candidateName}
            </Link>
            <p className="text-label-sm text-on-surface-variant">Open the full lead →</p>
          </div>

          {/* Duplicates first — before anything is typed. A candidate who already
              exists under another number, or whose email only surfaces later in
              the chat, becomes two records silently; found now it is a link,
              found in a report later it is an argument about which row is real. */}
          {thread.duplicates.length > 0 && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-sm space-y-xs">
              <p className="text-label-sm font-semibold text-amber-700">
                {thread.duplicates.length} other lead{thread.duplicates.length === 1 ? "" : "s"} share this identity
              </p>
              {thread.duplicates.slice(0, 3).map((d) => (
                <Link
                  key={d.id}
                  href={`/crm/leads/${d.id}`}
                  className="block text-label-sm text-primary hover:underline truncate"
                >
                  {d.candidateName} · {d.status.label} <span className="text-on-surface-variant">({d.matchedOn})</span>
                </Link>
              ))}
            </div>
          )}

          <LeadFields lead={thread.lead} masters={masters} canEdit={canAct} onSaved={onChanged} />

          <QuickTask leadId={thread.lead.id} canEdit={canAct} />

          {thread.activity.length > 0 && (
            <div className="pt-md border-t border-outline-variant space-y-xs">
              <span className="block text-label-sm text-on-surface-variant">Recent activity</span>
              {thread.activity.map((a) => (
                <p key={a.id} className="text-label-sm text-on-surface-variant">
                  <span className="text-on-surface">{a.summary ?? a.type}</span>
                  {a.actorName ? ` · ${a.actorName}` : ""} · {fmtRelative(a.occurredAt)}
                </p>
              ))}
            </div>
          )}
        </>
      ) : (
        <div className="space-y-xs">
          <p className="text-body-md font-semibold text-on-surface">No linked lead</p>
          {thread.contact ? (
            <>
              <p className="text-label-sm text-on-surface-variant">
                A lead is created by itself once they share a phone number or email.
              </p>
              {(["name", "phone", "email"] as const).map((k) =>
                thread.contact?.[k] ? (
                  <p key={k} className="text-label-sm text-on-surface">
                    <span className="text-on-surface-variant capitalize">{k}: </span>
                    {thread.contact[k]}
                  </p>
                ) : null,
              )}
            </>
          ) : (
            <p className="text-label-sm text-on-surface-variant">
              This number isn’t in the CRM. Messages are still stored against the thread.
            </p>
          )}
        </div>
      )}

      <div className="pt-md border-t border-outline-variant space-y-sm">
        {error && <p className="text-label-sm text-error">{error}</p>}
        <div>
          <span className="block text-label-sm text-on-surface-variant mb-xs">Owner</span>
          {canAssign ? (
            <select
              value={thread.assignedTo?.id ?? ""}
              disabled={busy}
              onChange={(e) => void patch({ assignedToId: e.target.value || null })}
              className="w-full h-9 px-md rounded-lg border border-outline-variant bg-surface-container-lowest text-label-sm focus:border-primary outline-none"
            >
              <option value="">Unassigned</option>
              {bdes.map((b) => (
                <option key={b.userId} value={b.userId}>
                  {b.displayName}
                </option>
              ))}
            </select>
          ) : (
            <span className="text-body-md text-on-surface">{thread.assignedTo?.name ?? "Unassigned"}</span>
          )}
        </div>

        {/* Only rendered for someone the server will actually accept — PATCH
            re-checks canActOnConversation and 403s otherwise. */}
        {canAct && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() => void patch({ status: thread.status === "open" ? "closed" : "open" })}
              className="w-full h-9 rounded-lg border border-outline-variant text-label-sm font-semibold text-on-surface-variant hover:bg-surface-container-low disabled:opacity-40"
            >
              {thread.status === "open" ? "Close conversation" : "Reopen conversation"}
            </button>
            <p className="text-label-sm text-on-surface-variant">
              Closing only clears it from the working list — it doesn’t change the lead’s stage.
            </p>
          </>
        )}
      </div>
    </div>
  );
}

/** First email address appearing in any inbound message. */
function emailInMessages(messages: { direction: string; body: string | null }[]): string | null {
  for (const m of messages) {
    if (m.direction !== "in" || !m.body) continue;
    const found = m.body.match(/[\w.+-]+@[\w-]+\.[\w.-]+/);
    if (found) return found[0];
  }
  return null;
}

/**
 * One-click capture of what the candidate typed.
 *
 * Two routes, because they suit different data. An EMAIL is machine-findable, so
 * it is offered unprompted. A NAME or a place is not — so those come from
 * whatever the consultant highlights, which is faster than any parser and never
 * wrong in a way they cannot see.
 *
 * Nothing is written silently: every action is an explicit button naming the
 * field it will set.
 */
function CaptureBar({
  leadId,
  messages,
  selection,
  currentEmail,
  onSaved,
}: {
  leadId: string;
  messages: { direction: string; body: string | null }[];
  selection: string;
  currentEmail: string | null;
  onSaved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const detectedEmail = useMemo(() => emailInMessages(messages), [messages]);
  // Only offer it while it would actually change something.
  const offerEmail = detectedEmail && detectedEmail.toLowerCase() !== (currentEmail ?? "").toLowerCase();

  async function set(patch: Record<string, unknown>) {
    setBusy(true);
    const res = await fetch(`/api/crm/leads/${leadId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }).catch(() => null);
    setBusy(false);
    if (res?.ok) onSaved();
  }

  if (!offerEmail && !selection) return null;

  const btn =
    "px-sm h-7 rounded-full text-label-sm font-semibold border border-primary/40 text-primary hover:bg-primary/10 transition disabled:opacity-40";

  return (
    <div className="px-md py-xs border-b border-outline-variant bg-primary/5 flex flex-wrap items-center gap-xs">
      {offerEmail && (
        <button type="button" disabled={busy} className={btn} onClick={() => void set({ email: detectedEmail })}>
          Set email: {detectedEmail}
        </button>
      )}
      {selection && (
        <>
          <span className="text-label-sm text-on-surface-variant truncate max-w-[40%]">“{selection}”</span>
          <button type="button" disabled={busy} className={btn} onClick={() => void set({ candidateName: selection })}>
            Use as name
          </button>
          <button type="button" disabled={busy} className={btn} onClick={() => void set({ country: selection })}>
            Use as country
          </button>
          <button
            type="button"
            disabled={busy}
            className={btn}
            onClick={() => void set({ studyDestination: selection })}
          >
            Use as destination
          </button>
        </>
      )}
    </div>
  );
}

const railInput =
  "w-full h-8 px-sm rounded-lg border border-outline-variant bg-surface-container-lowest text-label-sm focus:border-primary outline-none";

/**
 * The lead fields worth editing WHILE reading a message.
 *
 * An inbound thread arrives as a phone number and nothing else, while the
 * candidate types their name, qualification and country into the chat. Without
 * this the consultant reads it here and retypes it on another page — which is
 * why so many auto-created leads stay named after their phone number.
 *
 * Deliberately not the whole lead form. This is what you can answer from the
 * conversation in front of you; anything else belongs behind "Open the full lead".
 */
function LeadFields({
  lead,
  masters,
  canEdit,
  onSaved,
}: {
  lead: NonNullable<Thread["lead"]>;
  masters: InboxMasters;
  canEdit: boolean;
  onSaved: () => void;
}) {
  const [name, setName] = useState(lead.candidateName);
  const [email, setEmail] = useState(lead.email ?? "");
  const [qualOther, setQualOther] = useState(lead.qualificationOther ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [rating, setRating] = useState(false);
  /** A refused move into Re-marketing, and the save to repeat once a reason is given. */
  const [parkAsk, setParkAsk] = useState<(RemarketingAsk & { patch: Record<string, unknown> }) | null>(null);

  // Re-seed when the conversation changes; the component is reused across threads.
  useEffect(() => {
    setName(lead.candidateName);
    setEmail(lead.email ?? "");
    setQualOther(lead.qualificationOther ?? "");
    setError(null);
    setSaved(null);
    setParkAsk(null);
  }, [lead.id, lead.candidateName, lead.email, lead.qualificationOther]);

  async function save(patch: Record<string, unknown>, what: string) {
    setBusy(true);
    setError(null);
    setSaved(null);
    const res = await fetch(`/api/crm/leads/${lead.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }).catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      const d = res ? ((await res.json().catch(() => null)) as { message?: string; error?: string } | null) : null;
      const ask = remarketingAskFrom(d);
      setParkAsk(ask && { ...ask, patch });
      if (!ask) setError(d?.message ?? "That didn’t save.");
      return;
    }
    setParkAsk(null);
    setSaved(`${what} saved`);
    onSaved();
  }

  if (!canEdit) {
    return (
      <dl className="space-y-sm">
        <Row label="Stage" value={lead.statusLabel} color={lead.statusColor} />
        <Row label="Service" value={lead.serviceName} />
        <Row label="Source" value={lead.sourceLabel} />
        <Row label="Qualification" value={qualificationText(lead.qualificationLabel, lead.qualificationOther)} />
        <Row label="Status" value={statusSummary(lead.subStatusLabel, lead.subStatusSince)} />
        <Row label="Quality" value={leadQualityMeta(lead.quality.rating)?.label ?? null} />
        <Row label="Country" value={lead.country} />
        <Row label="Email" value={lead.email} />
      </dl>
    );
  }

  const pick = (
    label: string,
    value: string | null,
    options: { id: string; label: string }[],
    field: string,
  ) => (
    <label className="block">
      <span className="block text-label-sm text-on-surface-variant mb-xs">{label}</span>
      <select
        value={value ?? ""}
        disabled={busy}
        onChange={(e) => void save({ [field]: e.target.value || null }, label)}
        className={railInput}
      >
        <option value="">—</option>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div className="space-y-sm">
      {error && <p className="text-label-sm text-error">{error}</p>}
      {saved && <p className="text-label-sm text-primary">{saved}</p>}
      {parkAsk && (
        <RemarketingDialog
          key={parkAsk.kind}
          ask={parkAsk}
          busy={busy}
          onClose={() => setParkAsk(null)}
          onSubmit={(note) => void save({ ...parkAsk.patch, stageNote: note }, "Stage")}
        />
      )}

      {/* Text fields commit on blur rather than per keystroke — a PATCH per
          character would be a write storm, and Enter alone would miss the very
          common case of clicking straight into the next field. */}
      <label className="block">
        <span className="block text-label-sm text-on-surface-variant mb-xs">Name</span>
        <input
          value={name}
          disabled={busy}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => name.trim() && name !== lead.candidateName && void save({ candidateName: name.trim() }, "Name")}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          className={railInput}
        />
      </label>

      <label className="block">
        <span className="block text-label-sm text-on-surface-variant mb-xs">Email</span>
        <input
          value={email}
          disabled={busy}
          onChange={(e) => setEmail(e.target.value)}
          onBlur={() => email !== (lead.email ?? "") && void save({ email: email.trim() || null }, "Email")}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          className={railInput}
        />
      </label>

      {pick("Stage", lead.statusId, masters.statuses, "statusId")}

      {/* The other axis. Sits next to Stage because this is the screen a
          consultant is on when the state actually changes — they just got off
          the call or sent the details. */}
      <label className="block">
        <span className="block text-label-sm text-on-surface-variant mb-xs">
          Status
          {lead.subStatusSince && (
            <span className="ml-xs text-on-surface-variant/70">
              · {statusAgeSuffix(lead.subStatusSince)}
            </span>
          )}
        </span>
        <select
          value={lead.subStatusId ?? ""}
          disabled={busy}
          onChange={(e) => void save({ subStatusId: e.target.value || null }, "Status")}
          className={railInput}
        >
          <option value="">—</option>
          {groupedByHeading(masters.subStatuses).map(([group, rows]) => (
            <optgroup key={group} label={group || "Other"}>
              {rows.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      {pick("Service", lead.serviceId, masters.services, "serviceId")}
      {pick("Source", lead.sourceId, masters.sources, "sourceId")}
      {pick("Qualification", lead.qualificationId, masters.qualifications, "qualificationId")}
      {/* "Others" on its own says nothing — ask what it actually is. Commits on
          blur like the other text fields. */}
      {isOtherQualification(masters.qualifications.find((q) => q.id === lead.qualificationId)?.label) && (
        <label className="block">
          <span className="block text-label-sm text-on-surface-variant mb-xs">
            Which qualification? (max {QUALIFICATION_OTHER_MAX} chars)
          </span>
          <input
            value={qualOther}
            disabled={busy}
            maxLength={QUALIFICATION_OTHER_MAX}
            placeholder="e.g. MBA"
            onChange={(e) => setQualOther(e.target.value)}
            onBlur={() =>
              qualOther.trim() !== (lead.qualificationOther ?? "") &&
              void save({ qualificationOther: qualOther.trim() || null }, "Qualification")
            }
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            className={railInput}
          />
        </label>
      )}

      <label className="block">
        <span className="block text-label-sm text-on-surface-variant mb-xs">Country</span>
        <select
          value={lead.country ?? ""}
          disabled={busy}
          onChange={(e) => void save({ country: e.target.value || null }, "Country")}
          className={railInput}
        >
          <option value="">—</option>
          {masters.countries.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>

      <label className="block">
        <span className="block text-label-sm text-on-surface-variant mb-xs">Temperature</span>
        <select
          value={lead.temperature ?? ""}
          disabled={busy}
          onChange={(e) => void save({ temperature: e.target.value || null }, "Temperature")}
          className={railInput}
        >
          <option value="">—</option>
          <option value="hot">Hot</option>
          <option value="warm">Warm</option>
          <option value="cold">Cold</option>
        </select>
      </label>

      {/* Rated in a dialog rather than a select: Poor and Junk need a reason. */}
      <div>
        <span className="block text-label-sm text-on-surface-variant mb-xs">Lead quality</span>
        <div className="flex flex-wrap items-center gap-sm">
          <QualityPill rating={lead.quality.rating} />
          {lead.quality.reason && <span className="text-label-sm text-on-surface-variant">{lead.quality.reason.label}</span>}
          {!lead.quality.rating &&
            lead.quality.dueAt &&
            new Date(lead.quality.dueAt).getTime() <= Date.now() && (
              <span className="text-label-sm font-semibold text-error">Overdue</span>
            )}
          <button
            type="button"
            disabled={busy}
            onClick={() => setRating(true)}
            className="ml-auto text-label-sm font-semibold text-accent hover:underline"
          >
            {lead.quality.rating ? "Change" : "Rate"}
          </button>
        </div>
      </div>
      {rating && (
        <LeadQualityDialog
          leadId={lead.id}
          leadName={lead.candidateName}
          initial={qualityDraftFrom(lead.quality)}
          reasons={masters.qualityReasons}
          onClose={() => setRating(false)}
          onSaved={() => {
            setRating(false);
            setSaved("Quality saved");
            onSaved();
          }}
        />
      )}
    </div>
  );
}

/**
 * Add a follow-up without leaving the conversation.
 *
 * Due-date presets rather than a date picker: the decision being made here is
 * "chase this tomorrow", not "on the 19th", and a picker turns a two-second
 * thought into a calendar interaction.
 */
function QuickTask({ leadId, canEdit }: { leadId: string; canEdit: boolean }) {
  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState("");
  // A real date, not a preset. Presets read well in the abstract but a follow-up
  // is usually pinned to something — a results date, a flight, a call already
  // promised — and none of those are "in 3 days". Defaults to tomorrow so the
  // common case is still one keystroke away.
  const [dueDate, setDueDate] = useState(() => istDayKeyFrom(new Date(), 1));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  if (!canEdit) return null;

  async function add() {
    setBusy(true);
    setNote(null);
    // 09:00 India time on the chosen day — not the browser's 09:00, which on a
    // laptop left on a US timezone lands on the evening of the next IST day.
    const d = fromIstWallClock(`${dueDate}T09:00`) ?? new Date(NaN);

    const res = await fetch(`/api/crm/leads/${leadId}/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subject: subject.trim(),
        dueAt: Number.isFinite(d.getTime()) ? d.toISOString() : null,
      }),
    }).catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      setNote("That didn’t save.");
      return;
    }
    setSubject("");
    setOpen(false);
    setNote("Task added.");
  }

  return (
    <div className="pt-md border-t border-outline-variant space-y-xs">
      {!open ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="w-full h-8 rounded-lg border border-outline-variant text-label-sm font-semibold text-on-surface-variant hover:bg-surface-container-low"
        >
          + Add task
        </button>
      ) : (
        <div className="space-y-xs">
          <input
            autoFocus
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && subject.trim() && !busy && void add()}
            placeholder="What needs doing?"
            className={railInput}
          />
          <label className="block">
            <span className="block text-label-sm text-on-surface-variant mb-xs">Due date</span>
            <input
              type="date"
              value={dueDate}
              min={new Date().toISOString().slice(0, 10)}
              onChange={(e) => setDueDate(e.target.value)}
              className={railInput}
            />
          </label>
          <div className="flex items-center gap-xs">
            <button
              type="button"
              disabled={busy || !subject.trim() || !dueDate}
              onClick={() => void add()}
              className="h-8 px-md rounded-lg bg-primary text-on-primary text-label-sm font-semibold disabled:opacity-40"
            >
              {busy ? "Adding…" : "Add"}
            </button>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="h-8 px-md text-label-sm text-on-surface-variant"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {note && <p className="text-label-sm text-primary">{note}</p>}
    </div>
  );
}

function Row({ label, value, color }: { label: string; value: string | null; color?: string | null }) {
  return (
    <div className="flex items-baseline justify-between gap-sm">
      <dt className="text-label-sm text-on-surface-variant shrink-0">{label}</dt>
      <dd className="text-label-sm text-on-surface text-right truncate" style={color ? { color } : undefined}>
        {value || "—"}
      </dd>
    </div>
  );
}
