/**
 * Durable batch-download accounting.
 *
 * Design boundary:
 *   - the process-local registry (lib/download-jobs.ts) remains the ONLY
 *     authority for concurrency, queueing and byte streaming;
 *   - these rows are the durable accounting layer: one batch + one item per
 *     selected video, so a refresh/restart never silently loses a video.
 *
 * The browser still has to initiate each file transfer (an attachment must
 * arrive in a browser response). The client runner asks this module to start
 * one item at a time; that allocates a job through the existing registry and
 * returns its id. The client then dispatches the hidden iframe. No second
 * scheduler or concurrency pool exists here.
 */

import { prisma } from './db';
import { getDownloadJob, getDownloadJobStats, cancelDownloadJob } from './download-jobs';
import type { DownloadJobSnapshot } from './download-jobs';
import { handleCreateDownloadJobRequest } from '@/app/api/download/[videoId]/handler';
import {
  recordDownloadFailure,
  clearDownloadFailure,
  countUndownloadedForVideos,
  getUndownloadedVideoIds,
} from './undownloaded';
import { MEGA_ACCOUNT_STATUSES } from './megaAccounts';

export type DownloadBatchSource = 'watchlist' | 'undownloaded' | 'videos';
export type DownloadBatchStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'completed_with_errors'
  | 'cancelled';
export type DownloadBatchItemStatus =
  | 'pending'
  | 'queued'
  | 'downloading'
  | 'completed'
  | 'failed'
  | 'cancelled';

const ACTIVE_ITEM_STATUSES: DownloadBatchItemStatus[] = ['pending', 'queued', 'downloading'];
const TERMINAL_BATCH_STATUSES: DownloadBatchStatus[] = [
  'completed',
  'completed_with_errors',
  'cancelled',
];
const BATCH_RETENTION_MS = 30 * 24 * 60 * 60_000;
const STALE_BATCH_MS = 7 * 24 * 60 * 60_000;
const STALE_CLAIM_MS = 2 * 60_000;
const MAX_BATCH_VIDEOS = 2_000;
const SWEEP_LIMIT = 100;
// A browser refresh/navigation aborts in-flight attachment responses. Treat a
// client-side cancel as resumable (the user did not press "Cancel batch")
// rather than losing that video, but cap automatic re-queues so a browser
// that keeps severing the stream cannot loop forever.
const MAX_CLIENT_RESUME_ATTEMPTS = 3;

export class DownloadBatchError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'DownloadBatchError';
    this.status = status;
  }
}

export interface DownloadBatchCounts {
  pending: number;
  queued: number;
  downloading: number;
  completed: number;
  failed: number;
  cancelled: number;
  terminal: number;
  /** Terminal items / total, integer percent (0..100). */
  progress: number;
}

