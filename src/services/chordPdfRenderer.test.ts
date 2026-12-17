import fs from 'node:fs';
import path from 'node:path';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import type { InstrumentTransposition } from '../model/types';
import { minimalTtfFontkit } from '../workers/minimalTtfFontkit';
import { type DrawColors, renderIrealChordChartPage } from './chordPdfRenderer';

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
    });

    const bytes = await doc.save();
    const reloaded = await PDFDocument.load(bytes);

    expect(bytes.byteLength).toBeGreaterThan(20_000);
    expect(reloaded.getPageCount()).toBe(1);
    expect(result.rowCount).toBeGreaterThan(0);
    expect(result.effectiveKey).toBe('Am (Bb)');
  });
});
