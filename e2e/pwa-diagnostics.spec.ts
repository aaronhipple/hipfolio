import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import { strToU8, zipSync } from 'fflate';
import {
  checkSyntheticE2eFixtures,
  SYNTHETIC_PDF_PATH,
} from '../src/test/checkSyntheticE2eFixtures';

const entry = /\/assets\/index-[^/]+\.js$/;
const library = /\/assets\/LibraryView-[^/]+\.js$/;
const checkpoint = 'hipfolio.diagnostics';

async function enableTransferRecording(page: Page): Promise<void> {
  await page.goto('./');
  await page.getByTestId('nav-transfer-btn').click();
  await page.getByText('Local diagnostics', { exact: true }).click();
  await page.getByRole('button', { name: 'Enable diagnostic recording' }).click();
  await confirmEnableRecording(page);
  await expect(page.getByText('Recording on with local checkpoints.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop and clear diagnostics' })).toBeFocused();
}

async function confirmEnableRecording(page: Page): Promise<void> {
  const consent = page.getByRole('dialog', { name: 'Enable diagnostic recording' });
  await expect(consent).toBeVisible();
  await expect(consent.getByRole('button', { name: 'Enable recording' })).toBeVisible();
  await expect(consent.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  await consent.getByRole('button', { name: 'Enable recording' }).click();
  await expect(consent).toHaveCount(0);
}

test('single app-wide diagnostics consent is shared from Settings to Transfer', async ({
  page,
}) => {
  await page.goto('./');
  await page.getByTestId('nav-settings-btn').click();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  const settingsSwitch = page.getByRole('switch', { name: 'Local diagnostics' });
  await expect(settingsSwitch).toBeVisible();
  await expect(settingsSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByText('Recording off.', { exact: true })).toBeVisible();
  await settingsSwitch.click();
  await confirmEnableRecording(page);
  await expect(settingsSwitch).toHaveAttribute('aria-checked', 'true');
  await expect(settingsSwitch).toBeFocused();
  await expect(settingsSwitch).toHaveAccessibleDescription(/Turning off clears the report/);
  await expect(page.getByText('Recording on with local checkpoints.')).toBeVisible();

  await page.getByRole('button', { name: 'Back to Library' }).click();
  await page.getByTestId('nav-transfer-btn').click();
  await expect(page.getByTestId('export-bundle-btn')).toBeVisible();
  await page.getByText('Local diagnostics', { exact: true }).click();
  await expect(page.getByText('Recording on with local checkpoints.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Enable diagnostic recording' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Stop and clear diagnostics' })).toBeVisible();

  await page.evaluate(() => {
    window.dispatchEvent(
      new ErrorEvent('error', { error: new Error('synthetic shared consent failure') }),
    );
  });
  await page.getByRole('button', { name: 'Review report' }).click();
  const report = page.getByRole('textbox', { name: 'Diagnostic report' });
  await expect(report).toHaveValue(/"phase": "error"/);
  await expect(report).toHaveValue(/"stackFrames"/);
  await expect(report).not.toHaveValue(/synthetic shared consent failure/);
  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), checkpoint))
    .toContain('"phase":"error"');
  expect(await page.evaluate((key) => localStorage.getItem(key), checkpoint)).not.toContain(
    'stackFrames',
  );
  const reportDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save report' }).click();
  expect((await reportDownload).suggestedFilename()).toMatch(
    /^hipfolio-diagnostics-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{8}\.json$/,
  );

  await page.getByRole('button', { name: 'Stop and clear diagnostics' }).click();
  await expect(page.getByText('Recording off.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Review report' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Enable diagnostic recording' })).toBeVisible();

  await page.getByRole('button', { name: 'Back to Library' }).click();
  await page.getByTestId('nav-settings-btn').click();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  const clearedSwitch = page.getByRole('switch', { name: 'Local diagnostics' });
  await expect(clearedSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByText('Recording off.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Enable diagnostic recording' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Review report' })).toHaveCount(0);
  await expect(page.getByText(/Last recorded phase from a local checkpoint/)).toHaveCount(0);
});

test('onboarding diagnostics switch requires explicit confirmation, shares Settings status, and clears', async ({
  page,
}) => {
  await page.goto('./');
  const onboarding = page.getByTestId('onboarding-guide');
  await expect(onboarding).toBeVisible();
  const row = page.getByTestId('onboarding-diagnostics-row');
  await expect(row).toBeVisible();
  const diagnosticsSwitch = row.getByRole('switch', { name: 'Local diagnostics' });
  await expect(diagnosticsSwitch).toBeVisible();
  await expect(diagnosticsSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(row.getByText('Recording off.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Review report' })).toHaveCount(0);
  expect(await page.evaluate((key) => localStorage.getItem(key), checkpoint)).toBeNull();

  await diagnosticsSwitch.click();
  const consent = page.getByRole('dialog', { name: 'Enable diagnostic recording' });
  await expect(consent).toBeVisible();
  await expect(consent.getByRole('heading', { name: 'Enable diagnostic recording' })).toBeVisible();
  await expect(consent.getByRole('button', { name: 'Enable recording' })).toBeVisible();
  await expect(consent.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  await expect(diagnosticsSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(row.getByText('Recording off.', { exact: true })).toBeVisible();

  // No diagnostics are captured until the shared confirmation is accepted.
  await page.evaluate(() => {
    window.dispatchEvent(
      new ErrorEvent('error', { error: new Error('synthetic pre-consent failure') }),
    );
  });
  expect(await page.evaluate((key) => localStorage.getItem(key), checkpoint)).toBeNull();
  await expect(page.getByRole('button', { name: 'Review report' })).toHaveCount(0);

  await consent.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(consent).toHaveCount(0);
  await expect(diagnosticsSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(row.getByText('Recording off.', { exact: true })).toBeVisible();
  expect(await page.evaluate((key) => localStorage.getItem(key), checkpoint)).toBeNull();

  await diagnosticsSwitch.click();
  const escapeConsent = page.getByRole('dialog', { name: 'Enable diagnostic recording' });
  await expect(escapeConsent).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(escapeConsent).toHaveCount(0);
  await expect(diagnosticsSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(row.getByText('Recording off.', { exact: true })).toBeVisible();
  expect(await page.evaluate((key) => localStorage.getItem(key), checkpoint)).toBeNull();

  await diagnosticsSwitch.click();
  await confirmEnableRecording(page);
  await expect(diagnosticsSwitch).toHaveAttribute('aria-checked', 'true');
  await expect(row.getByText('Recording on with local checkpoints.')).toBeVisible();

  // A small local synthetic restore proves onboarding transfer provenance without
  // depending on optional copyrighted files or a separate committed fixture.
  const now = Date.now();
  const bundle = zipSync({
    'manifest.json': strToU8(
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: now,
        scope: 'full',
        includesPdfBlobs: false,
        projects: [
          {
            id: 'synthetic-onboarding-project',
            name: 'Synthetic Onboarding Backup',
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
      }),
    ),
  });
  await page.getByTestId('onboarding-restore-input').setInputFiles({
    name: 'synthetic-onboarding.gigbundle',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(bundle),
  });
  await expect(page.getByTestId('onboarding-restore-done')).toContainText('Backup restored.');
  await expect(page.getByTestId('onboarding-restore-done')).toContainText(
    '0 PDFs written, 0 PDFs reused',
  );

  await page.getByTestId('nav-settings-btn').click();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  const settingsSwitch = page.getByRole('switch', { name: 'Local diagnostics' });
  await expect(settingsSwitch).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByText('Recording on with local checkpoints.')).toBeVisible();
  await page.getByRole('button', { name: 'Review report' }).click();
  const reportText = await page.getByRole('textbox', { name: 'Diagnostic report' }).inputValue();
  const { events } = JSON.parse(reportText) as {
    events: Array<{
      entry?: string;
      direction?: string;
      phase: string;
      outcome: string;
      subsystem?: string;
    }>;
  };
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        entry: 'onboarding',
        direction: 'import',
        phase: 'commit',
        outcome: 'ok',
      }),
    ]),
  );
  expect(events.filter((event) => event.subsystem === 'window')).toEqual([]);
  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), checkpoint))
    .toContain('"entry":"onboarding"');

  await settingsSwitch.click();
  await expect(settingsSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByText('Recording off.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Review report' })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Diagnostic report' })).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate((key) => localStorage.getItem(key)?.includes('"events"') ?? false, checkpoint),
    )
    .toBe(false);
});

