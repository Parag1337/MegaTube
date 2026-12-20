import { NextRequest, NextResponse } from 'next/server';
import { Readable, Transform, pipeline } from 'node:stream';
import { decrypt } from 'megajs';
import { getCurrentUser } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { decryptSecret } from '@/lib/mega/envelope';
import { MegaError } from '@/lib/mega/account';
import { MEGA_ACCOUNT_STATUSES } from '@/lib/megaAccounts';
import { markAccountReauthRequired } from '@/lib/megaAccounts';
import { withMegaSession, evictMegaSession } from '@/lib/sync/session-cache';
import { getTemporaryDownloadUrl } from '@/lib/mega/account';
import type { TemporaryDownloadUrl } from '@/lib/mega/account';
import { keepAliveFetch, withTransientRetry, isTransientNetworkError } from '@/lib/net-resilience';
import { nodeToWebSafe } from '@/lib/media/remux';
import { parseRange } from '@/lib/http-range';
import {
  buildContentDisposition,
  extensionForMimeType,
  mimeTypeForDownload,
  sanitizeDownloadFilename,
} from '@/lib/download';
import {
  beginDownloadJob,
  cancelDownloadJob,
  completeDownloadJob,
  createByteCounter,
  createDownloadJob,
  DownloadJobError,
  DownloadQueueFullError,
  failDownloadJob,
  getDownloadJob,
  setDownloadJobTotal,
  updateDownloadProgress,
} from '@/lib/download-jobs';
import { clearDownloadFailure, recordDownloadFailure } from '@/lib/undownloaded';

// The download route uses node:stream, megajs CTR decryption and the
// Node-only network stack. Pin it to the Node.js runtime explicitly.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Single-file ORIGINAL download (never the playback remux).
 *
 * Pipeline (same foundations as /api/media/[videoId], playback untouched):
 *   session resume (withMegaSession) -> a=g temp URL -> MEGA ciphertext
 *   fetch -> megajs AES-128-CTR decrypt (MAC verified, full file) ->
 *   HTTP attachment stream with backpressure.
 *
 * Nothing is buffered: the decrypted stream is piped straight to the
 * response. No ffmpeg, no remux, no disk copies - the original MEGA bytes.
 *
 * Every GET is wrapped in an in-process download job (lib/download-jobs):
 * bounded concurrency, queued/running/completed/failed/cancelled states,
 * byte progress and cancellation. Tracked clients create the job with POST
 * first, then point the hidden iframe at GET /api/download/[videoId]?job=...
 * and poll /api/download/jobs/[jobId]. Direct GETs (curl, older clients)
 * still work and get an auto-created job id in X-Download-Job-Id.
 */

// ---------------------------------------------------------------------------
// Short-lived MEGA temp-URL cache (same shape as the media route's; kept
// local so playback code is never touched). URLs live ~10 min; cached 5.
// ---------------------------------------------------------------------------

interface CachedDownloadUrl {
  url: string;
  size: number | null;
  expiresAt: number;
}

const downloadUrlCache = new Map<string, CachedDownloadUrl>();
const downloadUrlInflight = new Map<string, Promise<TemporaryDownloadUrl>>();
/**
 * Bound the g-URL cache. URLs are only useful for ~10 minutes, so a large
 * library must not grow this map for the lifetime of the process.
 */
const MAX_CACHED_DOWNLOAD_URLS = 256;
let maxCachedDownloadUrls = MAX_CACHED_DOWNLOAD_URLS;

function pruneDownloadUrlCache(now = Date.now()): void {
  for (const [key, value] of downloadUrlCache) {
    if (value.expiresAt <= now) downloadUrlCache.delete(key);
  }
  while (downloadUrlCache.size >= maxCachedDownloadUrls) {
    const oldest = downloadUrlCache.keys().next().value;
    if (typeof oldest !== 'string') break;
    downloadUrlCache.delete(oldest);
  }
}

function evictCachedDownloadUrl(nodeId: string): void {
  downloadUrlCache.delete(nodeId);
  downloadUrlInflight.delete(nodeId);
}

/** Test-only: prove the g-URL cache stays bounded. */
export function __getDownloadUrlCacheSizeForTests(): number {
  return downloadUrlCache.size;
}

/** Test-only: reset the module-level URL cache between cases. */
export function __clearDownloadUrlCacheForTests(): void {
  downloadUrlCache.clear();
  downloadUrlInflight.clear();
}

