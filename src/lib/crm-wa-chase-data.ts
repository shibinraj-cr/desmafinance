/**
 * WhatsApp details auto-ask — the database side. Rules: ./crm-wa-chase.ts.
 *
 *   startDetailsChase       called by the WhatsApp mirror when a message from a
 *                           new number has just created a lead: read what the
 *                           message already says, then ask for the rest.
 *   handleDetailsChaseReply called by the mirror for every later message on
 *                           that thread: the reply ends the chase and its
 *                           details fill the lead's blanks.
 *   runDetailsChaseSweep    every 15 minutes (/api/cron/wa-details-chase): send
 *                           the follow-ups that are due, stop chases a person
 *                           has taken over, and move leads nobody answered.
 *
 * Nothing here runs unless `wa_chase_enabled` is "1" and the WhatsApp provider
 * is the Cloud API (the only transport that sends a template by name). Every
 * send is claimed in the database BEFORE it goes, and a failed send is never
 * retried: a candidate missing one reminder beats one getting it twice.
 */
import { prisma } from "./prisma";
import { logger } from "./logger";
import { getSetting } from "./app-settings";
import { recordLeadActivity } from "./crm-activity";
import { computeDedupeKey, emailKeyOf } from "./crm";
import {
  WA_CHASE_SETTING_KEYS,
  WA_CHASE_STOP_REASONS,
  decideReply,
  decideSweep,
  inFillWindow,
  isReplyToAsk,
  describeChaseFields,
  followUpTemplateParams,
  greetingName,
  isPlaceholderName,
  missingChaseFields,
  nextActionAfterSend,
  openingMessage,
  parseWaChaseConfig,
  purposeForCategory,
  renderChaseText,
  stageChangedSince,
  type ChaseField,
  type WaChaseConfig,
  type WaChaseStopReason,
} from "./crm-wa-chase";
import { extractDetails, type ExtractedDetails, type QualOption } from "./ig/extract";
import { isOptOutMessage, type WaInboundMessage } from "./wa/inbound";
import { getWaProvider } from "./wa/registry";
import { sendWaMessage } from "./wa/send";
import { checkAutomatedSend, logAutomatedSend } from "./wa/send-policy";
import { renderTemplatePreview } from "./wa/cloud-provider";

/** Sends per sweep. A 15-minute cadence makes this ~160/hour, far above real volume. */
const SEND_BATCH = 40;
/** Due chases read per sweep — more than SEND_BATCH, since deferred rows are read and passed over. */
const SCAN_BATCH = 300;
/** Calls on the lead after the chase began mean a person has it. */
const CALL_ACTIVITY_TYPES = ["CALL_LOGGED", "VOXBAY_CALL"];

export async function getWaChaseConfig(): Promise<WaChaseConfig> {
  const values = await Promise.all(WA_CHASE_SETTING_KEYS.map((k) => getSetting(k).catch(() => null)));
  return parseWaChaseConfig(Object.fromEntries(WA_CHASE_SETTING_KEYS.map((k, i) => [k, values[i]])));
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: string }).code === "P2002";
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function activeQualifications(): Promise<QualOption[]> {
  return prisma.crmQualification.findMany({
    where: { active: true },
    orderBy: [{ displayOrder: "asc" }, { label: "asc" }],
    select: { id: true, label: true },
  });
}

function readDetails(msg: WaInboundMessage, quals: QualOption[]): ExtractedDetails {
  // The phone is already known on WhatsApp, so a qualification is what marks
  // "Anjali, BSc Nursing" as an answer rather than a sentence.
  return extractDetails({ text: msg.body, quickReplyPayload: msg.buttonPayload }, quals, {
    qualificationMarksDetails: true,
  });
}

const LEAD_DETAIL_SELECT = {
  id: true,
  candidateName: true,
  email: true,
  phone: true,
  phoneE164: true,
  altPhoneE164: true,
  qualificationId: true,
} as const;

type LeadDetails = {
  id: string;
  candidateName: string;
  email: string | null;
  phone: string | null;
  phoneE164: string | null;
  altPhoneE164: string | null;
  qualificationId: string | null;
};

/**
 * Copy what the candidate wrote onto the lead — blanks only, the same rule as
 * Instagram. The name is the one field that replaces something, and only the
 * placeholder the mirror gave the lead (its own number); a name anyone typed
 * stands. A second number she shares goes in the alternate phone, if empty.
 * Returns the lead as it now is and what was filled.
 */
