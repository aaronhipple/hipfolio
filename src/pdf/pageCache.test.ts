import { describe, expect, it } from 'vitest';
import { PageCache } from './pageCache';

describe('PageCache', () => {
  it('respects maxEntries and evicts LRU entries, zeroing canvas dimensions', () => {
    const cache = new PageCache(2);

    const canvas1 = document.createElement('canvas');
    canvas1.width = 100;
    canvas1.height = 200;

    const canvas2 = document.createElement('canvas');
    canvas2.width = 150;
    canvas2.height = 250;

    const canvas3 = document.createElement('canvas');
    canvas3.width = 200;
    canvas3.height = 300;

    cache.set('key-1', canvas1);
    cache.set('key-2', canvas2);

    expect(cache.size).toBe(2);
    expect(cache.has('key-1')).toBe(true);
    expect(cache.has('key-2')).toBe(true);

    // Adding a 3rd entry should evict key-1 (LRU)
    cache.set('key-3', canvas3);

    expect(cache.size).toBe(2);
    expect(cache.has('key-1')).toBe(false);
    expect(cache.has('key-2')).toBe(true);
    expect(cache.has('key-3')).toBe(true);

    // Verify evicted canvas dimensions are zeroed out (GPU memory release)
    expect(canvas1.width).toBe(0);
    expect(canvas1.height).toBe(0);
  });

  it('bumps recency on get() so recently accessed items are not evicted', () => {
    const cache = new PageCache(2);

    const canvas1 = document.createElement('canvas');
    const canvas2 = document.createElement('canvas');
    const canvas3 = document.createElement('canvas');

    cache.set('key-1', canvas1);
    cache.set('key-2', canvas2);

    // Access key-1, making key-2 the least recently used
    const retrieved = cache.get('key-1');
    expect(retrieved).toBe(canvas1);

    // Add key-3, should evict key-2 instead of key-1
    cache.set('key-3', canvas3);

    expect(cache.has('key-1')).toBe(true);
    expect(cache.has('key-2')).toBe(false);
    expect(cache.has('key-3')).toBe(true);
    expect(canvas2.width).toBe(0);
    expect(canvas2.height).toBe(0);
  });

  it('evicts entries by prefix and zeros dimensions', () => {
    const cache = new PageCache(5);

    const c1 = document.createElement('canvas');
    const c2 = document.createElement('canvas');
    const c3 = document.createElement('canvas');
    c3.width = 300;

    cache.set('pdfA:1:100', c1);
    cache.set('pdfA:2:100', c2);
    cache.set('pdfB:1:100', c3);

    expect(cache.size).toBe(3);

    cache.evictByPrefix('pdfA');

    expect(cache.size).toBe(1);
    expect(cache.has('pdfA:1:100')).toBe(false);
    expect(cache.has('pdfA:2:100')).toBe(false);
    expect(cache.has('pdfB:1:100')).toBe(true);

    expect(c1.width).toBe(0);
    expect(c2.width).toBe(0);
    expect(c3.width).toBe(300); // unaffected
  });

  it('clears all entries and zeroes canvas dimensions', () => {
    const cache = new PageCache(3);

    const c1 = document.createElement('canvas');
    c1.width = 100;
    const c2 = document.createElement('canvas');
    c2.width = 200;

    cache.set('k1', c1);
    cache.set('k2', c2);

    expect(cache.size).toBe(2);

    cache.clear();

    expect(cache.size).toBe(0);
    expect(c1.width).toBe(0);
    expect(c1.height).toBe(0);
    expect(c2.width).toBe(0);
    expect(c2.height).toBe(0);
  });
});
