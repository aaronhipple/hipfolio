import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, type Page, test, webkit } from '@playwright/test';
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

function buildBackup(pdfs: SyntheticPdf[], exportedAt: number) {
  const manifest = {
    schemaVersion: 1,
    exportedAt,
    scope: 'full',
    bundleKind: 'full-backup',
    includesPdfBlobs: true,
    pdfFiles: pdfs.map(({ bytes, filename, pageCount }) => ({
      id: sha256(bytes),
      filename,
      aliases: [],
      pageCount,
      byteSize: bytes.byteLength,
      kind: 'standalone',
      writtenFor: 'C',
      projectIds: [],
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

        const [journalRows, receiptRows, objectRows, chunkRows, ...libraryRows] = await Promise.all(
          [
            readStore<Record<string, unknown>>('restoreJournal'),
            readStore<Record<string, unknown>>('restoreReceipts'),
            readStore<Record<string, unknown>>('restoreObjects'),
            readStore<Record<string, unknown>>('blobChunks'),
            ...libraryTables.map((name) => readStore<unknown>(name)),
          ],
        );
        db.close();
        stage = 'snapshot';

        const counts = Object.fromEntries(
          libraryTables.map((name, i) => [name, libraryRows[i].length]),
        );
        const journalRow = journalRows.find((row) => row.key === 'active');
        const state = journalRows.find((row) => row.key === 'state');
        const journal =
          journalRow && state
            ? {
                ownerId: journalRow.ownerId,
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
          counts,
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
});
