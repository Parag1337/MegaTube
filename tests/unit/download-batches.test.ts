/**
 * Durable batch downloads + persistent Undownloaded regression tests.
 *
 * Uses a real throwaway PostgreSQL database (all migrations replayed) and
 * genuine megajs-encrypted ciphertext with a fake MEGA boundary. No network,
 * no real credentials.
 *
 * Coverage:
 *   - durable batch creation/dedupe, 5-item and 10-item batches
 *   - server-confirmed completion, one/multiple failures, retry, Retry All
 *   - cancellation isolation (batch scoped jobs vs individual jobs)
 *   - browser refresh / server restart reconciliation
 *   - Undownloaded lifecycle: upsert, attempts, success clear, manual remove,
 *     expiry sweep, restart persistence, user isolation
 *   - every transfer still respects the existing concurrency cap
 */

import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDatabase } from './helpers/test-db';

const db = createTestDatabase('download-batches-unit');
process.env.DATABASE_URL = db.url;
process.env.MEGA_SESSION_ENCRYPTION_KEY = 'ab'.repeat(32);

import { encrypt } from 'megajs';
import { encryptSecret } from '@/lib/mega/envelope';
import type { TemporaryDownloadUrl } from '@/lib/mega/account';
import type { DownloadDeps } from '@/app/api/download/[videoId]/handler';

let prisma: typeof import('@/lib/db')['prisma'];
let createMegaAccount: typeof import('@/lib/megaAccounts')['createMegaAccount'];
let handleDownloadRequest: typeof import('@/app/api/download/[videoId]/handler')['handleDownloadRequest'];
let handleCreateDownloadJobRequest: typeof import('@/app/api/download/[videoId]/handler')['handleCreateDownloadJobRequest'];
let handleDownloadJobRequest: typeof import('@/app/api/download/[videoId]/handler')['handleDownloadJobRequest'];
let resetDownloadJobsForTests: typeof import('@/lib/download-jobs')['__resetDownloadJobsForTests'];
let setDownloadConcurrencyForTests: typeof import('@/lib/download-jobs')['__setDownloadConcurrencyForTests'];
let getDownloadJob: typeof import('@/lib/download-jobs')['getDownloadJob'];
let getDownloadJobStats: typeof import('@/lib/download-jobs')['getDownloadJobStats'];
let clearUrlCache: typeof import('@/app/api/download/[videoId]/handler')['__clearDownloadUrlCacheForTests'];
let createDownloadBatch: typeof import('@/lib/download-batches')['createDownloadBatch'];
let getDownloadBatch: typeof import('@/lib/download-batches')['getDownloadBatch'];
let startDownloadBatch: typeof import('@/lib/download-batches')['startDownloadBatch'];
let cancelDownloadBatch: typeof import('@/lib/download-batches')['cancelDownloadBatch'];
let startDownloadBatchItem: typeof import('@/lib/download-batches')['startDownloadBatchItem'];
let listDownloadBatches: typeof import('@/lib/download-batches')['listDownloadBatches'];
let isBatchTerminal: typeof import('@/lib/download-batches')['isBatchTerminal'];
let recordDownloadFailure: typeof import('@/lib/undownloaded')['recordDownloadFailure'];
let clearDownloadFailure: typeof import('@/lib/undownloaded')['clearDownloadFailure'];
let listUndownloaded: typeof import('@/lib/undownloaded')['listUndownloaded'];
let removeUndownloaded: typeof import('@/lib/undownloaded')['removeUndownloaded'];
let getUndownloadedVideoIds: typeof import('@/lib/undownloaded')['getUndownloadedVideoIds'];

// ---------------------------------------------------------------------------
// Fixture: plaintext -> megajs ciphertext + original file key
// ---------------------------------------------------------------------------

const PLAIN = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 5) & 0xff));
const EXPECTED = Buffer.from(PLAIN);
const encKey = Buffer.concat([Buffer.alloc(16, 0x21), Buffer.alloc(8, 0x42)]);
const encStream = encrypt(encKey);
const ctChunks: Buffer[] = [];
let CT = Buffer.alloc(0);
let FILE_KEY = Buffer.alloc(32);
encStream.on('data', (c: Buffer) => ctChunks.push(Buffer.from(c)));
encStream.on('end', () => {
  CT = Buffer.concat(ctChunks);
  FILE_KEY = Buffer.from(encStream.key);
});
encStream.end(PLAIN);

