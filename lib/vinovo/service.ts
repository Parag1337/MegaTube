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
import { createVinovoClient, type VinovoClient } from './client';
import {
  retryBackoffMs,
  vinovoBatchSize,
  vinovoConfigured,
  vinovoLeaseMs,
  vinovoMaxAttempts,
  vinovoVerifyIntervalMs,
} from './config';
import { sanitizeVinovoText, vinovoErrorMessage } from './errors';
import { sourceFingerprintFor } from './fingerprint';
import type { VinovoDashboardSnapshot, VinovoFileCheckEntry } from './types';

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
  const state = await ensureSyncState(userId);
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
    select: { id: true, videoId: true, sourceFingerprint: true, status: true },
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
          lockedBy: null,
          leaseExpiresAt: null,
        },
      });
      reset++;
      if (!state.paused) queued++;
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
export async function retryFailedUploads(userId: string): Promise<number> {
  await ensureSyncState(userId);
  const state = await prisma.vinovoSyncState.findUnique({ where: { userId } });
  const result = await prisma.vinovoMapping.updateMany({
    where: { userId, status: { in: ['FAILED', 'NEEDS_RETRY', 'MISSING'] } },
    data: {
      status: state?.paused ? 'NOT_UPLOADED' : 'QUEUED',
      uploadAttempts: 0,
      maxAttempts: vinovoMaxAttempts(),
      nextRetryAt: state?.paused ? null : new Date(),
      lockedBy: null,
      leaseExpiresAt: null,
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
    const info = await (clientOverride ?? createVinovoClient()).accountInfo();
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
    where: { id, lockedBy: workerId, status: { in: ['UPLOADING', 'PROCESSING'] } },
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
): Promise<void> {
  await prisma.vinovoMapping.updateMany({
    where: { id, lockedBy: workerId, status: { in: ['UPLOADING', 'PROCESSING'] } },
    data: { progressBytes: BigInt(Math.max(0, Math.floor(sent))), progressTotal: BigInt(Math.max(0, Math.floor(total))) },
  }).catch(() => {});
}

/** Move a claimed mapping to PROCESSING with the returned VINOVO file. */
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
    where: { id, lockedBy: workerId, status: { in: ['UPLOADING', 'PROCESSING'] } },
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
): Promise<void> {
  const row = await prisma.vinovoMapping.findUnique({
    where: { id },
    select: { uploadAttempts: true, maxAttempts: true },
  });
  if (!row) return;
  const now = new Date();
  const exhausted = row.uploadAttempts >= row.maxAttempts;
  const retry = failure.retryable && !exhausted;
  await prisma.vinovoMapping.updateMany({
    where: { id, lockedBy: workerId, status: { in: ['UPLOADING', 'PROCESSING'] } },
    data: {
      status: retry ? 'NEEDS_RETRY' : 'FAILED',
      nextRetryAt: retry ? new Date(now.getTime() + retryBackoffMs(row.uploadAttempts)) : null,
      lastError: sanitizeVinovoText(failure.message, 'VINOVO migration failed.'),
      lastErrorAt: now,
      lockedBy: null,
      leaseExpiresAt: null,
      updatedAt: now,
    },
  });
}

/** Return mappings whose worker died (expired lease) to the retry pool. */
export async function recoverExpiredLeases(): Promise<number> {
  const now = new Date();
  const stale = await prisma.vinovoMapping.findMany({
    where: {
      status: { in: ['UPLOADING', 'PROCESSING'] },
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }],
    },
    select: { id: true, uploadAttempts: true, maxAttempts: true },
  });
  let recovered = 0;
  for (const row of stale) {
    const exhausted = row.uploadAttempts >= row.maxAttempts;
    const result = await prisma.vinovoMapping.updateMany({
      where: {
        id: row.id,
        status: { in: ['UPLOADING', 'PROCESSING'] },
        OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }],
      },
      data: {
        status: exhausted ? 'FAILED' : 'NEEDS_RETRY',
        nextRetryAt: exhausted ? null : new Date(now.getTime() + retryBackoffMs(row.uploadAttempts)),
        lastError: exhausted
          ? 'Upload attempts exhausted after worker interruptions.'
          : 'Upload worker was interrupted; the video will be retried.',
        lastErrorAt: now,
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
): Promise<{ checked: number; missing: number }> {
  const cutoff = new Date(Date.now() - vinovoVerifyIntervalMs());
  const rows = await prisma.vinovoMapping.findMany({
    where: {
      userId,
      status: 'COMPLETED',
      vinovoFilecode: { not: null },
      OR: [{ lastVerifiedAt: null }, { lastVerifiedAt: { lt: cutoff } }],
    },
    select: { id: true, vinovoFilecode: true },
    take: Math.min(Math.max(1, limit), 5000),
  });
  if (rows.length === 0) return { checked: 0, missing: 0 };
  const client = clientOverride ?? createVinovoClient();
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
  await prisma.vinovoMapping.updateMany({
    where: { userId, status: 'MISSING' },
    data: { status: 'QUEUED', nextRetryAt: new Date() },
  });
  return { checked, missing };
}

// ---------------------------------------------------------------------------
// Dashboard snapshot (VINOVO-reported vs MegaTube-calculated stay separate)
// ---------------------------------------------------------------------------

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
    where: { userId, status: { in: ['UPLOADING', 'PROCESSING'] } },
    select: {
      videoId: true,
      title: true,
      status: true,
      progressBytes: true,
      progressTotal: true,
      uploadAttempts: true,
      maxAttempts: true,
      lastUploadStartedAt: true,
      lastError: true,
      video: { select: { slug: true } },
    },
    orderBy: { lastUploadStartedAt: 'asc' },
    take: 10,
  });

  return {
    configured: vinovoConfigured(),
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
        lastError: state?.lastError ?? null,
        lastErrorAt: state?.lastErrorAt?.toISOString() ?? null,
      },
      counts: {
        discovered: discoveredVideos,
        uploaded: count('COMPLETED'),
        pending: count('NOT_UPLOADED') + count('QUEUED') + count('NEEDS_RETRY') + count('MISSING'),
        failed: count('FAILED'),
        retry: count('NEEDS_RETRY'),
        uploading: count('UPLOADING'),
        processing: count('PROCESSING'),
        notUploaded: count('NOT_UPLOADED'),
        queued: count('QUEUED'),
        missing: count('MISSING'),
        needsRetry: count('NEEDS_RETRY'),
        completed: count('COMPLETED'),
      },
      activeUploads: active.map((m) => {
        const sent = Number(m.progressBytes);
        const total = m.progressTotal === null ? null : Number(m.progressTotal);
        return {
          videoId: m.videoId,
          title: m.title ?? 'Untitled',
          slug: m.video?.slug ?? null,
          status: m.status,
          progressBytes: sent,
          progressTotal: total,
          percent: total && total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : null,
          uploadAttempts: m.uploadAttempts,
          maxAttempts: m.maxAttempts,
          startedAt: m.lastUploadStartedAt?.toISOString() ?? null,
          lastError: m.lastError,
        };
      }),
    },
  };
}
