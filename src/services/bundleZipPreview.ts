import { Inflate, strFromU8 } from 'fflate';
import {
  RESTORE_CHUNK_BYTES,
  type RestoreRangeSource,
  type RestoreZipEntry,
  readRestoreRange,
} from './restore/archive/ranges';

const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const CENTRAL_DIGITAL_SIGNATURE = 0x05054b50;
const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const UINT16_LIMIT = 0xffff;
const UINT32_LIMIT = 0xffffffff;
const EOCD_BYTES = 22;
const ZIP64_LOCATOR_BYTES = 20;
const ZIP64_EOCD_FIXED_BYTES = 56;
const MAX_EOCD_COMMENT_BYTES = 0xffff;
const MAX_EOCD_SEARCH_BYTES = EOCD_BYTES + MAX_EOCD_COMMENT_BYTES;
const EOCD_SEARCH_BLOCK_BYTES = 32;
const EOCD_SEARCH_OVERLAP_BYTES = EOCD_BYTES - 1;
const READ_CHUNK_BYTES = 2 * 1024 * 1024;
// DEFLATE output may be much larger than a compressed slice.
const INFLATE_INPUT_CHUNK_BYTES = 16 * 1024;
const UTF8_FLAG = 0x0800;
const ENCRYPTED_FLAG = 0x0001;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

type RandomAccessSource = RestoreRangeSource;

interface DirectoryEntry {
  name: string;
  nameBytes: Uint8Array;
  flags: number;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export interface BundleZipPreview {
  manifestText: string | null;
  embeddedBlobIds: Set<string>;
  embeddedBlobBytes: number;
}

/** Only a validated known-size footerless local stream is eligible for legacy fallback. */
export class FooterlessZipStreamError extends Error {
  constructor() {
    super('Invalid .gigbundle archive: missing end of central directory');
    this.name = 'FooterlessZipStreamError';
  }
}

class InvalidBundleZipError extends Error {}

function invalidZip(message: string): InvalidBundleZipError {
  return new InvalidBundleZipError(`Invalid .gigbundle ZIP: ${message}`);
}

function checkedRange(size: number, offset: number, length: number, label: string): void {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset > size ||
    length > size - offset
  ) {
    throw invalidZip(`truncated or out-of-bounds ${label}`);
  }
}

function checkedAdd(a: number, b: number, label: string): number {
  const result = a + b;
  if (!Number.isSafeInteger(result)) {
    throw invalidZip(`${label} exceeds safe integer range`);
  }
  return result;
}

async function readExact(
  source: RandomAccessSource,
  offset: number,
  length: number,
  label: string,
): Promise<Uint8Array> {
  checkedRange(source.size, offset, length, label);
  if (length > READ_CHUNK_BYTES) {
    throw invalidZip(`${label} exceeds the bounded read size`);
  }
  const bytes = await source.read(offset, length);
  if (bytes.byteLength !== length) {
    throw invalidZip(`short read for ${label}`);
  }
  return bytes;
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function uint64(view: DataView, offset: number, label: string): number {
  if (offset < 0 || offset + 8 > view.byteLength) {
    throw invalidZip(`truncated ${label}`);
  }
  const low = view.getUint32(offset, true);
  const high = view.getUint32(offset + 4, true);
  const value = high * 0x100000000 + low;
  if (!Number.isSafeInteger(value)) {
    throw invalidZip(`${label} exceeds safe integer range`);
  }
  return value;
}

function blobSource(blob: Blob): RandomAccessSource {
  return {
    size: blob.size,
    read: async (offset, length) =>
      new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer()),
  };
}

function byteSource(bytes: Uint8Array): RandomAccessSource {
  return {
    size: bytes.byteLength,
    read: async (offset, length) => bytes.subarray(offset, offset + length),
  };
}

async function assertKnownSizeFooterlessStream(source: RandomAccessSource): Promise<void> {
  let offset = 0;
  let entries = 0;
  while (offset < source.size) {
    const header = await readExact(source, offset, 30, 'footerless local header');
    const view = viewOf(header);
    if (view.getUint32(0, true) !== LOCAL_HEADER_SIGNATURE) {
      throw invalidZip('missing EOCD and found a non-local or truncated directory record');
    }
    if ((view.getUint16(6, true) & 0x0008) !== 0) {
      throw invalidZip('footerless streams with data descriptors are not supported');
    }
    const compressedSize = view.getUint32(18, true);
    if (compressedSize === UINT32_LIMIT) {
      throw invalidZip('footerless streams with unknown ZIP64 sizes are not supported');
    }
    const dataOffset = checkedAdd(
      offset,
      checkedAdd(30, view.getUint16(26, true) + view.getUint16(28, true), 'local header range'),
      'footerless data offset',
    );
    checkedRange(source.size, dataOffset, compressedSize, 'footerless entry data');
    offset = checkedAdd(dataOffset, compressedSize, 'footerless stream offset');
    entries++;
  }
  if (entries === 0) throw invalidZip('missing EOCD and local file headers');
}

async function findEocd(
  source: RandomAccessSource,
): Promise<{ offset: number; bytes: Uint8Array } | null> {
  if (source.size < EOCD_BYTES) return null;

  // Current writer output is un-commented: avoid a tail scan in the common case.
  const endProbe = await readExact(source, source.size - EOCD_BYTES, EOCD_BYTES, 'EOCD probe');
  if (
    viewOf(endProbe).getUint32(0, true) === EOCD_SIGNATURE &&
    viewOf(endProbe).getUint16(20, true) === 0
  ) {
    return { offset: source.size - EOCD_BYTES, bytes: endProbe };
  }

  // A commented EOCD can start at most 65,535 bytes before the final 22-byte probe.
  const tailLength = Math.min(source.size, MAX_EOCD_SEARCH_BYTES);
  const tailOffset = source.size - tailLength;
  const tail = await readExact(source, tailOffset, tailLength, 'EOCD search tail');
  const view = viewOf(tail);
  for (let index = tailLength - EOCD_BYTES; index >= 0; index--) {
    if (view.getUint32(index, true) !== EOCD_SIGNATURE) continue;
    const commentLength = view.getUint16(index + 20, true);
    if (index + EOCD_BYTES + commentLength === tailLength) {
      return {
        offset: tailOffset + index,
        bytes: tail.subarray(index, index + EOCD_BYTES),
      };
    }
  }
  return null;
}

interface DirectoryLocation {
  entryCount: number;
  offset: number;
  size: number;
  endOffset: number;
}

