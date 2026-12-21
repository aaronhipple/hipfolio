import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BundleInspection, ImportBundleResult } from '../services/bundleService';
import * as bundleService from '../services/bundleService';
import { activeView, selectedSetlistId } from '../state/appState';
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

async function completeImport(
  container: HTMLElement,
  result: ImportBundleResult,
  onBack: () => void,
): Promise<void> {
  vi.spyOn(bundleService, 'inspectBundle').mockResolvedValue(inspectionFor(result));
  vi.spyOn(bundleService, 'importBundle').mockResolvedValue(result);
  render(<TransferView onBack={onBack} />, container);

  const input = container.querySelector(
    '[data-testid="transfer-import-input"]',
  ) as HTMLInputElement;
  Object.defineProperty(input, 'files', {
    value: [new File(['{}'], 'receipt-test.json', { type: 'application/json' })],
    configurable: true,
  });
  input.dispatchEvent(new Event('change', { bubbles: true }));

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
