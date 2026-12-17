import type { PDFDocument, PDFFont, PDFPage } from 'pdf-lib';
import { isBookPageMissingInPdf, resolveActiveBookPdf } from '../engine/bookPageResolver';
import { type IgbsetExportEntry, serializeIgbset } from '../engine/igbsetSerializer';
import { resolveChartPdfPages } from '../engine/pageResolver';
import type {
  Book,
  Chart,
  InstrumentTransposition,
  PdfFile,
  Setlist,
  SetlistPlaceholderItem,
  Song,
} from '../model/types';
import { booksSignal, chartsSignal, pdfFilesSignal, songsSignal } from '../state/appState';
import { type BlobStore, blobStore as defaultBlobStore } from '../storage/blobStore';
import { type DrawColors, renderIrealChordChartPage } from './chordPdfRenderer';

export type SetlistExportFormat = 'pdf' | 'individual-zip' | 'floor-pdf' | 'igigbook-zip';

export interface SetlistExportOptions {
  setlist: Setlist;
  format: SetlistExportFormat;
  instrument: InstrumentTransposition;
  respectSlotOverrides?: boolean; // default true
  includeCoverToc?: boolean; // default false
  includePlaceholders?: boolean; // default true
  includeSectionDividers?: boolean; // default false
  // Injectable dependencies (defaulting to app signals / blobStore) for clean unit testing:
  charts?: Chart[];
  songs?: Song[];
  books?: Book[];
  pdfFiles?: PdfFile[];
  blobStore?: BlobStore;
  onProgress?: (progress: { current: number; total: number; label: string }) => void;
}

export interface SetlistExportResult {
  blob: Blob;
  filename: string;
  pdfFilename: string;
  igbsetFilename?: string;
  totalPages: number;
  exportedItemCount: number;
  warnings: string[];
}

const PAGE_WIDTH = 612; // US Letter 8.5 in * 72 pt
const PAGE_HEIGHT = 792; // US Letter 11 in * 72 pt
const MARGIN_X = 54;
const LINES_PER_TOC_PAGE = 32;

const INSTRUMENT_DISPLAY: Record<InstrumentTransposition, string> = {
  C: 'Concert (C)',
  Bb: 'Bb Transposition',
  Eb: 'Eb Transposition',
  Bass: 'Bass Clef',
};

export interface SetlistExportPreviewRow {
  itemId: string;
  orderNumber: number;
  title: string;
  targetInstrument: InstrumentTransposition;
  status: 'native' | 'transposed-chord' | 'fallback' | 'missing';
  sourceLabel: string;
  resolvedHorn?: InstrumentTransposition;
  resolvedChartId?: string;
  resolvedPdfId?: string;
}

export interface SetlistExportPreview {
  rows: SetlistExportPreviewRow[];
  nativeCount: number;
  chordCount: number;
  fallbackCount: number;
  missingCount: number;
}

function resolveStandaloneSiblingForExport(
  chart: Chart,
  effectiveInstrument: InstrumentTransposition,
  setlistProjectId: string | undefined,
  charts: Chart[],
  pdfFilesMap: Map<string, PdfFile>,
): Chart {
  if (chart.bookId) return chart;
  const basePdf = chart.pdfId ? pdfFilesMap.get(chart.pdfId) : undefined;
  const baseHorn = chart.writtenFor ?? basePdf?.writtenFor;
  if (baseHorn === effectiveInstrument) return chart;

  const candidateSiblings = charts.filter((c) => {
    if (c.songId !== chart.songId || c.bookId || c.chordChart || !c.pdfId) return false;
    const sibPdf = pdfFilesMap.get(c.pdfId);
    if (!sibPdf) return false;
    return (c.writtenFor ?? sibPdf.writtenFor) === effectiveInstrument;
  });

  let siblingMatch: Chart | undefined;
  if (setlistProjectId) {
    siblingMatch = candidateSiblings.find((c) => c.projectIds.includes(setlistProjectId));
  }
  if (!siblingMatch && chart.projectIds.length > 0) {
    siblingMatch = candidateSiblings.find((c) =>
      c.projectIds.some((pid) => chart.projectIds.includes(pid)),
    );
  }
  if (!siblingMatch && !setlistProjectId && chart.projectIds.length === 0) {
    siblingMatch = candidateSiblings[0];
  }

  return siblingMatch ?? chart;
}

/**
 * Pure, synchronous pre-export resolution preview. Uses the exact same book, standalone sibling,
 * and chord-chart resolution rules as `exportSetlistPacket` so the user can verify every chart's
 * source and horn transposition before exporting.
 */
export function previewSetlistExportPlan(options: {
  setlist: Setlist;
  instrument: InstrumentTransposition;
  respectSlotOverrides?: boolean;
  charts?: Chart[];
  songs?: Song[];
  books?: Book[];
  pdfFiles?: PdfFile[];
}): SetlistExportPreview {
  const { setlist, instrument, respectSlotOverrides = true } = options;
  const charts = options.charts ?? chartsSignal.value;
  const songs = options.songs ?? songsSignal.value;
  const books = options.books ?? booksSignal.value;
  const pdfFiles = options.pdfFiles ?? pdfFilesSignal.value;

  const chartsMap = new Map<string, Chart>(charts.map((c) => [c.id, c]));
  const songsMap = new Map<string, Song>(songs.map((s) => [s.id, s]));
  const booksMap = new Map<string, Book>(books.map((b) => [b.id, b]));
  const pdfFilesMap = new Map<string, PdfFile>(pdfFiles.map((p) => [p.id, p]));

  const rows: SetlistExportPreviewRow[] = [];
  let nativeCount = 0;
  let chordCount = 0;
  let fallbackCount = 0;
  let missingCount = 0;
  let orderNumber = 0;

  for (const item of setlist.items) {
    if (item.kind !== 'chart') continue;
    orderNumber += 1;

    const chart = chartsMap.get(item.chartId);
    const song = chart ? songsMap.get(chart.songId) : undefined;
    const title = song?.title ?? chart?.label ?? 'Untitled Chart';
    const effectiveInstrument =
      respectSlotOverrides && item.instrumentOverride ? item.instrumentOverride : instrument;

    if (!chart) {
      missingCount += 1;
      rows.push({
        itemId: item.id,
        orderNumber,
        title,
        targetInstrument: effectiveInstrument,
        status: 'missing',
        sourceLabel: 'Chart not found',
      });
      continue;
    }

    const book = chart.bookId ? booksMap.get(chart.bookId) : undefined;

    if (chart.chordChart?.sourceFormat === 'ireal' && chart.chordChart.rawProgression) {
      nativeCount += 1;
      chordCount += 1;
      rows.push({
        itemId: item.id,
        orderNumber,
        title,
        targetInstrument: effectiveInstrument,
        status: 'transposed-chord',
        sourceLabel: book?.title ?? 'Chord Chart',
        resolvedHorn: effectiveInstrument,
        resolvedChartId: chart.id,
      });
      continue;
    }

    const effectiveChart = resolveStandaloneSiblingForExport(
      chart,
      effectiveInstrument,
      setlist.projectId,
      charts,
      pdfFilesMap,
    );

    const pdfFile = effectiveChart.bookId
      ? resolveActiveBookPdf(effectiveChart.bookId, pdfFiles, effectiveInstrument)
      : effectiveChart.pdfId
        ? pdfFilesMap.get(effectiveChart.pdfId)
        : undefined;

    if (!pdfFile || isBookPageMissingInPdf(effectiveChart.bookPage, pdfFile)) {
      missingCount += 1;
      rows.push({
        itemId: item.id,
        orderNumber,
        title,
        targetInstrument: effectiveInstrument,
        status: 'missing',
        sourceLabel: book ? `${book.title} (no PDF)` : 'No PDF linked',
      });
      continue;
    }

    const isTwelveKey = Boolean(pdfFile.twelveKeyLayout ?? book?.twelveKeyLayout);
    const resolvedHorn = effectiveChart.bookId
      ? pdfFile.writtenFor
      : (effectiveChart.writtenFor ?? pdfFile.writtenFor);
    const sourceLabel = book?.title ?? effectiveChart.label ?? pdfFile.filename;

    if (isTwelveKey || resolvedHorn === effectiveInstrument) {
      nativeCount += 1;
      rows.push({
        itemId: item.id,
        orderNumber,
        title,
        targetInstrument: effectiveInstrument,
        status: 'native',
        sourceLabel,
        resolvedHorn: effectiveInstrument,
        resolvedChartId: effectiveChart.id,
        resolvedPdfId: pdfFile.id,
      });
    } else {
      fallbackCount += 1;
      rows.push({
        itemId: item.id,
        orderNumber,
        title,
        targetInstrument: effectiveInstrument,
        status: 'fallback',
        sourceLabel,
        resolvedHorn,
        resolvedChartId: effectiveChart.id,
        resolvedPdfId: pdfFile.id,
      });
    }
  }

  return { rows, nativeCount, chordCount, fallbackCount, missingCount };
}

