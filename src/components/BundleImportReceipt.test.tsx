import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportBundleResult } from '../services/bundleService';
import { BundleImportReceipt } from './BundleImportReceipt';

function normalizedText(element: Element | null | undefined): string {
  return element?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

function buttonLabels(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('button')).map((button) => normalizedText(button));
}

function clickButton(container: HTMLElement, label: string): void {
  const button = Array.from(container.querySelectorAll('button')).find(
    (candidate) => normalizedText(candidate) === label,
  );
  expect(button, `Expected a ${label} button`).toBeDefined();
  button?.click();
}

describe('BundleImportReceipt', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    render(null, container);
    container.remove();
  });

  it('renders compact PDF-specific full-backup totals and only a Back to Library action', () => {
    const onDone = vi.fn();
    const onOpenSetlist = vi.fn();
    const result: ImportBundleResult = {
      importedBlobs: 9_999,
      skippedBlobs: 9_998,
      writtenPdfCount: 1_234,
      skippedPdfCount: 56,
      mergedEntities: 12_000,
      missingPdfCount: 0,
      bundleKind: 'full-backup',
      bundleLabel: 'Full Library',
      primarySetlistId: 'setlist-from-full-backup',
    };

    render(
      <BundleImportReceipt
        result={result}
        testId="import-summary"
        onDone={onDone}
        doneLabel="Back to Library"
        onOpenSetlist={onOpenSetlist}
        openSetlistTestId="transfer-open-setlist-btn"
      />,
      container,
    );

    const receipt = container.querySelector('[data-testid="import-summary"]');
    expect(receipt).not.toBeNull();
    expect(normalizedText(receipt?.querySelector('h3'))).toBe('Full Library backup imported');
    expect(
      Array.from(receipt?.querySelectorAll('li') ?? []).map((item) => normalizedText(item)),
    ).toEqual(['1,234 PDFs written', '56 PDFs skipped', '12,000 records merged']);
    expect(
      receipt?.querySelector('[class*="statBox"], [class*="summaryStats"], [class*="summaryGrid"]'),
    ).toBeNull();
    expect(receipt?.querySelector('[data-testid="missing-pdf-warning"]')).toBeNull();
    expect(receipt?.querySelector('[data-testid="transfer-open-setlist-btn"]')).toBeNull();
    expect(buttonLabels(receipt as HTMLElement)).toEqual(['Back to Library']);

    clickButton(receipt as HTMLElement, 'Back to Library');
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onOpenSetlist).not.toHaveBeenCalled();
  });

  it('keeps Done and Open Setlist for a scoped import and separates missing-PDF guidance', () => {
    const onDone = vi.fn();
    const onOpenSetlist = vi.fn();
    const result: ImportBundleResult = {
      importedBlobs: 1,
      skippedBlobs: 2,
      writtenPdfCount: 1,
      skippedPdfCount: 2,
      mergedEntities: 3,
      missingPdfCount: 2,
      bundleKind: 'setlist-sync',
      bundleLabel: 'Saturday Quartet',
      primarySetlistId: 'setlist-saturday',
    };

    render(
      <BundleImportReceipt
        result={result}
        testId="bundle-import-summary"
        onDone={onDone}
        doneTestId="bundle-import-done-btn"
        onOpenSetlist={onOpenSetlist}
        openSetlistTestId="bundle-open-setlist-btn"
      />,
      container,
    );

    const receipt = container.querySelector('[data-testid="bundle-import-summary"]');
    expect(normalizedText(receipt?.querySelector('h3'))).toBe('Setlist Sync imported');
    expect(normalizedText(receipt?.querySelector('[class*="bundleLabel"]'))).toBe(
      'Saturday Quartet',
    );
    expect(
      Array.from(receipt?.querySelectorAll('li') ?? []).map((item) => normalizedText(item)),
    ).toEqual(['1 PDF written', '2 PDFs skipped', '3 records merged']);

    const warning = receipt?.querySelector('[data-testid="missing-pdf-warning"]');
    expect(normalizedText(warning)).toBe(
      '2 referenced PDFs are not stored on this device. Import a .gigbundle with the missing PDFs, or link the scans in Library to view them.',
    );
    expect(warning?.compareDocumentPosition(receipt?.querySelector('ul') as Node)).toBe(
      Node.DOCUMENT_POSITION_PRECEDING,
    );
    expect(buttonLabels(receipt as HTMLElement)).toEqual(['Done', 'Open Setlist']);

    clickButton(receipt as HTMLElement, 'Open Setlist');
    expect(onOpenSetlist).toHaveBeenCalledWith('setlist-saturday');
    clickButton(receipt as HTMLElement, 'Done');
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('uses accurate singular and legacy blob wording when PDF-specific counts are unavailable', () => {
    const result: ImportBundleResult = {
      importedBlobs: 1,
      skippedBlobs: 0,
      mergedEntities: 1,
      missingPdfCount: 1,
      bundleKind: 'project',
      bundleLabel: 'Weekend Project',
    };

    render(
      <BundleImportReceipt result={result} testId="bundle-import-summary" onDone={vi.fn()} />,
      container,
    );

    const receipt = container.querySelector('[data-testid="bundle-import-summary"]');
    expect(
      Array.from(receipt?.querySelectorAll('li') ?? []).map((item) => normalizedText(item)),
    ).toEqual(['1 blob written', '0 blobs skipped', '1 record merged']);
    expect(normalizedText(receipt?.querySelector('[data-testid="missing-pdf-warning"]'))).toContain(
      '1 referenced PDF is not stored on this device.',
    );
    expect(buttonLabels(receipt as HTMLElement)).toEqual(['Done']);
  });
});
