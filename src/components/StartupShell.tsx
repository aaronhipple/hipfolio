import type { JSX } from 'preact';
import styles from '../App.module.css';

export interface StartupShellProps {
  label?: string;
}

/**
 * Mirrors the static boot shell in index.html so the initial Library chunk and
 * IndexedDB hydration hand off without a bare loading state or layout jump.
 */
export function StartupShell({ label = 'Loading library…' }: StartupShellProps): JSX.Element {
  return (
    <div
      className={`boot-shell ${styles.startupShell}`}
      aria-busy="true"
      data-testid="startup-shell"
    >
      <div className="boot-bar">
        <span>HIPFOLIO</span>
        <span className="boot-sq" aria-hidden="true" />
      </div>
      <div className="boot-body" role="status">
        {label}
      </div>
    </div>
  );
}
