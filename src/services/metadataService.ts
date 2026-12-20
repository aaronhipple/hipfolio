import { batch } from '@preact/signals';
import { normalizeTitle } from '../engine/titleMatch';
import { AudioTrackSchema, ChartSchema, SetlistSchema, SongSchema } from '../model/schemas';
import type { AudioTrack, Chart, MusicalKey, Setlist, Song } from '../model/types';
import { chartsSignal, setlistsSignal, songsSignal } from '../state/appState';
import { db, type HipFolioDb, putChart, putSetlist, putSong } from '../storage/db';
import { withLibrary } from '../storage/libraryRepository';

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
  return await withLibrary(targetDb, 'rw', ['songs'], async (tables) => {
    const existing = await tables.songs.get(songId);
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
  });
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
    chordPreferredKey?: MusicalKey | null;
    tags?: string[];
    bookPage?: number | undefined;
    pdfStartPage?: number | undefined;
    pageCount?: number;
  },
  targetDb: HipFolioDb = db,
): Promise<Chart> {
  return await withLibrary(targetDb, 'rw', ['charts'], async (tables) => {
    const existing = await tables.charts.get(chartId);
    if (!existing) {
      throw new Error(`Chart not found: ${chartId}`);
    }

    const { chordPreferredKey, ...chartPatch } = patch;
    let nextChordChart = existing.chordChart;
    if (chordPreferredKey !== undefined && existing.chordChart) {
      if (chordPreferredKey === null) {
        const { preferredKey: _cleared, ...restChordChart } = existing.chordChart;
        nextChordChart = restChordChart;
      } else {
        nextChordChart = {
          ...existing.chordChart,
          preferredKey: chordPreferredKey,
        };
      }
    }

    const updatedChart: Chart = {
      ...existing,
      ...chartPatch,
      ...(nextChordChart !== undefined ? { chordChart: nextChordChart } : {}),
      updatedAt: Date.now(),
    };

    const validated = ChartSchema.parse(updatedChart);
    await putChart(validated, targetDb);
    return validated;
  });
}

function isKnownCopyrightStatus(
  status: Song['copyrightStatus'],
): status is 'public-domain' | 'copyrighted' {
  return status === 'public-domain' || status === 'copyrighted';
}

/**
 * Atomically merges one or more source songs into a target song.
 * - Moves all charts belonging to `sourceSongIds` to `targetSongId`, preserving helpful variant labels.
 * - Merges metadata onto the surviving song (canonical title, composer, lyricist, year, copyrightStatus,
 *   unioned aliases including distinct source titles, and unioned tags).
 * - Updates any `SetlistItem` whose `songId` was in `sourceSongIds` to point to `targetSongId`.
 * - Deletes all `sourceSongIds` from `targetDb.songs`.
 */
