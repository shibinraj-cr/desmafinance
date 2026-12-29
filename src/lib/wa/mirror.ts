/**
 * Storing inbound WhatsApp messages against the right lead.
 *
 * Mostly this module only WRITES what happened — it advances no pipeline stage
 * and sends nothing back. The one exception is deliberate: an inbound message
 * ENDS a running re-marketing campaign.
 *
 * That used to belong to Wabis, whose keyword flow called our inbound endpoint.
 * Once the drip sends through our own WABA there is no such flow, so without
 * this a candidate could answer and keep receiving touches telling them we had
 * not heard from them. Every inbound message arrives here, which makes this the
 * only place that can know.
 *
 * Two rules carry the correctness of this file:
 *
 *   - **Idempotency.** Webhooks get re-delivered — on any non-2xx, and sometimes
 *     on a slow 2xx. Every write is therefore replayable: messages collide on the
 *     unique `providerMessageId` instead of duplicating. A provider that sends no
 *     id (Wabis workflows do not) cannot be deduped at all, which is stated here
 *     rather than papered over.
 *   - **Never lose a message.** A message whose lead cannot be resolved is still
 *     stored, on a lead-less conversation. Attribution can be fixed later; a
 *     dropped message is gone.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { computeDedupeKey } from "../crm";
import { waIdToE164 } from "./phone";
import { recordLeadActivity } from "../crm-activity";
import { notifyUnownedBroadcastReply } from "../crm-notify";
import { resolveDefaultStatus } from "../crm-leads";
import { logger } from "../logger";
import {
  getSetting,
  WA_MIRROR_AUTOCREATE_KEY,
  WA_MIRROR_ENABLED_KEY,
  WA_PROVIDER_KEY,
} from "../app-settings";
import {
  adReferralExtra,
  adReferralSummary,
  isOptOutMessage,
  type WaAdReferral,
  type WaInboundMessage,
} from "./inbound";
import { pickThreadLead } from "./thread-lead";
import { INBOUND_REPLY_STATE } from "./reply-state";
import { renderTemplatePreview } from "./cloud-provider";
import type { WaProviderKey } from "./provider";

/**
 * Source master an auto-created lead is attributed to: the WhatsApp Business
 * API channel, code `wabis`, labelled "WA API" (renamed from "Wabis" and
 * created where missing by the 20261107130000 migration).
 */
export const WA_INBOUND_SOURCE_CODE = "wabis";
export const WA_INBOUND_SOURCE_LABEL = "WA API";

/**
 * The "WA API" source row. By code first; by label second (either name), for a
 * deployment where an admin had already made the source by hand under another
 * code, so the migration skipped its own insert rather than duplicate it.
 */
export async function resolveWaInboundSourceId(): Promise<string | null> {
  const byCode = await prisma.leadPulseSource.findUnique({ where: { code: WA_INBOUND_SOURCE_CODE }, select: { id: true } });
  if (byCode) return byCode.id;
  const byLabel = await prisma.leadPulseSource.findFirst({
    where: {
      OR: [
        { label: { equals: WA_INBOUND_SOURCE_LABEL, mode: "insensitive" } },
        { label: { equals: "Wabis", mode: "insensitive" } },
      ],
    },
    select: { id: true },
  });
  return byLabel?.id ?? null;
}

/**
 * WhatsApp's free-text window. A business may only reply in plain text within 24
 * hours of the candidate's last inbound message; outside it, an approved
 * template is the only legal send. Stored as `sessionExpiresAt` so the composer
 * can gate on an indexed column instead of recomputing per row.
 */
export const WA_SESSION_WINDOW_MS = 24 * 60 * 60 * 1000;

export type WaMirrorConfig = {
  enabled: boolean;
  autoCreateLeads: boolean;
  provider: WaProviderKey;
};

export async function getWaMirrorConfig(): Promise<WaMirrorConfig> {
  const [enabled, autoCreate, provider] = await Promise.all([
    getSetting(WA_MIRROR_ENABLED_KEY).catch(() => null),
    getSetting(WA_MIRROR_AUTOCREATE_KEY).catch(() => null),
    getSetting(WA_PROVIDER_KEY).catch(() => null),
  ]);
  return {
    enabled: enabled === "1",
    // Defaults ON: an unknown number messaging us is an inbound lead, and losing
    // those is the gap the Wabis keyword flow could never close. Only an explicit
    // "0" turns it off.
    autoCreateLeads: autoCreate !== "0",
    provider: provider?.trim() === "cloud" ? "cloud" : "wabis",
  };
}

