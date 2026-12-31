-- CreateTable
CREATE TABLE "CallRecorder" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "enabledAt" TIMESTAMP(3),
    "enabledById" TEXT,
    "acceptedAt" TIMESTAMP(3),
    "callLogOk" BOOLEAN,
    "audioOk" BOOLEAN,
    "lastSyncAt" TIMESTAMP(3),

    CONSTRAINT "CallRecorder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PhoneCall" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "phone" TEXT,
    "phoneE164" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "durationSec" INTEGER NOT NULL DEFAULT 0,
    "leadId" TEXT,
    "status" TEXT NOT NULL,
    "blobPathname" TEXT,
    "contentType" TEXT,
    "sizeBytes" INTEGER,
    "uploadedAt" TIMESTAMP(3),
    "deleteRequestedAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),
    "deletedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PhoneCall_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CallRecordingAccess" (
    "id" TEXT NOT NULL,
    "callId" TEXT NOT NULL,
    "userId" TEXT,
    "action" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CallRecordingAccess_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CallRecorder_userId_key" ON "CallRecorder"("userId");

-- CreateIndex
CREATE INDEX "PhoneCall_leadId_startedAt_idx" ON "PhoneCall"("leadId", "startedAt");

-- CreateIndex
CREATE INDEX "PhoneCall_phoneE164_idx" ON "PhoneCall"("phoneE164");

-- CreateIndex
CREATE INDEX "PhoneCall_status_startedAt_idx" ON "PhoneCall"("status", "startedAt");

-- CreateIndex
CREATE INDEX "PhoneCall_startedAt_idx" ON "PhoneCall"("startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "PhoneCall_userId_startedAt_key" ON "PhoneCall"("userId", "startedAt");

-- CreateIndex
CREATE INDEX "CallRecordingAccess_callId_at_idx" ON "CallRecordingAccess"("callId", "at");

-- AddForeignKey
ALTER TABLE "CallRecorder" ADD CONSTRAINT "CallRecorder_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneCall" ADD CONSTRAINT "PhoneCall_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneCall" ADD CONSTRAINT "PhoneCall_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneCall" ADD CONSTRAINT "PhoneCall_deletedById_fkey" FOREIGN KEY ("deletedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CallRecordingAccess" ADD CONSTRAINT "CallRecordingAccess_callId_fkey" FOREIGN KEY ("callId") REFERENCES "PhoneCall"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CallRecordingAccess" ADD CONSTRAINT "CallRecordingAccess_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

