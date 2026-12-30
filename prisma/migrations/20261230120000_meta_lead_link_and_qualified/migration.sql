-- Meta lead ids and the Qualified record. Two new tables; no existing row or
-- column changes. Internal only: nothing here is sent to Meta.
CREATE TABLE "MetaLeadLink" (
    "metaLeadId" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "submittedAt" TIMESTAMP(3),
    "campaign" TEXT,
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MetaLeadLink_pkey" PRIMARY KEY ("metaLeadId")
);

CREATE TABLE "CrmQualifiedLead" (
    "leadId" TEXT NOT NULL,
    "counselledAt" TIMESTAMP(3) NOT NULL,
    "qualifiedAt" TIMESTAMP(3) NOT NULL,
    "markedById" TEXT,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CrmQualifiedLead_pkey" PRIMARY KEY ("leadId")
);

CREATE INDEX "MetaLeadLink_leadId_idx" ON "MetaLeadLink"("leadId");
CREATE INDEX "MetaLeadLink_capturedAt_idx" ON "MetaLeadLink"("capturedAt");
CREATE INDEX "CrmQualifiedLead_qualifiedAt_idx" ON "CrmQualifiedLead"("qualifiedAt");

ALTER TABLE "MetaLeadLink" ADD CONSTRAINT "MetaLeadLink_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CrmQualifiedLead" ADD CONSTRAINT "CrmQualifiedLead_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;
