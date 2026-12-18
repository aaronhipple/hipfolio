import { describe, expect, it } from 'vitest';
import {
  formatBuildTime,
  formatBytes,
  formatKeyDisplay,
  formatUpdateCheckStatus,
} from './settingsFormatters';

describe('formatKeyDisplay', () => {
  it('maps known key names to readable labels', () => {
    expect(formatKeyDisplay(' ')).toBe('Space ␣');
    expect(formatKeyDisplay('Space')).toBe('Space ␣');
    expect(formatKeyDisplay('ArrowRight')).toBe('→ Right');
    expect(formatKeyDisplay('ArrowLeft')).toBe('← Left');
    expect(formatKeyDisplay('ArrowUp')).toBe('↑ Up');
    expect(formatKeyDisplay('ArrowDown')).toBe('↓ Down');
    expect(formatKeyDisplay('PageDown')).toBe('Page Down');
    expect(formatKeyDisplay('PageUp')).toBe('Page Up');
    expect(formatKeyDisplay('Enter')).toBe('Enter ↵');
  });

  it('passes through unknown key names unchanged', () => {
    expect(formatKeyDisplay('a')).toBe('a');
    expect(formatKeyDisplay('Tab')).toBe('Tab');
    expect(formatKeyDisplay('')).toBe('');
  });
});

describe('formatBytes', () => {
  it('handles undefined, NaN, and zero bytes', () => {
    expect(formatBytes(undefined)).toBe('—');
    expect(formatBytes(Number.NaN)).toBe('—');
    expect(formatBytes(0)).toBe('0 MB');
  });

  it('formats values below one GB as MB with one decimal', () => {
    expect(formatBytes(1)).toBe('0.0 MB');
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB');
    expect(formatBytes(512 * 1024 * 1024)).toBe('512.0 MB');
    expect(formatBytes(1023 * 1024 * 1024)).toBe('1023.0 MB');
  });

  it('switches from MB to GB at the 1024 MB boundary', () => {
    expect(formatBytes(1024 * 1024 * 1024 - 1)).toBe('1024.0 MB');
    expect(formatBytes(1024 * 1024 * 1024)).toBe('1.00 GB');
    expect(formatBytes(1.5 * 1024 * 1024 * 1024)).toBe('1.50 GB');
    expect(formatBytes(10 * 1024 * 1024 * 1024)).toBe('10.00 GB');
  });
});

describe('formatBuildTime', () => {
  it('returns a development label for an empty value', () => {
    expect(formatBuildTime('')).toBe('Development build');
  });

  it('returns invalid ISO strings unchanged', () => {
    expect(formatBuildTime('not-a-date')).toBe('not-a-date');
    expect(formatBuildTime('2026-13-45')).toBe('2026-13-45');
  });

  it('formats valid ISO timestamps consistently with the locale formatter', () => {
    const iso = '2026-12-01T12:34:56.000Z';
    expect(formatBuildTime(iso)).toBe(
      new Date(iso).toLocaleString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
    );
  });
});

describe('formatUpdateCheckStatus', () => {
  it('maps every check status value', () => {
    expect(formatUpdateCheckStatus('up-to-date')).toBe('Up to date');
    expect(formatUpdateCheckStatus('downloading')).toBe(
      'Update found — downloading in background…',
    );
    expect(formatUpdateCheckStatus('update-found')).toBe(
      'Update available — tap Reload Now to apply',
    );
    expect(formatUpdateCheckStatus('unsupported')).toBe('Updates unavailable in this browser');
    expect(formatUpdateCheckStatus('error')).toBe('Could not check for updates (offline?)');
  });

  it('returns null when there is no status', () => {
    expect(formatUpdateCheckStatus(null)).toBeNull();
  });
});
