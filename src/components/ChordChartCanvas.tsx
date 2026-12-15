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

function formatSectionLabel(section: string): string {
  return section === 'i' ? 'in' : section;
}

function renderOpenBarline(barline?: IrealGridCell['openBarline']): JSX.Element | null {
  if (!barline) return null;

  if (barline === '{') {
    return (
      <span className={`${styles.barlineEdge} ${styles.barlineLeft}`} aria-hidden="true">
        <span className={styles.barRepeatStart}>
          <span className={styles.barThick} />
          <span className={styles.barThin} />
          <span className={styles.repeatDots}>
            <span className={styles.repeatDot} />
            <span className={styles.repeatDot} />
          </span>
        </span>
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
      <span className={`${styles.barlineEdge} ${styles.barlineRight}`} aria-hidden="true">
        <span className={styles.barRepeatEnd}>
          <span className={styles.repeatDots}>
            <span className={styles.repeatDot} />
            <span className={styles.repeatDot} />
          </span>
          <span className={styles.barThin} />
          <span className={styles.barThick} />
        </span>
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

function renderChordGlyph(chord: ParsedIrealChord, isAlternate = false): JSX.Element {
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
      const formattedQuality = formatIrealQuality(chord.quality);
      // Invisible-root slash chord like `W/E`
      if (!chord.root && chord.bass) {
        return <span className={styles.invisibleRootBass}>/{chord.bass}</span>;
      }
      return (
        <span className={styles.chordStack}>
          <span className={styles.chordMainLine}>
            {chord.root && <span className={styles.chordRoot}>{chord.root}</span>}
            {formattedQuality && <sup className={styles.chordQuality}>{formattedQuality}</sup>}
          </span>
          {chord.bass && (
            <span className={isAlternate ? styles.chordAltBass : styles.chordBass}>
              /{chord.bass}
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

              return (
                <div key={`row-${rowIdx}`} className={rowClass} data-testid="chord-chart-row">
                  {row.cells.map((cell, colIdx) => {
                    const effectiveOpenBarline =
                      cell.openBarline ??
                      (colIdx === 0 &&
                      (cell.chord || cell.section || cell.timeSignature || cell.ending)
                        ? '|'
                        : undefined);

                    const nextCell =
                      colIdx + 1 < row.cells.length ? row.cells[colIdx + 1] : undefined;
                    const timeSigParts = cell.timeSignature?.split('/');
                    const aboveTexts = cell.texts.filter((t) => t.position === 'above');
                    const belowTexts = cell.texts.filter((t) => t.position === 'below');
                    const isRepeatSymbol =
                      cell.chord?.kind === 'repeat-one' || cell.chord?.kind === 'repeat-two';
                    let repeatCenterOffsetPct = 0;
                    if (cell.chord?.kind === 'repeat-one') {
                      let measureStartCol = colIdx;
                      while (measureStartCol > 0) {
                        const cur = row.cells[measureStartCol];
                        const prev = row.cells[measureStartCol - 1];
                        if (cur?.openBarline || prev?.closeBarline) break;
                        measureStartCol--;
                      }
                      let measureEndCol = colIdx;
                      while (measureEndCol < row.cells.length - 1) {
                        const cur = row.cells[measureEndCol];
                        const next = row.cells[measureEndCol + 1];
                        if (cur?.closeBarline || next?.openBarline) break;
                        measureEndCol++;
                      }
                      const measureCenter = (measureStartCol + measureEndCol + 1) / 2;
                      repeatCenterOffsetPct = (measureCenter - (colIdx + 0.5)) * 100;
                    }
                    const chordCharLen =
                      (cell.chord?.root?.length ?? 0) + (cell.chord?.quality?.length ?? 0);
                    const hasNearbyBoundary =
                      Boolean(nextCell?.chord) ||
                      Boolean(nextCell?.openBarline) ||
                      Boolean(nextCell?.closeBarline) ||
                      Boolean(cell.closeBarline);
                    const isTightChord =
                      Boolean(cell.chord) &&
                      !cell.chord?.small &&
                      cell.chord?.kind === 'chord' &&
                      chordCharLen >= 4 &&
                      hasNearbyBoundary;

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
                                <svg
                                  width="13"
                                  height="15"
                                  viewBox="0 0 14 16"
                                  fill="none"
                                  aria-hidden="true"
                                >
                                  <path
                                    d="M9.8 3.2C9.8 2.1 8.6 1.4 7.2 1.4C5.6 1.4 4.6 2.3 4.6 3.5C4.6 5.4 9.6 6.2 9.6 9.8C9.6 11.9 8.2 13.6 6.1 13.6C4.6 13.6 3.6 12.8 3.6 11.7"
                                    stroke="currentColor"
                                    strokeWidth="1.6"
                                    strokeLinecap="round"
                                  />
                                  <line
                                    x1="2.2"
                                    y1="13.8"
                                    x2="11.8"
                                    y2="1.6"
                                    stroke="currentColor"
                                    strokeWidth="1.3"
                                    strokeLinecap="round"
                                  />
                                  <circle cx="3.2" cy="7.5" r="1.15" fill="currentColor" />
                                  <circle cx="10.8" cy="7.5" r="1.15" fill="currentColor" />
                                </svg>
                              </span>
                            )}
                            {cell.coda && (
                              <span className={styles.musicSymbol} title="Coda" aria-label="Coda">
                                <svg
                                  width="14"
                                  height="16"
                                  viewBox="0 0 16 18"
                                  fill="none"
                                  aria-hidden="true"
                                >
                                  <ellipse
                                    cx="8"
                                    cy="9"
                                    rx="4.6"
                                    ry="5.6"
                                    stroke="currentColor"
                                    strokeWidth="1.5"
                                  />
                                  <line
                                    x1="8"
                                    y1="1"
                                    x2="8"
                                    y2="17"
                                    stroke="currentColor"
                                    strokeWidth="1.4"
                                    strokeLinecap="round"
                                  />
                                  <line
                                    x1="1.2"
                                    y1="9"
                                    x2="14.8"
                                    y2="9"
                                    stroke="currentColor"
                                    strokeWidth="1.4"
                                    strokeLinecap="round"
                                  />
                                </svg>
                              </span>
                            )}
                            {cell.fermata && (
                              <span
                                className={styles.musicSymbol}
                                title="Fermata"
                                aria-label="Fermata"
                              >
                                <svg
                                  width="16"
                                  height="11"
                                  viewBox="0 0 18 12"
                                  fill="none"
                                  aria-hidden="true"
                                >
                                  <path
                                    d="M1.5 10C1.5 5 4.8 1.5 9 1.5C13.2 1.5 16.5 5 16.5 10"
                                    stroke="currentColor"
                                    strokeWidth="1.7"
                                    strokeLinecap="round"
                                  />
                                  <circle cx="9" cy="8.4" r="1.5" fill="currentColor" />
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
                                {renderChordGlyph(cell.alternateChord, true)}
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
                                className={`${styles.chordToken} ${
                                  cell.chord.small
                                    ? styles.chordSmall
                                    : isTightChord
                                      ? styles.chordTight
                                      : ''
                                }`}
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
                                className={styles.staffTextBelow}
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
