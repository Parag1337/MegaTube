/**
 * Unit tests for the download system:
 *   - lib/download.ts: filename sanitization, MIME mapping,
 *     Content-Disposition, bounded-concurrency pool;
 *   - app/api/download/[videoId]/route.ts: auth, ownership, headers and a
 *     byte-exact full-file decrypt stream using a real temp SQLite DB and
 *     GENUINELY megajs-encrypted ciphertext (mirrors media-route.test.ts).
 *     No real MEGA credentials, no network.
 *
 * Spec items:
 *   - authenticated owner downloads original file / unauthenticated 401 /
 *     other user 404 (no leak) / invalid id 400 / missing video 404
 *   - Content-Disposition attachment with the ORIGINAL filename (+ ext)
 *   - correct Content-Type, Content-Length, Accept-Ranges + 206 Range slices
 *   - tracked job lifecycle: queued -> running -> completed/failed/cancelled,
 *     status/ownership API, cancellation, bounded concurrency + dedupe
 *   - truncated/short upstream ciphertext fails the stream and the job
 *   - disconnected account 410 / reauth 409 / missing node 409
 *   - HEAD answers metadata without touching MEGA
 *   - upstream 404 -> 410, 509 -> 503, session-expired -> 409
 *   - client abort cleans up (499, no hang)
 *   - two concurrent downloads both succeed (no global lock)
 *   - pool: bounded concurrency, failure isolation, order, empty input
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDatabase } from './helpers/test-db';

const db = createTestDatabase('download-unit');
process.env.DATABASE_URL = db.url;
process.env.MEGA_SESSION_ENCRYPTION_KEY = 'ab'.repeat(32);

import { encrypt } from 'megajs';
import { encryptSecret } from '@/lib/mega/envelope';
import { MegaError } from '@/lib/mega/account';
import type { TemporaryDownloadUrl } from '@/lib/mega/account';
import {
  buildContentDisposition,
  extensionForMimeType,
  mimeTypeForDownload,
  runBounded,
  sanitizeDownloadFilename,
} from '@/lib/download';
import type {
  handleDownloadRequest as HandleDownloadRequestFn,
  handleCreateDownloadJobRequest as HandleCreateDownloadJobRequestFn,
  handleDownloadJobRequest as HandleDownloadJobRequestFn,
  DownloadDeps,
} from '@/app/api/download/[videoId]/handler';

let handleDownloadRequest: typeof HandleDownloadRequestFn;
let handleCreateDownloadJobRequest: typeof HandleCreateDownloadJobRequestFn;
let handleDownloadJobRequest: typeof HandleDownloadJobRequestFn;
let resetDownloadJobsForTests: typeof import('@/lib/download-jobs')['__resetDownloadJobsForTests'];
let setDownloadConcurrencyForTests: typeof import('@/lib/download-jobs')['__setDownloadConcurrencyForTests'];
let getDownloadJobById: typeof import('@/lib/download-jobs')['getDownloadJobById'];
let getDownloadJobStats: typeof import('@/lib/download-jobs')['getDownloadJobStats'];
let listUndownloaded: typeof import('@/lib/undownloaded')['listUndownloaded'];
let getDownloadUrlCacheSize: typeof import('@/app/api/download/[videoId]/handler')['__getDownloadUrlCacheSizeForTests'];
let clearDownloadUrlCache: typeof import('@/app/api/download/[videoId]/handler')['__clearDownloadUrlCacheForTests'];
let setDownloadUrlCacheLimit: typeof import('@/app/api/download/[videoId]/handler')['__setDownloadUrlCacheLimitForTests'];
let prisma: typeof import('@/lib/db')['prisma'];
let createMegaAccount: typeof import('@/lib/megaAccounts')['createMegaAccount'];
let MEGA_ACCOUNT_STATUSES: typeof import('@/lib/megaAccounts')['MEGA_ACCOUNT_STATUSES'];

after(() => {
  db.close();
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('sanitizeDownloadFilename keeps a normal original name', () => {
  assert.equal(sanitizeDownloadFilename('Creator - My Video [2024].mp4'), 'Creator - My Video [2024].mp4');
});

test('sanitizeDownloadFilename strips path traversal', () => {
  assert.equal(sanitizeDownloadFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeDownloadFilename('C:\\Users\\x\\video.mp4'), 'video.mp4');
  assert.equal(sanitizeDownloadFilename('a/b/c.mkv'), 'c.mkv');
});

test('sanitizeDownloadFilename removes illegal chars + header injection', () => {
  // '/' and '\' split path segments first, then illegal chars are removed.
  assert.equal(sanitizeDownloadFilename('a<b>c:"d"/e\\f|g?h*i.mp4'), 'fghi.mp4');
  const crlf = sanitizeDownloadFilename('evil.mp4\r\nX-Injected: 1');
  assert.ok(!/[\r\n]/.test(crlf), 'no CR/LF may survive');
  assert.equal(sanitizeDownloadFilename('  spaced .ts  '), 'spaced .ts'.trim());
});

test('sanitizeDownloadFilename preserves the original extension', () => {
  assert.ok(sanitizeDownloadFilename('movie.ts').endsWith('.ts'));
  assert.ok(sanitizeDownloadFilename('movie.MKV').endsWith('.MKV'));
});

test('sanitizeDownloadFilename truncates long names but keeps extension', () => {
  const long = `${'a'.repeat(300)}.mp4`;
  const out = sanitizeDownloadFilename(long);
  assert.ok(out.length <= 180, `length ${out.length}`);
  assert.ok(out.endsWith('.mp4'));
});

test('sanitizeDownloadFilename falls back to title, then video.bin', () => {
  assert.equal(sanitizeDownloadFilename(null, 'My Title', '.mp4'), 'My Title.mp4');
  assert.equal(sanitizeDownloadFilename('', null), 'video.bin');
  assert.equal(sanitizeDownloadFilename('...', null), 'video.bin');
  assert.equal(sanitizeDownloadFilename(null, null), 'video.bin');
});

test('mimeTypeForDownload prefers stored MIME, then extension, then octet-stream', () => {
  assert.equal(mimeTypeForDownload('video/mp4', 'x.ts'), 'video/mp4');
  assert.equal(mimeTypeForDownload(null, 'movie.mkv'), 'video/x-matroska');
  assert.equal(mimeTypeForDownload(null, 'clip.TS'), 'video/mp2t');
  assert.equal(mimeTypeForDownload(null, 'weird.xyz'), 'application/octet-stream');
  assert.equal(mimeTypeForDownload('text/html', 'movie.mp4'), 'video/mp4');
});

test('extensionForMimeType maps known types', () => {
  assert.equal(extensionForMimeType('video/mp4'), 'mp4');
  assert.equal(extensionForMimeType('video/mp2t'), 'ts');
  assert.equal(extensionForMimeType('application/octet-stream'), '');
  assert.equal(extensionForMimeType(null), '');
});

test('buildContentDisposition uses plain form for ASCII', () => {
  assert.equal(buildContentDisposition('video.mp4'), 'attachment; filename="video.mp4"');
});

test('buildContentDisposition uses filename* for non-ASCII', () => {
  const d = buildContentDisposition('vidéo finale.ts');
  assert.equal(d, `attachment; filename="vid_o finale.ts"; filename*=UTF-8''${encodeURIComponent('vidéo finale.ts')}`);
  assert.ok(!/[\r\n\\]/.test(d), 'no injection chars');
});

test('runBounded respects the concurrency limit', async () => {
  let active = 0;
  let maxActive = 0;
  const result = await runBounded([1, 2, 3, 4, 5, 6], 3, async () => {
    active++;
    if (active > maxActive) maxActive = active;
    await new Promise((r) => setTimeout(r, 10));
    active--;
  });
  assert.equal(result.completed.length, 6);
  assert.equal(result.failed.length, 0);
  assert.ok(maxActive <= 3, `maxActive=${maxActive}`);
  assert.equal(result.maxActive, maxActive);
});

test('runBounded isolates failures and keeps going', async () => {
  const seen: number[] = [];
  const result = await runBounded([1, 2, 3, 4], 2, async (n) => {
    seen.push(n);
    if (n === 2 || n === 4) throw new Error(`boom-${n}`);
  });
  assert.deepEqual(result.completed, [1, 3]);
  assert.equal(result.failed.length, 2);
  assert.deepEqual(
    result.failed.map((f) => f.item),
    [2, 4],
  );
  assert.ok(result.failed[0].error.includes('boom-2'));
  assert.deepEqual(seen.sort(), [1, 2, 3, 4]);
});

test('runBounded handles empty input and serial limit', async () => {
  const empty = await runBounded([], 3, async () => {});
  assert.deepEqual(empty.completed, []);
  assert.deepEqual(empty.failed, []);
  let maxActive = 0;
  let active = 0;
  await runBounded([1, 2], 1, async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
  });
  assert.equal(maxActive, 1);
});

// ---------------------------------------------------------------------------
// Route handler: real DB + real megajs ciphertext, fake MEGA boundary
// ---------------------------------------------------------------------------

const PLAIN = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7) & 0xff));
const EXPECTED = Buffer.from(PLAIN);
const encKey = Buffer.concat([Buffer.alloc(16, 0x33), Buffer.alloc(8, 0x44)]);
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

const UPSTREAM = 'https://gfs.test/fakedl';

function ciphertextResponse(url: string, status = 200): Response {
  if (status !== 200) return new Response(null, { status });
  const m = url.match(/\/(\d+)-(\d+)$/);
  const from = m ? Number(m[1]) : 0;
  const to = m ? Number(m[2]) : CT.length - 1;
  return new Response(Buffer.from(CT.subarray(from, to + 1)), { status: 200 });
}

function fakeDeps(overrides: Partial<DownloadDeps> = {}): DownloadDeps {
  return {
    withMegaSession: async (_acc, _enc, fn) => fn({ fake: 'storage' } as never),
    getDownloadUrl: async (): Promise<TemporaryDownloadUrl> => ({ url: UPSTREAM, size: PLAIN.length }),
    fetchCiphertext: async (url, signal) => {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return ciphertextResponse(url);
    },
    ...overrides,
  };
}

async function readBody(res: Response): Promise<Buffer> {
  return Buffer.from(await res.arrayBuffer());
}

async function waitForCondition<T>(
  fn: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  timeoutMs = 4000,
): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for condition.');
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** A deliberately slow, cancellable upstream used to prove streaming cleanup. */
function slowCiphertextResponse(): Response {
  const ct = Buffer.from(CT);
  let cancelled = false;
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for (let offset = 0; offset < ct.length; offset += 64) {
            if (cancelled) return;
            controller.enqueue(
              new Uint8Array(ct.subarray(offset, Math.min(offset + 64, ct.length))),
            );
            await new Promise((resolve) => setTimeout(resolve, 2));
          }
          if (!cancelled) controller.close();
        } catch {
          // The consumer went away; the stream is already closed.
        }
      },
      cancel() {
        cancelled = true;
      },
    }),
    { status: 200 },
  );
}

