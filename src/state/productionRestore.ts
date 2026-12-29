import { signal } from '@preact/signals';
import { liveQuery } from 'dexie';
import type {
  ExperimentalRestoreStatus,
  ProductionBundlePreview,
  productionBundleRestore,
} from '../services/restore/resumableRestore';
import { db, RESTORE_JOURNAL_STATE_KEY } from '../storage/db';
import { isBundleCandidate } from '../utils/isZipBackup';

export const USE_PRODUCTION_RESTORE =
  import.meta.env.MODE !== 'restore-qa' && import.meta.env.MODE !== 'restore-rollback';

export type RestoreEntry = 'onboarding' | 'library-import' | 'transfer';
export type ProductionRestoreFailure = 'invalid-backup' | 'quota' | 'storage';
type Engine = Omit<typeof productionBundleRestore, 'discard'> & {
  discard(expectedSessionToken: string): Promise<void>;
};
type Status = ExperimentalRestoreStatus & {
  failure?: ProductionRestoreFailure;
  sessionToken?: string;
};
type Selection = { file: File; entry: RestoreEntry; external: boolean };
type Work = {
  label: string;
  controller?: AbortController;
  pausing?: boolean;
  preflight?: Selection;
};

interface RestoreView {
  // Owns the preview or restore controls. A queued file has its own entry in `blocked`.
  entry?: RestoreEntry;
  status?: Status;
  preview?: Selection & { bundle: ProductionBundlePreview };
  inspection?: Pick<ProductionBundlePreview['inspection'], 'bundleLabel' | 'primarySetlistId'>;
  blocked?: Selection;
  work?: Work;
  error?: string;
  uncertain?: boolean;
}

interface DiscoveryState {
  ownerId: string;
  fence: string;
  phase: string;
}

interface DiscoverySnapshot {
  state: DiscoveryState | null;
  control: { bank: string; revision: number } | null;
}

const view = signal<RestoreView>({});
const liveProgress = signal<Status | undefined>(undefined);
export const productionRestoreView: Readonly<typeof view> = view;
export const productionRestoreProgress: Readonly<typeof liveProgress> = liveProgress;
let enginePromise: Promise<Engine> | undefined;
let engine: Engine | undefined;
let source: File | undefined;
let startup: Promise<void> | undefined;
let activityEpoch = 0;

let discoveryRefs = 0;
let discoverySubscription: { unsubscribe(): void } | undefined;
let discoveryController: AbortController | undefined;
let lastHandledStateKey: string | null | undefined;
let refreshPromise: Promise<void> | undefined;
let refreshQueued: DiscoverySnapshot | undefined;
let pendingDiscovery: DiscoverySnapshot | undefined;

function loadEngine(): Promise<Engine> {
  enginePromise ??= import('../services/restore/resumableRestore')
    .then(({ productionBundleRestore }) => {
      engine = productionBundleRestore;
      return engine;
    })
    .catch((error: unknown) => {
      enginePromise = undefined;
      throw error;
    });
  return enginePromise;
}

function patch(next: Partial<RestoreView>) {
  const updated = { ...view.peek(), ...next };
  if (updated.preview && hasRestoreToReopen(updated)) {
    // Discovery can invalidate an open preview. Keep the file, not its confirmation.
    const { file, entry, external } = updated.preview;
    updated.blocked ??= { file, entry, external };
    updated.preview = undefined;
  }
  view.value = updated;
}

function stateKey(snapshot: DiscoverySnapshot): string | null {
  return snapshot.state
    ? `${snapshot.state.ownerId}\u0000${snapshot.state.fence}\u0000${snapshot.state.phase}`
    : null;
}

async function readDiscoverySnapshot(): Promise<DiscoverySnapshot> {
  const [stateRow, controlRow] = await Promise.all([
    db.restoreJournal.get(RESTORE_JOURNAL_STATE_KEY),
    db.libraryControl.get('library'),
  ]);
  const state =
    stateRow?.key === RESTORE_JOURNAL_STATE_KEY && 'phase' in stateRow
      ? { ownerId: stateRow.ownerId, fence: stateRow.fence, phase: stateRow.phase }
      : null;
  const control = controlRow ? { bank: controlRow.bank, revision: controlRow.revision } : null;
  return { state, control };
}