test('Escape dismisses only the consent prompt inside modal onboarding', async ({ page }) => {
  await page.goto('./');
  await page.getByTestId('nav-settings-btn').click();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await page.getByTestId('open-onboarding-btn').click();
  const setupGuide = page.getByRole('dialog', { name: 'Setup Guide' });
  await expect(setupGuide).toBeVisible();
  const modalSwitch = setupGuide.getByRole('switch', { name: 'Local diagnostics' });
  await expect(modalSwitch).toHaveAttribute('aria-checked', 'false');
  await modalSwitch.click();
  const consent = page.getByRole('dialog', { name: 'Enable diagnostic recording' });
  await expect(consent).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(consent).toHaveCount(0);
  await expect(setupGuide).toBeVisible();
  await expect(modalSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(setupGuide.getByText('Recording off.', { exact: true })).toBeVisible();
  expect(await page.evaluate((key) => localStorage.getItem(key), checkpoint)).toBeNull();
});

test('production bundle export and restore have correlated, redacted report phases', async ({
  page,
}, info) => {
  await enableTransferRecording(page);
  const downloadPromise = page.waitForEvent('download');
  await page.getByTestId('export-bundle-btn').click();
  const download = await downloadPromise;
  const localFile = info.outputPath('private-fixture-name.gigbundle');
  await download.saveAs(localFile);
  await page.getByTestId('transfer-import-input').setInputFiles(localFile);
  await page.getByTestId('confirm-import-bundle-btn').click();
  await expect(page.getByTestId('import-summary')).toBeVisible();
  await page.getByRole('button', { name: 'Review report' }).click();
  const report = await page.getByRole('textbox', { name: 'Diagnostic report' }).inputValue();
  expect(report).not.toMatch(/private-fixture-name|manifest\.json|stack/);
  const { events } = JSON.parse(report) as {
    events: Array<{
      direction?: string;
      operation?: number;
      entry?: string;
      phase: string;
      handoff?: string;
      irreversible?: string;
    }>;
  };
  const exported = events.filter((event) => event.direction === 'export');
  const imported = events.filter((event) => event.direction === 'import');
  expect(new Set(exported.map((event) => event.operation)).size).toBe(1);
  expect(new Set(imported.map((event) => event.operation)).size).toBe(1);
  expect(exported[0]?.operation).not.toBe(imported[0]?.operation);
  expect(exported).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ entry: 'transfer', phase: 'package' }),
      expect.objectContaining({ phase: 'handoff', handoff: 'unconfirmed' }),
    ]),
  );
  expect(imported).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ entry: 'transfer', phase: 'preview' }),
      expect.objectContaining({ phase: 'commit', irreversible: 'committed' }),
    ]),
  );
});

