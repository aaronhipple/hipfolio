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
  horizontalScale?: (page: PDFPage, anchorX: number, scaleX: number, draw: () => void) => void;
}

export interface RenderIrealChordChartResult {
  effectiveKey?: string;
  rowCount: number;
}

export interface PdfLibHorizontalScaleOps<TOp = unknown> {
  pushGraphicsState: () => TOp;
  popGraphicsState: () => TOp;
  concatTransformationMatrix: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
  ) => TOp;
}

/**
 * Creates a graphics-state-safe CTM horizontal-condense callback (`q ... cm ... Q`)
 * without introducing any static runtime `pdf-lib` import into `chordPdfRenderer.ts`.
 */
export function createPdfLibHorizontalScale<TOp>(
  ops: PdfLibHorizontalScaleOps<TOp>,
): NonNullable<RenderIrealChordChartPageParams['horizontalScale']> {
  return (page, anchorX, scaleX, draw) => {
    const pushOp = ops.pushGraphicsState() as unknown as Parameters<PDFPage['pushOperators']>[0];
    const ctmOp = ops.concatTransformationMatrix(
      scaleX,
      0,
      0,
      1,
      anchorX * (1 - scaleX),
      0,
    ) as unknown as Parameters<PDFPage['pushOperators']>[0];
    const popOp = ops.popGraphicsState() as unknown as Parameters<PDFPage['pushOperators']>[0];

    page.pushOperators(pushOp, ctmOp);
    try {
      draw();
    } finally {
      page.pushOperators(popOp);
    }
  };
}

const DEFAULT_PAGE_WIDTH = 612;
const DEFAULT_PAGE_HEIGHT = 792;
const MARGIN_X = 34;
const TIME_SIG_GUTTER = 26;
const GRID_COLUMNS = 16;
const MAX_ROW_HEIGHT = 86;
// Pure type-only pdf-lib object literal so chordPdfRenderer never statically pulls pdf-lib into main-thread chunks
const WHITE = { type: 'RGB', red: 1, green: 1, blue: 1 } as RGB;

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
 * Preserves native WinAnsi `ø` (U+00F8) and `°` (U+00B0).
 */
