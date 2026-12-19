/**
 * VINOVO migration service: MEGA->VINOVO mapping reconciliation, durable
 * claim/complete/fail transitions, account snapshots, verification sweeps
 * and the Settings dashboard snapshot.
 *
 * Invariants:
 *  - MEGA is the permanent source/backup. Nothing here ever deletes,
 *    moves or modifies a MEGA file, and nothing deletes a VINOVO file.
 *  - One VinovoMapping per Video (DB unique), so a MEGA file maps to at
 *    most one active VINOVO copy; re-upload after a source change clears
 *    the old filecode only when the new upload is claimed, and the old
 *    VINOVO copy is simply orphaned (never deleted).
 *  - All transitions that a worker publishes are fenced on
 *    (id, lockedBy) so a stale worker can never overwrite a newer claim.
 *  - Error text persisted here is always sanitized (no URLs/keys).
 */

import { prisma } from '../db';
import { Prisma } from '../../generated/client';
import { invalidateHomeFeed } from '../feedCache';
import { MEGA_ACCOUNT_STATUSES } from '../megaAccounts';
import { type VinovoClient } from './client';
import {
  retryBackoffMs,
  vinovoBatchSize,
  vinovoLeaseMs,
  vinovoMaxAttempts,
  vinovoVerifyIntervalMs,
} from './config';
import { sanitizeVinovoText, vinovoErrorCode, vinovoErrorMessage } from './errors';
import { sourceFingerprintFor } from './fingerprint';
import {
  createVinovoClientForUser,
  createVinovoClientWithKey,
  encryptVinovoApiKey,
  getVinovoConnectionState,
  maskApiKeyHint,
  validateApiKeyInput,
} from './credentials';
import { canonicalVinovoDownloadUrl, canonicalVinovoEmbedUrl } from './url';
import type {
  VinovoDashboardSnapshot,
  VinovoFileCheckEntry,
  VinovoFileImageEntry,
  VinovoFileInfoEntry,
} from './types';

export interface VinovoScanResult {
  discovered: number;
  created: number;
  queued: number;
  reset: number;
  unchanged: number;
}

interface VideoIdentityRow {
  id: number;
  megaAccountId: number | null;
  megaNodeId: string | null;
  megaFilename: string;
  fileSize: bigint | null;
  megaModifiedAt: Date | null;
  title: string;
}

async function ensureSyncState(userId: string) {
  return prisma.vinovoSyncState.upsert({
    where: { userId },
    update: {},
    create: { userId, paused: true },
  });
}

/**
 * Reconcile the user's DB video inventory (already synced from MEGA) into
 * VinovoMapping rows. Idempotent: unchanged fingerprints are untouched,
 * a changed source resets its mapping for re-upload, and mappings are
 * queued only while migration is unpaused.
 */
export async function scanMappingsForUser(userId: string): Promise<VinovoScanResult> {
  const state = await prisma.vinovoSyncState.upsert({
    where: { userId },
    update: {},
    create: { userId, paused: true },
  });
  const videos: VideoIdentityRow[] = await prisma.video.findMany({
    where: {
      megaNodeId: { not: null },
      megaAccount: {
        userId,
        status: { not: MEGA_ACCOUNT_STATUSES.DISCONNECTED },
      },
    },
    select: {
      id: true,
      megaAccountId: true,
      megaNodeId: true,
      megaFilename: true,
      fileSize: true,
      megaModifiedAt: true,
      title: true,
    },
  });
  const existing = await prisma.vinovoMapping.findMany({
    where: { userId },
    select: {
      id: true,
      videoId: true,
      sourceFingerprint: true,
      status: true,
      megaFilename: true,
      title: true,
      vinovoFilecode: true,
    },
  });
  const byVideo = new Map(existing.map((m) => [m.videoId, m]));

  let created = 0;
  let queued = 0;
  let reset = 0;
  let unchanged = 0;

  for (const video of videos) {
    if (video.megaAccountId === null || !video.megaNodeId) continue;
    const fingerprint = sourceFingerprintFor({
      megaNodeId: video.megaNodeId,
      fileSize: video.fileSize,
      megaModifiedAt: video.megaModifiedAt,
    });
    const current = byVideo.get(video.id);
    const queuedStatus = state.paused ? 'NOT_UPLOADED' : 'QUEUED';
    if (!current) {
      await prisma.vinovoMapping.create({
        data: {
          videoId: video.id,
          userId,
          megaAccountId: video.megaAccountId,
          megaNodeId: video.megaNodeId,
          megaFilename: video.megaFilename,
          sourceSize: video.fileSize,
          sourceModifiedAt: video.megaModifiedAt,
          sourceFingerprint: fingerprint,
          title: video.title,
          status: queuedStatus,
          maxAttempts: vinovoMaxAttempts(),
          nextRetryAt: state.paused ? null : new Date(),
        },
      });
      created++;
      if (!state.paused) queued++;
      continue;
    }
    // Hidden videos stay hidden: metadata may update but never re-upload.
    if (current.status === 'HIDDEN') {
      if (current.megaFilename !== video.megaFilename || current.title !== video.title) {
        await prisma.vinovoMapping.update({
          where: { id: current.id },
          data: { megaFilename: video.megaFilename, title: video.title },
        });
      }
      unchanged++;
      continue;
    }
    if (current.sourceFingerprint !== fingerprint) {
      // Source bytes changed under the same node: re-mirror. The old
      // VINOVO copy is orphaned (never deleted) and no longer referenced.
      await prisma.vinovoMapping.update({
        where: { id: current.id },
        data: {
          megaFilename: video.megaFilename,
          sourceSize: video.fileSize,
          sourceModifiedAt: video.megaModifiedAt,
          sourceFingerprint: fingerprint,
          title: video.title,
          status: queuedStatus,
          vinovoFilecode: null,
          embedUrl: null,
          downloadUrl: null,
          uploadAttempts: 0,
          maxAttempts: vinovoMaxAttempts(),
          nextRetryAt: state.paused ? null : new Date(),
          progressBytes: BigInt(0),
          progressTotal: video.fileSize,
          downloadBytes: BigInt(0),
          downloadStartedAt: null,
          downloadCompletedAt: null,
          downloadBytesPerSec: null,
          tempFilePath: null,
          lockedBy: null,
          leaseExpiresAt: null,
        },
      });
      reset++;
      if (!state.paused) queued++;
      continue;
    }
    // Case C: filename changed in MEGA (same bytes). Do NOT re-upload the
    // file; update metadata and queue a durable VINOVO title rename.
    if (current.megaFilename !== video.megaFilename) {
      await prisma.vinovoMapping.update({
        where: { id: current.id },
        data: { megaFilename: video.megaFilename, title: video.title },
      });
      if (current.status === 'COMPLETED' && current.vinovoFilecode) {
        const pendingRename = await prisma.vinovoOperation.findFirst({
          where: { userId, videoId: video.id, type: 'RENAME', status: { in: ['PENDING', 'PARTIAL', 'FAILED'] } },
          select: { id: true },
        });
        if (!pendingRename) {
          await prisma.vinovoOperation.create({
            data: {
              userId,
              videoId: video.id,
              megaAccountId: video.megaAccountId,
              megaFilename: video.megaFilename,
              vinovoFilecode: current.vinovoFilecode,
              type: 'RENAME',
              status: 'PENDING',
              megaStatus: 'COMPLETED',
              vinovoStatus: 'PENDING',
              payload: JSON.stringify({ newTitle: video.title }),
              nextRetryAt: new Date(),
            },
          });
        }
      }
      unchanged++;
      continue;
    }
    if (
      !state.paused &&
      (current.status === 'NOT_UPLOADED' || current.status === 'MISSING')
    ) {
      await prisma.vinovoMapping.update({
        where: { id: current.id },
        data: { status: 'QUEUED', nextRetryAt: new Date() },
      });
      queued++;
      continue;
    }
    unchanged++;
  }

  await prisma.vinovoSyncState.update({
    where: { userId },
    data: { lastScanAt: new Date(), lastError: null, lastErrorAt: null },
  });
  return { discovered: videos.length, created, queued, reset, unchanged };
}

export async function setMigrationPaused(userId: string, paused: boolean): Promise<void> {
  const state = await ensureSyncState(userId);
  await prisma.vinovoSyncState.update({
    where: { userId },
    data: {
      paused,
      startedAt: paused ? state.startedAt : state.startedAt ?? new Date(),
    },
  });
  if (!paused) {
    // Starting/resuming queues everything not yet mirrored (idempotent).
    await scanMappingsForUser(userId);
  }
}

