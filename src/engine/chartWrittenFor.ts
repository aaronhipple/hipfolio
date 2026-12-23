import type { Chart, InstrumentTransposition, PdfFile } from '../model/types';

type ChartWrittenForInput = Pick<Chart, 'bookId' | 'writtenFor'>;
type PdfWrittenForInput = Pick<PdfFile, 'writtenFor'>;

/**
 * Resolves the effective written-for instrument for a static chart:
 * - Standalone charts: explicit Chart.writtenFor override wins over the linked PDF scan.
 * - Book charts: the selected PDF scan wins over any Chart.writtenFor metadata.
 */
export function resolveChartWrittenFor(
  chart: ChartWrittenForInput | null | undefined,
  pdf: PdfWrittenForInput | null | undefined,
): InstrumentTransposition | undefined {
  if (!chart) return pdf?.writtenFor;
  return chart.bookId
    ? (pdf?.writtenFor ?? chart.writtenFor)
    : (chart.writtenFor ?? pdf?.writtenFor);
}