/** `lastInboundAt + 24h` — exported so the composer and the tests agree on it. */
export function sessionExpiryFrom(lastInboundAt: Date): Date {
  return new Date(lastInboundAt.getTime() + WA_SESSION_WINDOW_MS);
}

/** Whether free text is still legal on a thread at `now`. */
export function isSessionOpen(sessionExpiresAt: Date | null | undefined, now: Date = new Date()): boolean {
  return !!sessionExpiresAt && sessionExpiresAt.getTime() > now.getTime();
}

export type WaIngestOutcome =
  | { ok: true; action: "stored"; conversationId: string; leadId: string | null; leadCreated: boolean }
  | { ok: true; action: "duplicate"; conversationId: string; leadId: string | null }
  | { ok: false; reason: "no_phone" | "error" };

export type WaIngestSummary = {
  received: number;
  stored: number;
  duplicates: number;
  leadsCreated: number;
  /** Unusable and never will be — no sendable number. Retrying cannot help. */
  skipped: number;
  /**
   * Storage genuinely failed. Kept apart from `skipped` because the two want
   * opposite answers to the provider: a skip is final, a failure should be
   * redelivered. The route turns a non-zero value here into a non-2xx.
   */
  failed: number;
};

/**
 * Resolve the candidate this number belongs to.
 *
 * Matched against BOTH phone fields because a candidate may well message from
 * the alternate number they gave us — `phoneMatchKeys` exists for the same
 * reason on the import path.
 *
 * The whole set is read and ranked by pickThreadLead rather than ordered in the
 * query, because the rule is not expressible as an `orderBy`: a lead flagged
 * `duplicate` loses to a real one whatever its age. It used to be a plain
 * "oldest wins", which for an imported candidate bound the thread to the row the
 * importer had marked as a copy — leaving the inbox's context rail answering
 * "Stage: Duplicate" for a live conversation. The set is small (the leads
 * sharing one number, typically one to four) and both columns are indexed.
 *
 * The link is RE-RESOLVED on every inbound message — the upsert below rewrites
 * `leadId` — so improving this rule re-points existing threads as their
 * candidates write in, without a migration. The repair script
 * (prisma/repair-wa-thread-lead.ts) exists for the threads that are idle.
 *
 * This choice does NOT affect consent, de-duplication, or who may reply:
 * opt-out is stamped across every lead sharing the number, broadcasts claim
 * numbers rather than leads, and permission is decided across every lead on the
 * number — all independent of which lead the thread points at.
 */
async function findLeadByPhone(phoneE164: string) {
  const leads = await prisma.lead.findMany({
    where: { OR: [{ phoneE164 }, { altPhoneE164: phoneE164 }] },
    select: {
      id: true,
      assignedToId: true,
      createdAt: true,
      status: { select: { code: true } },
    },
  });

  const picked = pickThreadLead(
    leads.map((l) => ({
      id: l.id,
      assignedToId: l.assignedToId,
      statusCode: l.status?.code ?? null,
      createdAt: l.createdAt,
    })),
  );
  if (!picked) return null;

  // Back to the shape every caller here expects — the picker's extra fields are
  // only the ranking key.
  return { id: picked.id, assignedToId: picked.assignedToId };
}

/**
 * Idempotency key for an auto-created inbound lead.
 *
 * `Lead.externalKey` is unique and exists precisely for "stable per-source-row
 * key for idempotent external ingestion". Deriving it from the number makes lead
 * creation race-safe at the DATABASE, which matters because `phoneE164` is only
 * a plain index here — deliberately, since this CRM flags duplicates rather than
 * rejecting them.
 */
export function waInboundExternalKey(phoneE164: string): string {
  return `wa:${phoneE164}`;
}

/**
 * Create a lead for a number that messaged us out of the blue.
 *
 * Named from the number itself — we genuinely do not know who this is yet, and a
 * placeholder that looks like a name ("WhatsApp Lead") reads worse in a list than
 * the number a BDE can actually call. Returns null when the CRM has no statuses
 * configured, since a lead without a stage cannot exist.
 *
 * Race-safe by construction. Two messages from an unseen number can be delivered
 * as two concurrent requests, and a plain create would then have both pass the
 * "does a lead exist" check and both insert — one candidate, two leads, doubled
 * source-funnel counts, and the conversation attached to only one of them. So
 * this uses the same idiom crm-sheet-ingest.ts documents as "race-safe against
 * the unique externalKey": insert with skipDuplicates, then read back by that
 * key. The loser of the race gets the winner's lead instead of a second one.
 */
