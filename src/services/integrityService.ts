import {
  AppSettingsSchema,
  AudioTrackSchema,
  BookSchema,
  ChartSchema,
  PdfFileSchema,
  SetlistSchema,
} from '../model/schemas';
import type {
  AudioTrack,
  Book,
  Chart,
  PdfFile,
  Setlist,
  SetlistItem,
  SetlistPlaceholderItem,
  Song,
} from '../model/types';
import {
  AutoBlobStore,
  type BlobStore,
  blobStore as defaultBlobStore,
  IdbBlobStore,
  isOpfsSupported,
  OpfsBlobStore,
} from '../storage/blobStore';
import { db as defaultDb, type HipFolioDb } from '../storage/db';
import { withLibrary } from '../storage/libraryRepository';
import { removeSelectedBlob, withBlobMutationLock } from '../storage/restoreObjectCatalog';

async function deleteOrphanBlobs(
  hashes: string[],
  db: HipFolioDb,
  blobStore: BlobStore,
): Promise<number> {
  let deleted = 0;
  const opfs = new OpfsBlobStore();
  const idb = new IdbBlobStore(db);
  for (const hash of hashes) {
    try {
      await withBlobMutationLock(async () => {
        // Another import or restore may have published this hash after the
        // deletion transaction committed, possibly into a different bank.
        const referenced = await withLibrary(
          db,
          'r',
          ['pdfFiles', 'charts'],
          async (tables) =>
            Boolean(await tables.pdfFiles.get(hash)) ||
            (await tables.charts.where('pdfId').equals(hash).count()) > 0,
        );
        if (referenced) return;

        const existed = await blobStore.has(hash);
        if (blobStore instanceof AutoBlobStore) {
          // Mirror AutoBlobStore.delete without reacquiring the mutation lock.
          // Private payloads are reclaimed by catalog GC, not by logical delete.
          await removeSelectedBlob(hash, { db });
          if (await isOpfsSupported()) await opfs.deleteUnlocked(hash);
          await idb.deleteUnlocked(hash);
        } else if (blobStore instanceof IdbBlobStore || blobStore instanceof OpfsBlobStore) {
          await blobStore.deleteUnlocked(hash);
        } else {
          await blobStore.delete(hash);
        }
        if (existed) deleted++;
      });
    } catch {
      // Best effort: do not fail an already committed metadata deletion.
    }
  }
  return deleted;
}

export interface DeleteChartsResult {
  deletedCharts: number;
  convertedSetlistItems: number;
  deletedSongs: number;
  deletedAnnotations: number;
  deletedBlobs: number;
}

export interface DeleteSetlistResult {
  deletedSetlist: boolean;
  deletedPdfs: number;
  deletedCharts: number;
  deletedSongs: number;
  deletedAnnotations: number;
  deletedBlobs: number;
}

export interface IntegrityRepairReport {
  prunedPreferredBooks: number;
  prunedProjectRefs: number;
  repairedSetlistItems: number;
  clearedDanglingRefs: number;
  deletedOrphanAnnotations: number;
  deletedOrphanSongs: number;
}

/**
 * Atomically deletes the specified charts and cleans up all dependent references:
 * - Converts `SetlistChartItem` slots referencing deleted charts into `SetlistPlaceholderItem`s.
 * - Deletes `PageAnnotation` rows tied to deleted charts.
 * - Updates or deletes `AudioTrack` rows tied to deleted charts / orphaned songs.
 * - Deletes orphaned `Song` rows that have 0 remaining charts and 0 setlist placeholder references.
 * - Deletes orphaned standalone `PdfFile` rows (with `!bookId` and 0 remaining chart references)
 *   and removes their blobs from `targetBlobStore` after the transaction commits.
 */
export async function deleteChartsAtomically(
  chartIds: string[],
  targetDb: HipFolioDb = defaultDb,
  targetBlobStore: BlobStore = defaultBlobStore,
): Promise<DeleteChartsResult> {
  const { result } = await deleteChartsOrPacket(chartIds, targetDb, targetBlobStore);
  return result;
}

