/**
 * Single shared client entry point for starting an original-file download.
 *
 * Flow (tracked, no blob buffering):
 *   1. per-video in-flight guard: a double-click never creates two jobs;
 *   2. POST /api/download/[videoId] registers a bounded job (cheap DB-only
 *      preflight) and returns its id + queued status;
 *   3. the byte stream is dispatched into a hidden iframe pointed at
 *      GET /api/download/[videoId]?job=<id> - a server error can never
 *      navigate the app away, and the server bounds/de-dupes the transfer;
 *   4. callers that need completion state (Download All) poll
 *      GET /api/download/jobs/[jobId]; a terminal state is backed by the
 *      server's exact-byte/MAC verification, not a timer in the UI.
 *
 * No blob, no client-side memory, no false "completed" claim.
 */

const inflight = new Set<number>();
const frames = new Map<string, HTMLIFrameElement>();

export type DownloadJobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface DownloadJobView {
  id: string;
  videoId: number;
  filename: string;
  status: DownloadJobStatus;
  bytesTotal: number | null;
  bytesSent: number;
  progress: number | null;
  queuePosition: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
}

export interface StartDownloadResult {
  started: boolean;
  /** Machine-readable reason when not started: 'busy' | 'error'. */
  reason?: 'busy' | 'error';
  /** Human-readable message for the caller to display on error. */
  message?: string;
  jobId?: string;
  job?: DownloadJobView;
}

export class DownloadJobRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'DownloadJobRequestError';
    this.status = status;
  }
}

function errorMessage(status: number, body: unknown): string {
  const server = (body as { error?: unknown } | null)?.error;
  if (typeof server === 'string' && server.length > 0) return server;
  if (status === 401) return 'Sign in to download this video.';
  if (status === 404) return 'This video is not available for download.';
  if (status === 409) return 'This video cannot be downloaded right now.';
  if (status === 410) return 'This file is no longer available on MEGA.';
  if (status === 429 || status === 503) return 'The download service is busy; try again shortly.';
  return 'Could not start the download.';
}

async function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

export async function createDownloadJob(
  videoId: number,
  signal?: AbortSignal,
): Promise<{ job: DownloadJobView; created: boolean }> {
  const response = await fetch(`/api/download/${videoId}`, {
    method: 'POST',
    cache: 'no-store',
    signal,
  });
  const data = (await readJson(response)) as
    | { job?: DownloadJobView; created?: boolean }
    | null;
  if (!response.ok || !data?.job?.id) {
    throw new DownloadJobRequestError(errorMessage(response.status, data), response.status);
  }
  return { job: data.job, created: data.created !== false };
}

/**
 * Dispatch a same-origin attachment download so the app page can never be
 * navigated away by a server-side error response. A hidden iframe receives
 * the response: an attachment triggers the normal browser download, while
 * an error renders invisibly inside the frame. The frame is removed when
 * the job reaches a terminal state (or after a generous fallback window).
 */
export function dispatchDownload(videoId: number, jobId?: string): HTMLIFrameElement {
  const existing = jobId ? frames.get(jobId) : null;
  if (existing) existing.remove();

  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.display = 'none';
  frame.src = jobId
    ? `/api/download/${videoId}?job=${encodeURIComponent(jobId)}`
    : `/api/download/${videoId}`;
  document.body.appendChild(frame);

  if (jobId) {
    frames.set(jobId, frame);
    window.setTimeout(() => {
      if (frames.get(jobId) === frame) {
        frame.remove();
        frames.delete(jobId);
      }
    }, 13 * 60 * 60_000);
  } else {
    window.setTimeout(() => frame.remove(), 5 * 60_000);
  }
  return frame;
}

export function releaseDownloadFrame(jobId: string): void {
  const frame = frames.get(jobId);
  if (!frame) return;
  frames.delete(jobId);
  frame.remove();
}

export function releaseAllDownloadFrames(): void {
  for (const frame of frames.values()) frame.remove();
  frames.clear();
}

export async function fetchDownloadJob(
  jobId: string,
  signal?: AbortSignal,
): Promise<DownloadJobView | null> {
  const response = await fetch(`/api/download/jobs/${encodeURIComponent(jobId)}`, {
    cache: 'no-store',
    signal,
  });
  if (response.status === 404) return null;
  const data = (await readJson(response)) as { job?: DownloadJobView } | null;
  if (!response.ok || !data?.job) {
    throw new DownloadJobRequestError(errorMessage(response.status, data), response.status);
  }
  return data.job;
}

