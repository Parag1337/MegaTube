import fs from 'node:fs';
import path from 'node:path';
import { decryptSecret } from '@/lib/mega/envelope';
import { prisma } from '@/lib/db';
import { previewFfmpegTimeoutMs } from '@/lib/preview/config';
import {
  brightnessVerdict,
  probeSceneSample,
  runFfmpeg,
  sceneSignatureDistance,
  type SceneSample,
} from '@/lib/preview/ffmpeg';
import {
  defaultPreviewSourceDeps,
  probeMontageSourceDuration,
  resolveMontageSources,
  type MontageSceneSource,
  type PreviewSourceDeps,
} from '@/lib/preview/source';
import { planMontage, sceneAlternatives, type MontageScenePlan } from '@/lib/preview/segment';
import { thumbMeanBrightness, verdictThumbMean } from './repair';

/**
 * On-demand thumbnail candidate frames for the Change Thumbnail dialog.
 *
 * Candidates are generated ONLY when the dialog requests them (never on
 * page load), by bounded window acquisition through the same MEGA source
 * machinery the preview pipeline uses — never a full-video download
 * unless the source itself requires it. Results are cached under
 * `<dataDir>/thumb-candidates/<videoId>/` with a manifest identity
 * (videoId + megaNodeId + sourceSize + version); a manifest that no
 * longer matches the row is discarded and regenerated. The manifest is
 * written last (atomically), so partial frames are never served.
 */

export const THUMB_CANDIDATES_VERSION = 'thumb-candidates-v1';
const MAX_CANDIDATE_SCENES = 5;

export interface ThumbCandidateFrame {
  id: string;
  startSec: number;
  file: string;
}

export interface ThumbCandidateManifest {
  version: number;
  videoId: number;
  megaNodeId: string;
  sourceSize: number;
  generatedAt: string;
  frames: ThumbCandidateFrame[];
}

export class ThumbCandidateError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function thumbCandidatesRoot(): string {
  const dataDir = process.env.MEGATUBE_DATA_DIR;
  if (dataDir && dataDir.length > 0) return path.join(dataDir, 'thumb-candidates');
  return path.join(process.cwd(), '.storage', 'thumb-candidates');
}

export function thumbCandidateDir(videoId: number): string {
  return path.join(thumbCandidatesRoot(), String(videoId));
}

export function thumbCandidateManifestPath(videoId: number): string {
  return path.join(thumbCandidateDir(videoId), 'manifest.json');
}

export function thumbCandidateFramePath(videoId: number, file: string): string {
  return path.join(thumbCandidateDir(videoId), path.basename(file));
}

function parseManifest(raw: unknown, videoId: number): ThumbCandidateManifest | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (
    m.version !== 1 ||
    m.videoId !== videoId ||
    typeof m.megaNodeId !== 'string' || m.megaNodeId.length === 0 ||
    typeof m.sourceSize !== 'number' || !(m.sourceSize > 0) ||
    typeof m.generatedAt !== 'string' ||
    !Array.isArray(m.frames)
  ) {
    return null;
  }
  const frames: ThumbCandidateFrame[] = [];
  for (const f of m.frames as Array<Record<string, unknown>>) {
    if (
      typeof f?.id !== 'string' || !/^s\d+$/.test(f.id) ||
      typeof f?.startSec !== 'number' || !Number.isFinite(f.startSec) ||
      typeof f?.file !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(f.file)
    ) {
      return null;
    }
    frames.push({ id: f.id, startSec: f.startSec, file: f.file });
  }
  if (frames.length === 0) return null;
  return {
    version: 1,
    videoId,
    megaNodeId: m.megaNodeId,
    sourceSize: m.sourceSize,
    generatedAt: m.generatedAt,
    frames,
  };
}

export async function readThumbCandidateManifest(videoId: number): Promise<ThumbCandidateManifest | null> {
  try {
    const parsed: unknown = JSON.parse(await fs.promises.readFile(thumbCandidateManifestPath(videoId), 'utf8'));
    return parseManifest(parsed, videoId);
  } catch {
    return null;
  }
}