async function readDirectoryLocation(
  source: RandomAccessSource,
  eocdOffset: number,
  eocd: Uint8Array,
): Promise<DirectoryLocation> {
  const view = viewOf(eocd);
  const disk = view.getUint16(4, true);
  const directoryDisk = view.getUint16(6, true);
  const diskEntries = view.getUint16(8, true);
  const totalEntries = view.getUint16(10, true);
  const size32 = view.getUint32(12, true);
  const offset32 = view.getUint32(16, true);
  if (disk !== 0 || directoryDisk !== 0) {
    throw invalidZip('multi-disk archives are not supported');
  }
  if (diskEntries !== totalEntries) {
    throw invalidZip('inconsistent central directory entry counts');
  }

  const needsZip64 =
    totalEntries === UINT16_LIMIT || size32 === UINT32_LIMIT || offset32 === UINT32_LIMIT;
  if (!needsZip64) {
    const endOffset = checkedAdd(offset32, size32, 'central directory range');
    checkedRange(eocdOffset, offset32, size32, 'central directory');
    if (endOffset > eocdOffset) throw invalidZip('central directory overlaps the EOCD');
    return { entryCount: totalEntries, offset: offset32, size: size32, endOffset };
  }

  if (eocdOffset < ZIP64_LOCATOR_BYTES) throw invalidZip('truncated ZIP64 locator');
  const locatorOffset = eocdOffset - ZIP64_LOCATOR_BYTES;
  const locator = await readExact(source, locatorOffset, ZIP64_LOCATOR_BYTES, 'ZIP64 locator');
  const locatorView = viewOf(locator);
  if (locatorView.getUint32(0, true) !== ZIP64_LOCATOR_SIGNATURE) {
    throw invalidZip('missing ZIP64 locator');
  }
  if (locatorView.getUint32(4, true) !== 0 || locatorView.getUint32(16, true) !== 1) {
    throw invalidZip('multi-disk ZIP64 archives are not supported');
  }
  const zip64Offset = uint64(locatorView, 8, 'ZIP64 EOCD offset');
  const zip64 = await readExact(source, zip64Offset, ZIP64_EOCD_FIXED_BYTES, 'ZIP64 EOCD');
  const zip64View = viewOf(zip64);
  if (zip64View.getUint32(0, true) !== ZIP64_EOCD_SIGNATURE) {
    throw invalidZip('invalid ZIP64 EOCD signature');
  }
  const recordSize = uint64(zip64View, 4, 'ZIP64 EOCD record size');
  if (recordSize < 44) throw invalidZip('invalid ZIP64 EOCD record size');
  const recordEnd = checkedAdd(
    zip64Offset,
    checkedAdd(12, recordSize, 'ZIP64 EOCD range'),
    'ZIP64 EOCD range',
  );
  if (recordEnd !== locatorOffset) throw invalidZip('ZIP64 EOCD does not end at its locator');
  if (zip64View.getUint32(16, true) !== 0 || zip64View.getUint32(20, true) !== 0) {
    throw invalidZip('multi-disk ZIP64 archives are not supported');
  }
  const diskEntries64 = uint64(zip64View, 24, 'ZIP64 disk entry count');
  const entryCount = uint64(zip64View, 32, 'ZIP64 entry count');
  if (diskEntries64 !== entryCount) throw invalidZip('inconsistent ZIP64 entry counts');
  const size = uint64(zip64View, 40, 'ZIP64 central directory size');
  const offset = uint64(zip64View, 48, 'ZIP64 central directory offset');
  const endOffset = checkedAdd(offset, size, 'central directory range');
  checkedRange(zip64Offset, offset, size, 'central directory');
  if (endOffset > zip64Offset) throw invalidZip('central directory overlaps ZIP64 records');
  return { entryCount, offset, size, endOffset };
}

function zip64Extra(
  extra: Uint8Array,
  uncompressed32: number,
  compressed32: number,
  localOffset32: number,
  disk32: number,
): { uncompressedSize: number; compressedSize: number; localHeaderOffset: number; disk: number } {
  const extraView = viewOf(extra);
  let field: Uint8Array | null = null;
  for (let cursor = 0; cursor < extra.byteLength; ) {
    if (extra.byteLength - cursor < 4) throw invalidZip('truncated central extra field');
    const id = extraView.getUint16(cursor, true);
    const length = extraView.getUint16(cursor + 2, true);
    if (length > extra.byteLength - cursor - 4) {
      throw invalidZip('out-of-bounds central extra field');
    }
    if (id === 0x0001 && field === null) {
      field = extra.subarray(cursor + 4, cursor + 4 + length);
    }
    cursor += 4 + length;
  }

  let uncompressedSize = uncompressed32;
  let compressedSize = compressed32;
  let localHeaderOffset = localOffset32;
  let disk = disk32;
  const needsUncompressed = uncompressed32 === UINT32_LIMIT;
  const needsCompressed = compressed32 === UINT32_LIMIT;
  const needsOffset = localOffset32 === UINT32_LIMIT;
  const needsDisk = disk32 === UINT16_LIMIT;
  if (!needsUncompressed && !needsCompressed && !needsOffset && !needsDisk) {
    return { uncompressedSize, compressedSize, localHeaderOffset, disk };
  }
  if (!field) throw invalidZip('missing ZIP64 extended information');
  const view = viewOf(field);
  let cursor = 0;
  const take64 = (label: string): number => {
    const value = uint64(view, cursor, label);
    cursor += 8;
    return value;
  };
  if (needsUncompressed) uncompressedSize = take64('ZIP64 uncompressed size');
  if (needsCompressed) compressedSize = take64('ZIP64 compressed size');
  if (needsOffset) localHeaderOffset = take64('ZIP64 local header offset');
  if (needsDisk) {
    if (cursor + 4 > view.byteLength) throw invalidZip('truncated ZIP64 disk number');
    disk = view.getUint32(cursor, true);
  }
  return { uncompressedSize, compressedSize, localHeaderOffset, disk };
}

