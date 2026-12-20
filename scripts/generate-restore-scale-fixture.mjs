#!/usr/bin/env node
/**
 * Opt-in generator for the synthetic Part 5 restore scale fixture.
 *
 * Produces a deterministic STORE ZIP `.gigbundle` with:
 * - 474 unique PDFs (default) whose bytes are a valid tiny PDF head/tail plus
 *   a sparse zero-filled stream body, so the logical archive is ~1.41 GB while
 *   the physical file stays small on sparse-capable filesystems.
 * - ~12k metadata records matching the observed backup shape:
 *   474 pdfFiles + 4,096 songs + 7,287 charts + 18 books + 4 projects + 3 setlists.
 *
 * Generated output is synthetic, deterministic, and must stay out of Git.
 * Default output: <tmpdir>/hipfolio-restore-scale.gigbundle
 *
 * Usage:
 *   node scripts/generate-restore-scale-fixture.mjs
 *   node scripts/generate-restore-scale-fixture.mjs --out /tmp/scale.gigbundle --force
 *   node scripts/generate-restore-scale-fixture.mjs --json
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const SCALE_DEFAULTS = Object.freeze({
  targetBytes: 1_411_630_515,
  pdfCount: 474,
  songCount: 4_096,
  chartCount: 7_287,
  bookCount: 18,
  projectCount: 4,
  setlistCount: 3,
});

const FIXED_DATE = 1;
const DOS_TIME = 0;
const DOS_DATE = 0x0021; // 1980-01-01
const ZERO_CHUNK_BYTES = 512 * 1024;
const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const EOCD_BYTES = 22;
const MANIFEST_NAME = 'manifest.json';

function parseArgs(argv) {
  const options = {
    out: path.join(os.tmpdir(), 'hipfolio-restore-scale.gigbundle'),
    force: false,
    json: false,
    targetBytes: SCALE_DEFAULTS.targetBytes,
    pdfCount: SCALE_DEFAULTS.pdfCount,
    songCount: SCALE_DEFAULTS.songCount,
    chartCount: SCALE_DEFAULTS.chartCount,
    bookCount: SCALE_DEFAULTS.bookCount,
    projectCount: SCALE_DEFAULTS.projectCount,
    setlistCount: SCALE_DEFAULTS.setlistCount,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--force') {
      options.force = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--out') {
      const value = argv[++i];
      if (!value) throw new Error('--out requires a path');
      options.out = value;
    } else if (arg.startsWith('--out=')) {
      options.out = arg.slice('--out='.length);
    } else if (arg.startsWith('--')) {
      const key = arg.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      if (!(key in options) || typeof options[key] === 'boolean') {
        throw new Error(`Unknown option: ${arg}`);
      }
      const value = Number(argv[++i]);
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error(`${arg} requires a positive integer`);
      }
      options[key] = value;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return options;
}

function keepOutOfGit(target) {
  const resolved = path.resolve(target);
  const relative = path.relative(REPO_ROOT, resolved);
  if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
    const ignoredRoot = path.join('test-results', 'restore-scale');
    if (relative !== ignoredRoot && !relative.startsWith(`${ignoredRoot}${path.sep}`)) {
      throw new Error(
        `Refusing to write a generated scale fixture inside the repository: ${resolved}\n` +
          'Use a temp path or test-results/restore-scale/ (ignored).',
      );
    }
  }
  return resolved;
}

function pdfName(index) {
  return `scale-pdf-${String(index).padStart(3, '0')}.pdf`;
}

function buildPdfParts(index, entrySize) {
  const label = `Synthetic Scale PDF ${String(index).padStart(3, '0')}`;
  const content = `BT\n/F1 18 Tf\n54 720 Td\n(${label}) Tj\nET\n`;
  const contentBytes = Buffer.from(content, 'ascii');
  const preamble = Buffer.from(`%PDF-1.4\n% ${label}\n% deterministic sparse fixture\n`, 'ascii');
  const obj = (number, body) => `${number} 0 obj\n${body}\nendobj\n`;

  // Object offsets depend only on the fixed head prefix; the stream length is
  // inserted before the stream keyword. Iterate to satisfy entrySize exactly.
  let padLength = Math.max(0, entrySize - 2048);
  let head;
  let tail;
  for (let attempt = 0; attempt < 12; attempt++) {
    if (padLength < 0) throw new Error('Scale PDF entry is too small for its header');
    const streamLength = contentBytes.byteLength + padLength;
    const o1 = preamble.length;
    const o2 = o1 + Buffer.byteLength(obj(1, '<< /Type /Catalog /Pages 2 0 R >>'));
    const o3 = o2 + Buffer.byteLength(obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'));
    const o4 =
      o3 +
      Buffer.byteLength(
        obj(
          3,
          '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        ),
      );
    const o5 =
      o4 + Buffer.byteLength(obj(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'));
    const streamHead = Buffer.from(`5 0 obj\n<< /Length ${streamLength} >>\nstream\n`, 'ascii');
    head = Buffer.concat([
      preamble,
      Buffer.from(obj(1, '<< /Type /Catalog /Pages 2 0 R >>'), 'ascii'),
      Buffer.from(obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'), 'ascii'),
      Buffer.from(
        obj(
          3,
          '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        ),
        'ascii',
      ),
      Buffer.from(obj(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'), 'ascii'),
      streamHead,
      contentBytes,
    ]);
    const xrefOffset = head.length + padLength + Buffer.byteLength('\nendstream\nendobj\n');
    const xrefLines = [
      'xref',
      '0 6',
      '0000000000 65535 f ',
      `${String(o1).padStart(10, '0')} 00000 n `,
      `${String(o2).padStart(10, '0')} 00000 n `,
      `${String(o3).padStart(10, '0')} 00000 n `,
      `${String(o4).padStart(10, '0')} 00000 n `,
      `${String(o5).padStart(10, '0')} 00000 n `,
      'trailer',
      '<< /Size 6 /Root 1 0 R >>',
      'startxref',
      String(xrefOffset),
      '%%EOF',
      '',
    ];
    tail = Buffer.from(`\nendstream\nendobj\n${xrefLines.join('\n')}`, 'ascii');
    const fitted = entrySize - head.length - tail.length;
    if (fitted === padLength) break;
    padLength = fitted;
    if (attempt === 11) throw new Error('Could not fit sparse PDF parts');
  }
  if (head.length + padLength + tail.length !== entrySize) {
    throw new Error('Sparse PDF entry size mismatch');
  }
  return { head, padLength, tail };
}

function buildManifest({
  pdfRows,
  projectCount,
  bookCount,
  songCount,
  chartCount,
  setlistCount,
  pdfCount,
}) {
  const projects = Array.from({ length: projectCount }, (_, index) => ({
    id: `scale-project-${String(index).padStart(2, '0')}`,
    name: `Synthetic Scale Project ${index}`,
    color: '#3b82f6',
    updatedAt: FIXED_DATE,
  }));
  const books = Array.from({ length: bookCount }, (_, index) => ({
    id: `scale-book-${String(index).padStart(2, '0')}`,
    title: `Synthetic Scale Book ${String(index).padStart(2, '0')}`,
    projectIds: [projects[index % projectCount].id],
    updatedAt: FIXED_DATE,
  }));
  const pdfFiles = pdfRows.map((row, index) => ({
    id: row.id,
    filename: pdfName(index),
    aliases: [],
    pageCount: 1,
    byteSize: row.byteSize,
    kind: 'standalone',
    writtenFor: 'C',
    projectIds: [projects[index % projectCount].id],
    pageAnchors: [],
    createdAt: FIXED_DATE,
    updatedAt: FIXED_DATE,
  }));
  const songs = Array.from({ length: songCount }, (_, index) => ({
    id: `scale-song-${String(index).padStart(4, '0')}`,
    title: `Synthetic Scale Song ${String(index).padStart(4, '0')}`,
    normalizedTitle: `synthetic scale song ${String(index).padStart(4, '0')}`,
    composer: `Synthetic Composer ${index % 97}`,
    tags: index % 5 === 0 ? ['synthetic', 'swing'] : ['synthetic'],
    updatedAt: FIXED_DATE,
  }));
  const charts = Array.from({ length: chartCount }, (_, index) => {
    const song = songs[index % songCount];
    const pdf = pdfFiles[index % pdfCount];
    return {
      id: `scale-chart-${String(index).padStart(5, '0')}`,
      songId: song.id,
      pdfId: pdf.id,
      label: `Synthetic Chart ${String(index).padStart(5, '0')}`,
      writtenFor: 'C',
      pdfStartPage: 1,
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [projects[index % projectCount].id],
      tags: index % 7 === 0 ? ['synthetic', 'scale'] : ['synthetic'],
      updatedAt: FIXED_DATE,
    };
  });
  const setlists = Array.from({ length: setlistCount }, (_, index) => {
    const items = [];
    for (let item = 0; item < 64; item++) {
      const chart = charts[(index * 313 + item * 7) % chartCount];
      items.push({
        id: `scale-setlist-${index}-item-${String(item).padStart(2, '0')}`,
        kind: 'chart',
        chartId: chart.id,
      });
    }
    items.push({
      id: `scale-setlist-${index}-placeholder`,
      kind: 'placeholder',
      title: `Synthetic Placeholder ${index}`,
    });
    return {
      id: `scale-setlist-${String(index).padStart(2, '0')}`,
      name: `Synthetic Scale Set ${String(index).padStart(2, '0')}`,
      projectId: projects[index % projectCount].id,
      items,
      updatedAt: FIXED_DATE,
    };
  });
  const manifest = {
    schemaVersion: 1,
    exportedAt: FIXED_DATE,
    scope: 'full',
    bundleKind: 'full-backup',
    bundleLabel: 'Synthetic Restore Scale Fixture',
    includesPdfBlobs: true,
    books,
    pdfFiles,
    songs,
    charts,
    projects,
    setlists,
    audioTracks: [],
    annotations: [],
  };
  return Buffer.from(JSON.stringify(manifest), 'utf8');
}

function crc32Update(value, bytes) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(bytes, value);
  let crc = value ^ 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function computePdfIdentity(parts, size, zeros) {
  const sha = crypto.createHash('sha256');
  let crc = 0;
  const feed = (bytes) => {
    sha.update(bytes);
    crc = crc32Update(crc, bytes);
  };
  feed(parts.head);
  let remaining = parts.padLength;
  while (remaining > 0) {
    const take = Math.min(remaining, zeros.byteLength);
    feed(take === zeros.byteLength ? zeros : zeros.subarray(0, take));
    remaining -= take;
  }
  feed(parts.tail);
  const hash = sha.digest('hex');
  if (parts.head.byteLength + parts.padLength + parts.tail.byteLength !== size) {
    throw new Error('Unexpected sparse PDF length');
  }
  return { hash, crc };
}

function localHeader(nameLength, crc, size) {
  const header = Buffer.alloc(LOCAL_HEADER_BYTES);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0, 6);
  header.writeUInt16LE(0, 8);
  header.writeUInt16LE(DOS_TIME, 10);
  header.writeUInt16LE(DOS_DATE, 12);
  header.writeUInt32LE(crc >>> 0, 14);
  header.writeUInt32LE(size >>> 0, 18);
  header.writeUInt32LE(size >>> 0, 22);
  header.writeUInt16LE(nameLength, 26);
  header.writeUInt16LE(0, 28);
  return header;
}

function centralHeader(nameLength, crc, size, offset) {
  const header = Buffer.alloc(CENTRAL_HEADER_BYTES);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(0, 8);
  header.writeUInt16LE(0, 10);
  header.writeUInt16LE(DOS_TIME, 12);
  header.writeUInt16LE(DOS_DATE, 14);
  header.writeUInt32LE(crc >>> 0, 16);
  header.writeUInt32LE(size >>> 0, 20);
  header.writeUInt32LE(size >>> 0, 24);
  header.writeUInt16LE(nameLength, 28);
  header.writeUInt16LE(0, 30);
  header.writeUInt16LE(0, 32);
  header.writeUInt16LE(0, 34);
  header.writeUInt16LE(0, 36);
  header.writeUInt32LE(0, 38);
  header.writeUInt32LE(offset >>> 0, 42);
  return header;
}

export function generateRestoreScaleFixture(options = {}) {
  const config = { ...SCALE_DEFAULTS, ...options };
  const out = keepOutOfGit(
    config.out ?? path.join(os.tmpdir(), 'hipfolio-restore-scale.gigbundle'),
  );
  if (fs.existsSync(out) && !config.force) {
    throw new Error(`Output already exists: ${out}\nPass --force to overwrite.`);
  }
  const pdfCount = config.pdfCount;
  const targetBytes = config.targetBytes;
  if (!Number.isSafeInteger(pdfCount) || pdfCount < 1) throw new Error('Invalid pdfCount');
  if (!Number.isSafeInteger(targetBytes) || targetBytes < 64 * 1024) {
    throw new Error('Invalid targetBytes');
  }

  const manifestName = Buffer.from(MANIFEST_NAME, 'ascii');
  // 30-byte local + 46-byte central headers per entry, plus EOCD and manifest.
  const perPdfFixed = LOCAL_HEADER_BYTES + 6 + 64 + 4 + CENTRAL_HEADER_BYTES + 6 + 64 + 4;
  const manifestLocalFixed = LOCAL_HEADER_BYTES + manifestName.byteLength;
  const manifestCentralFixed = CENTRAL_HEADER_BYTES + manifestName.byteLength;
  const fixedWithoutManifest =
    manifestLocalFixed + manifestCentralFixed + EOCD_BYTES + perPdfFixed * pdfCount;

  const placeholderSize = Math.floor((targetBytes - fixedWithoutManifest) / pdfCount);
  const placeholderRows = Array.from({ length: pdfCount }, () => ({
    id: '0'.repeat(64),
    byteSize: placeholderSize,
  }));
  const placeholderManifest = buildManifest({
    pdfRows: placeholderRows,
    ...config,
    pdfCount,
  });
  const baseSize = Math.floor(
    (targetBytes - fixedWithoutManifest - placeholderManifest.byteLength) / pdfCount,
  );
  if (baseSize < 4096) throw new Error('targetBytes is too small for the requested PDF count');
  if (String(baseSize).length !== String(placeholderSize).length) {
    const adjustedPlaceholder = buildManifest({
      pdfRows: placeholderRows.map((row) => ({ ...row, byteSize: baseSize })),
      ...config,
      pdfCount,
    });
    if (adjustedPlaceholder.byteLength !== placeholderManifest.byteLength) {
      throw new Error('Manifest length changed while sizing PDFs');
    }
  }
  const residual =
    targetBytes - fixedWithoutManifest - placeholderManifest.byteLength - baseSize * pdfCount;
  if (residual < 0 || residual >= pdfCount) throw new Error('Invalid residual sizing');

  const zeros = Buffer.alloc(ZERO_CHUNK_BYTES);
  const entries = [];
  const pdfRows = [];
  for (let index = 0; index < pdfCount; index++) {
    const size = baseSize + (index < residual ? 1 : 0);
    const parts = buildPdfParts(index, size);
    const identity = computePdfIdentity(parts, size, zeros);
    pdfRows.push({ id: identity.hash, byteSize: size });
    entries.push({
      index,
      size,
      crc: identity.crc,
      hash: identity.hash,
      head: parts.head,
      padLength: parts.padLength,
      tail: parts.tail,
    });
  }

  const manifest = buildManifest({
    pdfRows,
    ...config,
    pdfCount,
  });
  if (manifest.byteLength !== placeholderManifest.byteLength) {
    throw new Error('Synthetic manifest byte length drifted during generation');
  }
  const manifestCrc = crc32Update(0, manifest);
  const totalBytes =
    fixedWithoutManifest +
    manifest.byteLength +
    entries.reduce((sum, entry) => sum + entry.size, 0);
  if (totalBytes !== targetBytes) {
    throw new Error(`Synthetic archive size ${totalBytes} does not match target ${targetBytes}`);
  }

  fs.mkdirSync(path.dirname(out), { recursive: true });
  const fd = fs.openSync(out, 'w+');
  try {
    const central = [];
    let offset = 0;
    const writeAt = (buffer, position) => {
      const written = fs.writeSync(fd, buffer, 0, buffer.byteLength, position);
      if (written !== buffer.byteLength) throw new Error('Short write while creating fixture');
    };
    const addEntry = (name, crc, size, writer) => {
      const nameBytes = Buffer.from(name, 'ascii');
      const localOffset = offset;
      const header = localHeader(nameBytes.byteLength, crc, size);
      writeAt(header, offset);
      offset += header.byteLength;
      writeAt(nameBytes, offset);
      offset += nameBytes.byteLength;
      writer(offset);
      offset += size;
      central.push({ nameBytes, crc, size, localOffset });
    };

    addEntry(MANIFEST_NAME, manifestCrc, manifest.byteLength, (dataOffset) => {
      writeAt(manifest, dataOffset);
    });
    for (const entry of entries) {
      addEntry(`blobs/${entry.hash}.bin`, entry.crc, entry.size, (dataOffset) => {
        writeAt(entry.head, dataOffset);
        // Leave the zero stream body as a sparse hole.
        writeAt(entry.tail, dataOffset + entry.head.byteLength + entry.padLength);
      });
    }

    const centralOffset = offset;
    let centralSize = 0;
    for (const entry of central) {
      const header = centralHeader(
        entry.nameBytes.byteLength,
        entry.crc,
        entry.size,
        entry.localOffset,
      );
      writeAt(header, offset);
      offset += header.byteLength;
      writeAt(entry.nameBytes, offset);
      offset += entry.nameBytes.byteLength;
      centralSize += header.byteLength + entry.nameBytes.byteLength;
    }
    const eocd = Buffer.alloc(EOCD_BYTES);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(central.length, 8);
    eocd.writeUInt16LE(central.length, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(centralOffset, 16);
    eocd.writeUInt16LE(0, 20);
    writeAt(eocd, offset);
    offset += eocd.byteLength;
    if (offset !== targetBytes) {
      throw new Error(`Wrote ${offset} bytes, expected ${targetBytes}`);
    }
    fs.ftruncateSync(fd, offset);
  } finally {
    fs.closeSync(fd);
  }

  const stat = fs.statSync(out);
  const metadata = {
    projects: config.projectCount,
    books: config.bookCount,
    pdfFiles: pdfCount,
    songs: config.songCount,
    charts: config.chartCount,
    setlists: config.setlistCount,
  };
  return {
    output: out,
    archiveBytes: stat.size,
    physicalBytes: stat.blocks * 512,
    manifestBytes: manifest.byteLength,
    payloadBytes: entries.reduce((sum, entry) => sum + entry.size, 0),
    pdfCount,
    metadata,
    metadataRecords: Object.values(metadata).reduce((sum, value) => sum + value, 0),
    minPdfBytes: baseSize,
    maxPdfBytes: baseSize + (residual > 0 ? 1 : 0),
  };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(
      'Usage: node scripts/generate-restore-scale-fixture.mjs [--out PATH] [--force] [--json]\n' +
        '       [--target-bytes N] [--pdf-count N] [--song-count N] [--chart-count N]\n' +
        '       [--book-count N] [--project-count N] [--setlist-count N]',
    );
    return;
  }
  const result = generateRestoreScaleFixture(options);
  console.log(
    options.json
      ? JSON.stringify(result, null, 2)
      : `Generated synthetic restore scale fixture:\n` +
          `  output: ${result.output}\n` +
          `  archive: ${result.archiveBytes} logical bytes (${result.physicalBytes} physical bytes)\n` +
          `  manifest: ${result.manifestBytes} bytes\n` +
          `  PDFs: ${result.pdfCount} (${result.payloadBytes} payload bytes)\n` +
          `  metadata: ${result.metadataRecords} records ` +
          JSON.stringify(result.metadata),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
