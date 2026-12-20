import { strToU8, zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../../storage/hash';
import { runExperimentalBundleRestore } from '../../bundleService';
import { restoreRangeSource } from './ranges';

const manifest = (overrides: Record<string, unknown> = {}) =>
  strToU8(
    JSON.stringify({
      schemaVersion: 1,
      exportedAt: 1,
      scope: 'full',
      books: [],
      pdfFiles: [],
      songs: [],
      charts: [],
      projects: [],
      setlists: [],
      ...overrides,
    }),
  );

function pdfFile(id: string) {
  return { id, filename: 'private.pdf', pageCount: 1, byteSize: 1, createdAt: 1 };
}

describe('restore archive dependency hooks', () => {
  it('uses the optional proof hook and bypasses resolveLocal for archive and reference proofs', async () => {
    const data = Uint8Array.of(1, 2, 3);
    const hash = await sha256Hex(data);
    const missing = 'b'.repeat(64);
    const zip = zipSync({
      'manifest.json': manifest({ pdfFiles: [pdfFile(hash), pdfFile(missing)] }),
      [`blobs/${hash}.bin`]: data,
    });
    const openTarget = vi.fn();
    const resolveLocal = vi.fn(async () => {
      throw new Error('resolveLocal must be bypassed when proveLocal is supplied');
    });
    const proveLocal = vi.fn(async (candidate: string) =>
      candidate === hash ? data.length : null,
    );
    const result = await runExperimentalBundleRestore(restoreRangeSource(zip), {
      resolveLocal,
      openTarget,
      proveLocal,
    });
    expect(result).toMatchObject({
      verifiedArchiveBlobCount: 0,
      reusedLocalBlobCount: 1,
      missingReferencedPdfCount: 1,
    });
    expect(proveLocal.mock.calls).toEqual([[hash], [missing]]);
    expect(resolveLocal).not.toHaveBeenCalled();
    expect(openTarget).not.toHaveBeenCalled();
  });

  it('uses hasLocal for metadata-only presence without proving or resolving payload bytes', async () => {
    const hash = await sha256Hex(Uint8Array.of(1));
    const zip = zipSync({
      'manifest.json': manifest({ scope: 'setlist', pdfFiles: [pdfFile(hash)] }),
    });
    const resolveLocal = vi.fn(async () => {
      throw new Error('resolveLocal must be bypassed when hasLocal is supplied');
    });
    const proveLocal = vi.fn(async () => {
      throw new Error('metadata-only restore must not call proveLocal');
    });
    const hasLocal = vi.fn(async (candidate: string) => candidate === hash);
    const result = await runExperimentalBundleRestore(restoreRangeSource(zip), {
      resolveLocal,
      openTarget: vi.fn(),
      hasLocal,
      proveLocal,
    });
    expect(result).toMatchObject({
      presentUnverifiedPdfCount: 1,
      reusedLocalBlobCount: 0,
      missingReferencedPdfCount: 0,
    });
    expect(hasLocal).toHaveBeenCalledWith(hash);
    expect(resolveLocal).not.toHaveBeenCalled();
    expect(proveLocal).not.toHaveBeenCalled();
  });
});
