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
const MARGIN_X = 48;
const TIME_SIG_GUTTER = 22;
const GRID_COLUMNS = 16;
const MIN_ROW_HEIGHT = 26;
const MAX_ROW_HEIGHT = 44;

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
  const midY = (barBottom + barTop) / 2;
  const dotOffset = Math.min(3.5, (barTop - barBottom) * 0.16);

  if (barline === '{') {
    page.drawLine({
      start: { x: x + 1, y: barBottom },
      end: { x: x + 1, y: barTop },
      thickness: 2.3,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x + 3.6, y: barBottom },
      end: { x: x + 3.6, y: barTop },
      thickness: 0.9,
      color: colors.ink,
    });
    page.drawCircle({ x: x + 6.6, y: midY + dotOffset, size: 1.25, color: colors.ink });
    page.drawCircle({ x: x + 6.6, y: midY - dotOffset, size: 1.25, color: colors.ink });
    return;
  }

  if (barline === '[') {
    page.drawLine({
      start: { x: x + 0.5, y: barBottom },
      end: { x: x + 0.5, y: barTop },
      thickness: 0.9,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x + 3, y: barBottom },
      end: { x: x + 3, y: barTop },
      thickness: 0.9,
      color: colors.ink,
    });
    return;
  }

  page.drawLine({
    start: { x, y: barBottom },
    end: { x, y: barTop },
    thickness: 0.9,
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
  const midY = (barBottom + barTop) / 2;
  const dotOffset = Math.min(3.5, (barTop - barBottom) * 0.16);

  if (barline === '}') {
    page.drawCircle({ x: x - 6.6, y: midY + dotOffset, size: 1.25, color: colors.ink });
    page.drawCircle({ x: x - 6.6, y: midY - dotOffset, size: 1.25, color: colors.ink });
    page.drawLine({
      start: { x: x - 3.6, y: barBottom },
      end: { x: x - 3.6, y: barTop },
      thickness: 0.9,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x - 1, y: barBottom },
      end: { x: x - 1, y: barTop },
      thickness: 2.3,
      color: colors.ink,
    });
    return;
  }

  if (barline === 'Z') {
    page.drawLine({
      start: { x: x - 3.4, y: barBottom },
      end: { x: x - 3.4, y: barTop },
      thickness: 0.9,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x - 0.9, y: barBottom },
      end: { x: x - 0.9, y: barTop },
      thickness: 2.3,
      color: colors.ink,
    });
    return;
  }

  if (barline === ']') {
    page.drawLine({
      start: { x: x - 3, y: barBottom },
      end: { x: x - 3, y: barTop },
      thickness: 0.9,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x - 0.5, y: barBottom },
      end: { x: x - 0.5, y: barTop },
      thickness: 0.9,
      color: colors.ink,
    });
    return;
  }

  page.drawLine({
    start: { x, y: barBottom },
    end: { x, y: barTop },
    thickness: 0.9,
    color: colors.ink,
  });
}