/** Reset the retry budget for FAILED / NEEDS_RETRY mappings of this user. */
export async function retryFailedUploads(userId: string, mappingIds?: number[]): Promise<number> {
  await ensureSyncState(userId);
  const state = await prisma.vinovoSyncState.findUnique({ where: { userId } });
  const ids = mappingIds && mappingIds.length > 0 ? mappingIds.filter((n) => Number.isInteger(n) && n > 0) : null;
  if (mappingIds && ids !== null && ids.length === 0) return 0;
  const result = await prisma.vinovoMapping.updateMany({
    where: {
      userId,
      status: { in: ['FAILED', 'NEEDS_RETRY', 'MISSING'] },
      ...(ids ? { id: { in: ids } } : {}),
    },
    data: {
      status: state?.paused ? 'NOT_UPLOADED' : 'QUEUED',
      uploadAttempts: 0,
      maxAttempts: vinovoMaxAttempts(),
      nextRetryAt: state?.paused ? null : new Date(),
      lockedBy: null,
      leaseExpiresAt: null,
      tempFilePath: null,
      downloadBytes: BigInt(0),
      progressBytes: BigInt(0),
    },
  });
  return result.count;
}

/** Refresh the VINOVO-reported account snapshot. Never throws. */
export async function refreshVinovoAccount(
  userId: string,
  clientOverride?: Pick<VinovoClient, 'accountInfo'>,
): Promise<{ ok: boolean }> {
  await ensureSyncState(userId);
  try {
    const info = await (clientOverride ?? (await createVinovoClientForUser(userId))).accountInfo();
    await prisma.vinovoSyncState.update({
      where: { userId },
      data: {
        accountEmail: info.email || null,
        accountBalance: info.balance || null,
        accountStorageUsed: info.storageUsed || null,
        accountCheckedAt: new Date(),
        accountError: null,
        accountErrorAt: null,
      },
    });
    return { ok: true };
  } catch (err) {
    await prisma.vinovoSyncState.update({
      where: { userId },
      data: {
        accountError: vinovoErrorMessage(err, 'VINOVO account check failed.'),
        accountErrorAt: new Date(),
      },
    }).catch(() => {});
    return { ok: false };
  }
}

// ---------------------------------------------------------------------------
// Durable claim / publish transitions (fenced on lockedBy)
// ---------------------------------------------------------------------------

export interface ClaimedMapping {
  id: number;
  videoId: number;
  userId: string;
  megaAccountId: number;
  megaNodeId: string;
  megaFilename: string;
  sourceSize: bigint | null;
  uploadAttempts: number;
  maxAttempts: number;
  tempFilePath?: string | null;
}

/**
 * Two-stage pipeline: claim one video for the download phase (MEGA -> local
 * temp file). QUEUED (or NEEDS_RETRY whose backoff elapsed) becomes
 * DOWNLOADING with a fenced lease. The separate upload phase claims
 * WAITING_UPLOAD rows, so downloads and uploads run in parallel with
 * independent concurrency limits.
 */
export async function claimNextDownload(workerId: string): Promise<ClaimedMapping | null> {
  const utcNow = Prisma.sql`(now() AT TIME ZONE 'UTC')`;
  const leaseMs = vinovoLeaseMs();
  const rows = await prisma.$queryRaw<ClaimedMapping[]>`WITH next AS (
    SELECT m."id"
    FROM "VinovoMapping" m
    JOIN "VinovoSyncState" s ON s."userId" = m."userId"
    JOIN "MegaAccount" a ON a."id" = m."megaAccountId"
    WHERE s."paused" = false
      AND a."status" NOT IN ('DISCONNECTED', 'REAUTH_REQUIRED')
      AND (
        m."status" = 'QUEUED'
        OR (m."status" = 'NEEDS_RETRY' AND (m."nextRetryAt" IS NULL OR m."nextRetryAt" <= ${utcNow}))
      )
    ORDER BY m."id" ASC
    LIMIT 1
    FOR UPDATE OF m SKIP LOCKED
  )
  UPDATE "VinovoMapping" m
  SET "status" = 'DOWNLOADING',
      "lockedBy" = ${workerId},
      "leaseExpiresAt" = ${utcNow} + (${leaseMs} * interval '1 millisecond'),
      "lastAttemptAt" = ${utcNow},
      "downloadStartedAt" = ${utcNow},
      "downloadBytes" = 0,
      "downloadBytesPerSec" = NULL,
      "updatedAt" = ${utcNow}
  FROM next
  WHERE m."id" = next."id"
  RETURNING m."id", m."videoId", m."userId", m."megaAccountId", m."megaNodeId",
            m."megaFilename", m."sourceSize", m."uploadAttempts", m."maxAttempts", m."tempFilePath"`;
  return rows[0] ?? null;
}

/** Heartbeat during the download phase. False when the claim was lost. */
export async function heartbeatDownload(id: number, workerId: string): Promise<boolean> {
  const now = new Date();
  const result = await prisma.vinovoMapping.updateMany({
    where: { id, lockedBy: workerId, status: 'DOWNLOADING' },
    data: { leaseExpiresAt: new Date(now.getTime() + vinovoLeaseMs()), updatedAt: now },
  });
  return result.count > 0;
}

/** Persist download progress + measured download rate. */
export async function updateDownloadProgress(
  id: number,
  workerId: string,
  bytes: number,
  total: number,
  bytesPerSec?: number | null,
): Promise<void> {
  await prisma.vinovoMapping.updateMany({
    where: { id, lockedBy: workerId, status: 'DOWNLOADING' },
    data: {
      downloadBytes: BigInt(Math.max(0, Math.floor(bytes))),
      ...(bytesPerSec !== undefined && bytesPerSec !== null && Number.isFinite(bytesPerSec)
        ? { downloadBytesPerSec: Math.max(0, bytesPerSec) }
        : {}),
      progressUpdatedAt: new Date(),
    },
  }).catch(() => {});
  void total;
}

/**
 * Mark a completed download as WAITING_UPLOAD. The lease is released so the
 * upload pool (with its own concurrency) can claim it next; the temp file
 * path is durable in PostgreSQL so a restart can reuse it safely.
 */
export async function markMappingDownloaded(
  id: number,
  workerId: string,
  info: { tempFilePath: string; size: number; bytesPerSec: number | null },
): Promise<boolean> {
  const now = new Date();
  const result = await prisma.vinovoMapping.updateMany({
    where: { id, lockedBy: workerId, status: 'DOWNLOADING' },
    data: {
      status: 'WAITING_UPLOAD',
      tempFilePath: info.tempFilePath,
      downloadBytes: BigInt(Math.max(0, Math.floor(info.size))),
      downloadCompletedAt: now,
      downloadBytesPerSec: info.bytesPerSec,
      progressBytes: BigInt(0),
      lockedBy: null,
      leaseExpiresAt: null,
      updatedAt: now,
    },
  });
  return result.count > 0;
}

/** Claim one downloaded file for the upload phase (WAITING_UPLOAD -> UPLOADING). */
export async function claimNextUpload(workerId: string): Promise<ClaimedMapping | null> {
  const utcNow = Prisma.sql`(now() AT TIME ZONE 'UTC')`;
  const leaseMs = vinovoLeaseMs();
  const rows = await prisma.$queryRaw<ClaimedMapping[]>`WITH next AS (
    SELECT m."id"
    FROM "VinovoMapping" m
    JOIN "VinovoSyncState" s ON s."userId" = m."userId"
    JOIN "MegaAccount" a ON a."id" = m."megaAccountId"
    WHERE s."paused" = false
      AND a."status" NOT IN ('DISCONNECTED', 'REAUTH_REQUIRED')
      AND m."status" = 'WAITING_UPLOAD'
    ORDER BY m."id" ASC
    LIMIT 1
    FOR UPDATE OF m SKIP LOCKED
  )
  UPDATE "VinovoMapping" m
  SET "status" = 'UPLOADING',
      "lockedBy" = ${workerId},
      "leaseExpiresAt" = ${utcNow} + (${leaseMs} * interval '1 millisecond'),
      "lastAttemptAt" = ${utcNow},
      "lastUploadStartedAt" = ${utcNow},
      "updatedAt" = ${utcNow}
  FROM next
  WHERE m."id" = next."id"
  RETURNING m."id", m."videoId", m."userId", m."megaAccountId", m."megaNodeId",
            m."megaFilename", m."sourceSize", m."uploadAttempts", m."maxAttempts", m."tempFilePath"`;
  return rows[0] ?? null;
}