/** Test-only: shrink the cache bound to prove eviction without 256 files. */
export function __setDownloadUrlCacheLimitForTests(limit: number | null): void {
  maxCachedDownloadUrls = limit === null
    ? MAX_CACHED_DOWNLOAD_URLS
    : Math.max(1, Math.floor(limit));
}

async function getCachedDownloadUrl(
  nodeId: string,
  storage: unknown,
  fetcher: (storage: unknown, nodeId: string) => Promise<TemporaryDownloadUrl>,
): Promise<TemporaryDownloadUrl> {
  const cached = downloadUrlCache.get(nodeId);
  if (cached && cached.expiresAt > Date.now()) {
    return { url: cached.url, size: cached.size };
  }
  const existing = downloadUrlInflight.get(nodeId);
  if (existing) return existing;
  const pending = (async () => {
    const result = await fetcher(storage, nodeId);
    pruneDownloadUrlCache();
    downloadUrlCache.set(nodeId, {
      url: result.url,
      size: result.size,
      expiresAt: Date.now() + 5 * 60_000,
    });
    return result;
  })().finally(() => {
    downloadUrlInflight.delete(nodeId);
  });
  downloadUrlInflight.set(nodeId, pending);
  return pending;
}

/**
 * Injectable MEGA boundary (mirrors the media route's MediaDeps) so tests
 * can exercise the handler with fake URLs + genuinely megajs-encrypted
 * ciphertext without touching the real MEGA network.
 */
export interface DownloadDeps {
  /** Run fn with a live MEGA session (default: resume from stored material). */
  withMegaSession: typeof withMegaSession;
  /** Resolve a short-lived download URL (+ size) for a node. */
  getDownloadUrl: (storage: unknown, nodeId: string) => Promise<TemporaryDownloadUrl>;
  /** Fetch ciphertext bytes from MEGA storage (range embedded in the URL). */
  fetchCiphertext: (url: string, signal?: AbortSignal) => Promise<Response>;
}

const defaultDownloadDeps: DownloadDeps = {
  withMegaSession,
  getDownloadUrl: (storage, nodeId) =>
    getTemporaryDownloadUrl(storage as Parameters<typeof getTemporaryDownloadUrl>[0], nodeId),
  fetchCiphertext: (url, signal) => keepAliveFetch(url, { signal }),
};

const UPSTREAM_STATUS_BACKOFF_MS = 800;

export interface DownloadRequestOptions {
  /** Raw HTTP Range header (single range; multi-range is rejected as 416). */
  range?: string | null;
  /** Job created by POST /api/download/[videoId]; absent for direct GETs. */
  jobId?: string | null;
}

interface DownloadTarget {
  videoId: number;
  megaNodeId: string;
  payloadKey: Buffer;
  account: {
    id: number;
    userId: string;
    encryptedSession: string;
  };
  title: string;
  thumbnail: string | null;
  filename: string;
  contentType: string;
  disposition: string;
  size: number | null;
}

function jsonError(status: number, error: string, headers?: Record<string, string>): NextResponse {
  return NextResponse.json(
    { error },
    { status, headers: { 'Cache-Control': 'no-store', ...(headers ?? {}) } },
  );
}

/**
 * Shared auth/ownership/account preflight. Contains no MEGA network calls,
 * so both HEAD and the tracked POST can classify failures cheaply.
 * Missing row, other user's row and disconnected accounts answer with the
 * same statuses as before; nothing from the client is trusted.
 */
