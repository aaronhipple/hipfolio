import type { PDFDocument } from 'pdf-lib';

type Fontkit = Parameters<PDFDocument['registerFontkit']>[0];
type Font = ReturnType<Fontkit['create']>;
type Glyph = ReturnType<Font['glyphForCodePoint']>;
type GlyphPosition = ReturnType<Font['layout']>['positions'][number];
type GlyphRun = ReturnType<Font['layout']>;
type BoundingBox = Font['bbox'];
type Path = Glyph['path'];
type Subset = ReturnType<Font['createSubset']>;

interface TableRecord {
  offset: number;
  length: number;
}

const EMPTY_BYTES = new Uint8Array(0);
const EMPTY_BBOX: BoundingBox = {
  minX: 0,
  minY: 0,
  maxX: 0,
  maxY: 0,
  width: 0,
  height: 0,
};

const EMPTY_PATH: Path = {
  bbox: EMPTY_BBOX,
  cbox: EMPTY_BBOX,
  moveTo() {},
  lineTo() {},
  quadraticCurveTo() {},
  bezierCurveTo() {},
  closePath() {},
  toFunction() {
    return () => {};
  },
  toSVG() {
    return '';
  },
};

function readTag(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

function decodeUtf16Be(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  const end = offset + length - (length % 2);
  for (let i = offset; i < end; i += 2) {
    out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
  }
  return out;
}

function decodeMacRoman(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  const end = offset + length;
  for (let i = offset; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function requireTable(
  tables: Map<string, TableRecord>,
  tag: string,
  minLength: number,
): TableRecord {
  const rec = tables.get(tag);
  if (!rec) {
    throw new Error(`Invalid TrueType font: missing required "${tag}" table`);
  }
  if (rec.length < minLength) {
    throw new Error(
      `Invalid TrueType font: "${tag}" table too short (${rec.length} < ${minLength})`,
    );
  }
  return rec;
}

function parseNameTable(view: DataView, bytes: Uint8Array, table: TableRecord | undefined): string {
  if (!table || table.length < 6) {
    return 'CustomTrueTypeFont';
  }

  const count = view.getUint16(table.offset + 2, false);
  const stringStorageOffset = table.offset + view.getUint16(table.offset + 4, false);
  const tableEnd = table.offset + table.length;

  let bestPriority = -1;
  let bestValue = '';

  for (let i = 0; i < count; i++) {
    const recOffset = table.offset + 6 + i * 12;
    if (recOffset + 12 > tableEnd) break;

    const platformID = view.getUint16(recOffset, false);
    const nameID = view.getUint16(recOffset + 6, false);
    if (nameID !== 6) continue;

    const strLen = view.getUint16(recOffset + 8, false);
    const strOffset = stringStorageOffset + view.getUint16(recOffset + 10, false);
    if (strOffset < table.offset || strOffset + strLen > tableEnd) continue;

    let priority = 0;
    let decoded = '';
    if (platformID === 3) {
      priority = 3;
      decoded = decodeUtf16Be(bytes, strOffset, strLen);
    } else if (platformID === 0) {
      priority = 2;
      decoded = decodeUtf16Be(bytes, strOffset, strLen);
    } else if (platformID === 1) {
      priority = 1;
      decoded = decodeMacRoman(bytes, strOffset, strLen);
    }

    // ISO 32000-1 §7.3.5 /BaseFont PDF name: printable ASCII excluding whitespace, '#', and PDF delimiters
    const sanitized = decoded.replace(/[^!-~]|[()<>[\]{}/%#]/g, '');
    if (sanitized && priority > bestPriority) {
      bestPriority = priority;
      bestValue = sanitized;
    }
  }

  return bestValue || 'CustomTrueTypeFont';
}

function parseCmapFormat12(
  view: DataView,
  subOffset: number,
  tableEnd: number,
  numGlyphs: number,
): Map<number, number> {
  const map = new Map<number, number>();
  if (subOffset + 16 > tableEnd) return map;

  const numGroups = view.getUint32(subOffset + 12, false);
  for (let i = 0; i < numGroups; i++) {
    const grpOffset = subOffset + 16 + i * 12;
    if (grpOffset + 12 > tableEnd) break;

    const startCharCode = view.getUint32(grpOffset, false);
    const endCharCode = Math.min(view.getUint32(grpOffset + 4, false), 0x10ffff);
    const startGlyphID = view.getUint32(grpOffset + 8, false);

    for (let code = startCharCode; code <= endCharCode; code++) {
      const gid = startGlyphID + (code - startCharCode);
      if (gid > 0 && gid < numGlyphs) {
        map.set(code, gid);
      }
    }
  }
  return map;
}

function parseCmapFormat4(
  view: DataView,
  subOffset: number,
  tableEnd: number,
  numGlyphs: number,
): Map<number, number> {
  const map = new Map<number, number>();
  if (subOffset + 14 > tableEnd) return map;

  const segCount = view.getUint16(subOffset + 6, false) >>> 1;
  const endCodesOffset = subOffset + 14;
  const startCodesOffset = endCodesOffset + segCount * 2 + 2;
  const idDeltasOffset = startCodesOffset + segCount * 2;
  const idRangeOffsetsOffset = idDeltasOffset + segCount * 2;

  if (idRangeOffsetsOffset + segCount * 2 > tableEnd) return map;

  for (let seg = 0; seg < segCount; seg++) {
    const endCode = view.getUint16(endCodesOffset + seg * 2, false);
    const startCode = view.getUint16(startCodesOffset + seg * 2, false);
    if (startCode === 0xffff && endCode === 0xffff) break;

    const idDelta = view.getInt16(idDeltasOffset + seg * 2, false);
    const idRangeOffset = view.getUint16(idRangeOffsetsOffset + seg * 2, false);

    for (let code = startCode; code <= endCode; code++) {
      let gid = 0;
      if (idRangeOffset === 0) {
        gid = (code + idDelta) & 0xffff;
      } else {
        const addr = idRangeOffsetsOffset + seg * 2 + idRangeOffset + (code - startCode) * 2;
        if (addr + 2 <= tableEnd) {
          const rawGid = view.getUint16(addr, false);
          if (rawGid !== 0) {
            gid = (rawGid + idDelta) & 0xffff;
          }
        }
      }
      if (gid > 0 && gid < numGlyphs) {
        map.set(code, gid);
      }
    }
  }
  return map;
}

function parseCmapTable(
  view: DataView,
  table: TableRecord,
  numGlyphs: number,
): Map<number, number> {
  const tableEnd = table.offset + table.length;
  const numSubtables = view.getUint16(table.offset + 2, false);

  let format12Priority = -1;
  let format12Offset = -1;
  let format4Priority = -1;
  let format4Offset = -1;

  for (let i = 0; i < numSubtables; i++) {
    const recOffset = table.offset + 4 + i * 8;
    if (recOffset + 8 > tableEnd) break;

    const platformID = view.getUint16(recOffset, false);
    const encodingID = view.getUint16(recOffset + 2, false);
    const subOffset = table.offset + view.getUint32(recOffset + 4, false);
    if (subOffset + 2 > tableEnd) continue;

    const format = view.getUint16(subOffset, false);
    if (format === 12) {
      const priority =
        platformID === 3 && encodingID === 10 ? 3 : platformID === 0 && encodingID === 4 ? 2 : 1;
      if (priority > format12Priority) {
        format12Priority = priority;
        format12Offset = subOffset;
      }
    } else if (format === 4) {
      const priority =
        platformID === 3 && encodingID === 1 ? 3 : platformID === 0 && encodingID === 3 ? 2 : 1;
      if (priority > format4Priority) {
        format4Priority = priority;
        format4Offset = subOffset;
      }
    }
  }

  if (format12Offset >= 0) {
    return parseCmapFormat12(view, format12Offset, tableEnd, numGlyphs);
  }
  if (format4Offset >= 0) {
    return parseCmapFormat4(view, format4Offset, tableEnd, numGlyphs);
  }
  return new Map<number, number>();
}

function parseTrueTypeFont(fontData: Uint8Array | ArrayBuffer): Font {
  const bytes = fontData instanceof Uint8Array ? fontData : new Uint8Array(fontData);
  if (bytes.byteLength < 12) {
    throw new Error('Invalid TrueType font: truncated sfnt header');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sfntVersion = view.getUint32(0, false);
  if (sfntVersion === 0x4f54544f) {
    throw new Error('Unsupported OpenType CFF font (OTTO): only TrueType (.ttf) is supported');
  }
  if (sfntVersion === 0x774f4646 || sfntVersion === 0x774f4632) {
    throw new Error('Unsupported WOFF/WOFF2 font: only raw TrueType (.ttf) is supported');
  }
  if (sfntVersion !== 0x00010000 && sfntVersion !== 0x74727565) {
    throw new Error(
      `Invalid TrueType font: unsupported sfnt version 0x${sfntVersion.toString(16)}`,
    );
  }

  const numTables = view.getUint16(4, false);
  if (12 + numTables * 16 > bytes.byteLength) {
    throw new Error('Invalid TrueType font: truncated table directory');
  }

  const tables = new Map<string, TableRecord>();
  for (let i = 0; i < numTables; i++) {
    const recOffset = 12 + i * 16;
    const tag = readTag(bytes, recOffset);
    const offset = view.getUint32(recOffset + 8, false);
    const length = view.getUint32(recOffset + 12, false);
    if (offset > bytes.byteLength || length > bytes.byteLength - offset) {
      throw new Error(`Invalid TrueType font: table "${tag}" extends past end of buffer`);
    }
    tables.set(tag, { offset, length });
  }

  const headTable = requireTable(tables, 'head', 46);
  const hheaTable = requireTable(tables, 'hhea', 36);
  const maxpTable = requireTable(tables, 'maxp', 6);
  const hmtxTable = requireTable(tables, 'hmtx', 4);
  const cmapTable = requireTable(tables, 'cmap', 4);

  const unitsPerEm = view.getUint16(headTable.offset + 18, false);
  if (unitsPerEm === 0) {
    throw new Error('Invalid TrueType font: unitsPerEm cannot be 0');
  }
  const minX = view.getInt16(headTable.offset + 36, false);
  const minY = view.getInt16(headTable.offset + 38, false);
  const maxX = view.getInt16(headTable.offset + 40, false);
  const maxY = view.getInt16(headTable.offset + 42, false);
  const macStyle = view.getUint16(headTable.offset + 44, false);
  const bbox: BoundingBox = {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  };

  const ascent = view.getInt16(hheaTable.offset + 4, false);
  const descent = view.getInt16(hheaTable.offset + 6, false);
  const lineGap = view.getInt16(hheaTable.offset + 8, false);
  const numberOfHMetrics = view.getUint16(hheaTable.offset + 34, false);

  const numGlyphs = view.getUint16(maxpTable.offset + 4, false);
  const advanceWidths = new Uint16Array(numGlyphs);
  const metricsCount = Math.min(numberOfHMetrics, numGlyphs);
  if (hmtxTable.length < metricsCount * 4) {
    throw new Error('Invalid TrueType font: truncated "hmtx" table');
  }
  for (let i = 0; i < metricsCount; i++) {
    advanceWidths[i] = view.getUint16(hmtxTable.offset + i * 4, false);
  }
  const lastAdvance = metricsCount > 0 ? advanceWidths[metricsCount - 1] : 0;
  for (let i = metricsCount; i < numGlyphs; i++) {
    advanceWidths[i] = lastAdvance;
  }

  let sFamilyClass = 0;
  let capHeight = ascent;
  let xHeight = 0;
  const os2Table = tables.get('OS/2');
  if (os2Table && os2Table.length >= 32) {
    const os2Version = view.getUint16(os2Table.offset, false);
    sFamilyClass = view.getInt16(os2Table.offset + 30, false);
    if (os2Version >= 2 && os2Table.length >= 90) {
      xHeight = view.getInt16(os2Table.offset + 86, false);
      capHeight = view.getInt16(os2Table.offset + 88, false);
    }
  }

  let italicAngle = 0;
  let isFixedPitch = false;
  let underlinePosition = 0;
  let underlineThickness = 0;
  const postTable = tables.get('post');
  if (postTable && postTable.length >= 16) {
    italicAngle = view.getInt32(postTable.offset + 4, false) / 65536;
    underlinePosition = view.getInt16(postTable.offset + 8, false);
    underlineThickness = view.getInt16(postTable.offset + 10, false);
    isFixedPitch = view.getUint32(postTable.offset + 12, false) !== 0;
  }

  const postscriptName = parseNameTable(view, bytes, tables.get('name'));
  const codePointToGlyphId = parseCmapTable(view, cmapTable, numGlyphs);
  const characterSet = Array.from(codePointToGlyphId.keys()).sort((a, b) => a - b);

  const glyphCache = new Map<number, Glyph>();

  function getGlyph(glyphId: number, codePoints: number[] = []): Glyph {
    return {
      id: glyphId,
      codePoints,
      advanceWidth: advanceWidths[glyphId] ?? advanceWidths[0] ?? 0,
      bbox,
      cbox: bbox,
      path: EMPTY_PATH,
      layers: [],
      render() {},
      getImageForSize() {
        return EMPTY_BYTES;
      },
    };
  }

  function glyphForCodePoint(codePoint: number): Glyph {
    const cached = glyphCache.get(codePoint);
    if (cached) return cached;

    const mappedGid = codePointToGlyphId.get(codePoint);
    const gid = mappedGid ?? 0;
    const glyph = getGlyph(gid, mappedGid === undefined ? [] : [codePoint]);
    glyphCache.set(codePoint, glyph);
    return glyph;
  }

  function hasGlyphForCodePoint(codePoint: number): boolean {
    return codePointToGlyphId.has(codePoint);
  }

  function glyphsForString(str: string): Glyph[] {
    const glyphs: Glyph[] = [];
    for (const ch of str) {
      const cp = ch.codePointAt(0);
      if (cp !== undefined) {
        glyphs.push(glyphForCodePoint(cp));
      }
    }
    return glyphs;
  }

  function widthOfGlyph(glyphId: number): number {
    return advanceWidths[glyphId] ?? 0;
  }

  function layout(str: string): GlyphRun {
    const glyphs: Glyph[] = [];
    const positions: GlyphPosition[] = [];
    let totalAdvance = 0;

    for (const ch of str) {
      const cp = ch.codePointAt(0);
      if (cp === undefined) continue;
      const glyph = glyphForCodePoint(cp);
      glyphs.push(glyph);
      positions.push({
        xAdvance: glyph.advanceWidth,
        yAdvance: 0,
        xOffset: 0,
        yOffset: 0,
      });
      totalAdvance += glyph.advanceWidth;
    }

    return {
      glyphs,
      positions,
      script: 'latn',
      language: null,
      direction: 'ltr',
      features: {},
      advanceWidth: totalAdvance,
      advanceHeight: 0,
      bbox,
    };
  }

  function createSubset(): Subset {
    throw new Error('Font subsetting is not supported by minimalTtfFontkit');
  }

  return {
    postscriptName,
    fullName: postscriptName,
    familyName: postscriptName,
    subfamilyName: null,
    copyright: null,
    version: null,
    unitsPerEm,
    ascent,
    descent,
    lineGap,
    underlinePosition,
    underlineThickness,
    italicAngle,
    capHeight,
    xHeight,
    bbox,
    numGlyphs,
    characterSet,
    availableFeatures: [],
    cff: false,
    'OS/2': { sFamilyClass },
    head: {
      macStyle: {
        italic: (macStyle & 2) !== 0,
      },
    },
    post: {
      isFixedPitch,
    },
    glyphForCodePoint,
    hasGlyphForCodePoint,
    glyphsForString,
    widthOfGlyph,
    layout,
    getGlyph,
    createSubset,
  };
}

export const minimalTtfFontkit: Fontkit = {
  create(fontData: Uint8Array | ArrayBuffer): Font {
    return parseTrueTypeFont(fontData);
  },
};
