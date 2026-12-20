import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type APIRequestContext, expect, type Locator, type Page, test } from '@playwright/test';
import { strToU8, zipSync } from 'fflate';
import { SYNTHETIC_PDF_PATH } from '../src/test/checkSyntheticE2eFixtures';

const SERVER_URL = 'http://localhost:4196';
const LIBRARY_TABLES = [
  'books',
  'pdfFiles',
  'songs',
  'charts',
  'projects',
  'setlists',
  'audioTracks',
  'annotations',
  'settings',
  'blobs',
  'blobCatalog',
] as const;

type BuildName = 'qa' | 'rollback';

interface ServerState {
  active: BuildName;
  builds: Record<
    BuildName,
    {
      entry: string | null;
      base: string;
      swSha: string | null;
    }
  >;
}

interface SyntheticPdf {
  bytes: Uint8Array;
  filename: string;
  pageCount: number;
}

interface BackupMetadata {
  projects?: unknown[];
  books?: unknown[];
  songs?: unknown[];
  charts?: unknown[];
  setlists?: unknown[];
  pdfProjectIds?: string[];
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function buildBackup(
  pdfs: SyntheticPdf[],
  exportedAt: number,
  metadata: BackupMetadata = {},
): { hashes: string[]; sizes: Record<string, number>; buffer: Buffer } {
  const { pdfProjectIds = [], ...manifestMetadata } = metadata;
  const manifest = {
    schemaVersion: 1,
    exportedAt,
    scope: 'full',
    bundleKind: 'full-backup',
    includesPdfBlobs: true,
    ...manifestMetadata,
    pdfFiles: pdfs.map(({ bytes, filename, pageCount }) => ({
      id: sha256(bytes),
      filename,
      aliases: [],
      pageCount,
      byteSize: bytes.byteLength,
      kind: 'standalone',
      writtenFor: 'C',
      projectIds: [...pdfProjectIds],
      pageAnchors: [],
      createdAt: 1,
    })),
  };
  const entries: Record<string, Uint8Array> = {
    'manifest.json': strToU8(JSON.stringify(manifest)),
  };
  for (const { bytes } of pdfs) {
    entries[`blobs/${sha256(bytes)}.bin`] = bytes;
  }
  const zip = zipSync(entries, { level: 0 });
  return {
    hashes: pdfs.map(({ bytes }) => sha256(bytes)).sort(),
    sizes: Object.fromEntries(pdfs.map(({ bytes }) => [sha256(bytes), bytes.byteLength])),
    buffer: Buffer.from(zip),
  };
}

async function getServerState(request: APIRequestContext): Promise<ServerState> {
  const response = await request.get(`${SERVER_URL}/__test/state`);
  expect(response.ok()).toBe(true);
  return (await response.json()) as ServerState;
}

async function selectBuild(request: APIRequestContext, build: BuildName): Promise<void> {
  const response = await request.post(`${SERVER_URL}/__test/build`, { data: { build } });
  expect(response.ok()).toBe(true);
  expect((await response.json()) as { active: BuildName }).toMatchObject({ active: build });
}

function appUrl(base: string, suffix = ''): string {
  return new URL(`${base}${suffix}`, SERVER_URL).toString();
}

async function readStorage(page: Page) {
  return await page.evaluate(
    async (libraryTables) => {
      const describe = (error: unknown) =>
        error instanceof DOMException
          ? `${error.name}: ${error.message}`
          : error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error);
      const openDb = () =>
        new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open('HipFolioDb');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(new Error(`open: ${describe(request.error)}`));
        });
      const db = await openDb();
      try {
        const storeExists = (name: string) => db.objectStoreNames.contains(name);
        const readStore = <T>(name: string) => {
          if (!storeExists(name)) return Promise.resolve<T[]>([]);
          return new Promise<T[]>((resolve, reject) => {
            try {
              const tx = db.transaction(name, 'readonly');
              const request = tx.objectStore(name).getAll();
              request.onsuccess = () => resolve(request.result as T[]);
              request.onerror = () => reject(new Error(`${name}: ${describe(request.error)}`));
            } catch (error) {
              reject(new Error(`${name}: ${describe(error)}`));
            }
          });
        };
        const readOne = <T>(name: string, key: IDBValidKey) => {
          if (!storeExists(name)) return Promise.resolve<T | undefined>(undefined);
          return new Promise<T | undefined>((resolve, reject) => {
            try {
              const tx = db.transaction(name, 'readonly');
              const request = tx.objectStore(name).get(key);
              request.onsuccess = () => resolve(request.result as T | undefined);
              request.onerror = () => reject(new Error(`${name}: ${describe(request.error)}`));
            } catch (error) {
              reject(new Error(`${name}: ${describe(error)}`));
            }
          });
        };

        const controlRow = await readOne<Record<string, unknown>>('libraryControl', 'library');
        const activeBank = controlRow?.bank === 'B' ? 'B' : 'A';
        const bankStoreName = (name: string, bank: 'A' | 'B') =>
          name === 'blobs' || bank === 'A' ? name : `${name}B`;
        const sanitizeRows = (name: string, rows: Record<string, unknown>[]) =>
          name === 'blobs'
            ? rows.map((row) => ({
                hash: row.hash,
                byteLength:
                  row.bytes instanceof Uint8Array
                    ? row.bytes.byteLength
                    : ArrayBuffer.isView(row.bytes)
                      ? row.bytes.byteLength
                      : null,
              }))
            : rows;
        const readBank = async (bank: 'A' | 'B') => {
          const entries = await Promise.all(
            libraryTables.map(
              async (name) =>
                [
                  name,
                  sanitizeRows(
                    name,
                    await readStore<Record<string, unknown>>(bankStoreName(name, bank)),
                  ),
                ] as const,
            ),
          );
          return Object.fromEntries(entries) as Record<string, Record<string, unknown>[]>;
        };

        const [
          journalRows,
          receiptRows,
          objectRows,
          chunkRows,
          stageRow,
          commitRows,
          bankA,
          bankB,
        ] = await Promise.all([
          readStore<Record<string, unknown>>('restoreJournal'),
          readStore<Record<string, unknown>>('restoreReceipts'),
          readStore<Record<string, unknown>>('restoreObjects'),
          readStore<Record<string, unknown>>('blobChunks'),
          readOne<Record<string, unknown>>('restoreStage', 'stage'),
          readStore<Record<string, unknown>>('restoreCommits'),
          readBank('A'),
          readBank('B'),
        ]);
        const activeRows = activeBank === 'A' ? bankA : bankB;
        const counts = Object.fromEntries(
          libraryTables.map((name) => [name, activeRows[name]?.length ?? 0]),
        );
        const bankCounts = {
          A: Object.fromEntries(libraryTables.map((name) => [name, bankA[name]?.length ?? 0])),
          B: Object.fromEntries(libraryTables.map((name) => [name, bankB[name]?.length ?? 0])),
        };
        const control = controlRow
          ? { bank: controlRow.bank, revision: controlRow.revision }
          : null;
        const stage = stageRow
          ? {
              ownerId: stageRow.ownerId,
              fence: stageRow.fence,
              bank: stageRow.bank,
              baseRevision: stageRow.baseRevision,
              version: stageRow.version,
              next: stageRow.next,
              total: stageRow.total,
            }
          : null;
        const commits = commitRows
          .map((row) => ({
            ownerId: row.ownerId,
            fence: row.fence,
            bank: row.bank,
            revision: row.revision,
            missing: row.missing,
          }))
          .sort((a, b) => String(a.ownerId).localeCompare(String(b.ownerId)));
        const journalRow = journalRows.find((row) => row.key === 'active');
        const state = journalRows.find((row) => row.key === 'state');
        const journal =
          journalRow && state
            ? {
                ownerId: journalRow.ownerId,
                fence: state.fence,
                phase: state.phase,
                embedded: journalRow.embedded,
                pdfIds: (
                  (journalRow.manifest as { pdfFiles?: Array<{ id: string }> })?.pdfFiles ?? []
                )
                  .map(({ id }) => id)
                  .sort(),
              }
            : null;
        const receipts = receiptRows
          .map((row) => ({
            hash: row.hash,
            ownerId: row.ownerId,
            disposition: row.disposition,
            expectedSize: row.expectedSize,
            provenSize: row.provenSize,
            locator: row.locator,
          }))
          .sort((a, b) => String(a.hash).localeCompare(String(b.hash)));
        const objects = objectRows
          .map((row) => ({
            id: row.id,
            ownerId: row.ownerId,
            hash: row.hash,
            size: row.size,
            backend: row.backend,
            state: row.state,
            chunkCount: row.chunkCount,
          }))
          .sort((a, b) => String(a.hash).localeCompare(String(b.hash)));

        let opfs:
          | {
              available: true;
              rootNames: string[];
              canonicalBlobs: Array<{ name: string; size: number; sha256: string }> | null;
              privateObjects: Array<{ name: string; size: number; sha256: string }> | null;
            }
          | { available: false } = { available: false };
        if (typeof navigator.storage?.getDirectory === 'function') {
          try {
            const root = await navigator.storage.getDirectory();
            const rootNames: string[] = [];
            for await (const [name] of root.entries()) rootNames.push(name);
            const readDirectory = async (directoryName: string) => {
              let directory: FileSystemDirectoryHandle;
              try {
                directory = await root.getDirectoryHandle(directoryName);
              } catch (error) {
                if (error instanceof DOMException && error.name === 'NotFoundError') return null;
                throw error;
              }
              const files: Array<{ name: string; size: number; sha256: string }> = [];
              for await (const [name, handle] of directory.entries()) {
                if (handle.kind !== 'file') continue;
                const file = await (handle as FileSystemFileHandle).getFile();
                const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
                const hex = [...new Uint8Array(digest)]
                  .map((byte) => byte.toString(16).padStart(2, '0'))
                  .join('');
                files.push({ name, size: file.size, sha256: hex });
              }
              return files.sort((a, b) => a.name.localeCompare(b.name));
            };
            opfs = {
              available: true,
              rootNames: rootNames.sort(),
              canonicalBlobs: await readDirectory('blobs'),
              privateObjects: await readDirectory('restore-objects'),
            };
          } catch {
            opfs = { available: false };
          }
        }

        return {
          dbVersion: db.version,
          storeNames: Array.from(db.objectStoreNames).sort(),
          activeBank,
          control,
          counts,
          bankCounts,
          activeRows,
          bankRows: { A: bankA, B: bankB },
          journal,
          receipts,
          objects,
          chunkCount: chunkRows.length,
          stage,
          commits,
          opfs,
        };
      } finally {
        db.close();
      }
    },
    [...LIBRARY_TABLES],
  );
}

