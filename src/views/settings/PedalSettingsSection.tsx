import { IconX } from '../../components/Icons';
import styles from '../SettingsView.module.css';
import { formatKeyDisplay } from './settingsFormatters';

export interface PedalSettingsSectionProps {
  pedalNextKeys: readonly string[];
  pedalPrevKeys: readonly string[];
  learningTarget: 'next' | 'prev' | null;
  onToggleLearning: (target: 'next' | 'prev') => void;
  onCancelLearning: () => void;
  onRemoveKey: (target: 'next' | 'prev', key: string) => void;
  onResetDefaults: () => void | Promise<void>;
}

export function PedalSettingsSection({
  pedalNextKeys,
  pedalPrevKeys,
  learningTarget,
  onToggleLearning,
  onCancelLearning,
  onRemoveKey,
  onResetDefaults,
}: PedalSettingsSectionProps) {
  return (
    <section
      className={styles.section}
      aria-labelledby="section-pedal-mapping"
      data-testid="pedal-mapping-section"
    >
      <div className={styles.sectionHeader}>
        <h2 id="section-pedal-mapping" className={styles.sectionTitle}>
          Bluetooth / USB Pedal Mapping
        </h2>
        <p className={styles.sectionDesc}>
          Map PageFlip, AirTurn, Coda Stomp, or keyboard keys to turn pages.
        </p>
      </div>

      {learningTarget && (
        <div className={styles.learnBanner} data-testid="learn-banner">
          <div className={styles.learnBannerText}>
            <strong>Listening for pedal or key...</strong> Press any pedal or keyboard key to map to{' '}
            <span className={styles.learnHighlight}>
              {learningTarget === 'next' ? 'Next Page' : 'Previous Page'}
            </span>
          </div>
          <button
            type="button"
            className={styles.btnSecondary}
            onClick={onCancelLearning}
            data-testid="learn-cancel-btn"
          >
            Cancel
          </button>
        </div>
      )}

      {/* Next Page Pedal Mapping */}
      <div className={styles.pedalGroup}>
        <div className={styles.pedalGroupHeader}>
          <div>
            <div className={styles.pedalGroupTitle}>Next Page / Advance</div>
            <div className={styles.settingHelp}>Keys that advance to the next page or tune</div>
          </div>
          <button
            type="button"
            className={`${styles.learnBtn} ${
              learningTarget === 'next' ? styles.learnBtnActive : ''
            }`}
            onClick={() => onToggleLearning('next')}
            data-testid="learn-next-pedal-btn"
            aria-pressed={learningTarget === 'next'}
          >
            {learningTarget === 'next' ? 'Listening...' : 'Learn Next Pedal'}
          </button>
        </div>
        <div className={styles.chipList} data-testid="pedal-next-chips">
          {pedalNextKeys.map((key) => (
            <span key={key} className={styles.pedalChip}>
              <span className={styles.chipKeyText}>{formatKeyDisplay(key)}</span>
              <button
                type="button"
                className={styles.chipDeleteBtn}
                onClick={() => onRemoveKey('next', key)}
                aria-label={`Remove ${key} from Next Page`}
                title={`Remove ${key}`}
              >
                <IconX size={12} />
              </button>
            </span>
          ))}
          {pedalNextKeys.length === 0 && <span className={styles.emptyChips}>No keys mapped</span>}
        </div>
      </div>

      {/* Previous Page Pedal Mapping */}
      <div className={styles.pedalGroup}>
        <div className={styles.pedalGroupHeader}>
          <div>
            <div className={styles.pedalGroupTitle}>Previous Page / Backward</div>
            <div className={styles.settingHelp}>Keys that return to the previous page or tune</div>
          </div>
          <button
            type="button"
            className={`${styles.learnBtn} ${
              learningTarget === 'prev' ? styles.learnBtnActive : ''
            }`}
            onClick={() => onToggleLearning('prev')}
            data-testid="learn-prev-pedal-btn"
            aria-pressed={learningTarget === 'prev'}
          >
            {learningTarget === 'prev' ? 'Listening...' : 'Learn Prev Pedal'}
          </button>
        </div>
        <div className={styles.chipList} data-testid="pedal-prev-chips">
          {pedalPrevKeys.map((key) => (
            <span key={key} className={styles.pedalChip}>
              <span className={styles.chipKeyText}>{formatKeyDisplay(key)}</span>
              <button
                type="button"
                className={styles.chipDeleteBtn}
                onClick={() => onRemoveKey('prev', key)}
                aria-label={`Remove ${key} from Previous Page`}
                title={`Remove ${key}`}
              >
                <IconX size={12} />
              </button>
            </span>
          ))}
          {pedalPrevKeys.length === 0 && <span className={styles.emptyChips}>No keys mapped</span>}
        </div>
      </div>

      {/* Reset Defaults and Cancel footer */}
      <div className={styles.pedalFooter}>
        <button
          type="button"
          className={styles.btnSecondary}
          onClick={onResetDefaults}
          data-testid="reset-pedal-defaults-btn"
        >
          Reset Defaults
        </button>
        {learningTarget && (
          <button type="button" className={styles.btnSecondary} onClick={onCancelLearning}>
            Cancel
          </button>
        )}
      </div>
    </section>
  );
}
