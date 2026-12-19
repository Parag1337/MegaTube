/**
 * Thumbnail DISPLAY rule (lib/thumbs/display.ts): approximately-16:9
 * thumbnails show whole; anything else covers. Custom thumbnail
 * generation was removed - provider thumbnails are used as-is, so this
 * display helper is all that remains of the old thumbs module.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isApproximatelySixteenByNine } from '@/lib/thumbs/display';

test('display: approximately-16:9 shows whole, anything else covers', () => {
  assert.equal(isApproximatelySixteenByNine(640, 360), true);
  assert.equal(isApproximatelySixteenByNine(1920, 1080), true);
  assert.equal(isApproximatelySixteenByNine(320, 180), true);
  assert.equal(isApproximatelySixteenByNine(200, 111), true);
  assert.equal(isApproximatelySixteenByNine(200, 200), false);
  assert.equal(isApproximatelySixteenByNine(640, 1141), false);
  assert.equal(isApproximatelySixteenByNine(360, 640), false);
  assert.equal(isApproximatelySixteenByNine(400, 200), false);
  assert.equal(isApproximatelySixteenByNine(0, 0), false);
  assert.equal(isApproximatelySixteenByNine(-1, 100), false);
  assert.equal(isApproximatelySixteenByNine(Number.NaN, 100), false);
});
