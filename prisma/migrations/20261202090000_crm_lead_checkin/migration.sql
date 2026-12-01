-- CreateTable
CREATE TABLE "CrmLeadCheckin" (
    "id" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'sending',
    "detail" TEXT,
    "sentAt" TIMESTAMP(3),
    "conversationId" TEXT,
    "providerMessageId" TEXT,
    "answer" TEXT,
    "answerText" TEXT,
    "answeredAt" TIMESTAMP(3),
    "crmContactedAtAnswer" BOOLEAN,
    "handledAt" TIMESTAMP(3),
    "handledById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CrmLeadCheckin_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CrmLeadCheckin_assignmentId_key" ON "CrmLeadCheckin"("assignmentId");

-- CreateIndex
CREATE UNIQUE INDEX "CrmLeadCheckin_providerMessageId_key" ON "CrmLeadCheckin"("providerMessageId");

-- CreateIndex
CREATE INDEX "CrmLeadCheckin_userId_sentAt_idx" ON "CrmLeadCheckin"("userId", "sentAt");

-- CreateIndex
CREATE INDEX "CrmLeadCheckin_status_sentAt_idx" ON "CrmLeadCheckin"("status", "sentAt");

-- CreateIndex
CREATE INDEX "CrmLeadCheckin_answer_handledAt_idx" ON "CrmLeadCheckin"("answer", "handledAt");

-- CreateIndex
CREATE INDEX "CrmLeadCheckin_leadId_idx" ON "CrmLeadCheckin"("leadId");

-- AddForeignKey
ALTER TABLE "CrmLeadCheckin" ADD CONSTRAINT "CrmLeadCheckin_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "CrmLeadAssignment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmLeadCheckin" ADD CONSTRAINT "CrmLeadCheckin_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmLeadCheckin" ADD CONSTRAINT "CrmLeadCheckin_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