/**
 * Atomically claim one due mapping (QUEUED, or NEEDS_RETRY whose backoff
 * elapsed) for a user whose migration is unpaused and whose MEGA account
 * is still connected. SKIP LOCKED keeps concurrent workers apart.
 */
export async function claimNextMapping(workerId: string): Promise<ClaimedMapping | null> {
  // DB-side clock (same pattern as lib/preview/jobs.ts): a JS Date param
  // reused across comparisons/arithmetic loses its type in prepared
  // statements and fails with 42804.
  const utcNow = Prisma.sql`(now() AT TIME ZONE 'UTC')`;
  const leaseMs = vinovoLeaseMs();
  const rows = await prisma.$queryRaw<ClaimedMapping[]>`WITH next AS (
    SELECT m."id"
    FROM "VinovoMapping" m
    JOIN "VinovoSyncState" s ON s."userId" = m."userId"
    JOIN "MegaAccount" a ON a."id" = m."megaAccountId"
    WHERE s."paused" = false
      AND a."status" NOT IN ('DISCONNECTED', 'REAUTH_REQUIRED')
      AND (
        m."status" = 'QUEUED'
        OR (m."status" = 'NEEDS_RETRY' AND (m."nextRetryAt" IS NULL OR m."nextRetryAt" <= ${utcNow}))
      )
    ORDER BY m."id" ASC
    LIMIT 1
    FOR UPDATE OF m SKIP LOCKED
  )
  UPDATE "VinovoMapping" m
  SET "status" = 'UPLOADING',
      "lockedBy" = ${workerId},
      "leaseExpiresAt" = ${utcNow} + (${leaseMs} * interval '1 millisecond'),
      "lastAttemptAt" = ${utcNow},
      "lastUploadStartedAt" = ${utcNow},
      "updatedAt" = ${utcNow}
  FROM next
  WHERE m."id" = next."id"
  RETURNING m."id", m."videoId", m."userId", m."megaAccountId", m."megaNodeId",
            m."megaFilename", m."sourceSize", m."uploadAttempts", m."maxAttempts"`;
  return rows[0] ?? null;
}

/** Heartbeat: extend the lease. False when the claim was lost. */
export async function heartbeatMapping(id: number, workerId: string): Promise<boolean> {
  const now = new Date();
  const result = await prisma.vinovoMapping.updateMany({
    where: { id, lockedBy: workerId, status: { in: ['UPLOADING', 'PROCESSING', 'VERIFYING'] } },
    data: {
      leaseExpiresAt: new Date(now.getTime() + vinovoLeaseMs()),
      updatedAt: now,
    },
  });
  return result.count > 0;
}

/** Record that a real upload attempt is starting (counts against budget). */
export async function beginMappingAttempt(id: number, workerId: string): Promise<boolean> {
  const result = await prisma.vinovoMapping.updateMany({
    where: { id, lockedBy: workerId, status: 'UPLOADING' },
    data: {
      uploadAttempts: { increment: 1 },
      progressBytes: BigInt(0),
      updatedAt: new Date(),
    },
  });
  return result.count > 0;
}

/** Persist throttled upload progress (source bytes sent) for the dashboard. */
export async function updateMappingProgress(
  id: number,
  workerId: string,
  sent: number,
  total: number,
  bytesPerSec?: number | null,
): Promise<void> {
  const now = new Date();
  await prisma.vinovoMapping.updateMany({
    where: { id, lockedBy: workerId, status: { in: ['UPLOADING', 'PROCESSING'] } },
    data: {
      progressBytes: BigInt(Math.max(0, Math.floor(sent))),
      progressTotal: BigInt(Math.max(0, Math.floor(total))),
      progressUpdatedAt: now,
      ...(bytesPerSec !== undefined && bytesPerSec !== null && Number.isFinite(bytesPerSec)
        ? { bytesPerSec: Math.max(0, bytesPerSec) }
        : {}),
    },
  }).catch(() => {});
}

/** Move a claimed mapping to PROCESSING with the returned VINOVO file. */
export async function markMappingVerifying(id: number, workerId: string): Promise<boolean> {
  const result = await prisma.vinovoMapping.updateMany({
    where: { id, lockedBy: workerId, status: 'PROCESSING' },
    data: { status: 'VERIFYING', updatedAt: new Date() },
  });
  return result.count > 0;
}

export async function markMappingProcessing(
  id: number,
  workerId: string,
  file: { filecode: string; embedUrl: string; downloadUrl: string },
): Promise<boolean> {
  const result = await prisma.vinovoMapping.updateMany({
    where: { id, lockedBy: workerId, status: 'UPLOADING' },
    data: {
      status: 'PROCESSING',
      vinovoFilecode: file.filecode,
      embedUrl: file.embedUrl,
      downloadUrl: file.downloadUrl,
      updatedAt: new Date(),
    },
  });
  return result.count > 0;
}

/** Publish a verified playable copy. Only a fenced owner may complete. */
export async function completeMapping(
  id: number,
  workerId: string,
  file: { filecode: string; embedUrl: string; downloadUrl: string },
): Promise<boolean> {
  const now = new Date();
  const row = await prisma.vinovoMapping.findUnique({
    where: { id },
    select: { userId: true, progressTotal: true },
  });
  const result = await prisma.vinovoMapping.updateMany({
    where: { id, lockedBy: workerId, status: { in: ['UPLOADING', 'PROCESSING', 'VERIFYING'] } },
    data: {
      status: 'COMPLETED',
      vinovoFilecode: file.filecode,
      embedUrl: file.embedUrl,
      downloadUrl: file.downloadUrl,
      lastError: null,
      lastErrorAt: null,
      lastUploadCompletedAt: now,
      lastVerifiedAt: now,
      progressBytes: row?.progressTotal ?? BigInt(0),
      tempFilePath: null,
      lockedBy: null,
      leaseExpiresAt: null,
      updatedAt: now,
    },
  });
  if (result.count > 0 && row) invalidateHomeFeed(row.userId);
  return result.count > 0;
}

export interface MappingFailure {
  /** Sanitized message safe to persist/show. */
  message: string;
  retryable: boolean;
}

/**
 * Fail the current attempt (fenced). Retryable failures with budget left
 * go to NEEDS_RETRY with exponential backoff; everything else is FAILED
 * until the user presses Retry failed. Crucially, an existing COMPLETED
 * copy's filecode is never cleared here - a failed re-upload cannot
 * replace a good mapping (status only leaves COMPLETED via scan reset
 * on a source change, or the verification sweep on a missing copy).
 */
export async function failMapping(
  id: number,
  workerId: string,
  failure: MappingFailure,
): Promise<{ status: 'NEEDS_RETRY' | 'FAILED' | 'NONE'; keptTempFile: boolean }> {
  const row = await prisma.vinovoMapping.findUnique({
    where: { id },
    select: { uploadAttempts: true, maxAttempts: true },
  });
  if (!row) return { status: 'NONE', keptTempFile: false };
  const now = new Date();
  const exhausted = row.uploadAttempts >= row.maxAttempts;
  const retry = failure.retryable && !exhausted;
  const result = await prisma.vinovoMapping.updateMany({
    where: { id, lockedBy: workerId, status: { in: ['DOWNLOADING', 'UPLOADING', 'PROCESSING', 'VERIFYING'] } },
    data: {
      status: retry ? 'NEEDS_RETRY' : 'FAILED',
      nextRetryAt: retry ? new Date(now.getTime() + retryBackoffMs(Math.max(1, row.uploadAttempts))) : null,
      lastError: sanitizeVinovoText(failure.message, 'VINOVO migration failed.'),
      lastErrorAt: now,
      // A failed download cannot reuse its temp file; a failed upload may
      // keep the verified local file for the next retry (the worker clears
      // tempFilePath after a terminal failure / successful completion).
      ...(retry ? {} : { tempFilePath: null }),
      lockedBy: null,
      leaseExpiresAt: null,
      updatedAt: now,
    },
  });
  if (result.count === 0) return { status: 'NONE', keptTempFile: false };
  return { status: retry ? 'NEEDS_RETRY' : 'FAILED', keptTempFile: retry };
}

