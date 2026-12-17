import fs from 'node:fs';
import path from 'node:path';
import {
  concatTransformationMatrix,
  PDFDocument,
  popGraphicsState,
  pushGraphicsState,
  rgb,
} from 'pdf-lib';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import { h, render } from 'preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChordChartCanvas, formatChordChartKeyLabels } from '../components/ChordChartCanvas';
import { parseIrealGrid } from '../engine/irealParser';
import type { ChordChart, InstrumentTransposition } from '../model/types';
import {
  createPdfLibHorizontalScale,
  type DrawColors,
  renderIrealChordChartPage,
} from '../services/chordPdfRenderer';
import { minimalTtfFontkit } from '../workers/minimalTtfFontkit';
import {
  buildTortureIrealPlaylistUrl,
  CHORD_CHART_TORTURE_FIXTURES,
  type ChordChartTortureFixture,
} from './chordChartTortureFixtures';

const TRANSPOSITIONS: readonly InstrumentTransposition[] = ['C', 'Bb', 'Eb'];

const horizontalScale = createPdfLibHorizontalScale({
  pushGraphicsState,
  popGraphicsState,
  concatTransformationMatrix,
});

const PDF_COLORS: DrawColors = {
  ink: rgb(0.08, 0.1, 0.14),
  secondary: rgb(0.28, 0.34, 0.42),
  muted: rgb(0.45, 0.5, 0.58),
  rule: rgb(0.82, 0.85, 0.9),
  surface: rgb(0.96, 0.97, 0.98),
  accent: rgb(0.01, 0.52, 0.78),
};

const fontsDir = path.resolve(process.cwd(), 'public/fonts');
const oswald400Bytes = new Uint8Array(fs.readFileSync(path.join(fontsDir, 'oswald-latin-400.ttf')));
const oswald500Bytes = new Uint8Array(fs.readFileSync(path.join(fontsDir, 'oswald-latin-500.ttf')));

