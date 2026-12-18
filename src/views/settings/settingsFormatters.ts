import type { PwaUpdateCheckResult } from '../../hooks/usePwaUpdate';

export function formatKeyDisplay(key: string): string {
  if (key === ' ' || key === 'Space') return 'Space ␣';
  if (key === 'ArrowRight') return '→ Right';
  if (key === 'ArrowLeft') return '← Left';
  if (key === 'ArrowUp') return '↑ Up';
  if (key === 'ArrowDown') return '↓ Down';
  if (key === 'PageDown') return 'Page Down';
  if (key === 'PageUp') return 'Page Up';
  if (key === 'Enter') return 'Enter ↵';
  return key;
}

export function formatBytes(bytes?: number): string {
  if (bytes === undefined || Number.isNaN(bytes)) return '—';
  if (bytes === 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) {
    return `${mb.toFixed(1)} MB`;
  }
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export function formatBuildTime(iso: string): string {
  if (!iso) return 'Development build';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatUpdateCheckStatus(status: PwaUpdateCheckResult | null): string | null {
  switch (status) {
    case 'up-to-date':
      return 'Up to date';
    case 'downloading':
      return 'Update found — downloading in background…';
    case 'update-found':
      return 'Update available — tap Reload Now to apply';
    case 'unsupported':
      return 'Updates unavailable in this browser';
    case 'error':
      return 'Could not check for updates (offline?)';
    default:
      return null;
  }
}
