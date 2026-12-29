import { normalizeTitle } from '../../engine/titleMatch';
import type { Song } from '../../model/types';
import type {
  LoosePdfTranspositionChoice,
  ProjectBookDecision,
  ProjectBookDiffEntry,
} from '../../services/importService';
import { db } from '../../storage/db';
import { withLibrary } from '../../storage/libraryRepository';

export interface PdfPreviewOverride {
  title?: string;
  transposition?: LoosePdfTranspositionChoice;
}

export function pdfPreviewEntryKey(entry: ProjectBookDiffEntry): string {
  return JSON.stringify([entry.hash, entry.file.relativePath || entry.filename]);
}

export function pdfDecisionKey(entry: ProjectBookDiffEntry, projectId: string): string {
  return JSON.stringify([
    projectId,
    entry.hash,
    entry.candidate?.existingChartId,
    entry.candidate?.existingPdfId,
    entry.matchedExistingSongId,
    entry.transposition,
  ]);
}

export function retainPdfDecisions(
  decisions: Record<string, ProjectBookDecision>,
  entries: ProjectBookDiffEntry[],
  projectId: string,
): Record<string, ProjectBookDecision> {
  const kept: Record<string, ProjectBookDecision> = {};
  for (const entry of entries) {
    if (entry.status !== 'updated') continue;
    const key = pdfDecisionKey(entry, projectId);
    if (decisions[key]) kept[key] = decisions[key];
  }
  return kept;
}

export async function applyPdfPreviewOverrides(
  entries: ProjectBookDiffEntry[],
  overrides: ReadonlyMap<string, PdfPreviewOverride>,
  projectId: string,
  songs: readonly Song[],
): Promise<ProjectBookDiffEntry[]> {
  if (!overrides.size) return entries;

  return withLibrary(db, 'r', ['charts', 'pdfFiles'], async ({ charts, pdfFiles }) =>
    Promise.all(
      entries.map(async (entry) => {
        const override = overrides.get(pdfPreviewEntryKey(entry));
        if (!override) return entry;

        const transposition = override.transposition ?? entry.transposition;
        const norm = override.title === undefined ? undefined : normalizeTitle(override.title);
        const matched =
          norm === undefined
            ? undefined
            : songs.find((s) => s.normalizedTitle === norm || normalizeTitle(s.title) === norm);
        const edited = {
          ...entry,
          cleanTitle: override.title ?? entry.cleanTitle,
          matchedExistingSongId: norm === undefined ? entry.matchedExistingSongId : matched?.id,
          transposition,
          detectedBy: override.transposition === undefined ? entry.detectedBy : undefined,
        };
        // Keep the analysis's hash-based classification. For a changed match or horn,
        // only a fresh, same-horn standalone chart in this destination can be replaced.
        if (
          entry.status === 'unchanged' ||
          entry.status === 'stale' ||
          (edited.matchedExistingSongId === entry.matchedExistingSongId &&
            transposition === entry.transposition)
        ) {
          return edited;
        }

        const songId = edited.matchedExistingSongId;
        const existingTitle = norm === undefined ? entry.existingTitle : matched?.title;
        const sameHornChart =
          songId && transposition !== 'edition' && !(await pdfFiles.get(entry.hash))
            ? (await charts.where('songId').equals(songId).toArray()).find(
                (chart) =>
                  chart.projectIds.includes(projectId) &&
                  !chart.bookId &&
                  chart.pdfId &&
                  chart.pdfId !== entry.hash &&
                  (chart.writtenFor ?? 'C') === (transposition ?? 'C'),
              )
            : undefined;
        const similarity = sameHornChart
          ? norm === undefined
            ? (entry.similarity ?? 1)
            : 1
          : undefined;
        return {
          ...edited,
          status: sameHornChart ? 'updated' : 'new',
          existingTitle,
          existingChartId: sameHornChart?.id,
          similarity,
          candidate: sameHornChart?.pdfId
            ? {
                existingChartId: sameHornChart.id,
                existingPdfId: sameHornChart.pdfId,
                existingTitle: existingTitle ?? edited.cleanTitle ?? entry.filename,
                similarity: similarity ?? 1,
              }
            : undefined,
        };
      }),
    ),
  );
}
