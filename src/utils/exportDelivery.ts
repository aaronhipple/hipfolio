export interface PreparedExport {
  blob: Blob;
  filename: string;
  sizeBytes: number;
  autoDownloaded: boolean;
  canShare: boolean;
  shareMimeType: string | null;
  exceedsShareSizeLimit: boolean;
  isAppleStandalone: boolean;
  detail?: string;
  testId?: string;
}

export const BLOB_URL_REVOKE_DELAY_MS = 5 * 60_000;

/**
 * 50 MB — safely below iPadOS WebKit ShareDataReader's 2x ArrayBuffer + SharedBuffer
 * Jetsam ceiling even on 3 GB RAM iPads, while covering all Setlist PDFs, Floor PDFs,
 * ZIPs, Compact Gig Packets, Setlist Sync bundles, JSON backups, and normal single books.
 */
export const MAX_APPLE_WEB_SHARE_BYTES = 50 * 1024 * 1024;
export const STAGING_FLICKER_GUARD_MS = 1_500;

/**
 * Computes a size-scaled fallback duration (6s–16s) for the iPadOS file-staging
 * loading indicator so it automatically settles even if UIKit dismisses QuickLook
 * in-process without firing `visibilitychange` or `window.focus`.
 */
export function computeStagingDurationMs(sizeBytes: number): number {
  const sizeMb = Math.max(0, sizeBytes) / (1024 * 1024);
  const estimated = Math.round(5_500 + sizeMb * 35);
  return Math.min(16_000, Math.max(6_000, estimated));
}

/**
 * Triggers a browser file download for a Blob via a hidden anchor element.
 * Keeps the object URL alive for 5 minutes so iPadOS download confirmation prompts
 * and large multi-hundred-MB archive streams complete cleanly before revocation.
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
  }, BLOB_URL_REVOKE_DELAY_MS);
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
 * Probes whether iOS/iPadOS Web Share Level 2 accepts the given filename and returns
 * the first accepted MIME type candidate (which may be `''`), or `null` if unavailable.
 *
 * Desktop and Android always return `null` so they use clean browser Download Manager
 * auto-download (and avoid Android Chrome's C++ `.gigbundle` extension block).
 */
export function resolveAppleShareMimeType(filename: string, fallbackType?: string): string | null {
  if (!isAppleTouchDevice()) {
    return null;
  }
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
    try {
      const probe = new File(['0'], filename, candidate ? { type: candidate } : undefined);
      if (navigator.canShare({ files: [probe] })) {
        return candidate;
      }
    } catch {
      // Ignore File / canShare probing errors and try next candidate
    }
  }

  return null;
}

/**
 * Determines whether automatic post-await anchor download should be deferred
 * in favor of an explicit fresh-gesture Download / Share card.
 *
 * On iPadOS/iOS WebKit, transient user activation expires ~5s after a tap, causing
 * programmatic post-worker `anchor.click()` downloads to be silently dropped.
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
 * Prepares an exported Blob for delivery: auto-downloads immediately on Desktop/Android,
 * or defers to an explicit fresh-gesture Share/Download card on iPadOS/iOS and expired standalone PWAs.
 */
export function deliverPreparedExport(
  input: { blob: Blob; filename: string; detail?: string; testId?: string },
  downloadFn?: (blob: Blob, filename: string) => void,
): PreparedExport {
  const appleTouch = isAppleTouchDevice();
  const standalone = isStandalonePwa();
  const exceedsShareSizeLimit = appleTouch && input.blob.size > MAX_APPLE_WEB_SHARE_BYTES;
  const shareMimeType =
    appleTouch && !exceedsShareSizeLimit
      ? resolveAppleShareMimeType(input.filename, input.blob.type)
      : null;
  const canShare = shareMimeType !== null;
  const defer = shouldDeferAutoDownload();

  if (!defer) {
    (downloadFn ?? triggerBlobDownload)(input.blob, input.filename);
  }

  return {
    blob: input.blob,
    filename: input.filename,
    sizeBytes: input.blob.size,
    autoDownloaded: !defer,
    canShare,
    shareMimeType,
    exceedsShareSizeLimit,
    isAppleStandalone: appleTouch && standalone,
    detail: input.detail,
    testId: input.testId,
  };
}

/**
 * Invokes the native iOS/iPadOS Share Sheet with ONLY `{ files: [file] }`
 * (preserving the iPadOS "Save to Files" action).
 */
export async function sharePreparedExport(
  item: Pick<PreparedExport, 'blob' | 'filename'> & { shareMimeType?: string | null },
): Promise<'shared' | 'cancelled' | 'unsupported'> {
  if (item.blob.size > MAX_APPLE_WEB_SHARE_BYTES) {
    return 'unsupported';
  }

  const acceptedMime =
    item.shareMimeType !== undefined
      ? item.shareMimeType
      : resolveAppleShareMimeType(item.filename, item.blob.type);

  if (
    acceptedMime === null ||
    typeof navigator === 'undefined' ||
    typeof navigator.share !== 'function' ||
    typeof File === 'undefined'
  ) {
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
    const errName =
      err instanceof Error
        ? err.name
        : typeof err === 'object' && err !== null && 'name' in err
          ? String((err as { name: unknown }).name)
          : '';
    if (errName === 'AbortError' || errName === 'InvalidStateError') {
      return 'cancelled';
    }
    throw err;
  }
}
