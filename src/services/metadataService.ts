import { normalizeTitle } from '../engine/titleMatch';
import { ChartSchema, SetlistSchema, SongSchema } from '../model/schemas';
import type { Chart, MusicalKey, Setlist, Song } from '../model/types';
import { db, type HipFolioDb, putChart, putSetlist, putSong } from '../storage/db';

/**
 * Checks whether a song is in the US public domain.
 * - Returns `true` if `song.copyrightStatus === 'public-domain'`
 * - Returns `false` if `song.copyrightStatus === 'copyrighted'`
 * - Otherwise returns `true` if `typeof song.year === 'number' && song.year <= currentYear - 96`
 */
export function isPublicDomainUS(
  song: { year?: number; copyrightStatus?: 'public-domain' | 'copyrighted' | 'unknown' },
  currentYear = new Date().getFullYear(),
): boolean {
  if (song.copyrightStatus === 'public-domain') {
    return true;
  }
  if (song.copyrightStatus === 'copyrighted') {
    return false;
  }
  return typeof song.year === 'number' && song.year <= currentYear - 96;
}

/**
 * Updates metadata for an existing song.
 * Recomputes `normalizedTitle` via `normalizeTitle` if `title` changed,
 * validates through `SongSchema`, and writes via `putSong`.
 */
export async function updateSongMetadata(
  songId: string,
  patch: {
    title?: string;
    composer?: string;
    lyricist?: string;
    year?: number | undefined;
    copyrightStatus?: 'public-domain' | 'copyrighted' | 'unknown' | undefined;
    tags?: string[];
    aliases?: string[];
  },
  targetDb: HipFolioDb = db,
): Promise<Song> {
  const existing = await targetDb.songs.get(songId);
  if (!existing) {
    throw new Error(`Song not found: ${songId}`);
  }

  const updatedSong: Song = {
    ...existing,
    ...patch,
    ...(patch.title !== undefined ? { normalizedTitle: normalizeTitle(patch.title) } : {}),
    updatedAt: Date.now(),
  };

  const validated = SongSchema.parse(updatedSong);
  await putSong(validated, targetDb);
  return validated;
}

/**
 * Updates metadata for an existing chart.
 * Validates through `ChartSchema`, and writes via `putChart`.
 */
export async function updateChartMetadata(
  chartId: string,
  patch: {
    label?: string;
    key?: MusicalKey | undefined;
    tags?: string[];
    bookPage?: number | undefined;
    pdfStartPage?: number | undefined;
    pageCount?: number;
  },
  targetDb: HipFolioDb = db,
): Promise<Chart> {
  const existing = await targetDb.charts.get(chartId);
  if (!existing) {
    throw new Error(`Chart not found: ${chartId}`);
  }

  const updatedChart: Chart = {
    ...existing,
    ...patch,
    updatedAt: Date.now(),
  };

  const validated = ChartSchema.parse(updatedChart);
  await putChart(validated, targetDb);
  return validated;
}

/**
 * Atomically merges one or more source songs into a target song.
 * - Moves all charts belonging to `sourceSongIds` to `targetSongId`.
 * - Unions `aliases` (including old source titles if different from target title) and `tags` onto `targetSong`,
 *   filling in missing `composer`/`lyricist`/`year` from sources if target lacks them.
 * - Updates any `SetlistItem` with `kind === 'placeholder'` whose `songId` was in `sourceSongIds` to point to `targetSongId`.
 * - Deletes all `sourceSongIds` from `targetDb.songs`.
 */