async function makeUser(suffix: string) {
  return prisma.user.create({
    data: {
      email: `dl-${suffix}@example.com`,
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

async function makeVideo(accountId: number, slug: string, overrides: Record<string, unknown> = {}) {
  return prisma.video.create({
    data: {
      megaAccountId: accountId,
      megaNodeId: `node-${slug}`,
      megaFilename: 'Creator - Original Clip.ts',
      title: 'Original Clip',
      slug,
      creatorAssignment: 'none',
      fileSize: BigInt(PLAIN.length),
      mimeType: 'video/mp2t',
      fileKeyEncrypted: encryptSecret(FILE_KEY),
      ...overrides,
    },
  });
}

before(async () => {
  ({ prisma } = await import('@/lib/db'));
  ({ createMegaAccount, MEGA_ACCOUNT_STATUSES } = await import('@/lib/megaAccounts'));
  ({
    handleDownloadRequest,
    handleCreateDownloadJobRequest,
    handleDownloadJobRequest,
  } = await import('@/app/api/download/[videoId]/handler'));
  ({
    __resetDownloadJobsForTests: resetDownloadJobsForTests,
    __setDownloadConcurrencyForTests: setDownloadConcurrencyForTests,
    getDownloadJobById,
    getDownloadJobStats,
  } = await import('@/lib/download-jobs'));
  ({ listUndownloaded } = await import('@/lib/undownloaded'));
  ({
    __getDownloadUrlCacheSizeForTests: getDownloadUrlCacheSize,
    __clearDownloadUrlCacheForTests: clearDownloadUrlCache,
    __setDownloadUrlCacheLimitForTests: setDownloadUrlCacheLimit,
  } = await import('@/app/api/download/[videoId]/handler'));
});

test('unauthenticated request is rejected (401)', async () => {
  const res = await handleDownloadRequest(null, '1', new AbortController().signal);
  assert.equal(res.status, 401);
});

test('invalid video id is rejected (400)', async () => {
  const u = await makeUser('badid');
  for (const bad of ['0', '-3', 'abc', '1.5']) {
    const res = await handleDownloadRequest(u.id, bad, new AbortController().signal, fakeDeps());
    assert.equal(res.status, 400, bad);
  }
});

test('owner downloads the ORIGINAL file byte-exact with correct headers', async () => {
  const u = await makeUser('owner');
  const acc = await makeAccount(u.id, 'owner@example.com');
  const v = await makeVideo(acc.id, 'owner-video');

  const res = await handleDownloadRequest(u.id, String(v.id), new AbortController().signal, fakeDeps());
  assert.equal(res.status, 200);
  // Original container MIME (.ts), NOT the playback remux (video/mp4).
  assert.equal(res.headers.get('content-type'), 'video/mp2t');
  assert.equal(res.headers.get('content-disposition'), 'attachment; filename="Creator - Original Clip.ts"');
  assert.equal(res.headers.get('content-length'), String(PLAIN.length));
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  const jobId = res.headers.get('x-download-job-id');
  assert.ok(jobId?.startsWith('dl_'), 'every accepted download is trackable');
  assert.ok((await readBody(res)).equals(EXPECTED), 'GET must return exact decrypted original bytes');
  assert.equal(getDownloadJobById(jobId!)?.status, 'completed');
});

test('another website user is rejected (404, no leak)', async () => {
  const owner = await makeUser('iso-owner');
  const acc = await makeAccount(owner.id, 'iso-owner@example.com');
  const v = await makeVideo(acc.id, 'iso-video');

  const other = await makeUser('iso-other');
  const res = await handleDownloadRequest(other.id, String(v.id), new AbortController().signal, fakeDeps());
  assert.equal(res.status, 404);
  const body = (await res.json()) as { error?: string };
  assert.ok(!JSON.stringify(body).includes('iso-owner'), 'response must not leak owner info');
});

test('missing video answers 404', async () => {
  const u = await makeUser('missing');
  const res = await handleDownloadRequest(u.id, '999999', new AbortController().signal, fakeDeps());
  assert.equal(res.status, 404);
});

test('video without node/key answers 409', async () => {
  const u = await makeUser('nokey');
  const acc = await makeAccount(u.id, 'nokey@example.com');
  const v = await makeVideo(acc.id, 'nokey-video', { megaNodeId: null, fileKeyEncrypted: null });
  const res = await handleDownloadRequest(u.id, String(v.id), new AbortController().signal, fakeDeps());
  assert.equal(res.status, 409);
});

test('DISCONNECTED account answers 410 without touching MEGA', async () => {
  const u = await makeUser('disc');
  const acc = await makeAccount(u.id, 'disc@example.com');
  const v = await makeVideo(acc.id, 'disc-video');
  await prisma.megaAccount.update({
    where: { id: acc.id },
    data: { status: MEGA_ACCOUNT_STATUSES.DISCONNECTED },
  });
  let megaTouched = false;
  const res = await handleDownloadRequest(
    u.id,
    String(v.id),
    new AbortController().signal,
    fakeDeps({
      withMegaSession: async () => {
        megaTouched = true;
        throw new Error('must not be reached');
      },
    }),
  );
  assert.equal(res.status, 410);
  assert.equal(megaTouched, false);
});

test('REAUTH_REQUIRED account answers 409 without touching MEGA', async () => {
  const u = await makeUser('reauth');
  const acc = await makeAccount(u.id, 'reauth@example.com');
  const v = await makeVideo(acc.id, 'reauth-video');
  await prisma.megaAccount.update({
    where: { id: acc.id },
    data: { status: MEGA_ACCOUNT_STATUSES.REAUTH_REQUIRED },
  });
  let megaTouched = false;
  const res = await handleDownloadRequest(
    u.id,
    String(v.id),
    new AbortController().signal,
    fakeDeps({
      withMegaSession: async () => {
        megaTouched = true;
        throw new Error('must not be reached');
      },
    }),
  );
  assert.equal(res.status, 409);
  assert.equal(megaTouched, false);
});

test('HEAD answers metadata without touching MEGA', async () => {
  const u = await makeUser('head');
  const acc = await makeAccount(u.id, 'head@example.com');
  const v = await makeVideo(acc.id, 'head-video');
  let megaTouched = false;
  const res = await handleDownloadRequest(
    u.id,
    String(v.id),
    new AbortController().signal,
    fakeDeps({
      withMegaSession: async () => {
        megaTouched = true;
        throw new Error('must not be reached');
      },
      getDownloadUrl: async () => {
        megaTouched = true;
        throw new Error('must not be reached');
      },
    }),
    'HEAD',
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-disposition'), 'attachment; filename="Creator - Original Clip.ts"');
  assert.equal(res.headers.get('content-type'), 'video/mp2t');
  assert.equal(res.headers.get('content-length'), String(PLAIN.length));
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(megaTouched, false);
});

test('HEAD enforces ownership too', async () => {
  const owner = await makeUser('head-iso-owner');
  const acc = await makeAccount(owner.id, 'head-iso-owner@example.com');
  const v = await makeVideo(acc.id, 'head-iso-video');
  const other = await makeUser('head-iso-other');
  const res = await handleDownloadRequest(other.id, String(v.id), new AbortController().signal, fakeDeps(), 'HEAD');
  assert.equal(res.status, 404);
});

test('persistent upstream 404 answers 410', async () => {
  const u = await makeUser('gone');
  const acc = await makeAccount(u.id, 'gone@example.com');
  const v = await makeVideo(acc.id, 'gone-video');
  const res = await handleDownloadRequest(
    u.id,
    String(v.id),
    new AbortController().signal,
    fakeDeps({ fetchCiphertext: async (url) => ciphertextResponse(url, 404) }),
  );
  assert.equal(res.status, 410);
});

test('upstream 509 answers retryable 503', async () => {
  const u = await makeUser('quota');
  const acc = await makeAccount(u.id, 'quota@example.com');
  const v = await makeVideo(acc.id, 'quota-video');
  const res = await handleDownloadRequest(
    u.id,
    String(v.id),
    new AbortController().signal,
    fakeDeps({ fetchCiphertext: async (url) => ciphertextResponse(url, 509) }),
  );
  assert.equal(res.status, 503);
});

test('expired MEGA session answers 409', async () => {
  const u = await makeUser('expired');
  const acc = await makeAccount(u.id, 'expired@example.com');
  const v = await makeVideo(acc.id, 'expired-video');
  const res = await handleDownloadRequest(
    u.id,
    String(v.id),
    new AbortController().signal,
    fakeDeps({
      withMegaSession: async () => {
        throw new MegaError('session-expired', 'sid rejected');
      },
    }),
  );
  assert.equal(res.status, 409);
});

test('aborted client cleans up instead of hanging (499)', async () => {
  const u = await makeUser('abort');
  const acc = await makeAccount(u.id, 'abort@example.com');
  const v = await makeVideo(acc.id, 'abort-video');
  const ctrl = new AbortController();
  ctrl.abort();
  const res = await handleDownloadRequest(u.id, String(v.id), ctrl.signal, fakeDeps());
  // Either the preflight fetch throws AbortError (499) or the route fails
  // safe; it must never hang and never return a 200 with a dead stream.
  assert.ok(res.status === 499 || res.status === 502, `status=${res.status}`);
});

test('two concurrent downloads both succeed independently', async () => {
  const u = await makeUser('concurrent');
  const acc = await makeAccount(u.id, 'concurrent@example.com');
  const v = await makeVideo(acc.id, 'concurrent-video');
  const deps = fakeDeps();
  const [a, b] = await Promise.all([
    handleDownloadRequest(u.id, String(v.id), new AbortController().signal, deps),
    handleDownloadRequest(u.id, String(v.id), new AbortController().signal, deps),
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.ok((await readBody(a)).equals(EXPECTED));
  assert.ok((await readBody(b)).equals(EXPECTED));
});

test('unsafe stored filename is sanitized in the header', async () => {
  const u = await makeUser('sanitize');
  const acc = await makeAccount(u.id, 'sanitize@example.com');
  const v = await makeVideo(acc.id, 'sanitize-video', {
    megaFilename: '../../evil\r\nX: 1.mp4',
  });
  const res = await handleDownloadRequest(u.id, String(v.id), new AbortController().signal, fakeDeps());
  assert.equal(res.status, 200);
  const disp = res.headers.get('content-disposition') ?? '';
  assert.ok(!/[\r\n]/.test(disp), 'header must be injection-free');
  assert.ok(disp.startsWith('attachment; filename="'), disp);
});

// ---------------------------------------------------------------------------
// HTTP Range / resume + exact-slice integrity
// ---------------------------------------------------------------------------

test('Range requests return exact 206 slices (aligned + unaligned starts)', async () => {
  const u = await makeUser('range');
  const acc = await makeAccount(u.id, 'range@example.com');
  const v = await makeVideo(acc.id, 'range-video');

  const cases = [
    { header: 'bytes=100-299', start: 100, end: 299 },
    { header: 'bytes=123-456', start: 123, end: 456 },
    { header: 'bytes=-50', start: PLAIN.length - 50, end: PLAIN.length - 1 },
    { header: 'bytes=4000-', start: 4000, end: PLAIN.length - 1 },
    { header: 'bytes=17-17', start: 17, end: 17 },
  ];

  for (const c of cases) {
    const res = await handleDownloadRequest(
      u.id,
      String(v.id),
      new AbortController().signal,
      fakeDeps(),
      'GET',
      { range: c.header },
    );
    assert.equal(res.status, 206, c.header);
    assert.equal(res.headers.get('accept-ranges'), 'bytes', c.header);
    assert.equal(
      res.headers.get('content-range'),
      `bytes ${c.start}-${c.end}/${PLAIN.length}`,
      c.header,
    );
    assert.equal(res.headers.get('content-length'), String(c.end - c.start + 1), c.header);
    const body = await readBody(res);
    assert.ok(body.equals(EXPECTED.subarray(c.start, c.end + 1)), `${c.header} bytes must match`);
    const jobId = res.headers.get('x-download-job-id');
    assert.equal(getDownloadJobById(jobId!)?.status, 'completed', c.header);
  }
});

test('unsatisfiable Range answers 416 with Content-Range and no stream', async () => {
  const u = await makeUser('range416');
  const acc = await makeAccount(u.id, 'range416@example.com');
  const v = await makeVideo(acc.id, 'range416-video');
  for (const bad of ['bytes=999999-', 'bytes=8-4', 'bytes=0-1,4-5', 'units=0-1']) {
    const res = await handleDownloadRequest(
      u.id,
      String(v.id),
      new AbortController().signal,
      fakeDeps(),
      'GET',
      { range: bad },
    );
    assert.equal(res.status, 416, bad);
    assert.equal(res.headers.get('content-range'), `bytes */${PLAIN.length}`, bad);
    assert.ok((await res.json() as { error?: string }).error, bad);
  }
});

// ---------------------------------------------------------------------------
// Tracked job lifecycle + status/ownership API
// ---------------------------------------------------------------------------

test('POST creates a queued job; GET runs it; status API reports completion', async () => {
  resetDownloadJobsForTests();
  const u = await makeUser('job-lifecycle');
  const acc = await makeAccount(u.id, 'job-lifecycle@example.com');
  const v = await makeVideo(acc.id, 'job-lifecycle-video');

  const created = await handleCreateDownloadJobRequest(u.id, String(v.id));
  assert.equal(created.status, 201);
  const createdBody = (await created.json()) as {
    created: boolean;
    job: { id: string; status: string; videoId: number; bytesTotal: number | null };
  };
  assert.equal(createdBody.created, true);
  assert.equal(createdBody.job.status, 'queued');
  assert.equal(createdBody.job.videoId, v.id);
  assert.equal(createdBody.job.bytesTotal, PLAIN.length);
  const jobId = createdBody.job.id;

  const queuedStatus = await handleDownloadJobRequest(u.id, jobId, 'GET');
  assert.equal(queuedStatus.status, 200);
  assert.equal(((await queuedStatus.json()) as { job: { status: string } }).job.status, 'queued');

  const res = await handleDownloadRequest(
    u.id,
    String(v.id),
    new AbortController().signal,
    fakeDeps(),
    'GET',
    { jobId },
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-download-job-id'), jobId);
  assert.equal(getDownloadJobById(jobId)?.status, 'running');

  const body = await readBody(res);
  assert.ok(body.equals(EXPECTED));

  const completed = getDownloadJobById(jobId);
  assert.equal(completed?.status, 'completed');
  assert.equal(completed?.bytesSent, PLAIN.length);
  assert.equal(completed?.progress, 100);
  assert.equal(completed?.error, null);
  assert.equal(getDownloadJobStats().active, 0, 'slot released on completion');

  const finalStatus = await handleDownloadJobRequest(u.id, jobId, 'GET');
  const finalBody = (await finalStatus.json()) as { job: { status: string; progress: number } };
  assert.equal(finalBody.job.status, 'completed');
  assert.equal(finalBody.job.progress, 100);

  // Idempotent cancel of a finished job: terminal state never regresses.
  const del = await handleDownloadJobRequest(u.id, jobId, 'DELETE');
  assert.equal(del.status, 200);
  assert.equal(((await del.json()) as { job: { status: string } }).job.status, 'completed');

  // Another user cannot see or cancel this job.
  const other = await makeUser('job-lifecycle-other');
  assert.equal((await handleDownloadJobRequest(other.id, jobId, 'GET')).status, 404);
  assert.equal((await handleDownloadJobRequest(other.id, jobId, 'DELETE')).status, 404);
  assert.equal((await handleDownloadJobRequest(null, jobId, 'GET')).status, 401);
});

test('POST dedupes an active tracked job and allows a new one after cancel', async () => {
  resetDownloadJobsForTests();
  const u = await makeUser('job-dedupe');
  const acc = await makeAccount(u.id, 'job-dedupe@example.com');
  const v = await makeVideo(acc.id, 'job-dedupe-video');

  const first = await handleCreateDownloadJobRequest(u.id, String(v.id));
  const firstBody = (await first.json()) as { created: boolean; job: { id: string } };
  const second = await handleCreateDownloadJobRequest(u.id, String(v.id));
  const secondBody = (await second.json()) as { created: boolean; job: { id: string } };
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(firstBody.created, true);
  assert.equal(secondBody.created, false);
  assert.equal(secondBody.job.id, firstBody.job.id);

  await handleDownloadJobRequest(u.id, firstBody.job.id, 'DELETE');
  const third = await handleCreateDownloadJobRequest(u.id, String(v.id));
  const thirdBody = (await third.json()) as { created: boolean; job: { id: string } };
  assert.equal(third.status, 201);
  assert.equal(thirdBody.created, true);
  assert.notEqual(thirdBody.job.id, firstBody.job.id);
  await handleDownloadJobRequest(u.id, thirdBody.job.id, 'DELETE');
});

// ---------------------------------------------------------------------------
// Failure isolation, cancellation, truncation, bounded concurrency
// ---------------------------------------------------------------------------

function controlledResponse(): {
  stream: ReadableStream<Uint8Array>;
  push: (chunk: Buffer) => void;
  close: () => void;
} {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    stream,
    push: (chunk) => controller.enqueue(new Uint8Array(chunk)),
    close: () => controller.close(),
  };
}

test('DELETE cancels a running job, aborts the stream and releases the slot', async () => {
  resetDownloadJobsForTests();
  const u = await makeUser('job-cancel');
  const acc = await makeAccount(u.id, 'job-cancel@example.com');
  const v = await makeVideo(acc.id, 'job-cancel-video');

  const created = await handleCreateDownloadJobRequest(u.id, String(v.id));
  const { job } = (await created.json()) as { job: { id: string } };

  const controlled = controlledResponse();
  const res = await handleDownloadRequest(
    u.id,
    String(v.id),
    new AbortController().signal,
    fakeDeps({ fetchCiphertext: async () => new Response(controlled.stream) }),
    'GET',
    { jobId: job.id },
  );
  assert.equal(res.status, 200);
  assert.equal(getDownloadJobById(job.id)?.status, 'running');

  const reading = res.arrayBuffer();
  const del = await handleDownloadJobRequest(u.id, job.id, 'DELETE');
  const delBody = (await del.json()) as { job: { status: string } };
  assert.equal(delBody.job.status, 'cancelled');
  await assert.rejects(reading);
  assert.equal(getDownloadJobById(job.id)?.status, 'cancelled');
  assert.equal(getDownloadJobStats().active, 0, 'cancelled stream released its slot');
});

test('truncated upstream ciphertext rejects the stream and fails the job', async () => {
  resetDownloadJobsForTests();
  const u = await makeUser('job-truncated');
  const acc = await makeAccount(u.id, 'job-truncated@example.com');
  const v = await makeVideo(acc.id, 'job-truncated-video');

  const short = CT.subarray(0, CT.length - 21);
  const res = await handleDownloadRequest(
    u.id,
    String(v.id),
    new AbortController().signal,
    fakeDeps({ fetchCiphertext: async () => new Response(Buffer.from(short)) }),
  );
  assert.equal(res.status, 200);
  const jobId = res.headers.get('x-download-job-id')!;
  await assert.rejects(readBody(res));
  const job = getDownloadJobById(jobId);
  assert.equal(job?.status, 'failed');
  assert.match(job?.error ?? '', /incomplete|integrity/i);
  assert.equal(getDownloadJobStats().active, 0, 'failed stream released its slot');
});

test('bounded concurrency: 10 concurrent downloads never exceed 2 active', async () => {
  resetDownloadJobsForTests();
  setDownloadConcurrencyForTests(2);
  try {
    const u = await makeUser('bounded');
    const acc = await makeAccount(u.id, 'bounded@example.com');
    const videos = [];
    for (let i = 0; i < 10; i++) {
      videos.push(await makeVideo(acc.id, `bounded-video-${i}`));
    }

    // Slow the ciphertext bodies enough that the first two transfers truly
    // overlap (DB/fake resolution jitter otherwise makes a 4 KiB download
    // finish before the next request is admitted).
    const slowDeps = fakeDeps({
      fetchCiphertext: async (url) => {
        const m = url.match(/\/(\d+)-(\d+)$/);
        const from = m ? Number(m[1]) : 0;
        const to = m ? Number(m[2]) : CT.length - 1;
        const slice = Buffer.from(CT.subarray(from, to + 1));
        let offset = 0;
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            while (offset < slice.length) {
              const next = Math.min(offset + 64, slice.length);
              controller.enqueue(new Uint8Array(slice.subarray(offset, next)));
              offset = next;
              await new Promise((r) => setTimeout(r, 2));
            }
            controller.close();
          },
        });
        return new Response(stream);
      },
    });

    const results = await Promise.all(
      videos.map(async (v) => {
        const res = await handleDownloadRequest(
          u.id,
          String(v.id),
          new AbortController().signal,
          slowDeps,
        );
        const body = await readBody(res);
        return { status: res.status, body };
      }),
    );

    for (const result of results) {
      assert.equal(result.status, 200);
      assert.ok(result.body.equals(EXPECTED));
    }
    const stats = getDownloadJobStats();
    assert.equal(stats.maxActiveObserved, 2, 'cap enforced under a 10-download burst');
    assert.equal(stats.active, 0);
    assert.equal(stats.queued, 0);
  } finally {
    setDownloadConcurrencyForTests(null);
    resetDownloadJobsForTests();
  }
});

test('a queued job whose browser never starts it settles as failed', { timeout: 10000 }, async () => {
  resetDownloadJobsForTests();
  process.env.DOWNLOAD_START_DEADLINE_MS = '1000';
  try {
    const u = await makeUser('job-start-timeout');
    const acc = await makeAccount(u.id, 'job-start-timeout@example.com');
    const v = await makeVideo(acc.id, 'job-start-timeout-video');
    const created = await handleCreateDownloadJobRequest(u.id, String(v.id));
    const { job } = (await created.json()) as { job: { id: string } };
    assert.equal(getDownloadJobById(job.id)?.status, 'queued');
    await new Promise((r) => setTimeout(r, 1200));
    const settled = getDownloadJobById(job.id);
    assert.equal(settled?.status, 'failed');
    assert.match(settled?.error ?? '', /never started/i);
    assert.equal(getDownloadJobStats().active, 0);
  } finally {
    delete process.env.DOWNLOAD_START_DEADLINE_MS;
    resetDownloadJobsForTests();
  }
});

test('large file (2 MiB) streams byte-exact, reports completion and resumes mid-file', { timeout: 30000 }, async () => {
  resetDownloadJobsForTests();
  const { randomBytes } = await import('node:crypto');

  // Build a fresh 2 MiB MEGA fixture (the shared 4 KiB fixture is too small
  // to exercise multi-chunk backpressure). megajs mutates its input, so keep
  // a pristine copy for assertions.
  const plain = randomBytes(2 * 1024 * 1024);
  const expected = Buffer.from(plain);
  const encKey = Buffer.concat([Buffer.alloc(16, 0x77), Buffer.alloc(8, 0x88)]);
  const encStream = encrypt(encKey);
  const chunks: Buffer[] = [];
  let key = Buffer.alloc(32);
  await new Promise<void>((resolve, reject) => {
    encStream.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
    encStream.on('error', reject);
    encStream.on('end', () => {
      key = Buffer.from(encStream.key);
      resolve();
    });
    encStream.end(plain);
  });
  const bigCt = Buffer.concat(chunks);
  assert.equal(bigCt.length, expected.length);

  const u = await makeUser('large');
  const acc = await makeAccount(u.id, 'large@example.com');
  const v = await prisma.video.create({
    data: {
      megaAccountId: acc.id,
      megaNodeId: 'node-large-video',
      megaFilename: 'Large Original.mp4',
      title: 'Large Original',
      slug: 'large-video',
      creatorAssignment: 'none',
      fileSize: BigInt(expected.length),
      mimeType: 'video/mp4',
      fileKeyEncrypted: encryptSecret(key),
    },
  });

  const bigDeps = fakeDeps({
    getDownloadUrl: async (): Promise<TemporaryDownloadUrl> => ({
      url: UPSTREAM,
      size: expected.length,
    }),
    fetchCiphertext: async (url) => {
      const m = url.match(/\/(\d+)-(\d+)$/);
      const from = m ? Number(m[1]) : 0;
      const to = m ? Number(m[2]) : bigCt.length - 1;
      // Chunked body: proves the route streams rather than buffering and
      // keeps backpressure working across many chunks.
      const slice = Buffer.from(bigCt.subarray(from, to + 1));
      let offset = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= slice.length) {
            controller.close();
            return;
          }
          const next = Math.min(offset + 64 * 1024, slice.length);
          controller.enqueue(new Uint8Array(slice.subarray(offset, next)));
          offset = next;
        },
      });
      return new Response(stream);
    },
  });

  const full = await handleDownloadRequest(
    u.id,
    String(v.id),
    new AbortController().signal,
    bigDeps,
  );
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-length'), String(expected.length));
  const fullJobId = full.headers.get('x-download-job-id')!;
  const fullBody = await readBody(full);
  assert.equal(fullBody.length, expected.length);
  assert.ok(fullBody.equals(expected), 'large download must be byte-exact');
  const fullJob = getDownloadJobById(fullJobId);
  assert.equal(fullJob?.status, 'completed');
  assert.equal(fullJob?.bytesSent, expected.length);
  assert.equal(fullJob?.progress, 100);

  // Resume a mid-file window: arbitrary start is CTR-aligned internally,
  // and the alignment prefix must not leak into the response.
  const start = 1_000_003;
  const end = 1_999_999;
  const part = await handleDownloadRequest(
    u.id,
    String(v.id),
    new AbortController().signal,
    bigDeps,
    'GET',
    { range: `bytes=${start}-${end}` },
  );
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-length'), String(end - start + 1));
  const partBody = await readBody(part);
  assert.ok(partBody.equals(expected.subarray(start, end + 1)), 'resumed slice must be exact');
  assert.equal(getDownloadJobStats().active, 0);
  resetDownloadJobsForTests();
});