export interface DownloadBatchItemView {
  id: number;
  videoId: number;
  videoSlug: string | null;
  title: string;
  thumbnail: string | null;
  position: number;
  status: DownloadBatchItemStatus;
  jobId: string | null;
  progress: number | null;
  bytesSent: number;
  bytesTotal: number | null;
  error: string | null;
  attempts: number;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface DownloadBatchView {
  id: number;
  source: DownloadBatchSource;
  status: DownloadBatchStatus;
  total: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  counts: DownloadBatchCounts;
  items: DownloadBatchItemView[];
  current: DownloadBatchItemView | null;
  /** Failed items currently present in the persistent Undownloaded list. */
  undownloaded: number;
  /** Server download concurrency cap (existing configuration, not a new pool). */
  limit: number;
  /** Global active transfers right now (individual + batch). */
  active: number;
}

export function batchJobScope(batchId: number): string {
  return `batch:${batchId}`;
}

export function isBatchTerminal(status: string): boolean {
  return terminalBatchStatus(status);
}

function activeItemStatus(status: string): status is DownloadBatchItemStatus {
  return (ACTIVE_ITEM_STATUSES as string[]).includes(status);
}

function terminalBatchStatus(status: string): status is DownloadBatchStatus {
  return (TERMINAL_BATCH_STATUSES as string[]).includes(status);
}

function itemStatusFromJob(job: DownloadJobSnapshot): DownloadBatchItemStatus {
  if (job.status === 'running') return 'downloading';
  if (job.status === 'queued') return 'queued';
  return job.status;
}

function isClientCancellation(job: DownloadJobSnapshot): boolean {
  return /client (stopped|disconnected)/i.test(job.error ?? '');
}

function normalizeVideoIds(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const value of raw) {
    const id = typeof value === 'number' ? value : Number(value);
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function sameIdSet(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort((x, y) => x - y);
  const right = [...b].sort((x, y) => x - y);
  return left.every((value, index) => value === right[index]);
}

/**
 * Opportunistic cleanup (no background scheduler):
 *   - terminal batches older than 30 days are deleted;
 *   - abandoned queued/running batches older than 7 days are cancelled.
 */
export async function sweepDownloadBatches(now = new Date()): Promise<void> {
  await prisma.downloadBatch.deleteMany({
    where: {
      status: { in: TERMINAL_BATCH_STATUSES },
      finishedAt: { lte: new Date(now.getTime() - BATCH_RETENTION_MS) },
    },
  });

  const stale = await prisma.downloadBatch.findMany({
    where: {
      status: { in: ['queued', 'running'] },
      updatedAt: { lte: new Date(now.getTime() - STALE_BATCH_MS) },
    },
    select: { id: true },
    take: SWEEP_LIMIT,
  });
  if (stale.length === 0) return;
  const ids = stale.map((row) => row.id);
  await prisma.downloadBatchItem.updateMany({
    where: { batchId: { in: ids }, status: { in: ACTIVE_ITEM_STATUSES } },
    data: {
      status: 'cancelled',
      error: 'Batch expired before it finished.',
      finishedAt: now,
    },
  });
  await prisma.downloadBatch.updateMany({
    where: { id: { in: ids }, status: { in: ['queued', 'running'] } },
    data: { status: 'cancelled', finishedAt: now },
  });
}

async function resolveSourceVideoIds(
  userId: string,
  source: DownloadBatchSource,
  videoIds: number[],
): Promise<number[]> {
  if (source === 'watchlist') {
    const rows = await prisma.watchlistItem.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { videoId: true },
      take: MAX_BATCH_VIDEOS,
    });
    return rows.map((row) => row.videoId);
  }

  if (source === 'undownloaded') {
    return getUndownloadedVideoIds(userId, videoIds.length > 0 ? videoIds : undefined);
  }

  // Explicit selection: only videos visible to this user (own account videos
  // or the public catalog), exactly like Watchlist membership checks.
  if (videoIds.length === 0) return [];
  const rows = await prisma.video.findMany({
    where: {
      id: { in: videoIds.slice(0, MAX_BATCH_VIDEOS) },
      OR: [
        {
          megaAccount: {
            userId,
            status: { not: MEGA_ACCOUNT_STATUSES.DISCONNECTED },
          },
        },
        { ownerUserId: userId },
        { megaAccountId: null, ownerUserId: null },
      ],
    },
    select: { id: true },
  });
  const allowed = new Set(rows.map((row) => row.id));
  return videoIds.filter((id) => allowed.has(id)).slice(0, MAX_BATCH_VIDEOS);
}

async function loadBatchWithItems(userId: string, batchId: number) {
  return prisma.downloadBatch.findFirst({
    where: { id: batchId, userId },
    include: {
      items: {
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        include: {
          video: { select: { slug: true, title: true, thumbnail: true } },
        },
      },
    },
  });
}

type LoadedBatch = NonNullable<Awaited<ReturnType<typeof loadBatchWithItems>>>;
type LoadedItem = LoadedBatch['items'][number];

