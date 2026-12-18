import type { JSX } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { shouldPreferFlatsForKey, transposePitchName } from '../engine/irealTransposer';
import { concertToWrittenPitchClass, PITCH_CLASS_LABELS } from '../engine/transposition';
import type {
  InstrumentTransposition,
  MusicalKey,
  MusicXmlChart,
  MusicXmlClefMode,
  MusicXmlEngineId,
} from '../model/types';
import { engraveMusicXml } from '../musicxml/engraverRegistry';
import type { MusicXmlEngraveResult } from '../musicxml/types';
import { formatChordChartKeyLabels } from './ChordChartCanvas';
import styles from './MusicXmlCanvas.module.css';

export interface MusicXmlCanvasProps {
  title: string;
  composer?: string;
  musicXmlChart: MusicXmlChart;
  originalKey?: MusicalKey; // chart.key (concert key)
  targetConcertKey?: MusicalKey; // effective concert key (setlist targetKey / live override / preferredKey / originalKey)
  activeInstrument: InstrumentTransposition; // 'C' | 'Bb' | 'Eb' | 'Bass'
  engineId: MusicXmlEngineId; // 'osmd' | 'verovio'
  avoidDoubleAccidentals?: boolean;
  octaveShift?: number; // -1 | 0 | 1
  clef?: MusicXmlClefMode; // 'auto' | 'treble' | 'bass'
  showLyrics?: boolean;
  note?: string;
  tempo?: string;
}

export interface ComputedMusicXmlTransposeParams {
  origKey: MusicalKey;
  concertKey: MusicalKey;
  writtenPc: MusicalKey['pitchClass'];
  targetWrittenKey: MusicalKey;
  resolvedClef: MusicXmlClefMode;
  effectiveOctaveShift: number;
  semitoneOffset: number;
}

const DEFAULT_KEY: MusicalKey = {
  pitchClass: 0,
  display: 'C',
  quality: 'maj',
};

export function computeMusicXmlTransposeParams(params: {
  musicXmlChart: MusicXmlChart;
  originalKey?: MusicalKey;
  targetConcertKey?: MusicalKey;
  activeInstrument: InstrumentTransposition;
  octaveShift?: number;
  clef?: MusicXmlClefMode;
}): ComputedMusicXmlTransposeParams {
  const origKey = params.originalKey ?? DEFAULT_KEY;
  const concertKey = params.targetConcertKey ?? params.musicXmlChart.preferredKey ?? origKey;
  const writtenPc = concertToWrittenPitchClass(concertKey.pitchClass, params.activeInstrument);
  const preferFlats = shouldPreferFlatsForKey(writtenPc, concertKey.quality);

  const baseLabel = PITCH_CLASS_LABELS[writtenPc]?.label ?? 'C';
  const rootDisplay = preferFlats
    ? baseLabel
    : transposePitchName('C', writtenPc, false).replace(/♯/g, '#').replace(/♭/g, 'b');
  const writtenDisplay = concertKey.quality === 'min' ? `${rootDisplay}m` : rootDisplay;

  const targetWrittenKey: MusicalKey = {
    pitchClass: writtenPc,
    display: writtenDisplay,
    quality: concertKey.quality,
  };

  const rawDelta = (((writtenPc - origKey.pitchClass) % 12) + 12) % 12;
  const shortestDelta = rawDelta > 6 ? rawDelta - 12 : rawDelta;

  const requestedClef: MusicXmlClefMode = params.clef ?? params.musicXmlChart.clef ?? 'auto';
  const resolvedClef: MusicXmlClefMode =
    requestedClef === 'auto'
      ? params.activeInstrument === 'Bass'
        ? 'bass'
        : 'auto'
      : requestedClef;

  const effectiveOctaveShift = params.octaveShift ?? params.musicXmlChart.octaveShift ?? 0;
  const semitoneOffset =
    shortestDelta + (resolvedClef === 'bass' ? -12 : 0) + effectiveOctaveShift * 12;

  return {
    origKey,
    concertKey,
    writtenPc,
    targetWrittenKey,
    resolvedClef,
    effectiveOctaveShift,
    semitoneOffset,
  };
}

function sanitizeSvg(svg: string): string {
  return svg.replace(/<script\b[\s\S]*?<\/script>/gi, '');
}

const ENGINE_DISPLAY_NAME: Record<MusicXmlEngineId, string> = {
  osmd: 'OSMD',
  verovio: 'Verovio',
};

