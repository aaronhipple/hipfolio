import Dexie from 'dexie';
import {
  OPFS_ERROR_KINDS,
  OPFS_FAILURE_SITES,
  type OpfsErrorKind,
  type OpfsFailureSite,
} from '../storage/opfsFailure';
import {
  beginTransferDiagnostic,
  emitTransferDiagnostic,
  isTransferDiagnosticActive,
} from './recorder';
import {
  DIAGNOSTIC_CODES,
  type DiagnosticCode,
  type DiagnosticOutcome,
  RESTORE_ARCHIVE_FAILURES,
  type RestoreArchiveFailure,
  type RestoreArchiveSummary,
  type TransferBackend,
  type TransferDelivery,
  type TransferDirection,
  type TransferEntry,
  type TransferFields,
  type TransferHandoff,
  type TransferPhase,
} from './reportSchema';

export type {
  OpfsErrorKind,
  OpfsFailureSite,
  RestoreArchiveFailure,
  RestoreArchiveSummary,
  TransferBackend,
  TransferDelivery,
  TransferDirection,
  TransferEntry,
  TransferFields,
  TransferHandoff,
  TransferPhase,
};
export { OPFS_ERROR_KINDS, OPFS_FAILURE_SITES, RESTORE_ARCHIVE_FAILURES };

export interface TransferTrace {
  event(
    phase: TransferPhase,
    outcome: DiagnosticOutcome,
    fields?: TransferFields,
    checkpoint?: boolean,
  ): void;
  /** True only while the originating diagnostic report/generation is valid. */
  canCaptureStack?: () => boolean;
}

const taggedErrors = new WeakMap<object, DiagnosticCode>();
const VALID_CODES: ReadonlySet<string> = new Set<string>(DIAGNOSTIC_CODES);
const DEXIE_NAME_CODES = new Map<string, DiagnosticCode>([
  ['DatabaseClosedError', 'idb-reconnect'],
  ['QuotaExceededError', 'quota-exceeded'],
]);

const NOOP_TRACE: TransferTrace = { event: () => {}, canCaptureStack: () => false };
const CHECKPOINT_START_PHASES = new Set<TransferPhase>([
  'preview',
  'file-access',
  'extract-verify',
  'blob-write',
  'prepare',
  'package',
  'handoff',
]);

/** Avoid adding per-chunk observers to transfers that started with recording off. */
export function isNoopTransferTrace(trace: TransferTrace): boolean {
  return trace === NOOP_TRACE;
}

