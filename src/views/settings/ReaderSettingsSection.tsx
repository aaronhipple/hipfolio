import type { AppSettings } from '../../model/types';
import styles from '../SettingsView.module.css';
import { INSTRUMENT_OPTIONS } from './settingsConstants';

export interface ReaderSettingsSectionProps {
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
}

export function ReaderSettingsSection({ settings, onUpdateSettings }: ReaderSettingsSectionProps) {
  return (
    <section className={styles.section} aria-labelledby="section-stage-reader">
      <div className={styles.sectionHeader}>
        <h2 id="section-stage-reader" className={styles.sectionTitle}>
          Stage &amp; Reader Preferences
        </h2>
      </div>

      {/* Theme Toggle */}
      <div className={styles.settingRow}>
        <div className={styles.settingMeta}>
          <span className={styles.settingLabel}>Display Theme</span>
        </div>
        <div className={styles.segmentedGroup} aria-label="Display Theme">
          <button
            type="button"
            className={`${styles.segmentedBtn} ${
              settings.theme === 'system' ? styles.segmentedBtnActive : ''
            }`}
            onClick={() => onUpdateSettings({ theme: 'system' })}
            aria-pressed={settings.theme === 'system'}
          >
            System
          </button>
          <button
            type="button"
            className={`${styles.segmentedBtn} ${
              settings.theme === 'dark' ? styles.segmentedBtnActive : ''
            }`}
            onClick={() => onUpdateSettings({ theme: 'dark' })}
            aria-pressed={settings.theme === 'dark'}
          >
            Stage Dark
          </button>
          <button
            type="button"
            className={`${styles.segmentedBtn} ${
              settings.theme === 'light' ? styles.segmentedBtnActive : ''
            }`}
            onClick={() => onUpdateSettings({ theme: 'light' })}
            aria-pressed={settings.theme === 'light'}
          >
            Daylight
          </button>
        </div>
      </div>

      {/* Active Instrument Selector */}
      <div className={styles.settingRow}>
        <div className={styles.settingMeta}>
          <span className={styles.settingLabel}>Active Instrument Transposition</span>
          <span className={styles.settingHelp}>
            Default written key for 12-key fakebooks and multi-part charts.
          </span>
        </div>
        <div className={styles.segmentedGroup} aria-label="Active Instrument">
          {INSTRUMENT_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={`${styles.segmentedBtn} ${
                settings.activeInstrument === opt.id ? styles.segmentedBtnActive : ''
              }`}
              onClick={() => onUpdateSettings({ activeInstrument: opt.id })}
              aria-pressed={settings.activeInstrument === opt.id}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Cue to rotate iPad toggle */}
      <div className={`${styles.settingRow} ${styles.settingRowInline}`}>
        <div className={styles.settingMeta}>
          <span className={styles.settingLabel}>Cue to rotate iPad for 2+ page charts</span>
          <span className={styles.settingHelp}>
            Shows a subtle rotate icon for multi-page charts in portrait.
          </span>
        </div>
        <button
          type="button"
          className={styles.toggleRow}
          onClick={() =>
            onUpdateSettings({
              cueRotateForMultiPage: !settings.cueRotateForMultiPage,
            })
          }
          aria-pressed={settings.cueRotateForMultiPage}
          aria-label="Cue to rotate iPad for 2+ page charts"
        >
          <div
            className={`${styles.toggleSwitch} ${
              settings.cueRotateForMultiPage ? styles.toggleSwitchChecked : ''
            }`}
          >
            <div
              className={`${styles.toggleThumb} ${
                settings.cueRotateForMultiPage ? styles.toggleThumbChecked : ''
              }`}
            />
          </div>
        </button>
      </div>

      {/* White-Margin Auto-Crop toggle */}
      <div className={`${styles.settingRow} ${styles.settingRowInline}`}>
        <div className={styles.settingMeta}>
          <span className={styles.settingLabel}>White-Margin Auto-Crop</span>
          <span className={styles.settingHelp}>
            Trims blank scanner borders to maximize chart size.
          </span>
        </div>
        <button
          type="button"
          className={styles.toggleRow}
          onClick={() =>
            onUpdateSettings({
              autoCropMargins: !settings.autoCropMargins,
            })
          }
          aria-pressed={settings.autoCropMargins}
          aria-label="White-Margin Auto-Crop"
          data-testid="toggle-auto-crop"
        >
          <div
            className={`${styles.toggleSwitch} ${
              settings.autoCropMargins ? styles.toggleSwitchChecked : ''
            }`}
          >
            <div
              className={`${styles.toggleThumb} ${
                settings.autoCropMargins ? styles.toggleThumbChecked : ''
              }`}
            />
          </div>
        </button>
      </div>

      {/* Reading Mode */}
      <div className={styles.settingRow}>
        <div className={styles.settingMeta}>
          <span className={styles.settingLabel}>Reading Mode</span>
          <span className={styles.settingHelp}>
            Continuous horizontal ribbon, vertical page scroll, or classic paged turns.
          </span>
        </div>
        <div
          className={styles.segmentedGroup}
          aria-label="Reading Mode"
          data-testid="reader-mode-setting"
        >
          <button
            type="button"
            className={`${styles.segmentedBtn} ${
              settings.readerMode === 'horizontal' ? styles.segmentedBtnActive : ''
            }`}
            onClick={() => onUpdateSettings({ readerMode: 'horizontal' })}
            aria-pressed={settings.readerMode === 'horizontal'}
            data-testid="reader-mode-horizontal"
          >
            Horizontal Scroll
          </button>
          <button
            type="button"
            className={`${styles.segmentedBtn} ${
              settings.readerMode === 'vertical' ? styles.segmentedBtnActive : ''
            }`}
            onClick={() => onUpdateSettings({ readerMode: 'vertical' })}
            aria-pressed={settings.readerMode === 'vertical'}
            data-testid="reader-mode-vertical"
          >
            Vertical Scroll
          </button>
          <button
            type="button"
            className={`${styles.segmentedBtn} ${
              settings.readerMode === 'paged' ? styles.segmentedBtnActive : ''
            }`}
            onClick={() => onUpdateSettings({ readerMode: 'paged' })}
            aria-pressed={settings.readerMode === 'paged'}
            data-testid="reader-mode-paged"
          >
            Paged
          </button>
        </div>
      </div>

      {/* Landscape Turn Step (Continuous Ribbon) */}
      <div className={styles.settingRow}>
        <div className={styles.settingMeta}>
          <span className={styles.settingLabel}>Landscape Turn Step (Horizontal Ribbon)</span>
          <span className={styles.settingHelp}>
            Pages to advance per tap or foot pedal in Horizontal Scroll ribbon mode.
          </span>
        </div>
        <div
          className={styles.segmentedGroup}
          aria-label="Landscape Turn Step (Horizontal Ribbon)"
          data-testid="landscape-turn-step-setting"
        >
          <button
            type="button"
            className={`${styles.segmentedBtn} ${
              (settings.landscapeTurnStep ?? 1) === 1 ? styles.segmentedBtnActive : ''
            }`}
            onClick={() => onUpdateSettings({ landscapeTurnStep: 1 })}
            aria-pressed={(settings.landscapeTurnStep ?? 1) === 1}
            data-testid="landscape-turn-step-1"
          >
            1 page (Continuous)
          </button>
          <button
            type="button"
            className={`${styles.segmentedBtn} ${
              settings.landscapeTurnStep === 2 ? styles.segmentedBtnActive : ''
            }`}
            onClick={() => onUpdateSettings({ landscapeTurnStep: 2 })}
            aria-pressed={settings.landscapeTurnStep === 2}
            data-testid="landscape-turn-step-2"
          >
            2 pages (Full Spread)
          </button>
        </div>
      </div>

      {/* Landscape 2-page spread step selector */}
      <div className={styles.settingRow}>
        <div className={styles.settingMeta}>
          <span className={styles.settingLabel}>Landscape 2-page spread step (Paged mode)</span>
          <span className={styles.settingHelp}>
            Pages to advance per turn when using classic Paged mode in landscape.
          </span>
        </div>
        <div
          className={styles.segmentedGroup}
          aria-label="Landscape 2-page spread step (Paged mode)"
        >
          <button
            type="button"
            className={`${styles.segmentedBtn} ${
              settings.landscapeSpreadStep === 1 ? styles.segmentedBtnActive : ''
            }`}
            onClick={() => onUpdateSettings({ landscapeSpreadStep: 1 })}
            aria-pressed={settings.landscapeSpreadStep === 1}
          >
            1 page
          </button>
          <button
            type="button"
            className={`${styles.segmentedBtn} ${
              settings.landscapeSpreadStep === 2 ? styles.segmentedBtnActive : ''
            }`}
            onClick={() => onUpdateSettings({ landscapeSpreadStep: 2 })}
            aria-pressed={settings.landscapeSpreadStep === 2}
          >
            2 pages
          </button>
        </div>
      </div>
    </section>
  );
}
