'use client';

/**
 * Client driver for durable batch downloads.
 *
 * This is NOT a second scheduler: every item is allocated by the existing
 * server download registry (`POST /api/download/batches/[id]/items/[id]/start`
 * -> `lib/download-jobs.ts`), which owns the concurrency cap, queue and byte
 * stream. The browser only decides which allocated job to dispatch next,
 * because a file attachment must begin from a browser response.
 *
 * Polling is one request per batch (not one per video) and a batch terminal
 * state always comes from server-confirmed item states.
 */

import {
  dispatchDownload,
  releaseDownloadFrame,
  type DownloadJobView,
} from './downloadClient';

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

export interface DownloadBatchCounts {
  pending: number;
  queued: number;
  downloading: number;
  completed: number;
  failed: number;
  cancelled: number;
  terminal: number;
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
  source: 'watchlist' | 'undownloaded' | 'videos';
  status: DownloadBatchStatus;
  total: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  counts: DownloadBatchCounts;
  items: DownloadBatchItemView[];
  current: DownloadBatchItemView | null;
  undownloaded: number;
  limit: number;
  active: number;
}

export class BatchRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'BatchRequestError';
    this.status = status;
  }
}

async function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

function errorMessage(status: number, body: unknown): string {
  const server = (body as { error?: unknown } | null)?.error;
  if (typeof server === 'string' && server.length > 0) return server;
  if (status === 401) return 'Sign in again to continue.';
  if (status === 404) return 'This download batch is no longer available.';
  if (status === 409) return 'A download is already starting.';
  if (status === 503) return 'The download service is busy; retrying shortly.';
  return 'The download batch request failed.';
}

export function isBatchTerminal(status: DownloadBatchStatus): boolean {
  return status === 'completed' || status === 'completed_with_errors' || status === 'cancelled';
}

export async function createDownloadBatch(
  source: DownloadBatchView['source'],
  videoIds?: number[],
  signal?: AbortSignal,
): Promise<{ batch: DownloadBatchView; created: boolean }> {
  const response = await fetch('/api/download/batches', {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source, videoIds }),
    signal,
  });
  const data = (await readJson(response)) as
    | { batch?: DownloadBatchView; created?: boolean }
    | null;
  if (!response.ok || !data?.batch) {
    throw new BatchRequestError(errorMessage(response.status, data), response.status);
  }
  return { batch: data.batch, created: data.created !== false };
}

export async function fetchDownloadBatch(
  batchId: number,
  signal?: AbortSignal,
): Promise<DownloadBatchView | null> {
  const response = await fetch(`/api/download/batches/${batchId}`, {
    cache: 'no-store',
    signal,
  });
  if (response.status === 404) return null;
  const data = (await readJson(response)) as { batch?: DownloadBatchView } | null;
  if (!response.ok || !data?.batch) {
    throw new BatchRequestError(errorMessage(response.status, data), response.status);
  }
  return data.batch;
}

export async function startDownloadBatch(
  batchId: number,
  signal?: AbortSignal,
): Promise<DownloadBatchView | null> {
  const response = await fetch(`/api/download/batches/${batchId}/start`, {
    method: 'POST',
    cache: 'no-store',
    signal,
  });
  if (response.status === 404) return null;
  const data = (await readJson(response)) as { batch?: DownloadBatchView } | null;
  if (!response.ok || !data?.batch) {
    throw new BatchRequestError(errorMessage(response.status, data), response.status);
  }
  return data.batch;
}

export async function cancelDownloadBatch(
  batchId: number,
  signal?: AbortSignal,
): Promise<DownloadBatchView | null> {
  const response = await fetch(`/api/download/batches/${batchId}`, {
    method: 'DELETE',
    cache: 'no-store',
    signal,
  });
  if (response.status === 404) return null;
  const data = (await readJson(response)) as { batch?: DownloadBatchView } | null;
  if (!response.ok || !data?.batch) {
    throw new BatchRequestError(errorMessage(response.status, data), response.status);
  }
  return data.batch;
}