/** Return mappings whose worker died (expired lease) to the retry pool. */
export async function recoverExpiredLeases(): Promise<number> {
  const now = new Date();
  const stale = await prisma.vinovoMapping.findMany({
    where: {
      status: { in: ['DOWNLOADING', 'UPLOADING', 'PROCESSING', 'VERIFYING'] },
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }],
    },
    select: { id: true, uploadAttempts: true, maxAttempts: true, status: true },
  });
  let recovered = 0;
  for (const row of stale) {
    const exhausted = row.uploadAttempts >= row.maxAttempts;
    // An interrupted download has no usable temp file; it must go back
    // through the download phase. An interrupted upload keeps its claimed
    // temp file (if any) so the next attempt can reuse it.
    const result = await prisma.vinovoMapping.updateMany({
      where: {
        id: row.id,
        status: row.status,
        OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }],
      },
      data: {
        status: exhausted ? 'FAILED' : 'NEEDS_RETRY',
        nextRetryAt: exhausted ? null : new Date(now.getTime() + retryBackoffMs(Math.max(1, row.uploadAttempts))),
        lastError: exhausted
          ? 'Upload attempts exhausted after worker interruptions.'
          : 'Upload worker was interrupted; the video will be retried.',
        lastErrorAt: now,
        ...(row.status === 'DOWNLOADING' || exhausted ? { tempFilePath: null } : {}),
        lockedBy: null,
        leaseExpiresAt: null,
        updatedAt: now,
      },
    });
    recovered += result.count;
  }
  return recovered;
}

/**
 * Periodic existence sweep: COMPLETED copies whose last verification is
 * older than the verify interval are re-checked via /file/check (batched).
 * A copy VINOVO reports as not found becomes MISSING -> QUEUED for
 * re-upload from the untouched MEGA original. VINOVO files are never
 * deleted by this sweep.
 */
export async function verifyCompletedMappings(
  userId: string,
  limit = 500,
  clientOverride?: Pick<VinovoClient, 'fileCheck'>,
  opts?: { force?: boolean },
): Promise<{ checked: number; missing: number }> {
  const cutoff = new Date(Date.now() - vinovoVerifyIntervalMs());
  const rows = await prisma.vinovoMapping.findMany({
    where: {
      userId,
      status: 'COMPLETED',
      vinovoFilecode: { not: null },
      ...(opts?.force
        ? {}
        : { OR: [{ lastVerifiedAt: null }, { lastVerifiedAt: { lt: cutoff } }] }),
    },
    select: { id: true, vinovoFilecode: true },
    take: Math.min(Math.max(1, limit), 5000),
  });
  if (rows.length === 0) return { checked: 0, missing: 0 };
  const client = clientOverride ?? (await createVinovoClientForUser(userId).catch(() => null));
  if (!client) return { checked: 0, missing: 0 };
  const batch = vinovoBatchSize();
  let checked = 0;
  let missing = 0;
  for (let i = 0; i < rows.length; i += batch) {
    const slice = rows.slice(i, i + batch);
    const codes = slice.map((r) => r.vinovoFilecode!).filter(Boolean);
    const entries = await client.fileCheck(codes).catch(() => null);
    if (!entries) break; // leave for the next sweep; never fail copies on network errors
    const byCode = new Map<string, VinovoFileCheckEntry>(entries.map((e) => [e.filecode, e]));
    for (const row of slice) {
      const entry = row.vinovoFilecode ? byCode.get(row.vinovoFilecode) : undefined;
      checked++;
      if (entry && entry.active) {
        await prisma.vinovoMapping.update({
          where: { id: row.id },
          data: { lastVerifiedAt: new Date() },
        });
      } else if (entry && entry.status.trim().toLowerCase() === 'not found') {
        const updated = await prisma.vinovoMapping.updateMany({
          where: { id: row.id, status: 'COMPLETED' },
          data: {
            status: 'MISSING',
            vinovoFilecode: null,
            embedUrl: null,
            downloadUrl: null,
            uploadAttempts: 0,
            maxAttempts: vinovoMaxAttempts(),
            nextRetryAt: new Date(),
            lastError: 'The VINOVO copy was reported missing; the MEGA original will be re-uploaded.',
            lastErrorAt: new Date(),
            updatedAt: new Date(),
          },
        });
        missing += updated.count;
      }
      // Entries absent from the response: leave untouched (inconclusive).
    }
  }
  // MISSING becomes eligible for upload on the next claim tick/scan.
  // VINOVO-only imports (megaAccountId null) have no MEGA source to upload,
  // so they stay MISSING (hidden) until a re-import finds them again.
  await prisma.vinovoMapping.updateMany({
    where: { userId, status: 'MISSING', megaAccountId: { not: null } },
    data: { status: 'QUEUED', nextRetryAt: new Date() },
  });
  return { checked, missing };
}

// ---------------------------------------------------------------------------
// File management (display rename, hide, upload state, download link)
// ---------------------------------------------------------------------------

export class VinovoManageError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'VinovoManageError';
    this.status = status;
  }
}

/** Hide a video from the visible MegaTube library without touching files. */
export async function hideVideoFromLibrary(videoId: number, userId: string): Promise<{ id: number; status: string }> {
  if (!Number.isInteger(videoId) || videoId <= 0) {
    throw new VinovoManageError(400, 'Invalid video ID.');
  }
  const mapping = await prisma.vinovoMapping.findFirst({
    where: { videoId, userId },
    select: { id: true, status: true },
  });
  if (!mapping) throw new VinovoManageError(404, 'Video not found.');
  if (mapping.status === 'UPLOADING' || mapping.status === 'PROCESSING') {
    throw new VinovoManageError(409, 'This video is uploading right now. Wait for it to finish before hiding it.');
  }
  if (mapping.status === 'HIDDEN') return { id: videoId, status: 'HIDDEN' };
  await prisma.vinovoMapping.update({
    where: { id: mapping.id },
    data: { status: 'HIDDEN', lockedBy: null, leaseExpiresAt: null, updatedAt: new Date() },
  });
  invalidateHomeFeed(userId);
  return { id: videoId, status: 'HIDDEN' };
}

/**
 * Rename only the VINOVO display title, then update MegaTube metadata. The
 * original MEGA filename and MEGA node are never changed.
 */
export async function renameVinovoDisplayTitle(
  videoId: number,
  userId: string,
  rawTitle: unknown,
  clientOverride?: Pick<VinovoClient, 'fileRename'>,
): Promise<{ id: number; title: string; megaFilename: string }> {
  if (!Number.isInteger(videoId) || videoId <= 0) {
    throw new VinovoManageError(400, 'Invalid video ID.');
  }
  if (typeof rawTitle !== 'string' || !rawTitle.trim()) {
    throw new VinovoManageError(400, 'A new display title is required.');
  }
  const title = rawTitle.trim();
  if (title.length > 240) {
    throw new VinovoManageError(400, 'The display title must be 240 characters or fewer.');
  }
  if (/[\x00-\x1f\x7f]/.test(title)) {
    throw new VinovoManageError(400, 'The display title contains invalid characters.');
  }
  const video = await prisma.video.findFirst({
    where: { id: videoId, OR: [{ megaAccount: { userId } }, { ownerUserId: userId }] },
    select: {
      id: true,
      title: true,
      megaFilename: true,
      vinovoMapping: { select: { id: true, status: true, vinovoFilecode: true } },
    },
  });
  if (!video) throw new VinovoManageError(404, 'Video not found.');
  const mapping = video.vinovoMapping;
  if (!mapping) throw new VinovoManageError(409, 'This video has no VINOVO mapping yet.');
  if (mapping.status !== 'COMPLETED' || !mapping.vinovoFilecode) {
    throw new VinovoManageError(409, 'The VINOVO copy is not ready, so it cannot be renamed.');
  }
  if (title === video.title) {
    throw new VinovoManageError(400, 'The new title is the same as the current title.');
  }
  const client = clientOverride ?? (await createVinovoClientForUser(userId));
  try {
    await client.fileRename(mapping.vinovoFilecode, title);
  } catch (err) {
    const message = vinovoErrorMessage(err, 'VINOVO could not rename the file.');
    const status = err && typeof err === 'object' && 'httpStatus' in err && (err as { httpStatus?: number }).httpStatus === 404 ? 404 : 502;
    throw new VinovoManageError(status, message);
  }
  const updated = await prisma.$transaction([
    prisma.video.update({ where: { id: video.id }, data: { title } }),
    prisma.vinovoMapping.update({ where: { id: mapping.id }, data: { title } }),
  ]);
  invalidateHomeFeed(userId);
  void updated;
  return { id: video.id, title, megaFilename: video.megaFilename };
}

