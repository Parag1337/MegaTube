/**
 * MEGA account management E2E.
 *
 * Updated for Clerk: each UI test creates a disposable Clerk user (so it
 * starts with no linked MEGA accounts), signs in with a one-use ticket, and
 * deletes the Clerk + local test user afterwards. Fake MegaAccount rows are
 * inserted only for the reconnect/disconnect UI tests - no real MEGA
 * account is modified or removed.
 */

import { test, expect } from '@playwright/test';
import pg from 'pg';
import {
  canSignInWithClerk,
  createClerkTestUser,
  deleteClerkTestUser,
  signInWithClerk,
} from './clerk-auth.mjs';

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
const HAS_MEGA_CREDS = !!(process.env.MEGA_TEST_EMAIL && process.env.MEGA_TEST_PASSWORD);
const E2E_DATABASE_URL =
  process.env.E2E_DATABASE_URL ??
  'postgresql://megatube:megatube-dev-only@localhost:5433/megatube?schema=public';

const createdClerkUsers = [];
const createdEmails = [];

function withClient(fn) {
  const client = new pg.Client({ connectionString: E2E_DATABASE_URL });
  return client.connect().then(() => fn(client).finally(() => client.end()));
}

function randomEmail() {
  return `e2e-mega-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
}

async function makeFreshUser(page) {
  const email = randomEmail();
  const password = `E2e-${Math.random().toString(36).slice(2)}A1!`;
  const userId = await createClerkTestUser({ email, password });
  createdClerkUsers.push(userId);
  createdEmails.push(email);
  await signInWithClerk(page, { userId });
  await page.goto(`${BASE}/account`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Account', exact: true })).toBeVisible();
  return { email, password, userId };
}

async function insertFakeAccount(email, { status = 'CONNECTED', label = 'E2E Fake Account' } = {}) {
  return withClient(async (db) => {
    const user = await db.query('SELECT id FROM "User" WHERE email = $1', [email]);
    if (user.rowCount !== 1) throw new Error(`test user not found: ${email}`);
    const userId = user.rows[0].id;
    const megaEmail = `fake-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
    const inserted = await db.query(
      `INSERT INTO "MegaAccount"
         ("userId", label, "megaEmail", "encryptedSession", status, "videoCount",
          "lastAuthenticatedAt", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, 'v1.fake', $4, 0, now(), now(), now())
       RETURNING id`,
      [userId, label, megaEmail, status],
    );
    return { id: inserted.rows[0].id, label, megaEmail, status };
  });
}

test.afterEach(async () => {
  const emails = createdEmails.splice(0);
  if (emails.length > 0) {
    await withClient(async (db) => {
      await db.query('DELETE FROM "User" WHERE email = ANY($1::text[])', [emails]);
    }).catch(() => {});
  }
  for (const id of createdClerkUsers.splice(0)) {
    await deleteClerkTestUser(id);
  }
});

test.describe('MEGA account API — unauthenticated', () => {
  test('GET /api/mega/accounts returns 401 when not logged in', async ({ request }) => {
    const res = await request.get(`${BASE}/api/mega/accounts`);
    expect(res.status()).toBe(401);
  });

  test('POST /api/mega/accounts returns 401 when not logged in', async ({ request }) => {
    const res = await request.post(`${BASE}/api/mega/accounts`, {
      data: { email: 'x', password: 'y' },
    });
    expect(res.status()).toBe(401);
  });
});

test.describe('MEGA account UI — fresh Clerk user', () => {
  test.skip(!canSignInWithClerk(), 'requires CLERK_SECRET_KEY and E2E_CLERK_USER_ID');

  test.beforeEach(async ({ page }) => {
    await makeFreshUser(page);
  });

  test('shows the MEGA accounts panel and an empty state', async ({ page }) => {
    await expect(page.getByRole('heading', { name: 'MEGA accounts', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '+ Add account' })).toBeVisible();
    await expect(
      page.getByText(/No MEGA accounts linked yet/i),
    ).toBeVisible();
  });

  test('opens the link form and validates input server-side', async ({ page }) => {
    await page.getByRole('button', { name: '+ Add account' }).click();
    await expect(page.locator('input#mega-email')).toBeVisible();
    await expect(page.locator('input#mega-password')).toBeVisible();

    const invalid = await page.request.post(`${BASE}/api/mega/accounts`, {
      data: { email: 'not-an-email', password: '' },
    });
    expect(invalid.status()).toBe(400);
    const body = await invalid.json();
    expect(body.error).toBeTruthy();
  });

  test('does not render account actions with no linked accounts', async ({ page }) => {
    await expect(page.getByRole('button', { name: 'Sync now' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Disconnect' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Reconnect' })).toHaveCount(0);
  });
});

