/**
 * Lead Handling Check — the database side. Rules: ./crm-lead-check.ts.
 *
 *   runLeadCheckSweep    every 5 minutes (/api/cron/lead-check): find
 *                        assignments whose check-in time has come and send it.
 *   handleLeadCheckinReply  called by the WhatsApp mirror for every stored
 *                        inbound tap: record the answer, thank the candidate,
 *                        alert on "not contacted" / "need more info".
 *
 * Nothing here runs unless the `lead_check_enabled` setting is "1" and the
 * WhatsApp provider is the Cloud API (the only transport that can send a
 * template by name with button payloads).
 */
import { prisma } from "./prisma";
import { logger } from "./logger";
import { getSetting, setSetting } from "./app-settings";
import { recordLeadActivity } from "./crm-activity";
import { marketingAdminUserIds } from "./crm-notify";
import {
  CHECKIN_ANSWER_LABEL,
  CHECKIN_STALE_AFTER_MS,
  LEAD_CHECK_SETTING_KEYS,
  LEAD_CHECK_SINCE_KEY,
  answerFromText,
  checkinAlert,
  checkinSkipReason,
  checkinTemplateParams,
  fillThanks,
  isCrmMismatch,
  parseCheckinPayload,
  parseLeadCheckDecision,
  TEST_CANDIDATE_NAME,
  testCheckinId,
  testCheckinSender,
  parseLeadCheckConfig,
  type CheckinAnswer,
  type LeadCheckConfig,
} from "./crm-lead-check";
import { LEAD_CHECK_CONSULTANT_WHERE } from "./crm-consultant-automations";
import type { WaInboundMessage } from "./wa/inbound";
import { getWaProvider } from "./wa/registry";
import { findOrCreateConversationForLead } from "./wa/mirror";
import { sendWaMessage } from "./wa/send";
import { checkAutomatedSend, logAutomatedSend } from "./wa/send-policy";
import { renderTemplatePreview } from "./wa/cloud-provider";

/** Sends per sweep. A 5-minute cadence makes this ~480/hour, far above real volume. */
const SEND_BATCH = 40;
/** Candidates read per sweep — more than SEND_BATCH, since quiet-hours rows are read and passed over. */
const SCAN_BATCH = 300;
const SCAN_BACK_MS = CHECKIN_STALE_AFTER_MS + 7 * 24 * 3_600_000;
/** How long after the send a tap without our payload can still be matched by thread. */
const ANSWER_WINDOW_MS = 7 * 86_400_000;
const CALL_TASK_DUE_MS = 60 * 60_000;

export async function getLeadCheckConfig(): Promise<LeadCheckConfig> {
  const values = await Promise.all(LEAD_CHECK_SETTING_KEYS.map((k) => getSetting(k).catch(() => null)));
  return parseLeadCheckConfig(Object.fromEntries(LEAD_CHECK_SETTING_KEYS.map((k, i) => [k, values[i]])));
}

export type SweepSummary = {
  enabled: boolean;
  /** Why nothing was attempted, when nothing was. */
  note: string | null;
  sent: number;
  skipped: number;
  failed: number;
  /** Due, but inside the candidate's quiet hours — tried again next sweep. */
  deferred: number;
};

function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: string }).code === "P2002";
}

function displayName(user: { username: string; leadPulseRole: { displayName: string } | null }): string {
  return user.leadPulseRole?.displayName || user.username;
}

/** The template's real body, filled in — what the thread shows. Best-effort. */
async function renderedCheckinBody(template: string, params: Record<string, string>): Promise<string | null> {
  const [name, lang] = template.split(":");
  const tpl = await prisma.waTemplate
    .findFirst({ where: { name, ...(lang ? { language: lang } : {}) }, select: { spec: true } })
    .catch(() => null);
  const spec = tpl?.spec && typeof tpl.spec === "object" && !Array.isArray(tpl.spec) ? (tpl.spec as Record<string, unknown>) : null;
  const body = typeof spec?.body === "string" ? spec.body : null;
  return renderTemplatePreview(body, params) || null;
}

