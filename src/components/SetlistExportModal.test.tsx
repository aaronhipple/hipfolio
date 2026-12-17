// @vitest-environment happy-dom
import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Setlist } from '../model/types';
import * as bundleService from '../services/bundleService';
import * as setlistExportService from '../services/setlistExportService';
import { SetlistExportModal } from './SetlistExportModal';

describe('SetlistExportModal', () => {
  let container: HTMLDivElement;

  const originalUserAgent = navigator.userAgent;
  const originalShare = navigator.share;
  const originalCanShare = navigator.canShare;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      writable: true,
      value: originalUserAgent,
    });
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      writable: true,
      value: originalShare,
    });
    Object.defineProperty(navigator, 'canShare', {
      configurable: true,
      writable: true,
      value: originalCanShare,
    });
    vi.restoreAllMocks();
  });

  const sampleSetlist: Setlist = {
    id: 'set-modal-1',
    name: 'Friday Gig',
    items: [{ id: 'it-1', kind: 'placeholder', title: 'Blue Monk' }],
    updatedAt: 1000,
  };

  it('switches cleanly between Compact Gig Packet (keeps instrument) and Setlist Sync (hides instrument) and invokes the right exporter', async () => {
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
      });
      expect(dlSpy).toHaveBeenCalledWith(expect.any(Blob), 'friday-gig-sync.gigbundle');
    });
  });

  it('defers auto-download on iPadOS, shows Ready to save, and supports fresh-gesture Share and Download', async () => {
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      writable: true,
      value: 'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
    });
    const shareMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      writable: true,
      value: shareMock,
    });
    Object.defineProperty(navigator, 'canShare', {
      configurable: true,
      writable: true,
      value: () => true,
    });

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
      expect(card?.textContent).toContain('Ready to save:');
      expect(card?.textContent).toContain('friday-gig-c-packet.gigbundle');
    });

    // No auto-download happened on iPadOS
    expect(dlSpy).not.toHaveBeenCalled();

    // Fresh-gesture Share button invokes navigator.share and ignores rapid double-taps while open
    let resolveShare!: () => void;
    shareMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveShare = resolve;
        }),
    );

    const shareBtn = container.querySelector(
      '[data-testid="export-share-file-btn"]',
    ) as HTMLButtonElement;
    expect(shareBtn).not.toBeNull();
    shareBtn.click();
    shareBtn.click();
    expect(shareMock).toHaveBeenCalledTimes(1);

    resolveShare();

    await vi.waitFor(() => {
      const card = container.querySelector('[data-testid="export-bundle-success"]');
      expect(card?.textContent).toContain('Saved / shared');
    });

    // Fresh-gesture Download button triggers triggerBlobDownload
    const downloadBtn = container.querySelector(
      '[data-testid="export-download-file-btn"]',
    ) as HTMLButtonElement;
    expect(downloadBtn).not.toBeNull();
    downloadBtn.click();

    expect(dlSpy).toHaveBeenCalledWith(expect.any(Blob), 'friday-gig-c-packet.gigbundle');
    await vi.waitFor(() => {
      const card = container.querySelector('[data-testid="export-bundle-success"]');
      expect(card?.textContent).toContain('Downloaded');
    });
  });
});
