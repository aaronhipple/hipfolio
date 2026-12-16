import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chartsSignal, songsSignal } from '../state/appState';
import { createDb, db as defaultDb, type HipFolioDb } from '../storage/db';
import {
  isPublicDomainUS,
  mergeSongs,
  splitChartToNewSong,
  updateChartMetadata,
  updateSongMetadata,
} from './metadataService';

describe('metadataService', () => {
  let db: HipFolioDb;

  beforeEach(async () => {
    db = createDb(`test-metadata-${Math.random()}`);
    await db.open();
  });

  describe('isPublicDomainUS', () => {
    const currentYear = 2026;

    it('returns true when copyrightStatus is public-domain', () => {
      expect(isPublicDomainUS({ copyrightStatus: 'public-domain' }, currentYear)).toBe(true);
    });

    it('returns false when copyrightStatus is copyrighted', () => {
      expect(isPublicDomainUS({ copyrightStatus: 'copyrighted' }, currentYear)).toBe(false);
    });

    it('returns true when year is <= currentYear - 96 (1930 <= 2030 - 96 -> 1930 <= 1930)', () => {
      expect(isPublicDomainUS({ year: 1920 }, 2026)).toBe(true);
      expect(isPublicDomainUS({ year: 1930 }, 2026)).toBe(true); // 2026 - 96 = 1930
    });

    it('returns false when year is > currentYear - 96', () => {
      expect(isPublicDomainUS({ year: 1950 }, 2026)).toBe(false);
    });
  });

  describe('updateSongMetadata', () => {
    it('updates song metadata and recomputes normalizedTitle when title changes', async () => {
      const songId = 'song-1';
      await db.songs.put({
        id: songId,
        title: 'Autumn Leaves',
        normalizedTitle: 'autumn leaves',
        composer: 'Kosma',
        aliases: [],
        tags: [],
        updatedAt: Date.now(),
      });

      const updated = await updateSongMetadata(
        songId,
        {
          title: '  AUTUMN LEAVES (New)  ',
          year: 1945,
        },
        db,
      );

      expect(updated.title).toBe('  AUTUMN LEAVES (New)  ');
      expect(updated.normalizedTitle).toBe('autumn leaves new');
      expect(updated.year).toBe(1945);
      expect(updated.composer).toBe('Kosma');
    });

    it('throws error if song is not found', async () => {
      await expect(updateSongMetadata('nonexistent', { title: 'Test' }, db)).rejects.toThrow();
    });
  });

  describe('updateChartMetadata', () => {
    it('updates chart metadata and validates via ChartSchema', async () => {
      const chartId = 'chart-1';
      await db.charts.put({
        id: chartId,
        songId: 'song-1',
        bookId: 'book-1',
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: Date.now(),
      });

      const updated = await updateChartMetadata(
        chartId,
        {
          label: 'Alternative Chart',
          pageCount: 2,
          bookPage: 15,
        },
        db,
      );

      expect(updated.label).toBe('Alternative Chart');
      expect(updated.pageCount).toBe(2);
      expect(updated.bookPage).toBe(15);
    });

    it('throws error if chart is not found', async () => {
      await expect(updateChartMetadata('nonexistent', { pageCount: 1 }, db)).rejects.toThrow();
    });

    it('sets and clears chordChart.preferredKey without modifying chart.key', async () => {
      const chartId = 'chart-chord-1';
      await db.charts.put({
        id: chartId,
        songId: 'song-1',
        key: { pitchClass: 0, display: 'C', quality: 'maj' },
        pageCount: 1,
        chordChart: {
          sourceFormat: 'ireal',
          rawProgression: '{*AT44C^7 |D-7 G7 Z',
        },
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: Date.now(),
      });

      const withPreferred = await updateChartMetadata(
        chartId,
        {
          chordPreferredKey: { pitchClass: 3, display: 'Eb', quality: 'maj' },
        },
        db,
      );

      expect(withPreferred.key).toEqual({ pitchClass: 0, display: 'C', quality: 'maj' });
      expect(withPreferred.chordChart?.preferredKey).toEqual({
        pitchClass: 3,
        display: 'Eb',
        quality: 'maj',
      });

      const cleared = await updateChartMetadata(
        chartId,
        {
          chordPreferredKey: null,
        },
        db,
      );

      expect(cleared.key).toEqual({ pitchClass: 0, display: 'C', quality: 'maj' });
      expect(cleared.chordChart?.preferredKey).toBeUndefined();
    });
  });

  describe('mergeSongs', () => {
    it('moves charts, unions aliases/tags, preserves best metadata, repoints setlists, and deletes source songs', async () => {
      const targetId = 'target-song';
      const source1Id = 'source-song-1';
      const source2Id = 'source-song-2';

      await db.songs.put({
        id: targetId,
        title: 'All of Me',
        normalizedTitle: 'all of me',
        composer: 'Gerald Marks',
        copyrightStatus: 'unknown',
        aliases: ['Old Alias'],
        tags: ['jazz'],
        updatedAt: Date.now(),
      });

      await db.songs.put({
        id: source1Id,
        title: 'All of Me (Alt)',
        normalizedTitle: 'all of me alt',
        lyricist: 'Seymour Simons',
        year: 1931,
        copyrightStatus: 'public-domain',
        aliases: ['Source Alias 1'],
        tags: ['swing', 'jazz'],
        updatedAt: Date.now(),
      });

      await db.songs.put({
        id: source2Id,
        title: 'All of Me (Live)',
        normalizedTitle: 'all of me live',
        copyrightStatus: 'copyrighted',
        aliases: [],
        tags: [],
        updatedAt: Date.now(),
      });

      // Chart for source 1 (has bookId and parenthetical in source title -> label preserved)
      await db.charts.put({
        id: 'chart-src-1',
        songId: source1Id,
        bookId: 'book-1',
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: Date.now(),
      });

      // Chart for source 2 (already has explicit label -> preserved as-is)
      await db.charts.put({
        id: 'chart-src-2',
        songId: source2Id,
        label: 'Live Bootleg',
        pageCount: 2,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: Date.now(),
      });

      // Setlist with placeholder pointing to source 1
      await db.setlists.put({
        id: 'set-1',
        name: 'Gig Set',
        items: [{ id: 'item-1', kind: 'placeholder', songId: source1Id, title: 'All of Me' }],
        updatedAt: Date.now(),
      });

      // Pass duplicate source IDs and targetId in sourceSongIds to verify deduplication/exclusion
      const result = await mergeSongs(
        targetId,
        [targetId, source1Id, source2Id, source1Id],
        undefined,
        db,
      );

      expect(result.movedChartsCount).toBe(2);
      expect(result.deletedSongsCount).toBe(2);

      // Verify surviving song metadata
      expect(result.survivingSong.title).toBe('All of Me');
      expect(result.survivingSong.normalizedTitle).toBe('all of me');
      expect(result.survivingSong.composer).toBe('Gerald Marks');
      expect(result.survivingSong.lyricist).toBe('Seymour Simons');
      expect(result.survivingSong.year).toBe(1931);
      expect(result.survivingSong.copyrightStatus).toBe('public-domain');
      expect(result.survivingSong.aliases).toContain('Old Alias');
      expect(result.survivingSong.aliases).toContain('All of Me (Alt)');
      expect(result.survivingSong.aliases).toContain('All of Me (Live)');
      expect(result.survivingSong.aliases).toContain('Source Alias 1');
      expect(result.survivingSong.aliases).not.toContain('All of Me');
      expect(result.survivingSong.tags).toEqual(expect.arrayContaining(['jazz', 'swing']));

      // Verify charts moved to target and labels handled gracefully
      const movedChart1 = await db.charts.get('chart-src-1');
      expect(movedChart1?.songId).toBe(targetId);
      expect(movedChart1?.label).toBe('All of Me (Alt)');

      const movedChart2 = await db.charts.get('chart-src-2');
      expect(movedChart2?.songId).toBe(targetId);
      expect(movedChart2?.label).toBe('Live Bootleg');

      // Verify setlist placeholder repointed to target
      const setlist = await db.setlists.get('set-1');
      expect(setlist?.items[0]).toMatchObject({
        kind: 'placeholder',
        songId: targetId,
      });

      // Verify source songs deleted
      expect(await db.songs.get(source1Id)).toBeUndefined();
      expect(await db.songs.get(source2Id)).toBeUndefined();
    });

    it('applies canonicalTitle option, recomputes normalizedTitle, and preserves old target title as alias', async () => {
      const targetId = 'target-bs';
      const sourceId = 'source-bs';

      await db.songs.put({
        id: targetId,
        title: 'Body And Soul (Old)',
        normalizedTitle: 'body and soul old',
        composer: 'Johnny Green',
        year: 1930,
        copyrightStatus: 'copyrighted',
        aliases: [],
        tags: ['ballad'],
        updatedAt: Date.now(),
      });

      await db.songs.put({
        id: sourceId,
        title: 'Body And Soul (Trane)',
        normalizedTitle: 'body and soul trane',
        copyrightStatus: 'public-domain',
        aliases: [],
        tags: ['reharm'],
        updatedAt: Date.now(),
      });

      await db.charts.put({
        id: 'chart-trane',
        songId: sourceId,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: Date.now(),
      });

      const result = await mergeSongs(
        targetId,
        [sourceId],
        { canonicalTitle: '  Body and Soul  ' },
        db,
      );

      expect(result.survivingSong.title).toBe('Body and Soul');
      expect(result.survivingSong.normalizedTitle).toBe('body and soul');
      // Keeps target's non-unknown copyrightStatus
      expect(result.survivingSong.copyrightStatus).toBe('copyrighted');
      expect(result.survivingSong.aliases).toContain('Body And Soul (Old)');
      expect(result.survivingSong.aliases).toContain('Body And Soul (Trane)');
      expect(result.survivingSong.aliases).not.toContain('Body and Soul');

      const movedChart = await db.charts.get('chart-trane');
      expect(movedChart?.songId).toBe(targetId);
      expect(movedChart?.label).toBe('Body And Soul (Trane)');
    });
  });

  describe('splitChartToNewSong', () => {
    afterEach(async () => {
      await defaultDb.songs.clear();
      await defaultDb.charts.clear();
      songsSignal.value = [];
      chartsSignal.value = [];
    });

    it('creates a new song, moves only the target chart while leaving sibling charts on the original song, and updates signals', async () => {
      const oldSongId = 'old-song';
      const targetChartId = 'chart-1';
      const siblingChartId = 'chart-2';
      const now = Date.now();

      const originalSong = {
        id: oldSongId,
        title: 'Medley',
        normalizedTitle: 'medley',
        aliases: [],
        tags: [],
        updatedAt: now,
      };

      const targetChart = {
        id: targetChartId,
        songId: oldSongId,
        bookId: 'book-1',
        label: 'Giant Steps',
        pageCount: 2,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: now,
      };

      const siblingChart = {
        id: siblingChartId,
        songId: oldSongId,
        bookId: 'book-2',
        label: 'Naima',
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: now,
      };

      await defaultDb.songs.put(originalSong);
      await defaultDb.charts.bulkPut([targetChart, siblingChart]);
      songsSignal.value = [originalSong];
      chartsSignal.value = [targetChart, siblingChart];

      const { newSong, updatedChart } = await splitChartToNewSong(targetChartId, '  Giant Steps  ');

      expect(newSong.title).toBe('Giant Steps');
      expect(newSong.normalizedTitle).toBe('giant steps');
      expect(newSong.id).not.toBe(oldSongId);
      expect(updatedChart.id).toBe(targetChartId);
      expect(updatedChart.songId).toBe(newSong.id);

      // Verify DB state: target chart moved, sibling chart stayed on original song
      expect(await defaultDb.songs.get(newSong.id)).toMatchObject({ title: 'Giant Steps' });
      expect((await defaultDb.charts.get(targetChartId))?.songId).toBe(newSong.id);
      expect((await defaultDb.charts.get(siblingChartId))?.songId).toBe(oldSongId);

      // Verify in-memory signals patched in place
      expect(songsSignal.value.map((s) => s.id)).toEqual([oldSongId, newSong.id]);
      expect(chartsSignal.value.find((c) => c.id === targetChartId)?.songId).toBe(newSong.id);
      expect(chartsSignal.value.find((c) => c.id === siblingChartId)?.songId).toBe(oldSongId);
    });
  });
});