export async function runLeadCheckSweep(now: Date = new Date()): Promise<SweepSummary> {
  const out: SweepSummary = { enabled: false, note: null, sent: 0, skipped: 0, failed: 0, deferred: 0 };
  const cfg = await getLeadCheckConfig();
  if (!cfg.enabled) return { ...out, note: "Lead Handling Check is switched off." };
  out.enabled = true;

  // First run after switching on: start the clock, ask nobody from before.
  if (!cfg.since) {
    await setSetting(LEAD_CHECK_SINCE_KEY, now.toISOString());
    return { ...out, note: "Switched on: only leads assigned from now on will be asked." };
  }

  const provider = await getWaProvider();
  if (provider.key !== "cloud") {
    return { ...out, note: "The WhatsApp provider is not the Cloud API, so check-ins cannot be sent." };
  }

  const dueBefore = new Date(now.getTime() - cfg.delayHours * 3_600_000);
  const rows = await prisma.crmLeadAssignment.findMany({
    where: {
      endedAt: null,
      checkin: null,
      // Bounded, so turning a consultant back on after months doesn't fill the
      // batch with old assignments that can't be sent. A week past the stale
      // limit, so leads missed in an outage still get a "not sent" row.
      assignedAt: { gte: new Date(Math.max(cfg.since.getTime(), dueBefore.getTime() - SCAN_BACK_MS)), lte: dueBefore },
      user: LEAD_CHECK_CONSULTANT_WHERE,
    },
    orderBy: { assignedAt: "asc" },
    take: SCAN_BATCH,
    select: {
      id: true,
      leadId: true,
      userId: true,
      assignedAt: true,
      lead: {
        select: {
          candidateName: true,
          phoneE164: true,
          assignedToId: true,
          whatsappUndeliverableAt: true,
          status: { select: { kind: true, parked: true } },
          service: { select: { isStudyAbroad: true } },
        },
      },
      user: {
        select: {
          isActive: true,
          username: true,
          leadPulseRole: {
            select: { role: true, active: true, displayName: true, leadCheck: true, leadCheckDecidedAt: true },
          },
        },
      },
    },
  });

  for (const row of rows) {
    if (out.sent + out.failed >= SEND_BATCH) break;
    const lead = row.lead;
    const consultant = displayName(row.user);

    const skip = checkinSkipReason(
      {
        assignedAt: row.assignedAt,
        assignmentUserId: row.userId,
        leadAssignedToId: lead.assignedToId,
        phoneE164: lead.phoneE164,
        whatsappUndeliverable: !!lead.whatsappUndeliverableAt,
        isStudyAbroad: lead.service?.isStudyAbroad ?? null,
        stageKind: lead.status?.kind ?? null,
        stageParked: lead.status?.parked ?? null,
        bdeUserActive: row.user.isActive,
        bdeRosterActive: row.user.leadPulseRole?.active ?? null,
        bdeRosterRole: row.user.leadPulseRole?.role ?? null,
        bdeDecision: parseLeadCheckDecision(row.user.leadPulseRole?.leadCheck),
        bdeDecidedAt: row.user.leadPulseRole?.leadCheckDecidedAt ?? null,
      },
      now,
      cfg.delayHours,
    );
    if (skip) {
      if (await recordSkip(row, skip)) out.skipped++;
      continue;
    }

    const phoneE164 = lead.phoneE164!;
    const verdict = await checkAutomatedSend({ phoneE164, purpose: "service", now });
    if (!verdict.ok) {
      if (verdict.reason === "opted_out") {
        if (await recordSkip(row, "The candidate has opted out of WhatsApp messages.")) out.skipped++;
      } else {
        out.deferred++;
      }
      continue;
    }

    const result = await sendOne(row, { phoneE164, candidateName: lead.candidateName, consultant, cfg, now });
    if (result === "sent") out.sent++;
    else if (result === "failed") out.failed++;
  }

  if (out.sent || out.failed || out.skipped) {
    logger.info("lead_check_sweep", { ...out });
  }
  return out;
}

async function recordSkip(row: { id: string; leadId: string; userId: string }, detail: string): Promise<boolean> {
  try {
    await prisma.crmLeadCheckin.create({
      data: { assignmentId: row.id, leadId: row.leadId, userId: row.userId, status: "skipped", detail },
    });
    return true;
  } catch (e) {
    if (isUniqueViolation(e)) return false; // another sweep got there first
    throw e;
  }
}

