import { recordDiagnostic } from './recorder';

let installed = false;

export function installGlobalDiagnostics(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  window.addEventListener('error', (event) => {
    if (!(event instanceof ErrorEvent) || event.target !== window) return;
    recordDiagnostic(
      { subsystem: 'window', phase: 'error', outcome: 'error', code: 'unknown' },
      true,
      event.error,
    );
  });
  window.addEventListener('unhandledrejection', (event) => {
    recordDiagnostic(
      { subsystem: 'window', phase: 'rejection', outcome: 'error', code: 'unknown' },
      true,
      event.reason,
    );
  });
}
