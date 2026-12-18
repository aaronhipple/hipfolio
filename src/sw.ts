/// <reference lib="webworker" />

import { clientsClaim } from 'workbox-core';
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
} from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst } from 'workbox-strategies';

declare const self: ServiceWorkerGlobalScope;

const SHARE_INBOX_CACHE = 'hipfolio-share-inbox';
const MAX_SHARED_FILES = 25;
const MAX_SHARED_TOTAL_BYTES = 200 * 1024 * 1024; // 200 MB

interface SharedFileManifestEntry {
  key: string;
  name: string;
  type: string;
}

interface SharedManifest {
  title?: string;
  text?: string;
  url?: string;
  files: SharedFileManifestEntry[];
}

cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST, {
  ignoreURLParametersMatching: [/^v$/],
});
clientsClaim();

let navHandler: ReturnType<typeof createHandlerBoundToURL> | null = null;
try {
  navHandler = createHandlerBoundToURL('index.html');
} catch {
  try {
    navHandler = createHandlerBoundToURL('/index.html');
  } catch {
    navHandler = null;
  }
}
if (navHandler) {
  registerRoute(new NavigationRoute(navHandler, { denylist: [/\/share-target$/] }));
}

const OPTIONAL_ASSET_PATH_RE =
  /(?:^|\/)(?:indexes|fonts)\/|pdfjs-wasm\/[^/]*_nowasm_fallback\.js$|(?:mxl-engine-|opensheetmusicdisplay|verovio)[^/]*\.(?:js|mjs|wasm)$/;

registerRoute(
  ({ request, url }) =>
    request.method === 'GET' &&
    url.origin === self.location.origin &&
    OPTIONAL_ASSET_PATH_RE.test(url.pathname),
  new CacheFirst({
    cacheName: 'hipfolio-optional-assets-v1',
    plugins: [
      {
        async cacheWillUpdate({ response }) {
          if (response?.status !== 200) {
            return null;
          }
          const ct = (response.headers.get('content-type') ?? '').toLowerCase();
          if (ct.includes('text/html')) {
            return null;
          }
          return response;
        },
      },
    ],
  }),
);

self.addEventListener('message', (event: ExtendableMessageEvent) => {
  if (event.data && typeof event.data === 'object' && event.data.type === 'SKIP_WAITING') {
    void self.skipWaiting();
  }
});

async function handleShareTarget(request: Request): Promise<Response> {
  try {
    const formData = await request.formData();
    const rawTitle = formData.get('title');
    const rawText = formData.get('text');
    const rawUrl = formData.get('url');
    const rawFiles = formData.getAll('files');

    await caches.delete(SHARE_INBOX_CACHE);
    const cache = await caches.open(SHARE_INBOX_CACHE);
    const fileEntries: SharedFileManifestEntry[] = [];

    let fileIndex = 0;
    let totalBytes = 0;
    for (const entry of rawFiles) {
      if (typeof entry === 'string') continue;
      if (fileIndex >= MAX_SHARED_FILES) break;
      const file = entry as File;
      if (totalBytes + file.size > MAX_SHARED_TOTAL_BYTES) break;
      totalBytes += file.size;

      const key = `/__share_inbox__/file-${fileIndex}`;
      fileIndex += 1;

      const fileName = file.name || `shared-file-${fileIndex}`;
      const fileType = file.type || 'application/octet-stream';

      const headers = new Headers();
      headers.set('Content-Type', fileType);
      headers.set('X-Filename', encodeURIComponent(fileName));

      await cache.put(key, new Response(file, { headers }));
      fileEntries.push({
        key,
        name: fileName,
        type: fileType,
      });
    }

    const manifest: SharedManifest = {
      title: typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle : undefined,
      text: typeof rawText === 'string' && rawText.trim() ? rawText : undefined,
      url: typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl : undefined,
      files: fileEntries,
    };

    await cache.put(
      '/__share_inbox__/manifest',
      new Response(JSON.stringify(manifest), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  } catch (err) {
    console.error('Failed to process share target payload:', err);
  }

  return Response.redirect(new URL('./?shared=1', self.registration.scope).toString(), 303);
}

self.addEventListener('fetch', (event: FetchEvent) => {
  const url = new URL(event.request.url);
  if (
    event.request.method === 'POST' &&
    url.origin === self.location.origin &&
    url.pathname.endsWith('/share-target')
  ) {
    const secFetchSite = (event.request.headers.get('sec-fetch-site') ?? '').toLowerCase();
    if (secFetchSite === 'cross-site') {
      event.respondWith(
        new Response('Cross-site share target requests are not allowed.', { status: 403 }),
      );
      return;
    }
    event.respondWith(handleShareTarget(event.request));
  }
});