async function fillLeadBlanks(
  lead: LeadDetails,
  found: ExtractedDetails,
): Promise<{ lead: LeadDetails; filled: string[] }> {
  const data: Record<string, string | null> = {};
  const filled: string[] = [];

  const typed = found.typedName?.trim();
  if (typed && isPlaceholderName(lead.candidateName, lead.phoneE164)) {
    data.candidateName = typed;
    filled.push("name");
  }
  const newEmail = !emailKeyOf(lead.email) && emailKeyOf(found.email) ? found.email : null;
  if (newEmail) {
    data.email = newEmail;
    data.emailKey = emailKeyOf(newEmail);
    data.dedupeKey = computeDedupeKey(newEmail, lead.phoneE164);
    filled.push("email");
  }
  if (!lead.qualificationId && found.qualificationId) {
    data.qualificationId = found.qualificationId;
    filled.push("qualification");
  }
  if (found.phoneE164 && found.phoneE164 !== lead.phoneE164 && !lead.altPhoneE164) {
    data.altPhone = found.phone ?? found.phoneE164;
    data.altPhoneE164 = found.phoneE164;
    filled.push("alternate phone");
  }
  if (filled.length === 0) return { lead, filled };

  await prisma.lead.update({ where: { id: lead.id }, data });
  await recordLeadActivity({
    leadId: lead.id,
    type: "FIELD_UPDATED",
    summary: `Filled from the candidate's WhatsApp reply: ${filled.join(", ")}`,
    metadata: { channel: "whatsapp", fields: filled, via: "wa_details_ask" },
  });

  // Flag, never merge: a shared email may be a duplicate lead, or a family
  // address. The BDE decides.
  if (newEmail) {
    const other = await prisma.lead
      .findFirst({
        where: { emailKey: emailKeyOf(newEmail), id: { not: lead.id } },
        select: { id: true, candidateName: true },
      })
      .catch(() => null);
    if (other) {
      await recordLeadActivity({
        leadId: lead.id,
        type: "WA_DETAILS_ASK_ENDED",
        summary: `Possible duplicate: the email ${newEmail} is also on the lead "${other.candidateName}"`,
        metadata: { possibleDuplicateOf: other.id, email: newEmail },
        bumpLastActivity: false,
      });
    }
  }

  return { lead: { ...lead, ...(data as Partial<LeadDetails>) }, filled };
}

/** Has anyone on the team written in this thread since the chase began? */
async function teamRepliedSince(conversationId: string, since: Date): Promise<boolean> {
  const n = await prisma.waMessage.count({
    where: { conversationId, direction: "out", sentById: { not: null }, createdAt: { gte: since } },
  });
  return n > 0;
}

async function sendText(
  conversationId: string,
  body: string,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  const sent = await sendWaMessage({ conversationId, sentById: null, body, recordActivity: false });
  return sent.ok ? { ok: true } : { ok: false, detail: sent.detail || "WhatsApp did not accept the message." };
}

// ── Start ───────────────────────────────────────────────────────────────────

export type StartOutcome =
  | "disabled"
  | "not_cloud"
  | "opt_out"
  | "exists"
  | "no_lead"
  | "opted_out"
  | "asked"
  | "thanked"
  | "failed";

/**
 * A message from a new number just created this lead. Read it, fill what it
 * gives, and send the opening message. Called by the mirror after the message
 * is safely stored; best-effort, and the caller swallows anything it throws.
 */
