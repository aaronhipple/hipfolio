import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PdfFile } from '../../model/types';
import { pdfFilesSignal } from '../../state/appState';
import * as dbModule from '../../storage/db';
import {
  computeNudgedBookAnchors,
  markBookPageMissing,
  restoreMissingBookPage,
  saveBookAnchors,
  saveMissingBookPages,
} from './bookCalibrationActions';

const makePdf = (overrides: Partial<PdfFile> = {}): PdfFile => ({
  id: 'pdf-book',
  filename: 'book.pdf',
  aliases: [],
  pageCount: 100,
  byteSize: 1000,
  bookId: 'book-1',
  kind: 'fakebook',
  writtenFor: 'C',
  projectIds: [],
  pageAnchors: [],
  createdAt: 1000,
  ...overrides,
});

afterEach(() => {
  pdfFilesSignal.value = [];
  vi.restoreAllMocks();
});

describe('computeNudgedBookAnchors', () => {
  it('preserves the existing zero-anchor offset calculation and clamps PDF pages', () => {
    const pdf = makePdf();

    expect(computeNudgedBookAnchors(pdf, -1)).toEqual([{ bookPage: 2, pdfPage: 1 }]);
    expect(computeNudgedBookAnchors(pdf, 1)).toEqual([{ bookPage: 1, pdfPage: 2 }]);
    expect(pdf.pageAnchors).toEqual([]);
  });

  it('uses the global offset for a single anchor', () => {
    const pdf = makePdf({ pageAnchors: [{ bookPage: 1, pdfPage: 16 }] });

    expect(computeNudgedBookAnchors(pdf, -1)).toEqual([{ bookPage: 1, pdfPage: 15 }]);
  });

  it('shifts every anchor and clamps at PDF page 1 when multiple anchors exist', () => {
    const pdf = makePdf({
      pageAnchors: [
        { bookPage: 10, pdfPage: 4, note: 'keep me' },
        { bookPage: 2, pdfPage: 3 },
      ],
    });

    expect(computeNudgedBookAnchors(pdf, -5)).toEqual([
      { bookPage: 10, pdfPage: 1, note: 'keep me' },
      { bookPage: 2, pdfPage: 1 },
    ]);
    expect(pdf.pageAnchors).toEqual([
      { bookPage: 10, pdfPage: 4, note: 'keep me' },
      { bookPage: 2, pdfPage: 3 },
    ]);
  });
});

describe('book calibration writes', () => {
  it('sorts anchors and publishes the signal only after putPdfFile resolves', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(2222);
    const pdf = makePdf();
    const otherPdf = makePdf({ id: 'pdf-other' });
    pdfFilesSignal.value = [pdf, otherPdf];
    let resolvePut!: (id: string) => void;
    const putSpy = vi.spyOn(dbModule, 'putPdfFile').mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolvePut = resolve;
        }),
    );

    const saving = saveBookAnchors(pdf, [
      { bookPage: 200, pdfPage: 213 },
      { bookPage: 1, pdfPage: 16 },
    ]);

    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(putSpy.mock.calls[0][0]).toMatchObject({
      id: pdf.id,
      pageAnchors: [
        { bookPage: 1, pdfPage: 16 },
        { bookPage: 200, pdfPage: 213 },
      ],
      updatedAt: 2222,
    });
    expect(pdfFilesSignal.value[0]).toBe(pdf);
    expect(pdfFilesSignal.value[1]).toBe(otherPdf);

    resolvePut(pdf.id);
    const updated = await saving;

    expect(pdfFilesSignal.value[0]).toBe(updated);
    expect(pdfFilesSignal.value[1]).toBe(otherPdf);
    expect(updated.pageAnchors).toEqual([
      { bookPage: 1, pdfPage: 16 },
      { bookPage: 200, pdfPage: 213 },
    ]);
  });

  it('deduplicates and sorts missing pages, and clears the field for an empty list', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(3333);
    const putSpy = vi.spyOn(dbModule, 'putPdfFile').mockResolvedValue('pdf-book');
    const pdf = makePdf();
    pdfFilesSignal.value = [pdf];

    const updated = await saveMissingBookPages(pdf, [10, 2, 10]);

    expect(putSpy.mock.calls[0][0]).toMatchObject({
      missingBookPages: [2, 10],
      updatedAt: 3333,
    });
    expect(pdfFilesSignal.value[0]).toBe(updated);

    const cleared = await saveMissingBookPages(updated, []);
    expect(cleared.missingBookPages).toBeUndefined();
    expect(pdfFilesSignal.value[0]).toBe(cleared);
  });

  it('marks and restores missing pages through the same normalized write path', async () => {
    const putSpy = vi.spyOn(dbModule, 'putPdfFile').mockResolvedValue('pdf-book');
    const pdf = makePdf({ missingBookPages: [7, 3] });
    pdfFilesSignal.value = [pdf];

    const marked = await markBookPageMissing(pdf, 3);
    expect(marked.missingBookPages).toEqual([3, 7]);
    expect(putSpy.mock.calls[0][0].missingBookPages).toEqual([3, 7]);

    const restored = await restoreMissingBookPage(marked, 3);
    expect(restored.missingBookPages).toEqual([7]);
    expect(putSpy.mock.calls[1][0].missingBookPages).toEqual([7]);

    const cleared = await restoreMissingBookPage(restored, 7);
    expect(cleared.missingBookPages).toBeUndefined();
    expect(putSpy.mock.calls[2][0].missingBookPages).toBeUndefined();
  });
});
