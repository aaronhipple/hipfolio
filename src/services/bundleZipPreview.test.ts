import { deflateSync, strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type BlobStore, IdbBlobStore } from '../storage/blobStore';
import { createDb } from '../storage/db';
import { sha256Hex } from '../storage/hash';
import { importBundle, inspectBundle } from './bundleService';
import { readBundleZipPreview } from './bundleZipPreview';

const FIXED_TIME = Date.UTC(2026, 0, 1);
const PDF_ID = 'a'.repeat(64);
const PDF_NAME = `blobs/${PDF_ID}.bin`;
const MAX_EOCD_SEARCH_BYTES = 22 + 0xffff;

interface ReadRange {
  start: number;
  end: number;
}

interface ArchiveOptions {
  zip64?: boolean;
  descriptor?: boolean;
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
    const localExtra = zip64
      ? makeZip64Extra([entry.data.byteLength, compressed.byteLength])
      : new Uint8Array(0);
    const local = new Uint8Array(30 + nameBytes.byteLength + localExtra.byteLength);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, zip64 ? 45 : 20, true);
    localView.setUint16(6, flags, true);
    localView.setUint16(8, entry.method, true);
    localView.setUint16(12, 0x0021, true);
    localView.setUint32(14, descriptor ? 0 : crc, true);
    localView.setUint32(18, descriptor ? 0 : zip64 ? 0xffffffff : compressed.byteLength, true);
    localView.setUint32(22, descriptor ? 0 : zip64 ? 0xffffffff : entry.data.byteLength, true);
    localView.setUint16(26, nameBytes.byteLength, true);
    localView.setUint16(28, localExtra.byteLength, true);
    local.set(nameBytes, 30);
    local.set(localExtra, 30 + nameBytes.byteLength);
    append(localParts, local);
    const payloadStart = offset;
    append(localParts, compressed);
    payloadRanges[entry.name] = { start: payloadStart, end: offset };
    if (descriptor) {
      const dataDescriptor = new Uint8Array(zip64 ? 24 : 16);
      const descriptorView = new DataView(dataDescriptor.buffer);
      descriptorView.setUint32(0, 0x08074b50, true);
      descriptorView.setUint32(4, crc, true);
      if (zip64) {
        setUint64(descriptorView, 8, compressed.byteLength);
        setUint64(descriptorView, 16, entry.data.byteLength);
      } else {
        descriptorView.setUint32(8, compressed.byteLength, true);
        descriptorView.setUint32(12, entry.data.byteLength, true);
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
});
