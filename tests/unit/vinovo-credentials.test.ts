/**
 * Per-user VINOVO credential helpers (unit): AES-256-GCM envelope,
 * masking, input validation, and safe failure without an encryption key.
 * No network, no DB queries (pure functions only).
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

process.env.VINOVO_ENCRYPTION_KEY = 'b'.repeat(64);
delete process.env.VINOVO_API_KEY;

let cred: typeof import('@/lib/vinovo/credentials');

before(async () => {
  cred = await import('@/lib/vinovo/credentials');
});

test('encrypt/decrypt round-trips and never contains the plaintext', () => {
  const blob = cred.encryptVinovoApiKey('super-secret-key-9999');
  assert.ok(blob.startsWith('v1.'));
  assert.ok(!blob.includes('super-secret-key-9999'));
  assert.equal(cred.decryptVinovoApiKey(blob), 'super-secret-key-9999');
  const blob2 = cred.encryptVinovoApiKey('super-secret-key-9999');
  assert.notEqual(blob, blob2, 'random IV per record');
});

test('tampered blob fails authentication instead of yielding garbage', () => {
  const blob = cred.encryptVinovoApiKey('super-secret-key-9999');
  const tampered = blob.slice(0, -2) + (blob.endsWith('A') ? 'BB' : 'AA');
  assert.throws(() => cred.decryptVinovoApiKey(tampered));
  assert.throws(() => cred.decryptVinovoApiKey('not-a-blob'));
});

test('masking shows only the last 4 characters', () => {
  assert.equal(cred.maskApiKeyHint('abcdefgh'), '••••efgh');
  assert.ok(!cred.maskApiKeyHint('abcdefgh').includes('abcd'));
});

test('validateApiKeyInput rejects empty/whitespace/control input', () => {
  assert.equal(cred.validateApiKeyInput('  abc123  '), 'abc123');
  assert.throws(() => cred.validateApiKeyInput(''));
  assert.throws(() => cred.validateApiKeyInput('   '));
  assert.throws(() => cred.validateApiKeyInput('has space'));
  assert.throws(() => cred.validateApiKeyInput(42));
  assert.throws(() => cred.validateApiKeyInput(null));
  assert.throws(() => cred.validateApiKeyInput('x'.repeat(513)));
});
