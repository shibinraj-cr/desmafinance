-- Lead-form entries read straight from Meta, compared with what the sheet brings in.
CREATE TABLE "MetaFormEntry" (
    "metaLeadId" TEXT NOT NULL,
    "formId" TEXT NOT NULL,
    "formName" TEXT,
    "campaign" TEXT,
    "submittedAt" TIMESTAMP(3) NOT NULL,
    "answers" JSONB,
    "isTest" BOOLEAN NOT NULL DEFAULT false,
    "arrivedAt" TIMESTAMP(3),
    "viaDirect" BOOLEAN NOT NULL DEFAULT false,
    "tab" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MetaFormEntry_pkey" PRIMARY KEY ("metaLeadId")
);

CREATE INDEX "MetaFormEntry_arrivedAt_submittedAt_idx" ON "MetaFormEntry"("arrivedAt", "submittedAt");
CREATE INDEX "MetaFormEntry_submittedAt_idx" ON "MetaFormEntry"("submittedAt");
