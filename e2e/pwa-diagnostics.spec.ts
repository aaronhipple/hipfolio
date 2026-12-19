import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { strToU8, zipSync } from 'fflate';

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
  await expect(page.getByTestId('onboarding-restore-done')).toContainText('Restored 1 records');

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

test.describe('original OPFS worker errors', () => {
  test.use({ serviceWorkers: 'block' });

  for (const nativeWithoutStack of [false, true]) {
    const expected = nativeWithoutStack ? 'labeled catch-site stack' : 'original stack';
    test(`records the worker write site, ${expected}, message, and restore context`, async ({
      page,
    }) => {
      await page.addInitScript(() => {
        // Exercise the same worker-backed storage route as Safari's sync access handles.
        Object.defineProperty(FileSystemFileHandle.prototype, 'createWritable', {
          configurable: true,
          value: async () => {
            throw new DOMException('synthetic native writer unavailable', 'NotSupportedError');
          },
        });
      });
      await page.route(/\/assets\/opfsWorker-[^/]+\.js$/, async (route) => {
        const asset = basename(new URL(route.request().url()).pathname);
        const source = await readFile(`dist/assets/${asset}`, 'utf8');
        const injection = `
        FileSystemSyncAccessHandle.prototype.write = function injectedOpfsWrite() {
          ${
            nativeWithoutStack
              ? `const error = new DOMException('synthetic private worker detail', 'NoModificationAllowedError');
          Object.defineProperty(error, 'stack', { value: undefined });
          throw error;`
              : `throw new Error('synthetic private worker detail');`
          }
        };
      `;
        await route.fulfill({
          contentType: 'application/javascript',
          body: `${injection}\n${source}`,
        });
      });
      await enableTransferRecording(page);
      const pdfBytes = strToU8('%PDF-1.7\n synthetic test bytes');
      const hash = createHash('sha256').update(pdfBytes).digest('hex');
      const now = Date.now();
      const manifest = {
        schemaVersion: 1,
        exportedAt: now,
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
            filename: 'private-fixture.pdf',
            aliases: [],
            pageCount: 1,
            byteSize: pdfBytes.length,
            kind: 'standalone',
            writtenFor: 'C',
            projectIds: [],
            pageAnchors: [],
            createdAt: now,
          },
        ],
      };
      await page.getByTestId('transfer-import-input').setInputFiles({
        name: 'private-fixture.gigbundle',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from(
          zipSync({
            'manifest.json': strToU8(JSON.stringify(manifest)),
            [`blobs/${hash}.bin`]: pdfBytes,
          }),
        ),
      });
      await page.getByTestId('confirm-import-bundle-btn').click();
      await page.getByRole('button', { name: 'Review report' }).click();
      const report = page.getByRole('textbox', { name: 'Diagnostic report' });
      await expect(report).toHaveValue(/"site": "stream-write"/);
      await expect(report).toHaveValue(/"stackFrames"/);
      if (nativeWithoutStack) {
        await expect(report).toHaveValue(/"stackAtFailureSite": true/);
        await expect(report).toHaveValue(/"errorKind": "no-modification-allowed"/);
        await expect(report).not.toHaveValue(/injectedOpfsWrite/);
      } else {
        await expect(report).toHaveValue(/injectedOpfsWrite/);
        await expect(report).not.toHaveValue(/stackAtFailureSite/);
      }
      await expect(report).toHaveValue(/"opfsRestore"/);
      await expect(report).toHaveValue(/synthetic private worker detail/);
      await expect(report).toHaveValue(/private-fixture\.pdf/);
      await expect(report).toHaveValue(/private-fixture\.gigbundle/);
      await expect(report).toHaveValue(/"offset": 0/);
      await expect(report).toHaveValue(/"requestedBytes": \d+/);
      await expect(report).toHaveValue(/"writeNumber": 1/);
      await expect(report).toHaveValue(/"expectedInflatedBytes": \d+/);
      await expect(report).not.toHaveValue(/"irreversible": "committed"/);
      expect(await report.inputValue()).not.toContain(hash);

      // The generic extract-verify wrapper also fails, but the durable
      // last-failure checkpoint keeps the specific OPFS evidence.
      await expect
        .poll(() => page.evaluate((key) => localStorage.getItem(key), checkpoint))
        .toContain('"opfsRestore"');
      const stored = await page.evaluate((key) => localStorage.getItem(key), checkpoint);
      expect(stored).toContain('"phase":"blob-write"');
      expect(stored).toContain('synthetic private worker detail');
      expect(stored).toContain('private-fixture.pdf');
      expect(stored).toContain('private-fixture.gigbundle');
      expect(stored).toContain('"offset":0');
      expect(stored).toContain('"writeNumber":1');
      expect(stored).not.toContain(hash);
      expect(stored).not.toContain('"irreversible":"committed"');

      await page.reload();
      await page.getByTestId('nav-settings-btn').click();
      await expect(page.getByRole('switch', { name: 'Local diagnostics' })).toHaveAttribute(
        'aria-checked',
        'false',
      );
      await expect(page.getByText(/Last recorded phase from a local checkpoint/)).toBeVisible();
      await page.getByRole('button', { name: 'Review report' }).click();
      await expect(report).toHaveValue(/synthetic private worker detail/);
      await expect(report).toHaveValue(/private-fixture\.gigbundle/);
      await expect(report).toHaveValue(/"site": "stream-write"/);
    });
  }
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