async function createInboundLead(
  phoneE164: string,
  adReferral: WaAdReferral | null,
): Promise<{ lead: { id: string; assignedToId: string | null }; created: boolean } | null> {
  const [defStatus, sourceId] = await Promise.all([resolveDefaultStatus(), resolveWaInboundSourceId()]);
  if (!defStatus) return null;

  const externalKey = waInboundExternalKey(phoneE164);
  const inserted = await prisma.lead.createMany({
    data: [
      {
        candidateName: phoneE164,
        phone: phoneE164,
        phoneE164,
        dedupeKey: computeDedupeKey(null, phoneE164),
        externalKey,
        statusId: defStatus.id,
        sourceId,
        // Which Meta ad (if any) brought them — the only time we learn it.
        ...(adReferral ? { extra: adReferralExtra(adReferral) } : {}),
      },
    ],
    skipDuplicates: true,
  });

  const lead = await prisma.lead.findUnique({
    where: { externalKey },
    select: { id: true, assignedToId: true },
  });
  if (!lead) return null;

  // Only the request that actually inserted writes the activity, so a lost race
  // does not put a second "Created from…" row on one lead's timeline.
  if (inserted.count > 0) {
    await recordLeadActivity({
      leadId: lead.id,
      type: "LEAD_CREATED",
      summary: adReferral
        ? `Created from an inbound WhatsApp message. ${adReferralSummary(adReferral)}`
        : "Created from an inbound WhatsApp message",
      metadata: { channel: "whatsapp", phoneE164, ...(adReferral ? { adReferral } : {}) },
    });
  }

  return { lead, created: inserted.count > 0 };
}

/** How far back a broadcast send can be and still be shown as a reply's context. */
const BROADCAST_CONTEXT_WINDOW_MS = 60 * 24 * 60 * 60 * 1000; // 60 days

/**
 * Drop the sent template into the thread when a broadcast recipient replies.
 *
 * A broadcast send calls Meta directly and records only the recipient row — it
 * never writes to the inbox — so a reply used to land with no outbound above it
 * and no hint which campaign it answered. On reply, find the most recent
 * broadcast that sent to this number (within the window) and inject the template
 * we sent as a back-dated outbound bubble, its label carrying the campaign name
 * ("T2 · welcome_nurse"), so the BDE sees exactly what went out and to which
 * campaign they are replying.
 *
 * ON REPLY, never on send: mirroring at send time would create a thread per
 * recipient and bury the inbox under people who never answered. Idempotent — one
 * bubble per campaign send, keyed on its send-time, so later replies don't stack
 * copies. Carries NO providerMessageId on purpose: the wamid stays owned by the
 * recipient row, so delivery-status keeps landing there (see applyDeliveryStatuses).
 * The body is reconstructed from the locally-stored template plus this recipient's
 * merge values; when the template has no local body (authored at Meta) the bubble
 * still shows the campaign+template label.
 */