const UPSTREAM = 'https://gfs.test/batchdl';

function ciphertextResponse(url: string): Response {
  if (url.includes('/missing')) return new Response(null, { status: 404 });
  const m = url.match(/\/(\d+)-(\d+)$/);
  const from = m ? Number(m[1]) : 0;
  const to = m ? Number(m[2]) : CT.length - 1;
  return new Response(Buffer.from(CT.subarray(from, to + 1)), { status: 200 });
}

function slowCiphertextResponse(url: string): Response {
  if (url.includes('/missing')) return new Response(null, { status: 404 });
  const m = url.match(/\/(\d+)-(\d+)$/);
  const from = m ? Number(m[1]) : 0;
  const to = m ? Number(m[2]) : CT.length - 1;
  const slice = Buffer.from(CT.subarray(from, to + 1));
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        let offset = 0;
        while (offset < slice.length) {
          const next = Math.min(offset + 64, slice.length);
          controller.enqueue(new Uint8Array(slice.subarray(offset, next)));
          offset = next;
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        controller.close();
      },
    }),
  );
}

function fakeDeps(overrides: Partial<DownloadDeps> = {}): DownloadDeps {
  return {
    withMegaSession: async (_acc, _enc, fn) => fn({ fake: 'storage' } as never),
    getDownloadUrl: async (_storage, nodeId): Promise<TemporaryDownloadUrl> => ({
      url: nodeId.includes('bad') ? `${UPSTREAM}/missing` : UPSTREAM,
      size: PLAIN.length,
    }),
    fetchCiphertext: async (url, signal) => {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return ciphertextResponse(url);
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  predicate: (value: T) => boolean,
  timeoutMs = 6000,
): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn();
    if (value && predicate(value)) return value;
    await delay(20);
  }
  throw new Error('Timed out waiting for condition.');
}

async function makeUser(suffix: string) {
  return prisma.user.create({
    data: {
      email: `batch-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`,
      passwordHash:
        'pbkdf2:sha256:100000:00000000000000000000000000000000:000000000000000000000000000000000000000000000000000000000000000000',
    },
  });
}

async function makeAccount(userId: string, email: string) {
  return createMegaAccount({
    userId,
    label: `Acc ${email}`,
    email,
    material: {
      v: 1 as const,
      sid: 's'.repeat(60),
      masterKey: Buffer.alloc(16, 1).toString('base64url'),
      rsa: null,
      user: 'Uowner',
      name: 'Owner',
      email,
    },
  });
}

async function makeVideo(accountId: number, slug: string) {
  return prisma.video.create({
    data: {
      megaAccountId: accountId,
      megaNodeId: `node-${slug}`,
      megaFilename: 'Creator - Batch Clip.ts',
      title: `Video ${slug}`,
      slug,
      creatorAssignment: 'none',
      fileSize: BigInt(PLAIN.length),
      mimeType: 'video/mp2t',
      fileKeyEncrypted: encryptSecret(FILE_KEY),
    },
  });
}

async function makeVideos(count: number, suffix: string) {
  const user = await makeUser(suffix);
  const account = await makeAccount(user.id, `${suffix}@example.com`);
  const videos = [];
  for (let index = 0; index < count; index++) {
    videos.push(await makeVideo(account.id, `${suffix}-${index}`));
  }
  return { user, account, videos };
}

async function startAllItems(userId: string, batchId: number) {
  const batch = await getDownloadBatch(userId, batchId);
  assert.ok(batch, 'batch must exist');
  const jobs: Array<{ itemId: number; jobId: string; videoId: number }> = [];
  for (const item of batch.items) {
    const result = await startDownloadBatchItem({ userId, batchId, itemId: item.id });
    assert.ok(
      result.kind === 'started' || result.kind === 'existing',
      `item ${item.id} should start, got ${result.kind}`,
    );
    jobs.push({ itemId: item.id, jobId: result.job.id, videoId: item.videoId });
  }
  return jobs;
}

