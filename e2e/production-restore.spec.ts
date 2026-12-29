import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import { strToU8, zipSync } from 'fflate';
import {
  checkSyntheticE2eFixtures,
  SYNTHETIC_PDF_PATH,
} from '../src/test/checkSyntheticE2eFixtures';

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
  annotations?: unknown[];
  pdfProjectIds?: string[];
}

interface StorageSnapshot {
  activeBank: 'A' | 'B';
  control: { bank?: unknown; revision?: unknown } | null;
  stage: {
    ownerId?: unknown;
    fence?: unknown;
    bank?: unknown;
    baseRevision?: unknown;
    version?: unknown;
    next: number;
    total: number;
  } | null;
  commits: Array<{
    ownerId?: unknown;
    fence?: unknown;
    bank?: unknown;
    revision?: unknown;
    missing?: unknown;
  }>;
  counts: Record<string, number>;
  bankCounts: { A: Record<string, number>; B: Record<string, number> };
  activeRows: Record<string, Array<Record<string, unknown>>>;
  journal: {
    ownerId?: unknown;
    fence?: unknown;
    phase?: unknown;
    identity?: unknown;
    embedded?: unknown;
    pdfIds?: unknown;
  } | null;
  receipts: Array<{
    hash?: unknown;
    ownerId?: unknown;
    disposition?: unknown;
    expectedSize?: unknown;
    provenSize?: unknown;
    locator?: unknown;
  }>;
  objects: Array<{
    id?: unknown;
    ownerId?: unknown;
    hash?: unknown;
    size?: unknown;
    backend?: unknown;
    state?: unknown;
    chunkCount?: unknown;
  }>;
  chunkCount: number;
  opfs:
    | {
        available: boolean;
        rootNames: string[];
        canonicalBlobs: Array<{ name: string; size: number; sha256: string }> | null;
        privateObjects: Array<{ name: string; size: number; sha256: string }> | null;
      }
    | { available: false };
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function syntheticPdfs() {
  const primary = new Uint8Array(readFileSync(SYNTHETIC_PDF_PATH));
  const suffix = strToU8('\n% second synthetic PDF for production restore\n');
  const secondary = new Uint8Array(primary.byteLength + suffix.byteLength);
  secondary.set(primary);
  secondary.set(suffix, primary.byteLength);
  return [
    { bytes: primary, filename: 'synthetic-gig.pdf', pageCount: 18 },
    { bytes: secondary, filename: 'synthetic-encore.pdf', pageCount: 18 },
  ] satisfies SyntheticPdf[];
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
  for (const { bytes } of pdfs) entries[`blobs/${sha256(bytes)}.bin`] = bytes;
  const zip = zipSync(entries, { level: 0 });
  return {
    hashes: pdfs.map(({ bytes }) => sha256(bytes)).sort(),
    sizes: Object.fromEntries(pdfs.map(({ bytes }) => [sha256(bytes), bytes.byteLength])),
    buffer: Buffer.from(zip),
  };
}

function buildPublishedBackup(pdfs: SyntheticPdf[], exportedAt: number, projectCount = 1) {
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
        items: [
          { id: 'item-restored', kind: 'chart', chartId: 'chart-restored' },
          {
            id: 'item-placeholder',
            kind: 'placeholder',
            title: 'Synthetic Placeholder',
            note: 'Bass intro',
          },
        ],
        updatedAt: 2,
      },
    ],
    annotations: [
      {
        id: 'annotation-restored-supported',
        chartId: 'chart-restored',
        pageIndex: 0,
        kind: 'highlight',
        data: {
          points: [
            { x: 0.1, y: 0.2 },
            { x: 0.8, y: 0.9 },
          ],
          color: '#facc15',
          width: 0.02,
        },
        updatedAt: 2,
        payloadVersion: 1,
        extraTopLevelField: { key: 'Bb' },
      },
      {
        id: 'annotation-restored-opaque',
        chartId: 'chart-restored',
        pageIndex: 1,
        kind: 'legacy-freeform',
        data: { arbitrary: [1, { nested: true }] },
        updatedAt: 2,
        payloadVersion: 9,
        extraOpaqueField: 'preserved',
      },
    ],
    pdfProjectIds: [primaryProjectId],
  });
}

function uploadBackup(buffer: Buffer, name = 'synthetic-production.gigbundle') {
  return {
    name,
    mimeType: 'application/zip',
    buffer,
  };
}

function buildMetadataJson(projectId: string, projectName: string, exportedAt: number) {
  return Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      exportedAt,
      scope: 'full',
      projects: [
        {
          id: projectId,
          name: projectName,
          color: '#112233',
          updatedAt: exportedAt,
        },
      ],
      books: [],
      pdfFiles: [],
      songs: [],
      charts: [],
      setlists: [],
      audioTracks: [],
      annotations: [],
    }),
  );
}