async function readManifest(
  source: RandomAccessSource,
  entry: DirectoryEntry,
  centralOffset: number,
): Promise<string> {
  if ((entry.flags & ENCRYPTED_FLAG) !== 0) {
    throw invalidZip('encrypted manifest.json is not supported');
  }
  if (entry.method !== METHOD_STORE && entry.method !== METHOD_DEFLATE) {
    throw invalidZip(`unsupported manifest compression method ${entry.method}`);
  }
  if (entry.method === METHOD_STORE && entry.compressedSize !== entry.uncompressedSize) {
    throw invalidZip('STORE manifest sizes differ');
  }

  const header = await readExact(source, entry.localHeaderOffset, 30, 'manifest local header');
  const view = viewOf(header);
  if (view.getUint32(0, true) !== LOCAL_HEADER_SIGNATURE) {
    throw invalidZip('invalid manifest local header signature');
  }
  if (view.getUint16(8, true) !== entry.method) {
    throw invalidZip('manifest local and central compression methods differ');
  }
  const nameLength = view.getUint16(26, true);
  const extraLength = view.getUint16(28, true);
  const variableBytes = await readExact(
    source,
    entry.localHeaderOffset + 30,
    nameLength + extraLength,
    'manifest local filename/extra',
  );
  const localName = variableBytes.subarray(0, nameLength);
  if (
    localName.byteLength !== entry.nameBytes.byteLength ||
    localName.some((byte, index) => byte !== entry.nameBytes[index])
  ) {
    throw invalidZip('manifest local and central filenames differ');
  }
  const dataOffset = checkedAdd(
    entry.localHeaderOffset,
    checkedAdd(30, nameLength + extraLength, 'manifest header range'),
    'manifest data offset',
  );
  const dataEnd = checkedAdd(dataOffset, entry.compressedSize, 'manifest data range');
  if (dataEnd > centralOffset) throw invalidZip('manifest data overlaps the central directory');
  const decoder = new TextDecoder();
  const text: string[] = [];
  let manifestBytes = 0;
  const append = (bytes: Uint8Array) => {
    manifestBytes += bytes.byteLength;
    if (manifestBytes > entry.uncompressedSize) {
      throw invalidZip('manifest output exceeds the declared size');
    }
    text.push(decoder.decode(bytes, { stream: true }));
  };
  const inflater = entry.method === METHOD_DEFLATE ? new Inflate(append) : undefined;
  const chunkSize = inflater ? INFLATE_INPUT_CHUNK_BYTES : READ_CHUNK_BYTES;
  // Allocate on actual output, not the untrusted sizes in the directory. The schema
  // still needs the complete JSON string, just as it did for streaming ZIP preview.
  for (let offset = 0; offset < entry.compressedSize; ) {
    const length = Math.min(chunkSize, entry.compressedSize - offset);
    const bytes = await readExact(source, dataOffset + offset, length, 'manifest data');
    offset += length;
    if (inflater) inflater.push(bytes, offset === entry.compressedSize);
    else append(bytes);
  }
  if (manifestBytes !== entry.uncompressedSize) {
    throw invalidZip('manifest output size does not match the central directory');
  }
  text.push(decoder.decode());
  return text.join('');
}

/** Reads only ZIP directory records and manifest.json; binary entry payloads are never read. */
export async function readBundleZipPreview(input: Blob | Uint8Array): Promise<BundleZipPreview> {
  const source = input instanceof Blob ? blobSource(input) : byteSource(input);
  const eocd = await findEocd(source);
  if (!eocd) {
    await assertKnownSizeFooterlessStream(source);
    throw new FooterlessZipStreamError();
  }
  const directory = await readDirectoryLocation(source, eocd.offset, eocd.bytes);
  if (directory.entryCount > Math.floor(directory.size / 46)) {
    throw invalidZip('central directory entry count exceeds its declared size');
  }

  const embeddedBlobIds = new Set<string>();
  let embeddedBlobBytes = 0;
  let manifestEntry: DirectoryEntry | null = null;
  let cursor = directory.offset;
  // Cache a bounded window confined to the directory. Most bundles fit in one read;
  // avoid hundreds of tiny Blob IPC requests on WebKit.
  let windowOffset = directory.offset;
  let windowBytes: Uint8Array = new Uint8Array(0);
  const readDirectory = async (offset: number, length: number): Promise<Uint8Array> => {
    checkedRange(directory.endOffset, offset, length, 'central directory entry');
    if (offset < windowOffset || offset + length > windowOffset + windowBytes.byteLength) {
      windowOffset = offset;
      windowBytes = await readExact(
        source,
        offset,
        Math.min(READ_CHUNK_BYTES, directory.endOffset - offset),
        'central directory window',
      );
    }
    const start = offset - windowOffset;
    return windowBytes.subarray(start, start + length);
  };
  for (let index = 0; index < directory.entryCount; index++) {
    const header = await readDirectory(cursor, 46);
    const view = viewOf(header);
    if (view.getUint32(0, true) !== CENTRAL_HEADER_SIGNATURE) {
      throw invalidZip(`invalid central directory signature at entry ${index}`);
    }
    const nameLength = view.getUint16(28, true);
    const extraLength = view.getUint16(30, true);
    const commentLength = view.getUint16(32, true);
    const variableLength = nameLength + extraLength;
    const entryLength = checkedAdd(
      46,
      checkedAdd(variableLength, commentLength, 'ZIP entry range'),
      'ZIP entry range',
    );
    checkedRange(directory.endOffset, cursor, entryLength, 'central directory entry');
    const variable = await readDirectory(cursor + 46, variableLength);
    const nameBytes = variable.subarray(0, nameLength);
    const extra = variable.subarray(nameLength);
    const flags = view.getUint16(8, true);
    const name = strFromU8(nameBytes, (flags & UTF8_FLAG) === 0);
    const sizes = zip64Extra(
      extra,
      view.getUint32(24, true),
      view.getUint32(20, true),
      view.getUint32(42, true),
      view.getUint16(34, true),
    );
    if (sizes.disk !== 0) throw invalidZip('multi-disk entries are not supported');
    checkedRange(directory.offset, sizes.localHeaderOffset, 30, 'local header offset');
    checkedRange(
      directory.offset,
      sizes.localHeaderOffset + 30,
      sizes.compressedSize,
      'minimum local entry extent',
    );
    const entry: DirectoryEntry = {
      name,
      nameBytes,
      flags,
      method: view.getUint16(10, true),
      compressedSize: sizes.compressedSize,
      uncompressedSize: sizes.uncompressedSize,
      localHeaderOffset: sizes.localHeaderOffset,
    };
    if (name === 'manifest.json') {
      // A subarray would keep its entire directory window alive while scanning subsequent entries.
      manifestEntry = { ...entry, nameBytes: nameBytes.slice() };
    }
    const blobMatch = /^blobs\/([a-f0-9]{64})\.bin$/i.exec(name);
    if (blobMatch) {
      embeddedBlobIds.add(blobMatch[1].toLowerCase());
      embeddedBlobBytes = checkedAdd(
        embeddedBlobBytes,
        sizes.uncompressedSize,
        'embedded blob byte count',
      );
    }
    cursor = checkedAdd(cursor, entryLength, 'central directory cursor');
  }

  const remaining = directory.endOffset - cursor;
  if (remaining > 0) {
    const signature = await readExact(source, cursor, 6, 'central directory digital signature');
    const view = viewOf(signature);
    if (
      view.getUint32(0, true) !== CENTRAL_DIGITAL_SIGNATURE ||
      view.getUint16(4, true) !== remaining - 6
    ) {
      throw invalidZip('unexpected data after central directory entries');
    }
  }

  return {
    manifestText: manifestEntry
      ? await readManifest(source, manifestEntry, directory.offset)
      : null,
    embeddedBlobIds,
    embeddedBlobBytes,
  };
}

