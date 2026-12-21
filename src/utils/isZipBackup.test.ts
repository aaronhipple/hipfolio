import { describe, expect, it, vi } from 'vitest';
import {
  hasZipSignature,
  isBundleCandidate,
  isZipBackup,
  ZipSignatureReadError,
} from './isZipBackup';

describe('isZipBackup', () => {
  it('matches only bundle candidate extensions case-insensitively', () => {
    expect(isBundleCandidate({ name: 'backup.gigbundle' })).toBe(true);
    expect(isBundleCandidate({ name: 'backup.JSON' })).toBe(true);
    expect(isBundleCandidate({ name: 'backup.zip' })).toBe(false);
    expect(isBundleCandidate({ name: 'backup.gigbundle.txt' })).toBe(false);
  });

  it('detects the bounded two-byte PK signature', async () => {
    const file = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'renamed.json');
    const slice = vi.spyOn(file, 'slice');
    await expect(isZipBackup(file)).resolves.toBe(true);
    expect(slice).toHaveBeenCalledWith(0, 2);
    expect(hasZipSignature(new Uint8Array([0x50]))).toBe(false);
    expect(hasZipSignature(new Uint8Array([0x50, 0x4b]))).toBe(true);
  });

  it('treats non-PK content as non-ZIP regardless of filename', async () => {
    const file = new File(['{"schemaVersion":1}'], 'backup.gigbundle');
    await expect(isZipBackup(file)).resolves.toBe(false);
    await expect(isZipBackup(new File([], 'empty.json'))).resolves.toBe(false);
  });

  it('reports a signature read failure without falling through', async () => {
    const file = new File([new Uint8Array([0x50, 0x4b])], 'backup.json');
    Object.defineProperty(file, 'slice', {
      configurable: true,
      value: () => {
        throw new Error('disk read failed');
      },
    });
    await expect(isZipBackup(file)).rejects.toBeInstanceOf(ZipSignatureReadError);
    await expect(isZipBackup(file)).rejects.toMatchObject({
      message: expect.stringContaining('Could not read the selected file'),
    });
  });
});
