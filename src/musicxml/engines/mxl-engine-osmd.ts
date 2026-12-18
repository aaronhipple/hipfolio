import osmdPkg from 'opensheetmusicdisplay';
import { prepareMusicXmlForEngraving } from '../musicXmlNormalizer';
import type { MusicXmlEngraveRequest, MusicXmlEngraveResult, MusicXmlEngraver } from '../types';

interface OsmdTransposeCalculatorInstance {
  SimpleChordSymbolSpelling?: boolean;
  AvoidDoubleAccidentals?: boolean;
}

interface OsmdEngravingRules {
  DefaultVexFlowNoteFont?: string;
  DefaultFontFamily?: string;
  VexFlowTextFontFamily?: string;
  SetWantedStemDirectionByXml?: boolean;
  RenderMeasureNumbersOnlyAtSystemStart?: boolean;
  MeasureNumberLabelHeight?: number;
  MeasureNumberLabelOffset?: number;
  MeasureNumberLabelXOffset?: number;
  NewSystemAtXMLNewSystemAttribute?: boolean;
  RenderXMeasuresPerLineAkaSystem?: number;
  RenderMeasureRepeats?: boolean;
  StretchLastSystemLine?: boolean;
  RehearsalMarkYOffset?: number;
  RehearsalMarkYOffsetDefault?: number;
  RehearsalMarkAboveChordSymbol?: boolean;
  RehearsalMarkFontSize?: number;
  RehearsalMarkXOffset?: number;
  RehearsalMarkXOffsetDefault?: number;
  RehearsalMarkXOffsetSystemStartMeasure?: number;
  MetronomeMarkXShift?: number;
  ChordAccidentalTexts?: unknown;
  ChordSymbolYOffset?: number;
  ChordSymbolTextHeight?: number;
  ChordSymbolMinimumBaselineAboveStaff?: number;
  ChordSymbolYAlignment?: boolean;
  ChordSymbolXSpacing?: number;
  LyricsHeight?: number;
  PageTopMargin?: number;
  PageTopMarginNarrow?: number;
  PageBottomMargin?: number;
  PageLeftMargin?: number;
  PageRightMargin?: number;
  MinimumDistanceBetweenSystems?: number;
  MinSkyBottomDistBetweenSystems?: number;
  StaffDistance?: number;
  BetweenStaffDistance?: number;
  resetChordAccidentalTexts?(texts: unknown, useUnicode: boolean): void;
  setChordSymbolLabelText?(key: number, value: string): void;
}

interface OsmdGraphicalChordContainer {
  GraphicalLabel?: {
    Label?: {
      fontFamily?: string;
      fontStyle?: number;
    };
  };
}

interface OsmdInstance {
  EngravingRules?: OsmdEngravingRules;
  TransposeCalculator?: OsmdTransposeCalculatorInstance;
  Sheet?: {
    Transpose?: number;
  };
  GraphicSheet?: {
    MeasureList?: Array<
      Array<{
        staffEntries?: Array<{
          graphicalChordContainers?: OsmdGraphicalChordContainer[];
        }>;
      }>
    >;
  };
  Zoom?: number;
  load(content: string): Promise<unknown>;
  updateGraphic(): void;
  render(): void;
}

type OsmdConstructor = new (
  container: HTMLElement,
  options?: Record<string, unknown>,
) => OsmdInstance;

type TransposeCalcConstructor = new () => OsmdTransposeCalculatorInstance;
type OsmdChordSymbolEnum = Record<string, number>;

function resolveOsmdExports(): {
  OpenSheetMusicDisplay: OsmdConstructor;
  IntervalTransposeCalculator?: TransposeCalcConstructor;
  ChordSymbolEnum?: OsmdChordSymbolEnum;
} {
  const pkg = osmdPkg as unknown as {
    OpenSheetMusicDisplay?: OsmdConstructor;
    IntervalTransposeCalculator?: TransposeCalcConstructor;
    ChordSymbolEnum?: OsmdChordSymbolEnum;
    default?: {
      OpenSheetMusicDisplay?: OsmdConstructor;
      IntervalTransposeCalculator?: TransposeCalcConstructor;
      ChordSymbolEnum?: OsmdChordSymbolEnum;
    };
  };

  const OpenSheetMusicDisplay = pkg.OpenSheetMusicDisplay ?? pkg.default?.OpenSheetMusicDisplay;
  if (!OpenSheetMusicDisplay) {
    throw new Error('Failed to resolve OpenSheetMusicDisplay constructor');
  }

  const IntervalTransposeCalculator =
    pkg.IntervalTransposeCalculator ?? pkg.default?.IntervalTransposeCalculator;
  const ChordSymbolEnum = pkg.ChordSymbolEnum ?? pkg.default?.ChordSymbolEnum;

  return { OpenSheetMusicDisplay, IntervalTransposeCalculator, ChordSymbolEnum };
}