async function mirrorBroadcastContext(
  conversationId: string,
  phoneE164: string,
  provider: WaProviderKey,
  /** False for an opt-out — "STOP" is not a reply anyone needs to pick up. */
  alertIfUnowned: boolean,
): Promise<void> {
  const since = new Date(Date.now() - BROADCAST_CONTEXT_WINDOW_MS);
  const recipient = await prisma.waBroadcastRecipient.findFirst({
    where: { phoneE164, status: "sent", sentAt: { gte: since } },
    orderBy: { sentAt: "desc" },
    select: {
      id: true,
      sentAt: true,
      renderedParams: true,
      broadcast: { select: { name: true, templateName: true } },
    },
  });
  if (!recipient?.sentAt || !recipient.broadcast) return;

  // `templateName` is stored "name:lang" (a WABA holds one name per language).
  const [name, lang] = recipient.broadcast.templateName.split(":");
  const tpl = await prisma.waTemplate.findFirst({
    where: { name, ...(lang ? { language: lang } : {}) },
    select: { spec: true },
  });
  const specBody =
    tpl && tpl.spec && typeof tpl.spec === "object" && !Array.isArray(tpl.spec)
      ? (tpl.spec as Record<string, unknown>).body
      : undefined;
  const body = renderTemplatePreview(
    typeof specBody === "string" ? specBody : null,
    (recipient.renderedParams ?? {}) as Record<string, string>,
  );

  // Idempotent AT THE DATABASE, not via a read-then-write: a deterministic,
  // non-wamid id keys the bubble to this one campaign send, so a second reply
  // arriving as a separate concurrent webhook collapses on the @unique
  // providerMessageId (skipDuplicates) instead of stacking a duplicate. The id
  // can never equal a Meta `wamid.…`, so a delivery-status callback never matches
  // it — delivered/read/failed keeps landing on the recipient row, not here.
  const inserted = await prisma.waMessage.createMany({
    data: [
      {
        conversationId,
        direction: "out",
        type: "template",
        // The mono label above the bubble — carries the campaign so the reply's
        // origin is unmistakable.
        templateName: `${recipient.broadcast.name} · ${name}`,
        body: body || null,
        provider,
        waStatus: "sent",
        // Back-dated to the send so it sits ABOVE the reply in the thread.
        occurredAt: recipient.sentAt,
        providerMessageId: `bcastctx:${recipient.id}`,
      },
    ],
    skipDuplicates: true,
  });

  // Tag the thread with the campaign so the inbox can filter to "broadcast
  // replies" / one campaign and label the row. Latest wins — mirrorBroadcastContext
  // already resolved the most recent send to this number.
  await prisma.waConversation
    .update({
      where: { id: conversationId },
      data: { sourceCampaign: recipient.broadcast.name, sourceCampaignAt: recipient.sentAt },
    })
    .catch(() => undefined);

  // The first reply to this send (the bubble was new) on a number nobody owns:
  // nobody else would hear about it, so the Marketing Admin does. Once per send,
  // keyed by the same idempotent insert, so a chatty reply is one notification.
  if (alertIfUnowned && inserted.count > 0) {
    await notifyUnownedBroadcastReply({ conversationId, phoneE164, campaignName: recipient.broadcast.name });
  }
}

/**
 * Store one inbound message, creating the thread (and possibly the lead) around
 * it. Safe to call twice with the same message.
 */
