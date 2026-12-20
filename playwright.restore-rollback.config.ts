import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './scripts',
  testMatch: /restore-rollback\.spec\.ts$/,
  outputDir: './test-results/restore-rollback-artifacts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:4196',
    serviceWorkers: 'allow',
    trace: 'off',
  },
  projects: [
    {
      name: 'desktop-chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 800 },
      },
    },
  ],
  webServer: {
    command: 'node scripts/restore-rollback-server.mjs',
    url: 'http://localhost:4196/__test/state',
    reuseExistingServer: false,
    timeout: 240_000,
  },
});
