-- When the WhatsApp auto-ask has her name, qualification and experience.
-- Drives the inbox's "Need to Assign to L2" list. Nullable, no default: a
-- metadata-only change, existing rows read as "not yet".
ALTER TABLE "WaDetailsChase" ADD COLUMN "basicsAt" TIMESTAMP(3);
