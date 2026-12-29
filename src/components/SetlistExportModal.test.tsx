// @vitest-environment happy-dom
import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TransferTrace } from '../diagnostics/transferTrace';
import * as transferTrace from '../diagnostics/transferTrace';
import type { Setlist } from '../model/types';
import * as bundleService from '../services/bundleService';
import * as setlistExportService from '../services/setlistExportService';
import { SetlistExportModal } from './SetlistExportModal';

describe('SetlistExportModal', () => {
  let container: HTMLDivElement;
  const navKeys = ['userAgent', 'standalone', 'share', 'canShare'] as const;
  const originalDescriptors = new Map<string, PropertyDescriptor | undefined>(
    navKeys.map((k) => [k, Object.getOwnPropertyDescriptor(navigator, k)]),
  );

  const setNavigatorProp = (key: string, value: unknown) => {
    Object.defineProperty(navigator, key, {
      configurable: true,
      writable: true,
      value,
    });
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    for (const [k, desc] of originalDescriptors) {
      if (desc) {
        Object.defineProperty(navigator, k, desc);
      } else {
        Reflect.deleteProperty(navigator, k);
      }
    }
    vi.restoreAllMocks();
  });

  const sampleSetlist: Setlist = {
    id: 'set-modal-1',
    name: 'Friday Gig',
    items: [{ id: 'it-1', kind: 'placeholder', title: 'Blue Monk' }],
    updatedAt: 1000,
  };

  it('switches cleanly between Compact Gig Packet (keeps instrument) and Setlist Sync (hides instrument) and invokes the right exporter', async () => {
    const trace: TransferTrace = { event: vi.fn() };
    const traceSpy = vi.spyOn(transferTrace, 'startTransferTrace').mockReturnValue(trace);
    const dlSpy = vi
      .spyOn(setlistExportService, 'triggerBlobDownload')
      .mockImplementation(() => {});
    const packetSpy = vi.spyOn(bundleService, 'exportCompactSetlistPacket').mockResolvedValue({
      filename: 'friday-gig-c-packet.gigbundle',
      mimeType: 'application/octet-stream',
      data: new Uint8Array([1, 2, 3]),
      blob: new Blob([new Uint8Array([1, 2, 3])]),
    });
    const syncSpy = vi.spyOn(bundleService, 'exportBundle').mockResolvedValue({
      filename: 'friday-gig-sync.gigbundle',
      mimeType: 'application/octet-stream',
      data: new Uint8Array([4, 5, 6]),
      blob: new Blob([new Uint8Array([4, 5, 6])]),
    });

    render(<SetlistExportModal setlist={sampleSetlist} onClose={vi.fn()} />, container);

    // 1. Compact Gig Packet -> keeps Instrument selector visible and calls exportCompactSetlistPacket
    const packetBtn = container.querySelector(
      '[data-testid="export-format-hipfolio-packet"]',
    ) as HTMLButtonElement;
    packetBtn.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[aria-label="Export instrument"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="export-opt-toc"]')).toBeNull();
    });

    const confirmBtn = container.querySelector(
      '[data-testid="export-confirm-btn"]',
    ) as HTMLButtonElement;
    confirmBtn.click();

    await vi.waitFor(() => {
      expect(packetSpy).toHaveBeenCalledWith(expect.objectContaining({ setlistId: 'set-modal-1' }));
      expect(dlSpy).toHaveBeenCalledWith(expect.any(Blob), 'friday-gig-c-packet.gigbundle');
      expect(container.querySelector('[data-testid="export-bundle-success"]')).not.toBeNull();
    });

    // 2. Setlist Sync -> hides Instrument selector and calls exportBundle(scope: 'setlist', includeBlobs: false, asGigbundleZip: true)
    const syncBtn = container.querySelector(
      '[data-testid="export-format-hipfolio-sync"]',
    ) as HTMLButtonElement;
    syncBtn.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[aria-label="Export instrument"]')).toBeNull();
      expect(container.querySelector('[data-testid="export-hipfolio-sync-note"]')).not.toBeNull();
    });

    const confirmSyncBtn = container.querySelector(
      '[data-testid="export-confirm-btn"]',
    ) as HTMLButtonElement;
    confirmSyncBtn.click();

    await vi.waitFor(() => {
      expect(syncSpy).toHaveBeenCalledWith({
        scope: 'setlist',
        targetId: 'set-modal-1',
        includeBlobs: false,
        asGigbundleZip: true,
        trace,
      });
      expect(traceSpy).toHaveBeenCalledWith('export', 'setlist-export');
      expect(dlSpy).toHaveBeenCalledWith(expect.any(Blob), 'friday-gig-sync.gigbundle');
    });
  });

  it('defers auto-download on iPadOS without Web Share, renders native <a download>, and transitions on click', async () => {
    setNavigatorProp(
      'userAgent',
      'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
    );
    setNavigatorProp('share', undefined);
    setNavigatorProp('canShare', undefined);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ipad-packet');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const dlSpy = vi
      .spyOn(setlistExportService, 'triggerBlobDownload')
      .mockImplementation(() => {});
    vi.spyOn(bundleService, 'exportCompactSetlistPacket').mockResolvedValue({
      filename: 'friday-gig-c-packet.gigbundle',
      mimeType: 'application/octet-stream',
      data: new Uint8Array([1, 2, 3]),
      blob: new Blob([new Uint8Array([1, 2, 3])]),
    });

    render(<SetlistExportModal setlist={sampleSetlist} onClose={vi.fn()} />, container);

    const packetBtn = container.querySelector(
      '[data-testid="export-format-hipfolio-packet"]',
    ) as HTMLButtonElement;
    packetBtn.click();

    await vi.waitFor(() => {
      expect(packetBtn.getAttribute('aria-checked')).toBe('true');
    });

    const confirmBtn = container.querySelector(
      '[data-testid="export-confirm-btn"]',
    ) as HTMLButtonElement;
    confirmBtn.click();

    await vi.waitFor(() => {
      const card = container.querySelector('[data-testid="export-bundle-success"]');
      expect(card).not.toBeNull();
      expect(card?.textContent).toContain('Ready to download:');
      expect(card?.textContent).toContain('friday-gig-c-packet.gigbundle');
    });

    expect(dlSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="export-share-file-btn"]')).toBeNull();

    const downloadLink = container.querySelector(
      '[data-testid="export-download-file-btn"]',
    ) as HTMLAnchorElement;
    expect(downloadLink).not.toBeNull();
    expect(downloadLink.tagName).toBe('A');
    expect(downloadLink.getAttribute('download')).toBe('friday-gig-c-packet.gigbundle');
    expect(downloadLink.getAttribute('href')).toBe('blob:ipad-packet');

    downloadLink.addEventListener('click', (e) => e.preventDefault());
    downloadLink.click();

    await vi.waitFor(() => {
      const card = container.querySelector('[data-testid="export-bundle-success"]');
      expect(card?.textContent).toContain('Download requested');
      expect(downloadLink.textContent?.trim()).toBe('Download Again');
    });
  });

  it('on iPadOS Standalone (<= 50 MB): shows Save to Files…, hides <a download>, ignores double-taps, and reports share handoff return', async () => {
    setNavigatorProp(
      'userAgent',
      'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
    );
    setNavigatorProp('standalone', true);

    let resolveShare!: () => void;
    const shareSpy = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveShare = resolve;
        }),
    );
    setNavigatorProp('share', shareSpy);
    setNavigatorProp('canShare', vi.fn().mockReturnValue(true));

    vi.spyOn(bundleService, 'exportCompactSetlistPacket').mockResolvedValue({
      filename: 'friday-gig-c-packet.gigbundle',
      mimeType: 'application/octet-stream',
      data: new Uint8Array([1, 2, 3]),
      blob: new Blob([new Uint8Array([1, 2, 3])]),
    });

    render(<SetlistExportModal setlist={sampleSetlist} onClose={vi.fn()} />, container);

    const packetBtn = container.querySelector(
      '[data-testid="export-format-hipfolio-packet"]',
    ) as HTMLButtonElement;
    packetBtn.click();

    await vi.waitFor(() => {
      expect(packetBtn.getAttribute('aria-checked')).toBe('true');
    });

    const confirmBtn = container.querySelector(
      '[data-testid="export-confirm-btn"]',
    ) as HTMLButtonElement;
    confirmBtn.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="export-share-file-btn"]')).not.toBeNull();
    });

    // Hides export-download-file-btn in standalone so WebKit Bug #290847 isn't triggered
    expect(container.querySelector('[data-testid="export-download-file-btn"]')).toBeNull();

    const shareBtn = container.querySelector(
      '[data-testid="export-share-file-btn"]',
    ) as HTMLButtonElement;
    expect(shareBtn.textContent?.trim()).toBe('Save to Files…');

    // Double-tap while pending should only invoke navigator.share once
    shareBtn.click();
    shareBtn.click();
    expect(shareSpy).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => {
      expect(shareBtn.disabled).toBe(true);
      expect(shareBtn.textContent?.trim()).toBe('Opening…');
    });

    resolveShare();

    await vi.waitFor(() => {
      const card = container.querySelector('[data-testid="export-bundle-success"]');
      expect(card?.textContent).toContain('Handoff returned from share sheet');
      expect(shareBtn.disabled).toBe(false);
      expect(shareBtn.textContent?.trim()).toBe('Save to Files…');
    });
  });

  it('on iPadOS Standalone (> 50 MB): hides Save to Files…, renders <a download> with blob URL, shows > 50 MB guidance, and transitions to Preparing file sheet on click', async () => {
    setNavigatorProp(
      'userAgent',
      'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
    );
    setNavigatorProp('standalone', true);
    setNavigatorProp('share', vi.fn().mockResolvedValue(undefined));
    setNavigatorProp('canShare', vi.fn().mockReturnValue(true));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:large-archive');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const largeBlob = new Blob(['large-placeholder'], { type: 'application/octet-stream' });
    Object.defineProperty(largeBlob, 'size', { value: 60 * 1024 * 1024 });

    vi.spyOn(bundleService, 'exportCompactSetlistPacket').mockResolvedValue({
      filename: 'friday-gig-c-packet.gigbundle',
      mimeType: 'application/octet-stream',
      data: new Uint8Array([1, 2, 3]),
      blob: largeBlob,
    });

    render(<SetlistExportModal setlist={sampleSetlist} onClose={vi.fn()} />, container);

    const packetBtn = container.querySelector(
      '[data-testid="export-format-hipfolio-packet"]',
    ) as HTMLButtonElement;
    packetBtn.click();

    await vi.waitFor(() => {
      expect(packetBtn.getAttribute('aria-checked')).toBe('true');
    });

    const confirmBtn = container.querySelector(
      '[data-testid="export-confirm-btn"]',
    ) as HTMLButtonElement;
    confirmBtn.click();

    await vi.waitFor(() => {
      const card = container.querySelector('[data-testid="export-bundle-success"]');
      expect(card).not.toBeNull();
      expect(card?.textContent).toContain('> 50 MB');
      expect(card?.textContent).toContain('expect a several-second delay');
    });

    expect(container.querySelector('[data-testid="export-share-file-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="export-staging-progress"]')).toBeNull();

    const downloadLink = container.querySelector(
      '[data-testid="export-download-file-btn"]',
    ) as HTMLAnchorElement;
    expect(downloadLink).not.toBeNull();
    expect(downloadLink.tagName).toBe('A');
    expect(downloadLink.getAttribute('download')).toBe('friday-gig-c-packet.gigbundle');
    expect(downloadLink.getAttribute('href')).toBe('blob:large-archive');

    vi.useFakeTimers();
    try {
      let defaultPreventedCount = 0;
      downloadLink.addEventListener('click', (e) => {
        if (e.defaultPrevented) defaultPreventedCount += 1;
        e.preventDefault();
      });

      // First tap initiates native download (not prevented by handler) and shows staging progress
      downloadLink.click();
      expect(defaultPreventedCount).toBe(0);

      render(<SetlistExportModal setlist={sampleSetlist} onClose={vi.fn()} />, container);
      await Promise.resolve();

      const cardDuringStaging = container.querySelector('[data-testid="export-bundle-success"]');
      expect(cardDuringStaging?.textContent).toContain('Preparing file sheet');
      expect(cardDuringStaging?.getAttribute('aria-busy')).toBe('true');
      expect(container.querySelector('[data-testid="export-staging-progress"]')).not.toBeNull();
      expect(downloadLink.textContent?.trim()).toBe('Preparing…');

      // Duplicate tap while staging IS prevented
      downloadLink.click();
      expect(defaultPreventedCount).toBe(1);

      // Early <1.5s menubar flicker does NOT prematurely dismiss staging
      vi.advanceTimersByTime(300);
      window.dispatchEvent(new Event('blur'));
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      expect(container.querySelector('[data-testid="export-staging-progress"]')).not.toBeNull();

      // Size-scaled fallback timer automatically dismisses staging back to Download Again
      vi.advanceTimersByTime(8_000);
      await Promise.resolve();
      expect(container.querySelector('[data-testid="export-staging-progress"]')).toBeNull();
      expect(cardDuringStaging?.getAttribute('aria-busy')).toBe('false');
      expect(downloadLink.textContent?.trim()).toBe('Download Again');

      // Re-clicking Download Again re-enters staging, and blur (>800ms) -> focus (>=1500ms) dismisses early
      downloadLink.click();
      render(<SetlistExportModal setlist={sampleSetlist} onClose={vi.fn()} />, container);
      await Promise.resolve();
      expect(container.querySelector('[data-testid="export-staging-progress"]')).not.toBeNull();

      vi.advanceTimersByTime(1_000);
      window.dispatchEvent(new Event('blur'));
      vi.advanceTimersByTime(600);
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      expect(container.querySelector('[data-testid="export-staging-progress"]')).toBeNull();
      expect(downloadLink.textContent?.trim()).toBe('Download Again');
    } finally {
      vi.useRealTimers();
    }
  });

  it('on iPadOS Standalone (<= 50 MB): reveals fallback <a download> link if navigator.share throws a non-abort error', async () => {
    setNavigatorProp(
      'userAgent',
      'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
    );
    setNavigatorProp('standalone', true);
    setNavigatorProp('share', vi.fn().mockRejectedValue(new Error('Share sheet blocked')));
    setNavigatorProp('canShare', vi.fn().mockReturnValue(true));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fallback-archive');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    vi.spyOn(bundleService, 'exportCompactSetlistPacket').mockResolvedValue({
      filename: 'friday-gig-c-packet.gigbundle',
      mimeType: 'application/octet-stream',
      data: new Uint8Array([1, 2, 3]),
      blob: new Blob([new Uint8Array([1, 2, 3])]),
    });

    render(<SetlistExportModal setlist={sampleSetlist} onClose={vi.fn()} />, container);

    const packetBtn = container.querySelector(
      '[data-testid="export-format-hipfolio-packet"]',
    ) as HTMLButtonElement;
    packetBtn.click();

    const confirmBtn = container.querySelector(
      '[data-testid="export-confirm-btn"]',
    ) as HTMLButtonElement;
    confirmBtn.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="export-share-file-btn"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-testid="export-download-file-btn"]')).toBeNull();

    (container.querySelector('[data-testid="export-share-file-btn"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      const fallbackLink = container.querySelector(
        '[data-testid="export-download-file-btn"]',
      ) as HTMLAnchorElement | null;
      expect(fallbackLink).not.toBeNull();
      expect(fallbackLink?.tagName).toBe('A');
      expect(fallbackLink?.getAttribute('href')).toBe('blob:fallback-archive');
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'Share sheet blocked',
      );
    });
  });
  it('states annotations are excluded in the Compact format note and renders the Compact annotation warning', async () => {
    const trace: TransferTrace = { event: vi.fn() };
    vi.spyOn(transferTrace, 'startTransferTrace').mockReturnValue(trace);
    const dlSpy = vi
      .spyOn(setlistExportService, 'triggerBlobDownload')
      .mockImplementation(() => {});
    const warning = 'Annotations are not included in Compact Gig Packets.';
    vi.spyOn(bundleService, 'exportCompactSetlistPacket').mockResolvedValue({
      filename: 'friday-gig-c-packet.gigbundle',
      mimeType: 'application/octet-stream',
      data: new Uint8Array([1, 2, 3]),
      blob: new Blob([new Uint8Array([1, 2, 3])]),
      warnings: [warning],
    });

    render(<SetlistExportModal setlist={sampleSetlist} onClose={vi.fn()} />, container);
    const packetBtn = container.querySelector(
      '[data-testid="export-format-hipfolio-packet"]',
    ) as HTMLButtonElement;
    packetBtn.click();

    await vi.waitFor(() => {
      const summary = container.querySelector('[data-testid="export-summary"]');
      expect(summary?.textContent).toContain('Stage annotations are excluded');
      expect(container.querySelector('[data-testid="export-warnings"]')).toBeNull();
    });

    (container.querySelector('[data-testid="export-confirm-btn"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="export-warnings"]')?.textContent).toContain(
        warning,
      );
      expect(dlSpy).toHaveBeenCalled();
    });
  });

  it('renders the flattened PDF annotation warning and omits the warning box when none are returned', async () => {
    const trace: TransferTrace = { event: vi.fn() };
    vi.spyOn(transferTrace, 'startTransferTrace').mockReturnValue(trace);
    vi.spyOn(setlistExportService, 'triggerBlobDownload').mockImplementation(() => {});
    const warning = 'Annotations are not included in exported PDFs.';
    const exportSpy = vi
      .spyOn(setlistExportService, 'exportSetlistPacket')
      .mockResolvedValueOnce({
        blob: new Blob([new Uint8Array([4, 5, 6])], { type: 'application/pdf' }),
        filename: 'friday-gig-c.pdf',
        pdfFilename: 'friday-gig-c.pdf',
        totalPages: 1,
        exportedItemCount: 1,
        warnings: [warning],
      })
      .mockResolvedValueOnce({
        blob: new Blob([new Uint8Array([7, 8, 9])], { type: 'application/pdf' }),
        filename: 'friday-gig-c.pdf',
        pdfFilename: 'friday-gig-c.pdf',
        totalPages: 1,
        exportedItemCount: 1,
        warnings: [],
      });

    render(<SetlistExportModal setlist={sampleSetlist} onClose={vi.fn()} />, container);
    (container.querySelector('[data-testid="export-confirm-btn"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="export-warnings"]')?.textContent).toContain(
        warning,
      );
    });

    render(null, container);
    render(<SetlistExportModal setlist={sampleSetlist} onClose={vi.fn()} />, container);
    (container.querySelector('[data-testid="export-confirm-btn"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(exportSpy).toHaveBeenCalledTimes(2);
      expect(container.querySelector('[data-testid="export-success"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="export-warnings"]')).toBeNull();
    });
  });
});