const MAX_RESTORE_ENTRIES = 20_000;
const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const DESCRIPTOR_FLAG = 0x0008;
const STRONG_ENCRYPTION_FLAG = 0x0040;
const DATA_DESCRIPTOR_SIGNATURE = 0x08074b50;
const ZIP64_EXTRA_FIELD_ID = 0x0001;
// Deflate option bits (1-2), data descriptor (3), and UTF-8 (11) are supported.
const RESTORE_SUPPORTED_FLAGS = 0x0002 | 0x0004 | DESCRIPTOR_FLAG | UTF8_FLAG;

export type { RestoreRangeSource, RestoreZipEntry };

function validateRestoreFlags(flags: number, label: string): void {
  if ((flags & ENCRYPTED_FLAG) !== 0 || (flags & STRONG_ENCRYPTION_FLAG) !== 0) {
    throw invalidZip(`encrypted ${label} flags are not supported`);
  }
  if ((flags & ~RESTORE_SUPPORTED_FLAGS) !== 0) {
    throw invalidZip(`unsupported general purpose flags 0x${flags.toString(16)} in ${label}`);
  }
}

function validateRestoreMethod(method: number, label: string): void {
  if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
    throw invalidZip(`unsupported compression method ${method} in ${label}`);
  }
}

function readRestoreExtraFields(extra: Uint8Array, label: string): { zip64: Uint8Array | null } {
  const view = viewOf(extra);
  let zip64: Uint8Array | null = null;
  for (let cursor = 0; cursor < extra.byteLength; ) {
    if (extra.byteLength - cursor < 4) {
      throw invalidZip(`truncated ${label} extra field`);
    }
    const id = view.getUint16(cursor, true);
    const length = view.getUint16(cursor + 2, true);
    if (length > extra.byteLength - cursor - 4) {
      throw invalidZip(`out-of-bounds ${label} extra field`);
    }
    if (id === ZIP64_EXTRA_FIELD_ID) {
      if (zip64 !== null) {
        throw invalidZip(`duplicate ${label} ZIP64 extra field`);
      }
      zip64 = extra.subarray(cursor + 4, cursor + 4 + length);
    }
    cursor += 4 + length;
  }
  return { zip64 };
}

function resolveCentralZip64(
  extra: Uint8Array,
  uncompressed32: number,
  compressed32: number,
  localOffset32: number,
  disk32: number,
): { uncompressedSize: number; compressedSize: number; localHeaderOffset: number; disk: number } {
  const { zip64 } = readRestoreExtraFields(extra, 'central directory entry');
  const needsUncompressed = uncompressed32 === UINT32_LIMIT;
  const needsCompressed = compressed32 === UINT32_LIMIT;
  const needsOffset = localOffset32 === UINT32_LIMIT;
  const needsDisk = disk32 === UINT16_LIMIT;
  const expectedLength =
    (needsUncompressed ? 8 : 0) +
    (needsCompressed ? 8 : 0) +
    (needsOffset ? 8 : 0) +
    (needsDisk ? 4 : 0);
  if (expectedLength === 0) {
    if (zip64 !== null) {
      throw invalidZip('unexpected ZIP64 extended information in central directory entry');
    }
    return {
      uncompressedSize: uncompressed32,
      compressedSize: compressed32,
      localHeaderOffset: localOffset32,
      disk: disk32,
    };
  }
  if (zip64 === null) throw invalidZip('missing central directory ZIP64 extended information');
  if (zip64.byteLength !== expectedLength) {
    throw invalidZip('inconsistent central directory ZIP64 extended information length');
  }
  const view = viewOf(zip64);
  let cursor = 0;
  let uncompressedSize = uncompressed32;
  let compressedSize = compressed32;
  let localHeaderOffset = localOffset32;
  let disk = disk32;
  if (needsUncompressed) {
    uncompressedSize = uint64(view, cursor, 'ZIP64 uncompressed size');
    cursor += 8;
  }
  if (needsCompressed) {
    compressedSize = uint64(view, cursor, 'ZIP64 compressed size');
    cursor += 8;
  }
  if (needsOffset) {
    localHeaderOffset = uint64(view, cursor, 'ZIP64 local header offset');
    cursor += 8;
  }
  if (needsDisk) {
    disk = view.getUint32(cursor, true);
  }
  return { uncompressedSize, compressedSize, localHeaderOffset, disk };
}

function resolveLocalZip64Sizes(
  zip64: Uint8Array | null,
  compressed32: number,
  uncompressed32: number,
  label: string,
): { compressedSize: number; uncompressedSize: number } {
  const needsUncompressed = uncompressed32 === UINT32_LIMIT;
  const needsCompressed = compressed32 === UINT32_LIMIT;
  if (!needsUncompressed && !needsCompressed) {
    if (zip64 !== null) throw invalidZip(`unexpected ${label} ZIP64 extended information`);
    return { compressedSize: compressed32, uncompressedSize: uncompressed32 };
  }
  if (zip64 === null) throw invalidZip(`missing ${label} ZIP64 extended information`);
  const expectedLength = (needsUncompressed ? 8 : 0) + (needsCompressed ? 8 : 0);
  if (zip64.byteLength !== expectedLength) {
    throw invalidZip(`inconsistent ${label} ZIP64 extended information length`);
  }
  const view = viewOf(zip64);
  let cursor = 0;
  let uncompressedSize = uncompressed32;
  let compressedSize = compressed32;
  if (needsUncompressed) {
    uncompressedSize = uint64(view, cursor, `${label} ZIP64 uncompressed size`);
    cursor += 8;
  }
  if (needsCompressed) {
    compressedSize = uint64(view, cursor, `${label} ZIP64 compressed size`);
  }
  return { compressedSize, uncompressedSize };
}

async function readStrictRange(
  source: RestoreRangeSource,
  offset: number,
  length: number,
  limit: number,
  label: string,
): Promise<Uint8Array> {
  checkedRange(limit, offset, length, label);
  if (length > RESTORE_CHUNK_BYTES) {
    throw invalidZip(`${label} exceeds the bounded ${RESTORE_CHUNK_BYTES} byte restore range`);
  }
  return readRestoreRange(source, offset, length);
}

interface CentralEntryInternal {
  name: string;
  nameBytes: Uint8Array;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  dataOffset: number;
}

interface LocalHeaderValidation {
  dataOffset: number;
  dataEnd: number;
  hasDescriptor: boolean;
  descriptorZip64: boolean;
}