test('production export worker failure is reported without its raw error text', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const PlatformWorker = window.Worker;
    window.Worker = class extends PlatformWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (String(url).includes('exportWorker-')) {
          queueMicrotask(() => {
            this.terminate();
            this.dispatchEvent(
              new ErrorEvent('error', { message: 'synthetic private worker path' }),
            );
          });
        }
      }
    };
  });
  await enableTransferRecording(page);
  await page.getByTestId('export-bundle-btn').click();
  await page.getByRole('button', { name: 'Review report' }).click();
  const report = page.getByRole('textbox', { name: 'Diagnostic report' });
  await expect(report).toHaveValue(/"code": "worker-failed"/);
  await expect(report).not.toHaveValue(/synthetic private worker path/);
  await expect(page.getByTestId('transfer-export-ready')).toHaveCount(0);
});

function buildDiagnosticBackup(
  bytes: Uint8Array,
  filename: string,
  exportedAt: number,
  options?: { corruptCrc?: boolean },
) {
  const hash = createHash('sha256').update(bytes).digest('hex');
  const manifest = {
    schemaVersion: 1,
    exportedAt,
    scope: 'full',
    includesPdfBlobs: true,
    projects: [],
    books: [],
    songs: [],
    charts: [],
    setlists: [],
    audioTracks: [],
    annotations: [],
    pdfFiles: [
      {
        id: hash,
        filename,
        aliases: [],
        pageCount: 1,
        byteSize: bytes.byteLength,
        kind: 'standalone',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: exportedAt,
      },
    ],
  };
  const entries = {
    'manifest.json': strToU8(JSON.stringify(manifest)),
    [`blobs/${hash}.bin`]: bytes,
  };
  const zip = Buffer.from(zipSync(entries, options?.corruptCrc ? { level: 0 } : {}));
  if (options?.corruptCrc) {
    const offset = zip.indexOf(Buffer.from(bytes));
    if (offset < 0) throw new Error('Synthetic PDF payload not found in diagnostic ZIP');
    zip[offset + bytes.byteLength - 1] ^= 0xff;
  }
  return { hash, buffer: zip };
}

async function readProductionRestoreState(page: Page) {
  return await page.evaluate(async () => {
    const openDb = () =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('HipFolioDb');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const db = await openDb();
    const readStore = <T>(name: string) =>
      new Promise<T[]>((resolve, reject) => {
        const tx = db.transaction(name, 'readonly');
        const request = tx.objectStore(name).getAll();
        request.onsuccess = () => resolve(request.result as T[]);
        request.onerror = () => reject(request.error);
      });
    const readOne = <T>(name: string, key: IDBValidKey) =>
      new Promise<T | undefined>((resolve, reject) => {
        const tx = db.transaction(name, 'readonly');
        const request = tx.objectStore(name).get(key);
        request.onsuccess = () => resolve(request.result as T | undefined);
        request.onerror = () => reject(request.error);
      });
    const control = await readOne<Record<string, unknown>>('libraryControl', 'library');
    const activeBank = control?.bank === 'B' ? 'B' : 'A';
    const bankStore = (name: string) => (activeBank === 'A' ? name : `${name}B`);
    const [journalRows, commits, receipts, objects, pdfFiles, songs, blobCatalog] =
      await Promise.all([
        readStore<Record<string, unknown>>('restoreJournal'),
        readStore<Record<string, unknown>>('restoreCommits'),
        readStore<Record<string, unknown>>('restoreReceipts'),
        readStore<Record<string, unknown>>('restoreObjects'),
        readStore<Record<string, unknown>>(bankStore('pdfFiles')),
        readStore<Record<string, unknown>>(bankStore('songs')),
        readStore<Record<string, unknown>>(bankStore('blobCatalog')),
      ]);
    db.close();
    let canonical: string[] | null = null;
    let privateFiles: string[] | null = null;
    if (typeof navigator.storage?.getDirectory === 'function') {
      const root = await navigator.storage.getDirectory();
      const names = async (directoryName: string) => {
        try {
          const directory = await root.getDirectoryHandle(directoryName);
          const result: string[] = [];
          for await (const [name, handle] of directory.entries()) {
            if (handle.kind === 'file') result.push(name);
          }
          return result.sort();
        } catch (error) {
          if (error instanceof DOMException && error.name === 'NotFoundError') return null;
          throw error;
        }
      };
      canonical = await names('blobs');
      privateFiles = await names('restore-objects');
    }
    return {
      activeBank,
      control: control ? { bank: control.bank, revision: control.revision } : null,
      journalPhase:
        (journalRows.find((row) => row.key === 'state')?.phase as string | undefined) ?? null,
      commits,
      receipts,
      objects,
      pdfFiles,
      songs,
      blobCatalog,
      canonical,
      privateFiles,
    };
  });
}

