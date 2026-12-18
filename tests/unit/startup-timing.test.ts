/**
 * Unit tests for lib/media/startup-timing.ts: deterministic marks, derived
 * stage durations, first-byte/first-MB/disconnect emissions, idempotent
 * terminal output, disabled mode, and strictly safe payload shape.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStartupTiming } from '@/lib/media/startup-timing';

function parse(lines: string[]): Array<Record<string, unknown>> {
  return lines.map((line) => {
    assert.ok(line.startsWith('[media-startup] '), 'log line carries stable prefix');
    return JSON.parse(line.slice('[media-startup] '.length)) as Record<string, unknown>;
  });
}

test('emits first-byte, first-mb and disconnected summaries with derived durations', () => {
  let clock = 100;
  const lines: string[] = [];
  const timing = createStartupTiming({
    videoId: 42,
    range: 'bytes=0-',
    now: () => clock,
    sink: (line) => lines.push(line),
    enabled: true,
  });
  timing.setPath('live');
  timing.setSource('cold');
  timing.setJobId('42-job');
  timing.setSubscribers(2);
  timing.mark('request');
  clock = 110;
  timing.mark('db-start');
  clock = 125;
  timing.mark('db-ready');
  clock = 140;
  timing.mark('headers-sent', { status: 200 });
  clock = 150;
  timing.recordBytes(1024);
  assert.equal(lines.length, 1, 'first byte emits immediately');

  clock = 175;
  timing.recordBytes(1024 * 1024 - 1024);
  assert.equal(lines.length, 2, 'first MB emits immediately');

  clock = 210;
  timing.mark('disconnect');
  assert.equal(lines.length, 3);

  const [firstByte, firstMb, disconnect] = parse(lines);
  assert.equal(firstByte.type, 'media-startup');
  assert.equal(firstByte.event, 'first-byte');
  assert.equal(firstByte.videoId, 42);
  assert.equal(firstByte.jobId, '42-job');
  assert.equal(firstByte.path, 'live');
  assert.equal(firstByte.source, 'cold');
  assert.equal(firstByte.range, 'bytes=0-');
  assert.equal(firstByte.subscribers, 2);
  assert.equal(firstByte.status, 200);
  assert.equal(firstByte.bytes, 1024);
  assert.equal(firstByte.totalMs, 50);
  assert.equal(firstByte.fromRequestMs, 50);
  assert.deepEqual(firstByte.durations, { db: 15, headersToFirstByte: 10, requestToFirstByte: 50 });
  assert.deepEqual(firstByte.marks, {
    request: 0,
    'db-start': 10,
    'db-ready': 25,
    'headers-sent': 40,
    'first-byte': 50,
  });

  assert.equal(firstMb.event, 'first-mb');
  assert.equal(firstMb.bytes, 1024 * 1024);
  assert.equal(firstMb.totalMs, 75);
  assert.deepEqual(firstMb.durations, { db: 15, headersToFirstByte: 10, requestToFirstByte: 50, requestToFirstMb: 75 });

  assert.equal(disconnect.event, 'disconnect');
  assert.equal(disconnect.bytes, 1024 * 1024);
  assert.equal(disconnect.totalMs, 110);
  assert.equal(disconnect.status, 200);
});

test('finish is terminal, idempotent, and carries status/errorClass', () => {
  let clock = 0;
  const lines: string[] = [];
  const timing = createStartupTiming({
    videoId: 7,
    now: () => clock,
    sink: (line) => lines.push(line),
    enabled: true,
  });
  timing.setPath('direct');
  timing.setSource('warm-cache');
  timing.setSubscribers(0);
  timing.mark('request');
  clock = 12;
  timing.mark('db-start');
  clock = 33;
  timing.mark('db-ready');
  clock = 40;
  timing.finish('error', { status: 503, errorClass: 'init-timeout' });
  clock = 50;
  timing.finish('error', { status: 502, errorClass: 'ignored-late' });
  assert.equal(lines.length, 1, 'second finish is ignored');
  const [payload] = parse(lines);
  assert.equal(payload.event, 'error');
  assert.equal(payload.status, 503);
  assert.equal(payload.errorClass, 'init-timeout');
  assert.equal(payload.totalMs, 40);
  assert.deepEqual(payload.durations, { db: 21 });
});

test('disabled timing suppresses all emission but retains marks', () => {
  let clock = 0;
  const lines: string[] = [];
  const timing = createStartupTiming({
    videoId: 1,
    now: () => clock,
    sink: (line) => lines.push(line),
    enabled: false,
  });
  timing.mark('request');
  clock = 5;
  timing.recordBytes(2048 * 1024);
  timing.mark('disconnect');
  timing.finish('response', { status: 200 });
  assert.equal(lines.length, 0);
});

test('recordBytes ignores invalid/zero counts and marks fire first-wins', () => {
  let clock = 0;
  const lines: string[] = [];
  const timing = createStartupTiming({
    videoId: 9,
    now: () => clock,
    sink: (line) => lines.push(line),
    enabled: true,
  });
  timing.mark('request');
  timing.recordBytes(0);
  timing.recordBytes(-10);
  timing.recordBytes(Number.NaN);
  assert.equal(lines.length, 0, 'invalid chunks never fabricate a first byte');
  clock = 10;
  timing.recordBytes(100);
  clock = 20;
  timing.recordBytes(200);
  assert.equal(lines.length, 1, 'subsequent chunks do not re-emit first-byte');
  const [payload] = parse(lines);
  assert.equal(payload.bytes, 100, 'emission snapshot stays at the first-byte mark');
});

test('range header is bounded and payload carries only identifier/numeric fields', () => {
  let clock = 0;
  const lines: string[] = [];
  const timing = createStartupTiming({
    videoId: 3,
    range: `bytes=0-${'9'.repeat(200)}`,
    now: () => clock,
    sink: (line) => lines.push(line),
    enabled: true,
  });
  timing.mark('request');
  clock = 1;
  timing.finish('response', { status: 206 });
  const [payload] = parse(lines);
  assert.equal((payload.range as string).length, 80, 'range is clipped for safe logging');
  const forbidden = ['url', 'sid', 'key', 'token', 'secret', 'session', 'password', 'cookie'];
  for (const key of Object.keys(payload)) {
    const lower = key.toLowerCase();
    assert.ok(!forbidden.some((word) => lower.includes(word)), `unexpected field ${key}`);
  }
});