async function readStrictLocalHeader(
  source: RestoreRangeSource,
  directoryOffset: number,
  central: CentralEntryInternal,
): Promise<LocalHeaderValidation> {
  const localOffset = central.localHeaderOffset;
  const header = await readStrictRange(
    source,
    localOffset,
    LOCAL_HEADER_BYTES,
    directoryOffset,
    `local header at offset ${localOffset}`,
  );
  const view = viewOf(header);
  if (view.getUint32(0, true) !== LOCAL_HEADER_SIGNATURE) {
    throw invalidZip(`invalid local header signature at offset ${localOffset}`);
  }
  const flags = view.getUint16(6, true);
  const method = view.getUint16(8, true);
  const localCrc = view.getUint32(14, true);
  const localCompressed32 = view.getUint32(18, true);
  const localUncompressed32 = view.getUint32(22, true);
  const nameLength = view.getUint16(26, true);
  const extraLength = view.getUint16(28, true);

  validateRestoreFlags(flags, 'local header');
  validateRestoreMethod(method, 'local header');
  if (flags !== central.flags) {
    throw invalidZip('local and central header flags differ');
  }
  if (method !== central.method) {
    throw invalidZip('local and central compression methods differ');
  }

  const variableLength = checkedAdd(nameLength, extraLength, 'local filename/extra length');
  const variableOffset = checkedAdd(localOffset, LOCAL_HEADER_BYTES, 'local filename/extra offset');
  const dataOffset = checkedAdd(variableOffset, variableLength, 'local data offset');
  const variable =
    variableLength === 0
      ? new Uint8Array(0)
      : await readStrictRange(
          source,
          variableOffset,
          variableLength,
          directoryOffset,
          'local filename/extra',
        );
  const localName = variable.subarray(0, nameLength);
  if (
    localName.byteLength !== central.nameBytes.byteLength ||
    localName.some((byte, index) => byte !== central.nameBytes[index])
  ) {
    throw invalidZip('local and central filenames differ');
  }
  const { zip64 } = readRestoreExtraFields(variable.subarray(nameLength), 'local header');
  const hasDescriptor = (flags & DESCRIPTOR_FLAG) !== 0;
  const compressedSentinel = localCompressed32 === UINT32_LIMIT;
  const uncompressedSentinel = localUncompressed32 === UINT32_LIMIT;
  const localZip64 = zip64 !== null || compressedSentinel || uncompressedSentinel;

  if (hasDescriptor) {
    if (localCrc !== 0 && localCrc !== central.crc32) {
      throw invalidZip('local and central CRCs differ');
    }
    const checkSize = (localSize: number, centralSize: number, label: string): void => {
      // Zero is a streaming placeholder, accepted only because the trailing data
      // descriptor is validated against the central directory later.
      if (localSize !== 0 && localSize !== centralSize) throw invalidZip(label);
    };
    if (compressedSentinel || uncompressedSentinel) {
      const sizes = resolveLocalZip64Sizes(
        zip64,
        localCompressed32,
        localUncompressed32,
        'local header',
      );
      checkSize(
        sizes.compressedSize,
        central.compressedSize,
        'local and central compressed sizes differ',
      );
      checkSize(
        sizes.uncompressedSize,
        central.uncompressedSize,
        'local and central uncompressed sizes differ',
      );
    } else if (zip64 !== null) {
      if (zip64.byteLength !== 16) {
        throw invalidZip('inconsistent local header ZIP64 extended information length');
      }
      const zip64View = viewOf(zip64);
      const uncompressed = uint64(zip64View, 0, 'local ZIP64 uncompressed size');
      const compressed = uint64(zip64View, 8, 'local ZIP64 compressed size');
      checkSize(
        localCompressed32,
        central.compressedSize,
        'local and central compressed sizes differ',
      );
      checkSize(
        localUncompressed32,
        central.uncompressedSize,
        'local and central uncompressed sizes differ',
      );
      checkSize(
        compressed,
        central.compressedSize,
        'local and central ZIP64 compressed sizes differ',
      );
      checkSize(
        uncompressed,
        central.uncompressedSize,
        'local and central ZIP64 uncompressed sizes differ',
      );
    } else {
      checkSize(
        localCompressed32,
        central.compressedSize,
        'local and central compressed sizes differ',
      );
      checkSize(
        localUncompressed32,
        central.uncompressedSize,
        'local and central uncompressed sizes differ',
      );
    }
  } else {
    if (localCrc !== central.crc32) {
      throw invalidZip('local and central CRCs differ');
    }
    const sizes = resolveLocalZip64Sizes(
      zip64,
      localCompressed32,
      localUncompressed32,
      'local header',
    );
    if (
      sizes.compressedSize !== central.compressedSize ||
      sizes.uncompressedSize !== central.uncompressedSize
    ) {
      throw invalidZip('local and central sizes differ');
    }
  }

  const dataEnd = checkedAdd(dataOffset, central.compressedSize, 'local entry data end');
  if (dataEnd > directoryOffset) {
    throw invalidZip('local entry data overlaps the central directory');
  }
  checkedRange(directoryOffset, dataOffset, central.compressedSize, 'local entry data');
  return { dataOffset, dataEnd, hasDescriptor, descriptorZip64: hasDescriptor && localZip64 };
}

function isDescriptorLength(length: number, zip64: boolean): boolean {
  return zip64 ? length === 20 || length === 24 : length === 12 || length === 16;
}

async function validateDataDescriptor(
  source: RestoreRangeSource,
  descriptorOffset: number,
  length: number,
  bound: number,
  central: CentralEntryInternal,
): Promise<void> {
  const bytes = await readStrictRange(source, descriptorOffset, length, bound, 'data descriptor');
  const view = viewOf(bytes);
  let crc: number;
  let compressed: number;
  let uncompressed: number;
  if (length === 12) {
    crc = view.getUint32(0, true);
    compressed = view.getUint32(4, true);
    uncompressed = view.getUint32(8, true);
  } else if (length === 16) {
    if (view.getUint32(0, true) !== DATA_DESCRIPTOR_SIGNATURE) {
      throw invalidZip('invalid signed data descriptor signature');
    }
    crc = view.getUint32(4, true);
    compressed = view.getUint32(8, true);
    uncompressed = view.getUint32(12, true);
  } else if (length === 20) {
    crc = view.getUint32(0, true);
    compressed = uint64(view, 4, 'data descriptor compressed size');
    uncompressed = uint64(view, 12, 'data descriptor uncompressed size');
  } else {
    if (view.getUint32(0, true) !== DATA_DESCRIPTOR_SIGNATURE) {
      throw invalidZip('invalid signed data descriptor signature');
    }
    crc = view.getUint32(4, true);
    compressed = uint64(view, 8, 'data descriptor compressed size');
    uncompressed = uint64(view, 16, 'data descriptor uncompressed size');
  }
  if (
    crc !== central.crc32 ||
    compressed !== central.compressedSize ||
    uncompressed !== central.uncompressedSize
  ) {
    throw invalidZip('data descriptor CRC or sizes do not match the central directory');
  }
}