async function runJobs(
  userId: string,
  jobs: Array<{ jobId: string; videoId: number }>,
  deps: DownloadDeps,
) {
  return Promise.all(
    jobs.map(async ({ jobId, videoId }) => {
      const response = await handleDownloadRequest(
        userId,
        String(videoId),
        new AbortController().signal,
        deps,
        'GET',
        { jobId },
      );
      const body = response.status === 200 ? Buffer.from(await response.arrayBuffer()) : Buffer.alloc(0);
      if (response.status !== 200) await response.text().catch(() => '');
      return { videoId, status: response.status, body };
    }),
  );
}

async function waitForTerminalBatch(userId: string, batchId: number) {
  return waitFor(
    () => getDownloadBatch(userId, batchId),
    (batch) => isBatchTerminal(batch.status),
    8000,
  );
}

before(async () => {
  ({ prisma } = await import('@/lib/db'));
  ({ createMegaAccount } = await import('@/lib/megaAccounts'));
  ({
    handleDownloadRequest,
    handleCreateDownloadJobRequest,
    handleDownloadJobRequest,
    __clearDownloadUrlCacheForTests: clearUrlCache,
  } = await import('@/app/api/download/[videoId]/handler'));
  ({
    __resetDownloadJobsForTests: resetDownloadJobsForTests,
    __setDownloadConcurrencyForTests: setDownloadConcurrencyForTests,
    getDownloadJob,
    getDownloadJobStats,
  } = await import('@/lib/download-jobs'));
  ({
    createDownloadBatch,
    getDownloadBatch,
    startDownloadBatch,
    cancelDownloadBatch,
    startDownloadBatchItem,
    listDownloadBatches,
    isBatchTerminal,
  } = await import('@/lib/download-batches'));
  ({
    recordDownloadFailure,
    clearDownloadFailure,
    listUndownloaded,
    removeUndownloaded,
    getUndownloadedVideoIds,
  } = await import('@/lib/undownloaded'));
  setDownloadConcurrencyForTests(2);
});

beforeEach(() => {
  resetDownloadJobsForTests();
  clearUrlCache();
  setDownloadConcurrencyForTests(2);
});

after(() => {
  resetDownloadJobsForTests();
  setDownloadConcurrencyForTests(null);
  db.close();
});

// ---------------------------------------------------------------------------
// Batch creation + completion
// ---------------------------------------------------------------------------

test('batch of 5: durable, duplicate-safe, every item completes', { timeout: 20000 }, async () => {
  const { user, videos } = await makeVideos(5, 'five');
  await prisma.watchlistItem.createMany({
    data: videos.map((video) => ({ userId: user.id, videoId: video.id })),
  });

  const first = await createDownloadBatch(user.id, 'watchlist');
  assert.equal(first.created, true);
  assert.equal(first.batch.total, 5);
  assert.equal(first.batch.status, 'queued');
  assert.equal(first.batch.items.length, 5);
  assert.ok(first.batch.items.every((item) => item.status === 'pending'));

  // Duplicate request for the identical active set returns the same batch.
  const duplicate = await createDownloadBatch(user.id, 'watchlist');
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.batch.id, first.batch.id);

  const started = await startDownloadBatch(user.id, first.batch.id);
  assert.equal(started?.status, 'running');

  const jobs = await startAllItems(user.id, first.batch.id);
  assert.equal(new Set(jobs.map((job) => job.jobId)).size, 5, 'one job per video');

  // Starting the same item again is idempotent: same job, no duplicate.
  const firstItem = (await getDownloadBatch(user.id, first.batch.id))!.items[0];
  const again = await startDownloadBatchItem({
    userId: user.id,
    batchId: first.batch.id,
    itemId: firstItem.id,
  });
  assert.equal(again.kind, 'existing');
  assert.equal(again.kind === 'existing' ? again.job.id : null, firstItem.jobId);

  const results = await runJobs(user.id, jobs, fakeDeps());
  assert.ok(results.every((result) => result.status === 200));
  assert.ok(results.every((result) => result.body.equals(EXPECTED)));

  const final = await waitForTerminalBatch(user.id, first.batch.id);
  assert.equal(final.status, 'completed');
  assert.equal(final.counts.completed, 5);
  assert.equal(final.counts.failed, 0);
  assert.equal(final.counts.terminal, 5);
  assert.equal(final.counts.progress, 100);
  assert.equal(final.undownloaded, 0);

  const undownloaded = await listUndownloaded(user.id);
  assert.equal(undownloaded.total, 0);

  // A late cancel request must not rewrite completed history.
  const lateCancel = await cancelDownloadBatch(user.id, first.batch.id);
  assert.equal(lateCancel?.status, 'completed');
});

