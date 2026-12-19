/**
 * VINOVO migration worker (in-process, one loop per Node server).
 *
 * Deployment note: MegaTube already runs its MEGA sync scheduler and the
 * preview worker as guarded in-process loops (see instrumentation.ts) on
 * a single web container, with all durable state in PostgreSQL. This
 * worker follows the same proven pattern instead of assuming a separate
 * cron/worker service: claims are lease-fenced in the DB (SKIP LOCKED),
 * so even if two processes ran it, a mapping would only upload once.
 *
 * Per claimed mapping: stream-decrypt the MEGA original to a temp file
 * (never whole-file in memory, never touching the MEGA file itself),
 * stream-upload it to VINOVO, poll VINOVO processing until the copy is
 * verified playable (/file/info ready + /file/check Active), then mark
 * COMPLETED. The temp file is always removed afterwards.
 *
 * Periodic ticks (configurable intervals):
 *  - reconcile DB inventory -> mappings (scanMappingsForUser);
 *  - verify COMPLETED copies still exist on VINOVO;
 *  - refresh the VINOVO-reported account snapshot (hourly at most).
 */

import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { decrypt } from 'megajs';
import { prisma } from '../db';
import { decryptSecret } from '../mega/envelope';
import { getTemporaryDownloadUrl } from '../mega/account';
import { withMegaSession } from '../sync/session-cache';
import { keepAliveFetch } from '../net-resilience';
import { createVinovoClient } from './client';
import { enqueueSync } from '../sync/queue';
import {
  vinovoAutoSyncIntervalMs,
  vinovoConcurrency,
  vinovoHeartbeatMs,
  vinovoJobTimeoutMs,
  vinovoProcessingPollMs,
  vinovoProcessingTimeoutMs,
  vinovoSourceTimeoutMs,
  vinovoStallTimeoutMs,
  vinovoSyncIntervalMs,
  vinovoTempDir,
  vinovoTempOrphanMaxAgeMs,
  vinovoWorkerDisabled,
  vinovoWorkerPollMs,
} from './config';
import { VinovoError, isRetryableVinovoError, vinovoErrorCode, vinovoErrorMessage } from './errors';
import {
  beginMappingAttempt,
  claimNextMapping,
  completeMapping,
  failMapping,
  heartbeatMapping,
  markMappingProcessing,
  recoverExpiredLeases,
  refreshVinovoAccount,
  scanMappingsForUser,
  updateMappingProgress,
  verifyCompletedMappings,
  type ClaimedMapping,
} from './service';

const globalForWorker = globalThis as unknown as { __vinovoWorkerStarted?: boolean };

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Aborted'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function safeExtension(filename: string): string {
  const ext = path.extname(filename).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10);
  return ext ? `.${ext}` : '.bin';
}

/** Remove stale per-video temp files left by crashed workers. */
async function sweepOrphanTemps(): Promise<void> {
  const dir = vinovoTempDir();
  const maxAge = vinovoTempOrphanMaxAgeMs();
  try {
    const entries = await fs.promises.readdir(dir);
    const cutoff = Date.now() - maxAge;
    await Promise.all(entries.filter((n) => n.startsWith('vinovo-')).map(async (name) => {
      const full = path.join(dir, name);
      try {
        const st = await fs.promises.stat(full);
        if (st.isFile() && st.mtimeMs < cutoff) await fs.promises.rm(full, { force: true });
      } catch {
        // racing another worker/verifier: ignore
      }
    }));
  } catch {
    // dir may not exist yet
  }
}

interface SourceFile {
  filePath: string;
  size: number;
}

/**
 * Stream-decrypt the full MEGA original to a temp file. Resumable ranges
 * are unnecessary here: a failed download fails the attempt and the
 * existing retry budget re-downloads from scratch, bounded and simple.
 */
