/**
 * Build-time availability, separate from user consent. GitHub Pages sets
 * VITE_DIAGNOSTICS_RECORDING=1. Other builds must set it explicitly (Vitest
 * also exposes the control). The user must still opt in before capture.
 */
export function isDiagnosticsRecordingAvailable(): boolean {
  try {
    return import.meta.env?.MODE === 'test' || import.meta.env?.VITE_DIAGNOSTICS_RECORDING === '1';
  } catch {
    return false;
  }
}
