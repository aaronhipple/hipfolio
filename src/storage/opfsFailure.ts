/**
 * Shared OPFS failure vocabulary. This module is intentionally independent of
 * diagnostics/Zod so it can be imported by the OPFS worker.
 */
export const OPFS_FAILURE_SITES = [
  'directory',
  'get-file',
  'create-writable',
  'open-sync-handle',
  'truncate',
  'stream-write',
  'write',
  'stream-flush',
  'flush',
  'stream-close',
  'close',
  'abort',
] as const;
export type OpfsFailureSite = (typeof OPFS_FAILURE_SITES)[number];

/**
 * Maximum inflated bytes written while one short-lived sync access handle is
 * open. Larger chunks are split into subarrays; batches are never coalesced.
 * This matches the 512 KiB inflated chunks seen in the standalone iPad report
 * while bounding both handle lifetime and transferable copies.
 */
export const OPFS_STREAM_BATCH_CAP_BYTES = 512 * 1024;

/** Bounds for the single, explicitly consented OPFS restore-failure payload. */
export const OPFS_DIAGNOSTIC_LIMITS = {
  messageBytes: 1024,
  filenameBytes: 256,
  probeErrorBytes: 256,
  browserVersionBytes: 64,
  recentWrites: 8,
  truncatedFields: 5,
} as const;

export const OPFS_TRUNCATED_FIELDS = [
  'message',
  'pdfFilename',
  'backupFilename',
  'sizeProbeError',
  'browserVersion',
] as const;
export type OpfsTruncatedField = (typeof OPFS_TRUNCATED_FIELDS)[number];
export type OpfsVisibility = 'visible' | 'hidden' | 'prerender';
export type OpfsLifecycleTransition = 'visibilitychange' | 'pagehide' | 'pageshow';

export interface OpfsWriteAttempt {
  attemptedBytes: number;
  returnedBytes?: number;
}

export interface OpfsSizeProbe {
  size?: number;
  /** Kept separate from, and never a replacement for, the original message. */
  error?: string;
}

export interface OpfsWriteFailureDetails {
  offset: number;
  requestedBytes: number;
  writeNumber: number;
  handleAgeMs: number;
  recentWrites: OpfsWriteAttempt[];
  sizeProbe?: OpfsSizeProbe;
}

export const OPFS_CONNECTION_PROBE_STAGES = [
  'root',
  'blobs-directory',
  'file-lookup',
  'file-size',
] as const;
export const OPFS_CONNECTION_PROBE_OUTCOMES = [
  'ok',
  'failed',
  'not-found',
  'unavailable',
  'timeout',
] as const;
export const OPFS_CONNECTION_CLEANUP_OUTCOMES = ['removed', 'not-found', 'failed'] as const;

export interface OpfsConnectionProbe {
  /** Terminal step; earlier steps completed. This is not a sync-handle probe. */
  stage: (typeof OPFS_CONNECTION_PROBE_STAGES)[number];
  outcome: (typeof OPFS_CONNECTION_PROBE_OUTCOMES)[number];
  size?: number;
  /** Result of ordinary failure cleanup, not an extra probe action. */
  cleanup?: (typeof OPFS_CONNECTION_CLEANUP_OUTCOMES)[number];
}

/** A single guarded attempt, with no paths, messages or content identifiers. */
export const OPFS_RETRY_OUTCOMES = ['ok', 'failed', 'timeout'] as const;
export const OPFS_RETRY_FAILURE_SITES = [
  'open-sync-handle',
  'stream-write',
  'stream-flush',
  'stream-close',
] as const;
export const OPFS_STORED_OUTCOMES = [
  'pass',
  'size-mismatch',
  'hash-mismatch',
  'read-failed',
  'timeout',
] as const;

export interface OpfsRecoveryEvidence {
  offset: number;
  /** On success, size vs. offset describes the EOF prerequisite, not integrity. */
  lookup: OpfsConnectionProbe;
  retry?: (typeof OPFS_RETRY_OUTCOMES)[number];
  retryFailureSite?: (typeof OPFS_RETRY_FAILURE_SITES)[number];
  stored?: (typeof OPFS_STORED_OUTCOMES)[number];
}