export async function startDetailsChase(input: {
  leadId: string;
  conversationId: string;
  phoneE164: string;
  msg: WaInboundMessage;
  now?: Date;
}): Promise<StartOutcome> {
  const now = input.now ?? new Date();
  const cfg = await getWaChaseConfig();
  if (!cfg.enabled) return "disabled";
  // "STOP" as somebody's very first message is not an enquiry to answer.
  if (isOptOutMessage(input.msg.body)) return "opt_out";
  const provider = await getWaProvider();
  if (provider.key !== "cloud") return "not_cloud";

  const lead = await prisma.lead.findUnique({
    where: { id: input.leadId },
    select: { ...LEAD_DETAIL_SELECT, statusId: true },
  });
  if (!lead) return "no_lead";

  // The claim. Unique on leadId, so a second delivery of the same first
  // message (or a race between two) cannot start a second chase.
  let chaseId: string;
  try {
    const created = await prisma.waDetailsChase.create({
      data: {
        leadId: lead.id,
        conversationId: input.conversationId,
        phoneE164: input.phoneE164,
        startStatusId: lead.statusId,
      },
      select: { id: true },
    });
    chaseId = created.id;
  } catch (e) {
    if (isUniqueViolation(e)) return "exists";
    throw e;
  }

  const verdict = await checkAutomatedSend({ phoneE164: input.phoneE164, purpose: "service", quietHours: false, now });
  if (!verdict.ok && verdict.reason === "opted_out") {
    await prisma.waDetailsChase.update({
      where: { id: chaseId },
      data: { status: "stopped", stopReason: "opted_out", nextActionAt: null },
    });
    return "opted_out";
  }

  const quals = await activeQualifications();
  const { lead: after, filled } = await fillLeadBlanks(lead, readDetails(input.msg, quals));
  const missing = missingChaseFields(after);
  const kind = openingMessage({ missing, addedField: filled.length > 0 });
  const firstName = greetingName(after.candidateName, after.phoneE164);
  const text =
    kind === "intro"
      ? renderChaseText(cfg.intro, { firstName, missing })
      : kind === "missing"
        ? renderChaseText(cfg.missingAsk, { firstName, missing })
        : renderChaseText(cfg.thanks, { firstName, missing });

  // With no follow-ups configured the opening is also the last message.
  const noFollowUps = cfg.templates.length === 0;
  await prisma.waDetailsChase.update({
    where: { id: chaseId },
    data:
      kind === "thanks"
        ? { status: "stopped", stopReason: "details_given", filledFields: filled, thankedAt: now, sentCount: 1, lastSentAt: now }
        : {
            sentCount: 1,
            lastSentAt: now,
            filledFields: filled,
            ...(kind === "missing" ? { missingAskedAt: now } : {}),
            nextActionAt: nextActionAfterSend(now, noFollowUps, cfg),
          },
  });

  const sent = await sendText(input.conversationId, text).catch((e) => ({ ok: false as const, detail: errorText(e) }));
  if (!sent.ok) {
    await prisma.waDetailsChase.update({
      where: { id: chaseId },
      data: { status: "failed", detail: sent.detail.slice(0, 500), nextActionAt: null },
    });
    logger.warn("wa_chase_start_failed", { leadId: lead.id, detail: sent.detail });
    return "failed";
  }

  await logAutomatedSend({ phoneE164: input.phoneE164, purpose: "service", source: "details_ask", leadId: lead.id, at: now });
  await recordLeadActivity({
    leadId: lead.id,
    type: "WA_DETAILS_ASK_SENT",
    summary:
      kind === "thanks"
        ? "WhatsApp auto-reply: thanked the candidate — their first message had every detail"
        : `WhatsApp auto-reply: asked for their ${describeChaseFields(missing)}`,
    metadata: { channel: "whatsapp", chaseId, step: 0, message: kind },
  });
  return kind === "thanks" ? "thanked" : "asked";
}

// ── Replies ─────────────────────────────────────────────────────────────────

/**
 * A later message from the candidate on a chased thread. The first one written
 * after our ask ends the chase ("replied"); every one inside the fill window
 * copies new details onto the lead, and a reply that added something gets one
 * automatic answer. Returns true when the message belonged to a chase.
 */
