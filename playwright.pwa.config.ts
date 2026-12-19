declare const process: { env: Record<string, string | undefined> };

import { defineConfig, devices } from '@playwright/test';

const rawBase = process.env.VITE_BASE || '/hipfolio/';
const trimmedBase = rawBase.replace(/^\/+|\/+$/g, '');
const normalizedBase = trimmedBase ? `/${trimmedBase}/` : '/';
const baseURL = `http://localhost:4174${normalizedBase}`;
const diagnosticsQa = process.env.VITE_DIAGNOSTICS_RECORDING === '1';

export default defineConfig({
  testDir: './e2e',
  testMatch: diagnosticsQa
    ? /pwa-(offline|diagnostics)\.spec\.ts$/
    : /pwa-(offline|public-recovery)\.spec\.ts$/,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL,
    trace: 'on-first-retry',
    serviceWorkers: 'allow',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 800 },
      },
    },
  ],
  webServer: {
    command: 'npx vite preview --port 4174 --strictPort',
    url: baseURL,
    reuseExistingServer: false,
    env: {
      VITE_BASE: normalizedBase,
    },
  },
});
