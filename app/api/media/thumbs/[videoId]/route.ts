import { NextRequest, NextResponse } from 'next/server';
import { createReadStream, promises as fsPromises } from 'node:fs';
import { Readable } from 'node:stream';
import path from 'node:path';
import { getCurrentUser } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { MEGA_ACCOUNT_STATUSES } from '@/lib/megaAccounts';
import { decryptSecret } from '@/lib/mega/envelope';
import { withMegaSession } from '@/lib/sync/session-cache';
import { getPrivateNodeImage } from '@/lib/mega/attributes';
import {
  readThumbIdentity,
  thumbIdentityMatches,
  writeThumbIdentity,
} from '@/lib/thumbs/identity';
import { findCustomThumbnail } from '@/lib/thumbs/custom';

export const dynamic = 'force-dynamic';

const THUMBS_DIR = path.resolve(process.cwd(), 'data/thumbs');

/**
 * Phase 3: one on-demand heal per video at a time. A cold homepage burst can
 * issue many concurrent requests for thumbnails that are missing on disk but
 * flagged available — without single-flight each request independently opened
 * a MEGA session leg and re-fetched the same attribute (the pre-Phase-2
 * session-resume shape that the single-flight of withMegaSession already
 * fixed at the session level). Entries are keyed by video id and deleted when
 * the heal settles, so a failed heal is retried by the next request.
 */
const healInflight = new Map<number, Promise<'png' | 'jpg' | null>>();

