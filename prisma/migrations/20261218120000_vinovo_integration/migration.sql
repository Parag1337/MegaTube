-- VINOVO playback mirror integration.
--
-- Additive only: existing Video/MegaAccount/User rows are untouched. VINOVO
-- mappings reference MEGA source identity; MEGA files remain untouched and
-- are never deleted by this feature. No VINOVO API credentials are stored.

CREATE TABLE "VinovoMapping" (
    "id" SERIAL NOT NULL,
    "videoId" INTEGER NOT NULL,
    "userId" TEXT NOT NULL,
    "megaAccountId" INTEGER NOT NULL,
    "megaNodeId" TEXT NOT NULL,
    "megaFilename" TEXT NOT NULL,
    "sourceSize" BIGINT,
    "sourceModifiedAt" TIMESTAMP(3),
    "sourceFingerprint" TEXT NOT NULL,
    "title" TEXT,
    "status" TEXT NOT NULL DEFAULT 'NOT_UPLOADED',
    "vinovoFilecode" TEXT,
    "embedUrl" TEXT,
    "downloadUrl" TEXT,
    "uploadAttempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "nextRetryAt" TIMESTAMP(3),
    "lastError" TEXT,
    "lastErrorAt" TIMESTAMP(3),
    "lastAttemptAt" TIMESTAMP(3),
    "lastUploadStartedAt" TIMESTAMP(3),
    "lastUploadCompletedAt" TIMESTAMP(3),
    "lastVerifiedAt" TIMESTAMP(3),
    "progressBytes" BIGINT NOT NULL DEFAULT 0,
    "progressTotal" BIGINT,
    "lockedBy" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "VinovoMapping_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "VinovoSyncState" (
    "userId" TEXT NOT NULL,
    "paused" BOOLEAN NOT NULL DEFAULT true,
    "startedAt" TIMESTAMP(3),
    "lastScanAt" TIMESTAMP(3),
    "lastSyncAt" TIMESTAMP(3),
    "lastError" TEXT,
    "lastErrorAt" TIMESTAMP(3),
    "accountEmail" TEXT,
    "accountBalance" TEXT,
    "accountStorageUsed" TEXT,
    "accountCheckedAt" TIMESTAMP(3),
    "accountError" TEXT,
    "accountErrorAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "VinovoSyncState_pkey" PRIMARY KEY ("userId")
);

CREATE UNIQUE INDEX "VinovoMapping_videoId_key" ON "VinovoMapping"("videoId");
CREATE UNIQUE INDEX "VinovoMapping_vinovoFilecode_key" ON "VinovoMapping"("vinovoFilecode");
CREATE UNIQUE INDEX "VinovoMapping_megaAccountId_megaNodeId_key"
    ON "VinovoMapping"("megaAccountId", "megaNodeId");
CREATE INDEX "VinovoMapping_status_nextRetryAt_idx"
    ON "VinovoMapping"("status", "nextRetryAt");
CREATE INDEX "VinovoMapping_userId_status_idx"
    ON "VinovoMapping"("userId", "status");
CREATE INDEX "VinovoMapping_leaseExpiresAt_idx"
    ON "VinovoMapping"("leaseExpiresAt");
CREATE INDEX "VinovoMapping_videoId_idx" ON "VinovoMapping"("videoId");

ALTER TABLE "VinovoMapping"
    ADD CONSTRAINT "VinovoMapping_videoId_fkey"
    FOREIGN KEY ("videoId") REFERENCES "Video"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "VinovoMapping"
    ADD CONSTRAINT "VinovoMapping_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "VinovoMapping"
    ADD CONSTRAINT "VinovoMapping_megaAccountId_fkey"
    FOREIGN KEY ("megaAccountId") REFERENCES "MegaAccount"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "VinovoSyncState"
    ADD CONSTRAINT "VinovoSyncState_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