/**
 * Fresh VINOVO download URL for a verified mapping. Always checks the file
 * is active now so an expired/removed link is never handed out.
 */
export async function getVinovoDownloadForUser(
  videoId: number,
  userId: string,
  clientOverride?: Pick<VinovoClient, 'freshDownloadUrl'>,
): Promise<{ url: string; filename: string; filecode: string }> {
  if (!Number.isInteger(videoId) || videoId <= 0) {
    throw new VinovoManageError(400, 'Invalid video ID.');
  }
  const video = await prisma.video.findFirst({
    where: { id: videoId, OR: [{ megaAccount: { userId } }, { ownerUserId: userId }] },
    select: {
      id: true,
      title: true,
      megaFilename: true,
      vinovoMapping: { select: { status: true, vinovoFilecode: true, downloadUrl: true } },
    },
  });
  if (!video) throw new VinovoManageError(404, 'Video not found.');
  const mapping = video.vinovoMapping;
  if (!mapping || mapping.status !== 'COMPLETED' || !mapping.vinovoFilecode) {
    throw new VinovoManageError(409, 'This video has no verified VINOVO copy to download.');
  }
  const client = clientOverride ?? (await createVinovoClientForUser(userId));
  try {
    const fresh = await client.freshDownloadUrl(mapping.vinovoFilecode);
    return {
      url: fresh.url,
      filecode: fresh.filecode,
      filename: video.megaFilename || video.title || `${mapping.vinovoFilecode}.mp4`,
    };
  } catch (err) {
    throw new VinovoManageError(502, vinovoErrorMessage(err, 'Could not get a VINOVO download link.'));
  }
}

export interface VinovoFileDetails {
  videoId: number;
  title: string;
  megaFilename: string;
  slug: string;
  status: string;
  vinovoFilecode: string | null;
  embedUrl: string | null;
  downloadUrl: string | null;
  lastVerifiedAt: string | null;
  uploadAttempts: number;
  maxAttempts: number;
  lastError: string | null;
  live: {
    checked: boolean;
    active: boolean | null;
    ready: boolean | null;
    status: number | string | null;
    canplay: boolean | null;
    title: string | null;
    size: string | null;
    length: string | null;
    singleImg: string | null;
    splashImg: string | null;
    thumbImg: string | null;
    error: string | null;
  };
}

/** Combine stored mapping data with a live VINOVO check for the file panel. */
export async function getVinovoFileDetails(
  videoId: number,
  userId: string,
  clientOverride?: Pick<VinovoClient, 'fileInfo' | 'fileCheck' | 'fileImage'>,
): Promise<VinovoFileDetails> {
  if (!Number.isInteger(videoId) || videoId <= 0) {
    throw new VinovoManageError(400, 'Invalid video ID.');
  }
  const video = await prisma.video.findFirst({
    where: { id: videoId, OR: [{ megaAccount: { userId } }, { ownerUserId: userId }] },
    select: {
      id: true,
      title: true,
      megaFilename: true,
      slug: true,
      vinovoMapping: {
        select: {
          status: true,
          vinovoFilecode: true,
          embedUrl: true,
          downloadUrl: true,
          lastVerifiedAt: true,
          uploadAttempts: true,
          maxAttempts: true,
          lastError: true,
        },
      },
    },
  });
  if (!video) throw new VinovoManageError(404, 'Video not found.');
  const m = video.vinovoMapping;
  const base: VinovoFileDetails = {
    videoId: video.id,
    title: video.title,
    megaFilename: video.megaFilename,
    slug: video.slug,
    status: m?.status ?? 'NOT_UPLOADED',
    vinovoFilecode: m?.vinovoFilecode ?? null,
    embedUrl: m?.embedUrl ?? null,
    downloadUrl: m?.downloadUrl ?? (m?.vinovoFilecode ? canonicalVinovoDownloadUrl(m.vinovoFilecode) : null),
    lastVerifiedAt: m?.lastVerifiedAt?.toISOString() ?? null,
    uploadAttempts: m?.uploadAttempts ?? 0,
    maxAttempts: m?.maxAttempts ?? 0,
    lastError: m?.lastError ?? null,
    live: {
      checked: false,
      active: null,
      ready: null,
      status: null,
      canplay: null,
      title: null,
      size: null,
      length: null,
      singleImg: null,
      splashImg: null,
      thumbImg: null,
      error: null,
    },
  };
  if (!m?.vinovoFilecode) return base;
  try {
    const client = clientOverride ?? (await createVinovoClientForUser(userId));
    const [infoList, checkList, image] = await Promise.all([
      client.fileInfo([m.vinovoFilecode]),
      client.fileCheck([m.vinovoFilecode]),
      client.fileImage(m.vinovoFilecode).catch(() => null as VinovoFileImageEntry | null),
    ]);
    const info: VinovoFileInfoEntry | undefined = infoList.find((e) => e.filecode === m.vinovoFilecode);
    const check: VinovoFileCheckEntry | undefined = checkList.find((e) => e.filecode === m.vinovoFilecode);
    base.live = {
      checked: true,
      active: check ? check.active : null,
      ready: info ? info.ready : null,
      status: info ? info.status : check ? check.status : null,
      canplay: info ? info.canplay : null,
      title: info?.title ?? null,
      size: info?.size ?? null,
      length: info?.length ?? null,
      singleImg: image?.singleImg ?? info?.singleImg ?? null,
      splashImg: image?.splashImg ?? info?.splashImg ?? null,
      thumbImg: image?.thumbImg ?? null,
      error: null,
    };
  } catch (err) {
    base.live.error = vinovoErrorMessage(err, 'Could not check VINOVO right now.');
  }
  return base;
}

/**
 * Manual "Synchronize now": enqueue a MEGA scan for every connected account,
 * reconcile mappings, and force-verify completed copies.
 */
export async function synchronizeNow(
  userId: string,
  deps?: { enqueueSync?: (accountId: number, source: string) => Promise<unknown> },
): Promise<{ accountsQueued: number; scan: VinovoScanResult; checked: number; missing: number }> {
  await ensureSyncState(userId);
  const accounts = await prisma.megaAccount.findMany({
    where: { userId, status: { not: MEGA_ACCOUNT_STATUSES.DISCONNECTED } },
    select: { id: true },
  });
  let accountsQueued = 0;
  const enqueue = deps?.enqueueSync ?? (await import('../sync/queue')).enqueueSync;
  for (const account of accounts) {
    try {
      const outcome = await enqueue(account.id, 'vinovo-sync-now');
      if (outcome === 'queued' || outcome === 'already-pending') accountsQueued++;
    } catch {
      // one account failure must not block the rest
    }
  }
  const scan = await scanMappingsForUser(userId);
  const verified = await verifyCompletedMappings(userId, 5000, undefined, { force: true }).catch(() => ({ checked: 0, missing: 0 }));
  const summary = {
    checked: scan.discovered + verified.checked,
    differences: scan.created + scan.reset + scan.queued + verified.missing,
    uploadsQueued: scan.queued + verified.missing,
    restored: scan.created + scan.queued,
    errors: 0,
  };
  await prisma.vinovoSyncState.update({
    where: { userId },
    data: {
      lastSyncAt: new Date(),
      lastAutoSyncAt: new Date(),
      lastSyncSummary: JSON.stringify(summary),
      lastError: null,
      lastErrorAt: null,
    },
  });
  return { accountsQueued, scan, checked: verified.checked, missing: verified.missing };
}

// ---------------------------------------------------------------------------
// Per-video management table (searchable, paginated, account-filtered)
// ---------------------------------------------------------------------------

export interface ListMappingsOptions {
  status?: string;
  accountId?: number;
  search?: string;
  page?: number;
  perPage?: number;
}

const STATUS_FILTER_GROUPS: Record<string, string[]> = {
  pending: ['NOT_UPLOADED', 'QUEUED', 'WAITING_UPLOAD'],
  downloading: ['DOWNLOADING'],
  uploading: ['UPLOADING'],
  processing: ['PROCESSING', 'VERIFYING'],
  completed: ['COMPLETED'],
  failed: ['FAILED'],
  retry: ['NEEDS_RETRY'],
  missing: ['MISSING'],
  hidden: ['HIDDEN'],
};