async function sendOne(
  row: { id: string; leadId: string; userId: string },
  opts: { phoneE164: string; candidateName: string | null; consultant: string; cfg: LeadCheckConfig; now: Date },
): Promise<"sent" | "failed" | "lost_race"> {
  // The claim. Written BEFORE the request so a concurrent sweep collides on the
  // unique assignmentId instead of messaging the candidate a second time.
  let checkinId: string;
  try {
    const claimed = await prisma.crmLeadCheckin.create({
      data: { assignmentId: row.id, leadId: row.leadId, userId: row.userId, status: "sending" },
      select: { id: true },
    });
    checkinId = claimed.id;
  } catch (e) {
    if (isUniqueViolation(e)) return "lost_race";
    throw e;
  }

  const fail = async (detail: string) => {
    await prisma.crmLeadCheckin.update({ where: { id: checkinId }, data: { status: "failed", detail } });
    return "failed" as const;
  };

  // Past the claim, an unexpected error fails THIS check-in and lets the sweep
  // carry on with the rest. It is never retried: the request may have reached
  // Meta, and a missing check-in beats a duplicate one.
  try {
    return await deliver(checkinId, row, opts, fail);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    logger.error("lead_check_send_error", { checkinId, message });
    return fail(`Unexpected error: ${message}`.slice(0, 500)).catch(() => "failed" as const);
  }
}

async function deliver(
  checkinId: string,
  row: { id: string; leadId: string; userId: string },
  opts: { phoneE164: string; candidateName: string | null; consultant: string; cfg: LeadCheckConfig; now: Date },
  fail: (detail: string) => Promise<"failed">,
): Promise<"sent" | "failed"> {
  const conv = await findOrCreateConversationForLead({
    id: row.leadId,
    phoneE164: opts.phoneE164,
    assignedToId: row.userId,
  });
  if (!conv.ok) {
    return fail("This number's WhatsApp thread belongs to a different lead (a duplicate or re-enrolled candidate).");
  }

  const params = checkinTemplateParams({
    checkinId,
    candidateName: opts.candidateName,
    consultantName: opts.consultant,
  });
  const renderedBody = await renderedCheckinBody(opts.cfg.template, params);
  const sent = await sendWaMessage({
    conversationId: conv.conversationId,
    sentById: null,
    template: opts.cfg.template,
    templateParams: params,
    renderedBody,
    // This module writes its own, more specific timeline entry below.
    recordActivity: false,
  });
  if (!sent.ok) {
    await prisma.crmLeadCheckin.update({
      where: { id: checkinId },
      data: { conversationId: conv.conversationId },
    });
    return fail(sent.detail || "WhatsApp did not accept the message.");
  }

  await prisma.crmLeadCheckin.update({
    where: { id: checkinId },
    data: {
      status: "sent",
      sentAt: opts.now,
      conversationId: conv.conversationId,
      providerMessageId: sent.providerMessageId || null,
    },
  });
  await logAutomatedSend({ phoneE164: opts.phoneE164, purpose: "service", source: "checkin", leadId: row.leadId });
  await recordLeadActivity({
    leadId: row.leadId,
    actorId: null,
    type: "LEAD_CHECKIN_SENT",
    summary: `Lead Handling Check sent on WhatsApp: asked whether ${opts.consultant} has contacted them`,
    metadata: { channel: "whatsapp", checkinId, template: opts.cfg.template },
  });
  return "sent";
}

// ── Test send ───────────────────────────────────────────────────────────────

/**
 * Send the check-in to one number from Settings, through the same steps a
 * candidate's goes through: it lands in that number's chat, and tapping a button
 * brings the thank-you. No check-in row is written, so a test never counts on
 * the dashboard, alerts anyone or raises a call task.
 */
