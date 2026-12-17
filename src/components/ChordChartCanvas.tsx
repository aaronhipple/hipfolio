import type { JSX } from 'preact';
import '@fontsource/oswald/latin-400.css';
import '@fontsource/oswald/latin-500.css';
import { useMemo } from 'preact/hooks';
import {
  formatIrealComposer,
  type IrealGridCell,
  type IrealGridRow,
  type ParsedIrealChord,
  parseIrealGrid,
} from '../engine/irealParser';
import {
  formatIrealQuality,
  shouldPreferFlatsForKey,
  transposeIrealGrid,
  transposePitchName,
} from '../engine/irealTransposer';
import { concertToWrittenPitchClass } from '../engine/transposition';
import type { ChordChart, InstrumentTransposition, MusicalKey } from '../model/types';
import styles from './ChordChartCanvas.module.css';

export interface ChordChartCanvasProps {
  title: string;
  composer?: string;
  chordChart: ChordChart;
  originalKey?: MusicalKey; // chart.key (concert key)
  targetConcertKey?: MusicalKey; // optional live/setlist concert key override
  activeInstrument: InstrumentTransposition; // 'C' | 'Bb' | 'Eb' | 'Bass'
  note?: string; // optional setlist stage note
  tempo?: string; // optional setlist tempo override
}

const INSTRUMENT_LABEL: Record<InstrumentTransposition, string> = {
  C: 'C',
  Bb: 'B♭',
  Eb: 'E♭',
  Bass: 'Bass',
};

const DEFAULT_CONCERT_KEY: MusicalKey = {
  pitchClass: 0,
  display: 'C',
  quality: 'maj',
};

/**
 * Formats a concert key + instrument transposition into clean musician-readable
 * concert and written key labels (e.g. `C` -> `D` for B♭, `E-` -> `F♯m` for B♭).
 */
export function formatChordChartKeyLabels(
  effectiveConcertKey: MusicalKey,
  activeInstrument: InstrumentTransposition,
): { concertDisplay: string; writtenDisplay: string; instrumentLabel: string } {
  const rootName = effectiveConcertKey.display.replace(/m$/, '').replace(/-$/, '');
  const minorSuffix = effectiveConcertKey.quality === 'min' ? 'm' : '';

  const concertPreferFlats = shouldPreferFlatsForKey(
    effectiveConcertKey.pitchClass,
    effectiveConcertKey.quality,
  );
  const concertDisplay = `${transposePitchName(rootName, 0, concertPreferFlats)}${minorSuffix}`;

  const writtenPc = concertToWrittenPitchClass(effectiveConcertKey.pitchClass, activeInstrument);
  const hornSemitones = (((writtenPc - effectiveConcertKey.pitchClass) % 12) + 12) % 12;
  const writtenPreferFlats = shouldPreferFlatsForKey(writtenPc, effectiveConcertKey.quality);
  const writtenDisplay = `${transposePitchName(rootName, hornSemitones, writtenPreferFlats)}${minorSuffix}`;

  return {
    concertDisplay,
    writtenDisplay,
    instrumentLabel: INSTRUMENT_LABEL[activeInstrument],
  };
}

/**
 * Splits a musical pitch name (e.g. "Eb", "E♭", "F#", "C") into its capital
 * letter and normalized accidental symbol ("♭" / "♯" / "").
 */
