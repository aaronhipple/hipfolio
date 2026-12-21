declare const process: { env: Record<string, string | undefined> };

import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  testIgnore: /(?:pwa-(?:offline|diagnostics|public-recovery)|production-restore)\.spec\.ts$/,
  globalSetup: './e2e/global-setup.ts',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://localhost:4173',
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'desktop-chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 800 },
      },
    },
    {
      name: 'ipad-portrait',
      use: {
        ...devices['iPad Air'],
        browserName: 'webkit',
        viewport: { width: 820, height: 1180 },
        hasTouch: true,
        isMobile: true,
      },
    },
    {
      name: 'ipad-landscape',
      use: {
        ...devices['iPad Air landscape'],
        browserName: 'webkit',
        viewport: { width: 1180, height: 820 },
        hasTouch: true,
        isMobile: true,
      },
    },
  ],
  webServer: {
    command: 'npm run dev -- --port 4173 --bypass-lock',
    port: 4173,
    reuseExistingServer: !process.env.CI,
  },
});