test('a transient ciphertext fetch failure retries once with a fresh URL', { timeout: 15000 }, async () => {
  const u = await makeUser('transient-fetch');
  const acc = await makeAccount(u.id, 'transient-fetch@example.com');
  const v = await makeVideo(acc.id, 'transient-fetch-video');
  let calls = 0;
  const deps = fakeDeps({
    fetchCiphertext: async (url) => {
      calls++;
      if (calls === 1) throw new TypeError('fetch failed');
      return ciphertextResponse(url);
    },
  });
  const res = await handleDownloadRequest(
    u.id,
    String(v.id),
    new AbortController().signal,
    deps,
  );
  assert.equal(res.status, 200);
  assert.equal(calls, 2, 'exactly one bounded retry');
  assert.ok((await readBody(res)).equals(EXPECTED));
  assert.equal(getDownloadJobById(res.headers.get('x-download-job-id')!)?.status, 'completed');
});

// ---------------------------------------------------------------------------
// Phase 1 stability: streaming, cancellation, bounded caches, Undownloaded
// ---------------------------------------------------------------------------

test('bytes reach the client before the upstream finishes (no whole-file buffering)', { timeout: 15000 }, async () => {
  resetDownloadJobsForTests();
  clearDownloadUrlCache();
  const u = await makeUser('no-buffer');
  const acc = await makeAccount(u.id, 'no-buffer@example.com');
  const v = await makeVideo(acc.id, 'no-buffer-video');

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ct = Buffer.from(CT);
  const deps = fakeDeps({
    fetchCiphertext: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            // First aligned block immediately; the rest only after the test
            // has observed a plaintext byte at the client. If the route
            // buffered the whole file, the first read below would hang.
            controller.enqueue(new Uint8Array(ct.subarray(0, 64)));
            await gate;
            controller.enqueue(new Uint8Array(ct.subarray(64)));
            controller.close();
          },
        }),
        { status: 200 },
      ),
  });

  const res = await handleDownloadRequest(
    u.id,
    String(v.id),
    new AbortController().signal,
    deps,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), String(EXPECTED.length));

  const reader = res.body!.getReader();
  let first: ReadableStreamReadResult<Uint8Array> | null = null;
  try {
    first = await withTimeout(
      reader.read(),
      2000,
      'first byte was blocked behind the complete upstream file (buffering regression)',
    );
    assert.equal(first.done, false);
    assert.ok((first.value?.length ?? 0) > 0, 'first chunk must contain plaintext');
    assert.equal(getDownloadJobStats().active, 1, 'transfer is active mid-stream');
  } finally {
    release();
  }

  const chunks: Buffer[] = [];
  if (first?.value) chunks.push(Buffer.from(first.value));
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(Buffer.from(next.value));
  }
  assert.ok(Buffer.concat(chunks).equals(EXPECTED), 'streamed body must be byte-exact');
  await waitForCondition(
    () => getDownloadJobById(res.headers.get('x-download-job-id')!),
    (job) => job?.status === 'completed',
  );
  resetDownloadJobsForTests();
});