function isObject(value: unknown): value is object {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function readTrustedField(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function isDomException(value: object): value is DOMException {
  try {
    return typeof DOMException !== 'undefined' && value instanceof DOMException;
  } catch {
    return false;
  }
}

function isOfficialDexieError(value: object): boolean {
  try {
    return value instanceof Error && value instanceof Dexie.DexieError;
  } catch {
    return false;
  }
}

function dexieErrorCode(error: object): DiagnosticCode | null {
  try {
    if (!isOfficialDexieError(error)) return null;
    const name = readTrustedField(error, 'name');
    if (typeof name !== 'string') return null;
    const officialNames: readonly string[] = Object.values(Dexie.errnames);
    if (!officialNames.includes(name)) return null;
    return DEXIE_NAME_CODES.get(name) ?? null;
  } catch {
    return null;
  }
}

export function transferErrorCode(error: unknown): DiagnosticCode {
  try {
    if (!isObject(error)) return 'unknown';
    const tagged = taggedErrors.get(error);
    if (tagged && VALID_CODES.has(tagged)) return tagged;

    let candidate: object = error;
    for (let depth = 0; depth < 6; depth++) {
      if (isDomException(candidate) && candidate.name === 'QuotaExceededError')
        return 'quota-exceeded';
      if (!isOfficialDexieError(candidate)) break;
      const name = readTrustedField(candidate, 'name');
      const inner = readTrustedField(candidate, 'inner');
      if ((name === 'DatabaseClosedError' || name === 'OpenFailedError') && inner != null) {
        if (!isObject(inner)) break;
        candidate = inner;
        continue;
      }
      return dexieErrorCode(candidate) ?? 'unknown';
    }
  } catch {
    /* unknown causes stay unknown */
  }
  return 'unknown';
}

export function tagTransferError(error: Error, code: DiagnosticCode): Error {
  try {
    if (isObject(error) && VALID_CODES.has(code)) {
      taggedErrors.set(error, code);
    }
  } catch {
    /* tagging is best effort and never retains the exception */
  }
  return error;
}

function sampleUsage(): TransferFields {
  const sample: TransferFields = {};
  try {
    if (typeof navigator === 'undefined') return sample;
    const storage = navigator.storage as StorageManager | undefined;
    if (!storage || typeof storage.estimate !== 'function') return sample;
    const estimate = storage.estimate();
    if (!estimate || typeof estimate.then !== 'function') return sample;
    void estimate
      .then((result) => {
        try {
          if (!result || typeof result !== 'object') return;
          const usage = result.usage;
          const quota = result.quota;
          if (
            typeof usage === 'number' &&
            Number.isFinite(usage) &&
            usage >= 0 &&
            usage <= Number.MAX_SAFE_INTEGER
          ) {
            sample.usageBytes = usage;
          }
          if (
            typeof quota === 'number' &&
            Number.isFinite(quota) &&
            quota >= 0 &&
            quota <= Number.MAX_SAFE_INTEGER
          ) {
            sample.quotaBytes = quota;
          }
        } catch {
          /* partial estimates are optional */
        }
      })
      .catch(() => {});
  } catch {
    /* usage sampling is best effort */
  }
  return sample;
}

function copyFields(
  source: TransferFields | undefined,
  sample: TransferFields,
  allowSensitiveFields: boolean,
): TransferFields {
  const output: TransferFields = {};
  if (source !== undefined && isObject(source)) {
    const direction = readTrustedField(source, 'direction');
    if (direction !== undefined) output.direction = direction as TransferDirection;
    const code = readTrustedField(source, 'code');
    if (code !== undefined) output.code = code as DiagnosticCode;
    const irreversible = readTrustedField(source, 'irreversible');
    if (irreversible !== undefined)
      output.irreversible = irreversible as TransferFields['irreversible'];
    const irreversibleStatus = readTrustedField(source, 'irreversibleStatus');
    if (irreversibleStatus !== undefined)
      output.irreversibleStatus = irreversibleStatus as TransferFields['irreversibleStatus'];
    const durationMs = readTrustedField(source, 'durationMs');
    if (durationMs !== undefined) output.durationMs = durationMs as number;
    const extractStep = readTrustedField(source, 'extractStep');
    if (extractStep !== undefined)
      output.extractStep = extractStep as TransferFields['extractStep'];
    const bytes = readTrustedField(source, 'bytes');
    if (bytes !== undefined) output.bytes = bytes as number;
    const count = readTrustedField(source, 'count');
    if (count !== undefined) output.count = count as number;
    const writtenPdfCount = readTrustedField(source, 'writtenPdfCount');
    if (writtenPdfCount !== undefined) output.writtenPdfCount = writtenPdfCount as number;
    const skippedPdfCount = readTrustedField(source, 'skippedPdfCount');
    if (skippedPdfCount !== undefined) output.skippedPdfCount = skippedPdfCount as number;
    const backend = readTrustedField(source, 'backend');
    if (backend !== undefined) output.backend = backend as TransferBackend;
    const delivery = readTrustedField(source, 'delivery');
    if (delivery !== undefined) output.delivery = delivery as TransferDelivery;
    const handoff = readTrustedField(source, 'handoff');
    if (handoff !== undefined) output.handoff = handoff as TransferHandoff;
    const site = readTrustedField(source, 'site');
    if (site !== undefined) output.site = site as OpfsFailureSite;
    const errorKind = readTrustedField(source, 'errorKind');
    if (errorKind !== undefined) output.errorKind = errorKind as OpfsErrorKind;
    const idbRecovery = readTrustedField(source, 'idbRecovery');
    if (idbRecovery !== undefined)
      output.idbRecovery = idbRecovery as TransferFields['idbRecovery'];
    const restoreArchive = readTrustedField(source, 'restoreArchive');
    if (restoreArchive !== undefined)
      output.restoreArchive = restoreArchive as TransferFields['restoreArchive'];
    if (allowSensitiveFields && extractStep === undefined) {
      const stackFrames = readTrustedField(source, 'stackFrames');
      if (stackFrames !== undefined) {
        output.stackFrames = stackFrames as string[];
        if (readTrustedField(source, 'stackAtFailureSite') === true) {
          output.stackAtFailureSite = true;
        }
      }
      const opfsRestore = readTrustedField(source, 'opfsRestore');
      if (opfsRestore !== undefined)
        output.opfsRestore = opfsRestore as TransferFields['opfsRestore'];
      const recovery = readTrustedField(source, 'opfsRecovery');
      if (recovery !== undefined) output.opfsRecovery = recovery as TransferFields['opfsRecovery'];
    }
    const usageBytes = readTrustedField(source, 'usageBytes');
    if (usageBytes !== undefined) output.usageBytes = usageBytes as number;
    const quotaBytes = readTrustedField(source, 'quotaBytes');
    if (quotaBytes !== undefined) output.quotaBytes = quotaBytes as number;
  }
  if (output.usageBytes === undefined && sample.usageBytes !== undefined)
    output.usageBytes = sample.usageBytes;
  if (output.quotaBytes === undefined && sample.quotaBytes !== undefined)
    output.quotaBytes = sample.quotaBytes;
  return output;
}

function explicitCheckpoint(
  fields: TransferFields | undefined,
  checkpoint: boolean | undefined,
): boolean | undefined {
  if (typeof checkpoint === 'boolean') return checkpoint;
  if (fields !== undefined && isObject(fields)) {
    const flag = readTrustedField(fields, 'checkpoint');
    if (typeof flag === 'boolean') return flag;
  }
  return undefined;
}

export interface RestoreArchiveTrace {
  /** Record one exact source range request. */
  range(bytes: number): void;
  /** Record a decoder observation; outputBytes is the incremental decoded delta. */
  decoder(outputBytes: number, allocatedOutputBytes: number, retainedInputBytes: number): void;
  /** Record outstanding bytes, retaining the peak. */
  pending(bytes: number): void;
  /** Record the first archive failure operation. */
  fail(operation: RestoreArchiveFailure): void;
  /** Emit the bounded archive summary once. */
  finish(outcome: 'ok' | 'failed'): void;
}

const VALID_RESTORE_ARCHIVE_FAILURES: ReadonlySet<string> = new Set<string>(
  RESTORE_ARCHIVE_FAILURES,
);
const MAX_METRIC = Number.MAX_SAFE_INTEGER;

function boundedMetric(value: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(Math.floor(value), MAX_METRIC);
}

function addMetric(current: number, value: number): number {
  return value >= MAX_METRIC - current ? MAX_METRIC : current + value;
}

export function createRestoreArchiveTrace(
  trace: TransferTrace,
  phase: 'preview' | 'extract-verify',
): RestoreArchiveTrace | undefined {
  if (isNoopTransferTrace(trace)) return undefined;

  let rangeCount = 0;
  let rangeBytes = 0;
  let maxRangeBytes = 0;
  let decoderOutputBytes = 0;
  let maxDecoderAllocationBytes = 0;
  let maxDecoderRetainedInputBytes = 0;
  let peakPendingBytes = 0;
  let failure: RestoreArchiveFailure | undefined;
  let finished = false;

  return {
    range(bytes) {
      const bounded = boundedMetric(bytes);
      if (bounded === undefined) return;
      rangeCount = addMetric(rangeCount, 1);
      rangeBytes = addMetric(rangeBytes, bounded);
      if (bounded > maxRangeBytes) maxRangeBytes = bounded;
    },
    decoder(outputBytes, allocatedOutputBytes, retainedInputBytes) {
      const output = boundedMetric(outputBytes);
      const allocated = boundedMetric(allocatedOutputBytes);
      const retained = boundedMetric(retainedInputBytes);
      if (output === undefined || allocated === undefined || retained === undefined) return;
      decoderOutputBytes = addMetric(decoderOutputBytes, output);
      if (allocated > maxDecoderAllocationBytes) maxDecoderAllocationBytes = allocated;
      if (retained > maxDecoderRetainedInputBytes) maxDecoderRetainedInputBytes = retained;
    },
    pending(bytes) {
      const bounded = boundedMetric(bytes);
      if (bounded === undefined) return;
      if (bounded > peakPendingBytes) peakPendingBytes = bounded;
    },
    fail(operation) {
      if (failure !== undefined) return;
      if (typeof operation === 'string' && VALID_RESTORE_ARCHIVE_FAILURES.has(operation)) {
        failure = operation as RestoreArchiveFailure;
      }
    },
    finish(outcome) {
      if (finished) return;
      if (outcome !== 'ok' && outcome !== 'failed') return;
      finished = true;
      const summary: RestoreArchiveSummary = {
        rangeCount,
        rangeBytes,
        maxRangeBytes,
        decoderOutputBytes,
        maxDecoderAllocationBytes,
        maxDecoderRetainedInputBytes,
        peakPendingBytes,
        ...(failure === undefined ? {} : { failure }),
      };
      try {
        trace.event(phase, outcome === 'ok' ? 'ok' : 'error', { restoreArchive: summary }, true);
      } catch {
        /* diagnostics never disrupt application behavior */
      }
    },
  };
}

export function startTransferTrace(
  direction: TransferDirection,
  entry: TransferEntry = 'service',
): TransferTrace {
  try {
    const capture = beginTransferDiagnostic(entry, direction);
    if (!capture) return NOOP_TRACE;
    const usage = sampleUsage();
    return {
      event(phase, outcome, fields, checkpoint) {
        try {
          // In particular, do not invoke getters on sensitive fields from a
          // disabled, cleared, expired, or replaced capture generation.
          if (!isTransferDiagnosticActive(capture)) return;
          const explicit = explicitCheckpoint(fields, checkpoint);
          const decision =
            explicit ??
            (outcome === 'started' && CHECKPOINT_START_PHASES.has(phase)
              ? true
              : phase === 'metadata-batch' && outcome === 'ok'
                ? false
                : undefined);
          emitTransferDiagnostic(
            capture,
            entry,
            phase,
            outcome,
            copyFields(fields, usage, isTransferDiagnosticActive(capture)),
            decision,
          );
        } catch {
          /* diagnostics never disrupt application behavior */
        }
      },
      canCaptureStack: () => {
        try {
          return isTransferDiagnosticActive(capture);
        } catch {
          return false;
        }
      },
    };
  } catch {
    return NOOP_TRACE;
  }
}
