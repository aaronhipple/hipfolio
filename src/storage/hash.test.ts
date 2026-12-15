import { describe, expect, it } from 'vitest';
import { StreamingSha256, sha256Hex } from './hash';

describe('StreamingSha256', () => {
  it('matches Web Crypto sha256Hex across boundary lengths and arbitrary chunk splits', async () => {
    const lengths = [0, 1, 55, 56, 57, 63, 64, 65, 127, 128, 129, 1024, 131_077];

    for (const len of lengths) {
      const data = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        data[i] = (i * 131 + 17) & 0xff;
      }

      const expected = await sha256Hex(data);

      // Feed in irregular chunk sizes (7, 19, 64, 4096 bytes)
      const hasher = new StreamingSha256();
      const stepSizes = [7, 19, 64, 4096];
      let offset = 0;
      let stepIdx = 0;
      while (offset < data.byteLength) {
        const size = stepSizes[stepIdx++ % stepSizes.length];
        const end = Math.min(offset + size, data.byteLength);
        hasher.update(data.subarray(offset, end));
        offset = end;
      }

      expect(hasher.digestHex()).toBe(expected);
    }
  });
});