async function downloadSourceToTemp(
  claimed: ClaimedMapping,
  signal: AbortSignal,
  onActivity?: () => void,
): Promise<SourceFile> {
  const metas = await prisma.video.findUnique({
    where: { id: claimed.videoId },
    select: {
      fileKeyEncrypted: true,
      fileSize: true,
      megaAccount: { select: { id: true, encryptedSession: true } },
    },
  });
  if (!metas?.fileKeyEncrypted || !metas.megaAccount) {
    throw new VinovoError('source_failed', 'Source video is missing its MEGA playback key.', {
      retryable: false,
    });
  }
  const expected = metas.fileSize === null ? (claimed.sourceSize === null ? null : Number(claimed.sourceSize)) : Number(metas.fileSize);
  const dir = vinovoTempDir();
  await fs.promises.mkdir(dir, { recursive: true });
  const filePath = path.join(
    dir,
    `vinovo-${process.pid}-${claimed.videoId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${safeExtension(claimed.megaFilename)}`,
  );

  try {
    const fileKey = decryptSecret(metas.fileKeyEncrypted);
    const sourceController = new AbortController();
    const sourceTimer = setTimeout(() => sourceController.abort(), vinovoSourceTimeoutMs());
    if (typeof sourceTimer.unref === 'function') sourceTimer.unref();
    const combined = AbortSignal.any([signal, sourceController.signal]);
    await withMegaSession(metas.megaAccount.id, metas.megaAccount.encryptedSession, async (storage) => {
      const tmp = await getTemporaryDownloadUrl(storage, claimed.megaNodeId);
      const res = await keepAliveFetch(tmp.url, { signal: combined });
      if (!res.ok || !res.body) {
        throw new VinovoError('source_failed', `MEGA source fetch failed (HTTP ${res.status}).`, {
          retryable: res.status >= 500 || res.status === 429,
        });
      }
      const decryptor = decrypt(fileKey, { start: 0, disableVerification: true });
      const nodeUpstream = Readable.fromWeb(res.body as never);
      const activityTap = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          onActivity?.();
          cb(null, chunk);
        },
      });
      await pipeline(nodeUpstream, decryptor as never, activityTap, fs.createWriteStream(filePath));
    });
    clearTimeout(sourceTimer);
  } catch (err) {
    await fs.promises.rm(filePath, { force: true }).catch(() => {});
    if (err instanceof VinovoError) throw err;
    if (signal.aborted) {
      throw new VinovoError('aborted', 'Source download was cancelled.', { retryable: false });
    }
    throw new VinovoError('source_failed', 'Could not download the source video from MEGA.', {
      retryable: true,
    });
  }
  const st = await fs.promises.stat(filePath).catch(() => null);
  if (!st || !st.isFile()) {
    throw new VinovoError('source_failed', 'Source download did not produce a file.', { retryable: true });
  }
  if (expected !== null && st.size !== expected) {
    await fs.promises.rm(filePath, { force: true }).catch(() => {});
    throw new VinovoError('source_failed', 'Source download was truncated.', { retryable: true });
  }
  return { filePath, size: st.size };
}