test('concurrent identical create requests produce exactly one batch', { timeout: 20000 }, async () => {
  const { user, videos } = await makeVideos(3, 'concurrent-create');
  const videoIds = videos.map((video) => video.id);

  const results = await Promise.all(
    Array.from({ length: 5 }, () => createDownloadBatch(user.id, 'videos', videoIds)),
  );
  const batchIds = new Set(results.map((result) => result.batch.id));
  assert.equal(batchIds.size, 1, 'all requests must resolve to one durable batch');
  assert.equal(results.filter((result) => result.created).length, 1);
  assert.equal(
    await prisma.downloadBatch.count({ where: { userId: user.id } }),
    1,
  );
  assert.equal(results[0].batch.total, 3);

  await cancelDownloadBatch(user.id, results[0].batch.id);
});

test('batch of 10 stays inside the existing concurrency bound', { timeout: 25000 }, async () => {
  const { user, videos } = await makeVideos(10, 'ten');
  const created = await createDownloadBatch(
    user.id,
    'videos',
    videos.map((video) => video.id),
  );
  assert.equal(created.batch.total, 10);

  await startDownloadBatch(user.id, created.batch.id);
  const jobs = await startAllItems(user.id, created.batch.id);

  let active = 0;
  let maxActive = 0;
  const deps = fakeDeps({
    fetchCiphertext: async (url, signal) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await delay(12);
      active--;
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return ciphertextResponse(url);
    },
  });

  const results = await runJobs(user.id, jobs, deps);
  assert.ok(results.every((result) => result.status === 200));

  const final = await waitForTerminalBatch(user.id, created.batch.id);
  assert.equal(final.status, 'completed');
  assert.equal(final.counts.completed, 10);
  assert.ok(maxActive <= 2, `maxActive=${maxActive}`);
  assert.ok(maxActive >= 1);
  assert.ok(
    getDownloadJobStats().maxActiveObserved <= 2,
    `registry maxActive=${getDownloadJobStats().maxActiveObserved}`,
  );
});

// ---------------------------------------------------------------------------
// Failures + retry
// ---------------------------------------------------------------------------

test('multiple failures do not stop the batch; each enters Undownloaded once', { timeout: 30000 }, async () => {
  const { user, videos } = await makeVideos(5, 'mixed');
  await prisma.video.update({
    where: { id: videos[1].id },
    data: { megaNodeId: 'node-bad-mixed-1' },
  });
  await prisma.video.update({
    where: { id: videos[3].id },
    data: { megaNodeId: 'node-bad-mixed-3' },
  });
  const created = await createDownloadBatch(
    user.id,
    'videos',
    videos.map((video) => video.id),
  );
  await startDownloadBatch(user.id, created.batch.id);
  const jobs = await startAllItems(user.id, created.batch.id);

  // Videos 1 and 3 contain "bad" in their MEGA node id -> 404 upstream.
  const results = await runJobs(user.id, jobs, fakeDeps());
  const failedVideoIds = new Set(
    results.filter((result) => result.status !== 200).map((result) => result.videoId),
  );
  assert.equal(failedVideoIds.size, 2);

  const final = await waitForTerminalBatch(user.id, created.batch.id);
  assert.equal(final.status, 'completed_with_errors');
  assert.equal(final.counts.completed, 3);
  assert.equal(final.counts.failed, 2);
  assert.equal(final.counts.terminal, 5);
  assert.equal(final.undownloaded, 2);

  // Observing the same failed jobs again during polling must not inflate
  // attempt counts (idempotent attemptId).
  await getDownloadBatch(user.id, created.batch.id);
  await getDownloadBatch(user.id, created.batch.id);

  const list = await listUndownloaded(user.id);
  assert.equal(list.total, 2);
  assert.ok(list.items.every((item) => item.attempts === 1));
  assert.ok(list.items.every((item) => item.failureReason.length > 0));
  assert.deepEqual(
    new Set(list.items.map((item) => item.videoId)),
    failedVideoIds,
  );
});