async function waitForServiceWorkerControl(page: Page) {
  await page.waitForFunction(
    async () => {
      if (!('serviceWorker' in navigator)) return false;
      await navigator.serviceWorker.ready;
      return Boolean(navigator.serviceWorker.controller);
    },
    null,
    { timeout: 30_000 },
  );
}

async function expectLoadedEntry(page: Page, entry: string | null) {
  expect(entry).toBeTruthy();
  await expect
    .poll(
      async () => {
        try {
          return await page.evaluate(
            () => document.querySelector('script[type="module"][src]')?.getAttribute('src') ?? null,
          );
        } catch {
          return null;
        }
      },
      { timeout: 30_000 },
    )
    .toBe(entry);
}

async function switchBuild(page: Page, request: APIRequestContext, target: BuildName) {
  const before = await getServerState(request);
  if (before.active === target) return;
  expect(before.builds[target].swSha).not.toBe(before.builds[before.active].swSha);
  await selectBuild(request, target);
  const after = await getServerState(request);
  const targetEntry = after.builds[target].entry;
  expect(targetEntry).toBeTruthy();
  const controlled = await page.evaluate(() => Boolean(navigator.serviceWorker?.controller));
  if (!controlled) {
    await page.reload();
    await expectLoadedEntry(page, targetEntry);
    await waitForServiceWorkerControl(page);
    return;
  }
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    if (registration) {
      await registration.update().catch(() => undefined);
    }
  });
  const reloadToUpdate = page.getByRole('button', { name: 'Reload to update' });
  await expect(reloadToUpdate).toBeVisible({ timeout: 30_000 });
  await reloadToUpdate.click();
  await expectLoadedEntry(page, targetEntry);
  await waitForServiceWorkerControl(page);
}