export const osmdEngraver: MusicXmlEngraver = {
  id: 'osmd',
  label: 'OSMD (VexFlow)',
  async engrave(req: MusicXmlEngraveRequest): Promise<MusicXmlEngraveResult> {
    const start = performance.now();
    const preparedXml = prepareMusicXmlForEngraving(req.xml, {
      clef: req.clef,
      showLyrics: req.showLyrics,
      engine: 'osmd',
    });

    const targetWidth = Math.max(460, Math.min(1200, Math.round(req.widthPx || 900)));
    const hostDiv = document.createElement('div');
    hostDiv.style.cssText = `position: fixed; left: -20000px; top: 0; width: ${targetWidth}px; background: #ffffff; visibility: hidden; pointer-events: none;`;
    document.body.appendChild(hostDiv);

    try {
      const { OpenSheetMusicDisplay, IntervalTransposeCalculator, ChordSymbolEnum } =
        resolveOsmdExports();

      const osmd = new OpenSheetMusicDisplay(hostDiv, {
        backend: 'svg',
        autoResize: false,
        drawTitle: false,
        drawSubtitle: false,
        drawComposer: false,
        drawLyricist: false,
        drawCredits: false,
        drawPartNames: false,
        drawPartAbbreviations: false,
        pageFormat: 'Endless',
        pageBackgroundColor: '#FFFFFF',
      });

      const rules = osmd.EngravingRules;
      if (rules) {
        // Use OSMD's bundled Bravura music font (matches MuseScore house style, no extra font bundle)
        rules.DefaultVexFlowNoteFont = 'bravura';
        // Clean sans-serif for lyrics, tempo markings, and volta numbers (single family name:
        // OSMD wraps DefaultFontFamily/VexFlowTextFontFamily in single quotes for canvas + SVG CSS)
        const sansFamily = 'Arial';
        rules.DefaultFontFamily = sansFamily;
        rules.VexFlowTextFontFamily = sansFamily;

        // Larger music-stand-legible chord symbols with smaller lyrics (MuseScore jazz house ratio ~16:7)
        rules.ChordSymbolTextHeight = 3.0;
        rules.ChordSymbolYOffset = 0.35;
        rules.ChordSymbolMinimumBaselineAboveStaff = 1.85;
        rules.ChordSymbolYAlignment = true;
        rules.ChordSymbolXSpacing = 0.65;
        rules.LyricsHeight = 1.5;

        rules.PageTopMargin = 1.0;
        rules.PageTopMarginNarrow = 1.0;
        rules.PageBottomMargin = 2.0;
        rules.PageLeftMargin = 2.6;
        rules.PageRightMargin = 2.0;
        // Ported from styles/hipple.mss (staffDistance 6.5, minSystemDistance 8.5, no vertical spread)
        rules.MinimumDistanceBetweenSystems = 8.5;
        rules.StaffDistance = 6.5;
        rules.BetweenStaffDistance = 5.5;
        rules.MinSkyBottomDistBetweenSystems = 5;

        // Ergonomic lead-sheet layout rules:
        // - Compute stem directions from staff position (correct after transposition/clef changes)
        rules.SetWantedStemDirectionByXml = false;
        // - Number only system starts (no every-two-measure clutter)
        rules.RenderMeasureNumbersOnlyAtSystemStart = true;
        rules.MeasureNumberLabelHeight = 1.25;
        rules.MeasureNumberLabelOffset = 2;
        rules.MeasureNumberLabelXOffset = -0.35;
        // - Consistent classic fakebook 4-measure lines (source MuseScore layout breaks
        //   often overflow narrow/2-up viewports and create single-bar orphan systems).
        rules.NewSystemAtXMLNewSystemAttribute = false;
        rules.RenderXMeasuresPerLineAkaSystem = 4;
        // - Display `<measure-repeat>` spans as repeat slashes + count (hiding copied notes)
        rules.RenderMeasureRepeats = true;
        rules.StretchLastSystemLine = false;
        // - Place metronome marks above the first note/chord instead of over the clef
        rules.MetronomeMarkXShift = 0;
        // - Keep rehearsal marks close above staff/chord skyline like a printed fakebook
        rules.RehearsalMarkYOffset = -20;
        rules.RehearsalMarkAboveChordSymbol = false;
        rules.RehearsalMarkFontSize = 14;
        rules.RehearsalMarkXOffset = -8;
        rules.RehearsalMarkXOffsetSystemStartMeasure = -45;

        // Upgrade ASCII b/# chord accidentals to real musical ♭/♯ symbols
        if (typeof rules.resetChordAccidentalTexts === 'function' && rules.ChordAccidentalTexts) {
          rules.resetChordAccidentalTexts(rules.ChordAccidentalTexts, true);
        }

        // Match MuseScore `chords_jazz.xml` nomenclature (- minor, Δ7, ø, °, 6, +)
        if (typeof rules.setChordSymbolLabelText === 'function' && ChordSymbolEnum) {
          const jazzLabels: ReadonlyArray<[string, string]> = [
            ['minor', '-'],
            ['minorseventh', '-7'],
            ['minorsixth', '-6'],
            ['minorninth', '-9'],
            ['minor11th', '-11'],
            ['minor13th', '-13'],
            ['majorseventh', 'Δ7'],
            ['majorninth', 'Δ9'],
            ['major11th', 'Δ11'],
            ['major13th', 'Δ13'],
            ['majorsixth', '6'],
            ['halfdiminished', 'ø'],
            ['diminished', '°'],
            ['diminishedseventh', '°7'],
            ['augmented', '+'],
            ['augmentedseventh', '+7'],
          ];
          for (const [enumKey, text] of jazzLabels) {
            const idx = ChordSymbolEnum[enumKey];
            if (idx !== undefined) {
              rules.setChordSymbolLabelText(idx, text);
            }
          }
        }
      }

      if (IntervalTransposeCalculator) {
        const calc = new IntervalTransposeCalculator();
        calc.SimpleChordSymbolSpelling = true;
        calc.AvoidDoubleAccidentals = req.avoidDoubleAccidentals;
        osmd.TransposeCalculator = calc;
      }

      await osmd.load(preparedXml);
      if (osmd.Sheet) {
        osmd.Sheet.Transpose = req.semitoneOffset;
      }
      osmd.Zoom = targetWidth < 600 ? 0.68 : targetWidth < 850 ? 0.76 : 0.85;
      osmd.updateGraphic();

      // Give OSMD chord symbols their own dedicated condensed Oswald font without affecting lyrics!
      const measureList = osmd.GraphicSheet?.MeasureList;
      if (Array.isArray(measureList)) {
        for (const row of measureList) {
          if (!Array.isArray(row)) continue;
          for (const measure of row) {
            for (const entry of measure?.staffEntries ?? []) {
              for (const chord of entry?.graphicalChordContainers ?? []) {
                if (chord?.GraphicalLabel?.Label) {
                  chord.GraphicalLabel.Label.fontFamily = 'Oswald';
                }
              }
            }
          }
        }
      }

      osmd.render();

      const svgs = Array.from(hostDiv.querySelectorAll('svg'));
      if (svgs.length === 0) {
        throw new Error('OSMD produced no SVG output');
      }

      const svgPages = svgs.map((svg) => {
        if (!svg.getAttribute('viewBox')) {
          const rawW = svg.getAttribute('width') ?? String(targetWidth);
          const rawH = svg.getAttribute('height') ?? '800';
          const w = Number.parseFloat(rawW) || targetWidth;
          const h = Number.parseFloat(rawH) || 800;
          svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
        }
        svg.setAttribute('width', '100%');
        svg.setAttribute('height', 'auto');
        svg.setAttribute('style', 'display:block;width:100%;height:auto;background:#ffffff;');
        return svg.outerHTML;
      });

      return {
        engineId: 'osmd',
        svgPages,
        renderTimeMs: performance.now() - start,
      };
    } finally {
      hostDiv.remove();
    }
  },
};
