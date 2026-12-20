import fs from 'node:fs';
import path from 'node:path';
import { prisma } from '@/lib/db';
import { decryptSecret } from '@/lib/mega/envelope';
import {
  defaultPreviewSourceDeps,
  probeMontageSourceDuration,
  resolveMontageSources,
  type PreviewSourceDeps,
} from '@/lib/preview/source';
import { probeSceneSample } from '@/lib/preview/ffmpeg';
import {
  loadThumbCandidateVideo,
  thumbCandidatesRoot,
  tryExtractUsableFrame,
  type ThumbCandidateDeps,
  type ThumbCandidateVideoRow,
} from './candidates';
import { applyCustomThumbnail } from './custom';

/**
 * "Assign Random" quick path (Change Thumbnail dialog).
 *
 * Independent of the candidate-frame request: accepting a job persists a
 * RandomThumbnailJob row and processes it in the background of the server
 * process, so closing the dialog or navigating away never cancels it.
 * Startup recovery (`resumeRandomThumbnailJobs`, wired in
 * instrumentation.ts) requeues rows left pending/generating by a restart.
 * Processing picks a FRESH random timestamp (avoiding the previous
 * assignment's neighbourhood), extracts one brightness/duplicate-gated
 * frame through the same bounded MEGA window machinery as candidates,
 * and applies it via the normal custom-thumbnail override path — sync
 * and auto-repair protections therefore apply unchanged. The hover
 * preview pipeline/worker is not involved.
 */

export interface RandomAssignDeps extends ThumbCandidateDeps {
  random: () => number;
}

async function defaultExtractFrame(inputPath: string, seekSec: number, outPath: string): Promise<boolean> {
  const { runFfmpeg } = await import('@/lib/preview/ffmpeg');
  const { previewFfmpegTimeoutMs } = await import('@/lib/preview/config');
  const args: string[] = [];
  if (seekSec > 0) args.push('-ss', seekSec.toFixed(3));
  args.push(
    '-i', inputPath,
    '-frames:v', '1',
    '-vf', "scale='min(640,iw)':-2",
    '-q:v', '3',
    '-y', outPath,
  );
  const run = await runFfmpeg(args, previewFfmpegTimeoutMs());
  return run.code === 0;
}

export const defaultRandomAssignDeps: RandomAssignDeps = {
  sourceDeps: defaultPreviewSourceDeps,
  probeDuration: probeMontageSourceDuration,
  resolveSources: resolveMontageSources,
  probeSample: probeSceneSample,
  extractFrame: defaultExtractFrame,
  now: () => Date.now(),
  random: () => Math.random(),
};

const running = new Set<number>();

function ownedOf(row: ThumbCandidateVideoRow) {
  return {
    id: row.id,
    megaNodeId: row.megaNodeId as string,
    mimeType: row.mimeType,
    fileSize: row.fileSize !== null ? Number(row.fileSize) : null,
    duration: row.duration,
    mp4Faststart: row.mp4Faststart,
    megaAccountId: row.megaAccount?.id ?? 0,
    encryptedSession: row.megaAccount?.encryptedSession ?? '',
  };
}

interface ChosenPosition {
  fraction: number;
  timestampSec: number | null;
  startSec: number;
}

/**
 * Fresh random position in [8%, 92%] of the video, resampled (bounded)
 * until it is at least 12% of the runtime away from the previous
 * assignment, so consecutive Assign Random clicks land on visibly
 * different moments. Unknown-duration sources choose by byte fraction.
 */
export function chooseRandomPosition(
  durationSec: number | null,
  last: { timestampSec: number | null; fraction: number | null } | null,
  random: () => number,
): ChosenPosition {
  const farEnough = (fraction: number, ts: number | null): boolean => {
    if (!last) return true;
    if (ts !== null && last.timestampSec !== null && durationSec) {
      return Math.abs(ts - last.timestampSec) >= 0.12 * durationSec;
    }
    if (last.fraction !== null) return Math.abs(fraction - last.fraction) >= 0.12;
    return true;
  };
  let best: ChosenPosition | null = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const fraction = 0.08 + 0.84 * random();
    const ts = durationSec !== null && durationSec > 0 ? fraction * durationSec : null;
    best = { fraction, timestampSec: ts, startSec: ts ?? 0 };
    if (farEnough(fraction, ts)) break;
  }
  return best as ChosenPosition;
}