export async function handleDetailsChaseReply(input: {
  conversationId: string;
  leadId: string;
  msg: WaInboundMessage;
  now?: Date;
}): Promise<boolean> {
  const now = input.now ?? new Date();
  const messageAt = input.msg.occurredAt ?? now;
  const chase = await prisma.waDetailsChase.findUnique({ where: { leadId: input.leadId } });
  if (!chase || chase.conversationId !== input.conversationId) return false;
  if (chase.status !== "running" && chase.status !== "replied") return true;

  if (isOptOutMessage(input.msg.body)) {
    // The mirror already recorded the opt-out; this only ends the messages.
    const stopped = await prisma.waDetailsChase.updateMany({
      where: { id: chase.id, status: { in: ["running", "replied"] } },
      data: { status: "stopped", stopReason: "opted_out", nextActionAt: null },
    });
    if (stopped.count > 0 && chase.status === "running") await recordEnded(chase.leadId, chase.id, "opted_out");
    return true;
  }

  let status = chase.status;
  let repliedAt = chase.repliedAt;
  if (status === "running" && isReplyToAsk(messageAt, chase.lastSentAt)) {
    if (await markReplied(chase.id, chase.leadId, now)) {
      status = "replied";
      repliedAt = now;
    }
  }
  if (!inFillWindow(status, repliedAt, now)) return true;

  const lead = await prisma.lead.findUnique({ where: { id: chase.leadId }, select: LEAD_DETAIL_SELECT });
  if (!lead) return true;
  const quals = await activeQualifications();
  const { lead: after, filled } = await fillLeadBlanks(lead, readDetails(input.msg, quals));
  if (filled.length) {
    await prisma.waDetailsChase.update({
      where: { id: chase.id },
      data: { filledFields: Array.from(new Set([...chase.filledFields, ...filled])) },
    });
  }

  // A still-running chase only reaches here with her opening's second message;
  // the opening message already answers that, so nothing more is sent.
  if (status !== "replied") return true;

  const addedField = filled.some((f) => f !== "alternate phone");
  const missing = missingChaseFields(after);
  const decision = decideReply({
    status,
    repliedAt,
    now,
    addedField,
    missing,
    missingAskedAt: chase.missingAskedAt,
    thankedAt: chase.thankedAt,
    // Only worth a query when the answer could change what happens.
    humanReplied: addedField ? await teamRepliedSince(chase.conversationId, chase.createdAt) : false,
  });
  if (!decision.send) return true;

  const cfg = await getWaChaseConfig();
  // Claimed first, so a redelivered reply cannot send the same answer twice.
  const claim = await prisma.waDetailsChase.updateMany({
    where: decision.send === "thanks" ? { id: chase.id, thankedAt: null } : { id: chase.id, missingAskedAt: null },
    data: decision.send === "thanks" ? { thankedAt: now } : { missingAskedAt: now },
  });
  if (claim.count === 0) return true;

  const firstName = greetingName(after.candidateName, after.phoneE164);
  const text = renderChaseText(decision.send === "thanks" ? cfg.thanks : cfg.missingAsk, { firstName, missing });
  const sent = await sendText(chase.conversationId, text).catch((e) => ({ ok: false as const, detail: errorText(e) }));
  if (!sent.ok) {
    logger.warn("wa_chase_reply_send_failed", { chaseId: chase.id, detail: sent.detail });
    return true;
  }
  await logAutomatedSend({ phoneE164: chase.phoneE164, purpose: "service", source: "details_ask", leadId: chase.leadId, at: now });
  await recordLeadActivity({
    leadId: chase.leadId,
    type: "WA_DETAILS_ASK_SENT",
    summary:
      decision.send === "thanks"
        ? "WhatsApp auto-reply: thanked the candidate for their details"
        : `WhatsApp auto-reply: asked for their ${describeChaseFields(missing)}`,
    metadata: { channel: "whatsapp", chaseId: chase.id, message: decision.send },
  });
  return true;
}

/** End a running chase because the candidate answered. False when something else ended it first. */
async function markReplied(chaseId: string, leadId: string, now: Date): Promise<boolean> {
  const won = await prisma.waDetailsChase.updateMany({
    where: { id: chaseId, status: "running" },
    data: { status: "replied", repliedAt: now, nextActionAt: null },
  });
  if (won.count === 0) return false;
  await recordLeadActivity({
    leadId,
    type: "WA_DETAILS_ASK_ENDED",
    summary: "The candidate replied on WhatsApp — automatic follow-ups stopped",
    metadata: { channel: "whatsapp", chaseId, outcome: "replied" },
  });
  return true;
}

async function recordEnded(leadId: string, chaseId: string, reason: WaChaseStopReason): Promise<void> {
  await recordLeadActivity({
    leadId,
    type: "WA_DETAILS_ASK_ENDED",
    summary: `Automatic WhatsApp follow-ups stopped: ${WA_CHASE_STOP_REASONS[reason]}`,
    metadata: { channel: "whatsapp", chaseId, outcome: "stopped", reason },
  });
}

// ── Sweep ───────────────────────────────────────────────────────────────────

export type ChaseSweepSummary = {
  enabled: boolean;
  /** Why nothing was attempted, when nothing was. */
  note: string | null;
  sent: number;
  moved: number;
  stopped: number;
  failed: number;
  /** Due, but inside the candidate's quiet hours or contact limit — tried again next sweep. */
  deferred: number;
};

