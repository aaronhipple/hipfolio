export const RESTORE_OBJECT_CHUNK_BYTES = 512 * 1024;
export const PRIVATE_OPFS_DIRECTORY = 'restore-objects';

export const PRIVATE_OPFS_FAILURE_REASONS = [
  'connection-lost',
  'access-handle-closed',
  'invalid-state',
  'quota-exceeded',
  'security-error',
  'not-found',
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
  'not-supported',
  'unknown',
] as const;
export type PrivateOpfsFailureReason = (typeof PRIVATE_OPFS_FAILURE_REASONS)[number];

export type PrivateOpfsOperation =
  | { op: 'open' }
  | { op: 'write'; offset: number; buffer: ArrayBuffer }
  | { op: 'seal'; size: number };

export type PrivateOpfsCommand = { seq: number; id: string } & PrivateOpfsOperation;

/** Only `unsettled` leaves native ownership unknown. Other replies guarantee no live handle. */
export type PrivateOpfsAck = { seq: number; id: string } & (
  | { result: 'ok' | 'unsupported' | 'unsettled' }
  | { result: 'failed'; reason: PrivateOpfsFailureReason }
);