export async function sendLeadCheckTest(opts: {
  toE164: string;
  template: string;
  userId: string;
}): Promise<{ ok: boolean; detail: string }> {
  const provider = await getWaProvider();
  if (provider.key !== "cloud") return { ok: false, detail: "WhatsApp is not on the Cloud API, so templates can't be sent." };

  // One thread per number: reuse whichever exists, whoever's lead it is on.
  const conversation = await prisma.waConversation.upsert({
    where: { phoneE164: opts.toE164 },
    create: { phoneE164: opts.toE164, status: "open" },
    update: {},
    select: { id: true },
  });
  const params = checkinTemplateParams({
    checkinId: testCheckinId(opts.userId),
    candidateName: TEST_CANDIDATE_NAME,
    consultantName: await testConsultantName(opts.userId),
  });
  const sent = await sendWaMessage({
    conversationId: conversation.id,
    sentById: null,
    template: opts.template,
    templateParams: params,
    renderedBody: await renderedCheckinBody(opts.template, params),
    recordActivity: false,
  });
  return sent.ok
    ? { ok: true, detail: "Sent. Tap a button on it: you should get the thank-you back, and both show in the Inbox." }
    : { ok: false, detail: sent.detail || "WhatsApp refused it." };
}

async function testConsultantName(userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { username: true, leadPulseRole: { select: { displayName: true } } },
  });
  return user ? displayName(user) : null;
}

async function thankTestTap(opts: { conversationId: string; senderId: string; answer: CheckinAnswer }): Promise<void> {
  const [cfg, consultantName] = await Promise.all([getLeadCheckConfig(), testConsultantName(opts.senderId)]);
  const sent = await sendWaMessage({
    conversationId: opts.conversationId,
    sentById: null,
    body: fillThanks(cfg.thanks[opts.answer], { candidateName: TEST_CANDIDATE_NAME, consultantName }),
    recordActivity: false,
  });
  if (!sent.ok) logger.warn("lead_check_test_thanks_failed", { conversationId: opts.conversationId, detail: sent.detail });
}

// ── Answers ─────────────────────────────────────────────────────────────────

/**
 * Record a candidate's tap on a check-in. Returns true when the message WAS a
 * check-in answer (even a repeat), so the mirror can keep it away from the
 * re-marketing reply hook — "Yes, I'm satisfied" is not a re-marketing yes.
 *
 * Matched, in order of certainty: our payload on the button; Meta's `context`
 * (the wamid the tap replies to); the latest unanswered check-in on the same
 * thread in the last 7 days. The thread must be the check-in's own, so a tap
 * on one number can never answer for another.
 */
export async function handleLeadCheckinReply(input: {
  conversationId: string;
  msg: WaInboundMessage;
  now?: Date;
}): Promise<boolean> {
  const { msg } = input;
  if (msg.type !== "button" && msg.type !== "interactive") return false;
  const now = input.now ?? new Date();

  const select = {
    id: true,
    leadId: true,
    userId: true,
    conversationId: true,
    answer: true,
    assignment: { select: { firstContactedAt: true } },
    lead: { select: { candidateName: true } },
    user: { select: { isActive: true, username: true, leadPulseRole: { select: { displayName: true, active: true } } } },
  } as const;

  const parsed = parseCheckinPayload(msg.buttonPayload);
  const testSender = testCheckinSender(parsed?.checkinId);
  if (parsed && testSender) {
    await thankTestTap({ conversationId: input.conversationId, senderId: testSender, answer: parsed.answer });
    return true;
  }
  let checkin = parsed ? await prisma.crmLeadCheckin.findUnique({ where: { id: parsed.checkinId }, select }) : null;
  if (!checkin && msg.contextId) {
    checkin = await prisma.crmLeadCheckin.findUnique({ where: { providerMessageId: msg.contextId }, select });
  }
  // The thread fallback is only for a tap that says nothing about what it
  // answers. One that names a DIFFERENT message (a broadcast's "Need more
  // info" button, say) is not about the check-in, however its words read.
  if (!checkin && !parsed && !msg.contextId) {
    checkin = await prisma.crmLeadCheckin.findFirst({
      where: {
        conversationId: input.conversationId,
        status: "sent",
        answer: null,
        sentAt: { gte: new Date(now.getTime() - ANSWER_WINDOW_MS) },
      },
      orderBy: { sentAt: "desc" },
      select,
    });
  }
  if (!checkin || checkin.conversationId !== input.conversationId) return false;

  const answer: CheckinAnswer | null = parsed?.answer ?? answerFromText(msg.body) ?? answerFromText(msg.buttonPayload);
  if (!answer) return false;
  if (checkin.answer) return true; // the first answer counts; a second tap changes nothing

  const crmContacted = !!checkin.assignment.firstContactedAt && checkin.assignment.firstContactedAt <= now;
  const won = await prisma.crmLeadCheckin.updateMany({
    where: { id: checkin.id, answer: null },
    data: { answer, answerText: msg.body?.slice(0, 200) ?? null, answeredAt: now, crmContactedAtAnswer: crmContacted },
  });
  if (won.count === 0) return true; // a redelivery raced us and already recorded it

  const consultant = displayName(checkin.user);
  const ownerActive = checkin.user.isActive && !!checkin.user.leadPulseRole?.active;
  const candidateName = checkin.lead.candidateName;
  const mismatch = isCrmMismatch(answer, crmContacted);
  await recordLeadActivity({
    leadId: checkin.leadId,
    actorId: null,
    type: "LEAD_CHECKIN_ANSWER",
    summary:
      `Lead Handling Check answered: ${CHECKIN_ANSWER_LABEL[answer]}` +
      (mismatch ? " (the CRM shows contact was made)" : ""),
    metadata: { channel: "whatsapp", checkinId: checkin.id, answer, crmContacted },
  });

  const cfg = await getLeadCheckConfig();
  await sendWaMessage({
    conversationId: input.conversationId,
    sentById: null,
    // Never promise a call from someone who has since left: "your consultant" instead.
    body: fillThanks(cfg.thanks[answer], { candidateName, consultantName: ownerActive ? consultant : null }),
    recordActivity: false,
  })
    .then((r) => {
      if (!r.ok) logger.warn("lead_check_thanks_failed", { checkinId: checkin!.id, message: r.detail });
    })
    .catch((e) => logger.warn("lead_check_thanks_failed", { checkinId: checkin!.id, message: String(e) }));

  await raiseAlerts({
    checkinId: checkin.id,
    leadId: checkin.leadId,
    ownerId: checkin.userId,
    ownerActive,
    answer,
    candidateName,
    consultant,
    crmContacted,
    callTask: cfg.callTask,
    now,
  }).catch((e) => logger.error("lead_check_alert_failed", { checkinId: checkin!.id, message: String(e) }));
  return true;
}