export function splitNoteParts(note?: string): { letter: string; accidental: string } {
  if (!note) return { letter: '', accidental: '' };
  const trimmed = note.trim();
  const match = /^([A-Ga-g])([b#♭♯]+)?$/.exec(trimmed);
  if (!match) {
    return { letter: trimmed, accidental: '' };
  }
  const letter = match[1].toUpperCase();
  const accidental = (match[2] ?? '').replace(/b/g, '♭').replace(/#/g, '♯');
  return { letter, accidental };
}

function formatSectionLabel(section: string): string {
  return section === 'i' ? 'in' : section;
}

function renderOpenBarline(barline?: IrealGridCell['openBarline']): JSX.Element | null {
  if (!barline) return null;

  if (barline === '{') {
    return (
      <span
        className={`${styles.barlineEdge} ${styles.barlineLeft} ${styles.barlineRepeatEdge}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 18 44" className={styles.barRepeatSvg} aria-hidden="true">
          <path
            d="M0.6 5.2 L7.8 0 L9.1 2.1 L4.4 5.6 L4.4 38.4 L9.1 41.9 L7.8 44 L0.6 38.8 Z"
            fill="currentColor"
          />
          <rect x="6.8" y="6.4" width="1.9" height="31.2" fill="currentColor" />
          <circle cx="13.4" cy="15.6" r="2.75" fill="currentColor" />
          <circle cx="13.4" cy="28.4" r="2.75" fill="currentColor" />
        </svg>
      </span>
    );
  }
  if (barline === '[') {
    return (
      <span className={`${styles.barlineEdge} ${styles.barlineLeft}`} aria-hidden="true">
        <span className={styles.barDouble} />
      </span>
    );
  }
  return (
    <span className={`${styles.barlineEdge} ${styles.barlineLeft}`} aria-hidden="true">
      <span className={styles.barSingle} />
    </span>
  );
}

function renderCloseBarline(barline?: IrealGridCell['closeBarline']): JSX.Element | null {
  if (!barline) return null;

  if (barline === '}') {
    return (
      <span
        className={`${styles.barlineEdge} ${styles.barlineRight} ${styles.barlineRepeatEdge}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 18 44" className={styles.barRepeatSvg} aria-hidden="true">
          <circle cx="4.6" cy="15.6" r="2.75" fill="currentColor" />
          <circle cx="4.6" cy="28.4" r="2.75" fill="currentColor" />
          <rect x="9.3" y="6.4" width="1.9" height="31.2" fill="currentColor" />
          <path
            d="M17.4 5.2 L10.2 0 L8.9 2.1 L13.6 5.6 L13.6 38.4 L8.9 41.9 L10.2 44 L17.4 38.8 Z"
            fill="currentColor"
          />
        </svg>
      </span>
    );
  }
  if (barline === 'Z') {
    return (
      <span className={`${styles.barlineEdge} ${styles.barlineRight}`} aria-hidden="true">
        <span className={styles.barFinal} />
      </span>
    );
  }
  if (barline === ']') {
    return (
      <span className={`${styles.barlineEdge} ${styles.barlineRight}`} aria-hidden="true">
        <span className={styles.barDouble} />
      </span>
    );
  }
  return (
    <span className={`${styles.barlineEdge} ${styles.barlineRight}`} aria-hidden="true">
      <span className={styles.barSingle} />
    </span>
  );
}

function renderChordGlyph(chord: ParsedIrealChord, isAlternate = false, scaleX = 1): JSX.Element {
  switch (chord.kind) {
    case 'no-chord':
      return <span className={styles.noChord}>N.C.</span>;
    case 'slash':
      return <span className={styles.slashChord}>/</span>;
    case 'repeat-one':
      return (
        <span className={styles.repeatSymbol} role="img" aria-label="Repeat previous measure">
          <svg viewBox="0 0 24 24" className={styles.repeatGlyphSvg} aria-hidden="true">
            <line
              x1="5.5"
              y1="19.5"
              x2="18.5"
              y2="4.5"
              stroke="currentColor"
              strokeWidth="2.8"
              strokeLinecap="round"
            />
            <circle cx="7.2" cy="8.2" r="2.3" fill="currentColor" />
            <circle cx="16.8" cy="15.8" r="2.3" fill="currentColor" />
          </svg>
        </span>
      );
    case 'repeat-two':
      return (
        <span className={styles.repeatSymbol} role="img" aria-label="Repeat previous two measures">
          <svg viewBox="0 0 28 24" className={styles.repeatGlyphSvgWide} aria-hidden="true">
            <line
              x1="5"
              y1="19.5"
              x2="16.5"
              y2="4.5"
              stroke="currentColor"
              strokeWidth="2.6"
              strokeLinecap="round"
            />
            <line
              x1="11.5"
              y1="19.5"
              x2="23"
              y2="4.5"
              stroke="currentColor"
              strokeWidth="2.6"
              strokeLinecap="round"
            />
            <circle cx="6.2" cy="8" r="2.1" fill="currentColor" />
            <circle cx="21.8" cy="16" r="2.1" fill="currentColor" />
          </svg>
        </span>
      );
    case 'chord': {
      const root = splitNoteParts(chord.root);
      const quality = formatIrealQuality(chord.quality);
      const bass = chord.bass ? splitNoteParts(chord.bass) : null;

      const useScaleX = isAlternate && scaleX < 0.995;

      return (
        <span
          className={isAlternate ? styles.chordAltGrid : styles.chordGrid}
          data-testid={isAlternate ? 'chord-alt-grid' : 'chord-grid'}
          data-chord-scale-x={useScaleX ? scaleX.toFixed(3) : undefined}
          style={
            useScaleX
              ? {
                  transform: `scaleX(${scaleX.toFixed(3)})`,
                  transformOrigin: 'left bottom',
                }
              : undefined
          }
        >
          {root.letter && (
            <span className={styles.chordRootLetter} data-testid="chord-root-letter">
              {root.letter}
            </span>
          )}
          {root.accidental && (
            <span className={styles.chordAccidental} data-testid="chord-accidental">
              {root.accidental}
            </span>
          )}
          {quality && (
            <span className={styles.chordQuality} data-testid="chord-quality">
              {quality}
            </span>
          )}
          {bass && (
            <span className={styles.chordBassRow} data-testid="chord-bass">
              <span className={styles.bassSlash}>/</span>
              <span>{bass.letter}</span>
              {bass.accidental && (
                <span className={styles.chordBassAccidental}>{bass.accidental}</span>
              )}
            </span>
          )}
        </span>
      );
    }
  }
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

function computeCellChordSpan(row: IrealGridRow, colIdx: number): number {
  const cell = row.cells[colIdx];
  if (!cell || cell.closeBarline) return 1;
  let span = 1;
  const maxCol = Math.min(row.cells.length, colIdx + 4);
  for (let next = colIdx + 1; next < maxCol; next++) {
    const nextCell = row.cells[next];
    if (!nextCell || nextCell.chord || nextCell.openBarline || nextCell.timeSignature) {
      break;
    }
    span++;
    if (nextCell.closeBarline) {
      break;
    }
  }
  return span;
}

interface MeasureRange {
  start: number;
  end: number;
}

function computeRowMeasureRanges(row: IrealGridRow): MeasureRange[] {
  const ranges: MeasureRange[] = [];
  if (row.cells.length === 0) return ranges;

  let start = 0;
  for (let col = 1; col < row.cells.length; col++) {
    const cell = row.cells[col];
    const prevCell = row.cells[col - 1];
    if (cell?.openBarline || prevCell?.closeBarline || col - start >= 4) {
      ranges.push({ start, end: col - 1 });
      start = col;
    }
  }
  ranges.push({ start, end: row.cells.length - 1 });
  return ranges;
}

function estimateChordEmWidth(chord: ParsedIrealChord): number {
  if (chord.kind !== 'chord') return 0.7;
  const root = splitNoteParts(chord.root);
  const quality = formatIrealQuality(chord.quality);
  const bass = chord.bass ? splitNoteParts(chord.bass) : null;

  const bassWidth = bass
    ? (0.38 + bass.letter.length * 0.46 + (bass.accidental ? 0.42 : 0)) * 0.48
    : 0;
  if (!root.letter && bass) {
    return bassWidth;
  }

  const rootLetterWidth = root.letter ? root.letter.length * 0.46 : 0;
  const accidentalWidth = root.accidental ? root.accidental.length * 0.26 : 0;
  let qualityWidth = 0;
  for (const ch of quality) {
    if (ch === 'm' || ch === 'M' || ch === 'Δ' || ch === 'ø') {
      qualityWidth += 0.31;
    } else if (ch === '°' || ch === '♭' || ch === '♯' || ch === '/' || ch === '-') {
      qualityWidth += 0.23;
    } else {
      qualityWidth += 0.26;
    }
  }
  const col2Width = Math.max(accidentalWidth, qualityWidth);
  const mainWidth = rootLetterWidth + (col2Width > 0 ? 0.04 + col2Width : 0);

  // Bass row is stacked below the main 2-row chord zone, so horizontal footprint is the wider of the two
  return Math.max(mainWidth, bassWidth);
}

function getEffectiveOpenBarline(
  cell: IrealGridCell,
  colIdx: number,
): IrealGridCell['openBarline'] {
  return (
    cell.openBarline ??
    (colIdx === 0 && (cell.chord || cell.section || cell.timeSignature || cell.ending)
      ? '|'
      : undefined)
  );
}

function computeMainChordScaleX(row: IrealGridRow, colIdx: number): number {
  const cell = row.cells[colIdx];
  if (cell?.chord?.kind !== 'chord') return 1;

  const baseScale = cell.chord.small ? 0.76 : 1.0;
  const spanCols = computeCellChordSpan(row, colIdx);
  const lastSpannedCell = row.cells[colIdx + spanCols - 1];
  const effectiveOpenBarline = getEffectiveOpenBarline(cell, colIdx);

  const openOverhead =
    effectiveOpenBarline === '{' ? 0.5 : effectiveOpenBarline === '[' ? 0.18 : 0.09;
  const timeSigOverhead = cell.timeSignature && colIdx > 0 ? 0.44 : 0;
  const closeOverhead =
    lastSpannedCell?.closeBarline === '}'
      ? 0.46
      : lastSpannedCell?.closeBarline === 'Z'
        ? 0.2
        : lastSpannedCell?.closeBarline
          ? 0.12
          : 0.06;

  const capacityEm = Math.max(
    0.34,
    spanCols * 0.86 - openOverhead - timeSigOverhead - closeOverhead,
  );
  const estEm = estimateChordEmWidth(cell.chord);
  const fitScale = capacityEm / estEm;

  return Math.max(0.42, Math.min(baseScale, fitScale));
}

function computeTopTrackSpan(row: IrealGridRow, colIdx: number): number {
  const curCell = row.cells[colIdx];
  if (!curCell || curCell.closeBarline) return 1;

  let span = 1;
  const maxCol = Math.min(row.cells.length, colIdx + 4);
  for (let next = colIdx + 1; next < maxCol; next++) {
    const nextCell = row.cells[next];
    if (
      !nextCell ||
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

function computeAltChordScaleX(
  row: IrealGridRow,
  colIdx: number,
  altChord: ParsedIrealChord,
): number {
  if (altChord.kind !== 'chord') return 1;
  const cell = row.cells[colIdx];
  if (!cell) return 1;

  const altSpan = computeTopTrackSpan(row, colIdx);
  let siblingOverheadEm = 0;
  if (cell.section) siblingOverheadEm += 0.85;
  if (cell.ending) siblingOverheadEm += 1.05;
  if (cell.segno) siblingOverheadEm += 1.05;
  if (cell.coda) siblingOverheadEm += 1.05;
  if (cell.fermata) siblingOverheadEm += 1.05;
  const aboveCount = cell.texts.filter((t) => t.position === 'above').length;
  siblingOverheadEm += aboveCount * 1.4;

  const altCapacityEm = Math.max(0.42, altSpan * 1.48 - siblingOverheadEm - 0.12);
  return Math.max(0.45, Math.min(1, altCapacityEm / estimateChordEmWidth(altChord)));
}

export function ChordChartCanvas({
  title,
  composer,
  chordChart,
  originalKey,
  targetConcertKey,
  activeInstrument,
  note,
  tempo,
}: ChordChartCanvasProps) {
  const baseConcertPc = originalKey?.pitchClass ?? 0;
  const effectiveConcertKey = targetConcertKey ?? originalKey ?? DEFAULT_CONCERT_KEY;
  const writtenPc = concertToWrittenPitchClass(effectiveConcertKey.pitchClass, activeInstrument);
  const totalSemitones = (((writtenPc - baseConcertPc) % 12) + 12) % 12;
  const preferFlats = shouldPreferFlatsForKey(writtenPc, effectiveConcertKey.quality);

  const parsedRows = useMemo(
    () => parseIrealGrid(chordChart.rawProgression),
    [chordChart.rawProgression],
  );

  const transposedRows = useMemo(
    () => transposeIrealGrid(parsedRows, totalSemitones, preferFlats),
    [parsedRows, totalSemitones, preferFlats],
  );

  const formattedComposer = useMemo(
    () => (composer ? formatIrealComposer(composer) : ''),
    [composer],
  );

  const { concertDisplay, writtenDisplay, instrumentLabel } = useMemo(
    () => formatChordChartKeyLabels(effectiveConcertKey, activeInstrument),
    [effectiveConcertKey, activeInstrument],
  );

  const isTransposedConcert = Boolean(
    targetConcertKey &&
      (originalKey
        ? targetConcertKey.pitchClass !== originalKey.pitchClass ||
          targetConcertKey.quality !== originalKey.quality
        : targetConcertKey.pitchClass !== 0),
  );
  const isHornTransposing = activeInstrument === 'Bb' || activeInstrument === 'Eb';

  const keyBadgeText = useMemo(() => {
    if (isTransposedConcert && isHornTransposing) {
      return `Transposed to ${concertDisplay} (Concert) · Written ${writtenDisplay} (${instrumentLabel})`;
    }
    if (isTransposedConcert) {
      return `Transposed to ${concertDisplay} (Concert)`;
    }
    if (isHornTransposing) {
      return `Concert ${concertDisplay} · Written ${writtenDisplay} (${instrumentLabel})`;
    }
    return `Key: ${concertDisplay}`;
  }, [isTransposedConcert, isHornTransposing, concertDisplay, writtenDisplay, instrumentLabel]);

  const effectiveTempo =
    tempo?.trim() || (chordChart.tempo !== undefined ? `${chordChart.tempo} BPM` : undefined);

  return (
    <div className={styles.container} data-testid="chord-chart-canvas">
      <div className={styles.sheet}>
        <header className={styles.header}>
          <div className={styles.titleRow}>
            <h1 className={styles.title}>{title}</h1>
            {formattedComposer && <div className={styles.composer}>{formattedComposer}</div>}
          </div>
          <div className={styles.metaRow}>
            {chordChart.style && <span className={styles.styleBadge}>{chordChart.style}</span>}
            <span className={styles.keyBadge} data-testid="chord-chart-key-badge">
              {keyBadgeText}
            </span>
            {effectiveTempo && <span className={styles.tempoBadge}>{effectiveTempo}</span>}
          </div>
          {note && <div className={styles.stageNoteBanner}>{note}</div>}
        </header>

        {transposedRows.length === 0 ? (
          <div className={styles.emptyChartMessage}>No chord measures found in this chart.</div>
        ) : (
          <div className={styles.grid}>
            {transposedRows.map((row, rowIdx) => {
              const hasTopTrack = rowHasTopTrackContent(row);
              const hasBottomTrack = rowHasBottomTrackContent(row);
              const rowClass = `${styles.gridRow} ${
                row.verticalGapBefore && rowIdx > 0 ? styles.rowGapBefore : ''
              }`;

              const measureRanges = computeRowMeasureRanges(row);
              const cellMeasureRange: MeasureRange[] = new Array(row.cells.length);
              for (const range of measureRanges) {
                for (let c = range.start; c <= range.end; c++) {
                  cellMeasureRange[c] = range;
                }
              }

              return (
                <div key={`row-${rowIdx}`} className={rowClass} data-testid="chord-chart-row">
                  {row.cells.map((cell, colIdx) => {
                    const effectiveOpenBarline = getEffectiveOpenBarline(cell, colIdx);

                    const timeSigParts = cell.timeSignature?.split('/');
                    const aboveTexts = cell.texts.filter((t) => t.position === 'above');
                    const belowTexts = cell.texts.filter((t) => t.position === 'below');
                    const isRepeatSymbol =
                      cell.chord?.kind === 'repeat-one' || cell.chord?.kind === 'repeat-two';
                    let repeatCenterOffsetPct = 0;
                    if (cell.chord?.kind === 'repeat-one') {
                      const range = cellMeasureRange[colIdx];
                      const measureCenter = (range.start + range.end + 1) / 2;
                      repeatCenterOffsetPct = (measureCenter - (colIdx + 0.5)) * 100;
                    }
                    const mainScaleX = computeMainChordScaleX(row, colIdx);
                    const altScaleX = cell.alternateChord
                      ? computeAltChordScaleX(row, colIdx, cell.alternateChord)
                      : 1;

                    return (
                      <div
                        key={`c-${rowIdx}-${colIdx}`}
                        className={styles.cell}
                        data-testid="chord-chart-cell"
                      >
                        {hasTopTrack && (
                          <div className={styles.topTrack}>
                            {cell.section && (
                              <span className={styles.sectionBadge}>
                                {formatSectionLabel(cell.section)}
                              </span>
                            )}
                            {cell.ending && (
                              <span className={styles.endingBracket}>{cell.ending}.</span>
                            )}
                            {cell.segno && (
                              <span className={styles.musicSymbol} title="Segno" aria-label="Segno">
                                <svg viewBox="0 0 24 28" fill="none" aria-hidden="true">
                                  <path
                                    d="M17.5 4.8C16.5 2.4 14.2 1.4 11.6 1.4C7.8 1.4 5.4 4 5.4 7.6C5.4 10.8 7.6 12.8 10.4 14.8C13.4 16.9 15.4 18.4 15.4 20.6C15.4 23 13.6 24.6 11.4 24.6C9.6 24.6 8.4 23.8 7.6 22.6L6.5 23.2C7.5 25.6 9.8 26.6 12.4 26.6C16.2 26.6 18.6 24 18.6 20.4C18.6 17.2 16.4 15.2 13.6 13.2C10.6 11.1 8.6 9.6 8.6 7.4C8.6 5 10.4 3.4 12.6 3.4C14.4 3.4 15.6 4.2 16.4 5.4Z"
                                    fill="currentColor"
                                  />
                                  <circle cx="16.4" cy="5.8" r="2.2" fill="currentColor" />
                                  <circle cx="7.6" cy="22.2" r="2.2" fill="currentColor" />
                                  <line
                                    x1="3.6"
                                    y1="24.2"
                                    x2="20.4"
                                    y2="3.8"
                                    stroke="currentColor"
                                    strokeWidth="2.1"
                                    strokeLinecap="round"
                                  />
                                  <circle cx="4.5" cy="14" r="2" fill="currentColor" />
                                  <circle cx="19.5" cy="14" r="2" fill="currentColor" />
                                </svg>
                              </span>
                            )}
                            {cell.coda && (
                              <span className={styles.musicSymbol} title="Coda" aria-label="Coda">
                                <svg viewBox="0 0 24 28" fill="none" aria-hidden="true">
                                  <path
                                    fillRule="evenodd"
                                    d="M12 4.8A7.6 9.2 0 1 0 12 23.2A7.6 9.2 0 1 0 12 4.8ZM12 6.8A4.6 7.2 0 1 1 12 21.2A4.6 7.2 0 1 1 12 6.8Z"
                                    fill="currentColor"
                                  />
                                  <line
                                    x1="12"
                                    y1="1.2"
                                    x2="12"
                                    y2="26.8"
                                    stroke="currentColor"
                                    strokeWidth="1.9"
                                    strokeLinecap="round"
                                  />
                                  <line
                                    x1="1.4"
                                    y1="14"
                                    x2="22.6"
                                    y2="14"
                                    stroke="currentColor"
                                    strokeWidth="1.9"
                                    strokeLinecap="round"
                                  />
                                </svg>
                              </span>
                            )}
                            {cell.fermata && (
                              <span
                                className={`${styles.musicSymbol} ${styles.musicSymbolFermata}`}
                                title="Fermata"
                                aria-label="Fermata"
                              >
                                <svg viewBox="0 0 28 18" fill="none" aria-hidden="true">
                                  <path
                                    d="M1.4 15.4C2.2 6.8 7.6 1.8 14 1.8C20.4 1.8 25.8 6.8 26.6 15.4L25.3 15.4C23.8 8.8 19.6 5.2 14 5.2C8.4 5.2 4.2 8.8 2.7 15.4Z"
                                    fill="currentColor"
                                  />
                                  <circle cx="14" cy="13.2" r="2.6" fill="currentColor" />
                                </svg>
                              </span>
                            )}
                            {aboveTexts.map((txt, tIdx) => (
                              <span
                                key={`ta-${tIdx}`}
                                className={styles.staffTextAbove}
                                title={txt.text}
                              >
                                {txt.text}
                              </span>
                            ))}
                            {cell.alternateChord && (
                              <span className={styles.alternateChord}>
                                {renderChordGlyph(cell.alternateChord, true, altScaleX)}
                              </span>
                            )}
                          </div>
                        )}

                        <div
                          className={`${styles.chordTrack} ${
                            effectiveOpenBarline === '{'
                              ? styles.chordTrackOpenRepeat
                              : effectiveOpenBarline === '['
                                ? styles.chordTrackOpenDouble
                                : ''
                          }`}
                        >
                          {renderOpenBarline(effectiveOpenBarline)}

                          {timeSigParts && timeSigParts.length === 2 && (
                            <span
                              className={`${styles.timeSig} ${
                                colIdx === 0 ? styles.timeSigOuter : ''
                              }`}
                              aria-label={cell.timeSignature}
                            >
                              <span>{timeSigParts[0]}</span>
                              <span>{timeSigParts[1]}</span>
                            </span>
                          )}

                          <div
                            className={`${styles.chordSlot} ${
                              isRepeatSymbol ? styles.chordSlotCentered : ''
                            }`}
                            style={
                              repeatCenterOffsetPct !== 0
                                ? {
                                    transform: `translateX(${repeatCenterOffsetPct.toFixed(1)}%)`,
                                  }
                                : undefined
                            }
                          >
                            {cell.chord && (
                              <span
                                className={styles.chordToken}
                                style={
                                  mainScaleX < 0.995
                                    ? {
                                        transform: `scaleX(${mainScaleX.toFixed(3)})`,
                                        transformOrigin: 'left center',
                                      }
                                    : undefined
                                }
                                data-chord-scale-x={
                                  mainScaleX < 0.995 ? mainScaleX.toFixed(3) : undefined
                                }
                                data-small={cell.chord.small ? 'true' : undefined}
                              >
                                {renderChordGlyph(cell.chord)}
                              </span>
                            )}
                          </div>

                          {renderCloseBarline(cell.closeBarline)}
                        </div>

                        {hasBottomTrack && (
                          <div className={styles.bottomTrack}>
                            {belowTexts.map((txt, tIdx) => (
                              <span
                                key={`tb-${tIdx}`}
                                className={`${styles.staffTextBelow} ${
                                  cell.chord?.kind === 'chord' && cell.chord.bass
                                    ? styles.staffTextBelowWithBass
                                    : ''
                                }`}
                                title={txt.text}
                              >
                                {txt.text}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
