-- Assign Random thumbnail jobs: durable quick-path random poster generation.
--
-- Additive only: creates one new table; existing Video/User/thumbnail
-- rows are untouched. A row exists per accepted Assign Random request so
-- generation survives dialog close, navigation and server restarts.

CREATE TABLE "RandomThumbnailJob" (
    "id" SERIAL NOT NULL,
    "videoId" INTEGER NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "timestampSec" DOUBLE PRECISION,
    "fraction" DOUBLE PRECISION,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RandomThumbnailJob_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "RandomThumbnailJob_videoId_userId_status_idx" ON "RandomThumbnailJob"("videoId", "userId", "status");
CREATE INDEX "RandomThumbnailJob_status_createdAt_idx" ON "RandomThumbnailJob"("status", "createdAt");

ALTER TABLE "RandomThumbnailJob" ADD CONSTRAINT "RandomThumbnailJob_videoId_fkey" FOREIGN KEY ("videoId") REFERENCES "Video"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RandomThumbnailJob" ADD CONSTRAINT "RandomThumbnailJob_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
