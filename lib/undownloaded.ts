/**
 * Persistent "Undownloaded" list.
 *
 * This is deliberately separate from the process-local download-job registry:
 * an active transfer cannot survive a process restart, but a *failure record*
 * must. Every failed transfer (single or batch) upserts one row per
 * (user, video); a successful retry deletes it. Rows expire after seven days
 * by default and are swept opportunistically from list/record calls, so no
 * continuously running scheduler is required.
 *
 * No MEGA URLs, session material or file keys are ever stored here.
 */

import { prisma } from './db';

const DEFAULT_RETENTION_DAYS = 7;
const MAX_REASON_LENGTH = 400;
const MAX_LIST_ITEMS = 500;
// Retry All can cover the same maximum as a durable batch. Rendering is
// still capped at MAX_LIST_ITEMS; the extra rows are only retry targets.
const MAX_RETRY_ITEMS = 2_000;

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** Retention window for Undownloaded rows (default 7 days). */
export function undownloadedRetentionDays(): number {
  return envInt('UNDOWNLOADED_RETENTION_DAYS', DEFAULT_RETENTION_DAYS, 1, 365);
}

export function undownloadedExpiresAt(now = new Date()): Date {
  return new Date(now.getTime() + undownloadedRetentionDays() * 24 * 60 * 60_000);
}

/** Sanitize a failure reason for storage/display (no control chars, bounded). */
export function sanitizeFailureReason(raw: string | null | undefined): string {
  const text = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return 'The download failed.';
  return text.length > MAX_REASON_LENGTH ? `${text.slice(0, MAX_REASON_LENGTH - 1)}…` : text;
}