test.describe('MEGA account — reconnect and disconnect UI', () => {
  test.skip(!canSignInWithClerk(), 'requires CLERK_SECRET_KEY and E2E_CLERK_USER_ID');

  test('shows the reconnect password form for a REAUTH_REQUIRED account', async ({ page }) => {
    const { email } = await makeFreshUser(page);
    const fake = await insertFakeAccount(email, {
      status: 'REAUTH_REQUIRED',
      label: 'E2E Reauth Account',
    });

    await page.goto(`${BASE}/account`, { waitUntil: 'networkidle' });
    const row = page.locator('li').filter({ hasText: fake.label });
    await expect(row.getByRole('button', { name: 'Reconnect' })).toBeVisible({ timeout: 10_000 });
    await row.getByRole('button', { name: 'Reconnect' }).click();
    await expect(
      page.getByRole('textbox', { name: /MEGA password/i }),
    ).toBeVisible();
  });

  test('disconnect clears a fake account without touching real MEGA data', async ({ page }) => {
    const { email } = await makeFreshUser(page);
    const fake = await insertFakeAccount(email, { label: 'E2E Disconnect Account' });

    await page.goto(`${BASE}/account`, { waitUntil: 'networkidle' });
    const row = page.locator('li').filter({ hasText: fake.label });
    await expect(row.getByRole('button', { name: 'Disconnect' })).toBeVisible({ timeout: 10_000 });

    page.once('dialog', (dialog) => dialog.accept());
    await row.getByRole('button', { name: 'Disconnect' }).click();

    // Disconnect intentionally preserves the account row (and its videos,
    // hidden) so the user can reconnect the same MEGA account later. Assert
    // the auth material/actions are gone and the status is Disconnected.
    await expect(row).toContainText('Disconnected', { timeout: 10_000 });
    await expect(row.getByRole('button', { name: 'Disconnect' })).toHaveCount(0);
  });
});

test.describe('MEGA account — live linking (environment-gated)', () => {
  test.skip(!HAS_MEGA_CREDS, 'MEGA_TEST_EMAIL/MEGA_TEST_PASSWORD not set — live link test skipped');
  test.skip(!canSignInWithClerk(), 'requires CLERK_SECRET_KEY and E2E_CLERK_USER_ID');

  test('linking a real MEGA account creates a visible account entry', async ({ page }) => {
    await makeFreshUser(page);
    await page.getByRole('button', { name: '+ Add account' }).click();
    await page.fill('input#mega-email', process.env.MEGA_TEST_EMAIL);
    await page.fill('input#mega-password', process.env.MEGA_TEST_PASSWORD);
    await page.fill('input#mega-label', 'E2E live account');
    await page.getByRole('button', { name: /connect mega account/i }).click();

    await expect(page.getByText('E2E live account')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Disconnect' })).toBeVisible();
  });
});

test.describe('Library page', () => {
  test.skip(!canSignInWithClerk(), 'requires CLERK_SECRET_KEY and E2E_CLERK_USER_ID');

  test('library loads for a signed-in user', async ({ page }) => {
    await makeFreshUser(page);
    await page.goto(`${BASE}/library`, { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: 'Library', exact: true })).toBeVisible();
  });

  test('signed-out library redirects to Clerk sign-in', async ({ page }) => {
    await page.goto(`${BASE}/library`);
    await page.waitForURL('**/sign-in**');
    expect(new URL(page.url()).pathname).toBe('/sign-in');
  });
});

test.describe('Private video ownership isolation', () => {
  test.skip(!canSignInWithClerk(), 'requires CLERK_SECRET_KEY and E2E_CLERK_USER_ID');

  test('a different user cannot read the fixture owner private account or video', async ({ page }) => {
    const fixtureClerkId = process.env.E2E_CLERK_USER_ID;
    if (!fixtureClerkId) test.skip(true, 'E2E_CLERK_USER_ID not set');

    const fixture = await withClient(async (db) => {
      const res = await db.query(
        `SELECT a.id AS "accountId", v.id AS "videoId", v.slug
           FROM "User" u
           JOIN "MegaAccount" a ON a."userId" = u.id
           JOIN "Video" v ON v."megaAccountId" = a.id
          WHERE u."clerkUserId" = $1
          LIMIT 1`,
        [fixtureClerkId],
      );
      return res.rows[0] ?? null;
    });
    if (!fixture) test.skip(true, 'fixture user has no private video/account');

    await makeFreshUser(page);
    // /api/mega/accounts/:id has no GET (only POST disconnect); use the
    // read-only duplicates endpoint, which is also ownership-scoped.
    const accountRes = await page.request.get(
      `${BASE}/api/mega/accounts/${fixture.accountId}/duplicates`,
    );
    expect(accountRes.status()).toBe(404);

    // The private page must answer a real 404 (not a streamed 200 not-found
    // shell), show no player, and the media route must also hide the row.
    const videoRes = await page.goto(`${BASE}/video/${fixture.slug}`, {
      waitUntil: 'domcontentloaded',
    });
    expect(videoRes?.status()).toBe(404);
    await expect(page.getByText(/This page doesn.t exist/i)).toBeVisible();
    await expect(page.locator('video')).toHaveCount(0);

    const mediaRes = await page.request.get(`${BASE}/api/media/${fixture.videoId}`);
    expect(mediaRes.status()).toBe(404);

    // Preview sidecars/frames are private too: never let a non-owner learn
    // whether a preview exists or fetch its sprite/clip.
    for (const path of [
      `/api/preview/${fixture.videoId}/meta?want=hover`,
      `/api/preview/${fixture.videoId}/timeline`,
      `/api/preview/${fixture.videoId}`,
    ]) {
      const res = await page.request.get(`${BASE}${path}`);
      expect([403, 404], path).toContain(res.status());
    }
  });
});
