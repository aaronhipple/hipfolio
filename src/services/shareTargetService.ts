export const SHARE_INBOX_CACHE = 'hipfolio-share-inbox';
export const SHARE_INBOX_MANIFEST_KEY = '/__share_inbox__/manifest';

export interface SharedInboxPayload {
  files: File[];
  text?: string;
  url?: string;
  title?: string;
}

interface SharedFileManifestEntry {
  key: string;
  name: string;
  type: string;
}

interface SharedManifest {
  title?: string;
  text?: string;
  url?: string;
  files?: SharedFileManifestEntry[];
}

const IREAL_LINK_REGEX = /(?:irealb|irealbook):\/\/[^\s"'<>\]]+/i;

export function extractIrealLink(payload: { text?: string; url?: string }): string | null {
  for (const candidate of [payload.url, payload.text]) {
    if (!candidate) continue;
    const match = candidate.match(IREAL_LINK_REGEX);
    if (match?.[0]) {
      return match[0];
    }
  }
  return null;
}

function stripSharedQueryParam(): void {
  if (typeof window === 'undefined' || !window.location || !window.history?.replaceState) {
    return;
  }
  const url = new URL(window.location.href);
  if (!url.searchParams.has('shared')) {
    return;
  }
  url.searchParams.delete('shared');
  const nextUrl = `${url.pathname}${url.search}${url.hash}`;
  try {
    window.history.replaceState(window.history.state, '', nextUrl);
  } catch {
    // ignore in restricted environments
  }
}

export async function consumeSharedInbox(): Promise<SharedInboxPayload | null> {
  if (typeof window === 'undefined') {
    return null;
  }

  const hasSharedParam = new URLSearchParams(window.location.search).get('shared') === '1';
  const hasCachesApi = typeof caches !== 'undefined' && typeof caches.has === 'function';

  let hasInboxCache = false;
  if (hasCachesApi) {
    try {
      hasInboxCache = await caches.has(SHARE_INBOX_CACHE);
    } catch {
      hasInboxCache = false;
    }
  }

  if (hasSharedParam) {
    stripSharedQueryParam();
  }

  if (!hasSharedParam && !hasInboxCache) {
    return null;
  }

  if (!hasInboxCache || !hasCachesApi) {
    return null;
  }

  try {
    const cache = await caches.open(SHARE_INBOX_CACHE);
    const manifestResp = await cache.match(SHARE_INBOX_MANIFEST_KEY);

    let manifest: SharedManifest | null = null;
    if (manifestResp) {
      try {
        manifest = (await manifestResp.json()) as SharedManifest;
      } catch {
        manifest = null;
      }
    }

    const files: File[] = [];
    if (manifest && Array.isArray(manifest.files)) {
      for (const entry of manifest.files) {
        if (!entry?.key) continue;
        const fileResp = await cache.match(entry.key);
        if (!fileResp) continue;
        const blob = await fileResp.blob();
        const headerName = fileResp.headers.get('X-Filename');
        let resolvedName = entry.name;
        if (!resolvedName && headerName) {
          try {
            resolvedName = decodeURIComponent(headerName);
          } catch {
            resolvedName = headerName;
          }
        }
        const resolvedType =
          entry.type ||
          fileResp.headers.get('Content-Type') ||
          blob.type ||
          'application/octet-stream';
        files.push(
          new File([blob], resolvedName || 'shared-file', {
            type: resolvedType,
          }),
        );
      }
    }

    await caches.delete(SHARE_INBOX_CACHE);

    if (!manifest) {
      return null;
    }

    const payload: SharedInboxPayload = {
      files,
      ...(manifest.text ? { text: manifest.text } : {}),
      ...(manifest.url ? { url: manifest.url } : {}),
      ...(manifest.title ? { title: manifest.title } : {}),
    };

    if (files.length === 0 && !payload.text && !payload.url && !payload.title) {
      return null;
    }

    return payload;
  } catch (err) {
    console.error('Failed to consume shared inbox:', err);
    try {
      await caches.delete(SHARE_INBOX_CACHE);
    } catch {
      // ignore cleanup error
    }
    return null;
  }
}
