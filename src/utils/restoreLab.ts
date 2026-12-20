export type RestoreLabBuildMode = 'dev' | 'qa' | 'rollback';
export type ActiveRestoreLabMode = RestoreLabBuildMode | null;

/**
 * Explicit build-time selection for the opt-in restore lab. Default production
 * builds evaluate to null so the lab entry points can be tree-shaken away.
 */
export const RESTORE_LAB_MODE: ActiveRestoreLabMode =
  import.meta.env.MODE === 'restore-qa'
    ? 'qa'
    : import.meta.env.MODE === 'restore-rollback'
      ? 'rollback'
      : import.meta.env.DEV || import.meta.env.MODE === 'test'
        ? 'dev'
        : null;

export const RESTORE_LAB_AVAILABLE = RESTORE_LAB_MODE !== null;

export function canInitiateExperimentalRestore(
  mode: ActiveRestoreLabMode = RESTORE_LAB_MODE,
): boolean {
  return mode === 'dev' || mode === 'qa';
}

export function getRestoreLabLabel(mode: ActiveRestoreLabMode = RESTORE_LAB_MODE): string {
  switch (mode) {
    case 'qa':
      return 'QA';
    case 'rollback':
      return 'Rollback';
    case 'dev':
      return 'DEV';
    default:
      return 'Disabled';
  }
}

function isStandaloneLaunch(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

export function isRestoreLabRequested(
  search = typeof window === 'undefined' ? '' : window.location.search,
  mode: ActiveRestoreLabMode = RESTORE_LAB_MODE,
  standalone = isStandaloneLaunch(),
): boolean {
  if (!mode) return false;
  // An existing installation may retain its original launch URL across updates.
  if (standalone && (mode === 'qa' || mode === 'rollback')) return true;
  return new URLSearchParams(search).get('restoreLab') === '1';
}
