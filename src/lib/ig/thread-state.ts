/**
 * The inbox state of one Instagram / Messenger chat: when it last moved, and
 * whose turn it is.
 *
 * Recomputed from the stored messages rather than nudged on each event. A chat
 * is written to from three directions — the webhook (which Meta redelivers and
 * reorders), auto-ask, and a person replying from the inbox or from Business
 * Suite — and one rule read off the messages cannot drift out of step with
 * them the way increments scattered across three paths would.
 *
 *   awaitingReply  the candidate wrote last
 *   autoReplied    something went after their last message, but only auto-ask
 *                  (the same "Bot replied" meaning as src/lib/wa/reply-state.ts)
 *
 * A send that failed, or that Meta never confirmed, answered nobody and is not
 * counted. Migration 20261229120000 backfills existing chats by the same rule.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";

/** Meta accepts an ordinary reply for 24 hours after the candidate's last message. */
export const DM_REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

export function dmWindowExpiresAt(lastInboundAt: Date | null): Date | null {
  return lastInboundAt ? new Date(lastInboundAt.getTime() + DM_REPLY_WINDOW_MS) : null;
}

export function isDmWindowOpen(lastInboundAt: Date | null, now: Date = new Date()): boolean {
  const expires = dmWindowExpiresAt(lastInboundAt);
  return !!expires && expires.getTime() > now.getTime();
}

async function refreshWhere(where: Prisma.Sql): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "IgContact" c
    SET "lastMessageAt" = s.last_at,
        "lastInboundAt" = s.last_in,
        "awaitingReply" = COALESCE(s.last_in >= COALESCE(s.last_out, '-infinity'::timestamp), false),
        "autoReplied"   = COALESCE(s.last_in < s.last_out AND s.last_in >= COALESCE(s.last_team, '-infinity'::timestamp), false)
    FROM (
      SELECT m."contactId",
             max(m."occurredAt") AS last_at,
             max(m."occurredAt") FILTER (WHERE m."direction" = 'in') AS last_in,
             max(m."occurredAt") FILTER (WHERE m."direction" = 'out') AS last_out,
             max(m."occurredAt") FILTER (WHERE m."direction" = 'out' AND m."sender" = 'team') AS last_team
      FROM "IgMessage" m
      JOIN "IgContact" c ON c."id" = m."contactId"
      WHERE (m."direction" = 'in' OR m."sendStatus" IS NULL OR m."sendStatus" = 'sent')
        AND ${where}
      GROUP BY m."contactId"
    ) s
    WHERE s."contactId" = c."id"`;
}

export async function refreshDmThreadState(contactId: string): Promise<void> {
  await refreshWhere(Prisma.sql`c."id" = ${contactId}`);
}

/**
 * Catch up chats whose state was never computed: a message stored by the
 * previous deployment between the migration's backfill and this code going
 * live, or one whose refresh failed. Matches nothing in normal running.
 */
export async function refreshStaleDmThreads(): Promise<void> {
  await refreshWhere(Prisma.sql`(c."lastMessageAt" IS NULL OR EXISTS (
    SELECT 1 FROM "IgMessage" n
    WHERE n."contactId" = c."id" AND n."occurredAt" > c."lastMessageAt"
      AND (n."direction" = 'in' OR n."sendStatus" IS NULL OR n."sendStatus" = 'sent')))`);
}
