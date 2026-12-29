import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, RESTORE_JOURNAL_STATE_KEY } from '../storage/db';
import {
  cancelRestoreSelection,
  canDiscardRestore,
  canResumeRestore,
  checkRestoreStatus,
  confirmRestore,
  discardRestore,
  discoverProductionRestore,
  hasRestoreToReopen,
  productionRestoreView,
  reopenRestoreInLibrary,
  resumeRestore,
  selectRestoreBundle,
  startProductionRestoreDiscovery,
} from './productionRestore';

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

type JournalPhase = 'prepared' | 'paused' | 'needs-source' | 'objects-ready' | 'published';
const ownerId = 'restore-owner';

async function putJournalState(phase: JournalPhase) {
  await db.restoreJournal.put({
    schemaVersion: 1,
    key: RESTORE_JOURNAL_STATE_KEY,
    ownerId,
    fence: 'restore-fence',
    phase,
  });
}

const pausedStatus = {
  phase: 'paused' as const,
  total: 3,
  verified: 1,
  written: 1,
  reused: 0,
  sessionToken: 'session-a',
};

let stopDiscovery: (() => void) | undefined;

beforeEach(async () => {
  vi.resetAllMocks();
  engine.status.mockResolvedValue(null);
  await db.restoreJournal.clear();
  await db.libraryControl.clear();
  await checkRestoreStatus();
  await db.restoreJournal.clear();
  await db.libraryControl.clear();
  vi.clearAllMocks();
});

afterEach(() => {
  stopDiscovery?.();
  stopDiscovery = undefined;
  vi.restoreAllMocks();
});

describe('production restore preflight ownership', () => {
  it.each(['success', 'error'])(
    'reselects immediately after close and ignores late inspection %s',
    async (outcome) => {
      const abandoned = Promise.withResolvers<{ filename: string; inspection: object }>();
      const replacement = Promise.withResolvers<{ filename: string; inspection: object }>();
      engine.inspect
        .mockReturnValueOnce(abandoned.promise)
        .mockReturnValueOnce(replacement.promise);
      const first = new File([], 'first.gigbundle');
      const second = new File([], 'second.gigbundle');
      const oldSelection = selectRestoreBundle(first, 'library-import');
      await vi.waitFor(() => expect(engine.inspect).toHaveBeenCalledWith(first, 'library-import'));

      cancelRestoreSelection('library-import');
      expect(productionRestoreView.value.work).toBeUndefined();
      const newSelection = selectRestoreBundle(second, 'library-import');
      await vi.waitFor(() => expect(engine.inspect).toHaveBeenCalledWith(second, 'library-import'));
      const pending = productionRestoreView.value;

      if (outcome === 'success') abandoned.resolve({ filename: first.name, inspection: {} });
      else abandoned.reject(new Error('Abandoned inspection failed'));
      await oldSelection;
      expect(productionRestoreView.value).toBe(pending);
      expect(engine.status).toHaveBeenCalledTimes(2);

      replacement.resolve({ filename: second.name, inspection: {} });
      await newSelection;
      expect(productionRestoreView.value.preview?.file).toBe(second);
      cancelRestoreSelection('library-import');
    },
  );

  it('ignores a saved status from a closed selection and permits intentional reopen', async () => {
    const status = Promise.withResolvers<typeof pausedStatus>();
    engine.status.mockReturnValueOnce(status.promise);
    const first = new File([], 'first.gigbundle');
    const second = new File([], 'second.gigbundle');
    const oldSelection = selectRestoreBundle(first, 'library-import');
    await vi.waitFor(() => expect(engine.status).toHaveBeenCalledOnce());
    cancelRestoreSelection('library-import');

    engine.status.mockResolvedValue(pausedStatus);
    await selectRestoreBundle(second, 'transfer');
    const queued = productionRestoreView.value.blocked;
    expect(queued).toMatchObject({ file: second, entry: 'transfer' });
    reopenRestoreInLibrary();
    expect(productionRestoreView.value.entry).toBe('library-import');
    expect(productionRestoreView.value.blocked).toBe(queued);
    const reopened = productionRestoreView.value;

    status.resolve({ ...pausedStatus, sessionToken: 'abandoned-session' });
    await oldSelection;
    expect(productionRestoreView.value).toBe(reopened);
    cancelRestoreSelection('transfer');
  });
});