async function deleteChartsOrPacket(
  selection: string[] | { packetPdfId: string },
  targetDb: HipFolioDb,
  targetBlobStore: BlobStore,
): Promise<{ result: DeleteChartsResult; deletedPdf: boolean }> {
  const chartIds = Array.isArray(selection) ? Array.from(new Set(selection)) : undefined;
  const packetPdfId = Array.isArray(selection) ? undefined : selection.packetPdfId;
  if (chartIds?.length === 0) {
    return {
      result: {
        deletedCharts: 0,
        convertedSetlistItems: 0,
        deletedSongs: 0,
        deletedAnnotations: 0,
        deletedBlobs: 0,
      },
      deletedPdf: false,
    };
  }

  let deletedCharts = 0;
  let convertedSetlistItems = 0;
  let deletedSongs = 0;
  let deletedAnnotations = 0;
  const orphanBlobHashes: string[] = [];

  await withLibrary(
    targetDb,
    'rw',
    ['charts', 'songs', 'setlists', 'annotations', 'audioTracks', 'pdfFiles'],
    async (tables) => {
      async function deleteOrphanPdf(pdfId: string): Promise<void> {
        const pdf = await tables.pdfFiles.get(pdfId);
        if (!pdf || pdf.bookId || (await tables.charts.where('pdfId').equals(pdfId).count()))
          return;
        await tables.pdfFiles.delete(pdfId);
        orphanBlobHashes.push(pdfId);
      }

      let targetCharts: Chart[];
      if (packetPdfId !== undefined) {
        const packet = await tables.pdfFiles.get(packetPdfId);
        if (packet?.kind !== 'flattened-setlist' || packet.bookId) return;
        targetCharts = await tables.charts
          .where('pdfId')
          .equals(packetPdfId)
          .filter((c) => !c.bookId)
          .toArray();
      } else {
        const loadedCharts = await tables.charts.bulkGet(chartIds ?? []);
        targetCharts = loadedCharts.filter((c): c is Chart => Boolean(c));
      }
      if (targetCharts.length === 0) {
        if (packetPdfId !== undefined) await deleteOrphanPdf(packetPdfId);
        return;
      }

      const deletedChartIds = targetCharts.map((c) => c.id);
      const deletedChartIdSet = new Set(deletedChartIds);
      const chartById = new Map<string, Chart>(targetCharts.map((c) => [c.id, c]));

      const affectedSongIds = Array.from(new Set(targetCharts.map((c) => c.songId)));
      const loadedSongs =
        affectedSongIds.length > 0 ? await tables.songs.bulkGet(affectedSongIds) : [];
      const songById = new Map<string, Song>();
      for (const song of loadedSongs) {
        if (song) {
          songById.set(song.id, song);
        }
      }

      // Determine which affected songs survive (either via another chart or an existing placeholder)
      const remainingChartsForSongs =
        affectedSongIds.length > 0
          ? (await tables.charts.where('songId').anyOf(affectedSongIds).toArray()).filter(
              (c) => !deletedChartIdSet.has(c.id),
            )
          : [];
      const survivingSongIds = new Set<string>(remainingChartsForSongs.map((c) => c.songId));

      const allSetlists = await tables.setlists.toArray();
      for (const setlist of allSetlists) {
        for (const item of setlist.items) {
          if (item.kind === 'placeholder' && item.songId) {
            survivingSongIds.add(item.songId);
          }
        }
      }

      // Convert any SetlistChartItem referencing a deleted chart into a SetlistPlaceholderItem
      const now = Date.now();
      const setlistsToUpdate: Setlist[] = [];
      for (const setlist of allSetlists) {
        let modified = false;
        const nextItems: SetlistItem[] = setlist.items.map((item) => {
          if (item.kind === 'chart' && deletedChartIdSet.has(item.chartId)) {
            modified = true;
            convertedSetlistItems++;
            const chart = chartById.get(item.chartId);
            const song = chart ? songById.get(chart.songId) : undefined;
            const title = song?.title || chart?.label || '(Deleted Chart)';
            const key = item.targetKey ?? chart?.key;
            const placeholder: SetlistPlaceholderItem = {
              id: item.id,
              kind: 'placeholder',
              title,
              ...(chart && survivingSongIds.has(chart.songId) ? { songId: chart.songId } : {}),
              ...(key ? { key } : {}),
              ...(item.tempo ? { tempo: item.tempo } : {}),
              ...(item.note ? { note: item.note } : {}),
            };
            return placeholder;
          }
          return item;
        });

        if (modified) {
          setlistsToUpdate.push(
            SetlistSchema.parse({
              ...setlist,
              items: nextItems,
              updatedAt: now,
            }),
          );
        }
      }
      if (setlistsToUpdate.length > 0) {
        await tables.setlists.bulkPut(setlistsToUpdate);
      }

      // Delete annotations tied to deleted charts
      const chartAnnotations = await tables.annotations
        .where('chartId')
        .anyOf(deletedChartIds)
        .toArray();
      if (chartAnnotations.length > 0) {
        await tables.annotations.bulkDelete(chartAnnotations.map((a) => a.id));
        deletedAnnotations = chartAnnotations.length;
      }

      // Orphaned songs (0 remaining charts and 0 existing placeholder references)
      const orphanSongIds = affectedSongIds.filter((id) => !survivingSongIds.has(id));
      const orphanSongIdSet = new Set(orphanSongIds);

      // Update or delete audio tracks tied to deleted charts or orphaned songs
      const chartTracks = await tables.audioTracks
        .where('chartId')
        .anyOf(deletedChartIds)
        .toArray();
      const songTracks =
        orphanSongIds.length > 0
          ? await tables.audioTracks.where('songId').anyOf(orphanSongIds).toArray()
          : [];

      const trackIdsToDelete = new Set<string>();
      const tracksToUpdate: AudioTrack[] = [];

      for (const track of songTracks) {
        trackIdsToDelete.add(track.id);
      }
      for (const track of chartTracks) {
        if (trackIdsToDelete.has(track.id)) continue;
        if (!track.songId || orphanSongIdSet.has(track.songId)) {
          trackIdsToDelete.add(track.id);
        } else {
          tracksToUpdate.push(
            AudioTrackSchema.parse({
              ...track,
              chartId: undefined,
            }),
          );
        }
      }

      if (trackIdsToDelete.size > 0) {
        await tables.audioTracks.bulkDelete(Array.from(trackIdsToDelete));
      }
      if (tracksToUpdate.length > 0) {
        await tables.audioTracks.bulkPut(tracksToUpdate);
      }

      // Delete the charts
      await tables.charts.bulkDelete(deletedChartIds);
      deletedCharts = deletedChartIds.length;

      // Delete orphaned songs
      if (orphanSongIds.length > 0) {
        await tables.songs.bulkDelete(orphanSongIds);
        deletedSongs = orphanSongIds.length;
      }

      // Clean up orphaned standalone PdfFiles (where !bookId and 0 remaining charts reference pdfId)
      const candidatePdfIds = Array.from(
        new Set(
          targetCharts
            .filter((c): c is Chart & { pdfId: string } => !c.bookId && Boolean(c.pdfId))
            .map((c) => c.pdfId),
        ),
      );

      for (const pdfId of candidatePdfIds) await deleteOrphanPdf(pdfId);
    },
  );

  const deletedBlobs = await deleteOrphanBlobs(orphanBlobHashes, targetDb, targetBlobStore);

  return {
    result: {
      deletedCharts,
      convertedSetlistItems,
      deletedSongs,
      deletedAnnotations,
      deletedBlobs,
    },
    deletedPdf: packetPdfId !== undefined && orphanBlobHashes.includes(packetPdfId),
  };
}