async function injectPrivateWriterFailure(page: Page, detail: string) {
  await page.evaluate((message) => {
    const handleProto = FileSystemFileHandle.prototype as unknown as {
      createWritable: (...args: unknown[]) => Promise<unknown>;
    };
    const original = handleProto.createWritable;
    Object.defineProperty(handleProto, 'createWritable', {
      configurable: true,
      value: async function (this: FileSystemFileHandle, ...args: unknown[]) {
        const stream = (await original.apply(this, args)) as {
          write: (...values: unknown[]) => Promise<void>;
        };
        return new Proxy(stream, {
          get(target, property) {
            if (property === 'write') {
              return async () => {
                throw new DOMException(message, 'NoModificationAllowedError');
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    });
  }, detail);
}

test.beforeAll(() => {
  checkSyntheticE2eFixtures();
});

test('production default restore writer failure records only aggregate archive evidence, publishes nothing, and resumes', async ({
  page,
}) => {
  await enableTransferRecording(page);
  const pdfBytes = new Uint8Array(readFileSync(SYNTHETIC_PDF_PATH));
  const exportedAt = Date.now();
  const backup = buildDiagnosticBackup(pdfBytes, 'private-fixture.pdf', exportedAt);
  const secret = `synthetic-private-writer-detail ${backup.hash} private-fixture.gigbundle private-fixture.pdf`;
  const upload = () => ({
    name: 'private-fixture.gigbundle',
    mimeType: 'application/zip',
    buffer: backup.buffer,
  });

  await injectPrivateWriterFailure(page, secret);
  await page.getByTestId('transfer-import-input').setInputFiles(upload());
  await expect(page.getByTestId('bundle-import-preview')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('confirm-import-bundle-btn').click();
  await expect(page.getByTestId('restore-resume-btn')).toBeVisible({ timeout: 20_000 });
  await expect
    .poll(async () => {
      const state = await readProductionRestoreState(page);
      return {
        journalPhase: state.journalPhase,
        commits: state.commits.length,
        documentedFiles: state.pdfFiles.length,
        blobSelections: state.blobCatalog.length,
      };
    })
    .toMatchObject({ journalPhase: 'paused', commits: 0, documentedFiles: 0, blobSelections: 0 });

  const interrupted = await readProductionRestoreState(page);
  expect(interrupted.canonical ?? []).toEqual([]);
  expect(interrupted.blobCatalog).toEqual([]);
  expect(interrupted.pdfFiles).toEqual([]);
  expect(interrupted.songs).toEqual([]);
  expect(
    interrupted.objects.every((object) => (object as Record<string, unknown>).state !== 'verified'),
  ).toBe(true);

  await page.getByRole('button', { name: 'Review report' }).click();
  const report = page.getByRole('textbox', { name: 'Diagnostic report' });
  await expect(report).toHaveValue(/"restoreArchive"/);
  await expect(report).toHaveValue(/"failure": "sink-write"/);
  await expect(report).toHaveValue(/"phase": "extract-verify"/);
  const reportText = await report.inputValue();
  expect(reportText).not.toContain('synthetic-private-writer-detail');
  expect(reportText).not.toContain('private-fixture.gigbundle');
  expect(reportText).not.toContain('private-fixture.pdf');
  expect(reportText).not.toContain(backup.hash);
  expect(reportText).not.toContain('"opfsRestore"');
  expect(reportText).not.toContain('"irreversible": "committed"');

  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), checkpoint))
    .toContain('"failure":"sink-write"');
  const stored = await page.evaluate((key) => localStorage.getItem(key), checkpoint);
  expect(stored).not.toContain('synthetic-private-writer-detail');
  expect(stored).not.toContain('private-fixture.gigbundle');
  expect(stored).not.toContain('private-fixture.pdf');
  expect(stored).not.toContain(backup.hash);
  expect(stored).not.toContain('"opfsRestore"');

  // Reload drops the in-page writer fault; durable progress remains resumable
  // and the original backup can finish without a factory reset.
  await page.reload();
  await expect(page.getByTestId('restore-recovery-open-btn')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('restore-recovery-open-btn').click();
  await expect(page.getByRole('dialog', { name: 'Import Music' })).toBeVisible();
  const sourceInput = page.getByTestId('restore-source-input');
  const resumeBtn = page.getByTestId('restore-resume-btn');
  if (await resumeBtn.isVisible().catch(() => false)) {
    await resumeBtn.click();
  }
  await expect(sourceInput).toHaveCount(1, { timeout: 20_000 });
  await sourceInput.setInputFiles(upload());
  await expect(page.getByTestId('bundle-import-summary')).toBeVisible({ timeout: 30_000 });

  const resumed = await readProductionRestoreState(page);
  expect(resumed.journalPhase).toBe('published');
  expect(resumed.commits).toHaveLength(1);
  expect(resumed.pdfFiles.map((row) => row.id)).toEqual([backup.hash]);
  expect(resumed.blobCatalog).toEqual(
    expect.arrayContaining([expect.objectContaining({ hash: backup.hash, kind: 'private' })]),
  );
  expect(resumed.canonical ?? []).toEqual([]);
  expect(resumed.privateFiles).toHaveLength(1);
  expect(resumed.objects.filter((row) => row.state === 'verified')).toHaveLength(1);
});

test('production default restore diagnostics stay aggregate and redacted across a no-reset reuse', async ({
  page,
}) => {
  await enableTransferRecording(page);
  const pdfBytes = new Uint8Array(readFileSync(SYNTHETIC_PDF_PATH));
  const backup = buildDiagnosticBackup(pdfBytes, 'private-no-reset.pdf', Date.now());
  const upload = () => ({
    name: 'private-no-reset.gigbundle',
    mimeType: 'application/zip',
    buffer: backup.buffer,
  });
  const restoreOnce = async (expectedText: RegExp) => {
    await page.getByTestId('transfer-import-input').setInputFiles(upload());
    await expect(page.getByTestId('bundle-import-preview')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('confirm-import-bundle-btn').click();
    await expect(page.getByTestId('import-summary')).toContainText(expectedText, {
      timeout: 30_000,
    });
  };

  await restoreOnce(/1 PDFs written,\s*0 PDFs reused/);
  await restoreOnce(/0 PDFs written,\s*1 PDFs reused/);
  await page.getByRole('button', { name: 'Review report' }).click();
  const report = page.getByRole('textbox', { name: 'Diagnostic report' });
  const reportText = await report.inputValue();
  const { events } = JSON.parse(reportText) as {
    events: Array<{
      phase?: string;
      outcome?: string;
      restoreArchive?: {
        rangeCount: number;
        rangeBytes: number;
        maxRangeBytes: number;
        decoderOutputBytes: number;
        maxDecoderAllocationBytes: number;
        maxDecoderRetainedInputBytes: number;
        peakPendingBytes: number;
        failure?: string;
      };
    }>;
  };
  const archiveEvents = events.filter(
    (event) => event.phase === 'extract-verify' && event.outcome === 'ok' && event.restoreArchive,
  );
  expect(archiveEvents.length).toBeGreaterThanOrEqual(2);
  const first = archiveEvents[0]?.restoreArchive;
  const last = archiveEvents[archiveEvents.length - 1]?.restoreArchive;
  if (!first || !last) throw new Error('Missing aggregate restore archive summaries');
  expect(first.rangeCount).toBeGreaterThan(0);
  expect(first.rangeBytes).toBeGreaterThan(0);
  expect(first.rangeBytes).toBeLessThanOrEqual(backup.buffer.byteLength);
  expect(first.decoderOutputBytes).toBeGreaterThanOrEqual(pdfBytes.byteLength);
  expect(last.rangeBytes).toBeLessThan(first.rangeBytes);
  expect(last.decoderOutputBytes).toBeLessThan(first.decoderOutputBytes);
  expect(last.rangeBytes).toBeLessThan(pdfBytes.byteLength);
  expect(last.decoderOutputBytes).toBeLessThan(pdfBytes.byteLength);
  for (const summary of [first, last]) {
    expect(summary.failure).toBeUndefined();
    expect(Object.keys(summary).sort()).toEqual(
      [
        'decoderOutputBytes',
        'maxDecoderAllocationBytes',
        'maxDecoderRetainedInputBytes',
        'maxRangeBytes',
        'peakPendingBytes',
        'rangeBytes',
        'rangeCount',
      ].sort(),
    );
    for (const value of Object.values(summary)) {
      expect(typeof value === 'number' && Number.isFinite(value) && value >= 0).toBe(true);
    }
  }
  expect(reportText).not.toContain('private-no-reset.gigbundle');
  expect(reportText).not.toContain('private-no-reset.pdf');
  expect(reportText).not.toContain(backup.hash);
  expect(reportText).not.toContain('"opfsRestore"');
  expect(reportText).not.toContain('"stackFrames"');
});

test('production restore reports a quota rejection after an earlier batch, not a commit', async ({
  page,
}) => {
  await enableTransferRecording(page);
  const now = Date.now();
  await page.getByTestId('transfer-import-input').setInputFiles({
    name: 'private-metadata-backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: now,
        scope: 'full',
        projects: [
          { id: 'synthetic-project-id', name: 'private project', color: '#112233', updatedAt: now },
        ],
        books: [],
        pdfFiles: [],
        songs: [
          {
            id: 'synthetic-song-id',
            title: 'private song',
            normalizedTitle: 'private song',
            aliases: [],
            tags: [],
            updatedAt: now,
          },
        ],
        charts: [],
        setlists: [],
        audioTracks: [],
        annotations: [],
      }),
    ),
  });
  const confirm = page.getByTestId('confirm-import-bundle-btn');
  await expect(confirm).toBeVisible();
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (this.name === 'songs')
        throw new DOMException('synthetic private quota detail', 'QuotaExceededError');
      return key === undefined ? original.call(this, value) : original.call(this, value, key);
    };
  });
  await confirm.click();
  await page.getByRole('button', { name: 'Review report' }).click();
  const report = page.getByRole('textbox', { name: 'Diagnostic report' });
  await expect(report).toHaveValue(/"code": "quota-exceeded"/);
  await expect(report).toHaveValue(/"irreversible": "partial"/);
  await expect(report).not.toHaveValue(
    /"irreversible": "committed"|synthetic private quota detail|private-metadata-backup|private project|private song/,
  );
  await expect(page.getByTestId('import-summary')).toHaveCount(0);
});