test('failed retry updates the record; successful retry removes it', { timeout: 30000 }, async () => {
  const { user, videos } = await makeVideos(2, 'retry');
  const videoIds = videos.map((video) => video.id);
  for (const video of videos) {
    await prisma.video.update({
      where: { id: video.id },
      data: { megaNodeId: `node-bad-${video.slug}` },
    });
  }

  // First failure.
  const first = await createDownloadBatch(user.id, 'videos', videoIds);
  await startDownloadBatch(user.id, first.batch.id);
  await runJobs(user.id, await startAllItems(user.id, first.batch.id), fakeDeps());
  await waitForTerminalBatch(user.id, first.batch.id);

  let list = await listUndownloaded(user.id);
  assert.equal(list.total, 2);
  assert.ok(list.items.every((item) => item.attempts === 1));

  // Retry that fails again -> same rows, attempts incremented.
  const retryFail = await createDownloadBatch(user.id, 'videos', videoIds);
  await startDownloadBatch(user.id, retryFail.batch.id);
  await runJobs(user.id, await startAllItems(user.id, retryFail.batch.id), fakeDeps());
  await waitForTerminalBatch(user.id, retryFail.batch.id);

  list = await listUndownloaded(user.id);
  assert.equal(list.total, 2);
  assert.ok(list.items.every((item) => item.attempts === 2));

  // Retry succeeds -> successful transfer clears each Undownloaded row.
  const retryOk = await createDownloadBatch(user.id, 'videos', videoIds);
  await startDownloadBatch(user.id, retryOk.batch.id);
  const okJobs = await startAllItems(user.id, retryOk.batch.id);
  const okResults = await runJobs(
    user.id,
    okJobs,
    fakeDeps({
      getDownloadUrl: async (): Promise<TemporaryDownloadUrl> => ({
        url: UPSTREAM,
        size: PLAIN.length,
      }),
    }),
  );
  assert.ok(okResults.every((result) => result.status === 200));
  const okFinal = await waitForTerminalBatch(user.id, retryOk.batch.id);
  assert.equal(okFinal.status, 'completed');

  await waitFor(
    () => listUndownloaded(user.id),
    (result) => result.total === 0,
  );
  assert.equal(await getUndownloadedVideoIds(user.id).then((ids) => ids.length), 0);
});

test('Retry All from Undownloaded reuses the batch path and respects concurrency', { timeout: 30000 }, async () => {
  const { user, videos } = await makeVideos(5, 'retryall');
  for (const [index, video] of videos.entries()) {
    await recordDownloadFailure({
      userId: user.id,
      videoId: video.id,
      title: video.title,
      reason: 'Seeded failure.',
      attemptId: `seed:${index}`,
    });
  }
  assert.equal((await listUndownloaded(user.id)).total, 5);

  const created = await createDownloadBatch(user.id, 'undownloaded');
  assert.equal(created.batch.total, 5);
  await startDownloadBatch(user.id, created.batch.id);
  const jobs = await startAllItems(user.id, created.batch.id);

  let active = 0;
  let maxActive = 0;
  const deps = fakeDeps({
    getDownloadUrl: async (): Promise<TemporaryDownloadUrl> => ({
      url: UPSTREAM,
      size: PLAIN.length,
    }),
    fetchCiphertext: async (url, signal) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await delay(10);
      active--;
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return ciphertextResponse(url);
    },
  });

  const results = await runJobs(user.id, jobs, deps);
  assert.ok(results.every((result) => result.status === 200));
  const final = await waitForTerminalBatch(user.id, created.batch.id);
  assert.equal(final.status, 'completed');
  assert.equal(final.counts.completed, 5);
  assert.ok(maxActive <= 2, `maxActive=${maxActive}`);

  await waitFor(
    () => listUndownloaded(user.id),
    (result) => result.total === 0,
  );
});

