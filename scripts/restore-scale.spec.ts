import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, type Locator, type Page, test } from '@playwright/test';

const EXPECTED = {
  archiveBytes: 1_411_630_515,
  pdfCount: 474,
  projects: 4,
  books: 18,
  pdfFiles: 474,
  songs: 4_096,
  charts: 7_287,
  setlists: 3,
  metadataRecords: 11_882,
} as const;

const LIBRARY_TABLES = [
  'projects',
  'books',
  'pdfFiles',
  'songs',
  'charts',
  'setlists',
  'audioTracks',
  'annotations',
  'settings',
  'blobCatalog',
] as const;

const USER_METADATA_TABLES = [
  'projects',
  'books',
  'pdfFiles',
  'songs',
  'charts',
  'setlists',
  'audioTracks',
  'annotations',
] as const;

const INTERRUPT_AFTER_RECEIPTS = 12;

interface ReceiptEntry {
  hash: string;
  disposition: string;
  expectedSize: number | null;
  provenSize: number | null;
  locatorKind: string | null;
  objectId: string | null;
}

interface AggregateSnapshot {
  activeBank: 'A' | 'B';
  control: { bank: string; revision: number } | null;
  countsA: Record<string, number>;
  countsB: Record<string, number>;
  activeCounts: Record<string, number>;
  blobCatalogKinds: Record<string, number>;
  journalState: { phase: string; ownerId: string } | null;
  stage: { bank: string; next: number; total: number; version: number } | null;
  commits: number;
  commitMissing: number;
  receipts: {
    count: number;
    written: number;
    reused: number;
    missing: number;
    present: number;
    expectedBytes: number;
    provenBytes: number;
    locatorKinds: Record<string, number>;
  };
  receiptEntries: ReceiptEntry[];
  objects: {
    count: number;
    totalBytes: number;
    ownedCount: number;
    byBackend: Record<string, number>;
    byState: Record<string, number>;
  };
  objectIdsDigest: string;
  opfs: {
    available: boolean;
    rootNames: string[];
    privateCount: number;
    privateBytes: number;
    canonicalBlobsDir: boolean;
    canonicalBlobCount: number;
  };
  storageEstimate: { usage: number | null; quota: number | null };
  diagnostics: {
    available: boolean;
    enabled: boolean;
    persisted: boolean;
    storagePresent: boolean;
  };
}

