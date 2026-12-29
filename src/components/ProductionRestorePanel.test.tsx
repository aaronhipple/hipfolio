import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BundleInspection } from '../services/bundleService';
import * as bundleService from '../services/bundleService';
import type { ExperimentalRestoreStatus } from '../services/restore/resumableRestore';
import { activeView, selectedSetlistId, setlistsSignal } from '../state/appState';
import {
  cancelRestoreSelection,
  checkRestoreStatus,
  confirmRestore,
  productionRestoreView,
  selectRestoreBundle,
} from '../state/productionRestore';
import { TransferView } from '../views/TransferView';
import { ImportModal } from './ImportModal';
import { OnboardingGuide } from './OnboardingGuide';

const engine = vi.hoisted(() => ({
  inspect: vi.fn(),
  status: vi.fn(),
  start: vi.fn(),
  startDirect: vi.fn(),
  resume: vi.fn(),
  refresh: vi.fn(),
  discard: vi.fn(),
  peek: vi.fn(),
}));
vi.mock('../services/restore/resumableRestore', () => ({ productionBundleRestore: engine }));

const inspection: BundleInspection = {
  bundleKind: 'full-backup',
  isLegacyInferred: false,
  bundleLabel: 'Festival Library',
  scope: 'full',
  exportedAt: 0,
  includesPdfBlobs: true,
  counts: {
    projects: 0,
    books: 0,
    songs: 1,
    charts: 1,
    chordCharts: 0,
    setlists: 0,
    pdfFiles: 1,
    audioTracks: 0,
    annotations: 0,
  },
  embeddedBlobCount: 1,
  embeddedBlobBytes: 12,
  matchedLocalPdfCount: 0,
  missingLocalPdfFilenames: [],
};

type SessionStatus = ExperimentalRestoreStatus & { sessionToken?: string };
const complete: SessionStatus = {
  phase: 'published',
  total: 1,
  verified: 1,
  written: 1,
  reused: 0,
};
const paused: SessionStatus = {
  ...complete,
  phase: 'paused',
  verified: 0,
  written: 0,
  sessionToken: 'session-a',
};

let container: HTMLDivElement;
let backup: File;
const byId = <T extends Element = HTMLElement>(id: string) =>
  container.querySelector<T>(`[data-testid="${id}"]`);
const button = (id: string) => byId<HTMLButtonElement>(id);
const actionButton = (text: string) =>
  Array.from(container.querySelectorAll('button')).find((el) => el.textContent === text);
const pick = (id: string, file: File) => {
  const input = byId<HTMLInputElement>(id);
  if (!input) throw new Error(`Missing file input: ${id}`);
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
};

beforeEach(async () => {
  vi.resetAllMocks();
  setlistsSignal.value = [];
  activeView.value = 'library';
  selectedSetlistId.value = null;
  engine.status.mockResolvedValue(null);
  engine.inspect.mockImplementation(async (file: File) => ({ filename: file.name, inspection }));
  engine.start.mockResolvedValue(complete);
  engine.startDirect.mockResolvedValue(complete);
  container = document.createElement('div');
  document.body.append(container);
  backup = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'festival.GIGBUNDLE');
  await checkRestoreStatus();
});

afterEach(() => {
  render(null, container);
  container.remove();
  setlistsSignal.value = [];
  activeView.value = 'library';
  selectedSetlistId.value = null;
  vi.restoreAllMocks();
});