async function resolveDownloadTarget(
  rawUserId: string | null,
  videoIdParam: string,
): Promise<Response | DownloadTarget> {
  if (!rawUserId) return jsonError(401, 'Not authenticated.');

  const videoId = Number(videoIdParam);
  if (!Number.isInteger(videoId) || videoId <= 0) {
    return jsonError(400, 'Invalid video id.');
  }

  const video = await prisma.video.findFirst({
    where: { id: videoId, megaAccountId: { not: null } },
    include: {
      megaAccount: {
        select: { id: true, userId: true, status: true, encryptedSession: true },
      },
    },
  });

  if (!video || !video.megaAccount || video.megaAccount.userId !== rawUserId) {
    return jsonError(404, 'Video not found.');
  }

  if (!video.megaNodeId || !video.fileKeyEncrypted) {
    return jsonError(409, 'This video is not downloadable yet.');
  }

  const account = video.megaAccount;
  if (account.status === MEGA_ACCOUNT_STATUSES.DISCONNECTED) {
    return jsonError(410, 'The MEGA account for this video is disconnected.');
  }
  if (account.status === MEGA_ACCOUNT_STATUSES.REAUTH_REQUIRED) {
    return jsonError(409, 'This video needs its MEGA account reconnected before it can download.');
  }

  let payloadKey: Buffer;
  try {
    payloadKey = decryptSecret(video.fileKeyEncrypted);
  } catch {
    return jsonError(500, 'Stored download key is unreadable.');
  }

  const filename = sanitizeDownloadFilename(
    video.megaFilename,
    video.title,
    extensionForMimeType(video.mimeType),
  );
  const contentType = mimeTypeForDownload(video.mimeType, filename);

  const numericSize = video.fileSize !== null ? Number(video.fileSize) : null;
  const size =
    numericSize !== null && Number.isFinite(numericSize) && numericSize >= 0
      ? numericSize
      : null;

  return {
    videoId,
    megaNodeId: video.megaNodeId,
    payloadKey,
    account: {
      id: account.id,
      userId: account.userId,
      encryptedSession: account.encryptedSession,
    },
    title: video.title,
    thumbnail: video.thumbnail,
    filename,
    contentType,
    disposition: buildContentDisposition(filename),
    size,
  };
}

/** Drop the first `n` bytes of a CTR-aligned decrypted range. */
function skipLeadingBytes(n: number): Transform {
  let remaining = n;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (remaining <= 0) return cb(null, chunk);
      if (chunk.length <= remaining) {
        remaining -= chunk.length;
        return cb(null);
      }
      const rest = chunk.subarray(remaining);
      remaining = 0;
      cb(null, rest);
    },
  });
}

/**
 * Guard the ciphertext side of the pipe: MEGA must deliver exactly the
 * bytes we requested. A short body would otherwise decrypt "successfully"
 * for partial ranges (verification disabled) and hand the browser a file
 * shorter than Content-Length.
 */
function createCipherGuard(expectedBytes: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      seen += chunk.length;
      if (seen > expectedBytes) {
        cb(new Error('MEGA sent more bytes than requested.'));
        return;
      }
      cb(null, chunk);
    },
    flush(cb) {
      if (seen !== expectedBytes) {
        cb(new Error(`MEGA ended after ${seen} of ${expectedBytes} requested bytes.`));
        return;
      }
      cb();
    },
  });
}

function sanitizeStreamError(err: Error): string {
  if (/MAC verification failed/i.test(err.message ?? '')) {
    return 'The file failed integrity verification and was not completed.';
  }
  if (/ended after|more bytes than|short/i.test(err.message ?? '')) {
    return 'MEGA sent an incomplete file. Retry the download.';
  }
  return 'The download stream failed. Retry the download.';
}

/**
 * Create a tracked job after the cheap preflight. POST is the only path that
 * dedupes: clicking Download twice while the first transfer is active returns
 * the same job instead of opening a second full MEGA download.
 */
export async function handleCreateDownloadJobRequest(
  rawUserId: string | null,
  videoIdParam: string,
  scope = 'single',
): Promise<Response> {
  const target = await resolveDownloadTarget(rawUserId, videoIdParam);
  if (target instanceof Response) return target;

  try {
    const { job, created } = createDownloadJob({
      videoId: target.videoId,
      userId: target.account.userId,
      filename: target.filename,
      bytesTotal: target.size,
      scope,
      dedupe: true,
    });
    return NextResponse.json(
      { job, created },
      {
        status: created ? 201 : 200,
        headers: { 'Cache-Control': 'no-store' },
      },
    );
  } catch (err) {
    if (err instanceof DownloadQueueFullError) {
      return jsonError(503, err.message, { 'Retry-After': String(err.retryAfterSeconds) });
    }
    throw err;
  }
}

/**
 * Core handler. `rawUserId` is the authenticated website user id (null when
 * unauthenticated). Split out of the route wrapper so tests can drive it
 * without next/headers request scope; behavior is identical.
 */
