import { describe, expect, it } from 'vitest';
import type { Chart, SetlistItem } from '../../model/types';
import {
  CANONICAL_TRANSPOSITION_ORDER,
  countSetlistSongs,
  MAX_VISIBLE_PICKER_CHARTS,
  matchTagToken,
  summarizePastePreview,
  TRANSPOSITION_LABELS,
  titleCollator,
} from './setlistModel';

describe('setlistModel', () => {
  it('exposes picker and transposition constants', () => {
    expect(MAX_VISIBLE_PICKER_CHARTS).toBe(100);
    expect(CANONICAL_TRANSPOSITION_ORDER).toEqual(['C', 'Bb', 'Eb', 'Bass']);
    expect(TRANSPOSITION_LABELS).toEqual({ C: 'C', Bb: 'B♭', Eb: 'E♭', Bass: 'Bass' });
    expect(titleCollator.compare('autumn leaves', 'Autumn Leaves')).toBe(0);
  });

  describe('matchTagToken', () => {
    it('rejects empty and whitespace-only tags', () => {
      expect(matchTagToken('', 'jazz')).toBe(false);
      expect(matchTagToken('   ', 'jazz')).toBe(false);
    });

    it('matches exact tokens and hyphenated equivalents case-insensitively', () => {
      expect(matchTagToken('jazz', 'jazz')).toBe(true);
      expect(matchTagToken('  JAZZ  ', 'jazz')).toBe(true);
      expect(matchTagToken('bossa nova', 'bossa-nova')).toBe(true);
      expect(matchTagToken('Bossa  Nova', 'bossa-nova')).toBe(true);
      expect(matchTagToken('bossa-nova', 'bossa-nova')).toBe(true);
    });

    it('matches tokens by prefix including after hyphenation', () => {
      expect(matchTagToken('jazz standards', 'jazz')).toBe(true);
      expect(matchTagToken('jazz-fusion', 'jazz')).toBe(true);
      expect(matchTagToken('bossa nova standards', 'bossa-nova')).toBe(true);
    });

    it('does not match unrelated or non-prefix tokens', () => {
      expect(matchTagToken('rock', 'jazz')).toBe(false);
      expect(matchTagToken('smooth jazz', 'jazz')).toBe(false);
      expect(matchTagToken('bossa', 'bossa-nova')).toBe(false);
    });
  });

  describe('summarizePastePreview', () => {
    it('returns null for empty text', () => {
      expect(summarizePastePreview('')).toBeNull();
      expect(summarizePastePreview('   \n  ')).toBeNull();
    });

    it('counts tunes, keyed tunes, and sections', () => {
      expect(summarizePastePreview('Set 1\nAutumn Leaves (Bb)\nBlue Bossa')).toEqual({
        tunes: 2,
        sections: 1,
        keyed: 1,
      });
    });

    it('returns zero sections and keyed tunes for plain tune lists', () => {
      expect(summarizePastePreview('Autumn Leaves\nBlue Bossa (Fm)')).toEqual({
        tunes: 2,
        sections: 0,
        keyed: 1,
      });
    });
  });

  describe('countSetlistSongs', () => {
    const chartsMap = new Map<string, Chart>([
      [
        'chart-1',
        {
          id: 'chart-1',
          songId: 'song-1',
          pageCount: 1,
          projectIds: [],
          tags: [],
          supersededPdfHashes: [],
          updatedAt: 1,
        },
      ],
      [
        'chart-2',
        {
          id: 'chart-2',
          songId: 'song-1',
          pageCount: 1,
          projectIds: [],
          tags: [],
          supersededPdfHashes: [],
          updatedAt: 1,
        },
      ],
      [
        'chart-3',
        {
          id: 'chart-3',
          songId: 'song-2',
          pageCount: 1,
          projectIds: [],
          tags: [],
          supersededPdfHashes: [],
          updatedAt: 1,
        },
      ],
    ]);

    it('counts chart and linked placeholder items by song id', () => {
      const items: SetlistItem[] = [
        { id: 'i1', kind: 'section', title: 'Set 1' },
        { id: 'i2', kind: 'chart', chartId: 'chart-1' },
        { id: 'i3', kind: 'chart', chartId: 'chart-2' },
        { id: 'i4', kind: 'chart', chartId: 'chart-3' },
        { id: 'i5', kind: 'placeholder', title: 'Tune', songId: 'song-2' },
        { id: 'i6', kind: 'placeholder', title: 'Unlinked' },
      ];

      const counts = countSetlistSongs(items, chartsMap);
      expect(counts.get('song-1')).toBe(2);
      expect(counts.get('song-2')).toBe(2);
      expect(counts.size).toBe(2);
    });

    it('ignores chart items whose chart is missing', () => {
      const items: SetlistItem[] = [{ id: 'i1', kind: 'chart', chartId: 'missing-chart' }];
      expect(countSetlistSongs(items, chartsMap).size).toBe(0);
    });
  });
});
