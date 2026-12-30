-- Additive: the phone each person last opened the DesGro app on.
CREATE TABLE "MobilePhoneCheck" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "manufacturer" TEXT,
    "model" TEXT,
    "osVersion" TEXT,
    "dialerPackage" TEXT,
    "reportedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MobilePhoneCheck_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MobilePhoneCheck_userId_key" ON "MobilePhoneCheck"("userId");

ALTER TABLE "MobilePhoneCheck" ADD CONSTRAINT "MobilePhoneCheck_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
