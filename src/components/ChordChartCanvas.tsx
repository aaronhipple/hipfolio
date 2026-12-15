import type { JSX } from 'preact';
import { useMemo } from 'preact/hooks';
import {
  type ParsedIrealChord,
  type ParsedIrealMeasure,
  parseIrealProgression,
} from '../engine/irealParser';
import {
  formatIrealQuality,
  shouldPreferFlatsForKey,
  transposeIrealMeasures,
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

function groupMeasuresIntoSystems(measures: ParsedIrealMeasure[]): ParsedIrealMeasure[][] {
  const systems: ParsedIrealMeasure[][] = [];
  let currentRow: ParsedIrealMeasure[] = [];

  for (const measure of measures) {
    const shouldBreakBefore =
      currentRow.length >= 4 ||
      (currentRow.length > 0 && (Boolean(measure.systemBreakBefore) || Boolean(measure.section)));

    if (shouldBreakBefore) {
      systems.push(currentRow);
      currentRow = [];
    }
    currentRow.push(measure);
  }

  if (currentRow.length > 0) {
    systems.push(currentRow);
  }

  return systems;
}

function renderOpenBarline(
  barline: ParsedIrealMeasure['openBarline'],
  isFirstInRow: boolean,
): JSX.Element | null {
  const effective = barline ?? (isFirstInRow ? '|' : '|');
  if (effective === '{') {
    return (
      <span className={styles.barlineEdge} aria-hidden="true">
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
  if (effective === '[') {
    return (
      <span className={styles.barlineEdge} aria-hidden="true">
        <span className={styles.barDouble} />
      </span>
    );
  }
  return (
    <span className={styles.barlineEdge} aria-hidden="true">
      <span className={styles.barSingle} />
    </span>
  );
}

function renderCloseBarline(
  barline: ParsedIrealMeasure['closeBarline'],
  isLastInRow: boolean,
): JSX.Element | null {
  if (barline === '}') {
    return (
      <span className={styles.barlineEdge} aria-hidden="true">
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
      <span className={styles.barlineEdge} aria-hidden="true">
        <span className={styles.barFinal} />
      </span>
    );
  }
  if (barline === ']') {
    return (
      <span className={styles.barlineEdge} aria-hidden="true">
        <span className={styles.barDouble} />
      </span>
    );
  }
  if (isLastInRow || barline === '|') {
    if (!isLastInRow) return null;
    return (
      <span className={styles.barlineEdge} aria-hidden="true">
        <span className={styles.barSingle} />
      </span>
    );
  }
  return null;
}

function renderChordInline(chord: ParsedIrealChord): JSX.Element {
  switch (chord.kind) {
    case 'no-chord':
      return <span className={styles.noChord}>N.C.</span>;
    case 'slash':
      return <span className={styles.slashChord}>/</span>;
    case 'repeat-one':
      return <span className={styles.repeatSymbol}>%</span>;
    case 'repeat-two':
      return <span className={styles.repeatSymbol}>%%</span>;
    case 'chord': {
      const formattedQuality = formatIrealQuality(chord.quality);
      return (
        <>
          {chord.root && <span className={styles.chordRoot}>{chord.root}</span>}
          {formattedQuality && <sup className={styles.chordQuality}>{formattedQuality}</sup>}
          {chord.bass && <span className={styles.chordBass}>/{chord.bass}</span>}
          {chord.alternate && (
            <span className={styles.chordAlt}>({renderChordInline(chord.alternate)})</span>
          )}
        </>
      );
    }
  }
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

  const parsedMeasures = useMemo(
    () => parseIrealProgression(chordChart.rawProgression),
    [chordChart.rawProgression],
  );

  const transposedMeasures = useMemo(
    () => transposeIrealMeasures(parsedMeasures, totalSemitones, preferFlats),
    [parsedMeasures, totalSemitones, preferFlats],
  );

  const systems = useMemo(() => groupMeasuresIntoSystems(transposedMeasures), [transposedMeasures]);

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
            {composer && <div className={styles.composer}>{composer}</div>}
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

        {systems.length === 0 ? (
          <div className={styles.emptyChartMessage}>No chord measures found in this chart.</div>
        ) : (
          <div className={styles.systems}>
            {systems.map((row, rowIdx) => (
              <div key={`sys-${rowIdx}`} className={styles.systemRow}>
                {row.map((measure, colIdx) => {
                  const isFirstInRow = colIdx === 0;
                  const isLastInRow = colIdx === row.length - 1;
                  const timeSigParts = measure.timeSignature?.split('/');
                  const chordCount = measure.chords.length;
                  const densityClass =
                    chordCount >= 4
                      ? styles.veryDenseChords
                      : chordCount === 3
                        ? styles.denseChords
                        : '';

                  return (
                    <div
                      key={`m-${rowIdx}-${colIdx}`}
                      className={styles.measure}
                      data-testid="chord-chart-measure"
                    >
                      <div className={styles.annotationStrip}>
                        {measure.section && (
                          <span className={styles.sectionBadge}>{measure.section}</span>
                        )}
                        {measure.ending && (
                          <span className={styles.endingBracket}>{measure.ending}.</span>
                        )}
                        {measure.segno && (
                          <span className={styles.musicSymbol} title="Segno">
                            𝄋
                          </span>
                        )}
                        {measure.coda && (
                          <span className={styles.musicSymbol} title="Coda">
                            𝄌
                          </span>
                        )}
                        {measure.fermata && (
                          <span className={styles.musicSymbol} title="Fermata">
                            𝄐
                          </span>
                        )}
                        {measure.fine && <span className={styles.fineBadge}>Fine</span>}
                        {measure.texts.map((txt, tIdx) => (
                          <span key={`t-${tIdx}`} className={styles.staffText} title={txt}>
                            {txt}
                          </span>
                        ))}
                      </div>

                      <div className={styles.measureBody}>
                        {renderOpenBarline(measure.openBarline, isFirstInRow)}

                        {timeSigParts && timeSigParts.length === 2 && (
                          <span className={styles.timeSig} aria-label={measure.timeSignature}>
                            <span>{timeSigParts[0]}</span>
                            <span>{timeSigParts[1]}</span>
                          </span>
                        )}

                        <div className={`${styles.chordsRow} ${densityClass}`}>
                          {measure.chords.map((chord, cIdx) => (
                            <span
                              key={`c-${cIdx}`}
                              className={`${styles.chordToken} ${chord.small ? styles.chordSmall : ''}`}
                            >
                              {renderChordInline(chord)}
                            </span>
                          ))}
                        </div>

                        {renderCloseBarline(measure.closeBarline, isLastInRow)}
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
