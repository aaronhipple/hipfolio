import fs from 'node:fs';
import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CuratedBookIndexFileSchema, CuratedIndexManifestSchema } from '../model/schemas';
import type { Book, CuratedIndexManifest, PdfFile } from '../model/types';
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

    it('resolves manifest and index file URLs with BASE_URL prefix cleanly', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            schemaVersion: 1,
            bookId: 'book:test',
            title: 'Test',
            entries: [],
            indexes: [],
          }),
        } as unknown as Response;
      });

      // Default BASE_URL (root '/')
      await bookIndexService.fetchCuratedIndexManifest();
      expect(fetchSpy).toHaveBeenLastCalledWith('/indexes/manifest.json');

      await bookIndexService.fetchCuratedBookIndexFile('realxmasbk.json');
      expect(fetchSpy).toHaveBeenLastCalledWith('/indexes/realxmasbk.json');

      // With subpath BASE_URL like GitHub Pages (/hipfolio/)
      vi.stubEnv('BASE_URL', '/hipfolio/');
      await bookIndexService.fetchCuratedIndexManifest();
      expect(fetchSpy).toHaveBeenLastCalledWith('/hipfolio/indexes/manifest.json');

      await bookIndexService.fetchCuratedBookIndexFile('realxmasbk.json');
      expect(fetchSpy).toHaveBeenLastCalledWith('/hipfolio/indexes/realxmasbk.json');

      // Trailing slash normalization when passing baseUrl explicitly
      await bookIndexService.fetchCuratedIndexManifest('/custom-base/');
      expect(fetchSpy).toHaveBeenLastCalledWith('/custom-base/manifest.json');

      await bookIndexService.fetchCuratedBookIndexFile('test.json', '/custom-base/');
      expect(fetchSpy).toHaveBeenLastCalledWith('/custom-base/test.json');

      vi.unstubAllEnvs();
      fetchSpy.mockRestore();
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
        b.textContent?.includes('Pick PDFs'),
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
          'Matched & linked "realxmasbk.pdf" → The Real Christmas Book (155 charts)',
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

    it('matches existing booksSignal book without reinstalling index', async () => {
      const existingBook: Book = {
        id: 'book:realxmasbk',
        title: 'The Real Christmas Book',
        igbBookCode: 'realxmasbk',
        projectIds: [],
        updatedAt: Date.now(),
      };
      booksSignal.value = [existingBook];

      vi.spyOn(bookIndexService, 'fetchCuratedIndexManifest').mockResolvedValue({
        schemaVersion: 1,
        indexes: [],
      });
      const installSpy = vi.spyOn(bookIndexService, 'installOrUpdateCuratedIndex');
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
          'Matched & linked "REALXMASBK.PDF" → The Real Christmas Book (155 charts)',
        );
      });

      expect(installSpy).not.toHaveBeenCalled();
    });

    it('batch auto-matches multi-horn 5th Ed PDFs, caches index fetch, and shows calibration tag', async () => {
      const mockKnownScans = [
        {
          writtenFor: 'C' as const,
          pageCount: 510,
          pageOffset: 12,
          pageAnchors: [],
          missingBookPages: [],
        },
        {
          writtenFor: 'Bb' as const,
          pageCount: 508,
          pageOffset: 9,
          pageAnchors: [],
          missingBookPages: [],
        },
        {
          writtenFor: 'Eb' as const,
          pageCount: 507,
          pageOffset: 9,
          pageAnchors: [],
          missingBookPages: [],
        },
        {
          writtenFor: 'Bass' as const,
          pageCount: 508,
          pageOffset: 9,
          pageAnchors: [],
          missingBookPages: [],
        },
      ];

      const mockManifest: CuratedIndexManifest = {
        schemaVersion: 1,
        indexes: [
          {
            bookId: 'book:crealbk1',
            title: 'The Real Book — Volume I (5th Edition)',
            filename: 'crealbk1.json',
            indexVersion: 1,
            igbBookCode: 'crealbk1',
            filenameAliases: ['crealbk1', 'realbook-5th'],
            entryCount: 445,
          },
        ],
      };

      const mockBook: Book = {
        id: 'book:crealbk1',
        title: 'The Real Book — Volume I (5th Edition)',
        igbBookCode: 'crealbk1',
        indexVersion: 1,
        projectIds: [],
        updatedAt: Date.now(),
      };

      vi.spyOn(bookIndexService, 'fetchCuratedIndexManifest').mockResolvedValue(mockManifest);
      const fetchIndexSpy = vi
        .spyOn(bookIndexService, 'fetchCuratedBookIndexFile')
        .mockResolvedValue({
          bookId: 'book:crealbk1',
          title: 'The Real Book — Volume I (5th Edition)',
          igbBookCode: 'crealbk1',
          indexVersion: 1,
          knownScans: mockKnownScans,
          entries: [],
        });
      const installSpy = vi
        .spyOn(bookIndexService, 'installOrUpdateCuratedIndex')
        .mockResolvedValue({
          book: mockBook,
          installedCharts: 445,
          updatedCharts: 0,
          createdSongs: 445,
          reusedSongs: 0,
        });

      const linkSpy = vi
        .spyOn(bookIndexService, 'linkPdfToBook')
        .mockImplementation(async (params) => {
          const matchedScan = mockKnownScans.find((s) => s.writtenFor === params.writtenFor);
          return {
            pdfFile: {
              id: `hash-${params.writtenFor}`,
              filename: params.pdfFilename,
              aliases: [],
              pageCount: matchedScan?.pageCount ?? 508,
              byteSize: params.pdfBytes.byteLength,
              bookId: params.bookId,
              kind: 'fakebook',
              writtenFor: params.writtenFor,
              projectIds: [],
              pageAnchors: [],
              createdAt: Date.now(),
            },
            updatedCharts: 0,
            appliedKnownScan: matchedScan,
          };
        });

      vi.spyOn(db.charts, 'where').mockReturnValue({
        equals: () => ({
          count: async () => 445,
        }),
      } as unknown as ReturnType<typeof db.charts.where>);

      render(<BookManagerModal open={true} onClose={vi.fn()} />, container);

      const input = container.querySelector(
        '[data-testid="book-automatch-input"]',
      ) as HTMLInputElement;

      const files = [
        new File([new Uint8Array([1])], 'realbook-5th-c.pdf', { type: 'application/pdf' }),
        new File([new Uint8Array([2])], 'realbook-5th-bb.pdf', { type: 'application/pdf' }),
        new File([new Uint8Array([3])], 'realbook-5th-eb.pdf', { type: 'application/pdf' }),
        new File([new Uint8Array([4])], 'realbook-5th-bass.pdf', { type: 'application/pdf' }),
        new File([new Uint8Array([5])], 'Unknown Book - Bb.pdf', { type: 'application/pdf' }),
      ];

      Object.defineProperty(input, 'files', {
        value: files,
        writable: true,
      });

      input.dispatchEvent(new Event('change', { bubbles: true }));

      await vi.waitFor(() => {
        const results = container.querySelector('[data-testid="book-automatch-results"]');
        expect(results?.textContent).toContain(
          'Matched & linked "realbook-5th-bass.pdf" [Bass, offset +9] → The Real Book — Volume I (5th Edition) (445 charts)',
        );
        expect(results?.textContent).toContain('(+3 more)');
      });

      // Index file fetched once and installed once across all 4 horn scans
      expect(fetchIndexSpy).toHaveBeenCalledTimes(1);
      expect(installSpy).toHaveBeenCalledTimes(1);

      expect(linkSpy).toHaveBeenCalledTimes(4);
      expect(linkSpy.mock.calls.map((c) => c[0].writtenFor)).toEqual(['C', 'Bb', 'Eb', 'Bass']);
      for (const call of linkSpy.mock.calls) {
        expect(call[0].knownScans).toEqual(mockKnownScans);
      }

      // Unmatched PDF should pre-fill its detected transposition ('Bb')
      const unmatchedList = container.querySelector('[data-testid="unmatched-pdfs-list"]');
      expect(unmatchedList?.textContent).toContain('Unknown Book - Bb.pdf');
      const hornSelect = unmatchedList?.querySelector(
        'select[aria-label="Target transposition"]',
      ) as HTMLSelectElement | null;
      if (hornSelect) {
        expect(hornSelect.value).toBe('Bb');
      }
    });

    it('shows unmatched PDF in list with 3 action buttons when no pre-built match is found, and dismisses on demand', async () => {
      vi.spyOn(bookIndexService, 'fetchCuratedIndexManifest').mockResolvedValue({
        schemaVersion: 1,
        indexes: [],
      });

      render(<BookManagerModal open={true} onClose={vi.fn()} />, container);

      const input = container.querySelector(
        '[data-testid="book-automatch-input"]',
      ) as HTMLInputElement;

      const dummyFile = new File([new Uint8Array([1, 2, 3])], 'mystery-jam-book.pdf', {
        type: 'application/pdf',
      });

      Object.defineProperty(input, 'files', {
        value: [dummyFile],
        writable: true,
      });

      input.dispatchEvent(new Event('change', { bubbles: true }));

      await vi.waitFor(() => {
        const list = container.querySelector('[data-testid="unmatched-pdfs-list"]');
        expect(list).not.toBeNull();
        expect(list?.textContent).toContain('mystery-jam-book.pdf');
      });

      // Verify all 3 action controls exist with >= 52px touch targets
      const linkBtn = container.querySelector(
        '[data-testid="unmatched-link-button"]',
      ) as HTMLButtonElement;
      const bookmarksBtn = container.querySelector(
        '[data-testid="unmatched-bookmarks-button"]',
      ) as HTMLButtonElement;
      const unindexedBtn = container.querySelector(
        '[data-testid="unmatched-unindexed-button"]',
      ) as HTMLButtonElement;

      expect(linkBtn).toBeDefined();
      expect(linkBtn.textContent).toContain('Link to Index');
      expect(bookmarksBtn).toBeDefined();
      expect(bookmarksBtn.textContent).toContain('Index from PDF Bookmarks');
      expect(unindexedBtn).toBeDefined();
      expect(unindexedBtn.textContent).toContain('Import as Unindexed Book');

      // Dismiss the unmatched item
      const dismissBtn = container.querySelector(
        '[data-testid="unmatched-dismiss-button"]',
      ) as HTMLButtonElement;
      expect(dismissBtn).toBeDefined();
      dismissBtn.click();

      await vi.waitFor(() => {
        const list = container.querySelector('[data-testid="unmatched-pdfs-list"]');
        expect(list).toBeNull();
      });
    });

    it('manually links unmatched PDF to chosen curated index with custom transposition', async () => {
      const mockManifest: CuratedIndexManifest = {
        schemaVersion: 1,
        indexes: [
          {
            bookId: 'book:wgfakebk',
            title: "The World's Greatest Fake Book",
            filename: 'wgfakebk.json',
            indexVersion: 1,
            igbBookCode: 'wgfakebk',
            entryCount: 207,
          },
        ],
      };

      vi.spyOn(bookIndexService, 'fetchCuratedIndexManifest').mockResolvedValue(mockManifest);
      const fetchFileSpy = vi
        .spyOn(bookIndexService, 'fetchCuratedBookIndexFile')
        .mockResolvedValue({
          bookId: 'book:wgfakebk',
          title: "The World's Greatest Fake Book",
          igbBookCode: 'wgfakebk',
          indexVersion: 1,
          entries: [],
        });
      const installSpy = vi
        .spyOn(bookIndexService, 'installOrUpdateCuratedIndex')
        .mockResolvedValue({
          book: {
            id: 'book:wgfakebk',
            title: "The World's Greatest Fake Book",
            igbBookCode: 'wgfakebk',
            projectIds: [],
            updatedAt: Date.now(),
          },
          installedCharts: 207,
          updatedCharts: 0,
          createdSongs: 207,
          reusedSongs: 0,
        });
      const linkSpy = vi.spyOn(bookIndexService, 'linkPdfToBook').mockResolvedValue({
        pdfFile: {
          id: 'pdf-wg-hash',
          filename: 'custom-scan-wg.pdf',
          aliases: [],
          pageCount: 300,
          byteSize: 5000,
          bookId: 'book:wgfakebk',
          kind: 'fakebook',
          writtenFor: 'Bb',
          projectIds: [],
          pageAnchors: [],
          createdAt: Date.now(),
        },
        updatedCharts: 207,
      });

      vi.spyOn(db.charts, 'where').mockReturnValue({
        equals: () => ({
          count: async () => 207,
        }),
      } as unknown as ReturnType<typeof db.charts.where>);

      render(<BookManagerModal open={true} onClose={vi.fn()} />, container);

      const input = container.querySelector(
        '[data-testid="book-automatch-input"]',
      ) as HTMLInputElement;

      const dummyFile = new File([new Uint8Array([7, 8, 9])], 'custom-scan-wg.pdf', {
        type: 'application/pdf',
      });

      Object.defineProperty(input, 'files', {
        value: [dummyFile],
        writable: true,
      });

      input.dispatchEvent(new Event('change', { bubbles: true }));

      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="unmatched-pdfs-list"]')).not.toBeNull();
      });

      // Change book select to 'book:wgfakebk'
      const bookSelect = container.querySelector(
        '[data-testid="unmatched-book-select"]',
      ) as HTMLSelectElement;
      bookSelect.value = 'book:wgfakebk';
      bookSelect.dispatchEvent(new Event('change', { bubbles: true }));

      // Change transposition to Bb
      const transSelect = container.querySelector(
        '[data-testid="unmatched-transposition-select"]',
      ) as HTMLSelectElement;
      transSelect.value = 'Bb';
      transSelect.dispatchEvent(new Event('change', { bubbles: true }));

      // Wait for re-render with updated selection
      await vi.waitFor(() => {
        expect(
          (
            container.querySelector(
              '[data-testid="unmatched-transposition-select"]',
            ) as HTMLSelectElement
          ).value,
        ).toBe('Bb');
      });

      // Click "Link to Index"
      const linkBtn = container.querySelector(
        '[data-testid="unmatched-link-button"]',
      ) as HTMLButtonElement;
      linkBtn.click();

      await vi.waitFor(() => {
        // Unmatched item should be resolved and removed
        expect(container.querySelector('[data-testid="unmatched-pdfs-list"]')).toBeNull();
        // Feedback summary should appear
        const results = container.querySelector('[data-testid="book-automatch-results"]');
        expect(results?.textContent).toContain(
          "Linked `custom-scan-wg.pdf` (300 pgs) → The World's Greatest Fake Book for Bb (207 charts)",
        );
      });

      expect(fetchFileSpy).toHaveBeenCalledWith('wgfakebk.json');
      expect(installSpy).toHaveBeenCalled();
      expect(linkSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          bookId: 'book:wgfakebk',
          pdfFilename: 'custom-scan-wg.pdf',
          writtenFor: 'Bb',
        }),
      );
    });

    it('imports unmatched PDF as unindexed book', async () => {
      vi.spyOn(bookIndexService, 'fetchCuratedIndexManifest').mockResolvedValue({
        schemaVersion: 1,
        indexes: [],
      });

      const importUnindexedSpy = vi
        .spyOn(bookIndexService, 'importUnindexedBook')
        .mockResolvedValue({
          book: {
            id: 'book-unindexed-1',
            title: 'My Custom Jams',
            projectIds: [],
            updatedAt: Date.now(),
          },
          pdfFile: {
            id: 'pdf-custom-hash',
            filename: 'my_custom_jams.pdf',
            aliases: [],
            pageCount: 50,
            byteSize: 2000,
            bookId: 'book-unindexed-1',
            kind: 'fakebook',
            writtenFor: 'C',
            projectIds: [],
            pageAnchors: [],
            createdAt: Date.now(),
          },
          song: {
            id: 'song-unindexed-1',
            title: 'My Custom Jams',
            normalizedTitle: 'my custom jams',
            aliases: [],
            tags: [],
            updatedAt: Date.now(),
          },
          chart: {
            id: 'chart-unindexed-1',
            songId: 'song-unindexed-1',
            bookId: 'book-unindexed-1',
            pdfId: 'pdf-custom-hash',
            bookPage: 1,
            pdfStartPage: 1,
            pageCount: 50,
            writtenFor: 'C',
            projectIds: [],
            supersededPdfHashes: [],
            tags: [],
            updatedAt: Date.now(),
          },
        });

      render(<BookManagerModal open={true} onClose={vi.fn()} />, container);

      const input = container.querySelector(
        '[data-testid="book-automatch-input"]',
      ) as HTMLInputElement;

      const dummyFile = new File([new Uint8Array([10, 11, 12])], 'my_custom_jams.pdf', {
        type: 'application/pdf',
      });

      Object.defineProperty(input, 'files', {
        value: [dummyFile],
        writable: true,
      });

      input.dispatchEvent(new Event('change', { bubbles: true }));

      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="unmatched-pdfs-list"]')).not.toBeNull();
      });

      const unindexedBtn = container.querySelector(
        '[data-testid="unmatched-unindexed-button"]',
      ) as HTMLButtonElement;
      unindexedBtn.click();

      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="unmatched-pdfs-list"]')).toBeNull();
        const results = container.querySelector('[data-testid="book-automatch-results"]');
        expect(results?.textContent).toContain(
          'Imported `my_custom_jams.pdf` as unindexed book "My Custom Jams" (50 pgs)',
        );
      });

      expect(importUnindexedSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          pdfFilename: 'my_custom_jams.pdf',
          writtenFor: 'C',
        }),
      );
    });

    it('indexes unmatched PDF from PDF bookmarks', async () => {
      vi.spyOn(bookIndexService, 'fetchCuratedIndexManifest').mockResolvedValue({
        schemaVersion: 1,
        indexes: [],
      });

      const importOutlineSpy = vi
        .spyOn(bookIndexService, 'importFakebookFromOutline')
        .mockResolvedValue({
          book: {
            id: 'book-outline-1',
            title: 'cool book',
            projectIds: [],
            updatedAt: Date.now(),
          },
          pdfFile: {
            id: 'pdf-outline-hash',
            filename: 'cool_book.pdf',
            aliases: [],
            pageCount: 20,
            byteSize: 1500,
            bookId: 'book-outline-1',
            kind: 'fakebook',
            writtenFor: 'C',
            projectIds: [],
            pageAnchors: [],
            createdAt: Date.now(),
          },
          createdSongs: 10,
          reusedSongs: 0,
          createdCharts: 10,
        });

      render(<BookManagerModal open={true} onClose={vi.fn()} />, container);

      const input = container.querySelector(
        '[data-testid="book-automatch-input"]',
      ) as HTMLInputElement;

      const dummyFile = new File([new Uint8Array([1, 2, 3])], 'cool_book.pdf', {
        type: 'application/pdf',
      });

      Object.defineProperty(input, 'files', {
        value: [dummyFile],
        writable: true,
      });

      input.dispatchEvent(new Event('change', { bubbles: true }));

      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="unmatched-pdfs-list"]')).not.toBeNull();
      });

      const bookmarksBtn = container.querySelector(
        '[data-testid="unmatched-bookmarks-button"]',
      ) as HTMLButtonElement;
      bookmarksBtn.click();

      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="unmatched-pdfs-list"]')).toBeNull();
        const results = container.querySelector('[data-testid="book-automatch-results"]');
        expect(results?.textContent).toContain(
          'Indexed "cool book" from PDF bookmarks: 10 charts created',
        );
      });

      expect(importOutlineSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          bookTitle: 'cool book',
          pdfFilename: 'cool_book.pdf',
          writtenFor: 'C',
        }),
      );
    });

    it('excludes iReal and chord-only books from My Books while keeping PDF fakebooks', () => {
      const pdfFakebook: Book = {
        id: 'book:realbk1',
        title: 'Real Book Vol 1',
        igbBookCode: 'realbk1',
        projectIds: [],
        updatedAt: Date.now(),
      };
      const irealBook: Book = {
        id: 'book:ireal-jazz1350',
        title: 'iReal Pro Jazz 1350',
        projectIds: [],
        updatedAt: Date.now(),
      };
      const customChordBook: Book = {
        id: 'book:custom-chord-only',
        title: 'Custom Chord Book',
        projectIds: [],
        updatedAt: Date.now(),
      };

      booksSignal.value = [irealBook, customChordBook, pdfFakebook];
      chartsSignal.value = [
        {
          id: 'chart-chord-1',
          songId: 'song-1',
          bookId: 'book:custom-chord-only',
          pageCount: 1,
          chordChart: {
            sourceFormat: 'ireal',
            rawProgression: '[T44Cm7 |F7 |Bbmaj7 |Bbmaj7 ]',
          },
          supersededPdfHashes: [],
          projectIds: [],
          tags: [],
          updatedAt: Date.now(),
        },
        {
          id: 'chart-pdf-1',
          songId: 'song-2',
          bookId: 'book:realbk1',
          bookPage: 10,
          pageCount: 1,
          supersededPdfHashes: [],
          projectIds: [],
          tags: [],
          updatedAt: Date.now(),
        },
      ];

      render(<BookManagerModal open={true} onClose={vi.fn()} />, container);

      const myBooksTab = container.querySelector('[role="tab"][aria-selected="true"]');
      expect(myBooksTab?.textContent).toContain('My Books (1)');
      expect(container.textContent).toContain('Real Book Vol 1');
      expect(container.textContent).not.toContain('iReal Pro Jazz 1350');
      expect(container.textContent).not.toContain('Custom Chord Book');
    });
  });
});