function drawTimeSignature(
  page: PDFPage,
  timeSignature: string,
  centerX: number,
  barMidY: number,
  fontBold: PDFFont,
  colors: DrawColors,
): void {
  const parts = timeSignature.split('/');
  if (parts.length !== 2) return;
  const num = sanitizePdfText(parts[0]);
  const den = sanitizePdfText(parts[1]);
  const fontSize = 8.5;

  const numW = fontBold.widthOfTextAtSize(num, fontSize);
  const denW = fontBold.widthOfTextAtSize(den, fontSize);

  page.drawText(num, {
    x: centerX - numW / 2,
    y: barMidY + 1.2,
    size: fontSize,
    font: fontBold,
    color: colors.ink,
  });
  page.drawText(den, {
    x: centerX - denW / 2,
    y: barMidY - fontSize + 0.4,
    size: fontSize,
    font: fontBold,
    color: colors.ink,
  });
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
  const formattedComposer = composer ? sanitizePdfText(formatIrealComposer(composer)) : '';
  const composerWidth = formattedComposer
    ? fontRegular.widthOfTextAtSize(formattedComposer, 10)
    : 0;
  const titleMaxWidth = formattedComposer ? contentWidth - composerWidth - 16 : contentWidth;

  const safeTitle = truncateToWidth(title || 'Untitled', fontBold, 18, titleMaxWidth);
  page.drawText(safeTitle, {
    x: MARGIN_X,
    y: pageHeight - 52,
    size: 18,
    font: fontBold,
    color: colors.ink,
  });

  if (formattedComposer) {
    page.drawText(formattedComposer, {
      x: pageWidth - MARGIN_X - composerWidth,
      y: pageHeight - 50,
      size: 10,
      font: fontRegular,
      color: colors.secondary,
    });
  }

  // Second header line: Key badge + Instrument + Style (left) and Book Title (right)
  const metaY = pageHeight - 72;
  let cursorX = MARGIN_X;

  if (effectiveKeyLabel) {
    const keyBadgeText = `Key: ${effectiveKeyLabel}`;
    const keyTextW = fontBold.widthOfTextAtSize(keyBadgeText, 9.5);
    const badgePadX = 6;
    const badgeW = keyTextW + badgePadX * 2;

    page.drawRectangle({
      x: cursorX,
      y: metaY - 3,
      width: badgeW,
      height: 15,
      color: colors.surface,
      borderColor: colors.rule,
      borderWidth: 0.8,
    });
    page.drawText(keyBadgeText, {
      x: cursorX + badgePadX,
      y: metaY + 1,
      size: 9.5,
      font: fontBold,
      color: colors.accent,
    });
    cursorX += badgeW + 8;
  }

  const metaParts: string[] = [];
  if (!effectiveKeyLabel || instrument === 'C' || instrument === 'Bass') {
    metaParts.push(INSTRUMENT_SHORT_LABEL[instrument]);
  }
  if (style?.trim()) {
    metaParts.push(sanitizePdfText(style.trim()));
  }

  const safeBookTitle = bookTitle?.trim()
    ? truncateToWidth(bookTitle.trim(), fontRegular, 9.5, contentWidth * 0.38)
    : '';
  const bookTitleW = safeBookTitle ? fontRegular.widthOfTextAtSize(safeBookTitle, 9.5) : 0;

  if (metaParts.length > 0) {
    const metaAvailableW = pageWidth - MARGIN_X - bookTitleW - (bookTitleW > 0 ? 12 : 0) - cursorX;
    const metaText = truncateToWidth(metaParts.join('  -  '), fontRegular, 10, metaAvailableW);
    if (metaText) {
      page.drawText(metaText, {
        x: cursorX,
        y: metaY + 1,
        size: 10,
        font: fontRegular,
        color: colors.secondary,
      });
    }
  }

  if (safeBookTitle) {
    page.drawText(safeBookTitle, {
      x: pageWidth - MARGIN_X - bookTitleW,
      y: metaY + 1,
      size: 9.5,
      font: fontRegular,
      color: colors.muted,
    });
  }

  // Header hairline rule
  page.drawLine({
    start: { x: MARGIN_X, y: pageHeight - 84 },
    end: { x: pageWidth - MARGIN_X, y: pageHeight - 84 },
    thickness: 1,
    color: colors.rule,
  });

  // 4. 16-column chord grid
  const gridTop = pageHeight - 100;
  const gridBottom = 50;
  const availableHeight = gridTop - gridBottom;
  const gridLeft = MARGIN_X + TIME_SIG_GUTTER;
  const gridRight = pageWidth - MARGIN_X;
  const gridWidth = gridRight - gridLeft;
  const colWidth = gridWidth / GRID_COLUMNS;

  if (rows.length === 0) {
    page.drawText('No chord measures found in this chart.', {
      x: MARGIN_X,
      y: gridTop - 24,
      size: 11,
      font: fontRegular,
      color: colors.muted,
    });
  } else {
    const gapCount = rows.reduce(
      (acc, row, idx) => acc + (idx > 0 && row.verticalGapBefore ? 1 : 0),
      0,
    );
    const gapRatio = 0.35;
    const idealRowHeight = availableHeight / (rows.length + gapCount * gapRatio);
    const rowHeight = Math.max(MIN_ROW_HEIGHT, Math.min(MAX_ROW_HEIGHT, idealRowHeight));
    const verticalGap = Math.max(8, Math.min(14, rowHeight * gapRatio));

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

      const barTop = rowTop - Math.max(10, rowHeight * 0.3);
      const barBottom = rowBottom + Math.max(4, rowHeight * 0.14);
      const barMidY = (barTop + barBottom) / 2;
      const chordBaselineY = barBottom + (barTop - barBottom) * 0.25;
      const topTrackY = barTop + 2.5;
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
              MARGIN_X + TIME_SIG_GUTTER / 2 - 1,
              barMidY,
              fontBold,
              colors,
            );
          } else {
            const tsCenterX = cellLeft + (effectiveOpenBarline === '{' ? 12 : 7);
            drawTimeSignature(page, cell.timeSignature, tsCenterX, barMidY, fontBold, colors);
            midRowTimeSigPad = 11;
          }
        }

        // Top-track metadata: section badge, ending bracket, nav symbols, alternate chord, above text
        let topCursorX = cellLeft + 1;

        if (cell.section) {
          const secLabel = formatSectionLabel(cell.section);
          const secFontSize = 8;
          const secTextW = fontBold.widthOfTextAtSize(secLabel, secFontSize);
          const boxW = Math.max(11.5, secTextW + 5);
          const boxH = 10.5;

          page.drawRectangle({
            x: topCursorX,
            y: topTrackY - 1.5,
            width: boxW,
            height: boxH,
            color: colors.surface,
            borderColor: colors.ink,
            borderWidth: 0.8,
          });
          page.drawText(secLabel, {
            x: topCursorX + (boxW - secTextW) / 2,
            y: topTrackY + 0.8,
            size: secFontSize,
            font: fontBold,
            color: colors.ink,
          });
          topCursorX += boxW + 3;
        }

        if (cell.ending) {
          const endingSpan = computeEndingSpan(row, colIdx);
          const bracketStartX = Math.max(cellLeft + 1, topCursorX);
          const bracketEndX = Math.min(gridRight, cellLeft + endingSpan * colWidth - 2);
          const bracketY = rowTop - 1.5;

          page.drawLine({
            start: { x: bracketStartX, y: bracketY - 5.5 },
            end: { x: bracketStartX, y: bracketY },
            thickness: 0.75,
            color: colors.ink,
          });
          if (bracketEndX > bracketStartX) {
            page.drawLine({
              start: { x: bracketStartX, y: bracketY },
              end: { x: bracketEndX, y: bracketY },
              thickness: 0.75,
              color: colors.ink,
            });
          }

          const endLabel = `${sanitizePdfText(cell.ending)}.`;
          page.drawText(endLabel, {
            x: bracketStartX + 2.5,
            y: bracketY - 7.5,
            size: 7.5,
            font: fontBold,
            color: colors.ink,
          });
          topCursorX = bracketStartX + fontBold.widthOfTextAtSize(endLabel, 7.5) + 5;
        }

        if (cell.segno) {
          const label = 'S';
          page.drawText(label, {
            x: topCursorX,
            y: topTrackY,
            size: 8,
            font: fontBold,
            color: colors.accent,
          });
          topCursorX += fontBold.widthOfTextAtSize(label, 8) + 3;
        }

        if (cell.coda) {
          const label = 'Coda';
          page.drawText(label, {
            x: topCursorX,
            y: topTrackY,
            size: 7.5,
            font: fontBold,
            color: colors.accent,
          });
          topCursorX += fontBold.widthOfTextAtSize(label, 7.5) + 3;
        }

        if (cell.fermata) {
          const label = 'Ferm.';
          page.drawText(label, {
            x: topCursorX,
            y: topTrackY,
            size: 7,
            font: fontBold,
            color: colors.accent,
          });
          topCursorX += fontBold.widthOfTextAtSize(label, 7) + 3;
        }

        // Alternate chord above cell
        if (cell.alternateChord) {
          const altText = `(${formatChordForPdf(cell.alternateChord)})`;
          const altSpan = computeCellChordSpan(row, colIdx);
          const altMaxW = Math.max(18, altSpan * colWidth - (topCursorX - cellLeft) - 2);
          const altSize = fitFontSize(altText, fontRegular, 7.5, 5.5, altMaxW);
          page.drawText(altText, {
            x: topCursorX,
            y: topTrackY,
            size: altSize,
            font: fontRegular,
            color: colors.muted,
          });
          topCursorX += fontRegular.widthOfTextAtSize(altText, altSize) + 3;
        }

        // Above texts (`<*NN...>` with NN >= 50)
        const aboveTexts = cell.texts.filter((t) => t.position === 'above');
        if (aboveTexts.length > 0) {
          const joined = aboveTexts.map((t) => t.text).join(' ');
          const maxW = Math.max(16, gridRight - topCursorX);
          const safeAbove = truncateToWidth(joined, fontRegular, 7.5, maxW);
          if (safeAbove) {
            page.drawText(safeAbove, {
              x: topCursorX,
              y: topTrackY,
              size: 7.5,
              font: fontRegular,
              color: colors.secondary,
            });
          }
        }

        // Main chord
        if (cell.chord) {
          const chordText = formatChordForPdf(cell.chord);
          const spanCols = computeCellChordSpan(row, colIdx);
          const leftPad =
            (effectiveOpenBarline === '{' ? 9.5 : effectiveOpenBarline === '[' ? 5 : 3) +
            midRowTimeSigPad;
          const rightPad = cell.closeBarline === '}' ? 9 : cell.closeBarline ? 4.5 : 2;
          const maxChordWidth = Math.max(14, spanCols * colWidth - leftPad - rightPad);

          const baseChordSize = cell.chord.small
            ? Math.min(10, rowHeight * 0.28)
            : Math.min(13.5, rowHeight * 0.37);
          const chordFontSize = fitFontSize(chordText, fontBold, baseChordSize, 6.5, maxChordWidth);

          const chordColor =
            cell.chord.kind === 'no-chord' ||
            cell.chord.kind === 'repeat-one' ||
            cell.chord.kind === 'repeat-two'
              ? colors.secondary
              : cell.chord.kind === 'slash'
                ? colors.muted
                : colors.ink;

          let chordX = cellLeft + leftPad;
          if (
            (cell.chord.kind === 'repeat-one' || cell.chord.kind === 'repeat-two') &&
            spanCols >= 2
          ) {
            const w = fontBold.widthOfTextAtSize(chordText, chordFontSize);
            chordX = cellLeft + (spanCols * colWidth - w) / 2;
          }

          page.drawText(chordText, {
            x: chordX,
            y: chordBaselineY,
            size: chordFontSize,
            font: fontBold,
            color: chordColor,
          });
        }

        // Below texts
        const belowTexts = cell.texts.filter((t) => t.position === 'below');
        if (belowTexts.length > 0) {
          const joined = belowTexts.map((t) => t.text).join(' ');
          const textX = cellLeft + 2;
          const maxW = Math.max(16, gridRight - textX);
          const safeBelow = truncateToWidth(joined, fontRegular, 7.2, maxW);
          if (safeBelow) {
            page.drawText(safeBelow, {
              x: textX,
              y: bottomTrackY,
              size: 7.2,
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