describe('Chord Chart Torture Suite', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    render(null, container);
    container.remove();
  });

  it('encodes all 4 torture fixtures into a valid irealb:// playlist URL', () => {
    const url = buildTortureIrealPlaylistUrl();
    expect(url.startsWith('irealb://')).toBe(true);
    const decoded = decodeURIComponent(url.slice('irealb://'.length));
    for (const fixture of CHORD_CHART_TORTURE_FIXTURES) {
      expect(decoded).toContain(fixture.title);
    }
  });

  describe.each<ChordChartTortureFixture>(CHORD_CHART_TORTURE_FIXTURES)(
    'Fixture: $id ($title)',
    (fixture) => {
      it('parses expected minimum rows and chord glyphs', () => {
        const rows = parseIrealGrid(fixture.rawProgression);
        expect(rows.length).toBeGreaterThanOrEqual(fixture.expectedMinRows);

        let chordCount = 0;
        for (const row of rows) {
          for (const cell of row.cells) {
            if (cell.chord) chordCount++;
          }
        }
        expect(chordCount).toBeGreaterThanOrEqual(fixture.expectedMinChords);
      });

      it.each<InstrumentTransposition>(TRANSPOSITIONS)(
        'renders cleanly in ChordChartCanvas for %s instrument',
        (instrument) => {
          const chart: ChordChart = {
            sourceFormat: 'ireal',
            rawProgression: fixture.rawProgression,
            style: fixture.style,
            tempo: fixture.tempo,
          };

          render(
            h(ChordChartCanvas, {
              title: fixture.title,
              composer: fixture.composer,
              chordChart: chart,
              originalKey: fixture.musicalKey,
              activeInstrument: instrument,
            }),
            container,
          );

          expect(container.querySelector('[data-testid="chord-chart-canvas"]')).toBeTruthy();
          expect(container.textContent).not.toContain('No chord measures found');

          const rows = container.querySelectorAll('[data-testid="chord-chart-row"]');
          expect(rows.length).toBeGreaterThanOrEqual(fixture.expectedMinRows);

          const chordGrids = container.querySelectorAll('[data-testid="chord-grid"]');
          expect(chordGrids.length).toBeGreaterThan(0);

          const keyBadge = container.querySelector('[data-testid="chord-chart-key-badge"]');
          const { concertDisplay, writtenDisplay, instrumentLabel } = formatChordChartKeyLabels(
            fixture.musicalKey,
            instrument,
          );
          if (instrument === 'C') {
            expect(keyBadge?.textContent).toBe(`Key: ${concertDisplay}`);
          } else {
            expect(keyBadge?.textContent).toBe(
              `Concert ${concertDisplay} · Written ${writtenDisplay} (${instrumentLabel})`,
            );
          }

          // Native half-diminished & diminished symbols must never regress to m7b5
          expect(container.textContent).not.toContain('m7b5');

          // Small ('s'-mode) chords must use horizontal scaleX without vertical font-size classes
          const smallTokens = container.querySelectorAll(
            'span[class*="chordToken"][data-small="true"]',
          );
          for (const token of smallTokens) {
            expect(token.className).not.toContain('chordSmall');
            expect(token.className).not.toContain('chordCompact');
            expect(token.className).not.toContain('chordTight');
            expect(token.className).not.toContain('chordDense');
            expect(Number(token.getAttribute('data-chord-scale-x'))).toBeLessThanOrEqual(0.76);
          }

          if (fixture.id === 'walkups-slashes-and-nc' || fixture.id === 'classic-32bar-standard') {
            for (const row of rows) {
              const cells = row.querySelectorAll('[data-testid="chord-chart-cell"]');
              expect(cells.length).toBe(16);
            }
          }
        },
      );

      it.each<InstrumentTransposition>(TRANSPOSITIONS)(
        'renders single-page PDF via Oswald TTF + minimalTtfFontkit without regressions (%s)',
        async (instrument) => {
          const doc = await PDFDocument.create();
          doc.registerFontkit(minimalTtfFontkit);
          const fontRegular = await doc.embedFont(oswald400Bytes);
          const fontBold = await doc.embedFont(oswald500Bytes);
          const page = doc.addPage([612, 792]);

          const result = renderIrealChordChartPage({
            page,
            title: fixture.title,
            composer: fixture.composer,
            style: fixture.style,
            rawProgression: fixture.rawProgression,
            originalKey: fixture.key,
            instrument,
            fontRegular,
            fontBold,
            colors: PDF_COLORS,
            horizontalScale,
          });

          expect(result.rowCount).toBeGreaterThanOrEqual(fixture.expectedMinRows);

          const bytes = await doc.save();
          const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
          const loadingTask = pdfjs.getDocument({
            data: bytes,
            useWorkerFetch: false,
          });

          try {
            const pdfDoc = await loadingTask.promise;
            expect(pdfDoc.numPages).toBe(1);

            const pdfPage = await pdfDoc.getPage(1);
            const textContent = await pdfPage.getTextContent();
            const textItems = textContent.items.filter(
              (item): item is TextItem => 'str' in item && item.str.trim().length > 0,
            );
            expect(textItems.length).toBeGreaterThan(10);

            const fullText = textItems.map((item) => item.str).join(' ');
            expect(fullText).toContain(fixture.title);
            expect(fullText).not.toContain('m7b5');

            // Verify no catastrophic horizontal overlap on the same baseline (y within 2pt)
            // for substantial text runs (width > 4pt)
            const sorted = [...textItems].sort((a, b) => {
              const dy = b.transform[5] - a.transform[5];
              if (Math.abs(dy) > 2) return dy;
              return a.transform[4] - b.transform[4];
            });

            let severeCollisions = 0;
            for (let i = 0; i < sorted.length; i++) {
              const a = sorted[i];
              if (a.width <= 4) continue;
              const ax1 = a.transform[4];
              const ax2 = ax1 + a.width;
              const ay = a.transform[5];
              for (let j = i + 1; j < sorted.length; j++) {
                const b = sorted[j];
                const by = b.transform[5];
                if (Math.abs(ay - by) > 2) break;
                if (b.width <= 4) continue;
                const bx1 = b.transform[4];
                const bx2 = bx1 + b.width;
                const overlap = Math.min(ax2, bx2) - Math.max(ax1, bx1);
                if (overlap > Math.min(a.width, b.width) * 0.65 && overlap > 6) {
                  severeCollisions++;
                }
              }
            }
            expect(severeCollisions).toBe(0);

            // Typographic & geometric parity invariants:
            // 1. 100% uniform main chord root vertical height on PDF
            const mainRootItems = textItems.filter(
              (item) =>
                /^[A-G]$/.test(item.str) &&
                item.transform[5] > 54 &&
                item.transform[5] < 676 &&
                Math.abs(item.transform[3]) >= 16.5,
            );
            expect(mainRootItems.length).toBeGreaterThanOrEqual(10);
            const mainHeights = mainRootItems.map((it) => Math.abs(it.transform[3]));
            const mainHeightSpan = Math.max(...mainHeights) - Math.min(...mainHeights);
            expect(mainHeightSpan).toBeLessThan(0.1);

            // 2. 100% uniform alternate chord root vertical height on PDF (when present)
            const expectedAltCount = parseIrealGrid(fixture.rawProgression).reduce(
              (sum, r) =>
                sum +
                r.cells.filter(
                  (c) => c.alternateChord?.kind === 'chord' && Boolean(c.alternateChord.root),
                ).length,
              0,
            );

            if (expectedAltCount > 0) {
              const mainRowYs = Array.from(
                new Set(mainRootItems.map((it) => Math.round(it.transform[5] * 100) / 100)),
              );
              const topTrackCandidateRoots = textItems.filter(
                (item) =>
                  /^[A-G]$/.test(item.str) &&
                  item.transform[5] > 54 &&
                  item.transform[5] < 676 &&
                  Math.abs(item.transform[3]) >= 9 &&
                  Math.abs(item.transform[3]) <= 15.5,
              );
              const withRowOffset = topTrackCandidateRoots
                .map((item) => {
                  const y = item.transform[5];
                  const rowY = mainRowYs.filter((ry) => y > ry + 10).sort((a, b) => b - a)[0];
                  return rowY !== undefined ? { item, dy: y - rowY } : null;
                })
                .filter((x): x is { item: TextItem; dy: number } => x !== null);
              const minDy =
                withRowOffset.length > 0 ? Math.min(...withRowOffset.map((x) => x.dy)) : 0;
              const altRootItems = withRowOffset
                .filter((x) => Math.abs(x.dy - minDy) < 0.08)
                .map((x) => x.item);

              expect(altRootItems.length).toBe(expectedAltCount);
              const altHeights = altRootItems.map((it) => Math.abs(it.transform[3]));
              const altHeightSpan = Math.max(...altHeights) - Math.min(...altHeights);
              expect(altHeightSpan).toBeLessThan(0.1);
            }

            if (fixture.id === 'bass-walks-and-alternates') {
              // 3. Horizontal-only CTM compression on 's'-mode chords (scaleX < 0.80, full vertical height)
              const compressedMainRoots = mainRootItems.filter((it) => {
                const scaleX = Math.abs(it.transform[0]) / Math.abs(it.transform[3]);
                return scaleX < 0.8;
              });
              expect(compressedMainRoots.length).toBeGreaterThanOrEqual(1);
            }
          } finally {
            await loadingTask.destroy();
          }
        },
      );
    },
  );
});
