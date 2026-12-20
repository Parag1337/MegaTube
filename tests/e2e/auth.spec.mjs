/**
 * Clerk authentication E2E.
 *
 * These tests replace the old local /register + /login form suite. Website
 * auth is Clerk-only now: legacy routes redirect, protected pages use Clerk
 * middleware, and authenticated flows use a short-lived Clerk sign-in
 * ticket (see ./clerk-auth.mjs).
 */

import { test, expect } from '@playwright/test';
import { canSignInWithClerk, clerkTestConfig, signInWithClerk } from './clerk-auth.mjs';

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:3000';

test.describe('Clerk entry points and route protection', () => {
  test('legacy /login redirects to Clerk sign-in', async ({ page }) => {
    await page.goto(`${BASE}/login`);
    await page.waitForURL('**/sign-in');
    expect(new URL(page.url()).pathname).toBe('/sign-in');
  });

  test('legacy /register redirects to Clerk sign-up', async ({ page }) => {
    await page.goto(`${BASE}/register`);
    await page.waitForURL('**/sign-up');
    expect(new URL(page.url()).pathname).toBe('/sign-up');
  });

  test('signed-out /account redirects to sign-in with a return URL', async ({ page }) => {
    await page.goto(`${BASE}/account`);
    await page.waitForURL('**/sign-in**');
    const url = new URL(page.url());
    expect(url.pathname).toBe('/sign-in');
    expect(url.searchParams.get('redirect_url')).toContain('/account');
  });

  test('signed-out protected library redirects to sign-in', async ({ page }) => {
    await page.goto(`${BASE}/library`);
    await page.waitForURL('**/sign-in**');
    expect(new URL(page.url()).pathname).toBe('/sign-in');
  });

  test('sign-in page renders the Clerk form, not the legacy form', async ({ page }) => {
    await page.goto(`${BASE}/sign-in`);
    await expect(page.locator('input').first()).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('input#confirm')).toHaveCount(0);
    await expect(page.getByRole('link', { name: /create an account/i })).toBeVisible();
  });

  test('preview and media APIs reject unauthenticated callers', async ({ request }) => {
    const checks = [
      ['GET', '/api/preview/61/meta?want=hover'],
      ['GET', '/api/preview/61/timeline'],
      ['GET', '/api/media/61'],
      ['GET', '/api/preview/admin/stats'],
      ['POST', '/api/preview/admin/delete-all'],
      ['POST', '/api/preview/admin/retry'],
    ];
    for (const [method, path] of checks) {
      const res = await request.fetch(`${BASE}${path}`, { method });
      expect(res.status(), `${method} ${path}`).toBe(401);
    }
  });

  test('sign-up page renders the Clerk form', async ({ page }) => {
    await page.goto(`${BASE}/sign-up`);
    await expect(page.locator('input').first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('link', { name: /sign in/i }).first()).toBeVisible();
  });
});

test.describe('authenticated account flows', () => {
  test.skip(
    !canSignInWithClerk(),
    'requires CLERK_SECRET_KEY and E2E_CLERK_USER_ID for a Clerk fixture user',
  );

  test.beforeEach(async ({ page }) => {
    await signInWithClerk(page);
    await page.goto(`${BASE}/account`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Account', exact: true })).toBeVisible();
  });

  test('account page shows the signed-in identity', async ({ page }) => {
    const { email } = clerkTestConfig();
    const profile = page.locator('#profile-heading');
    await expect(profile).toBeVisible();
    if (email) await expect(profile).toHaveText(email);
    else await expect(profile).toContainText('@');
  });

  test('session persists across a full page reload', async ({ page }) => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Account', exact: true })).toBeVisible();
    await expect(page.locator('#profile-heading')).toContainText('@');
  });

  test('header exposes the Clerk user menu with account and sign-out entries', async ({ page }) => {
    await page.goto(BASE, { waitUntil: 'networkidle' });
    // Sidebar/bottom-nav placement differs by breakpoint; this test owns the
    // header user menu, which exists on desktop and mobile.
    await page.getByRole('button', { name: 'Open user menu' }).click();
    await expect(page.getByText('Your account', { exact: true })).toBeVisible();
    await expect(page.getByText('Sign out', { exact: true })).toBeVisible();
  });

  test('sign out clears the session and protected routes redirect back', async ({ page }) => {
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL('**/sign-in**');
    expect(new URL(page.url()).pathname).toBe('/sign-in');

    // Clerk's client-side sign-out writes the __client_uat cookie shortly
    // after the navigation starts. Wait for the cleared marker so the next
    // full request exercises the signed-out middleware, not the race.
    await expect
      .poll(
        async () => {
          const cookies = await page.context().cookies();
          return cookies.find((c) => c.name === '__client_uat')?.value;
        },
        { timeout: 10_000 },
      )
      .toBe('0');

    await page.goto(`${BASE}/account`);
    await page.waitForURL('**/sign-in**');
    expect(new URL(page.url()).pathname).toBe('/sign-in');
    expect(new URL(page.url()).searchParams.get('redirect_url')).toContain('/account');
  });

  test('account settings is accessible when authenticated', async ({ page }) => {
    await page.goto(`${BASE}/account/settings`, { waitUntil: 'domcontentloaded' });
    expect(new URL(page.url()).pathname).toBe('/account/settings');
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  });
});
