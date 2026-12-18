import { type Unzipped, unzip } from 'fflate';
import type { PdfOutlineItem } from '../../pdf/types';

export interface LoadedFile {
  name: string;
  bytes: Uint8Array;
  relativePath?: string;
}

export const MAX_ZIP_ENTRIES = 500;
export const MAX_ZIP_DECOMPRESSED_BYTES = 250 * 1024 * 1024;

export function asyncUnzip(data: Uint8Array): Promise<Unzipped> {
  return new Promise((resolve, reject) => {
    let entryCount = 0;
    let totalOriginalBytes = 0;
    let limitError: Error | null = null;

    unzip(
      data,
      {
        filter(file) {
          entryCount += 1;
          totalOriginalBytes += file.originalSize ?? 0;
          if (entryCount > MAX_ZIP_ENTRIES) {
            limitError = new Error(`ZIP archive exceeds maximum entry count (${MAX_ZIP_ENTRIES}).`);
            return false;
          }
          if (totalOriginalBytes > MAX_ZIP_DECOMPRESSED_BYTES) {
            limitError = new Error('ZIP archive exceeds maximum decompressed size limit (250 MB).');
            return false;
          }
          return true;
        },
      },
      (err, unzipped) => {
        if (limitError) {
          reject(limitError);
        } else if (err) {
          reject(err);
        } else {
          resolve(unzipped);
        }
      },
    );
  });
}

export function hasValidBookmarks(items: PdfOutlineItem[]): boolean {
  for (const item of items) {
    if (item.pageNumber !== null && item.pageNumber >= 1 && (item.title?.trim().length ?? 0) > 0) {
      return true;
    }
    if (item.items && hasValidBookmarks(item.items)) {
      return true;
    }
  }
  return false;
}

export function formatDetectedBy(detectedBy?: string): string {
  switch (detectedBy) {
    case 'folder':
      return 'folder';
    case 'filename':
      return 'filename';
    case 'pdf-text':
      return 'pdf text';
    case 'batch':
      return 'batch';
    default:
      return detectedBy ?? 'auto';
  }
}
