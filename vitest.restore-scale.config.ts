import { defineConfig } from 'vitest/config';

export default defineConfig({
  define: {
    __APP_BUILD_TIME__: JSON.stringify('2026-01-01T00:00:00.000Z'),
  },
  plugins: [
    {
      name: 'virtual-pwa-register-mock',
      resolveId(id) {
        if (id === 'virtual:pwa-register') {
          return '\0virtual:pwa-register';
        }
        return null;
      },
      load(id) {
        if (id === '\0virtual:pwa-register') {
          return 'export function registerSW() { return async () => {}; }';
        }
        return null;
      },
    },
  ],
  test: {
    environment: 'node',
    setupFiles: ['./src/test/setup.ts'],
    globals: true,
    include: ['scripts/restore-scale-node.test.ts'],
    testTimeout: 600_000,
    hookTimeout: 600_000,
    maxWorkers: 1,
  },
});
