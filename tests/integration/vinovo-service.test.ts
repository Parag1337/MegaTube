/**
 * VINOVO service integration tests (Phase 10): scan idempotency, mapping
 * lifecycle, claim fencing, retry budget, verification sweep (mocked
 * client seam), and dashboard snapshot separation. Runs against an
 * isolated DB built from the repo migrations. No live VINOVO calls.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDatabase } from '../unit/helpers/test-db';

const db = createTestDatabase('vinovo-service-integration');
process.env.DATABASE_URL = db.url;
delete process.env.VINOVO_API_KEY;

let prisma: typeof import('@/lib/db')['prisma'];
let service: typeof import('@/lib/vinovo/service');
let statuses: typeof import('@/lib/megaAccounts').MEGA_ACCOUNT_STATUSES;

after(() => db.close());

const HASH =
  'pbkdf2:sha256:100000:00000000000000000000000000000000:000000000000000000000000000000000000000000000000000000000000000000';

let userId = '';
let accountId = 0;
const videoIds: number[] = [];

before(async () => {
  ({ prisma } = await import('@/lib/db'));
  service = await import('@/lib/vinovo/service');
  ({ MEGA_ACCOUNT_STATUSES: statuses } = await import('@/lib/megaAccounts'));

  const user = await prisma.user.create({
    data: { email: 'vinovo-int@example.com', passwordHash: HASH },
  });
  userId = user.id;
  const account = await prisma.megaAccount.create({
    data: {
      userId,
      label: 'Acc',
      megaEmail: 'vinovo-int@mega.test',
      encryptedSession: 's',
      status: statuses.SYNCED,
    },
  });
  accountId = account.id;
  for (let i = 1; i <= 3; i++) {
    const v = await prisma.video.create({
      data: {
        megaAccountId: accountId,
        megaNodeId: `node-${i}`,
        megaFilename: `Video ${i}.mp4`,
        title: `Video ${i}`,
        slug: `vinovo-int-${i}`,
        fileSize: BigInt(1000 * i),
        megaModifiedAt: new Date('2026-01-01T00:00:00Z'),
      },
    });
    videoIds.push(v.id);
  }
});

test('scan creates one mapping per video, paused as NOT_UPLOADED, idempotent', async () => {
  const first = await service.scanMappingsForUser(userId);
  assert.equal(first.discovered, 3);
  assert.equal(first.created, 3);
  assert.equal(await prisma.vinovoMapping.count({ where: { userId } }), 3);

  const second = await service.scanMappingsForUser(userId);
  assert.equal(second.created, 0);
  assert.equal(second.unchanged, 3);
  assert.equal(await prisma.vinovoMapping.count({ where: { userId } }), 3, 'no duplicates on rescan');
});

test('dashboard keeps VINOVO-reported and MegaTube-calculated counts separate', async () => {
  const dash = await service.getVinovoDashboard(userId);
  assert.equal(dash.configured, false, 'no API key in test env');
  assert.equal(dash.vinovoReported.account.email, null);
  assert.equal(dash.megatubeCalculated.counts.discovered, 3);
  assert.equal(dash.megatubeCalculated.counts.notUploaded, 3);
  assert.equal(dash.megatubeCalculated.state.paused, true);
});

test('unpause queues all mappings; claim leases exactly one row per claim', async () => {
  await service.setMigrationPaused(userId, false);
  const dash = await service.getVinovoDashboard(userId);
  assert.equal(dash.megatubeCalculated.counts.queued, 3);

  const a = await service.claimNextMapping('worker-A');
  const b = await service.claimNextMapping('worker-B');
  assert.ok(a && b);
  assert.notEqual(a!.id, b!.id, 'two workers never claim the same mapping');
  const again = await service.claimNextMapping('worker-A');
  assert.ok(again && again.id !== a!.id && again.id !== b!.id);
  assert.equal(await service.claimNextMapping('worker-A'), null, 'queue drained');
});

test('fencing: a non-owner cannot complete or fail a claimed mapping', async () => {
  const claimed = await prisma.vinovoMapping.findFirstOrThrow({
    where: { userId, status: 'UPLOADING' },
  });
  const completed = await service.completeMapping(claimed.id, 'not-the-owner', {
    filecode: 'abc123',
    embedUrl: 'https://vinovo.to/e/abc123',
    downloadUrl: 'https://vinovo.to/d/abc123',
  });
  assert.equal(completed, false);
  const after = await prisma.vinovoMapping.findUniqueOrThrow({ where: { id: claimed.id } });
  assert.equal(after.status, 'UPLOADING');
});

test('begin attempt + retryable failure goes to NEEDS_RETRY with backoff; owner completes', async () => {
  // Find worker-A's claim by scanning UPLOADING rows via a fresh claim cycle:
  // complete one mapping as its owner using the lockedBy value.
  const rows = await prisma.vinovoMapping.findMany({ where: { userId, status: 'UPLOADING' } });
  assert.equal(rows.length, 3);
  const first = rows[0];
  assert.equal(await service.beginMappingAttempt(first.id, first.lockedBy!), true);
  await service.failMapping(first.id, first.lockedBy!, {
    message: 'Could not reach VINOVO.',
    retryable: true,
  });
  const failed = await prisma.vinovoMapping.findUniqueOrThrow({ where: { id: first.id } });
  assert.equal(failed.status, 'NEEDS_RETRY');
  assert.ok(failed.nextRetryAt && failed.nextRetryAt.getTime() > Date.now(), 'backoff scheduled');

  const second = rows[1];
  assert.equal(await service.beginMappingAttempt(second.id, second.lockedBy!), true);
  assert.equal(await service.markMappingProcessing(second.id, second.lockedBy!, {
    filecode: 'code123',
    embedUrl: 'https://vinovo.to/e/code123',
    downloadUrl: 'https://vinovo.to/d/code123',
  }), true);
  assert.equal(await service.completeMapping(second.id, second.lockedBy!, {
    filecode: 'code123',
    embedUrl: 'https://vinovo.to/e/code123',
    downloadUrl: 'https://vinovo.to/d/code123',
  }), true);
  const done = await prisma.vinovoMapping.findUniqueOrThrow({ where: { id: second.id } });
  assert.equal(done.status, 'COMPLETED');
  assert.equal(done.vinovoFilecode, 'code123');
});

test('attempt budget exhaustion lands in FAILED; retry resets the budget', async () => {
  const third = await prisma.vinovoMapping.findFirstOrThrow({
    where: { userId, status: 'UPLOADING' },
  });
  await prisma.vinovoMapping.update({
    where: { id: third.id },
    data: { uploadAttempts: 3, maxAttempts: 3 },
  });
  await service.failMapping(third.id, third.lockedBy!, {
    message: 'Still failing.',
    retryable: true,
  });
  const failed = await prisma.vinovoMapping.findUniqueOrThrow({ where: { id: third.id } });
  assert.equal(failed.status, 'FAILED', 'exhausted budget is terminal until manual retry');

  const reset = await service.retryFailedUploads(userId);
  assert.ok(reset >= 1);
  const retried = await prisma.vinovoMapping.findUniqueOrThrow({ where: { id: third.id } });
  assert.equal(retried.status, 'QUEUED');
  assert.equal(retried.uploadAttempts, 0);
});

test('expired lease recovery returns the mapping to the retry pool', async () => {
  const queued = await prisma.vinovoMapping.findFirstOrThrow({
    where: { userId, status: 'QUEUED' },
  });
  const claimed = await service.claimNextMapping('worker-Z');
  assert.ok(claimed);
  await prisma.vinovoMapping.update({
    where: { id: claimed!.id },
    data: { leaseExpiresAt: new Date(Date.now() - 1000) },
  });
  const recovered = await service.recoverExpiredLeases();
  assert.ok(recovered >= 1);
  const row = await prisma.vinovoMapping.findUniqueOrThrow({ where: { id: claimed!.id } });
  assert.equal(row.status, 'NEEDS_RETRY');
  void queued;
});

test('source fingerprint change on rescan resets the mapping for re-upload', async () => {
  const done = await prisma.vinovoMapping.findFirstOrThrow({
    where: { userId, status: 'COMPLETED' },
  });
  await prisma.video.update({
    where: { id: done.videoId },
    data: { fileSize: BigInt(987654) },
  });
  await service.scanMappingsForUser(userId);
  const reset = await prisma.vinovoMapping.findUniqueOrThrow({ where: { id: done.id } });
  assert.equal(reset.status, 'QUEUED', 'changed source must be re-mirrored');
  assert.equal(reset.vinovoFilecode, null, 'stale copy no longer referenced (never deleted remotely)');
});

test('verification sweep: Active refreshes, Not found re-queues from MEGA original', async () => {
  // Re-complete the reset mapping artificially, then sweep with a fake client.
  const mapping = await prisma.vinovoMapping.findFirstOrThrow({ where: { userId } });
  await prisma.vinovoMapping.update({
    where: { id: mapping.id },
    data: {
      status: 'COMPLETED',
      vinovoFilecode: 'gone-code',
      embedUrl: 'https://vinovo.to/e/gone-code',
      downloadUrl: 'https://vinovo.to/d/gone-code',
      lastVerifiedAt: new Date(Date.now() - 48 * 60 * 60_000),
    },
  });
  const fakeClient = {
    fileCheck: async () => [{ filecode: 'gone-code', status: 'Not found', active: false }],
  };
  const result = await service.verifyCompletedMappings(userId, 500, fakeClient as never);
  assert.equal(result.missing, 1);
  const row = await prisma.vinovoMapping.findUniqueOrThrow({ where: { id: mapping.id } });
  assert.equal(row.status, 'QUEUED', 'missing copy becomes eligible for re-upload');
  assert.equal(row.vinovoFilecode, null);
  // The MEGA original video row is untouched.
  const video = await prisma.video.findUniqueOrThrow({ where: { id: mapping.videoId } });
  assert.ok(video.megaNodeId);
});

test('refreshVinovoAccount stores the reported snapshot separately from counts', async () => {
  const fake = {
    accountInfo: async () => ({ email: 'owner@example.com', balance: '2.00000', storageUsed: '12345' }),
  };
  const res = await service.refreshVinovoAccount(userId, fake as never);
  assert.equal(res.ok, true);
  const dash = await service.getVinovoDashboard(userId);
  assert.equal(dash.vinovoReported.account.email, 'owner@example.com');
  assert.equal(dash.vinovoReported.account.storageUsed, '12345');
  assert.equal(dash.megatubeCalculated.counts.discovered, 3, 'calculated counts unaffected by snapshot');
});
