-- Effective-dated statutory ESI rules (ESIC rates + gross ceiling), edited
-- by HR under Payroll → Statutory Settings, plus a frozen ESI audit trail on
-- payroll lines.
--
-- Until now the engine hard-coded employee 0.75% / employer 3.75% with a
-- ₹21,000 gross ceiling. The seeded rule below carries exactly those figures,
-- so nothing changes on deploy: HR adds the corrected rule (statutory
-- employer rate 3.25%) from the date it should apply. Purely additive — the
-- old deployment keeps working while this runs.

-- CreateTable
CREATE TABLE "HrEsiRule" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "wageCeiling" DECIMAL(10,2) NOT NULL DEFAULT 21000,
    "employeeRatePct" DECIMAL(5,2) NOT NULL DEFAULT 0.75,
    "employerRatePct" DECIMAL(5,2) NOT NULL DEFAULT 3.25,
    "effectiveFrom" DATE NOT NULL,
    "effectiveTo" DATE,
    "notes" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HrEsiRule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "HrEsiRule_code_key" ON "HrEsiRule"("code");

-- CreateIndex
CREATE INDEX "HrEsiRule_effectiveFrom_idx" ON "HrEsiRule"("effectiveFrom");

-- AddForeignKey
ALTER TABLE "HrEsiRule" ADD CONSTRAINT "HrEsiRule_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Frozen ESI audit trail on each payroll line. Nullable, so every existing
-- line stays valid without a backfill.
ALTER TABLE "HrSalaryRunLine" ADD COLUMN "esiRuleId" TEXT;
ALTER TABLE "HrSalaryRunLine" ADD COLUMN "esiRuleCode" TEXT;
ALTER TABLE "HrSalaryRunLine" ADD COLUMN "esiDetail" JSONB;

-- Seed the rates payroll has used so far, open-ended. Dated from the
-- ₹21,000 ceiling (1 Jan 2017) so every historical period is covered and any
-- later date can be chosen for the corrected rule. Fixed id → idempotent.
INSERT INTO "HrEsiRule"
  ("id", "code", "wageCeiling", "employeeRatePct", "employerRatePct",
   "effectiveFrom", "effectiveTo", "notes", "updatedAt")
VALUES
  ('esi_rule_desgro_375', 'ESI_RULE_DESGRO_375', 21000, 0.75, 3.75,
   DATE '2017-01-01', NULL,
   'Rates payroll used before ESI became editable (employer 3.75%). The statutory employer rate is 3.25% — add a new rule from the date it should apply.',
   CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;