async function applyDiscovery(snapshot: DiscoverySnapshot, epoch: number): Promise<boolean> {
  if (snapshot.state === null) {
    if (epoch !== activityEpoch || view.peek().work) return false;
    patch({ status: undefined, uncertain: false });
    return true;
  }
  if (epoch !== activityEpoch || view.peek().work) return false;

  try {
    const status = await (await loadEngine()).status();
    if (epoch !== activityEpoch || view.peek().work) return false;
    patch({ status: status ?? undefined, uncertain: false });
    return true;
  } catch {
    if (epoch !== activityEpoch || view.peek().work) return false;
    patch({ uncertain: true });
    return true;
  }
}

async function processDiscoverySnapshot(snapshot: DiscoverySnapshot): Promise<void> {
  const nextStateKey = stateKey(snapshot);
  const initial = lastHandledStateKey === undefined;
  const stateChanged = initial || nextStateKey !== lastHandledStateKey;
  if (!stateChanged) return;

  if (view.peek().work) {
    // Keep the latest observed state and re-evaluate once local work finishes.
    pendingDiscovery = snapshot;
    return;
  }
  const applied = await applyDiscovery(snapshot, activityEpoch);
  if (applied) lastHandledStateKey = nextStateKey;
  else pendingDiscovery ??= snapshot;
}

function queueDeferredDiscovery(): Promise<void> {
  if (view.peek().work || !pendingDiscovery) return Promise.resolve();
  const snapshot = pendingDiscovery;
  pendingDiscovery = undefined;
  return scheduleDiscovery(snapshot).then(
    () => (pendingDiscovery ? queueDeferredDiscovery() : undefined),
    () => (pendingDiscovery ? queueDeferredDiscovery() : undefined),
  );
}

async function finishWork(): Promise<void> {
  patch({ work: undefined });
  await queueDeferredDiscovery();
}

function scheduleDiscovery(snapshot: DiscoverySnapshot): Promise<void> {
  if (refreshPromise) {
    refreshQueued = snapshot;
    return refreshPromise;
  }
  const run = (async () => {
    let next: DiscoverySnapshot | undefined = snapshot;
    while (next) {
      const current = next;
      next = undefined;
      await processDiscoverySnapshot(current);
      next = refreshQueued;
      refreshQueued = undefined;
    }
  })();
  refreshPromise = run;
  void run.finally(() => {
    if (refreshPromise === run) refreshPromise = undefined;
    if (refreshQueued) {
      const queued = refreshQueued;
      refreshQueued = undefined;
      void scheduleDiscovery(queued);
    }
  });
  return run;
}

/** Subscribe to the small journal state (and library control) across contexts. */
export function startProductionRestoreDiscovery(): () => void {
  if (!USE_PRODUCTION_RESTORE) return () => {};
  discoveryRefs += 1;
  if (discoveryRefs === 1) {
    const controller = new AbortController();
    discoveryController = controller;
    lastHandledStateKey = undefined;
    pendingDiscovery = undefined;
    let finishInitial: (() => void) | undefined;
    const initial = new Promise<void>((resolve) => {
      finishInitial = resolve;
    });
    startup = initial;
    const endInitial = () => {
      finishInitial?.();
      finishInitial = undefined;
    };
    const subscription = liveQuery(readDiscoverySnapshot).subscribe({
      next: (snapshot) => {
        if (controller.signal.aborted) {
          endInitial();
          return;
        }
        void scheduleDiscovery(snapshot).then(endInitial, endInitial);
      },
      error: () => {
        if (!controller.signal.aborted) patch({ uncertain: true });
        endInitial();
      },
    });
    discoverySubscription = subscription;
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    discoveryRefs -= 1;
    if (discoveryRefs > 0) return;
    discoverySubscription?.unsubscribe();
    discoverySubscription = undefined;
    discoveryController?.abort();
    discoveryController = undefined;
    startup = undefined;
    lastHandledStateKey = undefined;
    refreshQueued = undefined;
    pendingDiscovery = undefined;
    activityEpoch += 1;
  };
}

/** One-shot lightweight discovery for non-mounted callers and focused tests. */
export function discoverProductionRestore(): Promise<void> {
  if (!USE_PRODUCTION_RESTORE || view.peek().work) return Promise.resolve();
  if (refreshPromise) return refreshPromise;
  const run = (async () => {
    try {
      const snapshot = await readDiscoverySnapshot();
      if (view.peek().work) {
        pendingDiscovery = snapshot;
        return;
      }
      const applied = await applyDiscovery(snapshot, activityEpoch);
      if (applied) lastHandledStateKey = stateKey(snapshot);
      else pendingDiscovery ??= snapshot;
    } catch {
      patch({ uncertain: true });
    }
  })();
  if (!startup) startup = run;
  return run.finally(() => {
    if (startup === run) startup = undefined;
  });
}