/**
 * Private MEGA video thumbnail (owner only).
 *
 * Private thumbnails are synced to data/thumbs/<videoId>.<ext> and served
 * through this authenticated route - never through /public, which would
 * expose them to anonymous visitors.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ videoId: string }> }) {
  // Phase 2K: minimal Server-Timing (durations only, no sensitive data) so
  // thumbnail latency can be attributed to auth vs DB vs filesystem.
  const mark = (label: string, t0: number) => `${label};dur=${Math.round(performance.now() - t0)}`;
  const tAll = performance.now();
  const videoId = Number((await params).videoId);
  const validId = Number.isInteger(videoId) && videoId > 0;
  // Phase 1 perf: auth and the video lookup are independent - resolve them
  // concurrently instead of paying two sequential round trips before
  // the first byte. Status precedence is unchanged (401, then 400, then 404).
  const tAuth = performance.now();
  const authPromise = getCurrentUser().then((user) => ({ user, authMs: performance.now() - tAuth }));
  const tDb = performance.now();
  const videoPromise = (validId
    ? prisma.video.findFirst({
        where: { id: videoId, megaAccountId: { not: null } },
        select: {
          id: true,
          thumbnail: true,
          thumbnailAvailable: true,
          thumbnailOverrideAt: true,
          megaNodeId: true,
          megaFa: true,
          fileKeyEncrypted: true,
          megaAccount: { select: { id: true, userId: true, status: true, encryptedSession: true } },
        },
      })
    : Promise.resolve(null)
  ).then((video) => ({ video, dbMs: performance.now() - tDb }));
  const [{ user, authMs }, { video, dbMs }] = await Promise.all([authPromise, videoPromise]);
  const timing = [`auth;dur=${Math.round(authMs)}`, `videodb;dur=${Math.round(dbMs)}`];
  if (!user) {
    return new NextResponse(null, {
      status: 401,
      headers: { 'Server-Timing': [...timing, mark('total', tAll)].join(', ') },
    });
  }

  if (!validId) {
    return new NextResponse(null, {
      status: 400,
      headers: { 'Server-Timing': [...timing, mark('total', tAll)].join(', ') },
    });
  }

  if (!video || !video.megaAccount || video.megaAccount.userId !== user.id) {
    return new NextResponse(null, {
      status: 404,
      headers: { 'Server-Timing': [...timing, mark('total', tAll)].join(', ') },
    });
  }
  if (video.megaAccount.status === MEGA_ACCOUNT_STATUSES.DISCONNECTED) {
    return new NextResponse(null, {
      status: 410,
      headers: { 'Server-Timing': [...timing, mark('total', tAll)].join(', ') },
    });
  }
  // User-selected custom thumbnail override wins over every automatic
  // source. The DB flag is authoritative; a missing file falls through
  // to the normal heal/original path instead of breaking the poster.
  if (video.thumbnailOverrideAt) {
    const custom = findCustomThumbnail(videoId);
    if (custom) {
      const stream = createReadStream(custom.absPath);
      const webStream = Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
      const contentType =
        custom.ext === 'png' ? 'image/png' : custom.ext === 'webp' ? 'image/webp' : 'image/jpeg';
      return withTiming(
        new Response(webStream, {
          headers: {
            'Content-Type': contentType,
            ETag: `"ct-${videoId}-${custom.size}-${Math.round(custom.mtimeMs)}"`,
            // The persisted thumbnail URL is versioned (?v=<override ts>)
            // while an override is active, so caching this body for an
            // hour cannot strand a stale poster after the next change.
            'Cache-Control': 'private, max-age=3600, stale-while-revalidate=86400',
          },
        }),
        timing,
        tAll,
      );
    }
  }
  // Phase 1 perf: the two local file probes are independent.
  const tFs = performance.now();
  const [pngStat, jpgStat] = await Promise.all([statThumb(videoId, 'png'), statThumb(videoId, 'jpg')]);
  timing.push(mark('fs', tFs));
  // Legacy data may hold both extensions for one id (writers now delete
  // the sibling). Serve the newest file rather than a fixed extension:
  // the stale sibling is always the older leftover.
  const candidate =
    pngStat && jpgStat
      ? pngStat.mtimeMs >= jpgStat.mtimeMs
        ? pngStat
        : jpgStat
      : (pngStat ?? jpgStat);
  // Identity stamp check: files are keyed by numeric id alone, so a file
  // left over from a previous database incarnation can carry another
  // video's poster under this id. When a stamp exists and disagrees with
  // this row's node or the file bytes, the file is provably not this
  // video's thumbnail — never serve it; fall through to the heal below.
  // Unstamped legacy files keep serving as before.
  let stampInvalid = false;
  if (candidate) {
    const stamp = readThumbIdentity(THUMBS_DIR, videoId);
    if (stamp) {
      const bytes = await fsPromises
        .readFile(path.join(THUMBS_DIR, `${videoId}.${candidate.ext}`))
        .catch(() => null);
      stampInvalid = !bytes || !thumbIdentityMatches(stamp, video.megaNodeId, bytes);
    }
  }
  if (candidate && !stampInvalid) {
    return withTiming(serveThumbFile(videoId, candidate.ext), timing, tAll);
  }

  // No usable file on disk (missing, removed as broken, or stamped as a
  // different node's poster): without a MEGA-side thumbnail attribute
  // there is nothing to heal from here - use the thumbnail repair action
  // instead, which extracts a real video frame.
  if (!candidate && !video.thumbnailAvailable) {
    return new NextResponse(null, { status: 404 });
  }

  // No usable file on disk: the sync-time fetch failed transiently and
  // sync never retries it (new videos only). Self-heal on demand: MEGA
  // still has the attribute (owner session, same flow as sync), so
  // fetch, store, and serve it now instead of 404ing forever.
  let healed = healInflight.get(videoId);
  if (!healed) {
    healed = healThumbnail(video).finally(() => healInflight.delete(videoId));
    healInflight.set(videoId, healed);
  }
  const ext = await healed;
  if (ext) {
    return withTiming(serveThumbFile(videoId, ext), [...timing, mark('heal', tFs)], tAll);
  }

  // thumbnailAvailable but the file is missing (e.g. fetch failed during
  // sync) - the next sync will retry.
  return new NextResponse(null, {
    status: 404,
    headers: { 'Server-Timing': [...timing, mark('total', tAll)].join(', ') },
  });
}

async function statThumb(
  videoId: number,
  ext: 'png' | 'jpg',
): Promise<{ ext: 'png' | 'jpg'; mtimeMs: number } | null> {
  try {
    const stat = await fsPromises.stat(path.join(THUMBS_DIR, `${videoId}.${ext}`));
    return stat.isFile() && stat.size > 0 ? { ext, mtimeMs: stat.mtimeMs } : null;
  } catch {
    return null;
  }
}

function withTiming(res: Response, timing: string[], tAll: number): Response {
  const headers = new Headers(res.headers);
  headers.set('Server-Timing', [...timing, `total;dur=${Math.round(performance.now() - tAll)}`].join(', '));
  return new Response(res.body, { status: res.status, headers });
}

function serveThumbFile(videoId: number, ext: string): Response {
  const stream = createReadStream(path.join(THUMBS_DIR, `${videoId}.${ext}`));
  const webStream = Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
  return new Response(webStream, {
    status: 200,
    headers: {
      'Content-Type': ext === 'png' ? 'image/png' : 'image/jpeg',
      // Phase 1 perf: repeat views (back-navigation, revisits) serve thumbnails
      // instantly from the browser cache, with background revalidation after
      // an hour so repaired thumbnails still refresh. No UX change: the same
      // 24 eager images load the same way on first view. `immutable` was
      // rejected: repairs rewrite the same path with new bytes.
      'Cache-Control': 'private, max-age=3600, stale-while-revalidate=86400',
    },
  });
}

async function healThumbnail(video: {
  id: number;
  megaNodeId: string | null;
  megaFa: string | null;
  fileKeyEncrypted: string | null;
  megaAccount: { id: number; encryptedSession: string };
}): Promise<'png' | 'jpg' | null> {
  try {
    if (!video.megaFa || !video.fileKeyEncrypted) return null;
    const fileKey = decryptSecret(video.fileKeyEncrypted);
    const image = await withMegaSession(
      video.megaAccount.id,
      video.megaAccount.encryptedSession,
      async (storage) => {
        const request = (storage as unknown as { api: { request: (cmd: Record<string, unknown>) => Promise<unknown> } }).api.request;
        const api = { request: (cmd: Record<string, unknown>) => request.call((storage as unknown as { api: unknown }).api, cmd) };
        return getPrivateNodeImage(api, video.megaFa, 'thumbnail', fileKey);
      },
    );
    if (!image) return null;
    const ext = image.mimeType === 'image/png' ? ('png' as const) : ('jpg' as const);
    await fsPromises.mkdir(THUMBS_DIR, { recursive: true });
    await fsPromises.writeFile(path.join(THUMBS_DIR, `${video.id}.${ext}`), image.data);
    // Exactly one file backs a video, and it is stamped with its node so
    // a later database rebuild cannot silently re-home it to another id.
    await fsPromises
      .rm(path.join(THUMBS_DIR, `${video.id}.${ext === 'png' ? 'jpg' : 'png'}`), { force: true })
      .catch(() => {});
    writeThumbIdentity(THUMBS_DIR, video.id, video.megaNodeId, image.data);
    await prisma.video
      .update({ where: { id: video.id }, data: { thumbnail: `/api/media/thumbs/${video.id}` } })
      .catch(() => {});
    return ext;
  } catch (err) {
    console.warn(
      `[thumbs] on-demand heal failed for video ${video.id}: ${err instanceof Error ? err.message.slice(0, 100) : typeof err}`,
    );
    return null;
  }
}
