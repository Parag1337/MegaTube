-- Change Thumbnail: user-selected custom poster override.
--
-- Additive only: existing Video rows/thumbnails are untouched. Non-null
-- thumbnailOverrideAt means .storage/custom-thumbnails/<videoId>.jpg is
-- the active poster and sync/repair must not overwrite the display.

ALTER TABLE "Video" ADD COLUMN "thumbnailOverrideAt" TIMESTAMP(3);