async function ensureAppReady(page: Page) {
  const skip = page.getByTestId('onboarding-dismiss-btn');
  try {
    await skip.waitFor({ state: 'visible', timeout: 4_000 });
    await skip.click();
    await skip.waitFor({ state: 'hidden', timeout: 10_000 });
  } catch {
    // Already dismissed on a prior load or not rendered for an empty/returning state.
  }
  await expect(page.getByTestId('nav-transfer-btn')).toBeVisible({ timeout: 30_000 });
}

async function openRestorePanel(page: Page, label: 'QA' | 'Rollback'): Promise<Locator> {
  await ensureAppReady(page);
  await page.getByTestId('nav-transfer-btn').click();
  const panel = page.getByRole('region', { name: `Experimental Restore (${label})` });
  await expect(panel).toBeVisible({ timeout: 20_000 });
  return panel;
}

async function backToLibrary(page: Page) {
  await page.getByRole('button', { name: /Back to Library/i }).click();
  await expect(page.getByTestId('library-table-body')).toBeVisible({ timeout: 15_000 });
}

async function uploadBackup(panel: Locator, buffer: Buffer) {
  await panel.getByLabel('Experimental .gigbundle backup file').setInputFiles({
    name: 'synthetic-restore.gigbundle',
    mimeType: 'application/zip',
    buffer,
  });
}

async function stageRestoreOnQa(
  panel: Locator,
  status: Locator,
  backupBuffer: Buffer,
  pdfCount: number,
) {
  await uploadBackup(panel, backupBuffer);
  await expect(panel.getByText('Backup selected. Confirm to prepare the restore.')).toBeVisible();
  await panel.getByRole('button', { name: 'Prepare Restore', exact: true }).click();
  await expect(status).toContainText('Prepared. No library metadata has been published.');
  await expect(status).toContainText(`0 of ${pdfCount} PDFs verified`);
  await panel.getByRole('button', { name: 'Continue Without File', exact: true }).click();
  await expect(status).toContainText('Select the same .gigbundle to continue.');
  await uploadBackup(panel, backupBuffer);
  await expect(panel.getByText('Backup selected. Confirm to continue.')).toBeVisible();
  await panel.getByRole('button', { name: 'Continue with Selected Backup', exact: true }).click();
  await expect(status).toContainText(
    'PDF binaries are ready. No library metadata has been published.',
    { timeout: 20_000 },
  );
  await expect(status).toContainText(`${pdfCount} of ${pdfCount} PDFs verified`);
  await expect(panel.getByRole('alert')).toHaveCount(0);
}

async function finishRestore(panel: Locator, status: Locator) {
  const finish = panel.getByRole('button', { name: 'Finish Restore', exact: true });
  await expect(finish).toBeVisible({ timeout: 15_000 });
  await finish.click();
  await expect(status).toContainText('Restore complete. Library metadata has been published.', {
    timeout: 30_000,
  });
}

