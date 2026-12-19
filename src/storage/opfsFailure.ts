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

export type OpfsStructuredErrorKind = Extract<OpfsErrorKind, 'unsupported' | 'missing-stream'>;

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

const failureDetailsByError = new WeakMap<object, OpfsFailureDetails>();

function copyFailureDetails(details: OpfsFailureDetails): OpfsFailureDetails | undefined {
  const site = isOpfsFailureSite(details.site) ? details.site : undefined;
  const errorKind = isOpfsErrorKind(details.errorKind) ? details.errorKind : 'unknown';
  const stackFrames =
    Array.isArray(details.stackFrames) &&
    details.stackFrames.every((frame) => typeof frame === 'string')
      ? [...details.stackFrames]
      : undefined;
  return {
    ...(site ? { site } : {}),
    errorKind,
    ...(stackFrames
      ? { stackFrames, stackAtFailureSite: details.stackAtFailureSite === true ? true : undefined }
      : {}),
  };
}

/** Weakly attaches diagnostic details without adding own properties to errors. */
export function tagOpfsFailure(error: unknown, details: OpfsFailureDetails): void {
  if (!isObject(error)) return;
  const copied = copyFailureDetails(details);
  if (!copied) return;
  try {
    failureDetailsByError.set(error, copied);
  } catch {
    /* tagging is best effort */
  }
}

export function peekOpfsFailure(error: unknown): OpfsFailureDetails | undefined {
  if (!isObject(error)) return undefined;
  try {
    const details = failureDetailsByError.get(error);
    return details ? copyFailureDetails(details) : undefined;
  } catch {
    return undefined;
  }
}

/** Reads and removes associated details so stack frames are only narrow transit. */
export function takeOpfsFailure(error: unknown): OpfsFailureDetails | undefined {
  if (!isObject(error)) return undefined;
  try {
    const details = failureDetailsByError.get(error);
    failureDetailsByError.delete(error);
    return details ? copyFailureDetails(details) : undefined;
  } catch {
    return undefined;
  }
}
