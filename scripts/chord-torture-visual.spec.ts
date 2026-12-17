import fs from 'node:fs';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import {
  concatTransformationMatrix,
  PDFDocument,
  popGraphicsState,
  pushGraphicsState,
  rgb,
} from 'pdf-lib';
import { parseIrealGrid } from '../src/engine/irealParser';
import {
  buildTortureIrealPlaylistUrl,
  CHORD_CHART_TORTURE_FIXTURES,
  type ChordChartTortureFixture,
} from '../src/fixtures/chordChartTortureFixtures';
import {
  createPdfLibHorizontalScale,
  type DrawColors,
  renderIrealChordChartPage,
} from '../src/services/chordPdfRenderer';
import { minimalTtfFontkit } from '../src/workers/minimalTtfFontkit';

interface ViewportSpec {
  id: 'phone-portrait' | 'ipad-portrait' | 'ipad-landscape-2up' | 'ipad-pro-landscape-1up';
  label: string;
  width: number;
  height: number;
  readerMode: 'horizontal' | 'paged';
  minMainChordPx: number;
  minAltRootPx: number;
}

const VIEWPORTS: readonly ViewportSpec[] = [
  {
    id: 'phone-portrait',
    label: 'Phone Portrait (390×844)',
    width: 390,
    height: 844,
    readerMode: 'horizontal',
    minMainChordPx: 24,
    minAltRootPx: 11,
  },
  {
    id: 'ipad-portrait',
    label: 'iPad Portrait (768×1024)',
    width: 768,
    height: 1024,
    readerMode: 'horizontal',
    minMainChordPx: 40,
    minAltRootPx: 16,
  },
  {
    id: 'ipad-landscape-2up',
    label: 'iPad Landscape 2-Up Ribbon (1024×768)',
    width: 1024,
    height: 768,
    readerMode: 'horizontal',
    minMainChordPx: 26,
    minAltRootPx: 13,
  },
  {
    id: 'ipad-pro-landscape-1up',
    label: 'iPad Pro Landscape 1-Up Paged (1180×820)',
    width: 1180,
    height: 820,
    readerMode: 'paged',
    minMainChordPx: 52,
    minAltRootPx: 16,
  },
];

interface FixtureViewportMetrics {
  viewportId: string;
  fixtureId: string;
  title: string;
  sheetWidthPx: number;
  scrollWidthPx: number;
  clientWidthPx: number;
  horizontalOverflowPx: number;
  mainChordMinPx: number;
  mainChordMaxPx: number;
  mainRootMinHeightPx: number;
  mainRootMaxHeightPx: number;
  altRootMinPx: number | null;
  altRootCount: number;
  altRootMinHeightPx: number | null;
  altRootMaxHeightPx: number | null;
  minInterChordGapPx: number | null;
  overlapCount: number;
  overlaps: Array<{
    track: 'main' | 'alt';
    row: number;
    colA: number;
    colB: number;
    overlapPx: number;
  }>;
  webMainRootPositions: Array<{ row: number; normX: number }>;
  screenshotRelPath: string;
}

interface PdfParityMetrics {
  fixtureId: string;
  pdfMainRootCount: number;
  pdfMainRootMinPt: number;
  pdfMainRootMaxPt: number;
  pdfAltRootCount: number;
  pdfAltRootMinPt: number | null;
  pdfAltRootMaxPt: number | null;
  webMainRootCount: number;
  rootCountMatch: boolean;
  pdfHeightVariancePt: number;
  maxNormalizedXDrift: number;
  maxNormXDriftPct: number;
}

const OUT_DIR = path.resolve('test-results/chord-torture');

async function dismissOnboardingIfPresent(page: Page) {
  const onboarding = page.getByTestId('onboarding-guide');
  if (await onboarding.isVisible().catch(() => false)) {
    const closeBtn = onboarding.getByRole('button', { name: /Get Started|Close|Skip/i }).first();
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click();
    } else {
      await page.keyboard.press('Escape');
    }
    await expect(onboarding).toBeHidden();
  }
}

async function openSidebarIfMobile(page: Page) {
  const menuBtn = page.getByLabel('Open navigation menu');
  if (await menuBtn.isVisible().catch(() => false)) {
    await menuBtn.click();
  }
}

