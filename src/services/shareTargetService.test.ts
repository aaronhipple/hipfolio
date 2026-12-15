import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  consumeSharedInbox,
  extractIrealLink,
  SHARE_INBOX_CACHE,
  SHARE_INBOX_MANIFEST_KEY,
} from './shareTargetService';

class MockCache {
  private entries = new Map<string, Response>();

  async put(key: string, response: Response): Promise<void> {
    this.entries.set(key, response);
  }

  async match(key: string): Promise<Response | undefined> {
    const res = this.entries.get(key);
    return res ? res.clone() : undefined;
  }
}

class MockCacheStorage {
  caches = new Map<string, MockCache>();

  async has(name: string): Promise<boolean> {
    return this.caches.has(name);
  }

  async open(name: string): Promise<MockCache> {
    let c = this.caches.get(name);
    if (!c) {
      c = new MockCache();
      this.caches.set(name, c);
    }
    return c;
  }

  async delete(name: string): Promise<boolean> {
    return this.caches.delete(name);
  }
}

describe('shareTargetService', () => {
  let mockCaches: MockCacheStorage;
  let originalCaches: CacheStorage | undefined;

  beforeEach(() => {
    mockCaches = new MockCacheStorage();
    originalCaches = globalThis.caches;
    Object.defineProperty(globalThis, 'caches', {
      value: mockCaches,
      configurable: true,
    });
    window.history.replaceState({}, '', '/');
  });

  afterEach(() => {
    if (originalCaches !== undefined) {
      Object.defineProperty(globalThis, 'caches', {
        value: originalCaches,
        configurable: true,
      });
    } else {
      Reflect.deleteProperty(globalThis, 'caches');
    }
    window.history.replaceState({}, '', '/');
    vi.restoreAllMocks();
  });

  it('returns null when neither ?shared=1 nor inbox cache exists', async () => {
    const result = await consumeSharedInbox();
    expect(result).toBeNull();
  });

  it('strips ?shared=1 from URL even when cache is empty', async () => {
    window.history.replaceState({}, '', '/?foo=bar&shared=1#hash');
    const result = await consumeSharedInbox();
    expect(result).toBeNull();
    expect(window.location.search).toBe('?foo=bar');
    expect(window.location.hash).toBe('#hash');
  });

  it('reads shared files and metadata from Cache Storage, cleans up cache, and strips ?shared=1', async () => {
    window.history.replaceState({}, '', '/?shared=1');

    const cache = await mockCaches.open(SHARE_INBOX_CACHE);
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    await cache.put(
      '/__share_inbox__/file-0',
      new Response(pdfBytes, {
        headers: {
          'Content-Type': 'application/pdf',
          'X-Filename': encodeURIComponent('Autumn Leaves.pdf'),
        },
      }),
    );
    await cache.put(
      SHARE_INBOX_MANIFEST_KEY,
      new Response(
        JSON.stringify({
          title: 'Autumn Leaves',
          text: 'Shared chart',
          files: [
            {
              key: '/__share_inbox__/file-0',
              name: 'Autumn Leaves.pdf',
              type: 'application/pdf',
            },
          ],
        }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const payload = await consumeSharedInbox();
    expect(payload).not.toBeNull();
    expect(payload?.title).toBe('Autumn Leaves');
    expect(payload?.text).toBe('Shared chart');
    expect(payload?.files).toHaveLength(1);
    expect(payload?.files[0]).toBeInstanceOf(File);
    expect(payload?.files[0].name).toBe('Autumn Leaves.pdf');
    expect(payload?.files[0].type).toBe('application/pdf');
    expect(payload?.files[0].size).toBe(4);

    // Cache should be deleted and URL param stripped
    expect(await mockCaches.has(SHARE_INBOX_CACHE)).toBe(false);
    expect(window.location.search).toBe('');
  });

  it('consumes inbox cache even if ?shared=1 is not in URL', async () => {
    const cache = await mockCaches.open(SHARE_INBOX_CACHE);
    await cache.put(
      SHARE_INBOX_MANIFEST_KEY,
      new Response(
        JSON.stringify({
          text: 'Check out irealb://Autumn%20Leaves=Kosma=Medium%20Swing=G-=n=T44',
          files: [],
        }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const payload = await consumeSharedInbox();
    expect(payload).not.toBeNull();
    expect(payload?.files).toHaveLength(0);
    expect(extractIrealLink(payload ?? {})).toBe(
      'irealb://Autumn%20Leaves=Kosma=Medium%20Swing=G-=n=T44',
    );
    expect(await mockCaches.has(SHARE_INBOX_CACHE)).toBe(false);
  });

  it('extractIrealLink finds irealb:// and irealbook:// links in url or text', () => {
    expect(extractIrealLink({ url: 'irealb://Song=Composer=Swing=C=n=T44' })).toBe(
      'irealb://Song=Composer=Swing=C=n=T44',
    );
    expect(
      extractIrealLink({ text: 'Here is the chart: irealbook://Song=Composer=Swing=C=n=T44!' }),
    ).toBe('irealbook://Song=Composer=Swing=C=n=T44!');
    expect(extractIrealLink({ text: 'Just some plain text' })).toBeNull();
  });
});
