export const RESTORE_OBJECT_CHUNK_BYTES = 512 * 1024;
export const PRIVATE_OPFS_DIRECTORY = 'restore-objects';

export type PrivateOpfsOperation =
  | { op: 'open' }
  | { op: 'write'; offset: number; buffer: ArrayBuffer }
  | { op: 'seal'; size: number };

export type PrivateOpfsCommand = { seq: number; id: string } & PrivateOpfsOperation;

/** Only `unsettled` leaves native ownership unknown. Other replies guarantee no live handle. */
export type PrivateOpfsAck = { seq: number; id: string } & (
  | { result: 'ok' | 'unsupported' | 'unsettled' }
  | { result: 'failed'; name: string }
);