async function closeSidebarIfMobile(page: Page) {
  const closeBtn = page.getByLabel('Close navigation menu');
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click();
  }
}

async function setReaderMode(page: Page, mode: 'horizontal' | 'paged') {
  await openSidebarIfMobile(page);
  await page.getByTestId('nav-settings-btn').click();
  await expect(page.getByText('Display Theme')).toBeVisible();
  await page
    .getByTestId(mode === 'horizontal' ? 'reader-mode-horizontal' : 'reader-mode-paged')
    .click();
  await page.getByRole('button', { name: 'Back to Library' }).click();
  await closeSidebarIfMobile(page);
}

async function ensureStageHudVisible(page: Page) {
  const closeBtn = page.getByTestId('close-reader-button');
  if (!(await closeBtn.isVisible().catch(() => false))) {
    const stage = page.getByTestId('stage-reader-container');
    const box = await stage.boundingBox();
    if (box) {
      await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
    }
    await expect(closeBtn).toBeVisible();
  }
}

async function measureChordCanvas(page: Page) {
  return await page.evaluate(() => {
    const canvases = Array.from(
      document.querySelectorAll('[data-testid="chord-chart-canvas"]'),
    ) as HTMLElement[];

    // Pick the first visible canvas with non-zero bounding box
    const container =
      canvases.find((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.right > 0 && r.left < window.innerWidth;
      }) ?? canvases[0];

    if (!container) {
      throw new Error('No visible chord-chart-canvas found');
    }

    const sheet = container.firstElementChild as HTMLElement | null;
    const sheetWidthPx = sheet ? sheet.getBoundingClientRect().width : container.clientWidth;

    const mainTokens = Array.from(
      container.querySelectorAll('span[class*="chordToken"]'),
    ) as HTMLElement[];
    const normalMainFontSizes = mainTokens.map((token) =>
      Number.parseFloat(getComputedStyle(token).fontSize),
    );

    const mainRoots = Array.from(
      container.querySelectorAll('[data-testid="chord-grid"] [data-testid="chord-root-letter"]'),
    ) as HTMLElement[];
    const mainRootHeights = mainRoots
      .map((el) => el.getBoundingClientRect().height)
      .filter((h) => h > 0);

    const altRoots = Array.from(
      container.querySelectorAll(
        '[data-testid="chord-alt-grid"] [data-testid="chord-root-letter"]',
      ),
    ) as HTMLElement[];
    const altRootFontSizes = altRoots.map((el) => Number.parseFloat(getComputedStyle(el).fontSize));
    const altRootHeights = altRoots
      .map((el) => el.getBoundingClientRect().height)
      .filter((h) => h > 0);

    // Check horizontal bounding-box overlap between adjacent main .chordGrid AND alternate .chordAltGrid elements in the same row
    const rows = Array.from(container.querySelectorAll('[data-testid="chord-chart-row"]'));
    const overlaps: Array<{
      track: 'main' | 'alt';
      row: number;
      colA: number;
      colB: number;
      overlapPx: number;
    }> = [];

    let minInterChordGapPx: number | null = null;

    const checkRowTrackOverlaps = (
      rowEl: Element,
      rowIdx: number,
      track: 'main' | 'alt',
      selector: string,
    ) => {
      const cells = Array.from(rowEl.querySelectorAll('[data-testid="chord-chart-cell"]'));
      const cellBoxes: Array<{ col: number; left: number; right: number }> = [];
      cells.forEach((cellEl, colIdx) => {
        const grid = cellEl.querySelector(selector) as HTMLElement | null;
        if (!grid) return;
        const rect = grid.getBoundingClientRect();
        const rootEl = grid.querySelector(
          '[data-testid="chord-root-letter"]',
        ) as HTMLElement | null;
        const bass = grid.querySelector('[data-testid="chord-bass"]') as HTMLElement | null;
        const bassRect = bass ? bass.getBoundingClientRect() : null;
        if (rootEl && bassRect && bassRect.height > 0) {
          const rootRect = rootEl.getBoundingClientRect();
          const verticalOverlap = rootRect.bottom - bassRect.top;
          if (verticalOverlap > 3) {
            overlaps.push({
              track,
              row: rowIdx,
              colA: colIdx,
              colB: colIdx,
              overlapPx: Math.round(verticalOverlap * 100) / 100,
            });
          }
        }
        const left =
          bassRect && bassRect.width > 0 ? Math.min(rect.left, bassRect.left) : rect.left;
        const right =
          bassRect && bassRect.width > 0 ? Math.max(rect.right, bassRect.right) : rect.right;
        const height = Math.max(rect.height, bassRect?.height ?? 0);
        if (right - left > 0 && height > 0) {
          cellBoxes.push({ col: colIdx, left, right });
        }
      });

      for (let i = 0; i < cellBoxes.length - 1; i++) {
        const a = cellBoxes[i];
        const b = cellBoxes[i + 1];
        const gapPx = b.left - a.right;
        if (minInterChordGapPx === null || gapPx < minInterChordGapPx) {
          minInterChordGapPx = gapPx;
        }
        const overlapPx = a.right - b.left;
        if (overlapPx > 0) {
          overlaps.push({
            track,
            row: rowIdx,
            colA: a.col,
            colB: b.col,
            overlapPx: Math.round(overlapPx * 100) / 100,
          });
        }
      }
    };

    rows.forEach((rowEl, rowIdx) => {
      checkRowTrackOverlaps(rowEl, rowIdx, 'main', '[data-testid="chord-grid"]');
      checkRowTrackOverlaps(rowEl, rowIdx, 'alt', '[data-testid="chord-alt-grid"]');

      // Also verify out-of-flow /bass rows never collide with staffTextBelow in the same cell
      const cells = Array.from(rowEl.querySelectorAll('[data-testid="chord-chart-cell"]'));
      cells.forEach((cellEl, colIdx) => {
        const bass = cellEl.querySelector(
          '[data-testid="chord-grid"] [data-testid="chord-bass"]',
        ) as HTMLElement | null;
        const below = cellEl.querySelector('span[class*="staffTextBelow"]') as HTMLElement | null;
        if (bass && below) {
          const bRect = bass.getBoundingClientRect();
          const tRect = below.getBoundingClientRect();
          const vOverlap = bRect.bottom - tRect.top;
          const hOverlap = Math.min(bRect.right, tRect.right) - Math.max(bRect.left, tRect.left);
          if (vOverlap > 2 && hOverlap > 2) {
            overlaps.push({
              track: 'main',
              row: rowIdx,
              colA: colIdx,
              colB: colIdx,
              overlapPx: Math.round(vOverlap * 100) / 100,
            });
          }
        }
      });
    });

    const chordTracks = Array.from(
      container.querySelectorAll('div[class*="chordTrack"]'),
    ) as HTMLElement[];
    const chordTrackHeights = chordTracks
      .map((el) => el.getBoundingClientRect().height)
      .filter((h) => h > 0);

    const webMainRootPositions: Array<{ row: number; normX: number }> = [];
    rows.forEach((rowEl, rowIdx) => {
      const rowRect = rowEl.getBoundingClientRect();
      if (rowRect.width <= 0) return;
      const rowRoots = Array.from(
        rowEl.querySelectorAll('[data-testid="chord-grid"] [data-testid="chord-root-letter"]'),
      ) as HTMLElement[];
      const withX = rowRoots
        .map((el) => {
          const r = el.getBoundingClientRect();
          return { x: r.left, normX: (r.left - rowRect.left) / rowRect.width };
        })
        .sort((a, b) => a.x - b.x);
      for (const item of withX) {
        webMainRootPositions.push({ row: rowIdx, normX: Math.round(item.normX * 10000) / 10000 });
      }
    });

    return {
      sheetWidthPx: Math.round(sheetWidthPx * 10) / 10,
      scrollWidthPx: container.scrollWidth,
      clientWidthPx: container.clientWidth,
      horizontalOverflowPx: Math.max(0, container.scrollWidth - container.clientWidth),
      chordTrackMinHeightPx:
        chordTrackHeights.length > 0 ? Math.round(Math.min(...chordTrackHeights) * 100) / 100 : 0,
      chordTrackMaxHeightPx:
        chordTrackHeights.length > 0 ? Math.round(Math.max(...chordTrackHeights) * 100) / 100 : 0,
      mainChordMinPx:
        normalMainFontSizes.length > 0 ? Math.round(Math.min(...normalMainFontSizes) * 10) / 10 : 0,
      mainChordMaxPx:
        normalMainFontSizes.length > 0 ? Math.round(Math.max(...normalMainFontSizes) * 10) / 10 : 0,
      mainRootMinHeightPx:
        mainRootHeights.length > 0 ? Math.round(Math.min(...mainRootHeights) * 100) / 100 : 0,
      mainRootMaxHeightPx:
        mainRootHeights.length > 0 ? Math.round(Math.max(...mainRootHeights) * 100) / 100 : 0,
      altRootMinPx:
        altRootFontSizes.length > 0 ? Math.round(Math.min(...altRootFontSizes) * 10) / 10 : null,
      altRootCount: altRootHeights.length,
      altRootMinHeightPx:
        altRootHeights.length > 0 ? Math.round(Math.min(...altRootHeights) * 100) / 100 : null,
      altRootMaxHeightPx:
        altRootHeights.length > 0 ? Math.round(Math.max(...altRootHeights) * 100) / 100 : null,
      minInterChordGapPx:
        minInterChordGapPx !== null ? Math.round(minInterChordGapPx * 100) / 100 : null,
      overlaps,
      webMainRootPositions,
    };
  });
}

