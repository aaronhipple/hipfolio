// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TransferFields, TransferTrace } from '../diagnostics/transferTrace';
import {
  BLOB_URL_REVOKE_DELAY_MS,
  computeStagingDurationMs,
  deliverPreparedExport,
  formatExportByteSize,
  MAX_APPLE_WEB_SHARE_BYTES,
  resolveAppleShareMimeType,
  sharePreparedExport,
  shouldDeferAutoDownload,
  triggerBlobDownload,
} from './exportDelivery';

describe('exportDelivery', () => {
  const navKeys = [
    'userAgent',
    'platform',
    'maxTouchPoints',
    'standalone',
    'userActivation',
    'share',
    'canShare',
  ] as const;
  const originalDescriptors = new Map<string, PropertyDescriptor | undefined>(
    navKeys.map((k) => [k, Object.getOwnPropertyDescriptor(navigator, k)]),
  );
  const originalMatchMedia = window.matchMedia;

  const setNavigatorProp = (key: string, value: unknown) => {
    Object.defineProperty(navigator, key, {
      configurable: true,
      writable: true,
      value,
    });
  };

  afterEach(() => {
    for (const [k, desc] of originalDescriptors) {
      if (desc) {
        Object.defineProperty(navigator, k, desc);
      } else {
        Reflect.deleteProperty(navigator, k);
      }
    }
    window.matchMedia = originalMatchMedia;
    vi.restoreAllMocks();
  });

  it('formats byte sizes across B, KB, MB, and GB and scales staging duration safely between 6s and 16s', () => {
    expect(formatExportByteSize(512)).toBe('512 B');
    expect(formatExportByteSize(2048)).toBe('2.0 KB');
    expect(formatExportByteSize(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatExportByteSize(2 * 1024 ** 3)).toBe('2.0 GB');

    expect(computeStagingDurationMs(0)).toBe(6_000);
    expect(computeStagingDurationMs(60 * 1024 * 1024)).toBe(7_600);
    expect(computeStagingDurationMs(500 * 1024 * 1024)).toBe(16_000);
  });

  const createTraceSpy = () => {
    const event = vi.fn(
      (
        phase: Parameters<TransferTrace['event']>[0],
        outcome: Parameters<TransferTrace['event']>[1],
        fields?: TransferFields,
      ) => {
        void phase;
        void outcome;
        void fields;
      },
    );
    const trace: TransferTrace = { event };
    return { trace, event };
  };

  it('traces deferred delivery as no handoff yet, not unavailable/unsupported', () => {
    setNavigatorProp(
      'userAgent',
      'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
    );
    const { trace, event } = createTraceSpy();
    const blob = new Blob(['hello'], { type: 'application/octet-stream' });

    deliverPreparedExport({ blob, filename: 'packet.gigbundle', trace });

    expect(event).toHaveBeenCalledTimes(1);
    expect(event).toHaveBeenCalledWith('handoff', 'ok', { delivery: 'deferred' });
  });

  it('traces download success as unconfirmed and keeps unknown/aborted causes honest', () => {
    setNavigatorProp('userAgent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0.0.0');
    setNavigatorProp('platform', 'Win32');
    setNavigatorProp('maxTouchPoints', 0);
    const blob = new Blob(['hello'], { type: 'application/octet-stream' });

    const success = createTraceSpy();
    deliverPreparedExport({ blob, filename: 'backup.zip', trace: success.trace }, vi.fn());
    expect(success.event).toHaveBeenNthCalledWith(1, 'handoff', 'started', {
      delivery: 'download',
      handoff: 'requested',
    });
    expect(success.event).toHaveBeenNthCalledWith(2, 'handoff', 'ok', {
      delivery: 'download',
      handoff: 'unconfirmed',
    });

    const aborted = createTraceSpy();
    const abortErr = new Error('interrupted');
    abortErr.name = 'AbortError';
    expect(() =>
      deliverPreparedExport({ blob, filename: 'backup.zip', trace: aborted.trace }, () => {
        throw abortErr;
      }),
    ).toThrow(abortErr);
    expect(aborted.event).toHaveBeenLastCalledWith('handoff', 'cancelled', {
      delivery: 'download',
    });

    const failed = createTraceSpy();
    const flatErr = new Error('flattened failure');
    expect(() =>
      deliverPreparedExport({ blob, filename: 'backup.zip', trace: failed.trace }, () => {
        throw flatErr;
      }),
    ).toThrow(flatErr);
    expect(failed.event).toHaveBeenLastCalledWith('handoff', 'error', {
      code: 'unknown',
      delivery: 'download',
      handoff: 'unavailable',
    });
  });

  it('traces share success as unconfirmed and AbortError as interruption without dismissal proof', async () => {
    setNavigatorProp(
      'userAgent',
      'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
    );
    setNavigatorProp('canShare', vi.fn().mockReturnValue(true));
    const blob = new Blob(['packet'], { type: 'application/octet-stream' });

    const success = createTraceSpy();
    setNavigatorProp('share', vi.fn().mockResolvedValue(undefined));
    await expect(
      sharePreparedExport({
        blob,
        filename: 'gig.gigbundle',
        shareMimeType: 'application/octet-stream',
        trace: success.trace,
      }),
    ).resolves.toBe('shared');
    expect(success.event).toHaveBeenNthCalledWith(1, 'handoff', 'started', {
      delivery: 'share',
      handoff: 'requested',
    });
    expect(success.event).toHaveBeenNthCalledWith(2, 'handoff', 'ok', {
      delivery: 'share',
      handoff: 'unconfirmed',
    });

    const aborted = createTraceSpy();
    const abortErr = new Error('No share targets');
    abortErr.name = 'AbortError';
    setNavigatorProp('share', vi.fn().mockRejectedValue(abortErr));
    await expect(
      sharePreparedExport({
        blob,
        filename: 'gig.gigbundle',
        shareMimeType: 'application/octet-stream',
        trace: aborted.trace,
      }),
    ).resolves.toBe('cancelled');
    expect(aborted.event).toHaveBeenLastCalledWith('handoff', 'cancelled', {
      delivery: 'share',
    });
  });

  it('auto-downloads immediately on Desktop/Android with canShare=false even if navigator.share exists', () => {
    setNavigatorProp('userAgent', 'Mozilla/5.0 (Linux; Android 14) Chrome/126.0.0.0');
    setNavigatorProp('platform', 'Linux armv8l');
    setNavigatorProp('maxTouchPoints', 5);
    setNavigatorProp('share', vi.fn().mockResolvedValue(undefined));
    setNavigatorProp('canShare', vi.fn().mockReturnValue(true));

    expect(shouldDeferAutoDownload()).toBe(false);
    expect(resolveAppleShareMimeType('library.gigbundle')).toBeNull();

    const downloadSpy = vi.fn();
    const blob = new Blob(['hello'], { type: 'application/octet-stream' });
    const prepared = deliverPreparedExport({ blob, filename: 'library.gigbundle' }, downloadSpy);

    expect(prepared.autoDownloaded).toBe(true);
    expect(prepared.canShare).toBe(false);
    expect(prepared.shareMimeType).toBeNull();
    expect(prepared.exceedsShareSizeLimit).toBe(false);
    expect(prepared.isAppleStandalone).toBe(false);
    expect(downloadSpy).toHaveBeenCalledWith(blob, 'library.gigbundle');
  });

  it('defers auto-download and enables Web Share on iPadOS when size <= 50 MB', async () => {
    setNavigatorProp(
      'userAgent',
      'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
    );
    const shareSpy = vi.fn().mockResolvedValue(undefined);
    const canShareSpy = vi.fn().mockImplementation((data?: ShareData) => {
      const file = data?.files?.[0];
      return Boolean(file && file.type === 'application/pdf');
    });
    setNavigatorProp('share', shareSpy);
    setNavigatorProp('canShare', canShareSpy);

    expect(shouldDeferAutoDownload()).toBe(true);

    const downloadSpy = vi.fn();
    const blob = new Blob(['hello'], { type: 'application/pdf' });
    const prepared = deliverPreparedExport({ blob, filename: 'charts.pdf' }, downloadSpy);

    expect(prepared.autoDownloaded).toBe(false);
    expect(prepared.canShare).toBe(true);
    expect(prepared.shareMimeType).toBe('application/pdf');
    expect(prepared.exceedsShareSizeLimit).toBe(false);
    expect(downloadSpy).not.toHaveBeenCalled();

    const outcome = await sharePreparedExport(prepared);
    expect(outcome).toBe('shared');
    expect(shareSpy).toHaveBeenCalledTimes(1);
    const shareArg = shareSpy.mock.calls[0][0] as ShareData;
    expect(Object.keys(shareArg)).toEqual(['files']);
    expect(shareArg.files).toHaveLength(1);
    expect(shareArg.files?.[0]).toBeInstanceOf(File);
    expect(shareArg.files?.[0].name).toBe('charts.pdf');
    expect(shareArg.files?.[0].type).toBe('application/pdf');
  });

  it('records AbortError/interruption without claiming user dismissal in sharePreparedExport', async () => {
    setNavigatorProp(
      'userAgent',
      'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
    );
    setNavigatorProp('canShare', vi.fn().mockReturnValue(true));

    const blob = new Blob(['packet'], { type: 'application/octet-stream' });

    const abortErr = new Error('User cancelled');
    abortErr.name = 'AbortError';
    setNavigatorProp('share', vi.fn().mockRejectedValue(abortErr));
    expect(
      await sharePreparedExport({
        blob,
        filename: 'gig.gigbundle',
        shareMimeType: 'application/octet-stream',
      }),
    ).toBe('cancelled');

    setNavigatorProp('share', vi.fn().mockRejectedValue({ name: 'InvalidStateError' }));
    expect(
      await sharePreparedExport({
        blob,
        filename: 'gig.gigbundle',
        shareMimeType: 'application/octet-stream',
      }),
    ).toBe('cancelled');

    setNavigatorProp('share', vi.fn().mockRejectedValue(new Error('Share failed')));
    await expect(
      sharePreparedExport({
        blob,
        filename: 'gig.gigbundle',
        shareMimeType: 'application/octet-stream',
      }),
    ).rejects.toThrow('Share failed');
  });

  it('disables Web Share and sets exceedsShareSizeLimit=true on iPadOS when size > 50 MB', async () => {
    setNavigatorProp(
      'userAgent',
      'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
    );
    setNavigatorProp('share', vi.fn().mockResolvedValue(undefined));
    setNavigatorProp('canShare', vi.fn().mockReturnValue(true));

    const downloadSpy = vi.fn();
    const blob = new Blob(['large-archive-placeholder'], { type: 'application/octet-stream' });
    Object.defineProperty(blob, 'size', { value: 60 * 1024 * 1024 });

    expect(blob.size).toBeGreaterThan(MAX_APPLE_WEB_SHARE_BYTES);

    const prepared = deliverPreparedExport(
      { blob, filename: 'full-library.gigbundle' },
      downloadSpy,
    );

    expect(prepared.autoDownloaded).toBe(false);
    expect(prepared.canShare).toBe(false);
    expect(prepared.shareMimeType).toBeNull();
    expect(prepared.exceedsShareSizeLimit).toBe(true);
    expect(downloadSpy).not.toHaveBeenCalled();

    // Direct call to sharePreparedExport also enforces the 50 MB size ceiling
    await expect(
      sharePreparedExport({
        blob,
        filename: 'full-library.gigbundle',
        shareMimeType: 'application/octet-stream',
      }),
    ).resolves.toBe('unsupported');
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
