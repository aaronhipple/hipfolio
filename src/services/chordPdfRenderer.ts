import type { PDFFont, PDFPage, RGB } from 'pdf-lib';
import {
  formatIrealComposer,
  type IrealGridCell,
  type IrealGridRow,
  type ParsedIrealChord,
  parseIrealGrid,
} from '../engine/irealParser';
import {
  formatIrealQuality,
  parseIrealKey,
  shouldPreferFlatsForKey,
  transposeIrealGrid,
  transposePitchName,
} from '../engine/irealTransposer';
import { instrumentOffsetSemitones, transposePitchClass } from '../engine/transposition';
import type { InstrumentTransposition } from '../model/types';

export interface DrawColors {
  ink: RGB;
  secondary: RGB;
  muted: RGB;
  rule: RGB;
  surface: RGB;
  accent: RGB;
}

export interface RenderIrealChordChartPageParams {
  page: PDFPage;
  title: string;
  composer?: string;
  style?: string;
  bookTitle?: string;
  setlistName?: string;
  rawProgression: string;
  originalKey?: string;
  targetKey?: string;
  instrument: InstrumentTransposition;
  fontRegular: PDFFont;
  fontBold: PDFFont;
  colors: DrawColors;
}

export interface RenderIrealChordChartResult {
  effectiveKey?: string;
  rowCount: number;
}

const DEFAULT_PAGE_WIDTH = 612;
const DEFAULT_PAGE_HEIGHT = 792;
const MARGIN_X = 34;
const TIME_SIG_GUTTER = 26;
const GRID_COLUMNS = 16;
const MIN_ROW_HEIGHT = 34;
const MAX_ROW_HEIGHT = 84;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

const INSTRUMENT_SHORT_LABEL: Record<InstrumentTransposition, string> = {
  C: 'Concert (C)',
  Bb: 'Bb',
  Eb: 'Eb',
  Bass: 'Bass Clef',
};

/**
 * Normalizes Unicode music and punctuation glyphs to WinAnsi-safe characters
 * so pdf-lib's StandardFonts (Helvetica / HelveticaBold) never throw encoding errors.
 */