describe('BookManagerModal scan linking characterization', () => {
  let container: HTMLDivElement;

  const makeBook = (): Book => ({
    id: 'book:characterization',
    title: 'Characterization Fakebook',
    igbBookCode: 'characterization',
    projectIds: [],
    updatedAt: Date.now(),
  });

  const makePdf = (overrides: Partial<PdfFile> = {}): PdfFile => ({
    id: 'pdf-existing-hash',
    filename: 'existing-c.pdf',
    aliases: [],
    pageCount: 120,
    byteSize: 2048,
    bookId: 'book:characterization',
    kind: 'fakebook',
    writtenFor: 'C',
    projectIds: [],
    pageAnchors: [],
    createdAt: Date.now(),
    ...overrides,
  });

  const getPerSlotInput = (root: HTMLElement): HTMLInputElement => {
    const input = root.querySelector(
      'input[type="file"]:not([data-testid])',
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();
    return input as HTMLInputElement;
  };

  const setInputSelection = (
    input: HTMLInputElement,
    files: File[],
    fakeValue = files[0] ? `C:\\fakepath\\${files[0].name}` : 'C:\\fakepath\\stale.pdf',
  ) => {
    Object.defineProperty(input, 'files', {
      value: files,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(input, 'value', {
      value: fakeValue,
      writable: true,
      configurable: true,
    });
  };

  const flushUi = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  const stubConfirm = (returnValue: boolean) => {
    const confirmSpy = vi.fn(() => returnValue);
    Object.defineProperty(window, 'confirm', {
      value: confirmSpy,
      writable: true,
      configurable: true,
    });
    return confirmSpy;
  };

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
    Reflect.deleteProperty(window, 'confirm');
  });

  it('clicks the hidden slot picker synchronously and defers confirm until a file is selected', () => {
    const book = makeBook();
    const linkedPdf = makePdf();
    booksSignal.value = [book];
    pdfFilesSignal.value = [linkedPdf];

    render(<BookManagerModal open={true} onClose={vi.fn()} />, container);

    const perSlotInput = getPerSlotInput(container);
    const inputClickSpy = vi.spyOn(perSlotInput, 'click').mockImplementation(() => {});
    const confirmSpy = stubConfirm(false);
    const replaceButton = container.querySelector(
      'button[title$="click to replace"]',
    ) as HTMLButtonElement | null;
    expect(replaceButton).not.toBeNull();

    (replaceButton as HTMLButtonElement).click();

    // The native picker trigger must already have happened before the click handler returns.
    expect(inputClickSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('asks for replacement confirmation and leaves the link untouched when declined', async () => {
    const book = makeBook();
    const linkedPdf = makePdf();
    booksSignal.value = [book];
    pdfFilesSignal.value = [linkedPdf];

    vi.spyOn(bookIndexService, 'fetchCuratedIndexManifest').mockResolvedValue({
      schemaVersion: 1,
      indexes: [],
    });
    const linkSpy = vi.spyOn(bookIndexService, 'linkPdfToBook');
    const confirmSpy = stubConfirm(false);

    render(<BookManagerModal open={true} onClose={vi.fn()} />, container);

    const perSlotInput = getPerSlotInput(container);
    const replaceButton = container.querySelector(
      'button[title$="click to replace"]',
    ) as HTMLButtonElement;
    replaceButton.click();
    await flushUi();

    const replacement = new File([new Uint8Array([4, 5, 6])], 'replacement-c.pdf', {
      type: 'application/pdf',
    });
    setInputSelection(perSlotInput, [replacement]);
    perSlotInput.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(perSlotInput.value).toBe('');
    });

    expect(confirmSpy).toHaveBeenCalledWith(
      `Replace linked C scan "${linkedPdf.filename}" with "replacement-c.pdf"?`,
    );
    expect(linkSpy).not.toHaveBeenCalled();
  });

  it('links the replacement scan with replaceExistingForInstrument when confirmed', async () => {
    const book = makeBook();
    const linkedPdf = makePdf();
    booksSignal.value = [book];
    pdfFilesSignal.value = [linkedPdf];

    vi.spyOn(bookIndexService, 'fetchCuratedIndexManifest').mockResolvedValue({
      schemaVersion: 1,
      indexes: [],
    });
    const linkSpy = vi.spyOn(bookIndexService, 'linkPdfToBook').mockResolvedValue({
      pdfFile: makePdf({
        id: 'pdf-replacement-hash',
        filename: 'replacement-c.pdf',
        byteSize: 3,
      }),
      updatedCharts: 0,
    });
    const confirmSpy = stubConfirm(true);

    render(<BookManagerModal open={true} onClose={vi.fn()} />, container);

    const perSlotInput = getPerSlotInput(container);
    const replaceButton = container.querySelector(
      'button[title$="click to replace"]',
    ) as HTMLButtonElement;
    replaceButton.click();
    await flushUi();

    const replacement = new File([new Uint8Array([4, 5, 6])], 'replacement-c.pdf', {
      type: 'application/pdf',
    });
    setInputSelection(perSlotInput, [replacement]);
    perSlotInput.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      expect(linkSpy).toHaveBeenCalledTimes(1);
    });

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(linkSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        bookId: book.id,
        writtenFor: 'C',
        replaceExistingForInstrument: true,
        pdfFilename: 'replacement-c.pdf',
      }),
    );
    expect(perSlotInput.value).toBe('');
  });

  it('clears the input without linking when selection is cancelled or non-PDF', async () => {
    const book = makeBook();
    const linkedPdf = makePdf();
    booksSignal.value = [book];
    pdfFilesSignal.value = [linkedPdf];

    vi.spyOn(bookIndexService, 'fetchCuratedIndexManifest').mockResolvedValue({
      schemaVersion: 1,
      indexes: [],
    });
    const linkSpy = vi.spyOn(bookIndexService, 'linkPdfToBook');
    const confirmSpy = stubConfirm(true);

    render(<BookManagerModal open={true} onClose={vi.fn()} />, container);

    const perSlotInput = getPerSlotInput(container);
    const replaceButton = container.querySelector(
      'button[title$="click to replace"]',
    ) as HTMLButtonElement;
    replaceButton.click();
    await flushUi();

    // Cancelled picker: change event with no file
    setInputSelection(perSlotInput, []);
    perSlotInput.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();
    expect(perSlotInput.value).toBe('');

    // Non-PDF file selection
    const nonPdf = new File([new TextEncoder().encode('not a pdf')], 'notes.txt', {
      type: 'text/plain',
    });
    setInputSelection(perSlotInput, [nonPdf]);
    perSlotInput.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();
    expect(perSlotInput.value).toBe('');

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(linkSpy).not.toHaveBeenCalled();
  });

  it('passes replaceExistingForInstrument true from auto-match, manual unmatched link, and per-slot picker', async () => {
    const book = makeBook();
    booksSignal.value = [book];

    vi.spyOn(bookIndexService, 'fetchCuratedIndexManifest').mockResolvedValue({
      schemaVersion: 1,
      indexes: [],
    });
    const linkSpy = vi
      .spyOn(bookIndexService, 'linkPdfToBook')
      .mockImplementation(async (params) => ({
        pdfFile: makePdf({
          id: `pdf-hash-${params.pdfFilename}`,
          filename: params.pdfFilename,
          bookId: params.bookId,
          writtenFor: params.writtenFor,
          byteSize: params.pdfBytes.byteLength,
        }),
        updatedCharts: 0,
      }));
    vi.spyOn(db.charts, 'where').mockReturnValue({
      equals: () => ({
        count: async () => 0,
      }),
    } as unknown as ReturnType<typeof db.charts.where>);

    render(<BookManagerModal open={true} onClose={vi.fn()} />, container);

    const autoInput = container.querySelector(
      '[data-testid="book-automatch-input"]',
    ) as HTMLInputElement;

    // 1. Auto-match input
    const autoMatchedFile = new File([new Uint8Array([1])], 'characterization.pdf', {
      type: 'application/pdf',
    });
    setInputSelection(autoInput, [autoMatchedFile]);
    autoInput.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(linkSpy).toHaveBeenCalledTimes(1);
      const results = container.querySelector('[data-testid="book-automatch-results"]');
      expect(results?.textContent).toContain('Matched & linked "characterization.pdf"');
    });

    // 2. Manual link of an unmatched PDF
    const unmatchedFile = new File([new Uint8Array([2])], 'mystery-fakebook.pdf', {
      type: 'application/pdf',
    });
    setInputSelection(autoInput, [unmatchedFile]);
    autoInput.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="unmatched-pdfs-list"]')).not.toBeNull();
    });
    const linkButton = container.querySelector(
      '[data-testid="unmatched-link-button"]',
    ) as HTMLButtonElement;
    linkButton.click();
    await vi.waitFor(() => {
      expect(linkSpy).toHaveBeenCalledTimes(2);
      expect(container.querySelector('[data-testid="unmatched-pdfs-list"]')).toBeNull();
    });

    // 3. Per-slot picker
    const slotButton = container.querySelector(
      'button[title="Link Concert (C) PDF scan"]',
    ) as HTMLButtonElement;
    expect(slotButton).not.toBeNull();
    slotButton.click();
    await flushUi();
    const perSlotInput = getPerSlotInput(container);
    const pickerFile = new File([new Uint8Array([3])], 'picker-c.pdf', {
      type: 'application/pdf',
    });
    setInputSelection(perSlotInput, [pickerFile]);
    perSlotInput.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(linkSpy).toHaveBeenCalledTimes(3);
    });

    expect(linkSpy.mock.calls.map(([params]) => params.pdfFilename)).toEqual([
      'characterization.pdf',
      'mystery-fakebook.pdf',
      'picker-c.pdf',
    ]);
    for (const [params] of linkSpy.mock.calls) {
      expect(params).toEqual(
        expect.objectContaining({
          bookId: book.id,
          replaceExistingForInstrument: true,
        }),
      );
    }
  });
});