test('production restore rejects a bad-CRC archive distinctly, commits nothing, and recovers through discard and a valid backup', async ({
  page,
}) => {
  await enableTransferRecording(page);
  const pdfBytes = new Uint8Array(readFileSync(SYNTHETIC_PDF_PATH));
  const exportedAt = Date.now();
  const corrupt = buildDiagnosticBackup(pdfBytes, 'private-bad-crc.pdf', exportedAt, {
    corruptCrc: true,
  });
  const valid = buildDiagnosticBackup(pdfBytes, 'private-bad-crc.pdf', exportedAt + 1);

  await page.getByTestId('transfer-import-input').setInputFiles({
    name: 'private-bad-crc.gigbundle',
    mimeType: 'application/zip',
    buffer: corrupt.buffer,
  });
  await expect(page.getByTestId('bundle-import-preview')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('confirm-import-bundle-btn').click();
  const failure = page.getByTestId('restore-failure');
  await expect(failure).toBeVisible({ timeout: 20_000 });
  await expect(failure).toHaveAttribute('data-failure', 'invalid-backup');
  await expect(failure).toContainText('invalid or corrupted');
  await expect(failure).not.toContainText('Free space');
  await expect(page.getByTestId('restore-resume-btn')).toHaveCount(0);
  await expect(page.getByTestId('import-summary')).toHaveCount(0);

  const rejected = await readProductionRestoreState(page);
  expect(rejected.journalPhase).not.toBe('published');
  expect(rejected.commits).toEqual([]);
  expect(rejected.pdfFiles).toEqual([]);
  expect(rejected.songs).toEqual([]);
  expect(rejected.canonical ?? []).toEqual([]);
  expect(rejected.objects.every((row) => row.state !== 'verified')).toBe(true);

  await page.getByRole('button', { name: 'Review report' }).click();
  const report = page.getByRole('textbox', { name: 'Diagnostic report' });
  await expect(report).toHaveValue(/"failure": "crc"/);
  await expect(report).toHaveValue(/"code": "extract-verify-failed"/);
  await expect(report).not.toHaveValue(
    /"code": "quota-exceeded"|"irreversible": "committed"|private-bad-crc|private-bad-crc\.pdf/,
  );
  const reportText = await report.inputValue();
  expect(reportText).not.toContain(corrupt.hash);

  // Recovery requires discarding the invalid saved restore, then importing a valid backup.
  await page.getByRole('button', { name: /Discard Saved Restore/ }).click();
  await page.getByTestId('restore-discard-btn').click();
  await expect(page.getByTestId('restore-failure')).toHaveCount(0);
  await expect
    .poll(async () => (await readProductionRestoreState(page)).privateFiles ?? [])
    .toEqual([]);
  await page.getByTestId('transfer-import-input').setInputFiles({
    name: 'recovered-bad-crc.gigbundle',
    mimeType: 'application/zip',
    buffer: valid.buffer,
  });
  await expect(page.getByTestId('bundle-import-preview')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('confirm-import-bundle-btn').click();
  const summary = page.getByTestId('import-summary');
  await expect(summary).toBeVisible({ timeout: 30_000 });
  await expect(summary).toContainText('1 PDFs written, 0 PDFs reused.');
  const recovered = await readProductionRestoreState(page);
  expect(recovered.journalPhase).toBe('published');
  expect(recovered.commits).toHaveLength(1);
  expect(recovered.pdfFiles.map((row) => row.id)).toEqual([valid.hash]);
  expect(recovered.privateFiles ?? []).toHaveLength(1);
});

test('production restore reports metadata quota as its own failure, keeps file progress resumable, and resumes without losing PDFs', async ({
  page,
}) => {
  await enableTransferRecording(page);
  const pdfBytes = new Uint8Array(readFileSync(SYNTHETIC_PDF_PATH));
  const backup = buildDiagnosticBackup(pdfBytes, 'private-quota.pdf', Date.now());
  await page.getByTestId('transfer-import-input').setInputFiles({
    name: 'private-quota.gigbundle',
    mimeType: 'application/zip',
    buffer: backup.buffer,
  });
  await expect(page.getByTestId('bundle-import-preview')).toBeVisible({ timeout: 15_000 });
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    let injected = false;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (!injected && this.name === 'pdfFilesB') {
        injected = true;
        throw new DOMException('synthetic private quota detail', 'QuotaExceededError');
      }
      return key === undefined ? original.call(this, value) : original.call(this, value, key);
    };
  });
  await page.getByTestId('confirm-import-bundle-btn').click();
  const failure = page.getByTestId('restore-failure');
  await expect(failure).toBeVisible({ timeout: 30_000 });
  await expect(failure).toHaveAttribute('data-failure', 'quota');
  await expect(failure).toContainText('out of storage space');
  await expect(failure).toContainText(/1 of \d+ files verified\./);
  await expect(failure).not.toContainText('PDFs verified');
  await expect(failure).not.toContainText('invalid or corrupted');
  await expect(page.getByTestId('restore-resume-btn')).toBeVisible();
  await expect(page.getByTestId('import-summary')).toHaveCount(0);

  const interrupted = await readProductionRestoreState(page);
  expect(interrupted.journalPhase).toBe('objects-ready');
  expect(interrupted.commits).toEqual([]);
  expect(interrupted.pdfFiles).toEqual([]);
  expect(interrupted.objects.filter((row) => row.state === 'verified')).toHaveLength(1);

  await page.getByRole('button', { name: 'Review report' }).click();
  const report = page.getByRole('textbox', { name: 'Diagnostic report' });
  await expect(report).toHaveValue(/"code": "quota-exceeded"/);
  await expect(report).not.toHaveValue(
    /"code": "extract-verify-failed"|"failure": "crc"|"irreversible": "committed"|synthetic private quota detail|private-quota/,
  );

  await page.getByTestId('restore-resume-btn').click();
  const summary = page.getByTestId('import-summary');
  await expect(summary).toBeVisible({ timeout: 30_000 });
  await expect(summary).toContainText('1 PDFs written, 0 PDFs reused.');
  await expect(page.getByTestId('restore-failure')).toHaveCount(0);
  const published = await readProductionRestoreState(page);
  expect(published.journalPhase).toBe('published');
  expect(published.commits).toHaveLength(1);
  expect(published.pdfFiles.map((row) => row.id)).toEqual([backup.hash]);
});

