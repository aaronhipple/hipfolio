import { deflateSync, strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type BlobStore, IdbBlobStore } from '../storage/blobStore';
import { createDb } from '../storage/db';
import { sha256Hex } from '../storage/hash';
import { importBundle, inspectBundle } from './bundleService';
import { readBundleZipPreview, readRestoreZipIndex } from './bundleZipPreview';
import {
  RESTORE_CHUNK_BYTES,
  type RestoreRangeSource,
  readRestoreRange,
  restoreRangeSource,
} from './restore/archive/ranges';

const FIXED_TIME = Date.UTC(2026, 0, 1);
const PDF_ID = 'a'.repeat(64);
const PDF_NAME = `blobs/${PDF_ID}.bin`;
const EOCD_BYTES = 22;
const MAX_EOCD_SEARCH_BYTES = 22 + 0xffff;

interface ReadRange {
  start: number;
  end: number;
}

interface ArchiveOptions {
  zip64?: boolean;
  localZip64?: boolean;
  zip64Placeholders?: boolean;
  descriptor?: boolean;
  descriptorSignature?: boolean;
  descriptorBits?: 32 | 64;
  footerless?: boolean;
  manifestMethod?: 0 | 8;
  comment?: string;
  pdfSize?: number;
  manifestPadding?: number;
}

interface BuiltArchive {
  bytes: Uint8Array;
  manifestJson: string;
  pdfBytes: Uint8Array;
  payloadRanges: Record<string, ReadRange>;
  centralOffset: number;
  eocdOffset: number;
  zip64EocdOffset: number | null;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function setUint64(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value >>> 0, true);
  view.setUint32(offset + 4, Math.floor(value / 0x100000000), true);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

function makeZip64Extra(values: number[]): Uint8Array {
  const extra = new Uint8Array(4 + values.length * 8);
  const view = new DataView(extra.buffer);
  view.setUint16(0, 0x0001, true);
  view.setUint16(2, values.length * 8, true);
  values.forEach((value, index) => {
    setUint64(view, 4 + index * 8, value);
  });
  return extra;
}

function makeManifest(pdfId = PDF_ID, byteSize: number): string {
  return JSON.stringify({
    schemaVersion: 1,
    exportedAt: FIXED_TIME,
    scope: 'full',
    bundleKind: 'full-backup',
    bundleLabel: 'Synthetic ZIP preview',
    includesPdfBlobs: true,
    books: [],
    pdfFiles: [
      {
        id: pdfId,
        filename: 'synthetic.pdf',
        pageCount: 1,
        byteSize,
        kind: 'standalone',
        writtenFor: 'C',
        createdAt: FIXED_TIME,
      },
    ],
    songs: [],
    charts: [],
    projects: [],
    setlists: [],
    audioTracks: [],
    annotations: [],
  });
}

function makePdf(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.fill(0x5a);
  bytes.set(strToU8('%PDF-1.4\n% deterministic synthetic preview payload\n'), 0);
  return bytes;
}

function buildArchive(options: ArchiveOptions = {}): BuiltArchive {
  const zip64 = options.zip64 ?? false;
  const localZip64 = options.localZip64 ?? zip64;
  const zip64Placeholders = options.zip64Placeholders ?? false;
  const descriptor = options.descriptor ?? false;
  const pdfBytes = makePdf(options.pdfSize ?? 256 * 1024);
  const manifestJson =
    makeManifest(PDF_ID, pdfBytes.byteLength) + ' '.repeat(options.manifestPadding ?? 0);
  const entries = [
    {
      name: 'manifest.json',
      data: strToU8(manifestJson),
      method: options.manifestMethod ?? 0,
    },
    { name: PDF_NAME, data: pdfBytes, method: 0 },
  ] as const;
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  const payloadRanges: Record<string, ReadRange> = {};
  const centralMeta: Array<{
    nameBytes: Uint8Array;
    flags: number;
    method: number;
    crc: number;
    compressedSize: number;
    uncompressedSize: number;
    localOffset: number;
  }> = [];
  let offset = 0;
  const append = (parts: Uint8Array[], part: Uint8Array): void => {
    parts.push(part);
    offset += part.byteLength;
  };

  for (const entry of entries) {
    const nameBytes = strToU8(entry.name);
    const compressed = entry.method === 8 ? deflateSync(entry.data) : entry.data;
    const crc = crc32(entry.data);
    const localOffset = offset;
    const flags = 0x0800 | (descriptor ? 0x0008 : 0);
    const localExtra = localZip64
      ? makeZip64Extra(zip64Placeholders ? [0, 0] : [entry.data.byteLength, compressed.byteLength])
      : new Uint8Array(0);
    const descriptorPlaceholderSize = localZip64 && zip64Placeholders ? 0xffffffff : 0;
    const local = new Uint8Array(30 + nameBytes.byteLength + localExtra.byteLength);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, localZip64 ? 45 : 20, true);
    localView.setUint16(6, flags, true);
    localView.setUint16(8, entry.method, true);
    localView.setUint16(12, 0x0021, true);
    localView.setUint32(14, descriptor ? 0 : crc, true);
    localView.setUint32(
      18,
      descriptor ? descriptorPlaceholderSize : localZip64 ? 0xffffffff : compressed.byteLength,
      true,
    );
    localView.setUint32(
      22,
      descriptor ? descriptorPlaceholderSize : localZip64 ? 0xffffffff : entry.data.byteLength,
      true,
    );
    localView.setUint16(26, nameBytes.byteLength, true);
    localView.setUint16(28, localExtra.byteLength, true);
    local.set(nameBytes, 30);
    local.set(localExtra, 30 + nameBytes.byteLength);
    append(localParts, local);
    const payloadStart = offset;
    append(localParts, compressed);
    payloadRanges[entry.name] = { start: payloadStart, end: offset };
    if (descriptor) {
      const descriptorBits = options.descriptorBits ?? (localZip64 ? 64 : 32);
      const descriptorSigned = options.descriptorSignature ?? true;
      const dataDescriptor = new Uint8Array(
        (descriptorBits === 64 ? 20 : 12) + (descriptorSigned ? 4 : 0),
      );
      const descriptorView = new DataView(dataDescriptor.buffer);
      let descriptorCursor = 0;
      if (descriptorSigned) {
        descriptorView.setUint32(0, 0x08074b50, true);
        descriptorCursor = 4;
      }
      descriptorView.setUint32(descriptorCursor, crc, true);
      descriptorCursor += 4;
      if (descriptorBits === 64) {
        setUint64(descriptorView, descriptorCursor, compressed.byteLength);
        descriptorCursor += 8;
        setUint64(descriptorView, descriptorCursor, entry.data.byteLength);
      } else {
        descriptorView.setUint32(descriptorCursor, compressed.byteLength, true);
        descriptorCursor += 4;
        descriptorView.setUint32(descriptorCursor, entry.data.byteLength, true);
      }
      append(localParts, dataDescriptor);
    }
    centralMeta.push({
      nameBytes,
      flags,
      method: entry.method,
      crc,
      compressedSize: compressed.byteLength,
      uncompressedSize: entry.data.byteLength,
      localOffset,
    });
  }

