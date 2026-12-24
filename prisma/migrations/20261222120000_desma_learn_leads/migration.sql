-- DESMA LEARN → CRM hand-off (src/lib/desma-learn/, DESMA_LEARN.md). Purely
-- additive: one nullable column on "Lead", three new tables and one source row.
-- Nothing existing is altered or rewritten, so the live deployment keeps
-- serving while this applies, and the endpoint stays off (404) until
-- DESMA_LEARN_CRM_SECRET is set.
--
-- "Lead"."emailOptedOutAt" is the email twin of "whatsappOptedOutAt": an address
-- that must not be emailed. Adding a nullable column with no default is a
-- metadata-only change in Postgres (no table rewrite).

-- AlterTable
ALTER TABLE "Lead" ADD COLUMN     "emailOptedOutAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "DesmaLearnLearner" (
    "id" TEXT NOT NULL,
    "leadId" TEXT,
    "lastSequence" INTEGER NOT NULL DEFAULT 0,
    "channels" TEXT[],
    "stoppedChannels" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "heldChannels" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "deniedChannels" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "stoppedHereAt" JSONB,
    "name" TEXT,
    "phoneE164" TEXT,
    "email" TEXT,
    "emailKey" TEXT,
    "sharedPhoneE164" TEXT,
    "sharedEmailKey" TEXT,
    "purposes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "ageBasis" TEXT,
    "parentVerifier" TEXT,
    "parentVerifiedAt" TIMESTAMP(3),
    "noticeVersion" TEXT,
    "noticeLanguage" TEXT,
    "consentedAt" TIMESTAMP(3),
    "withdrawnAt" TIMESTAMP(3),
    "consent" JSONB,
    "coverage" JSONB,
    "track" TEXT,
    "destination" TEXT,
    "yearOfStudy" TEXT,
    "requestedFrom" JSONB,
    "refusedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DesmaLearnLearner_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DesmaLearnEvent" (
    "idempotencyKey" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "learnerId" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "outcome" TEXT NOT NULL,
    "reportedChannels" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DesmaLearnEvent_pkey" PRIMARY KEY ("idempotencyKey")
);

-- CreateTable
CREATE TABLE "DesmaLearnWithdrawal" (
    "id" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "learnerId" TEXT NOT NULL,
    "leadId" TEXT,
    "channels" TEXT[],
    "reason" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL,
    "requestedById" TEXT,
    "body" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastAttemptAt" TIMESTAMP(3),
    "lastError" TEXT,
    "sentAt" TIMESTAMP(3),
    "result" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DesmaLearnWithdrawal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DesmaLearnLearner_leadId_key" ON "DesmaLearnLearner"("leadId");

-- CreateIndex
CREATE INDEX "DesmaLearnLearner_phoneE164_idx" ON "DesmaLearnLearner"("phoneE164");

-- CreateIndex
CREATE INDEX "DesmaLearnLearner_emailKey_idx" ON "DesmaLearnLearner"("emailKey");

-- CreateIndex
CREATE INDEX "DesmaLearnEvent_learnerId_sequence_idx" ON "DesmaLearnEvent"("learnerId", "sequence");

-- CreateIndex
CREATE INDEX "DesmaLearnEvent_receivedAt_idx" ON "DesmaLearnEvent"("receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "DesmaLearnWithdrawal_idempotencyKey_key" ON "DesmaLearnWithdrawal"("idempotencyKey");

-- CreateIndex
CREATE INDEX "DesmaLearnWithdrawal_status_nextAttemptAt_idx" ON "DesmaLearnWithdrawal"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "DesmaLearnWithdrawal_learnerId_idx" ON "DesmaLearnWithdrawal"("learnerId");

-- CreateIndex
CREATE INDEX "DesmaLearnWithdrawal_leadId_idx" ON "DesmaLearnWithdrawal"("leadId");

-- AddForeignKey
ALTER TABLE "DesmaLearnLearner" ADD CONSTRAINT "DesmaLearnLearner_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DesmaLearnWithdrawal" ADD CONSTRAINT "DesmaLearnWithdrawal_learnerId_fkey" FOREIGN KEY ("learnerId") REFERENCES "DesmaLearnLearner"("id") ON DELETE CASCADE ON UPDATE CASCADE;



-- The "DESMA LEARN" lead source. Guarded on code AND label: if an admin already
-- made a "DESMA LEARN" source in Master Data, that row is used instead of a
-- second one (see resolveDesmaLearnSourceId).
INSERT INTO "LeadPulseSource" ("id", "code", "label", "displayOrder", "active", "createdAt", "updatedAt")
SELECT 'lpsrc_desma_learn_seed', 'desma_learn', 'DESMA LEARN', 12, true, NOW(), NOW()
WHERE NOT EXISTS (
  SELECT 1 FROM "LeadPulseSource" WHERE "code" = 'desma_learn' OR lower("label") = 'desma learn'
);