export async function handleDownloadRequest(
  rawUserId: string | null,
  videoIdParam: string,
  signal: AbortSignal | undefined,
  deps: DownloadDeps = defaultDownloadDeps,
  method = 'GET',
  options: DownloadRequestOptions = {},
): Promise<Response> {
  const target = await resolveDownloadTarget(rawUserId, videoIdParam);
  if (target instanceof Response) return target;

  // HEAD probes must never touch MEGA or create a job: answer availability
  // + download metadata from stored rows only (used by the Download All
  // queue to classify failures before spending a multi-download permission).
  if (method === 'HEAD') {
    const headers: Record<string, string> = {
      'Content-Type': target.contentType,
      'Content-Disposition': target.disposition,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    if (target.size !== null) headers['Content-Length'] = String(target.size);
    return new Response(null, { status: 200, headers });
  }

  if (method !== 'GET') {
    return jsonError(405, 'Method not allowed.', { Allow: 'GET, HEAD, POST' });
  }

  // Attach to the POST-created job, or mint an untracked-client job so even
  // a direct GET has a bounded lifecycle. Every failure after this point
  // must settle the job (no orphaned `running` rows).
  let jobId: string;
  let lease: Awaited<ReturnType<typeof beginDownloadJob>>;
  try {
    if (options.jobId) {
      const existing = getDownloadJob(options.jobId, target.account.userId);
      if (!existing || existing.videoId !== target.videoId) {
        return jsonError(404, 'Download job not found.');
      }
      if (existing.status === 'completed' || existing.status === 'failed' || existing.status === 'cancelled') {
        return jsonError(409, 'This download job has already finished.');
      }
      jobId = existing.id;
    } else {
      const created = createDownloadJob({
        videoId: target.videoId,
        userId: target.account.userId,
        filename: target.filename,
        bytesTotal: target.size,
        dedupe: false,
      });
      jobId = created.job.id;
    }
    lease = await beginDownloadJob(jobId, signal);
  } catch (err) {
    if (signal?.aborted) {
      return new NextResponse(null, { status: 499 });
    }
    if (err instanceof DownloadQueueFullError) {
      return jsonError(503, err.message, { 'Retry-After': String(err.retryAfterSeconds) });
    }
    if (err instanceof DownloadJobError) {
      if (err.code === 'queue-timeout') {
        await recordDownloadFailure({
          userId: target.account.userId,
          videoId: target.videoId,
          title: target.title,
          thumbnail: target.thumbnail,
          reason: 'Timed out waiting for a download slot.',
          attemptId: `job:${jobId}`,
        }).catch(() => {});
        return jsonError(503, 'There are too many downloads in progress; try again shortly.', {
          'Retry-After': '30',
        });
      }
      return jsonError(409, err.message);
    }
    if (err instanceof Error && err.name === 'AbortError') {
      return new NextResponse(null, { status: 499 });
    }
    throw err;
  }

  // beginDownloadJob only watches the request signal while the job is
  // queued. Keep the link after grant too: if the browser disconnects
  // during URL preflight, the job's internal signal aborts the fetch and
  // the job settles as cancelled instead of streaming to nobody.
  //
  // Both links are removed on every terminal path. They otherwise keep the
  // entire stream graph reachable from the retained job snapshot for 30
  // minutes, which is a real (bounded but avoidable) memory retention under
  // a long download backlog.
  const listeners: Array<{ signal: AbortSignal; fn: () => void }> = [];
  let listenersCleaned = false;
  const cleanupListeners = () => {
    if (listenersCleaned) return;
    listenersCleaned = true;
    for (const link of listeners) link.signal.removeEventListener('abort', link.fn);
    listeners.length = 0;
  };

  if (signal) {
    const forwardAbort = () => {
      if (!lease.signal.aborted) {
        cancelDownloadJob(jobId, 'The client disconnected during the download.');
      }
    };
    signal.addEventListener('abort', forwardAbort, { once: true });
    listeners.push({ signal, fn: forwardAbort });
  }
  // The request can abort in the tiny window between beginDownloadJob()
  // resolving and the listener above being attached. addEventListener does
  // not replay past events, so check once explicitly or the transfer would
  // keep running for a browser that is already gone.
  if (signal?.aborted) {
    cancelDownloadJob(jobId, 'The client disconnected during the download.');
    cleanupListeners();
    return new NextResponse(null, { status: 499 });
  }

  const recordFailure = (message: string) => {
    void recordDownloadFailure({
      userId: target.account.userId,
      videoId: target.videoId,
      title: target.title,
      thumbnail: target.thumbnail,
      reason: message,
      attemptId: `job:${jobId}`,
    }).catch(() => {
      // Failure accounting must never break the download response.
    });
  };
  const recordSuccess = () => {
    void clearDownloadFailure(target.account.userId, target.videoId).catch(() => {});
  };

  const fail = (
    status: number,
    message: string,
    headers?: Record<string, string>,
    record = true,
  ): Response => {
    failDownloadJob(jobId, message);
    if (record) recordFailure(message);
    cleanupListeners();
    return jsonError(status, message, headers);
  };

  try {
    if (lease.signal.aborted) {
      cancelDownloadJob(jobId, 'Client disconnected before the download started.');
      cleanupListeners();
      return new NextResponse(null, { status: 499 });
    }

    const { upstreamUrl, size } = await withTransientRetry(
      () =>
        deps.withMegaSession(target.account.id, target.account.encryptedSession, async (storage) => {
          const resolved = await getCachedDownloadUrl(target.megaNodeId, storage, deps.getDownloadUrl);
          const resolvedSize =
            resolved.size ?? (target.size !== null ? target.size : null);
          return { upstreamUrl: resolved.url, size: resolvedSize };
        }),
      {
        attempts: 2,
        isTransient: (err) =>
          (err instanceof MegaError && err.kind === 'transient') || isTransientNetworkError(err),
      },
    );

    if (size === null || !Number.isFinite(size) || size < 0) {
      return fail(502, 'File size unknown to MEGA right now.');
    }
    setDownloadJobTotal(jobId, size);

    if (size === 0) {
      if (options.range) {
        return fail(416, 'Requested byte range is not satisfiable.', {
          'Content-Range': 'bytes */0',
        }, false);
      }
      // An empty original is a valid (if unusual) file: no MEGA storage
      // fetch is needed, but the job still gets a truthful terminal state.
      completeDownloadJob(jobId);
      recordSuccess();
      cleanupListeners();
      return new Response(new Uint8Array(0), {
        status: 200,
        headers: {
          'Content-Type': target.contentType,
          'Content-Disposition': target.disposition,
          'Content-Length': '0',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
          'X-Download-Job-Id': jobId,
        },
      });
    }

    const parsedRange = parseRange(options.range ?? null, size);
    if (parsedRange === 'invalid') {
      return fail(416, 'Requested byte range is not satisfiable.', {
        'Content-Range': `bytes */${size}`,
      }, false);
    }

    const rangeStart = parsedRange ? parsedRange.start : 0;
    const rangeEnd = parsedRange ? parsedRange.end : size - 1;
    const ranged = parsedRange !== null;
    const alignedStart = rangeStart - (rangeStart % 16);
    const skipBytes = rangeStart - alignedStart;
    const expectedPlaintext = rangeEnd - rangeStart + 1;
    const expectedCiphertext = rangeEnd - alignedStart + 1;
    const fullFile = rangeStart === 0 && rangeEnd === size - 1;

    const fetchRange = (url: string) =>
      deps.fetchCiphertext(`${url}/${alignedStart}-${rangeEnd}`, lease.signal);

    let currentUpstreamUrl = upstreamUrl;
    let retriedUpstream = false;
    const retryWithFreshUrl = async (): Promise<Response | null> => {
      if (retriedUpstream || lease.signal.aborted) return null;
      retriedUpstream = true;
      try {
        evictCachedDownloadUrl(target.megaNodeId);
        await new Promise((r) => setTimeout(r, UPSTREAM_STATUS_BACKOFF_MS));
        if (lease.signal.aborted) return null;
        const fresh = await deps.withMegaSession(
          target.account.id,
          target.account.encryptedSession,
          async (storage) => getCachedDownloadUrl(target.megaNodeId, storage, deps.getDownloadUrl),
        );
        currentUpstreamUrl = fresh.url;
        return await fetchRange(currentUpstreamUrl);
      } catch {
        return null;
      }
    };

    let upstream: Response;
    try {
      upstream = await fetchRange(currentUpstreamUrl);
    } catch (err) {
      // A connect/reset failure is retried once with a fresh g-URL; any
      // other throw (client abort, permanent) keeps its existing mapping.
      if (lease.signal.aborted || !isTransientNetworkError(err)) throw err;
      const fresh = await retryWithFreshUrl();
      if (!fresh) throw err;
      upstream = fresh;
    }

    if (
      !lease.signal.aborted &&
      (upstream.status === 404 || upstream.status === 403 ||
        upstream.status === 408 || upstream.status === 429 ||
        (upstream.status >= 500 && upstream.status !== 509))
    ) {
      // One fresh-URL retry for stale g-URLs / passing storage hiccups.
      const fresh = await retryWithFreshUrl();
      if (fresh) upstream = fresh;
    }

    if (upstream.status === 509) {
      const retry = upstream.headers.get('x-mega-time-left');
      return fail(503, 'MEGA bandwidth limit reached; retry shortly.', retry ? { 'Retry-After': retry } : undefined);
    }
    if (upstream.status === 408 || upstream.status === 429) {
      const retry = upstream.headers.get('retry-after');
      return fail(503, 'MEGA storage is busy; retry shortly.', retry ? { 'Retry-After': retry } : undefined);
    }
    if (upstream.status === 404 || upstream.status === 403) {
      return fail(410, 'This file is no longer available on MEGA.');
    }
    if (!upstream.ok || !upstream.body) {
      return fail(502, 'MEGA storage servers are unreachable.');
    }

    // Full-file decrypt keeps MAC verification enabled: a corrupt upstream
    // fails the stream instead of writing a bad file. Partial ranges cannot
    // verify the full-file MAC (megajs forces verification off when start
    // != 0), so exact byte counts + the ciphertext guard are the integrity
    // boundary there.
    const decryptor = decrypt(target.payloadKey, {
      start: alignedStart,
      disableVerification: !fullFile,
    });
    const nodeUpstream = Readable.fromWeb(
      upstream.body as unknown as Parameters<typeof Readable.fromWeb>[0],
    );

    // Client disconnect / job cancellation: abort upstream + destroy the
    // decryptor so no orphaned MEGA download keeps running for a gone
    // browser. `closed` prevents late errors from being reported.
    let aborted = false;
    let ended = false;
    let streamErrored = false;
    let consumerCancelled = false;
    // Build the pipeline explicitly so an error from ANY stage (ciphertext
    // guard, decryptor MAC verification, counter) tears down the whole
    // chain and reaches the job, not just an unhandled stream event.
    const stages: Array<Readable | Transform> = [
      nodeUpstream,
      createCipherGuard(expectedCiphertext),
      decryptor,
    ];
    if (skipBytes > 0) stages.push(skipLeadingBytes(skipBytes));
    stages.push(
      createByteCounter(expectedPlaintext, (sent) => updateDownloadProgress(jobId, sent)),
    );
    const finalNode = stages[stages.length - 1];

    const destroyAll = () => {
      aborted = true;
      for (const stream of stages) {
        try {
          stream.destroy(Object.assign(new Error('Download aborted.'), { name: 'AbortError' }));
        } catch {
          // ignore
        }
      }
      cleanupListeners();
    };

    const onLeaseAbort = () => {
      if (ended || consumerCancelled) return;
      destroyAll();
      const snapshot = getDownloadJob(jobId, target.account.userId);
      if (snapshot?.status === 'failed') {
        recordFailure(snapshot.error ?? 'The download failed.');
      }
      cancelDownloadJob(jobId, 'The client stopped the download.');
    };
    lease.signal.addEventListener('abort', onLeaseAbort, { once: true });
    listeners.push({ signal: lease.signal, fn: onLeaseAbort });
    if (lease.signal.aborted) onLeaseAbort();

    pipeline(stages, (err) => {
      if (!err) {
        cleanupListeners();
        return;
      }
      streamErrored = true;
      if (ended || aborted || consumerCancelled || lease.signal.aborted) {
        cleanupListeners();
        return;
      }
      if (err.name !== 'AbortError') {
        console.warn(
          `[download] video ${target.videoId} stream error: ${err.name} ${(err.message ?? '').slice(0, 100)}`,
        );
      }
      const message = sanitizeStreamError(err);
      failDownloadJob(jobId, message);
      recordFailure(message);
      cleanupListeners();
    });

    finalNode.on('error', () => {
      streamErrored = true;
    });

    finalNode.on('end', () => {
      if (aborted || lease.signal.aborted) {
        cleanupListeners();
        return;
      }
      ended = true;
      completeDownloadJob(jobId);
      recordSuccess();
      cleanupListeners();
    });

    // Consumer aborts the web stream (browser cancel / test reader.cancel)
    // without necessarily aborting the request signal. A clean `end` is the
    // only completion signal; a close before end is a terminal cancellation.
    // Stream errors are terminal `failed`, not user cancels.
    finalNode.on('close', () => {
      if (aborted || ended || streamErrored || consumerCancelled || lease.signal.aborted) {
        cleanupListeners();
        return;
      }
      cancelDownloadJob(jobId, 'The client stopped reading the download.');
      cleanupListeners();
    });

    // Abort-safe adapter (same as playback): a cancelled download can never
    // surface as an uncaught "Controller is already closed". The cancel hook
    // classifies a consumer abort before the pipeline callback can mistake it
    // for an integrity failure (and record a false Undownloaded entry).
    const webOut = nodeToWebSafe(finalNode, () => {
      if (ended || aborted || lease.signal.aborted) return;
      consumerCancelled = true;
      cancelDownloadJob(jobId, 'The client stopped reading the download.');
      cleanupListeners();
    });

    const headers: Record<string, string> = {
      'Content-Type': target.contentType,
      'Content-Disposition': target.disposition,
      'Content-Length': String(expectedPlaintext),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Download-Job-Id': jobId,
    };
    if (ranged) {
      headers['Content-Range'] = `bytes ${rangeStart}-${rangeEnd}/${size}`;
    }

    return new Response(webOut, {
      status: ranged ? 206 : 200,
      headers,
    });
  } catch (err) {
    cleanupListeners();
    if (signal?.aborted || lease.signal.aborted) {
      cancelDownloadJob(jobId, 'The client disconnected during the download.');
      return new NextResponse(null, { status: 499 });
    }
    if (err instanceof MegaError) {
      if (err.kind === 'session-expired' || err.kind === 'auth' || err.kind === 'mfa') {
        evictMegaSession(target.account.id);
        await markAccountReauthRequired(target.account.id, 'MEGA session expired or was revoked. Reconnect required.');
        return fail(409, 'The MEGA session for this video expired. Reconnect the account to download.');
      }
      return fail(503, 'MEGA is temporarily unavailable. Try again shortly.');
    }
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'ResponseAborted')) {
      cancelDownloadJob(jobId, 'The client disconnected during the download.');
      return new NextResponse(null, { status: 499 });
    }
    console.warn(`[download] setup failed video ${target.videoId}: ${err instanceof Error ? `${err.name} ${(err.message ?? '').slice(0, 120)}` : typeof err}`);
    return fail(502, 'Could not start the download right now.');
  }
}

