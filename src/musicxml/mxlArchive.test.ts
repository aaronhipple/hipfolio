import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { verovioEngraver } from './engines/mxl-engine-verovio';
import {
  computeVerovioTransposeInterval,
  extractMusicXmlMetadata,
  prepareMusicXmlForEngraving,
} from './musicXmlNormalizer';
import { extractMusicXmlFromBytes, isMusicXmlFilename } from './mxlArchive';

const FIXTURES_DIR = resolve(process.cwd(), 'src/fixtures/musicxml');

function readFixtureBytes(filename: string): Uint8Array {
  return new Uint8Array(readFileSync(resolve(FIXTURES_DIR, filename)));
}

describe('mxlArchive', () => {
  it('recognizes MusicXML filenames', () => {
    expect(isMusicXmlFilename('tune.mxl')).toBe(true);
    expect(isMusicXmlFilename('tune.musicxml')).toBe(true);
    expect(isMusicXmlFilename('tune.xml')).toBe(false);
    expect(isMusicXmlFilename('tune.pdf')).toBe(false);
  });

  it('rejects malformed XML documents via parsererror check', () => {
    expect(() =>
      extractMusicXmlMetadata('<score-partwise><part><unclosed></score-partwise>'),
    ).toThrow(/XML parsing failed/i);
  });

  it('extracts and parses metadata from all 3 real .mxl fixtures', async () => {
    const afterXml = await extractMusicXmlFromBytes(
      readFixtureBytes('after-youve-gone-1918.mxl'),
      'after-youve-gone-1918.mxl',
    );
    const afterMeta = extractMusicXmlMetadata(afterXml);
    expect(afterMeta.title).toBe("After You've Gone");
    expect(afterMeta.composer).toBe('Turner Layton');
    expect(afterMeta.key).toEqual({ pitchClass: 10, display: 'Bb', quality: 'maj' });
    expect(afterMeta.fifths).toBe(-2);
    expect(afterMeta.hasLyrics).toBe(true);
    expect(afterMeta.measureCount).toBeGreaterThan(16);

    const wonderfulXml = await extractMusicXmlFromBytes(
      readFixtureBytes('s-wonderful-1927.mxl'),
      's-wonderful-1927.mxl',
    );
    const wonderfulMeta = extractMusicXmlMetadata(wonderfulXml);
    expect(wonderfulMeta.title).toBe("'S Wonderful!");
    expect(wonderfulMeta.composer).toBe('George Gershwin');
    expect(wonderfulMeta.key).toEqual({ pitchClass: 3, display: 'Eb', quality: 'maj' });
    expect(wonderfulMeta.fifths).toBe(-3);
    expect(wonderfulMeta.hasLyrics).toBe(true);
    expect(wonderfulMeta.measureCount).toBeGreaterThan(16);

    const honeysuckleXml = await extractMusicXmlFromBytes(
      readFixtureBytes('honeysuckle-rose-1929.mxl'),
      'honeysuckle-rose-1929.mxl',
    );
    const honeysuckleMeta = extractMusicXmlMetadata(honeysuckleXml);
    expect(honeysuckleMeta.title).toBe('Honeysuckle Rose');
    expect(honeysuckleMeta.composer).toBe('Thomas Waller');
    expect(honeysuckleMeta.key).toEqual({ pitchClass: 5, display: 'F', quality: 'maj' });
    expect(honeysuckleMeta.fifths).toBe(-1);
    expect(honeysuckleMeta.hasLyrics).toBe(false);
    expect(honeysuckleMeta.measureCount).toBeGreaterThan(16);
  });

  it('ignores MuseScore template placeholders and falls back to typed <credit> metadata', () => {
    const osmXml = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="4.0">
        <work><work-title>Untitled score</work-title></work>
        <identification>
          <creator type="composer">Composer / arranger</creator>
        </identification>
        <credit page="1">
          <credit-type>title</credit-type>
          <credit-words>O Tannenbaum</credit-words>
        </credit>
        <credit page="1">
          <credit-type>composer</credit-type>
          <credit-words>Traditional</credit-words>
        </credit>
        <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
        <part id="P1"><measure number="1"/></part>
      </score-partwise>`;
    const meta = extractMusicXmlMetadata(osmXml, 'O Tannenbaum (Traditional).mxl');
    expect(meta.title).toBe('O Tannenbaum');
    expect(meta.composer).toBe('Traditional');

    const untitled = osmXml.replace(
      /<credit page="1">\s*<credit-type>title<\/credit-type>[\s\S]*?<\/credit>/,
      '',
    );
    expect(extractMusicXmlMetadata(untitled, 'Winter Wonderland.mxl').title).toBe(
      'Winter Wonderland',
    );
  });

  it('strips duplicated directions, harmony, and lyrics inside measure-repeat regions', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="4.0">
        <part-list><score-part id="P1"><part-name print-object="no">Piano</part-name></score-part></part-list>
        <part id="P1">
          <measure number="1">
            <direction><direction-type><words>Tempo</words></direction-type></direction>
            <harmony><root><root-step>C</root-step></root><kind>major</kind></harmony>
            <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><lyric><text>Hi</text></lyric></note>
          </measure>
          <measure number="2">
            <attributes><measure-style><measure-repeat type="start">1</measure-repeat></measure-style></attributes>
            <direction><direction-type><words>Tempo</words></direction-type></direction>
            <harmony><root><root-step>C</root-step></root><kind>major</kind></harmony>
            <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><lyric><text>Hi</text></lyric></note>
          </measure>
          <measure number="3">
            <attributes><measure-style><measure-repeat type="stop"/></measure-style></attributes>
            <direction><direction-type><words>Keep Me</words></direction-type></direction>
            <harmony><root><root-step>F</root-step></root><kind>major</kind></harmony>
            <note><pitch><step>F</step><octave>4</octave></pitch><duration>4</duration></note>
          </measure>
        </part>
      </score-partwise>`;
    const prepared = prepareMusicXmlForEngraving(xml, {
      clef: 'auto',
      showLyrics: true,
      engine: 'osmd',
    });
    const doc = new DOMParser().parseFromString(prepared, 'text/xml');
    const measures = Array.from(doc.querySelectorAll('part > measure'));
    expect(measures).toHaveLength(3);

    // Source measure (m1) keeps its annotations
    expect(measures[0].querySelectorAll('direction')).toHaveLength(1);
    expect(measures[0].querySelectorAll('harmony')).toHaveLength(1);
    expect(measures[0].querySelectorAll('lyric')).toHaveLength(1);

    // Repeated measure (m2) keeps notes + measure-style, drops duplicated display annotations
    expect(measures[1].querySelectorAll('measure-repeat')).toHaveLength(1);
    expect(measures[1].querySelectorAll('direction')).toHaveLength(0);
    expect(measures[1].querySelectorAll('harmony')).toHaveLength(0);
    expect(measures[1].querySelectorAll('lyric')).toHaveLength(0);
    expect(measures[1].querySelectorAll('note')).toHaveLength(1);

    // Stop measure (m3) is normal content and keeps its annotations
    expect(measures[2].querySelectorAll('direction')).toHaveLength(1);
    expect(measures[2].querySelectorAll('harmony')).toHaveLength(1);
  });

  it('drops MuseScore rootless-slash-chord placeholder harmonies while keeping genuine N.C.', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="4.0">
        <part-list><score-part id="P1"><part-name print-object="no">Piano</part-name></score-part></part-list>
        <part id="P1">
          <measure number="1">
            <harmony><root><root-step text="">C</root-step></root><kind text="">none</kind></harmony>
            <harmony><root><root-step>C</root-step></root><kind text="N.C.">none</kind></harmony>
            <harmony><root><root-step>E</root-step></root><kind>major</kind></harmony>
            <note><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration></note>
          </measure>
        </part>
      </score-partwise>`;
    const prepared = prepareMusicXmlForEngraving(xml, {
      clef: 'auto',
      showLyrics: true,
      engine: 'osmd',
    });
    const doc = new DOMParser().parseFromString(prepared, 'text/xml');
    const harmonies = Array.from(doc.querySelectorAll('harmony'));
    expect(harmonies).toHaveLength(2);
    expect(harmonies[0].querySelector('kind')?.getAttribute('text')).toBe('N.C.');
    expect(harmonies[1].querySelector('root > root-step')?.textContent).toBe('E');
  });

  it('annotates explicit backward repeat counts (times="3") as "3x" above the barline', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="4.0">
        <part-list><score-part id="P1"><part-name print-object="no">Piano</part-name></score-part></part-list>
        <part id="P1">
          <measure number="1">
            <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration></note>
          </measure>
          <measure number="2">
            <note><pitch><step>D</step><octave>4</octave></pitch><duration>4</duration></note>
            <barline location="right"><repeat direction="backward" times="3"/></barline>
          </measure>
          <measure number="3">
            <note><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration></note>
            <barline location="right"><repeat direction="backward"/></barline>
          </measure>
        </part>
      </score-partwise>`;
    const prepared = prepareMusicXmlForEngraving(xml, {
      clef: 'auto',
      showLyrics: true,
      engine: 'osmd',
    });
    const doc = new DOMParser().parseFromString(prepared, 'text/xml');
    const measures = Array.from(doc.querySelectorAll('part > measure'));
    expect(measures[0].querySelectorAll('direction')).toHaveLength(0);
    const m2Words = Array.from(measures[1].querySelectorAll('direction words')).map((w) =>
      w.textContent?.trim(),
    );
    expect(m2Words).toContain('3x');
    // Direction inserted before the closing barline
    expect(measures[1].lastElementChild?.tagName).toBe('barline');
    // Plain default repeat without times keeps no extra text
    expect(measures[2].querySelectorAll('direction')).toHaveLength(0);
  });

  it('rejects MusicXML containing <!ENTITY declarations (XXE protection)', async () => {
    const malicious = `<?xml version="1.0"?>
      <!DOCTYPE score-partwise [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
      <score-partwise><part id="P1"><measure number="1"/></part></score-partwise>`;
    const bytes = new TextEncoder().encode(malicious);
    await expect(extractMusicXmlFromBytes(bytes, 'evil.xml')).rejects.toThrow(/<!ENTITY/i);
  });
});

