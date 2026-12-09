/**
 * Lead Handling Check dashboard and settings — the database side.
 * Arithmetic: ./crm-lead-check-view.ts. Engine: ./crm-lead-check-data.ts.
 *
 * Who sees what (the user's rule): Admin and Marketing Admin see every BDE and
 * the settings; everyone else with CRM access sees only check-ins about
 * themselves, which for a BDE is their own candidates.
 */
import { prisma } from "./prisma";
import { getSetting, setSetting } from "./app-settings";
import { MARKETING_ADMIN_ROLE_NAME } from "./crm-uncontacted-alarm";
import type { CrmAccess } from "./crm-rbac";
import {
  CHECKIN_ANSWERS,
  LEAD_CHECK_CALL_TASK_KEY,
  LEAD_CHECK_DELAY_HOURS_KEY,
  LEAD_CHECK_ENABLED_KEY,
  LEAD_CHECK_SETTING_KEYS,
  LEAD_CHECK_SINCE_KEY,
  LEAD_CHECK_TEMPLATE_KEY,
  LEAD_CHECK_THANKS_KEY,
  checkinTemplateParams,
  checkinTemplateProblems,
  parseLeadCheckConfig,
  type CheckinAnswer,
  type LeadCheckConfig,
} from "./crm-lead-check";
import { summarise, type CheckinDelivery, type CheckinRow, type CheckinSummary } from "./crm-lead-check-view";
import { parseSpec } from "./wa/templates";
import { getWaProvider } from "./wa/registry";

/** Admin, Marketing Admin (role), or a Lead Pulse supervisor — who the CRM already treats as Marketing Admin. */
export function leadCheckSeesEveryone(access: Pick<CrmAccess, "isAdmin" | "isSupervisor">, roleName: string | null | undefined): boolean {
  return access.isAdmin || access.isSupervisor || roleName === MARKETING_ADMIN_ROLE_NAME;
}

/** Rows one page loads; a 30-day period stays well under this at current volume. */
const ROW_CAP = 3000;
/** How far back an unhandled answer stays on the "Needs action" list. */
const OPEN_DAYS = 30;
const DAY_MS = 86_400_000;

export type LeadCheckDashboard = {
  generatedAt: number;
  range: { key: string; from: number; to: number };
  rows: CheckinRow[];
  /** Unhandled "not contacted" / "need more info" answers, any period up to 30 days. */
  open: CheckinRow[];
  people: Record<string, string>;
  /** For a scoped viewer: the whole team's numbers over the same period, for comparison. */
  team: CheckinSummary | null;
  truncated: boolean;
  enabled: boolean;
};

const ROW_SELECT = {
  id: true,
  leadId: true,
  userId: true,
  status: true,
  detail: true,
  sentAt: true,
  conversationId: true,
  providerMessageId: true,
  answer: true,
  answeredAt: true,
  crmContactedAtAnswer: true,
  handledAt: true,
  handledById: true,
  createdAt: true,
  assignment: { select: { assignedAt: true } },
  lead: { select: { candidateName: true, phoneE164: true, phone: true, source: { select: { label: true } } } },
} as const;

type RawRow = {
  id: string;
  leadId: string;
  userId: string;
  status: string;
  detail: string | null;
  sentAt: Date | null;
  conversationId: string | null;
  providerMessageId: string | null;
  answer: string | null;
  answeredAt: Date | null;
  crmContactedAtAnswer: boolean | null;
  handledAt: Date | null;
  handledById: string | null;
  createdAt: Date;
  assignment: { assignedAt: Date };
  lead: { candidateName: string; phoneE164: string | null; phone: string | null; source: { label: string } | null };
};

function toDelivery(waStatus: string | null | undefined): CheckinDelivery {
  return waStatus === "sent" || waStatus === "delivered" || waStatus === "read" || waStatus === "failed" ? waStatus : null;
}

