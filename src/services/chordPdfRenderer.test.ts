import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import type { InstrumentTransposition } from '../model/types';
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

  it('embeds real Oswald 400 and Oswald 500 WOFF fonts via @pdf-lib/fontkit cleanly', async () => {
    const [oswaldRegularBytes, oswaldMediumBytes] = await Promise.all([
      readFile(resolve(process.cwd(), 'public/fonts/oswald-latin-400.ttf')),
      readFile(resolve(process.cwd(), 'public/fonts/oswald-latin-500.ttf')),
    ]);

    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const fontRegular = await doc.embedFont(oswaldRegularBytes);
    const fontBold = await doc.embedFont(oswaldMediumBytes);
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
      title: '9.20 Special',
      composer: 'Warren Earle',
      style: 'Medium Up Swing',
      bookTitle: 'Jazz 1460',
      setlistName: 'Dec 2026 Gig',
      rawProgression: AUTUMN_LEAVES_PROGRESSION,
      originalKey: 'C',
      instrument: 'Bb',
      fontRegular,
      fontBold,
      colors,
    });

    const bytes = await doc.save();
    const reloaded = await PDFDocument.load(bytes);

    expect(bytes.byteLength).toBeGreaterThan(5000);
    expect(reloaded.getPageCount()).toBe(1);
    expect(result.rowCount).toBeGreaterThan(0);
    expect(result.effectiveKey).toBe('D (Bb)');
  });
});