export async function ingestInboundMessage(
  msg: WaInboundMessage,
  config: WaMirrorConfig,
): Promise<WaIngestOutcome> {
  // `msg.from` is the provider's wa_id — already complete international. Read as
  // such, never through the CRM's domestic-default normaliser: that turns every
  // ten-digit foreign number (Singapore, Norway, Denmark, New Zealand, Iceland)
  // into a plausible Indian one, filing the sender's messages under whoever owns
  // it and addressing the reply to them. See waIdToE164.
  const phoneE164 = waIdToE164(msg.from);
  if (!phoneE164) return { ok: false, reason: "no_phone" };

  try {
    // Opt-out is applied FIRST — ahead of the replay guard below, and not gated
    // on a linked lead. It is idempotent (only rows not already opted out are
    // stamped), so applying it on a redelivery costs nothing. Applying it after
    // the guard would mean a "STOP" whose first delivery stored the message but
    // died before the opt-out could never be recovered: every redelivery would
    // short-circuit as a duplicate and the candidate would stay subscribed.
    // Consent is the one thing worth a redundant write.
    if (isOptOutMessage(msg.body)) {
      await optOutByPhone(phoneE164, msg.body ?? "", msg.occurredAt ?? new Date());
    }

    // A redelivery must be a true no-op, and "don't insert the message" is not
    // enough on its own: the upsert below also re-opens the thread and re-links
    // the lead, so a replayed message would quietly re-open a conversation
    // someone had deliberately closed. Checked first, because everything after
    // this point writes.
    if (msg.providerMessageId) {
      const seen = await prisma.waMessage.findUnique({
        where: { providerMessageId: msg.providerMessageId },
        select: { conversation: { select: { id: true, leadId: true } } },
      });
      if (seen) {
        return {
          ok: true,
          action: "duplicate",
          conversationId: seen.conversation.id,
          leadId: seen.conversation.leadId,
        };
      }
    }

    // A provider that echoes our own lead_id is more reliable than a phone
    // lookup — it survives a candidate whose number we later corrected.
    let lead = msg.leadId
      ? await prisma.lead.findUnique({ where: { id: msg.leadId }, select: { id: true, assignedToId: true } })
      : null;
    if (!lead) lead = await findLeadByPhone(phoneE164);

    let leadCreated = false;
    if (!lead && config.autoCreateLeads) {
      const result = await createInboundLead(phoneE164, msg.adReferral ?? null);
      lead = result?.lead ?? null;
      // False when we lost the create race and adopted the winner's lead — the
      // summary counts leads that came into existence, not lookups that succeeded.
      leadCreated = result?.created ?? false;
    }

    // A new number on the main API number goes straight to the configured owner
    // (see wa/new-lead-owner). Before the thread is made, so the thread is born
    // with that owner. Only the request that created the lead does it, so a lost
    // create race cannot assign twice.
    if (leadCreated && lead && !lead.assignedToId) {
      const { assignNewWaLead } = await import("./new-lead-owner");
      const ownerId = await assignNewWaLead({ leadId: lead.id, receivedOn: msg.receivedOn }).catch(() => null);
      if (ownerId) lead = { ...lead, assignedToId: ownerId };
    }

    const occurredAt = msg.occurredAt ?? new Date();
    const sessionExpiresAt = sessionExpiryFrom(occurredAt);

    // One thread per number. Upsert rather than find-then-create so two webhook
    // deliveries racing on a brand-new number cannot both create it.
    //
    // Counters and timestamps are deliberately NOT set here: they belong to the
    // update below, which runs only once the message is known to be new. Setting
    // them on create too would double-count the first message of every thread.
    const conversation = await prisma.waConversation.upsert({
      where: { phoneE164 },
      create: {
        phoneE164,
        leadId: lead?.id ?? null,
        assignedToId: lead?.assignedToId ?? null,
        status: "open",
      },
      update: {
        // Backfill the link if the lead only appeared after the thread did, and
        // re-open a thread someone had closed — a candidate writing again is the
        // clearest possible signal that it is not finished.
        ...(lead ? { leadId: lead.id } : {}),
        status: "open",
      },
      select: { id: true, leadId: true, assignedToId: true, lastMessageAt: true, lastInboundAt: true },
    });

    // Hand an ownerless thread to whoever owns the lead. Only when it has no
    // owner: a conversation can be deliberately passed to someone other than the
    // lead's consultant (the inbox allows exactly that), and re-stamping it on
    // every inbound message would silently undo that handover.
    //
    // This is the common case rather than an edge one — a stranger's first
    // message creates the thread AND the lead, and the lead is assigned minutes
    // later, so without this the thread would never reach anyone's queue.
    if (!conversation.assignedToId && lead?.assignedToId) {
      await prisma.waConversation
        .update({ where: { id: conversation.id }, data: { assignedToId: lead.assignedToId } })
        .catch(() => undefined);
    }

    const created = await prisma.waMessage.createMany({
      data: [
        {
          conversationId: conversation.id,
          direction: "in",
          type: msg.type,
          body: msg.body,
          unsupportedType: msg.unsupportedType,
          mediaId: msg.mediaId,
          mediaMime: msg.mediaMime,
          fileName: msg.fileName,
          providerMessageId: msg.providerMessageId,
          provider: config.provider,
          occurredAt,
        },
      ],
      // Backstop for the check above losing a race with a concurrent redelivery:
      // collides on the unique providerMessageId instead of throwing. A message
      // with no id cannot collide and is always stored — a possible duplicate
      // beats a lost message.
      skipDuplicates: true,
    });

    if (created.count === 0) {
      return { ok: true, action: "duplicate", conversationId: conversation.id, leadId: conversation.leadId };
    }

    // Ad attribution. A brand-new lead already carries it (createInboundLead).
    // Someone already in the CRM who taps an ad (remarketing, lookalike) keeps
    // their original source; the ad goes on their timeline as evidence instead.
    // Logged either way, so we can see whether the relay forwards referrals.
    if (msg.adReferral) {
      logger.info("wa_inbound_ad_referral", {
        sourceType: msg.adReferral.sourceType,
        sourceId: msg.adReferral.sourceId,
        leadCreated,
        hasLead: !!lead,
      });
      if (lead && !leadCreated) {
        await recordLeadActivity({
          leadId: lead.id,
          type: "AD_REFERRAL",
          summary: adReferralSummary(msg.adReferral),
          metadata: { channel: "whatsapp", adReferral: msg.adReferral },
        });
      }
    }

    // Counted so we can see which kinds candidates actually send that Meta will
    // not carry — the decision on whether any deserve more than a placeholder.
    if (msg.type === "unsupported") {
      logger.info("wa_inbound_unsupported", {
        unsupportedType: msg.unsupportedType,
        providerMessageId: msg.providerMessageId,
      });
    }

    // Counters are updated only for a message we actually stored, so a redelivery
    // cannot inflate the unread badge or drag the session window forward.
    const timestamps = advanceTimestamps(conversation, occurredAt, sessionExpiresAt);
    await prisma.waConversation.update({
      where: { id: conversation.id },
      data: {
        unreadCount: { increment: 1 },
        ...timestamps,
        // Only a message that is genuinely the NEWEST on the thread means nobody
        // has answered. A replayed or backlogged message that lands behind an
        // outbound reply must not resurrect the needs-reply flag — and the
        // timestamp patch already encodes "was this the newest": it is empty
        // when the message did not move the thread's clock forward.
        ...(timestamps.lastInboundAt ? INBOUND_REPLY_STATE : {}),
      },
    });

    // An inbound message is real activity: it must bump the lead out of the
    // stale-lead bucket. Deliberately no LeadActivity row per message — the
    // timeline is a summary of what was DONE, and a chatty thread would bury it.
    //
    // Forward-only, for the same reason the conversation's clock is: this field
    // backs the leads list's "Recent activity" sort, every other writer stamps
    // `new Date()`, and so it has always been monotonic. A replayed or backlogged
    // message carrying an old `occurredAt` must not drag a lead backwards past
    // newer, genuine work.
    if (conversation.leadId) {
      await prisma.lead
        .updateMany({
          where: { id: conversation.leadId, lastActivityAt: { lt: occurredAt } },
          data: { lastActivityAt: occurredAt },
        })
        .catch(() => undefined);
    }

    // She just wrote to us from this number, so it IS on WhatsApp — whatever a
    // past failed send concluded. Clear the dead-number flag on every lead whose
    // primary phone this is, or reminders, agreement links and campaigns stay
    // switched off for a candidate who is plainly reachable. Primary phone only:
    // a lead she wrote to from her alternate number may still have a dead
    // primary, and that is the number its sends go to.
    await prisma.lead
      .updateMany({
        where: { phoneE164, whatsappUndeliverableAt: { not: null } },
        data: { whatsappUndeliverableAt: null, whatsappUndeliverableReason: null },
      })
      .catch(() => undefined);

    // A reply ends a re-marketing campaign.
    //
    // Under Wabis this only ever happened because a keyword flow over there
    // called our inbound endpoint — so the moment Wabis is disconnected, nothing
    // would notice a candidate answering, and the drip would keep messaging
    // somebody who had already said yes. Every inbound message arrives here, so
    // here is where it belongs.
    //
    // Reached only on `stored`, never on a duplicate: a webhook redelivery must
    // not re-open and re-close a campaign. Best-effort, like every other write in
    // this function — a nurturing decision must never cost us the message.
    // Never for an opt-out. That same message was stamped as one thirty lines
    // above, and passing it on here would advance the lead to Follow-Up and
    // notify a consultant that they "replied and are back in Follow-Up" — so
    // somebody rings the person who just asked to be left alone. The opt-out
    // already stops the campaign; this call has nothing left to add.
    //
    // A tap on the Lead Handling Check is answered there and goes no further:
    // "Yes, I'm satisfied" is about the consultant, not a re-marketing "yes".
    // Best-effort like the rest — a check-in problem must never cost the message.
    const { handleLeadCheckinReply } = await import("../crm-lead-check-data");
    const checkinAnswered = await handleLeadCheckinReply({ conversationId: conversation.id, msg }).catch((e) => {
      logger.error("lead_check_reply_failed", {
        conversationId: conversation.id,
        message: e instanceof Error ? e.message : String(e),
      });
      return false;
    });
    if (!checkinAnswered && conversation.leadId && !isOptOutMessage(msg.body)) {
      const { handleRemarketingReply } = await import("../crm-remarketing");
      await handleRemarketingReply({
        leadId: conversation.leadId,
        phone: phoneE164,
        text: msg.body,
      }).catch(() => undefined);
    }

    // Show WHAT campaign this is a reply to, in the thread. A broadcast send never
    // touches the inbox, so without this the reply arrives with no outbound above
    // it and no campaign attribution. Best-effort, like the hook above — a missing
    // context bubble must never cost us the message. Only on `stored`, so a
    // redelivery cannot stack a second copy.
    await mirrorBroadcastContext(conversation.id, phoneE164, config.provider, !isOptOutMessage(msg.body)).catch(
      () => undefined,
    );

    // Details auto-ask (src/lib/crm-wa-chase.ts). The message that just created
    // a lead opens the chase — read what it says, ask for the rest; any later
    // message on a chased thread is a reply that ends it and fills the lead.
    // Not a tap on the Lead Handling Check: that answers the check-in, and is
    // neither details nor a reply to the ask.
    // Last, and best-effort like every hook above: it may send a WhatsApp, and
    // nothing it does may cost us the message already stored.
    if (conversation.leadId && !checkinAnswered) {
      const leadId = conversation.leadId;
      const chase = await import("../crm-wa-chase-data");
      const run: Promise<unknown> =
        leadCreated && lead?.id === leadId
          ? chase.startDetailsChase({ leadId, conversationId: conversation.id, phoneE164, msg })
          : chase.handleDetailsChaseReply({ conversationId: conversation.id, leadId, msg });
      await run.catch((e) => {
        logger.error("wa_details_chase_hook_failed", {
          conversationId: conversation.id,
          message: e instanceof Error ? e.message : String(e),
        });
      });
    }

    return {
      ok: true,
      action: "stored",
      conversationId: conversation.id,
      leadId: conversation.leadId,
      leadCreated,
    };
  } catch (e) {
    // Structured, not console.error — this is the one outcome where a message we
    // accepted did NOT get stored, so it has to be findable in the logs. The
    // caller turns this into a non-2xx so the provider redelivers; answering 200
    // here would quietly drop the message, which is the one thing this module
    // promises never to do.
    logger.error("wa_mirror_ingest_failed", {
      phoneE164,
      providerMessageId: msg.providerMessageId,
      message: e instanceof Error ? e.message : String(e),
    });
    return { ok: false, reason: "error" };
  }
}

