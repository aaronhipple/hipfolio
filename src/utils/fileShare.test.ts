// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as setlistExportService from '../services/setlistExportService';
import { canShareFile, shareFile } from './fileShare';

describe('fileShare utility', () => {
  const originalShare = navigator.share;
  const originalCanShare = navigator.canShare;

  afterEach(() => {
    Object.defineProperty(navigator, 'share', {
      value: originalShare,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(navigator, 'canShare', {
      value: originalCanShare,
      configurable: true,
      writable: true,
    });
    vi.restoreAllMocks();
  });

  it('returns false from canShareFile when Web Share API is unavailable', () => {
    Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
    Object.defineProperty(navigator, 'canShare', { value: undefined, configurable: true });
    expect(canShareFile(new Blob(['abc']), 'gig.gigbundle')).toBe(false);
  });

  it('invokes navigator.share with a File when supported and returns shared', async () => {
    const shareMock = vi.fn().mockResolvedValue(undefined);
    const canShareMock = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'share', { value: shareMock, configurable: true });
    Object.defineProperty(navigator, 'canShare', { value: canShareMock, configurable: true });

    const status = await shareFile(new Blob(['pdf']), 'setlist.pdf', 'Friday Gig');
    expect(status).toBe('shared');
    expect(shareMock).toHaveBeenCalledTimes(1);
    const arg = shareMock.mock.calls[0][0] as { files: File[]; title?: string };
    expect(arg.title).toBe('Friday Gig');
    expect(arg.files[0].name).toBe('setlist.pdf');
    expect(arg.files[0].type).toBe('application/pdf');
  });

  it('returns cancelled without fallback download when user dismisses the OS share sheet', async () => {
    const dlSpy = vi
      .spyOn(setlistExportService, 'triggerBlobDownload')
      .mockImplementation(() => {});
    const abortErr = new DOMException('User cancelled', 'AbortError');
    Object.defineProperty(navigator, 'share', {
      value: vi.fn().mockRejectedValue(abortErr),
      configurable: true,
    });
    Object.defineProperty(navigator, 'canShare', {
      value: vi.fn().mockReturnValue(true),
      configurable: true,
    });

    const status = await shareFile(new Blob(['zip']), 'gig-packet.gigbundle');
    expect(status).toBe('cancelled');
    expect(dlSpy).not.toHaveBeenCalled();
  });
});
