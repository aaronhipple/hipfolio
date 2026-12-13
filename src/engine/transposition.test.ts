import { describe, expect, it } from 'vitest';
import { concertToWrittenPitchClass, parseMusicalKey, transposePitchClass } from './transposition';

describe('transposition & musical keys', () => {
  it('parses musical keys correctly', () => {
    const eb = parseMusicalKey('Eb');
    expect(eb).toEqual({ pitchClass: 3, display: 'Eb', quality: 'maj' });

    const cSharpMin = parseMusicalKey('C#m');
    expect(cSharpMin).toEqual({ pitchClass: 1, display: 'C#m', quality: 'min' });

    const fSharp = parseMusicalKey('F#');
    expect(fSharp).toEqual({ pitchClass: 6, display: 'F#', quality: 'maj' });

    const bbm = parseMusicalKey('Bbm');
    expect(bbm).toEqual({ pitchClass: 10, display: 'Bbm', quality: 'min' });

    const gMinor = parseMusicalKey('G minor');
    expect(gMinor).toEqual({ pitchClass: 7, display: 'Gm', quality: 'min' });

    const dbMaj = parseMusicalKey('Db maj');
    expect(dbMaj).toEqual({ pitchClass: 1, display: 'Db', quality: 'maj' });

    // Invalid inputs
    expect(parseMusicalKey('')).toBeNull();
    expect(parseMusicalKey('H#')).toBeNull();
    expect(parseMusicalKey('NotAKey')).toBeNull();
  });

  it('handles enharmonic equivalence for pitch classes', () => {
    const dbKey = parseMusicalKey('Db');
    const cSharpKey = parseMusicalKey('C#');

    expect(dbKey).not.toBeNull();
    expect(cSharpKey).not.toBeNull();
    expect(dbKey?.pitchClass).toBe(1);
    expect(cSharpKey?.pitchClass).toBe(1);
    expect(dbKey?.pitchClass).toBe(cSharpKey?.pitchClass);
  });

  it('transposes pitch classes correctly', () => {
    // 0 (C) + 2 semitones = 2 (D)
    expect(transposePitchClass(0, 2)).toBe(2);
    // 10 (Bb) + 3 semitones = 1 (Db/C#)
    expect(transposePitchClass(10, 3)).toBe(1);
    // 0 (C) - 1 semitone = 11 (B)
    expect(transposePitchClass(0, -1)).toBe(11);
  });

  it('converts concert pitch class to written pitch class for instruments', () => {
    // Concert Ab (8) for Bb instrument (+2 semitones) -> Bb (10)
    expect(concertToWrittenPitchClass(8, 'Bb')).toBe(10);

    // Concert Ab (8) for Eb instrument (+9 semitones) -> 8 + 9 = 17 % 12 = 5 (F)
    expect(concertToWrittenPitchClass(8, 'Eb')).toBe(5);

    // Concert C (0) for C instrument -> C (0)
    expect(concertToWrittenPitchClass(0, 'C')).toBe(0);

    // Concert C (0) for Bass instrument -> C (0)
    expect(concertToWrittenPitchClass(0, 'Bass')).toBe(0);
  });
});
