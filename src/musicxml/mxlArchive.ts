const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

const MAX_MXL_BYTES = 16 * 1024 * 1024;
const MAX_MXL_ENTRIES = 64;
const MAX_ZIP_ENTRIES = 500;
const MAX_ZIP_TOTAL_UNCOMPRESSED = 150 * 1024 * 1024;

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export function isMusicXmlFilename(filename: string): boolean {
  return /\.(?:mxl|musicxml)$/i.test(filename);
}

function isPkzip(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

function findEocdOffset(view: DataView, byteLength: number): number {
  const minOffset = Math.max(0, byteLength - 65557);
  for (let i = byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen <= byteLength) {
        return i;
      }
    }
  }
  throw new Error('Invalid ZIP archive: End of Central Directory not found');
}

function readCentralDirectory(bytes: Uint8Array, maxEntries: number): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEocdOffset(view, bytes.byteLength);

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  if (totalEntries > maxEntries) {
    throw new Error(`ZIP archive has too many entries (${totalEntries} > ${maxEntries})`);
  }

  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (cdOffset + cdSize > bytes.byteLength) {
    throw new Error('Invalid ZIP archive: Central Directory extends past end of file');
  }

  const decoder = new TextDecoder('utf-8');
  const entries: ZipEntry[] = [];
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > bytes.byteLength || view.getUint32(pos, true) !== CENTRAL_DIR_HEADER_SIG) {
      throw new Error('Invalid ZIP archive: corrupt Central Directory header');
    }

    const method = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);

    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > bytes.byteLength) {
      throw new Error('Invalid ZIP archive: Central Directory entry truncated');
    }

    const name = decoder.decode(bytes.subarray(nameStart, nameEnd));
    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    pos = nameEnd + extraLen + commentLen;
  }

  return entries;
}

