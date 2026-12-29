-- A yes or no per L2 consultant for the two automated WhatsApp messages that name
-- them: the intro on assignment and the Lead Handling Check a day later
-- (src/lib/crm-consultant-automations.ts).
--
-- Additive only. Every new roster row starts undecided, which sends nothing
-- until the Marketing Admin has said yes.
ALTER TABLE "LeadPulseRole" ADD COLUMN "assignIntroPending" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "LeadPulseRole" ADD COLUMN "leadCheck" TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE "LeadPulseRole" ADD COLUMN "leadCheckDecidedAt" TIMESTAMP(3);

-- L2 consultants active now carry on as they are: the check was switched on for
-- the whole team, and each one's intro switch keeps its current setting.
-- Inactive ones are asked about if they come back.
UPDATE "LeadPulseRole" r SET "leadCheck" = 'on', "assignIntroPending" = false
FROM "User" u
WHERE u."id" = r."userId" AND r."role" = 'l2' AND r."active" AND u."isActive";
