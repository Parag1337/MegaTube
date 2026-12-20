/**
 * Change Thumbnail overrides against an isolated PostgreSQL database:
 *  - custom poster persists in .storage/custom-thumbnails with the DB
 *    override flag + versioned URL, owner-only;
 *  - reset clears flag + files and restores the plain URL;
 *  - automatic repair never overwrites an active override (unless forced);
 *  - candidate generation is on-demand, identity-cached, brightness and
 *    duplicate gated (injected fakes — no MEGA/ffmpeg needed).
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestDatabase } from '../unit/helpers/test-db';

const db = createTestDatabase('thumb-custom');
process.env.DATABASE_URL = db.url;
process.env.PREVIEW_WORKER_DISABLED = '1';
process.env.MEGA_SESSION_ENCRYPTION_KEY = 'aa'.repeat(32);
process.env.PG_KEEPALIVE_MIN = '0';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'megatube-thumb-custom-'));
process.env.MEGATUBE_DATA_DIR = dataDir;

let prisma: typeof import('@/lib/db').prisma;
let custom: typeof import('@/lib/thumbs/custom');
let candidates: typeof import('@/lib/thumbs/candidates');
let repair: typeof import('@/lib/thumbs/repair');

let ownerId: string;
let otherId: string;
let videoId: number;
let fileKeyBlob: string;

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 3),
]);

before(async () => {
  ({ prisma } = await import('@/lib/db'));
  const { encryptSecret } = await import('@/lib/mega/envelope');
  fileKeyBlob = encryptSecret(Buffer.alloc(32, 2));
  custom = await import('@/lib/thumbs/custom');
  candidates = await import('@/lib/thumbs/candidates');
  repair = await import('@/lib/thumbs/repair');

  const owner = await prisma.user.create({ data: { email: `thumb-owner-${Date.now()}@example.com`, passwordHash: 'x' } });
  const other = await prisma.user.create({ data: { email: `thumb-other-${Date.now()}@example.com`, passwordHash: 'x' } });
  ownerId = owner.id;
  otherId = other.id;
  const account = await prisma.megaAccount.create({
    data: {
      userId: ownerId,
      label: 'thumb-test',
      megaEmail: `thumb-test-${Date.now()}@example.com`,
      encryptedSession: 'v1.test',
      status: 'CONNECTED',
    },
  });
  const video = await prisma.video.create({
    data: {
      megaAccountId: account.id,
      megaNodeId: 'node-thumb-1',
      fileKeyEncrypted: fileKeyBlob,
      megaFilename: 'thumb-test.mp4',
      title: 'Thumb Test',
      slug: `thumb-test-${Date.now()}`,
      fileSize: BigInt(10_000_000),
      mimeType: 'video/mp4',
      duration: 600,
      thumbnail: `/api/media/thumbs/PLACEHOLDER`,
    },
  });
  videoId = video.id;
  // Point the row at its canonical plain thumbnail URL.
  await prisma.video.update({
    where: { id: videoId },
    data: { thumbnail: `/api/media/thumbs/${videoId}` },
  });
});

after(async () => {
  await prisma.$disconnect().catch(() => {});
  fs.rmSync(dataDir, { recursive: true, force: true });
});

process.once('exit', () => db.close());

test('sniffCustomImageType trusts magic bytes, not filenames', () => {
  assert.equal(custom.sniffCustomImageType(JPEG), 'jpg');
  assert.equal(custom.sniffCustomImageType(PNG), 'png');
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]);
  assert.equal(custom.sniffCustomImageType(webp), 'webp');
  assert.equal(custom.sniffCustomImageType(Buffer.from('<?php echo 1;')), null);
  assert.equal(custom.sniffCustomImageType(Buffer.from('not an image at all')), null);
  assert.equal(custom.sniffCustomImageType(Buffer.alloc(0)), null);
});

test('applyCustomThumbnail: owner saves override with versioned URL; non-owner gets 404 and nothing changes', async () => {
  const denied = await custom.applyCustomThumbnail(videoId, otherId, 'jpg', JPEG);
  assert.ok('error' in denied && denied.status === 404);
  let row = await prisma.video.findUniqueOrThrow({ where: { id: videoId } });
  assert.equal(row.thumbnailOverrideAt, null);
  assert.equal(custom.findCustomThumbnail(videoId), null);

  const applied = await custom.applyCustomThumbnail(videoId, ownerId, 'jpg', JPEG);
  assert.ok(!('error' in applied));
  assert.match(applied.thumbnail, new RegExp(`^/api/media/thumbs/${videoId}\\?v=\\d+$`));
  const found = custom.findCustomThumbnail(videoId);
  assert.ok(found && found.ext === 'jpg' && found.size === JPEG.length);
  row = await prisma.video.findUniqueOrThrow({ where: { id: videoId } });
  assert.ok(row.thumbnailOverrideAt instanceof Date);
  assert.equal(row.thumbnail, applied.thumbnail);
  assert.equal(row.thumbnailAvailable, true);
});

test('automatic repair does not overwrite an active custom thumbnail', async () => {
  const result = await repair.repairVideoThumbnail(ownerId, videoId);
  assert.equal(result.status, 'skipped-good');
  assert.equal(result.detail, 'custom thumbnail active');
  const found = custom.findCustomThumbnail(videoId);
  assert.ok(found && found.size === JPEG.length, 'custom file untouched by repair');
});

test('resetCustomThumbnail clears override + files and restores the plain URL', async () => {
  const denied = await custom.resetCustomThumbnail(videoId, otherId);
  assert.ok('error' in denied && denied.status === 404);
  assert.ok(custom.findCustomThumbnail(videoId));

  const reset = await custom.resetCustomThumbnail(videoId, ownerId);
  assert.ok(!('error' in reset));
  assert.equal(reset.thumbnail, `/api/media/thumbs/${videoId}`);
  assert.equal(custom.findCustomThumbnail(videoId), null);
  const row = await prisma.video.findUniqueOrThrow({ where: { id: videoId } });
  assert.equal(row.thumbnailOverrideAt, null);
  assert.equal(row.thumbnail, `/api/media/thumbs/${videoId}`);
});

// --- Candidate generation with injected fakes --------------------------------

function fakeVideoRow() {
  return {
    id: videoId,
    megaNodeId: 'node-thumb-1',
    fileKeyEncrypted: fileKeyBlob,
    mimeType: 'video/mp4',
    fileSize: BigInt(10_000_000),
    duration: 600,
    mp4Faststart: true,
    megaAccount: { id: 1, encryptedSession: 'sess' },
  } as unknown as Parameters<typeof candidates.getOrGenerateThumbCandidates>[0];
}

function fakeDeps(opts: { black?: boolean } = {}) {
  const state = { resolveCalls: 0 };
  const deps: unknown = {
    sourceDeps: {},
    now: () => Date.now(),
    probeDuration: async () => ({ durationSec: 600, source: 'database', transferBytes: 0 }),
    resolveSources: async (_video: unknown, scenes: Array<{ index: number; startSec: number; durationSec: number }>, workDir: string) => {
      state.resolveCalls++;
      for (const s of scenes) fs.writeFileSync(path.join(workDir, `seg-${s.index}.bin`), 'x');
      return {
        kind: 'sparse-mp4',
        transferBytes: 0,
        omittedScenes: [],
        degradedSelection: false,
        cleanup: async () => {},
        segments: scenes.map((s) => ({
          index: s.index,
          path: path.join(workDir, `seg-${s.index}.bin`),
          seekSec: s.startSec,
          durationSec: s.durationSec,
          startSec: s.startSec,
          estimated: false,
          byteFraction: null,
        })),
      };
    },
    probeSample: async (_path: string, o: { seekSec?: number }) => {
      if (opts.black) return { means: [0, 0, 0], signature: Array(64).fill(0) };
      const fill = Math.round((o.seekSec ?? 0) % 200) + 30;
      return { means: [120, 130, 125], signature: Array(64).fill(fill) };
    },
    extractFrame: async (_input: string, _seek: number, out: string) => {
      // Real decodable 8x8 mid-gray BMP (ffmpeg probes it like a frame).
      const px = Buffer.alloc(8 * 8 * 3, 200);
      const header = Buffer.alloc(54);
      header.write('BM', 0, 'ascii');
      header.writeUInt32LE(54 + px.length, 2);
      header.writeUInt32LE(54, 10);
      header.writeUInt32LE(40, 14);
      header.writeInt32LE(8, 18);
      header.writeInt32LE(8, 22);
      header.writeUInt16LE(1, 26);
      header.writeUInt16LE(24, 28);
      fs.writeFileSync(out, Buffer.concat([header, px]));
      return true;
    },
  };
  return { deps: deps as Parameters<typeof candidates.getOrGenerateThumbCandidates>[1], state };
}

test('candidates: generated on demand, cached by identity, regenerated on identity change', async () => {
  const { deps, state } = fakeDeps();
  const row = fakeVideoRow();
  const manifest = await candidates.getOrGenerateThumbCandidates(row, deps);
  assert.ok(manifest.frames.length >= 1);
  assert.equal(state.resolveCalls, 1);
  for (const f of manifest.frames) {
    assert.ok(fs.existsSync(candidates.thumbCandidateFramePath(videoId, f.file)));
  }
  const again = await candidates.getOrGenerateThumbCandidates(row, deps);
  assert.equal(again.generatedAt, manifest.generatedAt, 'cache hit returns same manifest');
  assert.equal(state.resolveCalls, 1, 'valid cache is reused without re-acquisition');

  const changed = { ...row, megaNodeId: 'node-thumb-OTHER' };
  await candidates.getOrGenerateThumbCandidates(changed, deps);
  assert.equal(state.resolveCalls, 2, 'identity change regenerates');
});

// --- Assign Random background jobs -------------------------------------------

function bmpBytes(): Buffer {
  const px = Buffer.alloc(8 * 8 * 3, 200);
  const header = Buffer.alloc(54);
  header.write('BM', 0, 'ascii');
  header.writeUInt32LE(54 + px.length, 2);
  header.writeUInt32LE(54, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(8, 18);
  header.writeInt32LE(8, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(24, 28);
  return Buffer.concat([header, px]);
}

function fakeRandomDeps(opts: { black?: boolean; randomSeq?: number[] } = {}) {
  let seqIdx = 0;
  const deps: unknown = {
    sourceDeps: {},
    now: () => Date.now(),
    random: () => {
      const seq = opts.randomSeq;
      if (!seq) return 0.42;
      const v = seq[Math.min(seqIdx, seq.length - 1)];
      seqIdx++;
      return v;
    },
    probeDuration: async () => ({ durationSec: 600, source: 'database', transferBytes: 0 }),
    resolveSources: async (
      _video: unknown,
      scenes: Array<{ index: number; startSec: number; durationSec: number }>,
      workDir: string,
    ) => {
      for (const s of scenes) fs.writeFileSync(path.join(workDir, `seg-${s.index}.bin`), 'x');
      return {
        kind: 'sparse-mp4',
        transferBytes: 0,
        omittedScenes: [],
        degradedSelection: false,
        cleanup: async () => {},
        segments: scenes.map((s) => ({
          index: s.index,
          path: path.join(workDir, `seg-${s.index}.bin`),
          seekSec: s.startSec,
          durationSec: s.durationSec,
          startSec: s.startSec,
          estimated: false,
          byteFraction: null,
        })),
      };
    },
    probeSample: async (_path: string, o: { seekSec?: number }) => {
      if (opts.black) return { means: [0, 0, 0], signature: Array(64).fill(0) };
      return { means: [120, 130, 125], signature: Array(64).fill(Math.round((o.seekSec ?? 0) % 200) + 30) };
    },
    extractFrame: async (_input: string, _seek: number, out: string) => {
      fs.writeFileSync(out, bmpBytes());
      return true;
    },
  };
  return deps as Parameters<typeof randomAssign.startRandomThumbnailJob>[2];
}

let randomAssign: typeof import('@/lib/thumbs/random-assign');

async function waitForJob(jobId: number, want: string, timeoutMs = 20_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await prisma.randomThumbnailJob.findUnique({ where: { id: jobId }, select: { status: true } });
    if (job?.status === want) return job.status;
    await new Promise((r) => setTimeout(r, 50));
  }
  const job = await prisma.randomThumbnailJob.findUnique({ where: { id: jobId } });
  return job?.status ?? 'missing';
}

test('assign-random: start dedupes, processes in background, applies override at a fresh timestamp', async () => {
  randomAssign = await import('@/lib/thumbs/random-assign');
  const { deps } = { deps: fakeRandomDeps({ randomSeq: [0.5] }) };
  // Pre-create a pending job: start must return it instead of duplicating.
  const pre = await prisma.randomThumbnailJob.create({
    data: { videoId, userId: ownerId, status: 'pending' },
  });
  const started = await randomAssign.startRandomThumbnailJob(videoId, ownerId, deps);
  assert.ok(!('error' in started));
  assert.equal(started.jobId, pre.id, 'active job is reused, not duplicated');
  assert.equal(await waitForJob(pre.id, 'completed'), 'completed');

  const job = await prisma.randomThumbnailJob.findUniqueOrThrow({ where: { id: pre.id } });
  assert.ok(job.timestampSec !== null && job.timestampSec >= 48 && job.timestampSec <= 552,
    `timestamp ${job.timestampSec} within [8%,92%] of 600s`);
  assert.ok(custom.findCustomThumbnail(videoId), 'custom poster file written');
  const row = await prisma.video.findUniqueOrThrow({ where: { id: videoId } });
  assert.ok(row.thumbnailOverrideAt instanceof Date);
  assert.match(row.thumbnail ?? '', new RegExp(`^/api/media/thumbs/${videoId}\\?v=\\d+$`));
});

test('assign-random: consecutive assignments avoid the previous timestamp neighbourhood', async () => {
  const deps = fakeRandomDeps({ randomSeq: [0.5, 0.5, 0.5, 0.95] });
  const started = await randomAssign.startRandomThumbnailJob(videoId, ownerId, deps);
  assert.ok(!('error' in started));
  assert.equal(await waitForJob(started.jobId, 'completed'), 'completed');
  const jobs = await prisma.randomThumbnailJob.findMany({
    where: { videoId, userId: ownerId, status: 'completed' },
    orderBy: { completedAt: 'desc' },
    take: 2,
    select: { timestampSec: true },
  });
  assert.equal(jobs.length, 2);
  const gap = Math.abs((jobs[0].timestampSec ?? 0) - (jobs[1].timestampSec ?? 0));
  assert.ok(gap >= 20, `timestamps should be well separated, gap=${gap}`);
});

test('assign-random: failure leaves the existing custom thumbnail unchanged; non-owner rejected', async () => {
  const before = custom.findCustomThumbnail(videoId);
  assert.ok(before);
  const beforeBytes = fs.readFileSync(before.absPath);

  const denied = await randomAssign.startRandomThumbnailJob(videoId, otherId, fakeRandomDeps());
  assert.ok('error' in denied && denied.status === 404);

  const started = await randomAssign.startRandomThumbnailJob(
    videoId,
    ownerId,
    fakeRandomDeps({ black: true }),
  );
  assert.ok(!('error' in started));
  assert.equal(await waitForJob(started.jobId, 'failed'), 'failed');
  const after = custom.findCustomThumbnail(videoId);
  assert.ok(after && fs.readFileSync(after.absPath).equals(beforeBytes), 'custom bytes untouched on failure');
});

test('assign-random: startup resume completes stranded generating jobs', async () => {
  await custom.resetCustomThumbnail(videoId, ownerId);
  const stranded = await prisma.randomThumbnailJob.create({
    data: { videoId, userId: ownerId, status: 'generating', startedAt: new Date(Date.now() - 600_000) },
  });
  await randomAssign.resumeRandomThumbnailJobs(fakeRandomDeps({ randomSeq: [0.25] }));
  const job = await prisma.randomThumbnailJob.findUniqueOrThrow({ where: { id: stranded.id } });
  assert.equal(job.status, 'completed');
  assert.ok(custom.findCustomThumbnail(videoId), 'resumed job applied the override');
});

test('candidates: all-black sources produce a clean 422, no manifest', async () => {
  const { deps } = fakeDeps({ black: true });
  const row = { ...fakeVideoRow(), id: videoId + 7777, megaNodeId: 'node-black' };
  await assert.rejects(
    () => candidates.getOrGenerateThumbCandidates(row, deps),
    (err: unknown) => err instanceof candidates.ThumbCandidateError && err.status === 422,
  );
  assert.equal(await candidates.readThumbCandidateManifest(row.id), null);
});
