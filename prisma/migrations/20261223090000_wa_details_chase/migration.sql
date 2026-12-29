-- WhatsApp details auto-ask (src/lib/crm-wa-chase.ts).
--
-- Additive only. The two Lead columns are nullable with no default, so
-- Postgres records them in the catalogue without rewriting the table.

-- AlterTable
ALTER TABLE "Lead" ADD COLUMN "experienceYears" DECIMAL(4,1);
ALTER TABLE "Lead" ADD COLUMN "experienceText" TEXT;

-- CreateTable
CREATE TABLE "WaDetailsChase" (
    "id" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "phoneE164" TEXT NOT NULL,
    "startStatusId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "stopReason" TEXT,
    "detail" TEXT,
    "sentCount" INTEGER NOT NULL DEFAULT 0,
    "lastSentAt" TIMESTAMP(3),
    "nextActionAt" TIMESTAMP(3),
    "repliedAt" TIMESTAMP(3),
    "filledFields" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "missingAskedAt" TIMESTAMP(3),
    "thankedAt" TIMESTAMP(3),
    "movedAt" TIMESTAMP(3),
    "movedToStatusId" TEXT,
    "provenance" JSONB,
    "suggestions" JSONB,
    "answerDueAt" TIMESTAMP(3),
    "heldAt" TIMESTAMP(3),
    "detailsNotifiedAt" TIMESTAMP(3),
    "callRequestedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaDetailsChase_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WaDetailsChase_leadId_key" ON "WaDetailsChase"("leadId");

-- CreateIndex
CREATE INDEX "WaDetailsChase_status_nextActionAt_idx" ON "WaDetailsChase"("status", "nextActionAt");

-- CreateIndex
CREATE INDEX "WaDetailsChase_status_answerDueAt_idx" ON "WaDetailsChase"("status", "answerDueAt");

-- AddForeignKey
ALTER TABLE "WaDetailsChase" ADD CONSTRAINT "WaDetailsChase_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;
