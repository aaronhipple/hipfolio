import { normalizeTitle } from '../../../engine/titleMatch';
import {
  AppSettingsSchema,
  AudioTrackSchema,
  BookSchema,
  ChartSchema,
  PageAnnotationSchema,
  PdfFileSchema,
  ProjectSchema,
  SetlistSchema,
  SongSchema,
} from '../../../model/schemas';
import type {
  AppSettings,
  AudioTrack,
  Book,
  Chart,
  PageAnnotation,
  PdfFile,
  PortableBundleV1,
  Project,
  Setlist,
  Song,
} from '../../../model/types';

/**
 * Version of the deterministic merge rules implemented here. Publication
 * persists this alongside a staged plan so an incompatible rule change cannot
 * silently resume an older plan.
 */
export const BUNDLE_MERGE_PLAN_VERSION = 1;

/**
 * Local library rows read in one consistent snapshot. These are pure values:
 * the planner never reads a database, clock or diagnostics sink.
 */
export interface BundleMergeSnapshot {
  readonly projects: readonly Project[];
  readonly books: readonly Book[];
  readonly pdfFiles: readonly PdfFile[];
  readonly songs: readonly Song[];
  readonly charts: readonly Chart[];
  readonly setlists: readonly Setlist[];
  readonly audioTracks: readonly AudioTrack[];
  readonly annotations: readonly PageAnnotation[];
  readonly settings?: AppSettings;
}

export interface BundleMergeOptions {
  /** If true, overwrite existing local AppSettings with bundle.settings. */
  readonly overwriteSettings?: boolean;
}

/**
 * Ordered rows to write plus the remaps and legacy `mergedEntities` count used
 * by import reporting. Rows are validated exactly as the legacy import wrote
 * them and are ordered for deterministic staging/publication.
 */
export interface BundleMergePlan {
  readonly projects: Project[];
  readonly books: Book[];
  readonly pdfFiles: PdfFile[];
  readonly songs: Song[];
  readonly charts: Chart[];
  readonly setlists: Setlist[];
  readonly audioTracks: AudioTrack[];
  readonly annotations: PageAnnotation[];
  readonly settings: AppSettings | null;
  readonly mergedEntities: number;
  /** Incoming song id -> surviving local song id when deduplicated by title. */
  readonly songIdRemap: ReadonlyMap<string, string>;
  /** Incoming chart id -> surviving local chart id when deduplicated by identity key. */
  readonly chartIdRemap: ReadonlyMap<string, string>;
}

/**
 * Extracts the existing import merge rules into a deterministic, pure planner.
 * Preserves id/timestamp arbitration, union backfills, calibration precedence,
 * song/chart dedup remapping, setlist placeholders, legacy audio/annotations,
 * recipient settings, validation and `mergedEntities` reporting semantics.
 */
