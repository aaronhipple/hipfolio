import { describe, expect, it } from 'vitest';
import { extractFilesFromDataTransfer } from './droppedFiles';

describe('extractFilesFromDataTransfer', () => {
  it('recursively traverses nested directories across multiple readEntries batches and sets webkitRelativePath', async () => {
    const makeFileEntry = (name: string) => ({
      isFile: true as const,
      isDirectory: false as const,
      name,
      file: (cb: (f: File) => void) =>
        cb(new File(['%PDF-1.4'], name, { type: 'application/pdf' })),
    });

    const bbDir = {
      isFile: false as const,
      isDirectory: true as const,
      name: 'Bb',
      createReader: () => {
        let calls = 0;
        return {
          readEntries: (cb: (entries: unknown[]) => void) => {
            calls += 1;
            if (calls === 1) cb([makeFileEntry('Beatrice.pdf')]);
            else if (calls === 2) cb([makeFileEntry('Skylark.pdf')]);
            else cb([]);
          },
        };
      },
    };

    const rootDir = {
      isFile: false as const,
      isDirectory: true as const,
      name: 'dist',
      createReader: () => {
        let done = false;
        return {
          readEntries: (cb: (entries: unknown[]) => void) => {
            if (!done) {
              done = true;
              cb([bbDir]);
            } else {
              cb([]);
            }
          },
        };
      },
    };

    const fakeDataTransfer = {
      items: [{ webkitGetAsEntry: () => rootDir }],
      files: [],
    } as unknown as DataTransfer;

    const files = await extractFilesFromDataTransfer(fakeDataTransfer);
    expect(files).toHaveLength(2);
    expect((files[0] as File & { webkitRelativePath?: string }).webkitRelativePath).toBe(
      'dist/Bb/Beatrice.pdf',
    );
    expect((files[1] as File & { webkitRelativePath?: string }).webkitRelativePath).toBe(
      'dist/Bb/Skylark.pdf',
    );
  });

  it('falls back to dataTransfer.files when webkitGetAsEntry is unavailable', async () => {
    const file = new File(['%PDF-1.4'], 'Tune.pdf', { type: 'application/pdf' });
    const fakeDataTransfer = {
      items: [],
      files: [file],
    } as unknown as DataTransfer;

    const files = await extractFilesFromDataTransfer(fakeDataTransfer);
    expect(files).toEqual([file]);
  });
});