function toRow(r: RawRow, delivery: Map<string, string>): CheckinRow {
  return {
    id: r.id,
    leadId: r.leadId,
    candidateName: r.lead.candidateName,
    phone: r.lead.phoneE164 ?? r.lead.phone,
    source: r.lead.source?.label ?? null,
    userId: r.userId,
    assignedAt: r.assignment.assignedAt.getTime(),
    status: r.status,
    detail: r.detail,
    sentAt: r.sentAt?.getTime() ?? null,
    delivery: r.providerMessageId ? toDelivery(delivery.get(r.providerMessageId)) : null,
    answer: CHECKIN_ANSWERS.includes(r.answer as CheckinAnswer) ? (r.answer as CheckinAnswer) : null,
    answeredAt: r.answeredAt?.getTime() ?? null,
    crmContacted: r.crmContactedAtAnswer,
    handledAt: r.handledAt?.getTime() ?? null,
    handledById: r.handledById,
    conversationId: r.conversationId,
    createdAt: r.createdAt.getTime(),
  };
}

export async function loadLeadCheckDashboard(opts: {
  range: { key: string; from: number; to: number };
  /** Null = every BDE; otherwise only check-ins about this user. */
  scopeUserId: string | null;
  now?: number;
}): Promise<LeadCheckDashboard> {
  const now = opts.now ?? Date.now();
  const scope = opts.scopeUserId ? { userId: opts.scopeUserId } : {};
  const inRange = { createdAt: { gte: new Date(opts.range.from), lt: new Date(opts.range.to + 1) } };

  const [raw, openRaw, enabled] = await Promise.all([
    prisma.crmLeadCheckin.findMany({
      where: { ...scope, ...inRange },
      orderBy: { createdAt: "desc" },
      take: ROW_CAP + 1,
      select: ROW_SELECT,
    }),
    prisma.crmLeadCheckin.findMany({
      where: {
        ...scope,
        answer: { in: ["not_contacted", "need_info"] },
        handledAt: null,
        answeredAt: { gte: new Date(now - OPEN_DAYS * DAY_MS) },
      },
      orderBy: { answeredAt: "desc" },
      take: 300,
      select: ROW_SELECT,
    }),
    getSetting(LEAD_CHECK_ENABLED_KEY).catch(() => null),
  ]);
  const truncated = raw.length > ROW_CAP;
  const rowsRaw = (truncated ? raw.slice(0, ROW_CAP) : raw) as RawRow[];

  const wamids = [...new Set([...rowsRaw, ...(openRaw as RawRow[])].map((r) => r.providerMessageId).filter((x): x is string => !!x))];
  const messages = wamids.length
    ? await prisma.waMessage.findMany({ where: { providerMessageId: { in: wamids } }, select: { providerMessageId: true, waStatus: true } })
    : [];
  const delivery = new Map(messages.map((m) => [m.providerMessageId!, m.waStatus ?? ""]));

  const rows = rowsRaw.map((r) => toRow(r, delivery));
  const open = (openRaw as RawRow[]).map((r) => toRow(r, delivery));

  const ids = new Set<string>();
  for (const r of [...rows, ...open]) {
    ids.add(r.userId);
    if (r.handledById) ids.add(r.handledById);
  }
  const users = ids.size
    ? await prisma.user.findMany({
        where: { id: { in: [...ids] } },
        select: { id: true, username: true, leadPulseRole: { select: { displayName: true } } },
      })
    : [];
  const people = Object.fromEntries(users.map((u) => [u.id, u.leadPulseRole?.displayName || u.username]));

  let team: CheckinSummary | null = null;
  if (opts.scopeUserId) {
    const all = await prisma.crmLeadCheckin.findMany({
      where: inRange,
      take: ROW_CAP * 3,
      select: { status: true, answer: true, crmContactedAtAnswer: true },
    });
    // Delivery is not looked up for the team: "answered of sent" is the like-for-like comparison.
    team = summarise(
      all.map((r) => ({
        status: r.status,
        answer: CHECKIN_ANSWERS.includes(r.answer as CheckinAnswer) ? (r.answer as CheckinAnswer) : null,
        delivery: null,
        crmContacted: r.crmContactedAtAnswer,
      })),
    );
  }

  return { generatedAt: now, range: opts.range, rows, open, people, team, truncated, enabled: enabled === "1" };
}

// ── Mark handled ────────────────────────────────────────────────────────────

/**
 * Mark an answer dealt with (or undo it). The BDE it is about may, and so may
 * anyone who sees every BDE. Returns null when the check-in does not exist or
 * the caller may not touch it.
 */
