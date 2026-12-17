// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BLOB_URL_REVOKE_DELAY_MS,
  deliverPreparedExport,
  formatExportByteSize,
  shouldDeferAutoDownload,
  triggerBlobDownload,
} from './exportDelivery';

describe('exportDelivery', () => {
  const originalUserAgent = navigator.userAgent;
  const originalPlatform = navigator.platform;
  const originalMaxTouchPoints = navigator.maxTouchPoints;
  const originalMatchMedia = window.matchMedia;
  const originalStandalone = (navigator as { standalone?: boolean }).standalone;
  const originalUserActivation = (navigator as { userActivation?: { isActive: boolean } })
    .userActivation;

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

  it('triggerBlobDownload clicks a hidden download anchor and revokes object URL after 5 minutes', () => {
    vi.useFakeTimers();
    try {
      const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test-export');
      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

      const blob = new Blob(['archive-bytes'], { type: 'application/octet-stream' });
      triggerBlobDownload(blob, 'hipfolio-books.gigbundle');

      expect(createSpy).toHaveBeenCalledWith(blob);
      expect(clickSpy).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(60_000);
      expect(revokeSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(BLOB_URL_REVOKE_DELAY_MS - 60_000);
      expect(revokeSpy).toHaveBeenCalledWith('blob:test-export');
    } finally {
      vi.useRealTimers();
    }
  });
});