type DueChase = {
  id: string;
  leadId: string;
  conversationId: string;
  phoneE164: string;
  startStatusId: string;
  sentCount: number;
  lastSentAt: Date | null;
  nextActionAt: Date | null;
  createdAt: Date;
  lead: {
    candidateName: string;
    phoneE164: string | null;
    statusId: string;
    stageEnteredAt: Date | null;
    assignedToId: string | null;
    whatsappUndeliverableAt: Date | null;
    status: { label: string };
  };
};

export async function runDetailsChaseSweep(now: Date = new Date()): Promise<ChaseSweepSummary> {
  const out: ChaseSweepSummary = { enabled: false, note: null, sent: 0, moved: 0, stopped: 0, failed: 0, deferred: 0 };
  const cfg = await getWaChaseConfig();
  if (!cfg.enabled) return { ...out, note: "The WhatsApp details auto-ask is switched off." };
  out.enabled = true;

  const provider = await getWaProvider();
  if (provider.key !== "cloud") {
    return { ...out, note: "The WhatsApp provider is not the Cloud API, so follow-ups cannot be sent." };
  }

  const rows: DueChase[] = await prisma.waDetailsChase.findMany({
    where: { status: "running", nextActionAt: { lte: now } },
    orderBy: { nextActionAt: "asc" },
    take: SCAN_BATCH,
    select: {
      id: true,
      leadId: true,
      conversationId: true,
      phoneE164: true,
      startStatusId: true,
      sentCount: true,
      lastSentAt: true,
      nextActionAt: true,
      createdAt: true,
      lead: {
        select: {
          candidateName: true,
          phoneE164: true,
          statusId: true,
          stageEnteredAt: true,
          assignedToId: true,
          whatsappUndeliverableAt: true,
          status: { select: { label: true } },
        },
      },
    },
  });

  for (const row of rows) {
    if (out.sent + out.failed + out.moved >= SEND_BATCH) break;
    try {
      const result = await sweepOne(row, cfg, now);
      out[result]++;
    } catch (e) {
      // One bad row must not stall the rest; it is retried next sweep unless
      // its send was already claimed (then it is marked failed inside).
      logger.error("wa_chase_sweep_row_failed", { chaseId: row.id, message: errorText(e) });
    }
  }

  if (out.sent || out.moved || out.stopped || out.failed) logger.info("wa_chase_sweep", { ...out });
  return out;
}

async function sweepOne(
  row: DueChase,
  cfg: WaChaseConfig,
  now: Date,
): Promise<"sent" | "moved" | "stopped" | "failed" | "deferred"> {
  const [inbound, teamReplied, calls] = await Promise.all([
    // A safety net under the mirror's reply hook: a reply it missed must still
    // stop the reminders.
    row.lastSentAt
      ? prisma.waMessage.count({
          where: { conversationId: row.conversationId, direction: "in", occurredAt: { gt: row.lastSentAt } },
        })
      : 0,
    teamRepliedSince(row.conversationId, row.createdAt),
    prisma.leadActivity.count({
      where: { leadId: row.leadId, type: { in: CALL_ACTIVITY_TYPES }, occurredAt: { gte: row.createdAt } },
    }),
  ]);
  const decision = decideSweep({
    status: "running",
    sentCount: row.sentCount,
    nextActionAt: row.nextActionAt,
    followUps: cfg.templates.length,
    now,
    candidateReplied: inbound > 0,
    stageChanged: stageChangedSince(row.lead, row),
    teamReplied,
    called: calls > 0,
    undeliverable: !!row.lead.whatsappUndeliverableAt,
  });

  if (decision.action === "wait") return "deferred";
  if (decision.action === "replied") {
    await markReplied(row.id, row.leadId, now);
    return "stopped";
  }
  if (decision.action === "stop") return stop(row, decision.reason);
  if (decision.action === "move") return moveToTarget(row, cfg, now);
  return followUp(row, cfg, decision.step, decision.of, now);
}

async function stop(row: { id: string; leadId: string }, reason: WaChaseStopReason): Promise<"stopped"> {
  const done = await prisma.waDetailsChase.updateMany({
    where: { id: row.id, status: "running" },
    data: { status: "stopped", stopReason: reason, nextActionAt: null },
  });
  if (done.count > 0) await recordEnded(row.leadId, row.id, reason);
  return "stopped";
}