export async function listVinovoMappings(
  userId: string,
  opts: ListMappingsOptions = {},
): Promise<{
  items: import('./types').VinovoMappingRow[];
  total: number;
  page: number;
  perPage: number;
  totalPages: number;
}> {
  const page = Math.max(1, Math.floor(opts.page ?? 1));
  const perPage = Math.min(100, Math.max(1, Math.floor(opts.perPage ?? 25)));
  const status = (opts.status ?? '').trim().toLowerCase();
  const statuses = STATUS_FILTER_GROUPS[status] ?? (status && status !== 'all' ? [status.toUpperCase()] : null);
  const search = (opts.search ?? '').trim();
  const where: Prisma.VinovoMappingWhereInput = {
    userId,
    ...(statuses ? { status: { in: statuses } } : {}),
    ...(opts.accountId && Number.isInteger(opts.accountId) ? { megaAccountId: opts.accountId } : {}),
    ...(search
      ? {
          OR: [
            { title: { contains: search, mode: 'insensitive' } },
            { megaFilename: { contains: search, mode: 'insensitive' } },
            { megaNodeId: { contains: search, mode: 'insensitive' } },
            { vinovoFilecode: { contains: search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.vinovoMapping.findMany({
      where,
      orderBy: [{ id: 'asc' }],
      skip: (page - 1) * perPage,
      take: perPage,
      include: {
        video: { select: { title: true, fileSize: true, slug: true } },
        megaAccount: { select: { id: true, label: true, megaEmail: true } },
      },
    }),
    prisma.vinovoMapping.count({ where }),
  ]);

  const items = rows.map((m) => {
    const downloadStatus =
      m.status === 'DOWNLOADING'
        ? 'downloading'
        : m.downloadCompletedAt !== null
          ? 'completed'
          : m.status === 'FAILED'
            ? 'failed'
            : 'pending';
    const uploadStatus =
      m.status === 'COMPLETED'
        ? 'completed'
        : m.status === 'FAILED'
          ? 'failed'
          : m.status === 'HIDDEN'
            ? 'hidden'
            : m.status === 'UPLOADING'
              ? 'uploading'
              : m.status === 'PROCESSING'
                ? 'processing'
                : m.status === 'VERIFYING'
                  ? 'verifying'
                  : m.status === 'WAITING_UPLOAD'
                    ? 'waiting'
                    : 'pending';
    const verificationStatus =
      m.status === 'COMPLETED'
        ? m.lastVerifiedAt
          ? 'verified'
          : 'unverified'
        : m.status === 'MISSING'
          ? 'missing'
          : m.status === 'PROCESSING' || m.status === 'VERIFYING'
            ? 'pending'
            : m.vinovoFilecode
              ? 'unverified'
              : 'not_uploaded';
    const sourceSize = m.sourceSize === null ? null : Number(m.sourceSize);
    const uploadBytes = Number(m.progressBytes);
    const uploadTotal = m.progressTotal === null ? sourceSize : Number(m.progressTotal);
    const downloadBytes = Number(m.downloadBytes);
    let speed: number | null = null;
    let etaSeconds: number | null = null;
    const fresh = m.progressUpdatedAt !== null && Date.now() - m.progressUpdatedAt.getTime() <= 120_000;
    if (m.status === 'UPLOADING' && fresh && m.bytesPerSec && m.bytesPerSec > 0) {
      speed = m.bytesPerSec;
      if (uploadTotal && uploadTotal > uploadBytes) etaSeconds = Math.max(1, Math.round((uploadTotal - uploadBytes) / speed));
    } else if (m.status === 'DOWNLOADING' && fresh && m.downloadBytesPerSec && m.downloadBytesPerSec > 0) {
      speed = m.downloadBytesPerSec;
      if (sourceSize && sourceSize > downloadBytes) etaSeconds = Math.max(1, Math.round((sourceSize - downloadBytes) / speed));
    }
    return {
      id: m.id,
      videoId: m.videoId,
      title: m.title ?? m.video?.title ?? m.megaFilename,
      megaFilename: m.megaFilename,
      megaAccountId: m.megaAccountId,
      megaAccountLabel: m.megaAccount?.label ?? String(m.megaAccountId),
      megaAccountEmail: m.megaAccount?.megaEmail ?? '',
      fileSize: m.sourceSize === null ? null : String(m.sourceSize),
      status: m.status as import('./types').VinovoMappingStatus,
      downloadStatus,
      downloadBytes,
      downloadBytesPerSec: m.downloadBytesPerSec,
      downloadStartedAt: m.downloadStartedAt?.toISOString() ?? null,
      downloadCompletedAt: m.downloadCompletedAt?.toISOString() ?? null,
      uploadStatus,
      progressBytes: uploadBytes,
      progressTotal: uploadTotal,
      uploadPercent:
        m.status === 'UPLOADING' && uploadTotal && uploadTotal > 0
          ? Math.min(100, Math.round((uploadBytes / uploadTotal) * 100))
          : m.status === 'COMPLETED'
            ? 100
            : null,
      bytesPerSec: speed,
      etaSeconds,
      uploadAttempts: m.uploadAttempts,
      maxAttempts: m.maxAttempts,
      lastError: m.lastError,
      vinovoFilecode: m.vinovoFilecode,
      verificationStatus,
      lastVerifiedAt: m.lastVerifiedAt?.toISOString() ?? null,
      lastUploadCompletedAt: m.lastUploadCompletedAt?.toISOString() ?? null,
      lastSyncAt: (m.lastUploadCompletedAt ?? m.lastVerifiedAt ?? m.updatedAt)?.toISOString() ?? null,
      updatedAt: m.updatedAt.toISOString(),
    };
  });

  return {
    items,
    total,
    page,
    perPage,
    totalPages: Math.max(1, Math.ceil(total / perPage)),
  };
}

// ---------------------------------------------------------------------------
// Dashboard snapshot (VINOVO-reported vs MegaTube-calculated stay separate)
// ---------------------------------------------------------------------------

/**
 * Parse a VINOVO size string ("1234567", "1.2 GB", "847 MB") into bytes.
 * Returns null for anything unparseable - never guesses.
 */
export function parseVinovoSizeBytes(raw: string | null | undefined): bigint | null {
  if (!raw) return null;
  const m = /^\s*([\d][\d.,]*)\s*(TB|GB|MB|KB|PB|B)?\s*$/i.exec(raw);
  if (!m) return null;
  const value = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(value) || value < 0) return null;
  const unit = (m[2] ?? 'B').toUpperCase();
  const mult = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4, PB: 1024 ** 5 }[unit] ?? 1;
  return BigInt(Math.round(value * mult));
}

/** Parse a VINOVO length ("754", "12:34", "1:02:03") into seconds. */
export function parseVinovoDurationSeconds(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const text = raw.trim();
  if (/^\d+$/.test(text)) return Number(text);
  const parts = text.split(':');
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !/^\d+$/.test(p))) return null;
  const nums = parts.map(Number);
  return nums.reduce((acc, n) => acc * 60 + n, 0);
}

export interface VinovoImportResult {
  imported: number;
  updated: number;
  skippedForeign: number;
  seen: number;
  missingMarked: number;
}

/**
 * Reconcile the user's VINOVO account library (GET /file/list) into
 * MegaTube rows. Videos already tracked from MEGA keep their identity and
 * gain/refresh their VINOVO mapping; files with no local row become
 * VINOVO-only videos owned by this user (ownerUserId) with a COMPLETED
 * mapping so they appear in the library and play immediately.
 *
 * Safety: a filecode already mapped to ANOTHER user is skipped, never
 * reassigned. Imported-only files missing from a full listing are marked
 * MISSING (hidden from playback-ready discovery) - never deleted.
 */
