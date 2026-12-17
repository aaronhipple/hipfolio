import { describe, expect, it } from 'vitest';
import {
  formatIrealComposer,
  parseIrealChord,
  parseIrealGrid,
  parseIrealInput,
  parseIrealProgression,
  unscrambleIrealProgression,
} from './irealParser';

/**
 * Helper that obfuscates a raw progression into a valid `1r34LbKcu7...` string
 * using the exact inverse of iReal Pro's 50-character block swap + shorthand compression.
 */
function scrambleForTest(raw: string): string {
  const compressed = raw.replace(/\| x/g, 'Kcl').replace(/ \|/g, 'LZ').replace(/ {3}/g, 'XyQ');

  let s = compressed;
  let out = '';
  while (s.length > 50) {
    const block = s.slice(0, 50);
    s = s.slice(50);
    if (s.length < 2) {
      out += block;
      break;
    }
    const chars = block.split('');
    for (let i = 0; i < 5; i++) {
      const tmp = chars[i];
      chars[i] = chars[49 - i];
      chars[49 - i] = tmp;
    }
    for (let i = 10; i < 24; i++) {
      const tmp = chars[i];
      chars[i] = chars[49 - i];
      chars[49 - i] = tmp;
    }
    out += chars.join('');
  }
  out += s;
  return `1r34LbKcu7${out}`;
}