/** Valid cache hit only when identity matches the CURRENT row exactly. */
export async function validThumbCandidateManifest(
  videoId: number,
  megaNodeId: string,
  sourceSize: number,
): Promise<ThumbCandidateManifest | null> {
  const manifest = await readThumbCandidateManifest(videoId);
  if (!manifest) return null;
  if (manifest.megaNodeId !== megaNodeId || manifest.sourceSize !== sourceSize) return null;
  for (const frame of manifest.frames) {
    try {
      const st = await fs.promises.stat(thumbCandidateFramePath(videoId, frame.file));
      if (!st.isFile() || st.size === 0) return null;
    } catch {
      return null;
    }
  }
  return manifest;
}

export interface ThumbCandidateVideoRow {
  id: number;
  megaNodeId: string | null;
  fileKeyEncrypted: string | null;
  mimeType: string | null;
  fileSize: bigint | null;
  duration: number | null;
  mp4Faststart: boolean | null;
  megaAccount: { id: number; encryptedSession: string } | null;
}

export interface ThumbCandidateDeps {
  sourceDeps: PreviewSourceDeps;
  probeDuration: typeof probeMontageSourceDuration;
  resolveSources: typeof resolveMontageSources;
  probeSample: typeof probeSceneSample;
  extractFrame: (inputPath: string, seekSec: number, outPath: string) => Promise<boolean>;
  now: () => number;
}