export function isConsistentOpfsRecovery(evidence: OpfsRecoveryEvidence): boolean {
  if (evidence.retry && evidence.lookup.size !== evidence.offset) return false;
  if (evidence.retryFailureSite !== undefined && evidence.retry !== 'failed') return false;
  return evidence.stored === undefined || evidence.retry === 'ok';
}

export function sanitizeOpfsRecovery(input: unknown): OpfsRecoveryEvidence | undefined {
  const offset = metric(readField(input, 'offset'));
  const lookup = sanitizeConnectionProbe(readField(input, 'lookup'));
  if (offset === undefined || !lookup) return undefined;
  const rawRetry = readField(input, 'retry');
  const rawRetryFailureSite = readField(input, 'retryFailureSite');
  const rawStored = readField(input, 'stored');
  const retry = OPFS_RETRY_OUTCOMES.find((value) => value === rawRetry);
  const retryFailureSite = OPFS_RETRY_FAILURE_SITES.find((value) => value === rawRetryFailureSite);
  const stored = OPFS_STORED_OUTCOMES.find((value) => value === rawStored);
  if (
    (rawRetry !== undefined && !retry) ||
    (rawRetryFailureSite !== undefined && !retryFailureSite) ||
    (rawStored !== undefined && !stored)
  ) {
    return undefined;
  }
  const evidence = {
    offset,
    lookup,
    ...(retry ? { retry } : {}),
    ...(retryFailureSite ? { retryFailureSite } : {}),
    ...(stored ? { stored } : {}),
  };
  return isConsistentOpfsRecovery(evidence) ? evidence : undefined;
}

export function readOpfsErrorMessage(error: unknown): string | undefined {
  const message = readField(error, 'message');
  return typeof message === 'string' ? message : undefined;
}

export function isOpfsConnectionLost(error: unknown): boolean {
  return readOpfsErrorMessage(error) === 'Connection is lost';
}

export interface OpfsWorkerCorrelation {
  requestId: number;
  streamId?: number;
}

export interface OpfsRestoreImportContext {
  expectedInflatedBytes?: number;
  pdfFilename?: string;
  backupFilename?: string;
}

export interface OpfsLifecycleContext {
  visibility?: OpfsVisibility;
  lastTransition?: OpfsLifecycleTransition;
  sinceLastTransitionMs?: number;
  browserVersion?: string;
}

export interface OpfsRestoreFailureDetails {
  /** Exact UTF-8-bounded prefix of the original worker exception message. */
  message?: string;
  write?: OpfsWriteFailureDetails;
  connectionProbe?: OpfsConnectionProbe;
  correlation?: OpfsWorkerCorrelation;
  importContext?: OpfsRestoreImportContext;
  lifecycle?: OpfsLifecycleContext;
  truncated?: OpfsTruncatedField[];
}

export const OPFS_ERROR_KINDS = [
  'quota-exceeded',
  'security-error',
  'not-found',
  'invalid-state',
  'type-mismatch',
  'not-allowed',
  'no-modification-allowed',
  'abort',
  'data-clone',
  'data-error',
  'syntax-error',
  'network-error',
  'encoding-error',
  'operation-error',
  'timeout',
  'unknown',
  'unsupported',
  'missing-stream',
] as const;
export type OpfsErrorKind = (typeof OPFS_ERROR_KINDS)[number];

export interface OpfsFailureDetails {
  site?: OpfsFailureSite;
  errorKind: OpfsErrorKind;
  stackFrames?: string[];
  stackAtFailureSite?: true;
  opfsRestore?: OpfsRestoreFailureDetails;
  opfsRecovery?: OpfsRecoveryEvidence;
}

const SITE_SET: ReadonlySet<string> = new Set(OPFS_FAILURE_SITES);
const ERROR_KIND_SET: ReadonlySet<string> = new Set(OPFS_ERROR_KINDS);

export function isOpfsFailureSite(value: unknown): value is OpfsFailureSite {
  return typeof value === 'string' && SITE_SET.has(value);
}

export function isOpfsErrorKind(value: unknown): value is OpfsErrorKind {
  return typeof value === 'string' && ERROR_KIND_SET.has(value);
}