interface ClassicEocdFields {
  entryCount: number;
  size32: number;
  offset32: number;
  countSentinel: boolean;
  sizeSentinel: boolean;
  offsetSentinel: boolean;
}

async function readZip64DirectoryLocation(
  source: RestoreRangeSource,
  eocdOffset: number,
  classic: ClassicEocdFields,
  preloadedLocator?: Uint8Array,
): Promise<DirectoryLocation> {
  if (eocdOffset < ZIP64_LOCATOR_BYTES) {
    throw invalidZip('invalid EOCD footer: truncated ZIP64 locator');
  }
  const locatorOffset = eocdOffset - ZIP64_LOCATOR_BYTES;
  const locator =
    preloadedLocator ??
    (await readStrictRange(
      source,
      locatorOffset,
      ZIP64_LOCATOR_BYTES,
      source.size,
      'ZIP64 locator',
    ));
  const locatorView = viewOf(locator);
  if (locatorView.getUint32(0, true) !== ZIP64_LOCATOR_SIGNATURE) {
    throw invalidZip('invalid EOCD footer: missing ZIP64 locator');
  }
  if (locatorView.getUint32(4, true) !== 0 || locatorView.getUint32(16, true) !== 1) {
    throw invalidZip('invalid EOCD footer: multi-disk ZIP64 archives are not supported');
  }
  const zip64Offset = uint64(locatorView, 8, 'ZIP64 EOCD offset');
  checkedRange(locatorOffset, zip64Offset, ZIP64_EOCD_FIXED_BYTES, 'ZIP64 EOCD record');
  const zip64 = await readStrictRange(
    source,
    zip64Offset,
    ZIP64_EOCD_FIXED_BYTES,
    locatorOffset,
    'ZIP64 EOCD record',
  );
  const zip64View = viewOf(zip64);
  if (zip64View.getUint32(0, true) !== ZIP64_EOCD_SIGNATURE) {
    throw invalidZip('invalid ZIP64 EOCD signature');
  }
  const recordSize = uint64(zip64View, 4, 'ZIP64 EOCD record size');
  if (recordSize < 44) throw invalidZip('invalid ZIP64 EOCD record size');
  const recordEnd = checkedAdd(
    zip64Offset,
    checkedAdd(12, recordSize, 'ZIP64 EOCD range'),
    'ZIP64 EOCD range',
  );
  if (recordEnd !== locatorOffset) {
    throw invalidZip('gap/overlap between ZIP64 EOCD and its locator');
  }
  if (zip64View.getUint32(16, true) !== 0 || zip64View.getUint32(20, true) !== 0) {
    throw invalidZip('multi-disk ZIP64 archives are not supported');
  }
  const diskEntries64 = uint64(zip64View, 24, 'ZIP64 disk entry count');
  const entryCount = uint64(zip64View, 32, 'ZIP64 entry count');
  if (diskEntries64 !== entryCount) {
    throw invalidZip('inconsistent ZIP64 entry counts');
  }
  const size = uint64(zip64View, 40, 'ZIP64 central directory size');
  const offset = uint64(zip64View, 48, 'ZIP64 central directory offset');
  if (!classic.countSentinel && entryCount !== classic.entryCount) {
    throw invalidZip('inconsistent ZIP64 and classic entry counts');
  }
  if (!classic.sizeSentinel && size !== classic.size32) {
    throw invalidZip('inconsistent ZIP64 and classic central directory sizes');
  }
  if (!classic.offsetSentinel && offset !== classic.offset32) {
    throw invalidZip('inconsistent ZIP64 and classic central directory offsets');
  }
  const endOffset = checkedAdd(offset, size, 'central directory range');
  if (endOffset > zip64Offset) {
    throw invalidZip('central directory overlaps ZIP64 EOCD');
  }
  checkedRange(zip64Offset, offset, size, 'central directory');
  if (endOffset < zip64Offset) {
    throw invalidZip('gap/hole between central directory and ZIP64 EOCD');
  }
  return { entryCount, offset, size, endOffset };
}

async function readDirectoryLocationStrict(
  source: RestoreRangeSource,
  eocdOffset: number,
  eocd: Uint8Array,
): Promise<DirectoryLocation> {
  const view = viewOf(eocd);
  const disk = view.getUint16(4, true);
  const directoryDisk = view.getUint16(6, true);
  const diskEntries = view.getUint16(8, true);
  const totalEntries = view.getUint16(10, true);
  const size32 = view.getUint32(12, true);
  const offset32 = view.getUint32(16, true);
  if (disk !== 0 || directoryDisk !== 0) {
    throw invalidZip('invalid EOCD footer: multi-disk archives are not supported');
  }
  if (diskEntries !== totalEntries) {
    throw invalidZip('invalid EOCD footer: inconsistent central directory entry counts');
  }

  const countSentinel = totalEntries === UINT16_LIMIT;
  const sizeSentinel = size32 === UINT32_LIMIT;
  const offsetSentinel = offset32 === UINT32_LIMIT;
  const needsZip64 = countSentinel || sizeSentinel || offsetSentinel;
  const classic: ClassicEocdFields = {
    entryCount: totalEntries,
    size32,
    offset32,
    countSentinel,
    sizeSentinel,
    offsetSentinel,
  };

  if (!needsZip64) {
    const endOffset = checkedAdd(offset32, size32, 'central directory range');
    if (endOffset > eocdOffset) {
      throw invalidZip('central directory overlaps its EOCD footer');
    }
    checkedRange(eocdOffset, offset32, size32, 'central directory');
    if (endOffset < eocdOffset) {
      if (eocdOffset >= ZIP64_LOCATOR_BYTES) {
        const possibleLocatorOffset = eocdOffset - ZIP64_LOCATOR_BYTES;
        if (possibleLocatorOffset >= endOffset) {
          const possibleLocator = await readStrictRange(
            source,
            possibleLocatorOffset,
            ZIP64_LOCATOR_BYTES,
            eocdOffset,
            'ZIP64 locator probe',
          );
          if (viewOf(possibleLocator).getUint32(0, true) === ZIP64_LOCATOR_SIGNATURE) {
            return readZip64DirectoryLocation(source, eocdOffset, classic, possibleLocator);
          }
        }
      }
      throw invalidZip('gap/hole between central directory and EOCD footer');
    }
    return { entryCount: totalEntries, offset: offset32, size: size32, endOffset };
  }

  return readZip64DirectoryLocation(source, eocdOffset, classic);
}

