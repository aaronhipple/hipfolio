import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as recorder from '../../../diagnostics/recorder';
import { DiagnosticReportSchema } from '../../../diagnostics/reportSchema';
import { sha256Hex } from '../../../storage/hash';
import {
  previewExperimentalBundleRestore,
  runExperimentalBundleRestore,
} from '../../bundleService';
import { readRestoreZipIndex } from '../../bundleZipPreview';
import { RESTORE_CHUNK_BYTES, restoreRangeSource } from './ranges';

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

function footerless(...entries: [string, Uint8Array][]): Uint8Array {
  const parts = entries.map(([name, bytes]) => {
    const zip = zipSync({ [name]: [bytes, { level: 0 }] });
    const directoryOffset = new DataView(zip.buffer).getUint32(zip.length - 6, true);
    return zip.subarray(0, directoryOffset);
  });
  const zip = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    zip.set(part, offset);
    offset += part.length;
  }
  return zip;
}

function sink() {
  const target = {
    writeAt: vi.fn(async (_offset: number, _bytes: Uint8Array) => {}),
    seal: vi.fn(async () => {}),
    discard: vi.fn(async () => {}),
  };
  return { target, openTarget: vi.fn(async () => target), resolveLocal: vi.fn(async () => null) };
}

function capture() {
  return DiagnosticReportSchema.parse(JSON.parse(recorder.getDiagnosticReport())).events.filter(
    (event) => event.restoreArchive,
  );
}

function pdfFile(id: string) {
  return { id, filename: 'private-filename.pdf', pageCount: 1, byteSize: 1, createdAt: 1 };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await recorder.clearDiagnostics();
});