export async function mergeSongs(
  targetSongId: string,
  sourceSongIds: string[],
  options?: { canonicalTitle?: string },
  targetDb: HipFolioDb = db,
): Promise<{ survivingSong: Song; movedChartsCount: number; deletedSongsCount: number }> {
  const result = await withLibrary(
    targetDb,
    'rw',
    ['songs', 'charts', 'setlists', 'audioTracks'],
    async (tables) => {
      const targetSong = await tables.songs.get(targetSongId);
      if (!targetSong) {
        throw new Error(`Target song not found: ${targetSongId}`);
      }

      const uniqueSourceIds = Array.from(
        new Set(sourceSongIds.filter((id) => id !== targetSongId)),
      );

      const sourceSongs: Song[] = [];
      const sourceSongMap = new Map<string, Song>();
      for (const id of uniqueSourceIds) {
        const song = await tables.songs.get(id);
        if (song) {
          sourceSongs.push(song);
          sourceSongMap.set(song.id, song);
        }
      }

      const trimmedCanonicalTitle = options?.canonicalTitle?.trim();
      const survivingTitle = trimmedCanonicalTitle || targetSong.title;
      const survivingNormalizedTitle = normalizeTitle(survivingTitle);

      if (uniqueSourceIds.length === 0 && survivingTitle === targetSong.title) {
        return {
          survivingSong: targetSong,
          movedChartsCount: 0,
          deletedSongsCount: 0,
          deletedIds: new Set<string>(),
          updatedChartsMap: new Map<string, Chart>(),
          updatedSetlistsMap: new Map<string, Setlist>(),
        };
      }

      const now = Date.now();

      // 1. Merge metadata onto survivingSong
      const aliasSet = new Set<string>();
      if (targetSong.title.trim() && targetSong.title.trim() !== survivingTitle) {
        aliasSet.add(targetSong.title.trim());
      }
      for (const alias of targetSong.aliases ?? []) {
        const trimmed = alias.trim();
        if (trimmed && trimmed !== survivingTitle) {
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

      let composer = targetSong.composer?.trim() ? targetSong.composer : undefined;
      let lyricist = targetSong.lyricist?.trim() ? targetSong.lyricist : undefined;
      let year = targetSong.year;
      let copyrightStatus = targetSong.copyrightStatus;

      for (const src of sourceSongs) {
        const trimmedSrcTitle = src.title.trim();
        if (trimmedSrcTitle && trimmedSrcTitle !== survivingTitle) {
          aliasSet.add(trimmedSrcTitle);
        }
        for (const alias of src.aliases ?? []) {
          const trimmed = alias.trim();
          if (trimmed && trimmed !== survivingTitle) {
            aliasSet.add(trimmed);
          }
        }
        for (const tag of src.tags ?? []) {
          const trimmed = tag.trim();
          if (trimmed) {
            tagSet.add(trimmed);
          }
        }
        if (!composer && src.composer?.trim()) {
          composer = src.composer;
        }
        if (!lyricist && src.lyricist?.trim()) {
          lyricist = src.lyricist;
        }
        if (year === undefined && src.year !== undefined) {
          year = src.year;
        }
        if (!isKnownCopyrightStatus(copyrightStatus)) {
          if (isKnownCopyrightStatus(src.copyrightStatus)) {
            copyrightStatus = src.copyrightStatus;
          } else if (!copyrightStatus && src.copyrightStatus) {
            copyrightStatus = src.copyrightStatus;
          }
        }
      }

      aliasSet.delete(survivingTitle);

      const updatedTargetSong: Song = {
        ...targetSong,
        title: survivingTitle,
        normalizedTitle: survivingNormalizedTitle,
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

      // 2. Move all charts belonging to sourceSongIds to targetSongId
      const chartsToMove =
        uniqueSourceIds.length > 0
          ? await tables.charts.where('songId').anyOf(uniqueSourceIds).toArray()
          : [];

      const updatedChartsMap = new Map<string, Chart>();
      for (const chart of chartsToMove) {
        let nextLabel = chart.label;
        if (!nextLabel?.trim()) {
          const sourceSong = sourceSongMap.get(chart.songId);
          if (sourceSong) {
            const sourceNormalized = normalizeTitle(sourceSong.title);
            if (sourceNormalized !== survivingNormalizedTitle) {
              const hasParenthetical = /\([^)]+\)/.test(sourceSong.title);
              if (!chart.bookId || hasParenthetical) {
                nextLabel = sourceSong.title;
              }
            }
          }
        }

        const updatedChart: Chart = {
          ...chart,
          songId: targetSongId,
          label: nextLabel,
          updatedAt: now,
        };
        const validatedChart = ChartSchema.parse(updatedChart);
        await putChart(validatedChart, targetDb);
        updatedChartsMap.set(validatedChart.id, validatedChart);
      }

      // 3. Update any SetlistItem pointing to any sourceSongId
      const updatedSetlistsMap = new Map<string, Setlist>();
      if (uniqueSourceIds.length > 0) {
        const sourceIdSet = new Set(uniqueSourceIds);
        const setlists = await tables.setlists.toArray();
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
            updatedSetlistsMap.set(validatedSetlist.id, validatedSetlist);
          }
        }
      }

      // 3b. Re-point any AudioTrack whose songId was in sourceSongIds
      if (uniqueSourceIds.length > 0) {
        const tracksToMove = await tables.audioTracks
          .where('songId')
          .anyOf(uniqueSourceIds)
          .toArray();
        if (tracksToMove.length > 0) {
          const updatedTracks: AudioTrack[] = tracksToMove.map((track) =>
            AudioTrackSchema.parse({
              ...track,
              songId: targetSongId,
            }),
          );
          await tables.audioTracks.bulkPut(updatedTracks);
        }
      }

      // 4. Delete all sourceSongIds from targetDb.songs
      const deletedIds = new Set<string>();
      for (const id of uniqueSourceIds) {
        const exists = await tables.songs.get(id);
        if (exists) {
          await tables.songs.delete(id);
          deletedIds.add(id);
        }
      }

      return {
        survivingSong: validatedTargetSong,
        movedChartsCount: chartsToMove.length,
        deletedSongsCount: deletedIds.size,
        deletedIds,
        updatedChartsMap,
        updatedSetlistsMap,
      };
    },
  );

  if (targetDb === db) {
    batch(() => {
      const currentSongs = songsSignal.value;
      const hasTarget = currentSongs.some((s) => s.id === result.survivingSong.id);
      const nextSongs = currentSongs
        .filter((s) => !result.deletedIds.has(s.id))
        .map((s) => (s.id === result.survivingSong.id ? result.survivingSong : s));
      if (!hasTarget) nextSongs.push(result.survivingSong);
      songsSignal.value = nextSongs;

      if (result.updatedChartsMap.size > 0) {
        chartsSignal.value = chartsSignal.value.map((c) => result.updatedChartsMap.get(c.id) ?? c);
      }

      if (result.updatedSetlistsMap.size > 0) {
        setlistsSignal.value = setlistsSignal.value.map(
          (sl) => result.updatedSetlistsMap.get(sl.id) ?? sl,
        );
      }
    });
  }

  return {
    survivingSong: result.survivingSong,
    movedChartsCount: result.movedChartsCount,
    deletedSongsCount: result.deletedSongsCount,
  };
}

/**
 * Atomically creates a new `Song` with `newSongTitle` and re-assigns `chartId` to the new `Song`.
 */
export async function splitChartToNewSong(
  chartId: string,
  newSongTitle: string,
  targetDb: HipFolioDb = db,
): Promise<{ newSong: Song; updatedChart: Chart }> {
  const result = await withLibrary(targetDb, 'rw', ['songs', 'charts'], async (tables) => {
    const chart = await tables.charts.get(chartId);
    if (!chart) {
      throw new Error(`Chart not found: ${chartId}`);
    }

    const trimmedTitle = newSongTitle.trim();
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
      newSong: validatedSong,
      updatedChart: validatedChart,
    };
  });

  if (targetDb === db) {
    batch(() => {
      songsSignal.value = [...songsSignal.value, result.newSong];
      chartsSignal.value = chartsSignal.value.map((c) =>
        c.id === result.updatedChart.id ? result.updatedChart : c,
      );
    });
  }

  return result;
}