describe('musicXmlNormalizer', () => {
  it('normalizes <kind>major</kind>, deduplicates <degree> in S Wonderful, strips lyrics, and sets bass clef', async () => {
    const wonderfulXml = await extractMusicXmlFromBytes(
      readFixtureBytes('s-wonderful-1927.mxl'),
      's-wonderful-1927.mxl',
    );

    const prepared = prepareMusicXmlForEngraving(wonderfulXml, {
      clef: 'bass',
      showLyrics: false,
    });

    const doc = new DOMParser().parseFromString(prepared, 'text/xml');

    // <kind>major</kind> should have text=""
    const majorKinds = Array.from(doc.querySelectorAll('harmony > kind')).filter(
      (k) => k.textContent?.trim() === 'major',
    );
    expect(majorKinds.length).toBeGreaterThan(0);
    for (const k of majorKinds) {
      expect(k.getAttribute('text')).toBe('');
    }

    // Duplicate <degree> on 7b9 (like C7b9 in 'S Wonderful) should be removed and formatted to 7♭9
    const sevenFlatNineHarmonies = Array.from(doc.querySelectorAll('harmony')).filter((h) =>
      h.querySelector('kind')?.getAttribute('text')?.includes('7♭9'),
    );
    expect(sevenFlatNineHarmonies.length).toBeGreaterThan(0);
    for (const h of sevenFlatNineHarmonies) {
      const b9Degrees = Array.from(h.querySelectorAll('degree')).filter(
        (d) =>
          d.querySelector('degree-value')?.textContent?.trim() === '9' &&
          d.querySelector('degree-alter')?.textContent?.trim() === '-1',
      );
      expect(b9Degrees.length).toBe(0);
    }

    // Half-diminished (Am7b5 in 'S Wonderful m.16) should normalize to 'ø'
    const halfDimHarmonies = Array.from(doc.querySelectorAll('harmony')).filter(
      (h) => h.querySelector('kind')?.getAttribute('text') === 'ø',
    );
    expect(halfDimHarmonies.length).toBeGreaterThan(0);

    // Lyrics stripped
    expect(doc.querySelectorAll('lyric').length).toBe(0);

    // Bass clef applied
    const clefs = Array.from(doc.querySelectorAll('clef'));
    expect(clefs.length).toBeGreaterThan(0);
    for (const clef of clefs) {
      expect(clef.querySelector('sign')?.textContent?.trim()).toBe('F');
      expect(clef.querySelector('line')?.textContent?.trim()).toBe('4');
    }
  });

  it('computes exact Verovio chromatic transpose intervals', () => {
    expect(
      computeVerovioTransposeInterval(0, 0, { pitchClass: 0, display: 'C', quality: 'maj' }),
    ).toBe('');
    expect(
      computeVerovioTransposeInterval(0, 1, { pitchClass: 1, display: 'Db', quality: 'maj' }),
    ).toBe('+m2');
    expect(
      computeVerovioTransposeInterval(0, 2, { pitchClass: 2, display: 'D', quality: 'maj' }),
    ).toBe('+M2');
    expect(
      computeVerovioTransposeInterval(-2, -3, { pitchClass: 7, display: 'G', quality: 'maj' }),
    ).toBe('-m3');
    expect(
      computeVerovioTransposeInterval(0, 12, { pitchClass: 0, display: 'C', quality: 'maj' }),
    ).toBe('+P8');
    expect(
      computeVerovioTransposeInterval(0, -12, { pitchClass: 0, display: 'C', quality: 'maj' }),
    ).toBe('-P8');
  });
});

