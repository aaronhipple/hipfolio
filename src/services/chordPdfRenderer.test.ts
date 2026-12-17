import fs from 'node:fs';
import path from 'node:path';
import {
  concatTransformationMatrix,
  PDFDocument,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  StandardFonts,
} from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import type { InstrumentTransposition } from '../model/types';
import { minimalTtfFontkit } from '../workers/minimalTtfFontkit';
import {
  createPdfLibHorizontalScale,
  type DrawColors,
  drawMusicRun,
  drawStackedChord,
  measureMusicRunWidth,
  measureStackedChordWidth,
  normalizeMusicalAnnotationText,
  renderIrealChordChartPage,
} from './chordPdfRenderer';

const horizontalScale = createPdfLibHorizontalScale({
  pushGraphicsState,
  popGraphicsState,
  concatTransformationMatrix,
});

const AUTUMN_LEAVES_PROGRESSION =
  '*A{T44C-7   |F7   |Bb^7   |Eb^7   |Ah7   |D7b9 (Ab7) |G-6   |x  N1|G-7/F   }N2|G-6   Y' +
  '*B[T44Ah7   |D7alt   |G-6   |r   |C-7   |F7   |Bb^7   |Eb^7   Y' +
  '*C[SAh7   |D7b9   |sG-7,Gb7,lF-7,E7|Eb^7   |Ah7   |D7#9 <*50Rit.>|G-6 Qf |n  <Fine>Z';

const BLUE_BOSSA_PROGRESSION =
  '*A[T44C-7   |x   |F-7   |x   |Dh7   |G7alt   |C-7   |x   Y' +
  '*B[Eb-7   |Ab7   |Db^7   |x   |Dh7   |G7b9   |C-7   |Dh7 G7alt Z';

async function renderToPdfBytes(
  overrides: Partial<Parameters<typeof renderIrealChordChartPage>[0]> = {},
) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const fontRegular = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const colors: DrawColors = {
    ink: rgb(0.08, 0.1, 0.14),
    secondary: rgb(0.28, 0.34, 0.42),
    muted: rgb(0.45, 0.5, 0.58),
    rule: rgb(0.82, 0.85, 0.9),
    surface: rgb(0.96, 0.97, 0.98),
    accent: rgb(0.01, 0.52, 0.78),
  };

  const result = renderIrealChordChartPage({
    page,
    title: 'Autumn Leaves — B♭ / F♯',
    composer: 'Kosma Joseph',
    style: 'Medium Swing',
    bookTitle: 'Jazz 1460',
    setlistName: 'Dec 2026 Gig',
    rawProgression: AUTUMN_LEAVES_PROGRESSION,
    originalKey: 'G-',
    instrument: 'C',
    fontRegular,
    fontBold,
    colors,
    horizontalScale,
    ...overrides,
  });

  const bytes = await doc.save();
  const reloaded = await PDFDocument.load(bytes);
  return { bytes, reloaded, result };
}