// ---------------------------------------------------------------------------
// Cancellation isolation + restart
// ---------------------------------------------------------------------------

test('cancelling a batch never cancels an unrelated individual download', { timeout: 20000 }, async () => {
  const { user, videos } = await makeVideos(2, 'canceliso');
  const target = videos[0];
  const created = await createDownloadBatch(
    user.id,
    'videos',
    videos.map((video) => video.id),
  );
  await startDownloadBatch(user.id, created.batch.id);
  const batchJobs = await startAllItems(user.id, created.batch.id);
  const batchJob = batchJobs.find((job) => job.videoId === target.id)!;

  const individualResponse = await handleCreateDownloadJobRequest(
    user.id,
    String(target.id),
  );
  assert.equal(individualResponse.status, 201, 'individual job created');
  const individualPayload = (await individualResponse.json()) as { job: { id: string } };
  assert.notEqual(individualPayload.job.id, batchJob.jobId);
  assert.equal(getDownloadJob(individualPayload.job.id, user.id)?.scope, 'single');
  assert.equal(
    getDownloadJob(batchJob.jobId, user.id)?.scope,
    `batch:${created.batch.id}`,
  );

  // Make the batch job active, then cancel the batch.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let startUpstream!: () => void;
  const upstreamStarted = new Promise<void>((resolve) => {
    startUpstream = resolve;
  });
  const deps = fakeDeps({
    fetchCiphertext: async (_url, signal) => {
      startUpstream();
      await new Promise<void>((resolve, reject) => {
        const onAbort = () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        signal?.addEventListener('abort', onAbort, { once: true });
        gate.then(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      });
      return ciphertextResponse(UPSTREAM);
    },
  });
  const streaming = handleDownloadRequest(
    user.id,
    String(target.id),
    new AbortController().signal,
    deps,
    'GET',
    { jobId: batchJob.jobId },
  ).catch(() => null);
  await upstreamStarted;
  await waitFor(
    () => Promise.resolve(getDownloadJob(batchJob.jobId, user.id)),
    (job) => job.status === 'running',
  );

  const cancelled = await cancelDownloadBatch(user.id, created.batch.id);
  assert.equal(cancelled?.status, 'cancelled');
  assert.ok(cancelled?.items.every((item) => item.status === 'cancelled'));
  assert.equal(getDownloadJob(batchJob.jobId, user.id)?.status, 'cancelled');

  // The individual download is untouched.
  assert.equal(
    getDownloadJob(individualPayload.job.id, user.id)?.status,
    'queued',
    'individual job must not be cancelled by a batch cancel',
  );

  release();
  await streaming;

  const individualCancel = await handleDownloadJobRequest(
    user.id,
    individualPayload.job.id,
    'DELETE',
  );
  assert.equal(individualCancel.status, 200);
  assert.equal(getDownloadJob(individualPayload.job.id, user.id)?.status, 'cancelled');
  assert.equal((await listUndownloaded(user.id)).total, 0);
});

test('backend restart reconciles stale jobs to failed + Undownloaded, never completed', { timeout: 20000 }, async () => {
  const { user, videos } = await makeVideos(3, 'restart');
  const created = await createDownloadBatch(
    user.id,
    'videos',
    videos.map((video) => video.id),
  );
  await startDownloadBatch(user.id, created.batch.id);
  const jobs = await startAllItems(user.id, created.batch.id);

  // Start two GETs with a gated upstream, leaving the third queued.
  const gate = new Promise<void>(() => {});
  const deps = fakeDeps({
    fetchCiphertext: async (_url, signal) => {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        signal?.addEventListener('abort', onAbort, { once: true });
        gate.then(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      });
      return ciphertextResponse(UPSTREAM);
    },
  });
  const streaming = jobs.slice(0, 2).map((job) =>
    handleDownloadRequest(
      user.id,
      String(job.videoId),
      new AbortController().signal,
      deps,
      'GET',
      { jobId: job.jobId },
    ).catch(() => null),
  );
  await waitFor(
    () => Promise.resolve(getDownloadJobStats().active),
    (active) => active === 2,
  );

  // Simulate the process losing every in-memory job (Render restart/deploy).
  resetDownloadJobsForTests();
  await Promise.all(streaming);

  const reconciled = await waitForTerminalBatch(user.id, created.batch.id);
  assert.equal(reconciled.status, 'completed_with_errors');
  assert.equal(reconciled.counts.completed, 0);
  assert.equal(reconciled.counts.failed, 3);
  assert.ok(
    reconciled.items.every(
      (item) => item.status === 'failed' && /server restart/i.test(item.error ?? ''),
    ),
  );

  await waitFor(
    () => listUndownloaded(user.id),
    (result) => result.total === 3,
  );
});