describe('verovioEngraver', () => {
  it('engraves honeysuckle-rose-1929.mxl in original key and transposed to G (+2)', async () => {
    const xml = await extractMusicXmlFromBytes(
      readFixtureBytes('honeysuckle-rose-1929.mxl'),
      'honeysuckle-rose-1929.mxl',
    );
    const meta = extractMusicXmlMetadata(xml);

    const originalResult = await verovioEngraver.engrave({
      xml,
      semitoneOffset: 0,
      targetWrittenKey: meta.key,
      sourceFifths: meta.fifths,
      clef: 'auto',
      showLyrics: true,
      avoidDoubleAccidentals: true,
      widthPx: 900,
      heightPx: 1200,
    });

    expect(originalResult.engineId).toBe('verovio');
    expect(originalResult.svgPages.length).toBeGreaterThan(0);
    const originalSvg = originalResult.svgPages.join('\n');
    expect(originalSvg).toContain('<svg');
    expect(originalSvg).toContain('G-7');
    expect(originalSvg).toContain('C7');

    const transposedResult = await verovioEngraver.engrave({
      xml,
      semitoneOffset: 2,
      targetWrittenKey: { pitchClass: 7, display: 'G', quality: 'maj' },
      sourceFifths: meta.fifths,
      clef: 'auto',
      showLyrics: true,
      avoidDoubleAccidentals: true,
      widthPx: 900,
      heightPx: 1200,
    });

    expect(transposedResult.engineId).toBe('verovio');
    expect(transposedResult.svgPages.length).toBeGreaterThan(0);
    const transposedSvg = transposedResult.svgPages.join('\n');
    expect(transposedSvg).toContain('<svg');
    expect(transposedSvg).toContain('A-7');
    expect(transposedSvg).toContain('D7');
  }, 30000);
});
