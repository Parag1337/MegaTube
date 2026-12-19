/**
 * VINOVO-only preview source acquisition + identity helpers.
 *
 * Source extraction runs REAL ffmpeg against a local HTTP server that
 * honors Range requests (standing in for the VINOVO download host): each
 * planned scene yields one local segment file starting at the scene's
 * absolute timestamp. Identity helpers are pure.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ffmpegPath, probeMedia, runFfmpeg } from '@/lib/preview/ffmpeg';
import { previewSourceId, sourceFingerprintFor } from '@/lib/preview/jobs';
import { resolveVinovoMontageSources } from '@/lib/preview/vinovo-source';

const hasFfmpeg = (() => {
  try {
    return spawnSync(ffmpegPath(), ['-version'], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
})();

test('previewSourceId/sourceFingerprintFor: vinovo identity when no MEGA node', () => {
  assert.equal(previewSourceId({ megaNodeId: 'node1', vinovoFilecode: 'abc' }), 'node1');
  assert.equal(previewSourceId({ megaNodeId: null, vinovoFilecode: 'abc' }), 'vinovo:abc');
  assert.equal(previewSourceId({ megaNodeId: null, vinovoFilecode: null }), null);
  assert.equal(
    sourceFingerprintFor({ megaNodeId: null, fileSize: 2048n, vinovoFilecode: 'abc' }),
    'vinovo:abc:2048',
  );
  assert.equal(
    sourceFingerprintFor({ megaNodeId: null, fileSize: null, vinovoFilecode: 'abc' }),
    'vinovo:abc:unknown',
  );
});

test(
  'resolveVinovoMontageSources: range-served segments start at absolute scene times',
  { skip: hasFfmpeg ? false : 'ffmpeg not installed', timeout: 180_000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'megatube-vinovo-src-'));
    let server: http.Server | null = null;
    try {
      const source = path.join(dir, 'source.mp4');
      const made = await runFfmpeg(
        [
          '-f', 'lavfi', '-i', 'color=c=red:s=320x180:d=10:r=24',
          '-f', 'lavfi', '-i', 'color=c=green:s=320x180:d=10:r=24',
          '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=10:r=24',
          '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[outv]',
          '-map', '[outv]',
          '-c:v', 'libopenh264', '-pix_fmt', 'yuv420p', '-f', 'mp4', '-y', source,
        ],
        60_000,
        false,
      );
      assert.equal(made.code, 0, made.stderrTail);
      const bytes = fs.readFileSync(source);

      server = http.createServer((req, res) => {
        const range = req.headers.range;
        if (range) {
          const m = /^bytes=(\d+)-(\d*)$/.exec(range);
          if (m) {
            const start = Number(m[1]);
            const end = m[2] ? Math.min(Number(m[2]), bytes.length - 1) : bytes.length - 1;
            res.writeHead(206, {
              'Content-Range': `bytes ${start}-${end}/${bytes.length}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': String(end - start + 1),
              'Content-Type': 'video/mp4',
            });
            res.end(bytes.subarray(start, end + 1));
            return;
          }
        }
        res.writeHead(200, { 'Content-Length': String(bytes.length), 'Content-Type': 'video/mp4' });
        res.end(bytes);
      });
      await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
      const port = (server.address() as { port: number }).port;

      const plan = await resolveVinovoMontageSources(
        { userId: 'user-1', filecode: 'abc123', durationSec: 30 },
        [
          { index: 0, startSec: 3, durationSec: 1.2 },
          { index: 1, startSec: 15, durationSec: 1.2 },
          { index: 2, startSec: 25, durationSec: 1.2 },
        ],
        dir,
        { timeoutMs: 60_000 },
        {
          freshDownloadUrl: async () => `http://127.0.0.1:${port}/d/abc123`,
          runFfmpeg,
        },
      );
      assert.equal(plan.segments.length, 3);
      assert.equal(plan.kind, 'local-mp4');
      assert.deepEqual(plan.omittedScenes, []);
      for (const seg of plan.segments) {
        assert.equal(seg.seekSec, 0, 'segment files start at the scene timestamp');
        assert.equal(seg.estimated, false);
        const probe = await probeMedia(seg.path, 30_000);
        assert.ok(probe, `segment ${seg.index} probes`);
        assert.ok(
          probe!.durationSec >= 4 && probe!.durationSec <= 10,
          `segment ${seg.index} window ~9.2s, got ${probe!.durationSec}`,
        );
      }
      await plan.cleanup();
      for (const seg of plan.segments) assert.equal(fs.existsSync(seg.path), false, 'temp segment cleaned');
    } finally {
      server?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'resolveVinovoMontageSources: missing duration fails retryable without network',
  { skip: hasFfmpeg ? false : 'ffmpeg not installed', timeout: 30_000 },
  async () => {
    await assert.rejects(
      resolveVinovoMontageSources(
        { userId: 'user-1', filecode: 'abc123', durationSec: 0 },
        [{ index: 0, startSec: 10, durationSec: 1.2 }],
        os.tmpdir(),
        { timeoutMs: 10_000 },
        {
          freshDownloadUrl: async () => {
            throw new Error('must not be called');
          },
          runFfmpeg,
        },
      ),
      /duration unknown/,
    );
  },
);
