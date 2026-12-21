import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BundleInspection } from '../services/bundleService';
import * as bundleService from '../services/bundleService';
import { TransferView } from '../views/TransferView';
import { ImportModal } from './ImportModal';
import { OnboardingGuide } from './OnboardingGuide';

const selectRestoreBundle = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../state/productionRestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state/productionRestore')>();
  return { ...actual, USE_PRODUCTION_RESTORE: false, selectRestoreBundle };
});

const inspection: BundleInspection = {
  bundleKind: 'full-backup',
  isLegacyInferred: false,
  bundleLabel: 'Legacy Routed Library',
  scope: 'full',
  exportedAt: 0,
  includesPdfBlobs: false,
  counts: {
    projects: 0,
    books: 0,
    songs: 0,
    charts: 0,
    chordCharts: 0,
    setlists: 0,
    pdfFiles: 0,
    audioTracks: 0,
    annotations: 0,
  },
  embeddedBlobCount: 0,
  embeddedBlobBytes: 0,
  matchedLocalPdfCount: 0,
  missingLocalPdfFilenames: [],
};

let container: HTMLDivElement;

const zipFile = (name: string) => new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], name);

function pick(testId: string, file: File) {
  const input = container.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement | null;
  if (!input) throw new Error(`Missing input ${testId}`);
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

beforeEach(() => {
  selectRestoreBundle.mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  render(null, container);
  container.remove();
  vi.restoreAllMocks();
});

describe('QA and rollback build routing', () => {
  it('rejects unsupported extensions on dedicated backup inputs without legacy fallback', async () => {
    const inspectSpy = vi.spyOn(bundleService, 'inspectBundle').mockResolvedValue(inspection);
    const importSpy = vi.spyOn(bundleService, 'importBundle').mockResolvedValue({
      importedBlobs: 0,
      skippedBlobs: 0,
      mergedEntities: 0,
      missingPdfCount: 0,
      bundleKind: 'full-backup',
      bundleLabel: 'Legacy Routed Library',
    });

    render(<TransferView />, container);
    pick('transfer-import-input', zipFile('backup.zip'));
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Only .gigbundle or .json backup files'),
    );
    expect(selectRestoreBundle).not.toHaveBeenCalled();
    expect(inspectSpy).not.toHaveBeenCalled();
    expect(importSpy).not.toHaveBeenCalled();
    render(null, container);

    render(<OnboardingGuide variant="inline" />, container);
    pick('onboarding-restore-input', zipFile('backup.zip'));
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Only .gigbundle or .json backup files'),
    );
    expect(selectRestoreBundle).not.toHaveBeenCalled();
    expect(importSpy).not.toHaveBeenCalled();
  });

  it('keeps ordinary ZIP imports on the legacy path in non-production builds', async () => {
    const inspectSpy = vi.spyOn(bundleService, 'inspectBundle').mockResolvedValue(inspection);
    const importSpy = vi.spyOn(bundleService, 'importBundle').mockResolvedValue({
      importedBlobs: 0,
      skippedBlobs: 0,
      mergedEntities: 1,
      missingPdfCount: 0,
      bundleKind: 'full-backup',
      bundleLabel: 'Legacy Routed Library',
    });

    const libraryZip = zipFile('renamed-library.json');
    render(<ImportModal open defaultProjectId={null} onClose={() => {}} />, container);
    pick('import-file-input', libraryZip);
    await vi.waitFor(() => expect(inspectSpy).toHaveBeenCalledWith(libraryZip, expect.anything()));
    expect(selectRestoreBundle).not.toHaveBeenCalled();
    render(null, container);

    inspectSpy.mockClear();
    const transferZip = zipFile('renamed-transfer.json');
    render(<TransferView />, container);
    pick('transfer-import-input', transferZip);
    await vi.waitFor(() => expect(inspectSpy).toHaveBeenCalledWith(transferZip, expect.anything()));
    expect(selectRestoreBundle).not.toHaveBeenCalled();
    render(null, container);

    const onboardingZip = zipFile('renamed-onboarding.json');
    render(<OnboardingGuide variant="inline" />, container);
    pick('onboarding-restore-input', onboardingZip);
    await vi.waitFor(() =>
      expect(importSpy).toHaveBeenCalledWith(onboardingZip, expect.anything()),
    );
    expect(selectRestoreBundle).not.toHaveBeenCalled();
  });
});
