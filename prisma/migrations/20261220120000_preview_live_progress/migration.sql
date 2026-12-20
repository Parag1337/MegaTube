-- Live preview progress: stage-local percent + download byte counters.
--
-- Additive only: existing job rows and artifacts are untouched. Columns
-- are nullable; NULL means "indeterminate for the current stage". The
-- worker resets them on claim and writes them throttled while a job runs.

ALTER TABLE "PreviewGenerationJob" ADD COLUMN "progressPercent" DOUBLE PRECISION;
ALTER TABLE "PreviewGenerationJob" ADD COLUMN "bytesDone" BIGINT;
ALTER TABLE "PreviewGenerationJob" ADD COLUMN "bytesTotal" BIGINT;