export async function mergeSongs(
  targetSongId: string,
  sourceSongIds: string[],
  targetDb: HipFolioDb = db,
): Promise<{ targetSong: Song; movedCharts: number; deletedSongs: number }> {
  return await targetDb.transaction(
    'rw',
    [targetDb.songs, targetDb.charts, targetDb.setlists],
    async () => {
      const targetSong = await targetDb.songs.get(targetSongId);
      if (!targetSong) {
        throw new Error(`Target song not found: ${targetSongId}`);
      }

      const uniqueSourceIds = Array.from(
        new Set(sourceSongIds.filter((id) => id !== targetSongId)),
      );

      if (uniqueSourceIds.length === 0) {
        return { targetSong, movedCharts: 0, deletedSongs: 0 };
      }

      const sourceSongs: Song[] = [];
      for (const id of uniqueSourceIds) {
        const song = await targetDb.songs.get(id);
        if (song) {
          sourceSongs.push(song);
        }
      }

      const now = Date.now();

      // 1. Move all charts belonging to sourceSongIds to targetSongId
      const chartsToMove = await targetDb.charts.where('songId').anyOf(uniqueSourceIds).toArray();

      for (const chart of chartsToMove) {
        const updatedChart: Chart = {
          ...chart,
          songId: targetSongId,
          updatedAt: now,
        };
        const validatedChart = ChartSchema.parse(updatedChart);
        await putChart(validatedChart, targetDb);
      }

      // 2. Union aliases and tags, filling in missing composer/lyricist/year/copyrightStatus
      const aliasSet = new Set<string>();
      for (const alias of targetSong.aliases ?? []) {
        const trimmed = alias.trim();
        if (trimmed && trimmed !== targetSong.title) {
          aliasSet.add(trimmed);
        }
      }

      const tagSet = new Set<string>();
      for (const tag of targetSong.tags ?? []) {
        const trimmed = tag.trim();
        if (trimmed) {
          tagSet.add(trimmed);
        }
      }

      let composer = targetSong.composer;
      let lyricist = targetSong.lyricist;
      let year = targetSong.year;
      let copyrightStatus = targetSong.copyrightStatus;

      for (const src of sourceSongs) {
        if (src.title) {
          const trimmedTitle = src.title.trim();
          if (trimmedTitle && trimmedTitle !== targetSong.title) {
            aliasSet.add(trimmedTitle);
          }
        }
        for (const alias of src.aliases ?? []) {
          const trimmed = alias.trim();
          if (trimmed && trimmed !== targetSong.title) {
            aliasSet.add(trimmed);
          }
        }
        for (const tag of src.tags ?? []) {
          const trimmed = tag.trim();
          if (trimmed) {
            tagSet.add(trimmed);
          }
        }
        if (!composer && src.composer) {
          composer = src.composer;
        }
        if (!lyricist && src.lyricist) {
          lyricist = src.lyricist;
        }
        if (year === undefined && src.year !== undefined) {
          year = src.year;
        }
        if (!copyrightStatus && src.copyrightStatus) {
          copyrightStatus = src.copyrightStatus;
        }
      }

      aliasSet.delete(targetSong.title);

      const updatedTargetSong: Song = {
        ...targetSong,
        aliases: Array.from(aliasSet),
        tags: Array.from(tagSet),
        composer,
        lyricist,
        year,
        copyrightStatus,
        updatedAt: now,
      };

      const validatedTargetSong = SongSchema.parse(updatedTargetSong);
      await putSong(validatedTargetSong, targetDb);

      // 3. Update any SetlistItem with kind === 'placeholder' pointing to any sourceSongId
      const sourceIdSet = new Set(uniqueSourceIds);
      const setlists = await targetDb.setlists.toArray();
      for (const setlist of setlists) {
        let setlistModified = false;
        const updatedItems = setlist.items.map((item) => {
          if (item.kind === 'placeholder' && item.songId && sourceIdSet.has(item.songId)) {
            setlistModified = true;
            return {
              ...item,
              songId: targetSongId,
            };
          }
          return item;
        });

        if (setlistModified) {
          const updatedSetlist: Setlist = {
            ...setlist,
            items: updatedItems,
            updatedAt: now,
          };
          const validatedSetlist = SetlistSchema.parse(updatedSetlist);
          await putSetlist(validatedSetlist, targetDb);
        }
      }

      // 4. Delete all sourceSongIds from targetDb.songs
      let deletedSongs = 0;
      for (const id of uniqueSourceIds) {
        const exists = await targetDb.songs.get(id);
        if (exists) {
          await targetDb.songs.delete(id);
          deletedSongs++;
        }
      }

      return {
        targetSong: validatedTargetSong,
        movedCharts: chartsToMove.length,
        deletedSongs,
      };
    },
  );
}

/**
 * Atomically creates a new `Song` with `newTitle` and re-assigns `chartId` to the new `song.id`.
 */
export async function splitChartToNewSong(
  chartId: string,
  newTitle: string,
  targetDb: HipFolioDb = db,
): Promise<{ song: Song; chart: Chart }> {
  return await targetDb.transaction('rw', [targetDb.songs, targetDb.charts], async () => {
    const chart = await targetDb.charts.get(chartId);
    if (!chart) {
      throw new Error(`Chart not found: ${chartId}`);
    }

    const trimmedTitle = newTitle.trim();
    if (!trimmedTitle) {
      throw new Error('Song title cannot be empty');
    }

    const now = Date.now();
    const newSong: Song = {
      id: crypto.randomUUID(),
      title: trimmedTitle,
      normalizedTitle: normalizeTitle(trimmedTitle),
      aliases: [],
      tags: [],
      updatedAt: now,
    };

    const validatedSong = SongSchema.parse(newSong);
    await putSong(validatedSong, targetDb);

    const updatedChart: Chart = {
      ...chart,
      songId: validatedSong.id,
      updatedAt: now,
    };

    const validatedChart = ChartSchema.parse(updatedChart);
    await putChart(validatedChart, targetDb);

    return {
      song: validatedSong,
      chart: validatedChart,
    };
  });
}
