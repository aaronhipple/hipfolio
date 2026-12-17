import { isBookPageMissingInPdf, resolveActiveBookPdf } from '../engine/bookPageResolver';
import type { Book, Chart, InstrumentTransposition, PdfFile, Setlist, Song } from '../model/types';
import { booksSignal, chartsSignal, pdfFilesSignal, songsSignal } from '../state/appState';
import { type BlobStore, blobStore as defaultBlobStore } from '../storage/blobStore';
import { buildSetlistPacketOffThread } from '../workers/exportWorkerClient';
import {
  resolveStandaloneSiblingForExport,
  type SetlistExportFormat,
  type SetlistExportProgress,
  type SetlistExportResult,
  sanitizeExportSlug,
  sanitizeWinAnsi,
} from '../workers/setlistPacketCore';

export type { SetlistExportFormat, SetlistExportProgress, SetlistExportResult };
export { sanitizeExportSlug, sanitizeWinAnsi };

export interface SetlistExportOptions {
  setlist: Setlist;
  format: SetlistExportFormat;
  instrument: InstrumentTransposition;
  respectSlotOverrides?: boolean; // default true
  includeCoverToc?: boolean; // default false
  includePlaceholders?: boolean; // default true
  includeSectionDividers?: boolean; // default false
  // Injectable dependencies (defaulting to app signals / blobStore) for clean unit testing:
  charts?: Chart[];
  songs?: Song[];
  books?: Book[];
  pdfFiles?: PdfFile[];
  blobStore?: BlobStore;
  onProgress?: (progress: SetlistExportProgress) => void;
}

export interface SetlistExportPreviewRow {
  itemId: string;
  orderNumber: number;
  title: string;
  targetInstrument: InstrumentTransposition;
  status: 'native' | 'transposed-chord' | 'fallback' | 'missing';
  sourceLabel: string;
  resolvedHorn?: InstrumentTransposition;
  resolvedChartId?: string;
  resolvedPdfId?: string;
}

export interface SetlistExportPreview {
  rows: SetlistExportPreviewRow[];
  nativeCount: number;
  chordCount: number;
  fallbackCount: number;
  missingCount: number;
}

/**
 * Pure, synchronous pre-export resolution preview. Uses the exact same book, standalone sibling,
 * and chord-chart resolution rules as `exportSetlistPacket` so the user can verify every chart's
 * source and horn transposition before exporting.
 */
export function previewSetlistExportPlan(options: {
  setlist: Setlist;
  instrument: InstrumentTransposition;
  respectSlotOverrides?: boolean;
  charts?: Chart[];
  songs?: Song[];
  books?: Book[];
  pdfFiles?: PdfFile[];
}): SetlistExportPreview {
  const { setlist, instrument, respectSlotOverrides = true } = options;
  const charts = options.charts ?? chartsSignal.value;
  const songs = options.songs ?? songsSignal.value;
  const books = options.books ?? booksSignal.value;
  const pdfFiles = options.pdfFiles ?? pdfFilesSignal.value;

  const chartsMap = new Map<string, Chart>(charts.map((c) => [c.id, c]));
  const songsMap = new Map<string, Song>(songs.map((s) => [s.id, s]));
  const booksMap = new Map<string, Book>(books.map((b) => [b.id, b]));
  const pdfFilesMap = new Map<string, PdfFile>(pdfFiles.map((p) => [p.id, p]));

  const rows: SetlistExportPreviewRow[] = [];
  let nativeCount = 0;
  let chordCount = 0;
  let fallbackCount = 0;
  let missingCount = 0;
  let orderNumber = 0;

  for (const item of setlist.items) {
    if (item.kind !== 'chart') continue;
    orderNumber += 1;

    const chart = chartsMap.get(item.chartId);
    const song = chart ? songsMap.get(chart.songId) : undefined;
    const title = song?.title ?? chart?.label ?? 'Untitled Chart';
    const effectiveInstrument =
      respectSlotOverrides && item.instrumentOverride ? item.instrumentOverride : instrument;

    if (!chart) {
      missingCount += 1;
      rows.push({
        itemId: item.id,
        orderNumber,
        title,
        targetInstrument: effectiveInstrument,
        status: 'missing',
        sourceLabel: 'Chart not found',
      });
      continue;
    }

    const book = chart.bookId ? booksMap.get(chart.bookId) : undefined;

    if (chart.chordChart?.sourceFormat === 'ireal' && chart.chordChart.rawProgression) {
      nativeCount += 1;
      chordCount += 1;
      rows.push({
        itemId: item.id,
        orderNumber,
        title,
        targetInstrument: effectiveInstrument,
        status: 'transposed-chord',
        sourceLabel: book?.title ?? 'Chord Chart',
        resolvedHorn: effectiveInstrument,
        resolvedChartId: chart.id,
      });
      continue;
    }

    const effectiveChart = resolveStandaloneSiblingForExport(
      chart,
      effectiveInstrument,
      setlist.projectId,
      charts,
      pdfFilesMap,
    );

    const pdfFile = effectiveChart.bookId
      ? resolveActiveBookPdf(effectiveChart.bookId, pdfFiles, effectiveInstrument)
      : effectiveChart.pdfId
        ? pdfFilesMap.get(effectiveChart.pdfId)
        : undefined;

    if (!pdfFile || isBookPageMissingInPdf(effectiveChart.bookPage, pdfFile)) {
      missingCount += 1;
      rows.push({
        itemId: item.id,
        orderNumber,
        title,
        targetInstrument: effectiveInstrument,
        status: 'missing',
        sourceLabel: book ? `${book.title} (no PDF)` : 'No PDF linked',
      });
      continue;
    }

    const isTwelveKey = Boolean(pdfFile.twelveKeyLayout ?? book?.twelveKeyLayout);
    const resolvedHorn = effectiveChart.bookId
      ? pdfFile.writtenFor
      : (effectiveChart.writtenFor ?? pdfFile.writtenFor);
    const sourceLabel = book?.title ?? effectiveChart.label ?? pdfFile.filename;

    if (isTwelveKey || resolvedHorn === effectiveInstrument) {
      nativeCount += 1;
      rows.push({
        itemId: item.id,
        orderNumber,
        title,
        targetInstrument: effectiveInstrument,
        status: 'native',
        sourceLabel,
        resolvedHorn: effectiveInstrument,
        resolvedChartId: effectiveChart.id,
        resolvedPdfId: pdfFile.id,
      });
    } else {
      fallbackCount += 1;
      rows.push({
        itemId: item.id,
        orderNumber,
        title,
        targetInstrument: effectiveInstrument,
        status: 'fallback',
        sourceLabel,
        resolvedHorn,
        resolvedChartId: effectiveChart.id,
        resolvedPdfId: pdfFile.id,
      });
    }
  }

  return { rows, nativeCount, chordCount, fallbackCount, missingCount };
}

