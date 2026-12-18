import osmdPkg from 'opensheetmusicdisplay';
import { prepareMusicXmlForEngraving } from '../musicXmlNormalizer';
import type { MusicXmlEngraveRequest, MusicXmlEngraveResult, MusicXmlEngraver } from '../types';

interface OsmdTransposeCalculatorInstance {
  SimpleChordSymbolSpelling?: boolean;
  AvoidDoubleAccidentals?: boolean;
}

interface OsmdInstance {
  EngravingRules?: {
    ChordSymbolYOffset?: number;
    ChordSymbolTextHeight?: number;
    PageTopMargin?: number;
    PageTopMarginNarrow?: number;
    PageBottomMargin?: number;
    PageLeftMargin?: number;
    PageRightMargin?: number;
    SystemDistance?: number;
  };
  TransposeCalculator?: OsmdTransposeCalculatorInstance;
  Sheet?: {
    Transpose?: number;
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

function resolveOsmdExports(): {
  OpenSheetMusicDisplay: OsmdConstructor;
  IntervalTransposeCalculator?: TransposeCalcConstructor;
} {
  const pkg = osmdPkg as unknown as {
    OpenSheetMusicDisplay?: OsmdConstructor;
    IntervalTransposeCalculator?: TransposeCalcConstructor;
    default?: {
      OpenSheetMusicDisplay?: OsmdConstructor;
      IntervalTransposeCalculator?: TransposeCalcConstructor;
    };
  };

  const OpenSheetMusicDisplay = pkg.OpenSheetMusicDisplay ?? pkg.default?.OpenSheetMusicDisplay;
  if (!OpenSheetMusicDisplay) {
    throw new Error('Failed to resolve OpenSheetMusicDisplay constructor');
  }

  const IntervalTransposeCalculator =
    pkg.IntervalTransposeCalculator ?? pkg.default?.IntervalTransposeCalculator;

  return { OpenSheetMusicDisplay, IntervalTransposeCalculator };
}

export const osmdEngraver: MusicXmlEngraver = {
  id: 'osmd',
  label: 'OSMD (VexFlow)',
  async engrave(req: MusicXmlEngraveRequest): Promise<MusicXmlEngraveResult> {
    const start = performance.now();
    const preparedXml = prepareMusicXmlForEngraving(req.xml, {
      clef: req.clef,
      showLyrics: req.showLyrics,
    });

    const targetWidth = Math.max(460, Math.min(1200, Math.round(req.widthPx || 900)));
    const hostDiv = document.createElement('div');
    hostDiv.style.cssText = `position: fixed; left: -20000px; top: 0; width: ${targetWidth}px; background: #ffffff; visibility: hidden; pointer-events: none;`;
    document.body.appendChild(hostDiv);

    try {
      const { OpenSheetMusicDisplay, IntervalTransposeCalculator } = resolveOsmdExports();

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

      if (osmd.EngravingRules) {
        osmd.EngravingRules.ChordSymbolYOffset = 0.25;
        osmd.EngravingRules.ChordSymbolTextHeight = 1.9;
        osmd.EngravingRules.PageTopMargin = 1.0;
        osmd.EngravingRules.PageTopMarginNarrow = 1.0;
        osmd.EngravingRules.PageBottomMargin = 2.0;
        osmd.EngravingRules.PageLeftMargin = 2.0;
        osmd.EngravingRules.PageRightMargin = 2.0;
        osmd.EngravingRules.SystemDistance = 6.5;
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
