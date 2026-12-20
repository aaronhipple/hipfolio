import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  chromium,
  expect,
  type Locator,
  type Page,
  type TestInfo,
  test,
  webkit,
} from '@playwright/test';
import { strToU8, zipSync } from 'fflate';
import { SYNTHETIC_PDF_PATH } from '../src/test/checkSyntheticE2eFixtures';

const LIBRARY_TABLES = [
  'books',
  'pdfFiles',
  'songs',
  'charts',
  'projects',
  'setlists',
  'audioTracks',
  'annotations',
  'blobs',
  'blobCatalog',
] as const;

interface SyntheticPdf {
  bytes: Uint8Array;
  filename: string;
  pageCount: number;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface BackupMetadata {
  projects?: unknown[];
  books?: unknown[];
  songs?: unknown[];
  charts?: unknown[];
  setlists?: unknown[];
  pdfProjectIds?: string[];
}

function buildBackup(pdfs: SyntheticPdf[], exportedAt: number, metadata: BackupMetadata = {}) {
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

async function readStorage(page: Page) {
  return await page.evaluate(
    async (libraryTables) => {
      const describe = (error: unknown) =>
        error instanceof DOMException
          ? `${error.name}: ${error.message}`
          : error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error);
      let stage = 'start';
      try {
        const openDb = () =>
          new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open('HipFolioDb');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(new Error(`open: ${describe(request.error)}`));
          });
        stage = 'open';
        const db = await openDb();
        stage = 'read';
        const readStore = <T>(name: string) =>
          new Promise<T[]>((resolve, reject) => {
            try {
              const tx = db.transaction(name, 'readonly');
              const request = tx.objectStore(name).getAll();
              request.onsuccess = () => resolve(request.result as T[]);
              request.onerror = () => reject(new Error(`${name}: ${describe(request.error)}`));
            } catch (error) {
              reject(new Error(`${name}: ${describe(error)}`));
            }
          });
        const readOne = <T>(name: string, key: IDBValidKey) =>
          new Promise<T | undefined>((resolve, reject) => {
            try {
              const tx = db.transaction(name, 'readonly');
              const request = tx.objectStore(name).get(key);
              request.onsuccess = () => resolve(request.result as T | undefined);
              request.onerror = () => reject(new Error(`${name}: ${describe(request.error)}`));
            } catch (error) {
              reject(new Error(`${name}: ${describe(error)}`));
            }
          });

        const controlRow = await readOne<Record<string, unknown>>('libraryControl', 'library');
        const activeBank = controlRow?.bank === 'B' ? 'B' : 'A';
        const bankStoreName = (name: string, bank: 'A' | 'B') =>
          name === 'blobs' || bank === 'A' ? name : `${name}B`;
        const readBank = (bank: 'A' | 'B') =>
          Promise.all(
            libraryTables.map(
              async (name) =>
                [
                  name,
                  await readStore<Record<string, unknown>>(bankStoreName(name, bank)),
                ] as const,
            ),
          );

        const [
          journalRows,
          receiptRows,
          objectRows,
          chunkRows,
          stageRow,
          commitRows,
          activeBankRows,
          bankARows,
          bankBRows,
        ] = await Promise.all([
          readStore<Record<string, unknown>>('restoreJournal'),
          readStore<Record<string, unknown>>('restoreReceipts'),
          readStore<Record<string, unknown>>('restoreObjects'),
          readStore<Record<string, unknown>>('blobChunks'),
          readOne<Record<string, unknown>>('restoreStage', 'stage'),
          readStore<Record<string, unknown>>('restoreCommits'),
          readBank(activeBank),
          readBank('A'),
          readBank('B'),
        ]);
        db.close();
        stage = 'snapshot';

        const counts = Object.fromEntries(
          activeBankRows.map(([name, rows]) => [name, rows.length]),
        );
        const bankCounts = {
          A: Object.fromEntries(bankARows.map(([name, rows]) => [name, rows.length])),
          B: Object.fromEntries(bankBRows.map(([name, rows]) => [name, rows.length])),
        };
        const activeRows = Object.fromEntries(activeBankRows);
        const control = controlRow
          ? { bank: controlRow.bank, revision: controlRow.revision }
          : null;
        const stageRowSnapshot = stageRow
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
                identity: journalRow.identity,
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
              available: boolean;
              rootNames: string[];
              canonicalBlobs: Array<{ name: string; size: number; sha256: string }> | null;
              privateObjects: Array<{ name: string; size: number; sha256: string }> | null;
            }
          | { available: false } = { available: false };
        if (typeof navigator.storage?.getDirectory === 'function') {
          stage = 'opfs-root';
          const root = await navigator.storage.getDirectory();
          stage = 'opfs-entries';
          const rootNames: string[] = [];
          for await (const [name] of root.entries()) rootNames.push(name);
          const readDirectory = async (directoryName: string) => {
            stage = `opfs-dir:${directoryName}`;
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
        }

        stage = 'done';
        return {
          activeBank,
          control,
          stage: stageRowSnapshot,
          commits,
          counts,
          bankCounts,
          activeRows,
          journal,
          receipts,
          objects,
          chunkCount: chunkRows.length,
          opfs,
        };
      } catch (error) {
        throw new Error(`${stage}: ${describe(error)}`);
      }
    },
    [...LIBRARY_TABLES],
  );
}