test('static boot failure offers an explicit retry without reloading', async ({ page }) => {
  let entryRequests = 0;
  await page.route(entry, (route) => {
    entryRequests++;
    return route.abort();
  });
  await page.goto('./');
  await expect(page.getByRole('heading', { name: 'HipFolio couldn’t start.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeEnabled();
  expect(entryRequests).toBe(1);
  await page.unroute(entry);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByTestId('nav-settings-btn')).toBeVisible();
});

test('a root render failure is contained with recording off', async ({ page }) => {
  await page.addInitScript(() => {
    const match = window.matchMedia.bind(window);
    window.matchMedia = (query) => {
      if (query === '(prefers-color-scheme: dark)') throw new Error('synthetic private root error');
      return match(query);
    };
  });
  await page.goto('./');
  await expect(page.getByRole('button', { name: 'Go back' })).toBeVisible();
  await expect(page.getByText('synthetic private root error')).toHaveCount(0);
  expect(await page.evaluate((key) => localStorage.getItem(key), checkpoint)).toBeNull();
});

test('a failed Library chunk leaves Settings and local report review reachable', async ({
  page,
}) => {
  await page.route(library, (route) => route.abort());
  const offOrigin: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.protocol.startsWith('http') && url.hostname !== 'localhost') offOrigin.push(url.origin);
  });
  await page.goto('./');
  await expect(
    page.getByRole('heading', { name: 'This part of the app could not be loaded.' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Open Settings' }).click();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  const diagnosticsSwitch = page.getByRole('switch', { name: 'Local diagnostics' });
  await expect(diagnosticsSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByText('Recording off.', { exact: true })).toBeVisible();
  expect(await page.evaluate((key) => localStorage.getItem(key), checkpoint)).toBeNull();
  await diagnosticsSwitch.click();
  await confirmEnableRecording(page);
  await expect(diagnosticsSwitch).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByText('Recording on with local checkpoints.')).toBeVisible();
  await page.evaluate(() => {
    void Promise.reject(new Error('/local/private-song.pdf'));
  });
  await page.getByRole('button', { name: 'Review report' }).click();
  const report = page.getByRole('textbox', { name: 'Diagnostic report' });
  await expect(report).toHaveValue(/"phase": "rejection"/);
  await expect(report).toHaveValue(/"stackFrames"/);
  await expect(report).not.toHaveValue(/private-song/);
  await expect
    .poll(async () => page.evaluate((key) => localStorage.getItem(key), checkpoint))
    .toContain('"phase":"rejection"');

  // A real reload retains only the checkpoint and never reenables recording.
  await page.reload();
  // An active service worker may serve the healthy Library chunk on reload.
  const openSettings = page.getByRole('button', { name: 'Open Settings' });
  const settingsNav = page.getByTestId('nav-settings-btn');
  await expect(openSettings.or(settingsNav)).toBeVisible();
  if (await openSettings.isVisible()) await openSettings.click();
  else await settingsNav.click();
  await expect(page.getByText('Recording off.', { exact: true })).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Local diagnostics' })).toHaveAttribute(
    'aria-checked',
    'false',
  );
  await expect(page.getByRole('textbox', { name: 'Diagnostic report' })).toHaveCount(0);
  await expect(page.getByText(/Last recorded phase from a local checkpoint/)).toBeVisible();
  await page.getByRole('button', { name: 'Clear diagnostics' }).click();
  await expect(page.getByText(/Last recorded phase from a local checkpoint/)).toHaveCount(0);
  expect(offOrigin).toEqual([]);
});