  const centralOffset = offset;
  if (options.footerless) {
    return {
      bytes: concat(localParts),
      manifestJson,
      pdfBytes,
      payloadRanges,
      centralOffset,
      eocdOffset: -1,
      zip64EocdOffset: null,
    };
  }

  for (const meta of centralMeta) {
    const extra = zip64
      ? makeZip64Extra([meta.uncompressedSize, meta.compressedSize, meta.localOffset])
      : new Uint8Array(0);
    const central = new Uint8Array(46 + meta.nameBytes.byteLength + extra.byteLength);
    const view = new DataView(central.buffer);
    view.setUint32(0, 0x02014b50, true);
    view.setUint16(4, zip64 ? 45 : 20, true);
    view.setUint16(6, zip64 ? 45 : 20, true);
    view.setUint16(8, meta.flags, true);
    view.setUint16(10, meta.method, true);
    view.setUint16(14, 0x0021, true);
    view.setUint32(16, meta.crc, true);
    view.setUint32(20, zip64 ? 0xffffffff : meta.compressedSize, true);
    view.setUint32(24, zip64 ? 0xffffffff : meta.uncompressedSize, true);
    view.setUint16(28, meta.nameBytes.byteLength, true);
    view.setUint16(30, extra.byteLength, true);
    view.setUint32(42, zip64 ? 0xffffffff : meta.localOffset, true);
    central.set(meta.nameBytes, 46);
    central.set(extra, 46 + meta.nameBytes.byteLength);
    append(centralParts, central);
  }
  const centralSize = offset - centralOffset;
  const endingParts: Uint8Array[] = [];
  let zip64EocdOffset: number | null = null;
  if (zip64) {
    zip64EocdOffset = offset;
    const record = new Uint8Array(56);
    const view = new DataView(record.buffer);
    view.setUint32(0, 0x06064b50, true);
    setUint64(view, 4, 44);
    view.setUint16(12, 45, true);
    view.setUint16(14, 45, true);
    setUint64(view, 24, entries.length);
    setUint64(view, 32, entries.length);
    setUint64(view, 40, centralSize);
    setUint64(view, 48, centralOffset);
    append(endingParts, record);

    const locator = new Uint8Array(20);
    const locatorView = new DataView(locator.buffer);
    locatorView.setUint32(0, 0x07064b50, true);
    setUint64(locatorView, 8, zip64EocdOffset);
    locatorView.setUint32(16, 1, true);
    append(endingParts, locator);
  }

