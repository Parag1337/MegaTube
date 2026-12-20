import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Thumbnail identity stamps (`<videoId>.thumb.json` beside the image).
 *
 * Thumbnail files are keyed by numeric video id alone, so nothing tied a
 * file to the MEGA node it was fetched for. When the database was rebuilt
 * (bulk re-import) while `data/thumbs` survived, ids were reassigned and
 * old files silently became other videos' posters — title/playback stayed
 * correct because those travel with the DB row, only the file content was
 * stale. The serving route therefore treats a stamp that disagrees with
 * the row's current `megaNodeId` (or the file bytes) as "wrong file":
 * it re-heals from MEGA instead of serving it, mirroring the preview
 * cache's node+size identity validation (`lib/preview/cache.ts`).
 *
 * Legacy files without a stamp keep serving as before; writers stamp
 * every file they (re)write, and the one-off backfill stamped all
 * verified files.
 */
export interface ThumbIdentity {
  v: 1;
  videoId: number;
  megaNodeId: string | null;
  md5: string;
}

export function thumbMd5(data: Buffer): string {
  return createHash('md5').update(data).digest('hex');
}

export function thumbStampPath(thumbsDir: string, videoId: number): string {
  return path.join(thumbsDir, `${videoId}.thumb.json`);
}

/** Record which node + bytes a just-written thumbnail file belongs to. */
export function writeThumbIdentity(
  thumbsDir: string,
  videoId: number,
  megaNodeId: string | null,
  data: Buffer,
): void {
  const stamp: ThumbIdentity = { v: 1, videoId, megaNodeId, md5: thumbMd5(data) };
  fs.mkdirSync(thumbsDir, { recursive: true });
  fs.writeFileSync(thumbStampPath(thumbsDir, videoId), JSON.stringify(stamp));
}

export function readThumbIdentity(thumbsDir: string, videoId: number): ThumbIdentity | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(thumbStampPath(thumbsDir, videoId), 'utf8'));
    if (
      parsed &&
      parsed.v === 1 &&
      parsed.videoId === videoId &&
      typeof parsed.md5 === 'string' &&
      (typeof parsed.megaNodeId === 'string' || parsed.megaNodeId === null)
    ) {
      return parsed as ThumbIdentity;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * True only when a stamp exists AND agrees with the row's current node
 * and the candidate file's bytes. A present-but-disagreeing stamp means
 * the file is provably not this video's thumbnail.
 */
export function thumbIdentityMatches(
  stamp: ThumbIdentity | null,
  megaNodeId: string | null,
  data: Buffer,
): boolean {
  return (
    stamp !== null &&
    stamp.megaNodeId === megaNodeId &&
    stamp.md5 === thumbMd5(data)
  );
}

export function removeThumbIdentity(thumbsDir: string, videoId: number): void {
  try {
    fs.rmSync(thumbStampPath(thumbsDir, videoId), { force: true });
  } catch {
    // best-effort cleanup
  }
}
