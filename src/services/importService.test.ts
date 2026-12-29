import fs from 'node:fs';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoBlobStore, IdbBlobStore } from '../storage/blobStore';
import { createDb, type HipFolioDb } from '../storage/db';
import { sha256Hex } from '../storage/hash';
import {
  checkSyntheticE2eFixtures,
  SYNTHETIC_IGBSET_PATH,
  SYNTHETIC_PDF_PATH,
} from '../test/checkSyntheticE2eFixtures';
import { linkPdfToBook } from './bookIndexService';
import {
  analyzeProjectBookImport,
  applyProjectBookImport,
  clearBookProjectAssignments,
  createSetlistFromText,
  deleteChordBook,
  importIgbsetWithPdfs,
  importIrealPlaylist,
  isChordBook,
  resolvePlaceholdersForPdf,
} from './importService';

describe('importService — committed synthetic fixture (required)', () => {
  let testDb: HipFolioDb;
  let blobStore: IdbBlobStore;
  let igbsetText: string;
  let pdfBytes: Uint8Array;
  const realPageCount = async (bytes: Uint8Array) =>
    (await PDFDocument.load(bytes, { updateMetadata: false })).getPageCount();

  beforeAll(() => {
    checkSyntheticE2eFixtures();
    igbsetText = fs.readFileSync(SYNTHETIC_IGBSET_PATH, 'utf-8');
    pdfBytes = new Uint8Array(fs.readFileSync(SYNTHETIC_PDF_PATH));
  });

  beforeEach(async () => {
    testDb = createDb(`test-synthetic-import-db-${Math.random()}`);
    await testDb.open();
    blobStore = new IdbBlobStore(testDb);
  });

  it('imports synthetic-gig.igbset + PDF bytes with placeholders, grouping, and re-import dedupe', async () => {
    // Uploaded hyphenated filename; the .igbset references `synthetic_gig.pdf`.
    const result = await importIgbsetWithPdfs({
      igbsetText,
      igbsetFilename: 'synthetic-gig.igbset',
      pdfFiles: [{ name: 'synthetic-gig.pdf', bytes: pdfBytes }],
      projectId: 'proj-synth',
      db: testDb,
      blobStore,
      getPageCount: realPageCount,
    });

    expect(result.setlist.name).toBe('synthetic-gig');
    expect(result.setlist.items).toHaveLength(17);
    expect(result.importedPdfs).toBe(1);
    expect(result.reusedPdfs).toBe(0);
    expect(result.createdCharts).toBe(15);
    expect(result.createdSongs).toBe(16); // 17 entries, duplicate-title pair shares one Song
    expect(result.unmatchedEntries).toEqual(['Impromptu Encore', 'House Lights']);

    const pdfs = await testDb.pdfFiles.toArray();
    expect(pdfs).toHaveLength(1);
    expect(pdfs[0]).toMatchObject({
      id: await sha256Hex(pdfBytes),
      filename: 'synthetic-gig.pdf',
      pageCount: 18,
      byteSize: pdfBytes.byteLength,
    });
    expect(await blobStore.has(pdfs[0].id)).toBe(true);

    const items = result.setlist.items;
    expect(items.slice(0, 15).every((i) => i.kind === 'chart')).toBe(true);
    const placeholders = items.filter((i) => i.kind === 'placeholder');
    expect(placeholders).toHaveLength(2);
    expect(placeholders[0]).toMatchObject({
      title: 'Impromptu Encore',
      note: 'By Ear',
      sourceHint: { pdfFilename: 'missing-encore-sheet.pdf', startPage: 1, pageCount: 1 },
    });
    expect(placeholders[1]).toMatchObject({
      title: 'House Lights',
      sourceHint: { pdfFilename: 'missing-encore-sheet.pdf', startPage: 2, pageCount: 1 },
    });
    expect(items[15]).toBe(placeholders[0]);
    expect(items[16]).toBe(placeholders[1]);

    const charts = await testDb.charts.toArray();
    const songs = await testDb.songs.toArray();
    const songTitle = (songId: string) => songs.find((s) => s.id === songId)?.title;
    const chartFor = (title: string) => charts.filter((c) => songTitle(c.songId) === title);

    expect(chartFor('Two-Page Feature')).toMatchObject([{ pdfStartPage: 5, pageCount: 2 }]);
    expect(chartFor('Three-Page Suite')).toMatchObject([{ pdfStartPage: 8, pageCount: 3 }]);
    expect(chartFor('Last Call')).toMatchObject([{ pdfStartPage: 18, pageCount: 1 }]);
    expect(chartFor('Soundcheck Swing & Sway')).toHaveLength(1);

    // Duplicate-title pair groups into one Song with two chart editions.
    const dupSongs = songs.filter((s) => s.normalizedTitle === 'duplicate theme');
    expect(dupSongs).toHaveLength(1);
    const dupCharts = chartFor('Duplicate Theme').sort(
      (a, b) => (a.pdfStartPage ?? 0) - (b.pdfStartPage ?? 0),
    );
    expect(dupCharts).toHaveLength(2);
    expect(dupCharts[0]).toMatchObject({ pdfStartPage: 12, label: undefined });
    expect(dupCharts[1]).toMatchObject({ pdfStartPage: 13, label: 'Alternate Edition' });

    // Re-import with the underscore filename variant: same bytes are reused, no new charts.
    const chartCountBefore = charts.length;
    const again = await importIgbsetWithPdfs({
      igbsetText,
      igbsetFilename: 'synthetic-gig.igbset',
      pdfFiles: [{ name: 'synthetic_gig.pdf', bytes: pdfBytes }],
      projectId: 'proj-synth',
      db: testDb,
      blobStore,
      getPageCount: realPageCount,
    });
    expect(again.importedPdfs).toBe(0);
    expect(again.reusedPdfs).toBe(1);
    expect(again.createdCharts).toBe(0);
    expect(again.createdSongs).toBe(0);
    expect(again.setlist.items).toHaveLength(17);
    expect(await testDb.charts.count()).toBe(chartCountBefore);
    const reusedPdf = await testDb.pdfFiles.get(pdfs[0].id);
    expect(reusedPdf?.aliases).toContain('synthetic_gig.pdf');
    expect(await testDb.pdfFiles.count()).toBe(1);
  });
});