/**
 * Atomically deletes a Project and removes its ID from all Charts, Books, PdfFiles, and Setlists.
 * Preserves all charts, books, PDFs, and setlists (only removes project membership).
 */
export async function deleteProjectAtomically(
  projectId: string,
  targetDb: HipFolioDb = defaultDb,
): Promise<{
  deleted: boolean;
  updatedCharts: number;
  updatedBooks: number;
  updatedSetlists: number;
}> {
  let deleted = false;
  let updatedCharts = 0;
  let updatedBooks = 0;
  let updatedSetlists = 0;

  await withLibrary(
    targetDb,
    'rw',
    ['projects', 'charts', 'books', 'pdfFiles', 'setlists', 'audioTracks'],
    async (tables) => {
      const existing = await tables.projects.get(projectId);
      if (!existing) return;

      const now = Date.now();
      const [allCharts, allBooks, allPdfs, allSetlists, allTracks] = await Promise.all([
        tables.charts.toArray(),
        tables.books.toArray(),
        tables.pdfFiles.toArray(),
        tables.setlists.toArray(),
        tables.audioTracks.toArray(),
      ]);

      const chartsToUpdate: Chart[] = [];
      for (const c of allCharts) {
        if (c.projectIds.includes(projectId)) {
          chartsToUpdate.push(
            ChartSchema.parse({
              ...c,
              projectIds: c.projectIds.filter((pid) => pid !== projectId),
              updatedAt: now,
            }),
          );
        }
      }
      if (chartsToUpdate.length > 0) {
        await tables.charts.bulkPut(chartsToUpdate);
        updatedCharts = chartsToUpdate.length;
      }

      const booksToUpdate: Book[] = [];
      for (const b of allBooks) {
        if (b.projectIds.includes(projectId)) {
          booksToUpdate.push(
            BookSchema.parse({
              ...b,
              projectIds: b.projectIds.filter((pid) => pid !== projectId),
              updatedAt: now,
            }),
          );
        }
      }
      if (booksToUpdate.length > 0) {
        await tables.books.bulkPut(booksToUpdate);
        updatedBooks = booksToUpdate.length;
      }

      const pdfsToUpdate: PdfFile[] = [];
      for (const p of allPdfs) {
        if (p.projectIds.includes(projectId)) {
          pdfsToUpdate.push(
            PdfFileSchema.parse({
              ...p,
              projectIds: p.projectIds.filter((pid) => pid !== projectId),
            }),
          );
        }
      }
      if (pdfsToUpdate.length > 0) {
        await tables.pdfFiles.bulkPut(pdfsToUpdate);
      }

      const setlistsToUpdate: Setlist[] = [];
      for (const s of allSetlists) {
        if (s.projectId === projectId) {
          const { projectId: _removed, ...rest } = s;
          setlistsToUpdate.push(SetlistSchema.parse({ ...rest, updatedAt: now }));
        }
      }
      if (setlistsToUpdate.length > 0) {
        await tables.setlists.bulkPut(setlistsToUpdate);
        updatedSetlists = setlistsToUpdate.length;
      }

      const tracksToUpdate: AudioTrack[] = [];
      for (const t of allTracks) {
        if (t.projectIds.includes(projectId)) {
          tracksToUpdate.push(
            AudioTrackSchema.parse({
              ...t,
              projectIds: t.projectIds.filter((pid) => pid !== projectId),
            }),
          );
        }
      }
      if (tracksToUpdate.length > 0) {
        await tables.audioTracks.bulkPut(tracksToUpdate);
      }

      await tables.projects.delete(projectId);
      deleted = true;
    },
  );

  return { deleted, updatedCharts, updatedBooks, updatedSetlists };
}