describe('experimental gigbundle archive restore', () => {
  it('reuses the preview index; reads exact STORE ranges only after each acknowledgement', async () => {
    await recorder.enableDiagnostics();
    const data = new Uint8Array(2 * RESTORE_CHUNK_BYTES + 7).fill(19);
    const hash = await sha256Hex(data);
    const name = `blobs/${hash}.bin`;
    const bytes = zipSync({ 'manifest.json': manifest(), [name]: [data, { level: 0 }] });
    const source = restoreRangeSource(bytes);
    const entry = (await readRestoreZipIndex(source)).find((e) => e.name === name);
    if (!entry) throw new Error('Missing fixture entry');
    const read = vi.fn(source.read);
    const preview = await previewExperimentalBundleRestore({ size: source.size, read });
    expect(preview.embeddedBlobBytes).toBe(data.length);
    expect(
      read.mock.calls.every(
        ([offset, length]) =>
          offset + length <= entry.dataOffset || offset >= entry.dataOffset + data.length,
      ),
    ).toBe(true);
    read.mockClear();
    const deps = sink();
    const write = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    deps.target.writeAt.mockImplementationOnce(async () => {
      started.resolve();
      await write.promise;
    });
    const running = runExperimentalBundleRestore(preview, deps);
    try {
      await Promise.race([started.promise, running]);
      expect(read.mock.calls).toEqual([[entry.dataOffset, RESTORE_CHUNK_BYTES]]);
      expect(deps.target.writeAt).toHaveBeenCalledTimes(1);
      expect(deps.target.seal).not.toHaveBeenCalled();
      // No per-chunk event was persisted or added to the report while stalled.
      expect(capture().map(({ phase }) => phase)).toEqual(['preview']);
    } finally {
      write.resolve();
      await running;
    }
    expect(await running).toMatchObject({ verifiedArchiveBlobCount: 1, reusedLocalBlobCount: 0 });
    expect(read.mock.calls).toEqual([
      [entry.dataOffset, RESTORE_CHUNK_BYTES],
      [entry.dataOffset + RESTORE_CHUNK_BYTES, RESTORE_CHUNK_BYTES],
      [entry.dataOffset + 2 * RESTORE_CHUNK_BYTES, 7],
    ]);
    expect(deps.target.writeAt.mock.calls.map(([offset, chunk]) => [offset, chunk.length])).toEqual(
      [
        [0, RESTORE_CHUNK_BYTES],
        [RESTORE_CHUNK_BYTES, RESTORE_CHUNK_BYTES],
        [2 * RESTORE_CHUNK_BYTES, 7],
      ],
    );
    expect(deps.target.seal).toHaveBeenCalledOnce();
    expect(capture().at(-1)?.restoreArchive).toMatchObject({
      rangeCount: 3,
      rangeBytes: data.length,
      maxRangeBytes: RESTORE_CHUNK_BYTES,
      peakPendingBytes: RESTORE_CHUNK_BYTES,
    });
  });

  it('does not resolve the next payload while the first target has an unacknowledged seal', async () => {
    const first = Uint8Array.of(1);
    const second = Uint8Array.of(2);
    const firstId = await sha256Hex(first);
    const secondId = await sha256Hex(second);
    const zip = zipSync({
      'manifest.json': manifest(),
      [`blobs/${firstId}.bin`]: first,
      [`blobs/${secondId}.bin`]: second,
    });
    const deps = sink();
    const resolveLocal = vi.fn(async () => null);
    const resume = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    deps.target.seal.mockImplementationOnce(async () => {
      started.resolve();
      await resume.promise;
    });
    const running = runExperimentalBundleRestore(restoreRangeSource(zip), {
      ...deps,
      resolveLocal,
    });
    try {
      await Promise.race([started.promise, running]);
      expect(resolveLocal.mock.calls).toEqual([[firstId]]);
      expect(deps.openTarget.mock.calls).toEqual([[firstId, first.length]]);
    } finally {
      resume.resolve();
      await running;
    }
    expect(resolveLocal.mock.calls).toEqual([[firstId], [secondId]]);
    expect(await running).toMatchObject({ verifiedArchiveBlobCount: 2 });
  });

  it('proves local bytes by SHA and does not read either embedded copy', async () => {
    const data = new Uint8Array([1, 2, 3]);
    const hash = await sha256Hex(data);
    const name = `blobs/${hash}.bin`;
    const bytes = footerless(['manifest.json', manifest()], [name, data], [name, data]);
    const source = restoreRangeSource(bytes);
    const entries = (await readRestoreZipIndex(source)).filter((e) => e.name === name);
    const read = vi.fn(async (offset: number, length: number) => {
      if (
        entries.some(
          (e) => offset < e.dataOffset + e.compressedSize && offset + length > e.dataOffset,
        )
      ) {
        throw new Error('Unexpected archived payload read');
      }
      return source.read(offset, length);
    });
    const deps = sink();
    const local = restoreRangeSource(data);
    const proofRead = vi.fn(local.read);
    const result = await runExperimentalBundleRestore(
      { size: source.size, read },
      {
        ...deps,
        resolveLocal: async (id) => (id === hash ? { size: local.size, read: proofRead } : null),
      },
    );
    expect(proofRead.mock.calls).toEqual([[0, data.length]]);
    expect(result).toMatchObject({ verifiedArchiveBlobCount: 0, reusedLocalBlobCount: 1 });
    expect(deps.openTarget).not.toHaveBeenCalled();
  });

  it('preserves equivalent repeats, but rejects a later body that contradicts its header', async () => {
    const payload = Uint8Array.of(1, 2, 3);
    const name = `blobs/${await sha256Hex(payload)}.bin`;
    const bytes = footerless(['manifest.json', manifest()], [name, payload], [name, payload]);
    const deps = sink();
    const preview = await previewExperimentalBundleRestore(restoreRangeSource(bytes));
    expect(preview).toMatchObject({ embeddedBlobCount: 1, embeddedBlobBytes: 3 });
    expect(await runExperimentalBundleRestore(preview, deps)).toMatchObject({
      verifiedArchiveBlobCount: 1,
    });
    expect(deps.openTarget).toHaveBeenCalledOnce();
    bytes[bytes.length - 1] ^= 0xff;
    const other = sink();
    await expect(runExperimentalBundleRestore(preview, other)).rejects.toThrow(/CRC/);
    expect(other.target.seal).not.toHaveBeenCalled();
    expect(other.target.discard).toHaveBeenCalledOnce();
  });

  it.each([
    ['nested', 'folder/manifest.json', manifest()],
    ['different root', 'manifest.json', manifest({ scope: 'setlist' })],
  ])(
    'rejects competing %s manifests both before confirmation and at direct entry',
    async (_label, name, other) => {
      const source = restoreRangeSource(footerless(['manifest.json', manifest()], [name, other]));
      await expect(previewExperimentalBundleRestore(source)).rejects.toThrow(/manifest/i);
      const deps = sink();
      await expect(runExperimentalBundleRestore(source, deps)).rejects.toThrow(/manifest/i);
      expect(deps.openTarget).not.toHaveBeenCalled();
    },
  );

  it('validates the manifest body and schema before accepting either path', async () => {
    const badCrc = footerless(['manifest.json', manifest()]);
    badCrc[badCrc.length - 1] ^= 1;
    const badSchema = footerless(['manifest.json', strToU8('{}')]);
    for (const [bytes, error] of [
      [badCrc, /CRC/],
      [badSchema, /exportedAt/],
    ] as const) {
      const source = restoreRangeSource(bytes);
      const deps = sink();
      await expect(previewExperimentalBundleRestore(source)).rejects.toThrow(error);
      await expect(runExperimentalBundleRestore(source, deps)).rejects.toThrow(error);
      expect(deps.openTarget).not.toHaveBeenCalled();
    }
  });

  it('accepts a metadata-only Setlist Sync ZIP with presence-only semantics', async () => {
    const data = Uint8Array.of(1);
    const hash = await sha256Hex(data);
    const bytes = zipSync({
      'manifest.json': manifest({ scope: 'setlist', pdfFiles: [pdfFile(hash.toUpperCase())] }),
    });
    const deps = sink();
    const read = vi.fn(async () => {
      throw new Error('Metadata-only import must not prove local payloads');
    });
    const preview = await previewExperimentalBundleRestore(restoreRangeSource(bytes));
    expect(preview).toMatchObject({ embeddedBlobCount: 0, scope: 'setlist' });
    expect(
      await runExperimentalBundleRestore(preview, {
        ...deps,
        resolveLocal: async (id) => (id === hash ? { size: 1, read } : null),
      }),
    ).toMatchObject({
      presentUnverifiedPdfCount: 1,
      reusedLocalBlobCount: 0,
      missingReferencedPdfCount: 0,
    });
    expect(await runExperimentalBundleRestore(preview, deps)).toMatchObject({
      missingReferencedPdfCount: 1,
    });
    expect(read).not.toHaveBeenCalled();
    expect(deps.openTarget).not.toHaveBeenCalled();
  });

  it('records first post-preview source failure privately, not as corruption or sink failure', async () => {
    await recorder.enableDiagnostics();
    const name = `blobs/${await sha256Hex(Uint8Array.of(99))}.bin`;
    const bytes = zipSync({ 'manifest.json': manifest(), [name]: Uint8Array.of(99) });
    const source = restoreRangeSource(bytes);
    const problem = new DOMException('secret-provider-path', 'NotReadableError');
    let fault = false;
    const preview = await previewExperimentalBundleRestore({
      size: source.size,
      read: async (offset, length) => {
        if (fault) throw problem;
        return source.read(offset, length);
      },
    });
    fault = true;
    const deps = sink();
    deps.target.discard.mockRejectedValue(new Error('secret-cleanup-failure'));
    await expect(runExperimentalBundleRestore(preview, deps)).rejects.toBe(problem);
    expect(deps.target.discard).toHaveBeenCalledOnce();
    expect(deps.target.seal).not.toHaveBeenCalled();
    expect(capture().at(-1)).toMatchObject({
      phase: 'extract-verify',
      outcome: 'error',
      restoreArchive: { failure: 'source-read', rangeCount: 1, peakPendingBytes: 0 },
    });
    const raw = recorder.getDiagnosticReport();
    for (const secret of [name, 'secret-provider-path', 'secret-cleanup-failure'])
      expect(raw).not.toContain(secret);
  });

  it('bounds actual DEFLATE output on the runner and refuses SHA mismatch despite valid CRC', async () => {
    await recorder.enableDiagnostics();
    const data = new Uint8Array(1024 * 1024).fill(7);
    const correct = await sha256Hex(data);
    const name = `blobs/${correct}.bin`;
    const deps = sink();
    const result = await runExperimentalBundleRestore(
      restoreRangeSource(zipSync({ 'manifest.json': manifest(), [name]: data })),
      deps,
    );
    expect(result.verifiedArchiveBlobCount).toBe(1);
    expect(capture().at(-1)?.restoreArchive).toMatchObject({
      decoderOutputBytes: expect.any(Number),
      maxDecoderAllocationBytes: 64 * 1024,
      peakPendingBytes: 64 * 1024,
    });
    expect(capture().at(-1)?.restoreArchive?.decoderOutputBytes).toBeGreaterThanOrEqual(
      data.length,
    );
    const other = sink();
    await expect(
      runExperimentalBundleRestore(
        restoreRangeSource(
          zipSync({ 'manifest.json': manifest(), [`blobs/${'a'.repeat(64)}.bin`]: data }),
        ),
        other,
      ),
    ).rejects.toThrow(/SHA-256/);
    expect(other.target.seal).not.toHaveBeenCalled();
    expect(other.target.discard).toHaveBeenCalledOnce();
    expect(capture().at(-1)?.restoreArchive?.failure).toBe('sha256');
  });

  it('rejects selection of the experimental seam in a production environment', async () => {
    vi.stubEnv('PROD', true);
    const read = vi.fn(async () => new Uint8Array(0));
    const input = { size: 0, read };
    const deps = sink();
    await expect(previewExperimentalBundleRestore(input)).rejects.toThrow(/disabled in production/);
    await expect(runExperimentalBundleRestore(input, deps)).rejects.toThrow(
      /disabled in production/,
    );
    expect(read).not.toHaveBeenCalled();
    expect(deps.openTarget).not.toHaveBeenCalled();
  });
});