export async function setCheckinHandled(opts: {
  checkinId: string;
  handled: boolean;
  userId: string;
  seesEveryone: boolean;
  now?: Date;
}): Promise<{ handledAt: Date | null } | null> {
  const row = await prisma.crmLeadCheckin.findUnique({
    where: { id: opts.checkinId },
    select: { userId: true, answer: true },
  });
  if (!row || !row.answer) return null;
  if (!opts.seesEveryone && row.userId !== opts.userId) return null;
  const handledAt = opts.handled ? (opts.now ?? new Date()) : null;
  await prisma.crmLeadCheckin.update({
    where: { id: opts.checkinId },
    data: { handledAt, handledById: opts.handled ? opts.userId : null },
  });
  return { handledAt };
}

// ── Settings ────────────────────────────────────────────────────────────────

export type TemplateOption = { value: string; label: string; status: string; problems: string[] };

export type LeadCheckSettingsView = {
  config: Omit<LeadCheckConfig, "since"> & { since: string | null };
  templates: TemplateOption[];
  /** Problems with the chosen template; empty when it is ready. */
  templateProblems: string[];
  cloudReady: boolean;
};

export async function readLeadCheckSettings(): Promise<LeadCheckSettingsView> {
  const values = await Promise.all(LEAD_CHECK_SETTING_KEYS.map((k) => getSetting(k).catch(() => null)));
  const config = parseLeadCheckConfig(Object.fromEntries(LEAD_CHECK_SETTING_KEYS.map((k, i) => [k, values[i]])));
  const rows = await prisma.waTemplate.findMany({
    orderBy: [{ name: "asc" }, { language: "asc" }],
    select: { name: true, language: true, status: true, spec: true },
  });
  const templates = rows.map((t) => {
    const value = `${t.name}:${t.language}`;
    return {
      value,
      label: `${t.name} · ${t.language}`,
      status: t.status,
      problems: checkinTemplateProblems({ status: t.status, spec: parseSpec(t.spec) }),
    };
  });
  const chosen = templates.find((t) => t.value === config.template);
  const provider = await getWaProvider().catch(() => null);
  return {
    config: { ...config, since: config.since?.toISOString() ?? null },
    templates,
    templateProblems: chosen ? chosen.problems : checkinTemplateProblems(null),
    cloudReady: provider?.key === "cloud",
  };
}

export type LeadCheckSettingsInput = {
  enabled: boolean;
  template: string;
  delayHours: number;
  thanks: Record<CheckinAnswer, string>;
  callTask: boolean;
};

/**
 * Save the settings. Switching ON restarts the clock: only leads assigned from
 * this moment are asked, so a campaign paused for a week never wakes up and
 * questions the leads assigned while it was off.
 */
export async function saveLeadCheckSettings(input: LeadCheckSettingsInput, userId: string, now = new Date()): Promise<void> {
  const wasOn = (await getSetting(LEAD_CHECK_ENABLED_KEY).catch(() => null)) === "1";
  if (input.enabled && !wasOn) await setSetting(LEAD_CHECK_SINCE_KEY, now.toISOString(), userId);
  await setSetting(LEAD_CHECK_TEMPLATE_KEY, input.template.trim(), userId);
  await setSetting(LEAD_CHECK_DELAY_HOURS_KEY, String(input.delayHours), userId);
  await setSetting(LEAD_CHECK_THANKS_KEY, JSON.stringify(input.thanks), userId);
  await setSetting(LEAD_CHECK_CALL_TASK_KEY, input.callTask ? "1" : "0", userId);
  await setSetting(LEAD_CHECK_ENABLED_KEY, input.enabled ? "1" : "0", userId);
}

/**
 * Send the chosen template to one number, as a preview of exactly what a
 * candidate gets. No check-in row is written, so a tap on it is recorded
 * nowhere — it is only for seeing the message and its buttons.
 */
export async function sendLeadCheckTest(opts: {
  toE164: string;
  consultantName: string;
  template: string;
}): Promise<{ ok: boolean; detail: string }> {
  const provider = await getWaProvider();
  if (provider.key !== "cloud") return { ok: false, detail: "WhatsApp is not on the Cloud API, so templates can't be sent." };
  const result = await provider.sendTemplate({
    toE164: opts.toE164,
    template: opts.template,
    params: checkinTemplateParams({ checkinId: "test", candidateName: "Test", consultantName: opts.consultantName }),
    endpointUrl: null,
  });
  return result.ok ? { ok: true, detail: "Sent. Check that WhatsApp." } : { ok: false, detail: result.body || "WhatsApp refused it." };
}
