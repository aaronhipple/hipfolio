// @vitest-environment node
// Native Blob participates in fake-indexeddb's structured clone.
import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { blobStore as defaultBlobStore } from '../../../storage/blobStore';
import { db as defaultDb } from '../../../storage/db';
import { sha256Hex } from '../../../storage/hash';
import { runExperimentalBundleRestore } from '../../bundleService';
import { restoreRangeSource } from './ranges';

function serialLocks() {
  const queues = new Map<string, Promise<unknown>>();
  return {
    request<T>(name: string, _options: LockOptions, callback: () => Promise<T>): Promise<T> {
      const result = (queues.get(name) ?? Promise.resolve()).then(callback);
      queues.set(
        name,
        result.catch(() => undefined),
      );
      return result;
    },
  };
}

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

afterEach(async () => {
  await defaultDb.delete();
  if (originalNavigator) {
    Object.defineProperty(globalThis, 'navigator', originalNavigator);
  } else {
    Reflect.deleteProperty(globalThis, 'navigator');
  }
});

describe('experimental restore default scoped adapter', () => {
  it('writes privately through withRestoreObjects and reclaims unselected temporary rows on scope exit', async () => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { locks: serialLocks(), storage: undefined },
    });
    const data = Uint8Array.of(1, 2, 3, 4);
    const hash = await sha256Hex(data);
    const manifest = {
      schemaVersion: 1,
      exportedAt: 1,
      scope: 'full',
      books: [],
      pdfFiles: [
        {
          id: hash,
          filename: 'private.pdf',
          pageCount: 1,
          byteSize: data.length,
          createdAt: 1,
        },
      ],
      songs: [],
      charts: [],
      projects: [],
      setlists: [],
    };
    const zip = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      [`blobs/${hash}.bin`]: data,
    });

    const result = await runExperimentalBundleRestore(restoreRangeSource(zip));

    expect(result).toMatchObject({
      verifiedArchiveBlobCount: 1,
      reusedLocalBlobCount: 0,
      missingReferencedPdfCount: 0,
    });
    // The default temporary owner is not retained, so scope exit reclaims both
    // the unselected object row and its private chunks.
    expect(await defaultDb.restoreObjects.count()).toBe(0);
    expect(await defaultDb.blobChunks.count()).toBe(0);
    expect(await defaultDb.blobCatalog.count()).toBe(0);
    expect(await defaultDb.pdfFiles.count()).toBe(0);
    expect(await defaultBlobStore.has(hash)).toBe(false);
  });
});
