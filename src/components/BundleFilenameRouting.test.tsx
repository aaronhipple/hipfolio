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
  return { ...actual, selectRestoreBundle };
});

const inspection: BundleInspection = {
  bundleKind: 'full-backup',
  isLegacyInferred: false,
  bundleLabel: 'Routed Library',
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

const importResult = {
  importedBlobs: 0,
  skippedBlobs: 0,
  mergedEntities: 1,
  missingPdfCount: 0,
  bundleKind: 'full-backup' as const,
  bundleLabel: 'Routed Library',
};

let container: HTMLDivElement;

const zipFile = (name: string) => new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], name);

const unreadableFile = (name: string) => {
  const file = new File([new Uint8Array([0x50, 0x4b])], name);
  Object.defineProperty(file, 'slice', {
    configurable: true,
    value: () => {
      throw new Error('disk read failed');
    },
  });
  return file;
};

function pick(testId: string, file: File) {
  const input = container.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement | null;
  if (!input) throw new Error(`Missing input ${testId}`);
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

beforeEach(() => {
  selectRestoreBundle.mockClear();
  selectRestoreBundle.mockResolvedValue(undefined);
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  render(null, container);
  container.remove();
  vi.restoreAllMocks();
});

describe('bundle filename routing by bounded signature', () => {
  it('routes a ZIP named .json to the production writer in Library, Transfer, and Onboarding', async () => {
    const inspectSpy = vi.spyOn(bundleService, 'inspectBundle').mockResolvedValue(inspection);
    const importSpy = vi.spyOn(bundleService, 'importBundle').mockResolvedValue(importResult);

    const libraryZip = zipFile('renamed-library.json');
    render(<ImportModal open defaultProjectId={null} onClose={() => {}} />, container);
    pick('import-file-input', libraryZip);
    await vi.waitFor(() =>
      expect(selectRestoreBundle).toHaveBeenCalledWith(libraryZip, 'library-import', undefined),
    );
    expect(inspectSpy).not.toHaveBeenCalled();
    render(null, container);

    selectRestoreBundle.mockClear();
    const transferZip = zipFile('renamed-transfer.json');
    render(<TransferView />, container);
    pick('transfer-import-input', transferZip);
    await vi.waitFor(() =>
      expect(selectRestoreBundle).toHaveBeenCalledWith(transferZip, 'transfer'),
    );
    expect(inspectSpy).not.toHaveBeenCalled();
    render(null, container);

    selectRestoreBundle.mockClear();
    const onboardingZip = zipFile('renamed-onboarding.json');
    render(<OnboardingGuide variant="inline" />, container);
    pick('onboarding-restore-input', onboardingZip);
    await vi.waitFor(() =>
      expect(selectRestoreBundle).toHaveBeenCalledWith(onboardingZip, 'onboarding'),
    );
    expect(importSpy).not.toHaveBeenCalled();
  });

  it('routes actual JSON named .gigbundle through the legacy JSON path', async () => {
    const json = JSON.stringify({
      schemaVersion: 1,
      exportedAt: 1,
      scope: 'full',
      projects: [],
      books: [],
      pdfFiles: [],
      songs: [],
      charts: [],
      setlists: [],
      audioTracks: [],
      annotations: [],
    });
    const inspectSpy = vi.spyOn(bundleService, 'inspectBundle').mockResolvedValue(inspection);
    const importSpy = vi.spyOn(bundleService, 'importBundle').mockResolvedValue(importResult);

    const libraryJson = new File([json], 'actual-json.gigbundle');
    render(<ImportModal open defaultProjectId={null} onClose={() => {}} />, container);
    pick('import-file-input', libraryJson);
    await vi.waitFor(() => expect(inspectSpy).toHaveBeenCalledWith(libraryJson, expect.anything()));
    expect(selectRestoreBundle).not.toHaveBeenCalled();
    render(null, container);

    inspectSpy.mockClear();
    const transferJson = new File([json], 'actual-json-transfer.gigbundle');
    render(<TransferView />, container);
    pick('transfer-import-input', transferJson);
    await vi.waitFor(() =>
      expect(inspectSpy).toHaveBeenCalledWith(transferJson, expect.anything()),
    );
    expect(selectRestoreBundle).not.toHaveBeenCalled();
    render(null, container);

    inspectSpy.mockRestore();
    const onboardingJson = new File([json], 'actual-json-onboarding.gigbundle');
    render(<OnboardingGuide variant="inline" />, container);
    pick('onboarding-restore-input', onboardingJson);
    await vi.waitFor(() =>
      expect(importSpy).toHaveBeenCalledWith(onboardingJson, expect.anything()),
    );
    expect(selectRestoreBundle).not.toHaveBeenCalled();
  });

  it('rejects unsupported extensions at dedicated Transfer and Onboarding backup inputs', async () => {
    const inspectSpy = vi.spyOn(bundleService, 'inspectBundle').mockResolvedValue(inspection);
    const importSpy = vi.spyOn(bundleService, 'importBundle').mockResolvedValue(importResult);

    const transferZip = zipFile('backup.zip');
    render(<TransferView />, container);
    pick('transfer-import-input', transferZip);
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Only .gigbundle or .json backup files'),
    );
    expect(container.textContent).toContain('backup.zip');
    expect(selectRestoreBundle).not.toHaveBeenCalled();
    expect(inspectSpy).not.toHaveBeenCalled();
    expect(importSpy).not.toHaveBeenCalled();
    render(null, container);

    const onboardingZip = zipFile('backup.zip');
    render(<OnboardingGuide variant="inline" />, container);
    pick('onboarding-restore-input', onboardingZip);
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Only .gigbundle or .json backup files'),
    );
    expect(container.textContent).toContain('backup.zip');
    expect(selectRestoreBundle).not.toHaveBeenCalled();
    expect(inspectSpy).not.toHaveBeenCalled();
    expect(importSpy).not.toHaveBeenCalled();
  });

  it('shows UI feedback when the signature read fails and does not fall back', async () => {
    const inspectSpy = vi.spyOn(bundleService, 'inspectBundle').mockResolvedValue(inspection);
    const importSpy = vi.spyOn(bundleService, 'importBundle').mockResolvedValue(importResult);

    render(<ImportModal open defaultProjectId={null} onClose={() => {}} />, container);
    pick('import-file-input', unreadableFile('broken-library.json'));
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Could not read the selected file'),
    );
    expect(selectRestoreBundle).not.toHaveBeenCalled();
    expect(inspectSpy).not.toHaveBeenCalled();
    render(null, container);

    render(<TransferView />, container);
    pick('transfer-import-input', unreadableFile('broken-transfer.json'));
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Could not read the selected file'),
    );
    expect(selectRestoreBundle).not.toHaveBeenCalled();
    expect(inspectSpy).not.toHaveBeenCalled();
    render(null, container);

    render(<OnboardingGuide variant="inline" />, container);
    pick('onboarding-restore-input', unreadableFile('broken-onboarding.json'));
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Could not read the selected file'),
    );
    expect(selectRestoreBundle).not.toHaveBeenCalled();
    expect(importSpy).not.toHaveBeenCalled();
  });
});