interface Evidence {
  schema: string;
  synthetic: boolean;
  result: 'running' | 'passed' | 'failed';
  error?: string;
  archive: {
    bytes: number;
    pdfs: number;
    metadataCounts: Record<string, number>;
    metadataRecords: number;
  };
  browser: { name: string; version: string | null; mode: string };
  bounds: Record<string, unknown>;
  timingsMs: Record<string, number>;
  checkpoints: Record<string, unknown>;
  diagnostics: Record<string, unknown>;
  outcome?: string;
  opfsError?: { name?: string; message?: string } | null;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function userMetadataTotal(counts: Record<string, number>) {
  return USER_METADATA_TABLES.reduce((sum, name) => sum + (counts[name] ?? 0), 0);
}

function evidenceSnapshot(snapshot: AggregateSnapshot) {
  return {
    activeBank: snapshot.activeBank,
    control: snapshot.control,
    activeCounts: snapshot.activeCounts,
    blobCatalogKinds: snapshot.blobCatalogKinds,
    journalState: snapshot.journalState ? { phase: snapshot.journalState.phase } : null,
    stage: snapshot.stage,
    commits: snapshot.commits,
    commitMissing: snapshot.commitMissing,
    receipts: snapshot.receipts,
    objects: snapshot.objects,
    objectIdsDigest: snapshot.objectIdsDigest,
    opfs: snapshot.opfs,
    storageEstimate: snapshot.storageEstimate,
    diagnostics: snapshot.diagnostics,
  };
}

async function readAggregate(page: Page): Promise<AggregateSnapshot> {
  return await page.evaluate(
    async ({ libraryTables, userTables }) => {
      const describe = (error: unknown) =>
        error instanceof DOMException
          ? `${error.name}: ${error.message}`
          : error instanceof Error
            ? error.message
            : String(error);
      const openDb = () =>
        new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open('HipFolioDb');
          request.onerror = () => reject(new Error(`open: ${describe(request.error)}`));
          request.onsuccess = () => resolve(request.result);
        });
      const db = await openDb();
      const count = (store: string) =>
        new Promise<number>((resolve, reject) => {
          if (!db.objectStoreNames.contains(store)) {
            resolve(0);
            return;
          }
          const tx = db.transaction(store, 'readonly');
          const request = tx.objectStore(store).count();
          request.onerror = () => reject(new Error(`${store}: ${describe(request.error)}`));
          request.onsuccess = () => resolve(request.result);
        });
      const readAll = <T>(store: string) =>
        new Promise<T[]>((resolve, reject) => {
          if (!db.objectStoreNames.contains(store)) {
            resolve([]);
            return;
          }
          const tx = db.transaction(store, 'readonly');
          const request = tx.objectStore(store).getAll();
          request.onerror = () => reject(new Error(`${store}: ${describe(request.error)}`));
          request.onsuccess = () => resolve(request.result as T[]);
        });
      const readOne = <T>(store: string, key: IDBValidKey) =>
        new Promise<T | undefined>((resolve, reject) => {
          if (!db.objectStoreNames.contains(store)) {
            resolve(undefined);
            return;
          }
          const tx = db.transaction(store, 'readonly');
          const request = tx.objectStore(store).get(key);
          request.onerror = () => reject(new Error(`${store}: ${describe(request.error)}`));
          request.onsuccess = () => resolve(request.result as T | undefined);
        });
      const controlRow = await readOne<Record<string, unknown>>('libraryControl', 'library');
      const activeBank: 'A' | 'B' = controlRow?.bank === 'B' ? 'B' : 'A';
      const storeName = (name: string, bank: 'A' | 'B') => (bank === 'A' ? name : `${name}B`);
      const countsA: Record<string, number> = {};
      const countsB: Record<string, number> = {};
      const activeCounts: Record<string, number> = {};
      for (const name of libraryTables) {
        countsA[name] = await count(storeName(name, 'A'));
        countsB[name] = await count(storeName(name, 'B'));
        activeCounts[name] = activeBank === 'A' ? countsA[name] : countsB[name];
      }
      const activeCatalog = await readAll<{ kind?: string }>(storeName('blobCatalog', activeBank));
      const blobCatalogKinds: Record<string, number> = {};
      for (const row of activeCatalog) {
        const kind = String(row.kind ?? 'unknown');
        blobCatalogKinds[kind] = (blobCatalogKinds[kind] ?? 0) + 1;
      }
      const journalState = await readOne<{ phase?: string; ownerId?: string }>(
        'restoreJournal',
        'state',
      );
      const stageRow = await readOne<Record<string, unknown>>('restoreStage', 'stage');
      const receiptRows = await readAll<Record<string, unknown>>('restoreReceipts');
      const receiptEntries: ReceiptEntry[] = receiptRows
        .map((row) => {
          const locator = row.locator as Record<string, unknown> | undefined;
          return {
            hash: String(row.hash),
            disposition: String(row.disposition),
            expectedSize: typeof row.expectedSize === 'number' ? row.expectedSize : null,
            provenSize: typeof row.provenSize === 'number' ? row.provenSize : null,
            locatorKind: locator ? String(locator.kind) : null,
            objectId: locator && typeof locator.objectId === 'string' ? locator.objectId : null,
          };
        })
        .sort((a, b) => a.hash.localeCompare(b.hash));
      const receipts = {
        count: receiptEntries.length,
        written: receiptEntries.filter((row) => row.disposition === 'written').length,
        reused: receiptEntries.filter((row) => row.disposition === 'reused').length,
        missing: receiptEntries.filter((row) => row.disposition === 'missing').length,
        present: receiptEntries.filter((row) => row.disposition === 'present').length,
        expectedBytes: receiptEntries.reduce((sum, row) => sum + (row.expectedSize ?? 0), 0),
        provenBytes: receiptEntries.reduce((sum, row) => sum + (row.provenSize ?? 0), 0),
        locatorKinds: receiptEntries.reduce<Record<string, number>>((acc, row) => {
          const kind = row.locatorKind ?? 'none';
          acc[kind] = (acc[kind] ?? 0) + 1;
          return acc;
        }, {}),
      };
      const objectRows = await readAll<Record<string, unknown>>('restoreObjects');
      const objects = {
        count: objectRows.length,
        totalBytes: objectRows.reduce(
          (sum, row) => sum + (typeof row.size === 'number' ? row.size : 0),
          0,
        ),
        ownedCount: objectRows.filter((row) => typeof row.ownerId === 'string').length,
        byBackend: objectRows.reduce<Record<string, number>>((acc, row) => {
          const key = String(row.backend ?? 'unknown');
          acc[key] = (acc[key] ?? 0) + 1;
          return acc;
        }, {}),
        byState: objectRows.reduce<Record<string, number>>((acc, row) => {
          const key = String(row.state ?? 'unknown');
          acc[key] = (acc[key] ?? 0) + 1;
          return acc;
        }, {}),
      };
      const sortedIds = objectRows.map((row) => String(row.id)).sort();
      const digestBuffer = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(sortedIds.join('\n')),
      );
      const objectIdsDigest = [...new Uint8Array(digestBuffer)]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
      const commits = await readAll<Record<string, unknown>>('restoreCommits');
      const opfs = {
        available: false,
        rootNames: [] as string[],
        privateCount: 0,
        privateBytes: 0,
        canonicalBlobsDir: false,
        canonicalBlobCount: 0,
      };
      if (typeof navigator.storage?.getDirectory === 'function') {
        const root = await navigator.storage.getDirectory();
        const names: string[] = [];
        for await (const [name] of root.entries()) names.push(name);
        opfs.available = true;
        opfs.rootNames = names.sort();
        const readDirectory = async (name: string) => {
          try {
            const dir = await root.getDirectoryHandle(name);
            let files = 0;
            let bytes = 0;
            for await (const [, handle] of dir.entries()) {
              if (handle.kind !== 'file') continue;
              const file = await (handle as FileSystemFileHandle).getFile();
              files++;
              bytes += file.size;
            }
            return { exists: true, files, bytes };
          } catch (error) {
            if (error instanceof DOMException && error.name === 'NotFoundError') {
              return { exists: false, files: 0, bytes: 0 };
            }
            throw error;
          }
        };
        const privateDir = await readDirectory('restore-objects');
        const canonicalDir = await readDirectory('blobs');
        opfs.privateCount = privateDir.files;
        opfs.privateBytes = privateDir.bytes;
        opfs.canonicalBlobsDir = canonicalDir.exists;
        opfs.canonicalBlobCount = canonicalDir.files;
      }
      let storageEstimate = { usage: null as number | null, quota: null as number | null };
      try {
        const estimate = await navigator.storage?.estimate?.();
        storageEstimate = {
          usage: typeof estimate?.usage === 'number' ? estimate.usage : null,
          quota: typeof estimate?.quota === 'number' ? estimate.quota : null,
        };
      } catch {
        /* aggregate observation only */
      }
      let diagnostics = {
        available: true,
        enabled: true,
        persisted: true,
        storagePresent: localStorage.getItem('hipfolio.diagnostics') !== null,
      };
      try {
        const availability = await import('/src/diagnostics/availability.ts');
        const recorder = await import('/src/diagnostics/recorder.ts');
        diagnostics = {
          available: availability.isDiagnosticsRecordingAvailable(),
          enabled: recorder.diagnosticStatus.value.enabled,
          persisted: recorder.diagnosticStatus.value.persisted,
          storagePresent: localStorage.getItem('hipfolio.diagnostics') !== null,
        };
      } catch {
        diagnostics.storagePresent = localStorage.getItem('hipfolio.diagnostics') !== null;
      }
      db.close();
      void userTables;
      return {
        activeBank,
        control: controlRow
          ? {
              bank: String(controlRow.bank),
              revision: Number(controlRow.revision),
            }
          : null,
        countsA,
        countsB,
        activeCounts,
        blobCatalogKinds,
        journalState:
          journalState && typeof journalState.phase === 'string'
            ? {
                phase: journalState.phase,
                ownerId: String(journalState.ownerId ?? ''),
              }
            : null,
        stage: stageRow
          ? {
              bank: String(stageRow.bank),
              next: Number(stageRow.next),
              total: Number(stageRow.total),
              version: Number(stageRow.version),
            }
          : null,
        commits: commits.length,
        commitMissing: commits.reduce(
          (sum, row) => sum + (typeof row.missing === 'number' ? row.missing : 0),
          0,
        ),
        receipts,
        receiptEntries,
        objects,
        objectIdsDigest,
        opfs,
        storageEstimate,
        diagnostics,
      };
    },
    { libraryTables: [...LIBRARY_TABLES], userTables: [...USER_METADATA_TABLES] },
  );
}