const DOM_EXCEPTION_KIND_BY_NAME: ReadonlyMap<string, OpfsErrorKind> = new Map([
  ['QuotaExceededError', 'quota-exceeded'],
  ['SecurityError', 'security-error'],
  ['NotFoundError', 'not-found'],
  ['InvalidStateError', 'invalid-state'],
  ['TypeMismatchError', 'type-mismatch'],
  ['NotAllowedError', 'not-allowed'],
  ['NoModificationAllowedError', 'no-modification-allowed'],
  ['AbortError', 'abort'],
  ['DataCloneError', 'data-clone'],
  ['DataError', 'data-error'],
  ['SyntaxError', 'syntax-error'],
  ['NetworkError', 'network-error'],
  ['EncodingError', 'encoding-error'],
  ['OperationError', 'operation-error'],
  ['TimeoutError', 'timeout'],
]);

export type OpfsStructuredErrorKind = Extract<
  OpfsErrorKind,
  'unsupported' | 'missing-stream' | 'invalid-state'
>;

const structuredKindsByError = new WeakMap<object, OpfsStructuredErrorKind>();

/** Own structured failure used for states that are not browser DOMExceptions. */
export function createOpfsStructuredError(kind: OpfsStructuredErrorKind, message: string): Error {
  const error = new Error(message);
  try {
    structuredKindsByError.set(error, kind);
  } catch {
    /* classification falls back to unknown if the tag cannot be attached */
  }
  return error;
}

function structuredErrorKind(error: unknown): OpfsErrorKind | undefined {
  if (!isObject(error)) return undefined;
  try {
    return structuredKindsByError.get(error);
  } catch {
    return undefined;
  }
}

function trustedDomExceptionName(error: unknown): string | undefined {
  try {
    if (typeof DOMException !== 'function') return undefined;
    const nameGetter = Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')?.get;
    if (typeof nameGetter !== 'function') return undefined;
    // The intrinsic getter performs the native brand check; own properties cannot spoof it.
    const name: unknown = nameGetter.call(error);
    return typeof name === 'string' ? name : undefined;
  } catch {
    return undefined;
  }
}

