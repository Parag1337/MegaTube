/**
 * VINOVO-only preview source acquisition.
 *
 * Videos that exist only in the owner's VINOVO account have no MEGA node
 * for the established range-acquisition pipeline to read. This module
 * produces the same MontageSourcePlan shape as the MEGA path: one local
 * segment file per planned scene, each containing a short window starting
 * at the scene's absolute timestamp (seekSec = 0 within the file).
 *
 * Source access:
 *  - the download URL is resolved fresh per job with the OWNER's VINOVO
 *    API key (createVinovoClientForUser) — never the server env key and
 *    never another user's credentials;
 *  - segments are extracted with ffmpeg input-side seeking over HTTP.
 *    When the provider supports Range requests ffmpeg transfers only the
 *    needed windows; when it does not, ffmpeg falls back to reading the
 *    stream (bounded by the per-scene window duration + job timeouts);
 *  - URLs are never logged (ffmpeg errors are sanitized before being
 *    surfaced) and segment temp files are cleaned up by the caller.
 */

import fs from 'node:fs';
import path from 'node:path';
import { runFfmpeg, type RunResult } from './ffmpeg';
import {
  SourceUnavailableError,
  throwIfAborted,
  type MontageSceneRequest,
  type MontageSourcePlan,
} from './source';
import { createVinovoClientForUser } from '../vinovo/credentials';
import { VinovoError } from '../vinovo/errors';

export interface VinovoMontageSourceDeps {
  /** Resolve a fresh download URL for (ownerUserId, filecode). */
  freshDownloadUrl: (userId: string, filecode: string) => Promise<string>;
  runFfmpeg: (
    args: string[],
    timeoutMs: number,
    captureStdout: boolean,
    signal?: AbortSignal,
  ) => Promise<RunResult>;
}

export const defaultVinovoMontageSourceDeps: VinovoMontageSourceDeps = {
  freshDownloadUrl: async (userId, filecode) => {
    const client = await createVinovoClientForUser(userId);
    const fresh = await client.freshDownloadUrl(filecode);
    return fresh.url;
  },
  runFfmpeg,
};

function sanitize(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

export interface VinovoMontageSourceRequest {
  userId: string;
  filecode: string;
  durationSec: number;
}

/**
 * Extract one bounded window per planned scene from the VINOVO file.
 * Duration must be known (imported VINOVO videos carry it from /file/list);
 * byte-fraction estimation is a MEGA-source concept and is not attempted
 * here — unknown duration fails retryable so a later import/probe can win.
 */
export async function resolveVinovoMontageSources(
  req: VinovoMontageSourceRequest,
  scenes: MontageSceneRequest[],
  workDir: string,
  opts: { timeoutMs: number; signal?: AbortSignal; windowCoverageSec?: number },
  deps: VinovoMontageSourceDeps = defaultVinovoMontageSourceDeps,
): Promise<MontageSourcePlan> {
  throwIfAborted(opts.signal);
  if (!req.filecode) throw new SourceUnavailableError('VINOVO filecode missing');
  if (!(req.durationSec > 0)) {
    throw new SourceUnavailableError('VINOVO source duration unknown');
  }
  if (scenes.length === 0) throw new SourceUnavailableError('no montage scenes');

  let url: string;
  try {
    url = await deps.freshDownloadUrl(req.userId, req.filecode);
  } catch (err) {
    if (err instanceof VinovoError && err.code === 'not_configured') {
      throw new SourceUnavailableError('VINOVO account is not connected for this user');
    }
    const detail = err instanceof Error ? sanitize(err.message) : 'VINOVO download URL resolution failed';
    throw new SourceUnavailableError(`VINOVO download URL resolution failed: ${detail}`);
  }

  const coverage = opts.windowCoverageSec ?? 8;
  const tmpFiles: string[] = [];
  const cleanup = async (): Promise<void> => {
    await Promise.all(tmpFiles.map((f) => fs.promises.rm(f, { force: true })));
  };

  const segments: MontageSourcePlan['segments'] = [];
  let transferBytes = 0;
  try {
    for (const scene of scenes) {
      throwIfAborted(opts.signal);
      const startSec = Math.max(0, scene.startSec);
      const windowSec = Math.min(
        scene.durationSec + coverage,
        Math.max(0.5, req.durationSec - startSec),
      );
      if (windowSec < 0.5) continue;
      const outPath = path.join(workDir, `vinovo-scene-${scene.index}.mp4`);
      tmpFiles.push(outPath);
      const run = await deps.runFfmpeg(
        [
          '-ss', startSec.toFixed(3),
          '-t', windowSec.toFixed(3),
          '-i', url,
          '-an',
          '-vf', "scale='if(gt(iw,1280),1280,iw)':'if(gt(ih,720),720,ih)':force_original_aspect_ratio=decrease",
          '-c:v', 'libopenh264',
          '-b:v', '1500k',
          '-pix_fmt', 'yuv420p',
          '-f', 'mp4',
          '-y', outPath,
        ],
        opts.timeoutMs,
        false,
        opts.signal,
      );
      if (run.code !== 0) {
        throw new SourceUnavailableError(
          `VINOVO scene extraction failed (scene ${scene.index}): ${sanitize(run.stderrTail || 'ffmpeg failed')}`,
        );
      }
      const st = await fs.promises.stat(outPath).catch(() => null);
      if (!st?.isFile() || st.size <= 0) continue;
      transferBytes += st.size;
      segments.push({
        index: scene.index,
        path: outPath,
        seekSec: 0,
        durationSec: windowSec,
        startSec,
        estimated: false,
        byteFraction: null,
      });
    }
  } catch (err) {
    await cleanup();
    throw err;
  }

  return {
    kind: 'local-mp4',
    segments,
    transferBytes,
    omittedScenes: scenes.filter((s) => !segments.some((seg) => seg.index === s.index)).map((s) => s.index),
    degradedSelection: false,
    cleanup,
  };
}