async function adminUserIds(): Promise<string[]> {
  const users = await prisma.user.findMany({
    where: { isActive: true, roleRef: { isAdmin: true } },
    select: { id: true },
  });
  return users.map((u) => u.id);
}

async function raiseAlerts(opts: {
  checkinId: string;
  leadId: string;
  ownerId: string;
  ownerActive: boolean;
  answer: CheckinAnswer;
  candidateName: string | null;
  consultant: string;
  crmContacted: boolean;
  callTask: boolean;
  now: Date;
}): Promise<void> {
  if (opts.answer === "satisfied") return;
  const linkUrl = `/crm/leads/${opts.leadId}`;
  const alertFor = (forOwner: boolean) =>
    checkinAlert({
      answer: opts.answer,
      candidateName: opts.candidateName,
      consultantName: opts.consultant,
      crmContacted: opts.crmContacted,
      forOwner,
    })!;

  const data: { userId: string; kind: string; title: string; body: string; linkUrl: string; leadId: string }[] = [];
  if (opts.ownerActive) data.push({ userId: opts.ownerId, ...alertFor(true), linkUrl, leadId: opts.leadId });

  // "Not contacted" is a service failure the people who hand out leads must see;
  // "need more info" is the consultant's own follow-up — unless they have left,
  // when nobody else would hear about it.
  if (opts.answer === "not_contacted" || !opts.ownerActive) {
    const oversight = new Set([...(await marketingAdminUserIds()), ...(await adminUserIds())]);
    oversight.delete(opts.ownerId);
    const alert = alertFor(false);
    for (const userId of oversight) data.push({ userId, ...alert, linkUrl, leadId: opts.leadId });
  }
  if (data.length) await prisma.crmNotification.createMany({ data });

  if (opts.answer === "not_contacted" && opts.callTask && opts.ownerActive) {
    await prisma.crmTask.create({
      data: {
        leadId: opts.leadId,
        subject: "Call now: candidate says not contacted yet",
        priority: "high",
        status: "open",
        dueAt: new Date(opts.now.getTime() + CALL_TASK_DUE_MS),
        assignedToId: opts.ownerId,
        createdById: null,
        note: "Raised by the Lead Handling Check: the candidate answered “Not contacted yet” on WhatsApp.",
      },
    });
  }
}