function buildCounts(items: Array<{ status: string }>): DownloadBatchCounts {
  const counts: DownloadBatchCounts = {
    pending: 0,
    queued: 0,
    downloading: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    terminal: 0,
    progress: 0,
  };
  for (const item of items) {
    if (item.status === 'pending') counts.pending++;
    else if (item.status === 'queued') counts.queued++;
    else if (item.status === 'downloading') counts.downloading++;
    else if (item.status === 'completed') counts.completed++;
    else if (item.status === 'failed') counts.failed++;
    else if (item.status === 'cancelled') counts.cancelled++;
  }
  counts.terminal = counts.completed + counts.failed + counts.cancelled;
  counts.progress =
    items.length === 0 ? 100 : Math.floor((counts.terminal / items.length) * 100);
  return counts;
}

function desiredBatchStatus(
  batch: { status: string; startedAt: Date | null },
  counts: DownloadBatchCounts,
): DownloadBatchStatus {
  if (batch.status === 'cancelled') return 'cancelled';
  if (counts.pending + counts.queued + counts.downloading > 0) {
    return batch.status === 'queued' && batch.startedAt === null ? 'queued' : 'running';
  }
  if (counts.failed > 0) return 'completed_with_errors';
  if (counts.cancelled > 0) return 'completed_with_errors';
  return 'completed';
}

/**
 * Reconcile durable item rows with the process-local job registry. This is
 * the only place that observes terminal job states for a batch. It is
 * idempotent: repeated polls update only on transitions, and failed-attempt
 * recording is keyed by job id so attempts cannot inflate.
 */
async function syncBatch(userId: string, batch: LoadedBatch): Promise<void> {
  if (terminalBatchStatus(batch.status)) return;

  const now = new Date();
  const changedItems: LoadedItem[] = [];

  for (const item of batch.items) {
    if (!activeItemStatus(item.status)) continue;

    if (item.jobId) {
      const job = getDownloadJob(item.jobId, userId);
      if (!job) {
        // A restart (or terminal retention) removed the in-memory transfer.
        // Never leave a stale `downloading` row: account for it as failed.
        item.status = 'failed';
        item.error = 'The download was interrupted by a server restart. Retry it.';
        item.finishedAt = now;
        changedItems.push(item);
        await recordDownloadFailure({
          userId,
          videoId: item.videoId,
          title: item.video.title,
          thumbnail: item.video.thumbnail,
          reason: item.error,
          attemptId: `job:${item.jobId}`,
        }).catch(() => {});
        continue;
      }

      const mapped = itemStatusFromJob(job);
      // Refresh/navigation aborts the hidden iframe. Requeue (bounded) so the
      // next runner can finish the video instead of treating a page refresh as
      // a permanent cancellation. Explicit batch cancel is handled earlier
      // because the batch row is already terminal.
      if (
        mapped === 'cancelled' &&
        isClientCancellation(job) &&
        item.attempts < MAX_CLIENT_RESUME_ATTEMPTS
      ) {
        item.status = 'pending';
        item.jobId = null;
        item.error = null;
        item.finishedAt = null;
        changedItems.push(item);
        continue;
      }
      if (mapped !== item.status) {
        item.status = mapped;
        item.error = mapped === 'failed' ? job.error ?? 'Download failed.' : null;
        item.finishedAt =
          mapped === 'completed' || mapped === 'failed' || mapped === 'cancelled'
            ? new Date(job.finishedAt ?? Date.now())
            : null;
        if (mapped === 'completed') item.finishedAt = item.finishedAt ?? now;
        changedItems.push(item);

        if (mapped === 'completed') {
          await clearDownloadFailure(userId, item.videoId).catch(() => {});
        } else if (mapped === 'failed') {
          await recordDownloadFailure({
            userId,
            videoId: item.videoId,
            title: item.video.title,
            thumbnail: item.video.thumbnail,
            reason: item.error ?? 'Download failed.',
            attemptId: `job:${item.jobId}`,
          }).catch(() => {});
        }
      }
      continue;
    }

    // A start claim that never produced a job (crashed tab/process). Reset it
    // so a still-open runner can retry instead of leaving it stuck forever.
    if (item.status === 'queued' && now.getTime() - item.updatedAt.getTime() > STALE_CLAIM_MS) {
      item.status = 'pending';
      item.error = null;
      changedItems.push(item);
    }
  }

  if (changedItems.length > 0) {
    // Bound concurrent DB work for a large batch and make each write
    // conditional: a concurrent cancellation must win over a late poll.
    let missedWrite = false;
    for (let offset = 0; offset < changedItems.length; offset += 25) {
      const results = await Promise.all(
        changedItems.slice(offset, offset + 25).map((item) =>
          prisma.downloadBatchItem.updateMany({
            where: { id: item.id, status: { in: ACTIVE_ITEM_STATUSES } },
            data: {
              status: item.status,
              jobId: item.jobId,
              error: item.error,
              finishedAt: item.finishedAt,
            },
          }),
        ),
      );
      if (results.some((result) => result.count === 0)) missedWrite = true;
    }
    if (missedWrite) {
      // Another poll or a cancellation changed a row first. Drop the stale
      // in-memory snapshot so the returned view never shows an active/pending
      // item on a batch that already reached a terminal state.
      const fresh = await loadBatchWithItems(userId, batch.id);
      if (fresh) {
        batch.items = fresh.items;
        batch.status = fresh.status as DownloadBatchStatus;
        batch.finishedAt = fresh.finishedAt;
        return;
      }
    }
  }

  const counts = buildCounts(batch.items);
  const nextStatus = desiredBatchStatus(batch, counts);
  const nextFinished = nextStatus !== 'queued' && nextStatus !== 'running' ? (batch.finishedAt ?? now) : null;
  if (nextStatus !== batch.status || nextFinished !== batch.finishedAt) {
    const updated = await prisma.downloadBatch.updateMany({
      where: { id: batch.id, status: { in: ['queued', 'running'] } },
      data: { status: nextStatus, finishedAt: nextFinished },
    });
    if (updated.count > 0) {
      batch.status = nextStatus;
      batch.finishedAt = nextFinished;
    } else {
      // A cancellation won the race while this poll was reconciling.
      const current = await prisma.downloadBatch.findUnique({
        where: { id: batch.id },
        select: { status: true, finishedAt: true },
      });
      if (current) {
        batch.status = current.status as DownloadBatchStatus;
        batch.finishedAt = current.finishedAt;
      }
    }
  }
}