function expectNoRestoreInitiation(panel: Locator) {
  return Promise.all([
    expect(panel.locator('input[aria-label="Experimental .gigbundle backup file"]')).toHaveCount(0),
    expect(panel.getByRole('button', { name: 'Choose .gigbundle' })).toHaveCount(0),
    expect(panel.getByRole('button', { name: 'Prepare Restore' })).toHaveCount(0),
    expect(panel.getByRole('button', { name: 'Select Same Backup' })).toHaveCount(0),
  ]);
}

async function ensureAllProjects(page: Page) {
  const allProjects = page.locator('aside').getByRole('button', { name: /All Projects/ });
  if (await allProjects.isVisible().catch(() => false)) {
    await allProjects.click();
  }
}

async function createProjectViaUi(page: Page, name: string) {
  await ensureAllProjects(page);
  await page.getByRole('button', { name: '+ New Project' }).click();
  const input = page.getByPlaceholder('Project name...');
  await expect(input).toBeVisible();
  await input.fill(name);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.locator('aside').getByRole('button', { name: new RegExp(name) })).toBeVisible({
    timeout: 10_000,
  });
  await ensureAllProjects(page);
}

async function openSongInReader(page: Page, title: string) {
  const row = page.getByTestId('song-row').filter({ hasText: title });
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.click();
  await expect(page.getByTestId('stage-reader-container')).toBeVisible({ timeout: 15_000 });
  await expectVisiblePdfCanvasPainted(page);
}

async function leaveReader(page: Page) {
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('stage-reader-container')).toHaveCount(0, { timeout: 10_000 });
}

async function expectVisiblePdfCanvasPainted(page: Page) {
  await expect
    .poll(
      async () =>
        await page.evaluate(() => {
          const canvases = Array.from(
            document.querySelectorAll<HTMLCanvasElement>('[data-testid="pdf-page-canvas"]'),
          );
          for (const canvas of canvases) {
            if (!canvas.width || !canvas.height) continue;
            const rect = canvas.getBoundingClientRect();
            const visibleWidth = Math.min(rect.right, innerWidth) - Math.max(rect.left, 0);
            const visibleHeight = Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0);
            if (visibleWidth <= 1 || visibleHeight <= 1) continue;
            const data = canvas
              .getContext('2d')
              ?.getImageData(0, 0, canvas.width, canvas.height).data;
            if (!data) continue;
            let darkPixels = 0;
            for (let i = 0; i < data.length; i += 4) {
              if (data[i + 3] && Math.min(data[i], data[i + 1], data[i + 2]) < 180) {
                darkPixels++;
                if (darkPixels > 100) return true;
              }
            }
          }
          return false;
        }),
      { timeout: 20_000 },
    )
    .toBe(true);
}

async function seedPopulatedLegacyV1(page: Page, pdf: Uint8Array) {
  const hash = sha256(pdf);
  await page.goto(`${SERVER_URL}/__test/blank`);
  await page.evaluate(
    async ({ pdfBytes, pdfHash }) => {
      const dexieModule = (await import('/__test/dexie.mjs')) as {
        default: new (
          name: string,
        ) => {
          version(version: number): { stores(schema: Record<string, string>): unknown };
          open(): Promise<void>;
          transaction(mode: string, tables: unknown, callback: () => Promise<void>): Promise<void>;
          table(name: string): { add(row: unknown): Promise<unknown> };
          close(): void;
        };
      };
      const Dexie = dexieModule.default;
      const legacy = new Dexie('HipFolioDb');
      legacy.version(1).stores({
        books: 'id, title, *projectIds, updatedAt',
        pdfFiles: 'id, filename, bookId, writtenFor, *projectIds, createdAt',
        songs: 'id, normalizedTitle, title, *tags, updatedAt',
        charts: 'id, songId, bookId, pdfId, *projectIds, *supersededPdfHashes, *tags, updatedAt',
        projects: 'id, name',
        setlists: 'id, projectId, name, updatedAt',
        audioTracks: 'id, songId, chartId, *projectIds, createdAt',
        annotations: 'id, chartId, pageIndex, [chartId+pageIndex], updatedAt',
        settings: 'id',
        blobs: 'hash',
      });
      await legacy.open();
      const bytes = new Uint8Array(pdfBytes);
      await legacy.transaction('rw', legacy.tables, async () => {
        await legacy.table('projects').add({
          id: 'legacy-project',
          name: 'Legacy Project',
          color: '#22c55e',
          updatedAt: 100,
        });
        await legacy.table('pdfFiles').add({
          id: pdfHash,
          filename: 'legacy-gig.pdf',
          aliases: [],
          pageCount: 18,
          byteSize: bytes.byteLength,
          kind: 'standalone',
          writtenFor: 'C',
          projectIds: ['legacy-project'],
          pageAnchors: [],
          createdAt: 100,
        });
        await legacy.table('songs').add({
          id: 'legacy-song',
          title: 'Legacy Tune',
          normalizedTitle: 'legacy tune',
          aliases: [],
          tags: [],
          updatedAt: 100,
        });
        await legacy.table('charts').add({
          id: 'legacy-chart',
          songId: 'legacy-song',
          pdfId: pdfHash,
          writtenFor: 'C',
          pdfStartPage: 1,
          pageCount: 1,
          supersededPdfHashes: [],
          projectIds: ['legacy-project'],
          tags: [],
          updatedAt: 100,
        });
        await legacy.table('setlists').add({
          id: 'legacy-setlist',
          name: 'Legacy Set',
          projectId: 'legacy-project',
          items: [{ id: 'legacy-item', kind: 'chart', chartId: 'legacy-chart' }],
          updatedAt: 100,
        });
        await legacy.table('blobs').add({ hash: pdfHash, bytes });
      });
      legacy.close();
    },
    { pdfBytes: Array.from(pdf), pdfHash: hash },
  );
  return hash;
}