/**
 * Exports a setlist to a merged PDF, Floor PDF, Individual PDFs ZIP, or iGigBook packet ZIP
 * off the main UI thread in `exportWorker.ts` (with in-process fallback in Vitest).
 */
export async function exportSetlistPacket(
  options: SetlistExportOptions,
): Promise<SetlistExportResult> {
  const charts = options.charts ?? chartsSignal.value;
  const songs = options.songs ?? songsSignal.value;
  const books = options.books ?? booksSignal.value;
  const pdfFiles = options.pdfFiles ?? pdfFilesSignal.value;
  const store = options.blobStore ?? defaultBlobStore;

  const coreOptions = {
    setlist: options.setlist,
    format: options.format,
    instrument: options.instrument,
    respectSlotOverrides: options.respectSlotOverrides,
    includeCoverToc: options.includeCoverToc,
    includePlaceholders: options.includePlaceholders,
    includeSectionDividers: options.includeSectionDividers,
    charts,
    songs,
    books,
    pdfFiles,
  };

  if (import.meta.env.MODE === 'test') {
    const { buildSetlistPacketCore } = await import('../workers/setlistPacketCore');
    return buildSetlistPacketCore(
      {
        ...coreOptions,
        getPdfBytes: (id) => store.get(id),
      },
      options.onProgress,
    );
  }

  let wakeLock: WakeLockSentinel | null = null;
  try {
    if (typeof navigator !== 'undefined' && 'wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch {
    wakeLock = null;
  }

  try {
    const sourceBlobs: Array<{ pdfId: string; blob: Blob }> = [];

    if (options.format !== 'floor-pdf') {
      const chartsMap = new Map<string, Chart>(charts.map((c) => [c.id, c]));
      const pdfFilesMap = new Map<string, PdfFile>(pdfFiles.map((p) => [p.id, p]));
      const respectOverrides = options.respectSlotOverrides ?? true;
      const neededPdfIds = new Set<string>();

      for (const item of options.setlist.items) {
        if (item.kind !== 'chart') continue;
        const chart = chartsMap.get(item.chartId);
        if (!chart) continue;
        if (chart.chordChart?.sourceFormat === 'ireal' && chart.chordChart.rawProgression) {
          continue;
        }

        const effectiveInstrument =
          respectOverrides && item.instrumentOverride
            ? item.instrumentOverride
            : options.instrument;
        const effectiveChart = resolveStandaloneSiblingForExport(
          chart,
          effectiveInstrument,
          options.setlist.projectId,
          charts,
          pdfFilesMap,
        );
        const pdfFile = effectiveChart.bookId
          ? resolveActiveBookPdf(effectiveChart.bookId, pdfFiles, effectiveInstrument)
          : effectiveChart.pdfId
            ? pdfFilesMap.get(effectiveChart.pdfId)
            : undefined;

        if (pdfFile) {
          neededPdfIds.add(pdfFile.id);
        }
      }

      for (const pdfId of neededPdfIds) {
        const blob = await store.getBlob(pdfId);
        if (blob) {
          sourceBlobs.push({ pdfId, blob });
        }
      }
    }

    return await buildSetlistPacketOffThread(
      {
        ...coreOptions,
        sourceBlobs,
      },
      options.onProgress,
    );
  } finally {
    await wakeLock?.release().catch(() => {});
  }
}

/**
 * Triggers a browser file download for a Blob.
 */
export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 60_000);
}
