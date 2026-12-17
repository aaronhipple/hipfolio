import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './scripts',
  testMatch: /screenshots\.spec\.ts/,
  outputDir: './test-results/playwright-artifacts',
  fullyParallel: true,
  workers: 4,
  reporter: 'list',
  timeout: 120_000,
  use: {
    baseURL: 'http://localhost:4173',
    reducedMotion: 'reduce',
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
      name: 'ipad-landscape',
      use: {
        ...devices['iPad Air landscape'],
        browserName: 'chromium',
        viewport: { width: 1180, height: 820 },
        hasTouch: true,
        isMobile: true,
      },
    },
    {
      name: 'ipad-portrait',
      use: {
        ...devices['iPad Air'],
        browserName: 'chromium',
        viewport: { width: 820, height: 1180 },
        hasTouch: true,
        isMobile: true,
      },
    },
    {
      name: 'mobile-portrait',
      use: {
        ...devices['Pixel 7'],
        browserName: 'chromium',
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
    },
  ],
  webServer: {
    command: 'npm run dev -- --port 4173 --bypass-lock',
    port: 4173,
    reuseExistingServer: true,
  },
});