async function processMapping(workerId: string, claimed: ClaimedMapping): Promise<void> {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), vinovoJobTimeoutMs());
  if (typeof deadline.unref === 'function') deadline.unref();
  // Stall watchdog: a transfer (MEGA download or VINOVO upload) that makes
  // no byte progress for the stall window is aborted and retried with
  // backoff instead of burning the whole job deadline. Observed live:
  // VINOVO ingest stalls mid-upload on some connections while others
  // complete 186MB cleanly, so retry-on-stall is the robust policy.
  const stallController = new AbortController();
  const stall = { fired: false, lastActivityAt: Date.now() };
  const stallTimeoutMs = vinovoStallTimeoutMs();
  const watchdog = setInterval(() => {
    if (Date.now() - stall.lastActivityAt > stallTimeoutMs) {
      stall.fired = true;
      stallController.abort();
    }
  }, 15_000);
  if (typeof watchdog.unref === 'function') watchdog.unref();
  const activity = () => { stall.lastActivityAt = Date.now(); };
  const heartbeat = setInterval(() => {
    void heartbeatMapping(claimed.id, workerId).then((owned) => {
      if (!owned) controller.abort();
    }).catch(() => {});
  }, vinovoHeartbeatMs());
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  let tempPath: string | null = null;
  try {
    if (!(await beginMappingAttempt(claimed.id, workerId))) return;
    const source = await downloadSourceToTemp(
      claimed,
      AbortSignal.any([controller.signal, stallController.signal]),
      activity,
    );
    tempPath = source.filePath;

    const client = createVinovoClient();
    let lastProgressAt = 0;
    let sampleAt = Date.now();
    let sampleBytes = 0;
    let measuredBps: number | null = null;
    const uploaded = await client.uploadVideo({
      filePath: source.filePath,
      filename: claimed.megaFilename,
      size: source.size,
      signal: AbortSignal.any([controller.signal, stallController.signal]),
      onProgress: (sent, total) => {
        activity();
        const now = Date.now();
        if (now - lastProgressAt >= 2000 || sent >= total) {
          const elapsedMs = now - sampleAt;
          if (elapsedMs >= 1000) {
            measuredBps = Math.max(0, ((sent - sampleBytes) / elapsedMs) * 1000);
            sampleAt = now;
            sampleBytes = sent;
          }
          lastProgressAt = now;
          void updateMappingProgress(claimed.id, workerId, sent, total, measuredBps).catch(() => {});
        }
      },
    });

    if (!(await markMappingProcessing(claimed.id, workerId, uploaded))) return;

    // Poll processing until VINOVO verifies the copy as playable. The
    // upload POST can already return canplay=true (observed live), in
    // which case the first poll completes immediately.
    const pollDeadline = Date.now() + vinovoProcessingTimeoutMs();
    for (;;) {
      if (controller.signal.aborted) {
        throw new VinovoError('timeout', 'VINOVO processing wait timed out.', { retryable: true });
      }
      const info = await client.fileInfo([uploaded.filecode], { signal: controller.signal });
      const entry = info[0];
      if (entry?.ready) {
        const check = await client.fileCheck([uploaded.filecode], { signal: controller.signal });
        if (check[0]?.active) {
          await completeMapping(claimed.id, workerId, uploaded);
          return;
        }
        // Ready but not yet Active: keep polling briefly.
      } else if (entry?.failed) {
        throw new VinovoError('upload_failed', 'VINOVO processing failed for the uploaded video.', {
          retryable: true,
        });
      }
      if (Date.now() >= pollDeadline) {
        throw new VinovoError('timeout', 'VINOVO processing did not finish in time.', {
          retryable: true,
        });
      }
      await sleep(vinovoProcessingPollMs(), controller.signal);
    }
  } catch (err) {
    const failure = stall.fired
      ? { message: 'Transfer stalled; will retry.', retryable: true }
      : {
          message: vinovoErrorMessage(err, 'VINOVO migration failed.'),
          retryable: isRetryableVinovoError(err),
        };
    await failMapping(claimed.id, workerId, failure).catch(() => {});
  } finally {
    clearTimeout(deadline);
    clearInterval(watchdog);
    clearInterval(heartbeat);
    if (tempPath) await fs.promises.rm(tempPath, { force: true }).catch(() => {});
  }
}

let lastSyncAt = 0;
let lastAccountRefreshAt = 0;

