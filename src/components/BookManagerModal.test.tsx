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

  describe('Curated Index Schemas & Manifest', () => {
    it('manifest.json conforms to CuratedIndexManifestSchema and registers all curated books', () => {
      const raw = JSON.parse(fs.readFileSync('public/indexes/manifest.json', 'utf8'));
      const manifest = CuratedIndexManifestSchema.parse(raw);
      expect(manifest.schemaVersion).toBe(1);
      expect(manifest.indexes.length).toBeGreaterThanOrEqual(6);

      const requiredBookIds = [
        'book:pd-jazz-standards-sample',
        'book:realxmasbk',
        'book:wgfakebk',
        'book:braziljrbk',
        'book:tpdxmasjfb',
        'book:gypsy-jazz-24',
      ];
      for (const id of requiredBookIds) {
        const item = manifest.indexes.find((i) => i.bookId === id);
        expect(item, `manifest should contain index for ${id}`).toBeDefined();
      }
    });

    it('all index files in manifest.json exist and conform to CuratedBookIndexFileSchema with sorted entries', () => {
      const rawManifest = JSON.parse(fs.readFileSync('public/indexes/manifest.json', 'utf8'));
      const manifest = CuratedIndexManifestSchema.parse(rawManifest);

      for (const item of manifest.indexes) {
        const filePath = `public/indexes/${item.filename}`;
        expect(fs.existsSync(filePath), `file ${filePath} must exist`).toBe(true);

        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        const indexFile = CuratedBookIndexFileSchema.parse(raw);
        expect(indexFile.bookId).toBe(item.bookId);
        expect(indexFile.title).toBe(item.title);
        if (item.entryCount !== undefined) {
          expect(indexFile.entries.length).toBe(item.entryCount);
        }

        // Verify all entries are sorted by bookPage and have positive pageCount
        for (let i = 0; i < indexFile.entries.length - 1; i++) {
          expect(indexFile.entries[i].bookPage).toBeLessThanOrEqual(
            indexFile.entries[i + 1].bookPage,
          );
          expect(indexFile.entries[i].pageCount).toBeGreaterThanOrEqual(1);
        }
      }
    });

    it('realxmasbk.json conforms to CuratedBookIndexFileSchema with 155 sorted entries', () => {
      const raw = JSON.parse(fs.readFileSync('public/indexes/realxmasbk.json', 'utf8'));
      const indexFile = CuratedBookIndexFileSchema.parse(raw);
      expect(indexFile.bookId).toBe('book:realxmasbk');
      expect(indexFile.title).toBe('The Real Christmas Book');
      expect(indexFile.igbBookCode).toBe('realxmasbk');
      expect(indexFile.entries).toHaveLength(155);
      expect(indexFile.entries[0].bookPage).toBe(1);
      expect(indexFile.entries[indexFile.entries.length - 1].bookPage).toBe(216);
    });

    it('wgfakebk.json conforms to CuratedBookIndexFileSchema with exact 1-indexed PDF page numbers', () => {
      const raw = JSON.parse(fs.readFileSync('public/indexes/wgfakebk.json', 'utf8'));
      const indexFile = CuratedBookIndexFileSchema.parse(raw);
      expect(indexFile.bookId).toBe('book:wgfakebk');
      expect(indexFile.title).toBe("The World's Greatest Fake Book");
      expect(indexFile.igbBookCode).toBe('wgfakebk');
      expect(indexFile.entries).toHaveLength(207);
      expect(indexFile.entries[0].title).toBe('After The Love Has Gone');
      expect(indexFile.entries[0].bookPage).toBe(15); // printed 1 + 14 = 15
      expect(indexFile.entries[0].composer).toBe('J. Graydon');
    });

    it('braziljrbk.json conforms to CuratedBookIndexFileSchema with exact 1-indexed PDF page numbers', () => {
      const raw = JSON.parse(fs.readFileSync('public/indexes/braziljrbk.json', 'utf8'));
      const indexFile = CuratedBookIndexFileSchema.parse(raw);
      expect(indexFile.bookId).toBe('book:braziljrbk');
      expect(indexFile.title).toBe('Brazilian Jazz Real Book');
      expect(indexFile.igbBookCode).toBe('braziljrbk');
      expect(indexFile.entries).toHaveLength(167);
      expect(indexFile.entries[0].title).toBe('Ah! Se Eu Pudesse');
      expect(indexFile.entries[0].bookPage).toBe(15); // printed 1 + 14 = 15
      expect(indexFile.entries[0].composer).toBe('Roberto Menescal & Ronaldo Bôscoli');
    });

    it('tpdxmasjfb.json conforms to CuratedBookIndexFileSchema with exact 1-indexed PDF page numbers', () => {
      const raw = JSON.parse(fs.readFileSync('public/indexes/tpdxmasjfb.json', 'utf8'));
      const indexFile = CuratedBookIndexFileSchema.parse(raw);
      expect(indexFile.bookId).toBe('book:tpdxmasjfb');
      expect(indexFile.title).toBe('The Public Domain Christmas Jazz Fake Book');
      expect(indexFile.igbBookCode).toBe('tpdxmasjfb');
      expect(indexFile.entries).toHaveLength(92);
      expect(indexFile.entries[0].title).toBe('Angels We Have Heard On High');
      expect(indexFile.entries[0].bookPage).toBe(7); // printed 1 + 6 = 7
    });

    it('gypsy-jazz-24.json conforms to CuratedBookIndexFileSchema with exact 1-indexed PDF page numbers', () => {
      const raw = JSON.parse(fs.readFileSync('public/indexes/gypsy-jazz-24.json', 'utf8'));
      const indexFile = CuratedBookIndexFileSchema.parse(raw);
      expect(indexFile.bookId).toBe('book:gypsy-jazz-24');
      expect(indexFile.title).toBe('Django in June — 24 Gypsy Jazz Standards (2nd Ed)');
      expect(indexFile.igbBookCode).toBe('2nd-edition-standard-24-gypsy-jazz-standards');
      expect(indexFile.entries).toHaveLength(27);
      expect(indexFile.entries[0].title).toBe('All of Me');
      expect(indexFile.entries[0].bookPage).toBe(4);
      expect(indexFile.entries[indexFile.entries.length - 1].title).toBe(
        'What Is This Thing Called Love',
      );
      expect(indexFile.entries[indexFile.entries.length - 1].bookPage).toBe(32);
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