function itemView(
  item: LoadedItem,
  job: DownloadJobSnapshot | null,
): DownloadBatchItemView {
  return {
    id: item.id,
    videoId: item.videoId,
    videoSlug: item.video.slug ?? null,
    title: item.video.title ?? item.video.slug ?? `Video ${item.videoId}`,
    thumbnail: item.video.thumbnail ?? null,
    position: item.position,
    status: item.status as DownloadBatchItemStatus,
    jobId: item.jobId,
    progress: job?.progress ?? (item.status === 'completed' ? 100 : null),
    bytesSent: job?.bytesSent ?? 0,
    bytesTotal: job?.bytesTotal ?? null,
    error: item.error,
    attempts: item.attempts,
    startedAt: item.startedAt?.toISOString() ?? null,
    finishedAt: item.finishedAt?.toISOString() ?? null,
  };
}

async function toBatchView(batch: LoadedBatch): Promise<DownloadBatchView> {
  const items = batch.items.map((item) => {
    const job = item.jobId ? getDownloadJob(item.jobId, batch.userId) : null;
    return itemView(item, job);
  });
  const counts = buildCounts(batch.items);
  const stats = getDownloadJobStats();
  const failedIds = items.filter((item) => item.status === 'failed').map((item) => item.videoId);
  const undownloaded = await countUndownloadedForVideos(batch.userId, failedIds).catch(() => 0);
  const current =
    items.find((item) => item.status === 'downloading') ??
    items.find((item) => item.status === 'queued') ??
    items.find((item) => item.status === 'pending') ??
    null;
  return {
    id: batch.id,
    source: batch.source as DownloadBatchSource,
    status: batch.status as DownloadBatchStatus,
    total: batch.total,
    createdAt: batch.createdAt.toISOString(),
    startedAt: batch.startedAt?.toISOString() ?? null,
    finishedAt: batch.finishedAt?.toISOString() ?? null,
    counts,
    items,
    current,
    undownloaded,
    limit: stats.limit,
    active: stats.active,
  };
}