function cleanTitle(raw: string | null | undefined): string {
  const text = String(raw ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return text.slice(0, 300) || 'Untitled video';
}

export interface RecordUndownloadedInput {
  userId: string;
  videoId: number;
  title: string;
  thumbnail?: string | null;
  reason: string;
  /**
   * Idempotency key for this failing attempt. Observing the same failed job
   * twice (handler + batch reconciliation) must not inflate `attempts`.
   */
  attemptId?: string | null;
}

/**
 * Upsert a failure. Repeated failures update the existing row (new reason,
 * timestamps, expiry) instead of creating duplicates. The same attemptId is
 * idempotent; a different one increments the attempt count.
 */
export async function recordDownloadFailure(input: RecordUndownloadedInput): Promise<void> {
  const now = new Date();
  const reason = sanitizeFailureReason(input.reason);
  const title = cleanTitle(input.title);
  const thumbnail = input.thumbnail ?? null;
  const attemptId = input.attemptId ?? null;
  const expiresAt = undownloadedExpiresAt(now);
  const details = { title, thumbnail, failureReason: reason, lastFailedAt: now, expiresAt };

  const existing = await prisma.undownloadedVideo.findUnique({
    where: { userId_videoId: { userId: input.userId, videoId: input.videoId } },
    select: { id: true },
  });

  if (!existing) {
    try {
      await prisma.undownloadedVideo.create({
        data: {
          userId: input.userId,
          videoId: input.videoId,
          title,
          thumbnail,
          failureReason: reason,
          attempts: 1,
          lastAttemptId: attemptId,
          firstFailedAt: now,
          lastFailedAt: now,
          expiresAt,
        },
      });
      return;
    } catch (err) {
      // Concurrent first failure for the same (user, video): fall through to
      // the atomic update path below instead of duplicating the row.
      if (!(typeof err === 'object' && err !== null && (err as { code?: string }).code === 'P2002')) {
        throw err;
      }
    }
  }

  const row = await prisma.undownloadedVideo.findUnique({
    where: { userId_videoId: { userId: input.userId, videoId: input.videoId } },
    select: { id: true },
  });
  if (!row) return;

  // Increment atomically, conditioned on this attempt not already being the
  // last recorded one. Two concurrent observations of the SAME failed job
  // (stream handler + batch reconciliation) can therefore never double-count;
  // two genuinely different attempts still each increment exactly once.
  if (attemptId === null) {
    await prisma.undownloadedVideo.updateMany({
      where: { id: row.id },
      data: { ...details, attempts: { increment: 1 }, lastAttemptId: null },
    });
  } else {
    await prisma.undownloadedVideo.updateMany({
      where: {
        id: row.id,
        OR: [{ lastAttemptId: null }, { lastAttemptId: { not: attemptId } }],
      },
      data: { ...details, attempts: { increment: 1 }, lastAttemptId: attemptId },
    });
  }

  // Always refresh the visible failure details (same attempt = same row,
  // fresher timestamp/expiry, no extra attempt count).
  await prisma.undownloadedVideo.updateMany({ where: { id: row.id }, data: details });
}

/** A successful transfer removes the video from Undownloaded. */
export async function clearDownloadFailure(userId: string, videoId: number): Promise<void> {
  await prisma.undownloadedVideo.deleteMany({ where: { userId, videoId } });
}

/**
 * Delete expired rows. Called from list/record paths; one indexed DELETE,
 * no timer and no background worker.
 */
export async function sweepExpiredUndownloaded(now = new Date()): Promise<number> {
  const result = await prisma.undownloadedVideo.deleteMany({
    where: { expiresAt: { lte: now } },
  });
  return result.count;
}

export interface UndownloadedItem {
  id: number;
  videoId: number;
  videoSlug: string | null;
  title: string;
  thumbnail: string | null;
  failureReason: string;
  attempts: number;
  firstFailedAt: string;
  lastFailedAt: string;
  expiresAt: string;
}

export async function listUndownloaded(
  userId: string,
  limit = MAX_LIST_ITEMS,
): Promise<{ items: UndownloadedItem[]; total: number }> {
  await sweepExpiredUndownloaded();
  const safeLimit = Math.min(MAX_LIST_ITEMS, Math.max(1, Math.floor(limit) || MAX_LIST_ITEMS));
  const [rows, total] = await Promise.all([
    prisma.undownloadedVideo.findMany({
      where: { userId },
      orderBy: [{ lastFailedAt: 'desc' }, { id: 'desc' }],
      take: safeLimit,
      include: { video: { select: { slug: true, thumbnail: true } } },
    }),
    prisma.undownloadedVideo.count({ where: { userId } }),
  ]);
  return {
    items: rows.map((row) => ({
      id: row.id,
      videoId: row.videoId,
      videoSlug: row.video.slug,
      title: row.title,
      thumbnail: row.thumbnail ?? row.video.thumbnail ?? null,
      failureReason: row.failureReason,
      attempts: row.attempts,
      firstFailedAt: row.firstFailedAt.toISOString(),
      lastFailedAt: row.lastFailedAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
    })),
    total,
  };
}

export async function countUndownloaded(userId: string): Promise<number> {
  return prisma.undownloadedVideo.count({ where: { userId } });
}

/** Manual removal. User-scoped by construction; false when nothing matched. */
export async function removeUndownloaded(userId: string, videoId: number): Promise<boolean> {
  const result = await prisma.undownloadedVideo.deleteMany({ where: { userId, videoId } });
  return result.count > 0;
}

/**
 * Resolve retry targets for a user, optionally narrowed to selected video
 * ids. Expired rows are swept first so they can never be retried.
 */
export async function getUndownloadedVideoIds(
  userId: string,
  videoIds?: number[],
): Promise<number[]> {
  await sweepExpiredUndownloaded();
  const rows = await prisma.undownloadedVideo.findMany({
    where: {
      userId,
      expiresAt: { gt: new Date() },
      ...(videoIds && videoIds.length > 0 ? { videoId: { in: videoIds } } : {}),
    },
    orderBy: [{ lastFailedAt: 'desc' }, { id: 'desc' }],
    select: { videoId: true },
    take: MAX_RETRY_ITEMS,
  });
  return rows.map((row) => row.videoId);
}

/** Count failed batch videos that are currently present in Undownloaded. */
export async function countUndownloadedForVideos(
  userId: string,
  videoIds: number[],
): Promise<number> {
  if (videoIds.length === 0) return 0;
  return prisma.undownloadedVideo.count({
    where: {
      userId,
      videoId: { in: videoIds },
      expiresAt: { gt: new Date() },
    },
  });
}