  const eocdOffset = offset;
  const commentBytes = strToU8(options.comment ?? '');
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, zip64 ? 0xffff : entries.length, true);
  eocdView.setUint16(10, zip64 ? 0xffff : entries.length, true);
  eocdView.setUint32(12, zip64 ? 0xffffffff : centralSize, true);
  eocdView.setUint32(16, zip64 ? 0xffffffff : centralOffset, true);
  eocdView.setUint16(20, commentBytes.byteLength, true);
  append(endingParts, eocd);

  return {
    bytes: concat([...localParts, ...centralParts, ...endingParts, commentBytes]),
    manifestJson,
    pdfBytes,
    payloadRanges,
    centralOffset,
    eocdOffset,
    zip64EocdOffset,
  };
}

function readOnlyStore(): BlobStore {
  const unexpectedWrite = async (): Promise<never> => {
    throw new Error('Preview attempted a blob-store write');
  };
  return {
    put: unexpectedWrite,
    putBlob: unexpectedWrite,
    get: async () => null,
    getBlob: async () => null,
    has: async () => false,
    delete: unexpectedWrite,
    listHashes: async () => [],
    clear: unexpectedWrite,
  };
}

function guardSlices(blob: Blob): ReadRange[] {
  const ranges: ReadRange[] = [];
  vi.spyOn(blob, 'stream').mockImplementation(() => {
    throw new Error('Valid ZIP preview attempted to stream the Blob');
  });
  const originalSlice = blob.slice.bind(blob);
  vi.spyOn(blob, 'slice').mockImplementation(
    (start?: number, end?: number, contentType?: string) => {
      ranges.push({ start: start ?? 0, end: end ?? blob.size });
      return originalSlice(start, end, contentType);
    },
  );
  return ranges;
}

