import { useState } from 'preact/hooks';
import {
  isStageAnnotationsEnabled,
  setStageAnnotationsEnabled,
} from '../../state/experimentalFeatures';
import styles from '../SettingsView.module.css';

export function ExperimentalFeaturesSection() {
  const [enabled, setEnabled] = useState(isStageAnnotationsEnabled);
  const [saveFailed, setSaveFailed] = useState(false);

  return (
    <section className={styles.section} aria-labelledby="section-experimental-features">
      <div className={styles.sectionHeader}>
        <h2 id="section-experimental-features" className={styles.sectionTitle}>
          Experimental Features
        </h2>
      </div>
      <div className={`${styles.settingRow} ${styles.settingRowInline}`}>
        <div className={styles.settingMeta}>
          <span id="experimental-stage-annotations" className={styles.settingLabel}>
            Stage Annotations
          </span>
          <span id="experimental-stage-annotations-help" className={styles.settingHelp}>
            Preview strokes, highlighter, text, and D.S. and Coda stamps on PDF charts. Off by
            default and set per browser or installed app. Turning it off hides annotations without
            deleting them.
          </span>
          {saveFailed && <span role="alert">Could not save this setting.</span>}
        </div>
        <button
          type="button"
          className={styles.toggleRow}
          aria-labelledby="experimental-stage-annotations"
          aria-describedby="experimental-stage-annotations-help"
          aria-pressed={enabled}
          onClick={() => {
            const saved = setStageAnnotationsEnabled(!enabled);
            if (saved) setEnabled(!enabled);
            setSaveFailed(!saved);
          }}
        >
          <span className={`${styles.toggleSwitch} ${enabled ? styles.toggleSwitchChecked : ''}`}>
            <span className={`${styles.toggleThumb} ${enabled ? styles.toggleThumbChecked : ''}`} />
          </span>
        </button>
      </div>
    </section>
  );
}