describe('importService', () => {
  let testDb: HipFolioDb;
  let blobStore: IdbBlobStore;

  beforeEach(async () => {
    testDb = createDb(`test-import-db-${Math.random()}`);
    await testDb.open();
    blobStore = new IdbBlobStore(testDb);
  });

  it.each(['.igbset', 'Project Book'] as const)(
    'does not publish %s metadata if storage resets during page extraction',
    async (kind) => {
      const file = { name: 'Tune.pdf', bytes: new Uint8Array([1, 2, 3]) };
      const hash = await sha256Hex(file.bytes);
      await blobStore.put(hash, file.bytes);
      const getPageCount = async () => {
        await new AutoBlobStore(testDb).clear();
        return 1;
      };
      const options = { db: testDb, blobStore, projectId: 'proj-reset', getPageCount };
      const plan = await analyzeProjectBookImport({
        files: [file],
        db: testDb,
        projectId: options.projectId,
        defaultTransposition: 'C',
      });
      const publication =
        kind === '.igbset'
          ? importIgbsetWithPdfs({
              ...options,
              igbsetText:
                '<plist><array><string>1~1~Tune.pdf~1~0~0~1~Tune</string></array></plist>',
              igbsetFilename: 'Tune.igbset',
              pdfFiles: [file],
            })
          : applyProjectBookImport({ ...options, plan });

      await expect(publication).rejects.toThrow('Local data was reset during the operation');
      expect(await blobStore.has(hash)).toBe(false);
      expect(await testDb.pdfFiles.count()).toBe(0);
      expect(await testDb.charts.count()).toBe(0);
      expect(await testDb.setlists.count()).toBe(0);
    },
  );

  it('imports synthetic .igbset with PDF normalization, song grouping, and deduplication', async () => {
    const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<array>
  <string>1~70~gig_set 2026.pdf~2263~0~0~1~  Pensativa||DAus Book 22</string>
  <string>2~70~gig_set 2026.pdf~335~0~0~2~Along Came Betty</string>
  <string>4~70~gig_set 2026.pdf~60~0~0~1~Pensativa</string>
</array>
</plist>`;
    const pdfBytes = new Uint8Array([1, 2, 3, 4]);
    const res1 = await importIgbsetWithPdfs({
      igbsetText: sampleXml,
      igbsetFilename: 'gig-set.igbset',
      pdfFiles: [{ name: 'gig-set-2026.pdf', bytes: pdfBytes }],
      projectId: 'proj-1',
      db: testDb,
      blobStore,
      getPageCount: async () => 4,
    });
    expect(res1.setlist.items).toHaveLength(3);
    expect(res1.importedPdfs).toBe(1);
    expect(res1.createdCharts).toBe(3);
    expect(res1.createdSongs).toBe(2); // Pensativa grouped into 1 canonical Song

    const res2 = await importIgbsetWithPdfs({
      igbsetText: sampleXml,
      igbsetFilename: 'gig-set.igbset',
      pdfFiles: [{ name: 'gig_set 2026.pdf', bytes: pdfBytes }],
      projectId: 'proj-1',
      db: testDb,
      blobStore,
      getPageCount: async () => 4,
    });
    expect(res2.reusedPdfs).toBe(1);
    expect(res2.createdCharts).toBe(0);
  });

  // Optional local-only real fixture (gitignored, copyrighted). Not required in CI.
  const realFixturePath = path.resolve(__dirname, '../../set-dec-2026_flat.igbset');
  it.skipIf(!fs.existsSync(realFixturePath))(
    'local-only (optional): imports root set-dec-2026_flat.igbset when present',
    async () => {
      const igbsetText = fs.readFileSync(realFixturePath, 'utf-8');

      const pdfBytes = new Uint8Array([10, 20, 30, 40]);
      // The fixture has pdfFilename: "set_dec 2026.pdf"
      const pdfFiles = [{ name: 'set_dec 2026.pdf', bytes: pdfBytes }];

      const result = await importIgbsetWithPdfs({
        igbsetText,
        igbsetFilename: 'set-dec-2026_flat.igbset',
        pdfFiles,
        projectId: 'proj-1',
        db: testDb,
        blobStore,
        getPageCount: async () => 31,
      });

      expect(result.setlist.items).toHaveLength(29);
      expect(result.importedPdfs).toBe(1);
      expect(result.reusedPdfs).toBe(0);
      expect(result.createdCharts).toBe(29);

      const totalChartsBeforeReimport = (await testDb.charts.toArray()).length;

      // Re-import the same PDF bytes with a normalized filename variant to test reuse
      const result2 = await importIgbsetWithPdfs({
        igbsetText,
        igbsetFilename: 'set-dec-2026_flat.igbset',
        pdfFiles: [{ name: 'set-dec-2026.pdf', bytes: pdfBytes }],
        projectId: 'proj-1',
        db: testDb,
        blobStore,
        getPageCount: async () => 31,
      });

      expect(result2.importedPdfs).toBe(0);
      expect(result2.reusedPdfs).toBe(1);
      expect(result2.createdCharts).toBe(0); // Reuses existing charts without duplicates!

      const totalChartsAfterReimport = (await testDb.charts.toArray()).length;
      expect(totalChartsAfterReimport).toBe(totalChartsBeforeReimport);

      // Verify Pensativa grouping into 1 Song with multiple charts
      const songs = await testDb.songs.toArray();
      const pensativaSong = songs.find((s) => s.title.toLowerCase() === 'pensativa');
      expect(pensativaSong).toBeDefined();

      const charts = await testDb.charts
        .where('songId')
        .equals(pensativaSong?.id ?? '')
        .toArray();
      expect(charts.length).toBeGreaterThanOrEqual(2);
    },
  );

  it('rejects identical PDFs under different paths instead of sharing one decision between rows', async () => {
    const bytes = new Uint8Array([10, 20, 30]);
    const file = { name: 'Tune.pdf', bytes, relativePath: 'C/Tune.pdf' };
    const params = { projectId: 'proj-duplicate', db: testDb };
    await expect(
      analyzeProjectBookImport({
        ...params,
        files: [file, { ...file, relativePath: 'Bb/Tune.pdf' }],
      }),
    ).rejects.toThrow('Duplicate PDF in this batch: "Bb/Tune.pdf"');
    const plan = await analyzeProjectBookImport({
      ...params,
      files: [file],
      defaultTransposition: 'C',
    });
    await expect(
      applyProjectBookImport({
        ...params,
        plan: { ...plan, entries: [...plan.entries, ...plan.entries] },
        blobStore,
        getPageCount: async () => 1,
      }),
    ).rejects.toThrow('Duplicate PDF in this batch');
    expect(await testDb.charts.count()).toBe(0);
    expect(await blobStore.has(plan.entries[0].hash)).toBe(false);
  });

  it('handles project book import lifecycle: unchanged, unresolved, explicit replace, and stale', async () => {
    const projectId = 'proj-book-1';
    const v1Bytes = new Uint8Array([1, 1, 1]);
    const v2Bytes = new Uint8Array([2, 2, 2]);

    // Initial import of v1
    const initialPlan = await analyzeProjectBookImport({
      files: [{ name: 'Along Came Betty.pdf', bytes: v1Bytes }],
      projectId,
      db: testDb,
    });
    expect(initialPlan.summary.new).toBe(1);

    const initialResult = await applyProjectBookImport({
      plan: initialPlan,
      projectId,
      db: testDb,
      blobStore,
      getPageCount: async () => 2,
    });
    expect(initialResult.added).toBe(1);

    const chartsBefore = await testDb.charts.toArray();
    expect(chartsBefore).toHaveLength(1);
    const chartId = chartsBefore[0].id;
    const v1Hash = chartsBefore[0].pdfId;

    // Re-import identical v1 -> unchanged
    const unchangedPlan = await analyzeProjectBookImport({
      files: [{ name: 'Along Came Betty.pdf', bytes: v1Bytes }],
      projectId,
      db: testDb,
    });
    expect(unchangedPlan.summary.unchanged).toBe(1);

    // Import v2 (updated -> replace)
    const v2Plan = await analyzeProjectBookImport({
      files: [{ name: 'Along Came Betty.pdf', bytes: v2Bytes }],
      projectId,
      db: testDb,
    });
    expect(v2Plan.summary.updated).toBe(1);
    expect(v2Plan.entries[0].existingChartId).toBe(chartId);

    expect(v2Plan.entries[0].candidate?.existingPdfId).toBe(v1Hash);
    const newBytes = new Uint8Array([90, 90, 90]);
    const mixedPlan = await analyzeProjectBookImport({
      files: [v2Plan.entries[0].file, { name: 'Cherokee.pdf', bytes: newBytes }],
      projectId,
      db: testDb,
      defaultTransposition: 'C',
    });
    const inspected: Uint8Array[] = [];
    expect(
      await applyProjectBookImport({
        plan: mixedPlan,
        projectId,
        db: testDb,
        blobStore,
        getPageCount: async (bytes) => {
          inspected.push(bytes);
          return 1;
        },
      }),
    ).toEqual({ added: 1, replaced: 0, skipped: 1 });
    expect(inspected).toEqual([newBytes]);
    expect(await testDb.charts.get(chartId)).toEqual(chartsBefore[0]);
    expect(await testDb.pdfFiles.get(v2Plan.entries[0].hash)).toBeUndefined();
    expect(await blobStore.has(v2Plan.entries[0].hash)).toBe(false);

    const conflictPlan = await analyzeProjectBookImport({
      files: [
        v2Plan.entries[0].file,
        { name: 'Along Came Betty.pdf', bytes: new Uint8Array([3, 3, 3]) },
      ],
      projectId,
      db: testDb,
      defaultTransposition: 'C',
    });
    expect(conflictPlan.summary.updated).toBe(2);
    await expect(
      applyProjectBookImport({
        plan: conflictPlan,
        projectId,
        db: testDb,
        blobStore,
        decisions: Object.fromEntries(conflictPlan.entries.map((entry) => [entry.hash, 'replace'])),
        getPageCount: async () => 1,
      }),
    ).rejects.toThrow('Multiple PDFs are set to replace');
    expect(await testDb.charts.get(chartId)).toEqual(chartsBefore[0]);
    for (const entry of conflictPlan.entries) expect(await blobStore.has(entry.hash)).toBe(false);

    const staleReplacePlan = await analyzeProjectBookImport({
      files: [
        { name: 'Stardust.pdf', bytes: new Uint8Array([4, 4, 4]) },
        { name: 'Along Came Betty.pdf', bytes: new Uint8Array([5, 5, 5]) },
      ],
      projectId,
      db: testDb,
      defaultTransposition: 'C',
    });
    expect(staleReplacePlan.entries.map(({ status }) => status)).toEqual(['new', 'updated']);

    // Simulate chart having custom pdfPages before replacement
    await testDb.charts.update(chartId, { pdfPages: [1, 2] });

    const applyReplaceResult = await applyProjectBookImport({
      plan: v2Plan,
      decisions: { [v2Plan.entries[0].hash]: 'replace' },
      projectId,
      db: testDb,
      blobStore,
      getPageCount: async () => 3,
    });
    expect(applyReplaceResult.replaced).toBe(1);

    const chartAfterReplace = await testDb.charts.get(chartId);
    expect(chartAfterReplace?.pageCount).toBe(3);
    expect(chartAfterReplace?.supersededPdfHashes).toContain(v1Hash);
    expect(chartAfterReplace?.pdfPages).toBeUndefined(); // Stale pdfPages cleared!

    await expect(
      applyProjectBookImport({
        plan: staleReplacePlan,
        decisions: { [staleReplacePlan.entries[1].hash]: 'replace' },
        projectId,
        db: testDb,
        blobStore,
        getPageCount: async () => 3,
      }),
    ).rejects.toThrow('replacement target for "Along Came Betty.pdf" changed');
    expect(await testDb.charts.get(chartId)).toEqual(chartAfterReplace);
    expect(await testDb.charts.count()).toBe(2);
    for (const { hash } of staleReplacePlan.entries) {
      expect(await testDb.pdfFiles.get(hash)).toBeUndefined();
      expect(await blobStore.has(hash)).toBe(false);
    }

    // Re-import old v1 -> stale!
    const stalePlan = await analyzeProjectBookImport({
      files: [{ name: 'Along Came Betty.pdf', bytes: v1Bytes }],
      projectId,
      db: testDb,
    });
    expect(stalePlan.summary.stale).toBe(1);
  });

  it('rejects Keep Both when the reviewed chart has been reassigned to a different song', async () => {
    const projectId = 'proj-keep-both';
    const context = { projectId, db: testDb, defaultTransposition: 'C' } as const;
    const apply = { projectId, db: testDb, blobStore, getPageCount: async () => 1 };
    const name = 'Along Came Betty.pdf';
    const initial = await analyzeProjectBookImport({
      ...context,
      files: [{ name, bytes: new Uint8Array([1]) }],
    });
    await applyProjectBookImport({ ...apply, plan: initial });
    const [chart] = await testDb.charts.toArray();
    const plan = await analyzeProjectBookImport({
      ...context,
      files: [{ name, bytes: new Uint8Array([2]) }],
    });
    const [entry] = plan.entries;
    expect(entry).toMatchObject({
      status: 'updated',
      matchedExistingSongId: chart.songId,
      candidate: { existingChartId: chart.id },
    });

    const newSong = {
      id: 'another-song',
      title: 'Cherokee',
      normalizedTitle: 'cherokee',
      aliases: [],
      tags: [],
      updatedAt: Date.now(),
    };
    await testDb.songs.add(newSong);
    await testDb.charts.update(chart.id, { songId: newSong.id });
    const keepBoth = { ...apply, plan, decisions: { [entry.hash]: 'separate' as const } };
    await expect(applyProjectBookImport(keepBoth)).rejects.toThrow(
      `Keep Both target for "${name}" changed`,
    );
    expect(await testDb.charts.toArray()).toEqual([{ ...chart, songId: newSong.id }]);
    expect(await testDb.pdfFiles.get(entry.hash)).toBeUndefined();
    expect(await blobStore.has(entry.hash)).toBe(false);

    // Reassign after the preflight passes, while the importer checks an already-stored blob.
    await testDb.charts.update(chart.id, { songId: chart.songId });
    await blobStore.put(entry.hash, entry.file.bytes);
    const hasSpy = vi.spyOn(blobStore, 'has').mockImplementationOnce(async () => {
      await testDb.charts.update(chart.id, { songId: newSong.id });
      return true;
    });
    await expect(applyProjectBookImport(keepBoth)).rejects.toThrow(
      `Keep Both target for "${name}" changed`,
    );
    expect(hasSpy).toHaveBeenCalledWith(entry.hash);
    hasSpy.mockRestore();
    expect(await testDb.pdfFiles.get(entry.hash)).toBeUndefined();
    expect(await testDb.charts.toArray()).toEqual([{ ...chart, songId: newSong.id }]);

    await testDb.charts.update(chart.id, { songId: chart.songId });
    expect(await applyProjectBookImport(keepBoth)).toEqual({ added: 1, replaced: 0, skipped: 0 });
    expect(await testDb.charts.where('pdfId').equals(entry.hash).first()).toMatchObject({
      songId: chart.songId,
    });
  });

  it('classifies a replaced Book scan hash as stale after Book relink records it on an affected chart', async () => {
    const projectId = 'proj-book-relink';
    const bookId = 'book:relink-stale';
    const oldBytes = new Uint8Array([11, 12, 13]);
    const newBytes = new Uint8Array([21, 22, 23]);
    const oldHash = await sha256Hex(oldBytes);
    const newHash = await sha256Hex(newBytes);

    await testDb.books.put({
      id: bookId,
      title: 'Relink Book',
      projectIds: [projectId],
      updatedAt: 1000,
    });
    await blobStore.put(oldHash, oldBytes);
    await testDb.pdfFiles.put({
      id: oldHash,
      filename: 'old-scan.pdf',
      aliases: [],
      pageCount: 2,
      byteSize: oldBytes.byteLength,
      bookId,
      kind: 'fakebook',
      writtenFor: 'C',
      projectIds: [projectId],
      pageAnchors: [],
      createdAt: 1000,
    });
    await testDb.charts.put({
      id: 'chart-relink',
      songId: 'song-relink',
      bookId,
      bookPage: 1,
      pageCount: 2,
      supersededPdfHashes: [],
      projectIds: [projectId],
      tags: [],
      updatedAt: 1000,
    });

    const linkResult = await linkPdfToBook({
      bookId,
      pdfBytes: newBytes,
      pdfFilename: 'new-scan.pdf',
      writtenFor: 'C',
      replaceExistingForInstrument: true,
      db: testDb,
      blobStore,
      getPageCount: async () => 2,
    });

    expect(linkResult.unlinkedPreviousPdfId).toBe(oldHash);
    expect(linkResult.pdfFile.id).toBe(newHash);
    expect(linkResult.updatedCharts).toBe(1);
    const chartAfter = await testDb.charts.get('chart-relink');
    expect(chartAfter?.supersededPdfHashes).toEqual([oldHash]);

    const plan = await analyzeProjectBookImport({
      files: [{ name: 'Relink Tune.pdf', bytes: oldBytes }],
      projectId,
      defaultTransposition: 'C',
      db: testDb,
    });
    expect(plan.summary.stale).toBe(1);
    expect(plan.entries[0]?.status).toBe('stale');
  });

  it('classifies existing SHA-256 PDF as new when importing into a different project, and unchanged once added', async () => {
    const projectA = 'proj-A';
    const projectB = 'proj-B';
    const sharedBytes = new Uint8Array([8, 8, 8]);

    // Import into Project A
    const planA = await analyzeProjectBookImport({
      files: [{ name: 'Donna Lee.pdf', bytes: sharedBytes }],
      projectId: projectA,
      db: testDb,
    });
    expect(planA.summary.new).toBe(1);

    await applyProjectBookImport({
      plan: planA,
      projectId: projectA,
      db: testDb,
      blobStore,
      getPageCount: async () => 1,
    });

    // Analyze for Project B (PDF exists in db, but not yet in Project B) -> must be 'new'
    const planB1 = await analyzeProjectBookImport({
      files: [{ name: 'Donna Lee.pdf', bytes: sharedBytes }],
      projectId: projectB,
      db: testDb,
    });
    expect(planB1.summary.new).toBe(1);
    expect(planB1.summary.unchanged).toBe(0);

    // Apply for Project B
    await applyProjectBookImport({
      plan: planB1,
      projectId: projectB,
      db: testDb,
      blobStore,
      getPageCount: async () => 1,
    });

    // Analyze for Project B again -> now it is in Project B -> 'unchanged'
    const planB2 = await analyzeProjectBookImport({
      files: [{ name: 'Donna Lee.pdf', bytes: sharedBytes }],
      projectId: projectB,
      db: testDb,
    });
    expect(planB2.summary.unchanged).toBe(1);
    expect(planB2.summary.new).toBe(0);
  });

  it('creates setlist from text with sections, matched charts, and placeholders with keys/notes', async () => {
    const projectId = 'proj-text-1';
    // Seed a song and chart so matching succeeds for one item
    const songId = 'song-test-1';
    const chartId = 'chart-test-1';
    const now = Date.now();

    await testDb.songs.put({
      id: songId,
      title: 'Along Came Betty',
      normalizedTitle: 'along came betty',
      aliases: [],
      tags: [],
      updatedAt: now,
    });
    await testDb.charts.put({
      id: chartId,
      songId,
      pageCount: 2,
      projectIds: [projectId],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: now,
    });

    const text = `
      Set 1:
      Along Came Betty (C) - swing feel
      Unmatched Tune X (F maj) - optional note
      Set 2:
      Ruby, My Dear (Bb min)
    `;

    const result = await createSetlistFromText({
      name: 'Pasted Gig',
      text,
      projectId,
      db: testDb,
    });

    expect(result.sectionCount).toBe(2);
    expect(result.matchedCount).toBe(1);
    expect(result.placeholderCount).toBe(2);

    const items = result.setlist.items;
    expect(items[0].kind).toBe('section');
    if (items[0].kind === 'section') {
      expect(items[0].title).toBe('Set 1');
    }

    expect(items[1].kind).toBe('chart');
    if (items[1].kind === 'chart') {
      expect(items[1].chartId).toBe(chartId);
      expect(items[1].note).toBe('swing feel');
      expect(items[1].targetKey?.display).toBe('C');
    }

    expect(items[2].kind).toBe('placeholder');
    if (items[2].kind === 'placeholder') {
      expect(items[2].title).toBe('Unmatched Tune X');
      expect(items[2].key?.display).toBe('F');
      expect(items[2].note).toBe('optional note');
    }

    expect(items[3].kind).toBe('section');
    if (items[3].kind === 'section') {
      expect(items[3].title).toBe('Set 2');
    }

    expect(items[4].kind).toBe('placeholder');
    if (items[4].kind === 'placeholder') {
      expect(items[4].title).toBe('Ruby, My Dear');
      expect(items[4].key?.display).toBe('Bbm');
      expect(items[4].key?.quality).toBe('min');
    }
  });

  it('groups multi-transposition folder drop under 1 Song and 3 sibling Charts', async () => {
    const projectId = 'proj-autumn';
    const cBytes = new Uint8Array([10, 10, 10]);
    const bbBytes = new Uint8Array([20, 20, 20]);
    const ebBytes = new Uint8Array([30, 30, 30]);

    const cHash = await sha256Hex(cBytes);
    const bbHash = await sha256Hex(bbBytes);
    const ebHash = await sha256Hex(ebBytes);

    const plan = await analyzeProjectBookImport({
      files: [
        { name: 'C/Autumn Leaves.pdf', bytes: cBytes },
        { name: 'Bb/Autumn Leaves.pdf', bytes: bbBytes },
        { name: 'Eb/Autumn Leaves.pdf', bytes: ebBytes },
      ],
      projectId,
      db: testDb,
    });

    expect(plan.entries).toHaveLength(3);
    expect(plan.entries[0].transposition).toBe('C');
    expect(plan.entries[0].cleanTitle).toBe('Autumn Leaves');
    expect(plan.entries[1].transposition).toBe('Bb');
    expect(plan.entries[1].cleanTitle).toBe('Autumn Leaves');
    expect(plan.entries[2].transposition).toBe('Eb');
    expect(plan.entries[2].cleanTitle).toBe('Autumn Leaves');

    await applyProjectBookImport({
      plan,
      projectId,
      db: testDb,
      blobStore,
      getPageCount: async () => 2,
    });

    const songs = await testDb.songs.toArray();
    expect(songs).toHaveLength(1);
    expect(songs[0].title).toBe('Autumn Leaves');

    const charts = await testDb.charts.toArray();
    expect(charts).toHaveLength(3);
    expect(charts.every((c) => c.songId === songs[0].id)).toBe(true);
    expect(charts.find((c) => c.writtenFor === 'C')?.pdfId).toBe(cHash);
    expect(charts.find((c) => c.writtenFor === 'Bb')?.pdfId).toBe(bbHash);
    expect(charts.find((c) => c.writtenFor === 'Eb')?.pdfId).toBe(ebHash);

    const pdfFiles = await testDb.pdfFiles.toArray();
    expect(pdfFiles).toHaveLength(3);
    expect(pdfFiles.map((p) => p.id).sort()).toEqual([cHash, bbHash, ebHash].sort());
  });

  it('adds sibling Chart on existing Song for consecutive batches with different defaultTransposition', async () => {
    const projectId = 'proj-blue-bossa';
    const cBytes = new Uint8Array([40, 40, 40]);
    const bbBytes = new Uint8Array([50, 50, 50]);

    const cHash = await sha256Hex(cBytes);
    const bbHash = await sha256Hex(bbBytes);

    // Batch 1: defaultTransposition: 'C'
    const plan1 = await analyzeProjectBookImport({
      files: [{ name: 'Blue Bossa.pdf', bytes: cBytes }],
      projectId,
      defaultTransposition: 'C',
      db: testDb,
    });

    expect(plan1.entries[0].transposition).toBe('C');
    expect(plan1.entries[0].detectedBy).toBe('batch');

    await applyProjectBookImport({
      plan: plan1,
      projectId,
      db: testDb,
      blobStore,
      getPageCount: async () => 1,
    });

    const songs1 = await testDb.songs.toArray();
    expect(songs1).toHaveLength(1);
    expect(songs1[0].title).toBe('Blue Bossa');

    const charts1 = await testDb.charts.toArray();
    expect(charts1).toHaveLength(1);
    expect(charts1[0].pdfId).toBe(cHash);
    expect(charts1[0].writtenFor).toBe('C');

    // Batch 2: defaultTransposition: 'Bb'
    const plan2 = await analyzeProjectBookImport({
      files: [{ name: 'Blue Bossa.pdf', bytes: bbBytes }],
      projectId,
      defaultTransposition: 'Bb',
      db: testDb,
    });

    expect(plan2.entries[0].status).toBe('new');
    expect(plan2.entries[0].transposition).toBe('Bb');
    expect(plan2.entries[0].detectedBy).toBe('batch');
    expect(plan2.entries[0].matchedExistingSongId).toBe(songs1[0].id);

    await applyProjectBookImport({
      plan: plan2,
      projectId,
      db: testDb,
      blobStore,
      getPageCount: async () => 1,
    });

    const songs2 = await testDb.songs.toArray();
    expect(songs2).toHaveLength(1); // Still 1 Song!

    const charts2 = await testDb.charts.toArray();
    expect(charts2).toHaveLength(2); // 2 clean sibling charts on the same Song!
    const cChart = charts2.find((c) => c.writtenFor === 'C');
    const bbChart = charts2.find((c) => c.writtenFor === 'Bb');
    expect(cChart?.id).toBe(charts1[0].id);
    expect(cChart?.pdfId).toBe(cHash);
    expect(bbChart?.songId).toBe(songs1[0].id);
    expect(bbChart?.pdfId).toBe(bbHash);

    const pdfFiles = await testDb.pdfFiles.toArray();
    expect(pdfFiles).toHaveLength(2);
  });

  it('attaches sourceHint to unmatched .igbset placeholders and auto-heals them when companion PDF is uploaded later', async () => {
    const projectId = 'proj-auto-heal';
    const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<array>
  <string>1~70~gig_set 2026.pdf~2263~0~0~1~  Pensativa||DAus Book 22</string>
  <string>2~70~gig_set 2026.pdf~335~0~0~2~Along Came Betty</string>
  <string>5~70~other_book.pdf~60~0~0~1~Unrelated Tune</string>
</array>
</plist>`;

    // 1. Import .igbset WITHOUT any companion PDF
    const igbRes = await importIgbsetWithPdfs({
      igbsetText: sampleXml,
      igbsetFilename: 'gig-set.igbset',
      pdfFiles: [],
      projectId,
      db: testDb,
      blobStore,
    });

    expect(igbRes.unmatchedEntries).toHaveLength(3);
    expect(igbRes.setlist.items).toHaveLength(3);

    const [p0, p1, p2] = igbRes.setlist.items;
    expect(p0.kind).toBe('placeholder');
    if (p0.kind === 'placeholder') {
      expect(p0.sourceHint).toEqual({
        pdfFilename: 'gig_set 2026.pdf',
        startPage: 1,
        pageCount: 1,
      });
      expect(p0.note).toBe('DAus Book 22');
    }
    expect(p1.kind).toBe('placeholder');
    if (p1.kind === 'placeholder') {
      expect(p1.sourceHint).toEqual({
        pdfFilename: 'gig_set 2026.pdf',
        startPage: 2,
        pageCount: 2,
      });
    }
    expect(p2.kind).toBe('placeholder');

    // 2. Later upload the matching PDF (normalized filename variant) via applyProjectBookImport
    const pdfBytes = new Uint8Array([9, 8, 7, 6]);
    const pdfHash = await sha256Hex(pdfBytes);
    const plan = await analyzeProjectBookImport({
      files: [{ name: 'gig-set-2026.pdf', bytes: pdfBytes }],
      projectId,
      db: testDb,
    });

    await applyProjectBookImport({
      plan,
      projectId,
      db: testDb,
      blobStore,
      getPageCount: async () => 10,
    });

    // 3. Verify the two matching placeholders were upgraded in-place to real page-sliced charts
    const healedSetlist = await testDb.setlists.get(igbRes.setlist.id);
    expect(healedSetlist).toBeDefined();
    expect(healedSetlist?.items).toHaveLength(3);

    const [h0, h1, h2] = healedSetlist?.items ?? [];
    expect(h0.id).toBe(p0.id);
    expect(h0.kind).toBe('chart');
    if (h0.kind === 'chart') {
      expect(h0.note).toBe('DAus Book 22');
      const c0 = await testDb.charts.get(h0.chartId);
      expect(c0?.pdfId).toBe(pdfHash);
      expect(c0?.pdfStartPage).toBe(1);
      expect(c0?.pageCount).toBe(1);
      expect(c0?.projectIds).toContain(projectId);
    }

    expect(h1.id).toBe(p1.id);
    expect(h1.kind).toBe('chart');
    if (h1.kind === 'chart') {
      const c1 = await testDb.charts.get(h1.chartId);
      expect(c1?.pdfId).toBe(pdfHash);
      expect(c1?.pdfStartPage).toBe(2);
      expect(c1?.pageCount).toBe(2);
      expect(c1?.projectIds).toContain(projectId);
    }

    // Unrelated placeholder remains a placeholder
    expect(h2.kind).toBe('placeholder');

    // Calling resolvePlaceholdersForPdf again is idempotent (0 remaining)
    const pdfFile = await testDb.pdfFiles.get(pdfHash);
    expect(pdfFile).toBeDefined();
    if (pdfFile) {
      const resolvedAgain = await resolvePlaceholdersForPdf(pdfFile, { db: testDb, projectId });
      expect(resolvedAgain).toBe(0);
    }
  });

  it('imports an iReal Pro playlist, matches existing songs without duplicates, persists chordChart, and is idempotent', async () => {
    // Seed an existing Song without composer (e.g. from a PDF import)
    await testDb.songs.put({
      id: 'existing-autumn-leaves',
      title: 'Autumn Leaves',
      normalizedTitle: 'autumn leaves',
      aliases: [],
      tags: [],
      updatedAt: 1000,
    });

    const payload = [
      'Autumn Leaves=Kosma Joseph==Medium Swing=G-==[*AT44C-7 |F7 |Bb^7 |Eb^7 Z=Jazz=140=3',
      'Blue Bossa=Dorham Kenny==Bossa Nova=C-==[*AT44C-7 |F-7 |Dh7 G7b9 |C-7 Z',
      'Jazz 1460',
    ].join('===');
    const irealUrl = `irealb://${encodeURIComponent(payload)}`;

    const res1 = await importIrealPlaylist(irealUrl, {
      projectId: 'proj-jazz',
      db: testDb,
    });

    expect(res1.playlistCount).toBe(1);
    expect(res1.songCount).toBe(2);
    expect(res1.matchedExistingSongs).toBe(1);
    expect(res1.newSongs).toBe(1);
    expect(res1.bookTitles).toEqual(['Jazz 1460 (iReal)']);

    const books = await testDb.books.toArray();
    expect(books).toHaveLength(1);
    expect(books[0].id).toBe('book:ireal-jazz-1460');
    expect(books[0].title).toBe('Jazz 1460 (iReal)');
    expect(books[0].projectIds).toEqual(['proj-jazz']);

    const songs = await testDb.songs.toArray();
    expect(songs).toHaveLength(2);
    const autumnSong = songs.find((s) => s.id === 'existing-autumn-leaves');
    expect(autumnSong?.composer).toBe('Kosma Joseph'); // Backfilled missing composer!

    const charts = await testDb.charts.toArray();
    expect(charts).toHaveLength(2);
    const autumnChart = charts.find((c) => c.songId === 'existing-autumn-leaves');
    expect(autumnChart?.bookId).toBe('book:ireal-jazz-1460');
    expect(autumnChart?.key).toEqual({ pitchClass: 7, display: 'Gm', quality: 'min' });
    expect(autumnChart?.chordChart).toEqual({
      sourceFormat: 'ireal',
      rawProgression: '[*AT44C-7 |F7 |Bb^7 |Eb^7 Z',
      style: 'Medium Swing',
      tempo: 140,
      repeats: 3,
    });

    // Re-importing the exact same playlist must be 100% idempotent (same IDs, no duplicate charts/songs/books)
    const res2 = await importIrealPlaylist(irealUrl, {
      projectId: 'proj-jazz',
      db: testDb,
    });

    expect(res2.songCount).toBe(2);
    expect(res2.matchedExistingSongs).toBe(2);
    expect(res2.newSongs).toBe(0);

    expect(await testDb.books.count()).toBe(1);
    expect(await testDb.songs.count()).toBe(2);
    expect(await testDb.charts.count()).toBe(2);
    const chartsAfter = await testDb.charts.toArray();
    expect(chartsAfter.find((c) => c.songId === 'existing-autumn-leaves')?.id).toBe(
      autumnChart?.id,
    );
  });

  it('imports a single-song iReal Pro link without creating a book and throws on invalid input', async () => {
    const singleUrl = `irealb://${encodeURIComponent(
      'So What=Davis Miles==Medium Swing=D-==[*AT44D-7 |D-7 |Eb-7 |D-7 Z',
    )}`;

    const res = await importIrealPlaylist(singleUrl, { db: testDb });
    expect(res.songCount).toBe(1);
    expect(res.newSongs).toBe(1);
    expect(res.bookTitles).toEqual([]);
    expect(await testDb.books.count()).toBe(0);

    const charts = await testDb.charts.toArray();
    expect(charts).toHaveLength(1);
    expect(charts[0].bookId).toBeUndefined();
    expect(charts[0].label).toBe('iReal Pro');
    expect(charts[0].chordChart?.sourceFormat).toBe('ireal');

    await expect(importIrealPlaylist('not a valid link', { db: testDb })).rejects.toThrow(
      /No valid iReal Pro songs/i,
    );
  });

  it('identifies chord books via book:ireal- prefix or all-chordChart membership', () => {
    const irealBook = {
      id: 'book:ireal-jazz-1460',
      title: 'Jazz 1460 (iReal)',
      projectIds: [],
      updatedAt: 1000,
    };
    const customChordBook = {
      id: 'book-custom-chords',
      title: 'Custom Chord Book',
      projectIds: [],
      updatedAt: 1000,
    };
    const pdfBook = {
      id: 'book-rb6',
      title: 'Real Book 6th',
      projectIds: [],
      updatedAt: 1000,
    };
    const mixedBook = {
      id: 'book-mixed',
      title: 'Mixed Book',
      projectIds: [],
      updatedAt: 1000,
    };
    const emptyBook = {
      id: 'book-empty',
      title: 'Empty Book',
      projectIds: [],
      updatedAt: 1000,
    };

    const charts = [
      {
        id: 'c-1',
        songId: 's-1',
        bookId: 'book-custom-chords',
        pageCount: 1,
        chordChart: { sourceFormat: 'ireal' as const, rawProgression: '[*AT44C^7 Z' },
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1000,
      },
      {
        id: 'c-2',
        songId: 's-2',
        bookId: 'book-rb6',
        pdfId: 'pdf-1',
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1000,
      },
      {
        id: 'c-3',
        songId: 's-3',
        bookId: 'book-mixed',
        pageCount: 1,
        chordChart: { sourceFormat: 'ireal' as const, rawProgression: '[*AT44F^7 Z' },
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1000,
      },
      {
        id: 'c-4',
        songId: 's-4',
        bookId: 'book-mixed',
        pdfId: 'pdf-2',
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1000,
      },
    ];

    expect(isChordBook(irealBook, [])).toBe(true);
    expect(isChordBook(customChordBook, charts)).toBe(true);
    expect(isChordBook(pdfBook, charts)).toBe(false);
    expect(isChordBook(mixedBook, charts)).toBe(false);
    expect(isChordBook(emptyBook, charts)).toBe(false);
  });

  it('clears project assignments on a book and all of its charts without touching other books', async () => {
    const bookId = 'book:ireal-jazz-1460';
    const otherBookId = 'book-rb6';

    await testDb.books.bulkPut([
      { id: bookId, title: 'Jazz 1460 (iReal)', projectIds: ['proj-1'], updatedAt: 1000 },
      { id: otherBookId, title: 'Real Book', projectIds: ['proj-1'], updatedAt: 1000 },
    ]);
    await testDb.charts.bulkPut([
      {
        id: 'c-1',
        songId: 's-1',
        bookId,
        pageCount: 1,
        chordChart: { sourceFormat: 'ireal', rawProgression: '[*AT44C^7 Z' },
        supersededPdfHashes: [],
        projectIds: ['proj-1'],
        tags: [],
        updatedAt: 1000,
      },
      {
        id: 'c-2',
        songId: 's-2',
        bookId,
        pageCount: 1,
        chordChart: { sourceFormat: 'ireal', rawProgression: '[*AT44F^7 Z' },
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1000,
      },
      {
        id: 'c-3',
        songId: 's-3',
        bookId: otherBookId,
        pdfId: 'pdf-1',
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: ['proj-1'],
        tags: [],
        updatedAt: 1000,
      },
    ]);

    const res = await clearBookProjectAssignments(bookId, testDb);
    expect(res).toEqual({ updatedCharts: 1 });

    const updatedBook = await testDb.books.get(bookId);
    expect(updatedBook?.projectIds).toEqual([]);
    expect((updatedBook?.updatedAt ?? 0) > 1000).toBe(true);

    const c1 = await testDb.charts.get('c-1');
    expect(c1?.projectIds).toEqual([]);
    expect((c1?.updatedAt ?? 0) > 1000).toBe(true);

    // Other book and its charts remain untouched
    const otherBook = await testDb.books.get(otherBookId);
    expect(otherBook?.projectIds).toEqual(['proj-1']);
    const c3 = await testDb.charts.get('c-3');
    expect(c3?.projectIds).toEqual(['proj-1']);
  });

  it('deletes a chord book and orphaned songs while preserving shared songs that also have a PDF chart', async () => {
    const bookId = 'book:ireal-jazz-1460';

    await testDb.books.put({
      id: bookId,
      title: 'Jazz 1460 (iReal)',
      projectIds: [],
      updatedAt: 1000,
    });
    await testDb.songs.bulkPut([
      {
        id: 'song-shared',
        title: 'Autumn Leaves',
        normalizedTitle: 'autumn leaves',
        aliases: [],
        tags: [],
        updatedAt: 1000,
      },
      {
        id: 'song-orphan',
        title: 'Chord Only Tune',
        normalizedTitle: 'chord only tune',
        aliases: [],
        tags: [],
        updatedAt: 1000,
      },
    ]);
    await testDb.charts.bulkPut([
      {
        id: 'chart-shared-pdf',
        songId: 'song-shared',
        pdfId: 'pdf-autumn',
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: ['proj-1'],
        tags: [],
        updatedAt: 1000,
      },
      {
        id: 'chart-shared-chord',
        songId: 'song-shared',
        bookId,
        pageCount: 1,
        chordChart: { sourceFormat: 'ireal', rawProgression: '[*AT44C-7 Z' },
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1000,
      },
      {
        id: 'chart-orphan-chord',
        songId: 'song-orphan',
        bookId,
        pageCount: 1,
        chordChart: { sourceFormat: 'ireal', rawProgression: '[*AT44D-7 Z' },
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1000,
      },
    ]);

    const res = await deleteChordBook(bookId, testDb);
    expect(res).toEqual({ deletedCharts: 2, deletedOrphanSongs: 1 });

    expect(await testDb.books.get(bookId)).toBeUndefined();
    expect(await testDb.charts.get('chart-shared-chord')).toBeUndefined();
    expect(await testDb.charts.get('chart-orphan-chord')).toBeUndefined();
    expect(await testDb.charts.get('chart-shared-pdf')).toBeDefined();

    // Shared song is preserved, orphan song is deleted
    expect(await testDb.songs.get('song-shared')).toBeDefined();
    expect(await testDb.songs.get('song-orphan')).toBeUndefined();
  });
});
