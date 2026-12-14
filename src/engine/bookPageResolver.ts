import type { InstrumentTransposition, PdfFile } from '../model/types';

/**
 * Returns true if the given printed bookPage is explicitly marked as missing
 * from the physical PDF scan.
 */
export function isBookPageMissingInPdf(
  bookPage: number | undefined,
  pdfFile: PdfFile | undefined,
): boolean {
  return Boolean(bookPage !== undefined && pdfFile?.missingBookPages?.includes(bookPage));
}

/**
 * Resolves the active physical PdfFile linked to a Book for the given instrument
 * transposition, falling back to 'C' and then the first linked PDF.
 */
export function resolveActiveBookPdf(
  bookId: string | undefined,
  pdfFiles: PdfFile[],
  activeInstrument: InstrumentTransposition,
): PdfFile | undefined {
  if (!bookId) return undefined;
  const linked = pdfFiles.filter((p) => p.bookId === bookId);
  if (linked.length === 0) return undefined;
  return (
    linked.find((p) => p.writtenFor === activeInstrument) ??
    linked.find((p) => p.writtenFor === 'C') ??
    linked[0]
  );
}
