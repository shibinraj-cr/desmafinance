/**
 * A reply typed in the CRM inbox, sent on Instagram or Messenger.
 *
 * The row is stored BEFORE the send, as auto-ask does: Meta echoes every
 * message back on the webhook, sometimes ahead of its own answer to us, and the
 * echo has to find this row rather than be filed as a second copy from
 * somebody in Business Suite.
 *
 * Authorisation is the caller's job, as in src/lib/wa/send.ts.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { recordDmSent } from "./activity";
import { logger } from "../logger";
import { getIgConfig, sendDmText } from "./graph";
import { channelOf } from "./ingest";
import { dmTextProblem } from "./labels";
import { isDmWindowOpen, refreshDmThreadState } from "./thread-state";
import type { DmChannel } from "./webhook";

const CHANNEL_NAME: Record<DmChannel, string> = { instagram: "Instagram", messenger: "Messenger" };

export type DmSendOutcome =
  | { ok: true; messageId: string }
  | { ok: false; reason: "invalid" | "session_closed" | "not_connected" | "send_failed" | "unconfirmed"; detail: string };

export async function sendDmReply(
  contact: { id: string; channel: string; igsid: string; leadId: string | null; lastInboundAt: Date | null },
  sentById: string,
  rawText: string,
): Promise<DmSendOutcome> {
  const channel = channelOf(contact.channel);
  const name = CHANNEL_NAME[channel];
  const text = rawText.replace(/\0/g, "").replace(/\r\n/g, "\n").trim();

  const problem = dmTextProblem(channel, text);
  if (problem) return { ok: false, reason: "invalid", detail: problem };
  if (!isDmWindowOpen(contact.lastInboundAt)) {
    return {
      ok: false,
      reason: "session_closed",
      detail: `It's been more than 24 hours since they wrote, so ${name} won't accept a reply from DesGro. Reply in Business Suite, or call them.`,
    };
  }
  const cfg = await getIgConfig();
  if (!cfg.pageId || !cfg.token) {
    return { ok: false, reason: "not_connected", detail: `${name} isn't connected. Set it up in CRM → Settings → Instagram & Messenger.` };
  }

  const now = new Date();
  // Taken over before the send, so auto-ask can't answer alongside a person.
  const takeover = await prisma.igContact.updateMany({
    where: { id: contact.id, humanRepliedAt: null },
    data: { humanRepliedAt: now },
  });
  const row = await prisma.igMessage.create({
    data: { contactId: contact.id, direction: "out", sender: "team", sentById, body: text, sendStatus: "sending", occurredAt: now },
    select: { id: true },
  });

  const sent = await sendDmText(cfg, channel, contact.igsid, text);

  if (!sent.ok && sent.noAnswer) {
    // Meta may well have delivered it, and the echo may already have said so.
    const now = await prisma.igMessage.findUnique({ where: { id: row.id }, select: { sendStatus: true, providerMessageId: true } });
    if (now?.sendStatus === "sent") {
      await afterSent(contact, channel, sentById, now.providerMessageId);
      return { ok: true, messageId: row.id };
    }
    return {
      ok: false,
      reason: "unconfirmed",
      detail: `${name} didn't confirm this message. It may have gone through: check the chat before sending it again.`,
    };
  }
  if (!sent.ok) {
    // Conditional: an echo that already marked it sent knows better.
    await prisma.igMessage.updateMany({
      where: { id: row.id, sendStatus: "sending" },
      data: { sendStatus: "failed", sendError: sent.detail.slice(0, 500) },
    });
    if (takeover.count === 1) {
      await prisma.igContact.updateMany({ where: { id: contact.id, humanRepliedAt: now }, data: { humanRepliedAt: null } });
    }
    return { ok: false, reason: "send_failed", detail: `${name} refused the message: ${sent.detail}` };
  }

  await markSent(row.id, sent.mid);
  await afterSent(contact, channel, sentById, sent.mid);
  return { ok: true, messageId: row.id };
}

// From here down the candidate HAS the message. A bookkeeping failure is logged
// and never reported as a failed send, or the message gets sent twice.

async function markSent(rowId: string, mid: string | null): Promise<void> {
  const save = (id: string | null) =>
    prisma.igMessage.update({
      where: { id: rowId },
      data: { sendStatus: "sent", sendError: null, ...(id ? { providerMessageId: id } : {}) },
    });
  try {
    const holder = mid
      ? await prisma.igMessage.findUnique({ where: { providerMessageId: mid }, select: { id: true, sendStatus: true } })
      : null;
    if (holder && holder.id !== rowId) {
      // The echo came first and didn't find this row. With no sendStatus it was
      // filed as a message of its own, because Meta had altered the text: this
      // row knows who sent it, so that copy goes. Otherwise the echo matched
      // another DesGro row with the same text, and both went out: keep both.
      if (holder.sendStatus !== null) {
        await save(null);
        return;
      }
      await prisma.igMessage.deleteMany({ where: { id: holder.id } });
    }
    await save(mid);
  } catch (e) {
    // The echo landed between the check and the save.
    const taken = e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
    if (taken) await save(null).catch(() => undefined);
    else logger.error("dm_send_persist_failed", { rowId, message: e instanceof Error ? e.message : String(e) });
  }
}

async function afterSent(
  contact: { id: string; leadId: string | null },
  channel: DmChannel,
  sentById: string,
  mid: string | null,
): Promise<void> {
  try {
    await prisma.igContact.update({ where: { id: contact.id }, data: { status: "open", unreadCount: 0 } });
    await refreshDmThreadState(contact.id);
    if (contact.leadId) await recordDmSent({ leadId: contact.leadId, actorId: sentById, channel, mid });
  } catch (e) {
    logger.error("dm_send_followup_failed", { contactId: contact.id, message: e instanceof Error ? e.message : String(e) });
  }
}