function expectNoPayloadRead(ranges: ReadRange[], payload: ReadRange): void {
  for (const range of ranges) {
    expect(range.end <= payload.start || range.start >= payload.end).toBe(true);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('bundleZipPreview', () => {
  it('previews ZIP32 STORE through real Blob slices without reading PDF payload', async () => {
    const archive = buildArchive();
    const blob = new Blob([archive.bytes as BlobPart]);
    const ranges = guardSlices(blob);

    const inspection = await inspectBundle(blob, { blobStore: readOnlyStore() });

    expect(inspection.counts.pdfFiles).toBe(1);
    expect(inspection.embeddedBlobCount).toBe(1);
    expect(inspection.embeddedBlobBytes).toBe(archive.pdfBytes.byteLength);
    expect(inspection.missingLocalPdfFilenames).toEqual([]);
    expect(ranges[0]).toEqual({ start: 0, end: 2 });
    expect(ranges[1]).toEqual({
      start: archive.bytes.byteLength - 22,
      end: archive.bytes.byteLength,
    });
    expectNoPayloadRead(ranges, archive.payloadRanges[PDF_NAME]);
  });

  it('previews forced ZIP64 and DEFLATE manifest without reading PDF payload', async () => {
    const archive = buildArchive({ zip64: true, manifestMethod: 8 });
    const blob = new Blob([archive.bytes as BlobPart]);
    const ranges = guardSlices(blob);

    const inspection = await inspectBundle(blob, { blobStore: readOnlyStore() });

    expect(inspection.bundleLabel).toBe('Synthetic ZIP preview');
    expect(inspection.embeddedBlobBytes).toBe(archive.pdfBytes.byteLength);
    expect(ranges.some((range) => range.end - range.start === 56)).toBe(true);
    expect(ranges.some((range) => range.end - range.start === 20)).toBe(true);
    expectNoPayloadRead(ranges, archive.payloadRanges[PDF_NAME]);
  });

  it('uses central directory sizes for legacy data descriptors with Uint8Array input', async () => {
    const archive = buildArchive({ descriptor: true, manifestMethod: 8 });

    const preview = await readBundleZipPreview(archive.bytes);

    expect(preview.manifestText).toBe(archive.manifestJson);
    expect(preview.embeddedBlobIds).toEqual(new Set([PDF_ID]));
    expect(preview.embeddedBlobBytes).toBe(archive.pdfBytes.byteLength);
  });

  it('searches only the bounded 65,557-byte tail for a maximum-length EOCD comment', async () => {
    const archive = buildArchive({ comment: 'x'.repeat(0xffff), pdfSize: 1024 });
    const blob = new Blob([archive.bytes as BlobPart]);
    const ranges = guardSlices(blob);

    const preview = await readBundleZipPreview(blob);

    expect(preview.manifestText).not.toBeNull();
    expect(ranges).toContainEqual({
      start: archive.bytes.byteLength - MAX_EOCD_SEARCH_BYTES,
      end: archive.bytes.byteLength,
    });
    expect(ranges.some((range) => range.end - range.start > MAX_EOCD_SEARCH_BYTES)).toBe(false);
    expect(ranges.some((range) => range.start === 0 && range.end === blob.size)).toBe(false);
    expectNoPayloadRead(ranges, archive.payloadRanges[PDF_NAME]);
  });

  it.each([false, true])(
    'rejects a malformed directory without streaming fallback (ZIP64: %s)',
    async (zip64) => {
      const archive = buildArchive({ zip64 });
      const view = new DataView(
        archive.bytes.buffer,
        archive.bytes.byteOffset,
        archive.bytes.byteLength,
      );
      const directoryOffsetField = zip64
        ? (archive.zip64EocdOffset ?? 0) + 48
        : archive.eocdOffset + 16;
      view.setUint32(directoryOffsetField, archive.bytes.byteLength, true);
      if (zip64) view.setUint32(directoryOffsetField + 4, 0, true);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await expect(inspectBundle(archive.bytes, { blobStore: readOnlyStore() })).rejects.toThrow(
        /central directory/i,
      );
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('handles a manifest over 16 MiB without reading PDF payloads', async () => {
    const archive = buildArchive({ manifestMethod: 8, manifestPadding: 16 * 1024 * 1024 });
    const blob = new Blob([archive.bytes as BlobPart]);
    const ranges = guardSlices(blob);
    const counts = (await inspectBundle(blob, { blobStore: readOnlyStore() })).counts;
    expect(counts.pdfFiles).toBe(1);
    expectNoPayloadRead(ranges, archive.payloadRanges[PDF_NAME]);
  });

  it('rejects a declared manifest length that does not match actual decoded bytes', async () => {
    const archive = buildArchive({ manifestMethod: 8 });
    const view = new DataView(
      archive.bytes.buffer,
      archive.bytes.byteOffset,
      archive.bytes.byteLength,
    );
    view.setUint32(archive.centralOffset + 24, 16 * 1024 * 1024 + 1, true);

    await expect(readBundleZipPreview(archive.bytes)).rejects.toThrow(/output size/i);
  });

  it('does not use streaming fallback for a truncated ordinary directory', async () => {
    const archive = buildArchive();
    const truncated = archive.bytes.subarray(0, archive.eocdOffset + 10);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(inspectBundle(truncated, { blobStore: readOnlyStore() })).rejects.toThrow(
      /EOCD|directory|local header/i,
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('uses explicit full-streaming fallback for a known-size footerless local stream', async () => {
    const archive = buildArchive({ footerless: true, manifestMethod: 8 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const inspection = await inspectBundle(archive.bytes, { blobStore: readOnlyStore() });

    expect(inspection.bundleLabel).toBe('Synthetic ZIP preview');
    expect(inspection.embeddedBlobCount).toBe(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/full-streaming fallback/i));
  });

  it('rejects footerless descriptor streams instead of risking a malformed-directory fallback', async () => {
    const archive = buildArchive({ footerless: true, descriptor: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(inspectBundle(archive.bytes, { blobStore: readOnlyStore() })).rejects.toThrow(
      /data descriptors/i,
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves direct ZIP import behavior intact', async () => {
    const db = createDb('test-bundle-zip-preview-direct-import');
    await db.delete();
    await db.open();
    try {
      const store = new IdbBlobStore(db);
      const pdfBytes = makePdf(4096);
      const pdfId = await sha256Hex(pdfBytes);
      const archive = zipSync({
        'manifest.json': strToU8(makeManifest(pdfId, pdfBytes.byteLength)),
        [`blobs/${pdfId}.bin`]: pdfBytes,
      });

      const result = await importBundle(archive, { db, blobStore: store });

      expect(result.importedBlobs).toBe(1);
      expect(result.missingPdfCount).toBe(0);
      expect(await store.get(pdfId)).toEqual(pdfBytes);
      expect(await db.pdfFiles.get(pdfId)).toMatchObject({ filename: 'synthetic.pdf' });
    } finally {
      await db.delete();
    }
  });

  function centralEntryOffset(bytes: Uint8Array, centralOffset: number, ordinal: number): number {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let cursor = centralOffset;
    for (let index = 0; index < ordinal; index++) {
      const nameLength = view.getUint16(cursor + 28, true);
      const extraLength = view.getUint16(cursor + 30, true);
      const commentLength = view.getUint16(cursor + 32, true);
      cursor += 46 + nameLength + extraLength + commentLength;
    }
    return cursor;
  }

  function localHeaderOffsetForPdf(archive: BuiltArchive): number {
    return archive.payloadRanges[PDF_NAME].start - 30 - strToU8(PDF_NAME).byteLength;
  }

  describe('restore archive structural index', () => {
    it('indexes archives produced by fflate zipSync', async () => {
      const archive = zipSync({
        'manifest.json': strToU8('{}'),
        [PDF_NAME]: makePdf(2048),
      });
      const entries = await readRestoreZipIndex(restoreRangeSource(archive));
      expect(entries.map((entry) => entry.name)).toEqual(['manifest.json', PDF_NAME]);
      expect(entries[0].method).toBe(8);
      expect(entries[1].method).toBe(8);
      expect(entries[1].uncompressedSize).toBe(2048);
    });

    it('reads exact capped ranges from Blob and Uint8Array sources', async () => {
      const bytes = new Uint8Array(RESTORE_CHUNK_BYTES + 16);
      for (let index = 0; index < bytes.byteLength; index++) bytes[index] = index & 0xff;
      for (const input of [bytes, new Blob([bytes as BlobPart])]) {
        const source = restoreRangeSource(input);
        expect(source.size).toBe(bytes.byteLength);
        expect(await readRestoreRange(source, 7, 13)).toEqual(bytes.subarray(7, 20));
        expect(await readRestoreRange(source, 0, RESTORE_CHUNK_BYTES)).toHaveLength(
          RESTORE_CHUNK_BYTES,
        );
        await expect(readRestoreRange(source, 0, RESTORE_CHUNK_BYTES + 1)).rejects.toThrow(
          /cap|exceed/i,
        );
        await expect(readRestoreRange(source, bytes.byteLength - 4, 8)).rejects.toThrow(
          /out-of-bounds|truncated/i,
        );
        await expect(readRestoreRange(source, -1, 2)).rejects.toThrow(/safe|negative|offset/i);
      }
      const shortSource: RestoreRangeSource = {
        size: 10,
        read: async () => new Uint8Array(3),
      };
      await expect(readRestoreRange(shortSource, 0, 5)).rejects.toThrow(/short read/i);
    });

    it.each([
      ['ZIP32 STORE', {}],
      ['ZIP64 DEFLATE manifest', { zip64: true, manifestMethod: 8 as const }],
    ])('indexes %s without reading payloads or overlapping reads', async (_label, options) => {
      const archive = buildArchive({ ...options, pdfSize: 4096 });
      const base = restoreRangeSource(new Blob([archive.bytes as BlobPart]));
      let outstanding = 0;
      let maxOutstanding = 0;
      let maxRange = 0;
      const source: RestoreRangeSource = {
        size: base.size,
        read: async (offset, length) => {
          outstanding++;
          maxOutstanding = Math.max(maxOutstanding, outstanding);
          maxRange = Math.max(maxRange, length);
          try {
            return await base.read(offset, length);
          } finally {
            outstanding--;
          }
        },
      };
      const entries = await readRestoreZipIndex(source);
      expect(entries.map((entry) => entry.name)).toEqual(['manifest.json', PDF_NAME]);
      expect(entries[0].localHeaderOffset).toBe(0);
      expect(entries[0].dataOffset).toBe(archive.payloadRanges['manifest.json'].start);
      expect(entries[1].dataOffset).toBe(archive.payloadRanges[PDF_NAME].start);
      expect(entries[1].uncompressedSize).toBe(archive.pdfBytes.byteLength);
      expect(entries[1].compressedSize).toBe(archive.pdfBytes.byteLength);
      expect(entries[1].crc32).toBe(crc32(archive.pdfBytes));
      expect(entries[1].flags).toBe(0x0800);
      expect(entries[1].method).toBe(0);
      expect(maxOutstanding).toBe(1);
      expect(maxRange).toBeLessThanOrEqual(RESTORE_CHUNK_BYTES);
    });

    it.each([
      ['signed 32-bit', { descriptor: true }],
      ['unsigned 32-bit', { descriptor: true, descriptorSignature: false }],
      ['signed 64-bit ZIP64', { descriptor: true, zip64: true }],
      ['unsigned 64-bit ZIP64', { descriptor: true, zip64: true, descriptorSignature: false }],
    ])(
      'accepts %s data descriptors bounded by the next header or directory',
      async (_label, options) => {
        const archive = buildArchive({ ...options, pdfSize: 2048 });
        const entries = await readRestoreZipIndex(restoreRangeSource(archive.bytes));
        expect(entries.map((entry) => entry.name)).toEqual(['manifest.json', PDF_NAME]);
        expect(entries[1].dataOffset).toBe(archive.payloadRanges[PDF_NAME].start);
        expect(entries[1].compressedSize).toBe(archive.pdfBytes.byteLength);
      },
    );

    it('rejects a conflicting data descriptor and invalid descriptor length', async () => {
      const archive = buildArchive({ descriptor: true, pdfSize: 1024 });
      const bytes = archive.bytes.slice();
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const descriptorOffset = archive.payloadRanges[PDF_NAME].end;
      view.setUint32(descriptorOffset + 4, (crc32(archive.pdfBytes) + 1) >>> 0, true);
      await expect(readRestoreZipIndex(restoreRangeSource(bytes))).rejects.toThrow(/descriptor/i);
    });

    it('rejects local and central header name, flags, method, CRC and size conflicts', async () => {
      const archive = buildArchive({ pdfSize: 1024 });
      const pdfLocal = localHeaderOffsetForPdf(archive);
      const mutate = (change: (view: DataView, bytes: Uint8Array) => void): Uint8Array => {
        const bytes = archive.bytes.slice();
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        change(view, bytes);
        return bytes;
      };
      await expect(
        readRestoreZipIndex(
          restoreRangeSource(
            mutate((_view, bytes) => {
              bytes[pdfLocal + 30] = bytes[pdfLocal + 30] ^ 0x01;
            }),
          ),
        ),
      ).rejects.toThrow(/filename|name/i);
      await expect(
        readRestoreZipIndex(
          restoreRangeSource(mutate((view) => view.setUint16(pdfLocal + 6, 0x0802, true))),
        ),
      ).rejects.toThrow(/flags/i);
      await expect(
        readRestoreZipIndex(
          restoreRangeSource(mutate((view) => view.setUint16(pdfLocal + 8, 8, true))),
        ),
      ).rejects.toThrow(/method/i);
      await expect(
        readRestoreZipIndex(
          restoreRangeSource(
            mutate((view) =>
              view.setUint32(pdfLocal + 14, (crc32(archive.pdfBytes) + 1) >>> 0, true),
            ),
          ),
        ),
      ).rejects.toThrow(/crc/i);
      await expect(
        readRestoreZipIndex(
          restoreRangeSource(mutate((view) => view.setUint32(pdfLocal + 18, 1, true))),
        ),
      ).rejects.toThrow(/size/i);
    });

    it('rejects overlapping entries, gaps/hidden entries, and ZIP64 inconsistencies', async () => {
      const archive = buildArchive({ pdfSize: 1024 });
      const secondCentral = centralEntryOffset(archive.bytes, archive.centralOffset, 1);
      const overlap = archive.bytes.slice();
      const overlapView = new DataView(overlap.buffer, overlap.byteOffset, overlap.byteLength);
      overlapView.setUint32(secondCentral + 42, 0, true);
      await expect(readRestoreZipIndex(restoreRangeSource(overlap))).rejects.toThrow(/overlap/i);

      // Insert unexplained bytes (including a hidden local header signature) before the
      // central directory and update EOCD to point at its shifted location.
      const gap = new Uint8Array(30);
      gap[0] = 0x50;
      gap[1] = 0x4b;
      gap[2] = 0x03;
      gap[3] = 0x04;
      const withGap = concat([
        archive.bytes.subarray(0, archive.centralOffset),
        gap,
        archive.bytes.subarray(archive.centralOffset),
      ]);
      const shiftedEocd = archive.eocdOffset + gap.byteLength;
      const gapView = new DataView(withGap.buffer, withGap.byteOffset, withGap.byteLength);
      gapView.setUint32(shiftedEocd + 16, archive.centralOffset + gap.byteLength, true);
      await expect(readRestoreZipIndex(restoreRangeSource(withGap))).rejects.toThrow(
        /gap|hole|hidden/i,
      );

      const zip64 = buildArchive({ zip64: true, pdfSize: 1024 });
      const zip64Bytes = zip64.bytes.slice();
      const zip64View = new DataView(
        zip64Bytes.buffer,
        zip64Bytes.byteOffset,
        zip64Bytes.byteLength,
      );
      const zip64CountOffset = (zip64.zip64EocdOffset ?? 0) + 32;
      setUint64(zip64View, zip64CountOffset, 3);
      await expect(readRestoreZipIndex(restoreRangeSource(zip64Bytes))).rejects.toThrow(/ZIP64/i);
    });

    it('accepts known-size footerless streams without payload reads and rejects descriptor streams', async () => {
      const archive = buildArchive({
        footerless: true,
        manifestMethod: 8,
        pdfSize: 1024,
      });
      const blob = new Blob([archive.bytes as BlobPart]);
      const ranges = guardSlices(blob);
      const entries = await readRestoreZipIndex(restoreRangeSource(blob));
      expect(entries.map((entry) => entry.name)).toEqual(['manifest.json', PDF_NAME]);
      expect(entries[1].dataOffset).toBe(archive.payloadRanges[PDF_NAME].start);
      expectNoPayloadRead(ranges, archive.payloadRanges[PDF_NAME]);
      expectNoPayloadRead(ranges, archive.payloadRanges['manifest.json']);

      const descriptorArchive = buildArchive({
        footerless: true,
        descriptor: true,
        pdfSize: 1024,
      });
      await expect(
        readRestoreZipIndex(restoreRangeSource(descriptorArchive.bytes)),
      ).rejects.toThrow(/data descriptors/i);
    });

    it('accepts force_zip64 local ZIP64 sizes with ordinary central directory records', async () => {
      const archive = buildArchive({ localZip64: true, manifestMethod: 8, pdfSize: 2048 });
      const entries = await readRestoreZipIndex(restoreRangeSource(archive.bytes));
      expect(entries.map((entry) => entry.name)).toEqual(['manifest.json', PDF_NAME]);
      expect(entries[1].compressedSize).toBe(archive.pdfBytes.byteLength);
      expect(entries[1].uncompressedSize).toBe(archive.pdfBytes.byteLength);
      expect(entries[1].dataOffset).toBe(archive.payloadRanges[PDF_NAME].start);
    });

    it('allows streaming ZIP64 zero placeholders only with a validated 64-bit descriptor', async () => {
      const archive = buildArchive({
        descriptor: true,
        localZip64: true,
        zip64Placeholders: true,
        pdfSize: 2048,
      });
      const entries = await readRestoreZipIndex(restoreRangeSource(archive.bytes));
      expect(entries[1].compressedSize).toBe(archive.pdfBytes.byteLength);
      expect(entries[1].uncompressedSize).toBe(archive.pdfBytes.byteLength);
      expect(entries[1].dataOffset).toBe(archive.payloadRanges[PDF_NAME].start);

      const missingDescriptor = buildArchive({
        localZip64: true,
        zip64Placeholders: true,
        pdfSize: 1024,
      });
      await expect(
        readRestoreZipIndex(restoreRangeSource(missingDescriptor.bytes)),
      ).rejects.toThrow(/size/i);

      const badDescriptor = archive.bytes.slice();
      const badView = new DataView(
        badDescriptor.buffer,
        badDescriptor.byteOffset,
        badDescriptor.byteLength,
      );
      badView.setUint32(
        archive.payloadRanges[PDF_NAME].end + 4,
        (crc32(archive.pdfBytes) + 1) >>> 0,
        true,
      );
      await expect(readRestoreZipIndex(restoreRangeSource(badDescriptor))).rejects.toThrow(
        /descriptor/i,
      );
    });

    it('derives data descriptor width from the local header even when central sizes fit', async () => {
      const narrow = buildArchive({
        descriptor: true,
        localZip64: true,
        zip64Placeholders: true,
        descriptorBits: 32,
        pdfSize: 1024,
      });
      await expect(readRestoreZipIndex(restoreRangeSource(narrow.bytes))).rejects.toThrow(
        /descriptor/i,
      );

      const wide = buildArchive({ descriptor: true, descriptorBits: 64, pdfSize: 1024 });
      await expect(readRestoreZipIndex(restoreRangeSource(wide.bytes))).rejects.toThrow(
        /descriptor/i,
      );
    });

    it('validates a present ZIP64 locator when classic EOCD fields fit', async () => {
      const archive = buildArchive({ zip64: true, pdfSize: 1024 });
      const bytes = archive.bytes.slice();
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const centralSize = (archive.zip64EocdOffset ?? 0) - archive.centralOffset;
      view.setUint16(archive.eocdOffset + 8, 2, true);
      view.setUint16(archive.eocdOffset + 10, 2, true);
      view.setUint32(archive.eocdOffset + 12, centralSize, true);
      view.setUint32(archive.eocdOffset + 16, archive.centralOffset, true);
      const entries = await readRestoreZipIndex(restoreRangeSource(bytes));
      expect(entries.map((entry) => entry.name)).toEqual(['manifest.json', PDF_NAME]);

      const multiDisk = bytes.slice();
      const multiDiskView = new DataView(
        multiDisk.buffer,
        multiDisk.byteOffset,
        multiDisk.byteLength,
      );
      multiDiskView.setUint32(archive.eocdOffset - 20 + 4, 1, true);
      await expect(readRestoreZipIndex(restoreRangeSource(multiDisk))).rejects.toThrow(/ZIP64/i);

      const countMismatch = bytes.slice();
      const mismatchView = new DataView(
        countMismatch.buffer,
        countMismatch.byteOffset,
        countMismatch.byteLength,
      );
      mismatchView.setUint16(archive.eocdOffset + 8, 3, true);
      mismatchView.setUint16(archive.eocdOffset + 10, 3, true);
      await expect(readRestoreZipIndex(restoreRangeSource(countMismatch))).rejects.toThrow(
        /ZIP64/i,
      );
    });

    it.each([false, true])(
      'searches commented EOCD backwards in bounded reads without touching payloads (ZIP64: %s)',
      async (zip64) => {
        const archive = buildArchive({
          zip64,
          comment: 'c'.repeat(256),
          manifestMethod: 8,
          pdfSize: 1024,
        });
        const blob = new Blob([archive.bytes as BlobPart]);
        const ranges = guardSlices(blob);
        const entries = await readRestoreZipIndex(restoreRangeSource(blob));
        expect(entries.map((entry) => entry.name)).toEqual(['manifest.json', PDF_NAME]);
        expect(ranges.some((range) => range.start === 0 && range.end === blob.size)).toBe(false);
        expectNoPayloadRead(ranges, archive.payloadRanges[PDF_NAME]);
        expectNoPayloadRead(ranges, archive.payloadRanges['manifest.json']);
      },
    );

    it('finds the real footer behind an EOCD-like suffix in the archive comment', async () => {
      const archive = buildArchive({ comment: 'x'.repeat(80), pdfSize: 1024 });
      const bytes = archive.bytes.slice();
      const fakeOffset = bytes.byteLength - EOCD_BYTES;
      bytes.set(bytes.subarray(archive.eocdOffset, archive.eocdOffset + 20), fakeOffset);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      view.setUint16(fakeOffset + 20, 0, true);
      const entries = await readRestoreZipIndex(restoreRangeSource(bytes));
      expect(entries.map((entry) => entry.name)).toEqual(['manifest.json', PDF_NAME]);
      expect(entries[1].compressedSize).toBe(archive.pdfBytes.byteLength);
    });

    it('propagates source read failures while validating a candidate without falling back', async () => {
      const archive = buildArchive({ comment: 'x'.repeat(80), pdfSize: 1024 });
      const bytes = archive.bytes.slice();
      const fakeOffset = bytes.byteLength - EOCD_BYTES;
      bytes.set(bytes.subarray(archive.eocdOffset, archive.eocdOffset + 20), fakeOffset);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      view.setUint16(fakeOffset + 20, 0, true);
      const failingOffset = fakeOffset - 20;
      const base = restoreRangeSource(bytes);
      const source: RestoreRangeSource = {
        size: base.size,
        read: async (offset, length) => {
          if (offset === failingOffset) throw new Error('synthetic source read failure');
          return base.read(offset, length);
        },
      };
      await expect(readRestoreZipIndex(source)).rejects.toThrow(/synthetic source read failure/);
    });

    it('distinguishes invalid EOCD footers and enforces the entry limit', async () => {
      const archive = buildArchive({ pdfSize: 1024 });
      const corruptFooter = archive.bytes.slice();
      const view = new DataView(
        corruptFooter.buffer,
        corruptFooter.byteOffset,
        corruptFooter.byteLength,
      );
      view.setUint32(archive.eocdOffset, 0, true);
      await expect(readRestoreZipIndex(restoreRangeSource(corruptFooter))).rejects.toThrow(
        /EOCD|footer/i,
      );

      const count = 20_001;
      const directorySize = count * 46;
      const bytes = new Uint8Array(directorySize + 22);
      const limitView = new DataView(bytes.buffer);
      limitView.setUint32(directorySize, 0x06054b50, true);
      limitView.setUint16(directorySize + 8, count, true);
      limitView.setUint16(directorySize + 10, count, true);
      limitView.setUint32(directorySize + 12, directorySize, true);
      limitView.setUint32(directorySize + 16, 0, true);
      await expect(readRestoreZipIndex(restoreRangeSource(bytes))).rejects.toThrow(
        /entry limit|20000|too many/i,
      );
    });
  });
});