/**
 * Atomically deletes a setlist and optionally removes exclusive flattened-setlist PDFs
 * (or unowned standalone PDFs not referenced by any other setlist and with `projectIds.length === 0`).
 * Never silently deletes library/project-owned standalone PDFs or fakebooks.
 */
export async function deleteSetlistAtomically(
  setlistId: string,
  options?: { deleteExclusiveFlattenedPdfs?: boolean },
  targetDb: HipFolioDb = defaultDb,
  targetBlobStore: BlobStore = defaultBlobStore,
): Promise<DeleteSetlistResult> {
  let deletedSetlist = false;
  let deletedPdfs = 0;
  let deletedCharts = 0;
  let deletedSongs = 0;
  let deletedAnnotations = 0;
  const orphanBlobHashes: string[] = [];

  await withLibrary(
    targetDb,
    'rw',
    ['setlists', 'charts', 'pdfFiles', 'songs', 'annotations', 'audioTracks'],
    async (tables) => {
      const setlist = await tables.setlists.get(setlistId);
      if (!setlist) {
        return;
      }

      await tables.setlists.delete(setlistId);
      deletedSetlist = true;

      if (!options?.deleteExclusiveFlattenedPdfs) {
        return;
      }

      const setlistChartIds = new Set<string>();
      for (const item of setlist.items) {
        if (item.kind === 'chart') {
          setlistChartIds.add(item.chartId);
        }
      }

      const [otherSetlists, allCharts, allPdfFiles] = await Promise.all([
        tables.setlists.toArray(),
        tables.charts.toArray(),
        tables.pdfFiles.toArray(),
      ]);

      const chartById = new Map<string, Chart>(allCharts.map((c) => [c.id, c]));

      // Candidate PDFs: referenced by standalone/flattened charts in this setlist OR explicitly owned by it
      const candidatePdfIds = new Set<string>();
      for (const chartId of setlistChartIds) {
        const chart = chartById.get(chartId);
        if (chart && !chart.bookId && chart.pdfId) {
          candidatePdfIds.add(chart.pdfId);
        }
      }
      for (const pdf of allPdfFiles) {
        if (pdf.kind === 'flattened-setlist' && pdf.ownerSetlistId === setlistId && !pdf.bookId) {
          candidatePdfIds.add(pdf.id);
        }
      }
      if (candidatePdfIds.size === 0) {
        return;
      }

      // Exclude any PDF referenced by another setlist
      for (const other of otherSetlists) {
        for (const item of other.items) {
          if (item.kind === 'chart') {
            const otherChart = chartById.get(item.chartId);
            if (otherChart?.pdfId) {
              candidatePdfIds.delete(otherChart.pdfId);
            }
          }
        }
      }
      if (candidatePdfIds.size === 0) {
        return;
      }

      const candidatePdfs = await tables.pdfFiles.bulkGet(Array.from(candidatePdfIds));
      const eligiblePdfIds = new Set<string>();

      for (const pdf of candidatePdfs) {
        if (!pdf || pdf.bookId) continue;
        const pdfCharts = allCharts.filter((c) => c.pdfId === pdf.id);
        if (pdfCharts.some((c) => Boolean(c.bookId))) continue;

        if (pdf.kind === 'flattened-setlist') {
          eligiblePdfIds.add(pdf.id);
        } else if (
          pdf.kind === 'standalone' &&
          pdf.projectIds.length === 0 &&
          pdfCharts.every((c) => c.projectIds.length === 0)
        ) {
          eligiblePdfIds.add(pdf.id);
        }
      }

      if (eligiblePdfIds.size === 0) {
        return;
      }

      const chartsToDelete = allCharts.filter(
        (c) => !c.bookId && c.pdfId != null && eligiblePdfIds.has(c.pdfId),
      );
      const deletedChartIds = chartsToDelete.map((c) => c.id);
      const deletedChartIdSet = new Set(deletedChartIds);
      const affectedSongIds = Array.from(new Set(chartsToDelete.map((c) => c.songId)));

      // Determine surviving songs (other charts or placeholders in other setlists)
      const survivingSongIds = new Set<string>();
      for (const chart of allCharts) {
        if (!deletedChartIdSet.has(chart.id)) {
          survivingSongIds.add(chart.songId);
        }
      }
      for (const other of otherSetlists) {
        for (const item of other.items) {
          if (item.kind === 'placeholder' && item.songId) {
            survivingSongIds.add(item.songId);
          }
        }
      }

      const orphanSongIds = affectedSongIds.filter((id) => !survivingSongIds.has(id));
      const orphanSongIdSet = new Set(orphanSongIds);

      // Delete annotations for deleted charts
      if (deletedChartIds.length > 0) {
        const chartAnnotations = await tables.annotations
          .where('chartId')
          .anyOf(deletedChartIds)
          .toArray();
        if (chartAnnotations.length > 0) {
          await tables.annotations.bulkDelete(chartAnnotations.map((a) => a.id));
          deletedAnnotations = chartAnnotations.length;
        }
      }

      // Clean up audioTracks
      const chartTracks =
        deletedChartIds.length > 0
          ? await tables.audioTracks.where('chartId').anyOf(deletedChartIds).toArray()
          : [];
      const songTracks =
        orphanSongIds.length > 0
          ? await tables.audioTracks.where('songId').anyOf(orphanSongIds).toArray()
          : [];

      const trackIdsToDelete = new Set<string>(songTracks.map((t) => t.id));
      const tracksToUpdate: AudioTrack[] = [];

      for (const track of chartTracks) {
        if (trackIdsToDelete.has(track.id)) continue;
        if (!track.songId || orphanSongIdSet.has(track.songId)) {
          trackIdsToDelete.add(track.id);
        } else {
          tracksToUpdate.push(
            AudioTrackSchema.parse({
              ...track,
              chartId: undefined,
            }),
          );
        }
      }

      if (trackIdsToDelete.size > 0) {
        await tables.audioTracks.bulkDelete(Array.from(trackIdsToDelete));
      }
      if (tracksToUpdate.length > 0) {
        await tables.audioTracks.bulkPut(tracksToUpdate);
      }

      // Delete charts, pdfFiles, and orphan songs
      if (deletedChartIds.length > 0) {
        await tables.charts.bulkDelete(deletedChartIds);
        deletedCharts = deletedChartIds.length;
      }

      const eligiblePdfIdList = Array.from(eligiblePdfIds);
      await tables.pdfFiles.bulkDelete(eligiblePdfIdList);
      deletedPdfs = eligiblePdfIdList.length;
      orphanBlobHashes.push(...eligiblePdfIdList);

      if (orphanSongIds.length > 0) {
        await tables.songs.bulkDelete(orphanSongIds);
        deletedSongs = orphanSongIds.length;
      }
    },
  );

  const deletedBlobs = await deleteOrphanBlobs(orphanBlobHashes, targetDb, targetBlobStore);

  return {
    deletedSetlist,
    deletedPdfs,
    deletedCharts,
    deletedSongs,
    deletedAnnotations,
    deletedBlobs,
  };
}

