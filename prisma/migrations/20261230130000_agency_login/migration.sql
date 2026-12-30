-- Sign-ins for an outside marketing agency. Two new tables; nothing existing changes.
CREATE TABLE "AgencyLogin" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "failedCount" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "lastLoginAt" TIMESTAMP(3),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgencyLogin_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AgencySession" (
    "tokenHash" TEXT NOT NULL,
    "loginId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgencySession_pkey" PRIMARY KEY ("tokenHash")
);

CREATE UNIQUE INDEX "AgencyLogin_username_key" ON "AgencyLogin"("username");
CREATE INDEX "AgencySession_loginId_idx" ON "AgencySession"("loginId");

ALTER TABLE "AgencySession" ADD CONSTRAINT "AgencySession_loginId_fkey" FOREIGN KEY ("loginId") REFERENCES "AgencyLogin"("id") ON DELETE CASCADE ON UPDATE CASCADE;