test('client cancel mid-stream frees the slot and does not create an Undownloaded row', { timeout: 15000 }, async () => {
  resetDownloadJobsForTests();
  clearDownloadUrlCache();
  const u = await makeUser('cancel-stream');
  const acc = await makeAccount(u.id, 'cancel-stream@example.com');
  const v = await makeVideo(acc.id, 'cancel-stream-video');

  const created = await handleCreateDownloadJobRequest(u.id, String(v.id));
  assert.equal(created.status, 201);
  const { job } = (await created.json()) as { job: { id: string } };

  const deps = fakeDeps({
    fetchCiphertext: async () => slowCiphertextResponse(),
  });
  const res = await handleDownloadRequest(
    u.id,
    String(v.id),
    new AbortController().signal,
    deps,
    'GET',
    { jobId: job.id },
  );
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  await reader.cancel();

  await waitForCondition(
    () => getDownloadJobById(job.id),
    (snapshot) => snapshot?.status === 'cancelled',
  );
  assert.equal(getDownloadJobById(job.id)?.status, 'cancelled');
  await waitForCondition(
    () => getDownloadJobStats().active,
    (active) => active === 0,
  );
  // A browser disconnect is a cancel, not a failure: nothing is queued in
  // the persistent Undownloaded list and no slot stays occupied.
  assert.equal((await listUndownloaded(u.id)).total, 0);
  resetDownloadJobsForTests();
});