/**
 * Atomically deletes an imported flattened-setlist PDF packet, its exclusive charts,
 * its binary blob, and any resulting orphaned songs (cleaning up dangling chart refs in setlists).
 */
export async function deleteFlattenedPacketAtomically(
  pdfId: string,
  targetDb: HipFolioDb = defaultDb,
  targetBlobStore: BlobStore = defaultBlobStore,
): Promise<{ deletedCharts: number; deletedSongs: number; deletedPdf: boolean }> {
  const { result, deletedPdf } = await deleteChartsOrPacket(
    { packetPdfId: pdfId },
    targetDb,
    targetBlobStore,
  );
  return { deletedCharts: result.deletedCharts, deletedSongs: result.deletedSongs, deletedPdf };
}

/**
 * Scans the database in a single atomic transaction and repairs dangling references and orphans:
 * - Prunes stale `bookId`s from `AppSettings` (`id: 'app'`) `preferredBookIds`.
 * - Prunes stale `projectId`s from `books`, `charts`, `pdfFiles`, `setlists`, and `audioTracks`.
 * - Converts any `SetlistChartItem` whose `chartId` does not exist into a `placeholder` (`title: '(Missing Chart)'`).
 * - Clears dangling `SetlistPlaceholderItem.songId`, `PdfFile.bookId`, and `AudioTrack.chartId` / `songId`.
 * - Deletes orphaned `PageAnnotation` rows (missing `chartId`).
 * - Deletes orphaned `Song` rows with 0 charts and 0 setlist placeholder references.
 */
