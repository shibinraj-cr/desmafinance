-- Instagram and Messenger chats in the CRM inbox (/crm/inbox), beside WhatsApp.
-- Additive: every new column is nullable or has a default, so the previous
-- deployment keeps working while this one builds.

-- AlterTable
ALTER TABLE "IgContact" ADD COLUMN     "assignedToId" TEXT,
ADD COLUMN     "autoReplied" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "awaitingReply" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "lastMessageAt" TIMESTAMP(3),
ADD COLUMN     "status" TEXT NOT NULL DEFAULT 'open',
ADD COLUMN     "unreadCount" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "IgMessage" ADD COLUMN     "attachments" JSONB,
ADD COLUMN     "sentById" TEXT;

-- CreateIndex
CREATE INDEX "IgContact_assignedToId_idx" ON "IgContact"("assignedToId");

-- CreateIndex
CREATE INDEX "IgContact_status_lastMessageAt_idx" ON "IgContact"("status", "lastMessageAt");

-- CreateIndex
CREATE INDEX "IgContact_awaitingReply_lastMessageAt_idx" ON "IgContact"("awaitingReply", "lastMessageAt");

-- AddForeignKey
ALTER TABLE "IgContact" ADD CONSTRAINT "IgContact_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IgMessage" ADD CONSTRAINT "IgMessage_sentById_fkey" FOREIGN KEY ("sentById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Business Suite's own auto-reply and away message were stored as a person's
-- reply. Told apart by speed, as in isInstantReply (src/lib/ig/ingest.ts), so a
-- chat only a bot answered backfills as "Bot replied".
UPDATE "IgMessage" m
SET "sender" = 'auto'
WHERE m."direction" = 'out' AND m."sender" = 'team'
  AND EXISTS (
    SELECT 1 FROM "IgMessage" i
    WHERE i."contactId" = m."contactId" AND i."direction" = 'in'
      AND i."occurredAt" BETWEEN m."occurredAt" - interval '10 seconds' AND m."occurredAt"
  );

-- Backfill the inbox state of the chats already stored, by the same rule as
-- refreshDmThreadState (src/lib/ig/thread-state.ts). Unread stays 0: these were
-- handled in Business Suite, and "unread" would be a guess.
UPDATE "IgContact" c
SET "lastMessageAt" = s.last_at,
    "awaitingReply" = COALESCE(s.last_in >= COALESCE(s.last_out, '-infinity'::timestamp), false),
    "autoReplied"   = COALESCE(s.last_in < s.last_out AND s.last_in >= COALESCE(s.last_team, '-infinity'::timestamp), false)
FROM (
  SELECT "contactId",
         max("occurredAt") AS last_at,
         max("occurredAt") FILTER (WHERE "direction" = 'in') AS last_in,
         max("occurredAt") FILTER (WHERE "direction" = 'out') AS last_out,
         max("occurredAt") FILTER (WHERE "direction" = 'out' AND "sender" = 'team') AS last_team
  FROM "IgMessage"
  WHERE "direction" = 'in' OR "sendStatus" IS NULL OR "sendStatus" = 'sent'
  GROUP BY "contactId"
) s
WHERE s."contactId" = c."id";