export function MusicXmlCanvas({
  title,
  composer,
  musicXmlChart,
  originalKey,
  targetConcertKey,
  activeInstrument,
  engineId,
  avoidDoubleAccidentals = true,
  octaveShift,
  clef,
  showLyrics,
  note,
  tempo,
}: MusicXmlCanvasProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ widthPx: number; heightPx: number }>(() => ({
    widthPx: typeof window !== 'undefined' ? window.innerWidth || 960 : 960,
    heightPx: typeof window !== 'undefined' ? window.innerHeight || 720 : 720,
  }));

  const [result, setResult] = useState<MusicXmlEngraveResult | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const updateSize = () => {
      const w = el.clientWidth || (typeof window !== 'undefined' ? window.innerWidth || 960 : 960);
      const h =
        el.clientHeight || (typeof window !== 'undefined' ? window.innerHeight || 720 : 720);
      setSize((prev) =>
        prev.widthPx === w && prev.heightPx === h ? prev : { widthPx: w, heightPx: h },
      );
    };

    updateSize();

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateSize);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', updateSize);
    return () => window.removeEventListener('resize', updateSize);
  }, []);

  const transposeParams = useMemo(
    () =>
      computeMusicXmlTransposeParams({
        musicXmlChart,
        originalKey,
        targetConcertKey,
        activeInstrument,
        octaveShift,
        clef,
      }),
    [musicXmlChart, originalKey, targetConcertKey, activeInstrument, octaveShift, clef],
  );

  const effectiveShowLyrics = showLyrics ?? musicXmlChart.showLyrics ?? true;

  useEffect(() => {
    let active = true;
    setIsLoading(true);
    setErrorMsg(null);

    engraveMusicXml(engineId, {
      xml: musicXmlChart.xml,
      semitoneOffset: transposeParams.semitoneOffset,
      targetWrittenKey: transposeParams.targetWrittenKey,
      sourceFifths: musicXmlChart.sourceFifths ?? 0,
      clef: transposeParams.resolvedClef,
      showLyrics: effectiveShowLyrics,
      avoidDoubleAccidentals,
      widthPx: size.widthPx,
      heightPx: 0,
    })
      .then((res) => {
        if (!active) return;
        setResult(res);
        setIsLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setErrorMsg(err instanceof Error ? err.message : 'Failed to engrave MusicXML lead sheet');
        setIsLoading(false);
      });

    return () => {
      active = false;
    };
  }, [
    engineId,
    musicXmlChart.xml,
    musicXmlChart.sourceFifths,
    transposeParams.semitoneOffset,
    transposeParams.targetWrittenKey,
    transposeParams.resolvedClef,
    effectiveShowLyrics,
    avoidDoubleAccidentals,
    size.widthPx,
  ]);

  const sanitizedPages = useMemo(
    () => (result?.svgPages ?? []).map((svg) => sanitizeSvg(svg)),
    [result],
  );

  const keyLabels = useMemo(
    () => formatChordChartKeyLabels(transposeParams.concertKey, activeInstrument),
    [transposeParams.concertKey, activeInstrument],
  );
  const displayComposer = composer || musicXmlChart.composer;

  return (
    <div
      ref={containerRef}
      className={styles.container}
      data-testid="musicxml-canvas"
      aria-label={`${title}${displayComposer ? ` by ${displayComposer}` : ''} lead sheet`}
    >
      <header className={styles.sheetHeader} data-testid="musicxml-sheet-header">
        <div className={styles.sheetTitleGroup}>
          <h1 className={styles.sheetTitle}>{title}</h1>
          {tempo && <span className={styles.sheetTempo}>{tempo}</span>}
        </div>
        <div className={styles.sheetMetaGroup}>
          <span className={styles.sheetKeyPill}>
            {activeInstrument === 'C' || activeInstrument === 'Bass'
              ? keyLabels.writtenDisplay
              : `${keyLabels.writtenDisplay} (${keyLabels.instrumentLabel} · Concert ${keyLabels.concertDisplay})`}
          </span>
          {displayComposer && <span className={styles.sheetComposer}>{displayComposer}</span>}
        </div>
      </header>

      {note && (
        <div className={styles.stageBanner} data-testid="musicxml-stage-banner">
          <span className={styles.stageBannerNote}>{note}</span>
        </div>
      )}

      {isLoading && sanitizedPages.length > 0 && (
        <div className={styles.loadingPill} data-testid="mxl-loading-pill">
          Engraving…
        </div>
      )}

      {errorMsg && (
        <div className={styles.errorBox} data-testid="musicxml-error" role="alert">
          {errorMsg}
        </div>
      )}

      {sanitizedPages.length === 0 && !errorMsg ? (
        <div className={styles.initialLoading} data-testid="mxl-loading-pill">
          <div className={styles.initialLoadingTitle}>{title}</div>
          <div>Engraving…</div>
        </div>
      ) : sanitizedPages.length > 0 ? (
        <div className={`${styles.pagesWrapper} ${isLoading ? styles.pagesWrapperLoading : ''}`}>
          {sanitizedPages.map((svg, idx) => (
            <div
              key={`${result?.engineId ?? engineId}-page-${idx}`}
              className={styles.svgPage}
              data-testid="musicxml-svg-page"
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          ))}
        </div>
      ) : null}

      {result && (
        <div
          className={styles.engineBadge}
          data-testid="musicxml-engine-badge"
          data-engine={result.engineId}
        >
          {ENGINE_DISPLAY_NAME[result.engineId]} · Written{' '}
          {transposeParams.targetWrittenKey.display} · {Math.round(result.renderTimeMs)}ms
        </div>
      )}
    </div>
  );
}
