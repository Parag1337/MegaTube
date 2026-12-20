/**
 * Preview isolation against real PostgreSQL:
 *  - with PREVIEW_AUTO_GENERATE=0 (explicitly archived), sync enqueue is a
 *    no-op and the worker claims only the manual priority band;
 *  - manual admin promotion moves pending sync jobs into the manual band;
 *  - PREVIEW_AUTO_GENERATE=1 (and the unset default) restore the full queue.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDatabase } from '../unit/helpers/test-db';

const db = createTestDatabase('preview-isolation');
process.env.DATABASE_URL = db.url;
process.env.PREVIEW_AUTO_GENERATE = '0';
process.env.PREVIEW_WORKER_DISABLED = '1';
process.env.PG_KEEPALIVE_MIN = '0';

let prisma: typeof import('@/lib/db').prisma;
let jobs: typeof import('@/lib/preview/jobs');
let config: typeof import('@/lib/preview/config');
let userId: string;
let accountId: number;
let syncJobId: number;
let hoverJobId: number;
let manualJobId: number;

before(async () => {
  ({ prisma } = await import('@/lib/db'));
  jobs = await import('@/lib/preview/jobs');
  config = await import('@/lib/preview/config');

  const user = await prisma.user.create({
    data: { email: `preview-isolation-${Date.now()}@example.com`, passwordHash: 'x' },
  });
  userId = user.id;
  const account = await prisma.megaAccount.create({
    data: {
      userId,
      label: 'isolation',
      megaEmail: `isolation-${Date.now()}@example.com`,
      encryptedSession: 'v1.test',
      status: 'CONNECTED',
    },
  });
  accountId = account.id;
  const video = await prisma.video.create({
    data: {
      megaAccountId: accountId,
      megaNodeId: 'node-isolation',
      megaFilename: 'isolation.mp4',
      title: 'Isolation',
      slug: `isolation-${Date.now()}`,
      fileSize: BigInt(5000),
      mimeType: 'video/mp4',
      duration: 120,
    },
  });
  const version = config.previewGenerationVersion();
  const fingerprint = 'node-isolation:5000';

  const sync = await prisma.previewGenerationJob.create({
    data: {
      videoId: video.id,
      kind: 'hover',
      sourceFingerprint: fingerprint,
      generationVersion: version,
      idempotencyKey: `${video.id}:hover:${fingerprint}:${version}`,
      status: 'pending',
      priority: config.previewPrioritySync(),
    },
  });
  syncJobId = sync.id;

  const hover = await prisma.previewGenerationJob.create({
    data: {
      videoId: video.id,
      kind: 'timeline',
      sourceFingerprint: fingerprint,
      generationVersion: version,
      idempotencyKey: `${video.id}:timeline:${fingerprint}:${version}`,
      status: 'pending',
      priority: config.previewPriorityHover(),
    },
  });
  hoverJobId = hover.id;

  const manual = await prisma.previewGenerationJob.create({
    data: {
      videoId: video.id,
      kind: 'montage',
      sourceFingerprint: fingerprint,
      generationVersion: version,
      idempotencyKey: `${video.id}:montage:${fingerprint}:${version}`,
      status: 'pending',
      priority: config.previewPriorityManual(),
    },
  });
  manualJobId = manual.id;
});

after(async () => {
  await prisma.$disconnect().catch(() => {});
});

process.once('exit', () => db.close());

async function settleClaimed(id: number): Promise<void> {
  await prisma.previewGenerationJob.update({
    where: { id },
    data: { status: 'completed', lockedBy: null, leaseExpiresAt: null },
  });
}

test('auto-off worker claims only the manual priority band', async () => {
  assert.equal(config.previewAutoGenerationEnabled(), false);
  const claimed = await jobs.claimNextPreviewJob('worker-isolation', 60_000);
  assert.ok(claimed, 'manual job must still run with auto archived');
  assert.equal(claimed.id, manualJobId);
  assert.notEqual(claimed.id, syncJobId);
  assert.notEqual(claimed.id, hoverJobId);
  await settleClaimed(manualJobId);

  const none = await jobs.claimNextPreviewJob('worker-isolation', 60_000);
  assert.equal(none, null, 'sync and hover backlog stay parked while auto is off');
  const pending = await prisma.previewGenerationJob.findMany({
    where: { id: { in: [syncJobId, hoverJobId] } },
    orderBy: { id: 'asc' },
  });
  assert.deepEqual(
    pending.map((job) => [job.id, job.status, job.priority]),
    [
      [syncJobId, 'pending', config.previewPrioritySync()],
      [hoverJobId, 'pending', config.previewPriorityHover()],
    ],
  );
});

test('manual run promotion moves out-of-band pending jobs into the manual band', async () => {
  const promoted = await jobs.promotePendingPreviewJobsForManualRun(userId);
  assert.equal(promoted, 2, 'sync (below floor) and hover (at/above ceiling) are promoted');
  const rows = await prisma.previewGenerationJob.findMany({
    where: { id: { in: [syncJobId, hoverJobId] } },
    orderBy: { id: 'asc' },
  });
  assert.deepEqual(
    rows.map((row) => [row.id, row.status, row.priority]),
    [
      [syncJobId, 'pending', config.previewPriorityManual()],
      [hoverJobId, 'pending', config.previewPriorityManual()],
    ],
  );

  const claimed = await jobs.claimNextPreviewJob('worker-promoted', 60_000);
  assert.ok(claimed);
  assert.ok(
    claimed.id === syncJobId || claimed.id === hoverJobId,
    'promoted jobs are now claimable under auto-off',
  );
  await settleClaimed(claimed.id);
  const remainingId = claimed.id === syncJobId ? hoverJobId : syncJobId;
  const second = await jobs.claimNextPreviewJob('worker-promoted', 60_000);
  assert.ok(second);
  assert.equal(second.id, remainingId, 'both promoted jobs run under auto-off');
  await settleClaimed(remainingId);
});

test('PREVIEW_AUTO_GENERATE=1 restores the full automatic queue', async () => {
  const manual = config.previewPriorityManual();
  const outOfBand = await prisma.previewGenerationJob.create({
    data: {
      videoId: (await prisma.previewGenerationJob.findUniqueOrThrow({ where: { id: syncJobId } })).videoId,
      kind: 'auto-restore',
      sourceFingerprint: 'node-isolation:5000:restore',
      generationVersion: config.previewGenerationVersion(),
      idempotencyKey: `auto-restore-${Date.now()}`,
      status: 'pending',
      priority: Math.min(config.previewPrioritySync(), manual - 1),
    },
  });
  assert.equal(
    await jobs.claimNextPreviewJob('worker-auto-off', 60_000),
    null,
    'out-of-band pending job stays parked while auto is off',
  );
  const previous = process.env.PREVIEW_AUTO_GENERATE;
  process.env.PREVIEW_AUTO_GENERATE = '1';
  try {
    const claimed = await jobs.claimNextPreviewJob('worker-auto', 60_000);
    assert.ok(claimed);
    assert.equal(claimed.id, outOfBand.id, 'auto-off band no longer restricts claims');
    await settleClaimed(outOfBand.id);
  } finally {
    if (previous === undefined) delete process.env.PREVIEW_AUTO_GENERATE;
    else process.env.PREVIEW_AUTO_GENERATE = previous;
  }
});

test('sync enqueue is a no-op while auto is off and works when explicitly enabled', async () => {
  const user = await prisma.user.create({
    data: { email: `preview-isolation-sync-${Date.now()}@example.com`, passwordHash: 'x' },
  });
  const account = await prisma.megaAccount.create({
    data: {
      userId: user.id,
      label: 'isolation-sync',
      megaEmail: `isolation-sync-${Date.now()}@example.com`,
      encryptedSession: 'v1.test',
      status: 'CONNECTED',
    },
  });
  const video = await prisma.video.create({
    data: {
      megaAccountId: account.id,
      megaNodeId: 'node-isolation-sync',
      megaFilename: 'isolation-sync.mp4',
      title: 'Isolation sync',
      slug: `isolation-sync-${Date.now()}`,
      fileSize: BigInt(4000),
      mimeType: 'video/mp4',
      duration: 90,
    },
  });
  process.env.PREVIEW_AUTO_GENERATE = '0';
  assert.equal(await jobs.enqueueSyncPreviewJobs(user.id, account.id), null);
  assert.equal(await prisma.previewGenerationJob.count({ where: { videoId: video.id } }), 0);

  process.env.PREVIEW_AUTO_GENERATE = '1';
  try {
    const result = await jobs.enqueueSyncPreviewJobs(user.id, account.id);
    assert.ok(result);
    assert.equal(result.enqueued, 1);
    assert.equal(await prisma.previewGenerationJob.count({ where: { videoId: video.id } }), 1);
    const row = await prisma.previewGenerationJob.findFirstOrThrow({ where: { videoId: video.id } });
    assert.equal(row.priority, config.previewPrioritySync());
    assert.equal(row.status, 'pending');
  } finally {
    process.env.PREVIEW_AUTO_GENERATE = '0';
  }
});
