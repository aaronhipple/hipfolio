import { strFromU8, strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { PdfOutlineItem } from '../../pdf/types';
import {
  asyncUnzip,
  formatDetectedBy,
  hasValidBookmarks,
  MAX_ZIP_DECOMPRESSED_BYTES,
  MAX_ZIP_ENTRIES,
} from './importUtils';

function outlineItem(overrides: Partial<PdfOutlineItem> = {}): PdfOutlineItem {
  return {
    title: 'Tune',
    pageNumber: 1,
    items: [],
    ...overrides,
  };
}

function writeUint32LE(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

function findSignature(bytes: Uint8Array, signature: readonly number[]): number {
  for (let i = 0; i <= bytes.length - signature.length; i += 1) {
    let matches = true;
    for (let j = 0; j < signature.length; j += 1) {
      if (bytes[i + j] !== signature[j]) {
        matches = false;
        break;
      }
    }
    if (matches) return i;
  }
  return -1;
}

describe('hasValidBookmarks', () => {
  it('returns false for an empty outline', () => {
    expect(hasValidBookmarks([])).toBe(false);
  });

  it('returns true for a top-level item with a page number and non-empty title', () => {
    expect(hasValidBookmarks([outlineItem({ title: '  Beatrice  ', pageNumber: 3 })])).toBe(true);
  });

  it('returns true when a nested item is valid', () => {
    const outline = [
      outlineItem({
        title: 'Section',
        pageNumber: null,
        items: [
          outlineItem({ title: 'Empty page', pageNumber: null }),
          outlineItem({ title: 'Nested tune', pageNumber: 2 }),
        ],
      }),
    ];
    expect(hasValidBookmarks(outline)).toBe(true);
  });

  it('returns false for items without a valid page number or non-empty title', () => {
    expect(
      hasValidBookmarks([
        outlineItem({ title: 'Missing page', pageNumber: null }),
        outlineItem({ title: 'Zero page', pageNumber: 0 }),
        outlineItem({ title: 'Negative page', pageNumber: -1 }),
        outlineItem({ title: '', pageNumber: 1 }),
        outlineItem({ title: '   ', pageNumber: 1 }),
      ]),
    ).toBe(false);
  });
});

describe('formatDetectedBy', () => {
  it('maps known detection sources to display labels', () => {
    expect(formatDetectedBy('folder')).toBe('folder');
    expect(formatDetectedBy('filename')).toBe('filename');
    expect(formatDetectedBy('pdf-text')).toBe('pdf text');
    expect(formatDetectedBy('batch')).toBe('batch');
  });

  it('falls back to the raw value or auto', () => {
    expect(formatDetectedBy()).toBe('auto');
    expect(formatDetectedBy('manual')).toBe('manual');
    expect(formatDetectedBy('')).toBe('');
  });
});

describe('asyncUnzip', () => {
  it('extracts a normal zip archive', async () => {
    const zip = zipSync({
      'alpha.txt': strToU8('hello'),
      'nested/beta.txt': strToU8('world'),
    });

    const unzipped = await asyncUnzip(zip);

    expect(strFromU8(unzipped['alpha.txt'])).toBe('hello');
    expect(strFromU8(unzipped['nested/beta.txt'])).toBe('world');
  });

  it('rejects archives above the entry count limit', async () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < MAX_ZIP_ENTRIES + 1; i += 1) {
      files[`file-${i}.txt`] = strToU8(String(i));
    }
    const zip = zipSync(files);

    await expect(asyncUnzip(zip)).rejects.toThrow(
      `ZIP archive exceeds maximum entry count (${MAX_ZIP_ENTRIES}).`,
    );
  });

  it('allows archives at the entry count limit', async () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < MAX_ZIP_ENTRIES; i += 1) {
      files[`file-${i}.txt`] = strToU8(String(i));
    }
    const zip = zipSync(files);

    const unzipped = await asyncUnzip(zip);
    expect(Object.keys(unzipped)).toHaveLength(MAX_ZIP_ENTRIES);
  });

  it('rejects archives above the decompressed size limit', async () => {
    const zip = zipSync({ 'large.bin': new Uint8Array([1, 2, 3, 4]) }, { level: 0 });
    // Patch the declared uncompressed size in the central directory rather than
    // allocating a >250 MB payload; asyncUnzip rejects before reading the data.
    const centralHeaderOffset = findSignature(zip, [0x50, 0x4b, 0x01, 0x02]);
    expect(centralHeaderOffset).toBeGreaterThanOrEqual(0);
    writeUint32LE(zip, centralHeaderOffset + 24, MAX_ZIP_DECOMPRESSED_BYTES + 1);

    await expect(asyncUnzip(zip)).rejects.toThrow(
      'ZIP archive exceeds maximum decompressed size limit (250 MB).',
    );
  });
});