function buildPublicationBackup(pdfs: SyntheticPdf[], exportedAt: number, projectCount: number) {
  const projects = Array.from({ length: projectCount }, (_, index) => ({
    id: `restored-project-${String(index).padStart(3, '0')}`,
    name: `Restored Project ${index}`,
    color: '#3b82f6',
    updatedAt: 2,
  }));
  const primaryProjectId = projects[0].id;
  const primaryPdfHash = sha256(pdfs[0].bytes);
  return buildBackup(pdfs, exportedAt, {
    projects,
    songs: [
      {
        id: 'song-restored',
        title: 'Synthetic Overture',
        normalizedTitle: 'synthetic overture',
        aliases: [],
        tags: [],
        updatedAt: 2,
      },
    ],
    charts: [
      {
        id: 'chart-restored',
        songId: 'song-restored',
        pdfId: primaryPdfHash,
        writtenFor: 'C',
        pdfStartPage: 1,
        pageCount: 2,
        supersededPdfHashes: [],
        projectIds: [primaryProjectId],
        tags: [],
        updatedAt: 2,
      },
    ],
    setlists: [
      {
        id: 'setlist-restored',
        name: 'Restored Set',
        projectId: primaryProjectId,
        items: [{ id: 'item-restored', kind: 'chart', chartId: 'chart-restored' }],
        updatedAt: 2,
      },
    ],
    pdfProjectIds: [primaryProjectId],
  });
}

function uploadBackup(buffer: Buffer, name = 'synthetic-restore.gigbundle') {
  return {
    name,
    mimeType: 'application/zip',
    buffer,
  };
}

async function launchRestoreContext(browserName: string, testInfo: TestInfo) {
  const project = testInfo.project.name;
  const isIpad = project === 'ipad-portrait' || project === 'ipad-landscape';
  expect(browserName).toBe(isIpad ? 'webkit' : 'chromium');
  const viewport =
    project === 'ipad-portrait'
      ? { width: 820, height: 1180 }
      : project === 'ipad-landscape'
        ? { width: 1180, height: 820 }
        : { width: 1280, height: 800 };
  const baseURL =
    typeof testInfo.project.use.baseURL === 'string'
      ? testInfo.project.use.baseURL
      : 'http://localhost:4173';
  // Playwright's ephemeral WebKit context does not expose OPFS on this host;
  // a disposable persistent profile exercises the real browser storage.
  const profile = await mkdtemp(join(tmpdir(), 'hipfolio-restore-e2e-'));
  const context = await (isIpad ? webkit : chromium).launchPersistentContext(profile, {
    headless: true,
    baseURL,
    viewport,
    hasTouch: isIpad,
    isMobile: isIpad,
    deviceScaleFactor: isIpad ? 2 : 1,
  });
  const page = context.pages()[0] ?? (await context.newPage());
  return { context, profile, page };
}

async function prepareAndStageRestore(
  panel: Locator,
  status: Locator,
  backup: Buffer,
  pdfCount: number,
) {
  await panel.getByLabel('Experimental .gigbundle backup file').setInputFiles(uploadBackup(backup));
  await expect(panel.getByText('Backup selected. Confirm to prepare the restore.')).toBeVisible();
  await panel.getByRole('button', { name: 'Prepare Restore', exact: true }).click();
  await expect(status).toContainText('Prepared. No library metadata has been published.');
  await expect(status).toContainText(`0 of ${pdfCount} PDFs verified.`);
  await panel.getByRole('button', { name: 'Continue Without File', exact: true }).click();
  await expect(status).toContainText('Select the same .gigbundle to continue.');
  await panel.getByLabel('Experimental .gigbundle backup file').setInputFiles(uploadBackup(backup));
  await expect(panel.getByText('Backup selected. Confirm to continue.')).toBeVisible();
  await panel.getByRole('button', { name: 'Continue with Selected Backup', exact: true }).click();
  await expect(status).toContainText(
    'PDF binaries are ready. No library metadata has been published.',
    { timeout: 15_000 },
  );
  await expect(status).toContainText(`${pdfCount} of ${pdfCount} PDFs verified.`);
  await expect(panel.getByRole('alert')).toHaveCount(0);
}

