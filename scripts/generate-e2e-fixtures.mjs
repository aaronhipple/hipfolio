#!/usr/bin/env node
/**
 * Deterministic generator / byte checker for the committed synthetic E2E fixtures.
 *
 * Usage:
 *   node scripts/generate-e2e-fixtures.mjs --write   # (re)write e2e/fixtures/synthetic-gig.{pdf,igbset}
 *   node scripts/generate-e2e-fixtures.mjs --check   # read-only byte comparison, exits non-zero on drift
 *
 * All content is original synthetic material (CC0-1.0, see e2e/fixtures/README.md). Output is fully
 * deterministic: no randomness, no current-time values, fixed PDF metadata dates. Paths resolve
 * relative to this script, never the caller's working directory.
 *
 * Check mode never creates directories, writes temporary files, or repairs fixtures; it only reads
 * the committed files and compares them byte-for-byte with bytes computed in memory.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIR = path.join(REPO_ROOT, 'e2e', 'fixtures');
const PDF_PATH = path.join(FIXTURE_DIR, 'synthetic-gig.pdf');
const IGBSET_PATH = path.join(FIXTURE_DIR, 'synthetic-gig.igbset');

/** Filename referenced inside the .igbset: deliberately the underscore form of `synthetic-gig.pdf`. */
const IGBSET_PDF_FILENAME = 'synthetic_gig.pdf';
/** Filename referenced by unmatched entries; intentionally never shipped. */
const MISSING_PDF_FILENAME = 'missing-encore-sheet.pdf';

const FIXED_DATE = new Date('2026-01-01T00:00:00.000Z');
const PAGE_WIDTH = 612; // US Letter
const PAGE_HEIGHT = 792;

/**
 * Setlist entries in order. `title` is the raw .igbset title field (XML-escaped on output).
 * PDF-backed entries cover pages 1–18 of the synthetic PDF exactly once.
 */
const ENTRIES = [
  { pdf: IGBSET_PDF_FILENAME, start: 1, pages: 1, composer: 9001, title: '  Call Time Blues' },
  { pdf: IGBSET_PDF_FILENAME, start: 2, pages: 1, composer: 9002, title: 'Lobby Shuffle' },
  { pdf: IGBSET_PDF_FILENAME, start: 3, pages: 1, composer: 9003, title: 'Green Room Bossa' },
  {
    pdf: IGBSET_PDF_FILENAME,
    start: 4,
    pages: 1,
    composer: 9004,
    title: 'Soundcheck Swing & Sway',
  },
  { pdf: IGBSET_PDF_FILENAME, start: 5, pages: 2, composer: 9005, title: 'Two-Page Feature' },
  { pdf: IGBSET_PDF_FILENAME, start: 7, pages: 1, composer: 9006, title: 'One Page Interlude' },
  { pdf: IGBSET_PDF_FILENAME, start: 8, pages: 3, composer: 9007, title: 'Three-Page Suite' },
  { pdf: IGBSET_PDF_FILENAME, start: 11, pages: 1, composer: 9008, title: 'Almost There' },
  { pdf: IGBSET_PDF_FILENAME, start: 12, pages: 1, composer: 9009, title: 'Duplicate Theme' },
  {
    pdf: IGBSET_PDF_FILENAME,
    start: 13,
    pages: 1,
    composer: 9009,
    title: 'Duplicate Theme||Alternate Edition',
  },
  { pdf: IGBSET_PDF_FILENAME, start: 14, pages: 1, composer: 9010, title: 'Nightcap Waltz' },
  { pdf: IGBSET_PDF_FILENAME, start: 15, pages: 1, composer: 9011, title: 'Encore Blues' },
  { pdf: IGBSET_PDF_FILENAME, start: 16, pages: 1, composer: 9012, title: 'Finale Rag' },
  { pdf: IGBSET_PDF_FILENAME, start: 17, pages: 1, composer: 9013, title: 'Slow Cadence' },
  { pdf: IGBSET_PDF_FILENAME, start: 18, pages: 1, composer: 9014, title: 'Last Call' },
  {
    pdf: MISSING_PDF_FILENAME,
    start: 1,
    pages: 1,
    composer: 9015,
    title: 'Impromptu Encore||By Ear',
  },
  { pdf: MISSING_PDF_FILENAME, start: 2, pages: 1, composer: 9016, title: 'House Lights' },
];

const PDF_PAGE_COUNT = 18;

function xmlEscape(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildIgbset() {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<array>',
    ...ENTRIES.map(
      (e) =>
        `\t<string>${e.start}~70~${xmlEscape(e.pdf)}~${e.composer}~0~0~${e.pages}~${xmlEscape(e.title)}</string>`,
    ),
    '</array>',
    '</plist>',
    '',
  ];
  return new TextEncoder().encode(lines.join('\n'));
}

/** Returns the PDF-backed entry covering a given 1-based page, plus the page's offset within it. */
function entryForPage(page) {
  for (const e of ENTRIES) {
    if (e.pdf === IGBSET_PDF_FILENAME && page >= e.start && page < e.start + e.pages) {
      return { entry: e, offset: page - e.start };
    }
  }
  throw new Error(`No fixture entry covers page ${page}`);
}

function displayTitle(rawTitle) {
  const [main, sub] = rawTitle.trim().split('||');
  return sub ? `${main.trim()} (${sub.trim()})` : main.trim();
}

/** Deterministic pseudo-melody: pitch step (0..8) for note `n` on system `s` of page `p`. */
function pitchStep(p, s, n) {
  return (p * 7 + s * 5 + n * 3 + ((n * n + p) % 4)) % 9;
}

