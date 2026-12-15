// @vitest-environment happy-dom
import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Setlist } from '../model/types';
import * as bundleService from '../services/bundleService';
import * as setlistExportService from '../services/setlistExportService';
import { SetlistExportModal } from './SetlistExportModal';

describe('SetlistExportModal', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    render(null, container);
    container.remove();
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
});
