-- Add upload rate/progress timestamp for the VINOVO dashboard and the
-- last automatic 24-hour synchronization timestamp.
ALTER TABLE "VinovoMapping" ADD COLUMN "progressUpdatedAt" TIMESTAMP(3);
ALTER TABLE "VinovoMapping" ADD COLUMN "bytesPerSec" DOUBLE PRECISION;
ALTER TABLE "VinovoSyncState" ADD COLUMN "lastAutoSyncAt" TIMESTAMP(3);
