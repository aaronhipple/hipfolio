import { useSignal } from '@preact/signals';
import styles from './App.module.css';

export function App() {
  const isLight = useSignal(false);

  const toggleTheme = () => {
    isLight.value = !isLight.value;
    if (isLight.value) {
      document.documentElement.setAttribute('data-theme', 'light');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  };

  return (
    <div className={styles.shell}>
      <header className={styles.header}>
        <div className={styles.brand}>
          <img src="/favicon.svg" alt="StandBook logo" className={styles.brandIcon} />
          <span>StandBook</span>
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.themeToggle}
            onClick={toggleTheme}
            aria-label="Toggle theme"
          >
            {isLight.value ? 'Stage Dark' : 'Daylight'}
          </button>
        </div>
      </header>
      <main className={styles.main}>
        <div className={styles.card}>
          <span className={styles.badge}>
            <span className={styles.pulse} />
            Phase 1 Foundation
          </span>
          <h1 className={styles.title}>StandBook</h1>
          <p className={styles.subtitle}>
            Offline-first, finger-friendly sheet music and fakebook app for stage and desktop.
          </p>
        </div>
      </main>
    </div>
  );
}