interface EocdCandidate {
  offset: number;
  bytes: Uint8Array;
}

async function* scanEocdCandidatesStrict(
  source: RestoreRangeSource,
): AsyncGenerator<EocdCandidate> {
  if (source.size < EOCD_BYTES) return;
  const lowerBound = Math.max(0, source.size - MAX_EOCD_SEARCH_BYTES);
  let blockEnd = source.size;
  let rightOverlap = new Uint8Array(0);
  while (blockEnd > lowerBound) {
    const blockStart = Math.max(lowerBound, blockEnd - EOCD_SEARCH_BLOCK_BYTES);
    const block = await readRestoreRange(source, blockStart, blockEnd - blockStart);
    let combined = block;
    if (rightOverlap.byteLength > 0) {
      combined = new Uint8Array(block.byteLength + rightOverlap.byteLength);
      combined.set(block, 0);
      combined.set(rightOverlap, block.byteLength);
    }
    const view = viewOf(combined);
    for (let index = block.byteLength - 1; index >= 0; index--) {
      const candidateOffset = blockStart + index;
      if (candidateOffset + EOCD_BYTES > source.size) continue;
      if (view.getUint32(index, true) !== EOCD_SIGNATURE) continue;
      const commentLength = view.getUint16(index + 20, true);
      if (candidateOffset + EOCD_BYTES + commentLength !== source.size) continue;
      yield {
        offset: candidateOffset,
        bytes: combined.slice(index, index + EOCD_BYTES),
      };
    }
    rightOverlap = block.slice(0, Math.min(EOCD_SEARCH_OVERLAP_BYTES, block.byteLength));
    blockEnd = blockStart;
  }
}

async function readCentralDirectoryStrict(
  source: RestoreRangeSource,
  location: DirectoryLocation,
): Promise<CentralEntryInternal[]> {
  if (location.entryCount > MAX_RESTORE_ENTRIES) {
    throw invalidZip(
      `central directory entry count ${location.entryCount} exceeds the ${MAX_RESTORE_ENTRIES} entry limit`,
    );
  }
  if (location.entryCount > Math.floor(location.size / CENTRAL_HEADER_BYTES)) {
    throw invalidZip('central directory entry count exceeds its declared size');
  }

  const entries: CentralEntryInternal[] = [];
  let cursor = location.offset;
  let windowOffset = location.offset;
  let windowBytes: Uint8Array = new Uint8Array(0);
  const readDirectoryRange = async (offset: number, length: number, label: string) => {
    checkedRange(location.endOffset, offset, length, label);
    if (length > RESTORE_CHUNK_BYTES) {
      throw invalidZip(`${label} exceeds the bounded ${RESTORE_CHUNK_BYTES} byte directory window`);
    }
    if (offset < windowOffset || offset + length > windowOffset + windowBytes.byteLength) {
      const loadLength = Math.min(RESTORE_CHUNK_BYTES, location.endOffset - offset);
      if (loadLength < length) {
        throw invalidZip(`${label} exceeds the bounded directory window`);
      }
      windowOffset = offset;
      windowBytes = await readRestoreRange(source, offset, loadLength);
    }
    const start = offset - windowOffset;
    return windowBytes.subarray(start, start + length);
  };

  for (let index = 0; index < location.entryCount; index++) {
    const header = await readDirectoryRange(
      cursor,
      CENTRAL_HEADER_BYTES,
      'central directory header',
    );
    const view = viewOf(header);
    if (view.getUint32(0, true) !== CENTRAL_HEADER_SIGNATURE) {
      throw invalidZip(`invalid central directory signature at entry ${index}`);
    }
    const flags = view.getUint16(8, true);
    const method = view.getUint16(10, true);
    const crc32 = view.getUint32(16, true);
    const compressed32 = view.getUint32(20, true);
    const uncompressed32 = view.getUint32(24, true);
    const nameLength = view.getUint16(28, true);
    const extraLength = view.getUint16(30, true);
    const commentLength = view.getUint16(32, true);
    const disk32 = view.getUint16(34, true);
    const localOffset32 = view.getUint32(42, true);

    validateRestoreFlags(flags, `central directory entry ${index}`);
    validateRestoreMethod(method, `central directory entry ${index}`);
    const variableLength = checkedAdd(nameLength, extraLength, 'central entry variable range');
    const entryLength = checkedAdd(
      CENTRAL_HEADER_BYTES,
      checkedAdd(variableLength, commentLength, 'central entry range'),
      'central entry range',
    );
    checkedRange(location.endOffset, cursor, entryLength, 'central directory entry');
    const variable =
      variableLength === 0
        ? new Uint8Array(0)
        : await readDirectoryRange(
            cursor + CENTRAL_HEADER_BYTES,
            variableLength,
            'central directory entry variable',
          );
    const nameBytes = variable.subarray(0, nameLength).slice();
    const extra = variable.subarray(nameLength);
    const sizes = resolveCentralZip64(extra, uncompressed32, compressed32, localOffset32, disk32);
    if (sizes.disk !== 0) throw invalidZip('multi-disk entries are not supported');
    if (method === METHOD_STORE && sizes.compressedSize !== sizes.uncompressedSize) {
      throw invalidZip('STORE entry compressed and uncompressed sizes differ');
    }
    checkedRange(
      location.offset,
      sizes.localHeaderOffset,
      LOCAL_HEADER_BYTES,
      'local header offset',
    );
    const name = strFromU8(nameBytes, (flags & UTF8_FLAG) === 0);
    entries.push({
      name,
      nameBytes,
      flags,
      method,
      crc32,
      compressedSize: sizes.compressedSize,
      uncompressedSize: sizes.uncompressedSize,
      localHeaderOffset: sizes.localHeaderOffset,
      dataOffset: 0,
    });
    cursor = checkedAdd(cursor, entryLength, 'central directory cursor');
  }

  const remaining = location.endOffset - cursor;
  if (remaining > 0) {
    if (remaining < 6) {
      throw invalidZip('unexpected trailing data in central directory');
    }
    const signature = await readDirectoryRange(cursor, 6, 'central directory digital signature');
    const view = viewOf(signature);
    if (
      view.getUint32(0, true) !== CENTRAL_DIGITAL_SIGNATURE ||
      view.getUint16(4, true) !== remaining - 6
    ) {
      throw invalidZip('unexpected data after central directory entries');
    }
  }
  return entries;
}