async function installOpfsErrorProbe(page: Page) {
  await page.evaluate(() => {
    const scope = window as unknown as {
      __restoreScaleOpfsError?: { name?: string; message?: string } | null;
    };
    scope.__restoreScaleOpfsError = null;
    const proto = globalThis.FileSystemWritableFileStream?.prototype as
      | (typeof FileSystemWritableFileStream.prototype & { __restoreScaleWrapped?: boolean })
      | undefined;
    if (!proto || proto.__restoreScaleWrapped) return;
    const capture = (error: unknown) => {
      const value = error as { name?: string; message?: string } | undefined;
      scope.__restoreScaleOpfsError = {
        name: value?.name ?? 'Error',
        message: value?.message ?? String(error),
      };
    };
    for (const method of ['write', 'close'] as const) {
      const original = proto[method];
      if (typeof original !== 'function') continue;
      proto[method] = function (this: unknown, ...args: unknown[]) {
        try {
          const result = (original as (...input: unknown[]) => unknown).apply(this, args) as
            | Promise<unknown>
            | undefined;
          if (result && typeof result.then === 'function') {
            result.then(undefined, capture);
          }
          return result;
        } catch (error) {
          capture(error);
          throw error;
        }
      } as (typeof proto)[typeof method];
    }
    proto.__restoreScaleWrapped = true;
  });
}

async function readReceiptCount(page: Page): Promise<number> {
  return await page.evaluate(async () => {
    return await new Promise<number>((resolve, reject) => {
      const request = indexedDB.open('HipFolioDb');
      request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('restoreReceipts')) {
          db.close();
          resolve(0);
          return;
        }
        const tx = db.transaction('restoreReceipts', 'readonly');
        const countRequest = tx.objectStore('restoreReceipts').count();
        countRequest.onerror = () =>
          reject(countRequest.error ?? new Error('Receipt count failed'));
        countRequest.onsuccess = () => {
          const value = countRequest.result;
          tx.oncomplete = () => {
            db.close();
            resolve(value);
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error ?? new Error('Receipt transaction failed'));
          };
        };
      };
    });
  });
}

