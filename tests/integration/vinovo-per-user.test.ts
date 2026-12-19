/**
 * Per-user VINOVO integration (mocked client seam, isolated test DB):
 *  - two users connect different keys independently;
 *  - import creates VINOVO-only videos owned by the connecting user;
 *  - a filecode already mapped to another user is never reassigned;
 *  - dashboard never exposes the raw key (masked hint only);
 *  - cross-user rename/download/details are rejected;
 *  - disconnect hides only that user's VINOVO-only imports.
 * No live VINOVO calls.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDatabase } from '../unit/helpers/test-db';

const db = createTestDatabase('vinovo-per-user');
process.env.DATABASE_URL = db.url;
delete process.env.VINOVO_API_KEY;
process.env.VINOVO_ENCRYPTION_KEY = 'a'.repeat(64);

let prisma: typeof import('@/lib/db')['prisma'];
let service: typeof import('@/lib/vinovo/service');
let credentials: typeof import('@/lib/vinovo/credentials');

after(() => db.close());

const HASH =
  'pbkdf2:sha256:100000:00000000000000000000000000000000:000000000000000000000000000000000000000000000000000000000000000000';

let userA = '';
let userB = '';
let videoA1 = 0;

function mockClient(files: Array<{ filecode: string; title: string }>, email: string) {
  return {
    accountInfo: async () => ({ email, balance: '0', storageUsed: '0' }),
    fileList: async () => ({
      files: files.map((f) => ({
        filecode: f.filecode,
        status: 200,
        canplay: true,
        title: f.title,
        size: '1048576',
        length: '01:30',
        views: null,
        uploaded: null,
        singleImg: 'https://cdn.vincdn.net/thumb.jpg',
        splashImg: null,
      })),
      totalPages: 1,
      resultsTotal: files.length,
    }),
  };
}

before(async () => {
  ({ prisma } = await import('@/lib/db'));
  service = await import('@/lib/vinovo/service');
  credentials = await import('@/lib/vinovo/credentials');
  userA = (await prisma.user.create({ data: { email: 'a@per-user.test', passwordHash: HASH } })).id;
  userB = (await prisma.user.create({ data: { email: 'b@per-user.test', passwordHash: HASH } })).id;
});

test('user A connects own key and imports VINOVO-only videos', async () => {
  const result = await service.connectVinovoAccount(
    userA,
    'keyAAAA1111',
    mockClient([{ filecode: 'codeA1', title: 'A One' }, { filecode: 'codeA2', title: 'A Two' }], 'a@vinovo.test'),
  );
  assert.equal(result.ok, true);
  assert.equal(result.apiKeyHint, '••••1111');
  assert.equal(result.import.imported, 2);

  const videos = await prisma.video.findMany({ where: { ownerUserId: userA } });
  assert.equal(videos.length, 2);
  videoA1 = videos[0].id;
  const mapping = await prisma.vinovoMapping.findUniqueOrThrow({ where: { videoId: videoA1 } });
  assert.equal(mapping.status, 'COMPLETED');
  assert.equal(mapping.megaAccountId, null);
  assert.equal(mapping.embedUrl, 'https://vinovo.to/e/codeA1');
  assert.ok(videos[0].fileSize === 1048576n);
  assert.equal(videos[0].duration, 90);
});

test('dashboard exposes masked hint only, never the raw key', async () => {
  const dash = await service.getVinovoDashboard(userA);
  assert.equal(dash.connected, true);
  assert.equal(dash.configured, true);
  assert.equal(dash.apiKeyHint, '••••1111');
  assert.ok(!JSON.stringify(dash).includes('keyAAAA1111'), 'raw key must never appear in API payloads');
});

test('user B connects independently; foreign filecode is skipped, not stolen', async () => {
  const result = await service.connectVinovoAccount(
    userB,
    'keyBBBB2222',
    mockClient([{ filecode: 'codeA1', title: 'Stolen?' }, { filecode: 'codeB1', title: 'B One' }], 'b@vinovo.test'),
  );
  assert.equal(result.import.skippedForeign, 1);
  assert.equal(result.import.imported, 1);
  const mappingA = await prisma.vinovoMapping.findUniqueOrThrow({ where: { vinovoFilecode: 'codeA1' } });
  assert.equal(mappingA.userId, userA, 'ownership unchanged');
  assert.equal(await prisma.video.count({ where: { ownerUserId: userB } }), 1);
});

test('stored keys decrypt per user and do not cross-contaminate', async () => {
  const stateA = await prisma.vinovoSyncState.findUniqueOrThrow({ where: { userId: userA } });
  const stateB = await prisma.vinovoSyncState.findUniqueOrThrow({ where: { userId: userB } });
  assert.ok(stateA.encryptedApiKey && !stateA.encryptedApiKey.includes('keyAAAA1111'));
  assert.equal(credentials.decryptVinovoApiKey(stateA.encryptedApiKey!), 'keyAAAA1111');
  assert.equal(credentials.decryptVinovoApiKey(stateB.encryptedApiKey!), 'keyBBBB2222');
});

test('cross-user rename/download/details are rejected (404)', async () => {
  await assert.rejects(
    service.renameVinovoDisplayTitle(videoA1, userB, 'Hijacked'),
    (e: unknown) => (e as { status?: number }).status === 404,
  );
  await assert.rejects(
    service.getVinovoDownloadForUser(videoA1, userB),
    (e: unknown) => (e as { status?: number }).status === 404,
  );
  await assert.rejects(
    service.getVinovoFileDetails(videoA1, userB),
    (e: unknown) => (e as { status?: number }).status === 404,
  );
});

test('bad key shape is rejected before saving anything', async () => {
  await assert.rejects(service.connectVinovoAccount(userA, '   '));
  await assert.rejects(service.connectVinovoAccount(userA, 'has spaces in it'));
  const state = await prisma.vinovoSyncState.findUniqueOrThrow({ where: { userId: userA } });
  assert.equal(state.apiKeyHint, '••••1111', 'previous good key untouched');
});

test('import parses creator + clean title from provider filenames', async () => {
  const userC = (
    await prisma.user.create({
      data: { email: 'c@per-user.test', passwordHash: HASH },
    })
  ).id;
  // Pre-seeded established creator metadata (as a prior MEGA sync creates).
  await prisma.creator.create({
    data: { userId: userC, name: 'Domina Elara', slug: 'domina-elara' },
  });
  const result = await service.connectVinovoAccount(
    userC,
    'keyCCCC3333',
    mockClient(
      [
        { filecode: 'codeC1', title: 'Domina_Elara_Good_Boy_Training_Challenge' },
        { filecode: 'codeC2', title: 'Watch_Goddess_Evelyn_-_Head_To_Toe_Worship' },
        { filecode: 'codeC3', title: 'Some Random Clip Name' },
      ],
      'c@vinovo.test',
    ),
  );
  assert.equal(result.import.imported, 3);

  const v1 = await prisma.video.findFirstOrThrow({
    where: { ownerUserId: userC, slug: 'vinovo-codeC1' },
    include: { creator: true },
  });
  assert.equal(v1.title, 'Good Boy Training Challenge');
  assert.equal(v1.megaFilename, 'Domina_Elara_Good_Boy_Training_Challenge', 'raw provider name preserved');
  assert.equal(v1.creator?.name, 'Domina Elara');
  assert.ok(!v1.title.includes('_') && !v1.creator!.name.includes('_'));

  const v2 = await prisma.video.findFirstOrThrow({
    where: { ownerUserId: userC, slug: 'vinovo-codeC2' },
    include: { creator: true },
  });
  assert.equal(v2.creator?.name, 'Goddess Evelyn', 'Watch convention parsed');
  assert.equal(v2.title, 'Head To Toe Worship');

  const v3 = await prisma.video.findFirstOrThrow({
    where: { ownerUserId: userC, slug: 'vinovo-codeC3' },
  });
  assert.equal(v3.title, 'Some Random Clip Name', 'no arbitrary split without a known creator');
});

test('disconnect A hides only A imports; B stays connected', async () => {
  await service.disconnectVinovoAccount(userA);
  const dashA = await service.getVinovoDashboard(userA);
  assert.equal(dashA.connected, false);
  const dashB = await service.getVinovoDashboard(userB);
  assert.equal(dashB.connected, true);
  assert.equal(
    await prisma.vinovoMapping.count({ where: { userId: userA, status: 'HIDDEN' } }),
    2,
  );
  assert.equal(
    await prisma.vinovoMapping.count({ where: { userId: userB, status: 'COMPLETED' } }),
    1,
  );
  await assert.rejects(credentials.createVinovoClientForUser(userA), /Connect your VINOVO account/);
  await credentials.createVinovoClientForUser(userB); // still resolves
});