function sanitizeTrackFilename(rawTitle: string): string {
  const cleaned = rawTitle
    .replace(/[/\\:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned || 'Untitled';
}

/**
 * Converts a setlist name into a filesystem-safe lowercase ASCII slug.
 * Example: "Dec 2026 Gig!" -> "dec-2026-gig", fallback "setlist".
 */
export function sanitizeExportSlug(name: string): string {
  const normalized = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  return normalized.length > 0 ? normalized : 'setlist';
}

/**
 * Normalizes common Unicode music and punctuation glyphs to WinAnsi-safe characters
 * so pdf-lib's StandardFonts (Helvetica / HelveticaBold) never throw encoding errors.
 */
export function sanitizeWinAnsi(text: string): string {
  const replaced = text
    .replace(/♭/g, 'b')
    .replace(/♯/g, '#')
    .replace(/♮/g, '')
    .replace(/[∆Δ]/g, 'maj7')
    .replace(/ø/g, 'm7b5')
    .replace(/[–—−]/g, '-')
    .replace(/[‘’‚]/g, "'")
    .replace(/[“”„]/g, '"')
    .replace(/…/g, '...')
    .replace(/[•·]/g, '-')
    .replace(/\u00a0/g, ' ')
    .replace(/\t/g, '  ');

  // Keep printable ASCII (0x20-0x7E), newline (0x0A), and Latin-1 Supplement (0xA0-0xFF)
  let out = '';
  for (let i = 0; i < replaced.length; i++) {
    const code = replaced.charCodeAt(i);
    if (code === 0x0a || (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff)) {
      out += replaced[i];
    } else if (code === 0x0d) {
      // ignore CR
    } else {
      out += ' ';
    }
  }
  return out;
}

function wrapText(text: string, font: PDFFont, fontSize: number, maxWidth: number): string[] {
  const safe = sanitizeWinAnsi(text);
  const paragraphs = safe.split('\n');
  const lines: string[] = [];

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      lines.push('');
      continue;
    }

    const words = trimmed.split(/\s+/);
    let currentLine = '';

    for (const word of words) {
      const candidate = currentLine ? `${currentLine} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
        currentLine = candidate;
      } else {
        if (currentLine) {
          lines.push(currentLine);
          currentLine = '';
        }
        // If a single word exceeds maxWidth, break it character by character
        if (font.widthOfTextAtSize(word, fontSize) > maxWidth) {
          let chunk = '';
          for (const ch of word) {
            if (font.widthOfTextAtSize(chunk + ch, fontSize) <= maxWidth) {
              chunk += ch;
            } else {
              if (chunk) lines.push(chunk);
              chunk = ch;
            }
          }
          currentLine = chunk;
        } else {
          currentLine = word;
        }
      }
    }

    if (currentLine) {
      lines.push(currentLine);
    }
  }

  return lines;
}

function truncateTextToWidth(
  text: string,
  font: PDFFont,
  fontSize: number,
  maxWidth: number,
): string {
  const safe = sanitizeWinAnsi(text).replace(/\n/g, ' ').trim();
  if (font.widthOfTextAtSize(safe, fontSize) <= maxWidth) {
    return safe;
  }
  const ellipsis = '...';
  const ellipsisWidth = font.widthOfTextAtSize(ellipsis, fontSize);
  let out = '';
  for (const ch of safe) {
    if (font.widthOfTextAtSize(out + ch, fontSize) + ellipsisWidth > maxWidth) {
      break;
    }
    out += ch;
  }
  return `${out.trimEnd()}${ellipsis}`;
}

type TocEntry =
  | {
      kind: 'section';
      title: string;
    }
  | {
      kind: 'item';
      orderNumber: number;
      title: string;
      subtitle?: string;
      key?: string;
      startPage: number;
      pageCount: number;
      isPlaceholder?: boolean;
    };

function renderSectionDividerPage(
  page: PDFPage,
  setlistName: string,
  sectionTitle: string,
  instrument: InstrumentTransposition,
  fontRegular: PDFFont,
  fontBold: PDFFont,
  colors: DrawColors,
): void {
  const safeSetlist = truncateTextToWidth(setlistName, fontRegular, 12, PAGE_WIDTH - MARGIN_X * 2);
  page.drawText(safeSetlist, {
    x: MARGIN_X,
    y: PAGE_HEIGHT - 64,
    size: 12,
    font: fontRegular,
    color: colors.muted,
  });

  page.drawLine({
    start: { x: MARGIN_X, y: PAGE_HEIGHT - 78 },
    end: { x: PAGE_WIDTH - MARGIN_X, y: PAGE_HEIGHT - 78 },
    thickness: 1,
    color: colors.rule,
  });

  const titleSize = 36;
  const maxWidth = PAGE_WIDTH - MARGIN_X * 2;
  const titleLines = wrapText(sectionTitle || 'Section', fontBold, titleSize, maxWidth);
  const lineHeight = titleSize * 1.25;
  const blockHeight = titleLines.length * lineHeight;
  let y = PAGE_HEIGHT / 2 + blockHeight / 2 - titleSize * 0.35;

  for (const line of titleLines) {
    const textWidth = fontBold.widthOfTextAtSize(line, titleSize);
    page.drawText(line, {
      x: (PAGE_WIDTH - textWidth) / 2,
      y,
      size: titleSize,
      font: fontBold,
      color: colors.ink,
    });
    y -= lineHeight;
  }

  const instLabel = INSTRUMENT_DISPLAY[instrument];
  const instWidth = fontRegular.widthOfTextAtSize(instLabel, 11);
  page.drawText(instLabel, {
    x: (PAGE_WIDTH - instWidth) / 2,
    y: 54,
    size: 11,
    font: fontRegular,
    color: colors.muted,
  });
}

function renderPlaceholderStageCardPage(
  page: PDFPage,
  setlistName: string,
  item: SetlistPlaceholderItem,
  fontRegular: PDFFont,
  fontBold: PDFFont,
  colors: DrawColors,
): void {
  const maxWidth = PAGE_WIDTH - MARGIN_X * 2;

  // Header
  const safeSetlist = truncateTextToWidth(setlistName, fontRegular, 11, maxWidth - 110);
  page.drawText(safeSetlist, {
    x: MARGIN_X,
    y: PAGE_HEIGHT - 58,
    size: 11,
    font: fontRegular,
    color: colors.muted,
  });

  const badgeText = 'STAGE CARD';
  const badgeWidth = fontBold.widthOfTextAtSize(badgeText, 10);
  page.drawText(badgeText, {
    x: PAGE_WIDTH - MARGIN_X - badgeWidth,
    y: PAGE_HEIGHT - 58,
    size: 10,
    font: fontBold,
    color: colors.accent,
  });

  page.drawLine({
    start: { x: MARGIN_X, y: PAGE_HEIGHT - 72 },
    end: { x: PAGE_WIDTH - MARGIN_X, y: PAGE_HEIGHT - 72 },
    thickness: 1,
    color: colors.rule,
  });

  // Title
  let cursorY = PAGE_HEIGHT - 134;
  const titleSize = 32;
  const titleLines = wrapText(item.title || 'Untitled Tune', fontBold, titleSize, maxWidth);
  for (const line of titleLines) {
    page.drawText(line, {
      x: MARGIN_X,
      y: cursorY,
      size: titleSize,
      font: fontBold,
      color: colors.ink,
    });
    cursorY -= titleSize * 1.25;
  }

  // Key & Tempo metadata row
  const metaParts: string[] = [];
  if (item.key?.display) {
    metaParts.push(`Key: ${sanitizeWinAnsi(item.key.display)}`);
  }
  if (item.tempo?.trim()) {
    metaParts.push(`Tempo: ${sanitizeWinAnsi(item.tempo.trim())}`);
  }

  if (metaParts.length > 0) {
    cursorY -= 12;
    const metaText = metaParts.join('    |    ');
    const metaLines = wrapText(metaText, fontBold, 18, maxWidth);
    for (const line of metaLines) {
      page.drawText(line, {
        x: MARGIN_X,
        y: cursorY,
        size: 18,
        font: fontBold,
        color: colors.secondary,
      });
      cursorY -= 26;
    }
  }

  cursorY -= 14;
  page.drawLine({
    start: { x: MARGIN_X, y: cursorY },
    end: { x: PAGE_WIDTH - MARGIN_X, y: cursorY },
    thickness: 1,
    color: colors.rule,
  });

  // Stage notes
  if (item.note?.trim()) {
    cursorY -= 32;
    page.drawText('STAGE NOTES', {
      x: MARGIN_X,
      y: cursorY,
      size: 10,
      font: fontBold,
      color: colors.muted,
    });

    cursorY -= 24;
    const noteFontSize = 16;
    const noteLineHeight = 24;
    const noteLines = wrapText(item.note.trim(), fontRegular, noteFontSize, maxWidth);

    for (const line of noteLines) {
      if (cursorY < 72) break;
      if (line.length > 0) {
        page.drawText(line, {
          x: MARGIN_X,
          y: cursorY,
          size: noteFontSize,
          font: fontRegular,
          color: colors.ink,
        });
      }
      cursorY -= noteLineHeight;
    }
  }

  if (item.sourceHint) {
    const hintText = truncateTextToWidth(
      `Source hint: ${item.sourceHint.pdfFilename} (p. ${item.sourceHint.startPage})`,
      fontRegular,
      10,
      maxWidth,
    );
    page.drawText(hintText, {
      x: MARGIN_X,
      y: 48,
      size: 10,
      font: fontRegular,
      color: colors.muted,
    });
  }
}

function renderTocPages(
  outDoc: PDFDocument,
  setlistName: string,
  instrument: InstrumentTransposition,
  tocEntries: TocEntry[],
  totalPages: number,
  tocPageCount: number,
  fontRegular: PDFFont,
  fontBold: PDFFont,
  colors: DrawColors,
): void {
  const maxWidth = PAGE_WIDTH - MARGIN_X * 2;

  for (let pageIdx = 0; pageIdx < tocPageCount; pageIdx++) {
    const page = outDoc.insertPage(pageIdx, [PAGE_WIDTH, PAGE_HEIGHT]);
    const slice = tocEntries.slice(
      pageIdx * LINES_PER_TOC_PAGE,
      (pageIdx + 1) * LINES_PER_TOC_PAGE,
    );

    // Header
    const headerTitle =
      pageIdx === 0
        ? truncateTextToWidth(setlistName || 'Setlist', fontBold, 22, maxWidth)
        : truncateTextToWidth(`${setlistName || 'Setlist'} (cont.)`, fontBold, 18, maxWidth);

    page.drawText(headerTitle, {
      x: MARGIN_X,
      y: PAGE_HEIGHT - 60,
      size: pageIdx === 0 ? 22 : 18,
      font: fontBold,
      color: colors.ink,
    });

    const subtitleText = `${INSTRUMENT_DISPLAY[instrument]}  -  ${totalPages} pages${
      tocPageCount > 1 ? `  -  Index ${pageIdx + 1} / ${tocPageCount}` : ''
    }`;
    page.drawText(sanitizeWinAnsi(subtitleText), {
      x: MARGIN_X,
      y: PAGE_HEIGHT - 82,
      size: 11,
      font: fontRegular,
      color: colors.muted,
    });

    page.drawLine({
      start: { x: MARGIN_X, y: PAGE_HEIGHT - 94 },
      end: { x: PAGE_WIDTH - MARGIN_X, y: PAGE_HEIGHT - 94 },
      thickness: 1,
      color: colors.rule,
    });

    let y = PAGE_HEIGHT - 120;
    const rowHeight = 19.5;

    for (const entry of slice) {
      if (entry.kind === 'section') {
        const secLabel = truncateTextToWidth(entry.title.toUpperCase(), fontBold, 10, maxWidth);
        page.drawText(secLabel, {
          x: MARGIN_X,
          y,
          size: 10,
          font: fontBold,
          color: colors.accent,
        });
      } else {
        const pageRange =
          entry.pageCount > 1
            ? `p. ${entry.startPage}-${entry.startPage + entry.pageCount - 1}`
            : `p. ${entry.startPage}`;
        const pageWidth = fontBold.widthOfTextAtSize(pageRange, 11);

        const numPrefix = `${entry.orderNumber}. `;
        const metaParts: string[] = [];
        if (entry.key) metaParts.push(`[${sanitizeWinAnsi(entry.key)}]`);
        if (entry.subtitle) metaParts.push(sanitizeWinAnsi(entry.subtitle));
        const metaSuffix = metaParts.length > 0 ? `  -  ${metaParts.join('  ')}` : '';

        const availableTitleWidth = maxWidth - pageWidth - 20;
        const leftText = truncateTextToWidth(
          `${numPrefix}${entry.title}${metaSuffix}`,
          fontRegular,
          11,
          availableTitleWidth,
        );

        page.drawText(leftText, {
          x: MARGIN_X,
          y,
          size: 11,
          font: fontRegular,
          color: entry.isPlaceholder ? colors.secondary : colors.ink,
        });

        page.drawText(pageRange, {
          x: PAGE_WIDTH - MARGIN_X - pageWidth,
          y,
          size: 11,
          font: fontBold,
          color: colors.ink,
        });
      }
      y -= rowHeight;
    }
  }
}

/**
 * Exports a setlist to either a merged PDF or an iGigBook packet ZIP
 * containing the merged PDF and matching `Set_<name>.igbset` index.
 */
const MAX_CACHED_SOURCE_DOCS = 2;

/**
 * Bounded LRU cache for parsed `pdf-lib` `PDFDocument` source books.
 * Keeps at most `maxDocs` non-null `PDFDocument` instances in memory at once
 * while retaining `null` entries for broken/missing PDFs so they aren't retried.
 */
function createBoundedSourceDocCache(maxDocs = MAX_CACHED_SOURCE_DOCS) {
  const cache = new Map<string, PDFDocument | null>();

  function get(pdfId: string): PDFDocument | null | undefined {
    if (!cache.has(pdfId)) {
      return undefined;
    }
    const value = cache.get(pdfId) ?? null;
    if (value !== null) {
      cache.delete(pdfId);
      cache.set(pdfId, value);
    }
    return value;
  }

  function set(pdfId: string, doc: PDFDocument | null): void {
    if (cache.has(pdfId)) {
      cache.delete(pdfId);
    }
    cache.set(pdfId, doc);

    if (doc !== null) {
      let nonNullCount = 0;
      for (const val of cache.values()) {
        if (val !== null) nonNullCount++;
      }
      if (nonNullCount > maxDocs) {
        for (const [key, val] of cache.entries()) {
          if (val !== null) {
            cache.delete(key);
            break;
          }
        }
      }
    }
  }

  return { get, set };
}

export async function exportSetlistPacket(
  options: SetlistExportOptions,
): Promise<SetlistExportResult> {
  const {
    setlist,
    format,
    instrument,
    respectSlotOverrides = true,
    includeCoverToc = false,
    includePlaceholders = true,
    includeSectionDividers = false,
    onProgress,
  } = options;

  const charts = options.charts ?? chartsSignal.value;
  const songs = options.songs ?? songsSignal.value;
  const books = options.books ?? booksSignal.value;
  const pdfFiles = options.pdfFiles ?? pdfFilesSignal.value;
  const store = options.blobStore ?? defaultBlobStore;

  const chartsMap = new Map<string, Chart>(charts.map((c) => [c.id, c]));
  const songsMap = new Map<string, Song>(songs.map((s) => [s.id, s]));
  const booksMap = new Map<string, Book>(books.map((b) => [b.id, b]));
  const pdfFilesMap = new Map<string, PdfFile>(pdfFiles.map((p) => [p.id, p]));

  const slug = sanitizeExportSlug(setlist.name);
  const instSlug = instrument.toLowerCase();
  const baseName = format === 'floor-pdf' ? `${slug}-floor` : `${slug}-${instSlug}`;
  const pdfFilename = `${baseName}.pdf`;
  const igbsetFilename = format === 'igigbook-zip' ? `Set_${baseName}.igbset` : undefined;
  const filename =
    format === 'igigbook-zip'
      ? `${baseName}-igigbook.zip`
      : format === 'individual-zip'
        ? `${baseName}-charts.zip`
        : pdfFilename;

  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');

  // Individual PDFs (.zip): one numbered PDF per tune in exact setlist order
  if (format === 'individual-zip') {
    const { Zip, ZipPassThrough } = await import('fflate');
    const zipChunks: Uint8Array[] = [];
    let resolveZip!: () => void;
    let rejectZip!: (err: unknown) => void;
    const zipDone = new Promise<void>((resolve, reject) => {
      resolveZip = resolve;
      rejectZip = reject;
    });
    const zipper = new Zip((err, chunk, final) => {
      if (err) {
        rejectZip(err);
        return;
      }
      if (chunk && chunk.byteLength > 0) zipChunks.push(chunk);
      if (final) resolveZip();
    });

    const addFileToZip = (entryName: string, bytes: Uint8Array) => {
      const entry = new ZipPassThrough(entryName);
      zipper.add(entry);
      entry.push(bytes, true);
    };

    const colors: DrawColors = {
      ink: rgb(0.08, 0.1, 0.14),
      secondary: rgb(0.28, 0.34, 0.42),
      muted: rgb(0.45, 0.5, 0.58),
      rule: rgb(0.82, 0.85, 0.9),
      surface: rgb(0.96, 0.97, 0.98),
      accent: rgb(0.01, 0.52, 0.78),
    };

    // Optional Oswald TrueType fonts for vector chord charts
    let oswaldRegBytes: ArrayBuffer | null = null;
    let oswaldMedBytes: ArrayBuffer | null = null;
    const hasIreal = setlist.items.some((it) => {
      if (it.kind !== 'chart') return false;
      const c = chartsMap.get(it.chartId);
      return Boolean(c?.chordChart?.sourceFormat === 'ireal' && c.chordChart.rawProgression);
    });
    if (hasIreal) {
      try {
        const baseUrl = import.meta.env.BASE_URL ?? '/';
        const [regRes, medRes] = await Promise.all([
          fetch(`${baseUrl}fonts/oswald-latin-400.ttf`),
          fetch(`${baseUrl}fonts/oswald-latin-500.ttf`),
        ]);
        if (regRes.ok && medRes.ok) {
          [oswaldRegBytes, oswaldMedBytes] = await Promise.all([
            regRes.arrayBuffer(),
            medRes.arrayBuffer(),
          ]);
        }
      } catch {
        oswaldRegBytes = null;
        oswaldMedBytes = null;
      }
    }

    const fontkitMod = oswaldRegBytes && oswaldMedBytes ? await import('@pdf-lib/fontkit') : null;
    const sourceDocCache = createBoundedSourceDocCache();
    async function loadSourcePdf(pdfFile: PdfFile): Promise<PDFDocument | null> {
      const cached = sourceDocCache.get(pdfFile.id);
      if (cached !== undefined) return cached;
      try {
        const bytes = await store.get(pdfFile.id);
        if (!bytes || bytes.byteLength === 0) {
          sourceDocCache.set(pdfFile.id, null);
          return null;
        }
        const loaded = await PDFDocument.load(bytes, { ignoreEncryption: true });
        sourceDocCache.set(pdfFile.id, loaded);
        return loaded;
      } catch {
        sourceDocCache.set(pdfFile.id, null);
        return null;
      }
    }

    const warnings: string[] = [];
    let exportedItemCount = 0;
    let totalPages = 0;
    const tuneTotal = setlist.items.filter((it) => it.kind !== 'section').length;
    const padWidth = tuneTotal >= 100 ? 3 : 2;
    const usedNames = new Set<string>();
    const makeUniqueZipName = (orderNum: number, rawTitle: string) => {
      const prefix = String(orderNum).padStart(padWidth, '0');
      const clean = sanitizeTrackFilename(rawTitle);
      let candidate = `${prefix} - ${clean}.pdf`;
      let suffix = 2;
      while (usedNames.has(candidate.toLowerCase())) {
        candidate = `${prefix} - ${clean} (${suffix}).pdf`;
        suffix += 1;
      }
      usedNames.add(candidate.toLowerCase());
      return candidate;
    };

    if (includeCoverToc) {
      const floorRes = await exportSetlistPacket({
        ...options,
        format: 'floor-pdf',
        onProgress: undefined,
      });
      const floorBytes = new Uint8Array(await floorRes.blob.arrayBuffer());
      const floorName = `${'0'.repeat(padWidth)} - Setlist.pdf`;
      usedNames.add(floorName.toLowerCase());
      addFileToZip(floorName, floorBytes);
      totalPages += floorRes.totalPages;
    }

    let orderNum = 0;
    const totalItems = setlist.items.length;

    for (let i = 0; i < totalItems; i++) {
      const item = setlist.items[i];
      if (item.kind === 'section') continue;

      if (item.kind === 'placeholder') {
        onProgress?.({ current: i + 1, total: totalItems, label: item.title });
        if (!includePlaceholders) continue;
        orderNum += 1;
        const itemDoc = await PDFDocument.create();
        itemDoc.setTitle(sanitizeWinAnsi(item.title));
        itemDoc.setCreator('HipFolio');
        const fReg = await itemDoc.embedFont(StandardFonts.Helvetica);
        const fBold = await itemDoc.embedFont(StandardFonts.HelveticaBold);
        const cardPage = itemDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
        renderPlaceholderStageCardPage(cardPage, setlist.name, item, fReg, fBold, colors);
        addFileToZip(makeUniqueZipName(orderNum, item.title), await itemDoc.save());
        totalPages += 1;
        exportedItemCount += 1;
        continue;
      }

      const chart = chartsMap.get(item.chartId);
      const song = chart ? songsMap.get(chart.songId) : undefined;
      const displayTitle = song?.title ?? chart?.label ?? 'Untitled Chart';
      onProgress?.({ current: i + 1, total: totalItems, label: displayTitle });

      if (!chart) {
        warnings.push(`Skipped missing chart "${item.chartId}".`);
        continue;
      }

      const effectiveInstrument =
        respectSlotOverrides && item.instrumentOverride ? item.instrumentOverride : instrument;
      const book = chart.bookId ? booksMap.get(chart.bookId) : undefined;

      if (chart.chordChart?.sourceFormat === 'ireal' && chart.chordChart.rawProgression) {
        orderNum += 1;
        const itemDoc = await PDFDocument.create();
        itemDoc.setTitle(sanitizeWinAnsi(displayTitle));
        itemDoc.setCreator('HipFolio');
        const fReg = await itemDoc.embedFont(StandardFonts.Helvetica);
        const fBold = await itemDoc.embedFont(StandardFonts.HelveticaBold);
        let cReg = fReg;
        let cBold = fBold;
        if (fontkitMod && oswaldRegBytes && oswaldMedBytes) {
          itemDoc.registerFontkit(fontkitMod.default);
          cReg = await itemDoc.embedFont(oswaldRegBytes);
          cBold = await itemDoc.embedFont(oswaldMedBytes);
        }
        const chordPage = itemDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
        renderIrealChordChartPage({
          page: chordPage,
          title: displayTitle,
          composer: song?.composer,
          style: chart.chordChart.style,
          bookTitle: book?.title,
          setlistName: setlist.name,
          rawProgression: chart.chordChart.rawProgression,
          originalKey: chart.key?.display,
          targetKey:
            item.targetKey?.display ?? chart.chordChart.preferredKey?.display ?? chart.key?.display,
          instrument: effectiveInstrument,
          fontRegular: cReg,
          fontBold: cBold,
          colors,
        });
        addFileToZip(makeUniqueZipName(orderNum, displayTitle), await itemDoc.save());
        totalPages += itemDoc.getPageCount();
        exportedItemCount += 1;
        continue;
      }

      const effectiveChart = resolveStandaloneSiblingForExport(
        chart,
        effectiveInstrument,
        setlist.projectId,
        charts,
        pdfFilesMap,
      );
      const pdfFile = effectiveChart.bookId
        ? resolveActiveBookPdf(effectiveChart.bookId, pdfFiles, effectiveInstrument)
        : effectiveChart.pdfId
          ? pdfFilesMap.get(effectiveChart.pdfId)
          : undefined;

      if (!pdfFile) {
        warnings.push(
          `Skipped "${displayTitle}": no PDF file linked${book ? ` for "${book.title}"` : ''}.`,
        );
        continue;
      }
      if (isBookPageMissingInPdf(effectiveChart.bookPage, pdfFile)) {
        warnings.push(
          `Skipped "${displayTitle}": book page ${effectiveChart.bookPage} is marked missing in "${pdfFile.filename}".`,
        );
        continue;
      }

      const sourceDoc = await loadSourcePdf(pdfFile);
      if (!sourceDoc) {
        warnings.push(
          `Skipped "${displayTitle}": PDF blob "${pdfFile.filename}" could not be loaded.`,
        );
        continue;
      }

      const resolvedPages = resolveChartPdfPages(effectiveChart, pdfFile, {
        targetKey: item.targetKey,
        activeInstrument: effectiveInstrument,
        twelveKeyLayout: pdfFile.twelveKeyLayout ?? book?.twelveKeyLayout,
      });
      const sourcePageCount = sourceDoc.getPageCount();
      const validPages = resolvedPages.filter((p) => p >= 1 && p <= sourcePageCount);
      if (validPages.length === 0) {
        warnings.push(
          `Skipped "${displayTitle}": resolved page(s) [${resolvedPages.join(', ')}] out of range for "${pdfFile.filename}" (${sourcePageCount} pages).`,
        );
        continue;
      }

      const isTwelveKey = Boolean(pdfFile.twelveKeyLayout ?? book?.twelveKeyLayout);
      const resolvedHorn = effectiveChart.bookId
        ? pdfFile.writtenFor
        : (effectiveChart.writtenFor ?? pdfFile.writtenFor);
      if (!isTwelveKey && resolvedHorn && resolvedHorn !== effectiveInstrument) {
        warnings.push(
          `"${displayTitle}": no ${effectiveInstrument} part found — exported ${resolvedHorn} fallback.`,
        );
      }

      orderNum += 1;
      const itemDoc = await PDFDocument.create();
      itemDoc.setTitle(sanitizeWinAnsi(displayTitle));
      itemDoc.setCreator('HipFolio');
      const copiedPages = await itemDoc.copyPages(
        sourceDoc,
        validPages.map((p) => p - 1),
      );
      for (const p of copiedPages) {
        itemDoc.addPage(p);
      }
      addFileToZip(makeUniqueZipName(orderNum, displayTitle), await itemDoc.save());
      totalPages += copiedPages.length;
      exportedItemCount += 1;
    }

    if (exportedItemCount === 0 && !includeCoverToc) {
      throw new Error(
        warnings.length > 0
          ? `No pages could be exported. ${warnings[0]}`
          : 'No exportable items found in this setlist.',
      );
    }

    zipper.end();
    await zipDone;

    const blob = new Blob(zipChunks as BlobPart[], { type: 'application/zip' });
    return {
      blob,
      filename,
      pdfFilename,
      totalPages,
      exportedItemCount,
      warnings,
    };
  }

  const outDoc = await PDFDocument.create();
  outDoc.setTitle(sanitizeWinAnsi(setlist.name || 'Setlist'));
  outDoc.setCreator('HipFolio');
  if (format === 'pdf' || format === 'igigbook-zip') {
    outDoc.setKeywords(['hipfolio:flattened-setlist']);
  }

  const fontRegular = await outDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await outDoc.embedFont(StandardFonts.HelveticaBold);

  // Fast path: 1-page bold high-contrast Floor Setlist PDF (wedge-monitor sheet, no charts)
  if (format === 'floor-pdf') {
    const black = rgb(0, 0, 0);
    const darkGray = rgb(0.25, 0.25, 0.25);
    const ruleGray = rgb(0.78, 0.78, 0.78);
    const headerBg = rgb(0.1, 0.1, 0.1);
    const white = rgb(1, 1, 1);

    const floorMarginX = 42;
    const floorTopY = PAGE_HEIGHT - 44;
    const floorBottomY = 42;
    const usableWidth = PAGE_WIDTH - floorMarginX * 2;

    const totalRows = setlist.items.length;
    const tuneTotal = setlist.items.filter((it) => it.kind !== 'section').length;

    // Auto-scale typography for stage-floor readability while fitting 1 page up to ~30 rows
    const titleSize = totalRows <= 14 ? 22 : totalRows <= 22 ? 17 : totalRows <= 30 ? 14 : 12.5;
    const metaSize = Math.max(9.5, titleSize * 0.58);
    const sectionSize = Math.max(11, titleSize * 0.72);
    const rowHeight = totalRows <= 14 ? 38 : totalRows <= 22 ? 28 : totalRows <= 30 ? 22 : 19;
    const sectionHeight = Math.round(rowHeight * 0.92);

    const drawPageHeader = (page: PDFPage, pageNum: number) => {
      const heading = sanitizeWinAnsi(
        pageNum === 1 ? setlist.name || 'Setlist' : `${setlist.name || 'Setlist'} (cont.)`,
      );
      page.drawText(heading, {
        x: floorMarginX,
        y: floorTopY - 22,
        size: 24,
        font: fontBold,
        color: black,
      });
      const countLabel = sanitizeWinAnsi(`${tuneTotal} ${tuneTotal === 1 ? 'tune' : 'tunes'}`);
      const countW = fontRegular.widthOfTextAtSize(countLabel, 11);
      page.drawText(countLabel, {
        x: PAGE_WIDTH - floorMarginX - countW,
        y: floorTopY - 18,
        size: 11,
        font: fontRegular,
        color: darkGray,
      });
      page.drawLine({
        start: { x: floorMarginX, y: floorTopY - 32 },
        end: { x: PAGE_WIDTH - floorMarginX, y: floorTopY - 32 },
        thickness: 2,
        color: black,
      });
      return floorTopY - 46;
    };

    let pageNum = 1;
    let page = outDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    let cursorY = drawPageHeader(page, pageNum);
    let tuneIdx = 0;

    for (let i = 0; i < setlist.items.length; i++) {
      const item = setlist.items[i];
      const neededHeight = item.kind === 'section' ? sectionHeight + 6 : rowHeight;

      if (cursorY - neededHeight < floorBottomY) {
        pageNum += 1;
        page = outDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
        cursorY = drawPageHeader(page, pageNum);
      }

      if (item.kind === 'section') {
        if (i > 0) cursorY -= 4;
        const barH = sectionSize + 8;
        page.drawRectangle({
          x: floorMarginX,
          y: cursorY - barH + 3,
          width: usableWidth,
          height: barH,
          color: headerBg,
        });
        page.drawText(sanitizeWinAnsi(item.title.toUpperCase()), {
          x: floorMarginX + 8,
          y: cursorY - barH + 7,
          size: sectionSize,
          font: fontBold,
          color: white,
        });
        cursorY -= barH + 6;
        continue;
      }

      tuneIdx += 1;
      let rawTitle = '';
      let rawKey = '';
      let rawCue = '';

      if (item.kind === 'placeholder') {
        rawTitle = item.title;
        rawKey = item.key?.display ?? '';
        rawCue = [item.tempo, item.note].filter(Boolean).join(' · ');
      } else {
        const chart = chartsMap.get(item.chartId);
        const song = chart ? songsMap.get(chart.songId) : undefined;
        rawTitle = song?.title ?? chart?.label ?? 'Untitled';
        rawKey =
          item.targetKey?.display ??
          chart?.chordChart?.preferredKey?.display ??
          chart?.key?.display ??
          '';
        rawCue = [item.tempo, item.note].filter(Boolean).join(' · ');
      }

      const keyText = sanitizeWinAnsi(rawKey);
      const keyW = keyText ? fontBold.widthOfTextAtSize(keyText, titleSize) : 0;
      const cueText = sanitizeWinAnsi(rawCue);
      const numText = `${tuneIdx}.`;
      const numColW = fontBold.widthOfTextAtSize('99.', titleSize) + 8;

      const maxMainWidth = usableWidth - numColW - (keyW > 0 ? keyW + 14 : 0);
      let titleText = sanitizeWinAnsi(rawTitle);
      while (
        titleText.length > 3 &&
        fontBold.widthOfTextAtSize(titleText, titleSize) > maxMainWidth
      ) {
        titleText = `${titleText.slice(0, -2)}…`;
      }

      const textBaselineY = cursorY - titleSize;
      page.drawText(numText, {
        x: floorMarginX,
        y: textBaselineY,
        size: titleSize,
        font: fontBold,
        color: darkGray,
      });
      page.drawText(titleText, {
        x: floorMarginX + numColW,
        y: textBaselineY,
        size: titleSize,
        font: fontBold,
        color: black,
      });

      if (cueText) {
        const titleW = fontBold.widthOfTextAtSize(titleText, titleSize);
        const remainingForCue = maxMainWidth - titleW - 10;
        if (remainingForCue > 40) {
          let fittedCue = cueText;
          while (
            fittedCue.length > 3 &&
            fontRegular.widthOfTextAtSize(fittedCue, metaSize) > remainingForCue
          ) {
            fittedCue = `${fittedCue.slice(0, -2)}…`;
          }
          page.drawText(fittedCue, {
            x: floorMarginX + numColW + titleW + 10,
            y: textBaselineY + 1,
            size: metaSize,
            font: fontRegular,
            color: darkGray,
          });
        }
      }

      if (keyText) {
        page.drawText(keyText, {
          x: PAGE_WIDTH - floorMarginX - keyW,
          y: textBaselineY,
          size: titleSize,
          font: fontBold,
          color: black,
        });
      }

      // Subtle hairline divider between tunes
      const lineY = cursorY - rowHeight + 4;
      page.drawLine({
        start: { x: floorMarginX, y: lineY },
        end: { x: PAGE_WIDTH - floorMarginX, y: lineY },
        thickness: 0.5,
        color: ruleGray,
      });

      cursorY -= rowHeight;
    }

    const pdfBytes = await outDoc.save();
    return {
      blob: new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }),
      filename,
      pdfFilename,
      totalPages: outDoc.getPageCount(),
      exportedItemCount: tuneIdx,
      warnings: [],
    };
  }

  const hasIrealCharts = setlist.items.some((item) => {
    if (item.kind !== 'chart') return false;
    const chart = chartsMap.get(item.chartId);
    return Boolean(chart?.chordChart?.sourceFormat === 'ireal' && chart.chordChart.rawProgression);
  });

  let chordFontRegular = fontRegular;
  let chordFontBold = fontBold;

  if (hasIrealCharts) {
    try {
      const baseUrl = import.meta.env.BASE_URL ?? '/';
      const oswaldRegularUrl = `${baseUrl}fonts/oswald-latin-400.ttf`;
      const oswaldMediumUrl = `${baseUrl}fonts/oswald-latin-500.ttf`;
      const { default: fontkit } = await import('@pdf-lib/fontkit');
      outDoc.registerFontkit(fontkit);
      const [regRes, medRes] = await Promise.all([fetch(oswaldRegularUrl), fetch(oswaldMediumUrl)]);
      if (regRes.ok && medRes.ok) {
        const [regBytes, medBytes] = await Promise.all([
          regRes.arrayBuffer(),
          medRes.arrayBuffer(),
        ]);
        chordFontRegular = await outDoc.embedFont(regBytes);
        chordFontBold = await outDoc.embedFont(medBytes);
      }
    } catch {
      // Safe fallback to StandardFonts (e.g. unit test environments without a fetch server)
      chordFontRegular = fontRegular;
      chordFontBold = fontBold;
    }
  }

  const colors: DrawColors = {
    ink: rgb(0.08, 0.1, 0.14),
    secondary: rgb(0.28, 0.34, 0.42),
    muted: rgb(0.45, 0.5, 0.58),
    rule: rgb(0.82, 0.85, 0.9),
    surface: rgb(0.96, 0.97, 0.98),
    accent: rgb(0.01, 0.52, 0.78),
  };

  const sourceDocCache = createBoundedSourceDocCache();

  async function loadSourceDoc(pdfFile: PdfFile): Promise<PDFDocument | null> {
    const cached = sourceDocCache.get(pdfFile.id);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const bytes = await store.get(pdfFile.id);
      if (!bytes || bytes.byteLength === 0) {
        sourceDocCache.set(pdfFile.id, null);
        return null;
      }
      const loaded = await PDFDocument.load(bytes, { ignoreEncryption: true });
      sourceDocCache.set(pdfFile.id, loaded);
      return loaded;
    } catch {
      sourceDocCache.set(pdfFile.id, null);
      return null;
    }
  }

  const igbsetEntries: IgbsetExportEntry[] = [];
  const tocEntries: TocEntry[] = [];
  const warnings: string[] = [];
  let exportedItemCount = 0;
  let tocOrderNumber = 0;

  const totalItems = setlist.items.length;

  for (let i = 0; i < totalItems; i++) {
    const item = setlist.items[i];

    if (item.kind === 'section') {
      onProgress?.({ current: i + 1, total: totalItems, label: item.title });
      tocEntries.push({ kind: 'section', title: item.title });

      if (includeSectionDividers) {
        const dividerPage = outDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
        renderSectionDividerPage(
          dividerPage,
          setlist.name,
          item.title,
          instrument,
          fontRegular,
          fontBold,
          colors,
        );
        exportedItemCount++;
      }
      continue;
    }

    if (item.kind === 'placeholder') {
      onProgress?.({ current: i + 1, total: totalItems, label: item.title });
      if (!includePlaceholders) {
        continue;
      }

      const startPage = outDoc.getPageCount() + 1;
      const cardPage = outDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
      renderPlaceholderStageCardPage(cardPage, setlist.name, item, fontRegular, fontBold, colors);

      const subtitle = item.key?.display ? `Key: ${item.key.display}` : 'Stage Card';
      igbsetEntries.push({
        startPage,
        pageCount: 1,
        pdfFilename,
        title: item.title,
        subtitle,
      });

      tocOrderNumber++;
      tocEntries.push({
        kind: 'item',
        orderNumber: tocOrderNumber,
        title: item.title,
        subtitle: 'Stage Card',
        key: item.key?.display,
        startPage,
        pageCount: 1,
        isPlaceholder: true,
      });

      exportedItemCount++;
      continue;
    }

    // item.kind === 'chart'
    const chart = chartsMap.get(item.chartId);
    if (!chart) {
      warnings.push(`Skipped missing chart reference (${item.chartId}).`);
      onProgress?.({ current: i + 1, total: totalItems, label: 'Missing chart' });
      continue;
    }

    const song = songsMap.get(chart.songId);
    const book = chart.bookId ? booksMap.get(chart.bookId) : undefined;
    const displayTitle = song?.title ?? chart.label ?? 'Untitled';

    onProgress?.({ current: i + 1, total: totalItems, label: displayTitle });

    const effectiveInstrument: InstrumentTransposition =
      respectSlotOverrides && item.instrumentOverride ? item.instrumentOverride : instrument;

    if (chart.chordChart?.sourceFormat === 'ireal' && chart.chordChart.rawProgression) {
      const startPage = outDoc.getPageCount() + 1;
      const chordPage = outDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
      const { effectiveKey } = renderIrealChordChartPage({
        page: chordPage,
        title: displayTitle,
        composer: song?.composer,
        style: chart.chordChart.style,
        bookTitle: book?.title,
        setlistName: setlist.name,
        rawProgression: chart.chordChart.rawProgression,
        originalKey: chart.key?.display,
        targetKey:
          item.targetKey?.display ?? chart.chordChart.preferredKey?.display ?? chart.key?.display,
        instrument: effectiveInstrument,
        fontRegular: chordFontRegular,
        fontBold: chordFontBold,
        colors,
      });

      igbsetEntries.push({
        startPage,
        pageCount: 1,
        pdfFilename,
        title: displayTitle,
        subtitle: effectiveKey ? `Key: ${effectiveKey}` : 'Chord Chart',
      });

      tocOrderNumber++;
      tocEntries.push({
        kind: 'item',
        orderNumber: tocOrderNumber,
        title: displayTitle,
        subtitle: book?.title ?? 'Chord Chart',
        key:
          effectiveKey ??
          item.targetKey?.display ??
          chart.chordChart.preferredKey?.display ??
          chart.key?.display,
        startPage,
        pageCount: 1,
      });

      exportedItemCount++;
      continue;
    }

    // For standalone PDFs, prefer a sibling standalone chart matching effectiveInstrument if available.
    const effectiveChart = resolveStandaloneSiblingForExport(
      chart,
      effectiveInstrument,
      setlist.projectId,
      charts,
      pdfFilesMap,
    );

    const pdfFile = effectiveChart.bookId
      ? resolveActiveBookPdf(effectiveChart.bookId, pdfFiles, effectiveInstrument)
      : effectiveChart.pdfId
        ? pdfFilesMap.get(effectiveChart.pdfId)
        : undefined;

    if (!pdfFile) {
      warnings.push(
        `Skipped "${displayTitle}": no PDF file linked${book ? ` for "${book.title}"` : ''}.`,
      );
      continue;
    }

    if (isBookPageMissingInPdf(effectiveChart.bookPage, pdfFile)) {
      warnings.push(
        `Skipped "${displayTitle}": book page ${effectiveChart.bookPage} is marked missing in "${pdfFile.filename}".`,
      );
      continue;
    }

    const sourceDoc = await loadSourceDoc(pdfFile);
    if (!sourceDoc) {
      warnings.push(
        `Skipped "${displayTitle}": PDF blob for "${pdfFile.filename}" is unavailable in storage.`,
      );
      continue;
    }

    const resolvedPages = resolveChartPdfPages(effectiveChart, pdfFile, {
      targetKey: item.targetKey,
      activeInstrument: effectiveInstrument,
      twelveKeyLayout: pdfFile.twelveKeyLayout ?? book?.twelveKeyLayout,
    });

    const sourcePageCount = sourceDoc.getPageCount();
    const validPages = resolvedPages.filter((p) => p >= 1 && p <= sourcePageCount);

    if (validPages.length === 0) {
      warnings.push(
        `Skipped "${displayTitle}": resolved page(s) [${resolvedPages.join(', ')}] out of range for "${pdfFile.filename}" (${sourcePageCount} pages).`,
      );
      continue;
    }

    const isTwelveKey = Boolean(pdfFile.twelveKeyLayout ?? book?.twelveKeyLayout);
    const resolvedHorn = effectiveChart.bookId
      ? pdfFile.writtenFor
      : (effectiveChart.writtenFor ?? pdfFile.writtenFor);
    if (!isTwelveKey && resolvedHorn && resolvedHorn !== effectiveInstrument) {
      warnings.push(
        `"${displayTitle}": no ${effectiveInstrument} part found — exported ${resolvedHorn} fallback.`,
      );
    }

    if (validPages.length < resolvedPages.length) {
      warnings.push(
        `Partially exported "${displayTitle}": some resolved pages exceeded "${pdfFile.filename}" (${sourcePageCount} pages).`,
      );
    }

    const startPage = outDoc.getPageCount() + 1;
    const copiedPages = await outDoc.copyPages(
      sourceDoc,
      validPages.map((p) => p - 1),
    );
    for (const page of copiedPages) {
      outDoc.addPage(page);
    }

    const subtitle = book?.title ?? effectiveChart.label;
    igbsetEntries.push({
      startPage,
      pageCount: copiedPages.length,
      pdfFilename,
      title: displayTitle,
      ...(subtitle ? { subtitle } : {}),
    });

    tocOrderNumber++;
    tocEntries.push({
      kind: 'item',
      orderNumber: tocOrderNumber,
      title: displayTitle,
      ...(subtitle ? { subtitle } : {}),
      key: item.targetKey?.display ?? effectiveChart.key?.display,
      startPage,
      pageCount: copiedPages.length,
    });

    exportedItemCount++;
  }

  if (outDoc.getPageCount() === 0) {
    throw new Error('No exportable pages found in this setlist.');
  }

  if (includeCoverToc) {
    const tocPageCount = Math.max(1, Math.ceil(tocEntries.length / LINES_PER_TOC_PAGE));
    for (const entry of igbsetEntries) {
      entry.startPage += tocPageCount;
    }
    for (const entry of tocEntries) {
      if (entry.kind === 'item') {
        entry.startPage += tocPageCount;
      }
    }

    const finalTotalPages = outDoc.getPageCount() + tocPageCount;
    renderTocPages(
      outDoc,
      setlist.name,
      instrument,
      tocEntries,
      finalTotalPages,
      tocPageCount,
      fontRegular,
      fontBold,
      colors,
    );
  }

  const totalPages = outDoc.getPageCount();
  const pdfBytes = await outDoc.save();

  if (format === 'igigbook-zip' && igbsetFilename) {
    const { zipSync, strToU8 } = await import('fflate');
    const igbsetXml = serializeIgbset(igbsetEntries);
    const zipBytes = zipSync(
      {
        [pdfFilename]: pdfBytes,
        [igbsetFilename]: strToU8(igbsetXml),
      },
      { level: 0 },
    );
    const blob = new Blob([new Uint8Array(zipBytes)], { type: 'application/zip' });
    return {
      blob,
      filename,
      pdfFilename,
      igbsetFilename,
      totalPages,
      exportedItemCount,
      warnings,
    };
  }

  const blob = new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });
  return {
    blob,
    filename,
    pdfFilename,
    totalPages,
    exportedItemCount,
    warnings,
  };
}

/**
 * Triggers a browser file download for a Blob.
 */
export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 60_000);
}