async function readBlobStoreContent(page: Page, hashes: string[]) {
  return await page.evaluate(async (inputHashes) => {
    const { blobStore } = await import('/src/storage/blobStore.ts');
    const digestHex = async (buffer: ArrayBuffer) => {
      const digest = await crypto.subtle.digest('SHA-256', buffer);
      return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    };
    const results: Array<{
      hash: string;
      has: boolean;
      blobSize: number | null;
      blobDigest: string | null;
      bytesLength: number | null;
      bytesDigest: string | null;
    }> = [];
    for (const hash of inputHashes) {
      const blob = await blobStore.getBlob(hash);
      const bytes = await blobStore.get(hash);
      const has = await blobStore.has(hash);
      results.push({
        hash,
        has,
        blobSize: blob?.size ?? null,
        blobDigest: blob ? await digestHex(await blob.arrayBuffer()) : null,
        bytesLength: bytes?.byteLength ?? null,
        bytesDigest: bytes ? await digestHex(new Uint8Array(bytes).buffer) : null,
      });
    }
    return results;
  }, hashes);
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
      { timeout: 15_000 },
    )
    .toBe(true);
}

test.describe('Experimental resumable restore (DEV)', () => {
  test.setTimeout(90_000);

  test('prepares, finishes binaries, reloads without source, rejects stale/wrong sources, and never publishes the library', async ({
    browserName,
  }, testInfo) => {
    const syntheticPdf = new Uint8Array(readFileSync(SYNTHETIC_PDF_PATH));
    const suffix = strToU8('\n% second synthetic PDF for restore test\n');
    const secondPdf = new Uint8Array(syntheticPdf.byteLength + suffix.byteLength);
    secondPdf.set(syntheticPdf);
    secondPdf.set(suffix, syntheticPdf.byteLength);
    const pdfs: SyntheticPdf[] = [
      { bytes: syntheticPdf, filename: 'synthetic-gig.pdf', pageCount: 18 },
      { bytes: secondPdf, filename: 'synthetic-encore.pdf', pageCount: 1 },
    ];
    const original = buildBackup(pdfs, 1);
    const staleSameSize = buildBackup(pdfs, 2);
    const wrongValidBackup = buildBackup([pdfs[0]], 1);
    expect(staleSameSize.buffer.byteLength).toBe(original.buffer.byteLength);
    expect(staleSameSize.hashes).toEqual(original.hashes);
    expect(wrongValidBackup.buffer.byteLength).not.toBe(original.buffer.byteLength);

    const upload = (buffer: Buffer, name = 'synthetic-restore.gigbundle') => ({
      name,
      mimeType: 'application/zip',
      buffer,
    });

    const project = testInfo.project.name;
    const isIpad = project === 'ipad-portrait' || project === 'ipad-landscape';
    expect(browserName).toBe(isIpad ? 'webkit' : 'chromium');
    const viewport =
      project === 'ipad-portrait'
        ? { width: 820, height: 1180 }
        : project === 'ipad-landscape'
          ? { width: 1180, height: 820 }
          : { width: 1280, height: 800 };
    const baseURL =
      typeof testInfo.project.use.baseURL === 'string'
        ? testInfo.project.use.baseURL
        : 'http://localhost:4173';
    // Playwright's ephemeral WebKit context does not expose OPFS on this host;
    // a disposable persistent profile exercises the real browser storage.
    const profile = await mkdtemp(join(tmpdir(), 'hipfolio-restore-e2e-'));
    const context = await (isIpad ? webkit : chromium).launchPersistentContext(profile, {
      headless: true,
      baseURL,
      viewport,
      hasTouch: isIpad,
      isMobile: isIpad,
      deviceScaleFactor: isIpad ? 2 : 1,
    });
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto('/?restoreLab=1');
      const panel = page.getByRole('region', { name: 'Experimental Restore (DEV)' });
      await expect(panel).toBeVisible({ timeout: 30_000 });
      const status = panel.getByRole('status');
      await expect(status).toContainText('No experimental restore is prepared.', {
        timeout: 15_000,
      });

      // Prepare: validates the archive, persists the journal, and writes no library data.
      await panel
        .getByLabel('Experimental .gigbundle backup file')
        .setInputFiles(upload(original.buffer));
      await expect(
        panel.getByText('Backup selected. Confirm to prepare the restore.'),
      ).toBeVisible();
      await panel.getByRole('button', { name: 'Prepare Restore', exact: true }).click();
      await expect(status).toContainText('Prepared. No library metadata has been published.');
      await expect(status).toContainText(`0 of ${pdfs.length} PDFs verified.`);

      const prepared = await readStorage(page);
      expect(prepared.journal).toMatchObject({
        phase: 'prepared',
        pdfIds: original.hashes,
        embedded: original.hashes.map((hash) => ({
          hash,
          size: original.sizes[hash],
        })),
      });
      expect(prepared.receipts).toEqual([]);
      expect(prepared.objects).toEqual([]);
      expect(prepared.opfs).toMatchObject({ available: true, privateObjects: null });
      expect(prepared.opfs.available ? (prepared.opfs.canonicalBlobs ?? []) : []).toEqual([]);
      for (const table of LIBRARY_TABLES) expect(prepared.counts[table]).toBe(0);

      // Asking to continue without a source reaches needs-source and asks for the backup.
      await panel.getByRole('button', { name: 'Continue Without File', exact: true }).click();
      await expect(status).toContainText('Select the same .gigbundle to continue.');
      await expect(status).toContainText(`0 of ${pdfs.length} PDFs verified.`);
      await expect(
        panel.getByRole('button', { name: 'Select Same Backup', exact: true }),
      ).toBeVisible();

      const needsSource = await readStorage(page);
      expect(needsSource.journal?.phase).toBe('needs-source');
      expect(needsSource.receipts).toEqual([]);
      expect(needsSource.objects).toEqual([]);
      for (const table of LIBRARY_TABLES) expect(needsSource.counts[table]).toBe(0);

      // A stale archive of identical byte length but different manifest bytes is rejected.
      await panel
        .getByLabel('Experimental .gigbundle backup file')
        .setInputFiles(upload(staleSameSize.buffer, 'stale-copy.gigbundle'));
      await expect(panel.getByText('Backup selected. Confirm to continue.')).toBeVisible();
      await panel
        .getByRole('button', { name: 'Continue with Selected Backup', exact: true })
        .click();
      await expect(panel.getByRole('alert')).toContainText(
        'That is not the same backup. Select the original .gigbundle.',
      );
      await expect(status).toContainText('Select the same .gigbundle to continue.');

      // A different valid backup (wrong byte length) is rejected as well.
      await panel
        .getByLabel('Experimental .gigbundle backup file')
        .setInputFiles(upload(wrongValidBackup.buffer, 'wrong-backup.gigbundle'));
      await expect(panel.getByText('Backup selected. Confirm to continue.')).toBeVisible();
      await panel
        .getByRole('button', { name: 'Continue with Selected Backup', exact: true })
        .click();
      await expect(panel.getByRole('alert')).toContainText(
        'That is not the same backup. Select the original .gigbundle.',
      );
      const afterRejected = await readStorage(page);
      expect(afterRejected.journal).toEqual(needsSource.journal);
      expect(afterRejected.receipts).toEqual([]);
      expect(afterRejected.objects).toEqual([]);
      expect(afterRejected.counts).toEqual(needsSource.counts);

      // Select the original archive and finish staging all PDF binaries.
      await panel
        .getByLabel('Experimental .gigbundle backup file')
        .setInputFiles(upload(original.buffer));
      await expect(panel.getByText('Backup selected. Confirm to continue.')).toBeVisible();
      await panel
        .getByRole('button', { name: 'Continue with Selected Backup', exact: true })
        .click();
      await expect(status).toContainText(
        'PDF binaries are ready. No library metadata has been published.',
        { timeout: 15_000 },
      );
      await expect(status).toContainText(`${pdfs.length} of ${pdfs.length} PDFs verified.`);
      await expect(panel.getByRole('alert')).toHaveCount(0);

      const ready = await readStorage(page);
      expect(ready.journal?.phase).toBe('objects-ready');
      expect(ready.journal?.pdfIds).toEqual(original.hashes);
      expect(ready.journal?.embedded).toEqual(
        original.hashes.map((hash) => ({ hash, size: original.sizes[hash] })),
      );
      expect(ready.receipts).toHaveLength(pdfs.length);
      expect(ready.objects).toHaveLength(pdfs.length);
      for (const receipt of ready.receipts) {
        expect(receipt).toMatchObject({
          ownerId: ready.journal?.ownerId,
          disposition: 'written',
          expectedSize: original.sizes[String(receipt.hash)],
          provenSize: original.sizes[String(receipt.hash)],
          locator: {
            hash: receipt.hash,
            kind: 'private',
          },
        });
      }
      for (const object of ready.objects) {
        expect(object).toMatchObject({
          ownerId: ready.journal?.ownerId,
          hash: object.hash,
          size: original.sizes[String(object.hash)],
          state: 'verified',
        });
        expect(['opfs', 'idb']).toContain(object.backend);
      }
      const objectIdsByHash = new Map(
        ready.objects.map((object) => [String(object.hash), String(object.id)]),
      );
      for (const receipt of ready.receipts) {
        expect((receipt.locator as { objectId?: string }).objectId).toBe(
          objectIdsByHash.get(String(receipt.hash)),
        );
      }
      // Real OPFS stores every staged binary in the private namespace, never under
      // canonical `blobs/<hash>`, and the legacy IDB byte table stays empty.
      const opfsObjects = ready.objects.filter((object) => object.backend === 'opfs');
      expect(opfsObjects.length).toBeGreaterThan(0);
      expect(ready.opfs.available).toBe(true);
      if (ready.opfs.available) {
        const privateFiles = ready.opfs.privateObjects ?? [];
        expect(privateFiles.map(({ name }) => name).sort()).toEqual(
          opfsObjects.map(({ id }) => String(id)).sort(),
        );
        for (const object of opfsObjects) {
          const file = privateFiles.find(({ name }) => name === object.id);
          expect(file).toMatchObject({ size: object.size, sha256: object.hash });
        }
        expect(ready.opfs.canonicalBlobs ?? []).toEqual([]);
        expect(ready.opfs.rootNames).not.toContain('blobs');
      }
      if (ready.objects.some((object) => object.backend === 'idb')) {
        expect(ready.chunkCount).toBeGreaterThanOrEqual(
          ready.objects.filter((object) => object.backend === 'idb').length,
        );
      }
      for (const table of LIBRARY_TABLES) expect(ready.counts[table]).toBe(0);

      await page.screenshot({
        path: testInfo.outputPath('experimental-restore-ready.png'),
        fullPage: false,
      });

      // Reload with no source File available; continuing must re-prove the staged
      // binaries from durable journal + private storage and remain unpublished.
      await page.reload();
      await expect(panel).toBeVisible({ timeout: 30_000 });
      await expect(status).toContainText(
        'PDF binaries are ready. No library metadata has been published.',
        { timeout: 15_000 },
      );
      await expect(status).toContainText(`${pdfs.length} of ${pdfs.length} PDFs verified.`);
      await expect(panel.getByLabel('Experimental .gigbundle backup file')).toHaveCount(0);
      const continueWithoutFile = panel.getByRole('button', {
        name: 'Continue Without File',
        exact: true,
      });
      await expect(continueWithoutFile).toBeVisible();
      await continueWithoutFile.click();
      await expect(continueWithoutFile).toBeHidden({ timeout: 15_000 });
      await expect(status).toContainText(
        'PDF binaries are ready. No library metadata has been published.',
      );
      await expect(status).toContainText(`${pdfs.length} of ${pdfs.length} PDFs verified.`);
      await expect(panel.getByRole('alert')).toHaveCount(0);

      const continued = await readStorage(page);
      expect(continued).toEqual(ready);
      for (const table of LIBRARY_TABLES) expect(continued.counts[table]).toBe(0);
    } finally {
      await context.close().catch(() => {});
      await rm(profile, { recursive: true, force: true });
    }
  });

  test('finishes publication via Finish Restore after reload without a source, selecting verified locators for normal readers', async ({
    browserName,
  }, testInfo) => {
    const syntheticPdf = new Uint8Array(readFileSync(SYNTHETIC_PDF_PATH));
    const suffix = strToU8('\n% second synthetic PDF for publish test\n');
    const secondPdf = new Uint8Array(syntheticPdf.byteLength + suffix.byteLength);
    secondPdf.set(syntheticPdf);
    secondPdf.set(suffix, syntheticPdf.byteLength);
    const pdfs: SyntheticPdf[] = [
      { bytes: syntheticPdf, filename: 'synthetic-gig.pdf', pageCount: 18 },
      { bytes: secondPdf, filename: 'synthetic-encore.pdf', pageCount: 1 },
    ];
    const backup = buildPublicationBackup(pdfs, 1, 1);
    const primaryPdfHash = sha256(pdfs[0].bytes);
    const { context, profile, page } = await launchRestoreContext(browserName, testInfo);
    try {
      await page.goto('/?restoreLab=1');
      const panel = page.getByRole('region', { name: 'Experimental Restore (DEV)' });
      await expect(panel).toBeVisible({ timeout: 30_000 });
      const status = panel.getByRole('status');
      await expect(status).toContainText('No experimental restore is prepared.', {
        timeout: 15_000,
      });

      await prepareAndStageRestore(panel, status, backup.buffer, pdfs.length);

      // Reload with no File handle. Finish Restore must re-prove staged binaries
      // and publish metadata without asking for the backup again.
      await page.reload();
      await expect(panel).toBeVisible({ timeout: 30_000 });
      await expect(status).toContainText(
        'PDF binaries are ready. No library metadata has been published.',
        { timeout: 15_000 },
      );
      await expect(status).toContainText(`${pdfs.length} of ${pdfs.length} PDFs verified.`);
      await expect(panel.getByLabel('Experimental .gigbundle backup file')).toHaveCount(0);
      const finishButton = panel.getByRole('button', { name: 'Finish Restore', exact: true });
      await expect(finishButton).toBeVisible();

      const beforePublish = await readStorage(page);
      expect(beforePublish.journal?.phase).toBe('objects-ready');
      expect(beforePublish.activeBank).toBe('A');
      expect(beforePublish.commits).toEqual([]);
      const beforeRevision = Number(beforePublish.control?.revision ?? 0);

      await page.screenshot({
        path: testInfo.outputPath('experimental-restore-finish-ready.png'),
        fullPage: false,
      });

      await finishButton.click();
      await expect
        .poll(
          async () => {
            const snapshot = await readStorage(page);
            return {
              phase: snapshot.journal?.phase,
              commits: snapshot.commits.length,
              bank: snapshot.control?.bank ?? snapshot.activeBank,
            };
          },
          { timeout: 30_000 },
        )
        .toEqual({ phase: 'published', commits: 1, bank: 'B' });

      const done = await readStorage(page);
      const journal = done.journal;
      if (!journal) throw new Error('Missing restore journal after publication');
      const commit = done.commits[0];
      expect(done.control).toEqual({ bank: 'B', revision: beforeRevision + 1 });
      expect(commit).toEqual({
        ownerId: journal.ownerId,
        fence: journal.fence,
        bank: 'B',
        revision: beforeRevision + 1,
        missing: 0,
      });
      expect(journal.phase).toBe('published');
      expect(done.stage).toBeNull();
      expect(done.counts).toMatchObject({
        books: 0,
        pdfFiles: 2,
        songs: 1,
        charts: 1,
        projects: 1,
        setlists: 1,
        audioTracks: 0,
        annotations: 0,
        blobs: 0,
        blobCatalog: 2,
      });
      expect(done.bankCounts.A).toMatchObject({
        pdfFiles: 0,
        songs: 0,
        charts: 0,
        projects: 0,
        setlists: 0,
        blobCatalog: 0,
      });
      expect(done.activeRows.projects).toEqual([
        expect.objectContaining({ id: 'restored-project-000', name: 'Restored Project 0' }),
      ]);
      expect(done.activeRows.songs).toEqual([
        expect.objectContaining({ id: 'song-restored', title: 'Synthetic Overture' }),
      ]);
      expect(done.activeRows.charts).toEqual([
        expect.objectContaining({ id: 'chart-restored', pdfId: primaryPdfHash }),
      ]);
      expect(done.activeRows.setlists).toEqual([
        expect.objectContaining({ id: 'setlist-restored', name: 'Restored Set' }),
      ]);

      const objectIdsByHash = new Map(
        done.objects.map((object) => [String(object.hash), String(object.id)]),
      );
      expect(done.activeRows.blobCatalog).toHaveLength(backup.hashes.length);
      for (const hash of backup.hashes) {
        const selection = done.activeRows.blobCatalog.find((row) => row.hash === hash);
        expect(selection).toEqual({
          hash,
          kind: 'private',
          objectId: objectIdsByHash.get(hash),
        });
        const receipt = done.receipts.find((row) => row.hash === hash);
        expect(receipt?.locator).toEqual(selection);
        expect(done.objects.find((row) => row.hash === hash)?.state).toBe('verified');
      }
      expect(done.opfs.available).toBe(true);
      if (done.opfs.available) {
        const privateFiles = done.opfs.privateObjects ?? [];
        const opfsObjects = done.objects.filter((object) => object.backend === 'opfs');
        for (const object of opfsObjects) {
          const file = privateFiles.find(({ name }) => name === object.id);
          expect(file).toMatchObject({ size: object.size, sha256: object.hash });
        }
        expect(done.opfs.canonicalBlobs ?? []).toEqual([]);
      }

      const blobs = await readBlobStoreContent(page, backup.hashes);
      for (const hash of backup.hashes) {
        expect(blobs.find((entry) => entry.hash === hash)).toEqual({
          hash,
          has: true,
          blobSize: backup.sizes[hash],
          blobDigest: hash,
          bytesLength: backup.sizes[hash],
          bytesDigest: hash,
        });
      }

      const songRow = page.getByTestId('song-row').filter({ hasText: 'Synthetic Overture' });
      await expect(songRow).toBeVisible({ timeout: 15_000 });
      await page.screenshot({
        path: testInfo.outputPath('experimental-restore-published-library.png'),
        fullPage: false,
      });
      await songRow.click();
      await expect(page.getByTestId('stage-reader-container')).toBeVisible({ timeout: 15_000 });
      await expectVisiblePdfCanvasPainted(page);
      await page.screenshot({
        path: testInfo.outputPath('experimental-restore-published-reader.png'),
        fullPage: false,
      });
    } finally {
      await context.close().catch(() => {});
      await rm(profile, { recursive: true, force: true });
    }
  });

  test('interrupts a metadata batch, preserves the active generation, and resumes publication after reload', async ({
    browserName,
  }, testInfo) => {
    const syntheticPdf = new Uint8Array(readFileSync(SYNTHETIC_PDF_PATH));
    const pdfs: SyntheticPdf[] = [
      { bytes: syntheticPdf, filename: 'synthetic-gig.pdf', pageCount: 18 },
    ];
    const backup = buildPublicationBackup(pdfs, 2, 300);
    const { context, profile, page } = await launchRestoreContext(browserName, testInfo);
    try {
      await page.goto('/?restoreLab=1');
      const panel = page.getByRole('region', { name: 'Experimental Restore (DEV)' });
      await expect(panel).toBeVisible({ timeout: 30_000 });
      const status = panel.getByRole('status');
      await expect(status).toContainText('No experimental restore is prepared.', {
        timeout: 15_000,
      });

      await prepareAndStageRestore(panel, status, backup.buffer, pdfs.length);

      await page.reload();
      await expect(panel).toBeVisible({ timeout: 30_000 });
      await expect(status).toContainText(
        'PDF binaries are ready. No library metadata has been published.',
        { timeout: 15_000 },
      );
      await expect(status).toContainText(`${pdfs.length} of ${pdfs.length} PDFs verified.`);
      await expect(panel.getByLabel('Experimental .gigbundle backup file')).toHaveCount(0);

      // Seed an unrelated local record in the active generation so the interruption
      // can prove readers still see the complete previous library.
      await page.evaluate(async () => {
        const { putProject } = await import('/src/storage/db.ts');
        await putProject({
          id: 'local-project',
          name: 'Local Existing Project',
          color: '#22c55e',
          updatedAt: 1,
        });
      });

      const beforePublish = await readStorage(page);
      expect(beforePublish.journal?.phase).toBe('objects-ready');
      expect(beforePublish.activeBank).toBe('A');
      expect(beforePublish.commits).toEqual([]);
      expect(beforePublish.activeRows.projects.map((project) => project.id)).toEqual([
        'local-project',
      ]);
      const beforeRevision = Number(beforePublish.control?.revision ?? 0);

      const finishButton = panel.getByRole('button', { name: 'Finish Restore', exact: true });
      await expect(finishButton).toBeVisible();

      // Browser fault seam: abort the native IndexedDB write transaction at the
      // start of the second metadata batch (first batch = 250 projectsB puts).
      await page.evaluate(() => {
        const originalPut = IDBObjectStore.prototype.put;
        const state = { armed: true, targetStore: 'projectsB', calls: 0, failAt: 251 };
        (
          window as unknown as {
            __restoreBatchFault?: typeof state;
          }
        ).__restoreBatchFault = state;
        IDBObjectStore.prototype.put = function (
          this: IDBObjectStore,
          value: unknown,
          key?: IDBValidKey,
        ) {
          if (state.armed && this.name === state.targetStore) {
            state.calls += 1;
            if (state.calls >= state.failAt) {
              state.armed = false;
              throw new Error('Injected interruption during metadata batch');
            }
          }
          return key === undefined
            ? originalPut.call(this, value)
            : originalPut.call(this, value, key);
        };
      });

      await finishButton.click();
      await expect(panel.getByRole('alert')).toContainText('The restore action did not finish.', {
        timeout: 20_000,
      });
      await expect(status).toContainText(
        'PDF binaries are ready. No library metadata has been published.',
      );
      await expect(finishButton).toBeVisible();
      expect(
        await page.evaluate(
          () =>
            (
              window as unknown as {
                __restoreBatchFault?: { armed: boolean; calls: number; failAt: number };
              }
            ).__restoreBatchFault,
        ),
      ).toMatchObject({ armed: false, calls: 251, failAt: 251 });

      const interrupted = await readStorage(page);
      expect(interrupted.activeBank).toBe('A');
      expect(interrupted.control).toEqual(beforePublish.control);
      expect(interrupted.commits).toEqual([]);
      expect(interrupted.journal?.phase).toBe('objects-ready');
      if (!interrupted.stage) throw new Error('Missing interrupted metadata stage');
      const stage = interrupted.stage as {
        ownerId?: unknown;
        bank?: unknown;
        next: number;
        total: number;
      };
      expect(stage).toMatchObject({ ownerId: interrupted.journal?.ownerId, bank: 'B' });
      expect(stage.next).toBeGreaterThan(0);
      expect(stage.next).toBeLessThan(stage.total);
      expect(interrupted.bankCounts.B.projects).toBe(stage.next);
      expect(interrupted.bankCounts.B.projects).toBeLessThan(301);
      expect(interrupted.activeRows.projects.map((project) => project.id)).toEqual([
        'local-project',
      ]);
      expect(interrupted.activeRows.songs).toEqual([]);
      expect(interrupted.activeRows.charts).toEqual([]);
      expect(interrupted.activeRows.blobCatalog).toEqual([]);

      await page.screenshot({
        path: testInfo.outputPath('experimental-restore-metadata-interrupted.png'),
        fullPage: false,
      });

      // Reload drops the in-page fault seam and resumes from the durable prefix.
      await page.reload();
      await expect(panel).toBeVisible({ timeout: 30_000 });
      await expect(status).toContainText(
        'PDF binaries are ready. No library metadata has been published.',
        { timeout: 15_000 },
      );
      await expect(status).toContainText(`${pdfs.length} of ${pdfs.length} PDFs verified.`);
      await expect(panel.getByLabel('Experimental .gigbundle backup file')).toHaveCount(0);
      await expect(panel.getByRole('alert')).toHaveCount(0);
      const persisted = await readStorage(page);
      expect(persisted.stage).toEqual(interrupted.stage);
      expect(persisted.commits).toEqual([]);
      expect(persisted.activeBank).toBe('A');
      expect(persisted.control).toEqual(beforePublish.control);

      const finishAgain = panel.getByRole('button', { name: 'Finish Restore', exact: true });
      await expect(finishAgain).toBeVisible();
      await finishAgain.click();
      await expect
        .poll(
          async () => {
            const snapshot = await readStorage(page);
            return {
              phase: snapshot.journal?.phase,
              commits: snapshot.commits.length,
              bank: snapshot.control?.bank ?? snapshot.activeBank,
            };
          },
          { timeout: 30_000 },
        )
        .toEqual({ phase: 'published', commits: 1, bank: 'B' });

      const done = await readStorage(page);
      const journal = done.journal;
      if (!journal) throw new Error('Missing restore journal after resumed publication');
      expect(done.control).toEqual({ bank: 'B', revision: beforeRevision + 1 });
      expect(done.commits[0]).toEqual({
        ownerId: journal.ownerId,
        fence: journal.fence,
        bank: 'B',
        revision: beforeRevision + 1,
        missing: 0,
      });
      expect(journal.phase).toBe('published');
      expect(done.stage).toBeNull();
      expect(done.counts).toMatchObject({
        projects: 301,
        pdfFiles: 1,
        songs: 1,
        charts: 1,
        setlists: 1,
        blobCatalog: 1,
        blobs: 0,
      });
      expect(done.bankCounts.B.projects).toBe(301);
      const activeProjectIds = done.activeRows.projects.map((project) => String(project.id));
      expect(new Set(activeProjectIds).size).toBe(301);
      expect(activeProjectIds).toContain('local-project');
      expect(activeProjectIds).toContain('restored-project-000');

      const selection = done.activeRows.blobCatalog[0];
      expect(selection).toMatchObject({ hash: backup.hashes[0], kind: 'private' });
      expect(selection).toMatchObject({
        objectId: done.objects.find((object) => object.hash === backup.hashes[0])?.id,
      });
      expect(done.receipts[0]?.locator).toEqual(selection);
      const blob = (await readBlobStoreContent(page, backup.hashes))[0];
      expect(blob).toMatchObject({
        hash: backup.hashes[0],
        has: true,
        blobSize: backup.sizes[backup.hashes[0]],
        blobDigest: backup.hashes[0],
        bytesLength: backup.sizes[backup.hashes[0]],
        bytesDigest: backup.hashes[0],
      });

      await expect(
        page.getByTestId('song-row').filter({ hasText: 'Synthetic Overture' }),
      ).toBeVisible({ timeout: 15_000 });
    } finally {
      await context.close().catch(() => {});
      await rm(profile, { recursive: true, force: true });
    }
  });
});
