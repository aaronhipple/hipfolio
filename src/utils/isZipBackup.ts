const BUNDLE_CANDIDATE_PATTERN = /\.(?:gigbundle|json)$/i;

/** Filename-level candidate picker; never proof of the actual container format. */
export function isBundleCandidate(file: { name: string }): boolean {
  return BUNDLE_CANDIDATE_PATTERN.test(file.name);
}

/** Legacy bounded ZIP signature check (two-byte PK local-header magic). */
export function hasZipSignature(header: Uint8Array): boolean {
  return header.byteLength >= 2 && header[0] === 0x50 && header[1] === 0x4b;
}

export const ZIP_SIGNATURE_READ_ERROR_MESSAGE =
  'Could not read the selected file to verify whether it is a ZIP backup. Try selecting it again.';

export class ZipSignatureReadError extends Error {
  constructor(cause: unknown) {
    super(ZIP_SIGNATURE_READ_ERROR_MESSAGE, { cause });
    this.name = 'ZipSignatureReadError';
  }
}

/**
 * Reads only the first two bytes to determine the actual container format.
 * Callers should fail closed with user-visible feedback when this rejects,
 * without falling back to another import route.
 */
export async function isZipBackup(file: Blob): Promise<boolean> {
  let header: Uint8Array;
  try {
    header = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  } catch (error) {
    throw new ZipSignatureReadError(error);
  }
  return hasZipSignature(header);
}