describe('production backup restore entry points', () => {
  it('restores directly from Onboarding without a separate confirmation', async () => {
    render(<OnboardingGuide variant="inline" />, container);
    pick('onboarding-restore-input', backup);
    await vi.waitFor(() => expect(byId('onboarding-restore-done')).not.toBeNull());
    expect(engine.startDirect).toHaveBeenCalledOnce();
    expect(engine.startDirect).toHaveBeenCalledWith(backup, 'onboarding', expect.any(AbortSignal));
    expect(engine.inspect).not.toHaveBeenCalled();
    expect(byId('bundle-import-preview')).toBeNull();
    expect(byId('restore-source-input')).toBeNull();
  });

  it('uses one Transfer preview and one live status through deferred restore phases', async () => {
    const inspecting = Promise.withResolvers<{ filename: string; inspection: BundleInspection }>();
    const restoring = Promise.withResolvers<SessionStatus>();
    engine.inspect.mockReturnValueOnce(inspecting.promise);
    engine.start.mockReturnValueOnce(restoring.promise);
    render(<TransferView />, container);
    const picker = byId('transfer-import-dropzone');
    const pickerTitle = byId('transfer-import-status')?.textContent;
    const pickerStatus = picker?.nextElementSibling;
    pick('transfer-import-input', backup);
    await vi.waitFor(() =>
      expect(byId('restore-progress')?.textContent).toBe('Inspecting bundle…'),
    );
    expect(picker?.getAttribute('aria-disabled')).toBe('true');
    expect(pickerStatus?.textContent).toBe('');
    expect(byId('transfer-import-status')?.textContent).toBe(pickerTitle);

    inspecting.resolve({ filename: backup.name, inspection });
    await vi.waitFor(() =>
      expect(byId('bundle-preview-label')?.textContent).toBe('Festival Library'),
    );
    expect(engine.inspect).toHaveBeenCalledWith(backup, 'transfer');
    expect(engine.start).not.toHaveBeenCalled();
    button('confirm-import-bundle-btn')?.click();
    await vi.waitFor(() => expect(byId('restore-progress')?.textContent).toBe('Restoring backup…'));
    const status = byId('restore-progress');
    const pause = button('restore-pause-btn');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.nextElementSibling?.contains(pause)).toBe(true);

    engine.peek.mockReturnValue({ ...paused, phase: 'prepared', total: 250, verified: 9 });
    await vi.waitFor(() => expect(status?.textContent).toContain('9 of 250 files verified.'));
    engine.peek.mockReturnValue({
      ...complete,
      phase: 'publishing',
      total: 250,
      verified: 250,
      progress: { phase: 'staging', next: 900, total: 999 },
    } satisfies SessionStatus);
    await vi.waitFor(() => expect(status?.textContent).toContain('900 of 999 changes staged.'));
    expect(status?.textContent).toContain('Publishing library…');
    expect(status?.textContent).toContain('250 of 250 files verified.');
    expect(byId('restore-progress')).toBe(status);
    expect(button('restore-pause-btn')).toBe(pause);
    expect(pickerStatus?.textContent).toBe('');
    expect(byId('transfer-import-status')?.textContent).toBe(pickerTitle);

    restoring.resolve(complete);
    await vi.waitFor(() => expect(byId('import-summary')).not.toBeNull());
    expect(engine.start).toHaveBeenCalledWith(
      await engine.inspect.mock.results[0].value,
      expect.any(AbortSignal),
    );
    expect(engine.start).toHaveBeenCalledOnce();
    expect(engine.resume).not.toHaveBeenCalled();
    expect(engine.refresh).not.toHaveBeenCalled();
  });

  it.each(['paused', 'uncertain'] as const)(
    'replaces an open preview with restore controls when status becomes %s',
    async (status) => {
      render(<TransferView />, container);
      pick('transfer-import-input', backup);
      await vi.waitFor(() => expect(button('confirm-import-bundle-btn')).not.toBeNull());

      if (status === 'paused') engine.status.mockResolvedValue(paused);
      else engine.status.mockRejectedValue(new Error('Status unavailable'));
      await checkRestoreStatus();
      await confirmRestore('transfer');
      await vi.waitFor(() =>
        expect(
          actionButton(status === 'paused' ? 'Resume Restore' : 'Check Status Again'),
        ).toBeDefined(),
      );
      expect(button('confirm-import-bundle-btn')).toBeNull();
      expect(container.textContent).toContain(`before using ${backup.name}`);
      expect(actionButton('Use Selected Backup')).toBeUndefined();
      expect(engine.start).not.toHaveBeenCalled();

      engine.status.mockResolvedValue(null);
      await checkRestoreStatus();
      await vi.waitFor(() => expect(actionButton('Use Selected Backup')).toBeDefined());
      expect(button('confirm-import-bundle-btn')).toBeNull();
      actionButton('Use Selected Backup')?.click();
      await vi.waitFor(() => expect(button('confirm-import-bundle-btn')).not.toBeNull());
      expect(engine.inspect).toHaveBeenNthCalledWith(2, backup, 'transfer');
      expect(engine.start).not.toHaveBeenCalled();
      cancelRestoreSelection('transfer');
    },
  );

  it('uses the Library picker and ordinary confirmation for a .gigbundle', async () => {
    render(<ImportModal open defaultProjectId={null} onClose={() => {}} />, container);
    pick('import-file-input', backup);
    await vi.waitFor(() => expect(byId('bundle-import-preview')).not.toBeNull());
    expect(engine.inspect).toHaveBeenCalledWith(backup, 'library-import');
    expect(engine.start).not.toHaveBeenCalled();
    button('bundle-preview-confirm-btn')?.click();
    await vi.waitFor(() => expect(byId('bundle-import-summary')).not.toBeNull());
    expect(engine.start).toHaveBeenCalledOnce();
    expect(byId('restore-source-input')).toBeNull();
  });

  it('shows a newly shared file instead of an in-flight local preview', async () => {
    let finishInspection: (preview: { filename: string; inspection: BundleInspection }) => void =
      () => {};
    engine.inspect.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishInspection = resolve;
        }),
    );
    const onClose = () => {};
    render(<ImportModal open defaultProjectId={null} onClose={onClose} />, container);
    pick('import-file-input', backup);
    await vi.waitFor(() => expect(engine.inspect).toHaveBeenCalledOnce());

    const shared = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'shared.gigbundle');
    const consumed = vi.fn();
    render(
      <ImportModal
        open
        defaultProjectId={null}
        onClose={onClose}
        initialFiles={[shared]}
        onInitialConsumed={consumed}
      />,
      container,
    );
    await vi.waitFor(() => expect(consumed).toHaveBeenCalled());
    finishInspection({ filename: backup.name, inspection });
    await vi.waitFor(() =>
      expect(byId('bundle-import-preview')?.textContent).toContain(shared.name),
    );
    expect(engine.inspect).toHaveBeenLastCalledWith(shared, 'library-import');
    expect(engine.start).not.toHaveBeenCalled();
  });

  it('prioritizes a shared file in Library without silently replacing a saved restore', async () => {
    engine.status.mockResolvedValue(paused);
    const onInitialConsumed = vi.fn();
    render(
      <ImportModal
        open
        defaultProjectId={null}
        onClose={() => {}}
        initialFiles={[backup]}
        onInitialConsumed={onInitialConsumed}
      />,
      container,
    );
    await vi.waitFor(() => expect(button('restore-resume-btn')).not.toBeNull());
    expect(onInitialConsumed).toHaveBeenCalled();
    expect(engine.inspect).not.toHaveBeenCalled();
    expect(engine.start).not.toHaveBeenCalled();
    expect(engine.discard).not.toHaveBeenCalled();

    Array.from(container.querySelectorAll('button'))
      .find((el) => el.textContent === 'Discard Saved Restore…')
      ?.click();
    await vi.waitFor(() => expect(button('restore-discard-btn')).not.toBeNull());
    engine.status.mockResolvedValue(null);
    button('restore-discard-btn')?.click();
    await vi.waitFor(() => expect(engine.discard).toHaveBeenCalledOnce());
    expect(engine.discard).toHaveBeenCalledWith('session-a');
    const useSelected = () =>
      Array.from(container.querySelectorAll('button')).find(
        (el) => el.textContent === 'Use Selected Backup',
      );
    await vi.waitFor(() => expect(useSelected()).toBeDefined());
    useSelected()?.click();
    await vi.waitFor(() => expect(byId('bundle-import-preview')).not.toBeNull());
    expect(engine.inspect).toHaveBeenCalledWith(backup, 'library-import');
    button('bundle-preview-confirm-btn')?.click();
    await vi.waitFor(() => expect(byId('bundle-import-summary')).not.toBeNull());
  });

  it('keeps Transfer restore controls when Library selects and cancels another backup', async () => {
    engine.start.mockImplementation(
      (_preview: unknown, abort: AbortSignal) =>
        new Promise((resolve) => {
          abort.addEventListener(
            'abort',
            () => {
              engine.status.mockResolvedValue(paused);
              resolve(paused);
            },
            { once: true },
          );
        }),
    );
    engine.resume.mockResolvedValue(complete);
    render(<TransferView />, container);
    pick('transfer-import-input', backup);
    await vi.waitFor(() => expect(button('confirm-import-bundle-btn')).not.toBeNull());
    button('confirm-import-bundle-btn')?.click();
    await vi.waitFor(() => expect(engine.start).toHaveBeenCalledOnce());

    const other = new File([Uint8Array.of(0x50, 0x4b, 3, 4)], 'other.gigbundle');
    const onClose = vi.fn();
    const modal = (open: boolean) => (
      <ImportModal open={open} defaultProjectId={null} onClose={onClose} />
    );
    // Leaving Transfer does not leave the running restore behind or reassign its controls.
    render(modal(true), container);
    pick('import-file-input', other);
    await vi.waitFor(() => expect(container.textContent).toContain(`before using ${other.name}`));
    expect(productionRestoreView.value.entry).toBe('transfer');
    expect(productionRestoreView.value.blocked?.entry).toBe('library-import');
    expect(button('restore-pause-btn')).toBeNull();
    container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.click();
    expect(onClose).toHaveBeenCalledOnce();
    render(modal(false), container);
    expect(productionRestoreView.value.blocked).toBeUndefined();

    render(<TransferView />, container);
    await vi.waitFor(() => expect(button('restore-pause-btn')).not.toBeNull());
    button('restore-pause-btn')?.click();
    await vi.waitFor(() => expect(button('restore-resume-btn')).not.toBeNull());
    button('restore-resume-btn')?.click();
    await vi.waitFor(() => expect(byId('import-summary')).not.toBeNull());
    expect(engine.inspect).toHaveBeenCalledExactlyOnceWith(backup, 'transfer');
    expect(engine.resume).toHaveBeenCalledWith(backup, expect.any(AbortSignal));
  });

  it('requires explicit use of a Library selection queued during a Transfer restore', async () => {
    const restoring = Promise.withResolvers<SessionStatus>();
    engine.start.mockReturnValueOnce(restoring.promise);
    await selectRestoreBundle(backup, 'transfer');
    render(<TransferView />, container);
    await vi.waitFor(() => expect(button('confirm-import-bundle-btn')).not.toBeNull());
    button('confirm-import-bundle-btn')?.click();
    await vi.waitFor(() => expect(engine.start).toHaveBeenCalledOnce());

    render(<ImportModal open defaultProjectId={null} onClose={() => {}} />, container);
    const other = new File([Uint8Array.of(0x50, 0x4b, 3, 4)], 'other.gigbundle');
    pick('import-file-input', other);
    await vi.waitFor(() => expect(container.textContent).toContain(`before using ${other.name}`));
    expect(actionButton('Use Selected Backup')).toBeUndefined();
    restoring.resolve(complete);
    await vi.waitFor(() => expect(actionButton('Use Selected Backup')).toBeDefined());
    expect(productionRestoreView.value.entry).toBe('transfer');
    expect(engine.inspect).toHaveBeenCalledExactlyOnceWith(backup, 'transfer');

    actionButton('Use Selected Backup')?.click();
    await vi.waitFor(() =>
      expect(byId('bundle-import-preview')?.textContent).toContain(other.name),
    );
    expect(productionRestoreView.value.entry).toBe('library-import');
    expect(engine.inspect).toHaveBeenLastCalledWith(other, 'library-import');
    expect(engine.start).toHaveBeenCalledOnce();
  });

  it('pauses and continues with the in-memory source without another file selection', async () => {
    engine.start.mockImplementation(
      (_preview: unknown, abort: AbortSignal) =>
        new Promise((resolve) => {
          abort.addEventListener(
            'abort',
            () => {
              engine.status.mockResolvedValue(paused);
              resolve(paused);
            },
            { once: true },
          );
        }),
    );
    engine.resume.mockResolvedValue(complete);
    render(<TransferView />, container);
    pick('transfer-import-input', backup);
    await vi.waitFor(() => expect(button('confirm-import-bundle-btn')).not.toBeNull());
    button('confirm-import-bundle-btn')?.click();
    await vi.waitFor(() => expect(engine.start).toHaveBeenCalledOnce());
    button('restore-pause-btn')?.click();
    await vi.waitFor(() => expect(button('restore-resume-btn')).not.toBeNull());
    expect(byId('restore-source-input')).toBeNull();
    button('restore-resume-btn')?.click();
    await vi.waitFor(() => expect(byId('import-summary')).not.toBeNull());
    expect(engine.resume).toHaveBeenCalledWith(backup, expect.any(AbortSignal));
  });

  it('asks for the original source only after a fileless resume reports it is needed', async () => {
    const original = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'original.gigbundle');
    engine.status.mockResolvedValue(paused);
    engine.resume
      .mockResolvedValueOnce({ ...paused, phase: 'needs-source' })
      .mockResolvedValueOnce(complete);
    render(<TransferView />, container);
    pick('transfer-import-input', backup);
    await vi.waitFor(() => expect(button('restore-resume-btn')).not.toBeNull());
    expect(byId('restore-source-input')).toBeNull();
    button('restore-resume-btn')?.click();
    await vi.waitFor(() => expect(byId('restore-source-input')).not.toBeNull());
    expect(engine.resume).toHaveBeenNthCalledWith(1, undefined, expect.any(AbortSignal));
    pick('restore-source-input', original);
    await vi.waitFor(() => expect(byId('import-summary')).not.toBeNull());
    expect(engine.resume).toHaveBeenNthCalledWith(2, original, expect.any(AbortSignal));
    expect(engine.start).not.toHaveBeenCalled();
  });

  it('renders quota failure distinctly, keeps the resume path, and allows discard', async () => {
    engine.status.mockResolvedValue({
      ...paused,
      total: 3,
      verified: 1,
      failure: 'quota',
    });
    render(<TransferView />, container);
    pick('transfer-import-input', backup);
    await vi.waitFor(() => expect(byId('restore-failure')).not.toBeNull());
    const failure = byId('restore-failure');
    expect(failure?.getAttribute('data-failure')).toBe('quota');
    expect(failure?.textContent).toContain('Free space on this device');
    expect(failure?.textContent).toContain('1 of 3 files verified.');
    expect(failure?.textContent).not.toContain('PDFs verified');
    expect(button('restore-resume-btn')).not.toBeNull();
    expect(button('restore-discard-btn')).toBeNull();

    actionButton('Discard Saved Restore…')?.click();
    await vi.waitFor(() => expect(button('restore-discard-btn')).not.toBeNull());
    engine.discard.mockResolvedValue(undefined);
    button('restore-discard-btn')?.click();
    await vi.waitFor(() => expect(engine.discard).toHaveBeenCalledOnce());
  });

  it('renders an invalid backup failure without a misleading retry and still allows discard', async () => {
    engine.status.mockResolvedValue({
      ...paused,
      failure: 'invalid-backup',
    });
    render(<TransferView />, container);
    pick('transfer-import-input', backup);
    await vi.waitFor(() => expect(byId('restore-failure')).not.toBeNull());
    const failure = byId('restore-failure');
    expect(failure?.getAttribute('data-failure')).toBe('invalid-backup');
    expect(failure?.textContent).toContain('invalid or corrupted');
    expect(button('restore-resume-btn')).toBeNull();
    expect(button('restore-source-input')).toBeNull();

    actionButton('Discard Saved Restore…')?.click();
    await vi.waitFor(() => expect(button('restore-discard-btn')).not.toBeNull());
    engine.discard.mockResolvedValue(undefined);
    button('restore-discard-btn')?.click();
    await vi.waitFor(() => expect(engine.discard).toHaveBeenCalledOnce());
  });

  it('does not discard a replacement session when status changes before confirmation', async () => {
    engine.status.mockResolvedValue({ ...paused, sessionToken: 'session-a' });
    engine.discard.mockResolvedValue(undefined);
    render(<TransferView />, container);
    pick('transfer-import-input', backup);
    await vi.waitFor(() => expect(actionButton('Discard Saved Restore…')).toBeDefined());
    actionButton('Discard Saved Restore…')?.click();
    await vi.waitFor(() => expect(button('restore-discard-btn')).not.toBeNull());
    const staleDiscard = button('restore-discard-btn');

    engine.status.mockResolvedValue({ ...paused, sessionToken: 'session-b' });
    await checkRestoreStatus();
    await vi.waitFor(() => expect(button('restore-discard-btn')).toBeNull());
    staleDiscard?.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(engine.discard).not.toHaveBeenCalled();

    actionButton('Discard Saved Restore…')?.click();
    await vi.waitFor(() => expect(button('restore-discard-btn')).not.toBeNull());
    button('restore-discard-btn')?.click();
    await vi.waitFor(() => expect(engine.discard).toHaveBeenCalledWith('session-b'));
    expect(engine.discard).toHaveBeenCalledOnce();
  });

  it('renders storage failure distinctly from quota and invalid backup', async () => {
    engine.status.mockResolvedValue({
      ...paused,
      failure: 'storage',
    });
    render(<TransferView />, container);
    pick('transfer-import-input', backup);
    await vi.waitFor(() => expect(byId('restore-failure')).not.toBeNull());
    const failure = byId('restore-failure');
    expect(failure?.getAttribute('data-failure')).toBe('storage');
    expect(failure?.textContent).toContain('Device storage is unavailable');
    expect(failure?.textContent).not.toContain('Free space');
    expect(failure?.textContent).not.toContain('invalid or corrupted');
    expect(button('restore-resume-btn')).not.toBeNull();
    expect(actionButton('Discard Saved Restore…')).toBeDefined();
  });

  it('labels total and verified progress as files and written/reused as PDFs', async () => {
    engine.status.mockResolvedValue({
      phase: 'paused',
      total: 3,
      verified: 2,
      written: 1,
      reused: 1,
    });
    render(<TransferView />, container);
    pick('transfer-import-input', backup);
    await vi.waitFor(() =>
      expect(byId('restore-status')?.textContent).toContain('2 of 3 files verified.'),
    );
    expect(byId('restore-status')?.textContent).not.toContain('PDFs verified');

    engine.status.mockResolvedValue({
      phase: 'published',
      total: 3,
      verified: 3,
      written: 2,
      reused: 1,
      missing: 0,
    });
    await checkRestoreStatus();
    await vi.waitFor(() => expect(byId('import-summary')).not.toBeNull());
    expect(byId('import-summary')?.textContent).toContain('2 PDFs written, 1 PDFs reused.');
  });

  it('uses refresh only after a committed restore, even after an ambiguous action error', async () => {
    const legacyImport = vi.spyOn(bundleService, 'importBundle');
    engine.start.mockImplementation(async () => {
      engine.status.mockResolvedValue({ ...complete, phase: 'refresh-pending' });
      throw new Error('Connection closed before acknowledgement');
    });
    engine.refresh.mockResolvedValue(complete);
    render(<TransferView />, container);
    pick('transfer-import-input', backup);
    await vi.waitFor(() => expect(button('confirm-import-bundle-btn')).not.toBeNull());
    button('confirm-import-bundle-btn')?.click();
    await vi.waitFor(() => expect(button('restore-refresh-btn')).not.toBeNull());
    expect(byId('restore-source-input')).toBeNull();
    expect(button('restore-resume-btn')).toBeNull();
    expect(button('restore-discard-btn')).toBeNull();
    expect(byId('import-summary')).toBeNull();
    button('restore-refresh-btn')?.click();
    await vi.waitFor(() => expect(byId('import-summary')).not.toBeNull());
    expect(engine.refresh).toHaveBeenCalledOnce();
    expect(engine.start).toHaveBeenCalledOnce();
    expect(engine.resume).not.toHaveBeenCalled();
    expect(legacyImport).not.toHaveBeenCalled();
  });

  it('reuses the shared receipt for Library completion with Done and Open Setlist for a restored setlist', async () => {
    const withSetlist: BundleInspection = {
      ...inspection,
      bundleLabel: 'Festival Library',
      primarySetlistId: 'setlist-festival',
      primarySetlistName: 'Festival Set',
    };
    setlistsSignal.value = [
      { id: 'setlist-festival', name: 'Festival Set', items: [], updatedAt: 1 },
    ];
    engine.inspect.mockImplementation(async (file: File) => ({
      filename: file.name,
      inspection: withSetlist,
    }));
    const onClose = vi.fn();
    render(<ImportModal open defaultProjectId={null} onClose={onClose} />, container);
    pick('import-file-input', backup);
    await vi.waitFor(() => expect(byId('bundle-import-preview')).not.toBeNull());
    button('bundle-preview-confirm-btn')?.click();
    await vi.waitFor(() => expect(byId('bundle-import-summary')).not.toBeNull());

    const receipt = byId('bundle-import-summary');
    expect(receipt?.querySelector('h3')?.textContent).toBe('Festival Library restored.');
    expect(byId('bundle-receipt-counts')?.textContent).toContain('1 PDFs written, 0 PDFs reused.');
    expect(receipt?.textContent).not.toContain('skipped');
    expect(receipt?.textContent).not.toContain('merged');
    expect(byId('missing-pdf-warning')).toBeNull();

    button('bundle-open-setlist-btn')?.click();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(activeView.value).toBe('setlist');
    expect(selectedSetlistId.value).toBe('setlist-festival');
    button('bundle-import-done-btn')?.click();
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('shows Back to Library on Transfer completion, hides Open Setlist for a missing setlist, and warns about missing PDFs', async () => {
    const withSetlist: BundleInspection = {
      ...inspection,
      bundleLabel: 'Festival Library',
      primarySetlistId: 'setlist-not-restored',
    };
    engine.inspect.mockImplementation(async (file: File) => ({
      filename: file.name,
      inspection: withSetlist,
    }));
    engine.start.mockResolvedValue({
      ...complete,
      written: 2,
      reused: 1,
      missing: 2,
    });
    const onBack = vi.fn();
    render(<TransferView onBack={onBack} />, container);
    pick('transfer-import-input', backup);
    await vi.waitFor(() => expect(button('confirm-import-bundle-btn')).not.toBeNull());
    button('confirm-import-bundle-btn')?.click();
    await vi.waitFor(() => expect(byId('import-summary')).not.toBeNull());

    const receipt = byId('import-summary');
    expect(receipt?.querySelector('h3')?.textContent).toBe('Festival Library restored.');
    expect(byId('bundle-receipt-counts')?.textContent).toContain('2 PDFs written, 1 PDFs reused.');
    expect(byId('transfer-open-setlist-btn')).toBeNull();
    expect(byId('missing-pdf-warning')?.textContent).toContain(
      '2 referenced PDFs are not stored on this device.',
    );
    button('transfer-import-back-btn')?.click();
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('uses a generic restore title when resuming without in-memory inspection metadata', async () => {
    await selectRestoreBundle(
      new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'reset.gigbundle'),
      'transfer',
    );
    cancelRestoreSelection('transfer');
    engine.inspect.mockClear();
    engine.status.mockResolvedValue(paused);
    engine.resume.mockResolvedValue({ ...complete, written: 0, reused: 1, missing: 0 });
    render(<TransferView />, container);
    pick('transfer-import-input', backup);
    await vi.waitFor(() => expect(button('restore-resume-btn')).not.toBeNull());
    button('restore-resume-btn')?.click();
    await vi.waitFor(() => expect(byId('import-summary')).not.toBeNull());

    const receipt = byId('import-summary');
    expect(receipt?.querySelector('h3')?.textContent).toBe('Backup restored.');
    expect(byId('bundle-receipt-counts')?.textContent).toContain('0 PDFs written, 1 PDFs reused.');
    expect(byId('missing-pdf-warning')).toBeNull();
    expect(byId('transfer-open-setlist-btn')).toBeNull();
  });
});
