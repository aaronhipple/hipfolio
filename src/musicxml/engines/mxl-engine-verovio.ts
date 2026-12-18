import { VerovioToolkit } from 'verovio/esm';
import createVerovioModule from 'verovio/wasm';
import {
  computeVerovioTransposeInterval,
  prepareMusicXmlForEngraving,
} from '../musicXmlNormalizer';
import type { MusicXmlEngraveRequest, MusicXmlEngraveResult, MusicXmlEngraver } from '../types';

let toolkitPromise: Promise<VerovioToolkit> | null = null;

async function getToolkit(): Promise<VerovioToolkit> {
  if (!toolkitPromise) {
    toolkitPromise = (async () => {
      const vrvModule = await createVerovioModule();
      return new VerovioToolkit(vrvModule);
    })().catch((err) => {
      toolkitPromise = null;
      throw err;
    });
  }
  return toolkitPromise;
}

function makeSvgResponsive(svg: string): string {
  return svg.replace(/<svg\b([^>]*)>/i, (_match, attrs: string) => {
    const cleaned = attrs
      .replace(/\swidth="[^"]*"/gi, '')
      .replace(/\sheight="[^"]*"/gi, '')
      .replace(/\sstyle="[^"]*"/gi, '');
    return `<svg${cleaned} width="100%" height="auto" style="display:block;width:100%;height:auto;background:#ffffff;">`;
  });
}

export const verovioEngraver: MusicXmlEngraver = {
  id: 'verovio',
  label: 'Verovio (SMuFL WASM)',
  async engrave(req: MusicXmlEngraveRequest): Promise<MusicXmlEngraveResult> {
    const start = performance.now();
    const preparedXml = prepareMusicXmlForEngraving(req.xml, {
      clef: req.clef,
      showLyrics: req.showLyrics,
      engine: 'verovio',
    });

    const transpose = computeVerovioTransposeInterval(
      req.sourceFifths,
      req.semitoneOffset,
      req.targetWrittenKey,
    );

    const clampedWidth = Math.max(420, Math.min(1400, Math.round(req.widthPx || 800)));
    // With svgViewBox: true (at default scale 100), pageWidth in MEI units (1500..2150)
    // controls system density: ~1550 for narrow 2-up tiles/phones (large music-stand glyphs),
    // ~1750 for iPad portrait (classic 4-bar fakebook systems), ~1980 for wide 1-up landscape.
    const pageWidth = Math.round(1500 + ((clampedWidth - 420) / (1400 - 420)) * 650);
    const tk = await getToolkit();

    tk.setOptions({
      svgViewBox: true,
      font: 'Petaluma',
      pageWidth,
      pageHeight: 60000,
      adjustPageHeight: true,
      scale: 100,
      pageMarginTop: 32,
      pageMarginBottom: 55,
      pageMarginLeft: 60,
      pageMarginRight: 60,
      spacingSystem: 10,
      breaks: 'auto',
      header: 'none',
      footer: 'none',
      transpose,
    });

    const ok = tk.loadData(preparedXml);
    if (!ok) {
      throw new Error('Verovio failed to parse MusicXML');
    }

    const pageCount = tk.getPageCount();
    const svgPages: string[] = [];
    for (let pageNo = 1; pageNo <= pageCount; pageNo++) {
      const rawSvg = tk.renderToSVG(pageNo);
      svgPages.push(makeSvgResponsive(rawSvg));
    }

    return {
      engineId: 'verovio',
      svgPages,
      renderTimeMs: performance.now() - start,
    };
  },
};
