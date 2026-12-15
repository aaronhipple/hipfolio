import { describe, expect, it } from 'vitest';
import { parseIrealGrid, parseIrealProgression } from './irealParser';
import {
  formatIrealQuality,
  parseIrealKey,
  shouldPreferFlatsForKey,
  transposeIrealGrid,
  transposeIrealMeasures,
  transposePitchName,
} from './irealTransposer';

describe('irealTransposer', () => {
  describe('parseIrealKey', () => {
    it('parses major and minor iReal Pro key strings', () => {
      expect(parseIrealKey('C')).toEqual({ pitchClass: 0, display: 'C', quality: 'maj' });
      expect(parseIrealKey('Bb')).toEqual({ pitchClass: 10, display: 'Bb', quality: 'maj' });
      expect(parseIrealKey('E-')).toEqual({ pitchClass: 4, display: 'Em', quality: 'min' });
      expect(parseIrealKey('Bb-')).toEqual({ pitchClass: 10, display: 'Bbm', quality: 'min' });
      expect(parseIrealKey('F#-')).toEqual({ pitchClass: 6, display: 'F#m', quality: 'min' });
      expect(parseIrealKey('')).toBeUndefined();
    });
  });

  describe('formatIrealQuality', () => {
    it('formats iReal Pro chord qualities with musical typography', () => {
      expect(formatIrealQuality('^7')).toBe('Δ7');
      expect(formatIrealQuality('-7')).toBe('m7');
      expect(formatIrealQuality('-7b5')).toBe('m7♭5');
      expect(formatIrealQuality('h7')).toBe('ø7');
      expect(formatIrealQuality('o7')).toBe('°7');
      expect(formatIrealQuality('7b9#11')).toBe('7♭9♯11');
      expect(formatIrealQuality('7alt')).toBe('7alt');
      expect(formatIrealQuality('sus')).toBe('sus');
      expect(formatIrealQuality(undefined)).toBe('');
    });
  });

  describe('transposePitchName', () => {
    it('transposes notes respecting preferFlats vs sharps', () => {
      expect(transposePitchName('C', 2, false)).toBe('D');
      expect(transposePitchName('C', 1, true)).toBe('D♭');
      expect(transposePitchName('C', 1, false)).toBe('C♯');
      expect(transposePitchName('Bb', 2, true)).toBe('C');
      expect(transposePitchName('F#', 3, false)).toBe('A');
      expect(transposePitchName('Eb', 9, true)).toBe('C'); // Eb alto sax (+9)
      expect(transposePitchName('G', 9, false)).toBe('E');
      expect(transposePitchName('E', 2, false)).toBe('F♯');
      expect(transposePitchName('B♭', -2, true)).toBe('A♭');
    });

    it('preserves original sharp/flat spelling when semitones === 0', () => {
      // Giant Steps / Tell Me A Bedtime Story keep C# / F# even when preferFlats is true
      expect(transposePitchName('C#', 0, true)).toBe('C♯');
      expect(transposePitchName('F#', 0, true)).toBe('F♯');
      expect(transposePitchName('Bb', 0, false)).toBe('B♭');
      expect(transposePitchName('Eb', 0, false)).toBe('E♭');
      expect(transposePitchName('F#', 12, true)).toBe('F♯');
    });
  });

  describe('shouldPreferFlatsForKey', () => {
    it('returns true for flat keys and C/Am, false for sharp keys', () => {
      // Flat major keys + C
      expect(shouldPreferFlatsForKey(0, 'maj')).toBe(true); // C
      expect(shouldPreferFlatsForKey(5, 'maj')).toBe(true); // F
      expect(shouldPreferFlatsForKey(10, 'maj')).toBe(true); // Bb
      expect(shouldPreferFlatsForKey(3, 'maj')).toBe(true); // Eb
      expect(shouldPreferFlatsForKey(8, 'maj')).toBe(true); // Ab
      expect(shouldPreferFlatsForKey(1, 'maj')).toBe(true); // Db
      expect(shouldPreferFlatsForKey(6, 'maj')).toBe(true); // Gb

      // Sharp major keys
      expect(shouldPreferFlatsForKey(7, 'maj')).toBe(false); // G
      expect(shouldPreferFlatsForKey(2, 'maj')).toBe(false); // D
      expect(shouldPreferFlatsForKey(9, 'maj')).toBe(false); // A
      expect(shouldPreferFlatsForKey(4, 'maj')).toBe(false); // E
      expect(shouldPreferFlatsForKey(11, 'maj')).toBe(false); // B

      // Flat minor keys + Am
      expect(shouldPreferFlatsForKey(9, 'min')).toBe(true); // Am
      expect(shouldPreferFlatsForKey(2, 'min')).toBe(true); // Dm
      expect(shouldPreferFlatsForKey(7, 'min')).toBe(true); // Gm
      expect(shouldPreferFlatsForKey(0, 'min')).toBe(true); // Cm
      expect(shouldPreferFlatsForKey(5, 'min')).toBe(true); // Fm
      expect(shouldPreferFlatsForKey(10, 'min')).toBe(true); // Bbm
      expect(shouldPreferFlatsForKey(3, 'min')).toBe(true); // Ebm

      // Sharp minor keys
      expect(shouldPreferFlatsForKey(4, 'min')).toBe(false); // Em
      expect(shouldPreferFlatsForKey(11, 'min')).toBe(false); // Bm
      expect(shouldPreferFlatsForKey(6, 'min')).toBe(false); // F#m
      expect(shouldPreferFlatsForKey(1, 'min')).toBe(false); // C#m
      expect(shouldPreferFlatsForKey(8, 'min')).toBe(false); // G#m
    });
  });

  describe('transposeIrealMeasures', () => {
    it('transposes slash chords, alternate chords, and Bb/Eb horn parts without mutating input', () => {
      const measures = parseIrealProgression('[*AT44E-/D |C^7(Bb7) W/G |n x ]');
      const snapshot = JSON.stringify(measures);

      // Bb instrument (+2), sharp key (F#m)
      const bbTransposed = transposeIrealMeasures(measures, 2, false);
      expect(JSON.stringify(measures)).toBe(snapshot); // input untouched

      expect(bbTransposed[0].chords[0]).toMatchObject({
        root: 'F♯',
        quality: '-',
        bass: 'E',
      });
      expect(bbTransposed[1].chords[0]).toMatchObject({
        root: 'D',
        quality: '^7',
        alternate: { root: 'C', quality: '7' },
      });
      expect(bbTransposed[1].chords[1]).toMatchObject({
        bass: 'A',
      });
      expect(bbTransposed[2].chords.map((c) => c.kind)).toEqual(['no-chord', 'repeat-one']);

      // Eb instrument (+9), flat spelling
      const ebTransposed = transposeIrealMeasures(measures, 9, true);
      expect(ebTransposed[0].chords[0]).toMatchObject({
        root: 'D♭',
        quality: '-',
        bass: 'B',
      });
      expect(ebTransposed[1].chords[0]).toMatchObject({
        root: 'A',
        quality: '^7',
        alternate: { root: 'G', quality: '7' },
      });
    });

    it('handles concert-key shift with flat spelling', () => {
      const measures = parseIrealProgression('{*AT44D-7 |G7 |C^7 Z');
      // Shift from C major up to Eb major (+3 semitones, flat key)
      const shifted = transposeIrealMeasures(measures, 3, true);
      expect(shifted[0].chords[0].root).toBe('F');
      expect(shifted[1].chords[0].root).toBe('B♭');
      expect(shifted[2].chords[0].root).toBe('E♭');
    });
  });

  describe('transposeIrealGrid', () => {
    it('transposes both main chords and alternateChords without mutating input', () => {
      const grid = parseIrealGrid('[*AT44C#-7(F#7)   |Co7(Ch7)   |Eb-7 W/D   Z');
      const snapshot = JSON.stringify(grid);

      // Untransposed (semitones === 0) preserves C# and F# even with preferFlats = true
      const untransposed = transposeIrealGrid(grid, 0, true);
      expect(JSON.stringify(grid)).toBe(snapshot);
      expect(untransposed[0].cells[0].chord?.root).toBe('C♯');
      expect(untransposed[0].cells[0].alternateChord?.root).toBe('F♯');

      // Transposed +2 semitones (Bb horn, sharp spelling)
      const transposed = transposeIrealGrid(grid, 2, false);
      expect(JSON.stringify(grid)).toBe(snapshot);
      expect(transposed[0].cells[0].chord?.root).toBe('D♯');
      expect(transposed[0].cells[0].alternateChord?.root).toBe('G♯');

      const co7Cell = transposed[0].cells.find((c) => c.chord?.raw === 'Co7');
      expect(co7Cell?.chord?.root).toBe('D');
      expect(co7Cell?.alternateChord?.root).toBe('D');

      const slashCell = transposed[0].cells.find((c) => c.chord?.raw === 'W/D');
      expect(slashCell?.chord?.bass).toBe('E');
    });
  });
});