function sanitizeError(err: unknown): string {
  const message = err instanceof Error ? err.message : 'Random thumbnail generation failed.';
  // Our own messages are already sanitized; anything else gets a generic
  // text so internal paths/details never reach the client.
  if (/^(No usable frame|No source segment|Source (video|size)|Video not found)/.test(message)) {
    return message.slice(0, 200);
  }
  return 'Random thumbnail generation failed. Please try again.';
}

async function failJob(jobId: number, message: string): Promise<void> {
  await prisma.randomThumbnailJob
    .updateMany({
      where: { id: jobId, status: 'generating' },
      data: { status: 'failed', error: message, completedAt: new Date(), updatedAt: new Date() },
    })
    .catch(() => {});
}

export async function processRandomThumbnailJob(
  jobId: number,
  deps: RandomAssignDeps = defaultRandomAssignDeps,
): Promise<void> {
  const claimed = await prisma.randomThumbnailJob.updateMany({
    where: { id: jobId, status: 'pending' },
    data: { status: 'generating', startedAt: new Date(), updatedAt: new Date() },
  }).catch(() => ({ count: 0 }));
  if (claimed.count === 0) return;

  let workDir: string | null = null;
  let cleanup: (() => Promise<void>) | null = null;
  try {
    const job = await prisma.randomThumbnailJob.findUnique({
      where: { id: jobId },
      select: { videoId: true, userId: true },
    });
    if (!job) return;
    const ownedRow = await prisma.video.findFirst({
      where: { id: job.videoId, megaAccountId: { not: null } },
      select: { megaAccount: { select: { userId: true } } },
    });
    if (!ownedRow?.megaAccount || ownedRow.megaAccount.userId !== job.userId) {
      throw new Error('Video not found.');
    }
    const row = await loadThumbCandidateVideo(job.videoId);
    if (!row?.megaNodeId || !row.fileKeyEncrypted || !row.megaAccount) {
      throw new Error('Source video is not available for frame extraction.');
    }
    const sourceSize = row.fileSize !== null ? Number(row.fileSize) : 0;
    if (!(sourceSize > 0)) throw new Error('Source size unknown.');

    const owned = ownedOf(row);
    const fileKey = decryptSecret(row.fileKeyEncrypted);
    await fs.promises.mkdir(thumbCandidatesRoot(), { recursive: true });
    workDir = await fs.promises.mkdtemp(path.join(thumbCandidatesRoot(), '.work-random-'));

    let duration: number | null = row.duration !== null && row.duration > 0 ? row.duration : null;
    let prefetched = 0;
    if (duration === null) {
      const probed = await deps.probeDuration(owned, workDir, fileKey, deps.sourceDeps);
      duration = probed.durationSec;
      prefetched = probed.transferBytes;
    }
    const last = await prisma.randomThumbnailJob.findFirst({
      where: { videoId: job.videoId, userId: job.userId, status: 'completed', id: { not: jobId } },
      orderBy: { completedAt: 'desc' },
      select: { timestampSec: true, fraction: true },
    });
    const position = chooseRandomPosition(duration, last, deps.random);
    await prisma.randomThumbnailJob.update({
      where: { id: jobId },
      data: { timestampSec: position.timestampSec, fraction: position.fraction },
    });

    const source = await deps.resolveSources(
      owned,
      [{
        index: 0,
        startSec: position.startSec,
        durationSec: 2,
        fraction: duration === null ? position.fraction : null,
        estimated: duration === null,
      }],
      workDir,
      fileKey,
      deps.sourceDeps,
      { durationSec: duration, prefetchedTransferBytes: prefetched },
    );
    cleanup = source.cleanup;
    const segment = source.segments[0];
    if (!segment) throw new Error('No source segment could be acquired.');

    const offsets = [0, 1.5, -1.5, 3, -3, 4.5, -4.5];
    const seeks = offsets.map((o) => Math.max(0, segment.seekSec + o));
    const outPath = path.join(workDir, 'random.jpg');
    const pick = await tryExtractUsableFrame(segment.path, seeks, deps, outPath);
    if (!pick) throw new Error('No usable frame could be extracted from this video.');

    const data = await fs.promises.readFile(outPath);
    const applied = await applyCustomThumbnail(job.videoId, job.userId, 'jpg', data);
    if ('error' in applied) throw new Error('Video not found.');

    await prisma.randomThumbnailJob.updateMany({
      where: { id: jobId, status: 'generating' },
      data: { status: 'completed', error: null, completedAt: new Date(), updatedAt: new Date() },
    });
  } catch (err) {
    console.warn(
      `[thumbs] random thumbnail job ${jobId} failed: ${err instanceof Error ? err.message.slice(0, 120) : 'unknown'}`,
    );
    await failJob(jobId, sanitizeError(err));
  } finally {
    if (cleanup) await cleanup().catch(() => {});
    if (workDir) await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

function launch(jobId: number, deps: RandomAssignDeps): void {
  if (running.has(jobId)) return;
  running.add(jobId);
  void processRandomThumbnailJob(jobId, deps)
    .catch(() => {})
    .finally(() => {
      running.delete(jobId);
    });
}

export type StartRandomResult =
  | { jobId: number; status: string }
  | { error: string; status: number };

/**
 * Accept an Assign Random request: owner-checked, deduplicated against
 * any active job for the same video+user, persisted first, then
 * processed in the background. Returns as soon as the job is accepted.
 */
export async function startRandomThumbnailJob(
  videoId: number,
  userId: string,
  deps: RandomAssignDeps = defaultRandomAssignDeps,
): Promise<StartRandomResult> {
  const owned = await prisma.video.findFirst({
    where: { id: videoId, megaAccountId: { not: null } },
    select: { megaAccount: { select: { userId: true } } },
  });
  if (!owned?.megaAccount || owned.megaAccount.userId !== userId) {
    return { error: 'Video not found.', status: 404 };
  }
  const existing = await prisma.randomThumbnailJob.findFirst({
    where: { videoId, userId, status: { in: ['pending', 'generating'] } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, status: true },
  });
  if (existing) {
    launch(existing.id, deps);
    return { jobId: existing.id, status: existing.status };
  }
  const job = await prisma.randomThumbnailJob.create({
    data: { videoId, userId, status: 'pending' },
    select: { id: true, status: true },
  });
  launch(job.id, deps);
  return { jobId: job.id, status: job.status };
}

/**
 * Startup recovery: jobs left generating by a dead process go back to
 * pending, then every pending job is processed sequentially. Called
 * fire-and-forget from instrumentation so boot never blocks on it.
 */
export async function resumeRandomThumbnailJobs(
  deps: RandomAssignDeps = defaultRandomAssignDeps,
): Promise<void> {
  await prisma.randomThumbnailJob
    .updateMany({
      where: { status: 'generating' },
      data: { status: 'pending', startedAt: null, updatedAt: new Date() },
    })
    .catch(() => {});
  const pending = await prisma.randomThumbnailJob
    .findMany({ where: { status: 'pending' }, orderBy: { createdAt: 'asc' }, select: { id: true } })
    .catch(() => [] as Array<{ id: number }>);
  for (const job of pending) {
    if (running.has(job.id)) continue;
    running.add(job.id);
    try {
      await processRandomThumbnailJob(job.id, deps);
    } catch {
      // processRandomThumbnailJob finalizes its own failures
    } finally {
      running.delete(job.id);
    }
  }
}

export interface RandomThumbnailJobStatus {
  jobId: number;
  status: string;
  error: string | null;
  timestampSec: number | null;
  thumbnail: string | null;
}

/** Latest (or by-id) job status for the polling watcher; owner-scoped. */
export async function getRandomThumbnailJobStatus(
  videoId: number,
  userId: string,
  jobId?: number,
): Promise<RandomThumbnailJobStatus | null> {
  const job = jobId
    ? await prisma.randomThumbnailJob.findFirst({
        where: { id: jobId, videoId, userId },
        select: { id: true, status: true, error: true, timestampSec: true },
      })
    : await prisma.randomThumbnailJob.findFirst({
        where: { videoId, userId },
        orderBy: { createdAt: 'desc' },
        select: { id: true, status: true, error: true, timestampSec: true },
      });
  if (!job) return null;
  const video = await prisma.video.findUnique({
    where: { id: videoId },
    select: { thumbnail: true },
  });
  return {
    jobId: job.id,
    status: job.status,
    error: job.error,
    timestampSec: job.timestampSec,
    thumbnail: video?.thumbnail ?? null,
  };
}

// Re-exported for route-level injection typing convenience.
export type { PreviewSourceDeps };