async function inflateRaw(compressed: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream is not supported in this runtime');
  }

  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  const writePromise = (async () => {
    try {
      await writer.write(new Uint8Array(compressed));
      await writer.close();
    } catch {
      // Reader will surface any stream/decompression error
    }
  })();

  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Decompressed entry exceeds ${maxBytes} byte limit`);
        }
        chunks.push(value);
      }
    }
  } finally {
    await writePromise;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function extractEntryBytes(
  bytes: Uint8Array,
  entry: ZipEntry,
  maxUncompressedBytes: number,
): Promise<Uint8Array> {
  if (
    entry.uncompressedSize > maxUncompressedBytes ||
    (entry.method === 0 && entry.compressedSize > maxUncompressedBytes)
  ) {
    throw new Error(
      `Entry "${entry.name}" exceeds uncompressed limit (${Math.max(entry.uncompressedSize, entry.compressedSize)} > ${maxUncompressedBytes})`,
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lh = entry.localHeaderOffset;
  if (lh + 30 > bytes.byteLength || view.getUint32(lh, true) !== LOCAL_FILE_HEADER_SIG) {
    throw new Error(`Invalid ZIP archive: corrupt local file header for "${entry.name}"`);
  }

  const lfNameLen = view.getUint16(lh + 26, true);
  const lfExtraLen = view.getUint16(lh + 28, true);
  const dataStart = lh + 30 + lfNameLen + lfExtraLen;
  const dataEnd = dataStart + entry.compressedSize;

  if (dataEnd > bytes.byteLength) {
    throw new Error(`Invalid ZIP archive: compressed data truncated for "${entry.name}"`);
  }

  const compressedSlice = bytes.subarray(dataStart, dataEnd);

  if (entry.method === 0) {
    return compressedSlice.slice();
  }
  if (entry.method === 8) {
    return inflateRaw(compressedSlice, maxUncompressedBytes);
  }
  throw new Error(`Unsupported ZIP compression method ${entry.method} for "${entry.name}"`);
}

function decodeXmlBytes(bytes: Uint8Array): string {
  if (bytes.byteLength >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(bytes.subarray(2));
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      return new TextDecoder('utf-16be').decode(bytes.subarray(2));
    }
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  return new TextDecoder('utf-8').decode(bytes);
}

function parseContainerRootfilePath(containerXml: string): string | null {
  const doubleQuoted = containerXml.match(/<rootfile\b[^>]*\bfull-path="([^"]+)"/i);
  if (doubleQuoted?.[1]) {
    return doubleQuoted[1].trim();
  }
  const singleQuoted = containerXml.match(/<rootfile\b[^>]*\bfull-path='([^']+)'/i);
  if (singleQuoted?.[1]) {
    return singleQuoted[1].trim();
  }
  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(containerXml, 'text/xml');
    const rootfile = doc.querySelector('rootfile[full-path]');
    const attr = rootfile?.getAttribute('full-path')?.trim();
    if (attr) return attr;
  }
  return null;
}

export async function extractMusicXmlFromBytes(
  bytes: Uint8Array,
  filename?: string,
): Promise<string> {
  if (bytes.byteLength === 0) {
    throw new Error(`Empty MusicXML file${filename ? ` (${filename})` : ''}`);
  }
  if (bytes.byteLength > MAX_MXL_BYTES) {
    throw new Error(`MusicXML file exceeds 16 MB limit${filename ? ` (${filename})` : ''}`);
  }

  let xmlBytes: Uint8Array;

  if (isPkzip(bytes)) {
    const entries = readCentralDirectory(bytes, MAX_MXL_ENTRIES);
    const containerEntry = entries.find((e) => e.name.toLowerCase() === 'meta-inf/container.xml');
    let targetEntry: ZipEntry | undefined;

    if (containerEntry) {
      const containerBytes = await extractEntryBytes(bytes, containerEntry, MAX_MXL_BYTES);
      const containerXml = decodeXmlBytes(containerBytes);
      const rootPath = parseContainerRootfilePath(containerXml);
      if (rootPath) {
        targetEntry =
          entries.find((e) => e.name === rootPath) ??
          entries.find((e) => e.name.toLowerCase() === rootPath.toLowerCase());
      }
    }

    if (!targetEntry) {
      targetEntry = entries.find(
        (e) =>
          !e.name.endsWith('/') &&
          !e.name.toLowerCase().startsWith('meta-inf/') &&
          /\.(?:musicxml|xml)$/i.test(e.name),
      );
    }

    if (!targetEntry) {
      throw new Error(
        `No MusicXML score found inside .mxl archive${filename ? ` (${filename})` : ''}`,
      );
    }

    xmlBytes = await extractEntryBytes(bytes, targetEntry, MAX_MXL_BYTES);
  } else {
    xmlBytes = bytes;
  }

  const xml = decodeXmlBytes(xmlBytes);

  if (/<!ENTITY\b/i.test(xml)) {
    throw new Error('Rejected MusicXML containing <!ENTITY declaration');
  }

  if (!/<score-(?:partwise|timewise)\b/i.test(xml)) {
    throw new Error(
      `Invalid MusicXML${filename ? ` (${filename})` : ''}: missing <score-partwise> or <score-timewise>`,
    );
  }

  return xml;
}

export async function extractMusicXmlFilesFromZip(
  zipBytes: Uint8Array,
): Promise<Array<{ name: string; bytes: Uint8Array }>> {
  if (zipBytes.byteLength === 0 || !isPkzip(zipBytes)) {
    throw new Error('Invalid ZIP archive');
  }

  const entries = readCentralDirectory(zipBytes, MAX_ZIP_ENTRIES);
  const results: Array<{ name: string; bytes: Uint8Array }> = [];
  let totalUncompressed = 0;

  for (const entry of entries) {
    if (entry.name.endsWith('/')) continue;
    if (entry.name.startsWith('__MACOSX/') || entry.name.includes('/__MACOSX/')) continue;

    const baseName = entry.name.split('/').pop() ?? entry.name;
    if (baseName.startsWith('.')) continue;

    if (!/\.(?:mxl|musicxml)$/i.test(entry.name)) continue;

    const remainingBudget = MAX_ZIP_TOTAL_UNCOMPRESSED - totalUncompressed;
    if (remainingBudget <= 0) {
      throw new Error('ZIP archive exceeds 150 MB total uncompressed limit');
    }

    const extracted = await extractEntryBytes(
      zipBytes,
      entry,
      Math.min(MAX_MXL_BYTES, remainingBudget),
    );
    totalUncompressed += extracted.byteLength;
    results.push({ name: entry.name, bytes: extracted });
  }

  return results;
}