function launchChromium(profile: string, baseURL: string) {
  return chromium.launchPersistentContext(profile, {
    headless: true,
    baseURL,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
  });
}

async function openLab(page: Page) {
  await page.goto('/?restoreLab=1');
  const panel = page.getByRole('region', { name: 'Experimental Restore (DEV)' });
  await expect(panel).toBeVisible({ timeout: 60_000 });
  const status = panel.getByRole('status');
  await expect(status).not.toContainText('Checking restore status…', { timeout: 60_000 });
  return { panel, status };
}

async function selectBackup(panel: Locator, archivePath: string, confirmText: string) {
  await panel.getByLabel('Experimental .gigbundle backup file').setInputFiles(archivePath);
  await expect(panel.getByText(confirmText)).toBeVisible({ timeout: 120_000 });
}

async function waitForReceipts(page: Page, target: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let count = 0;
  while (Date.now() < deadline) {
    count = await readReceiptCount(page);
    if (count >= target) return count;
    await sleep(75);
  }
  throw new Error(`Timed out waiting for ${target} receipts (last observed ${count})`);
}

async function waitForObjectsReady(panel: Locator, status: Locator, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = (await status.textContent().catch(() => '')) ?? '';
    if (text.includes('PDF binaries are ready')) return;
    if (text.includes('Restore paused.') || text.includes('Reopen the app')) {
      throw new Error(`Restore stopped before objects-ready: ${text}`);
    }
    const alert = panel.getByRole('alert');
    if ((await alert.count()) > 0) {
      const alertText = await alert
        .first()
        .textContent()
        .catch(() => '');
      if (alertText) throw new Error(`Restore alert before objects-ready: ${alertText}`);
    }
    await sleep(500);
  }
  throw new Error('Timed out waiting for PDF binaries to be ready');
}