export async function cancelDownloadJob(jobId: string): Promise<DownloadJobView | null> {
  releaseDownloadFrame(jobId);
  try {
    const response = await fetch(`/api/download/jobs/${encodeURIComponent(jobId)}`, {
      method: 'DELETE',
      cache: 'no-store',
    });
    const data = (await readJson(response)) as { job?: DownloadJobView } | null;
    return response.ok ? data?.job ?? null : null;
  } catch {
    return null;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Aborted.'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Aborted.'), { name: 'AbortError' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface WaitForDownloadOptions {
  signal?: AbortSignal;
  intervalMs?: number;
  /** Safety cap, not a completion claim: on expiry the caller sees `null`. */
  maxWaitMs?: number;
  onUpdate?: (job: DownloadJobView) => void;
}

/**
 * Poll a job until a terminal state. Returns null when tracking is lost
 * (server restarted / job pruned) or the safety cap expires; transport
 * errors are retried a bounded number of times so a brief network blip does
 * not turn a live download into a false failure.
 */
export async function waitForDownloadJob(
  jobId: string,
  options: WaitForDownloadOptions = {},
): Promise<DownloadJobView | null> {
  const interval = Math.max(250, options.intervalMs ?? 1000);
  const deadline = Date.now() + (options.maxWaitMs ?? 12 * 60 * 60_000);
  let consecutiveErrors = 0;

  for (;;) {
    if (options.signal?.aborted) {
      throw Object.assign(new Error('Aborted.'), { name: 'AbortError' });
    }
    try {
      const job = await fetchDownloadJob(jobId, options.signal);
      if (!job) return null;
      consecutiveErrors = 0;
      options.onUpdate?.(job);
      if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
        return job;
      }
    } catch (err) {
      if (options.signal?.aborted) throw err;
      consecutiveErrors++;
      if (consecutiveErrors >= 5) return null;
    }
    if (Date.now() >= deadline) return null;
    await sleep(interval, options.signal);
  }
}

export interface StartDownloadOptions {
  /**
   * Observe the job for a short window after dispatch. Used by single-download
   * buttons to surface an early server-side failure (MEGA unavailable,
   * account changed) that would otherwise land invisibly in the iframe.
   */
  onJobUpdate?: (job: DownloadJobView) => void;
  /** How long to observe after dispatch (default 15 s). */
  observeMs?: number;
}

export async function startDownload(
  videoId: number,
  options: StartDownloadOptions = {},
): Promise<StartDownloadResult> {
  if (inflight.has(videoId)) return { started: false, reason: 'busy' };
  inflight.add(videoId);
  // Cooldown (not a lock): a second later the same video may legitimately
  // be downloaded again, but a double-click collapses into one request.
  window.setTimeout(() => inflight.delete(videoId), 3000);

  try {
    const { job, created } = await createDownloadJob(videoId);
    if (!created && job.status !== 'queued') {
      return {
        started: false,
        reason: 'busy',
        message: 'This video is already downloading in another tab.',
        jobId: job.id,
        job,
      };
    }
    dispatchDownload(videoId, job.id);
    if (options.onJobUpdate) {
      // Background, best-effort: not awaited so the browser download starts
      // immediately. `waitForDownloadJob` returns null at the cap (still
      // running) rather than inventing a terminal state.
      void waitForDownloadJob(job.id, {
        maxWaitMs: Math.max(1_000, options.observeMs ?? 15_000),
        onUpdate: options.onJobUpdate,
      }).catch(() => {});
    }
    return { started: true, jobId: job.id, job };
  } catch (err) {
    if (err instanceof DownloadJobRequestError) {
      return { started: false, reason: 'error', message: err.message };
    }
    return {
      started: false,
      reason: 'error',
      message: 'Could not reach the download service.',
    };
  }
}

/**
 * VINOVO-only download (videos with no MEGA original in MegaTube): ask the
 * server for a FRESH, live-checked VINOVO download URL using the owner's
 * key, then open it directly - no bytes are proxied through Next.js.
 * Returns an error message on failure, null on success.
 */
export async function startVinovoDownload(videoId: number): Promise<string | null> {
  try {
    const res = await fetch(`/api/vinovo/files/${videoId}/download`, { cache: 'no-store' });
    const data = (await res.json().catch(() => null)) as { url?: string; error?: string } | null;
    if (!res.ok || !data?.url) {
      return data?.error || 'Could not get a VINOVO download link.';
    }
    const anchor = document.createElement('a');
    anchor.href = data.url;
    anchor.target = '_blank';
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return null;
  } catch {
    return 'Could not reach the download service.';
  }
}
