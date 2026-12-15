import { describe, expect, it } from 'vitest';
import {
  parseIrealChord,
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
});
