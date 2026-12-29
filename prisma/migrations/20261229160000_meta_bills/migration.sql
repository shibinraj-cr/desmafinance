-- Meta Bills: a register of Meta ad charges and their tax invoices. Additive only.
-- Nothing here touches the ledger.

-- CreateTable
CREATE TABLE "MetaBillAccount" (
    "id" TEXT NOT NULL,
    "adAccountId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "importFrom" DATE NOT NULL,
    "syncedThrough" DATE,
    "lastSyncAt" TIMESTAMP(3),
    "lastError" TEXT,
    "syncNote" TEXT,
    "metaStatus" TEXT,
    "metaStatusAt" TIMESTAMP(3),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MetaBillAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MetaBill" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "billDate" DATE NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "net" DECIMAL(14,2) NOT NULL,
    "tax" DECIMAL(14,2) NOT NULL,
    "total" DECIMAL(14,2) NOT NULL,
    "apiNet" DECIMAL(14,2),
    "apiChargedAt" TIMESTAMP(3),
    "invoiceNumber" TEXT,
    "uploadId" TEXT,
    "uploadPage" INTEGER,
    "paymentMethod" TEXT,
    "referenceNumber" TEXT,
    "supplierGstin" TEXT,
    "buyerGstin" TEXT,
    "warning" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MetaBill_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MetaBillCampaign" (
    "id" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "periodFrom" DATE,
    "periodTo" DATE,
    "amount" DECIMAL(14,2) NOT NULL,
    "adSets" JSONB NOT NULL,

    CONSTRAINT "MetaBillCampaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MetaBillUpload" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "blobPathname" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "found" INTEGER NOT NULL,
    "added" INTEGER NOT NULL,
    "matched" INTEGER NOT NULL,
    "unchanged" INTEGER NOT NULL,
    "problems" TEXT[],
    "uploadedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MetaBillUpload_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MetaBillAccount_adAccountId_key" ON "MetaBillAccount"("adAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "MetaBill_invoiceNumber_key" ON "MetaBill"("invoiceNumber");

-- CreateIndex
CREATE INDEX "MetaBill_billDate_idx" ON "MetaBill"("billDate");

-- CreateIndex
CREATE UNIQUE INDEX "MetaBill_accountId_transactionId_key" ON "MetaBill"("accountId", "transactionId");

-- CreateIndex
CREATE INDEX "MetaBillCampaign_billId_idx" ON "MetaBillCampaign"("billId");

-- CreateIndex
CREATE INDEX "MetaBillCampaign_name_idx" ON "MetaBillCampaign"("name");

-- CreateIndex
CREATE UNIQUE INDEX "MetaBillUpload_blobPathname_key" ON "MetaBillUpload"("blobPathname");

-- CreateIndex
CREATE UNIQUE INDEX "MetaBillUpload_sha256_key" ON "MetaBillUpload"("sha256");

-- AddForeignKey
ALTER TABLE "MetaBill" ADD CONSTRAINT "MetaBill_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "MetaBillAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MetaBill" ADD CONSTRAINT "MetaBill_uploadId_fkey" FOREIGN KEY ("uploadId") REFERENCES "MetaBillUpload"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MetaBillCampaign" ADD CONSTRAINT "MetaBillCampaign_billId_fkey" FOREIGN KEY ("billId") REFERENCES "MetaBill"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Page grants: the Finance roles, as for Cash Floats. Connecting Meta still needs an approver.
UPDATE "Role" SET pages = array_append(pages, '/finance/meta-bills')
WHERE name IN ('Finance Manager', 'Finance Executive') AND NOT ('/finance/meta-bills' = ANY(pages));