test('individual failures enter Undownloaded, repeated failures update attempts, success clears', { timeout: 20000 }, async () => {
  resetDownloadJobsForTests();
  clearDownloadUrlCache();
  const u = await makeUser('undownloaded-single');
  const acc = await makeAccount(u.id, 'undownloaded-single@example.com');
  const v = await makeVideo(acc.id, 'undownloaded-single-video');

  const failing = fakeDeps({
    getDownloadUrl: async (): Promise<TemporaryDownloadUrl> => ({
      url: `${UPSTREAM}/missing`,
      size: PLAIN.length,
    }),
    fetchCiphertext: async () => new Response(null, { status: 404 }),
  });

  for (const expectedAttempts of [1, 2]) {
    const res = await handleDownloadRequest(
      u.id,
      String(v.id),
      new AbortController().signal,
      failing,
    );
    assert.equal(res.status, 410);
    await res.text();
    const list = await waitForCondition(
      () => listUndownloaded(u.id),
      (current) => current.total === 1 && current.items[0]?.attempts === expectedAttempts,
    );
    assert.equal(list.items[0].videoId, v.id);
    assert.ok(list.items[0].failureReason.length > 0);
    // A genuinely new job is a new attempt even though the row is reused.
    clearDownloadUrlCache();
  }

  // Successful transfer (e.g. after the file is restored) clears the row.
  const success = await handleDownloadRequest(
    u.id,
    String(v.id),
    new AbortController().signal,
    fakeDeps(),
  );
  assert.equal(success.status, 200);
  assert.ok((await readBody(success)).equals(EXPECTED));
  await waitForCondition(
    () => listUndownloaded(u.id),
    (current) => current.total === 0,
  );
  resetDownloadJobsForTests();
});

