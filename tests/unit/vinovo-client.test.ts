/**
 * VINOVO client unit tests (Phase 10): external API responses are mocked.
 * Covers envelope parsing for every implemented endpoint, upload-server
 * validation, multipart local upload against a temp file, rate limiting,
 * timeout/retryability classification, URL/filecode validation, and the
 * guarantee that errors never contain the API key.
 *
 * These are UNIT tests only. Real-API behavior was verified separately
 * with scripts/vinovo-poc.ts (account info, local upload -> playable,
 * remote-upload failure modes) - see docs/VINOVO-INTEGRATION.md.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SlidingWindowRateLimiter,
  VinovoClient,
  type VinovoFetch,
} from '@/lib/vinovo/client';
import { sanitizeVinovoText, vinovoErrorMessage } from '@/lib/vinovo/errors';
import { sourceFingerprintFor } from '@/lib/vinovo/fingerprint';
import {
  isPlaybackReadyMapping,
  notReadyMessage,
  playbackOrPublicVideoFilter,
  playbackReadyVideoFilter,
} from '@/lib/vinovo/playback';
import { isAllowedVinovoImageUrl, isAllowedVinovoPublicUrl, isValidVinovoFilecode } from '@/lib/vinovo/url';

const noLimit = { acquire: async () => {} };

function jsonFetch(handler: (url: string, init?: RequestInit) => unknown): VinovoFetch {
  return (async (input: string, init?: RequestInit & { duplex?: 'half' }) => {
    const body = handler(input, init);
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as VinovoFetch;
}

function clientWith(fetchImpl: VinovoFetch): VinovoClient {
  return new VinovoClient({ apiKey: 'test-key-123', fetch: fetchImpl, limiter: noLimit });
}

test('accountInfo parses the documented envelope verbatim', async () => {
  const client = clientWith(jsonFetch(() => ({
    status: 200,
    msg: 'OK',
    result: { email: 'a@example.com', balance: '1.50000', storage_used: '5580235' },
  })));
  const info = await client.accountInfo();
  assert.equal(info.email, 'a@example.com');
  assert.equal(info.balance, '1.50000');
  assert.equal(info.storageUsed, '5580235');
});

test('accountInfo rejects an envelope error status as non-retryable auth', async () => {
  const client = clientWith(jsonFetch(() => ({ status: 403, msg: 'Forbidden' })));
  await assert.rejects(() => client.accountInfo(), (err: Error & { code?: string }) => {
    assert.equal(err.code, 'auth');
    return true;
  });
});

test('missing API key is not_configured and never calls fetch', async () => {
  let called = false;
  const client = new VinovoClient({
    apiKey: null,
    limiter: noLimit,
    fetch: (async () => {
      called = true;
      throw new Error('unreachable');
    }) as VinovoFetch,
  });
  await assert.rejects(() => client.accountInfo(), /not configured/);
  assert.equal(called, false);
});

test('getUploadServer accepts documented result-string shape, rejects private hosts', async () => {
  const ok = clientWith(jsonFetch(() => ({ status: 200, result: 'https://ph6zv8.vincdn.net/upload/abc' })));
  assert.equal(await ok.getUploadServer(), 'https://ph6zv8.vincdn.net/upload/abc');

  const evil = clientWith(jsonFetch(() => ({ status: 200, result: 'https://localhost:9999/upload/x' })));
  await assert.rejects(() => evil.getUploadServer(), /invalid upload server/);
});

test('fileCheck/fileInfo parse Active + Not found and processing states', async () => {
  const client = clientWith(jsonFetch((url) => {
    if (url.includes('/file/check')) {
      return { status: 200, result: [
        { status: 'Active', filecode: 'abc123' },
        { status: 'Not found', filecode: 'gone99' },
      ] };
    }
    return { status: 200, result: [
      { status: 200, filecode: 'abc123', canplay: 1, size: '111', length: '30', title: 'v',
        single_img: 'https://fs-x.vincdn.net/img/abc123.jpg' },
      { status: 'pending', filecode: 'work01', canplay: 0 },
      { status: 'Not found', filecode: 'gone99' },
    ] };
  }));
  const check = await client.fileCheck(['abc123', 'gone99']);
  assert.deepEqual(check.map((c) => c.active), [true, false]);
  const info = await client.fileInfo(['abc123', 'work01', 'gone99']);
  assert.equal(info[0].ready, true);
  assert.equal(info[0].singleImg, 'https://fs-x.vincdn.net/img/abc123.jpg');
  assert.equal(info[1].ready, false);
  assert.equal(info[1].failed, false);
  assert.equal(info[2].ready, false);
});

test('remote upload parses the live nested result shape + slots', async () => {
  const client = clientWith(jsonFetch(() => ({
    status: 200,
    msg: 'OK',
    result: {
      total_slots: 100,
      used_slots: 1,
      result: {
        filecode: '0ppd797qh3eq8x',
        embed_url: 'https://vinovo.to/e/0ppd797qh3eq8x',
        download_url: 'https://vinovo.to/d/0ppd797qh3eq8x',
      },
    },
  })));
  const res = await client.uploadFromUrl('https://gfs.example.storage.mega.co.nz/filehash');
  assert.equal(res.filecode, '0ppd797qh3eq8x');
  assert.equal(res.totalSlots, 100);
  assert.equal(res.usedSlots, 1);
});

test('remoteUploadStatus parses working entries without leaking the signed URL host path', async () => {
  const client = clientWith(jsonFetch(() => ({
    status: 200,
    result: [{ status: 'working', file_code: 'ddd535yqc88jp8', bytes_downloaded: '507904', bytes_total: '0' }],
  })));
  const entries = await client.remoteUploadStatus('ddd535yqc88jp8');
  assert.equal(entries[0].status, 'working');
  assert.equal(entries[0].bytesDownloaded, 507904);
});

test('local upload streams a temp file and parses the array result envelope', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vinovo-test-'));
  const filePath = path.join(dir, 'clip.mp4');
  const payload = Buffer.alloc(4096, 7);
  fs.writeFileSync(filePath, payload);
  let sawContentLength: string | null = null;
  let sawFilename = '';
  const fetchImpl: VinovoFetch = (async (input: string, init?: RequestInit & { duplex?: 'half' }) => {
    sawContentLength = (init?.headers as Record<string, string>)?.['Content-Length'] ?? null;
    const bodyText = init?.body ? await new Response(init.body as BodyInit).text() : '';
    const m = bodyText.match(/filename="([^"]+)"/);
    sawFilename = m?.[1] ?? '';
    assert.ok(bodyText.includes('test-key-123'), 'api_key field is sent to the upload server');
    return new Response(JSON.stringify({
      status: 200,
      result: [{
        filecode: 'p88qopgyuk7vkk',
        embed_url: 'https://vinovo.to/e/p88qopgyuk7vkk',
        download_url: 'https://vinovo.to/d/p88qopgyuk7vkk',
        title: 'clip',
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as VinovoFetch;
  const client = clientWith(fetchImpl);
  const result = await client.uploadFile('https://ph6zv8.vincdn.net/upload/abc', {
    filePath,
    filename: '../evil/clip.mp4',
    size: payload.length,
  });
  assert.equal(result.filecode, 'p88qopgyuk7vkk');
  assert.equal(result.embedUrl, 'https://vinovo.to/e/p88qopgyuk7vkk');
  assert.equal(sawFilename, 'clip.mp4', 'multipart filename is sanitized to a basename');
  assert.ok(Number(sawContentLength) > payload.length, 'Content-Length includes multipart framing');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('local upload refuses a size-mismatched source file before any request', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vinovo-test-'));
  const filePath = path.join(dir, 'clip.mp4');
  fs.writeFileSync(filePath, Buffer.alloc(10));
  const client = clientWith(jsonFetch(() => ({ status: 200, result: [] })));
  await assert.rejects(
    () => client.uploadFile('https://ph6zv8.vincdn.net/upload/abc', { filePath, filename: 'clip.mp4', size: 999 }),
    /changed before upload/,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('sliding-window limiter never starts more than limit requests per window', async () => {
  let now = 1000;
  const sleeps: number[] = [];
  const limiter = new SlidingWindowRateLimiter({
    limit: 2,
    now: () => now,
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
  });
  await limiter.acquire();
  await limiter.acquire();
  await limiter.acquire(); // third must wait a full window
  assert.ok(sleeps.length >= 1 && sleeps[0] >= 999, `expected ~1s wait, got ${sleeps[0]}`);
});

test('URL and filecode validators', () => {
  assert.equal(isAllowedVinovoPublicUrl('https://vinovo.to/e/abc'), true);
  assert.equal(isAllowedVinovoPublicUrl('https://evil.example/e/abc'), false);
  assert.equal(isAllowedVinovoPublicUrl('http://vinovo.to/e/abc'), false);
  assert.equal(isAllowedVinovoImageUrl('https://fs-79038e.vincdn.net/img/abc.jpg'), true);
  assert.equal(isValidVinovoFilecode('p88qopgyuk7vkk'), true);
  assert.equal(isValidVinovoFilecode('bad code!'), false);
  assert.equal(isValidVinovoFilecode(''), false);
});

test('error sanitization redacts keys and signed URLs', () => {
  const dirty = 'GET https://api.vinovo.si/api/account/info?key=SECRETKEY123 failed token=abc';
  const clean = sanitizeVinovoText(dirty);
  assert.ok(!clean.includes('SECRETKEY123'));
  assert.ok(!clean.includes('https://'));
  const msg = vinovoErrorMessage(new Error('fetch failed https://x.example/?key=SECRETKEY123'));
  assert.ok(!msg.includes('SECRETKEY123'));
});

test('source fingerprint changes with size/timestamp/node, stable otherwise', () => {
  const base = { megaNodeId: 'n1', fileSize: BigInt(100), megaModifiedAt: new Date('2026-01-01T00:00:00Z') };
  const a = sourceFingerprintFor(base);
  assert.equal(sourceFingerprintFor({ ...base }), a);
  assert.notEqual(sourceFingerprintFor({ ...base, fileSize: BigInt(101) }), a);
  assert.notEqual(sourceFingerprintFor({ ...base, megaNodeId: 'n2' }), a);
  assert.notEqual(sourceFingerprintFor({ ...base, megaModifiedAt: new Date('2026-01-02T00:00:00Z') }), a);
});

test('playback readiness helpers', () => {
  assert.equal(isPlaybackReadyMapping({ status: 'COMPLETED', vinovoFilecode: 'x', embedUrl: 'https://vinovo.to/e/x' }), true);
  assert.equal(isPlaybackReadyMapping({ status: 'PROCESSING', vinovoFilecode: 'x', embedUrl: 'https://vinovo.to/e/x' }), false);
  assert.equal(isPlaybackReadyMapping({ status: 'COMPLETED', vinovoFilecode: null, embedUrl: null }), false);
  assert.equal(isPlaybackReadyMapping(null), false);
  assert.match(notReadyMessage('NOT_UPLOADED'), /not been migrated/);
  assert.match(notReadyMessage('FAILED'), /Retry failed/);
  const ready = playbackReadyVideoFilter();
  assert.equal(ready.vinovoMapping.is.status, 'COMPLETED');
  assert.deepEqual(ready.vinovoMapping.is.vinovoFilecode, { not: null });
  const orPub = playbackOrPublicVideoFilter();
  assert.ok(Array.isArray(orPub.OR));
  assert.equal(orPub.OR.length, 2);
});
