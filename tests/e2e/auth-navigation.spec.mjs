/**
 * Clerk authentication navigation and session regressions.
 *
 * Replaces the old local-form navigation suite. Clerk owns the credential
 * forms now; this file guards the routes and mobile link behavior MegaTube
 * controls, plus the combined Clerk + legacy sign-out path.
 */

import { test, expect } from '@playwright/test';
import { canSignInWithClerk, signInWithClerk } from './clerk-auth.mjs';

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:3000';

test.describe('Clerk route compatibility', () => {
  test('/login redirects to /sign-in and /register to /sign-up', async ({ page }) => {
    await page.goto(`${BASE}/login`);
    await page.waitForURL('**/sign-in');
    expect(new URL(page.url()).pathname).toBe('/sign-in');

    await page.goto(`${BASE}/register`);
    await page.waitForURL('**/sign-up');
    expect(new URL(page.url()).pathname).toBe('/sign-up');
  });

  test('sign-in and sign-up pages cross-link', async ({ page }) => {
    await page.goto(`${BASE}/sign-in`);
    const signUp = page.locator('a[href="/sign-up"]').last();
    await expect(signUp).toBeVisible({ timeout: 20_000 });
    await signUp.click();
    await page.waitForURL('**/sign-up');

    const signIn = page.locator('a[href="/sign-in"]').last();
    await expect(signIn).toBeVisible({ timeout: 20_000 });
    await signIn.click();
    await page.waitForURL('**/sign-in');
  });

  test('sign-up link works via touch tap on emulated Android Chrome', async ({ browser }) => {
    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();
    try {
      await page.goto(`${BASE}/sign-in`);
      const signUp = page.locator('a[href="/sign-up"]').last();
      await expect(signUp).toBeVisible({ timeout: 20_000 });
      await signUp.tap();
      await page.waitForURL('**/sign-up');
    } finally {
      await context.close();
    }
  });

  test('signed-out protected route preserves the return URL', async ({ page }) => {
    await page.goto(`${BASE}/account/settings`);
    await page.waitForURL('**/sign-in**');
    const url = new URL(page.url());
    expect(url.pathname).toBe('/sign-in');
    expect(url.searchParams.get('redirect_url')).toContain('/account/settings');
  });
});

test.describe('authenticated sign-out', () => {
  test.skip(
    !canSignInWithClerk(),
    'requires CLERK_SECRET_KEY and E2E_CLERK_USER_ID for a Clerk fixture user',
  );

  test('Shuffle nav tracks the query string in the unsuspended shell', async ({ page }) => {
    await signInWithClerk(page);

    await page.goto(`${BASE}/search?q=%23random`, { waitUntil: 'networkidle' });
    const shuffle = page.locator('a[href="/search?q=%23random"]');
    await expect(shuffle.first()).toHaveAttribute('aria-current', 'page');

    await page.goto(`${BASE}/search?q=ordinary`, { waitUntil: 'networkidle' });
    await expect(shuffle.first()).not.toHaveAttribute('aria-current', 'page');

    // Same-path query navigation is the case a layout-level hook must not
    // miss: the pathname stays /search, only the query changes.
    const visibleShuffle = page.locator('a[href="/search?q=%23random"]:visible').first();
    await visibleShuffle.click();
    await page.waitForURL(/q=%23random/);
    await expect(visibleShuffle).toHaveAttribute('aria-current', 'page');
  });

  test('Clerk user-menu sign-out lands on /sign-in and clears the session', async ({ page }) => {
    await signInWithClerk(page);
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Open user menu' }).click();
    await page.getByText('Sign out', { exact: true }).click();
    await page.waitForURL('**/sign-in**');
    expect(new URL(page.url()).pathname).toBe('/sign-in');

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
  });
});
