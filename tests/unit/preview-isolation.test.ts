/**
 * Automatic preview generation config: ENABLED by default (sync/hover
 * enqueue durable jobs); only an explicit disable value archives it, in
 * which case the worker claims only the manual priority band.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewAutoGenerationEnabled } from '@/lib/preview/config';

function withAutoEnv(value: string | undefined, fn: () => void): void {
  const previous = process.env.PREVIEW_AUTO_GENERATE;
  if (value === undefined) delete process.env.PREVIEW_AUTO_GENERATE;
  else process.env.PREVIEW_AUTO_GENERATE = value;
  try {
    fn();
  } finally {
    if (previous === undefined) delete process.env.PREVIEW_AUTO_GENERATE;
    else process.env.PREVIEW_AUTO_GENERATE = previous;
  }
}

test('automatic preview generation is enabled by default and unless explicitly disabled', () => {
  for (const value of [undefined, '', '   ', 'disabled', 'maybe', '2']) {
    withAutoEnv(value, () => {
      assert.equal(previewAutoGenerationEnabled(), true, `value=${String(value)}`);
    });
  }
});

test('explicit truthy values keep automatic preview generation enabled', () => {
  for (const value of ['1', 'true', 'TRUE', 'on', 'ON', 'yes', ' yes ']) {
    withAutoEnv(value, () => {
      assert.equal(previewAutoGenerationEnabled(), true, `value=${String(value)}`);
    });
  }
});

test('explicit disable values archive automatic preview generation', () => {
  for (const value of ['0', 'false', 'FALSE', 'off', 'OFF', 'no', ' no ']) {
    withAutoEnv(value, () => {
      assert.equal(previewAutoGenerationEnabled(), false, `value=${String(value)}`);
    });
  }
});
