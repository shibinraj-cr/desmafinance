-- Queue for Meta's Conversions API, and a per-lead "do not share" flag.
ALTER TABLE "Lead" ADD COLUMN "metaShareOptOut" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "MetaCapiEvent" (
    "id" TEXT NOT NULL,
    "metaLeadId" TEXT NOT NULL,
    "milestone" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "error" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MetaCapiEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "MetaCapiEvent_status_occurredAt_idx" ON "MetaCapiEvent"("status", "occurredAt");
CREATE INDEX "MetaCapiEvent_metaLeadId_idx" ON "MetaCapiEvent"("metaLeadId");

ALTER TABLE "MetaCapiEvent" ADD CONSTRAINT "MetaCapiEvent_metaLeadId_fkey" FOREIGN KEY ("metaLeadId") REFERENCES "MetaLeadLink"("metaLeadId") ON DELETE CASCADE ON UPDATE CASCADE;