test('the temporary download URL cache stays bounded under many videos', { timeout: 15000 }, async () => {
  resetDownloadJobsForTests();
  clearDownloadUrlCache();
  setDownloadUrlCacheLimit(2);
  try {
    const u = await makeUser('url-cache-bound');
    const acc = await makeAccount(u.id, 'url-cache-bound@example.com');
    const videos = [];
    for (let index = 0; index < 3; index++) {
      videos.push(await makeVideo(acc.id, `url-cache-bound-${index}`));
    }

    for (const video of videos) {
      const res = await handleDownloadRequest(
        u.id,
        String(video.id),
        new AbortController().signal,
        fakeDeps(),
      );
      assert.equal(res.status, 200);
      assert.ok((await readBody(res)).equals(EXPECTED));
      assert.ok(
        getDownloadUrlCacheSize() <= 2,
        `cache size ${getDownloadUrlCacheSize()} exceeded the bound`,
      );
    }
    assert.equal(getDownloadUrlCacheSize(), 2);
  } finally {
    setDownloadUrlCacheLimit(null);
    clearDownloadUrlCache();
    resetDownloadJobsForTests();
  }
});

test('a duplicate GET for the same queued job is rejected instead of hanging', { timeout: 15000 }, async () => {
  resetDownloadJobsForTests();
  clearDownloadUrlCache();
  setDownloadConcurrencyForTests(1);
  try {
    const u = await makeUser('duplicate-get');
    const acc = await makeAccount(u.id, 'duplicate-get@example.com');
    const runningVideo = await makeVideo(acc.id, 'duplicate-get-running');
    const queuedVideo = await makeVideo(acc.id, 'duplicate-get-queued');

    const runningJob = (await (
      await handleCreateDownloadJobRequest(u.id, String(runningVideo.id))
    ).json()) as { job: { id: string } };

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowDeps = fakeDeps({
      fetchCiphertext: async (_url, signal) =>
        new Promise<Response>((resolve, reject) => {
          const onAbort = () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          signal?.addEventListener('abort', onAbort, { once: true });
          gate.then(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve(ciphertextResponse(UPSTREAM));
          });
        }),
    });
    const runningStream = handleDownloadRequest(
      u.id,
      String(runningVideo.id),
      new AbortController().signal,
      slowDeps,
      'GET',
      { jobId: runningJob.job.id },
    );
    await waitForCondition(
      () => getDownloadJobById(runningJob.job.id),
      (job) => job?.status === 'running',
    );

    const queuedJob = (await (
      await handleCreateDownloadJobRequest(u.id, String(queuedVideo.id))
    ).json()) as { job: { id: string } };
    const firstQueuedStream = handleDownloadRequest(
      u.id,
      String(queuedVideo.id),
      new AbortController().signal,
      fakeDeps(),
      'GET',
      { jobId: queuedJob.job.id },
    );
    await waitForCondition(
      () => getDownloadJobStats().queued,
      (queued) => queued === 1,
    );

    const duplicate = await handleDownloadRequest(
      u.id,
      String(queuedVideo.id),
      new AbortController().signal,
      fakeDeps(),
      'GET',
      { jobId: queuedJob.job.id },
    );
    assert.equal(duplicate.status, 409);
    await duplicate.text();

    // Cancel the queued job: the original GET must settle, not hang forever.
    await handleDownloadJobRequest(u.id, queuedJob.job.id, 'DELETE');
    const queuedResponse = await withTimeout(
      firstQueuedStream,
      3000,
      'the original queued GET hung after a duplicate attached',
    );
    assert.equal(queuedResponse.status, 409);
    await queuedResponse.text();

    await handleDownloadJobRequest(u.id, runningJob.job.id, 'DELETE');
    release();
    const runningResponse = await runningStream;
    assert.equal(runningResponse.status, 499);
  } finally {
    setDownloadConcurrencyForTests(2);
    resetDownloadJobsForTests();
  }
});
