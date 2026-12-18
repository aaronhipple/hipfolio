import { execSync } from 'node:child_process';
import path from 'node:path';
import preact from '@preact/preset-vite';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const base = process.env.VITE_BASE ?? '/';

function resolveGitSha(): string {
  const fromEnv = process.env.GITHUB_SHA?.trim();
  if (fromEnv) return fromEnv.slice(0, 7);
  try {
    return execSync('git rev-parse --short=7 HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    return 'dev';
  }
}

export default defineConfig({
  base,
  resolve: {
    alias: {
      jszip: path.resolve(import.meta.dirname, 'src/musicxml/jszipStub.ts'),
    },
  },
  worker: { format: 'es' },
  optimizeDeps: {
    exclude: ['verovio', 'verovio/wasm', 'verovio/esm'],
  },
  define: {
    __APP_BUILD_TIME__: JSON.stringify(new Date().toISOString()),
    __APP_GIT_SHA__: JSON.stringify(resolveGitSha()),
  },
  plugins: [
    preact(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'prompt',
      includeManifestIcons: false,
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,svg,png,mjs,wasm,woff2,ttf}'],
        globIgnores: [
          'indexes/**',
          '**/pdfjs-wasm/*_nowasm_fallback.js',
          '**/mxl-engine-*',
          '**/opensheetmusicdisplay*',
          '**/verovio*',
        ],
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
      },
      manifest: {
        name: 'HipFolio — Sheet Music PWA',
        short_name: 'HipFolio',
        description:
          'Offline-first finger-friendly sheet music and fakebook app for stage and desktop.',
        start_url: base,
        scope: base,
        display: 'standalone',
        orientation: 'any',
        background_color: '#0c0d0f',
        theme_color: '#0c0d0f',
        icons: [
          {
            src: 'pwa-192x192.png?v=2',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: 'pwa-512x512.png?v=2',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: 'pwa-maskable-512x512.png?v=2',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
          {
            src: 'favicon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any',
          },
        ],
        file_handlers: [
          {
            action: base,
            accept: {
              'application/x-hipfolio-bundle': ['.gigbundle'],
              'application/vnd.recordare.musicxml+xml': ['.musicxml'],
              'application/vnd.recordare.musicxml': ['.mxl'],
            },
          },
        ],
        share_target: {
          action: `${base}share-target`,
          method: 'POST',
          enctype: 'multipart/form-data',
          params: {
            title: 'title',
            text: 'text',
            url: 'url',
            files: [
              {
                name: 'files',
                accept: [
                  'application/pdf',
                  '.pdf',
                  'application/json',
                  '.json',
                  '.igbset',
                  '.gigbundle',
                  '.mxl',
                  '.musicxml',
                  'text/html',
                  '.html',
                  '.ireal',
                  'application/octet-stream',
                ],
              },
            ],
          },
        },
      },
    }),
  ],
});