/**
 * Only ever move `lastMessageAt` / `lastInboundAt` / `sessionExpiresAt` forward.
 *
 * Webhook redelivery and outage catch-up both replay old messages out of order.
 * Letting one rewind the session window would silently re-open a 24-hour reply
 * window that has actually closed, and the composer would then offer free text
 * that Meta rejects — so the guard is here rather than at the UI.
 *
 * Pure, so the ordering rule is directly testable.
 */
export function advanceTimestamps(
  current: { lastMessageAt: Date | null; lastInboundAt: Date | null },
  occurredAt: Date,
  sessionExpiresAt: Date,
): Prisma.WaConversationUpdateInput {
  const patch: Prisma.WaConversationUpdateInput = {};
  if (!current.lastMessageAt || current.lastMessageAt < occurredAt) patch.lastMessageAt = occurredAt;
  if (!current.lastInboundAt || current.lastInboundAt < occurredAt) {
    patch.lastInboundAt = occurredAt;
    patch.sessionExpiresAt = sessionExpiresAt;
  }
  return patch;
}

/** Store a batch, one at a time so a single bad message cannot lose the rest. */
export async function ingestInboundMessages(
  messages: readonly WaInboundMessage[],
  config: WaMirrorConfig,
): Promise<WaIngestSummary> {
  const summary: WaIngestSummary = {
    received: messages.length,
    stored: 0,
    duplicates: 0,
    leadsCreated: 0,
    skipped: 0,
    failed: 0,
  };

  for (const msg of messages) {
    const outcome = await ingestInboundMessage(msg, config);
    if (!outcome.ok) {
      if (outcome.reason === "error") summary.failed++;
      else summary.skipped++;
    } else if (outcome.action === "duplicate") summary.duplicates++;
    else {
      summary.stored++;
      if (outcome.leadCreated) summary.leadsCreated++;
    }
  }

  return summary;
}