describe('irealParser', () => {
  describe('unscrambleIrealProgression', () => {
    it('round-trips a multi-block progression with 1r34LbKcu7 prefix and shorthand tokens', () => {
      const original =
        '{*AT44C-7   |F7   |Bb^7   |Eb^7   |Ah7   |D7b9   |G-7   | x }Y[*BT44Ah7   |D7b9   |G-7   |C7   |F-7   |Bb7   |Eb^7   Z';
      const obfuscated = scrambleForTest(original);
      expect(obfuscated.startsWith('1r34LbKcu7')).toBe(true);
      expect(obfuscated).not.toBe(original);

      const unscrambled = unscrambleIrealProgression(obfuscated);
      expect(unscrambled).toBe(original);
    });

    it('handles progressions shorter than or equal to 50 characters and edge remainder length < 2', () => {
      const shortProg = '{T44C^7 |D-7 G7 |C^7 Z';
      expect(unscrambleIrealProgression(`1r34LbKcu7${shortProg}`)).toBe(shortProg);

      // Exactly 51 chars (50 block + 1 remainder -> remainder < 2, no swap)
      const prog51 = `${'A'.repeat(50)}Z`;
      expect(unscrambleIrealProgression(`1r34LbKcu7${prog51}`)).toBe(prog51);
    });

    it('expands XyQ, LZ, and Kcl shorthand tokens', () => {
      expect(unscrambleIrealProgression('1r34LbKcu7C^7XyQLZD-7Kcl')).toBe('C^7    |D-7| x');
    });
  });

  describe('parseIrealInput', () => {
    it('parses a modern irealb:// single-song URL with obfuscated progression, tempo, and repeats', () => {
      const prog = '{*AT44C-7 |F7 |Bb^7 |Eb^7 |Ah7 |D7b9 |G-7 |G-7 }';
      const obf = scrambleForTest(prog);
      const url = `irealb://${encodeURIComponent(
        `Autumn Leaves=Kosma Joseph==Medium Swing=G-==${obf}=Jazz-Medium Swing=140=3`,
      )}`;

      const playlists = parseIrealInput(url);
      expect(playlists).toHaveLength(1);
      expect(playlists[0].name).toBeUndefined();
      expect(playlists[0].songs).toHaveLength(1);

      const song = playlists[0].songs[0];
      expect(song.title).toBe('Autumn Leaves');
      expect(song.composer).toBe('Kosma Joseph');
      expect(song.style).toBe('Medium Swing');
      expect(song.key).toBe('G-');
      expect(song.rawProgression).toBe(prog);
      expect(song.tempo).toBe(140);
      expect(song.repeats).toBe(3);
    });

    it('parses a multi-song playlist URL with playlist name and normalizes trailing ", The"', () => {
      const prog1 = scrambleForTest('[*AT44C^7 |D-7 G7 |C^7 Z');
      const prog2 = scrambleForTest('[*AT44F^7 |G-7 C7 |F^7 Z');
      const payload = [
        `Shadow Of Your Smile, The=Mandel Johnny==Bossa Nova=G==${prog1}`,
        `All The Things You Are=Kern Jerome==Medium Swing=Ab==${prog2}`,
        'Jazz 1460',
      ].join('===');

      const playlists = parseIrealInput(`irealb://${encodeURIComponent(payload)}`);
      expect(playlists).toHaveLength(1);
      expect(playlists[0].name).toBe('Jazz 1460');
      expect(playlists[0].songs).toHaveLength(2);
      expect(playlists[0].songs[0].title).toBe('The Shadow Of Your Smile');
      expect(playlists[0].songs[1].title).toBe('All The Things You Are');
    });

    it('extracts multiple playlists from an HTML wrapper containing href="irealb://..."', () => {
      const url1 = `irealb://${encodeURIComponent(
        `Blue Bossa=Dorham Kenny==Bossa Nova=C-==${scrambleForTest('[*AT44C-7 |F-7 |Dh7 G7b9 |C-7 Z')}===Latin Favorites`,
      )}`;
      const url2 = `irealbook://${encodeURIComponent(
        'So What=Davis Miles=Medium Swing=D-=n=[*AT44D-7 |D-7 |Eb-7 |D-7 Z',
      )}`;

      const html = `<!DOCTYPE html>
<html>
  <body>
    <a href="${url1}">Latin Favorites</a>
    <a href='${url2}'>So What</a>
  </body>
</html>`;

      const playlists = parseIrealInput(html);
      expect(playlists).toHaveLength(2);
      expect(playlists[0].name).toBe('Latin Favorites');
      expect(playlists[0].songs[0].title).toBe('Blue Bossa');
      expect(playlists[1].songs[0].title).toBe('So What');
      expect(playlists[1].songs[0].key).toBe('D-');
      expect(playlists[1].songs[0].rawProgression).toBe('[*AT44D-7 |D-7 |Eb-7 |D-7 Z');
    });

    it('extracts single and multiple songs from pasted forum BBCode [url=irealb://...]Title[/url] - Artist', () => {
      const url1 = `irealb://${encodeURIComponent(
        `Autumn Leaves=Kosma Joseph==Medium Swing=G-==${scrambleForTest('[*AT44C-7 |F7 |Bb^7 |Eb^7 Z')}==120=3`,
      )}`;
      const url2 = `irealb://${encodeURIComponent(
        `Blue Bossa=Dorham Kenny==Bossa Nova=C-==${scrambleForTest('[*AT44C-7 |F-7 |Dh7 G7b9 |C-7 Z')}==140=3`,
      )}`;

      const singleForumPaste = `[url=${url1}]Autumn Leaves[/url] - Joseph Kosma`;
      const single = parseIrealInput(singleForumPaste);
      expect(single).toHaveLength(1);
      expect(single[0].songs).toHaveLength(1);
      expect(single[0].songs[0].title).toBe('Autumn Leaves');
      expect(single[0].songs[0].composer).toBe('Kosma Joseph');
      expect(single[0].songs[0].key).toBe('G-');
      expect(single[0].songs[0].rawProgression).toBe('[*AT44C-7 |F7 |Bb^7 |Eb^7 Z');

      const multiForumPaste = [
        `[URL="${url1}"]Autumn Leaves[/URL] - Joseph Kosma`,
        `[url=${url2}]Blue Bossa[/url] - Kenny Dorham`,
      ].join('\n');
      const multi = parseIrealInput(multiForumPaste);
      expect(multi).toHaveLength(2);
      expect(multi[0].songs[0].title).toBe('Autumn Leaves');
      expect(multi[1].songs[0].title).toBe('Blue Bossa');
    });

    it('gracefully handles malformed percent encoding and empty input', () => {
      expect(parseIrealInput('')).toEqual([]);
      expect(parseIrealInput('not an ireal link')).toEqual([]);

      const malformed = 'irealb://100%25%ZZTune=Composer==Swing=C==[T44C^7 Z';
      const playlists = parseIrealInput(malformed);
      expect(playlists).toHaveLength(1);
      expect(playlists[0].songs[0].title).toBe('100%%ZZTune');
    });
  });

  describe('parseIrealChord', () => {
    it('parses standard chords, qualities, slash chords, and special tokens', () => {
      expect(parseIrealChord('F#-7b5/C')).toEqual({
        raw: 'F#-7b5/C',
        root: 'F#',
        quality: '-7b5',
        bass: 'C',
        kind: 'chord',
      });

      expect(parseIrealChord('G7alt', true)).toEqual({
        raw: 'G7alt',
        root: 'G',
        quality: '7alt',
        small: true,
        kind: 'chord',
      });

      expect(parseIrealChord('n')).toEqual({ raw: 'n', kind: 'no-chord' });
      expect(parseIrealChord('p')).toEqual({ raw: 'p', kind: 'slash' });
      expect(parseIrealChord('x')).toEqual({ raw: 'x', kind: 'repeat-one' });
      expect(parseIrealChord('r')).toEqual({ raw: 'r', kind: 'repeat-two' });
      expect(parseIrealChord('W/G')).toEqual({ raw: 'W/G', bass: 'G', kind: 'chord' });
      expect(parseIrealChord('')).toBeNull();
    });

    it('parses all common chord qualities accurately without ReDoS on pathological inputs', () => {
      const qualities = [
        'C69',
        'Cmaj7',
        'Cmaj9',
        'Cmaj13',
        'Cmin7',
        'Cmin9',
        'Cmin11',
        'Cmin13',
        'Cdim7',
        'Csus4',
        'Csus2',
        'Cadd9',
        'C-7',
        'C-9',
        'C-11',
        'C-13',
        'C^7',
        'Ch7',
        'Co7',
        'C+7',
        'C7alt',
        'C7b9#11',
      ];
      for (const q of qualities) {
        const parsed = parseIrealChord(q);
        expect(parsed).not.toBeNull();
        expect(parsed?.root).toBe('C');
        expect(parsed?.quality).toBe(q.slice(1));
      }

      const start = performance.now();
      expect(parseIrealChord('C69696969696969696969696969X')).toBeNull();
      expect(parseIrealChord(`C${'69'.repeat(40)}X`)).toBeNull();
      expect(parseIrealChord(`C${'maj7'.repeat(20)}X`)).toBeNull();
      const prog = `[*AT44(C${'69'.repeat(40)}X)|C^7 Z`;
      const measures = parseIrealProgression(prog);
      expect(measures.length).toBeGreaterThan(0);
      const elapsed = performance.now() - start;
      expect(elapsed).toBeLessThan(25);
    });
  });

  describe('parseIrealProgression', () => {
    it('parses repeats, sections, time signatures, endings, slash chords, and alternate chords', () => {
      const prog = '{*AT44C^7(Bb7) A-7 |D-7/C G7alt |N1E-7 A7 }N2D-7 G7 |C^7 Z';
      const measures = parseIrealProgression(prog);

      expect(measures).toHaveLength(5);

      expect(measures[0]).toMatchObject({
        openBarline: '{',
        closeBarline: '|',
        section: 'A',
        timeSignature: '4/4',
      });
      expect(measures[0].chords).toHaveLength(2);
      expect(measures[0].chords[0]).toMatchObject({
        root: 'C',
        quality: '^7',
        alternate: { raw: 'Bb7', root: 'Bb', quality: '7', kind: 'chord' },
      });
      expect(measures[0].chords[1]).toMatchObject({ root: 'A', quality: '-7' });

      expect(measures[1].chords).toEqual([
        { raw: 'D-7/C', root: 'D', quality: '-7', bass: 'C', kind: 'chord' },
        { raw: 'G7alt', root: 'G', quality: '7alt', kind: 'chord' },
      ]);

      expect(measures[2]).toMatchObject({
        ending: '1',
        closeBarline: '}',
      });
      expect(measures[3]).toMatchObject({
        ending: '2',
        closeBarline: '|',
      });
      expect(measures[4]).toMatchObject({
        closeBarline: 'Z',
      });
      expect(measures[4].chords[0]).toMatchObject({ root: 'C', quality: '^7' });
    });

    it('parses navigation symbols, staff text with alignment digits, small/large mode, W/G, and system breaks', () => {
      const prog =
        '[*iT34SC-7 W/Bb |sD-7,G7,lC^7 <*50Break> |Y[*BT12QfF^7 <*75D.C. al Fine> |n p |x |r <Fine> U]';
      const measures = parseIrealProgression(prog);

      expect(measures[0]).toMatchObject({
        openBarline: '[',
        section: 'i',
        timeSignature: '3/4',
        segno: true,
      });
      expect(measures[0].chords[1]).toEqual({
        raw: 'W/Bb',
        bass: 'Bb',
        kind: 'chord',
      });

      expect(measures[1].chords).toEqual([
        { raw: 'D-7', root: 'D', quality: '-7', small: true, kind: 'chord' },
        { raw: 'G7', root: 'G', quality: '7', small: true, kind: 'chord' },
        { raw: 'C^7', root: 'C', quality: '^7', kind: 'chord' },
      ]);
      expect(measures[1].texts).toEqual(['Break']);

      expect(measures[2]).toMatchObject({
        systemBreakBefore: true,
        openBarline: '[',
        section: 'B',
        timeSignature: '12/8',
        coda: true,
        fermata: true,
        texts: ['D.C. al Fine'],
      });

      expect(measures[3].chords.map((c) => c.kind)).toEqual(['no-chord', 'slash']);
      expect(measures[4].chords[0].kind).toBe('repeat-one');
      expect(measures[5]).toMatchObject({
        fine: true,
        closeBarline: ']',
        texts: ['Fine'],
      });
      expect(measures[5].chords[0].kind).toBe('repeat-two');
    });

    it('strips empty spacer measures', () => {
      const prog = '   | C^7 |   |   ';
      const measures = parseIrealProgression(prog);
      expect(measures).toHaveLength(1);
      expect(measures[0].chords[0]).toMatchObject({ root: 'C', quality: '^7' });
    });
  });

  describe('formatIrealComposer', () => {
    it('flips clean two-word Last First names into First Last', () => {
      expect(formatIrealComposer('Arlen Harold')).toBe('Harold Arlen');
      expect(formatIrealComposer('Monk Thelonious')).toBe('Thelonious Monk');
      expect(formatIrealComposer('Hancock Herbie')).toBe('Herbie Hancock');
      expect(formatIrealComposer('Corea Chick')).toBe('Chick Corea');
      expect(formatIrealComposer('Kosma Joseph')).toBe('Joseph Kosma');
    });

    it('leaves names with punctuation, digits, articles, or >2 words untouched', () => {
      expect(formatIrealComposer('The Jackson 5 (Mizell-Gordy)')).toBe(
        'The Jackson 5 (Mizell-Gordy)',
      );
      expect(formatIrealComposer('Rodgers & Hart')).toBe('Rodgers & Hart');
      expect(formatIrealComposer('Lennon/McCartney')).toBe('Lennon/McCartney');
      expect(formatIrealComposer('Jobim, Antonio Carlos')).toBe('Jobim, Antonio Carlos');
      expect(formatIrealComposer('The Beatles')).toBe('The Beatles');
      expect(formatIrealComposer('')).toBe('');
    });
  });

  describe('parseIrealGrid', () => {
    it('aligns Blues In The Night with N2 at col 8 directly under N1 and verticalGapBefore on Coda', () => {
      // 16 cells per row:
      // Row 0: {*AT44Bb7   |Eb7   |Bb7   |Bb7   |
      // Row 1: Eb7   |Eb7   |Bb7   |Bb7   |
      // Row 2: F7   |Eb7   |N1Bb7   |F7   }
      // Row 3:         |N2Bb7   |Bb7   |
      // Row 4 (Coda after Y): [QBb7   |Eb7   |Bb7   Z
      const bluesInTheNight = [
        '{*AT44Bb7   |Eb7   |Bb7   |Bb7   |',
        'Eb7   |Eb7   |Bb7   |Bb7   |',
        'F7   |Eb7   |N1Bb7   |F7   }',
        '        |N2Bb7   |Bb7   |',
        'Y[QBb7   |Eb7   |Bb7   Z',
      ].join('');

      const rows = parseIrealGrid(bluesInTheNight);
      expect(rows).toHaveLength(5);

      // Row 0 has 16 cells, openBarline '{', section 'A', timeSignature '4/4' at col 0, closeBarline '|' at col 15
      expect(rows[0].cells).toHaveLength(16);
      expect(rows[0].cells[0]).toMatchObject({
        openBarline: '{',
        section: 'A',
        timeSignature: '4/4',
        chord: { root: 'Bb', quality: '7' },
      });
      expect(rows[0].cells[15].closeBarline).toBe('|');

      // Row 2: N1 starts at column 8, repeat end '}' at col 15
      expect(rows[2].cells).toHaveLength(16);
      expect(rows[2].cells[8]).toMatchObject({
        openBarline: '|',
        ending: '1',
        chord: { root: 'Bb', quality: '7' },
      });
      expect(rows[2].cells[15].closeBarline).toBe('}');

      // Row 3: 8 leading blank cells, N2 starts at column 8 directly under N1
      expect(rows[3].cells).toHaveLength(16);
      for (let c = 0; c < 8; c++) {
        expect(rows[3].cells[c].chord).toBeUndefined();
      }
      expect(rows[3].cells[8]).toMatchObject({
        openBarline: '|',
        ending: '2',
        chord: { root: 'Bb', quality: '7' },
      });

      // Row 4: Coda row has verticalGapBefore: true
      expect(rows[4].verticalGapBefore).toBe(true);
      expect(rows[4].cells[0]).toMatchObject({
        openBarline: '[',
        coda: true,
        chord: { root: 'Bb', quality: '7' },
      });
      expect(rows[4].cells[rows[4].cells.length - 1].closeBarline).toBe('Z');
    });

    it('parses Tell Me A Bedtime Story with 8 measures in 16 cells on row 0 and 4-cell indented Coda', () => {
      // Row 0: 8 two-cell measures = 16 cells
      // Row 1: 4 leading spaces + Y + Coda starting at col 4
      const bedtimeStory =
        '[*AT44E^7 |D^7 |C^7 |B^7 |A^7 |G^7 |F#-7 |B7 ]    Y[QE^7   |D^7   |E^7   Z';

      const rows = parseIrealGrid(bedtimeStory);
      expect(rows).toHaveLength(2);

      // Row 0: 16 cells containing 8 chords at even columns 0, 2, 4, 6, 8, 10, 12, 14
      expect(rows[0].cells).toHaveLength(16);
      const row0Chords = rows[0].cells.filter((c) => c.chord !== undefined);
      expect(row0Chords).toHaveLength(8);
      expect(rows[0].cells[12].chord).toMatchObject({ root: 'F#', quality: '-7' });
      expect(rows[0].cells[15].closeBarline).toBe(']');

      // Row 1: verticalGapBefore true, indented by 4 blank cells, Coda at col 4
      expect(rows[1].verticalGapBefore).toBe(true);
      for (let c = 0; c < 4; c++) {
        expect(rows[1].cells[c].chord).toBeUndefined();
        expect(rows[1].cells[c].openBarline).toBeUndefined();
      }
      expect(rows[1].cells[4]).toMatchObject({
        openBarline: '[',
        coda: true,
        chord: { root: 'E', quality: '^7' },
      });
    });

    it('parses Round Midnight alternate chords, W/D slash bass, <Fine> below text, and fermata', () => {
      const roundMidnight =
        '[*AT44Eb-7 W/D |Co7(Ch7) F7b9 |Bb-7 <*75half x feel>  |Eb-7   <Fine>fZ';

      const rows = parseIrealGrid(roundMidnight);
      expect(rows).toHaveLength(1);
      const cells = rows[0].cells;

      // Col 0: Eb-7, Col 1: space, Col 2: W/D (slash bass /D)
      expect(cells[0].chord).toMatchObject({ root: 'Eb', quality: '-7' });
      expect(cells[2].chord).toEqual({ raw: 'W/D', bass: 'D', kind: 'chord' });

      // Co7(Ch7) attaches Ch7 as alternateChord on the Co7 cell without consuming a cell
      const co7Idx = cells.findIndex((c) => c.chord?.raw === 'Co7');
      expect(co7Idx).toBeGreaterThan(-1);
      expect(cells[co7Idx].alternateChord).toMatchObject({
        root: 'C',
        quality: 'h7',
        small: true,
      });

      // `<*75half x feel>` has position 'above' (75 >= 50)
      const aboveTextCell = cells.find((c) =>
        c.texts.some((t) => t.text === 'half x feel' && t.position === 'above'),
      );
      expect(aboveTextCell).toBeDefined();

      // `<Fine>` has position 'below', and `f` sets fermata on the last cell
      const lastCell = cells[cells.length - 1];
      expect(lastCell.texts).toContainEqual({ text: 'Fine', position: 'below' });
      expect(lastCell.fermata).toBe(true);
      expect(lastCell.closeBarline).toBe('Z');
    });

    it('spaces out multiple alternate chords on blank cells and trims trailing empty rows', () => {
      const prog = '[*AT44Eb^7  (F-7) (F#-7)(G-7)|C^7   Z                ';
      const rows = parseIrealGrid(prog);
      expect(rows).toHaveLength(1);
      const altRoots = rows[0].cells
        .filter((c) => c.alternateChord)
        .map((c) => c.alternateChord?.root);
      expect(altRoots).toEqual(['F', 'F#', 'G']);
    });
  });
});