async function validateLocalEntriesStrict(
  source: RestoreRangeSource,
  entries: CentralEntryInternal[],
  directoryOffset: number,
): Promise<void> {
  if (entries.length === 0) {
    if (directoryOffset !== 0) {
      throw invalidZip('gap/hole or hidden entries before the central directory');
    }
    return;
  }
  const sorted = [...entries].sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);
  if (sorted[0].localHeaderOffset !== 0) {
    throw invalidZip('gap/hole or hidden entry before the first local header');
  }
  for (let index = 0; index < sorted.length; index++) {
    const current = sorted[index];
    if (index > 0 && current.localHeaderOffset === sorted[index - 1].localHeaderOffset) {
      throw invalidZip('local entries overlap at the same offset');
    }
    const local = await readStrictLocalHeader(source, directoryOffset, current);
    current.dataOffset = local.dataOffset;
    const nextOffset =
      index + 1 < sorted.length ? sorted[index + 1].localHeaderOffset : directoryOffset;
    if (nextOffset < local.dataEnd) {
      throw invalidZip('local entries overlap the next header or central directory');
    }
    if (local.hasDescriptor) {
      const descriptorLength = nextOffset - local.dataEnd;
      if (!isDescriptorLength(descriptorLength, local.descriptorZip64)) {
        throw invalidZip(
          `missing or invalid data descriptor length ${descriptorLength} (bounded by the next header or directory)`,
        );
      }
      await validateDataDescriptor(source, local.dataEnd, descriptorLength, nextOffset, current);
    } else if (nextOffset !== local.dataEnd) {
      throw invalidZip(
        'local entries leave a gap/hole or hidden entry before the next local header or central directory',
      );
    }
  }
}

interface FooterlessAttempt {
  status: 'ok' | 'not-footerless' | 'invalid';
  entries?: RestoreZipEntry[];
  error?: Error;
}

async function attemptFooterlessIndex(source: RestoreRangeSource): Promise<FooterlessAttempt> {
  const entries: RestoreZipEntry[] = [];
  let offset = 0;
  while (offset < source.size) {
    if (entries.length >= MAX_RESTORE_ENTRIES) {
      return {
        status: 'invalid',
        error: invalidZip(`footerless stream exceeds the ${MAX_RESTORE_ENTRIES} entry limit`),
      };
    }
    if (source.size - offset < LOCAL_HEADER_BYTES) {
      if (offset === 0) return { status: 'not-footerless' };
      return {
        status: 'invalid',
        error: invalidZip('truncated footerless local header'),
      };
    }
    const header = await readRestoreRange(source, offset, LOCAL_HEADER_BYTES);
    const view = viewOf(header);
    if (view.getUint32(0, true) !== LOCAL_HEADER_SIGNATURE) {
      return { status: 'not-footerless' };
    }
    try {
      const flags = view.getUint16(6, true);
      const method = view.getUint16(8, true);
      const crc32 = view.getUint32(14, true);
      const compressed32 = view.getUint32(18, true);
      const uncompressed32 = view.getUint32(22, true);
      const nameLength = view.getUint16(26, true);
      const extraLength = view.getUint16(28, true);
      validateRestoreFlags(flags, 'footerless local header');
      validateRestoreMethod(method, 'footerless local header');
      if ((flags & DESCRIPTOR_FLAG) !== 0) {
        throw invalidZip('footerless streams with data descriptors are not supported');
      }
      const variableLength = checkedAdd(
        nameLength,
        extraLength,
        'footerless filename/extra length',
      );
      const variableOffset = checkedAdd(
        offset,
        LOCAL_HEADER_BYTES,
        'footerless filename/extra offset',
      );
      const dataOffset = checkedAdd(variableOffset, variableLength, 'footerless data offset');
      const variable =
        variableLength === 0
          ? new Uint8Array(0)
          : await readStrictRange(
              source,
              variableOffset,
              variableLength,
              source.size,
              'footerless filename/extra',
            );
      const nameBytes = variable.subarray(0, nameLength).slice();
      const { zip64 } = readRestoreExtraFields(
        variable.subarray(nameLength),
        'footerless local header',
      );
      const sizes = resolveLocalZip64Sizes(
        zip64,
        compressed32,
        uncompressed32,
        'footerless local header',
      );
      if (method === METHOD_STORE && sizes.compressedSize !== sizes.uncompressedSize) {
        throw invalidZip('STORE entry compressed and uncompressed sizes differ');
      }
      checkedRange(source.size, dataOffset, sizes.compressedSize, 'footerless entry data');
      const dataEnd = checkedAdd(dataOffset, sizes.compressedSize, 'footerless entry end');
      const name = strFromU8(nameBytes, (flags & UTF8_FLAG) === 0);
      entries.push({
        name,
        flags,
        method,
        crc32,
        compressedSize: sizes.compressedSize,
        uncompressedSize: sizes.uncompressedSize,
        dataOffset,
        localHeaderOffset: offset,
      });
      offset = dataEnd;
    } catch (error) {
      if (error instanceof InvalidBundleZipError) {
        return { status: 'invalid', error };
      }
      throw error;
    }
  }
  if (entries.length === 0) return { status: 'not-footerless' };
  return { status: 'ok', entries };
}

/**
 * Reads and strictly validates the ZIP structure without reading entry payloads.
 * Supports ordinary and ZIP64 directories, signed/unsigned 32/64-bit data
 * descriptors, and known-size footerless local streams.
 */
export async function readRestoreZipIndex(
  source: RestoreRangeSource,
): Promise<readonly RestoreZipEntry[]> {
  const footerless = await attemptFooterlessIndex(source);
  if (footerless.status === 'ok') return footerless.entries ?? [];
  let lastError: InvalidBundleZipError | null = null;
  for await (const eocd of scanEocdCandidatesStrict(source)) {
    try {
      const location = await readDirectoryLocationStrict(source, eocd.offset, eocd.bytes);
      const entries = await readCentralDirectoryStrict(source, location);
      await validateLocalEntriesStrict(source, entries, location.offset);
      return entries.map((entry) => ({
        name: entry.name,
        flags: entry.flags,
        method: entry.method,
        crc32: entry.crc32,
        compressedSize: entry.compressedSize,
        uncompressedSize: entry.uncompressedSize,
        dataOffset: entry.dataOffset,
        localHeaderOffset: entry.localHeaderOffset,
      }));
    } catch (error) {
      if (!(error instanceof InvalidBundleZipError)) throw error;
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  if (footerless.status === 'invalid' && footerless.error) {
    const detail = footerless.error.message.replace(/^Invalid \.gigbundle ZIP: /, '');
    throw invalidZip(`invalid EOCD footer or footerless stream: ${detail}`);
  }
  throw invalidZip('missing or invalid EOCD footer (no valid footerless local stream)');
}
