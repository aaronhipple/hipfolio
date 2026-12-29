import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BundleInspection, ImportBundleResult } from '../services/bundleService';
import * as bundleService from '../services/bundleService';
import { activeView, selectedSetlistId } from '../state/appState';
import * as productionRestore from '../state/productionRestore';
import * as zipBackup from '../utils/isZipBackup';
import { TransferView } from './TransferView';

function inspectionFor(result: ImportBundleResult): BundleInspection {
  return {
    bundleKind: result.bundleKind,
    isLegacyInferred: false,
    bundleLabel: result.bundleLabel,
    scope: result.bundleKind === 'full-backup' ? 'full' : 'setlist',
    exportedAt: Date.now(),
    includesPdfBlobs: false,
    counts: {
      projects: 0,
      books: 0,
      songs: 0,
      charts: 0,
      chordCharts: 0,
      setlists: result.primarySetlistId ? 1 : 0,
      pdfFiles: 0,
      audioTracks: 0,
      annotations: 0,
    },
    embeddedBlobCount: 0,
    embeddedBlobBytes: 0,
    matchedLocalPdfCount: 0,
    missingLocalPdfFilenames: [],
    primarySetlistId: result.primarySetlistId,
    primarySetlistName: result.primarySetlistName,
  };
}

function pickBackup(
  container: HTMLElement,
  file = new File(['{}'], 'receipt-test.json', { type: 'application/json' }),
) {
  const input = container.querySelector(
    '[data-testid="transfer-import-input"]',
  ) as HTMLInputElement;
  Object.defineProperty(input, 'files', {
    value: [file],
    configurable: true,
  });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

async function completeImport(
  container: HTMLElement,
  result: ImportBundleResult,
  onBack: () => void,
): Promise<void> {
  vi.spyOn(bundleService, 'inspectBundle').mockResolvedValue(inspectionFor(result));
  vi.spyOn(bundleService, 'importBundle').mockResolvedValue(result);
  render(<TransferView onBack={onBack} />, container);
  pickBackup(container);

  await vi.waitFor(() => {
    expect(container.querySelector('[data-testid="confirm-import-bundle-btn"]')).not.toBeNull();
  });
  (
    container.querySelector('[data-testid="confirm-import-bundle-btn"]') as HTMLButtonElement
  ).click();

  await vi.waitFor(() => {
    expect(container.querySelector('[data-testid="import-summary"]')).not.toBeNull();
  });
}

describe('TransferView bundle import receipt', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
    activeView.value = 'library';
    selectedSetlistId.value = null;
  });

  it.each([true, false])('ignores a delayed signature (ZIP: %s) after unmount', async (isZip) => {
    const signature = Promise.withResolvers<boolean>();
    const readSignature = vi.spyOn(zipBackup, 'isZipBackup').mockReturnValue(signature.promise);
    const select = vi.spyOn(productionRestore, 'selectRestoreBundle').mockResolvedValue(undefined);
    const inspect = vi.spyOn(bundleService, 'inspectBundle');
    const file = new File([], 'late.gigbundle');
    render(<TransferView />, container);
    pickBackup(container, file);
    expect(readSignature).toHaveBeenCalledWith(file);

    render(null, container);
    signature.resolve(isZip);
    await signature.promise;
    expect(select).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
  });

  it.each(['success', 'error'])(
    'ignores superseded signature %s without clearing the newer pending check',
    async (outcome) => {
      const first = Promise.withResolvers<boolean>();
      const second = Promise.withResolvers<boolean>();
      const readSignature = vi
        .spyOn(zipBackup, 'isZipBackup')
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      const select = vi
        .spyOn(productionRestore, 'selectRestoreBundle')
        .mockResolvedValue(undefined);
      render(<TransferView />, container);
      const picker = container.querySelector('[data-testid="transfer-import-dropzone"]');
      pickBackup(container, new File([], 'first.gigbundle'));
      await vi.waitFor(() => expect(picker?.getAttribute('aria-disabled')).toBe('true'));
      const latest = new File([], 'latest.gigbundle');
      pickBackup(container, latest);
      expect(readSignature).toHaveBeenLastCalledWith(latest);

      if (outcome === 'success') first.resolve(true);
      else first.reject(new Error('Stale signature failed'));
      await first.promise.catch(() => undefined);
      expect(select).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain('Stale signature failed');
      expect(picker?.getAttribute('aria-disabled')).toBe('true');

      second.resolve(true);
      await vi.waitFor(() => expect(picker?.getAttribute('aria-disabled')).toBe('false'));
      expect(select).toHaveBeenCalledExactlyOnceWith(latest, 'transfer');
    },
  );

  it('keeps the picker and legacy confirm labels stable through deferred progress', async () => {
    const result: ImportBundleResult = {
      importedBlobs: 0,
      skippedBlobs: 0,
      mergedEntities: 1,
      bundleKind: 'full-backup',
      bundleLabel: 'Test library',
      missingPdfCount: 0,
    };
    const inspection = Promise.withResolvers<BundleInspection>();
    const imported = Promise.withResolvers<ImportBundleResult>();
    vi.spyOn(bundleService, 'inspectBundle').mockReturnValue(inspection.promise);
    const importSpy = vi.spyOn(bundleService, 'importBundle').mockReturnValue(imported.promise);
    render(<TransferView />, container);
    const picker = container.querySelector('[data-testid="transfer-import-dropzone"]');
    const title = picker?.querySelector('[data-testid="transfer-import-status"]');
    const pickerTitle = title?.textContent;
    expect(pickerTitle).toContain('click to browse');
    const pickerStatus = picker?.nextElementSibling;
    expect(pickerStatus?.getAttribute('role')).toBe('status');
    expect(pickerStatus?.textContent).toBe('');

    pickBackup(container);
    await vi.waitFor(() => expect(pickerStatus?.textContent).toBe('Inspecting bundle...'));
    expect(title?.textContent).toBe(pickerTitle);
    expect(picker?.getAttribute('aria-disabled')).toBe('true');
    inspection.resolve(inspectionFor(result));
    const confirm = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="confirm-import-bundle-btn"]');
    await vi.waitFor(() => expect(confirm()?.textContent).toBe('Import Full Backup'));
    const preview = container.querySelector('[data-testid="bundle-import-preview"]');
    const previewStatus = preview?.querySelector('[role="status"]');
    expect(previewStatus?.textContent).toBe('');
    confirm()?.click();
    await vi.waitFor(() => expect(previewStatus?.textContent).toBe('Reading backup file...'));
    expect(confirm()?.disabled).toBe(true);
    expect(
      preview?.querySelector<HTMLButtonElement>('[data-testid="bundle-preview-cancel-btn"]')
        ?.disabled,
    ).toBe(true);

    const progress = 'Reconnecting to local database...';
    importSpy.mock.calls[0][1]?.onProgress?.(progress);
    await vi.waitFor(() => expect(previewStatus?.textContent).toBe(progress));
    expect(confirm()?.textContent).toBe('Import Full Backup');
    expect(title?.textContent).toBe(pickerTitle);
    expect(pickerStatus?.textContent).toBe('');
    expect(picker?.textContent).not.toContain(progress);

    imported.resolve(result);
    await vi.waitFor(() =>
      expect(container.querySelector('[data-testid="import-summary"]')).not.toBeNull(),
    );
    expect(picker?.getAttribute('aria-disabled')).toBe('false');
  });

  it('preserves import-summary and offers Back to Library instead of Open Setlist for a full backup', async () => {
    const onBack = vi.fn();
    await completeImport(
      container,
      {
        importedBlobs: 0,
        skippedBlobs: 0,
        writtenPdfCount: 4,
        skippedPdfCount: 2,
        mergedEntities: 20,
        missingPdfCount: 0,
        bundleKind: 'full-backup',
        bundleLabel: 'Full Library',
        primarySetlistId: 'setlist-from-full-backup',
      },
      onBack,
    );

    const receipt = container.querySelector('[data-testid="import-summary"]');
    expect(receipt?.querySelector('h3')?.textContent).toBe('Full Library backup imported');
    expect(receipt?.querySelector('[data-testid="transfer-open-setlist-btn"]')).toBeNull();
    expect(receipt?.querySelector('[data-testid="missing-pdf-warning"]')).toBeNull();

    const backButton = receipt?.querySelector(
      '[data-testid="transfer-import-back-btn"]',
    ) as HTMLButtonElement;
    expect(backButton.textContent).toContain('Back to Library');
    backButton.click();
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('preserves scoped Open Setlist and shows conditional missing-PDF guidance', async () => {
    const onBack = vi.fn();
    await completeImport(
      container,
      {
        importedBlobs: 0,
        skippedBlobs: 1,
        writtenPdfCount: 0,
        skippedPdfCount: 1,
        mergedEntities: 2,
        missingPdfCount: 1,
        bundleKind: 'setlist-sync',
        bundleLabel: 'Saturday Quartet',
        primarySetlistId: 'setlist-saturday',
      },
      onBack,
    );

    const receipt = container.querySelector('[data-testid="import-summary"]');
    expect(receipt?.querySelector('[data-testid="transfer-import-back-btn"]')).toBeNull();
    expect(receipt?.querySelector('[data-testid="missing-pdf-warning"]')?.textContent).toContain(
      '1 referenced PDF is not stored on this device.',
    );

    const openButton = receipt?.querySelector(
      '[data-testid="transfer-open-setlist-btn"]',
    ) as HTMLButtonElement;
    expect(openButton.textContent).toContain('Open Setlist');
    openButton.click();
    expect(activeView.value).toBe('setlist');
    expect(selectedSetlistId.value).toBe('setlist-saturday');
    expect(onBack).not.toHaveBeenCalled();
  });
});