/**
 * Record that a candidate asked to stop receiving marketing.
 *
 * Scoped to the NUMBER, not to one lead. A person is a phone here, but this CRM
 * holds several Lead rows per phone by design — re-enrollment copies phoneE164
 * onto a brand-new lead for each additional service, and duplicates are flagged
 * rather than rejected. Stamping only the conversation's lead would silence the
 * row the thread happens to point at (the OLDEST, per findLeadByPhone) while
 * leaving the newer one — the one most likely to sit in an active marketing
 * segment — fully subscribed. The candidate then gets a campaign they opted out
 * of, which is a consent breach, not a reporting glitch.
 *
 * Matched against both phone fields, since a candidate may write from the
 * alternate number they gave us.
 *
 * Only stamps rows not already opted out, so a repeated "STOP" neither rewrites
 * the date nor piles duplicate rows onto the timeline.
 */
async function optOutByPhone(phoneE164: string, text: string, occurredAt: Date): Promise<void> {
  try {
    const affected = await prisma.lead.findMany({
      where: {
        OR: [{ phoneE164 }, { altPhoneE164: phoneE164 }],
        whatsappOptedOutAt: null,
      },
      select: { id: true },
    });
    if (affected.length === 0) return;

    await prisma.lead.updateMany({
      where: { id: { in: affected.map((l) => l.id) } },
      data: { whatsappOptedOutAt: occurredAt },
    });

    for (const lead of affected) {
      await recordLeadActivity({
        leadId: lead.id,
        type: "FIELD_UPDATED",
        summary: "Opted out of WhatsApp marketing",
        metadata: { channel: "whatsapp", field: "whatsappOptedOutAt", phoneE164, text: text.slice(0, 200) },
      });
    }
  } catch (e) {
    logger.error("wa_mirror_optout_failed", {
      phoneE164,
      message: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * Point a lead's WhatsApp thread at whoever now owns the lead.
 *
 * Called when a lead is assigned or reassigned. A conversation is keyed by
 * number, so it is found by the lead's link OR by either of the lead's numbers —
 * a thread that arrived before the lead was linked would otherwise be missed
 * precisely when this matters most.
 *
 * Best-effort by design: the mirror may be switched off, or there may be no
 * thread for this number, and neither is a reason to fail an assignment.
 */
export async function syncConversationAssignee(leadId: string, assigneeUserId: string | null): Promise<void> {
  try {
    const lead = await prisma.lead.findUnique({
      where: { id: leadId },
      select: { phoneE164: true, altPhoneE164: true },
    });

    const numbers = [lead?.phoneE164, lead?.altPhoneE164].filter((p): p is string => !!p);
    await prisma.waConversation.updateMany({
      where: { OR: [{ leadId }, ...(numbers.length ? [{ phoneE164: { in: numbers } }] : [])] },
      data: { assignedToId: assigneeUserId },
    });
  } catch (e) {
    logger.warn("wa_sync_conversation_assignee_failed", {
      leadId,
      message: e instanceof Error ? e.message : String(e),
    });
  }
}

/** Clear the unread badge when a CRM user opens the thread. */
export async function markConversationRead(conversationId: string): Promise<void> {
  await prisma.waConversation
    .update({ where: { id: conversationId }, data: { unreadCount: 0 } })
    .catch(() => undefined);
}

export type FindOrCreateConversationResult =
  | { ok: true; conversationId: string }
  /** `phoneE164` is already a thread on a DIFFERENT lead — refuse rather than steal it. */
  | { ok: false; reason: "linked_elsewhere"; otherLeadId: string };

/**
 * The conversation a consultant is about to send the FIRST outbound message
 * on. Every other write path in this file only ever touches a row an inbound
 * message already created; this is the one place the CRM originates a thread.
 *
 * Found the same way the read path finds one — by lead link, then by number
 * for an unlinked row — so a thread a stranger's earlier message already
 * created is claimed here rather than duplicated (`phoneE164` is unique,
 * so a blind create would just throw).
 */
export async function findOrCreateConversationForLead(lead: {
  id: string;
  phoneE164: string;
  assignedToId: string | null;
}): Promise<FindOrCreateConversationResult> {
  const existing = await prisma.waConversation.findFirst({
    where: { OR: [{ leadId: lead.id }, { phoneE164: lead.phoneE164, leadId: null }] },
    select: { id: true, leadId: true },
  });
  if (existing) {
    if (existing.leadId && existing.leadId !== lead.id) {
      return { ok: false, reason: "linked_elsewhere", otherLeadId: existing.leadId };
    }
    if (!existing.leadId) {
      await prisma.waConversation.update({
        where: { id: existing.id },
        data: { leadId: lead.id, assignedToId: lead.assignedToId },
      });
    }
    return { ok: true, conversationId: existing.id };
  }

  // A number that already belongs to a thread on another lead (re-enrollment,
  // most likely) fails the unique constraint here rather than earlier, since
  // the `existing` lookup above only checks rows linked to THIS lead or
  // unlinked ones — this is the same "linked elsewhere" case, just caught late.
  try {
    const created = await prisma.waConversation.create({
      data: { phoneE164: lead.phoneE164, leadId: lead.id, assignedToId: lead.assignedToId, status: "open" },
      select: { id: true },
    });
    return { ok: true, conversationId: created.id };
  } catch {
    const other = await prisma.waConversation.findUnique({
      where: { phoneE164: lead.phoneE164 },
      select: { leadId: true },
    });
    return { ok: false, reason: "linked_elsewhere", otherLeadId: other?.leadId ?? lead.id };
  }
}
