/**
 * Regression test for the AppShell "useInsertionEffect must not schedule
 * updates" error: subscribers must never be notified synchronously from
 * inside a (patched) history call — notification is deferred to a
 * microtask, coalesced, and skipped for listeners already unsubscribed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocationNotifier, type LocationLike } from '@/lib/location-notify';

function fakeWindow() {
  const popstateHandlers = new Set<() => void>();
  const calls: string[] = [];
  const win: LocationLike & { firePopstate: () => void; calls: string[] } = {
    calls,
    history: {
      pushState: () => {
        calls.push('push');
      },
      replaceState: () => {
        calls.push('replace');
      },
    },
    addEventListener: (_type, cb) => {
      popstateHandlers.add(cb);
    },
    removeEventListener: (_type, cb) => {
      popstateHandlers.delete(cb);
    },
    firePopstate: () => {
      for (const cb of [...popstateHandlers]) cb();
    },
  };
  return win;
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

test('pushState does not notify synchronously; notification lands in a microtask', async () => {
  const win = fakeWindow();
  const notifier = createLocationNotifier(win);
  let calls = 0;
  notifier.subscribe(() => {
    calls++;
  });
  win.history.pushState(null, '', '/search?q=%23random');
  assert.deepEqual(win.calls, ['push'], 'underlying history updated synchronously');
  assert.equal(calls, 0, 'subscriber must NOT run inside the history call');
  await flush();
  assert.equal(calls, 1, 'subscriber notified after the synchronous call completes');
});

test('rapid successive navigations coalesce into one notification', async () => {
  const win = fakeWindow();
  const notifier = createLocationNotifier(win);
  let calls = 0;
  notifier.subscribe(() => {
    calls++;
  });
  win.history.pushState(null, '', '/a');
  win.history.pushState(null, '', '/b');
  win.history.replaceState(null, '', '/c');
  assert.equal(calls, 0);
  await flush();
  assert.equal(calls, 1);
});

test('unsubscribe before the deferred flush suppresses the notification', async () => {
  const win = fakeWindow();
  const notifier = createLocationNotifier(win);
  let calls = 0;
  const unsubscribe = notifier.subscribe(() => {
    calls++;
  });
  win.history.pushState(null, '', '/a');
  unsubscribe();
  await flush();
  assert.equal(calls, 0);
});

test('popstate is deferred too, and history is patched only once', async () => {
  const win = fakeWindow();
  const notifier = createLocationNotifier(win);
  let calls = 0;
  notifier.subscribe(() => {
    calls++;
  });
  notifier.subscribe(() => {});
  win.firePopstate();
  assert.equal(calls, 0, 'popstate must not notify synchronously');
  await flush();
  assert.equal(calls, 1);
  win.history.pushState(null, '', '/x');
  assert.deepEqual(win.calls, ['push'], 'underlying pushState called exactly once (single patch)');
});
