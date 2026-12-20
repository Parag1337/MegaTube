-- Durable batch-download accounting + persistent Undownloaded list.
--
-- Additive only: no existing table/column is modified. Active byte
-- transfers stay in the process-local download-job registry; these rows
-- survive browser refreshes, server restarts and Render deploys without
-- pretending that an interrupted stream is still running.

CREATE TABLE "DownloadBatch" (
    "id" SERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'watchlist',
    "status" TEXT NOT NULL DEFAULT 'queued',
    "total" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    CONSTRAINT "DownloadBatch_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "DownloadBatchItem" (
    "id" SERIAL NOT NULL,
    "batchId" INTEGER NOT NULL,
    "videoId" INTEGER NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "jobId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    CONSTRAINT "DownloadBatchItem_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "UndownloadedVideo" (
    "id" SERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "videoId" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "thumbnail" TEXT,
    "failureReason" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "lastAttemptId" TEXT,
    "firstFailedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastFailedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "UndownloadedVideo_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "DownloadBatch_userId_status_createdAt_idx"
    ON "DownloadBatch"("userId", "status", "createdAt");
CREATE INDEX "DownloadBatch_userId_createdAt_idx"
    ON "DownloadBatch"("userId", "createdAt");
CREATE INDEX "DownloadBatch_status_updatedAt_idx"
    ON "DownloadBatch"("status", "updatedAt");

CREATE UNIQUE INDEX "DownloadBatchItem_batchId_videoId_key"
    ON "DownloadBatchItem"("batchId", "videoId");
CREATE INDEX "DownloadBatchItem_batchId_status_position_idx"
    ON "DownloadBatchItem"("batchId", "status", "position");
CREATE INDEX "DownloadBatchItem_videoId_idx"
    ON "DownloadBatchItem"("videoId");

CREATE UNIQUE INDEX "UndownloadedVideo_userId_videoId_key"
    ON "UndownloadedVideo"("userId", "videoId");
CREATE INDEX "UndownloadedVideo_userId_expiresAt_lastFailedAt_idx"
    ON "UndownloadedVideo"("userId", "expiresAt", "lastFailedAt");
CREATE INDEX "UndownloadedVideo_expiresAt_idx"
    ON "UndownloadedVideo"("expiresAt");

ALTER TABLE "DownloadBatch"
    ADD CONSTRAINT "DownloadBatch_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DownloadBatchItem"
    ADD CONSTRAINT "DownloadBatchItem_batchId_fkey"
    FOREIGN KEY ("batchId") REFERENCES "DownloadBatch"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DownloadBatchItem"
    ADD CONSTRAINT "DownloadBatchItem_videoId_fkey"
    FOREIGN KEY ("videoId") REFERENCES "Video"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "UndownloadedVideo"
    ADD CONSTRAINT "UndownloadedVideo_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "UndownloadedVideo"
    ADD CONSTRAINT "UndownloadedVideo_videoId_fkey"
    FOREIGN KEY ("videoId") REFERENCES "Video"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
