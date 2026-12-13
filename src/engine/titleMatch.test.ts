import { describe, expect, it } from 'vitest';
import { normalizeFilenameKey, titleSimilarity } from './titleMatch';

describe('titleMatch', () => {
  it('normalizes filenames regardless of separator or date noise', () => {
    const key1 = normalizeFilenameKey('set_dec 2026.pdf');
    const key2 = normalizeFilenameKey('set-dec-2026.pdf');
    expect(key1).toBe(key2);
  });

  it('computes high title similarity for version variants and low for unrelated titles', () => {
    const simVariant = titleSimilarity('Autumn Leaves v2.pdf', 'Autumn Leaves.pdf');
    expect(simVariant).toBeGreaterThan(0.8);

    const simUnrelated = titleSimilarity('Autumn Leaves.pdf', 'Giant Steps.pdf');
    expect(simUnrelated).toBeLessThan(0.4);
  });
});