describe('production restore lightweight discovery', () => {
  it('read only the small journal state row and reports genuine pending work', async () => {
    await putJournalState('paused');
    engine.status.mockResolvedValue(pausedStatus);
    const activeReads = vi.spyOn(db.restoreJournal, 'get');
    await discoverProductionRestore();
    expect(productionRestoreView.value.status).toMatchObject({
      phase: 'paused',
      total: 3,
      verified: 1,
    });
    expect(hasRestoreToReopen(productionRestoreView.value)).toBe(true);
    expect(engine.status).toHaveBeenCalledOnce();
    expect(
      activeReads.mock.calls.every((call) => String(call[0]) === RESTORE_JOURNAL_STATE_KEY),
    ).toBe(true);
  });

  it('does not reopen a healthy completed restore on reload', async () => {
    await putJournalState('published');
    engine.status.mockResolvedValue(null);
    await discoverProductionRestore();
    expect(productionRestoreView.value.status).toBeUndefined();
    expect(hasRestoreToReopen(productionRestoreView.value)).toBe(false);
    expect(engine.status).toHaveBeenCalledOnce();

    await putJournalState('published');
    engine.status.mockResolvedValue({
      phase: 'published',
      total: 2,
      verified: 2,
      written: 2,
      reused: 0,
    });
    await discoverProductionRestore();
    expect(productionRestoreView.value.status?.phase).toBe('published');
    expect(hasRestoreToReopen(productionRestoreView.value)).toBe(false);
  });

  it('refreshes from journal state changes across contexts without polling control writes', async () => {
    stopDiscovery = startProductionRestoreDiscovery();
    await vi.waitFor(() => expect(engine.status).not.toHaveBeenCalled());

    await putJournalState('paused');
    engine.status.mockResolvedValue(pausedStatus);
    await vi.waitFor(() =>
      expect(productionRestoreView.value.status).toMatchObject({ phase: 'paused' }),
    );
    expect(engine.status).toHaveBeenCalledOnce();

    // A library control revision alone must not trigger repeated status reads.
    await db.libraryControl.put({ id: 'library', bank: 'B', revision: 2 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(engine.status).toHaveBeenCalledOnce();

    await putJournalState('published');
    engine.status.mockResolvedValue(null);
    await vi.waitFor(() => expect(productionRestoreView.value.status).toBeUndefined());
    expect(engine.status).toHaveBeenCalledTimes(2);
  });

  it('defers discovery during inspection and queues the new file behind a saved restore', async () => {
    stopDiscovery = startProductionRestoreDiscovery();
    let finishInspection: ((preview: { filename: string; inspection: object }) => void) | undefined;
    engine.inspect.mockReturnValue(
      new Promise((resolve) => {
        finishInspection = resolve;
      }),
    );
    const file = new File([Uint8Array.of(0x50, 0x4b, 3, 4)], 'local.gigbundle');
    const selection = selectRestoreBundle(file, 'transfer');
    await vi.waitFor(() => expect(engine.inspect).toHaveBeenCalledOnce());
    expect(productionRestoreView.value.work?.label).toBe('Inspecting bundle…');

    const savedStatus = Promise.withResolvers<typeof pausedStatus>();
    engine.status.mockReturnValueOnce(savedStatus.promise);
    await putJournalState('paused');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(productionRestoreView.value.status).toBeUndefined();
    expect(engine.status).toHaveBeenCalledOnce();

    finishInspection?.({ filename: file.name, inspection: {} });
    await vi.waitFor(() => expect(engine.status).toHaveBeenCalledTimes(2));
    expect(productionRestoreView.value.preview).toBeUndefined();
    savedStatus.resolve(pausedStatus);
    await selection;
    expect(productionRestoreView.value.work).toBeUndefined();
    expect(productionRestoreView.value.preview).toBeUndefined();
    expect(productionRestoreView.value.blocked).toEqual({
      file,
      entry: 'transfer',
      external: false,
    });
    expect(productionRestoreView.value.status).toMatchObject({ phase: 'paused' });
    expect(engine.status).toHaveBeenCalledTimes(2);
    await confirmRestore('transfer');
    expect(engine.start).not.toHaveBeenCalled();
    cancelRestoreSelection('transfer');
  });

  it('re-evaluates queued discovery after a cancelled selection without retrying while active', async () => {
    stopDiscovery = startProductionRestoreDiscovery();
    let finishInspection: ((preview: { filename: string; inspection: object }) => void) | undefined;
    engine.inspect.mockReturnValue(
      new Promise((resolve) => {
        finishInspection = resolve;
      }),
    );
    const file = new File([Uint8Array.of(0x50, 0x4b, 3, 4)], 'cancelled.gigbundle');
    const selection = selectRestoreBundle(file, 'transfer');
    await vi.waitFor(() => expect(engine.inspect).toHaveBeenCalledOnce());

    await putJournalState('paused');
    engine.status.mockResolvedValue(pausedStatus);
    await db.libraryControl.put({ id: 'library', bank: 'A', revision: 3 });
    await putJournalState('paused');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(engine.status).toHaveBeenCalledOnce();
    expect(productionRestoreView.value.status).toBeUndefined();

    cancelRestoreSelection('transfer');
    finishInspection?.({ filename: file.name, inspection: {} });
    await selection;
    expect(productionRestoreView.value.preview).toBeUndefined();
    await vi.waitFor(() =>
      expect(productionRestoreView.value.status).toMatchObject({ phase: 'paused' }),
    );
    expect(engine.status).toHaveBeenCalledTimes(2);
  });

  it('binds discard to the confirmed session token and leaves a replacement session alone', async () => {
    const replacement = { ...pausedStatus, sessionToken: 'session-b' };
    engine.status.mockResolvedValueOnce(pausedStatus);
    await checkRestoreStatus();
    expect(productionRestoreView.value.status?.sessionToken).toBe('session-a');

    engine.status.mockResolvedValueOnce(replacement);
    await checkRestoreStatus();
    expect(productionRestoreView.value.status?.sessionToken).toBe('session-b');

    await discardRestore('session-a');
    expect(engine.discard).not.toHaveBeenCalled();
    expect(productionRestoreView.value.status?.sessionToken).toBe('session-b');

    engine.discard.mockResolvedValue(undefined);
    await discardRestore('session-b');
    expect(engine.discard).toHaveBeenCalledOnce();
    expect(engine.discard).toHaveBeenCalledWith('session-b');
    expect(productionRestoreView.value.status).toBeUndefined();
  });

  it('treats quota as resumable but never retries an invalid backup, while allowing discard', async () => {
    const quota = { ...pausedStatus, failure: 'quota' as const };
    const invalid = { ...pausedStatus, failure: 'invalid-backup' as const };
    const storage = { ...pausedStatus, failure: 'storage' as const };
    expect(canResumeRestore(quota)).toBe(true);
    expect(canResumeRestore(invalid)).toBe(false);
    expect(canResumeRestore(storage)).toBe(true);
    expect(canDiscardRestore(quota)).toBe(true);
    expect(canDiscardRestore(invalid)).toBe(true);
    expect(canDiscardRestore(storage)).toBe(true);
    expect(canDiscardRestore({ ...pausedStatus, sessionToken: undefined })).toBe(false);
    expect(
      canDiscardRestore({ ...pausedStatus, phase: 'refresh-pending', failure: 'storage' }),
    ).toBe(false);

    engine.status.mockResolvedValue(invalid);
    await checkRestoreStatus();
    resumeRestore();
    expect(engine.resume).not.toHaveBeenCalled();
  });
});
