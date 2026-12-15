import { triggerBlobDownload } from '../services/setlistExportService';

function resolveShareMimeType(blob: Blob, filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.zip')) return 'application/zip';
  if (lower.endsWith('.json')) return 'application/json';
  // Use application/zip for .gigbundle so iOS/Android Share Sheets accept it cleanly
  if (lower.endsWith('.gigbundle')) return 'application/zip';
  return blob.type || 'application/octet-stream';
}

export function buildShareableFile(blob: Blob, filename: string): File {
  const mime = resolveShareMimeType(blob, filename);
  return new File([blob], filename, { type: mime });
}

/**
 * Feature-detects whether the current browser/OS supports sharing the given file
 * via the native Web Share API (`navigator.share({ files })`).
 */
export function canShareFile(blob: Blob, filename: string): boolean {
  if (
    typeof navigator === 'undefined' ||
    typeof navigator.share !== 'function' ||
    typeof navigator.canShare !== 'function'
  ) {
    return false;
  }
  try {
    const file = buildShareableFile(blob, filename);
    return navigator.canShare({ files: [file] });
  } catch {
    return false;
  }
}

/**
 * Opens the native OS Share Sheet for `blob` (must be called directly from a user gesture on iOS/iPadOS).
 * Falls back to a browser download if sharing fails for a non-cancellation reason.
 */
export async function shareFile(
  blob: Blob,
  filename: string,
  title?: string,
): Promise<'shared' | 'cancelled' | 'fallback-downloaded'> {
  if (!canShareFile(blob, filename)) {
    triggerBlobDownload(blob, filename);
    return 'fallback-downloaded';
  }
  try {
    const file = buildShareableFile(blob, filename);
    await navigator.share({
      files: [file],
      ...(title ? { title } : {}),
    });
    return 'shared';
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return 'cancelled';
    }
    triggerBlobDownload(blob, filename);
    return 'fallback-downloaded';
  }
}
