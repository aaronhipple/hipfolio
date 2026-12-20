declare const process: { env: Record<string, string | undefined> };

import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.RESTORE_SCALE_PORT ?? 4195);
const baseURL = `http://localhost:${port}`;

export default defineConfig({
  testDir: './scripts',
  testMatch: /restore-scale\.spec\.ts$/,
  timeout: 900_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: './test-results/restore-scale-runs',
  use: {
    baseURL,
    trace: 'off',
    video: 'off',
    screenshot: 'off',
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
    command: `npx vite --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      VITE_DIAGNOSTICS_RECORDING: '0',
    },
  },
});