export function hasRestoreToReopen(current: RestoreView): boolean {
  return Boolean(
    current.uncertain ||
      current.work?.controller ||
      (current.status && current.status.phase !== 'published'),
  );
}

export function reopenRestoreInLibrary() {
  if (hasRestoreToReopen(view.peek())) patch({ entry: 'library-import', preview: undefined });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'The restore action did not finish.';
}

async function reconcile(service: Engine, error?: unknown, isCurrent = () => true) {
  if (!isCurrent()) return;
  if (error instanceof Error && 'code' in error && error.code === 'needs-reopen') {
    patch({
      status: {
        verified: 0,
        total: 0,
        written: 0,
        reused: 0,
        ...view.peek().status,
        phase: 'needs-reopen',
        failure: undefined,
      },
      uncertain: false,
    });
    return;
  }
  try {
    const status = await service.status();
    if (isCurrent()) patch({ status: status ?? undefined, uncertain: false });
  } catch {
    if (isCurrent()) patch({ uncertain: true });
  }
}

async function run(
  label: string,
  action: (service: Engine, signal: AbortSignal) => Promise<Status | null>,
) {
  activityEpoch += 1;
  const controller = new AbortController();
  patch({ work: { label, controller }, error: undefined });
  const timer = window.setInterval(() => {
    const progress = engine?.peek();
    if (progress) liveProgress.value = progress;
  }, 250);
  let service: Engine | undefined;
  try {
    service = await loadEngine();
    let status = await action(service, controller.signal);
    patch({ status: status ?? undefined, uncertain: false });
    if (status?.phase === 'paused' || status?.phase === 'publishing') {
      // A stop may race the publication acknowledgement. Resolve the receipt before offering Resume.
      await reconcile(service);
      status = view.peek().status ?? null;
      if (!status && !view.peek().uncertain)
        patch({ error: 'No restore progress was saved. Select the backup to start again.' });
    }
    if (
      !status ||
      ['needs-source', 'needs-reopen', 'refresh-pending', 'published'].includes(status.phase)
    ) {
      source = undefined;
    }
  } catch (error) {
    if (service) await reconcile(service, error);
    const phase = view.peek().status?.phase;
    if (
      !phase ||
      ['needs-source', 'needs-reopen', 'refresh-pending', 'published'].includes(phase) ||
      (error instanceof Error && 'code' in error && error.code === 'session-changed')
    ) {
      source = undefined;
    }
    patch({ error: message(error) });
  } finally {
    window.clearInterval(timer);
    liveProgress.value = undefined;
    await finishWork();
  }
}

export async function selectRestoreBundle(
  file: File,
  entry: RestoreEntry,
  external = false,
): Promise<void> {
  // Entry points have already checked the ZIP signature. Accept either backup extension.
  if (!USE_PRODUCTION_RESTORE || !isBundleCandidate(file)) return;
  const selection = { file, entry, external };
  const current = view.peek();
  const reopenable = hasRestoreToReopen(current);
  if (current.work || (current.entry && reopenable)) {
    if (external || reopenable) patch({ blocked: selection, preview: undefined });
    return;
  }
  activityEpoch += 1;
  // Status and inspection are read-only and cannot be aborted. Only this preflight may
  // publish their results or release its work slot; closing can release it immediately.
  const isCurrent = () => view.peek().work?.preflight === selection;
  patch({
    entry,
    preview: undefined,
    blocked: selection,
    error: undefined,
    work: { label: 'Checking for a saved restore…', preflight: selection },
  });
  let service: Engine | undefined;
  let inspected: ProductionBundlePreview | undefined;
  try {
    await startup;
    if (!isCurrent()) return;
    service = await loadEngine();
    if (!isCurrent()) return;
    const status = await service.status();
    if (!isCurrent()) return;
    patch({ status: status ?? undefined, uncertain: false });
    if (view.peek().blocked !== selection || (status && status.phase !== 'published')) return;

    patch({ inspection: undefined, status: undefined });
    if (entry === 'onboarding') {
      patch({ blocked: undefined });
      source = file;
      await run('Restoring backup…', (svc, abort) => svc.startDirect(file, entry, abort));
    } else {
      patch({ work: { label: 'Inspecting bundle…', preflight: selection } });
      inspected = await service.inspect(file, entry);
    }
  } catch (error) {
    if (isCurrent() && view.peek().blocked === selection) {
      patch({ blocked: undefined, error: message(error) });
      if (service) await reconcile(service, error, isCurrent);
      else patch({ uncertain: true });
    }
  } finally {
    if (isCurrent()) {
      const epoch = activityEpoch;
      await finishWork();
      const current = view.peek();
      // Deferred journal discovery gets priority over a newly inspected backup.
      if (epoch === activityEpoch && !current.work && !hasRestoreToReopen(current)) {
        if (inspected && current.blocked === selection) {
          patch({ preview: { ...selection, bundle: inspected }, blocked: undefined });
        } else if (current.blocked?.external && current.blocked !== selection) {
          void selectRestoreBundle(current.blocked.file, current.blocked.entry, true);
        }
      }
    }
  }
}