export async function importVinovoFilesForUser(
  userId: string,
  clientOverride?: Pick<VinovoClient, 'fileList' | 'accountInfo'>,
): Promise<VinovoImportResult> {
  const client = clientOverride ?? (await createVinovoClientForUser(userId));
  const seenCodes = new Set<string>();
  let imported = 0;
  let updated = 0;
  let skippedForeign = 0;
  let page = 1;
  const MAX_PAGES = 500;

  // Creator/title structure from the provider filename: established
  // conventions first ("Creator - Title", "Watch Creator - Title",
  // "Creator_-_Title"), then longest known-creator prefix for plain
  // underscore names ("Domina_Elara_Good_Boy..."). The raw provider title
  // is preserved as megaFilename; only display title/creator are parsed.
  const { parseVideoMetadataWithKnownCreators } = await import('../titles');
  const { resolveCreatorIdForParsed, reconcileCreatorsForUser } = await import('../creators');
  const knownCreators = (
    await prisma.creator.findMany({ where: { userId }, select: { name: true } })
  ).map((c) => c.name);
  const creatorCache = new Map<string, number>();

  for (;;) {
    const result = await client.fileList({ page, perPage: 200 });
    if (result.files.length === 0) break;
    for (const file of result.files) {
      const code = file.filecode;
      if (!code) continue;
      seenCodes.add(code);
      const rawTitle = (file.title ?? '').trim().slice(0, 500) || `${code}.mp4`;
      const parsed = parseVideoMetadataWithKnownCreators(rawTitle, knownCreators);
      const title = parsed.title;
      const size = parseVinovoSizeBytes(file.size);
      const duration = parseVinovoDurationSeconds(file.length);
      const thumb = file.singleImg ?? file.splashImg ?? null;
      const embedUrl = canonicalVinovoEmbedUrl(code);

      const existing = await prisma.vinovoMapping.findUnique({
        where: { vinovoFilecode: code },
        select: { id: true, userId: true, videoId: true, megaAccountId: true },
      });
      if (existing && existing.userId !== userId) {
        skippedForeign++;
        continue;
      }
      if (existing) {
        // Provider thumbnail wins whenever VINOVO supplies one (spec §8.1).
        const vinovoOnlyCreator =
          existing.megaAccountId === null && parsed.creator
            ? await resolveCreatorIdForParsed(userId, parsed.creator, creatorCache)
            : null;
        await prisma.$transaction([
          prisma.video.update({
            where: { id: existing.videoId },
            data: {
              // Respect a user-chosen display title on MEGA-sourced videos;
              // VINOVO is the source of truth only for VINOVO-only rows.
              ...(file.title && existing.megaAccountId === null ? { title } : {}),
              ...(vinovoOnlyCreator
                ? { creatorId: vinovoOnlyCreator.creatorId, creatorAssignment: vinovoOnlyCreator.assignment }
                : {}),
              ...(size !== null ? { fileSize: size } : {}),
              ...(duration !== null ? { duration } : {}),
              ...(thumb ? { thumbnail: thumb } : {}),
            },
          }),
          prisma.vinovoMapping.update({
            where: { id: existing.id },
            data: {
              status: 'COMPLETED',
              embedUrl,
              downloadUrl: canonicalVinovoDownloadUrl(code),
              lastVerifiedAt: new Date(),
              lastError: null,
              title: file.title ? title : undefined,
            },
          }),
        ]);
        updated++;
        continue;
      }
      const slug = `vinovo-${code}`;
      const resolved = await resolveCreatorIdForParsed(userId, parsed.creator, creatorCache);
      if (parsed.creator && !knownCreators.includes(parsed.creator)) {
        knownCreators.push(parsed.creator);
      }
      const created = await prisma.video.create({
        data: {
          ownerUserId: userId,
          // Original provider filename preserved verbatim (downloads,
          // identity); display title/creator come from the parser.
          megaFilename: rawTitle,
          title,
          slug,
          creatorId: resolved.creatorId,
          creatorAssignment: resolved.assignment,
          fileSize: size,
          duration,
          thumbnail: thumb,
          thumbnailAvailable: Boolean(thumb),
        },
        select: { id: true },
      });
      await prisma.vinovoMapping.create({
        data: {
          videoId: created.id,
          userId,
          megaAccountId: null,
          megaNodeId: null,
          megaFilename: rawTitle,
          sourceSize: size,
          sourceFingerprint: `vinovo:${code}`,
          title,
          status: 'COMPLETED',
          vinovoFilecode: code,
          embedUrl,
          downloadUrl: canonicalVinovoDownloadUrl(code),
          lastVerifiedAt: new Date(),
          lastUploadCompletedAt: new Date(),
        },
      });
      imported++;
    }
    if (result.totalPages !== null && page >= result.totalPages) break;
    if (result.files.length < 200) break;
    page++;
    if (page > MAX_PAGES) break;
  }

  // Imported-only files absent from a complete own-account listing are gone
  // from VINOVO (or no longer playable): hide them, never delete rows.
  const importedOnly = await prisma.vinovoMapping.findMany({
    where: { userId, megaAccountId: null, status: 'COMPLETED', vinovoFilecode: { not: null } },
    select: { id: true, vinovoFilecode: true },
  });
  let missingMarked = 0;
  for (const row of importedOnly) {
    if (row.vinovoFilecode && !seenCodes.has(row.vinovoFilecode)) {
      await prisma.vinovoMapping.update({
        where: { id: row.id },
        data: { status: 'MISSING', lastError: 'No longer listed in your VINOVO account.', lastErrorAt: new Date() },
      });
      missingMarked++;
    }
  }

  await prisma.vinovoSyncState.update({
    where: { userId },
    data: { lastImportAt: new Date(), lastImportCount: seenCodes.size },
  }).catch(() => {});

  // Creator/title reconciliation across the user's whole library: repairs
  // "Unknown Creator" groupings and filename-derived titles using the
  // restored conventions + known-creator matching. Manual assignments and
  // user-chosen titles are preserved; failures never fail the import.
  await reconcileCreatorsForUser(userId).catch(() => {});

  invalidateHomeFeed(userId);
  return { imported, updated, skippedForeign, seen: seenCodes.size, missingMarked };
}

export interface VinovoConnectResult {
  ok: true;
  apiKeyHint: string;
  account: { email: string | null; balance: string | null; storageUsed: string | null };
  import: VinovoImportResult;
}

/**
 * Connect (or replace) the user's VINOVO account: validate the entered key
 * against VINOVO /account/info FIRST, only then encrypt + save it, snapshot
 * account info, and import the account library. A key is never marked
 * connected merely because it was typed in. Provider failures are reported
 * with a sanitized message + stable error code (auth / rate_limited /
 * network / http ...) and nothing is saved.
 */
export async function connectVinovoAccount(
  userId: string,
  rawKey: unknown,
  clientOverride?: Pick<VinovoClient, 'accountInfo' | 'fileList'>,
): Promise<VinovoConnectResult> {
  const apiKey = validateApiKeyInput(rawKey);
  await ensureSyncState(userId);
  const client = clientOverride ?? createVinovoClientWithKey(apiKey);
  let info: Awaited<ReturnType<VinovoClient['accountInfo']>>;
  try {
    info = await client.accountInfo();
  } catch (err) {
    const code = vinovoErrorCode(err);
    const message =
      code === 'auth'
        ? 'VINOVO rejected this API key. Check the key and try again.'
        : code === 'rate_limited'
          ? 'VINOVO rate limit reached. Wait a moment and try again.'
          : code === 'network' || code === 'timeout'
            ? 'Could not reach VINOVO. Check your connection and try again.'
            : vinovoErrorMessage(err, 'VINOVO connection test failed.');
    throw new VinovoManageError(code === 'auth' ? 401 : code === 'rate_limited' ? 429 : 502, message);
  }
  const encrypted = encryptVinovoApiKey(apiKey);
  await prisma.vinovoSyncState.update({
    where: { userId },
    data: {
      encryptedApiKey: encrypted,
      apiKeyHint: maskApiKeyHint(apiKey),
      connectedAt: new Date(),
      accountEmail: info.email || null,
      accountBalance: info.balance || null,
      accountStorageUsed: info.storageUsed || null,
      accountCheckedAt: new Date(),
      accountError: null,
      accountErrorAt: null,
    },
  });
  let importResult: VinovoImportResult;
  try {
    importResult = await importVinovoFilesForUser(userId, client);
  } catch (err) {
    // The key IS connected and saved; library import can be retried from
    // Settings without re-entering the key.
    await prisma.vinovoSyncState.update({
      where: { userId },
      data: {
        lastImportAt: new Date(),
        accountError: vinovoErrorMessage(err, 'Connected, but the library import failed.'),
        accountErrorAt: new Date(),
      },
    }).catch(() => {});
    importResult = { imported: 0, updated: 0, skippedForeign: 0, seen: 0, missingMarked: 0 };
  }
  return {
    ok: true,
    apiKeyHint: maskApiKeyHint(apiKey),
    account: { email: info.email || null, balance: info.balance || null, storageUsed: info.storageUsed || null },
    import: importResult,
  };
}

