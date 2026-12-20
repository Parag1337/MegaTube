/**
 * In-process lifecycle registry for original-file downloads.
 *
 * Why in-memory: the download byte stream itself is still a direct MEGA ->
 * browser response. Persisting job rows would add a schema change and a
 * second source of truth for a transfer that cannot survive a server
 * restart anyway (the HTTP response dies with the process). The registry
 * gives every accepted download a bounded, observable lifecycle while the
 * process is alive:
 *
 *   queued -> running -> completed | failed | cancelled
 *
 * Responsibilities:
 *   - bounded concurrency (MAX_CONCURRENT_DOWNLOADS, default 2) so a burst
 *     of downloads cannot starve playback or saturate MEGA/FFmpeg;
 *   - a bounded wait queue with a start deadline (a job whose browser GET
 *     never arrives settles instead of hanging forever);
 *   - dedupe of tracked POST jobs per (user, video) while one is active;
 *   - truthful byte progress and terminal states with sanitized messages;
 *   - cancellation that aborts the upstream stream and releases the slot;
 *   - automatic retention/pruning.
 *
 * Public snapshots never include the AbortController, session material or
 * any other credential-bearing object.
 */

import { randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';

export type DownloadJobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface DownloadJobSnapshot {
  id: string;
  videoId: number;
  filename: string;
  status: DownloadJobStatus;
  /**
   * Caller scope: `single` for a normal/manual download, `batch:<id>` for a
   * Watchlist/Undownloaded batch item. Dedupe is scoped so a batch can never
   * attach to (and later cancel) an unrelated individual transfer.
   */
  scope: string;
  bytesTotal: number | null;
  bytesSent: number;
  /** Integer percent 0..100, null while the total size is still unknown. */
  progress: number | null;
  /** 1-based position in the wait queue, null when not queued. */
  queuePosition: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
}

export interface DownloadLease {
  job: DownloadJobSnapshot;
  /** Internal cancellation signal (job DELETE, runtime limit, failure). */
  signal: AbortSignal;
}

export type DownloadJobErrorCode =
  | 'not-found'
  | 'not-active'
  | 'queue-timeout'
  | 'start-timeout'
  | 'cancelled';

export class DownloadJobError extends Error {
  readonly code: DownloadJobErrorCode;

  constructor(code: DownloadJobErrorCode, message: string) {
    super(message);
    this.name = 'DownloadJobError';
    this.code = code;
  }
}

export class DownloadQueueFullError extends Error {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds = 30) {
    super('Too many downloads are queued. Try again shortly.');
    this.name = 'DownloadQueueFullError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface CreateDownloadJobInput {
  videoId: number;
  userId: string;
  filename: string;
  bytesTotal: number | null;
  /**
   * Caller scope. Tracked jobs dedupe per (user, video, scope) while
   * queued/running. Raw GET requests pass `dedupe: false` so two deliberate
   * direct downloads stay independent.
   */
  scope?: string;
  dedupe?: boolean;
}

interface Waiter {
  job: InternalJob;
  resolve: (lease: DownloadLease) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout | null;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | null;
}

interface InternalJob extends DownloadJobSnapshot {
  userId: string;
  controller: AbortController;
  heldSlot: boolean;
  waiting: boolean;
  waiter: Waiter | null;
  startTimer: NodeJS.Timeout | null;
  runtimeTimer: NodeJS.Timeout | null;
}

const jobs = new Map<string, InternalJob>();
const waiters: Waiter[] = [];
let activeCount = 0;
let maxActiveObserved = 0;
let maxActiveOverride: number | null = null;

const DEFAULT_MAX_ACTIVE = 2;
const DEFAULT_MAX_QUEUED = 32;
const DEFAULT_START_DEADLINE_MS = 2 * 60_000;
const DEFAULT_QUEUE_TIMEOUT_MS = 2 * 60 * 60_000;
const DEFAULT_MAX_RUNTIME_MS = 12 * 60 * 60_000;
const TERMINAL_RETENTION_MS = 30 * 60_000;
const MAX_SNAPSHOT_JOBS = 200;

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function maxActive(): number {
  if (maxActiveOverride !== null) return maxActiveOverride;
  return envInt('MAX_CONCURRENT_DOWNLOADS', DEFAULT_MAX_ACTIVE, 1, 8);
}

function maxQueued(): number {
  return envInt('MAX_QUEUED_DOWNLOADS', DEFAULT_MAX_QUEUED, 1, 200);
}

function maxPendingPerUser(): number {
  return envInt('MAX_CONCURRENT_DOWNLOADS_PER_USER', 10, 1, 50);
}

function startDeadlineMs(): number {
  return envInt('DOWNLOAD_START_DEADLINE_MS', DEFAULT_START_DEADLINE_MS, 1_000, 30 * 60_000);
}

function queueTimeoutMs(): number {
  return envInt('DOWNLOAD_QUEUE_TIMEOUT_MS', DEFAULT_QUEUE_TIMEOUT_MS, 5_000, 12 * 60 * 60_000);
}

function maxRuntimeMs(): number {
  return envInt('DOWNLOAD_MAX_RUNTIME_MS', DEFAULT_MAX_RUNTIME_MS, 60_000, 24 * 60 * 60_000);
}

function unref(timer: NodeJS.Timeout | null): void {
  if (timer && typeof timer.unref === 'function') timer.unref();
}

function clearJobTimers(job: InternalJob): void {
  if (job.startTimer) clearTimeout(job.startTimer);
  if (job.runtimeTimer) clearTimeout(job.runtimeTimer);
  job.startTimer = null;
  job.runtimeTimer = null;
}

function isTerminal(status: DownloadJobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function progressOf(bytesSent: number, bytesTotal: number | null): number | null {
  if (bytesTotal === null || bytesTotal <= 0) return null;
  if (bytesSent >= bytesTotal) return 100;
  return Math.max(0, Math.min(100, Math.floor((bytesSent / bytesTotal) * 100)));
}

function snapshot(job: InternalJob): DownloadJobSnapshot {
  return {
    id: job.id,
    videoId: job.videoId,
    filename: job.filename,
    status: job.status,
    scope: job.scope,
    bytesTotal: job.bytesTotal,
    bytesSent: job.bytesSent,
    progress: progressOf(job.bytesSent, job.bytesTotal),
    queuePosition:
      job.status === 'queued'
        ? waiters.findIndex((w) => w.job === job) + 1 || null
        : null,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    error: job.error,
  };
}

function rejectWaiter(waiter: Waiter, err: Error): void {
  if (waiter.timer) clearTimeout(waiter.timer);
  waiter.timer = null;
  if (waiter.job.waiter === waiter) {
    waiter.job.waiter = null;
    waiter.job.waiting = false;
  }
  if (waiter.signal && waiter.onAbort) {
    waiter.signal.removeEventListener('abort', waiter.onAbort);
  }
  waiter.onAbort = null;
  const index = waiters.indexOf(waiter);
  if (index >= 0) waiters.splice(index, 1);
  waiter.reject(err);
}

function finishJob(job: InternalJob, status: DownloadJobStatus, error: string | null): void {
  if (isTerminal(job.status)) return;
  job.status = status;
  job.error = error;
  job.finishedAt = Date.now();
  clearJobTimers(job);

  // A job can only be cancelled/timed-out while still waiting.
  if (job.waiter) {
    const waiter = job.waiter;
    job.waiter = null;
    job.waiting = false;
    rejectWaiter(
      waiter,
      new DownloadJobError(
        status === 'cancelled' ? 'cancelled' : 'queue-timeout',
        error ?? 'The download did not start.',
      ),
    );
  }

  const wasHeld = job.heldSlot;
  job.heldSlot = false;
  if (wasHeld) {
    activeCount = Math.max(0, activeCount - 1);
    drain();
  }

  // Guarantee eventual removal even if no further request ever calls
  // prune(); `unref` keeps tests/server shutdown from waiting on it.
  const cleanup = setTimeout(() => {
    const current = jobs.get(job.id);
    if (current && isTerminal(current.status)) jobs.delete(job.id);
  }, TERMINAL_RETENTION_MS + 1_000);
  unref(cleanup);
}

function drain(): void {
  const limit = maxActive();
  while (activeCount < limit && waiters.length > 0) {
    const waiter = waiters[0];
    if (waiter.job.status !== 'queued') {
      waiters.shift();
      // A waiter left behind by an inconsistent grant must never be dropped
      // silently: its HTTP handler would otherwise hang until the client
      // timeout. Reject it exactly once.
      rejectWaiter(
        waiter,
        new DownloadJobError('not-active', 'This download is no longer active.'),
      );
      continue;
    }
    waiters.shift();
    grant(waiter);
  }
}

function grant(waiter: Waiter): void {
  const job = waiter.job;
  if (job.status !== 'queued') {
    rejectWaiter(waiter, new DownloadJobError('not-active', 'This download is no longer active.'));
    return;
  }
  if (waiter.timer) clearTimeout(waiter.timer);
  waiter.timer = null;
  if (waiter.signal && waiter.onAbort) {
    waiter.signal.removeEventListener('abort', waiter.onAbort);
  }
  waiter.onAbort = null;
  job.waiting = false;
  job.waiter = null;
  job.status = 'running';
  job.startedAt = Date.now();
  job.heldSlot = true;
  activeCount++;
  if (activeCount > maxActiveObserved) maxActiveObserved = activeCount;
  if (job.startTimer) clearTimeout(job.startTimer);
  job.startTimer = null;

  // Hard runtime cap: a stuck upstream must not hold a slot forever.
  job.runtimeTimer = setTimeout(() => {
    if (job.status !== 'running') return;
    finishJob(job, 'failed', 'Download exceeded the maximum runtime.');
    try {
      job.controller.abort();
    } catch {
      // already aborted
    }
  }, maxRuntimeMs());
  unref(job.runtimeTimer);

  waiter.resolve({ job: snapshot(job), signal: job.controller.signal });
}

function prune(): void {
  const now = Date.now();

  for (const job of jobs.values()) {
    if (
      job.status === 'queued' &&
      !job.waiting &&
      job.startTimer === null &&
      now - job.createdAt >= startDeadlineMs()
    ) {
      finishJob(job, 'failed', 'The browser never started this download.');
      continue;
    }
    if (isTerminal(job.status) && job.finishedAt !== null) {
      if (now - job.finishedAt > TERMINAL_RETENTION_MS) jobs.delete(job.id);
    }
  }

  // Hard-cap retained terminal jobs; never evict active state.
  if (jobs.size > MAX_SNAPSHOT_JOBS) {
    const terminal = [...jobs.values()]
      .filter((job) => isTerminal(job.status))
      .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    for (const job of terminal) {
      if (jobs.size <= MAX_SNAPSHOT_JOBS) break;
      jobs.delete(job.id);
    }
  }
}

/**
 * Register a download. Returns the existing job (`created: false`) when a
 * tracked job for the same user/video is still queued or running.
 */
export function createDownloadJob(input: CreateDownloadJobInput): {
  job: DownloadJobSnapshot;
  created: boolean;
} {
  prune();

  const scope = input.scope ?? 'single';
  if (input.dedupe !== false) {
    for (const existing of jobs.values()) {
      if (
        existing.userId === input.userId &&
        existing.videoId === input.videoId &&
        existing.scope === scope &&
        !isTerminal(existing.status)
      ) {
        return { job: snapshot(existing), created: false };
      }
    }
  }

  if (activeCount + waiters.length >= maxActive() + maxQueued()) {
    throw new DownloadQueueFullError();
  }

  // Bound ALL non-terminal jobs, including POST-created jobs whose browser
  // GET has not arrived yet (they are not in `waiters` until then).
  let pendingJobs = 0;
  let pendingForUser = 0;
  for (const job of jobs.values()) {
    if (isTerminal(job.status)) continue;
    pendingJobs++;
    if (job.userId === input.userId) pendingForUser++;
  }
  if (pendingJobs >= maxActive() + maxQueued()) {
    throw new DownloadQueueFullError();
  }
  if (pendingForUser >= maxPendingPerUser()) {
    throw new DownloadQueueFullError(15);
  }

  const now = Date.now();
  const job: InternalJob = {
    id: `dl_${randomUUID()}`,
    userId: input.userId,
    videoId: input.videoId,
    filename: input.filename,
    status: 'queued',
    scope,
    bytesTotal: input.bytesTotal,
    bytesSent: 0,
    progress: null,
    queuePosition: null,
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    error: null,
    controller: new AbortController(),
    heldSlot: false,
    waiting: false,
    waiter: null,
    startTimer: null,
    runtimeTimer: null,
  };
  jobs.set(job.id, job);

  // If the browser never issues the GET (popup blocker, iframe failure,
  // navigation), settle the job instead of leaving it queued forever.
  job.startTimer = setTimeout(() => {
    if (job.status === 'queued' && !job.waiting) {
      finishJob(job, 'failed', 'The browser never started this download.');
    }
  }, startDeadlineMs());
  unref(job.startTimer);

  return { job: snapshot(job), created: true };
}

/** Look up a job without leaking another user's job. */
export function getDownloadJob(jobId: string, userId: string): DownloadJobSnapshot | null {
  prune();
  const job = jobs.get(jobId);
  if (!job || job.userId !== userId) return null;
  return snapshot(job);
}

/** Internal lookup for tests/diagnostics; never exposes controller material. */
export function getDownloadJobById(jobId: string): DownloadJobSnapshot | null {
  prune();
  const job = jobs.get(jobId);
  return job ? snapshot(job) : null;
}

/**
 * Wait for a concurrency slot, then transition queued -> running.
 * The returned signal aborts on DELETE/cancel, queue timeout or runtime cap.
 */
export async function beginDownloadJob(
  jobId: string,
  requestSignal?: AbortSignal,
): Promise<DownloadLease> {
  const job = jobs.get(jobId);
  if (!job) throw new DownloadJobError('not-found', 'Download job not found.');
  if (isTerminal(job.status)) {
    throw new DownloadJobError('not-active', 'This download already finished.');
  }
  if (job.status === 'running') {
    throw new DownloadJobError('not-active', 'This download is already running.');
  }
  if (job.waiting || job.waiter) {
    throw new DownloadJobError('not-active', 'This download is already starting.');
  }
  if (requestSignal?.aborted) {
    cancelDownloadJob(jobId, 'The client disconnected before the download started.');
    throw Object.assign(new Error('Download aborted.'), { name: 'AbortError' });
  }

  job.waiting = true;
  if (job.startTimer) {
    clearTimeout(job.startTimer);
    job.startTimer = null;
  }

  return new Promise<DownloadLease>((resolve, reject) => {
    const waiter: Waiter = {
      job,
      resolve,
      reject,
      timer: null,
      signal: requestSignal,
      onAbort: null,
    };
    job.waiter = waiter;

    if (requestSignal) {
      waiter.onAbort = () => {
        // Cancel first (it rejects a queued waiter exactly once); only
        // reject here if cancellation was a no-op because the waiter was
        // already granted/removed.
        if (job.status === 'queued' && job.waiter === waiter) {
          cancelDownloadJob(jobId, 'The client disconnected before the download started.');
        }
        if (job.waiter === waiter) {
          rejectWaiter(
            waiter,
            Object.assign(new Error('Download aborted.'), { name: 'AbortError' }),
          );
        }
      };
      requestSignal.addEventListener('abort', waiter.onAbort, { once: true });
    }

    waiter.timer = setTimeout(() => {
      if (job.status !== 'queued') return;
      finishJob(job, 'failed', 'Timed out waiting for a download slot.');
    }, queueTimeoutMs());
    unref(waiter.timer);

    if (activeCount < maxActive() && waiters.length === 0) {
      grant(waiter);
    } else {
      waiters.push(waiter);
    }
  });
}

export function updateDownloadProgress(jobId: string, bytesSent: number): void {
  const job = jobs.get(jobId);
  if (!job || job.status !== 'running') return;
  if (!Number.isFinite(bytesSent)) return;
  const next = Math.max(job.bytesSent, Math.floor(bytesSent));
  if (next === job.bytesSent) return;
  job.bytesSent = next;
  job.progress = progressOf(next, job.bytesTotal);
}

export function setDownloadJobTotal(jobId: string, bytesTotal: number | null): void {
  const job = jobs.get(jobId);
  if (!job || job.status !== 'running') return;
  job.bytesTotal = bytesTotal;
  job.progress = progressOf(job.bytesSent, job.bytesTotal);
}

export function completeDownloadJob(jobId: string): DownloadJobSnapshot | null {
  const job = jobs.get(jobId);
  if (!job) return null;
  if (job.status === 'running') finishJob(job, 'completed', null);
  return snapshot(job);
}

export function failDownloadJob(jobId: string, message: string): DownloadJobSnapshot | null {
  const job = jobs.get(jobId);
  if (!job) return null;
  if (!isTerminal(job.status)) {
    // Mark terminal first so the abort listener cannot race the state to
    // `cancelled` below.
    finishJob(job, 'failed', message);
    try {
      job.controller.abort();
    } catch {
      // already aborted
    }
  }
  return snapshot(job);
}

/** Idempotent cancellation: queued jobs leave the queue, running jobs abort. */
export function cancelDownloadJob(jobId: string, reason = 'Download cancelled.'): DownloadJobSnapshot | null {
  const job = jobs.get(jobId);
  if (!job) return null;
  if (!isTerminal(job.status)) {
    finishJob(job, 'cancelled', reason);
    try {
      job.controller.abort();
    } catch {
      // already aborted
    }
  }
  return snapshot(job);
}

export interface DownloadJobStats {
  active: number;
  queued: number;
  total: number;
  maxActiveObserved: number;
  limit: number;
}

export function getDownloadJobStats(): DownloadJobStats {
  prune();
  return {
    active: activeCount,
    queued: waiters.length,
    total: jobs.size,
    maxActiveObserved,
    limit: maxActive(),
  };
}

/**
 * Count plaintext bytes as they flow to the client and fail the stream if
 * fewer/more arrive than the advertised Content-Length. This turns a
 * silently truncated upstream into an explicit stream error (the browser
 * keeps the partial file, but the job is honestly terminal `failed`).
 */
export function createByteCounter(
  expectedBytes: number,
  onProgress: (sent: number) => void,
): Transform {
  let sent = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      sent += chunk.length;
      if (sent > expectedBytes) {
        cb(new Error('Upstream sent more bytes than advertised.'));
        return;
      }
      onProgress(sent);
      cb(null, chunk);
    },
    flush(cb) {
      if (sent !== expectedBytes) {
        cb(new Error(`Upstream ended after ${sent} of ${expectedBytes} bytes.`));
        return;
      }
      cb();
    },
  });
}

// ---------------------------------------------------------------------------
// Test hooks. Not used by production code.
// ---------------------------------------------------------------------------

export function __setDownloadConcurrencyForTests(limit: number | null): void {
  maxActiveOverride = limit === null ? null : Math.max(1, Math.floor(limit));
}

export function __resetDownloadJobsForTests(): void {
  for (const job of jobs.values()) {
    clearJobTimers(job);
    try {
      job.controller.abort();
    } catch {
      // ignore
    }
  }
  for (const waiter of [...waiters]) {
    rejectWaiter(waiter, new DownloadJobError('cancelled', 'Test reset.'));
  }
  waiters.length = 0;
  jobs.clear();
  activeCount = 0;
  maxActiveObserved = 0;
  maxActiveOverride = null;
}