/**
 * Create a durable batch for every selected video. Duplicate requests with
 * the same source and the exact same video set return the active batch
 * instead of creating a second one.
 */
export async function createDownloadBatch(
  userId: string,
  source: DownloadBatchSource,
  rawVideoIds: unknown = [],
): Promise<{ batch: DownloadBatchView; created: boolean }> {
  if (source !== 'watchlist' && source !== 'undownloaded' && source !== 'videos') {
    throw new DownloadBatchError(400, 'Invalid batch source.');
  }
  const requestedIds = source === 'watchlist' ? [] : normalizeVideoIds(rawVideoIds);
  if (source === 'videos' && requestedIds.length === 0) {
    throw new DownloadBatchError(400, 'Select at least one video.');
  }
  if (requestedIds.length > MAX_BATCH_VIDEOS) {
    throw new DownloadBatchError(413, `A batch can contain at most ${MAX_BATCH_VIDEOS} videos.`);
  }

  await sweepDownloadBatches();
  const videoIds = await resolveSourceVideoIds(userId, source, requestedIds);
  if (videoIds.length === 0) {
    throw new DownloadBatchError(400, 'No downloadable videos were selected.');
  }
  if (videoIds.length > MAX_BATCH_VIDEOS) {
    throw new DownloadBatchError(413, `A batch can contain at most ${MAX_BATCH_VIDEOS} videos.`);
  }

  const active = await prisma.downloadBatch.findMany({
    where: { userId, status: { in: ['queued', 'running'] } },
    include: { items: { select: { videoId: true } } },
    orderBy: { createdAt: 'desc' },
    take: 20,
  });
  for (const existing of active) {
    if (
      existing.source === source &&
      sameIdSet(existing.items.map((item) => item.videoId), videoIds)
    ) {
      const loaded = await loadBatchWithItems(userId, existing.id);
      if (loaded) {
        await syncBatch(userId, loaded);
        const fresh = (await loadBatchWithItems(userId, existing.id)) ?? loaded;
        return { batch: await toBatchView(fresh), created: false };
      }
    }
  }

  const created = await prisma.$transaction(async (tx) => {
    // Serialize concurrent create requests for this user. Without this, two
    // tabs posting the identical batch would both pass the active-set check
    // and create duplicate jobs for every video. The advisory lock is
    // transaction-scoped, so it disappears on commit/rollback.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`download-batch:${userId}`}))::text AS lock`;

    const racedActive = await tx.downloadBatch.findMany({
      where: { userId, status: { in: ['queued', 'running'] } },
      include: { items: { select: { videoId: true } } },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    for (const existing of racedActive) {
      if (
        existing.source === source &&
        sameIdSet(existing.items.map((item) => item.videoId), videoIds)
      ) {
        return { existingId: existing.id as number, createdId: null as number | null };
      }
    }

    const batch = await tx.downloadBatch.create({
      data: { userId, source, status: 'queued', total: videoIds.length },
      select: { id: true },
    });
    await tx.downloadBatchItem.createMany({
      data: videoIds.map((videoId, position) => ({
        batchId: batch.id,
        videoId,
        position,
        status: 'pending',
      })),
    });
    return { existingId: null as number | null, createdId: batch.id as number | null };
  });

  if (created.existingId !== null) {
    const loaded = await loadBatchWithItems(userId, created.existingId);
    if (!loaded) throw new DownloadBatchError(500, 'Could not load the existing batch.');
    await syncBatch(userId, loaded);
    const fresh = (await loadBatchWithItems(userId, created.existingId)) ?? loaded;
    return { batch: await toBatchView(fresh), created: false };
  }

  if (created.createdId === null) throw new DownloadBatchError(500, 'Could not create the batch.');
  const loaded = await loadBatchWithItems(userId, created.createdId);
  if (!loaded) throw new DownloadBatchError(500, 'Could not load the new batch.');
  return { batch: await toBatchView(loaded), created: true };
}

export async function listDownloadBatches(
  userId: string,
  activeOnly = false,
): Promise<DownloadBatchView[]> {
  await sweepDownloadBatches();
  const rows = await prisma.downloadBatch.findMany({
    where: {
      userId,
      ...(activeOnly ? { status: { in: ['queued', 'running'] } } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: activeOnly ? 5 : 20,
    select: { id: true },
  });
  const views: DownloadBatchView[] = [];
  for (const row of rows) {
    const loaded = await loadBatchWithItems(userId, row.id);
    if (!loaded) continue;
    await syncBatch(userId, loaded);
    views.push(await toBatchView(loaded));
  }
  return views;
}

export async function getDownloadBatch(
  userId: string,
  batchId: number,
): Promise<DownloadBatchView | null> {
  const loaded = await loadBatchWithItems(userId, batchId);
  if (!loaded) return null;
  await syncBatch(userId, loaded);
  return toBatchView(loaded);
}

/** Mark a queued batch as started. Idempotent. */
export async function startDownloadBatch(
  userId: string,
  batchId: number,
): Promise<DownloadBatchView | null> {
  const batch = await prisma.downloadBatch.findFirst({
    where: { id: batchId, userId },
    select: { id: true, status: true },
  });
  if (!batch) return null;
  if (batch.status === 'queued') {
    // Conditional: a concurrent cancel must not be overwritten by a late
    // start. If cancel won, getDownloadBatch() below returns `cancelled`.
    await prisma.downloadBatch.updateMany({
      where: { id: batch.id, userId, status: 'queued' },
      data: { status: 'running', startedAt: new Date() },
    });
  }
  return getDownloadBatch(userId, batchId);
}

/**
 * Cancel a batch. Only jobs whose scope is exactly this batch are aborted;
 * individual downloads (and other batches) can never be cancelled by this.
 */
export async function cancelDownloadBatch(
  userId: string,
  batchId: number,
): Promise<DownloadBatchView | null> {
  const batch = await prisma.downloadBatch.findFirst({
    where: { id: batchId, userId },
    select: { id: true, status: true },
  });
  if (!batch) return null;
  if (terminalBatchStatus(batch.status)) {
    // Cancelling a finished batch must never rewrite completed/with-errors
    // history into "cancelled".
    return getDownloadBatch(userId, batchId);
  }

  const now = new Date();
  // Mark the batch terminal FIRST. Any in-flight item start will observe
  // this after creating its job and release that scoped job.
  await prisma.downloadBatch.update({
    where: { id: batchId },
    data: { status: 'cancelled', finishedAt: now },
  });

  // Re-read item rows AFTER marking the batch terminal. An item start that
  // attached its job between the initial request and the update above is
  // invisible to a pre-update snapshot; this fresh read catches it and
  // aborts the scoped job.
  const items = await prisma.downloadBatchItem.findMany({
    where: { batchId },
    select: { id: true, jobId: true, status: true },
  });
  const scope = batchJobScope(batchId);
  for (const item of items) {
    if (!activeItemStatus(item.status) || !item.jobId) continue;
    const job = getDownloadJob(item.jobId, userId);
    if (job && job.scope === scope) {
      cancelDownloadJob(item.jobId, 'Batch cancelled.');
    }
  }

  await prisma.downloadBatchItem.updateMany({
    where: { batchId, status: { in: ACTIVE_ITEM_STATUSES } },
    data: { status: 'cancelled', error: 'Batch cancelled.', finishedAt: now },
  });

  return getDownloadBatch(userId, batchId);
}

export type StartBatchItemResult =
  | { kind: 'started'; item: DownloadBatchItemView; job: DownloadJobSnapshot }
  | { kind: 'existing'; item: DownloadBatchItemView; job: DownloadJobSnapshot }
  | { kind: 'failed'; item: DownloadBatchItemView }
  | { kind: 'finished'; item: DownloadBatchItemView }
  | { kind: 'busy'; item: DownloadBatchItemView; message: string }
  | { kind: 'transient'; item: DownloadBatchItemView; message: string; retryAfterSeconds: number }
  | { kind: 'not-found' };

interface StartItemContext {
  userId: string;
  batchId: number;
  itemId: number;
}

async function loadStartItem(context: StartItemContext) {
  return prisma.downloadBatchItem.findFirst({
    where: { id: context.itemId, batchId: context.batchId, batch: { userId: context.userId } },
    include: { video: { select: { slug: true, title: true, thumbnail: true } } },
  });
}

/**
 * A batch can be cancelled while an item start is creating/settling a job.
 * Detect that and make cancellation win: release the scoped job (never an
 * individual one) and mark the item cancelled. Returns null when the batch
 * is still active.
 */
async function cancelItemIfBatchEnded(
  context: StartItemContext,
  itemId: number,
  jobId?: string,
): Promise<LoadedItem | null> {
  const live = await prisma.downloadBatch.findFirst({
    where: { id: context.batchId, userId: context.userId },
    select: { status: true },
  });
  if (live && !terminalBatchStatus(live.status)) return null;

  if (jobId) {
    const job = getDownloadJob(jobId, context.userId);
    if (job && job.scope === batchJobScope(context.batchId)) {
      cancelDownloadJob(jobId, 'Batch cancelled.');
    }
  }

  return prisma.downloadBatchItem.update({
    where: { id: itemId },
    data: {
      status: 'cancelled',
      ...(jobId ? { jobId } : {}),
      error: 'Batch cancelled.',
      finishedAt: new Date(),
    },
    include: { video: { select: { slug: true, title: true, thumbnail: true } } },
  });
}

/**
 * Create (or attach) a download job for one batch item, using the existing
 * `/api/download` POST pathway. Concurrency is enforced by download-jobs;
 * this function only allocates the one job the browser is about to start.
 */
export async function startDownloadBatchItem(
  context: StartItemContext,
): Promise<StartBatchItemResult> {
  const batch = await prisma.downloadBatch.findFirst({
    where: { id: context.batchId, userId: context.userId },
    select: { id: true, status: true, startedAt: true },
  });
  if (!batch) return { kind: 'not-found' };
  if (terminalBatchStatus(batch.status)) {
    const item = await loadStartItem(context);
    return item ? { kind: 'finished', item: itemView(item, null) } : { kind: 'not-found' };
  }

  if (batch.status === 'queued') {
    // Only promote if the batch is still queued; cancel may have won while
    // this request was being resolved.
    await prisma.downloadBatch.updateMany({
      where: { id: batch.id, userId: context.userId, status: 'queued' },
      data: { status: 'running', startedAt: batch.startedAt ?? new Date() },
    });
  }

  let item = await loadStartItem(context);
  if (!item) return { kind: 'not-found' };

  // Idempotent: a second tab may ask for the same item after the first
  // already allocated a job.
  if (item.jobId) {
    const job = getDownloadJob(item.jobId, context.userId);
    if (job) return { kind: 'existing', item: itemView(item, job), job };
  }
  if (!activeItemStatus(item.status)) {
    return { kind: 'finished', item: itemView(item, null) };
  }
  if (item.status !== 'pending') {
    return {
      kind: 'busy',
      item: itemView(item, null),
      message: 'This item is already being started.',
    };
  }

  // Atomic claim so two tabs/polls cannot both create a job.
  const claimed = await prisma.downloadBatchItem.updateMany({
    where: { id: item.id, batchId: context.batchId, status: 'pending', jobId: null },
    data: { status: 'queued' },
  });
  if (claimed.count === 0) {
    item = await loadStartItem(context);
    if (!item) return { kind: 'not-found' };
    if (item.jobId) {
      const job = getDownloadJob(item.jobId, context.userId);
      if (job) return { kind: 'existing', item: itemView(item, job), job };
    }
    return {
      kind: 'busy',
      item: itemView(item, null),
      message: 'This item is already being started.',
    };
  }

  const response = await handleCreateDownloadJobRequest(
    context.userId,
    String(item.videoId),
    batchJobScope(context.batchId),
  );
  const payload = (await response.json().catch(() => null)) as
    | { job?: DownloadJobSnapshot; created?: boolean; error?: string }
    | null;

  if (!response.ok || !payload?.job?.id) {
    const message = payload?.error ?? 'Could not start this download.';
    // Queue pressure is transient: do NOT permanently fail the video or
    // record it as undownloaded. Reset to pending so the runner can retry.
    if (response.status === 503 || response.status === 429) {
      const retryAfter = Number(response.headers.get('retry-after')) || 15;
      const reset = await prisma.downloadBatchItem.update({
        where: { id: item.id },
        data: { status: 'pending', error: null },
        include: { video: { select: { slug: true, title: true, thumbnail: true } } },
      });
      const ended = await cancelItemIfBatchEnded(context, reset.id);
      if (ended) return { kind: 'finished', item: itemView(ended, null) };
      return {
        kind: 'transient',
        item: itemView(reset, null),
        message,
        retryAfterSeconds: Math.max(1, Math.min(300, retryAfter)),
      };
    }

    const failed = await prisma.downloadBatchItem.update({
      where: { id: item.id },
      data: {
        status: 'failed',
        error: message,
        attempts: { increment: 1 },
        finishedAt: new Date(),
      },
      include: { video: { select: { slug: true, title: true, thumbnail: true } } },
    });
    const ended = await cancelItemIfBatchEnded(context, failed.id);
    if (ended) return { kind: 'finished', item: itemView(ended, null) };
    await recordDownloadFailure({
      userId: context.userId,
      videoId: failed.videoId,
      title: failed.video.title,
      thumbnail: failed.video.thumbnail,
      reason: message,
      attemptId: `preflight:${failed.id}:${failed.attempts}`,
    }).catch(() => {});
    await refreshBatchStatus(context.userId, context.batchId);
    return { kind: 'failed', item: itemView(failed, null) };
  }

  // The batch may have been cancelled while the job was being created.
  const liveBatch = await prisma.downloadBatch.findFirst({
    where: { id: context.batchId, userId: context.userId },
    select: { status: true },
  });
  if (!liveBatch || terminalBatchStatus(liveBatch.status)) {
    if (payload.job.scope === batchJobScope(context.batchId)) {
      cancelDownloadJob(payload.job.id, 'Batch was cancelled.');
    }
    const cancelled = await prisma.downloadBatchItem.update({
      where: { id: item.id },
      data: { status: 'cancelled', jobId: payload.job.id, error: 'Batch cancelled.', finishedAt: new Date() },
      include: { video: { select: { slug: true, title: true, thumbnail: true } } },
    });
    return { kind: 'finished', item: itemView(cancelled, null) };
  }

  const updated = await prisma.downloadBatchItem.update({
    where: { id: item.id },
    data: {
      jobId: payload.job.id,
      status: itemStatusFromJob(payload.job),
      attempts: { increment: 1 },
      startedAt: new Date(),
      error: null,
    },
    include: { video: { select: { slug: true, title: true, thumbnail: true } } },
  });
  // Re-check after attaching the job id: a cancellation that started just
  // before this write would otherwise leave a live transfer inside a
  // cancelled batch.
  const ended = await cancelItemIfBatchEnded(context, updated.id, payload.job.id);
  if (ended) return { kind: 'finished', item: itemView(ended, null) };
  return {
    kind: 'started',
    item: itemView(updated, payload.job),
    job: payload.job,
  };
}

async function refreshBatchStatus(userId: string, batchId: number): Promise<void> {
  const loaded = await loadBatchWithItems(userId, batchId);
  if (!loaded) return;
  await syncBatch(userId, loaded);
}
