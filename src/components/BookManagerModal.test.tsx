import fs from 'node:fs';
import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CuratedBookIndexFileSchema, CuratedIndexManifestSchema } from '../model/schemas';
import type { Book, CuratedIndexManifest } from '../model/types';
import * as bookIndexService from '../services/bookIndexService';
import { booksSignal, chartsSignal, pdfFilesSignal } from '../state/appState';
import { db } from '../storage/db';
import { BookManagerModal } from './BookManagerModal';

describe('BookManagerModal & Pilot Index', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    booksSignal.value = [];
    chartsSignal.value = [];
    pdfFilesSignal.value = [];
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
  });

  describe('Pilot Index Schemas', () => {
    it('manifest.json conforms to CuratedIndexManifestSchema and includes realxmasbk', () => {
      const raw = JSON.parse(fs.readFileSync('public/indexes/manifest.json', 'utf8'));
      const manifest = CuratedIndexManifestSchema.parse(raw);
      expect(manifest.schemaVersion).toBe(1);
      const xmasItem = manifest.indexes.find((i) => i.bookId === 'book:realxmasbk');
      expect(xmasItem).toBeDefined();
      expect(xmasItem?.title).toBe('The Real Christmas Book');
      expect(xmasItem?.filename).toBe('realxmasbk.json');
      expect(xmasItem?.igbBookCode).toBe('realxmasbk');
      expect(xmasItem?.entryCount).toBe(155);
    });

    it('realxmasbk.json conforms to CuratedBookIndexFileSchema with 155 sorted entries', () => {
      const raw = JSON.parse(fs.readFileSync('public/indexes/realxmasbk.json', 'utf8'));
      const indexFile = CuratedBookIndexFileSchema.parse(raw);
      expect(indexFile.bookId).toBe('book:realxmasbk');
      expect(indexFile.title).toBe('The Real Christmas Book');
      expect(indexFile.igbBookCode).toBe('realxmasbk');
      expect(indexFile.entries).toHaveLength(155);

      // Verify sorted by bookPage
      for (let i = 0; i < indexFile.entries.length - 1; i++) {
        expect(indexFile.entries[i].bookPage).toBeLessThanOrEqual(
          indexFile.entries[i + 1].bookPage,
        );
      }
      expect(indexFile.entries[0].bookPage).toBe(1);
      expect(indexFile.entries[indexFile.entries.length - 1].bookPage).toBe(216);
    });
  });

  describe('Auto-Match Fakebook PDFs', () => {
    it('renders the auto-match button and file input with testid', () => {
      render(<BookManagerModal open={true} onClose={vi.fn()} />, container);
      const input = container.querySelector(
        '[data-testid="book-automatch-input"]',
      ) as HTMLInputElement;
      expect(input).toBeDefined();
      expect(input.type).toBe('file');
      expect(input.accept).toBe('.pdf');

      const autoMatchBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Drop / Pick Fakebook PDFs (Auto-Match)'),
      );
      expect(autoMatchBtn).toBeDefined();
    });

    it('auto-installs curated index and links PDF when matching manifest', async () => {
      const mockManifest: CuratedIndexManifest = {
        schemaVersion: 1,
        indexes: [
          {
            bookId: 'book:realxmasbk',
            title: 'The Real Christmas Book',
            filename: 'realxmasbk.json',
            indexVersion: 1,
            igbBookCode: 'realxmasbk',
            entryCount: 155,
          },
        ],
      };

      const mockBook: Book = {
        id: 'book:realxmasbk',
        title: 'The Real Christmas Book',
        igbBookCode: 'realxmasbk',
        indexVersion: 1,
        projectIds: [],
        updatedAt: Date.now(),
      };

      vi.spyOn(bookIndexService, 'fetchCuratedIndexManifest').mockResolvedValue(mockManifest);
      vi.spyOn(bookIndexService, 'fetchCuratedBookIndexFile').mockResolvedValue({
        bookId: 'book:realxmasbk',
        title: 'The Real Christmas Book',
        igbBookCode: 'realxmasbk',
        indexVersion: 1,
        entries: [],
      });
      vi.spyOn(bookIndexService, 'installOrUpdateCuratedIndex').mockResolvedValue({
        book: mockBook,
        installedCharts: 155,
        updatedCharts: 0,
        createdSongs: 155,
        reusedSongs: 0,
      });
      vi.spyOn(bookIndexService, 'linkPdfToBook').mockResolvedValue({
        pdfFile: {
          id: 'pdf-hash-xmas',
          filename: 'realxmasbk.pdf',
          aliases: [],
          pageCount: 216,
          byteSize: 1000,
          bookId: 'book:realxmasbk',
          kind: 'fakebook',
          writtenFor: 'C',
          projectIds: [],
          pageAnchors: [],
          createdAt: Date.now(),
        },
        updatedCharts: 155,
      });

      vi.spyOn(db.charts, 'where').mockReturnValue({
        equals: () => ({
          count: async () => 155,
        }),
      } as unknown as ReturnType<typeof db.charts.where>);

      render(<BookManagerModal open={true} onClose={vi.fn()} />, container);

      const input = container.querySelector(
        '[data-testid="book-automatch-input"]',
      ) as HTMLInputElement;

      const dummyFile = new File([new Uint8Array([1, 2, 3])], 'realxmasbk.pdf', {
        type: 'application/pdf',
      });

      Object.defineProperty(input, 'files', {
        value: [dummyFile],
        writable: true,
      });

      input.dispatchEvent(new Event('change', { bubbles: true }));

      // Wait for async processing
      await vi.waitFor(() => {
        const results = container.querySelector('[data-testid="book-automatch-results"]');
        expect(results).not.toBeNull();
        expect(results?.textContent).toContain(
          'Matched & linked `realxmasbk.pdf` → The Real Christmas Book (155 charts)',
        );
      });

      expect(bookIndexService.fetchCuratedIndexManifest).toHaveBeenCalled();
      expect(bookIndexService.fetchCuratedBookIndexFile).toHaveBeenCalledWith('realxmasbk.json');
      expect(bookIndexService.installOrUpdateCuratedIndex).toHaveBeenCalled();
      expect(bookIndexService.linkPdfToBook).toHaveBeenCalledWith(
        expect.objectContaining({
          bookId: 'book:realxmasbk',
          pdfFilename: 'realxmasbk.pdf',
          writtenFor: 'C',
        }),
      );
    });

    it('matches existing booksSignal book without re-fetching manifest', async () => {
      const existingBook: Book = {
        id: 'book:realxmasbk',
        title: 'The Real Christmas Book',
        igbBookCode: 'realxmasbk',
        projectIds: [],
        updatedAt: Date.now(),
      };
      booksSignal.value = [existingBook];

      const fetchManifestSpy = vi.spyOn(bookIndexService, 'fetchCuratedIndexManifest');
      vi.spyOn(bookIndexService, 'linkPdfToBook').mockResolvedValue({
        pdfFile: {
          id: 'pdf-hash-xmas',
          filename: 'realxmasbk.pdf',
          aliases: [],
          pageCount: 216,
          byteSize: 1000,
          bookId: 'book:realxmasbk',
          kind: 'fakebook',
          writtenFor: 'C',
          projectIds: [],
          pageAnchors: [],
          createdAt: Date.now(),
        },
        updatedCharts: 155,
      });

      vi.spyOn(db.charts, 'where').mockReturnValue({
        equals: () => ({
          count: async () => 155,
        }),
      } as unknown as ReturnType<typeof db.charts.where>);

      render(<BookManagerModal open={true} onClose={vi.fn()} />, container);

      const input = container.querySelector(
        '[data-testid="book-automatch-input"]',
      ) as HTMLInputElement;

      const dummyFile = new File([new Uint8Array([1, 2, 3])], 'REALXMASBK.PDF', {
        type: 'application/pdf',
      });

      Object.defineProperty(input, 'files', {
        value: [dummyFile],
        writable: true,
      });

      input.dispatchEvent(new Event('change', { bubbles: true }));

      await vi.waitFor(() => {
        const results = container.querySelector('[data-testid="book-automatch-results"]');
        expect(results?.textContent).toContain(
          'Matched & linked `REALXMASBK.PDF` → The Real Christmas Book (155 charts)',
        );
      });

      expect(fetchManifestSpy).not.toHaveBeenCalled();
    });

    it('displays warning when no pre-built index is found', async () => {
      vi.spyOn(bookIndexService, 'fetchCuratedIndexManifest').mockResolvedValue({
        schemaVersion: 1,
        indexes: [],
      });

      render(<BookManagerModal open={true} onClose={vi.fn()} />, container);

      const input = container.querySelector(
        '[data-testid="book-automatch-input"]',
      ) as HTMLInputElement;

      const dummyFile = new File([new Uint8Array([1, 2, 3])], 'foo.pdf', {
        type: 'application/pdf',
      });

      Object.defineProperty(input, 'files', {
        value: [dummyFile],
        writable: true,
      });

      input.dispatchEvent(new Event('change', { bubbles: true }));

      await vi.waitFor(() => {
        const results = container.querySelector('[data-testid="book-automatch-results"]');
        expect(results?.textContent).toContain(
          'No pre-built index found for `foo.pdf` — use CSV or PDF Bookmarks in Import',
        );
      });
    });
  });
});