test('browser refresh requeues interrupted items and resumes to completion', { timeout: 25000 }, async () => {
  const { user, videos } = await makeVideos(3, 'refresh');
  const created = await createDownloadBatch(
    user.id,
    'videos',
    videos.map((video) => video.id),
  );
  await startDownloadBatch(user.id, created.batch.id);
  const batch = await getDownloadBatch(user.id, created.batch.id);
  assert.ok(batch);

  // Start only two items; the third remains pending as if the refresh
  // happened before the runner dispatched it.
  const jobs = [];
  for (const item of batch.items.slice(0, 2)) {
    const result = await startDownloadBatchItem({
      userId: user.id,
      batchId: created.batch.id,
      itemId: item.id,
    });
    assert.ok(result.kind === 'started' || result.kind === 'existing');
    jobs.push({ itemId: item.id, jobId: result.job.id, videoId: item.videoId });
  }

  const deps = fakeDeps({
    fetchCiphertext: async (url, signal) => {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return slowCiphertextResponse(url);
    },
  });
  await Promise.all(
    jobs.map(async ({ jobId, videoId }) => {
      const response = await handleDownloadRequest(
        user.id,
        String(videoId),
        new AbortController().signal,
        deps,
        'GET',
        { jobId },
      );
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      await reader.read(); // first chunk
      await reader.cancel(); // refresh tears the iframe/browser stream down
      await waitFor(
        () => Promise.resolve(getDownloadJob(jobId, user.id)),
        (job) => job.status === 'cancelled',
      );
    }),
  );

  // Interrupted items are resumable, not permanently cancelled: the batch is
  // still running and all three items are ready for the next runner.
  const mid = await getDownloadBatch(user.id, created.batch.id);
  assert.ok(mid);
  assert.equal(mid.status, 'running');
  assert.equal(mid.counts.completed, 0);
  assert.equal(mid.counts.cancelled, 0);
  assert.equal(mid.counts.pending, 3);
  assert.equal(mid.counts.progress, 0);
  assert.ok(mid.items.every((item) => item.jobId === null));
  assert.notEqual(mid.status, 'completed');

  // New page/runner: allocate fresh jobs for every pending item and finish.
  const resumedJobs = await startAllItems(user.id, created.batch.id);
  const results = await runJobs(user.id, resumedJobs, fakeDeps());
  assert.ok(results.every((result) => result.status === 200));
  const final = await waitForTerminalBatch(user.id, created.batch.id);
  assert.equal(final.status, 'completed');
  assert.equal(final.counts.completed, 3);
  assert.equal((await listUndownloaded(user.id)).total, 0);
});

test('active batches are listed for resume after a refresh', { timeout: 15000 }, async () => {
  const { user, videos } = await makeVideos(2, 'resume');
  const created = await createDownloadBatch(
    user.id,
    'videos',
    videos.map((video) => video.id),
  );

  const active = await listDownloadBatches(user.id, true);
  assert.equal(active.length, 1);
  assert.equal(active[0].id, created.batch.id);
  assert.equal(active[0].status, 'queued');
  assert.equal(active[0].items.length, 2);

  const started = await startDownloadBatch(user.id, created.batch.id);
  assert.equal(started?.status, 'running');
  const stillActive = await listDownloadBatches(user.id, true);
  assert.equal(stillActive[0].status, 'running');

  await cancelDownloadBatch(user.id, created.batch.id);
  assert.equal((await listDownloadBatches(user.id, true)).length, 0);
});

// ---------------------------------------------------------------------------
// Persistent Undownloaded lifecycle
// ---------------------------------------------------------------------------