/** Active batches for this user (used to resume after a page refresh). */
export async function fetchActiveDownloadBatches(
  signal?: AbortSignal,
): Promise<DownloadBatchView[]> {
  const response = await fetch('/api/download/batches?active=1', {
    cache: 'no-store',
    signal,
  });
  const data = (await readJson(response)) as { batches?: DownloadBatchView[] } | null;
  if (!response.ok || !Array.isArray(data?.batches)) return [];
  return data.batches;
}

export type StartBatchItemResult =
  | { kind: 'started'; item: DownloadBatchItemView; job: DownloadJobView }
  | { kind: 'existing'; item: DownloadBatchItemView; job: DownloadJobView }
  | { kind: 'failed'; item: DownloadBatchItemView }
  | { kind: 'finished'; item: DownloadBatchItemView }
  | { kind: 'busy'; item?: DownloadBatchItemView; message: string }
  | {
      kind: 'transient';
      item?: DownloadBatchItemView;
      message: string;
      retryAfterSeconds: number;
    }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string };

export async function startDownloadBatchItem(
  batchId: number,
  itemId: number,
  signal?: AbortSignal,
): Promise<StartBatchItemResult> {
  let response: Response;
  try {
    response = await fetch(`/api/download/batches/${batchId}/items/${itemId}/start`, {
      method: 'POST',
      cache: 'no-store',
      signal,
    });
  } catch {
    return { kind: 'transient', message: 'Could not reach the download service.', retryAfterSeconds: 5 };
  }
  const data = (await readJson(response)) as
    | {
        kind?: string;
        item?: DownloadBatchItemView;
        job?: DownloadJobView;
        error?: string;
      }
    | null;

  if (response.status === 404) return { kind: 'not-found' };
  if (response.status === 503) {
    return {
      kind: 'transient',
      item: data?.item,
      message: errorMessage(503, data),
      retryAfterSeconds: Math.max(
        1,
        Number(response.headers.get('retry-after')) || 15,
      ),
    };
  }
  if (response.status === 409) {
    return { kind: 'busy', item: data?.item, message: errorMessage(409, data) };
  }
  if (!response.ok || !data?.item) {
    return { kind: 'error', message: errorMessage(response.status, data) };
  }
  if (data.kind === 'started' || data.kind === 'existing') {
    if (!data.job) return { kind: 'error', message: 'The server did not return a download job.' };
    return { kind: data.kind, item: data.item, job: data.job };
  }
  if (data.kind === 'failed') return { kind: 'failed', item: data.item };
  if (data.kind === 'finished') return { kind: 'finished', item: data.item };
  if (data.kind === 'busy') return { kind: 'busy', item: data.item, message: 'Already starting.' };
  return { kind: 'error', message: 'Unexpected batch item response.' };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Aborted.'), { name: 'AbortError' }));
      return;
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(Object.assign(new Error('Aborted.'), { name: 'AbortError' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface RunDownloadBatchOptions {
  signal?: AbortSignal;
  /** Batch-status poll interval (one request for the whole batch). */
  intervalMs?: number;
  onUpdate?: (batch: DownloadBatchView) => void;
}

/**
 * Drive one batch to a server-confirmed terminal state.
 *
 * Capacity comes from the server (`limit`/`active`) and local in-flight
 * items; it is never a second independent limit. One failure only marks its
 * own item failed; the loop continues with the rest.
 */
export async function runDownloadBatch(
  batchId: number,
  options: RunDownloadBatchOptions = {},
): Promise<DownloadBatchView | null> {
  const interval = Math.max(750, options.intervalMs ?? 1500);
  const starting = new Set<number>();
  const dispatched = new Set<number>();
  /** Item -> job whose attachment iframe this runner created. */
  const dispatchedJobs = new Map<number, string>();
  const cooldowns = new Map<number, number>();
  let consecutiveErrors = 0;
  let last: DownloadBatchView | null = null;

  for (;;) {
    if (options.signal?.aborted) {
      throw Object.assign(new Error('Aborted.'), { name: 'AbortError' });
    }

    let batch: DownloadBatchView | null;
    try {
      batch = await fetchDownloadBatch(batchId, options.signal);
      consecutiveErrors = 0;
    } catch (err) {
      if (options.signal?.aborted) throw err;
      consecutiveErrors++;
      if (consecutiveErrors >= 5) throw err;
      await sleep(interval, options.signal);
      continue;
    }

    if (!batch) return last;
    last = batch;
    options.onUpdate?.(batch);

    // Frames for terminal items are no longer needed. If an interrupted item
    // was requeued, release the frame this runner created for its OLD job (the
    // server has already cleared item.jobId), so retries do not accumulate
    // hidden iframes. Only jobs this runner dispatched are released; frames
    // owned by another tab or an individual download are untouched.
    for (const item of batch.items) {
      const itemTerminal =
        item.status === 'completed' || item.status === 'failed' || item.status === 'cancelled';
      const ownJobId = dispatchedJobs.get(item.id);
      if (ownJobId) {
        if (itemTerminal || item.status === 'pending' || item.jobId !== ownJobId) {
          releaseDownloadFrame(ownJobId);
          dispatchedJobs.delete(item.id);
        }
      }
      if (item.jobId && itemTerminal && item.jobId !== ownJobId) {
        releaseDownloadFrame(item.jobId);
      }
    }

    // An item can return to `pending` after a transient start error or a
    // refresh-driven cancellation was reconciled. Drop it from the local
    // dispatched set so a still-open runner can retry it. `starting` still
    // prevents duplicate in-flight starts.
    for (const item of batch.items) {
      if (item.status === 'pending') dispatched.delete(item.id);
    }

    if (isBatchTerminal(batch.status)) {
      for (const jobId of dispatchedJobs.values()) releaseDownloadFrame(jobId);
      dispatchedJobs.clear();
      for (const item of batch.items) {
        if (item.jobId) releaseDownloadFrame(item.jobId);
      }
      return batch;
    }

    const now = Date.now();
    const localActive = batch.items.filter(
      (item) => item.status === 'queued' || item.status === 'downloading',
    ).length;
    const capacity = Math.max(
      0,
      Math.min(batch.limit - batch.active, batch.limit - localActive),
    );

    if (capacity > 0) {
      const candidates = batch.items
        .filter(
          (item) =>
            item.status === 'pending' &&
            !starting.has(item.id) &&
            !dispatched.has(item.id) &&
            (cooldowns.get(item.id) ?? 0) <= now,
        )
        .slice(0, capacity);

      for (const item of candidates) {
        starting.add(item.id);
        dispatched.add(item.id);
        void (async () => {
          try {
            const result = await startDownloadBatchItem(batchId, item.id, options.signal);
            if (result.kind === 'started' || result.kind === 'existing') {
              const status = result.job.status;
              const jobAlreadyTerminal =
                status === 'completed' || status === 'failed' || status === 'cancelled';
              // A terminal job (or one already running in another tab) does
              // not need another attachment response. The next poll reconciles
              // its durable item state.
              if (!jobAlreadyTerminal && status !== 'running') {
                dispatchDownload(item.videoId, result.job.id);
                dispatchedJobs.set(item.id, result.job.id);
              }
            } else if (result.kind === 'transient') {
              dispatched.delete(item.id);
              cooldowns.set(item.id, Date.now() + result.retryAfterSeconds * 1000);
            } else if (result.kind === 'busy') {
              dispatched.delete(item.id);
              cooldowns.set(item.id, Date.now() + 2_000);
            } else if (result.kind === 'failed' || result.kind === 'finished') {
              // Server confirmed a terminal item; the next poll reflects it.
            } else if (result.kind === 'error') {
              dispatched.delete(item.id);
              cooldowns.set(item.id, Date.now() + 5_000);
            }
          } catch {
            dispatched.delete(item.id);
            cooldowns.set(item.id, Date.now() + 5_000);
          } finally {
            starting.delete(item.id);
          }
        })();
      }
    }

    await sleep(interval, options.signal);
  }
}