export async function repairDatabaseIntegrity(
  targetDb: HipFolioDb = defaultDb,
): Promise<IntegrityRepairReport> {
  const report: IntegrityRepairReport = {
    prunedPreferredBooks: 0,
    prunedProjectRefs: 0,
    repairedSetlistItems: 0,
    clearedDanglingRefs: 0,
    deletedOrphanAnnotations: 0,
    deletedOrphanSongs: 0,
  };

  await withLibrary(
    targetDb,
    'rw',
    [
      'books',
      'pdfFiles',
      'songs',
      'charts',
      'projects',
      'setlists',
      'annotations',
      'audioTracks',
      'settings',
    ],
    async (tables) => {
      const [
        books,
        pdfFiles,
        songs,
        charts,
        projects,
        setlists,
        annotations,
        audioTracks,
        appSettings,
      ] = await Promise.all([
        tables.books.toArray(),
        tables.pdfFiles.toArray(),
        tables.songs.toArray(),
        tables.charts.toArray(),
        tables.projects.toArray(),
        tables.setlists.toArray(),
        tables.annotations.toArray(),
        tables.audioTracks.toArray(),
        tables.settings.get('app'),
      ]);

      const validBookIds = new Set(books.map((b) => b.id));
      const validProjectIds = new Set(projects.map((p) => p.id));
      const validSongIds = new Set(songs.map((s) => s.id));
      const validChartIds = new Set(charts.map((c) => c.id));
      const now = Date.now();

      // 1. Prune stale preferredBookIds from AppSettings ('app')
      if (appSettings && Array.isArray(appSettings.preferredBookIds)) {
        const filtered = appSettings.preferredBookIds.filter((id) => validBookIds.has(id));
        const removed = appSettings.preferredBookIds.length - filtered.length;
        if (removed > 0) {
          report.prunedPreferredBooks += removed;
          await tables.settings.put(
            AppSettingsSchema.parse({
              ...appSettings,
              id: 'app',
              preferredBookIds: filtered,
            }),
          );
        }
      }

      // 2. Prune stale projectIds from books
      const booksToUpdate: Book[] = [];
      for (const book of books) {
        const filtered = book.projectIds.filter((pid) => validProjectIds.has(pid));
        const removed = book.projectIds.length - filtered.length;
        if (removed > 0) {
          report.prunedProjectRefs += removed;
          booksToUpdate.push(
            BookSchema.parse({
              ...book,
              projectIds: filtered,
              updatedAt: now,
            }),
          );
        }
      }
      if (booksToUpdate.length > 0) {
        await tables.books.bulkPut(booksToUpdate);
      }

      // 3. Prune stale projectIds from charts
      const chartsToUpdate: Chart[] = [];
      for (const chart of charts) {
        const filtered = chart.projectIds.filter((pid) => validProjectIds.has(pid));
        const removed = chart.projectIds.length - filtered.length;
        if (removed > 0) {
          report.prunedProjectRefs += removed;
          chartsToUpdate.push(
            ChartSchema.parse({
              ...chart,
              projectIds: filtered,
              updatedAt: now,
            }),
          );
        }
      }
      if (chartsToUpdate.length > 0) {
        await tables.charts.bulkPut(chartsToUpdate);
      }

      // 4. Prune stale projectIds and dangling bookId from pdfFiles
      const pdfsToUpdate: PdfFile[] = [];
      for (const pdf of pdfFiles) {
        let modified = false;
        const filteredProjects = pdf.projectIds.filter((pid) => validProjectIds.has(pid));
        const removedProjects = pdf.projectIds.length - filteredProjects.length;
        if (removedProjects > 0) {
          report.prunedProjectRefs += removedProjects;
          modified = true;
        }

        let nextBookId = pdf.bookId;
        if (nextBookId && !validBookIds.has(nextBookId)) {
          nextBookId = undefined;
          report.clearedDanglingRefs++;
          modified = true;
        }

        if (modified) {
          pdfsToUpdate.push(
            PdfFileSchema.parse({
              ...pdf,
              projectIds: filteredProjects,
              bookId: nextBookId,
            }),
          );
        }
      }
      if (pdfsToUpdate.length > 0) {
        await tables.pdfFiles.bulkPut(pdfsToUpdate);
      }

      // 5. Repair setlists: stale projectId, missing chartId -> placeholder, dangling placeholder.songId
      const setlistsToUpdate: Setlist[] = [];
      const placeholderSongIds = new Set<string>();

      for (const setlist of setlists) {
        let modified = false;
        let nextProjectId = setlist.projectId;
        if (nextProjectId && !validProjectIds.has(nextProjectId)) {
          nextProjectId = undefined;
          report.prunedProjectRefs++;
          modified = true;
        }

        const nextItems: SetlistItem[] = setlist.items.map((item) => {
          if (item.kind === 'chart' && !validChartIds.has(item.chartId)) {
            report.repairedSetlistItems++;
            modified = true;
            const placeholder: SetlistPlaceholderItem = {
              id: item.id,
              kind: 'placeholder',
              title: '(Missing Chart)',
              ...(item.targetKey ? { key: item.targetKey } : {}),
              ...(item.tempo ? { tempo: item.tempo } : {}),
              ...(item.note ? { note: item.note } : {}),
            };
            return placeholder;
          }
          if (item.kind === 'placeholder') {
            if (item.songId && !validSongIds.has(item.songId)) {
              report.clearedDanglingRefs++;
              modified = true;
              const { songId: _removed, ...rest } = item;
              return rest;
            }
            if (item.songId) {
              placeholderSongIds.add(item.songId);
            }
          }
          return item;
        });

        if (modified) {
          setlistsToUpdate.push(
            SetlistSchema.parse({
              ...setlist,
              projectId: nextProjectId,
              items: nextItems,
              updatedAt: now,
            }),
          );
        }
      }
      if (setlistsToUpdate.length > 0) {
        await tables.setlists.bulkPut(setlistsToUpdate);
      }

      // 6. Clean up audioTracks stale projectIds and dangling chartId / songId
      const tracksToUpdate: AudioTrack[] = [];
      for (const track of audioTracks) {
        let modified = false;
        const filteredProjects = track.projectIds.filter((pid) => validProjectIds.has(pid));
        const removedProjects = track.projectIds.length - filteredProjects.length;
        if (removedProjects > 0) {
          report.prunedProjectRefs += removedProjects;
          modified = true;
        }

        let nextChartId = track.chartId;
        if (nextChartId && !validChartIds.has(nextChartId)) {
          nextChartId = undefined;
          report.clearedDanglingRefs++;
          modified = true;
        }

        let nextSongId = track.songId;
        if (nextSongId && !validSongIds.has(nextSongId)) {
          nextSongId = undefined;
          report.clearedDanglingRefs++;
          modified = true;
        }

        if (modified) {
          tracksToUpdate.push(
            AudioTrackSchema.parse({
              ...track,
              projectIds: filteredProjects,
              chartId: nextChartId,
              songId: nextSongId,
            }),
          );
        }
      }
      if (tracksToUpdate.length > 0) {
        await tables.audioTracks.bulkPut(tracksToUpdate);
      }

      // 7. Delete orphaned PageAnnotation rows (missing chartId)
      const orphanAnnotationIds = annotations
        .filter((a) => !validChartIds.has(a.chartId))
        .map((a) => a.id);
      if (orphanAnnotationIds.length > 0) {
        await tables.annotations.bulkDelete(orphanAnnotationIds);
        report.deletedOrphanAnnotations = orphanAnnotationIds.length;
      }

      // 8. Delete orphaned Song rows (0 charts and 0 setlist placeholder references)
      const chartSongIds = new Set(charts.map((c) => c.songId));
      const orphanSongIds = songs
        .filter((s) => !chartSongIds.has(s.id) && !placeholderSongIds.has(s.id))
        .map((s) => s.id);
      if (orphanSongIds.length > 0) {
        await tables.songs.bulkDelete(orphanSongIds);
        report.deletedOrphanSongs = orphanSongIds.length;
      }
    },
  );

  return report;
}

