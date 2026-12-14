import { describe, expect, it } from 'vitest';
import {
  detectTranspositionFromPath,
  detectTranspositionFromPdfText,
} from './transpositionDetector';

describe('transpositionDetector', () => {
  describe('detectTranspositionFromPath', () => {
    it('detects transposition from parent folder segments', () => {
      expect(detectTranspositionFromPath('C/Song.pdf')).toEqual({
        transposition: 'C',
        cleanTitle: 'Song',
        source: 'folder',
      });

      expect(detectTranspositionFromPath('Bb/Song.pdf')).toEqual({
        transposition: 'Bb',
        cleanTitle: 'Song',
        source: 'folder',
      });

      expect(detectTranspositionFromPath('Alto Sax/Song.pdf')).toEqual({
        transposition: 'Eb',
        cleanTitle: 'Song',
        source: 'folder',
      });

      expect(detectTranspositionFromPath('Bass Clef/Song.pdf')).toEqual({
        transposition: 'Bass',
        cleanTitle: 'Song',
        source: 'folder',
      });
    });

    it('recognizes various parent folder synonyms and instruments', () => {
      // C synonyms
      expect(detectTranspositionFromPath('concert/Tune.pdf').transposition).toBe('C');
      expect(detectTranspositionFromPath('c instruments/Tune.pdf').transposition).toBe('C');
      expect(detectTranspositionFromPath('treble/Tune.pdf').transposition).toBe('C');
      expect(detectTranspositionFromPath('piano/Tune.pdf').transposition).toBe('C');
      expect(detectTranspositionFromPath('flute/Tune.pdf').transposition).toBe('C');
      expect(detectTranspositionFromPath('guitar/Tune.pdf').transposition).toBe('C');

      // Bb synonyms
      expect(detectTranspositionFromPath('b-flat/Tune.pdf').transposition).toBe('Bb');
      expect(detectTranspositionFromPath('b♭/Tune.pdf').transposition).toBe('Bb');
      expect(detectTranspositionFromPath('trumpet/Tune.pdf').transposition).toBe('Bb');
      expect(detectTranspositionFromPath('tenor sax/Tune.pdf').transposition).toBe('Bb');
      expect(detectTranspositionFromPath('clarinet/Tune.pdf').transposition).toBe('Bb');
      expect(detectTranspositionFromPath('soprano sax/Tune.pdf').transposition).toBe('Bb');

      // Eb synonyms
      expect(detectTranspositionFromPath('e-flat/Tune.pdf').transposition).toBe('Eb');
      expect(detectTranspositionFromPath('e♭/Tune.pdf').transposition).toBe('Eb');
      expect(detectTranspositionFromPath('alto/Tune.pdf').transposition).toBe('Eb');
      expect(detectTranspositionFromPath('bari sax/Tune.pdf').transposition).toBe('Eb');
      expect(detectTranspositionFromPath('baritone sax/Tune.pdf').transposition).toBe('Eb');

      // Bass synonyms
      expect(detectTranspositionFromPath('trombone/Tune.pdf').transposition).toBe('Bass');
      expect(detectTranspositionFromPath('cello/Tune.pdf').transposition).toBe('Bass');
      expect(detectTranspositionFromPath('euphonium/Tune.pdf').transposition).toBe('Bass');
      expect(detectTranspositionFromPath('tuba/Tune.pdf').transposition).toBe('Bass');
      expect(detectTranspositionFromPath('bc/Tune.pdf').transposition).toBe('Bass');
    });

    it('detects transposition from filename suffixes and prefixes', () => {
      expect(detectTranspositionFromPath('Song - Bb.pdf')).toEqual({
        transposition: 'Bb',
        cleanTitle: 'Song',
        source: 'filename',
      });

      expect(detectTranspositionFromPath('Song (Eb).pdf')).toEqual({
        transposition: 'Eb',
        cleanTitle: 'Song',
        source: 'filename',
      });

      expect(detectTranspositionFromPath('Bb - Song.pdf')).toEqual({
        transposition: 'Bb',
        cleanTitle: 'Song',
        source: 'filename',
      });

      expect(detectTranspositionFromPath('Song_Bass.pdf')).toEqual({
        transposition: 'Bass',
        cleanTitle: 'Song',
        source: 'filename',
      });

      expect(detectTranspositionFromPath('Title [Bass].pdf')).toEqual({
        transposition: 'Bass',
        cleanTitle: 'Title',
        source: 'filename',
      });

      expect(detectTranspositionFromPath('Title_Concert.pdf')).toEqual({
        transposition: 'C',
        cleanTitle: 'Title',
        source: 'filename',
      });

      expect(detectTranspositionFromPath('Eb_Title.pdf')).toEqual({
        transposition: 'Eb',
        cleanTitle: 'Title',
        source: 'filename',
      });

      expect(detectTranspositionFromPath('Title - C.pdf')).toEqual({
        transposition: 'C',
        cleanTitle: 'Title',
        source: 'filename',
      });

      expect(detectTranspositionFromPath('Title (Bb).pdf')).toEqual({
        transposition: 'Bb',
        cleanTitle: 'Title',
        source: 'filename',
      });

      expect(detectTranspositionFromPath('Title (Bass Clef).pdf')).toEqual({
        transposition: 'Bass',
        cleanTitle: 'Title',
        source: 'filename',
      });

      expect(detectTranspositionFromPath('Song - B-flat.pdf')).toEqual({
        transposition: 'Bb',
        cleanTitle: 'Song',
        source: 'filename',
      });
    });

    it('detects transposition on hyphenated fakebook filenames and preserves base stem', () => {
      const cases: Array<[string, 'C' | 'Bb' | 'Eb' | 'Bass', string]> = [
        ['realbook-5th-c.pdf', 'C', 'realbook-5th'],
        ['realbook-5th-bb.pdf', 'Bb', 'realbook-5th'],
        ['realbook-5th-eb.pdf', 'Eb', 'realbook-5th'],
        ['realbook-5th-bass.pdf', 'Bass', 'realbook-5th'],
        ['realbook-5th-ii-c.pdf', 'C', 'realbook-5th-ii'],
        ['realbook-5th-ii-bb.pdf', 'Bb', 'realbook-5th-ii'],
        ['realbook-5th-ii-eb.pdf', 'Eb', 'realbook-5th-ii'],
        ['realbook-5th-ii-bass.pdf', 'Bass', 'realbook-5th-ii'],
      ];

      for (const [filename, expectedTrans, expectedClean] of cases) {
        expect(detectTranspositionFromPath(filename)).toEqual({
          transposition: expectedTrans,
          cleanTitle: expectedClean,
          source: 'filename',
        });
      }
    });

    it('strips redundant transposition tokens from cleanTitle when parent folder matches', () => {
      const resBb = detectTranspositionFromPath('Bb/Autumn Leaves - Bb.pdf');
      const resC = detectTranspositionFromPath('C/Autumn Leaves.pdf');

      expect(resBb).toEqual({
        transposition: 'Bb',
        cleanTitle: 'Autumn Leaves',
        source: 'folder',
      });

      expect(resC).toEqual({
        transposition: 'C',
        cleanTitle: 'Autumn Leaves',
        source: 'folder',
      });

      // Both should yield the exact same cleanTitle
      expect(resBb.cleanTitle).toBe(resC.cleanTitle);
      expect(resBb.cleanTitle).toBe('Autumn Leaves');

      expect(detectTranspositionFromPath('Eb/Autumn Leaves (Eb).pdf')).toEqual({
        transposition: 'Eb',
        cleanTitle: 'Autumn Leaves',
        source: 'folder',
      });

      expect(detectTranspositionFromPath('Bass/Autumn Leaves_Bass.pdf')).toEqual({
        transposition: 'Bass',
        cleanTitle: 'Autumn Leaves',
        source: 'folder',
      });
    });

    it('returns source: none and cleanTitle when no transposition is found', () => {
      expect(detectTranspositionFromPath('Autumn Leaves.pdf')).toEqual({
        transposition: null,
        cleanTitle: 'Autumn Leaves',
        source: 'none',
      });

      expect(detectTranspositionFromPath('RealBook/Autumn Leaves.pdf')).toEqual({
        transposition: null,
        cleanTitle: 'Autumn Leaves',
        source: 'none',
      });
    });
  });

  describe('detectTranspositionFromPdfText', () => {
    it('detects instrument/clef headers correctly', () => {
      expect(
        detectTranspositionFromPdfText('Autumn Leaves\nBb Instruments\nIntro: Cm7 F7 BbMaj7'),
      ).toBe('Bb');

      expect(detectTranspositionFromPdfText('Donna Lee\nTrumpet\nAbMaj7 Bbm7')).toBe('Bb');
      expect(detectTranspositionFromPdfText('Blue Bossa\nTenor Sax\nCm7 Fm7')).toBe('Bb');
      expect(detectTranspositionFromPdfText('Take Five\nClarinet\nEbm Bbm')).toBe('Bb');
      expect(detectTranspositionFromPdfText('Tune Title\nB♭\nMelody text')).toBe('Bb');
      expect(detectTranspositionFromPdfText('Tune Title\nB-flat\nMelody text')).toBe('Bb');

      expect(detectTranspositionFromPdfText('Autumn Leaves\nAlto Sax\nEbMaj7 Ab7')).toBe('Eb');
      expect(detectTranspositionFromPdfText('Moanin\nBari Sax\nFm7 Bb7')).toBe('Eb');
      expect(detectTranspositionFromPdfText('Tune\nEb Book\nEbMaj7')).toBe('Eb');
      expect(detectTranspositionFromPdfText('Tune Title\nE♭\nMelody text')).toBe('Eb');
      expect(detectTranspositionFromPdfText('Tune Title\nE-flat\nMelody text')).toBe('Eb');

      expect(detectTranspositionFromPdfText('Autumn Leaves\nBass Clef\nCm7 F7')).toBe('Bass');
      expect(detectTranspositionFromPdfText('Song\nTrombone\nCm7 F7')).toBe('Bass');
      expect(detectTranspositionFromPdfText('Song\nCello\nCm7 F7')).toBe('Bass');
      expect(detectTranspositionFromPdfText('Song\nBass Instruments\nCm7 F7')).toBe('Bass');

      expect(detectTranspositionFromPdfText('Autumn Leaves\nConcert Pitch\nCm7 F7')).toBe('C');
      expect(detectTranspositionFromPdfText('Autumn Leaves\nConcert Key\nCm7 F7')).toBe('C');
      expect(detectTranspositionFromPdfText('Autumn Leaves\nConcert Lead Sheet\nCm7 F7')).toBe('C');
      expect(detectTranspositionFromPdfText('Autumn Leaves\nC Instruments\nCm7 F7')).toBe('C');
    });

    it('does NOT false-positive on jazz chord symbols', () => {
      // Jazz chord symbols must return null if there is no explicit instrument header
      expect(
        detectTranspositionFromPdfText(
          'Autumn Leaves\nIntro: Cm7 F7 BbMaj7 EbMaj7 Am7b5 D7 Gm\nBb7 Eb7',
        ),
      ).toBeNull();

      expect(
        detectTranspositionFromPdfText(
          'Giant Steps\nBmaj7 D7 Gmaj7 Bb7 Ebmaj7 Am7 D7 Gmaj7 Bb7 Ebmaj7 F#7 Bmaj7',
        ),
      ).toBeNull();

      expect(
        detectTranspositionFromPdfText(
          'Blues in Bb\n| Bb7 | Eb7 | Bb7 | Bb7 | Eb7 | Edim7 | Bb7 | G7 | Cm7 | F7 | Bb7 | F7 |',
        ),
      ).toBeNull();

      expect(
        detectTranspositionFromPdfText(
          'C Jam Blues\nC7 | C7 | C7 | C7 | F7 | F7 | C7 | C7 | G7 | F7 | C7 | G7',
        ),
      ).toBeNull();

      expect(detectTranspositionFromPdfText('Bbm7 Ebm7 Ab7 Dbmaj7')).toBeNull();
      expect(detectTranspositionFromPdfText('')).toBeNull();
      expect(detectTranspositionFromPdfText('   \n  \n ')).toBeNull();
    });
  });
});
