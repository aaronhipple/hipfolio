/**
 * Spec 13 release gate: diagnostic recording is not enabled in ordinary
 * production or development builds until the physical/privacy qualification
 * gate is approved. Opt in only with VITE_DIAGNOSTICS_RECORDING=1 or under
 * Vitest's test mode.
 */
export function isDiagnosticsRecordingAvailable(): boolean {
  try {
    return import.meta.env?.MODE === 'test' || import.meta.env?.VITE_DIAGNOSTICS_RECORDING === '1';
  } catch {
    return false;
  }
}