async function readStorage(page: Page): Promise<StorageSnapshot> {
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
        const stageRowSnapshot = stageRow
          ? {
              ownerId: stageRow.ownerId,
              fence: stageRow.fence,
              bank: stageRow.bank,
              baseRevision: stageRow.baseRevision,
              version: stageRow.version,
              next: Number(stageRow.next),
              total: Number(stageRow.total),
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
              try {
                const file = await (handle as FileSystemFileHandle).getFile();
                const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
                const hex = [...new Uint8Array(digest)]
                  .map((byte) => byte.toString(16).padStart(2, '0'))
                  .join('');
                files.push({ name, size: file.size, sha256: hex });
              } catch (error) {
                // A temporary object can disappear between enumeration and read while polling.
                if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
              }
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
          control: controlRow ? { bank: controlRow.bank, revision: controlRow.revision } : null,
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

async function skipOnboardingIfPresent(page: Page) {
  const skip = page.getByRole('button', { name: 'Skip First-Time Setup' });
  try {
    await skip.waitFor({ state: 'visible', timeout: 4_000 });
    await skip.click();
    await skip.waitFor({ state: 'hidden', timeout: 10_000 });
  } catch {
    // Not rendered for a returning/empty library state.
  }
  await expect(page.getByTestId('nav-transfer-btn')).toBeVisible({ timeout: 30_000 });
}

async function createProjectViaUi(page: Page, name: string) {
  const allProjects = page.locator('aside').getByRole('button', { name: /All Projects/ });
  if (await allProjects.isVisible().catch(() => false)) await allProjects.click();
  await page.getByRole('button', { name: '+ New Project' }).click();
  const input = page.getByPlaceholder('Project name...');
  await expect(input).toBeVisible();
  await input.fill(name);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.locator('aside').getByRole('button', { name: new RegExp(name) })).toBeVisible({
    timeout: 10_000,
  });
  if (await allProjects.isVisible().catch(() => false)) await allProjects.click();
}

async function waitForPublished(
  page: Page,
  expected: { bank: 'A' | 'B'; revisionAtLeast?: number },
) {
  await expect
    .poll(
      async () => {
        const snapshot = await readStorage(page);
        return {
          phase: snapshot.journal?.phase ?? null,
          commits: snapshot.commits.length,
          bank: snapshot.control?.bank ?? snapshot.activeBank,
          revision: Number(snapshot.control?.revision ?? -1),
        };
      },
      { timeout: 30_000 },
    )
    .toMatchObject({
      phase: 'published',
      commits: 1,
      bank: expected.bank,
      ...(expected.revisionAtLeast === undefined ? {} : { revision: expect.any(Number) }),
    });
  const snapshot = await readStorage(page);
  if (expected.revisionAtLeast !== undefined) {
    expect(Number(snapshot.control?.revision)).toBeGreaterThanOrEqual(expected.revisionAtLeast);
  }
  return snapshot;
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

test.describe('Production default resumable restore', () => {
  test.setTimeout(90_000);

  test.beforeAll(() => {
    checkSyntheticE2eFixtures();
  });

  test('Onboarding restores one selection through publication and the normal reader', async ({
    page,
  }, testInfo) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));
    const pdfs = syntheticPdfs();
    const backup = buildPublishedBackup(pdfs, 1, 1);

    await page.goto('./');
    const onboarding = page.getByTestId('onboarding-guide');
    await expect(onboarding).toBeVisible({ timeout: 30_000 });
    const baseline = await readStorage(page);
    const baselineRevision = Number(baseline.control?.revision ?? 0);
    expect(baseline.activeBank).toBe('A');

    await page.getByTestId('onboarding-restore-input').setInputFiles(uploadBackup(backup.buffer));
    const published = await waitForPublished(page, {
      bank: 'B',
      revisionAtLeast: baselineRevision + 1,
    });
    expect(published.control).toEqual({ bank: 'B', revision: baselineRevision + 1 });
    expect(published.journal).toMatchObject({
      phase: 'published',
      pdfIds: backup.hashes,
    });
    expect(published.commits).toHaveLength(1);
    expect(published.commits[0]).toMatchObject({ bank: 'B', missing: 0 });
    expect(published.counts).toMatchObject({
      pdfFiles: 2,
      songs: 1,
      charts: 1,
      projects: 1,
      setlists: 1,
      annotations: 2,
      blobCatalog: 2,
      blobs: 0,
    });
    expect(published.bankCounts.A.annotations).toBe(0);
    expect(published.activeRows.annotations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'annotation-restored-supported',
          chartId: 'chart-restored',
          payloadVersion: 1,
          extraTopLevelField: { key: 'Bb' },
        }),
        expect.objectContaining({
          id: 'annotation-restored-opaque',
          chartId: 'chart-restored',
          kind: 'legacy-freeform',
          payloadVersion: 9,
          extraOpaqueField: 'preserved',
        }),
      ]),
    );
    expect(published.stage).toBeNull();
    expect(published.opfs).toMatchObject({ available: true });
    if (published.opfs.available) {
      expect(published.opfs.canonicalBlobs ?? []).toEqual([]);
      expect(published.opfs.privateObjects).toHaveLength(2);
      for (const object of published.objects) {
        expect(object.state).toBe('verified');
        expect(
          (published.opfs.privateObjects ?? []).find(({ name }) => name === object.id),
        ).toMatchObject({ size: object.size, sha256: object.hash });
      }
    }
    expect(published.receipts.map((receipt) => receipt.disposition)).toEqual([
      'written',
      'written',
    ]);

    // No secondary confirmation was required on onboarding, and the restored
    // chart opens through the ordinary Stage reader with its restored ink.
    const songRow = page.getByTestId('song-row').filter({ hasText: 'Synthetic Overture' });
    await expect(songRow).toBeVisible({ timeout: 15_000 });
    await songRow.click();
    await expect(page.getByTestId('stage-reader-container')).toBeVisible({ timeout: 15_000 });
    await expectVisiblePdfCanvasPainted(page);
    await expect(page.getByTestId('stage-annotation-layer')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('stage-reader-container')).toBeHidden();
    await page.getByTestId('nav-settings-btn').click();
    const preview = page.getByRole('button', { name: 'Stage Annotations' });
    await expect(preview).toHaveAttribute('aria-pressed', 'false');
    await preview.click();
    await expect(preview).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Back to Library' }).click();
    await songRow.click();
    await expect(
      page.locator('[data-annotation-id="annotation-restored-supported"]'),
    ).toBeVisible();
    await expect(page.locator('[data-annotation-id="annotation-restored-opaque"]')).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath('production-restore-onboarding-reader.png'),
      fullPage: false,
    });
    expect(pageErrors).toEqual([]);
  });

  test('Library ImportModal previews once, confirms once, and restores on disk', async ({
    page,
  }, testInfo) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));
    const pdfs = syntheticPdfs();
    const backup = buildPublishedBackup(pdfs, 2, 1);

    await page.goto('./');
    await skipOnboardingIfPresent(page);
    const baseline = await readStorage(page);
    const baselineRevision = Number(baseline.control?.revision ?? 0);

    await page.getByTestId('import-open-btn').click();
    const dialog = page.getByRole('dialog', { name: 'Import Music' });
    await expect(dialog).toBeVisible();
    await page.getByTestId('import-file-input').setInputFiles(uploadBackup(backup.buffer));
    const preview = page.getByTestId('bundle-import-preview');
    await expect(preview).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('bundle-preview-label')).toHaveText('Full Library');
    await expect(page.getByTestId('bundle-kind-badge')).toHaveText('Full Library Backup');
    await expect(preview).toContainText('1 project');

    // Validated preview does not create a reversible journal session or publish metadata.
    const beforeConfirm = await readStorage(page);
    expect(beforeConfirm.journal).toBeNull();
    expect(beforeConfirm.commits).toEqual([]);
    expect(beforeConfirm.counts.pdfFiles).toBe(0);

    await page.getByTestId('bundle-preview-confirm-btn').click();
    const published = await waitForPublished(page, {
      bank: 'B',
      revisionAtLeast: baselineRevision + 1,
    });
    expect(published.control).toEqual({ bank: 'B', revision: baselineRevision + 1 });
    expect(published.journal?.phase).toBe('published');
    expect(published.commits[0]).toMatchObject({ bank: 'B', missing: 0 });
    expect(published.counts).toMatchObject({
      pdfFiles: 2,
      songs: 1,
      charts: 1,
      projects: 1,
      setlists: 1,
      blobCatalog: 2,
      blobs: 0,
    });
    expect(published.opfs).toMatchObject({ available: true });
    if (published.opfs.available) {
      expect(published.opfs.canonicalBlobs ?? []).toEqual([]);
      expect(published.opfs.privateObjects).toHaveLength(2);
    }

    const summary = page.getByTestId('bundle-import-summary');
    await expect(summary).toBeVisible({ timeout: 15_000 });
    await expect(summary).toContainText('Full Library restored.');
    await expect(summary).toContainText(/2 PDFs written,\s*0 PDFs reused/);
    await page.screenshot({
      path: testInfo.outputPath('production-restore-library-receipt.png'),
      fullPage: false,
    });
    await page.getByTestId('bundle-import-done-btn').click();
    await expect(dialog).toBeHidden();
    await expect(
      page.getByTestId('song-row').filter({ hasText: 'Synthetic Overture' }),
    ).toBeVisible({ timeout: 15_000 });
    await page.screenshot({
      path: testInfo.outputPath('production-restore-library-after-publish.png'),
      fullPage: false,
    });
    expect(pageErrors).toEqual([]);
  });

  test('Transfer preview restores, then re-imports the same backup reusing proven local PDFs without reset', async ({
    page,
  }, testInfo) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));
    const pdfs = syntheticPdfs();
    const backup = buildPublishedBackup(pdfs, 3, 1);

    await page.goto('./');
    await skipOnboardingIfPresent(page);
    const baseline = await readStorage(page);
    const baselineRevision = Number(baseline.control?.revision ?? 0);
    await page.getByTestId('nav-transfer-btn').click();
    await expect(page.getByRole('heading', { name: 'Transfer & Backup' })).toBeVisible();

    await page.getByTestId('transfer-import-input').setInputFiles(uploadBackup(backup.buffer));
    await expect(page.getByTestId('bundle-import-preview')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('confirm-import-bundle-btn').click();
    const first = await waitForPublished(page, {
      bank: 'B',
      revisionAtLeast: baselineRevision + 1,
    });
    expect(first.control).toEqual({ bank: 'B', revision: baselineRevision + 1 });
    const firstSummary = page.getByTestId('import-summary');
    await expect(firstSummary).toBeVisible({ timeout: 15_000 });
    await expect(firstSummary).toContainText(/2 PDFs written,\s*0 PDFs reused/);
    expect(first.receipts.map((receipt) => receipt.disposition)).toEqual(['written', 'written']);
    const firstObjectIds = new Map(
      first.objects.map((object) => [String(object.hash), String(object.id)]),
    );
    expect(firstObjectIds.size).toBe(2);
    expect(first.opfs).toMatchObject({ available: true });
    const firstPrivateFiles = first.opfs.available ? first.opfs.privateObjects : null;

    // Track the actual new writer and private-object allocation paths during the
    // second import. A proven local reuse must not write or allocate a duplicate.
    await page.evaluate(() => {
      const stats = { writableOpens: 0, objectAdds: 0 };
      (
        window as unknown as {
          __productionRestoreWriteStats?: typeof stats;
        }
      ).__productionRestoreWriteStats = stats;
      const handleProto = FileSystemFileHandle.prototype as unknown as {
        createWritable: (...args: unknown[]) => Promise<unknown>;
      };
      const originalWritable = handleProto.createWritable;
      Object.defineProperty(handleProto, 'createWritable', {
        configurable: true,
        value: function (this: FileSystemFileHandle, ...args: unknown[]) {
          stats.writableOpens += 1;
          return originalWritable.apply(this, args);
        },
      });
      const originalAdd = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (
        this: IDBObjectStore,
        value: unknown,
        key?: IDBValidKey,
      ) {
        if (this.name === 'restoreObjects') stats.objectAdds += 1;
        return key === undefined
          ? originalAdd.call(this, value)
          : originalAdd.call(this, value, key);
      };
    });

    await page.getByTestId('transfer-import-input').setInputFiles(uploadBackup(backup.buffer));
    await expect(page.getByTestId('bundle-import-preview')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('confirm-import-bundle-btn').click();
    const second = await waitForPublished(page, {
      bank: 'A',
      revisionAtLeast: baselineRevision + 2,
    });
    expect(second.control).toEqual({ bank: 'A', revision: baselineRevision + 2 });
    const secondSummary = page.getByTestId('import-summary');
    await expect(secondSummary).toBeVisible({ timeout: 15_000 });
    await expect(secondSummary).toContainText(/0 PDFs written,\s*2 PDFs reused/);
    expect(
      await page.evaluate(
        () =>
          (
            window as unknown as {
              __productionRestoreWriteStats?: { writableOpens: number; objectAdds: number };
            }
          ).__productionRestoreWriteStats,
      ),
    ).toEqual({ writableOpens: 0, objectAdds: 0 });

    expect(second.journal?.ownerId).not.toBe(first.journal?.ownerId);
    expect(second.receipts.map((receipt) => receipt.disposition)).toEqual(['reused', 'reused']);
    for (const receipt of second.receipts) {
      const hash = String(receipt.hash);
      expect(receipt).toMatchObject({
        expectedSize: backup.sizes[hash],
        provenSize: backup.sizes[hash],
        locator: {
          hash,
          kind: 'private',
          objectId: firstObjectIds.get(hash),
        },
      });
    }
    expect(second.objects).toHaveLength(2);
    expect(second.commits).toHaveLength(1);
    expect(second.commits[0]).toMatchObject({ bank: 'A', missing: 0 });
    expect(second.stage).toBeNull();
    expect(second.counts).toMatchObject({
      pdfFiles: 2,
      songs: 1,
      charts: 1,
      projects: 1,
      setlists: 1,
      blobCatalog: 2,
      blobs: 0,
    });
    expect(second.opfs).toMatchObject({ available: true });
    if (second.opfs.available) {
      expect(second.opfs.canonicalBlobs ?? []).toEqual([]);
      expect(second.opfs.privateObjects).toEqual(firstPrivateFiles);
    }
    await page.screenshot({
      path: testInfo.outputPath('production-restore-no-reset-reuse.png'),
      fullPage: false,
    });

    const backToLibrary = page.getByTestId('transfer-import-back-btn');
    await expect(backToLibrary).toContainText('Back to Library');
    await backToLibrary.click();
    const songRow = page.getByTestId('song-row').filter({ hasText: 'Synthetic Overture' });
    await expect(songRow).toBeVisible({ timeout: 15_000 });
    await songRow.click();
    await expect(page.getByTestId('stage-reader-container')).toBeVisible({ timeout: 15_000 });
    await expectVisiblePdfCanvasPainted(page);
    expect(pageErrors).toEqual([]);
  });

  test('metadata batch interruption preserves the active library and resumes from shared recovery UI without reselecting', async ({
    page,
  }, testInfo) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));
    const pdfs = syntheticPdfs().slice(0, 1);
    const backup = buildPublishedBackup(pdfs, 4, 300);

    await page.goto('./');
    await skipOnboardingIfPresent(page);
    await createProjectViaUi(page, 'Local Existing Project');
    const baseline = await readStorage(page);
    const baselineRevision = Number(baseline.control?.revision ?? 0);
    expect(baseline.activeBank).toBe('A');
    expect(baseline.activeRows.projects).toHaveLength(1);
    expect(baseline.activeRows.projects[0]).toMatchObject({
      name: 'Local Existing Project',
    });
    const localProjectId = String(baseline.activeRows.projects[0]?.id);
    expect(localProjectId).toBeTruthy();

    await page.getByTestId('nav-transfer-btn').click();
    await expect(page.getByRole('heading', { name: 'Transfer & Backup' })).toBeVisible();
    await page.getByTestId('transfer-import-input').setInputFiles(uploadBackup(backup.buffer));
    await expect(page.getByTestId('bundle-import-preview')).toBeVisible({ timeout: 15_000 });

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

    await page.getByTestId('confirm-import-bundle-btn').click();
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (
                window as unknown as {
                  __restoreBatchFault?: { armed: boolean; calls: number; failAt: number };
                }
              ).__restoreBatchFault,
          ),
        { timeout: 20_000 },
      )
      .toMatchObject({ armed: false, calls: 251, failAt: 251 });

    await expect
      .poll(
        async () => {
          const snapshot = await readStorage(page);
          return Boolean(
            snapshot.journal?.phase === 'objects-ready' &&
              snapshot.commits.length === 0 &&
              snapshot.control?.bank === 'A' &&
              snapshot.stage &&
              snapshot.stage.next > 0 &&
              snapshot.stage.next < snapshot.stage.total,
          );
        },
        { timeout: 20_000 },
      )
      .toBe(true);

    const interrupted = await readStorage(page);
    expect(interrupted.control).toEqual(baseline.control);
    expect(interrupted.activeBank).toBe('A');
    expect(interrupted.commits).toEqual([]);
    expect(interrupted.journal?.phase).toBe('objects-ready');
    if (!interrupted.stage) throw new Error('Missing interrupted metadata stage');
    expect(interrupted.stage).toMatchObject({
      ownerId: interrupted.journal?.ownerId,
      bank: 'B',
    });
    expect(interrupted.stage.next).toBeGreaterThan(0);
    expect(interrupted.stage.next).toBeLessThan(interrupted.stage.total);
    expect(interrupted.bankCounts.B.projects).toBe(interrupted.stage.next);
    expect(interrupted.bankCounts.B.projects).toBeLessThan(300);
    expect(interrupted.activeRows.projects).toEqual(baseline.activeRows.projects);
    expect(interrupted.activeRows.songs).toEqual([]);
    expect(interrupted.activeRows.charts).toEqual([]);
    expect(interrupted.activeRows.blobCatalog).toEqual([]);
    expect(interrupted.receipts).toHaveLength(1);
    expect(interrupted.receipts[0]).toMatchObject({
      disposition: 'written',
      locator: { kind: 'private' },
    });
    expect(interrupted.objects).toHaveLength(1);
    expect(interrupted.objects[0]).toMatchObject({ state: 'verified' });
    expect(interrupted.opfs).toMatchObject({ available: true });
    if (interrupted.opfs.available) expect(interrupted.opfs.canonicalBlobs ?? []).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath('production-restore-metadata-interrupted.png'),
      fullPage: false,
    });

    // Reopen: shared recovery UI is discoverable from the app shell and
    // resumes publication without asking for the backup file again.
    await page.reload();
    await skipOnboardingIfPresent(page);
    const recoveryBanner = page.getByTestId('restore-recovery-open-btn');
    await expect(recoveryBanner).toBeVisible({ timeout: 20_000 });
    await expect(
      page.locator('aside').getByRole('button', { name: /Local Existing Project/ }),
    ).toBeVisible();
    await recoveryBanner.click();
    const dialog = page.getByRole('dialog', { name: 'Import Music' });
    await expect(dialog).toBeVisible();
    const panel = page.getByTestId('production-restore-panel');
    await expect(panel).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('restore-source-input')).toHaveCount(0);
    const resume = page.getByTestId('restore-resume-btn');
    await expect(resume).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('production-restore-recovery-paused.png'),
      fullPage: false,
    });
    await resume.click();

    const published = await waitForPublished(page, {
      bank: 'B',
      revisionAtLeast: baselineRevision + 1,
    });
    expect(published.control).toEqual({ bank: 'B', revision: baselineRevision + 1 });
    expect(published.journal?.phase).toBe('published');
    expect(published.stage).toBeNull();
    expect(published.commits).toHaveLength(1);
    expect(published.commits[0]).toMatchObject({ bank: 'B', missing: 0 });
    expect(published.counts).toMatchObject({
      projects: 301,
      pdfFiles: 1,
      songs: 1,
      charts: 1,
      setlists: 1,
      blobCatalog: 1,
      blobs: 0,
    });
    expect(published.bankCounts.B.projects).toBe(301);
    const activeProjectIds = published.activeRows.projects.map((project) => String(project.id));
    expect(new Set(activeProjectIds).size).toBe(301);
    expect(activeProjectIds).toContain(localProjectId);
    expect(activeProjectIds).toContain('restored-project-000');
    expect(published.activeRows.projects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Local Existing Project' }),
        expect.objectContaining({ id: 'restored-project-000' }),
      ]),
    );
    expect(published.opfs).toMatchObject({ available: true });
    if (published.opfs.available) {
      expect(published.opfs.canonicalBlobs ?? []).toEqual([]);
      expect(published.opfs.privateObjects).toHaveLength(1);
    }

    await expect(page.getByTestId('bundle-import-summary')).toBeVisible({ timeout: 15_000 });
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(
      page.getByTestId('song-row').filter({ hasText: 'Synthetic Overture' }),
    ).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.locator('aside').getByRole('button', { name: /Local Existing Project/ }),
    ).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('production-restore-metadata-recovered.png'),
      fullPage: false,
    });
    expect(pageErrors).toEqual([]);
  });

  test('metadata-only .json import remains on the unchanged legacy path without a restore journal', async ({
    page,
  }) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));
    const now = Date.now();
    const backup = {
      schemaVersion: 1,
      exportedAt: now,
      scope: 'full',
      projects: [
        {
          id: 'json-project',
          name: 'JSON Metadata Project',
          color: '#112233',
          updatedAt: now,
        },
      ],
      books: [],
      pdfFiles: [],
      songs: [],
      charts: [],
      setlists: [],
      audioTracks: [],
      annotations: [],
    };

    await page.goto('./');
    await skipOnboardingIfPresent(page);
    await page.getByTestId('nav-transfer-btn').click();
    await expect(page.getByRole('heading', { name: 'Transfer & Backup' })).toBeVisible();
    await page.getByTestId('transfer-import-input').setInputFiles({
      name: 'metadata-backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(backup)),
    });
    await expect(page.getByTestId('bundle-import-preview')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('confirm-import-bundle-btn').click();
    await expect(page.getByTestId('import-summary')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('import-summary')).toContainText(/JSON|Full Library|imported/);
    await expect
      .poll(
        async () => {
          const snapshot = await readStorage(page);
          return snapshot.activeRows.projects.some((project) => project.id === 'json-project');
        },
        { timeout: 15_000 },
      )
      .toBe(true);
    const snapshot = await readStorage(page);
    expect(snapshot.journal).toBeNull();
    expect(snapshot.receipts).toEqual([]);
    expect(snapshot.objects).toEqual([]);
    expect(snapshot.commits).toEqual([]);
    expect(snapshot.stage).toBeNull();
    expect(snapshot.chunkCount).toBe(0);
    expect(snapshot.activeRows.projects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'json-project', name: 'JSON Metadata Project' }),
      ]),
    );
    expect(pageErrors).toEqual([]);
  });

  test('desktop launchQueue delivers a shared .gigbundle into Library preview and restores it', async ({
    page,
  }, testInfo) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));
    const pdfs = syntheticPdfs();
    const backup = buildPublishedBackup(pdfs, 5, 1);
    const base64 = backup.buffer.toString('base64');

    await page.addInitScript(() => {
      const state: {
        consumer?: (params: { files?: Array<{ getFile: () => Promise<File> }> }) => void;
      } = {};
      (
        window as unknown as {
          __testLaunchQueue?: typeof state;
        }
      ).__testLaunchQueue = state;
      Object.defineProperty(window, 'launchQueue', {
        configurable: true,
        value: {
          setConsumer: (
            callback: (params: { files?: Array<{ getFile: () => Promise<File> }> }) => void,
          ) => {
            state.consumer = callback;
          },
        },
      });
    });
    await page.goto('./');
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              typeof (
                window as unknown as {
                  __testLaunchQueue?: { consumer?: unknown };
                }
              ).__testLaunchQueue?.consumer,
          ),
        { timeout: 30_000 },
      )
      .toBe('function');
    await skipOnboardingIfPresent(page);

    const baseline = await readStorage(page);
    const baselineRevision = Number(baseline.control?.revision ?? 0);
    await page.evaluate(
      async ({ encoded, filename }) => {
        const binary = atob(encoded);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
          bytes[index] = binary.charCodeAt(index);
        }
        const file = new File([bytes], filename, { type: 'application/zip' });
        const state = (
          window as unknown as {
            __testLaunchQueue?: {
              consumer?: (params: { files: Array<{ getFile: () => Promise<File> }> }) => void;
            };
          }
        ).__testLaunchQueue;
        state?.consumer?.({ files: [{ getFile: async () => file }] });
      },
      { encoded: base64, filename: 'shared-launch.gigbundle' },
    );

    const dialog = page.getByRole('dialog', { name: 'Import Music' });
    await expect(dialog).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('bundle-import-preview')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('bundle-import-preview')).toContainText(
      'shared-launch.gigbundle',
    );
    const beforeConfirm = await readStorage(page);
    expect(beforeConfirm.journal).toBeNull();

    await page.getByTestId('bundle-preview-confirm-btn').click();
    const published = await waitForPublished(page, {
      bank: 'B',
      revisionAtLeast: baselineRevision + 1,
    });
    expect(published.control).toEqual({ bank: 'B', revision: baselineRevision + 1 });
    expect(published.counts.pdfFiles).toBe(2);
    await expect(page.getByTestId('bundle-import-summary')).toBeVisible({ timeout: 15_000 });
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(
      page.getByTestId('song-row').filter({ hasText: 'Synthetic Overture' }),
    ).toBeVisible({
      timeout: 15_000,
    });
    await page.screenshot({
      path: testInfo.outputPath('production-restore-launch-queue.png'),
      fullPage: false,
    });
    expect(pageErrors).toEqual([]);
  });

  test('service-worker share inbox delivers a shared .gigbundle into Library preview and restores it', async ({
    page,
  }, testInfo) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));
    const pdfs = syntheticPdfs();
    const backup = buildPublishedBackup(pdfs, 6, 1);
    const base64 = backup.buffer.toString('base64');

    await page.goto('./');
    await page.waitForFunction(
      async () => {
        if (!('serviceWorker' in navigator)) return false;
        await navigator.serviceWorker.ready;
        return Boolean(navigator.serviceWorker.controller);
      },
      null,
      { timeout: 30_000 },
    );
    await skipOnboardingIfPresent(page);
    const baseline = await readStorage(page);
    const baselineRevision = Number(baseline.control?.revision ?? 0);

    const shareResult = await page.evaluate(
      async ({ encoded, filename }) => {
        const binary = atob(encoded);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
          bytes[index] = binary.charCodeAt(index);
        }
        const file = new File([bytes], filename, { type: 'application/zip' });
        const body = new FormData();
        body.append('title', 'Shared backup');
        body.append('files', file);
        const response = await fetch(new URL('share-target', document.baseURI), {
          method: 'POST',
          body,
          redirect: 'manual',
        });
        const cache = await caches.open('hipfolio-share-inbox');
        const manifest = await cache.match('/__share_inbox__/manifest');
        const manifestText = manifest ? await manifest.text() : null;
        return {
          type: response.type,
          hasManifest: Boolean(manifestText),
          manifestText,
        };
      },
      { encoded: base64, filename: 'shared-inbox.gigbundle' },
    );
    expect(shareResult.hasManifest).toBe(true);
    expect(shareResult.manifestText).toContain('shared-inbox.gigbundle');

    await page.goto('./?shared=1');
    const dialog = page.getByRole('dialog', { name: 'Import Music' });
    await expect(dialog).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('bundle-import-preview')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('bundle-import-preview')).toContainText('shared-inbox.gigbundle');
    const beforeConfirm = await readStorage(page);
    expect(beforeConfirm.journal).toBeNull();

    await page.getByTestId('bundle-preview-confirm-btn').click();
    const published = await waitForPublished(page, {
      bank: 'B',
      revisionAtLeast: baselineRevision + 1,
    });
    expect(published.control).toEqual({ bank: 'B', revision: baselineRevision + 1 });
    expect(published.counts.pdfFiles).toBe(2);
    await expect(page.getByTestId('bundle-import-summary')).toBeVisible({ timeout: 15_000 });
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(
      page.getByTestId('song-row').filter({ hasText: 'Synthetic Overture' }),
    ).toBeVisible({
      timeout: 15_000,
    });
    await page.screenshot({
      path: testInfo.outputPath('production-restore-share-inbox.png'),
      fullPage: false,
    });
    expect(pageErrors).toEqual([]);
  });
  test('ZIP backups named .json route by signature through Onboarding and Library, then reload offline without a pending banner', async ({
    page,
    context,
  }, testInfo) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));
    const pdfs = syntheticPdfs();
    const onboardingBackup = buildPublishedBackup(pdfs, 7, 1);
    const libraryBackup = buildPublishedBackup(pdfs, 8, 1);

    await page.goto('./');
    const onboarding = page.getByTestId('onboarding-guide');
    await expect(onboarding).toBeVisible({ timeout: 30_000 });
    const baseline = await readStorage(page);
    const baselineRevision = Number(baseline.control?.revision ?? 0);
    expect(baseline.activeBank).toBe('A');

    await page.getByTestId('onboarding-restore-input').setInputFiles({
      name: 'renamed-onboarding.json',
      mimeType: 'application/json',
      buffer: onboardingBackup.buffer,
    });
    const first = await waitForPublished(page, {
      bank: 'B',
      revisionAtLeast: baselineRevision + 1,
    });
    expect(first.receipts.map((receipt) => receipt.disposition)).toEqual(['written', 'written']);
    const completion = page.getByTestId('onboarding-restore-done');
    await expect(completion).toContainText('Backup restored.');
    await expect(completion).toContainText('2 PDFs written, 0 PDFs reused.');

    await page.getByTestId('import-open-btn').click();
    const dialog = page.getByRole('dialog', { name: 'Import Music' });
    await expect(dialog).toBeVisible();
    await page.getByTestId('import-file-input').setInputFiles({
      name: 'renamed-library.json',
      mimeType: 'application/json',
      buffer: libraryBackup.buffer,
    });
    await expect(page.getByTestId('bundle-import-preview')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('bundle-kind-badge')).toHaveText('Full Library Backup');
    await page.getByTestId('bundle-preview-confirm-btn').click();
    const second = await waitForPublished(page, {
      bank: 'A',
      revisionAtLeast: baselineRevision + 2,
    });
    expect(second.receipts.map((receipt) => receipt.disposition)).toEqual(['reused', 'reused']);
    const summary = page.getByTestId('bundle-import-summary');
    await expect(summary).toBeVisible({ timeout: 15_000 });
    await expect(summary).toContainText('Full Library restored.');
    await expect(summary).toContainText('0 PDFs written, 2 PDFs reused.');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toBeHidden();

    await page.waitForFunction(
      async () => {
        if (!('serviceWorker' in navigator)) return false;
        await navigator.serviceWorker.ready;
        return Boolean(navigator.serviceWorker.controller);
      },
      null,
      { timeout: 30_000 },
    );
    await context.setOffline(true);
    await page.reload();
    const songRow = page.getByTestId('song-row').filter({ hasText: 'Synthetic Overture' });
    await expect(songRow).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(400);
    await expect(page.getByTestId('restore-recovery-open-btn')).toHaveCount(0);
    await expect(page.locator('[aria-label="Saved backup restore"]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Open Settings' })).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath('production-restore-renamed-json-offline-reload.png'),
      fullPage: false,
    });
    await context.setOffline(false);
    expect(pageErrors).toEqual([]);
  });

  test('actual JSON named .gigbundle follows the legacy import path in Onboarding, Library, and Transfer without a restore journal', async ({
    page,
  }) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));

    await page.goto('./');
    const onboarding = page.getByTestId('onboarding-guide');
    await expect(onboarding).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('onboarding-restore-input').setInputFiles({
      name: 'actual-json-onboarding.gigbundle',
      mimeType: 'application/octet-stream',
      buffer: buildMetadataJson('json-onboarding-project', 'Onboarding Metadata Project', 1),
    });
    const onboardingDone = page.getByTestId('onboarding-restore-done');
    await expect(onboardingDone).toBeVisible({ timeout: 15_000 });
    await expect(onboardingDone).toContainText(/Restored \d+ records?/);
    await expect
      .poll(async () => {
        const snapshot = await readStorage(page);
        return snapshot.activeRows.projects.some(
          (project) => project.id === 'json-onboarding-project',
        );
      })
      .toBe(true);

    await skipOnboardingIfPresent(page);
    await page.getByTestId('import-open-btn').click();
    const dialog = page.getByRole('dialog', { name: 'Import Music' });
    await expect(dialog).toBeVisible();
    await page.getByTestId('import-file-input').setInputFiles({
      name: 'actual-json-library.gigbundle',
      mimeType: 'application/octet-stream',
      buffer: buildMetadataJson('json-library-project', 'Library Metadata Project', 2),
    });
    await expect(page.getByTestId('bundle-import-preview')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('bundle-preview-confirm-btn').click();
    await expect(page.getByTestId('bundle-import-summary')).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(async () => {
        const snapshot = await readStorage(page);
        return snapshot.activeRows.projects.some(
          (project) => project.id === 'json-library-project',
        );
      })
      .toBe(true);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toBeHidden();

    await page.getByTestId('nav-transfer-btn').click();
    await expect(page.getByRole('heading', { name: 'Transfer & Backup' })).toBeVisible();
    await page.getByTestId('transfer-import-input').setInputFiles({
      name: 'actual-json-transfer.gigbundle',
      mimeType: 'application/octet-stream',
      buffer: buildMetadataJson('json-transfer-project', 'Transfer Metadata Project', 3),
    });
    await expect(page.getByTestId('bundle-import-preview')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('confirm-import-bundle-btn').click();
    await expect(page.getByTestId('import-summary')).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(async () => {
        const snapshot = await readStorage(page);
        return snapshot.activeRows.projects.some(
          (project) => project.id === 'json-transfer-project',
        );
      })
      .toBe(true);

    const snapshot = await readStorage(page);
    expect(snapshot.journal).toBeNull();
    expect(snapshot.receipts).toEqual([]);
    expect(snapshot.objects).toEqual([]);
    expect(snapshot.commits).toEqual([]);
    expect(snapshot.stage).toBeNull();
    expect(snapshot.chunkCount).toBe(0);
    expect(snapshot.activeRows.projects.map((project) => project.id)).toEqual(
      expect.arrayContaining([
        'json-onboarding-project',
        'json-library-project',
        'json-transfer-project',
      ]),
    );
    expect(pageErrors).toEqual([]);
  });
});
