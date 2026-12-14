import { beforeEach, describe, expect, it } from 'vitest';
import { createDb, type HipFolioDb } from '../storage/db';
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
  });

  describe('mergeSongs', () => {
    it('moves charts, unions aliases/tags, fills missing metadata, repoints placeholders, and deletes source songs', async () => {
      const targetId = 'target-song';
      const source1Id = 'source-song-1';
      const source2Id = 'source-song-2';

      await db.songs.put({
        id: targetId,
        title: 'All of Me',
        normalizedTitle: 'all of me',
        composer: 'Gerald Marks',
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
        aliases: ['Source Alias 1'],
        tags: ['swing', 'jazz'],
        updatedAt: Date.now(),
      });

      await db.songs.put({
        id: source2Id,
        title: 'All of Me (Live)',
        normalizedTitle: 'all of me live',
        aliases: [],
        tags: [],
        updatedAt: Date.now(),
      });

      // Chart for source 1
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

      // Setlist with placeholder pointing to source 1
      await db.setlists.put({
        id: 'set-1',
        name: 'Gig Set',
        items: [{ id: 'item-1', kind: 'placeholder', songId: source1Id, title: 'All of Me' }],
        updatedAt: Date.now(),
      });

      const result = await mergeSongs(targetId, [source1Id, source2Id], db);

      expect(result.movedCharts).toBe(1);
      expect(result.deletedSongs).toBe(2);

      // Verify target song
      expect(result.targetSong.composer).toBe('Gerald Marks');
      expect(result.targetSong.lyricist).toBe('Seymour Simons');
      expect(result.targetSong.year).toBe(1931);
      expect(result.targetSong.aliases).toContain('All of Me (Alt)');
      expect(result.targetSong.aliases).toContain('All of Me (Live)');
      expect(result.targetSong.aliases).toContain('Source Alias 1');
      expect(result.targetSong.aliases).not.toContain('All of Me'); // excludes target title
      expect(result.targetSong.tags).toContain('jazz');
      expect(result.targetSong.tags).toContain('swing');

      // Verify chart moved to target
      const movedChart = await db.charts.get('chart-src-1');
      expect(movedChart?.songId).toBe(targetId);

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
  });

  describe('splitChartToNewSong', () => {
    it('creates a new song with trimmed newTitle and re-assigns chartId to new song', async () => {
      const oldSongId = 'old-song';
      const chartId = 'chart-1';

      await db.songs.put({
        id: oldSongId,
        title: 'Medley',
        normalizedTitle: 'medley',
        aliases: [],
        tags: [],
        updatedAt: Date.now(),
      });

      await db.charts.put({
        id: chartId,
        songId: oldSongId,
        bookId: 'book-1',
        pageCount: 2,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: Date.now(),
      });

      const splitResult = await splitChartToNewSong(chartId, '  Giant Steps  ', db);

      expect(splitResult.song.title).toBe('Giant Steps');
      expect(splitResult.song.normalizedTitle).toBe('giant steps');
      expect(splitResult.chart.songId).toBe(splitResult.song.id);

      const chartInDb = await db.charts.get(chartId);
      expect(chartInDb?.songId).toBe(splitResult.song.id);
    });
  });
});