/**
 * Disconnect: erase the stored key + account snapshot. Existing mappings
 * and MEGA-sourced videos are preserved untouched; VINOVO-only imports are
 * hidden (HIDDEN) until a reconnect + re-import makes them visible again.
 */
export async function disconnectVinovoAccount(userId: string): Promise<void> {
  await ensureSyncState(userId);
  await prisma.vinovoSyncState.update({
    where: { userId },
    data: {
      encryptedApiKey: null,
      apiKeyHint: null,
      connectedAt: null,
      accountEmail: null,
      accountBalance: null,
      accountStorageUsed: null,
      accountError: null,
      accountErrorAt: null,
    },
  });
  await prisma.vinovoMapping.updateMany({
    where: { userId, megaAccountId: null, status: 'COMPLETED' },
    data: { status: 'HIDDEN', updatedAt: new Date() },
  });
  invalidateHomeFeed(userId);
}

export async function getVinovoDashboard(userId: string): Promise<VinovoDashboardSnapshot> {
  const state = await prisma.vinovoSyncState.findUnique({ where: { userId } });
  const discoveredVideos = await prisma.video.count({
    where: {
      megaAccount: { userId, status: { not: MEGA_ACCOUNT_STATUSES.DISCONNECTED } },
    },
  });
  const groups = await prisma.vinovoMapping.groupBy({
    by: ['status'],
    where: { userId },
    _count: { _all: true },
  });
  const byStatus = new Map(groups.map((g) => [g.status, g._count._all]));
  const count = (s: string) => byStatus.get(s) ?? 0;
  const active = await prisma.vinovoMapping.findMany({
    where: { userId, status: { in: ['DOWNLOADING', 'WAITING_UPLOAD', 'UPLOADING', 'PROCESSING', 'VERIFYING'] } },
    select: {
      videoId: true,
      title: true,
      megaFilename: true,
      status: true,
      sourceSize: true,
      progressBytes: true,
      progressTotal: true,
      progressUpdatedAt: true,
      bytesPerSec: true,
      downloadBytes: true,
      downloadBytesPerSec: true,
      downloadStartedAt: true,
      uploadAttempts: true,
      maxAttempts: true,
      lastUploadStartedAt: true,
      lastError: true,
      video: { select: { slug: true } },
    },
    orderBy: { lastUploadStartedAt: 'asc' },
    take: 20,
  });
  const completedAgg = await prisma.vinovoMapping.aggregate({
    _sum: { sourceSize: true },
    where: { userId, status: 'COMPLETED' },
  });
  const totalAgg = await prisma.vinovoMapping.aggregate({
    _sum: { sourceSize: true },
    where: { userId },
  });
  const remainingAgg = await prisma.vinovoMapping.aggregate({
    _sum: { sourceSize: true },
    where: { userId, status: { notIn: ['COMPLETED', 'HIDDEN'] } },
  });
  const nowMs = Date.now();
  const activeFresh = active.map((m) => {
    const fresh = m.progressUpdatedAt !== null && nowMs - m.progressUpdatedAt.getTime() <= 120_000;
    const uploadRate = m.status === 'UPLOADING' && fresh && m.bytesPerSec && m.bytesPerSec > 0 ? m.bytesPerSec : null;
    const downloadRate = m.status === 'DOWNLOADING' && fresh && m.downloadBytesPerSec && m.downloadBytesPerSec > 0 ? m.downloadBytesPerSec : null;
    return { m, uploadRate, downloadRate };
  });
  const currentBytesPerSec = activeFresh.reduce(
    (sum, a) => sum + (a.uploadRate ?? 0) + (a.downloadRate ?? 0),
    0,
  );
  const remainingBytes = Number(remainingAgg._sum.sourceSize ?? 0);
  const reliableSpeed = activeFresh.some((a) => a.uploadRate !== null || a.downloadRate !== null);
  const overallEtaSeconds =
    reliableSpeed && currentBytesPerSec > 0 && count('COMPLETED') > 0
      ? Math.max(1, Math.round(remainingBytes / currentBytesPerSec))
      : null;
  let lastSyncSummary: import('./types').VinovoDashboardSnapshot['megatubeCalculated']['state']['lastSyncSummary'] = null;
  if (state?.lastSyncSummary) {
    try {
      const parsed = JSON.parse(state.lastSyncSummary) as Record<string, unknown>;
      lastSyncSummary = {
        checked: Number(parsed.checked) || 0,
        differences: Number(parsed.differences) || 0,
        uploadsQueued: Number(parsed.uploadsQueued) || 0,
        restored: Number(parsed.restored) || 0,
        errors: Number(parsed.errors) || 0,
      };
    } catch {
      lastSyncSummary = null;
    }
  }

  const connection = await getVinovoConnectionState(userId);
  return {
    // Per-user connection only: the server env key no longer counts as
    // "configured" for a user-facing dashboard.
    configured: connection.connected,
    connected: connection.connected,
    apiKeyHint: connection.apiKeyHint,
    connectedAt: connection.connectedAt,
    lastImportAt: connection.lastImportAt,
    lastImportCount: connection.lastImportCount,
    vinovoReported: {
      account: {
        email: state?.accountEmail ?? null,
        balance: state?.accountBalance ?? null,
        storageUsed: state?.accountStorageUsed ?? null,
        checkedAt: state?.accountCheckedAt?.toISOString() ?? null,
        error: state?.accountError ?? null,
        errorAt: state?.accountErrorAt?.toISOString() ?? null,
      },
    },
    megatubeCalculated: {
      state: {
        paused: state?.paused ?? true,
        startedAt: state?.startedAt?.toISOString() ?? null,
        lastScanAt: state?.lastScanAt?.toISOString() ?? null,
        lastSyncAt: state?.lastSyncAt?.toISOString() ?? null,
        lastAutoSyncAt: state?.lastAutoSyncAt?.toISOString() ?? null,
        lastSyncSummary,
        lastError: state?.lastError ?? null,
        lastErrorAt: state?.lastErrorAt?.toISOString() ?? null,
      },
      counts: {
        discovered: discoveredVideos,
        uploaded: count('COMPLETED'),
        pending:
          count('NOT_UPLOADED') +
          count('QUEUED') +
          count('DOWNLOADING') +
          count('WAITING_UPLOAD') +
          count('NEEDS_RETRY') +
          count('MISSING'),
        failed: count('FAILED'),
        retry: count('NEEDS_RETRY'),
        uploading: count('UPLOADING'),
        downloading: count('DOWNLOADING'),
        waitingUpload: count('WAITING_UPLOAD'),
        processing: count('PROCESSING'),
        verifying: count('VERIFYING'),
        notUploaded: count('NOT_UPLOADED'),
        queued: count('QUEUED'),
        missing: count('MISSING'),
        needsRetry: count('NEEDS_RETRY'),
        completed: count('COMPLETED'),
        hidden: count('HIDDEN'),
      },
      completedBytes: Number(completedAgg._sum.sourceSize ?? 0),
      totalSourceBytes: Number(totalAgg._sum.sourceSize ?? 0),
      currentBytesPerSec,
      overallEtaSeconds,
      activeUploads: activeFresh.map(({ m, uploadRate, downloadRate }) => {
        const sent = Number(m.progressBytes);
        const total = m.progressTotal === null ? null : Number(m.progressTotal);
        const rate = uploadRate;
        const etaSeconds =
          m.status === 'DOWNLOADING'
            ? downloadRate && m.sourceSize && Number(m.sourceSize) > Number(m.downloadBytes)
              ? Math.max(1, Math.round((Number(m.sourceSize) - Number(m.downloadBytes)) / downloadRate))
              : null
            : rate && total !== null && total > sent
              ? Math.max(1, Math.round((total - sent) / rate))
              : null;
        return {
          videoId: m.videoId,
          title: m.title ?? 'Untitled',
          megaFilename: m.megaFilename,
          slug: m.video?.slug ?? null,
          status: m.status,
          progressBytes: sent,
          progressTotal: total,
          percent: total && total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : null,
          bytesPerSec: m.status === 'DOWNLOADING' ? downloadRate : rate,
          etaSeconds,
          downloadBytes: Number(m.downloadBytes),
          downloadBytesPerSec: downloadRate,
          uploadAttempts: m.uploadAttempts,
          maxAttempts: m.maxAttempts,
          startedAt: (m.downloadStartedAt ?? m.lastUploadStartedAt)?.toISOString() ?? null,
          lastError: m.lastError,
        };
      }),
    },
  };
}
