/**
 * P0 startup: fast MEGA session reconstruction from already-validated stored
 * material. Must attach keys/sid locally with no a=ug verification round-trip;
 * `openMegaSession` keeps verified semantics for connect/reconnect flows.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openMegaSessionFast, MegaError, type MegaSessionMaterial } from '@/lib/mega/account';

function material(overrides: Partial<MegaSessionMaterial> = {}): MegaSessionMaterial {
  return {
    v: 1,
    sid: 'S'.repeat(60),
    masterKey: Buffer.alloc(16, 0xab).toString('base64url'),
    rsa: null,
    user: 'Uowner',
    name: 'Owner',
    email: 'owner@example.com',
    ...overrides,
  };
}

test('openMegaSessionFast rebuilds storage locally without network verification', async () => {
  const m = material({ rsa: [[1], [2], [3], [4]] });
  const storage = await openMegaSessionFast(m);
  assert.equal((storage as unknown as { sid?: string }).sid, m.sid);
  assert.equal((storage.api as unknown as { sid?: string }).sid, m.sid);
  assert.deepEqual(Buffer.from(storage.key), Buffer.alloc(16, 0xab));
  assert.deepEqual(storage.RSAPrivateKey, m.rsa);
  assert.equal(storage.name, m.name);
  assert.equal(storage.user, m.user);
  storage.api.close();
});

test('openMegaSessionFast rejects malformed stored material like openMegaSession', async () => {
  for (const bad of [
    material({ v: 2 as unknown as 1 }),
    material({ sid: '' }),
    material({ masterKey: '' }),
  ]) {
    await assert.rejects(
      () => openMegaSessionFast(bad),
      (err: unknown) => err instanceof MegaError && err.kind === 'session-expired',
    );
  }
});
