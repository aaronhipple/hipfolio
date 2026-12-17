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
import {
  createPdfLibHorizontalScale,
  type DrawColors,
  renderIrealChordChartPage,
} from '../services/chordPdfRenderer';
import { minimalTtfFontkit } from './minimalTtfFontkit';

const FONTS_DIR = path.resolve(process.cwd(), 'public/fonts');
const oswald400Bytes = new Uint8Array(
  fs.readFileSync(path.join(FONTS_DIR, 'oswald-latin-400.ttf')),
);
const oswald500Bytes = new Uint8Array(
  fs.readFileSync(path.join(FONTS_DIR, 'oswald-latin-500.ttf')),
);

describe('minimalTtfFontkit', () => {
  it('parses real Oswald 400 and 500 TrueType metrics and postscript names accurately', () => {
    const reg = minimalTtfFontkit.create(oswald400Bytes);
    const med = minimalTtfFontkit.create(oswald500Bytes);

    expect(reg.postscriptName).toBe('Oswald-Regular');
    expect(med.postscriptName).toBe('Oswald-Medium');

    for (const font of [reg, med]) {
      expect(font.cff).toBe(false);
      expect(font.unitsPerEm).toBe(1000);
      expect(font.ascent).toBe(1193);
      expect(font.descent).toBe(-289);
      expect(font.capHeight).toBe(810);
      expect(font.xHeight).toBe(578);
      expect(font.characterSet.length).toBeGreaterThan(100);
      expect(font.hasGlyphForCodePoint('C'.charCodeAt(0))).toBe(true);
      expect(font.hasGlyphForCodePoint('#'.charCodeAt(0))).toBe(true);
      expect(font.head.macStyle.italic).toBe(false);
      expect(font.post.isFixedPitch).toBe(false);
    }
  });

  it('handles sliced Uint8Array views with non-zero byteOffset and strips PDF delimiters from PostScript names', () => {
    const padded = new Uint8Array(oswald400Bytes.byteLength + 23);
    padded.set(oswald400Bytes, 17);
    const slicedView = padded.subarray(17, 17 + oswald400Bytes.byteLength);

    const fontFromSlice = minimalTtfFontkit.create(slicedView);
    expect(fontFromSlice.postscriptName).toBe('Oswald-Regular');
    expect(fontFromSlice.characterSet.length).toBeGreaterThan(100);
    expect(fontFromSlice.glyphForCodePoint('A'.charCodeAt(0)).advanceWidth).toBe(
      minimalTtfFontkit.create(oswald400Bytes).glyphForCodePoint('A'.charCodeAt(0)).advanceWidth,
    );

    // Mutate a copy's nameID 6 string to contain PDF delimiters and verify sanitization
    const toUtf16Be = (s: string) => Buffer.from(s, 'utf16le').swap16();
    const mutated = oswald400Bytes.slice();
    const asciiNeedle = Buffer.from('Oswald-Regular', 'ascii');
    const utf16Needle = toUtf16Be('Oswald-Regular');
    const buf = Buffer.from(mutated.buffer);
    const aIdx = buf.indexOf(asciiNeedle);
    if (aIdx >= 0) {
      Buffer.from('Oswald(Reg)/#1', 'ascii').copy(buf, aIdx);
    }
    const uIdx = buf.indexOf(utf16Needle);
    if (uIdx >= 0) {
      toUtf16Be('Oswald(Reg)/#1').copy(buf, uIdx);
    }
    const sanitizedFont = minimalTtfFontkit.create(mutated);
    expect(sanitizedFont.postscriptName).toBe('OswaldReg1');
  });

  it('rejects truncated, CFF (OTTO), and WOFF/WOFF2 buffers with clear errors', () => {
    expect(() => minimalTtfFontkit.create(new Uint8Array(4))).toThrow(/truncated sfnt header/i);

    const otto = new Uint8Array(16);
    otto.set([0x4f, 0x54, 0x54, 0x4f], 0); // 'OTTO'
    expect(() => minimalTtfFontkit.create(otto)).toThrow(/OTTO/i);

    const woff = new Uint8Array(16);
    woff.set([0x77, 0x4f, 0x46, 0x46], 0); // 'wOFF'
    expect(() => minimalTtfFontkit.create(woff)).toThrow(/WOFF/i);

    const woff2 = new Uint8Array(16);
    woff2.set([0x77, 0x4f, 0x46, 0x32], 0); // 'wOF2'
    expect(() => minimalTtfFontkit.create(woff2)).toThrow(/WOFF/i);
  });

  it('produces condensed Oswald glyph widths at least 15% narrower than HelveticaBold', async () => {
    const doc = await PDFDocument.create();
    doc.registerFontkit(minimalTtfFontkit);

    const oswaldMed = await doc.embedFont(oswald500Bytes);
    const helveticaBold = await doc.embedFont(StandardFonts.HelveticaBold);

    const sample = 'C#m7b5 F#7b9 Bm7 E7b9';
    const oswaldWidth = oswaldMed.widthOfTextAtSize(sample, 18);
    const helveticaWidth = helveticaBold.widthOfTextAtSize(sample, 18);

    expect(oswaldWidth).toBeGreaterThan(0);
    expect(oswaldWidth).toBeLessThan(helveticaWidth * 0.85);
  });

  it('embeds Oswald 400/500 into a chord chart PDF and extracts exact chord symbols via pdfjs-dist', async () => {
    const doc = await PDFDocument.create();
    doc.registerFontkit(minimalTtfFontkit);

    const fontRegular = await doc.embedFont(oswald400Bytes);
    const fontBold = await doc.embedFont(oswald500Bytes);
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
      setlistName: 'Stage Test',
      rawProgression: '*A[T44C-7   |F7   |Bb^7   |Eb^7   |Ah7   |D7b9   |G-6   |x   Z',
      originalKey: 'G-',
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

    expect(result.rowCount).toBeGreaterThan(0);
    const pdfBytes = await doc.save();

    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loadingTask = pdfjs.getDocument({
      data: pdfBytes,
      useWorkerFetch: false,
    });
    const pdfDoc = await loadingTask.promise;
    expect(pdfDoc.numPages).toBe(1);

    const pdfPage = await pdfDoc.getPage(1);
    const textContent = await pdfPage.getTextContent();
    const extracted = textContent.items.map((item) => ('str' in item ? item.str : '')).join(' ');

    expect(extracted).toContain('Autumn Leaves');
    expect(extracted).toContain('C m7');
    expect(extracted).toContain('F 7');
    expect(extracted).toContain('A ø7');
    expect(extracted).toContain('G m6');
    expect(extracted).not.toContain('m7b5');
    expect(extracted).not.toContain('maj7');

    await loadingTask.destroy();
  });
});
