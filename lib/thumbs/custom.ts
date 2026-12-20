import fs from 'node:fs';
import path from 'node:path';
import { prisma } from '@/lib/db';

/**
 * User-selected custom thumbnail overrides ("Change Thumbnail").
 *
 * Storage lives OUTSIDE the automatic thumbnail store so sync/repair can
 * never clobber it: `<dataDir>/custom-thumbnails/<videoId>.<ext>`, where
 * dataDir resolution mirrors the preview store (MEGATUBE_DATA_DIR, else
 * `<project>/.storage`). The DB flag `Video.thumbnailOverrideAt` is the
 * authority: the serving route only prefers the custom file while the
 * flag is set, and reset clears flag + files together.
 */

export const MAX_CUSTOM_THUMB_BYTES = 5 * 1024 * 1024;
export const CUSTOM_THUMB_EXTS = ['jpg', 'png', 'webp'] as const;
export type CustomThumbExt = (typeof CUSTOM_THUMB_EXTS)[number];

export function customThumbsDir(): string {
  const dataDir = process.env.MEGATUBE_DATA_DIR;
  if (dataDir && dataDir.length > 0) return path.join(dataDir, 'custom-thumbnails');
  return path.join(process.cwd(), '.storage', 'custom-thumbnails');
}

export function customThumbnailPath(videoId: number, ext: string): string {
  return path.join(customThumbsDir(), `${videoId}.${ext}`);
}

/** Sniff the real image type from magic bytes — never trust the filename. */
export function sniffCustomImageType(data: Buffer): CustomThumbExt | null {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpg';
  if (
    data.length >= 8 &&
    data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 &&
    data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
  ) {
    return 'png';
  }
  if (
    data.length >= 12 &&
    data.toString('ascii', 0, 4) === 'RIFF' &&
    data.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

export interface FoundCustomThumbnail {
  ext: CustomThumbExt;
  absPath: string;
  size: number;
  mtimeMs: number;
}

export function findCustomThumbnail(videoId: number): FoundCustomThumbnail | null {
  for (const ext of CUSTOM_THUMB_EXTS) {
    const absPath = customThumbnailPath(videoId, ext);
    try {
      const st = fs.statSync(absPath);
      if (st.isFile() && st.size > 0) return { ext, absPath, size: st.size, mtimeMs: st.mtimeMs };
    } catch {
      // try next extension
    }
  }
  return null;
}

/** Atomically store the custom poster and remove any other-extension file. */
export function saveCustomThumbnailSync(videoId: number, ext: CustomThumbExt, data: Buffer): string {
  const dir = customThumbsDir();
  fs.mkdirSync(dir, { recursive: true });
  const target = customThumbnailPath(videoId, ext);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, target);
  for (const other of CUSTOM_THUMB_EXTS) {
    if (other !== ext) fs.rmSync(customThumbnailPath(videoId, other), { force: true });
  }
  return target;
}

export function removeCustomThumbnail(videoId: number): void {
  for (const ext of CUSTOM_THUMB_EXTS) {
    try {
      fs.rmSync(customThumbnailPath(videoId, ext), { force: true });
    } catch {
      // best-effort cleanup
    }
  }
}

/**
 * Versioned thumbnail URL persisted on the Video row while an override is
 * active. The version query busts the browser's 1-hour cache entry for the
 * plain URL everywhere the serialized `thumbnail` string is rendered.
 */
export function versionedThumbnailUrl(videoId: number, at: Date = new Date()): string {
  return `/api/media/thumbs/${videoId}?v=${at.getTime()}`;
}

export type CustomThumbError = { error: string; status: number };

async function loadOwnedVideo(videoId: number, userId: string) {
  return prisma.video.findFirst({
    where: { id: videoId, megaAccountId: { not: null } },
    select: {
      id: true,
      thumbnailOverrideAt: true,
      megaAccount: { select: { userId: true } },
    },
  }).then((video) =>
    video && video.megaAccount?.userId === userId ? video : null,
  );
}

/**
 * Persist a validated custom poster (already-normalized image bytes) as
 * the active thumbnail: file first, then the DB flag + versioned URL, so
 * a crash between the steps leaves at worst an unreferenced file.
 */
export async function applyCustomThumbnail(
  videoId: number,
  userId: string,
  ext: CustomThumbExt,
  data: Buffer,
): Promise<{ thumbnail: string } | CustomThumbError> {
  const video = await loadOwnedVideo(videoId, userId);
  if (!video) return { error: 'Video not found.', status: 404 };
  if (data.length === 0) return { error: 'Empty image.', status: 400 };
  if (data.length > MAX_CUSTOM_THUMB_BYTES) {
    return { error: 'Image is too large (max 5 MB).', status: 413 };
  }
  saveCustomThumbnailSync(videoId, ext, data);
  const now = new Date();
  await prisma.video.update({
    where: { id: videoId },
    data: {
      thumbnail: versionedThumbnailUrl(videoId, now),
      thumbnailOverrideAt: now,
      thumbnailAvailable: true,
    },
  });
  return { thumbnail: versionedThumbnailUrl(videoId, now) };
}

/** Remove the override: original automatic thumbnail serves again. */
export async function resetCustomThumbnail(
  videoId: number,
  userId: string,
): Promise<{ thumbnail: string } | CustomThumbError> {
  const video = await loadOwnedVideo(videoId, userId);
  if (!video) return { error: 'Video not found.', status: 404 };
  removeCustomThumbnail(videoId);
  const plain = `/api/media/thumbs/${videoId}`;
  await prisma.video.update({
    where: { id: videoId },
    data: { thumbnail: plain, thumbnailOverrideAt: null },
  });
  return { thumbnail: plain };
}
