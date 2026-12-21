import { signal } from '@preact/signals';
import {
  boundDiagnosticString,
  type OpfsLifecycleContext,
  type OpfsLifecycleTransition,
  type OpfsRestoreFailureDetails,
  type OpfsVisibility,
  sanitizeOpfsRecovery,
  sanitizeOpfsRestoreDetails,
} from '../storage/opfsFailure';
import { isDiagnosticsRecordingAvailable } from './availability';
import * as S from './reportSchema';
import { captureStackFrames, validateStackFrames } from './stackFrames';

export type * from './reportSchema';

export const DIAGNOSTIC_STORAGE_KEY = 'hipfolio.diagnostics';
export const DIAGNOSTIC_LOCK_NAME = 'hipfolio.diagnostics';
export const DIAGNOSTIC_CHANNEL_NAME = 'hipfolio.diagnostics';
export interface DiagnosticStatus {
  enabled: boolean;
  persisted: boolean;
  recovered: boolean;
  hasReport: boolean;
  clearFailed: boolean;
}

type Report = S.DiagnosticReport;
type Event = S.DiagnosticEvent;
type Mode = 'off' | 'enabling' | 'active' | 'memory' | 'recovered';
type Locks = {
  request: (name: string, options: { mode: 'exclusive' }, callback: () => void) => Promise<unknown>;
};
type Slot = {
  kind: 'missing' | 'invalid' | 'error' | 'checkpoint' | 'revoked';
  token: string;
  report: Report | null;
  expiresAt: number;
};
type Message = { at: number; generation?: string };
type SaveResult = 'ok' | 'conflict' | 'error' | 'expired' | 'stale';
const TTL = S.DIAGNOSTIC_TTL_MS,
  FUTURE = 5 * 60 * 1000;
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const clamp = (n: number) =>
  Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), S.MAX_DROPPED_EVENTS) : 0;
const expiryOf = (report: Report) => Math.min(report.expiresAt, report.createdAt + TTL);
const slot = (
  kind: Slot['kind'],
  token: string,
  report: Report | null = null,
  expiresAt = 0,
): Slot => ({ kind, token, report, expiresAt });
const MISSING = slot('missing', 'missing'),
  INVALID = slot('invalid', 'invalid'),
  ERROR = slot('error', 'error');

// Only the open report preview subscribes to content changes. Status controls
// need not rerender for each event once a report exists.
export const diagnosticReportRevision = signal(0);

export const diagnosticStatus = signal<DiagnosticStatus>({
  enabled: false,
  persisted: false,
  recovered: false,
  hasReport: false,
  clearFailed: false,
});
type ConfirmedCommitPresence = { irreversible: boolean; irreversibleStatus: boolean };
type LifecycleState = {
  visibility: OpfsVisibility | null;
  lastTransition: OpfsLifecycleTransition | null;
  lastTransitionAt: number;
};
function blank() {
  return {
    mode: 'off' as Mode,
    clearFailed: false,
    report: null as Report | null,
    // The last generation actually written to the durable slot, if any, and
    // the slot observed when this report was explicitly enabled.
    durableToken: null as string | null,
    durableBaseToken: null as string | null,
    checkpointEvent: null as Event | null,
    confirmedOperations: new Map<string, ConfirmedCommitPresence>(),
    pending: false,
    persistTimer: null as ReturnType<typeof setTimeout> | null,
    expiryTimer: null as ReturnType<typeof setTimeout> | null,
    expiryToken: null as string | null,
    expiryAt: 0,
    rateStart: 0,
    rateCount: 0,
    rateReserved: new Set<string>(),
    nextOperation: 1,
    lifecycle: { visibility: null, lastTransition: null, lastTransitionAt: 0 } as LifecycleState,
    seen: new WeakSet<object>(),
  };
}
const state = {
  revision: 0,
  persistRunning: false,
  channel: null as BroadcastChannel | null,
  ...blank(),
};
let listenersAttached = false;
// getDiagnosticReport is also used by the report textarea during render. State
// reconciliation may happen there, but publishing a signal synchronously can
// create a render/signal cycle. Defer only those status publications.
let reportReadDepth = 0;
let statusSyncPending = false;
let statusSyncScheduled = false;
const enabled = () =>
  isDiagnosticsRecordingAvailable() &&
  (state.mode === 'enabling' || state.mode === 'active' || state.mode === 'memory');
const canPersist = () => state.mode === 'enabling' || state.mode === 'active';

function publishStatus(): void {
  const report = state.report;
  const next: DiagnosticStatus = {
    enabled: enabled(),
    persisted: state.mode === 'active' || state.mode === 'recovered',
    recovered: state.mode === 'recovered',
    hasReport: !!report && (state.mode === 'recovered' || report.events.length > 0),
    clearFailed: state.clearFailed,
  };
  const current = diagnosticStatus.value;
  if (
    current.enabled === next.enabled &&
    current.persisted === next.persisted &&
    current.recovered === next.recovered &&
    current.hasReport === next.hasReport &&
    current.clearFailed === next.clearFailed
  ) {
    return;
  }
  diagnosticStatus.value = next;
}
function sync(): void {
  if (reportReadDepth > 0) {
    statusSyncPending = true;
    return;
  }
  publishStatus();
}
function scheduleStatusSync(): void {
  if (!statusSyncPending || statusSyncScheduled || reportReadDepth > 0) return;
  statusSyncScheduled = true;
  // Promise microtasks run after the current render without requiring a timer.
  void Promise.resolve().then(() => {
    statusSyncScheduled = false;
    if (!statusSyncPending || reportReadDepth > 0) return;
    statusSyncPending = false;
    publishStatus();
  });
}
function reset() {
  if (state.persistTimer !== null) clearTimeout(state.persistTimer);
  if (state.expiryTimer !== null) clearTimeout(state.expiryTimer);
  Object.assign(state, blank(), { revision: state.revision + 1 });
  sync();
}