/**
 * Clears `projectIds` on a Book and all of its Charts in a single Dexie `rw` transaction.
 */
export async function clearBookProjectAssignments(
  bookId: string,
  db: HipFolioDb = defaultDb,
): Promise<{ updatedCharts: number }> {
  let updatedCharts = 0;
  const now = Date.now();

  await withLibrary(db, 'rw', ['books', 'charts'], async (tables) => {
    const book = await tables.books.get(bookId);
    if (book && book.projectIds.length > 0) {
      await tables.books.put(
        BookSchema.parse({
          ...book,
          projectIds: [],
          updatedAt: now,
        }),
      );
    }

    const bookCharts = await tables.charts.where('bookId').equals(bookId).toArray();
    const chartsToUpdate: Chart[] = [];
    for (const chart of bookCharts) {
      if (chart.projectIds.length > 0) {
        chartsToUpdate.push(
          ChartSchema.parse({
            ...chart,
            projectIds: [],
            updatedAt: now,
          }),
        );
      }
    }

    if (chartsToUpdate.length > 0) {
      await tables.charts.bulkPut(chartsToUpdate);
    }
    updatedCharts = chartsToUpdate.length;
  });

  return { updatedCharts };
}

/**
 * Deletes a Chord Book, all of its Charts, and any Songs that become orphaned
 * (preserving shared Songs that still have other charts or setlist placeholder references).
 * Atomically converts affected setlist chart slots into placeholders, deletes chart annotations,
 * updates/deletes audioTracks, and prunes `bookId` from `AppSettings.preferredBookIds`.
 */