test('clearing from a second tab revokes the former owner', async ({ page, context }) => {
  const openPanel = async (tab: typeof page) => {
    await tab.goto('./');
    await tab.getByTestId('nav-settings-btn').click();
    await expect(tab.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
    await expect(tab.getByRole('switch', { name: 'Local diagnostics' })).toBeVisible();
  };
  await openPanel(page);
  await page.getByRole('switch', { name: 'Local diagnostics' }).click();
  await confirmEnableRecording(page);
  await expect(page.getByText('Recording on with local checkpoints.')).toBeVisible();
  await page.evaluate(() => {
    void Promise.reject(new Error('synthetic first-tab failure'));
  });
  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), checkpoint))
    .toContain('"phase":"rejection"');

  const second = await context.newPage();
  await openPanel(second);
  await expect(second.getByText(/Last recorded phase from a local checkpoint/)).toBeVisible();
  await second.getByRole('button', { name: 'Clear diagnostics' }).click();
  await expect(page.getByText('Recording off.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Review report' })).toHaveCount(0);

  const secondSwitch = second.getByRole('switch', { name: 'Local diagnostics' });
  await expect(secondSwitch).toHaveAttribute('aria-checked', 'false');
  await secondSwitch.click();
  await confirmEnableRecording(second);
  await expect(secondSwitch).toHaveAttribute('aria-checked', 'true');
  await expect(second.getByText('Recording on with local checkpoints.')).toBeVisible();
  const staleError = page.waitForEvent('pageerror');
  await page.evaluate(() => {
    void Promise.reject(new Error('synthetic stale-tab failure'));
  });
  expect((await staleError).message).toContain('synthetic stale-tab failure');
  await second.evaluate(() => {
    window.dispatchEvent(
      new ErrorEvent('error', { error: new Error('synthetic new-owner failure') }),
    );
  });
  await second.getByRole('button', { name: 'Review report' }).click();
  const report = second.getByRole('textbox', { name: 'Diagnostic report' });
  await expect(report).toHaveValue(/"phase": "error"/);
  await expect(report).not.toHaveValue(/"phase": "rejection"/);
  await expect(page.getByText('Recording off.', { exact: true })).toBeVisible();
});

test('a routed render failure has safe navigation without replay', async ({ page }) => {
  await page.route(library, async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    const changed = source.replace(/\b[\w$]+ as LibraryView\b/, 'testRenderFailure as LibraryView');
    expect(changed).not.toBe(source);
    await route.fulfill({
      response,
      body: `${changed}\nfunction testRenderFailure(){throw new Error('synthetic library render failure')}`,
    });
  });
  await page.goto('./');
  await expect(
    page.getByRole('heading', { name: 'This view couldn’t be displayed.' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Open Settings' }).click();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
});