function createId(prefix: 'report' | 'revoke'): string {
  const buffer = new Uint8Array(12);
  try {
    crypto.getRandomValues(buffer);
  } catch {
    for (let i = 0; i < 12; i++) buffer[i] = Math.floor(Math.random() * 256);
  }
  return `${prefix}-${Array.from(buffer, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}
function readBuild(): string {
  try {
    return typeof __APP_GIT_SHA__ === 'string' && /^(?:[0-9a-f]{7,12}|dev)$/.test(__APP_GIT_SHA__)
      ? __APP_GIT_SHA__
      : 'dev';
  } catch {
    return 'dev';
  }
}
function readEnvironment(): S.DiagnosticEnvironment | undefined {
  try {
    if (typeof navigator === 'undefined') return undefined;
    const ua = navigator.userAgent;
    let browser: S.DiagnosticEnvironment['browser'] = 'other';
    if (/EdgA|EdgiOS|Edg\//i.test(ua)) browser = 'edge';
    else if (/FxiOS|Firefox/i.test(ua)) browser = 'firefox';
    else if (/CriOS|Chrome|Chromium/i.test(ua)) browser = 'chrome';
    else if (/Safari/i.test(ua)) browser = 'safari';
    let standalone = false;
    try {
      standalone = window.matchMedia?.('(display-mode: standalone)').matches ?? false;
    } catch {
      /* optional */
    }
    const nav = navigator as Navigator & { standalone?: boolean };
    return { browser, mode: standalone || nav.standalone === true ? 'standalone' : 'browser' };
  } catch {
    return undefined;
  }
}
function currentVisibility(): OpfsVisibility | null {
  try {
    if (typeof document === 'undefined') return null;
    const visibility = document.visibilityState;
    return visibility === 'visible' || visibility === 'hidden' || visibility === 'prerender'
      ? visibility
      : null;
  } catch {
    return null;
  }
}

function noteLifecycle(transition?: OpfsLifecycleTransition): void {
  if (!enabled()) return;
  try {
    state.lifecycle.visibility = currentVisibility();
    if (transition) {
      state.lifecycle.lastTransition = transition;
      state.lifecycle.lastTransitionAt = Date.now();
    }
  } catch {
    // Lifecycle context is optional and must not affect application events.
  }
}

function readBrowserVersion(): string | undefined {
  try {
    if (typeof navigator === 'undefined') return undefined;
    const ua = navigator.userAgent.slice(0, 512);
    const match =
      /(?:EdgA|EdgiOS|Edg)\/(\d+(?:\.\d+){0,3})/i.exec(ua) ??
      /(?:FxiOS|Firefox)\/(\d+(?:\.\d+){0,3})/i.exec(ua) ??
      /(?:CriOS|Chrome|Chromium)\/(\d+(?:\.\d+){0,3})/i.exec(ua) ??
      /Version\/(\d+(?:\.\d+){0,3})/i.exec(ua);
    return match?.[1];
  } catch {
    return undefined;
  }
}

function readOpfsLifecycle(): OpfsLifecycleContext | undefined {
  if (!enabled()) return undefined;
  const visibility = currentVisibility() ?? state.lifecycle.visibility ?? undefined;
  const lastTransition = state.lifecycle.lastTransition ?? undefined;
  const sinceLastTransitionMs = state.lifecycle.lastTransitionAt
    ? Math.min(TTL, Math.max(0, Date.now() - state.lifecycle.lastTransitionAt))
    : undefined;
  const browserVersion = readBrowserVersion();
  return visibility || lastTransition || browserVersion
    ? {
        ...(visibility ? { visibility } : {}),
        ...(lastTransition ? { lastTransition } : {}),
        ...(sinceLastTransitionMs !== undefined ? { sinceLastTransitionMs } : {}),
        ...(browserVersion ? { browserVersion } : {}),
      }
    : undefined;
}

function getLocks(): Locks | null {
  try {
    return typeof navigator === 'undefined'
      ? null
      : ((navigator as Navigator & { locks?: Locks }).locks ?? null);
  } catch {
    return null;
  }
}
async function locked(fn: () => void, manager = getLocks()): Promise<boolean> {
  try {
    if (!manager || typeof manager.request !== 'function') return false;
    await manager.request(DIAGNOSTIC_LOCK_NAME, { mode: 'exclusive' }, fn);
    return true;
  } catch {
    return false;
  }
}

function readSlot(): Slot {
  let raw: string | null;
  try {
    raw = localStorage.getItem(DIAGNOSTIC_STORAGE_KEY);
  } catch {
    return ERROR;
  }
  if (raw === null) return MISSING;
  try {
    if (
      raw.length > S.MAX_DIAGNOSTIC_CHECKPOINT_BYTES ||
      bytes(raw) > S.MAX_DIAGNOSTIC_CHECKPOINT_BYTES
    )
      return INVALID;
    const data: unknown = JSON.parse(raw);
    const checkpoint = S.CheckpointReportSchema.safeParse(data);
    if (checkpoint.success && checkpoint.data.createdAt <= Date.now() + FUTURE)
      return slot(
        'checkpoint',
        checkpoint.data.reportId,
        checkpoint.data,
        expiryOf(checkpoint.data),
      );
    const revocation = S.DiagnosticRevocationSchema.safeParse(data);
    if (revocation.success && revocation.data.expiresAt <= Date.now() + TTL + FUTURE)
      return slot('revoked', revocation.data.generation, null, revocation.data.expiresAt);
  } catch {
    /* unknown/corrupt values are not evidence */
  }
  return INVALID;
}
function writeSlot(raw: string): boolean {
  try {
    localStorage.setItem(DIAGNOSTIC_STORAGE_KEY, raw);
    return true;
  } catch {
    return false;
  }
}
function removeSlot(): void {
  try {
    localStorage.removeItem(DIAGNOSTIC_STORAGE_KEY);
  } catch {
    /* best-effort expiry */
  }
}
function encodeRevocation(generation: string, expiresAt: number): string | null {
  const parsed = S.DiagnosticRevocationSchema.safeParse({
    version: S.DIAGNOSTIC_REPORT_VERSION,
    generation,
    expiresAt,
  });
  if (!parsed.success) return null;
  const raw = JSON.stringify(parsed.data);
  return bytes(raw) <= S.MAX_DIAGNOSTIC_CHECKPOINT_BYTES ? raw : null;
}

function isOpfsRestoreFailure(event: Event): boolean {
  return (
    event.phase === 'blob-write' &&
    event.outcome === 'error' &&
    event.direction === 'import' &&
    event.opfsRestore !== undefined
  );
}

// Ordinary stack frames are memory/report-only. Only the specifically
// consented OPFS restore failure can retain its associated frames on device.
function withoutStackFrames(event: Event): Event {
  if (event.stackFrames === undefined && event.stackAtFailureSite === undefined) return event;
  const copy: Event = { ...event };
  delete copy.stackFrames;
  delete copy.stackAtFailureSite;
  return copy;
}
function checkpointEvent(event: Event): Event {
  return isOpfsRestoreFailure(event) ? event : withoutStackFrames(event);
}
function updateOpfsDetails(
  event: Event,
  update: (details: OpfsRestoreFailureDetails) => void,
): Event {
  const details = sanitizeOpfsRestoreDetails(event.opfsRestore);
  if (!details) return withoutStackFrames(event);
  update(details);
  const sanitized = sanitizeOpfsRestoreDetails(details);
  return sanitized ? { ...event, opfsRestore: sanitized } : withoutStackFrames(event);
}
function withStackCount(event: Event, count: number): Event {
  if (!event.stackFrames || count >= event.stackFrames.length) return event;
  const copy = { ...event };
  if (count <= 0) {
    delete copy.stackFrames;
    delete copy.stackAtFailureSite;
  } else {
    copy.stackFrames = event.stackFrames.slice(0, count);
  }
  return copy;
}
function truncateOpfsStrings(event: Event, maxBytes: number): Event {
  return updateOpfsDetails(event, (details) => {
    const truncated = new Set(details.truncated);
    const bound = (
      value: string | undefined,
      field: 'message' | 'pdfFilename' | 'backupFilename' | 'sizeProbeError' | 'browserVersion',
    ) => {
      if (value === undefined) return undefined;
      const next = boundDiagnosticString(value, maxBytes) ?? '';
      if (next !== value) truncated.add(field);
      return next;
    };
    details.message = bound(details.message, 'message');
    if (details.importContext) {
      details.importContext.pdfFilename = bound(details.importContext.pdfFilename, 'pdfFilename');
      details.importContext.backupFilename = bound(
        details.importContext.backupFilename,
        'backupFilename',
      );
    }
    if (details.write?.sizeProbe) {
      details.write.sizeProbe.error = bound(details.write.sizeProbe.error, 'sizeProbeError');
    }
    if (details.lifecycle) {
      details.lifecycle.browserVersion = bound(details.lifecycle.browserVersion, 'browserVersion');
    }
    details.truncated = Array.from(truncated);
  });
}

function opfsCheckpointCandidates(event: Event): Event[] {
  const cores = [event];
  let current = event;
  const compactTransforms: Array<(candidate: Event) => Event> = [
    (candidate) =>
      updateOpfsDetails(candidate, (details) => {
        if (details.write?.sizeProbe) delete details.write.sizeProbe.error;
      }),
    (candidate) =>
      updateOpfsDetails(candidate, (details) => {
        delete details.lifecycle;
      }),
    (candidate) =>
      updateOpfsDetails(candidate, (details) => {
        if (details.write) details.write.recentWrites = details.write.recentWrites.slice(-4);
      }),
    (candidate) =>
      updateOpfsDetails(candidate, (details) => {
        if (details.write) delete details.write.sizeProbe;
      }),
  ];
  for (const transform of compactTransforms) {
    current = transform(current);
    cores.push(current);
  }

  const candidates: Event[] = [];
  for (const core of cores) {
    const counts = new Set([core.stackFrames?.length ?? 0, 4, 2, 1, 0]);
    for (const count of counts) candidates.push(withStackCount(core, count));
  }
  // If escaping/multibyte text still exceeds 4 KiB, retain every typed section
  // with shorter exact prefixes and explicit truncation markers. Numeric write
  // evidence and correlation are never truncated.
  for (const budget of [512, 256, 128, 64, 32, 16, 8, 0]) {
    current = truncateOpfsStrings(current, budget);
    for (const count of [2, 1, 0]) candidates.push(withStackCount(current, count));
  }
  return candidates;
}

function isErrorEvent(event: Pick<Event, 'phase' | 'outcome'>): boolean {
  return event.outcome === 'error' || event.phase === 'error' || event.phase === 'rejection';
}
function readField(source: unknown, key: string): unknown {
  try {
    return source !== null && typeof source === 'object'
      ? (source as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function encode(report: Report, pretty = false, checkpoint = false): string | null {
  const events = checkpoint ? report.events.map(checkpointEvent) : report.events;
  const candidate = {
    version: S.DIAGNOSTIC_REPORT_VERSION,
    reportId: report.reportId,
    createdAt: report.createdAt,
    expiresAt: report.expiresAt,
    build: report.build,
    environment: report.environment
      ? { browser: report.environment.browser, mode: report.environment.mode }
      : undefined,
    events,
    dropped: report.dropped,
    checkpoint: report.checkpoint,
  };
  const parsed = checkpoint
    ? S.CheckpointReportSchema.safeParse(candidate)
    : S.DiagnosticReportSchema.safeParse(candidate);
  if (!parsed.success) return null;
  const raw = JSON.stringify(parsed.data, null, pretty ? 2 : 0);
  const limit = checkpoint ? S.MAX_DIAGNOSTIC_CHECKPOINT_BYTES : S.MAX_DIAGNOSTIC_REPORT_BYTES;
  return bytes(raw) <= limit ? raw : null;
}
function checkpointJson(): string | null {
  const report = state.report;
  if (!report) return null;
  const event = state.checkpointEvent;
  const candidates: Array<Event | undefined> = event
    ? isOpfsRestoreFailure(event)
      ? opfsCheckpointCandidates(event)
      : [checkpointEvent(event)]
    : [undefined];
  for (const candidate of candidates) {
    const raw = encode(
      { ...report, events: candidate ? [candidate] : [], checkpoint: true },
      false,
      true,
    );
    if (raw) return raw;
  }
  return null;
}
function emptyReport(): Report {
  const now = Date.now();
  return {
    version: S.DIAGNOSTIC_REPORT_VERSION,
    reportId: createId('report'),
    createdAt: now,
    expiresAt: now,
    events: [],
    dropped: 0,
  };
}
const isTerminal = (event: Event) =>
  event.outcome === 'error' ||
  event.outcome === 'cancelled' ||
  event.phase === 'error' ||
  event.phase === 'rejection' ||
  event.phase === 'result';
const isCommitConfirmation = (event: Event) => event.phase === 'commit' && event.outcome === 'ok';
const isConfirmedCommit = (event: Event) =>
  event.irreversible === 'committed' ||
  event.irreversibleStatus === 'committed' ||
  isCommitConfirmation(event);
const isCommit = (event: Event) =>
  event.phase === 'commit' ||
  [event.irreversible, event.irreversibleStatus].some(
    (status) => status === 'partial' || status === 'committed' || status === 'uncertain',
  );
function isExtractFailure(event: Event): boolean {
  return (
    event.outcome === 'error' && !!event.extractStep && event.extractStep.result !== 'retrying'
  );
}
function isRedundantExtractError(event: Event, events: readonly Event[]): boolean {
  return (
    event.phase === 'extract-verify' &&
    event.outcome === 'error' &&
    event.extractStep === undefined &&
    events.some(
      (candidate) =>
        candidate !== event &&
        candidate.operation === event.operation &&
        (isOpfsRestoreFailure(candidate) || isExtractFailure(candidate)),
    )
  );
}
function removableIndex(events: readonly Event[]): number {
  let terminal = -1,
    commit = -1,
    confirmed = -1,
    confirmation = -1,
    postCommit = -1,
    latestOpfsFailure = -1,
    latestExtractFailure = -1,
    latestRecoverySuccess = -1;
  for (let i = 0; i < events.length; i++) {
    if (isTerminal(events[i])) terminal = i;
    if (isCommit(events[i])) commit = i;
    if (isConfirmedCommit(events[i])) confirmed = i;
    if (isCommitConfirmation(events[i])) confirmation = i;
    if (events[i].phase === 'post-commit') postCommit = i;
    if (isOpfsRestoreFailure(events[i])) latestOpfsFailure = i;
    if (isExtractFailure(events[i])) latestExtractFailure = i;
    if (events[i].opfsRecovery?.stored === 'pass') latestRecoverySuccess = i;
  }
  // The specific OPFS evidence is more useful than its generic wrapper error.
  for (let i = 0; i < events.length; i++) {
    if (isRedundantExtractError(events[i], events)) return i;
  }
  for (let i = 0; i < events.length; i++) {
    if (
      i !== terminal &&
      i !== commit &&
      i !== confirmed &&
      i !== confirmation &&
      i !== postCommit &&
      i !== latestOpfsFailure &&
      i !== latestExtractFailure &&
      i !== latestRecoverySuccess
    ) {
      return i;
    }
  }
  return -1;
}
function exportReport(report: Report): string {
  let events = report.events.slice();
  let dropped = report.dropped;
  let raw = encode({ ...report, events, dropped }, true);
  if (raw) return raw;

  // Drop only the redundant generic wrapper before sacrificing optional
  // stacks or any protected terminal/commit evidence.
  for (;;) {
    const index = events.findIndex((event) => isRedundantExtractError(event, events));
    if (index < 0) break;
    events.splice(index, 1);
    dropped = clamp(dropped + 1);
    raw = encode({ ...report, events, dropped }, true);
    if (raw) return raw;
  }

  // Ordinary stacks are optional report-only evidence. Keep an associated
  // OPFS stack while space allows, then use the UTF-8-aware eviction path.
  const withoutStacks = events.map((event) =>
    isOpfsRestoreFailure(event) ? event : withoutStackFrames(event),
  );
  if (withoutStacks.some((event, index) => event !== events[index])) {
    events = withoutStacks;
    raw = encode({ ...report, events, dropped }, true);
    if (raw) return raw;
  }

  for (;;) {
    const index = removableIndex(events);
    if (index < 0) {
      const withoutAllStacks = events.map(withoutStackFrames);
      if (withoutAllStacks.some((event, eventIndex) => event !== events[eventIndex])) {
        events = withoutAllStacks;
        raw = encode({ ...report, events, dropped }, true);
        if (raw) return raw;
      }
      return JSON.stringify(emptyReport(), null, 2);
    }
    events.splice(index, 1);
    dropped = clamp(dropped + 1);
    raw = encode({ ...report, events, dropped }, true);
    if (raw) return raw;
  }
}

async function purgeExpired(token: string): Promise<void> {
  await locked(() => {
    const current = readSlot();
    if (current.token !== token) return;
    if ((current.report || current.kind === 'revoked') && Date.now() >= current.expiresAt)
      removeSlot();
  });
}
function expire(): void {
  const token = state.expiryToken;
  if (!token) return;
  reset();
  void purgeExpired(token);
}
function checkExpiry(): boolean {
  if (!state.expiryToken || Date.now() < state.expiryAt) return false;
  expire();
  return true;
}
function scheduleExpiry(): void {
  if (state.expiryTimer !== null) clearTimeout(state.expiryTimer);
  state.expiryTimer = null;
  const token = state.expiryToken;
  if (!token) return;
  try {
    state.expiryTimer = setTimeout(
      () => {
        if (state.expiryToken === token) expire();
      },
      Math.max(0, state.expiryAt - Date.now()),
    );
  } catch {
    state.expiryTimer = null;
  }
}
async function save(id: string, base: string, initial: boolean): Promise<SaveResult> {
  const revision = state.revision;
  let result: SaveResult = 'error';
  const acquired = await locked(() => {
    const report = state.report;
    if (state.revision !== revision || !enabled() || report?.reportId !== id) {
      result = 'stale';
      return;
    }
    const current = readSlot();
    if (current.kind === 'error') return;
    if (current.token !== (initial ? base : id)) {
      result = 'conflict';
      return;
    }
    if (Date.now() >= state.expiryAt) {
      result = 'expired';
      return;
    }
    const raw = checkpointJson();
    if (raw && writeSlot(raw)) {
      state.pending = false;
      state.durableToken = id;
      result = 'ok';
    }
  });
  return acquired ? result : 'error';
}
function schedulePersist(): void {
  if (
    !state.pending ||
    state.persistTimer !== null ||
    state.persistRunning ||
    state.mode !== 'active'
  )
    return;
  try {
    state.persistTimer = setTimeout(() => {
      state.persistTimer = null;
      void flushPersisted();
    }, 250);
  } catch {
    state.persistTimer = null;
  }
}
function queuePersist(): void {
  if (!canPersist()) return;
  state.pending = true;
  schedulePersist();
}
async function flushPersisted(): Promise<void> {
  const revision = state.revision,
    id = state.report?.reportId;
  if (state.persistRunning || !id || state.mode !== 'active') return;
  state.persistRunning = true;
  try {
    const result = await save(id, id, false);
    state.persistRunning = false;
    if (state.revision !== revision || state.report?.reportId !== id) {
      schedulePersist();
      return;
    }
    if (result === 'ok') {
      sync();
      schedulePersist();
    } else if (result === 'conflict') reconcile();
    else if (result === 'expired') expire();
    else if (result === 'error' || result === 'stale') {
      state.mode = 'memory';
      state.pending = false;
      sync();
    }
  } catch {
    state.persistRunning = false;
    if (state.revision === revision && state.report?.reportId === id && state.mode === 'active') {
      state.mode = 'memory';
      state.pending = false;
      sync();
    }
  }
}

function messageApplies(message: Message | undefined, report: Report): boolean {
  return (
    !!message &&
    Number.isFinite(message.at) &&
    message.at >= 0 &&
    message.at <= Date.now() + FUTURE &&
    (message.generation === report.reportId || message.at > report.createdAt)
  );
}
function reconcile(message?: Message): void {
  if (checkExpiry()) return;
  const report = state.report;
  if (!report) return;
  const current = readSlot();
  if (current.kind === 'error') {
    // An unreadable slot is not proof of a mismatch. Preserve memory-only
    // evidence when storage is blocked; an applicable revoke message still wins.
    if (!canPersist() && enabled() && messageApplies(message, report)) reset();
    return;
  }
  // A memory fallback with no readable durable slot must retain its report.
  // If this generation had previously reached disk, however, a readable slot
  // naming another generation (including a revocation or removal) is authoritative.
  if (
    state.mode === 'memory' &&
    state.durableToken !== null &&
    current.token !== state.durableToken
  ) {
    reset();
    return;
  }
  const revocationIsBase = current.kind === 'revoked' && current.token === state.durableBaseToken;
  if (
    (state.mode === 'memory' || state.mode === 'enabling') &&
    current.kind === 'revoked' &&
    !revocationIsBase
  ) {
    // Do not use a timestamp tie to keep a report that a newer revocation
    // cleared. The base token distinguishes an old tombstone at opt-in.
    reset();
    return;
  }
  const own = current.report?.reportId === report.reportId;
  if (state.mode === 'active' || state.mode === 'recovered') {
    if (!own) {
      reset();
      return;
    }
    if (Date.now() >= current.expiresAt) {
      expire();
      return;
    }
    if (state.mode === 'recovered' && current.report) {
      Object.assign(state, {
        report: current.report,
        durableToken: current.token,
        expiryToken: current.token,
        expiryAt: current.expiresAt,
      });
      scheduleExpiry();
      sync();
    }
    return;
  }
  const revokedAt = current.kind === 'revoked' ? current.expiresAt - TTL : 0;
  if (
    messageApplies(message, report) ||
    (!revocationIsBase && revokedAt > report.createdAt) ||
    (current.report &&
      current.report.reportId !== report.reportId &&
      current.report.createdAt > report.createdAt)
  )
    reset();
}
function onChannelMessage(data: unknown): void {
  try {
    if (!data || typeof data !== 'object') return;
    const message = data as Record<string, unknown>;
    if (message.type === 'prompt') {
      reconcile();
      return;
    }
    if (message.type !== 'revoke' || typeof message.at !== 'number') return;
    const generation =
      typeof message.generation === 'string' && /^report-[0-9a-f]{24}$/.test(message.generation)
        ? message.generation
        : undefined;
    reconcile({ at: message.at, generation });
  } catch {
    /* ignore malformed peers */
  }
}
function ensureListeners(): void {
  if (listenersAttached) return;
  listenersAttached = true;
  try {
    window.addEventListener('storage', (event) => {
      try {
        if (event.key === DIAGNOSTIC_STORAGE_KEY || event.key === null) reconcile();
      } catch {
        /* contained */
      }
    });
    window.addEventListener('pagehide', () => noteLifecycle('pagehide'));
    window.addEventListener('pageshow', () => noteLifecycle('pageshow'));
    document.addEventListener('visibilitychange', () => {
      noteLifecycle('visibilitychange');
      if (document.visibilityState === 'visible') reconcile();
    });
  } catch {
    /* optional */
  }
  try {
    const channel = new BroadcastChannel(DIAGNOSTIC_CHANNEL_NAME);
    channel.onmessage = (event) => onChannelMessage(event.data);
    (channel as BroadcastChannel & { unref?: () => void }).unref?.();
    state.channel = channel;
  } catch {
    state.channel = null;
  }
}
function post(message: { type: 'prompt' } | ({ type: 'revoke' } & Message)): void {
  try {
    ensureListeners();
    state.channel?.postMessage(message);
  } catch {
    /* best effort */
  }
}

export function initializeDiagnostics(): void {
  if (!isDiagnosticsRecordingAvailable()) return;
  try {
    ensureListeners();
    if (enabled()) return;
    reset();
    const current = readSlot();
    if (current.report) {
      if (current.expiresAt <= Date.now()) return void purgeExpired(current.token);
      Object.assign(state, {
        mode: 'recovered',
        report: current.report,
        durableToken: current.token,
        expiryToken: current.token,
        expiryAt: current.expiresAt,
      });
      scheduleExpiry();
    } else if (current.kind === 'revoked') {
      if (current.expiresAt <= Date.now()) return void purgeExpired(current.token);
      Object.assign(state, { expiryToken: current.token, expiryAt: current.expiresAt });
      scheduleExpiry();
    }
    sync();
  } catch {
    sync();
  }
}
export async function enableDiagnostics(): Promise<void> {
  if (!isDiagnosticsRecordingAvailable()) return;
  try {
    ensureListeners();
    const manager = getLocks(),
      base = readSlot(),
      now = Date.now();
    const report: Report = {
      version: S.DIAGNOSTIC_REPORT_VERSION,
      reportId: createId('report'),
      createdAt: now,
      expiresAt: now + TTL,
      build: readBuild(),
      environment: readEnvironment(),
      events: [],
      dropped: 0,
    };
    reset();
    Object.assign(state, {
      mode: manager && base.kind !== 'error' ? 'enabling' : 'memory',
      report,
      durableBaseToken: base.token,
      expiryToken: report.reportId,
      expiryAt: expiryOf(report),
    });
    noteLifecycle();
    sync();
    scheduleExpiry();
    if (!manager || base.kind === 'error') return;
    const result = await save(report.reportId, base.token, true);
    if (!enabled() || state.report?.reportId !== report.reportId) return;
    if (result === 'ok') {
      state.mode = 'active';
      sync();
      post({ type: 'prompt' });
      schedulePersist();
    } else if (result === 'conflict' || result === 'stale') reset();
    else if (result === 'expired') expire();
    else {
      state.mode = 'memory';
      state.pending = false;
      sync();
    }
  } catch {
    if (enabled()) {
      state.mode = 'memory';
      state.pending = false;
      sync();
    }
  }
}

export async function clearDiagnostics(): Promise<boolean> {
  const at = Date.now(),
    target = state.report?.reportId,
    hadDurable = state.durableToken !== null || (state.mode !== 'off' && state.mode !== 'memory');
  const manager = getLocks(),
    base = readSlot();
  reset();
  const revision = state.revision;
  let failed = false;
  const revocations: { token: string; expiresAt: number }[] = [];
  try {
    if (base.kind === 'error') failed = hadDurable || typeof localStorage !== 'undefined';
    else if (!manager) failed = !!base.report || base.kind === 'invalid';
    else {
      const acquired = await locked(() => {
        if (state.revision !== revision) return;
        const current = readSlot();
        if (current.kind === 'error') return;
        if (current.report && current.token !== base.token) return;
        const expiresAt = Date.now() + TTL,
          generation = createId('revoke'),
          raw = encodeRevocation(generation, expiresAt);
        if (raw && writeSlot(raw)) {
          const verified = readSlot();
          if (verified.kind === 'revoked' && verified.token === generation) {
            revocations.push({ token: verified.token, expiresAt });
          }
        }
      }, manager);
      failed = !acquired || revocations.length === 0;
    }
    if (state.revision === revision) {
      const revocation = revocations[0];
      if (revocation) {
        Object.assign(state, { expiryToken: revocation.token, expiryAt: revocation.expiresAt });
        scheduleExpiry();
      }
      state.clearFailed = failed;
      sync();
    }
  } catch {
    failed = true;
    if (state.revision === revision) {
      state.clearFailed = true;
      sync();
    }
  }
  post({ type: 'revoke', at, generation: target });
  return !failed && state.revision === revision;
}
export function getDiagnosticReport(): string {
  reportReadDepth += 1;
  try {
    checkExpiry();
    // Manual copy/save/read must not export a generation that another tab has
    // replaced or cleared. Hot diagnostic events deliberately do not do this I/O.
    reconcile();
    return state.report ? exportReport(state.report) : JSON.stringify(emptyReport(), null, 2);
  } catch {
    return JSON.stringify(emptyReport(), null, 2);
  } finally {
    reportReadDepth -= 1;
    scheduleStatusSync();
  }
}

const numberValue = (value: unknown, max = Number.MAX_SAFE_INTEGER) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max
    ? value
    : undefined;
function sanitizeEvent(event: Event, elapsed: number, allowRecovery: boolean): Event | null {
  try {
    if (!event || typeof event !== 'object') return null;
    const input = event as Record<string, unknown>;
    const code = S.DiagnosticCodeSchema.safeParse(input.code);
    const irreversible = S.IrreversibleStatusSchema.safeParse(input.irreversible);
    const irreversibleStatus = S.IrreversibleStatusSchema.safeParse(input.irreversibleStatus);
    const operation = S.OperationSchema.safeParse(input.operation);
    const entry = S.TransferEntrySchema.safeParse(input.entry);
    const backend = S.TransferBackendSchema.safeParse(input.backend);
    const delivery = S.TransferDeliverySchema.safeParse(input.delivery);
    const handoff = S.TransferHandoffSchema.safeParse(input.handoff);
    const direction = S.TransferDirectionSchema.safeParse(input.direction);
    const site = S.OpfsFailureSiteSchema.safeParse(input.site);
    const errorKind = S.OpfsErrorKindSchema.safeParse(input.errorKind);
    const restoreArchive = S.RestoreArchiveSummarySchema.safeParse(
      readField(input, 'restoreArchive'),
    );
    const parsed = S.DiagnosticEventSchema.safeParse({
      subsystem: input.subsystem,
      phase: input.phase,
      outcome: input.outcome,
      operation: operation.success ? operation.data : undefined,
      entry: entry.success ? entry.data : undefined,
      direction: direction.success ? direction.data : undefined,
      code: code.success ? code.data : undefined,
      irreversible: irreversible.success ? irreversible.data : undefined,
      irreversibleStatus: irreversibleStatus.success ? irreversibleStatus.data : undefined,
      backend: backend.success ? backend.data : undefined,
      delivery: delivery.success ? delivery.data : undefined,
      handoff: handoff.success ? handoff.data : undefined,
      site: site.success ? site.data : undefined,
      errorKind: errorKind.success ? errorKind.data : undefined,
      opfsRecovery: allowRecovery ? event.opfsRecovery : undefined,
      idbRecovery: allowRecovery ? event.idbRecovery : undefined,
      extractStep: allowRecovery ? event.extractStep : undefined,
      restoreArchive: restoreArchive.success ? restoreArchive.data : undefined,
      at: Math.min(TTL, Math.max(0, Math.round(elapsed))),
      durationMs: numberValue(input.durationMs, TTL),
      bytes: numberValue(input.bytes),
      count: numberValue(input.count),
      writtenPdfCount: numberValue(input.writtenPdfCount),
      skippedPdfCount: numberValue(input.skippedPdfCount),
      usageBytes: numberValue(input.usageBytes),
      quotaBytes: numberValue(input.quotaBytes),
    });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export interface TransferDiagnosticCapture {
  readonly revision: number;
  readonly reportId: string;
  readonly operation: number;
  readonly direction?: S.TransferDirection;
}

export function beginTransferDiagnostic(
  entry: S.TransferEntry,
  direction?: S.TransferDirection,
): TransferDiagnosticCapture | null {
  try {
    void entry;
    if (!enabled() || checkExpiry()) return null;
    const report = state.report;
    if (!report) return null;
    const operation =
      Number.isSafeInteger(state.nextOperation) && state.nextOperation >= 1
        ? state.nextOperation
        : 1;
    state.nextOperation =
      operation < Number.MAX_SAFE_INTEGER ? operation + 1 : Number.MAX_SAFE_INTEGER;
    const parsedDirection = S.TransferDirectionSchema.safeParse(direction);
    return {
      revision: state.revision,
      reportId: report.reportId,
      operation,
      ...(parsedDirection.success ? { direction: parsedDirection.data } : {}),
    };
  } catch {
    return null;
  }
}

function captureActive(capture: TransferDiagnosticCapture | null): boolean {
  try {
    if (!capture || !enabled() || checkExpiry()) return false;
    const report = state.report;
    return (
      state.revision === capture.revision &&
      !!report &&
      report.reportId === capture.reportId &&
      Number.isSafeInteger(capture.operation) &&
      capture.operation >= 1 &&
      capture.operation <= Number.MAX_SAFE_INTEGER
    );
  } catch {
    return false;
  }
}

/** True only while the transfer capture still belongs to the live report. */
export function isTransferDiagnosticActive(capture: TransferDiagnosticCapture | null): boolean {
  return captureActive(capture);
}

export function emitTransferDiagnostic(
  capture: TransferDiagnosticCapture | null,
  entry: S.TransferEntry,
  phase: S.TransferPhase,
  outcome: S.DiagnosticOutcome,
  fields?: S.TransferFields,
  checkpoint?: boolean,
): void {
  if (!captureActive(capture)) return;
  try {
    const source = fields && typeof fields === 'object' ? fields : undefined;
    const sourceDirection = S.TransferDirectionSchema.safeParse(source?.direction);
    const direction =
      capture?.direction ?? (sourceDirection.success ? sourceDirection.data : undefined);
    const sourceSite = readField(source, 'site');
    const sourceErrorKind = readField(source, 'errorKind');
    const rawExtractStep = readField(source, 'extractStep');
    const wantsStack =
      rawExtractStep === undefined &&
      (outcome === 'error' || (phase as string) === 'error' || (phase as string) === 'rejection');
    // Worker frames are accepted only through this still-active capture.
    const stackFrames =
      wantsStack && captureActive(capture)
        ? validateStackFrames(readField(source, 'stackFrames'))
        : undefined;
    const stackAtFailureSite =
      stackFrames && captureActive(capture) && readField(source, 'stackAtFailureSite') === true
        ? true
        : undefined;
    let opfsRestore: OpfsRestoreFailureDetails | undefined;
    if (
      phase === 'blob-write' &&
      outcome === 'error' &&
      direction === 'import' &&
      captureActive(capture)
    ) {
      const candidate = sanitizeOpfsRestoreDetails(readField(source, 'opfsRestore'));
      if (candidate && captureActive(capture)) {
        // Lifecycle comes from the recorder, never from a worker/event object.
        opfsRestore = sanitizeOpfsRestoreDetails({
          ...candidate,
          lifecycle: readOpfsLifecycle(),
        });
      }
    }
    const recovery =
      phase === 'blob-write' &&
      direction === 'import' &&
      source?.backend === 'opfs-worker' &&
      (outcome === 'ok' || outcome === 'error') &&
      captureActive(capture)
        ? sanitizeOpfsRecovery(readField(source, 'opfsRecovery'))
        : undefined;
    const idbRecovery =
      direction === 'import'
        ? S.IdbRecoverySchema.safeParse(readField(source, 'idbRecovery'))
        : undefined;
    const extractStep =
      phase === 'extract-verify' && direction === 'import'
        ? S.ExtractStepSchema.safeParse(rawExtractStep)
        : undefined;
    const restoreArchive =
      direction === 'import' && (phase === 'preview' || phase === 'extract-verify')
        ? S.RestoreArchiveSummarySchema.safeParse(readField(source, 'restoreArchive'))
        : undefined;
    const event = {
      subsystem: 'transfer',
      phase,
      outcome,
      operation: capture?.operation,
      entry,
      direction,
      code: source?.code,
      irreversible: source?.irreversible,
      irreversibleStatus: source?.irreversibleStatus,
      durationMs: source?.durationMs,
      extractStep: extractStep?.success ? extractStep.data : undefined,
      restoreArchive: restoreArchive?.success ? restoreArchive.data : undefined,
      bytes: source?.bytes,
      count: source?.count,
      writtenPdfCount: source?.writtenPdfCount,
      skippedPdfCount: source?.skippedPdfCount,
      backend: source?.backend,
      delivery: source?.delivery,
      handoff: source?.handoff,
      site: sourceSite,
      errorKind: sourceErrorKind,
      opfsRecovery:
        recovery && (recovery.stored === 'pass') === (outcome === 'ok') ? recovery : undefined,
      idbRecovery: idbRecovery?.success ? idbRecovery.data : undefined,
      usageBytes: source?.usageBytes,
      quotaBytes: source?.quotaBytes,
    } as Event;
    appendDiagnostic(
      event,
      undefined,
      undefined,
      capture,
      checkpoint === true ? 'force' : checkpoint === false ? 'suppress' : 'default',
      stackFrames,
      stackAtFailureSite,
      opfsRestore,
    );
  } catch {
    /* diagnostics never disrupt application behavior */
  }
}

type CheckpointMode = 'force' | 'suppress' | 'default';

function operationKey(event: Event): string {
  return event.operation === undefined ? 'none' : `op:${event.operation}`;
}

function rememberConfirmedCommit(key: string, event: Event): void {
  let presence = state.confirmedOperations.get(key);
  if (!presence) {
    if (state.confirmedOperations.size >= 64) {
      const oldest = state.confirmedOperations.keys().next().value;
      if (oldest !== undefined) state.confirmedOperations.delete(oldest);
    }
    presence = { irreversible: false, irreversibleStatus: false };
    state.confirmedOperations.set(key, presence);
  }
  if (event.irreversible === 'committed') presence.irreversible = true;
  if (event.irreversibleStatus === 'committed') presence.irreversibleStatus = true;
}

function preserveCommittedCheckpoint(presence: ConfirmedCommitPresence, next: Event): Event {
  const copy: Event = { ...next, irreversible: 'committed' };
  if (
    presence.irreversibleStatus ||
    (next.irreversibleStatus !== undefined && next.irreversibleStatus !== 'committed')
  ) {
    copy.irreversibleStatus = 'committed';
  }
  return copy;
}

function shouldCheckpoint(event: Event, mode: CheckpointMode): boolean {
  if (mode === 'force') return true;
  if (mode === 'suppress') return false;
  if (event.phase === 'metadata-batch' && event.outcome === 'ok') return false;
  return (
    isTerminal(event) ||
    isCommit(event) ||
    event.phase === 'post-commit' ||
    event.opfsRecovery?.stored === 'pass'
  );
}

function reserveBurstSlot(event: Event): boolean {
  const operation = event.operation ?? 'none';
  const tryReserve = (kind: string): boolean => {
    if (state.rateReserved.size >= 32) return false;
    const key = `${kind}:${operation}`;
    if (state.rateReserved.has(key)) return false;
    state.rateReserved.add(key);
    return true;
  };
  if (
    event.phase === 'extract-verify' &&
    event.outcome === 'ok' &&
    !event.extractStep &&
    tryReserve('extracted')
  )
    return true;
  if (
    event.extractStep &&
    (event.outcome === 'error' || event.extractStep.attempt === 2) &&
    tryReserve(
      `extract:${event.extractStep.stage}:${event.extractStep.attempt ?? 1}:${event.outcome}`,
    )
  )
    return true;
  if (
    event.idbRecovery &&
    event.idbRecovery.attempt > 0 &&
    (event.phase === 'idb-reconnect' || event.phase === 'metadata-read') &&
    tryReserve(`${event.phase}:${event.idbRecovery.attempt}:${event.outcome}`)
  )
    return true;
  if (event.restoreArchive?.failure && tryReserve(`archive-failure:${event.phase}`)) return true;
  if (isCommitConfirmation(event) && tryReserve('confirmation')) return true;
  if (isConfirmedCommit(event) && tryReserve('committed')) return true;
  if (event.phase === 'post-commit' && tryReserve('post-commit')) return true;
  if (isCommit(event) && tryReserve('commit')) return true;
  if (isTerminal(event) && tryReserve('terminal')) return true;
  if (event.opfsRecovery?.stored === 'pass' && tryReserve('opfs-recovery')) return true;
  return false;
}

function appendDiagnostic(
  event: Event,
  checkpoint?: boolean,
  incident?: unknown,
  capture?: TransferDiagnosticCapture | null,
  checkpointMode?: CheckpointMode,
  receivedStackFrames?: unknown,
  stackAtFailureSite?: true,
  receivedOpfsRestore?: OpfsRestoreFailureDetails,
): void {
  if (!enabled()) return;
  try {
    if (checkExpiry()) return;
    const report = state.report;
    if (!report) return;
    if (capture && (state.revision !== capture.revision || report.reportId !== capture.reportId))
      return;
    const object =
      incident !== null && (typeof incident === 'object' || typeof incident === 'function')
        ? (incident as object)
        : null;
    if (object && state.seen.has(object)) return;
    const now = Date.now(),
      sanitized = sanitizeEvent(event, now - report.createdAt, capture != null);
    if (!sanitized) return;
    if (
      capture &&
      (!enabled() ||
        state.revision !== capture.revision ||
        state.report?.reportId !== capture.reportId)
    )
      return;
    if (now < state.rateStart || now - state.rateStart >= 1000) {
      state.rateStart = now;
      state.rateCount = 0;
      state.rateReserved.clear();
    }
    if (++state.rateCount > 64) {
      if (!reserveBurstSlot(sanitized)) {
        report.dropped = clamp(report.dropped + 1);
        return;
      }
    }
    if (object) state.seen.add(object);
    if (report.events.length >= S.MAX_DIAGNOSTIC_EVENTS) {
      const index = removableIndex(report.events);
      if (index < 0) {
        report.dropped = clamp(report.dropped + 1);
        return;
      }
      report.events.splice(index, 1);
      report.dropped = clamp(report.dropped + 1);
    }
    let stored = sanitized;
    // Authoritative stack reading: only for errors while recording is active.
    // Ordinary event objects cannot supply stackFrames; transfer frames come
    // from the active capture path and are validated as bounded frame-only data.
    if (isErrorEvent(sanitized)) {
      const frames = capture
        ? validateStackFrames(receivedStackFrames)
        : captureStackFrames(incident);
      if (frames)
        stored = {
          ...sanitized,
          stackFrames: frames,
          ...(stackAtFailureSite ? { stackAtFailureSite } : {}),
        };
    }
    if (
      receivedOpfsRestore &&
      capture &&
      captureActive(capture) &&
      stored.phase === 'blob-write' &&
      stored.outcome === 'error' &&
      stored.direction === 'import'
    ) {
      const details = sanitizeOpfsRestoreDetails(receivedOpfsRestore);
      if (details) stored = { ...stored, opfsRestore: details };
    }
    report.events.push(stored);
    sync();
    diagnosticReportRevision.value = diagnosticReportRevision.peek() + 1;
    const mode: CheckpointMode = checkpointMode ?? (checkpoint === true ? 'force' : 'default');
    const operation = operationKey(stored);
    const redundantExtractError =
      state.checkpointEvent !== null &&
      isRedundantExtractError(stored, [state.checkpointEvent, stored]);
    if (shouldCheckpoint(stored, mode) && !redundantExtractError) {
      const confirmed = state.confirmedOperations.get(operation);
      let nextCheckpoint = checkpointEvent(stored);
      const previous = state.checkpointEvent;
      if (previous && stored.operation !== undefined && previous.operation === stored.operation) {
        const genericExtractFailure =
          stored.phase === 'result' && stored.code === 'extract-verify-failed';
        const archiveFailure =
          stored.phase === 'extract-verify' && stored.restoreArchive?.failure
            ? stored.restoreArchive
            : (genericExtractFailure || stored.code === 'quota-exceeded') &&
                previous.phase === 'extract-verify' &&
                previous.restoreArchive?.failure
              ? previous.restoreArchive
              : undefined;
        const keepStrongerEvidence =
          (genericExtractFailure || archiveFailure) && previous.code === 'quota-exceeded';
        nextCheckpoint = {
          ...nextCheckpoint,
          ...(keepStrongerEvidence ? { code: previous.code } : {}),
          // The report schema attaches archive details only to their originating phase.
          ...(archiveFailure
            ? {
                phase: 'extract-verify',
                restoreArchive: archiveFailure,
                irreversible: nextCheckpoint.irreversible ?? previous.irreversible,
                irreversibleStatus:
                  nextCheckpoint.irreversibleStatus ?? previous.irreversibleStatus,
              }
            : {}),
          writtenPdfCount: nextCheckpoint.writtenPdfCount ?? previous.writtenPdfCount,
          skippedPdfCount: nextCheckpoint.skippedPdfCount ?? previous.skippedPdfCount,
          idbRecovery: nextCheckpoint.idbRecovery ?? previous.idbRecovery,
        };
      }
      state.checkpointEvent = confirmed
        ? preserveCommittedCheckpoint(confirmed, nextCheckpoint)
        : nextCheckpoint;
      queuePersist();
    }
    if (isConfirmedCommit(stored)) rememberConfirmedCommit(operation, stored);
  } catch {
    /* diagnostics never disrupt application behavior */
  }
}
export function recordDiagnostic(event: Event, checkpoint?: boolean, incident?: unknown): void {
  appendDiagnostic(
    event,
    checkpoint,
    incident,
    undefined,
    checkpoint === true ? 'force' : 'default',
  );
}