function buildPublicationBackup(
  pdf: SyntheticPdf,
  exportedAt: number,
  ids: {
    projectId: string;
    projectName: string;
    songId: string;
    songTitle: string;
    chartId: string;
    setlistId: string;
    setlistName: string;
  },
) {
  return buildBackup([pdf], exportedAt, {
    projects: [
      { id: ids.projectId, name: ids.projectName, color: '#3b82f6', updatedAt: exportedAt },
    ],
    songs: [
      {
        id: ids.songId,
        title: ids.songTitle,
        normalizedTitle: ids.songTitle.toLowerCase(),
        aliases: [],
        tags: [],
        updatedAt: exportedAt,
      },
    ],
    charts: [
      {
        id: ids.chartId,
        songId: ids.songId,
        pdfId: sha256(pdf.bytes),
        writtenFor: 'C',
        pdfStartPage: 1,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [ids.projectId],
        tags: [],
        updatedAt: exportedAt,
      },
    ],
    setlists: [
      {
        id: ids.setlistId,
        name: ids.setlistName,
        projectId: ids.projectId,
        items: [{ id: `${ids.setlistId}-item`, kind: 'chart', chartId: ids.chartId }],
        updatedAt: exportedAt,
      },
    ],
    pdfProjectIds: [ids.projectId],
  });
}