async function followUp(
  row: DueChase,
  cfg: WaChaseConfig,
  step: number,
  of: number,
  now: Date,
): Promise<"sent" | "stopped" | "failed" | "deferred"> {
  const templateRef = cfg.templates[step - 1];
  const [name, lang] = templateRef.split(":");
  const tpl = await prisma.waTemplate.findFirst({
    where: { name, ...(lang ? { language: lang } : {}) },
    select: { category: true, spec: true },
  });
  const spec = tpl?.spec && typeof tpl.spec === "object" && !Array.isArray(tpl.spec) ? (tpl.spec as Record<string, unknown>) : null;
  const body = typeof spec?.body === "string" ? spec.body : null;
  const purpose = purposeForCategory(tpl?.category);

  const verdict = await checkAutomatedSend({ phoneE164: row.phoneE164, purpose, now });
  if (!verdict.ok) {
    if (verdict.reason === "opted_out") return stop(row, "opted_out");
    return "deferred";
  }

  const conversation = await prisma.waConversation.findUnique({
    where: { id: row.conversationId },
    select: { leadId: true },
  });
  if (!conversation || conversation.leadId !== row.leadId) return stop(row, "thread_taken");

  // The claim: advance the counter first, so two overlapping sweeps cannot
  // both send this step.
  const isLast = step >= of;
  const claimed = await prisma.waDetailsChase.updateMany({
    where: { id: row.id, status: "running", sentCount: row.sentCount },
    data: { sentCount: row.sentCount + 1, lastSentAt: now, nextActionAt: nextActionAfterSend(now, isLast, cfg) },
  });
  if (claimed.count === 0) return "deferred";

  const firstName = greetingName(row.lead.candidateName, row.lead.phoneE164);
  const params = followUpTemplateParams(body, firstName);
  let result: { ok: true } | { ok: false; detail: string };
  try {
    const sent = await sendWaMessage({
      conversationId: row.conversationId,
      sentById: null,
      template: templateRef,
      templateParams: params,
      renderedBody: renderTemplatePreview(body, params) || null,
      recordActivity: false,
    });
    result = sent.ok ? { ok: true } : { ok: false, detail: sent.detail || "WhatsApp did not accept the message." };
  } catch (e) {
    result = { ok: false, detail: `Unexpected error: ${errorText(e)}` };
  }

  if (!result.ok) {
    // Never retried: the request may have reached Meta. And no stage move
    // either — a lead we failed to message has not "not replied".
    await prisma.waDetailsChase.update({
      where: { id: row.id },
      data: { status: "failed", detail: `Follow-up ${step}: ${result.detail}`.slice(0, 500), nextActionAt: null },
    });
    await recordLeadActivity({
      leadId: row.leadId,
      type: "WA_DETAILS_ASK_ENDED",
      summary: `Automatic WhatsApp follow-up ${step} of ${of} could not be sent — follow-ups stopped`,
      metadata: { channel: "whatsapp", chaseId: row.id, outcome: "failed", detail: result.detail.slice(0, 300) },
    });
    return "failed";
  }

  await logAutomatedSend({ phoneE164: row.phoneE164, purpose, source: "details_ask", leadId: row.leadId, at: now });
  await recordLeadActivity({
    leadId: row.leadId,
    type: "WA_DETAILS_ASK_SENT",
    summary: `WhatsApp auto follow-up ${step} of ${of} sent (template ${name})`,
    metadata: { channel: "whatsapp", chaseId: row.id, step, template: templateRef },
  });
  return "sent";
}