export async function deleteChordBook(
  bookId: string,
  db: HipFolioDb = defaultDb,
): Promise<{
  deletedCharts: number;
  deletedOrphanSongs: number;
}> {
  let deletedCharts = 0;
  let deletedOrphanSongs = 0;

  await withLibrary(
    db,
    'rw',
    ['books', 'charts', 'songs', 'setlists', 'annotations', 'audioTracks', 'settings'],
    async (tables) => {
      const bookCharts = await tables.charts.where('bookId').equals(bookId).toArray();
      const deletedChartIds = bookCharts.map((c) => c.id);
      const deletedChartIdSet = new Set(deletedChartIds);
      const chartById = new Map<string, Chart>(bookCharts.map((c) => [c.id, c]));
      const affectedSongIds = Array.from(new Set(bookCharts.map((c) => c.songId)));

      const loadedSongs =
        affectedSongIds.length > 0 ? await tables.songs.bulkGet(affectedSongIds) : [];
      const songById = new Map<string, Song>();
      for (const song of loadedSongs) {
        if (song) songById.set(song.id, song);
      }

      // Determine surviving songs (remaining charts or existing setlist placeholder references)
      const remainingCharts =
        affectedSongIds.length > 0
          ? (await tables.charts.where('songId').anyOf(affectedSongIds).toArray()).filter(
              (c) => !deletedChartIdSet.has(c.id),
            )
          : [];
      const survivingSongIds = new Set<string>(remainingCharts.map((c) => c.songId));

      const allSetlists = await tables.setlists.toArray();
      for (const setlist of allSetlists) {
        for (const item of setlist.items) {
          if (item.kind === 'placeholder' && item.songId) {
            survivingSongIds.add(item.songId);
          }
        }
      }

      // Convert affected setlist chart slots into placeholders
      const now = Date.now();
      const setlistsToUpdate: Setlist[] = [];
      for (const setlist of allSetlists) {
        let modified = false;
        const nextItems: SetlistItem[] = setlist.items.map((item) => {
          if (item.kind === 'chart' && deletedChartIdSet.has(item.chartId)) {
            modified = true;
            const chart = chartById.get(item.chartId);
            const song = chart ? songById.get(chart.songId) : undefined;
            const title = song?.title || chart?.label || '(Deleted Chart)';
            const key = item.targetKey ?? chart?.key;
            const placeholder: SetlistPlaceholderItem = {
              id: item.id,
              kind: 'placeholder',
              title,
              ...(chart && survivingSongIds.has(chart.songId) ? { songId: chart.songId } : {}),
              ...(key ? { key } : {}),
              ...(item.tempo ? { tempo: item.tempo } : {}),
              ...(item.note ? { note: item.note } : {}),
            };
            return placeholder;
          }
          return item;
        });

        if (modified) {
          setlistsToUpdate.push(
            SetlistSchema.parse({
              ...setlist,
              items: nextItems,
              updatedAt: now,
            }),
          );
        }
      }
      if (setlistsToUpdate.length > 0) {
        await tables.setlists.bulkPut(setlistsToUpdate);
      }

      // Delete annotations tied to deleted charts
      if (deletedChartIds.length > 0) {
        const chartAnnotations = await tables.annotations
          .where('chartId')
          .anyOf(deletedChartIds)
          .toArray();
        if (chartAnnotations.length > 0) {
          await tables.annotations.bulkDelete(chartAnnotations.map((a) => a.id));
        }
      }

      const orphanSongIds = affectedSongIds.filter((id) => !survivingSongIds.has(id));
      const orphanSongIdSet = new Set(orphanSongIds);

      // Update or delete audio tracks tied to deleted charts or orphaned songs
      const chartTracks =
        deletedChartIds.length > 0
          ? await tables.audioTracks.where('chartId').anyOf(deletedChartIds).toArray()
          : [];
      const songTracks =
        orphanSongIds.length > 0
          ? await tables.audioTracks.where('songId').anyOf(orphanSongIds).toArray()
          : [];

      const trackIdsToDelete = new Set<string>(songTracks.map((t) => t.id));
      const tracksToUpdate: AudioTrack[] = [];
      for (const track of chartTracks) {
        if (trackIdsToDelete.has(track.id)) continue;
        if (!track.songId || orphanSongIdSet.has(track.songId)) {
          trackIdsToDelete.add(track.id);
        } else {
          tracksToUpdate.push(
            AudioTrackSchema.parse({
              ...track,
              chartId: undefined,
            }),
          );
        }
      }
      if (trackIdsToDelete.size > 0) {
        await tables.audioTracks.bulkDelete(Array.from(trackIdsToDelete));
      }
      if (tracksToUpdate.length > 0) {
        await tables.audioTracks.bulkPut(tracksToUpdate);
      }

      // Delete charts, book, and orphan songs
      if (deletedChartIds.length > 0) {
        await tables.charts.bulkDelete(deletedChartIds);
      }
      deletedCharts = deletedChartIds.length;

      await tables.books.delete(bookId);

      if (orphanSongIds.length > 0) {
        await tables.songs.bulkDelete(orphanSongIds);
      }
      deletedOrphanSongs = orphanSongIds.length;

      // Prune bookId from AppSettings.preferredBookIds
      const appSettings = await tables.settings.get('app');
      if (appSettings?.preferredBookIds.includes(bookId)) {
        await tables.settings.put(
          AppSettingsSchema.parse({
            ...appSettings,
            id: 'app',
            preferredBookIds: appSettings.preferredBookIds.filter((id) => id !== bookId),
          }),
        );
      }
    },
  );

  return { deletedCharts, deletedOrphanSongs };
}