/** Classifies only trusted DOMException names and our own structured errors. */
export function classifyOpfsErrorKind(error: unknown): OpfsErrorKind {
  try {
    const structured = structuredErrorKind(error);
    if (structured) return structured;
    const name = trustedDomExceptionName(error);
    if (name === undefined) return 'unknown';
    return DOM_EXCEPTION_KIND_BY_NAME.get(name) ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

export const classifyOpfsError = classifyOpfsErrorKind;

function isObject(value: unknown): value is object {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function readField(source: unknown, key: string): unknown {
  try {
    return isObject(source) ? (source as Record<string, unknown>)[key] : undefined;
  } catch {
    return undefined;
  }
}

function codePointWidth(value: string, index: number): { bytes: number; units: number } {
  const first = value.charCodeAt(index);
  if (first >= 0xd800 && first <= 0xdbff) {
    const second = value.charCodeAt(index + 1);
    if (second >= 0xdc00 && second <= 0xdfff) return { bytes: 4, units: 2 };
    return { bytes: 3, units: 1 };
  }
  if (first >= 0xdc00 && first <= 0xdfff) return { bytes: 3, units: 1 };
  if (first <= 0x7f) return { bytes: 1, units: 1 };
  if (first <= 0x7ff) return { bytes: 2, units: 1 };
  return { bytes: 3, units: 1 };
}

/** Exact prefix bounded by UTF-8 bytes, without splitting a surrogate pair. */
export function boundDiagnosticString(value: unknown, maxBytes: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const limit = Math.max(0, Math.floor(maxBytes));
  let index = 0;
  let bytes = 0;
  // Every iteration consumes at least one byte, so hostile long strings are
  // never scanned in full merely to bound them.
  while (index < value.length && bytes < limit) {
    const width = codePointWidth(value, index);
    if (bytes + width.bytes > limit) break;
    bytes += width.bytes;
    index += width.units;
  }
  return value.slice(0, index);
}

export function diagnosticStringByteLength(value: string): number {
  let index = 0;
  let bytes = 0;
  while (index < value.length) {
    const width = codePointWidth(value, index);
    bytes += width.bytes;
    index += width.units;
  }
  return bytes;
}

function metric(value: unknown, positive = false): number | undefined {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    (positive ? value > 0 : value >= 0)
    ? value
    : undefined;
}

const TRUNCATED_FIELD_SET: ReadonlySet<string> = new Set(OPFS_TRUNCATED_FIELDS);
const VISIBILITY_SET: ReadonlySet<string> = new Set(['visible', 'hidden', 'prerender']);
const TRANSITION_SET: ReadonlySet<string> = new Set(['visibilitychange', 'pagehide', 'pageshow']);

interface StringCapture {
  value?: string;
  present: boolean;
}

function captureString(
  source: unknown,
  key: string,
  maxBytes: number,
  truncated: Set<OpfsTruncatedField>,
  field: OpfsTruncatedField,
  allowEmpty = false,
): StringCapture {
  const original = readField(source, key);
  if (typeof original !== 'string') return { present: false };
  const value = boundDiagnosticString(original, maxBytes) ?? '';
  if (value !== original) truncated.add(field);
  if (!allowEmpty && value.length === 0) return { present: false };
  return { value, present: true };
}

function sanitizeWrite(
  input: unknown,
  truncated: Set<OpfsTruncatedField>,
): OpfsWriteFailureDetails | undefined {
  const offset = metric(readField(input, 'offset'));
  const requestedBytes = metric(readField(input, 'requestedBytes'));
  const writeNumber = metric(readField(input, 'writeNumber'), true);
  const handleAgeMs = metric(readField(input, 'handleAgeMs'));
  if (
    offset === undefined ||
    requestedBytes === undefined ||
    writeNumber === undefined ||
    handleAgeMs === undefined
  ) {
    return undefined;
  }

  const rawRing = readField(input, 'recentWrites');
  const recentWrites: OpfsWriteAttempt[] = [];
  if (Array.isArray(rawRing)) {
    const start = Math.max(0, rawRing.length - OPFS_DIAGNOSTIC_LIMITS.recentWrites);
    for (let index = start; index < rawRing.length; index += 1) {
      const attempt = rawRing[index] as unknown;
      const attemptedBytes = metric(readField(attempt, 'attemptedBytes'));
      if (attemptedBytes === undefined) continue;
      const rawReturned = readField(attempt, 'returnedBytes');
      const returnedBytes = rawReturned === undefined ? undefined : metric(rawReturned);
      if (
        rawReturned !== undefined &&
        (returnedBytes === undefined || returnedBytes > attemptedBytes)
      ) {
        continue;
      }
      recentWrites.push({
        attemptedBytes,
        ...(returnedBytes !== undefined ? { returnedBytes } : {}),
      });
    }
  }

  const rawProbe = readField(input, 'sizeProbe');
  const size = metric(readField(rawProbe, 'size'));
  const probeError = captureString(
    rawProbe,
    'error',
    OPFS_DIAGNOSTIC_LIMITS.probeErrorBytes,
    truncated,
    'sizeProbeError',
  );
  const sizeProbe =
    size !== undefined || probeError.present
      ? {
          ...(size !== undefined ? { size } : {}),
          ...(probeError.present ? { error: probeError.value } : {}),
        }
      : undefined;

  return {
    offset,
    requestedBytes,
    writeNumber,
    handleAgeMs,
    recentWrites,
    ...(sizeProbe ? { sizeProbe } : {}),
  };
}

export function isConsistentOpfsConnectionProbe(probe: OpfsConnectionProbe): boolean {
  if (probe.outcome === 'ok') return probe.stage === 'file-size' && probe.size !== undefined;
  return (
    probe.size === undefined && (probe.outcome !== 'unavailable' || probe.stage === 'file-size')
  );
}

function sanitizeConnectionProbe(input: unknown): OpfsConnectionProbe | undefined {
  const rawStage = readField(input, 'stage');
  const rawOutcome = readField(input, 'outcome');
  const stage = OPFS_CONNECTION_PROBE_STAGES.find((value) => value === rawStage);
  const outcome = OPFS_CONNECTION_PROBE_OUTCOMES.find((value) => value === rawOutcome);
  if (!stage || !outcome) return undefined;
  const rawCleanup = readField(input, 'cleanup');
  const cleanup = OPFS_CONNECTION_CLEANUP_OUTCOMES.find((value) => value === rawCleanup);
  const size = metric(readField(input, 'size'));
  const probe = {
    stage,
    outcome,
    ...(size !== undefined ? { size } : {}),
    ...(cleanup ? { cleanup } : {}),
  };
  return isConsistentOpfsConnectionProbe(probe) ? probe : undefined;
}

/**
 * Deep-copies only known bounded fields. Unknown properties and invalid
 * optional sections are omitted rather than becoming a new storage error.
 */
export function sanitizeOpfsRestoreDetails(input: unknown): OpfsRestoreFailureDetails | undefined {
  if (!isObject(input)) return undefined;
  try {
    const truncated = new Set<OpfsTruncatedField>();
    const rawTruncated = readField(input, 'truncated');
    if (Array.isArray(rawTruncated)) {
      for (const field of rawTruncated.slice(0, OPFS_DIAGNOSTIC_LIMITS.truncatedFields)) {
        if (typeof field === 'string' && TRUNCATED_FIELD_SET.has(field)) {
          truncated.add(field as OpfsTruncatedField);
        }
      }
    }

    const message = captureString(
      input,
      'message',
      OPFS_DIAGNOSTIC_LIMITS.messageBytes,
      truncated,
      'message',
      true,
    );
    const write = sanitizeWrite(readField(input, 'write'), truncated);
    const connectionProbe = sanitizeConnectionProbe(readField(input, 'connectionProbe'));

    const rawCorrelation = readField(input, 'correlation');
    const requestId = metric(readField(rawCorrelation, 'requestId'), true);
    const rawStreamId = readField(rawCorrelation, 'streamId');
    const streamId = rawStreamId === undefined ? undefined : metric(rawStreamId, true);
    const correlation =
      requestId !== undefined && (rawStreamId === undefined || streamId !== undefined)
        ? { requestId, ...(streamId !== undefined ? { streamId } : {}) }
        : undefined;

    const rawImport = readField(input, 'importContext');
    const expectedInflatedBytes = metric(readField(rawImport, 'expectedInflatedBytes'));
    const pdfFilename = captureString(
      rawImport,
      'pdfFilename',
      OPFS_DIAGNOSTIC_LIMITS.filenameBytes,
      truncated,
      'pdfFilename',
    );
    const backupFilename = captureString(
      rawImport,
      'backupFilename',
      OPFS_DIAGNOSTIC_LIMITS.filenameBytes,
      truncated,
      'backupFilename',
    );
    const importContext =
      expectedInflatedBytes !== undefined || pdfFilename.present || backupFilename.present
        ? {
            ...(expectedInflatedBytes !== undefined ? { expectedInflatedBytes } : {}),
            ...(pdfFilename.present ? { pdfFilename: pdfFilename.value } : {}),
            ...(backupFilename.present ? { backupFilename: backupFilename.value } : {}),
          }
        : undefined;

    const rawLifecycle = readField(input, 'lifecycle');
    const rawVisibility = readField(rawLifecycle, 'visibility');
    const visibility =
      typeof rawVisibility === 'string' && VISIBILITY_SET.has(rawVisibility)
        ? (rawVisibility as OpfsVisibility)
        : undefined;
    const rawTransition = readField(rawLifecycle, 'lastTransition');
    const lastTransition =
      typeof rawTransition === 'string' && TRANSITION_SET.has(rawTransition)
        ? (rawTransition as OpfsLifecycleTransition)
        : undefined;
    const sinceLastTransitionMs = metric(readField(rawLifecycle, 'sinceLastTransitionMs'));
    const browserVersion = captureString(
      rawLifecycle,
      'browserVersion',
      OPFS_DIAGNOSTIC_LIMITS.browserVersionBytes,
      truncated,
      'browserVersion',
    );
    const lifecycle =
      visibility || lastTransition || sinceLastTransitionMs !== undefined || browserVersion.present
        ? {
            ...(visibility ? { visibility } : {}),
            ...(lastTransition ? { lastTransition } : {}),
            ...(sinceLastTransitionMs !== undefined ? { sinceLastTransitionMs } : {}),
            ...(browserVersion.present ? { browserVersion: browserVersion.value } : {}),
          }
        : undefined;

    if (
      !message.present &&
      !write &&
      !connectionProbe &&
      !correlation &&
      !importContext &&
      !lifecycle
    ) {
      return undefined;
    }
    return {
      ...(message.present ? { message: message.value } : {}),
      ...(write ? { write } : {}),
      ...(connectionProbe ? { connectionProbe } : {}),
      ...(correlation ? { correlation } : {}),
      ...(importContext ? { importContext } : {}),
      ...(lifecycle ? { lifecycle } : {}),
      ...(truncated.size > 0 ? { truncated: Array.from(truncated) } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Worker messages cannot supply import filenames or page lifecycle state. */
export function sanitizeOpfsWorkerRestoreDetails(
  input: unknown,
): OpfsRestoreFailureDetails | undefined {
  const details = sanitizeOpfsRestoreDetails(input);
  if (!details) return undefined;
  delete details.importContext;
  delete details.lifecycle;
  if (
    details.message === undefined &&
    !details.write &&
    !details.connectionProbe &&
    !details.correlation
  )
    return undefined;
  details.truncated = details.truncated?.filter(
    (field) => field === 'message' || field === 'sizeProbeError',
  );
  if (details.truncated?.length === 0) delete details.truncated;
  return details;
}

const failureDetailsByError = new WeakMap<object, OpfsFailureDetails>();

export function copyOpfsFailureDetails(
  details: OpfsFailureDetails,
  includeSensitive = true,
): OpfsFailureDetails {
  const rawSite = readField(details, 'site');
  const rawErrorKind = readField(details, 'errorKind');
  const site = isOpfsFailureSite(rawSite) ? rawSite : undefined;
  const errorKind = isOpfsErrorKind(rawErrorKind) ? rawErrorKind : 'unknown';
  if (!includeSensitive) return { ...(site ? { site } : {}), errorKind };

  const rawFrames = readField(details, 'stackFrames');
  const stackFrames = Array.isArray(rawFrames)
    ? rawFrames
        .slice(0, 24)
        .filter((frame): frame is string => typeof frame === 'string')
        .map((frame) => frame.slice(0, 512))
    : undefined;
  const opfsRestore = sanitizeOpfsRestoreDetails(readField(details, 'opfsRestore'));
  const opfsRecovery = sanitizeOpfsRecovery(readField(details, 'opfsRecovery'));
  return {
    ...(site ? { site } : {}),
    errorKind,
    ...(stackFrames && stackFrames.length > 0
      ? {
          stackFrames,
          ...(readField(details, 'stackAtFailureSite') === true
            ? { stackAtFailureSite: true as const }
            : {}),
        }
      : {}),
    ...(opfsRestore ? { opfsRestore } : {}),
    ...(opfsRecovery ? { opfsRecovery } : {}),
  };
}

/** Weakly attaches diagnostic details without adding own properties to errors. */
export function tagOpfsFailure(error: unknown, details: OpfsFailureDetails): void {
  if (!isObject(error)) return;
  try {
    failureDetailsByError.set(error, copyOpfsFailureDetails(details));
  } catch {
    /* tagging is best effort */
  }
}

export function peekOpfsFailure(
  error: unknown,
  includeSensitive = true,
): OpfsFailureDetails | undefined {
  if (!isObject(error)) return undefined;
  try {
    const details = failureDetailsByError.get(error);
    return details ? copyOpfsFailureDetails(details, includeSensitive) : undefined;
  } catch {
    return undefined;
  }
}

/** Reads and removes associated details so sensitive fields have narrow transit. */
export function takeOpfsFailure(
  error: unknown,
  includeSensitive = true,
): OpfsFailureDetails | undefined {
  if (!isObject(error)) return undefined;
  try {
    const details = failureDetailsByError.get(error);
    failureDetailsByError.delete(error);
    return details ? copyOpfsFailureDetails(details, includeSensitive) : undefined;
  } catch {
    return undefined;
  }
}
