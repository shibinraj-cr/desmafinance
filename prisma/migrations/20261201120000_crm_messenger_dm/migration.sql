-- Facebook Messenger DMs → CRM leads, on the same tables as Instagram DMs
-- (src/lib/ig/ingest.ts). Every existing contact is an Instagram one, so the
-- new column defaults to that and no row changes meaning.
--
-- A Page-scoped id (Messenger) and an Instagram-scoped id are unrelated
-- numbers, so a contact is now unique per (channel, id) rather than per id.
-- The swap is one transaction: there is no moment with neither index.

-- AlterTable
ALTER TABLE "IgContact" ADD COLUMN "channel" TEXT NOT NULL DEFAULT 'instagram';

-- DropIndex
DROP INDEX "IgContact_igsid_key";

-- CreateIndex
CREATE UNIQUE INDEX "IgContact_channel_igsid_key" ON "IgContact"("channel", "igsid");

-- The "Messenger" source Messenger-created leads are stamped with, beside
-- "Insta". Guarded on code AND label, as the Insta seed was: an admin-made
-- "Messenger" source is used instead of a second one — see resolveDmSourceId.
INSERT INTO "LeadPulseSource" ("id", "code", "label", "displayOrder", "active", "createdAt", "updatedAt")
SELECT 'lpsrc_messenger_dm_seed', 'messenger', 'Messenger', 12, true, NOW(), NOW()
WHERE NOT EXISTS (
  SELECT 1 FROM "LeadPulseSource" WHERE "code" = 'messenger' OR lower("label") = 'messenger'
);