async function renderFixturePdfPng(
  page: Page,
  fixture: ChordChartTortureFixture,
  oswald400Bytes: Uint8Array,
  oswald500Bytes: Uint8Array,
  outPngPath: string,
) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(minimalTtfFontkit);
  const fontRegular = await doc.embedFont(oswald400Bytes);
  const fontBold = await doc.embedFont(oswald500Bytes);
  const pdfPage = doc.addPage([612, 792]);

  const colors: DrawColors = {
    ink: rgb(0.08, 0.1, 0.14),
    secondary: rgb(0.28, 0.34, 0.42),
    muted: rgb(0.45, 0.5, 0.58),
    rule: rgb(0.82, 0.85, 0.9),
    surface: rgb(0.96, 0.97, 0.98),
    accent: rgb(0.01, 0.52, 0.78),
  };

  renderIrealChordChartPage({
    page: pdfPage,
    title: fixture.title,
    composer: fixture.composer,
    style: fixture.style,
    rawProgression: fixture.rawProgression,
    originalKey: fixture.key,
    instrument: 'C',
    fontRegular,
    fontBold,
    colors,
    horizontalScale: createPdfLibHorizontalScale({
      pushGraphicsState,
      popGraphicsState,
      concatTransformationMatrix,
    }),
  });

  const expectedAltCount = parseIrealGrid(fixture.rawProgression).reduce(
    (sum, r) =>
      sum +
      r.cells.filter((c) => c.alternateChord?.kind === 'chord' && Boolean(c.alternateChord.root))
        .length,
    0,
  );

  const pdfBytes = await doc.save();
  const base64Pdf = Buffer.from(pdfBytes).toString('base64');

  const evaluated = await page.evaluate(
    async ({ b64, hasAlternates }) => {
      const raw = atob(b64);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) {
        bytes[i] = raw.charCodeAt(i);
      }
      // @ts-expect-error runtime browser import from Vite dev server
      const pdfjs = await import('/node_modules/pdfjs-dist/build/pdf.mjs');
      pdfjs.GlobalWorkerOptions.workerSrc = '/node_modules/pdfjs-dist/build/pdf.worker.mjs';
      const task = pdfjs.getDocument({ data: bytes });
      const pdfDoc = await task.promise;
      const p = await pdfDoc.getPage(1);
      const viewport = p.getViewport({ scale: 2 });
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('2D context unavailable');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await p.render({ canvasContext: ctx, viewport }).promise;
      const url = canvas.toDataURL('image/png');

      const textContent = await p.getTextContent();
      type RawPdfItem = { str: string; transform: number[] };
      const textItems = (textContent.items as RawPdfItem[]).filter(
        (it) =>
          typeof it.str === 'string' && Array.isArray(it.transform) && it.str.trim().length > 0,
      );

      const pdfGridLeft = 60;
      const pdfGridWidth = 518;

      const mainRootItems = textItems.filter(
        (it) =>
          /^[A-G]$/.test(it.str) &&
          it.transform[5] > 54 &&
          it.transform[5] < 676 &&
          Math.abs(it.transform[3]) >= 16.5,
      );
      const mainHeights = mainRootItems.map((it) => Math.abs(it.transform[3]));
      const pdfMainRootMinPt =
        mainHeights.length > 0 ? Math.round(Math.min(...mainHeights) * 1000) / 1000 : 0;
      const pdfMainRootMaxPt =
        mainHeights.length > 0 ? Math.round(Math.max(...mainHeights) * 1000) / 1000 : 0;

      // Group main roots into rows by descending Y (tolerance 2pt)
      const sortedByY = [...mainRootItems].sort((a, b) => b.transform[5] - a.transform[5]);
      const rowGroups: RawPdfItem[][] = [];
      for (const it of sortedByY) {
        const lastGroup = rowGroups[rowGroups.length - 1];
        if (!lastGroup || Math.abs(lastGroup[0].transform[5] - it.transform[5]) > 2) {
          rowGroups.push([it]);
        } else {
          lastGroup.push(it);
        }
      }
      const pdfMainRootPositions: Array<{ row: number; normX: number }> = [];
      const mainRowYs: number[] = [];
      rowGroups.forEach((grp, rowIdx) => {
        mainRowYs.push(grp[0].transform[5]);
        grp.sort((a, b) => a.transform[4] - b.transform[4]);
        for (const it of grp) {
          const normX = (it.transform[4] - pdfGridLeft) / pdfGridWidth;
          pdfMainRootPositions.push({ row: rowIdx, normX: Math.round(normX * 10000) / 10000 });
        }
      });

      // Alt chord roots (only extracted when parsed grid actually contains alternate chords)
      let altRootItems: RawPdfItem[] = [];
      if (hasAlternates) {
        const topTrackCandidates = textItems.filter(
          (it) =>
            /^[A-G]$/.test(it.str) &&
            it.transform[5] > 54 &&
            it.transform[5] < 676 &&
            Math.abs(it.transform[3]) >= 9 &&
            Math.abs(it.transform[3]) <= 15.5,
        );
        const withDy = topTrackCandidates
          .map((it) => {
            const y = it.transform[5];
            const rowY = mainRowYs.filter((ry) => y > ry + 10).sort((a, b) => b - a)[0];
            return rowY !== undefined ? { it, dy: y - rowY } : null;
          })
          .filter((x): x is { it: RawPdfItem; dy: number } => x !== null);
        const minDy = withDy.length > 0 ? Math.min(...withDy.map((x) => x.dy)) : 0;
        altRootItems = withDy.filter((x) => Math.abs(x.dy - minDy) < 0.08).map((x) => x.it);
      }
      const altHeights = altRootItems.map((it) => Math.abs(it.transform[3]));

      await task.destroy();
      return {
        url,
        pdfMainRootCount: mainRootItems.length,
        pdfMainRootMinPt,
        pdfMainRootMaxPt,
        pdfAltRootCount: altRootItems.length,
        pdfAltRootMinPt:
          altHeights.length > 0 ? Math.round(Math.min(...altHeights) * 1000) / 1000 : null,
        pdfAltRootMaxPt:
          altHeights.length > 0 ? Math.round(Math.max(...altHeights) * 1000) / 1000 : null,
        pdfMainRootPositions,
      };
    },
    { b64: base64Pdf, hasAlternates: expectedAltCount > 0 },
  );

  const base64Png = evaluated.url.replace(/^data:image\/png;base64,/, '');
  fs.mkdirSync(path.dirname(outPngPath), { recursive: true });
  fs.writeFileSync(outPngPath, Buffer.from(base64Png, 'base64'));
  return evaluated;
}