async function periodicTick(): Promise<void> {
  const now = Date.now();
  await recoverExpiredLeases().catch(() => {});
  if (now - lastSyncAt >= vinovoSyncIntervalMs()) {
    lastSyncAt = now;
    const userIds = await prisma.user.findMany({ select: { id: true }, take: 20 }).catch(() => []);
    for (const u of userIds) {
      await scanMappingsForUser(u.id).catch(() => {});
      await verifyCompletedMappings(u.id).catch(() => {});
      await prisma.vinovoSyncState.updateMany({
        where: { userId: u.id },
        data: { lastSyncAt: new Date(), lastError: null, lastErrorAt: null },
      }).catch(() => {});
    }
    await sweepOrphanTemps().catch(() => {});
  }
  // Automatic full synchronization (default every 24 hours): scan every
  // connected MEGA account for new/removed videos, then reconcile mappings
  // and force-verify completed VINOVO copies. Idempotent: repeated runs never
  // upload a video that already has a verified mapping, and never delete a
  // MEGA or VINOVO file.
  const autoDue = await prisma.vinovoSyncState.findMany({
    where: {
      OR: [{ lastAutoSyncAt: null }, { lastAutoSyncAt: { lte: new Date(Date.now() - vinovoAutoSyncIntervalMs()) } }],
    },
    select: { userId: true },
    take: 20,
  }).catch(() => []);
  for (const row of autoDue) {
    try {
      const accounts = await prisma.megaAccount.findMany({
        where: { userId: row.userId, status: { not: 'DISCONNECTED' } },
        select: { id: true },
      });
      for (const account of accounts) {
        await enqueueSync(account.id, 'vinovo-auto-sync').catch(() => {});
      }
      await scanMappingsForUser(row.userId).catch(() => {});
      await verifyCompletedMappings(row.userId, 5000, undefined, { force: true }).catch(() => {});
      await prisma.vinovoSyncState.update({
        where: { userId: row.userId },
        data: { lastAutoSyncAt: new Date(), lastSyncAt: new Date(), lastError: null, lastErrorAt: null },
      }).catch(() => {});
    } catch {
      // next periodic tick retries; never kill the worker loop
    }
  }
  if (now - lastSyncAt < vinovoSyncIntervalMs() && autoDue.length > 0) {
    await sweepOrphanTemps().catch(() => {});
  }
  if (now - lastAccountRefreshAt >= 60 * 60_000) {
    lastAccountRefreshAt = now;
    const userIds = await prisma.user.findMany({ select: { id: true }, take: 20 }).catch(() => []);
    for (const u of userIds) {
      await refreshVinovoAccount(u.id).catch(() => {});
    }
  }
}

/**
 * Start the single in-process migration loop. Idempotent per process;
 * DB leases keep multiple processes from double-uploading. Never starts
 * during `next build` or when VINOVO_WORKER_DISABLED is set.
 */
export function startVinovoWorker(): void {
  if (globalForWorker.__vinovoWorkerStarted) return;
  if (process.env.NEXT_PHASE !== undefined) return;
  // Migration is postponed and owned by a separate external process; the
  // web app must not start this loop implicitly. The external process (or a
  // deliberate future re-enable) opts in with VINOVO_WORKER_ENABLED=1.
  if (process.env.VINOVO_WORKER_ENABLED?.trim().toLowerCase() !== '1' && process.env.VINOVO_WORKER_ENABLED?.trim().toLowerCase() !== 'true') {
    return;
  }
  if (vinovoWorkerDisabled()) return;
  globalForWorker.__vinovoWorkerStarted = true;

  const workerId = `vinovo-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  const inFlight = new Set<Promise<void>>();

  const tick = async (): Promise<void> => {
    try {
      await periodicTick();
      while (inFlight.size < vinovoConcurrency()) {
        const claimed = await claimNextMapping(workerId).catch((err) => {
          // Never swallow claim failures silently again (a stale-code
          // worker once no-oped for hours). Log the safe error CODE
          // (Prisma Pxxxx / Postgres SQLSTATE / VinovoError code) next to
          // the sanitized message: vinovoErrorMessage alone collapses every
          // non-VinovoError to the fallback text, which made past claim
          // failures undiagnosable ("claim failed: claim failed").
          console.warn(
            `[vinovo] claim failed [${vinovoErrorCode(err)}]: ${vinovoErrorMessage(err, 'claim failed')}`,
          );
          return null;
        });
        if (!claimed) break;
        const run = processMapping(workerId, claimed).catch(() => {});
        void run.finally(() => inFlight.delete(run));
        inFlight.add(run);
      }
    } catch {
      // A failed tick must never kill the loop; the next tick retries.
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), vinovoWorkerPollMs());
  if (typeof timer.unref === 'function') timer.unref();
}
