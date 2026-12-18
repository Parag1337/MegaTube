/**
 * P0 preview isolation config: automatic timeline/montage/hover generation
 * must default to OFF and only enable on an explicit truthy opt-in.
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

test('automatic preview generation is disabled by default and for non-truthy values', () => {
  for (const value of [undefined, '', '   ', '0', 'false', 'off', 'no', 'disabled', 'maybe', '2']) {
    withAutoEnv(value, () => {
      assert.equal(previewAutoGenerationEnabled(), false, `value=${String(value)}`);
    });
  }
});

test('explicit truthy values re-enable automatic preview generation', () => {
  for (const value of ['1', 'true', 'TRUE', 'on', 'ON', 'yes', ' yes ']) {
    withAutoEnv(value, () => {
      assert.equal(previewAutoGenerationEnabled(), true, `value=${String(value)}`);
    });
  }
});