function buildComparisonHtml(
  metrics: FixtureViewportMetrics[],
  pdfParityList: PdfParityMetrics[],
): string {
  const rows = CHORD_CHART_TORTURE_FIXTURES.map((fixture) => {
    const cards = VIEWPORTS.map((vp) => {
      const m = metrics.find((x) => x.fixtureId === fixture.id && x.viewportId === vp.id);
      if (!m) return '';
      const statusBadge =
        m.overlapCount === 0 && m.horizontalOverflowPx <= 1
          ? '<span class="badge ok">PASS</span>'
          : '<span class="badge fail">FAIL</span>';
      return `
        <div class="card">
          <div class="card-head">
            <strong>${vp.label}</strong> ${statusBadge}
          </div>
          <div class="meta">
            Sheet: ${m.sheetWidthPx}px | Overflow: ${m.horizontalOverflowPx}px |
            Main: ${m.mainChordMinPx}–${m.mainChordMaxPx}px |
            Alt root: ${m.altRootMinPx !== null ? `${m.altRootMinPx}px` : 'n/a'} |
            Overlaps: ${m.overlapCount}
          </div>
          <a href="${m.screenshotRelPath}" target="_blank">
            <img src="${m.screenshotRelPath}" alt="${fixture.title} - ${vp.id}" />
          </a>
        </div>
      `;
    }).join('');

    const pdfRel = `pdf/${fixture.id}.png`;
    const parity = pdfParityList.find((p) => p.fixtureId === fixture.id);
    const parityBadge =
      parity?.rootCountMatch &&
      parity.pdfHeightVariancePt <= 0.1 &&
      parity.maxNormalizedXDrift <= 0.045
        ? '<span class="badge ok">PARITY PASS</span>'
        : '<span class="badge fail">PARITY FAIL</span>';
    const parityMeta = parity
      ? `Roots: ${parity.pdfMainRootCount}/${parity.webMainRootCount} (${parity.rootCountMatch ? 'match' : 'mismatch'}) | Height Δ: ${parity.pdfHeightVariancePt}pt | Max X Drift: ${parity.maxNormXDriftPct}%`
      : 'Oswald 400/500 TTF · 1-page output';
    return `
      <section class="fixture">
        <h2>${fixture.title} <span>(${fixture.id} · ${fixture.style} · Key ${fixture.key})</span></h2>
        <div class="grid">
          ${cards}
          <div class="card">
            <div class="card-head"><strong>Exported PDF (US Letter)</strong> ${parityBadge}</div>
            <div class="meta">${parityMeta}</div>
            <a href="${pdfRel}" target="_blank">
              <img src="${pdfRel}" alt="${fixture.title} - PDF" />
            </a>
          </div>
        </div>
      </section>
    `;
  }).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>HipFolio Chord Chart Torture Suite — Multi-Viewport & PDF Comparison</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 24px; background: #0d1117; color: #e6edf3; }
  h1 { margin: 0 0 8px; font-size: 1.5rem; }
  .sub { color: #8b949e; margin-bottom: 24px; }
  .fixture { margin-bottom: 40px; border-top: 1px solid #30363d; padding-top: 20px; }
  .fixture h2 { margin: 0 0 12px; font-size: 1.2rem; }
  .fixture h2 span { color: #8b949e; font-weight: 400; font-size: 0.95rem; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; }
  .card { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 12px; }
  .card-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }
  .meta { font-size: 12px; color: #8b949e; margin-bottom: 10px; }
  .badge { font-size: 11px; font-weight: 700; padding: 2px 7px; border-radius: 99px; }
  .badge.ok { background: #1f6feb33; color: #58a6ff; border: 1px solid #1f6feb; }
  .badge.fail { background: #f8514933; color: #f85149; border: 1px solid #f85149; }
  img { width: 100%; height: auto; border-radius: 4px; border: 1px solid #30363d; display: block; }
</style>
</head>
<body>
  <h1>Chord Chart Torture Suite — Multi-Viewport & PDF Comparison</h1>
  <p class="sub">Generated by <code>npm run qa:chords</code></p>
  ${rows}
</body>
</html>`;
}

test('Chord Chart Torture Suite: multi-viewport readability, zero overlap, and PDF comparison', async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== 'desktop-chromium',
    'Multi-viewport matrix runs once inside desktop-chromium',
  );
  test.setTimeout(180_000);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  await page.goto('/');
  await dismissOnboardingIfPresent(page);

  // 1. Import all 4 torture fixtures via synthetic irealb:// playlist URL
  await page.getByTestId('import-open-btn').click();
  await expect(page.getByTestId('ireal-link-input')).toBeVisible();
  await page.getByTestId('ireal-link-input').fill(buildTortureIrealPlaylistUrl());
  await page.getByTestId('ireal-import-btn').click();
  await expect(page.getByTestId('ireal-import-summary')).toBeVisible({ timeout: 15_000 });
  await page.getByLabel('Close', { exact: true }).click();

  // Filter Library to Chords if the filter bar is shown
  const chordsFilter = page.getByTestId('chart-type-chords');
  if (await chordsFilter.isVisible().catch(() => false)) {
    await chordsFilter.click();
  }

  const allMetrics: FixtureViewportMetrics[] = [];
  let activeMode: 'horizontal' | 'paged' = 'horizontal';

  // 2. Sweep all 4 viewports × 4 torture fixtures
  for (const vp of VIEWPORTS) {
    await page.setViewportSize({ width: vp.width, height: vp.height });

    if (vp.readerMode !== activeMode) {
      await setReaderMode(page, vp.readerMode);
      activeMode = vp.readerMode;
      const chordsFilterAfterSettings = page.getByTestId('chart-type-chords');
      if (await chordsFilterAfterSettings.isVisible().catch(() => false)) {
        await chordsFilterAfterSettings.click();
      }
    }

    for (const fixture of CHORD_CHART_TORTURE_FIXTURES) {
      const row = page.locator('[data-testid="song-row"]', { hasText: fixture.title }).first();
      await expect(row).toBeVisible();
      await row.click();

      await expect(page.getByTestId('chord-chart-canvas').first()).toBeVisible();
      // Let layout & fonts settle
      await page.evaluate(() => document.fonts.ready);

      const m = await measureChordCanvas(page);

      expect(
        m.horizontalOverflowPx,
        `${vp.id} / ${fixture.id}: horizontal overflow (${m.scrollWidthPx} > ${m.clientWidthPx})`,
      ).toBeLessThanOrEqual(1);

      expect(m.overlaps, `${vp.id} / ${fixture.id}: horizontal chord collisions`).toEqual([]);

      expect(
        m.chordTrackMaxHeightPx - m.chordTrackMinHeightPx,
        `${vp.id} / ${fixture.id}: barline/chordTrack height expanded on slash/bass row (${m.chordTrackMinHeightPx}px..${m.chordTrackMaxHeightPx}px)`,
      ).toBeLessThanOrEqual(1);

      expect(
        m.mainRootMaxHeightPx - m.mainRootMinHeightPx,
        `${vp.id} / ${fixture.id}: main chord root height variance (${m.mainRootMinHeightPx}px..${m.mainRootMaxHeightPx}px)`,
      ).toBeLessThanOrEqual(1.5);

      if (m.altRootCount >= 2 && m.altRootMinHeightPx !== null && m.altRootMaxHeightPx !== null) {
        expect(
          m.altRootMaxHeightPx - m.altRootMinHeightPx,
          `${vp.id} / ${fixture.id}: alt chord root height variance (${m.altRootMinHeightPx}px..${m.altRootMaxHeightPx}px)`,
        ).toBeLessThanOrEqual(1.5);
      }

      expect(
        m.mainChordMinPx,
        `${vp.id} / ${fixture.id}: main chord font-size ${m.mainChordMinPx}px < ${vp.minMainChordPx}px`,
      ).toBeGreaterThanOrEqual(vp.minMainChordPx);

      if (m.altRootMinPx !== null) {
        expect(
          m.altRootMinPx,
          `${vp.id} / ${fixture.id}: alt chord root font-size ${m.altRootMinPx}px < ${vp.minAltRootPx}px`,
        ).toBeGreaterThanOrEqual(vp.minAltRootPx);
      }

      const relPath = `${vp.id}/${fixture.id}.png`;
      const absPath = path.join(OUT_DIR, relPath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      await page.screenshot({ path: absPath });

      allMetrics.push({
        viewportId: vp.id,
        fixtureId: fixture.id,
        title: fixture.title,
        ...m,
        overlapCount: m.overlaps.length,
        screenshotRelPath: relPath,
      });

      await ensureStageHudVisible(page);
      await page.getByTestId('close-reader-button').click();
    }
  }

  // 3. Export & rasterize PDFs for all 4 fixtures
  const fontsDir = path.resolve(process.cwd(), 'public/fonts');
  const oswald400Bytes = new Uint8Array(
    fs.readFileSync(path.join(fontsDir, 'oswald-latin-400.ttf')),
  );
  const oswald500Bytes = new Uint8Array(
    fs.readFileSync(path.join(fontsDir, 'oswald-latin-500.ttf')),
  );

  const pdfParityList: PdfParityMetrics[] = [];
  for (const fixture of CHORD_CHART_TORTURE_FIXTURES) {
    const pdfEval = await renderFixturePdfPng(
      page,
      fixture,
      oswald400Bytes,
      oswald500Bytes,
      path.join(OUT_DIR, 'pdf', `${fixture.id}.png`),
    );

    const pdfHeightVariancePt =
      Math.round((pdfEval.pdfMainRootMaxPt - pdfEval.pdfMainRootMinPt) * 1000) / 1000;
    expect(
      pdfHeightVariancePt,
      `PDF ${fixture.id}: main chord root height variance (${pdfEval.pdfMainRootMinPt}pt..${pdfEval.pdfMainRootMaxPt}pt)`,
    ).toBeLessThanOrEqual(0.1);

    if (
      pdfEval.pdfAltRootCount >= 2 &&
      pdfEval.pdfAltRootMinPt !== null &&
      pdfEval.pdfAltRootMaxPt !== null
    ) {
      expect(
        pdfEval.pdfAltRootMaxPt - pdfEval.pdfAltRootMinPt,
        `PDF ${fixture.id}: alt chord root height variance (${pdfEval.pdfAltRootMinPt}pt..${pdfEval.pdfAltRootMaxPt}pt)`,
      ).toBeLessThanOrEqual(0.1);
    }

    const webRef =
      allMetrics.find(
        (m) => m.fixtureId === fixture.id && m.viewportId === 'ipad-pro-landscape-1up',
      ) ?? allMetrics.find((m) => m.fixtureId === fixture.id);
    if (!webRef) {
      throw new Error(`Missing web metrics for ${fixture.id}`);
    }

    const webMainRootCount = webRef.webMainRootPositions.length;
    const rootCountMatch = webMainRootCount === pdfEval.pdfMainRootCount;
    expect(
      pdfEval.pdfMainRootCount,
      `Web↔PDF ${fixture.id}: root count mismatch (web=${webMainRootCount}, pdf=${pdfEval.pdfMainRootCount})`,
    ).toBe(webMainRootCount);

    let maxNormalizedXDrift = 0;
    for (let i = 0; i < webMainRootCount; i++) {
      const w = webRef.webMainRootPositions[i];
      const p = pdfEval.pdfMainRootPositions[i];
      expect(p.row, `Web↔PDF ${fixture.id} chord #${i}: row index mismatch`).toBe(w.row);
      const drift = Math.abs(w.normX - p.normX);
      if (drift > maxNormalizedXDrift) {
        maxNormalizedXDrift = drift;
      }
    }
    maxNormalizedXDrift = Math.round(maxNormalizedXDrift * 10000) / 10000;
    const maxNormXDriftPct = Math.round(maxNormalizedXDrift * 10000) / 100;
    expect(
      maxNormalizedXDrift,
      `Web↔PDF ${fixture.id}: normalized X drift ${maxNormXDriftPct}% > 4.5%`,
    ).toBeLessThanOrEqual(0.045);

    pdfParityList.push({
      fixtureId: fixture.id,
      pdfMainRootCount: pdfEval.pdfMainRootCount,
      pdfMainRootMinPt: pdfEval.pdfMainRootMinPt,
      pdfMainRootMaxPt: pdfEval.pdfMainRootMaxPt,
      pdfAltRootCount: pdfEval.pdfAltRootCount,
      pdfAltRootMinPt: pdfEval.pdfAltRootMinPt,
      pdfAltRootMaxPt: pdfEval.pdfAltRootMaxPt,
      webMainRootCount,
      rootCountMatch,
      pdfHeightVariancePt,
      maxNormalizedXDrift,
      maxNormXDriftPct,
    });
  }

  // 4. Write metrics.json + index.html comparison sheet
  fs.writeFileSync(
    path.join(OUT_DIR, 'metrics.json'),
    JSON.stringify({ viewports: allMetrics, pdfParity: pdfParityList }, null, 2),
  );
  fs.writeFileSync(
    path.join(OUT_DIR, 'index.html'),
    buildComparisonHtml(allMetrics, pdfParityList),
  );
});
