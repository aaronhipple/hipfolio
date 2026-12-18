import type { InstrumentTransposition, KnownPdfScan } from '../../model/types';
import type { LinkPdfToBookResult } from '../../services/bookIndexService';
import * as bookIndexService from '../../services/bookIndexService';

export interface BookScanLinkInput {
  bookId: string;
  pdfBytes: Uint8Array;
  pdfFilename: string;
  writtenFor: InstrumentTransposition;
  knownScans?: KnownPdfScan[];
}

export function linkBookScan(input: BookScanLinkInput): Promise<LinkPdfToBookResult> {
  return bookIndexService.linkPdfToBook({
    bookId: input.bookId,
    pdfBytes: input.pdfBytes,
    pdfFilename: input.pdfFilename,
    writtenFor: input.writtenFor,
    replaceExistingForInstrument: true,
    knownScans: input.knownScans,
  });
}