/**
 * Download-job status/cancel API. Job ids are unguessable, but ownership is
 * still enforced server-side from the session user: another user's job is
 * indistinguishable from a missing one.
 */
export async function handleDownloadJobRequest(
  rawUserId: string | null,
  jobId: string,
  method: 'GET' | 'DELETE',
): Promise<Response> {
  if (!rawUserId) return jsonError(401, 'Not authenticated.');
  if (!jobId || !jobId.startsWith('dl_')) return jsonError(400, 'Invalid download job id.');

  const existing = getDownloadJob(jobId, rawUserId);
  if (!existing) return jsonError(404, 'Download job not found.');

  if (method === 'DELETE') {
    const job = cancelDownloadJob(jobId);
    return NextResponse.json({ job }, { headers: { 'Cache-Control': 'no-store' } });
  }
  if (method !== 'GET') {
    return jsonError(405, 'Method not allowed.', { Allow: 'GET, DELETE' });
  }

  return NextResponse.json({ job: existing }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ videoId: string }> },
) {
  const user = await getCurrentUser();
  return handleDownloadRequest(
    user?.id ?? null,
    (await params).videoId,
    request.signal,
    undefined,
    'GET',
    {
      range: request.headers.get('range'),
      jobId: request.nextUrl.searchParams.get('job'),
    },
  );
}

export async function HEAD(
  request: NextRequest,
  { params }: { params: Promise<{ videoId: string }> },
) {
  const user = await getCurrentUser();
  return handleDownloadRequest(
    user?.id ?? null,
    (await params).videoId,
    request.signal,
    undefined,
    'HEAD',
    { range: request.headers.get('range') },
  );
}

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ videoId: string }> },
) {
  const user = await getCurrentUser();
  return handleCreateDownloadJobRequest(user?.id ?? null, (await params).videoId);
}