function sanitizePdfText(text: string): string {
  const replaced = text
    .replace(/♭/g, 'b')
    .replace(/♯/g, '#')
    .replace(/♮/g, '')
    .replace(/[∆Δ](?=\d)/g, 'maj')
    .replace(/[∆Δ]/g, 'maj7')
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

/**
 * Normalizes musical annotation strings (e.g. `#9`, `b13`, `∆7`) while preserving
 * vector-rendered musical symbols (`Δ`, `♭`, `♯`, `♮`) and native WinAnsi glyphs (`ø`, `°`).
 */
export function normalizeMusicalAnnotationText(text: string): string {
  const replaced = text
    .replace(/∆/g, 'Δ')
    .replace(/(^|[\s(/])#(?=\d)/g, '$1♯')
    .replace(/(^|[\s(/])b(?=\d)/g, '$1♭')
    .replace(/[–—−]/g, '-')
    .replace(/[‘’‚]/g, "'")
    .replace(/[“”„]/g, '"')
    .replace(/…/g, '...')
    .replace(/[•·]/g, '-')
    .replace(/\u00a0/g, ' ')
    .replace(/\t/g, '  ');

  let out = '';
  for (let i = 0; i < replaced.length; i++) {
    const ch = replaced[i];
    const code = replaced.charCodeAt(i);
    if (
      ch === 'Δ' ||
      ch === '♭' ||
      ch === '♯' ||
      ch === '♮' ||
      code === 0x0a ||
      (code >= 0x20 && code <= 0x7e) ||
      (code >= 0xa0 && code <= 0xff)
    ) {
      out += ch;
    } else if (code === 0x0d) {
      // ignore CR
    } else {
      out += ' ';
    }
  }
  return out;
}

function isVectorMusicGlyph(ch: string): boolean {
  return ch === 'Δ' || ch === '∆' || ch === '♭' || ch === '♯' || ch === '♮';
}

function getVectorMusicGlyphWidth(ch: string, fontSize: number): number {
  switch (ch) {
    case 'Δ':
    case '∆':
      return fontSize * 0.62;
    case '♭':
      return fontSize * 0.46;
    case '♯':
      return fontSize * 0.5;
    case '♮':
      return fontSize * 0.44;
    default:
      return 0;
  }
}

function drawVectorMusicGlyph(
  page: PDFPage,
  ch: string,
  x: number,
  baselineY: number,
  fontSize: number,
  color: RGB,
): number {
  const s = fontSize;
  const svgScale = s / 20;
  if (ch === 'Δ' || ch === '∆') {
    const t = Math.max(0.65, s * 0.085);
    page.drawSvgPath('M 6.2 1.0 L 11.4 14.2 L 1.0 14.2 Z', {
      x,
      y: baselineY + 0.75 * s,
      scale: svgScale,
      borderColor: color,
      borderWidth: t / svgScale,
    });
    return s * 0.62;
  }

  if (ch === '♭') {
    page.drawLine({
      start: { x: x + 0.09 * s, y: baselineY - 0.02 * s },
      end: { x: x + 0.09 * s, y: baselineY + 0.84 * s },
      thickness: Math.max(0.6, s * 0.075),
      color,
    });
    page.drawSvgPath('M 1.8 8.2 C 5.8 5.2 8.4 6.6 8.2 9.8 C 8.0 12.6 4.8 14.8 1.8 16.2', {
      x,
      y: baselineY + 0.8 * s,
      scale: svgScale,
      borderColor: color,
      borderWidth: Math.max(0.65, s * 0.082) / svgScale,
    });
    return s * 0.46;
  }

  if (ch === '♯') {
    const stemT = Math.max(0.55, s * 0.064);
    const beamT = Math.max(0.75, s * 0.105);
    page.drawLine({
      start: { x: x + 0.16 * s, y: baselineY + 0.02 * s },
      end: { x: x + 0.16 * s, y: baselineY + 0.76 * s },
      thickness: stemT,
      color,
    });
    page.drawLine({
      start: { x: x + 0.34 * s, y: baselineY + 0.06 * s },
      end: { x: x + 0.34 * s, y: baselineY + 0.8 * s },
      thickness: stemT,
      color,
    });
    page.drawLine({
      start: { x: x + 0.06 * s, y: baselineY + 0.23 * s },
      end: { x: x + 0.44 * s, y: baselineY + 0.32 * s },
      thickness: beamT,
      color,
    });
    page.drawLine({
      start: { x: x + 0.06 * s, y: baselineY + 0.48 * s },
      end: { x: x + 0.44 * s, y: baselineY + 0.57 * s },
      thickness: beamT,
      color,
    });
    return s * 0.5;
  }

  if (ch === '♮') {
    const stemT = Math.max(0.55, s * 0.064);
    const beamT = Math.max(0.75, s * 0.1);
    page.drawLine({
      start: { x: x + 0.13 * s, y: baselineY + 0.2 * s },
      end: { x: x + 0.13 * s, y: baselineY + 0.82 * s },
      thickness: stemT,
      color,
    });
    page.drawLine({
      start: { x: x + 0.31 * s, y: baselineY - 0.02 * s },
      end: { x: x + 0.31 * s, y: baselineY + 0.6 * s },
      thickness: stemT,
      color,
    });
    page.drawLine({
      start: { x: x + 0.13 * s, y: baselineY + 0.21 * s },
      end: { x: x + 0.31 * s, y: baselineY + 0.28 * s },
      thickness: beamT,
      color,
    });
    page.drawLine({
      start: { x: x + 0.13 * s, y: baselineY + 0.52 * s },
      end: { x: x + 0.31 * s, y: baselineY + 0.59 * s },
      thickness: beamT,
      color,
    });
    return s * 0.44;
  }

  return 0;
}

export function measureMusicRunWidth(text: string, font: PDFFont, fontSize: number): number {
  const safe = normalizeMusicalAnnotationText(text);
  let width = 0;
  let textRun = '';

  for (const ch of safe) {
    if (isVectorMusicGlyph(ch)) {
      if (textRun) {
        width += font.widthOfTextAtSize(textRun, fontSize);
        textRun = '';
      }
      width += getVectorMusicGlyphWidth(ch, fontSize);
    } else {
      textRun += ch;
    }
  }
  if (textRun) {
    width += font.widthOfTextAtSize(textRun, fontSize);
  }
  return width;
}

export function drawMusicRun(
  page: PDFPage,
  text: string,
  x: number,
  baselineY: number,
  font: PDFFont,
  fontSize: number,
  color: RGB,
): number {
  const safe = normalizeMusicalAnnotationText(text);
  let cursorX = x;
  let textRun = '';

  const flushRun = () => {
    if (!textRun) return;
    page.drawText(textRun, {
      x: cursorX,
      y: baselineY,
      size: fontSize,
      font,
      color,
    });
    cursorX += font.widthOfTextAtSize(textRun, fontSize);
    textRun = '';
  };

  for (const ch of safe) {
    if (isVectorMusicGlyph(ch)) {
      flushRun();
      cursorX += drawVectorMusicGlyph(page, ch, cursorX, baselineY, fontSize, color);
    } else {
      textRun += ch;
    }
  }
  flushRun();
  return cursorX - x;
}

function truncateMusicRunToWidth(
  text: string,
  font: PDFFont,
  fontSize: number,
  maxWidth: number,
): string {
  const safe = normalizeMusicalAnnotationText(text).replace(/\n/g, ' ').trim();
  if (maxWidth <= 0) return '';
  if (measureMusicRunWidth(safe, font, fontSize) <= maxWidth) {
    return safe;
  }
  const ellipsis = '...';
  const ellipsisWidth = font.widthOfTextAtSize(ellipsis, fontSize);
  let out = '';
  for (const ch of safe) {
    if (measureMusicRunWidth(out + ch, font, fontSize) + ellipsisWidth > maxWidth) {
      break;
    }
    out += ch;
  }
  return `${out.trimEnd()}${ellipsis}`;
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

function splitNoteParts(note?: string): { letter: string; accidental: string } {
  if (!note) return { letter: '', accidental: '' };
  const trimmed = note.trim();
  const match = /^([A-Ga-g])([b#♭♯♮]+)?$/.exec(trimmed);
  if (!match) {
    return { letter: trimmed, accidental: '' };
  }
  const letter = match[1].toUpperCase();
  const accidental = (match[2] ?? '').replace(/b/g, '♭').replace(/#/g, '♯');
  return { letter, accidental };
}

export interface StackedChordTrackLayout {
  /** Shared upper-voice chord baseline when a measure contains a bass line. */
  upperBaselineY?: number;
  /** Shared lower-voice `/bass` baseline across bass-only (`/D`) and slash (`E♭m7/D♭`) chords. */
  bassBaselineY?: number;
  /** Shared `/bass` font size across all bass notes in the measure. */
  bassSize?: number;
}

export function measureStackedChordWidth(
  chord: ParsedIrealChord,
  size: number,
  fontRegular: PDFFont,
  fontBold: PDFFont,
  trackLayout?: StackedChordTrackLayout,
): number {
  switch (chord.kind) {
    case 'no-chord':
      return fontBold.widthOfTextAtSize('N.C.', size * 0.76);
    case 'slash':
      return fontBold.widthOfTextAtSize('/', size * 0.85);
    case 'repeat-one':
    case 'repeat-two':
      return size * 0.7;
    case 'chord': {
      const root = splitNoteParts(chord.root);
      const quality = formatIrealQuality(chord.quality);
      const bass = chord.bass ? splitNoteParts(chord.bass) : null;

      if (!root.letter && bass) {
        const bassOnlySize = trackLayout?.bassSize ?? size * 0.46;
        const letterW = fontBold.widthOfTextAtSize(`/${bass.letter}`, bassOnlySize);
        const accW = bass.accidental
          ? measureMusicRunWidth(bass.accidental, fontBold, bassOnlySize * 0.88)
          : 0;
        return letterW + accW;
      }

      const effSize = size;
      const rootW = root.letter ? fontBold.widthOfTextAtSize(root.letter, effSize) : 0;
      const accSize = effSize * 0.46;
      const qualSize = effSize * 0.53;
      const accW = root.accidental ? measureMusicRunWidth(root.accidental, fontBold, accSize) : 0;
      const qualW = quality ? measureMusicRunWidth(quality, fontRegular, qualSize) : 0;
      const topZoneWidth =
        rootW + (accW > 0 || qualW > 0 ? effSize * 0.035 + Math.max(accW, qualW) : 0);

      let bassRowWidth = 0;
      if (bass) {
        const bassSize = trackLayout?.bassSize ?? effSize * 0.46;
        const bassLetterW = fontBold.widthOfTextAtSize(`/${bass.letter}`, bassSize);
        const bassAccW = bass.accidental
          ? measureMusicRunWidth(bass.accidental, fontBold, bassSize * 0.88)
          : 0;
        bassRowWidth = effSize * 0.02 + bassLetterW + bassAccW;
      }

      return Math.max(topZoneWidth, bassRowWidth);
    }
  }
}

export function drawStackedChord(
  page: PDFPage,
  chord: ParsedIrealChord,
  x: number,
  baselineY: number,
  size: number,
  fontRegular: PDFFont,
  fontBold: PDFFont,
  colors: DrawColors,
  primaryColor?: RGB,
  trackLayout?: StackedChordTrackLayout,
): number {
  const mainColor = primaryColor ?? colors.ink;

  switch (chord.kind) {
    case 'no-chord': {
      const ncSize = size * 0.76;
      page.drawText('N.C.', {
        x,
        y: baselineY,
        size: ncSize,
        font: fontBold,
        color: primaryColor ?? colors.secondary,
      });
      return fontBold.widthOfTextAtSize('N.C.', ncSize);
    }
    case 'slash': {
      const slashSize = size * 0.85;
      page.drawText('/', {
        x,
        y: baselineY,
        size: slashSize,
        font: fontBold,
        color: primaryColor ?? colors.muted,
      });
      return fontBold.widthOfTextAtSize('/', slashSize);
    }
    case 'repeat-one':
    case 'repeat-two':
      return size * 0.7;
    case 'chord': {
      const root = splitNoteParts(chord.root);
      const quality = formatIrealQuality(chord.quality);
      const bass = chord.bass ? splitNoteParts(chord.bass) : null;

      if (!root.letter && bass) {
        const bassOnlySize = trackLayout?.bassSize ?? size * 0.46;
        const bassText = `/${bass.letter}`;
        const bassY = trackLayout?.bassBaselineY ?? baselineY - bassOnlySize * 0.88;
        page.drawText(bassText, {
          x,
          y: bassY,
          size: bassOnlySize,
          font: fontBold,
          color: primaryColor ?? colors.secondary,
        });
        const letterW = fontBold.widthOfTextAtSize(bassText, bassOnlySize);
        let accW = 0;
        if (bass.accidental) {
          accW = drawMusicRun(
            page,
            bass.accidental,
            x + letterW,
            bassY + bassOnlySize * 0.06,
            fontBold,
            bassOnlySize * 0.88,
            primaryColor ?? colors.secondary,
          );
        }
        return letterW + accW;
      }

      const effSize = size;
      const mainY = trackLayout?.upperBaselineY ?? baselineY;
      let rootW = 0;
      if (root.letter) {
        page.drawText(root.letter, {
          x,
          y: mainY,
          size: effSize,
          font: fontBold,
          color: mainColor,
        });
        rootW = fontBold.widthOfTextAtSize(root.letter, effSize);
      }

      const col2X = x + rootW + effSize * 0.035;
      let accW = 0;
      if (root.accidental) {
        accW = drawMusicRun(
          page,
          root.accidental,
          col2X,
          mainY + effSize * 0.5,
          fontBold,
          effSize * 0.46,
          mainColor,
        );
      }

      let qualW = 0;
      if (quality) {
        qualW = drawMusicRun(page, quality, col2X, mainY, fontRegular, effSize * 0.53, mainColor);
      }

      const topZoneWidth =
        rootW + (accW > 0 || qualW > 0 ? effSize * 0.035 + Math.max(accW, qualW) : 0);

      let bassRowWidth = 0;
      if (bass) {
        const bassSize = trackLayout?.bassSize ?? effSize * 0.46;
        const bassX = x + effSize * 0.02;
        const bassY = trackLayout?.bassBaselineY ?? mainY - bassSize * 0.88;
        const bassText = `/${bass.letter}`;
        page.drawText(bassText, {
          x: bassX,
          y: bassY,
          size: bassSize,
          font: fontBold,
          color: primaryColor ?? colors.secondary,
        });
        const bassLetterW = fontBold.widthOfTextAtSize(bassText, bassSize);
        let bassAccW = 0;
        if (bass.accidental) {
          bassAccW = drawMusicRun(
            page,
            bass.accidental,
            bassX + bassLetterW,
            bassY + bassSize * 0.06,
            fontBold,
            bassSize * 0.88,
            primaryColor ?? colors.secondary,
          );
        }
        bassRowWidth = effSize * 0.02 + bassLetterW + bassAccW;
      }

      return Math.max(topZoneWidth, bassRowWidth);
    }
  }
}

function formatSectionLabel(section: string): string {
  return section === 'i' ? 'in' : sanitizePdfText(section);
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

function computeTopTrackSpan(row: IrealGridRow, colIdx: number): number {
  const cell = row.cells[colIdx];
  if (!cell || cell.closeBarline) return 1;

  let span = 1;
  const maxCol = Math.min(row.cells.length, colIdx + 4);
  for (let next = colIdx + 1; next < maxCol; next++) {
    const nextCell = row.cells[next];
    if (
      nextCell.alternateChord ||
      nextCell.openBarline ||
      nextCell.section ||
      nextCell.ending ||
      nextCell.segno ||
      nextCell.coda ||
      nextCell.fermata ||
      nextCell.texts.some((t) => t.position === 'above')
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
  const dotOffset = clamp(barHeight * 0.18, 3.5, 7.2);
  const dotRadius = clamp(barHeight * 0.056, 1.75, 2.65);

  if (barline === '{') {
    const wingExt = clamp(barHeight * 0.09, 2.2, 3.8);
    page.drawLine({
      start: { x: x + 1.6, y: barBottom },
      end: { x: x + 1.6, y: barTop },
      thickness: 3.3,
      color: colors.ink,
    });
    // Angled Real-Book repeat wing tips flaring cleanly above/below inner bar
    page.drawLine({
      start: { x: x + 0.9, y: barTop - 0.6 },
      end: { x: x + 6.8, y: barTop + wingExt },
      thickness: 1.8,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x + 0.9, y: barBottom + 0.6 },
      end: { x: x + 6.8, y: barBottom - wingExt },
      thickness: 1.8,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x + 5.4, y: barBottom + 1.4 },
      end: { x: x + 5.4, y: barTop - 1.4 },
      thickness: 1.35,
      color: colors.ink,
    });
    page.drawCircle({ x: x + 9.5, y: midY + dotOffset, size: dotRadius, color: colors.ink });
    page.drawCircle({ x: x + 9.5, y: midY - dotOffset, size: dotRadius, color: colors.ink });
    return;
  }

  if (barline === '[') {
    page.drawLine({
      start: { x: x + 0.6, y: barBottom },
      end: { x: x + 0.6, y: barTop },
      thickness: 1.35,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x + 3.6, y: barBottom },
      end: { x: x + 3.6, y: barTop },
      thickness: 1.35,
      color: colors.ink,
    });
    return;
  }

  page.drawLine({
    start: { x, y: barBottom },
    end: { x, y: barTop },
    thickness: 1.35,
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
  const dotOffset = clamp(barHeight * 0.18, 3.5, 7.2);
  const dotRadius = clamp(barHeight * 0.056, 1.75, 2.65);

  if (barline === '}') {
    const wingExt = clamp(barHeight * 0.09, 2.2, 3.8);
    page.drawCircle({ x: x - 9.5, y: midY + dotOffset, size: dotRadius, color: colors.ink });
    page.drawCircle({ x: x - 9.5, y: midY - dotOffset, size: dotRadius, color: colors.ink });
    page.drawLine({
      start: { x: x - 5.4, y: barBottom + 1.4 },
      end: { x: x - 5.4, y: barTop - 1.4 },
      thickness: 1.35,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x - 1.6, y: barBottom },
      end: { x: x - 1.6, y: barTop },
      thickness: 3.3,
      color: colors.ink,
    });
    // Angled Real-Book repeat wing tips flaring cleanly above/below inner bar
    page.drawLine({
      start: { x: x - 0.9, y: barTop - 0.6 },
      end: { x: x - 6.8, y: barTop + wingExt },
      thickness: 1.8,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x - 0.9, y: barBottom + 0.6 },
      end: { x: x - 6.8, y: barBottom - wingExt },
      thickness: 1.8,
      color: colors.ink,
    });
    return;
  }

  if (barline === 'Z') {
    page.drawLine({
      start: { x: x - 4.8, y: barBottom },
      end: { x: x - 4.8, y: barTop },
      thickness: 1.35,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x - 1.4, y: barBottom },
      end: { x: x - 1.4, y: barTop },
      thickness: 3.4,
      color: colors.ink,
    });
    return;
  }

  if (barline === ']') {
    page.drawLine({
      start: { x: x - 3.6, y: barBottom },
      end: { x: x - 3.6, y: barTop },
      thickness: 1.35,
      color: colors.ink,
    });
    page.drawLine({
      start: { x: x - 0.6, y: barBottom },
      end: { x: x - 0.6, y: barTop },
      thickness: 1.35,
      color: colors.ink,
    });
    return;
  }

  page.drawLine({
    start: { x, y: barBottom },
    end: { x, y: barTop },
    thickness: 1.35,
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

function rowHasTopTrackContent(row: IrealGridRow): boolean {
  return row.cells.some(
    (cell) =>
      Boolean(cell.section) ||
      Boolean(cell.ending) ||
      Boolean(cell.segno) ||
      Boolean(cell.coda) ||
      Boolean(cell.fermata) ||
      Boolean(cell.alternateChord) ||
      cell.texts.some((t) => t.position === 'above'),
  );
}

function rowHasBottomTrackContent(row: IrealGridRow): boolean {
  return row.cells.some((cell) => cell.texts.some((t) => t.position === 'below'));
}

interface RowHeightProfile {
  topRatio: number;
  barRatio: number;
  bottomRatio: number;
  totalWeight: number;
}

function computeRowHeightProfile(row: IrealGridRow): RowHeightProfile {
  const hasTop = rowHasTopTrackContent(row);
  const hasBottom = rowHasBottomTrackContent(row);
  const hasBassAndBelow = row.cells.some(
    (c) =>
      c.chord?.kind === 'chord' &&
      Boolean(c.chord.bass) &&
      c.texts.some((t) => t.position === 'below'),
  );
  const hasEnding = row.cells.some((c) => Boolean(c.ending));
  const hasAlt = row.cells.some((c) => Boolean(c.alternateChord));
  const hasCrowdedTop =
    hasEnding &&
    row.cells.some((c) =>
      Boolean(
        c.section ||
          c.segno ||
          c.coda ||
          c.fermata ||
          c.alternateChord ||
          c.texts.some((t) => t.position === 'above'),
      ),
    );

  const topRatio = hasCrowdedTop ? 0.5 : hasAlt ? 0.46 : hasEnding ? 0.4 : hasTop ? 0.36 : 0.1;
  const bottomRatio = hasBassAndBelow ? 0.72 : hasBottom ? 0.48 : 0.42;
  const barRatio = 1.0;

  return {
    topRatio,
    barRatio,
    bottomRatio,
    totalWeight: topRatio + barRatio + bottomRatio,
  };
}

interface PdfMeasureInfo {
  start: number;
  end: number;
  chordCount: number;
  hasBassTrack: boolean;
}

function computeRowMeasures(row: IrealGridRow, maxCols: number): PdfMeasureInfo[] {
  const cellToMeasure: PdfMeasureInfo[] = new Array(maxCols);
  if (maxCols <= 0 || row.cells.length === 0) return cellToMeasure;

  const limit = Math.min(row.cells.length, maxCols);
  let start = 0;
  const flushMeasure = (end: number) => {
    let chordCount = 0;
    let hasBassTrack = false;
    for (let c = start; c <= end; c++) {
      const ch = row.cells[c]?.chord;
      if (ch) {
        chordCount++;
        if (ch.kind === 'chord' && ch.bass) {
          hasBassTrack = true;
        }
      }
    }
    const info: PdfMeasureInfo = {
      start,
      end,
      chordCount: Math.max(1, chordCount),
      hasBassTrack,
    };
    for (let c = start; c <= end; c++) {
      cellToMeasure[c] = info;
    }
  };

  for (let col = 1; col < limit; col++) {
    const cell = row.cells[col];
    const prevCell = row.cells[col - 1];
    if (cell?.openBarline || prevCell?.closeBarline || col - start >= 4) {
      flushMeasure(col - 1);
      start = col;
    }
  }
  flushMeasure(limit - 1);
  return cellToMeasure;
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
    horizontalScale,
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
  let effectiveKeyDisplay: string | undefined;
  if (effectiveConcertKey) {
    const rootName = effectiveConcertKey.display.replace(/m$/, '').replace(/-$/, '');
    const minorSuffix = effectiveConcertKey.quality === 'min' ? 'm' : '';
    const transposedRoot = transposePitchName(rootName, hornOffset, preferFlats);
    const writtenDisplayAscii = sanitizePdfText(`${transposedRoot}${minorSuffix}`);
    const writtenDisplayMusic = `${transposedRoot}${minorSuffix}`;
    effectiveKeyLabel =
      instrument === 'Bb' || instrument === 'Eb'
        ? `${writtenDisplayAscii} (${instrument})`
        : writtenDisplayAscii;
    const hornDisplay = instrument === 'Bb' ? 'B♭' : instrument === 'Eb' ? 'E♭' : instrument;
    effectiveKeyDisplay =
      instrument === 'Bb' || instrument === 'Eb'
        ? `${writtenDisplayMusic} (${hornDisplay})`
        : writtenDisplayMusic;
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

  if (effectiveKeyDisplay) {
    const keyBadgeText = `Key: ${effectiveKeyDisplay}`;
    const keyTextW = measureMusicRunWidth(keyBadgeText, fontBold, metaFontSize);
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
    drawMusicRun(
      page,
      keyBadgeText,
      cursorX + badgePadX,
      metaY + 1,
      fontBold,
      metaFontSize,
      colors.accent,
    );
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
    const profiles = rows.map(computeRowHeightProfile);
    const totalRowWeight = profiles.reduce((acc, p) => acc + p.totalWeight, 0);
    const gapWeight = 0.28;
    const barUnitHeight = clamp(
      availableHeight / (totalRowWeight + gapCount * gapWeight),
      18,
      MAX_ROW_HEIGHT * 0.68,
    );
    const verticalGap = clamp(barUnitHeight * gapWeight, 7, 18);

    // Proportional typography sizes for this chart's density (100% uniform main & alt heights)
    const baseNormalChordSize = clamp(Math.round(barUnitHeight * 0.86), 17, 30);
    const repeatSignSize = clamp(Math.round(barUnitHeight * 0.56), 14, 23);
    const timeSigFontSize = clamp(Math.round(barUnitHeight * 0.44), 12, 18);
    const sectionFontSize = clamp(Math.round(barUnitHeight * 0.28), 11, 13.5);
    const endingFontSize = clamp(Math.round(barUnitHeight * 0.24), 10, 11.5);
    const altChordBaseSize = clamp(Math.round(baseNormalChordSize * 0.5), 9.5, 15);
    const annotationFontSize = clamp(Math.round(barUnitHeight * 0.22), 9.5, 11);
    const navFontSize = clamp(Math.round(barUnitHeight * 0.24), 9.5, 11.5);

    let rowTop = gridTop;

    for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
      const row = rows[rowIdx];
      const profile = profiles[rowIdx];
      if (rowIdx > 0 && row.verticalGapBefore) {
        rowTop -= verticalGap;
      }

      const topReserve = barUnitHeight * profile.topRatio;
      const barHeight = barUnitHeight * profile.barRatio;
      const bottomReserve = barUnitHeight * profile.bottomRatio;
      const rowHeight = topReserve + barHeight + bottomReserve;
      const rowBottom = rowTop - rowHeight;
      if (rowBottom < gridBottom - 8) {
        break;
      }

      const barTop = rowTop - topReserve;
      const barBottom = barTop - barHeight;
      const barMidY = (barTop + barBottom) / 2;
      const chordBaselineY = barBottom + barHeight * 0.11;
      const bassSize = baseNormalChordSize * 0.46;
      const bassBaselineY = barBottom - bassSize * 0.88;
      const trackLayout: StackedChordTrackLayout = {
        upperBaselineY: chordBaselineY,
        bassBaselineY,
        bassSize,
      };
      const topTrackY = barTop + 3;
      const rowCols = Math.min(row.cells.length, GRID_COLUMNS);
      const cellMeasures = computeRowMeasures(row, rowCols);

      for (let colIdx = 0; colIdx < rowCols; colIdx++) {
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
            color: colors.ink,
          });
          page.drawText(secLabel, {
            x: topCursorX + (boxW - secTextW) / 2,
            y: topTrackY + 1.2,
            size: sectionFontSize,
            font: fontBold,
            color: WHITE,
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
            thickness: 1.2,
            color: colors.accent,
          });
          if (bracketEndX > bracketStartX) {
            page.drawLine({
              start: { x: bracketStartX, y: bracketY },
              end: { x: bracketEndX, y: bracketY },
              thickness: 1.2,
              color: colors.accent,
            });
          }

          const endLabel = `${sanitizePdfText(cell.ending)}.`;
          page.drawText(endLabel, {
            x: bracketStartX + 3.5,
            y: bracketY - endingFontSize + 1,
            size: endingFontSize,
            font: fontBold,
            color: colors.accent,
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

        // Alternate chord above cell (no parentheses, stacked jazz typography, uniform height)
        if (cell.alternateChord) {
          const altChord = cell.alternateChord;
          const altSpan = computeTopTrackSpan(row, colIdx);
          const altMaxW = Math.max(10, altSpan * colWidth - (topCursorX - cellLeft) - 2);
          const altNaturalW = measureStackedChordWidth(
            altChord,
            altChordBaseSize,
            fontRegular,
            fontBold,
          );
          const altScaleX =
            altNaturalW > 0 ? clamp(Math.min(1.0, (altMaxW * 0.96) / altNaturalW), 0.45, 1.0) : 1.0;

          if (altScaleX < 0.995) {
            if (horizontalScale) {
              horizontalScale(page, topCursorX, altScaleX, () => {
                drawStackedChord(
                  page,
                  altChord,
                  topCursorX,
                  topTrackY + 1,
                  altChordBaseSize,
                  fontRegular,
                  fontBold,
                  colors,
                  colors.secondary,
                );
              });
            } else {
              drawStackedChord(
                page,
                altChord,
                topCursorX,
                topTrackY + 1,
                altChordBaseSize * altScaleX,
                fontRegular,
                fontBold,
                colors,
                colors.secondary,
              );
            }
          } else {
            drawStackedChord(
              page,
              altChord,
              topCursorX,
              topTrackY + 1,
              altChordBaseSize,
              fontRegular,
              fontBold,
              colors,
              colors.secondary,
            );
          }
          topCursorX += altNaturalW * altScaleX + 3.5;
        }

        // Above texts (`<*NN...>` with NN >= 50)
        const aboveTexts = cell.texts.filter((t) => t.position === 'above');
        if (aboveTexts.length > 0) {
          const joined = aboveTexts.map((t) => t.text).join(' ');
          const maxW = Math.max(18, gridRight - topCursorX);
          const safeAbove = truncateMusicRunToWidth(joined, fontRegular, annotationFontSize, maxW);
          if (safeAbove) {
            drawMusicRun(
              page,
              safeAbove,
              topCursorX,
              topTrackY + 0.5,
              fontRegular,
              annotationFontSize,
              colors.secondary,
            );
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
            const measure = cellMeasures[colIdx] ?? {
              start: colIdx,
              end: colIdx,
              chordCount: 1,
              hasBassTrack: Boolean(cell.chord.kind === 'chord' && cell.chord.bass),
            };
            const mStartCell = row.cells[measure.start];
            const mEndCell = row.cells[measure.end];
            const mOpenBar =
              mStartCell?.openBarline ??
              (measure.start === 0 &&
              mStartCell &&
              (mStartCell.chord ||
                mStartCell.section ||
                mStartCell.timeSignature ||
                mStartCell.ending)
                ? '|'
                : undefined);
            const mCloseBar = mEndCell?.closeBarline;

            const measureOpenInset =
              (mOpenBar === '{' ? 12.5 : mOpenBar === '[' ? 6 : mOpenBar === '|' ? 3.8 : 2.5) +
              (colIdx === measure.start ? midRowTimeSigPad : 0);
            const measureCloseInset =
              mCloseBar === '}'
                ? 11.5
                : mCloseBar === 'Z' || mCloseBar === ']'
                  ? 5.5
                  : mCloseBar
                    ? 3.5
                    : 2;

            const mCols = Math.max(1, measure.end - measure.start + 1);
            const measureLeft = gridLeft + measure.start * colWidth;
            const measureRight = gridLeft + (measure.end + 1) * colWidth;
            const innerLeft = measureLeft + measureOpenInset;
            const innerWidth = Math.max(mCols * 10, measureRight - measureCloseInset - innerLeft);
            const beatSlotWidth = innerWidth / mCols;

            const mainChord = cell.chord;
            const rawSpanCols = computeCellChordSpan(row, colIdx);
            const clampedSpanCols = Math.max(1, Math.min(rawSpanCols, measure.end - colIdx + 1));
            const chordX = innerLeft + (colIdx - measure.start) * beatSlotWidth;
            const maxChordWidth = Math.max(12, clampedSpanCols * beatSlotWidth - 2);

            const baseScale = mainChord.small ? 0.76 : 1.0;
            const naturalWidth = measureStackedChordWidth(
              mainChord,
              baseNormalChordSize,
              fontRegular,
              fontBold,
              trackLayout,
            );
            const fitScale = naturalWidth > 0 ? (maxChordWidth * 0.96) / naturalWidth : 1.0;
            const scaleX = clamp(Math.min(baseScale, fitScale), 0.42, 1.0);

            const chordColor =
              mainChord.kind === 'no-chord'
                ? colors.secondary
                : mainChord.kind === 'slash'
                  ? colors.muted
                  : colors.ink;

            if (scaleX < 0.995) {
              if (horizontalScale) {
                horizontalScale(page, chordX, scaleX, () => {
                  drawStackedChord(
                    page,
                    mainChord,
                    chordX,
                    chordBaselineY,
                    baseNormalChordSize,
                    fontRegular,
                    fontBold,
                    colors,
                    chordColor,
                    trackLayout,
                  );
                });
              } else {
                drawStackedChord(
                  page,
                  mainChord,
                  chordX,
                  chordBaselineY,
                  baseNormalChordSize * scaleX,
                  fontRegular,
                  fontBold,
                  colors,
                  chordColor,
                  trackLayout,
                );
              }
            } else {
              drawStackedChord(
                page,
                mainChord,
                chordX,
                chordBaselineY,
                baseNormalChordSize,
                fontRegular,
                fontBold,
                colors,
                chordColor,
                trackLayout,
              );
            }
          }
        }

        // Below texts
        const belowTexts = cell.texts.filter((t) => t.position === 'below');
        if (belowTexts.length > 0) {
          const joined = belowTexts.map((t) => t.text).join(' ');
          const textX = cellLeft + 2;
          const maxW = Math.max(18, gridRight - textX);
          const safeBelow = truncateMusicRunToWidth(joined, fontRegular, annotationFontSize, maxW);
          if (safeBelow) {
            const hasCellBass = Boolean(cell.chord?.kind === 'chord' && cell.chord.bass);
            const cellBelowY = hasCellBass
              ? bassBaselineY - annotationFontSize * 0.96 - 1
              : barBottom - annotationFontSize * 0.92 - 1.5;
            drawMusicRun(
              page,
              safeBelow,
              textX,
              cellBelowY,
              fontRegular,
              annotationFontSize,
              colors.secondary,
            );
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
