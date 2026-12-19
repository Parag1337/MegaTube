-- Per-user VINOVO integration:
--  * VinovoSyncState gains the encrypted per-user API key + connection/import metadata.
--  * Video gains ownerUserId for VINOVO-only videos (no MEGA original).
--  * VinovoMapping.megaAccountId / megaNodeId become nullable so VINOVO-only
--    videos can have a mapping; deleting a MEGA account now SET NULLs instead
--    of cascading the mapping away.
-- Existing rows are untouched: no data is reassigned between users.

ALTER TABLE "VinovoSyncState"
    ADD COLUMN "encryptedApiKey" TEXT,
    ADD COLUMN "apiKeyHint" TEXT,
    ADD COLUMN "connectedAt" TIMESTAMP(3),
    ADD COLUMN "lastImportAt" TIMESTAMP(3),
    ADD COLUMN "lastImportCount" INTEGER;

ALTER TABLE "Video" ADD COLUMN "ownerUserId" TEXT;

CREATE INDEX "Video_ownerUserId_createdAt_idx" ON "Video"("ownerUserId", "createdAt");

ALTER TABLE "Video"
    ADD CONSTRAINT "Video_ownerUserId_fkey"
    FOREIGN KEY ("ownerUserId") REFERENCES "User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "VinovoMapping"
    ALTER COLUMN "megaAccountId" DROP NOT NULL,
    ALTER COLUMN "megaNodeId" DROP NOT NULL;

ALTER TABLE "VinovoMapping"
    DROP CONSTRAINT "VinovoMapping_megaAccountId_fkey";

ALTER TABLE "VinovoMapping"
    ADD CONSTRAINT "VinovoMapping_megaAccountId_fkey"
    FOREIGN KEY ("megaAccountId") REFERENCES "MegaAccount"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
