-- Lead Handling Check: a per-consultant decision (src/lib/crm-lead-check-consultants.ts).
--
-- Additive only. Every new roster row starts 'pending': an L2 consultant's
-- candidates are messaged only once the Marketing Admin has said yes.
ALTER TABLE "LeadPulseRole" ADD COLUMN "leadCheck" TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE "LeadPulseRole" ADD COLUMN "leadCheckDecidedAt" TIMESTAMP(3);

-- The check was switched on for the whole team before this decision existed, so
-- the L2 consultants active at that point stay on. Inactive ones are asked about
-- if they come back.
UPDATE "LeadPulseRole" r SET "leadCheck" = 'on'
FROM "User" u
WHERE u."id" = r."userId" AND r."role" = 'l2' AND r."active" AND u."isActive";