async function defaultExtractFrame(inputPath: string, seekSec: number, outPath: string): Promise<boolean> {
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

export const defaultThumbCandidateDeps: ThumbCandidateDeps = {
  sourceDeps: defaultPreviewSourceDeps,
  probeDuration: probeMontageSourceDuration,
  resolveSources: resolveMontageSources,
  probeSample: probeSceneSample,
  extractFrame: defaultExtractFrame,
  now: () => Date.now(),
};

export interface UsableFramePick {
  seekSec: number;
  signature: number[];
}

/**
 * Try the given seeks in order and extract the first frame that passes
 * the brightness gate, is not a near-duplicate of an excluded signature,
 * and re-verifies as usable from the extracted file itself. On success
 * the frame bytes are atomically at `outPath`. Shared by candidate
 * generation and Assign Random single-frame extraction.
 */
export async function tryExtractUsableFrame(
  segmentPath: string,
  seeks: readonly number[],
  deps: ThumbCandidateDeps,
  outPath: string,
  excludeSignatures: readonly number[][] = [],
): Promise<UsableFramePick | null> {
  const timeoutMs = previewFfmpegTimeoutMs();
  for (const seek of seeks) {
    const sample: SceneSample | null = await deps
      .probeSample(segmentPath, { seekSec: seek, durationSec: 2, timeoutMs })
      .catch(() => null);
    if (!sample) continue;
    if (brightnessVerdict(sample.means) !== 'usable') continue;
    if (excludeSignatures.some((sig) => sceneSignatureDistance(sig, sample.signature) < 2.5)) continue;
    const tmpOut = `${outPath}.${process.pid}.tmp.jpg`;
    const extracted = await deps.extractFrame(segmentPath, seek, tmpOut).catch(() => false);
    if (!extracted) continue;
    const mean = await thumbMeanBrightness(tmpOut).catch(() => null);
    if (verdictThumbMean(mean) !== 'usable') {
      await fs.promises.rm(tmpOut, { force: true }).catch(() => {});
      continue;
    }
    await fs.promises.rename(tmpOut, outPath);
    return { seekSec: seek, signature: sample.signature };
  }
  return null;
}

function seeksForScene(
  scene: MontageScenePlan,
  segment: MontageSceneSource,
  durationSec: number | null,
): number[] {
  if (segment.estimated) {
    return [0, 1.5, -1.5, 3].map((offset) => Math.max(0, segment.seekSec + offset));
  }
  return sceneAlternatives(scene, durationSec, 2).map((alt) =>
    Math.max(0, segment.seekSec + (alt - scene.startSec)),
  );
}

/**
 * Return the candidate frames for a video, generating them on demand when
 * no valid cache exists. Throws ThumbCandidateError (sanitized) for the
 * route layer to map to HTTP statuses.
 */
export async function getOrGenerateThumbCandidates(
  video: ThumbCandidateVideoRow,
  deps: ThumbCandidateDeps = defaultThumbCandidateDeps,
): Promise<ThumbCandidateManifest> {
  if (!video.megaNodeId || !video.fileKeyEncrypted || !video.megaAccount) {
    throw new ThumbCandidateError('Source video is not available for frame extraction.', 409);
  }
  const sourceSize = video.fileSize !== null ? Number(video.fileSize) : 0;
  if (!(sourceSize > 0)) {
    throw new ThumbCandidateError('Source size unknown.', 409);
  }
  const cached = await validThumbCandidateManifest(video.id, video.megaNodeId, sourceSize);
  if (cached) return cached;

  const dir = thumbCandidateDir(video.id);
  await fs.promises.mkdir(dir, { recursive: true });
  const workDir = await fs.promises.mkdtemp(path.join(thumbCandidatesRoot(), '.work-'));
  let cleanup: (() => Promise<void>) | null = null;
  try {
    const owned = {
      id: video.id,
      megaNodeId: video.megaNodeId,
      mimeType: video.mimeType,
      fileSize: sourceSize,
      duration: video.duration,
      mp4Faststart: video.mp4Faststart,
      megaAccountId: video.megaAccount.id,
      encryptedSession: video.megaAccount.encryptedSession,
    };
    const fileKey = decryptSecret(video.fileKeyEncrypted);
    let duration: number | null =
      video.duration !== null && video.duration > 0 ? video.duration : null;
    let prefetched = 0;
    if (duration === null) {
      const probed = await deps.probeDuration(owned, workDir, fileKey, deps.sourceDeps);
      duration = probed.durationSec;
      prefetched = probed.transferBytes;
    }
    const plan = planMontage(duration, MAX_CANDIDATE_SCENES, 2);
    if (plan.scenes.length === 0) {
      throw new ThumbCandidateError('No usable scenes could be planned for this video.', 422);
    }
    const source = await deps.resolveSources(
      owned,
      plan.scenes.map((scene) => ({
        index: scene.index,
        startSec: scene.startSec,
        durationSec: scene.durationSec,
        fraction: scene.fraction,
        estimated: scene.estimated,
      })),
      workDir,
      fileKey,
      deps.sourceDeps,
      { durationSec: duration, prefetchedTransferBytes: prefetched },
    );
    cleanup = source.cleanup;
    if (source.segments.length === 0) {
      throw new ThumbCandidateError('No source segment could be acquired.', 502);
    }

    const frames: ThumbCandidateFrame[] = [];
    const signatures: number[][] = [];
    for (const scene of plan.scenes) {
      const segment = source.segments.find((s) => s.index === scene.index);
      if (!segment) continue;
      const file = `s${scene.index}.jpg`;
      const chosen = await tryExtractUsableFrame(
        segment.path,
        seeksForScene(scene, segment, duration),
        deps,
        thumbCandidateFramePath(video.id, file),
        signatures,
      );
      if (!chosen) continue;
      signatures.push(chosen.signature);
      frames.push({ id: `s${scene.index}`, startSec: scene.startSec, file });
    }
    if (frames.length === 0) {
      throw new ThumbCandidateError('No usable frame could be extracted from this video.', 422);
    }
    frames.sort((a, b) => a.startSec - b.startSec);
    const manifest: ThumbCandidateManifest = {
      version: 1,
      videoId: video.id,
      megaNodeId: video.megaNodeId,
      sourceSize,
      generatedAt: new Date(deps.now()).toISOString(),
      frames,
    };
    const manifestTmp = `${thumbCandidateManifestPath(video.id)}.${process.pid}.tmp`;
    await fs.promises.writeFile(manifestTmp, JSON.stringify(manifest));
    await fs.promises.rename(manifestTmp, thumbCandidateManifestPath(video.id));
    return manifest;
  } finally {
    if (cleanup) await cleanup().catch(() => {});
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Load the candidate-generation row for a video (owner scoping is the caller's job). */
export async function loadThumbCandidateVideo(videoId: number): Promise<ThumbCandidateVideoRow | null> {
  return prisma.video.findFirst({
    where: { id: videoId, megaAccountId: { not: null } },
    select: {
      id: true,
      megaNodeId: true,
      fileKeyEncrypted: true,
      mimeType: true,
      fileSize: true,
      duration: true,
      mp4Faststart: true,
      megaAccount: { select: { id: true, encryptedSession: true } },
    },
  });
}