/** Nobody replied to any message: move the lead to the configured stage. */
async function moveToTarget(row: DueChase, cfg: WaChaseConfig, now: Date): Promise<"moved" | "stopped" | "deferred"> {
  const { isActionOnlyStatus } = await import("./crm-leads");
  const target = cfg.targetStatusId
    ? await prisma.crmLeadStatus.findUnique({
        where: { id: cfg.targetStatusId },
        select: { id: true, code: true, label: true, active: true },
      })
    : null;
  if (!target || !target.active || isActionOnlyStatus(target.code)) {
    // Left running, not failed: once an admin picks a valid stage the next
    // sweep moves it. The note says why it is waiting.
    await prisma.waDetailsChase.update({
      where: { id: row.id },
      data: { detail: "Waiting for a valid target stage in CRM Settings → WhatsApp Auto-ask." },
    });
    return "deferred";
  }

  // Conditional on the stage the chase started from, so a BDE's move that
  // lands in between is never overwritten.
  const moved = await prisma.lead.updateMany({
    where: { id: row.leadId, statusId: row.startStatusId },
    data: { statusId: target.id },
  });
  if (moved.count === 0) return stop(row, "stage_changed");

  await prisma.waDetailsChase.update({
    where: { id: row.id },
    data: { status: "moved", movedAt: now, movedToStatusId: target.id, nextActionAt: null },
  });

  const messages = row.sentCount;
  await recordLeadActivity({
    leadId: row.leadId,
    type: "STATUS_CHANGED",
    summary: `Status changed: ${row.lead.status.label} → ${target.label} (no reply to ${messages} automatic WhatsApp message${messages === 1 ? "" : "s"})`,
    metadata: { from: row.lead.status.label, to: target.label, via: "wa_details_ask", chaseId: row.id },
  });

  // The same side effects a manual move has (src/app/api/crm/leads/[id]/route.ts).
  const { REMARKETING_STATUS_CODE } = await import("./crm-reinquiry");
  if (target.code === REMARKETING_STATUS_CODE) {
    const { openRemarketingCampaign } = await import("./crm-remarketing");
    await openRemarketingCampaign({ leadId: row.leadId, actorId: null });
  }
  const { syncPipelineToLeadStatus } = await import("./crm-enroll");
  await syncPipelineToLeadStatus({ leadId: row.leadId, toCode: target.code });

  if (row.lead.assignedToId) {
    await prisma.crmNotification
      .create({
        data: {
          userId: row.lead.assignedToId,
          kind: "wa_details_no_reply",
          title: "No reply on WhatsApp",
          body: `${isPlaceholderName(row.lead.candidateName, row.lead.phoneE164) ? "A WhatsApp lead" : row.lead.candidateName} didn't answer ${messages} automatic messages and was moved to ${target.label}.`,
          linkUrl: `/crm/leads/${row.leadId}`,
          leadId: row.leadId,
        },
      })
      .catch((e) => logger.warn("wa_chase_notify_failed", { chaseId: row.id, message: errorText(e) }));
  }
  return "moved";
}

// ── Settings page ───────────────────────────────────────────────────────────

export type ChaseStats = {
  total: number;
  running: number;
  replied: number;
  moved: number;
  stopped: number;
  failed: number;
  /** Chases where the candidate's replies filled at least one lead field. */
  detailsCaptured: number;
};

export async function chaseStats(): Promise<ChaseStats> {
  const [groups, detailsCaptured] = await Promise.all([
    prisma.waDetailsChase.groupBy({ by: ["status"], _count: true }),
    prisma.waDetailsChase.count({ where: { NOT: { filledFields: { isEmpty: true } } } }),
  ]);
  const by = (s: string) => groups.find((g) => g.status === s)?._count ?? 0;
  return {
    total: groups.reduce((n, g) => n + g._count, 0),
    running: by("running"),
    replied: by("replied"),
    moved: by("moved"),
    stopped: by("stopped"),
    failed: by("failed"),
    detailsCaptured,
  };
}

export type RecentChase = {
  id: string;
  leadId: string;
  candidateName: string;
  status: string;
  stopReason: string | null;
  detail: string | null;
  sentCount: number;
  filledFields: string[];
  nextActionAt: string | null;
  createdAt: string;
};

export async function recentChases(limit = 25): Promise<RecentChase[]> {
  const rows = await prisma.waDetailsChase.findMany({
    orderBy: { createdAt: "desc" },
    take: limit,
    select: {
      id: true,
      leadId: true,
      status: true,
      stopReason: true,
      detail: true,
      sentCount: true,
      filledFields: true,
      nextActionAt: true,
      createdAt: true,
      lead: { select: { candidateName: true } },
    },
  });
  return rows.map((r) => ({
    id: r.id,
    leadId: r.leadId,
    candidateName: r.lead.candidateName,
    status: r.status,
    stopReason: r.stopReason,
    detail: r.detail,
    sentCount: r.sentCount,
    filledFields: r.filledFields,
    nextActionAt: r.nextActionAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  }));
}

export type { ChaseField };