test.describe('Restore QA and compatible rollback across static builds', () => {
  test('migrates a populated v1 library, publishes bank B, and remains readable with legacy writes on rollback', async ({
    page,
    request,
  }, testInfo) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));
    const state = await getServerState(request);
    const base = state.builds.qa.base;
    await selectBuild(request, 'qa');

    const syntheticPdf = new Uint8Array(readFileSync(SYNTHETIC_PDF_PATH));
    const suffix = strToU8('\n% restored rollback test pdf\n');
    const restoredPdfBytes = new Uint8Array(syntheticPdf.byteLength + suffix.byteLength);
    restoredPdfBytes.set(syntheticPdf);
    restoredPdfBytes.set(suffix, syntheticPdf.byteLength);
    const restoredPdf: SyntheticPdf = {
      bytes: restoredPdfBytes,
      filename: 'restored-gig.pdf',
      pageCount: 18,
    };
    const legacyHash = await seedPopulatedLegacyV1(page, syntheticPdf);
    const restoredHash = sha256(restoredPdfBytes);
    expect(restoredHash).not.toBe(legacyHash);
    const backup = buildPublicationBackup(restoredPdf, 200, {
      projectId: 'restored-project',
      projectName: 'Restored Project',
      songId: 'restored-song',
      songTitle: 'Restored Overture',
      chartId: 'restored-chart',
      setlistId: 'restored-setlist',
      setlistName: 'Restored Set',
    });

    await page.goto(appUrl(base, '?restoreLab=1'));
    await waitForServiceWorkerControl(page);
    await ensureAppReady(page);

    const migrated = await readStorage(page);
    expect(migrated.dbVersion).toBeGreaterThanOrEqual(40);
    expect(migrated.storeNames).toEqual(
      expect.arrayContaining([
        'libraryControl',
        'restoreJournal',
        'restoreObjects',
        'restoreStage',
        'projectsB',
        'blobCatalog',
      ]),
    );
    expect(migrated.activeBank).toBe('A');
    expect(migrated.control?.bank ?? 'A').toBe('A');
    expect(migrated.counts).toMatchObject({
      projects: 1,
      pdfFiles: 1,
      songs: 1,
      charts: 1,
      setlists: 1,
      audioTracks: 0,
      annotations: 0,
      blobs: 1,
      blobCatalog: 0,
    });
    expect(migrated.activeRows.projects).toEqual([
      expect.objectContaining({ id: 'legacy-project', name: 'Legacy Project' }),
    ]);
    expect(migrated.activeRows.blobs).toEqual([
      { hash: legacyHash, byteLength: syntheticPdf.byteLength },
    ]);
    expect(migrated.journal).toBeNull();
    expect(migrated.receipts).toEqual([]);
    expect(migrated.objects).toEqual([]);

    await expect(page.getByTestId('song-row').filter({ hasText: 'Legacy Tune' })).toBeVisible({
      timeout: 15_000,
    });
    await page.screenshot({
      path: testInfo.outputPath('qa-after-v1-migration-library.png'),
      fullPage: false,
    });
    await openSongInReader(page, 'Legacy Tune');
    await leaveReader(page);
    await createProjectViaUi(page, 'QA Pre Restore Project');
    const afterMigrationWrite = await readStorage(page);
    const migrationRevision = Number(afterMigrationWrite.control?.revision);
    expect(afterMigrationWrite.control).toEqual({ bank: 'A', revision: migrationRevision });
    expect(afterMigrationWrite.activeRows.projects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'legacy-project' }),
        expect.objectContaining({ name: 'QA Pre Restore Project' }),
      ]),
    );

    const panel = await openRestorePanel(page, 'QA');
    const status = panel.getByRole('status').first();
    await expect(status).toContainText('No experimental restore is prepared.');
    await stageRestoreOnQa(panel, status, backup.buffer, 1);
    await finishRestore(panel, status);
    await backToLibrary(page);

    const published = await readStorage(page);
    expect(published.activeBank).toBe('B');
    const publishedRevision = migrationRevision + 1;
    expect(published.control).toEqual({ bank: 'B', revision: publishedRevision });
    expect(published.journal?.phase).toBe('published');
    expect(published.stage).toBeNull();
    expect(published.commits).toHaveLength(1);
    expect(published.counts).toMatchObject({
      projects: 3,
      pdfFiles: 2,
      songs: 2,
      charts: 2,
      setlists: 2,
      blobCatalog: 1,
      blobs: 1,
    });
    expect(published.bankRows?.B?.projects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'legacy-project' }),
        expect.objectContaining({ name: 'QA Pre Restore Project' }),
        expect.objectContaining({ id: 'restored-project' }),
      ]),
    );
    expect(published.activeRows.blobCatalog).toEqual([
      expect.objectContaining({ hash: restoredHash, kind: 'private' }),
    ]);
    expect(published.objects).toHaveLength(1);
    expect(published.objects[0]).toMatchObject({
      hash: restoredHash,
      size: restoredPdfBytes.byteLength,
      state: 'verified',
    });
    expect(published.receipts[0]).toMatchObject({
      hash: restoredHash,
      disposition: 'written',
      locator: {
        hash: restoredHash,
        kind: 'private',
        objectId: published.objects[0]?.id,
      },
    });
    expect(published.opfs).toMatchObject({ available: true });
    if (published.opfs.available) {
      expect(published.opfs.canonicalBlobs ?? []).toEqual([]);
      const privateFiles = published.opfs.privateObjects ?? [];
      const object = published.objects[0];
      expect(privateFiles.find(({ name }) => name === object?.id)).toMatchObject({
        size: restoredPdfBytes.byteLength,
        sha256: restoredHash,
      });
    }
    expect(published.activeRows.blobs).toEqual([
      { hash: legacyHash, byteLength: syntheticPdf.byteLength },
    ]);

    await expect(page.getByTestId('song-row').filter({ hasText: 'Restored Overture' })).toBeVisible(
      { timeout: 15_000 },
    );
    await page.screenshot({
      path: testInfo.outputPath('qa-published-bank-b-library.png'),
      fullPage: false,
    });
    await openSongInReader(page, 'Restored Overture');
    await page.screenshot({
      path: testInfo.outputPath('qa-published-bank-b-reader.png'),
      fullPage: false,
    });
    await leaveReader(page);
    await openSongInReader(page, 'Legacy Tune');
    await leaveReader(page);

    const manifest = await (await request.get('/manifest.webmanifest')).json();
    expect(manifest.start_url).toBe('/?restoreLab=1');
    await page.context().setOffline(true);
    try {
      await page.goto(manifest.start_url);
      await ensureAppReady(page);
      await openSongInReader(page, 'Restored Overture');
      await leaveReader(page);
    } finally {
      await page.context().setOffline(false);
    }

    await createProjectViaUi(page, 'QA Post Publish Project');
    const afterQaWrite = await readStorage(page);
    expect(afterQaWrite.activeBank).toBe('B');
    expect(afterQaWrite.control).toEqual({ bank: 'B', revision: publishedRevision + 1 });
    expect(afterQaWrite.bankRows?.B?.projects).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'QA Post Publish Project' })]),
    );
    expect(afterQaWrite.bankRows?.A?.projects).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'QA Post Publish Project' })]),
    );

    await switchBuild(page, request, 'rollback');
    await ensureAppReady(page);
    await expect(page.getByTestId('song-row').filter({ hasText: 'Restored Overture' })).toBeVisible(
      { timeout: 15_000 },
    );
    await expect(page.getByTestId('song-row').filter({ hasText: 'Legacy Tune' })).toBeVisible();
    const onRollback = await readStorage(page);
    expect(onRollback.activeBank).toBe('B');
    expect(onRollback.control).toEqual({ bank: 'B', revision: publishedRevision + 1 });

    await openSongInReader(page, 'Restored Overture');
    await leaveReader(page);
    await openSongInReader(page, 'Legacy Tune');
    await leaveReader(page);

    const rollbackPanel = await openRestorePanel(page, 'Rollback');
    const rollbackStatus = rollbackPanel.getByRole('status').first();
    const rollbackRefresh = rollbackPanel.getByRole('button', { name: 'Refresh Library' });
    await expect(rollbackRefresh).toBeVisible({ timeout: 15_000 });
    await expectNoRestoreInitiation(rollbackPanel);
    await rollbackRefresh.click();
    await expect(rollbackStatus).toContainText('Restore complete. Library metadata');
    await expectNoRestoreInitiation(rollbackPanel);
    await page.screenshot({
      path: testInfo.outputPath('rollback-published-bank-b-panel.png'),
      fullPage: false,
    });
    await rollbackPanel.getByRole('button', { name: 'Dismiss', exact: true }).click();
    await expect(rollbackStatus).toContainText('No experimental restore is prepared.', {
      timeout: 15_000,
    });
    await expect(rollbackPanel).toContainText('New restore sessions are disabled in this build.');
    await expectNoRestoreInitiation(rollbackPanel);

    await backToLibrary(page);
    await createProjectViaUi(page, 'Rollback After Publish Project');
    const afterRollbackWrite = await readStorage(page);
    expect(afterRollbackWrite.activeBank).toBe('B');
    expect(afterRollbackWrite.control).toEqual({ bank: 'B', revision: publishedRevision + 2 });
    expect(afterRollbackWrite.bankRows?.B?.projects).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'Rollback After Publish Project' })]),
    );
    expect(afterRollbackWrite.bankRows?.A?.projects).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'Rollback After Publish Project' })]),
    );
    await openSongInReader(page, 'Restored Overture');
    await leaveReader(page);
    await page.screenshot({
      path: testInfo.outputPath('rollback-published-bank-b-library.png'),
      fullPage: false,
    });

    await switchBuild(page, request, 'qa');
    await ensureAppReady(page);
    await expect(page.getByTestId('song-row').filter({ hasText: 'Restored Overture' })).toBeVisible(
      { timeout: 15_000 },
    );
    const qaPanel = await openRestorePanel(page, 'QA');
    await expect(qaPanel.getByRole('button', { name: 'Choose .gigbundle' })).toBeVisible({
      timeout: 15_000,
    });
    const qaReenabled = await readStorage(page);
    expect(qaReenabled.activeBank).toBe('B');
    expect(qaReenabled.control).toEqual({ bank: 'B', revision: publishedRevision + 2 });
    expect(pageErrors).toEqual([]);
  });

  test('resumes a pending QA session on rollback with initiation disabled, then re-enables candidate continuity', async ({
    page,
    request,
  }, testInfo) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));
    const state = await getServerState(request);
    const base = state.builds.qa.base;
    await selectBuild(request, 'qa');

    const syntheticPdf = new Uint8Array(readFileSync(SYNTHETIC_PDF_PATH));
    const suffix = strToU8('\n% pending rollback test pdf\n');
    const pendingPdfBytes = new Uint8Array(syntheticPdf.byteLength + suffix.byteLength);
    pendingPdfBytes.set(syntheticPdf);
    pendingPdfBytes.set(suffix, syntheticPdf.byteLength);
    const pendingPdf: SyntheticPdf = {
      bytes: pendingPdfBytes,
      filename: 'pending-restore.pdf',
      pageCount: 18,
    };
    const pendingHash = sha256(pendingPdfBytes);
    const backup = buildPublicationBackup(pendingPdf, 300, {
      projectId: 'pending-restored-project',
      projectName: 'Pending Restored Project',
      songId: 'pending-restored-song',
      songTitle: 'Pending Restored Tune',
      chartId: 'pending-restored-chart',
      setlistId: 'pending-restored-setlist',
      setlistName: 'Pending Restored Set',
    });

    await page.goto(appUrl(base, '?restoreLab=1'));
    await waitForServiceWorkerControl(page);
    await ensureAppReady(page);
    await createProjectViaUi(page, 'Local Before Pending');
    const baseline = await readStorage(page);
    expect(baseline.activeBank).toBe('A');
    const baselineRevision = Number(baseline.control?.revision);
    expect(baseline.control).toEqual({ bank: 'A', revision: baselineRevision });

    const panel = await openRestorePanel(page, 'QA');
    const status = panel.getByRole('status').first();
    await expect(status).toContainText('No experimental restore is prepared.');
    await stageRestoreOnQa(panel, status, backup.buffer, 1);

    const pending = await readStorage(page);
    expect(pending.journal?.phase).toBe('objects-ready');
    expect(pending.journal?.pdfIds).toEqual([pendingHash]);
    expect(pending.activeBank).toBe('A');
    expect(pending.control).toEqual({ bank: 'A', revision: baselineRevision });
    expect(pending.receipts).toHaveLength(1);
    expect(pending.objects).toHaveLength(1);
    expect(pending.objects[0]).toMatchObject({ hash: pendingHash, state: 'verified' });
    expect(pending.counts).toMatchObject({ pdfFiles: 0, songs: 0, charts: 0, blobCatalog: 0 });
    await page.screenshot({
      path: testInfo.outputPath('qa-pending-objects-ready.png'),
      fullPage: false,
    });

    await switchBuild(page, request, 'rollback');
    await ensureAppReady(page);
    await expect(
      page.locator('aside').getByRole('button', { name: /Local Before Pending/ }),
    ).toBeVisible({ timeout: 15_000 });
    const rollbackPanel = await openRestorePanel(page, 'Rollback');
    const rollbackStatus = rollbackPanel.getByRole('status').first();
    await expect(rollbackStatus).toContainText(
      'PDF binaries are ready. No library metadata has been published.',
      { timeout: 20_000 },
    );
    await expect(rollbackStatus).toContainText('1 of 1 PDFs verified');
    await expect(
      rollbackPanel.getByRole('button', { name: 'Finish Restore', exact: true }),
    ).toBeVisible();
    await expectNoRestoreInitiation(rollbackPanel);
    await page.screenshot({
      path: testInfo.outputPath('rollback-pending-session-panel.png'),
      fullPage: false,
    });

    await finishRestore(rollbackPanel, rollbackStatus);
    const published = await readStorage(page);
    expect(published.activeBank).toBe('B');
    expect(published.journal?.phase).toBe('published');
    expect(published.commits).toHaveLength(1);
    expect(published.counts).toMatchObject({
      projects: 2,
      pdfFiles: 1,
      songs: 1,
      charts: 1,
      setlists: 1,
      blobCatalog: 1,
    });
    expect(published.control?.bank).toBe('B');
    const publishedRevision = Number(published.control?.revision);
    expect(publishedRevision).toBe(baselineRevision + 1);
    expect(published.activeRows.projects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Local Before Pending' }),
        expect.objectContaining({ id: 'pending-restored-project' }),
      ]),
    );
    expect(published.activeRows.blobCatalog).toEqual([
      expect.objectContaining({ hash: pendingHash, kind: 'private' }),
    ]);
    expect(published.objects).toHaveLength(1);
    expect(published.objects[0]).toMatchObject({ hash: pendingHash, state: 'verified' });
    expect(published.opfs).toMatchObject({ available: true });
    if (published.opfs.available) {
      expect(published.opfs.canonicalBlobs ?? []).toEqual([]);
      const privateFiles = published.opfs.privateObjects ?? [];
      expect(privateFiles.find(({ name }) => name === published.objects[0]?.id)).toMatchObject({
        size: pendingPdfBytes.byteLength,
        sha256: pendingHash,
      });
    }

    await page.screenshot({
      path: testInfo.outputPath('rollback-published-pending-session-panel.png'),
      fullPage: false,
    });
    await expectNoRestoreInitiation(rollbackPanel);
    await backToLibrary(page);
    await openSongInReader(page, 'Pending Restored Tune');
    await page.screenshot({
      path: testInfo.outputPath('rollback-published-pending-reader.png'),
      fullPage: false,
    });
    await leaveReader(page);
    await createProjectViaUi(page, 'Rollback After Resume');
    const afterRollbackWrite = await readStorage(page);
    expect(afterRollbackWrite.activeBank).toBe('B');
    expect(afterRollbackWrite.control?.bank).toBe('B');
    expect(Number(afterRollbackWrite.control?.revision)).toBe(publishedRevision + 1);
    expect(afterRollbackWrite.bankRows?.B?.projects).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'Rollback After Resume' })]),
    );
    expect(afterRollbackWrite.bankRows?.A?.projects).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'Rollback After Resume' })]),
    );

    await switchBuild(page, request, 'qa');
    await ensureAppReady(page);
    await expect(
      page.getByTestId('song-row').filter({ hasText: 'Pending Restored Tune' }),
    ).toBeVisible({ timeout: 15_000 });
    await openSongInReader(page, 'Pending Restored Tune');
    await leaveReader(page);

    const qaPanel = await openRestorePanel(page, 'QA');
    const qaStatus = qaPanel.getByRole('status').first();
    const refresh = qaPanel.getByRole('button', { name: 'Refresh Library' });
    await expect(refresh).toBeVisible({ timeout: 15_000 });
    await refresh.click();
    await expect(qaStatus).toContainText('Restore complete. Library metadata has been published.', {
      timeout: 20_000,
    });
    const beforeDismiss = await readStorage(page);
    expect(beforeDismiss.commits).toHaveLength(1);
    expect(beforeDismiss.control?.bank).toBe('B');
    expect(Number(beforeDismiss.control?.revision)).toBe(publishedRevision + 1);

    await qaPanel.getByRole('button', { name: 'Dismiss', exact: true }).click();
    await expect(qaStatus).toContainText('No experimental restore is prepared.', {
      timeout: 15_000,
    });
    await expect(qaPanel.getByRole('button', { name: 'Choose .gigbundle' })).toBeVisible();
    await uploadBackup(qaPanel, backup.buffer);
    await expect(
      qaPanel.getByText('Backup selected. Confirm to prepare the restore.'),
    ).toBeVisible();
    await qaPanel.getByRole('button', { name: 'Prepare Restore', exact: true }).click();
    await expect(qaStatus).toContainText('Prepared. No library metadata has been published.', {
      timeout: 20_000,
    });
    await expect(qaStatus).toContainText('0 of 1 PDFs verified');
    const reinitiated = await readStorage(page);
    expect(reinitiated.journal?.phase).toBe('prepared');
    expect(reinitiated.activeBank).toBe('B');
    expect(Number(reinitiated.control?.revision)).toBe(publishedRevision + 1);
    expect(reinitiated.activeRows.songs).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'pending-restored-song' })]),
    );
    await page.screenshot({
      path: testInfo.outputPath('qa-reenabled-after-rollback-panel.png'),
      fullPage: false,
    });
    await backToLibrary(page);
    await openSongInReader(page, 'Pending Restored Tune');
    await leaveReader(page);
    expect(pageErrors).toEqual([]);
  });
});