function sanitizePdfText(text: string): string {
  const replaced = text
    .replace(/♭/g, 'b')
    .replace(/♯/g, '#')
    .replace(/♮/g, '')
    .replace(/[∆Δ](?=\d)/g, 'maj')
    .replace(/[∆Δ]/g, 'maj7')
    .replace(/ø7/g, 'm7b5')
    .replace(/ø/g, 'm7b5')
    .replace(/[–—−]/g, '-')
    .replace(/[‘’‚]/g, "'")
    .replace(/[“”„]/g, '"')
    .replace(/…/g, '...')
    .replace(/[•·]/g, '-')
    .replace(/\u00a0/g, ' ')
    .replace(/\t/g, '  ');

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

function truncateToWidth(text: string, font: PDFFont, fontSize: number, maxWidth: number): string {
  const safe = sanitizePdfText(text).replace(/\n/g, ' ').trim();
  if (maxWidth <= 0) return '';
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

function formatChordForPdf(chord: ParsedIrealChord): string {
  switch (chord.kind) {
    case 'no-chord':
      return 'N.C.';
    case 'slash':
      return '/';
    case 'repeat-one':
      return '%';
    case 'repeat-two':
      return '%%';
    case 'chord': {
      if (!chord.root && chord.bass) {
        return sanitizePdfText(`/${chord.bass}`);
      }
      const root = chord.root ?? '';
      const quality = formatIrealQuality(chord.quality);
      const bass = chord.bass ? `/${chord.bass}` : '';
      return sanitizePdfText(`${root}${quality}${bass}`);
    }
  }
}

function formatSectionLabel(section: string): string {
  return section === 'i' ? 'in' : sanitizePdfText(section);
}

function fitFontSize(
  text: string,
  font: PDFFont,
  baseSize: number,
  minSize: number,
  maxWidth: number,
): number {
  if (!text || maxWidth <= 0) return minSize;
  const width = font.widthOfTextAtSize(text, baseSize);
  if (width <= maxWidth) return baseSize;
  const scaled = baseSize * (maxWidth / width) * 0.96;
  return Math.max(minSize, Math.min(baseSize, scaled));
}

function computeCellChordSpan(row: IrealGridRow, colIdx: number): number {
  const cell = row.cells[colIdx];
  if (!cell || cell.closeBarline) return 1;

  let span = 1;
  const maxCol = Math.min(row.cells.length, colIdx + 4);
  for (let next = colIdx + 1; next < maxCol; next++) {
    const nextCell = row.cells[next];
    if (
      nextCell.chord ||
      nextCell.openBarline ||
      nextCell.timeSignature ||
      nextCell.section ||
      nextCell.ending
    ) {
      break;
    }
    span++;
    if (nextCell.closeBarline) {
      break;
    }
  }
  return span;
}

function computeEndingSpan(row: IrealGridRow, colIdx: number): number {
  let span = 1;
  const maxCol = Math.min(row.cells.length, colIdx + 4);
  for (let next = colIdx + 1; next < maxCol; next++) {
    const nextCell = row.cells[next];
    if (nextCell.ending || nextCell.section) {
      break;
    }
    span++;
    if (
      nextCell.closeBarline === '}' ||
      nextCell.closeBarline === ']' ||
      nextCell.closeBarline === 'Z'
    ) {
      break;
    }
  }
  return span;
}

function drawOpenBarline(
  page: PDFPage,
  barline: NonNullable<IrealGridCell['openBarline']>,
  x: number,
  barBottom: number,
  barTop: number,
  colors: DrawColors,
): void {
  const barHeight = barTop - barBottom;
  const midY = (barBottom + barTop) / 2;
  const dotOffset = clamp(barHeight * 0.16, 3.2, 6.5);
  const dotRadius = clamp(barHeight * 0.042, 1.35, 2.1);

  if (barline === '{') {
    page.drawLine({
      start: { x: x + 1.4, y: barBottom },
      end: { x: x + 1.4, y: barTop },
      thickness: 2.8,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x + 4.8, y: barBottom },
      end: { x: x + 4.8, y: barTop },
      thickness: 1,
      color: colors.ink,
    });
    page.drawCircle({ x: x + 8.4, y: midY + dotOffset, size: dotRadius, color: colors.ink });
    page.drawCircle({ x: x + 8.4, y: midY - dotOffset, size: dotRadius, color: colors.ink });
    return;
  }

  if (barline === '[') {
    page.drawLine({
      start: { x: x + 0.6, y: barBottom },
      end: { x: x + 0.6, y: barTop },
      thickness: 1,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x + 3.4, y: barBottom },
      end: { x: x + 3.4, y: barTop },
      thickness: 1,
      color: colors.ink,
    });
    return;
  }

  page.drawLine({
    start: { x, y: barBottom },
    end: { x, y: barTop },
    thickness: 1,
    color: colors.ink,
  });
}

function drawCloseBarline(
  page: PDFPage,
  barline: NonNullable<IrealGridCell['closeBarline']>,
  x: number,
  barBottom: number,
  barTop: number,
  colors: DrawColors,
): void {
  const barHeight = barTop - barBottom;
  const midY = (barBottom + barTop) / 2;
  const dotOffset = clamp(barHeight * 0.16, 3.2, 6.5);
  const dotRadius = clamp(barHeight * 0.042, 1.35, 2.1);

  if (barline === '}') {
    page.drawCircle({ x: x - 8.4, y: midY + dotOffset, size: dotRadius, color: colors.ink });
    page.drawCircle({ x: x - 8.4, y: midY - dotOffset, size: dotRadius, color: colors.ink });
    page.drawLine({
      start: { x: x - 4.8, y: barBottom },
      end: { x: x - 4.8, y: barTop },
      thickness: 1,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x - 1.4, y: barBottom },
      end: { x: x - 1.4, y: barTop },
      thickness: 2.8,
      color: colors.ink,
    });
    return;
  }

  if (barline === 'Z') {
    page.drawLine({
      start: { x: x - 4.4, y: barBottom },
      end: { x: x - 4.4, y: barTop },
      thickness: 1,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x - 1.2, y: barBottom },
      end: { x: x - 1.2, y: barTop },
      thickness: 2.8,
      color: colors.ink,
    });
    return;
  }

  if (barline === ']') {
    page.drawLine({
      start: { x: x - 3.4, y: barBottom },
      end: { x: x - 3.4, y: barTop },
      thickness: 1,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x - 0.6, y: barBottom },
      end: { x: x - 0.6, y: barTop },
      thickness: 1,
      color: colors.ink,
    });
    return;
  }

  page.drawLine({
    start: { x, y: barBottom },
    end: { x, y: barTop },
    thickness: 1,
    color: colors.ink,
  });
}

