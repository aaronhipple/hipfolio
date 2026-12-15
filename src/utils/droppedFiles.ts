/**
 * Extracts all Files from a drag-and-drop DataTransfer, recursively traversing
 * any dropped directories via `webkitGetAsEntry()` and preserving relative paths
 * (`webkitRelativePath`) so folder-based transposition detection works seamlessly.
 */

interface FileSystemEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath?: string;
}

interface FileSystemFileEntryLike extends FileSystemEntryLike {
  isFile: true;
  file: (success: (file: File) => void, error?: (err: unknown) => void) => void;
}

interface FileSystemDirectoryReaderLike {
  readEntries: (
    success: (entries: FileSystemEntryLike[]) => void,
    error?: (err: unknown) => void,
  ) => void;
}

interface FileSystemDirectoryEntryLike extends FileSystemEntryLike {
  isDirectory: true;
  createReader: () => FileSystemDirectoryReaderLike;
}

type DataTransferItemWithEntry = DataTransferItem & {
  webkitGetAsEntry?: () => FileSystemEntryLike | null;
};

function attachRelativePath(file: File, relativePath: string): File {
  const existing = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
  if (existing && existing.length > 0) return file;
  try {
    Object.defineProperty(file, 'webkitRelativePath', {
      value: relativePath,
      configurable: true,
      enumerable: true,
    });
  } catch {
    // Fallback if non-configurable in some environment
  }
  return file;
}

function readAllDirectoryEntries(
  dirEntry: FileSystemDirectoryEntryLike,
): Promise<FileSystemEntryLike[]> {
  return new Promise((resolve) => {
    const reader = dirEntry.createReader();
    const collected: FileSystemEntryLike[] = [];

    const readBatch = () => {
      reader.readEntries(
        (batch) => {
          if (!batch || batch.length === 0) {
            resolve(collected);
          } else {
            collected.push(...batch);
            readBatch();
          }
        },
        () => resolve(collected),
      );
    };

    readBatch();
  });
}

async function traverseEntry(entry: FileSystemEntryLike, parentPath: string): Promise<File[]> {
  const relPath = parentPath ? `${parentPath}/${entry.name}` : entry.name;

  if (entry.isFile) {
    const fileEntry = entry as FileSystemFileEntryLike;
    return new Promise((resolve) => {
      fileEntry.file(
        (file) => resolve([attachRelativePath(file, relPath)]),
        () => resolve([]),
      );
    });
  }

  if (entry.isDirectory) {
    const dirEntry = entry as FileSystemDirectoryEntryLike;
    const children = await readAllDirectoryEntries(dirEntry);
    const nested = await Promise.all(children.map((child) => traverseEntry(child, relPath)));
    return nested.flat();
  }

  return [];
}

/**
 * Must be called synchronously inside the `drop` event handler (before awaiting
 * anything else), because browsers clear `dataTransfer.items` after the event
 * dispatch completes.
 */
export async function extractFilesFromDataTransfer(
  dataTransfer: DataTransfer | null | undefined,
): Promise<File[]> {
  if (!dataTransfer) return [];

  // Capture entries synchronously while the drop event is active
  const entries: FileSystemEntryLike[] = [];
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (let i = 0; i < dataTransfer.items.length; i++) {
      const item = dataTransfer.items[i] as DataTransferItemWithEntry | undefined;
      if (!item || typeof item.webkitGetAsEntry !== 'function') continue;
      const entry = item.webkitGetAsEntry();
      if (entry) entries.push(entry);
    }
  }

  if (entries.length > 0) {
    const nested = await Promise.all(entries.map((entry) => traverseEntry(entry, '')));
    const flat = nested.flat();
    if (flat.length > 0) return flat;
  }

  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return Array.from<File>(dataTransfer.files);
  }

  return [];
}