describe('chordPdfRenderer', () => {
  it.each<[InstrumentTransposition, string]>([
    ['C', 'Gm'],
    ['Bb', 'Am (Bb)'],
    ['Eb', 'Em (Eb)'],
    ['Bass', 'Gm'],
  ])(
    'renders multi-section iReal Pro chart cleanly for %s instrument without WinAnsi errors',
    async (instrument, expectedKey) => {
      const { bytes, reloaded, result } = await renderToPdfBytes({ instrument });

      expect(bytes.byteLength).toBeGreaterThan(500);
      expect(reloaded.getPageCount()).toBe(1);
      expect(result.rowCount).toBeGreaterThan(0);
      expect(result.effectiveKey).toBe(expectedKey);
    },
  );

  it('applies custom targetKey together with horn transposition and natural enharmonic spelling', async () => {
    // Blue Bossa in Cm -> targetKey Eb (minor or major) -> Bb horn (+2) = Fm (Bb) / F (Bb)
    const concertResult = await renderToPdfBytes({
      title: 'Blue Bossa',
      composer: 'Dorham Kenny',
      style: 'Bossa Nova',
      rawProgression: BLUE_BOSSA_PROGRESSION,
      originalKey: 'C-',
      targetKey: 'Ebm',
      instrument: 'C',
    });
    expect(concertResult.reloaded.getPageCount()).toBe(1);
    expect(concertResult.result.effectiveKey).toBe('Ebm');

    const bbResult = await renderToPdfBytes({
      title: 'Blue Bossa',
      composer: 'Dorham Kenny',
      style: 'Bossa Nova',
      rawProgression: BLUE_BOSSA_PROGRESSION,
      originalKey: 'C-',
      targetKey: 'Ebm',
      instrument: 'Bb',
    });
    expect(bbResult.reloaded.getPageCount()).toBe(1);
    expect(bbResult.result.effectiveKey).toBe('Fm (Bb)');

    const ebResult = await renderToPdfBytes({
      title: 'Blue Bossa',
      composer: 'Dorham Kenny',
      style: 'Bossa Nova',
      rawProgression: BLUE_BOSSA_PROGRESSION,
      originalKey: 'C-',
      targetKey: 'F',
      instrument: 'Eb',
    });
    expect(ebResult.reloaded.getPageCount()).toBe(1);
    expect(ebResult.result.effectiveKey).toBe('D (Eb)');
  });

  it('fits a long 16-row chart with vertical gaps onto a single US Letter page cleanly', async () => {
    const fourBarRow = '|C^7   |A-7   |D-7   |G7   ';
    const longProgression = [
      `*A[T44${fourBarRow}`,
      fourBarRow,
      fourBarRow,
      `${fourBarRow}]Y`,
      `*B[${fourBarRow}`,
      fourBarRow,
      fourBarRow,
      `${fourBarRow}]Y`,
      `*C[${fourBarRow}`,
      fourBarRow,
      fourBarRow,
      `${fourBarRow}]Y`,
      `*D[${fourBarRow}`,
      fourBarRow,
      fourBarRow,
      `${fourBarRow}Z`,
    ].join('');

    const { bytes, reloaded, result } = await renderToPdfBytes({
      title: 'Long 64-Bar Standard',
      rawProgression: longProgression,
      originalKey: 'C',
      instrument: 'Bb',
    });

    expect(bytes.byteLength).toBeGreaterThan(500);
    expect(reloaded.getPageCount()).toBe(1);
    expect(result.rowCount).toBe(16);
  });

  it('handles empty progressions gracefully', async () => {
    const { reloaded, result } = await renderToPdfBytes({
      title: 'Empty Progression',
      rawProgression: '',
      originalKey: undefined,
      instrument: 'C',
    });

    expect(reloaded.getPageCount()).toBe(1);
    expect(result.rowCount).toBe(0);
    expect(result.effectiveKey).toBeUndefined();
  });

  it('sanitizes special musical glyphs and punctuation cleanly with StandardFonts.Helvetica and HelveticaBold', async () => {
    const doc = await PDFDocument.create();
    const fontRegular = await doc.embedFont(StandardFonts.Helvetica);
    const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
    const page = doc.addPage([612, 792]);
    const colors: DrawColors = {
      ink: rgb(0.08, 0.1, 0.14),
      secondary: rgb(0.28, 0.34, 0.42),
      muted: rgb(0.45, 0.5, 0.58),
      rule: rgb(0.82, 0.85, 0.9),
      surface: rgb(0.96, 0.97, 0.98),
      accent: rgb(0.01, 0.52, 0.78),
    };

    const result = renderIrealChordChartPage({
      page,
      title: '9.20 Special — “B♭Δ7 / F♯ø7” ‘Live’',
      composer: 'Warren Earle — “Classic”',
      style: 'Medium Up Swing — ♩=180',
      bookTitle: 'Jazz 1460 — B♭ Edition',
      setlistName: 'Dec 2026 Gig — ‘Set 1’',
      rawProgression: '*A[T44C^7   |F#h7 <*50“Slow” — B♭Δ7 / F♯ø>|Bb-7   |Eb7   Z',
      originalKey: 'C',
      instrument: 'Bb',
      fontRegular,
      fontBold,
      colors,
      horizontalScale,
    });

    const bytes = await doc.save();
    const reloaded = await PDFDocument.load(bytes);

    expect(bytes.byteLength).toBeGreaterThan(500);
    expect(reloaded.getPageCount()).toBe(1);
    expect(result.rowCount).toBeGreaterThan(0);
    expect(result.effectiveKey).toBe('D (Bb)');
  });

  it('embeds real condensed Oswald 400/500 TTF fonts via minimalTtfFontkit cleanly', async () => {
    const fontsDir = path.resolve(process.cwd(), 'public/fonts');
    const regBytes = new Uint8Array(fs.readFileSync(path.join(fontsDir, 'oswald-latin-400.ttf')));
    const medBytes = new Uint8Array(fs.readFileSync(path.join(fontsDir, 'oswald-latin-500.ttf')));

    const doc = await PDFDocument.create();
    doc.registerFontkit(minimalTtfFontkit);
    const fontRegular = await doc.embedFont(regBytes);
    const fontBold = await doc.embedFont(medBytes);
    const page = doc.addPage([612, 792]);
    const colors: DrawColors = {
      ink: rgb(0.08, 0.1, 0.14),
      secondary: rgb(0.28, 0.34, 0.42),
      muted: rgb(0.45, 0.5, 0.58),
      rule: rgb(0.82, 0.85, 0.9),
      surface: rgb(0.96, 0.97, 0.98),
      accent: rgb(0.01, 0.52, 0.78),
    };

    const result = renderIrealChordChartPage({
      page,
      title: 'Autumn Leaves',
      composer: 'Kosma Joseph',
      style: 'Medium Swing',
      bookTitle: 'Jazz 1460',
      setlistName: 'Dec 2026 Gig',
      rawProgression: AUTUMN_LEAVES_PROGRESSION,
      originalKey: 'G-',
      instrument: 'Bb',
      fontRegular,
      fontBold,
      colors,
      horizontalScale,
    });

    const bytes = await doc.save();
    const reloaded = await PDFDocument.load(bytes);

    expect(bytes.byteLength).toBeGreaterThan(20_000);
    expect(reloaded.getPageCount()).toBe(1);
    expect(result.rowCount).toBeGreaterThan(0);
    expect(result.effectiveKey).toBe('Am (Bb)');
  });

  it('preserves ø and ° as real WinAnsi glyphs in PDF text stream via pdfjs-dist', async () => {
    const { bytes } = await renderToPdfBytes({
      title: 'Half-Dim and Dim Test',
      rawProgression: '*A[T44Ch7   |Co7   |F#h7   |Bo7   Z',
      originalKey: 'C',
      instrument: 'C',
    });

    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loadingTask = pdfjs.getDocument({
      data: bytes,
      useWorkerFetch: false,
    });
    const pdfDoc = await loadingTask.promise;
    const pdfPage = await pdfDoc.getPage(1);
    const textContent = await pdfPage.getTextContent();
    const extracted = textContent.items.map((item) => ('str' in item ? item.str : '')).join(' ');

    expect(extracted).toContain('ø7');
    expect(extracted).toContain('°7');
    expect(extracted).not.toContain('m7b5');

    await loadingTask.destroy();
  });

  it('normalizes musical annotations and matches measureMusicRunWidth with drawMusicRun', async () => {
    expect(normalizeMusicalAnnotationText('∆7 #9 (#9/b13) ø7 °7 ♮')).toBe('Δ7 ♯9 (♯9/♭13) ø7 °7 ♮');

    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const fontRegular = await doc.embedFont(StandardFonts.Helvetica);
    const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
    const colors: DrawColors = {
      ink: rgb(0.08, 0.1, 0.14),
      secondary: rgb(0.28, 0.34, 0.42),
      muted: rgb(0.45, 0.5, 0.58),
      rule: rgb(0.82, 0.85, 0.9),
      surface: rgb(0.96, 0.97, 0.98),
      accent: rgb(0.01, 0.52, 0.78),
    };

    const sample = 'E♭Δ7♯11 (♯9) Cø7 C°7 B♮';
    const measured = measureMusicRunWidth(sample, fontRegular, 14);
    const drawn = drawMusicRun(page, sample, 40, 400, fontRegular, 14, rgb(0, 0, 0));

    expect(measured).toBeGreaterThan(50);
    expect(Math.abs(measured - drawn)).toBeLessThan(0.01);

    for (const chord of [
      { kind: 'chord' as const, raw: 'Eb^7#11', root: 'E♭', quality: '^7#11' },
      { kind: 'chord' as const, raw: 'Eb-7/Db', root: 'E♭', quality: '-7', bass: 'D♭' },
      { kind: 'chord' as const, raw: 'W/Db', root: '', bass: 'D♭' },
      { kind: 'no-chord' as const, raw: 'n' },
    ]) {
      const mw = measureStackedChordWidth(chord, 20, fontRegular, fontBold);
      const dw = drawStackedChord(page, chord, 40, 320, 20, fontRegular, fontBold, colors);
      expect(Math.abs(mw - dw)).toBeLessThan(0.01);
    }

    const bytes = await doc.save();
    expect(bytes.byteLength).toBeGreaterThan(500);
  });

  it('renders Chega de Saudade style progression with stacked slash chords, bass-only, alternates, endings, and #9 annotations', async () => {
    const chegaProgression =
      '*A{T44D-7   |D-7/C   |Bb^7   |Bbo7   |A-7   |D7b9   |G-7   |A7#9   ' +
      '|D-7   |D-7/C   |E7/B   |Bb7   |A7   |A7/G   N1|F#h7 (Ch7) |B7b9   }N2' +
      '|E7   |A7   |D-6   |A7#9   Y' +
      '*B[T44Eb-  /D |Eb-7/Db   |C°7   |F7b9   |Bb-7   |Eb7   |Ab^7   |Db7   ' +
      '|Eb^7#11 <#9>  |G-7 (Bb-7) |C7 (Eb7) |F-7   |Bb7   |Eb^7 Qf |n  <D.S. al 2nd ending>Z';

    // Test with StandardFonts.Helvetica fallback
    const stdRes = await renderToPdfBytes({
      title: 'Chega De Saudade',
      composer: 'Jobim Antonio Carlos',
      style: 'Bossa Nova',
      rawProgression: chegaProgression,
      originalKey: 'D-',
      instrument: 'C',
    });
    expect(stdRes.reloaded.getPageCount()).toBe(1);
    expect(stdRes.result.rowCount).toBeGreaterThan(0);

    // Test with Oswald 400/500 TTFs
    const fontsDir = path.resolve(process.cwd(), 'public/fonts');
    const regBytes = new Uint8Array(fs.readFileSync(path.join(fontsDir, 'oswald-latin-400.ttf')));
    const medBytes = new Uint8Array(fs.readFileSync(path.join(fontsDir, 'oswald-latin-500.ttf')));
    const doc = await PDFDocument.create();
    doc.registerFontkit(minimalTtfFontkit);
    const fontRegular = await doc.embedFont(regBytes);
    const fontBold = await doc.embedFont(medBytes);
    const page = doc.addPage([612, 792]);
    const oswaldRes = renderIrealChordChartPage({
      page,
      title: 'Chega De Saudade',
      composer: 'Jobim Antonio Carlos',
      style: 'Bossa Nova',
      rawProgression: chegaProgression,
      originalKey: 'D-',
      instrument: 'Bb',
      fontRegular,
      fontBold,
      colors: {
        ink: rgb(0.08, 0.1, 0.14),
        secondary: rgb(0.28, 0.34, 0.42),
        muted: rgb(0.45, 0.5, 0.58),
        rule: rgb(0.82, 0.85, 0.9),
        surface: rgb(0.96, 0.97, 0.98),
        accent: rgb(0.01, 0.52, 0.78),
      },
      horizontalScale,
    });
    const oswaldBytes = await doc.save();
    expect(oswaldBytes.byteLength).toBeGreaterThan(20_000);
    expect(oswaldRes.rowCount).toBeGreaterThan(0);
    expect(oswaldRes.effectiveKey).toBe('Em (Bb)');

    // Verify alternate chords do not get wrapped in parentheses and ø / ° / #9 are preserved
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loadingTask = pdfjs.getDocument({
      data: stdRes.bytes,
      useWorkerFetch: false,
    });
    const pdfDoc = await loadingTask.promise;
    const pdfPage = await pdfDoc.getPage(1);
    const textContent = await pdfPage.getTextContent();
    const extracted = textContent.items.map((item) => ('str' in item ? item.str : '')).join(' ');

    expect(extracted).toContain('ø7');
    expect(extracted).toContain('°7');
    expect(extracted).toContain('/D');
    expect(extracted).not.toContain('(Cø7)');

    await loadingTask.destroy();
  });

  it('fits dense 14-row multi-section charts with multiple alternates in one bar without clipping', async () => {
    const dense14Rows = Array.from({ length: 14 }, (_, idx) => {
      const prefix = idx % 4 === 0 ? `*${String.fromCharCode(65 + idx / 4)}[` : '|';
      const ending = idx === 3 ? 'N1' : idx === 7 ? 'N2' : '';
      const below = idx === 13 ? '<Fine>' : '';
      return `${prefix}${ending}G-7(Bb-7)  (Eb7) |C7   |F^7   |D7b9 ${below}  `;
    }).join('');

    const { bytes, result } = await renderToPdfBytes({
      title: 'Dense 14-Row Test',
      rawProgression: `${dense14Rows}Z`,
      originalKey: 'F',
      instrument: 'C',
    });

    expect(result.rowCount).toBe(14);
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loadingTask = pdfjs.getDocument({ data: bytes, useWorkerFetch: false });
    const pdfDoc = await loadingTask.promise;
    const pdfPage = await pdfDoc.getPage(1);
    const textContent = await pdfPage.getTextContent();
    const extracted = textContent.items.map((item) => ('str' in item ? item.str : '')).join(' ');
    expect(extracted).toContain('Fine');
    await loadingTask.destroy();
  });

  it('aligns descending bass-walk measures onto two shared horizontal Y-tracks (Ebm -> /D -> Ebm7/Db)', async () => {
    const { bytes } = await renderToPdfBytes({
      title: 'Bass Walk Alignment',
      rawProgression: '*A{T44sEb-,W/D,lEb-7/Db |Co7   |Eb-6   |B-7 E7 Z',
      originalKey: 'Eb-',
      instrument: 'C',
    });

    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loadingTask = pdfjs.getDocument({ data: bytes, useWorkerFetch: false });
    const pdfDoc = await loadingTask.promise;
    const pdfPage = await pdfDoc.getPage(1);
    const textContent = await pdfPage.getTextContent();

    type PdfTextItem = Extract<(typeof textContent.items)[number], { str: string }>;
    const items = textContent.items
      .filter((it): it is PdfTextItem => 'str' in it && 'transform' in it)
      .map((it) => ({ str: it.str, x: it.transform[4], y: it.transform[5] }));

    // Both '/D' (beat 2) and '/D' of '/D♭' (beat 3) must share the exact lower bass baseline Y
    const bassItems = items.filter((it) => it.str === '/D').sort((a, b) => a.x - b.x);
    expect(bassItems.length).toBe(2);
    expect(Math.abs(bassItems[0].y - bassItems[1].y)).toBeLessThan(0.05);

    // Both 'E' of 'E♭m' (beat 1) and 'E' of 'E♭m7/D♭' (beat 3) in measure 1 must share the upper chord baseline Y
    const measure1Es = items
      .filter((it) => it.str === 'E' && it.x < bassItems[1].x + 15)
      .sort((a, b) => a.x - b.x);
    expect(measure1Es.length).toBe(2);
    expect(Math.abs(measure1Es[0].y - measure1Es[1].y)).toBeLessThan(0.05);
    // And the upper chord track sits clearly above the lower bass track
    expect(measure1Es[0].y).toBeGreaterThan(bassItems[0].y + 8);
    // And beat 1, beat 2, beat 3 are evenly spaced horizontally (no repeat-barline crush)
    const gap12 = bassItems[0].x - measure1Es[0].x;
    const gap23 = bassItems[1].x - bassItems[0].x;
    expect(Math.abs(gap12 - gap23)).toBeLessThan(4);

    await loadingTask.destroy();
  });
});