function drawTimeSignature(
  page: PDFPage,
  timeSignature: string,
  centerX: number,
  barMidY: number,
  fontSize: number,
  fontBold: PDFFont,
  colors: DrawColors,
): number {
  const parts = timeSignature.split('/');
  if (parts.length !== 2) return 0;
  const num = sanitizePdfText(parts[0]);
  const den = sanitizePdfText(parts[1]);

  const numW = fontBold.widthOfTextAtSize(num, fontSize);
  const denW = fontBold.widthOfTextAtSize(den, fontSize);

  page.drawText(num, {
    x: centerX - numW / 2,
    y: barMidY + 1.5,
    size: fontSize,
    font: fontBold,
    color: colors.ink,
  });
  page.drawText(den, {
    x: centerX - denW / 2,
    y: barMidY - fontSize * 0.84,
    size: fontSize,
    font: fontBold,
    color: colors.ink,
  });

  return Math.max(numW, denW);
}

const SEGNO_S_SVG_PATH =
  'M17.5 4.8C16.5 2.4 14.2 1.4 11.6 1.4C7.8 1.4 5.4 4 5.4 7.6C5.4 10.8 7.6 12.8 10.4 14.8C13.4 16.9 15.4 18.4 15.4 20.6C15.4 23 13.6 24.6 11.4 24.6C9.6 24.6 8.4 23.8 7.6 22.6L6.5 23.2C7.5 25.6 9.8 26.6 12.4 26.6C16.2 26.6 18.6 24 18.6 20.4C18.6 17.2 16.4 15.2 13.6 13.2C10.6 11.1 8.6 9.6 8.6 7.4C8.6 5 10.4 3.4 12.6 3.4C14.4 3.4 15.6 4.2 16.4 5.4Z';

const FERMATA_ARCH_SVG_PATH =
  'M1.4 15.4C2.2 6.8 7.6 1.8 14 1.8C20.4 1.8 25.8 6.8 26.6 15.4L25.3 15.4C23.8 8.8 19.6 5.2 14 5.2C8.4 5.2 4.2 8.8 2.7 15.4Z';

function drawSegnoSymbol(
  page: PDFPage,
  x: number,
  bottomY: number,
  height: number,
  colors: DrawColors,
): number {
  const scale = height / 28;
  const width = 24 * scale;
  const topY = bottomY + height;

  page.drawSvgPath(SEGNO_S_SVG_PATH, {
    x,
    y: topY,
    scale,
    color: colors.ink,
  });
  page.drawCircle({
    x: x + 16.4 * scale,
    y: topY - 5.8 * scale,
    size: 2.2 * scale,
    color: colors.ink,
  });
  page.drawCircle({
    x: x + 7.6 * scale,
    y: topY - 22.2 * scale,
    size: 2.2 * scale,
    color: colors.ink,
  });
  page.drawLine({
    start: { x: x + 3.6 * scale, y: topY - 24.2 * scale },
    end: { x: x + 20.4 * scale, y: topY - 3.8 * scale },
    thickness: Math.max(1.2, 2.1 * scale),
    color: colors.ink,
  });
  page.drawCircle({
    x: x + 4.5 * scale,
    y: topY - 14 * scale,
    size: 2 * scale,
    color: colors.ink,
  });
  page.drawCircle({
    x: x + 19.5 * scale,
    y: topY - 14 * scale,
    size: 2 * scale,
    color: colors.ink,
  });

  return width;
}

function drawCodaSymbol(
  page: PDFPage,
  x: number,
  bottomY: number,
  height: number,
  colors: DrawColors,
): number {
  const scale = height / 28;
  const width = 24 * scale;
  const cx = x + width / 2;
  const cy = bottomY + height / 2;
  const crossThickness = Math.max(1.1, 1.9 * scale);

  page.drawEllipse({
    x: cx,
    y: cy,
    xScale: 6.2 * scale,
    yScale: 8.2 * scale,
    borderColor: colors.ink,
    borderWidth: Math.max(1.4, 2.4 * scale),
  });
  page.drawLine({
    start: { x: cx, y: cy - 12.8 * scale },
    end: { x: cx, y: cy + 12.8 * scale },
    thickness: crossThickness,
    color: colors.ink,
  });
  page.drawLine({
    start: { x: cx - 10.6 * scale, y: cy },
    end: { x: cx + 10.6 * scale, y: cy },
    thickness: crossThickness,
    color: colors.ink,
  });

  return width;
}