test('Undownloaded: duplicate updates, success clear, manual remove, expiry, restart, isolation', { timeout: 20000 }, async () => {
  const { user: owner, videos } = await makeVideos(2, 'undl');
  const other = await makeUser('undl-other');

  await recordDownloadFailure({
    userId: owner.id,
    videoId: videos[0].id,
    title: videos[0].title,
    thumbnail: '/api/media/thumbs/1',
    reason: 'First failure',
    attemptId: 'attempt-1',
  });
  let list = await listUndownloaded(owner.id);
  assert.equal(list.total, 1);
  assert.equal(list.items[0].attempts, 1);
  assert.equal(list.items[0].failureReason, 'First failure');

  // Same attempt observed twice -> no duplicate, no attempt inflation.
  await recordDownloadFailure({
    userId: owner.id,
    videoId: videos[0].id,
    title: videos[0].title,
    reason: 'First failure observed again',
    attemptId: 'attempt-1',
  });
  list = await listUndownloaded(owner.id);
  assert.equal(list.total, 1);
  assert.equal(list.items[0].attempts, 1);

  // A genuinely new failure updates the same row and increments attempts.
  await recordDownloadFailure({
    userId: owner.id,
    videoId: videos[0].id,
    title: videos[0].title,
    reason: 'Second failure',
    attemptId: 'attempt-2',
  });
  list = await listUndownloaded(owner.id);
  assert.equal(list.total, 1);
  assert.equal(list.items[0].attempts, 2);
  assert.equal(list.items[0].failureReason, 'Second failure');

  // User isolation: the other user sees nothing and cannot remove it.
  assert.equal((await listUndownloaded(other.id)).total, 0);
  assert.deepEqual(await getUndownloadedVideoIds(other.id), []);
  assert.equal(await removeUndownloaded(other.id, videos[0].id), false);
  assert.equal((await listUndownloaded(owner.id)).total, 1);

  // Survives an application restart (no in-memory state involved).
  resetDownloadJobsForTests();
  assert.equal((await listUndownloaded(owner.id)).total, 1);

  // Manual removal.
  assert.equal(await removeUndownloaded(owner.id, videos[0].id), true);
  assert.equal((await listUndownloaded(owner.id)).total, 0);

  // Successful retry clears the record.
  await recordDownloadFailure({
    userId: owner.id,
    videoId: videos[1].id,
    title: videos[1].title,
    reason: 'Will succeed',
    attemptId: 'attempt-3',
  });
  await clearDownloadFailure(owner.id, videos[1].id);
  assert.equal((await listUndownloaded(owner.id)).total, 0);

  // Expired rows are swept by the next list call (no background scheduler).
  await recordDownloadFailure({
    userId: owner.id,
    videoId: videos[1].id,
    title: videos[1].title,
    reason: 'Expired',
    attemptId: 'attempt-4',
  });
  await prisma.undownloadedVideo.updateMany({
    where: { userId: owner.id, videoId: videos[1].id },
    data: { expiresAt: new Date(Date.now() - 1000) },
  });
  assert.equal((await listUndownloaded(owner.id)).total, 0);
  assert.equal(
    await prisma.undownloadedVideo.count({
      where: { userId: owner.id, videoId: videos[1].id },
    }),
    0,
  );
});

test('a failed transfer clears its Undownloaded row on a later success', { timeout: 15000 }, async () => {
  const { user, videos } = await makeVideos(1, 'clear');
  const video = videos[0];
  await recordDownloadFailure({
    userId: user.id,
    videoId: video.id,
    title: video.title,
    reason: 'Seeded',
    attemptId: 'seed',
  });
  assert.equal((await listUndownloaded(user.id)).total, 1);

  const response = await handleDownloadRequest(
    user.id,
    String(video.id),
    new AbortController().signal,
    fakeDeps(),
  );
  assert.equal(response.status, 200);
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(EXPECTED));

  await waitFor(
    () => listUndownloaded(user.id),
    (result) => result.total === 0,
  );
  // Direct GETs have a scoped job and are cancelled/cleaned on completion.
  assert.equal(getDownloadJobStats().active, 0);
});
