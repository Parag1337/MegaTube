import { defineConfig, devices } from '@playwright/test';

const DESKTOP = { width: 1280, height: 800 };
const MOBILE = { width: 390, height: 844 };

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 90_000,
  use: {
    headless: true,
    viewport: DESKTOP,
  },
  projects: [
    {
      name: 'chrome',
      use: { channel: 'chrome', viewport: DESKTOP },
    },
    {
      name: 'mobile-chrome',
      use: {
        channel: 'chrome',
        viewport: MOBILE,
        isMobile: true,
        hasTouch: true,
      },
    },
    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'], viewport: DESKTOP },
    },
    {
      name: 'webkit',
      use: { ...devices['Desktop Safari'], viewport: DESKTOP },
    },
  ],
});
