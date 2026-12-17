export interface PreparedExport {
  blob: Blob;
  filename: string;
  sizeBytes: number;
  autoDownloaded: boolean;
  detail?: string;
  testId?: string;
}

export const BLOB_URL_REVOKE_DELAY_MS = 5 * 60_000;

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
 * Determines whether automatic post-await anchor download should be deferred
 * in favor of an explicit fresh-gesture Download tap.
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
 * or defers to an explicit fresh-gesture Download card on iPadOS/iOS and expired standalone PWAs.
 */
export function deliverPreparedExport(
  input: { blob: Blob; filename: string; detail?: string; testId?: string },
  downloadFn?: (blob: Blob, filename: string) => void,
): PreparedExport {
  const defer = shouldDeferAutoDownload();

  if (!defer) {
    (downloadFn ?? triggerBlobDownload)(input.blob, input.filename);
  }

  return {
    blob: input.blob,
    filename: input.filename,
    sizeBytes: input.blob.size,
    autoDownloaded: !defer,
    detail: input.detail,
    testId: input.testId,
  };
}
