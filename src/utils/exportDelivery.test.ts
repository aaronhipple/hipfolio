// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canShareExportFile,
  deliverPreparedExport,
  formatExportByteSize,
  sharePreparedExport,
  shouldDeferAutoDownload,
} from './exportDelivery';

describe('exportDelivery', () => {
  const originalUserAgent = navigator.userAgent;
  const originalPlatform = navigator.platform;
  const originalMaxTouchPoints = navigator.maxTouchPoints;
  const originalMatchMedia = window.matchMedia;
  const originalStandalone = (navigator as { standalone?: boolean }).standalone;
  const originalUserActivation = (navigator as { userActivation?: { isActive: boolean } })
    .userActivation;
  const originalShare = navigator.share;
  const originalCanShare = navigator.canShare;

  const setNavigatorProp = (key: string, value: unknown) => {
    Object.defineProperty(navigator, key, {
      configurable: true,
      writable: true,
      value,
    });
  };

  afterEach(() => {
    setNavigatorProp('userAgent', originalUserAgent);
    setNavigatorProp('platform', originalPlatform);
    setNavigatorProp('maxTouchPoints', originalMaxTouchPoints);
    setNavigatorProp('standalone', originalStandalone);
    setNavigatorProp('userActivation', originalUserActivation);
    setNavigatorProp('share', originalShare);
    setNavigatorProp('canShare', originalCanShare);
    window.matchMedia = originalMatchMedia;
    vi.restoreAllMocks();
  });

  it('formats byte sizes across B, KB, MB, and GB', () => {
    expect(formatExportByteSize(512)).toBe('512 B');
    expect(formatExportByteSize(2048)).toBe('2.0 KB');
    expect(formatExportByteSize(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatExportByteSize(2 * 1024 ** 3)).toBe('2.0 GB');
  });

  it('auto-downloads immediately on Desktop/Android when deferral is not needed', () => {
    setNavigatorProp('userAgent', 'Mozilla/5.0 (X11; Linux x86_64) Chrome/126.0.0.0');
    setNavigatorProp('platform', 'Linux x86_64');
    setNavigatorProp('maxTouchPoints', 0);

    expect(shouldDeferAutoDownload()).toBe(false);

    const downloadSpy = vi.fn();
    const blob = new Blob(['hello'], { type: 'application/pdf' });
    const prepared = deliverPreparedExport({ blob, filename: 'charts.pdf' }, downloadSpy);

    expect(prepared.autoDownloaded).toBe(true);
    expect(downloadSpy).toHaveBeenCalledWith(blob, 'charts.pdf');
  });

  it('defers auto-download on iPadOS Safari (iPad UA)', () => {
    setNavigatorProp(
      'userAgent',
      'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
    );
    expect(shouldDeferAutoDownload()).toBe(true);

    const downloadSpy = vi.fn();
    const blob = new Blob(['hello'], { type: 'application/pdf' });
    const prepared = deliverPreparedExport({ blob, filename: 'charts.pdf' }, downloadSpy);

    expect(prepared.autoDownloaded).toBe(false);
    expect(downloadSpy).not.toHaveBeenCalled();
  });

  it('defers auto-download on iPadOS desktop-class UA (MacIntel + maxTouchPoints > 1)', () => {
    setNavigatorProp(
      'userAgent',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
    );
    setNavigatorProp('platform', 'MacIntel');
    setNavigatorProp('maxTouchPoints', 5);

    expect(shouldDeferAutoDownload()).toBe(true);

    const downloadSpy = vi.fn();
    const blob = new Blob(['hello'], { type: 'application/pdf' });
    const prepared = deliverPreparedExport({ blob, filename: 'charts.pdf' }, downloadSpy);

    expect(prepared.autoDownloaded).toBe(false);
    expect(downloadSpy).not.toHaveBeenCalled();
  });

  it('defers auto-download in Standalone PWA when userActivation.isActive is false', () => {
    setNavigatorProp('userAgent', 'Mozilla/5.0 (Linux; Android 14) Chrome/126.0.0.0');
    setNavigatorProp('platform', 'Linux armv8l');
    setNavigatorProp('maxTouchPoints', 5);
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(display-mode: standalone)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    setNavigatorProp('userActivation', { isActive: false });

    expect(shouldDeferAutoDownload()).toBe(true);
  });

  it('probes canShare accurately for Chromium (rejects .gigbundle) vs WebKit (accepts .gigbundle)', () => {
    setNavigatorProp('share', vi.fn());

    // Chromium-like: allows .pdf and .zip, rejects .gigbundle
    setNavigatorProp('canShare', (data?: ShareData) => {
      const f = data?.files?.[0];
      if (!f) return false;
      return f.name.endsWith('.pdf') || f.name.endsWith('.zip');
    });

    expect(canShareExportFile('setlist.pdf')).toBe(true);
    expect(canShareExportFile('charts.zip')).toBe(true);
    expect(canShareExportFile('backup.gigbundle')).toBe(false);

    // WebKit-like: accepts .gigbundle with application/octet-stream
    setNavigatorProp('canShare', (data?: ShareData) => {
      const f = data?.files?.[0];
      return Boolean(f && f.type === 'application/octet-stream');
    });

    expect(canShareExportFile('backup.gigbundle')).toBe(true);
  });

  it('sharePreparedExport calls navigator.share with ONLY { files: [File] }, handles AbortError, and rethrows other errors', async () => {
    const shareMock = vi.fn().mockResolvedValue(undefined);
    setNavigatorProp('share', shareMock);
    setNavigatorProp('canShare', () => true);

    const blob = new Blob(['pdf-bytes'], { type: 'application/pdf' });
    const res = await sharePreparedExport({ blob, filename: 'gig.pdf' });

    expect(res).toBe('shared');
    expect(shareMock).toHaveBeenCalledTimes(1);
    const shareArg = shareMock.mock.calls[0][0] as ShareData;
    expect(Object.keys(shareArg)).toEqual(['files']);
    expect(shareArg.title).toBeUndefined();
    expect(shareArg.text).toBeUndefined();
    expect(shareArg.files).toHaveLength(1);
    expect(shareArg.files?.[0]).toBeInstanceOf(File);
    expect(shareArg.files?.[0].name).toBe('gig.pdf');

    // AbortError & InvalidStateError -> 'cancelled'
    const abortErr = new DOMException('Share cancelled', 'AbortError');
    shareMock.mockRejectedValueOnce(abortErr);
    await expect(sharePreparedExport({ blob, filename: 'gig.pdf' })).resolves.toBe('cancelled');

    const invalidStateErr = new DOMException('Share already in progress', 'InvalidStateError');
    shareMock.mockRejectedValueOnce(invalidStateErr);
    await expect(sharePreparedExport({ blob, filename: 'gig.pdf' })).resolves.toBe('cancelled');

    // Non-abort error -> rethrown
    shareMock.mockRejectedValueOnce(new Error('Share failed'));
    await expect(sharePreparedExport({ blob, filename: 'gig.pdf' })).rejects.toThrow(
      'Share failed',
    );
  });
});