test('synthetic ~1.41 GB / 474 PDF / ~12k metadata restore scale, reuse and interruption', async ({
  page,
}, testInfo) => {
  const archivePath = process.env.RESTORE_SCALE_ARCHIVE;
  if (!archivePath) {
    throw new Error(
      'Set RESTORE_SCALE_ARCHIVE to a fixture generated by ' +
        'scripts/generate-restore-scale-fixture.mjs',
    );
  }
  const archiveBytes = statSync(archivePath).size;
  expect(archiveBytes).toBe(Number(process.env.RESTORE_SCALE_BYTES ?? EXPECTED.archiveBytes));
  const baseURL =
    typeof testInfo.project.use.baseURL === 'string'
      ? testInfo.project.use.baseURL
      : 'http://localhost:4195';
  const profile = mkdtempSync(join(tmpdir(), 'hipfolio-restore-scale-'));
  const evidence: Evidence = {
    schema: 'hipfolio-restore-scale-evidence-v1',
    synthetic: true,
    result: 'running',
    archive: {
      bytes: archiveBytes,
      pdfs: EXPECTED.pdfCount,
      metadataCounts: {
        projects: EXPECTED.projects,
        books: EXPECTED.books,
        pdfFiles: EXPECTED.pdfFiles,
        songs: EXPECTED.songs,
        charts: EXPECTED.charts,
        setlists: EXPECTED.setlists,
      },
      metadataRecords: EXPECTED.metadataRecords,
    },
    browser: { name: 'chromium', version: null, mode: 'headless-persistent-profile' },
    bounds: {
      restoreArchiveChunkBytes: 512 * 1024,
      restoreObjectChunkBytes: 512 * 1024,
      metadataBatchMaxRows: 250,
      metadataBatchTargetBytes: 512 * 1024,
      manifestLimitBytes: 32 * 1024 * 1024,
      archiveEntryLimit: 20_000,
      watchdogMs: 15_000,
      recoveryBackoffsMs: [500, 1_500, 4_000],
      maxRecoveryEpisodesPerUnit: 2,
      maxRecoveryEpisodesPerExecution: 8,
      recoveryDeadlineMs: 20_000,
      maxRecoveryForegroundMs: 60_000,
      maxPublicationPlans: 3,
      testTimeoutMs: 900_000,
    },
    timingsMs: {},
    checkpoints: {},
    diagnostics: {},
  };
  let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | null = null;
  const timeout = 600_000;

  try {
    const startedAt = Date.now();
    context = await launchChromium(profile, baseURL);
    page = context.pages()[0] ?? (await context.newPage());
    evidence.browser.version = context.browser()?.version() ?? null;
    let lab = await openLab(page);
    const initial = await readAggregate(page);
    expect(initial.diagnostics).toEqual({
      available: false,
      enabled: false,
      persisted: false,
      storagePresent: false,
    });
    expect(userMetadataTotal(initial.activeCounts)).toBe(0);
    expect(initial.opfs.available).toBe(true);
    expect(initial.opfs.privateCount).toBe(0);
    expect(initial.opfs.canonicalBlobCount).toBe(0);
    evidence.diagnostics = initial.diagnostics;
    evidence.checkpoints.initial = {
      activeBank: initial.activeBank,
      control: initial.control,
      userMetadataRecords: userMetadataTotal(initial.activeCounts),
      opfs: initial.opfs,
      storageEstimate: initial.storageEstimate,
    };

    // Prepare, then resolve source absence and select the archive for binary work.
    const prepareStarted = Date.now();
    await selectBackup(lab.panel, archivePath, 'Backup selected. Confirm to prepare the restore.');
    await lab.panel.getByRole('button', { name: 'Prepare Restore', exact: true }).click();
    await expect(lab.status).toContainText('Prepared. No library metadata has been published.', {
      timeout,
    });
    await expect(lab.status).toContainText(`0 of ${EXPECTED.pdfCount} PDFs verified`);
    evidence.timingsMs.prepare = Date.now() - prepareStarted;

    await lab.panel.getByRole('button', { name: 'Continue Without File', exact: true }).click();
    await expect(lab.status).toContainText('Select the same .gigbundle to continue.', {
      timeout,
    });
    await selectBackup(lab.panel, archivePath, 'Backup selected. Confirm to continue.');
    await lab.panel
      .getByRole('button', { name: 'Continue with Selected Backup', exact: true })
      .click();

    // Interrupt the binary phase abruptly by closing the persistent browser while
    // writes are in progress. The profile survives, the page/process does not.
    const binaryStart = Date.now();
    const observed = await waitForReceipts(page, INTERRUPT_AFTER_RECEIPTS, timeout);
    expect(observed).toBeLessThan(EXPECTED.pdfCount);
    await sleep(80);
    const persistedAtClose = await readReceiptCount(page);
    expect(persistedAtClose).toBeGreaterThanOrEqual(INTERRUPT_AFTER_RECEIPTS);
    expect(persistedAtClose).toBeLessThan(EXPECTED.pdfCount);
    await context.close();
    context = null;
    evidence.timingsMs.binaryUntilInterrupt = Date.now() - binaryStart;

    context = await launchChromium(profile, baseURL);
    page = context.pages()[0] ?? (await context.newPage());
    lab = await openLab(page);
    await expect(lab.status).toContainText('Restore paused.', { timeout });
    const afterInterrupt = await readAggregate(page);
    expect(afterInterrupt.journalState?.phase).toBe('paused');
    expect(afterInterrupt.receipts.written).toBeGreaterThanOrEqual(INTERRUPT_AFTER_RECEIPTS);
    expect(afterInterrupt.receipts.written).toBeLessThan(EXPECTED.pdfCount);
    expect(userMetadataTotal(afterInterrupt.activeCounts)).toBe(0);
    expect(afterInterrupt.opfs.canonicalBlobCount).toBe(0);
    expect(afterInterrupt.diagnostics).toEqual(initial.diagnostics);
    const preservedReceipts = new Map(
      afterInterrupt.receiptEntries
        .filter((row) => row.disposition === 'written')
        .map((row) => [row.hash, row.objectId]),
    );
    evidence.checkpoints.binaryInterrupted = {
      persistedReceiptsAtClose: persistedAtClose,
      persistedVerifiedReceipts: afterInterrupt.receipts.written,
      journalPhase: afterInterrupt.journalState?.phase,
      objects: afterInterrupt.objects,
      userMetadataRecords: userMetadataTotal(afterInterrupt.activeCounts),
      opfs: afterInterrupt.opfs,
    };

    // Reopen resumes from the durable receipts. Continue without file first marks
    // the remaining binaries as requiring the source, then the same archive resumes.
    await installOpfsErrorProbe(page);
    const resumeStarted = Date.now();
    await lab.panel.getByRole('button', { name: 'Continue Without File', exact: true }).click();
    await expect(lab.status).toContainText('Select the same .gigbundle to continue.', {
      timeout,
    });
    await selectBackup(lab.panel, archivePath, 'Backup selected. Confirm to continue.');
    await lab.panel
      .getByRole('button', { name: 'Continue with Selected Backup', exact: true })
      .click();
    const finishButton = lab.panel.getByRole('button', {
      name: 'Finish Restore',
      exact: true,
    });
    await waitForObjectsReady(lab.panel, lab.status, timeout);
    await expect(finishButton).toBeVisible({ timeout: 30_000 });
    await expect(lab.status).toContainText(
      'PDF binaries are ready. No library metadata has been published.',
    );
    await expect(lab.status).toContainText(
      `${EXPECTED.pdfCount} of ${EXPECTED.pdfCount} PDFs verified`,
    );
    evidence.timingsMs.binaryResume = Date.now() - resumeStarted;

    const objectsReady = await readAggregate(page);
    expect(objectsReady.journalState?.phase).toBe('objects-ready');
    expect(objectsReady.receipts).toMatchObject({
      count: EXPECTED.pdfCount,
      written: EXPECTED.pdfCount,
      reused: 0,
      missing: 0,
      present: 0,
    });
    expect(objectsReady.receipts.provenBytes).toBe(objectsReady.receipts.expectedBytes);
    expect(objectsReady.objects.count).toBe(EXPECTED.pdfCount);
    expect(objectsReady.objects.byState).toEqual({ verified: EXPECTED.pdfCount });
    expect(objectsReady.objects.byBackend.opfs ?? 0).toBe(EXPECTED.pdfCount);
    expect(objectsReady.objects.ownedCount).toBe(EXPECTED.pdfCount);
    for (const [hash, objectId] of preservedReceipts) {
      const receipt = objectsReady.receiptEntries.find((row) => row.hash === hash);
      expect(receipt?.disposition).toBe('written');
      expect(receipt?.objectId).toBe(objectId);
    }
    expect(objectsReady.opfs.privateCount).toBe(EXPECTED.pdfCount);
    expect(objectsReady.opfs.privateBytes).toBe(objectsReady.objects.totalBytes);
    expect(objectsReady.opfs.canonicalBlobCount).toBe(0);
    expect(userMetadataTotal(objectsReady.activeCounts)).toBe(0);
    expect(objectsReady.diagnostics).toEqual(initial.diagnostics);
    evidence.checkpoints.binariesReady = {
      verifiedSavedBeforeReopen: preservedReceipts.size,
      receipts: objectsReady.receipts,
      objects: objectsReady.objects,
      objectIdsDigest: objectsReady.objectIdsDigest,
      opfs: objectsReady.opfs,
      storageEstimate: objectsReady.storageEstimate,
      userMetadataRecords: userMetadataTotal(objectsReady.activeCounts),
    };

    // Inject a native IndexedDB write failure during metadata staging (second
    // songsB batch). Earlier batches stay committed; the active bank is untouched.
    await page.evaluate(() => {
      const originalPut = IDBObjectStore.prototype.put;
      const state = {
        armed: true,
        targetStore: 'songsB',
        calls: 0,
        failAt: 251,
      };
      (
        window as unknown as {
          __restoreScaleFault?: typeof state;
        }
      ).__restoreScaleFault = state;
      IDBObjectStore.prototype.put = function (
        this: IDBObjectStore,
        value: unknown,
        key?: IDBValidKey,
      ) {
        if (state.armed && this.name === state.targetStore) {
          state.calls += 1;
          if (state.calls >= state.failAt) {
            state.armed = false;
            throw new Error('Injected synthetic metadata interruption');
          }
        }
        return key === undefined
          ? originalPut.call(this, value)
          : originalPut.call(this, value, key);
      };
    });
    const finishFaultStarted = Date.now();
    await finishButton.click();
    await expect(lab.panel.getByRole('alert')).toContainText('The restore action did not finish.', {
      timeout,
    });
    expect(
      await page.evaluate(
        () =>
          (
            window as unknown as {
              __restoreScaleFault?: { armed: boolean; calls: number; failAt: number };
            }
          ).__restoreScaleFault,
      ),
    ).toMatchObject({ armed: false, calls: 251, failAt: 251 });
    evidence.timingsMs.metadataFault = Date.now() - finishFaultStarted;

    const metadataInterrupted = await readAggregate(page);
    expect(metadataInterrupted.journalState?.phase).toBe('objects-ready');
    expect(metadataInterrupted.activeBank).toBe('A');
    expect(metadataInterrupted.commits).toBe(0);
    expect(userMetadataTotal(metadataInterrupted.activeCounts)).toBe(0);
    expect(metadataInterrupted.blobCatalogKinds.private ?? 0).toBe(0);
    expect(metadataInterrupted.stage).not.toBeNull();
    expect(metadataInterrupted.stage?.bank).toBe('B');
    expect(metadataInterrupted.stage?.next).toBeGreaterThan(0);
    expect(metadataInterrupted.stage?.next).toBeLessThan(metadataInterrupted.stage?.total ?? 0);
    expect(metadataInterrupted.countsB.projects).toBe(EXPECTED.projects);
    expect(metadataInterrupted.countsB.books).toBe(EXPECTED.books);
    expect(metadataInterrupted.countsB.pdfFiles).toBe(EXPECTED.pdfFiles);
    expect(metadataInterrupted.countsB.songs).toBeGreaterThan(0);
    expect(metadataInterrupted.countsB.songs).toBeLessThan(EXPECTED.songs);
    expect(metadataInterrupted.countsB.charts).toBe(0);
    expect(metadataInterrupted.receipts.written).toBe(EXPECTED.pdfCount);
    expect(metadataInterrupted.opfs.privateCount).toBe(EXPECTED.pdfCount);
    evidence.checkpoints.metadataInterrupted = {
      activeBank: metadataInterrupted.activeBank,
      control: metadataInterrupted.control,
      commits: metadataInterrupted.commits,
      journalPhase: metadataInterrupted.journalState?.phase,
      stage: metadataInterrupted.stage,
      bankB: {
        projects: metadataInterrupted.countsB.projects,
        books: metadataInterrupted.countsB.books,
        pdfFiles: metadataInterrupted.countsB.pdfFiles,
        songs: metadataInterrupted.countsB.songs,
        charts: metadataInterrupted.countsB.charts,
      },
      activeUserMetadataRecords: userMetadataTotal(metadataInterrupted.activeCounts),
      receipts: metadataInterrupted.receipts,
      objects: metadataInterrupted.objects,
      opfs: metadataInterrupted.opfs,
    };

    // Reload drops the in-page fault seam; Finish Restore re-proves staged
    // binaries and resumes the durable metadata prefix without the source file.
    await page.reload();
    lab = await openLab(page);
    await expect(lab.status).toContainText(
      'PDF binaries are ready. No library metadata has been published.',
      { timeout },
    );
    await expect(lab.status).toContainText(
      `${EXPECTED.pdfCount} of ${EXPECTED.pdfCount} PDFs verified`,
    );
    await expect(lab.panel.getByLabel('Experimental .gigbundle backup file')).toHaveCount(0);
    const resumeFinishButton = lab.panel.getByRole('button', {
      name: 'Finish Restore',
      exact: true,
    });
    await expect(resumeFinishButton).toBeVisible();
    const publishStarted = Date.now();
    await resumeFinishButton.click();
    await expect(lab.status).toContainText(
      'Restore complete. Library metadata has been published.',
      { timeout },
    );
    evidence.timingsMs.metadataResumeAndPublish = Date.now() - publishStarted;

    const published = await readAggregate(page);
    expect(published.activeBank).toBe('B');
    expect(published.journalState?.phase).toBe('published');
    expect(published.stage).toBeNull();
    expect(published.commits).toBe(1);
    expect(published.commitMissing).toBe(0);
    expect(published.activeCounts).toMatchObject({
      projects: EXPECTED.projects,
      books: EXPECTED.books,
      pdfFiles: EXPECTED.pdfFiles,
      songs: EXPECTED.songs,
      charts: EXPECTED.charts,
      setlists: EXPECTED.setlists,
      audioTracks: 0,
      annotations: 0,
    });
    expect(userMetadataTotal(published.activeCounts)).toBe(EXPECTED.metadataRecords);
    expect(published.blobCatalogKinds.private).toBe(EXPECTED.pdfFiles);
    expect(published.receipts).toMatchObject({
      count: EXPECTED.pdfCount,
      written: EXPECTED.pdfCount,
      reused: 0,
      missing: 0,
    });
    expect(published.objects.count).toBe(EXPECTED.pdfCount);
    expect(published.objects.byState).toEqual({ verified: EXPECTED.pdfCount });
    expect(published.objects.byBackend.opfs ?? 0).toBe(EXPECTED.pdfCount);
    expect(published.opfs.privateCount).toBe(EXPECTED.pdfCount);
    expect(published.opfs.privateBytes).toBe(published.objects.totalBytes);
    expect(published.opfs.canonicalBlobCount).toBe(0);
    expect(published.diagnostics).toEqual(initial.diagnostics);

    const sampleHash = published.receiptEntries[0]?.hash;
    const sampleExpectedSize = published.receiptEntries[0]?.expectedSize;
    expect(sampleHash).toBeTruthy();
    const sampleReader = await page.evaluate(async (hash) => {
      const { blobStore } = await import('/src/storage/blobStore.ts');
      const blob = await blobStore.getBlob(hash);
      if (!blob) return null;
      const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
      const digestHex = [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
      return { size: blob.size, digestMatches: digestHex === hash };
    }, sampleHash);
    expect(sampleReader).toEqual({ size: sampleExpectedSize, digestMatches: true });
    const hydrated = await page.evaluate(async () => {
      const state = await import('/src/state/appState.ts');
      return {
        songs: state.songsSignal.value.length,
        charts: state.chartsSignal.value.length,
        pdfFiles: state.pdfFilesSignal.value.length,
      };
    });
    expect(hydrated).toEqual({
      songs: EXPECTED.songs,
      charts: EXPECTED.charts,
      pdfFiles: EXPECTED.pdfFiles,
    });
    evidence.checkpoints.published = {
      ...evidenceSnapshot(published),
      activeUserMetadataRecords: userMetadataTotal(published.activeCounts),
      sampleReader,
      hydrated,
    };

    // No-reset reuse: dismiss the terminal session (published objects stay pinned
    // by the active blob catalog) and prepare the same backup again. Continuing
    // without the source must reuse all 474 verified objects without writing.
    await lab.panel.getByRole('button', { name: 'Dismiss', exact: true }).click();
    await expect(lab.status).toContainText('No experimental restore is prepared.', {
      timeout,
    });
    const afterDismiss = await readAggregate(page);
    expect(afterDismiss.journalState).toBeNull();
    expect(afterDismiss.objects.count).toBe(EXPECTED.pdfCount);
    expect(afterDismiss.objectIdsDigest).toBe(published.objectIdsDigest);
    expect(afterDismiss.activeCounts).toEqual(published.activeCounts);

    const reuseStarted = Date.now();
    await selectBackup(lab.panel, archivePath, 'Backup selected. Confirm to prepare the restore.');
    await lab.panel.getByRole('button', { name: 'Prepare Restore', exact: true }).click();
    await expect(lab.status).toContainText('Prepared. No library metadata has been published.', {
      timeout,
    });
    await expect(lab.status).toContainText(`0 of ${EXPECTED.pdfCount} PDFs verified`);
    await lab.panel.getByRole('button', { name: 'Continue Without File', exact: true }).click();
    await waitForObjectsReady(lab.panel, lab.status, timeout);
    await expect(
      lab.panel.getByRole('button', { name: 'Finish Restore', exact: true }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(lab.status).toContainText(
      'PDF binaries are ready. No library metadata has been published.',
    );
    await expect(lab.status).toContainText(
      `${EXPECTED.pdfCount} of ${EXPECTED.pdfCount} PDFs verified`,
    );
    evidence.timingsMs.noResetReuse = Date.now() - reuseStarted;

    const reused = await readAggregate(page);
    expect(reused.journalState?.phase).toBe('objects-ready');
    expect(reused.journalState?.ownerId).not.toBe(published.journalState?.ownerId);
    expect(reused.receipts).toMatchObject({
      count: EXPECTED.pdfCount,
      written: 0,
      reused: EXPECTED.pdfCount,
      missing: 0,
    });
    expect(reused.objects.count).toBe(EXPECTED.pdfCount);
    expect(reused.objects.ownedCount).toBe(0);
    expect(reused.objects.byState).toEqual({ verified: EXPECTED.pdfCount });
    expect(reused.objectIdsDigest).toBe(published.objectIdsDigest);
    expect(reused.opfs.privateCount).toBe(EXPECTED.pdfCount);
    expect(reused.opfs.privateBytes).toBe(published.objects.totalBytes);
    expect(reused.objectIdsDigest).toBe(afterDismiss.objectIdsDigest);
    expect(reused.activeCounts).toEqual(published.activeCounts);
    expect(reused.diagnostics).toEqual(initial.diagnostics);
    evidence.checkpoints.noResetReuse = {
      journalPhase: reused.journalState?.phase,
      receipts: reused.receipts,
      objects: reused.objects,
      objectIdsDigest: reused.objectIdsDigest,
      opfs: reused.opfs,
      activeUserMetadataRecords: userMetadataTotal(reused.activeCounts),
      storageEstimate: reused.storageEstimate,
    };

    // Starting over abandons only the new private session; selected objects remain.
    page.once('dialog', (dialog) => {
      void dialog.accept();
    });
    await lab.panel.getByRole('button', { name: 'Start Over', exact: true }).click();
    await expect(lab.status).toContainText('No experimental restore is prepared.', {
      timeout,
    });
    const cleanedSession = await readAggregate(page);
    expect(cleanedSession.journalState).toBeNull();
    expect(cleanedSession.receipts.count).toBe(0);
    expect(cleanedSession.objects.count).toBe(EXPECTED.pdfCount);
    expect(cleanedSession.objectIdsDigest).toBe(published.objectIdsDigest);
    expect(cleanedSession.opfs.privateCount).toBe(EXPECTED.pdfCount);
    expect(cleanedSession.activeCounts).toEqual(published.activeCounts);
    evidence.checkpoints.finalAfterReuseCleanup = {
      journal: cleanedSession.journalState,
      receipts: cleanedSession.receipts,
      objects: cleanedSession.objects,
      objectIdsDigest: cleanedSession.objectIdsDigest,
      opfs: cleanedSession.opfs,
      activeUserMetadataRecords: userMetadataTotal(cleanedSession.activeCounts),
    };

    evidence.timingsMs.total = Date.now() - startedAt;
    evidence.result = 'passed';
  } catch (error) {
    evidence.result = 'failed';
    evidence.error =
      error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 800) : String(error);
    try {
      const stopped = await readAggregate(page);
      evidence.checkpoints.stopped = evidenceSnapshot(stopped);
      evidence.opfsError = await page.evaluate(
        () =>
          (
            window as unknown as {
              __restoreScaleOpfsError?: { name?: string; message?: string } | null;
            }
          ).__restoreScaleOpfsError ?? null,
      );
      evidence.outcome =
        evidence.opfsError?.name === 'QuotaExceededError'
          ? 'browser-storage-quota-blocked-before-completion'
          : 'stopped-before-completion';
    } catch {
      /* best-effort aggregate snapshot only */
    }
    throw error;
  } finally {
    await context?.close().catch(() => {});
    rmSync(profile, { recursive: true, force: true });
    const evidenceDir = join(process.cwd(), 'test-results');
    mkdirSync(evidenceDir, { recursive: true });
    const evidencePath = join(evidenceDir, 'restore-scale-evidence.json');
    writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(`Synthetic restore scale evidence: ${JSON.stringify(evidence, null, 2)}`);
  }
});