export function cancelRestoreSelection(entry: RestoreEntry) {
  const current = view.peek();
  const ownsEntry = current.entry === entry;
  const ownsBlocked = current.blocked?.entry === entry;
  const abandonPreflight = current.work?.preflight?.entry === entry;
  if (!ownsEntry && !ownsBlocked && !abandonPreflight) return;
  const keepEntry = hasRestoreToReopen(current) || (current.work && !abandonPreflight);
  if (abandonPreflight) activityEpoch += 1;
  patch({
    ...(ownsEntry ? { preview: undefined } : {}),
    ...(ownsBlocked ? { blocked: undefined } : {}),
    ...(abandonPreflight ? { work: undefined } : {}),
    ...(ownsEntry && !keepEntry ? { entry: undefined, error: undefined } : {}),
  });
  void queueDeferredDiscovery();
}

export function confirmRestore(entry: RestoreEntry) {
  const current = view.peek();
  if (current.entry !== entry || current.work || hasRestoreToReopen(current) || !current.preview)
    return;
  const { bundle, file } = current.preview;
  source = file;
  const { bundleLabel, primarySetlistId } = bundle.inspection;
  patch({ preview: undefined, inspection: { bundleLabel, primarySetlistId } });
  return run('Restoring backup…', (service, abort) => service.start(bundle, abort));
}

export function canResumeRestore(status?: Status): boolean {
  if (!status || status.failure === 'invalid-backup') return false;
  return ['prepared', 'paused', 'objects-ready', 'publishing'].includes(status.phase);
}

export function resumeRestore(file?: File) {
  const current = view.peek();
  if (current.work || current.uncertain) return;
  if (current.status?.failure === 'invalid-backup') return;
  if (file ? current.status?.phase !== 'needs-source' : !canResumeRestore(current.status)) return;
  if (file) source = file;
  const original =
    current.status?.phase === 'objects-ready' || current.status?.phase === 'publishing'
      ? undefined
      : source;
  return run('Continuing restore…', (service, abort) => service.resume(original, abort));
}

export function refreshRestoredLibrary() {
  const current = view.peek();
  if (current.work || current.uncertain || current.status?.phase !== 'refresh-pending') return;
  return run('Refreshing library…', (service, abort) => service.refresh(abort));
}

export function pauseRestore() {
  const work = view.peek().work;
  if (!work?.controller || work.pausing) return;
  patch({ work: { ...work, pausing: true } });
  work.controller.abort();
}

export async function checkRestoreStatus() {
  if (view.peek().work) return;
  activityEpoch += 1;
  patch({ work: { label: 'Checking restore status…' }, error: undefined });
  try {
    await reconcile(await loadEngine());
  } catch (error) {
    patch({ error: message(error), uncertain: true });
  } finally {
    await finishWork();
  }
}

export function canDiscardRestore(status?: Status): boolean {
  if (!status?.sessionToken) return false;
  if (
    status.phase === 'publishing' ||
    status.phase === 'published' ||
    status.phase === 'refresh-pending'
  ) {
    return false;
  }
  return canResumeRestore(status) || status.phase === 'needs-source' || Boolean(status.failure);
}

export async function discardRestore(expectedSessionToken: string) {
  const current = view.peek();
  if (current.work || current.uncertain || !canDiscardRestore(current.status)) return;
  if (current.status?.sessionToken !== expectedSessionToken) return;
  activityEpoch += 1;
  patch({ work: { label: 'Discarding saved progress…' }, error: undefined });
  let service: Engine | undefined;
  try {
    service = await loadEngine();
    await service.discard(expectedSessionToken);
    source = undefined;
    patch({ status: undefined, inspection: undefined });
  } catch (error) {
    if (service) await reconcile(service, error);
    patch({ error: message(error) });
  } finally {
    await finishWork();
  }
}