async function buildPdf() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setTitle('HipFolio Synthetic Gig Fixture');
  doc.setAuthor('HipFolio contributors');
  doc.setSubject('Original synthetic sheet-music-like test fixture (CC0-1.0)');
  doc.setCreator('scripts/generate-e2e-fixtures.mjs');
  doc.setProducer('pdf-lib');
  doc.setCreationDate(FIXED_DATE);
  doc.setModificationDate(FIXED_DATE);

  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const ink = rgb(0, 0, 0);
  const grey = rgb(0.35, 0.35, 0.35);

  for (let page = 1; page <= PDF_PAGE_COUNT; page++) {
    const p = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    const { entry, offset } = entryForPage(page);
    const title = displayTitle(entry.title);

    // Header: tune title, chart page label, synthetic composer credit.
    p.drawText(title, { x: 54, y: 730, size: 24, font: bold, color: ink });
    p.drawText(`Chart page ${offset + 1} of ${entry.pages}`, {
      x: 54,
      y: 706,
      size: 12,
      font: regular,
      color: grey,
    });
    p.drawText(`Synthetic Composer No. ${entry.composer}`, {
      x: 380,
      y: 706,
      size: 10,
      font: regular,
      color: grey,
    });

    // Six systems of five-line staves with clef blocks, bar lines and noteheads.
    const left = 54;
    const right = PAGE_WIDTH - 54;
    for (let s = 0; s < 6; s++) {
      const top = 660 - s * 100;
      for (let l = 0; l < 5; l++) {
        const y = top - l * 8;
        p.drawLine({ start: { x: left, y }, end: { x: right, y }, thickness: 1, color: ink });
      }
      // Clef-like glyph block and time-signature marks.
      p.drawRectangle({ x: left + 4, y: top - 36, width: 10, height: 40, color: ink });
      p.drawText('4', { x: left + 22, y: top - 15, size: 14, font: bold, color: ink });
      p.drawText('4', { x: left + 22, y: top - 31, size: 14, font: bold, color: ink });

      // Four bars per system.
      const barStart = left + 40;
      const barWidth = (right - barStart) / 4;
      for (let b = 0; b <= 4; b++) {
        const x = barStart + b * barWidth;
        p.drawLine({
          start: { x, y: top },
          end: { x, y: top - 32 },
          thickness: b === 4 && s === 5 ? 3 : 1.2,
          color: ink,
        });
      }
      // Chord-symbol-like labels above each bar.
      const chords = ['C7', 'F7', 'G-7', 'Bb6'];
      for (let b = 0; b < 4; b++) {
        p.drawText(chords[(b + s + page) % 4], {
          x: barStart + b * barWidth + 6,
          y: top + 10,
          size: 11,
          font: bold,
          color: ink,
        });
      }
      // Four filled noteheads with stems per bar.
      for (let n = 0; n < 16; n++) {
        const bar = Math.floor(n / 4);
        const x = barStart + bar * barWidth + 18 + (n % 4) * ((barWidth - 24) / 4);
        const y = top - 32 + pitchStep(page, s, n) * 4;
        p.drawEllipse({ x, y, xScale: 4.5, yScale: 3.3, color: ink });
        p.drawLine({
          start: { x: x + 4, y },
          end: { x: x + 4, y: y + 24 },
          thickness: 1,
          color: ink,
        });
      }
    }

    // Footer page label for visual verification.
    p.drawText(`Synthetic gig fixture - PDF page ${page} of ${PDF_PAGE_COUNT}`, {
      x: 54,
      y: 40,
      size: 10,
      font: regular,
      color: grey,
    });
  }

  return doc.save({ useObjectStreams: false });
}

async function buildAll() {
  return [
    { path: PDF_PATH, bytes: await buildPdf() },
    { path: IGBSET_PATH, bytes: buildIgbset() },
  ];
}

function rel(p) {
  return path.relative(REPO_ROOT, p);
}

async function check() {
  const outputs = await buildAll();
  const failures = [];
  for (const { path: filePath, bytes } of outputs) {
    let actual;
    try {
      actual = fs.readFileSync(filePath);
    } catch (err) {
      failures.push(`${rel(filePath)}: missing or unreadable (${err.code ?? err.message})`);
      continue;
    }
    if (!Buffer.from(bytes).equals(actual)) {
      failures.push(
        `${rel(filePath)}: bytes differ from generator output (expected ${bytes.byteLength} bytes, found ${actual.byteLength})`,
      );
    }
  }
  if (failures.length > 0) {
    for (const f of failures) console.error(`Synthetic E2E fixture check FAILED: ${f}`);
    console.error(
      'Fixtures are never repaired automatically. If the change is intentional, run ' +
        '`node scripts/generate-e2e-fixtures.mjs --write` locally and commit the result.',
    );
    process.exitCode = 1;
    return;
  }
  console.log(`Synthetic E2E fixtures OK: ${outputs.map((o) => rel(o.path)).join(', ')}`);
}

async function generate() {
  const outputs = await buildAll();
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  for (const { path: filePath, bytes } of outputs) {
    fs.writeFileSync(filePath, bytes);
    console.log(`Wrote ${rel(filePath)} (${bytes.byteLength} bytes)`);
  }
}

const [mode, ...rest] = process.argv.slice(2);
if (rest.length || (mode !== '--check' && mode !== '--write')) {
  console.error('Usage: node scripts/generate-e2e-fixtures.mjs --check | --write');
  process.exit(2);
}

try {
  if (mode === '--check') {
    await check();
  } else {
    await generate();
  }
} catch (err) {
  console.error(err);
  process.exitCode = 1;
}
