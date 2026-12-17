export interface PreparedExport {
  blob: Blob;
  filename: string;
  sizeBytes: number;
  canShare: boolean;
  shareMimeType?: string | null;
  autoDownloaded: boolean;
  detail?: string;
  testId?: string;
}

/**
 * Triggers a browser file download for a Blob via a hidden anchor element.
 */
export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 60_000);
}

/**
 * Formats a byte count into a human-readable export size label.
 */
export function formatExportByteSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 ** 3) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/**
 * Returns true on iOS / iPadOS devices (including desktop-class Safari on iPadOS).
 */
export function isAppleTouchDevice(): boolean {
  if (typeof navigator === 'undefined') {
    return false;
  }
  return (
    /iPad|iPhone|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

/**
 * Returns true when running as an installed Home Screen / Standalone PWA.
 */
export function isStandalonePwa(): boolean {
  if (
    typeof navigator !== 'undefined' &&
    (navigator as { standalone?: boolean }).standalone === true
  ) {
    return true;
  }
  if (typeof window !== 'undefined') {
    return window.matchMedia?.('(display-mode: standalone)').matches === true;
  }
  return false;
}

/**
 * Determines whether automatic post-await anchor download should be deferred
 * in favor of an explicit fresh-gesture Share / Download UI.
 */
export function shouldDeferAutoDownload(): boolean {
  if (isAppleTouchDevice()) {
    return true;
  }
  if (
    isStandalonePwa() &&
    typeof navigator !== 'undefined' &&
    'userActivation' in navigator &&
    (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation
      ?.isActive === false
  ) {
    return true;
  }
  return false;
}

/**
 * Probes `navigator.canShare` with a 1-byte dummy File to find the first
 * MIME type accepted by the host platform for this filename extension.
 */
export function resolveAcceptedShareMimeType(
  filename: string,
  fallbackType?: string,
): string | null {
  if (
    typeof navigator === 'undefined' ||
    typeof navigator.share !== 'function' ||
    typeof navigator.canShare !== 'function' ||
    typeof File === 'undefined'
  ) {
    return null;
  }

  const lower = filename.toLowerCase();
  let candidates: string[];
  if (lower.endsWith('.pdf')) {
    candidates = ['application/pdf'];
  } else if (lower.endsWith('.zip')) {
    candidates = ['application/zip'];
  } else if (lower.endsWith('.json')) {
    candidates = ['application/json', 'text/plain'];
  } else if (lower.endsWith('.gigbundle')) {
    candidates = ['application/octet-stream', 'application/zip', ''];
  } else {
    candidates = Array.from(new Set([fallbackType || 'application/octet-stream', '']));
  }

  for (const candidate of candidates) {
    const probe = new File(['0'], filename, candidate ? { type: candidate } : undefined);
    try {
      if (navigator.canShare({ files: [probe] })) {
        return candidate;
      }
    } catch {
      // Try next candidate MIME type
    }
  }

  return null;
}

/**
 * Returns true if the current browser/device supports sharing this file via Web Share API.
 */
export function canShareExportFile(filename: string, fallbackType?: string): boolean {
  return resolveAcceptedShareMimeType(filename, fallbackType) !== null;
}

/**
 * Prepares an exported Blob for delivery: auto-downloads immediately on Desktop/Android,
 * or defers to an explicit fresh-gesture action card on iPadOS/iOS and expired standalone PWAs.
 */
export function deliverPreparedExport(
  input: { blob: Blob; filename: string; detail?: string; testId?: string },
  downloadFn?: (blob: Blob, filename: string) => void,
): PreparedExport {
  const shareMimeType = resolveAcceptedShareMimeType(input.filename, input.blob.type);
  const canShare = shareMimeType !== null;
  const defer = shouldDeferAutoDownload();

  if (!defer) {
    (downloadFn ?? triggerBlobDownload)(input.blob, input.filename);
  }

  return {
    blob: input.blob,
    filename: input.filename,
    sizeBytes: input.blob.size,
    canShare,
    shareMimeType,
    autoDownloaded: !defer,
    detail: input.detail,
    testId: input.testId,
  };
}

function getErrorName(err: unknown): string | null {
  if (err instanceof Error) {
    return err.name;
  }
  if (typeof err === 'object' && err !== null && 'name' in err) {
    const name = (err as { name?: unknown }).name;
    return typeof name === 'string' ? name : null;
  }
  return null;
}

/**
 * Shares a prepared export via the native Share Sheet (`navigator.share`).
 * Passes ONLY `{ files: [file] }` so iOS/iPadOS UIActivityViewController
 * reliably exposes "Save to Files" and AirDrop.
 */
export async function sharePreparedExport(
  item: Pick<PreparedExport, 'blob' | 'filename' | 'shareMimeType'>,
): Promise<'shared' | 'cancelled' | 'unsupported'> {
  const acceptedMime =
    item.shareMimeType !== undefined
      ? item.shareMimeType
      : resolveAcceptedShareMimeType(item.filename, item.blob.type);
  if (acceptedMime === null) {
    return 'unsupported';
  }

  const file = new File(
    [item.blob],
    item.filename,
    acceptedMime ? { type: acceptedMime } : undefined,
  );

  try {
    await navigator.share({ files: [file] });
    return 'shared';
  } catch (err) {
    const errName = getErrorName(err);
    if (errName === 'AbortError' || errName === 'InvalidStateError') {
      return 'cancelled';
    }
    throw err;
  }
}