export function planBundleMerge(
  bundle: PortableBundleV1,
  snapshot: BundleMergeSnapshot,
  options: BundleMergeOptions = {},
): BundleMergePlan {
  let mergedEntities = 0;

  const projectMap = new Map(snapshot.projects.map((p) => [p.id, p]));
  const projects: Project[] = [];
  for (const proj of bundle.projects) {
    const existing = projectMap.get(proj.id);
    if (!existing || (proj.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
      const validated = ProjectSchema.parse(proj);
      projectMap.set(validated.id, validated);
      projects.push(validated);
      mergedEntities++;
    }
  }

  const bookMap = new Map(snapshot.books.map((b) => [b.id, b]));
  const books: Book[] = [];
  for (const book of bundle.books) {
    const existing = bookMap.get(book.id);
    if (!existing) {
      const validated = BookSchema.parse(book);
      bookMap.set(validated.id, validated);
      books.push(validated);
      mergedEntities++;
    } else {
      const mergedProjectIds = Array.from(
        new Set([...(existing.projectIds ?? []), ...(book.projectIds ?? [])]),
      );
      if (book.updatedAt >= existing.updatedAt) {
        const validated = BookSchema.parse({
          ...book,
          projectIds: mergedProjectIds,
        });
        bookMap.set(validated.id, validated);
        books.push(validated);
        mergedEntities++;
      } else if (mergedProjectIds.length > (existing.projectIds ?? []).length) {
        const validated = BookSchema.parse({
          ...existing,
          projectIds: mergedProjectIds,
        });
        bookMap.set(validated.id, validated);
        books.push(validated);
      }
    }
  }

  const pdfMap = new Map(snapshot.pdfFiles.map((p) => [p.id, p]));
  const pdfFiles: PdfFile[] = [];
  for (const pdf of bundle.pdfFiles) {
    const existing = pdfMap.get(pdf.id);
    if (!existing) {
      const validated = PdfFileSchema.parse(pdf);
      pdfMap.set(validated.id, validated);
      pdfFiles.push(validated);
      mergedEntities++;
    } else {
      const aliases = Array.from(new Set([...existing.aliases, ...pdf.aliases]));
      const projectIds = Array.from(new Set([...existing.projectIds, ...pdf.projectIds]));
      // Adopt incoming calibration (pageAnchors & missingBookPages) when incoming has a strictly
      // newer updatedAt; otherwise preserve recipient's existing calibration (backfilling if empty).
      const incomingCalibrationNewer = (pdf.updatedAt ?? 0) > (existing.updatedAt ?? 0);
      const pageAnchors = incomingCalibrationNewer
        ? pdf.pageAnchors
        : existing.pageAnchors && existing.pageAnchors.length > 0
          ? existing.pageAnchors
          : pdf.pageAnchors;
      const missingBookPages = incomingCalibrationNewer
        ? pdf.missingBookPages
        : existing.missingBookPages && existing.missingBookPages.length > 0
          ? existing.missingBookPages
          : pdf.missingBookPages;
      const mergedUpdatedAt = Math.max(existing.updatedAt ?? 0, pdf.updatedAt ?? 0) || undefined;
      const updated: PdfFile = PdfFileSchema.parse({
        ...pdf,
        ...existing,
        aliases,
        projectIds,
        pageAnchors,
        missingBookPages,
        ...(mergedUpdatedAt !== undefined ? { updatedAt: mergedUpdatedAt } : {}),
      });
      pdfMap.set(updated.id, updated);
      pdfFiles.push(updated);
      mergedEntities++;
    }
  }

  // Cross-device Song dedup: match by id first, then fall back to normalizedTitle
  const songMap = new Map(snapshot.songs.map((s) => [s.id, s]));
  const songByNormTitle = new Map<string, Song>();
  for (const s of snapshot.songs) {
    const norm = s.normalizedTitle || normalizeTitle(s.title);
    if (norm && !songByNormTitle.has(norm)) {
      songByNormTitle.set(norm, s);
    }
  }
  const songIdRemap = new Map<string, string>();
  const songsToPutMap = new Map<string, Song>();

  for (const song of bundle.songs) {
    const norm = song.normalizedTitle || normalizeTitle(song.title);
    let existing = songMap.get(song.id);
    let matchedByTitle = false;

    if (!existing && norm) {
      const byTitle = songByNormTitle.get(norm);
      if (byTitle) {
        existing = byTitle;
        matchedByTitle = true;
        songIdRemap.set(song.id, byTitle.id);
      }
    }

    if (!existing) {
      const validated = SongSchema.parse(song);
      songMap.set(validated.id, validated);
      if (norm) {
        songByNormTitle.set(norm, validated);
      }
      songsToPutMap.set(validated.id, validated);
      mergedEntities++;
    } else {
      const mergedAliases = Array.from(
        new Set([
          ...(existing.aliases ?? []),
          ...(song.aliases ?? []),
          ...(matchedByTitle && song.title !== existing.title ? [song.title] : []),
        ]),
      );
      const mergedTags = Array.from(new Set([...(existing.tags ?? []), ...(song.tags ?? [])]));
      if (song.updatedAt >= existing.updatedAt) {
        const validated = SongSchema.parse({
          ...existing,
          ...song,
          id: existing.id,
          composer: song.composer || existing.composer,
          lyricist: song.lyricist || existing.lyricist,
          year: song.year ?? existing.year,
          copyrightStatus: song.copyrightStatus ?? existing.copyrightStatus,
          aliases: mergedAliases,
          tags: mergedTags,
        });
        songMap.set(validated.id, validated);
        if (norm) {
          songByNormTitle.set(norm, validated);
        }
        songsToPutMap.set(validated.id, validated);
        mergedEntities++;
      } else {
        const needsMetadataBackfill =
          mergedAliases.length > (existing.aliases ?? []).length ||
          mergedTags.length > (existing.tags ?? []).length ||
          (!existing.composer && Boolean(song.composer)) ||
          (!existing.lyricist && Boolean(song.lyricist)) ||
          (existing.year === undefined && song.year !== undefined);
        if (needsMetadataBackfill) {
          const validated = SongSchema.parse({
            ...existing,
            composer: existing.composer || song.composer,
            lyricist: existing.lyricist || song.lyricist,
            year: existing.year ?? song.year,
            copyrightStatus: existing.copyrightStatus ?? song.copyrightStatus,
            aliases: mergedAliases,
            tags: mergedTags,
          });
          songMap.set(validated.id, validated);
          if (norm) {
            songByNormTitle.set(norm, validated);
          }
          songsToPutMap.set(validated.id, validated);
        }
      }
    }
  }

  // Cross-device Book/iReal & Standalone PDF Chart dedup + projectIds union
  const chartMap = new Map(snapshot.charts.map((c) => [c.id, c]));
  const bookChartKeyMap = new Map<string, Chart>();
  const standaloneChartKeyMap = new Map<string, Chart>();
  const makeBookChartKey = (c: {
    bookId: string;
    songId: string;
    bookPage?: number;
    chordChart?: { sourceFormat: string };
  }) => `${c.bookId}::${c.songId}::${c.bookPage ?? 0}::${c.chordChart?.sourceFormat ?? 'pdf'}`;
  const makeStandaloneChartKey = (c: {
    songId: string;
    pdfId: string;
    writtenFor?: string;
    pdfStartPage?: number;
  }) => `${c.songId}::${c.pdfId}::${c.writtenFor ?? ''}::${c.pdfStartPage ?? 0}`;

  for (const c of snapshot.charts) {
    if (c.bookId) {
      bookChartKeyMap.set(
        makeBookChartKey({
          bookId: c.bookId,
          songId: c.songId,
          bookPage: c.bookPage,
          chordChart: c.chordChart,
        }),
        c,
      );
    } else if (c.pdfId) {
      standaloneChartKeyMap.set(
        makeStandaloneChartKey({
          songId: c.songId,
          pdfId: c.pdfId,
          writtenFor: c.writtenFor,
          pdfStartPage: c.pdfStartPage,
        }),
        c,
      );
    }
  }

  const chartIdRemap = new Map<string, string>();
  const chartsToPutMap = new Map<string, Chart>();

  for (const chart of bundle.charts) {
    const remappedSongId = songIdRemap.get(chart.songId) ?? chart.songId;
    let existing = chartMap.get(chart.id);

    if (!existing && chart.bookId) {
      const key = makeBookChartKey({
        bookId: chart.bookId,
        songId: remappedSongId,
        bookPage: chart.bookPage,
        chordChart: chart.chordChart,
      });
      const byBookKey = bookChartKeyMap.get(key);
      if (byBookKey) {
        existing = byBookKey;
        chartIdRemap.set(chart.id, byBookKey.id);
      }
    } else if (!existing && !chart.bookId && chart.pdfId) {
      const key = makeStandaloneChartKey({
        songId: remappedSongId,
        pdfId: chart.pdfId,
        writtenFor: chart.writtenFor,
        pdfStartPage: chart.pdfStartPage,
      });
      const byStandaloneKey = standaloneChartKeyMap.get(key);
      if (byStandaloneKey) {
        existing = byStandaloneKey;
        chartIdRemap.set(chart.id, byStandaloneKey.id);
      }
    }

    if (!existing) {
      const validated = ChartSchema.parse({
        ...chart,
        songId: remappedSongId,
      });
      chartMap.set(validated.id, validated);
      if (validated.bookId) {
        bookChartKeyMap.set(
          makeBookChartKey({
            bookId: validated.bookId,
            songId: validated.songId,
            bookPage: validated.bookPage,
            chordChart: validated.chordChart,
          }),
          validated,
        );
      } else if (validated.pdfId) {
        standaloneChartKeyMap.set(
          makeStandaloneChartKey({
            songId: validated.songId,
            pdfId: validated.pdfId,
            writtenFor: validated.writtenFor,
            pdfStartPage: validated.pdfStartPage,
          }),
          validated,
        );
      }
      chartsToPutMap.set(validated.id, validated);
      mergedEntities++;
    } else {
      const mergedProjectIds = Array.from(
        new Set([...(existing.projectIds ?? []), ...(chart.projectIds ?? [])]),
      );
      const mergedTags = Array.from(new Set([...(existing.tags ?? []), ...(chart.tags ?? [])]));
      const supersededPdfHashes = Array.from(
        new Set([...(existing.supersededPdfHashes ?? []), ...(chart.supersededPdfHashes ?? [])]),
      );
      if (chart.updatedAt >= existing.updatedAt) {
        const updated: Chart = ChartSchema.parse({
          ...chart,
          id: existing.id,
          songId: remappedSongId,
          key: chart.key ?? existing.key,
          label: chart.label || existing.label,
          writtenFor: chart.writtenFor ?? existing.writtenFor,
          tags: mergedTags,
          projectIds: mergedProjectIds,
          supersededPdfHashes,
        });
        chartMap.set(updated.id, updated);
        if (updated.bookId) {
          bookChartKeyMap.set(
            makeBookChartKey({
              bookId: updated.bookId,
              songId: updated.songId,
              bookPage: updated.bookPage,
              chordChart: updated.chordChart,
            }),
            updated,
          );
        }
        chartsToPutMap.set(updated.id, updated);
        mergedEntities++;
      } else {
        const needsChartBackfill =
          mergedProjectIds.length > (existing.projectIds ?? []).length ||
          mergedTags.length > (existing.tags ?? []).length ||
          supersededPdfHashes.length > (existing.supersededPdfHashes ?? []).length ||
          (!existing.key && Boolean(chart.key)) ||
          (!existing.label && Boolean(chart.label)) ||
          (!existing.writtenFor && Boolean(chart.writtenFor));
        if (needsChartBackfill) {
          const updated: Chart = ChartSchema.parse({
            ...existing,
            key: existing.key ?? chart.key,
            label: existing.label || chart.label,
            writtenFor: existing.writtenFor ?? chart.writtenFor,
            tags: mergedTags,
            projectIds: mergedProjectIds,
            supersededPdfHashes,
          });
          chartMap.set(updated.id, updated);
          chartsToPutMap.set(updated.id, updated);
        }
      }
    }
  }

  const setlistMap = new Map(snapshot.setlists.map((s) => [s.id, s]));
  const setlists: Setlist[] = [];
  for (const setlist of bundle.setlists) {
    const existing = setlistMap.get(setlist.id);
    if (!existing || setlist.updatedAt >= existing.updatedAt) {
      const remappedItems = setlist.items.map((item) => {
        if (item.kind === 'chart') {
          const remappedChartId = chartIdRemap.get(item.chartId) ?? item.chartId;
          return remappedChartId === item.chartId ? item : { ...item, chartId: remappedChartId };
        }
        if (item.kind === 'placeholder' && item.songId) {
          const remappedSongId = songIdRemap.get(item.songId) ?? item.songId;
          return remappedSongId === item.songId ? item : { ...item, songId: remappedSongId };
        }
        return item;
      });
      const validated = SetlistSchema.parse({
        ...setlist,
        items: remappedItems,
      });
      setlistMap.set(validated.id, validated);
      setlists.push(validated);
      mergedEntities++;
    }
  }

  const audioTrackMap = new Map(snapshot.audioTracks.map((t) => [t.id, t]));
  const audioTracks: AudioTrack[] = [];
  for (const track of bundle.audioTracks) {
    const existing = audioTrackMap.get(track.id);
    if (!existing) {
      const remappedSongId = track.songId
        ? (songIdRemap.get(track.songId) ?? track.songId)
        : undefined;
      const remappedChartId = track.chartId
        ? (chartIdRemap.get(track.chartId) ?? track.chartId)
        : undefined;
      const validated = AudioTrackSchema.parse({
        ...track,
        ...(remappedSongId !== undefined ? { songId: remappedSongId } : {}),
        ...(remappedChartId !== undefined ? { chartId: remappedChartId } : {}),
      });
      audioTrackMap.set(validated.id, validated);
      audioTracks.push(validated);
      mergedEntities++;
    }
  }

  const annotationMap = new Map(snapshot.annotations.map((a) => [a.id, a]));
  const annotations: PageAnnotation[] = [];
  for (const annotation of bundle.annotations) {
    const existing = annotationMap.get(annotation.id);
    if (!existing || annotation.updatedAt >= existing.updatedAt) {
      const remappedChartId = chartIdRemap.get(annotation.chartId) ?? annotation.chartId;
      const validated = PageAnnotationSchema.parse({
        ...annotation,
        chartId: remappedChartId,
      });
      annotationMap.set(validated.id, validated);
      annotations.push(validated);
      mergedEntities++;
    }
  }

  const settings =
    bundle.settings && (!snapshot.settings || options.overwriteSettings)
      ? AppSettingsSchema.parse({
          ...bundle.settings,
          id: 'app',
        })
      : null;
  if (settings) {
    mergedEntities++;
  }

  return {
    projects,
    books,
    pdfFiles,
    songs: Array.from(songsToPutMap.values()),
    charts: Array.from(chartsToPutMap.values()),
    setlists,
    audioTracks,
    annotations,
    settings,
    mergedEntities,
    songIdRemap,
    chartIdRemap,
  };
}