function drawFermataSymbol(
  page: PDFPage,
  x: number,
  bottomY: number,
  height: number,
  colors: DrawColors,
): number {
  const scale = height / 18;
  const width = 28 * scale;
  const topY = bottomY + height;

  page.drawSvgPath(FERMATA_ARCH_SVG_PATH, {
    x,
    y: topY,
    scale,
    color: colors.ink,
  });
  page.drawCircle({
    x: x + 14 * scale,
    y: topY - 13.2 * scale,
    size: 2.6 * scale,
    color: colors.ink,
  });

  return width;
}

/**
 * Renders an iReal Pro chord chart as crisp vector graphics onto a PDF page.
 * Handles concert key overrides, Bb/Eb horn transposition with jazz enharmonic spelling,
 * 16-column chord grid layout, vector barlines/repeats/endings, and WinAnsi-safe text.
 */
export function renderIrealChordChartPage(
  params: RenderIrealChordChartPageParams,
): RenderIrealChordChartResult {
  const {
    page,
    title,
    composer,
    style,
    bookTitle,
    setlistName,
    rawProgression,
    originalKey,
    targetKey,
    instrument,
    fontRegular,
    fontBold,
    colors,
  } = params;

  const pageWidth = page.getWidth() || DEFAULT_PAGE_WIDTH;
  const pageHeight = page.getHeight() || DEFAULT_PAGE_HEIGHT;
  const contentWidth = pageWidth - MARGIN_X * 2;

  // 1. Transposition math
  const origParsed = originalKey ? parseIrealKey(originalKey) : undefined;
  const targetParsed = targetKey ? parseIrealKey(targetKey) : undefined;
  const effectiveConcertKey = targetParsed ?? origParsed;

  const keyDelta =
    targetParsed && origParsed
      ? (targetParsed.pitchClass - origParsed.pitchClass + 12) % 12
      : targetParsed
        ? targetParsed.pitchClass
        : 0;

  const hornOffset = instrumentOffsetSemitones(instrument);
  const totalSemitones = (keyDelta + hornOffset) % 12;

  const writtenPc = effectiveConcertKey
    ? transposePitchClass(effectiveConcertKey.pitchClass, hornOffset)
    : transposePitchClass(0, totalSemitones);

  const preferFlats = shouldPreferFlatsForKey(writtenPc, effectiveConcertKey?.quality ?? 'maj');

  let effectiveKeyLabel: string | undefined;
  if (effectiveConcertKey) {
    const rootName = effectiveConcertKey.display.replace(/m$/, '').replace(/-$/, '');
    const minorSuffix = effectiveConcertKey.quality === 'min' ? 'm' : '';
    const writtenDisplay = sanitizePdfText(
      `${transposePitchName(rootName, hornOffset, preferFlats)}${minorSuffix}`,
    );
    effectiveKeyLabel =
      instrument === 'Bb' || instrument === 'Eb'
        ? `${writtenDisplay} (${instrument})`
        : writtenDisplay;
  }

  // 2. Parse & transpose 16-column grid
  const parsedRows = parseIrealGrid(rawProgression);
  const rows = transposeIrealGrid(parsedRows, totalSemitones, preferFlats);

  // 3. Header block
  const titleFontSize = 26;
  const composerFontSize = 13;
  const metaFontSize = 11;

  const formattedComposer = composer ? sanitizePdfText(formatIrealComposer(composer)) : '';
  const composerWidth = formattedComposer
    ? fontRegular.widthOfTextAtSize(formattedComposer, composerFontSize)
    : 0;
  const titleMaxWidth = formattedComposer ? contentWidth - composerWidth - 18 : contentWidth;

  const safeTitle = truncateToWidth(title || 'Untitled', fontBold, titleFontSize, titleMaxWidth);
  page.drawText(safeTitle, {
    x: MARGIN_X,
    y: pageHeight - 54,
    size: titleFontSize,
    font: fontBold,
    color: colors.ink,
  });

  if (formattedComposer) {
    page.drawText(formattedComposer, {
      x: pageWidth - MARGIN_X - composerWidth,
      y: pageHeight - 52,
      size: composerFontSize,
      font: fontRegular,
      color: colors.secondary,
    });
  }

  // Second header line: Key badge + Instrument + Style (left) and Book Title (right)
  const metaY = pageHeight - 82;
  let cursorX = MARGIN_X;

  if (effectiveKeyLabel) {
    const keyBadgeText = `Key: ${effectiveKeyLabel}`;
    const keyTextW = fontBold.widthOfTextAtSize(keyBadgeText, metaFontSize);
    const badgePadX = 8;
    const badgeW = keyTextW + badgePadX * 2;

    page.drawRectangle({
      x: cursorX,
      y: metaY - 4.5,
      width: badgeW,
      height: 19,
      color: colors.surface,
      borderColor: colors.rule,
      borderWidth: 0.9,
    });
    page.drawText(keyBadgeText, {
      x: cursorX + badgePadX,
      y: metaY + 1,
      size: metaFontSize,
      font: fontBold,
      color: colors.accent,
    });
    cursorX += badgeW + 12;
  }

  const metaParts: string[] = [];
  if (!effectiveKeyLabel || instrument === 'C' || instrument === 'Bass') {
    metaParts.push(INSTRUMENT_SHORT_LABEL[instrument]);
  }
  if (style?.trim()) {
    metaParts.push(sanitizePdfText(style.trim()));
  }

  const safeBookTitle = bookTitle?.trim()
    ? truncateToWidth(bookTitle.trim(), fontRegular, metaFontSize, contentWidth * 0.38)
    : '';
  const bookTitleW = safeBookTitle ? fontRegular.widthOfTextAtSize(safeBookTitle, metaFontSize) : 0;

  if (metaParts.length > 0) {
    const metaAvailableW = pageWidth - MARGIN_X - bookTitleW - (bookTitleW > 0 ? 14 : 0) - cursorX;
    const metaText = truncateToWidth(
      metaParts.join('  -  '),
      fontRegular,
      metaFontSize,
      metaAvailableW,
    );
    if (metaText) {
      page.drawText(metaText, {
        x: cursorX,
        y: metaY + 1,
        size: metaFontSize,
        font: fontRegular,
        color: colors.secondary,
      });
    }
  }

  if (safeBookTitle) {
    page.drawText(safeBookTitle, {
      x: pageWidth - MARGIN_X - bookTitleW,
      y: metaY + 1,
      size: metaFontSize,
      font: fontRegular,
      color: colors.muted,
    });
  }

  // Header hairline rule
  page.drawLine({
    start: { x: MARGIN_X, y: pageHeight - 98 },
    end: { x: pageWidth - MARGIN_X, y: pageHeight - 98 },
    thickness: 1,
    color: colors.rule,
  });

  // 4. 16-column chord grid
  const gridTop = pageHeight - 116;
  const gridBottom = 54;
  const availableHeight = gridTop - gridBottom;
  const gridLeft = MARGIN_X + TIME_SIG_GUTTER;
  const gridRight = pageWidth - MARGIN_X;
  const gridWidth = gridRight - gridLeft;
  const colWidth = gridWidth / GRID_COLUMNS;

  if (rows.length === 0) {
    page.drawText('No chord measures found in this chart.', {
      x: MARGIN_X,
      y: gridTop - 24,
      size: 12,
      font: fontRegular,
      color: colors.muted,
    });
  } else {
    const gapCount = rows.reduce(
      (acc, row, idx) => acc + (idx > 0 && row.verticalGapBefore ? 1 : 0),
      0,
    );
    const gapRatio = 0.28;
    const idealRowHeight = availableHeight / (rows.length + gapCount * gapRatio);
    const rowHeight = clamp(idealRowHeight, MIN_ROW_HEIGHT, MAX_ROW_HEIGHT);
    const verticalGap = clamp(rowHeight * gapRatio, 8, 20);

    // Proportional typography sizes for this chart's density
    const baseNormalChordSize = clamp(Math.round(rowHeight * 0.44), 16, 28);
    const baseSmallChordSize = Math.round(baseNormalChordSize * 0.78);
    const repeatSignSize = clamp(Math.round(rowHeight * 0.34), 14, 21);
    const timeSigFontSize = clamp(Math.round(rowHeight * 0.28), 12, 17);
    const sectionFontSize = clamp(Math.round(rowHeight * 0.2), 12, 14);
    const endingFontSize = clamp(Math.round(rowHeight * 0.17), 11, 12);
    const altChordBaseSize = Math.round(baseNormalChordSize * 0.56);
    const annotationFontSize = clamp(Math.round(rowHeight * 0.15), 10, 11);
    const navFontSize = clamp(Math.round(rowHeight * 0.16), 10, 12);

    let rowTop = gridTop;

    for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
      const row = rows[rowIdx];
      if (rowIdx > 0 && row.verticalGapBefore) {
        rowTop -= verticalGap;
      }

      const rowBottom = rowTop - rowHeight;
      if (rowBottom < gridBottom - 8) {
        break;
      }

      const barHeight = rowHeight * 0.68;
      const topReserve = rowHeight * 0.24;
      const barTop = rowTop - topReserve;
      const barBottom = barTop - barHeight;
      const barMidY = (barTop + barBottom) / 2;
      const chordBaselineY = barMidY - baseNormalChordSize * 0.36;
      const topTrackY = barTop + 3.5;
      const bottomTrackY = rowBottom + 0.5;

      for (let colIdx = 0; colIdx < Math.min(row.cells.length, GRID_COLUMNS); colIdx++) {
        const cell = row.cells[colIdx];
        const cellLeft = gridLeft + colIdx * colWidth;
        const cellRight = cellLeft + colWidth;

        // Implicit opening barline on col 0 when cell has content
        const effectiveOpenBarline =
          cell.openBarline ??
          (colIdx === 0 && (cell.chord || cell.section || cell.timeSignature || cell.ending)
            ? '|'
            : undefined);

        if (effectiveOpenBarline) {
          drawOpenBarline(page, effectiveOpenBarline, cellLeft, barBottom, barTop, colors);
        }
        if (cell.closeBarline) {
          drawCloseBarline(page, cell.closeBarline, cellRight, barBottom, barTop, colors);
        }

        // Time signature
        let midRowTimeSigPad = 0;
        if (cell.timeSignature) {
          if (colIdx === 0) {
            drawTimeSignature(
              page,
              cell.timeSignature,
              MARGIN_X + TIME_SIG_GUTTER / 2 - 2,
              barMidY,
              timeSigFontSize,
              fontBold,
              colors,
            );
          } else {
            const tsStartPad = effectiveOpenBarline === '{' ? 14 : 7;
            const tsWidth = drawTimeSignature(
              page,
              cell.timeSignature,
              cellLeft + tsStartPad + timeSigFontSize * 0.32,
              barMidY,
              timeSigFontSize,
              fontBold,
              colors,
            );
            midRowTimeSigPad = tsWidth + 6;
          }
        }

        // Top-track metadata: section badge, ending bracket, nav symbols, alternate chord, above text
        let topCursorX = cellLeft + 1;

        if (cell.section) {
          const secLabel = formatSectionLabel(cell.section);
          const secTextW = fontBold.widthOfTextAtSize(secLabel, sectionFontSize);
          const boxW = Math.max(sectionFontSize + 5, secTextW + 7);
          const boxH = sectionFontSize + 3.5;

          page.drawRectangle({
            x: topCursorX,
            y: topTrackY - 1.5,
            width: boxW,
            height: boxH,
            color: colors.surface,
            borderColor: colors.ink,
            borderWidth: 0.9,
          });
          page.drawText(secLabel, {
            x: topCursorX + (boxW - secTextW) / 2,
            y: topTrackY + 1.2,
            size: sectionFontSize,
            font: fontBold,
            color: colors.ink,
          });
          topCursorX += boxW + 4;
        }

        if (cell.ending) {
          const endingSpan = computeEndingSpan(row, colIdx);
          const bracketStartX = Math.max(cellLeft + 1, topCursorX);
          const bracketEndX = Math.min(gridRight, cellLeft + endingSpan * colWidth - 2);
          const bracketY = barTop + endingFontSize + 3.5;

          page.drawLine({
            start: { x: bracketStartX, y: bracketY - 6 },
            end: { x: bracketStartX, y: bracketY },
            thickness: 0.9,
            color: colors.ink,
          });
          if (bracketEndX > bracketStartX) {
            page.drawLine({
              start: { x: bracketStartX, y: bracketY },
              end: { x: bracketEndX, y: bracketY },
              thickness: 0.9,
              color: colors.ink,
            });
          }

          const endLabel = `${sanitizePdfText(cell.ending)}.`;
          page.drawText(endLabel, {
            x: bracketStartX + 3.5,
            y: bracketY - endingFontSize + 1,
            size: endingFontSize,
            font: fontBold,
            color: colors.ink,
          });
          topCursorX = bracketStartX + fontBold.widthOfTextAtSize(endLabel, endingFontSize) + 6;
        }

        if (cell.segno) {
          const segnoW = drawSegnoSymbol(
            page,
            topCursorX,
            topTrackY - 1,
            navFontSize * 1.5,
            colors,
          );
          topCursorX += segnoW + 4;
        }

        if (cell.coda) {
          const codaW = drawCodaSymbol(page, topCursorX, topTrackY - 1, navFontSize * 1.5, colors);
          topCursorX += codaW + 4;
        }

        if (cell.fermata) {
          const fermataW = drawFermataSymbol(
            page,
            topCursorX,
            topTrackY - 0.5,
            navFontSize * 1.05,
            colors,
          );
          topCursorX += fermataW + 4;
        }

        // Alternate chord above cell
        if (cell.alternateChord) {
          const altText = `(${formatChordForPdf(cell.alternateChord)})`;
          const altSpan = computeCellChordSpan(row, colIdx);
          const altMaxW = Math.max(20, altSpan * colWidth - (topCursorX - cellLeft) - 2);
          const altSize = fitFontSize(altText, fontRegular, altChordBaseSize, 9, altMaxW);
          page.drawText(altText, {
            x: topCursorX,
            y: topTrackY + 0.5,
            size: altSize,
            font: fontRegular,
            color: colors.secondary,
          });
          topCursorX += fontRegular.widthOfTextAtSize(altText, altSize) + 4;
        }

        // Above texts (`<*NN...>` with NN >= 50)
        const aboveTexts = cell.texts.filter((t) => t.position === 'above');
        if (aboveTexts.length > 0) {
          const joined = aboveTexts.map((t) => t.text).join(' ');
          const maxW = Math.max(18, gridRight - topCursorX);
          const safeAbove = truncateToWidth(joined, fontRegular, annotationFontSize, maxW);
          if (safeAbove) {
            page.drawText(safeAbove, {
              x: topCursorX,
              y: topTrackY + 0.5,
              size: annotationFontSize,
              font: fontRegular,
              color: colors.secondary,
            });
          }
        }

        // Main chord
        if (cell.chord) {
          const isRepeatSign = cell.chord.kind === 'repeat-one' || cell.chord.kind === 'repeat-two';

          if (isRepeatSign) {
            // Compute true measure bounds so 1-bar repeat centers cleanly between its barlines
            let measureStartCol = colIdx;
            if (cell.chord.kind === 'repeat-one') {
              while (measureStartCol > 0) {
                const cur = row.cells[measureStartCol];
                const prev = row.cells[measureStartCol - 1];
                if (cur?.openBarline || prev?.closeBarline) break;
                measureStartCol--;
              }
            }
            let measureEndCol = colIdx;
            if (cell.chord.kind === 'repeat-one') {
              while (measureEndCol < GRID_COLUMNS - 1) {
                const cur = row.cells[measureEndCol];
                const next = row.cells[measureEndCol + 1];
                if (cur?.closeBarline || next?.openBarline) break;
                measureEndCol++;
              }
            }

            const cx =
              cell.chord.kind === 'repeat-one'
                ? gridLeft + ((measureStartCol + measureEndCol + 1) / 2) * colWidth
                : cellLeft + colWidth * 0.5;
            const cy = barMidY;
            const glyphH = clamp(repeatSignSize * 0.95, 13, 21);
            const halfH = glyphH / 2;
            const dotR = clamp(glyphH * 0.115, 1.5, 2.3);
            const strokeW = clamp(glyphH * 0.135, 1.8, 2.7);

            if (cell.chord.kind === 'repeat-one') {
              const halfW = glyphH * 0.34;
              page.drawLine({
                start: { x: cx - halfW, y: cy - halfH },
                end: { x: cx + halfW, y: cy + halfH },
                thickness: strokeW,
                color: colors.ink,
              });
              page.drawCircle({
                x: cx - halfW * 0.72,
                y: cy + halfH * 0.36,
                size: dotR,
                color: colors.ink,
              });
              page.drawCircle({
                x: cx + halfW * 0.72,
                y: cy - halfH * 0.36,
                size: dotR,
                color: colors.ink,
              });
            } else {
              // 2-bar repeat: double diagonal slash + two solid dots
              const halfW = glyphH * 0.32;
              const gap = glyphH * 0.16;
              page.drawLine({
                start: { x: cx - halfW - gap, y: cy - halfH },
                end: { x: cx + halfW - gap, y: cy + halfH },
                thickness: strokeW * 0.92,
                color: colors.ink,
              });
              page.drawLine({
                start: { x: cx - halfW + gap, y: cy - halfH },
                end: { x: cx + halfW + gap, y: cy + halfH },
                thickness: strokeW * 0.92,
                color: colors.ink,
              });
              page.drawCircle({
                x: cx - halfW - gap * 0.85,
                y: cy + halfH * 0.36,
                size: dotR,
                color: colors.ink,
              });
              page.drawCircle({
                x: cx + halfW + gap * 0.85,
                y: cy - halfH * 0.36,
                size: dotR,
                color: colors.ink,
              });
            }
          } else {
            const chordText = formatChordForPdf(cell.chord);
            const spanCols = computeCellChordSpan(row, colIdx);
            const openPad =
              effectiveOpenBarline === '{'
                ? 14.5
                : effectiveOpenBarline === '['
                  ? 6.5
                  : effectiveOpenBarline === '|'
                    ? 4
                    : 3;
            const leftPad = openPad + midRowTimeSigPad;
            const rightPad =
              cell.closeBarline === '}'
                ? 12
                : cell.closeBarline === 'Z' || cell.closeBarline === ']'
                  ? 6
                  : cell.closeBarline
                    ? 4
                    : 2;
            const maxChordWidth = Math.max(14, spanCols * colWidth - leftPad - rightPad);

            const targetChordSize = cell.chord.small ? baseSmallChordSize : baseNormalChordSize;
            const chordFontSize = fitFontSize(
              chordText,
              fontBold,
              targetChordSize,
              11,
              maxChordWidth,
            );

            const chordColor =
              cell.chord.kind === 'no-chord'
                ? colors.secondary
                : cell.chord.kind === 'slash'
                  ? colors.muted
                  : colors.ink;

            page.drawText(chordText, {
              x: cellLeft + leftPad,
              y: chordBaselineY,
              size: chordFontSize,
              font: fontBold,
              color: chordColor,
            });
          }
        }

        // Below texts
        const belowTexts = cell.texts.filter((t) => t.position === 'below');
        if (belowTexts.length > 0) {
          const joined = belowTexts.map((t) => t.text).join(' ');
          const textX = cellLeft + 2;
          const maxW = Math.max(18, gridRight - textX);
          const safeBelow = truncateToWidth(joined, fontRegular, annotationFontSize, maxW);
          if (safeBelow) {
            page.drawText(safeBelow, {
              x: textX,
              y: bottomTrackY,
              size: annotationFontSize,
              font: fontRegular,
              color: colors.secondary,
            });
          }
        }
      }

      rowTop = rowBottom;
    }
  }

  // 5. Footer
  const footerLeft = setlistName?.trim()
    ? truncateToWidth(`HipFolio  -  ${setlistName.trim()}`, fontRegular, 8.5, contentWidth * 0.7)
    : 'HipFolio';
  page.drawText(footerLeft, {
    x: MARGIN_X,
    y: 28,
    size: 8.5,
    font: fontRegular,
    color: colors.muted,
  });

  const footerRight = 'Chord Chart';
  const footerRightW = fontRegular.widthOfTextAtSize(footerRight, 8.5);
  page.drawText(footerRight, {
    x: pageWidth - MARGIN_X - footerRightW,
    y: 28,
    size: 8.5,
    font: fontRegular,
    color: colors.muted,
  });

  return {
    ...(effectiveKeyLabel ? { effectiveKey: effectiveKeyLabel } : {}),
    rowCount: rows.length,
  };
}
