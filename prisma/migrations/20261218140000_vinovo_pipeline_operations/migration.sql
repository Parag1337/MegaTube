-- Two-stage parallel migration pipeline (MEGA download -> local temp file ->
-- VINOVO upload), management-operation tracking, and sync summaries.
ALTER TABLE "VinovoMapping" ADD COLUMN "downloadBytes" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "VinovoMapping" ADD COLUMN "downloadStartedAt" TIMESTAMP(3);
ALTER TABLE "VinovoMapping" ADD COLUMN "downloadCompletedAt" TIMESTAMP(3);
ALTER TABLE "VinovoMapping" ADD COLUMN "downloadBytesPerSec" DOUBLE PRECISION;
ALTER TABLE "VinovoMapping" ADD COLUMN "tempFilePath" TEXT;

ALTER TABLE "VinovoSyncState" ADD COLUMN "lastSyncSummary" TEXT;

CREATE TABLE "VinovoOperation" (
    "id" SERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "videoId" INTEGER,
    "megaAccountId" INTEGER,
    "megaFilename" TEXT,
    "vinovoFilecode" TEXT,
    "type" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "megaStatus" TEXT,
    "vinovoStatus" TEXT,
    "payload" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VinovoOperation_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "VinovoOperation_userId_status_idx" ON "VinovoOperation"("userId", "status");
CREATE INDEX "VinovoOperation_status_nextRetryAt_idx" ON "VinovoOperation"("status", "nextRetryAt");
CREATE INDEX "VinovoOperation_videoId_idx" ON "VinovoOperation"("videoId");

ALTER TABLE "VinovoOperation" ADD CONSTRAINT "VinovoOperation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
