import { describe, expect, it } from 'vitest';
import type { Chart, PdfFile } from '../model/types';
import { buildBookPdfsByBookId, pickPreferredChart, sortChartsByPreference } from './chartPriority';

function makeChart(overrides: Partial<Chart> & { id: string }): Chart {
  return {
    songId: 'song-1',
    pageCount: 1,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
    ...overrides,
  };
}

function makePdf(overrides: Partial<PdfFile> & { id: string }): PdfFile {
  return {
    filename: `${overrides.id}.pdf`,
    aliases: [],
    pageCount: 100,
    byteSize: 1024,
    kind: 'fakebook',
    writtenFor: 'C',
    projectIds: [],
    pageAnchors: [],
    createdAt: 1000,
    ...overrides,
  };
}

describe('chartPriority', () => {
  it('ranks charts by preferredBookIds order and does not mutate input array', () => {
    const cReal6 = makeChart({ id: 'c-real6', bookId: 'book:realbk6', bookPage: 42 });
    const cNReal1 = makeChart({ id: 'c-nreal1', bookId: 'book:nrealbk1', bookPage: 15 });
    const cOther = makeChart({ id: 'c-other', bookId: 'book:other', bookPage: 10 });
    const cStandalone = makeChart({ id: 'c-standalone', pdfId: 'pdf-solo', label: 'A Solo' });

    const pdfs = [
      makePdf({ id: 'pdf-real6', bookId: 'book:realbk6' }),
      makePdf({ id: 'pdf-nreal1', bookId: 'book:nrealbk1' }),
      makePdf({ id: 'pdf-other', bookId: 'book:other' }),
      makePdf({ id: 'pdf-solo', kind: 'standalone' }),
    ];

    const input = [cOther, cReal6, cStandalone, cNReal1];
    const sorted = sortChartsByPreference(input, {
      preferredBookIds: ['book:nrealbk1', 'book:realbk6'],
      bookTitlesById: new Map([
        ['book:nrealbk1', 'The New Real Book Vol. 1'],
        ['book:realbk6', 'The Real Book Vol. 1 (6th Ed.)'],
        ['book:other', 'Standards Book'],
      ]),
      pdfFilesById: new Map(pdfs.map((p) => [p.id, p])),
      bookPdfsByBookId: buildBookPdfsByBookId(pdfs),
    });

    // Input array was not mutated
    expect(input.map((c) => c.id)).toEqual(['c-other', 'c-real6', 'c-standalone', 'c-nreal1']);
    // Preferred books first in order, then remaining sorted alphabetically by title/label
    expect(sorted.map((c) => c.id)).toEqual(['c-nreal1', 'c-real6', 'c-standalone', 'c-other']);
    expect(
      pickPreferredChart(input, {
        preferredBookIds: ['book:nrealbk1', 'book:realbk6'],
        pdfFilesById: new Map(pdfs.map((p) => [p.id, p])),
        bookPdfsByBookId: buildBookPdfsByBookId(pdfs),
      })?.id,
    ).toBe('c-nreal1');
  });

  it('ranks a playable linked book ahead of an unlinked preferred book', () => {
    const cUnlinkedPreferred = makeChart({
      id: 'c-unlinked',
      bookId: 'book:nrealbk1',
      bookPage: 15,
    });
    const cLinkedFallback = makeChart({
      id: 'c-linked',
      bookId: 'book:realbk6',
      bookPage: 42,
    });

    const pdfs = [makePdf({ id: 'pdf-real6', bookId: 'book:realbk6' })];

    const sorted = sortChartsByPreference([cUnlinkedPreferred, cLinkedFallback], {
      preferredBookIds: ['book:nrealbk1', 'book:realbk6'],
      pdfFilesById: new Map(pdfs.map((p) => [p.id, p])),
      bookPdfsByBookId: buildBookPdfsByBookId(pdfs),
    });

    expect(sorted.map((c) => c.id)).toEqual(['c-linked', 'c-unlinked']);
  });

  it('demotes a book chart whose bookPage is in missingBookPages below playable editions', () => {
    const cMissing = makeChart({ id: 'c-missing', bookId: 'book:nrealbk1', bookPage: 99 });
    const cPlayable = makeChart({ id: 'c-playable', bookId: 'book:realbk6', bookPage: 42 });

    const pdfs = [
      makePdf({ id: 'pdf-nreal1', bookId: 'book:nrealbk1', missingBookPages: [99] }),
      makePdf({ id: 'pdf-real6', bookId: 'book:realbk6' }),
    ];

    const sorted = sortChartsByPreference([cMissing, cPlayable], {
      preferredBookIds: ['book:nrealbk1', 'book:realbk6'],
      pdfFilesById: new Map(pdfs.map((p) => [p.id, p])),
      bookPdfsByBookId: buildBookPdfsByBookId(pdfs),
    });

    expect(sorted.map((c) => c.id)).toEqual(['c-playable', 'c-missing']);
  });

  it('uses activeInstrument as tiebreaker for standalone charts and book charts', () => {
    // Standalone charts
    const cStandaloneC = makeChart({
      id: 'c-solo-c',
      pdfId: 'pdf-c',
      label: 'Alpha C',
      writtenFor: 'C',
    });
    const cStandaloneBb = makeChart({
      id: 'c-solo-bb',
      pdfId: 'pdf-bb',
      label: 'Zeta Bb',
      writtenFor: 'Bb',
    });

    const standalonePdfs = [
      makePdf({ id: 'pdf-c', kind: 'standalone', writtenFor: 'C' }),
      makePdf({ id: 'pdf-bb', kind: 'standalone', writtenFor: 'Bb' }),
    ];

    const sortedStandalone = sortChartsByPreference([cStandaloneC, cStandaloneBb], {
      preferredBookIds: [],
      activeInstrument: 'Bb',
      pdfFilesById: new Map(standalonePdfs.map((p) => [p.id, p])),
      bookPdfsByBookId: new Map(),
    });
    expect(sortedStandalone.map((c) => c.id)).toEqual(['c-solo-bb', 'c-solo-c']);

    // Book charts (both outside preferredBookIds, so same book-rank tier)
    const cBookC = makeChart({ id: 'c-book-c', bookId: 'book:a-c', bookPage: 10 });
    const cBookEb = makeChart({ id: 'c-book-eb', bookId: 'book:z-eb', bookPage: 20 });

    const bookPdfs = [
      makePdf({ id: 'pdf-book-c', bookId: 'book:a-c', writtenFor: 'C' }),
      makePdf({ id: 'pdf-book-eb', bookId: 'book:z-eb', writtenFor: 'Eb' }),
    ];

    const sortedBooks = sortChartsByPreference([cBookC, cBookEb], {
      preferredBookIds: [],
      activeInstrument: 'Eb',
      bookTitlesById: new Map([
        ['book:a-c', 'A Concert Book'],
        ['book:z-eb', 'Z Eb Book'],
      ]),
      pdfFilesById: new Map(bookPdfs.map((p) => [p.id, p])),
      bookPdfsByBookId: buildBookPdfsByBookId(bookPdfs),
    });
    expect(sortedBooks.map((c) => c.id)).toEqual(['c-book-eb', 'c-book-c']);
  });

  it('falls back deterministically when preferredBookIds is empty', () => {
    const c2 = makeChart({ id: 'c-2', bookId: 'book:b', bookPage: 50 });
    const c1b = makeChart({ id: 'c-1b', bookId: 'book:a', bookPage: 20 });
    const c1a = makeChart({ id: 'c-1a', bookId: 'book:a', bookPage: 10 });
    const c1aTie = makeChart({ id: 'c-1a-0', bookId: 'book:a', bookPage: 10 });

    const pdfs = [
      makePdf({ id: 'pdf-a', bookId: 'book:a' }),
      makePdf({ id: 'pdf-b', bookId: 'book:b' }),
    ];

    const sorted = sortChartsByPreference([c2, c1b, c1a, c1aTie], {
      preferredBookIds: [],
      bookTitlesById: new Map([
        ['book:a', 'Alpha Book'],
        ['book:b', 'Beta Book'],
      ]),
      pdfFilesById: new Map(pdfs.map((p) => [p.id, p])),
      bookPdfsByBookId: buildBookPdfsByBookId(pdfs),
    });

    expect(sorted.map((c) => c.id)).toEqual(['c-1a', 'c-1a-0', 'c-1b', 'c-2']);
  });

  it('treats chordChart editions as always playable and matching activeInstrument', () => {
    const cUnlinkedPreferred = makeChart({
      id: 'c-unlinked',
      bookId: 'book:nrealbk1',
      bookPage: 15,
    });
    const cPdfConcert = makeChart({
      id: 'c-pdf-c',
      pdfId: 'pdf-c',
      label: 'A Concert PDF',
      writtenFor: 'C',
    });
    const cIreal = makeChart({
      id: 'c-ireal',
      bookId: 'book:ireal-jazz-1460',
      label: 'Jazz 1460 (iReal)',
      chordChart: {
        sourceFormat: 'ireal',
        rawProgression: '[*AT44C^7 |D-7 G7 |C^7 Z',
        style: 'Medium Swing',
      },
    });

    const pdfs = [makePdf({ id: 'pdf-c', kind: 'standalone', writtenFor: 'C' })];

    const sorted = sortChartsByPreference([cUnlinkedPreferred, cPdfConcert, cIreal], {
      preferredBookIds: ['book:nrealbk1'],
      activeInstrument: 'Bb',
      bookTitlesById: new Map([
        ['book:nrealbk1', 'The New Real Book Vol. 1'],
        ['book:ireal-jazz-1460', 'Jazz 1460 (iReal)'],
      ]),
      pdfFilesById: new Map(pdfs.map((p) => [p.id, p])),
      bookPdfsByBookId: buildBookPdfsByBookId(pdfs),
    });

    // cIreal is playable (no PDF needed) AND matches Bb (live transposing),
    // so it ranks ahead of both the concert-only PDF and the unlinked preferred book!
    expect(sorted.map((c) => c.id)).toEqual(['c-ireal', 'c-pdf-c', 'c-unlinked']);
  });

  it('returns undefined from pickPreferredChart on empty list', () => {
    expect(pickPreferredChart([], { preferredBookIds: [] })).toBeUndefined();
  });
});
