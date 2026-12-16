import type { JSX } from 'preact';
import { IconX } from '../../components/Icons';
import { PITCH_CLASS_LABELS } from '../../engine/transposition';
import type { InstrumentTransposition, MusicalKey } from '../../model/types';
import styles from '../StageReaderView.module.css';
import {
  CHORD_KEY_DISPLAY_LABELS,
  type ChartVariantOption,
  INSTRUMENT_LONG_LABELS,
  INSTRUMENT_OPTIONS,
  TRANSPOSITION_LABELS,
} from './stageTypes';

export interface StageEditionsModalProps {
  subtitle: string;
  variants: ChartVariantOption[];
  onSelectVariant: (variant: ChartVariantOption) => void;
  onClose: () => void;
}

export function StageEditionsModal({
  subtitle,
  variants,
  onSelectVariant,
  onClose,
}: StageEditionsModalProps): JSX.Element {
  return (
    <div
      className={styles.popoverBackdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
    >
      <div className={styles.popover} data-testid="switch-edition-popover" data-interactive="true">
        <div className={styles.popoverHeader}>
          <div>
            <h3 className={styles.popoverTitle}>Charts &amp; Variants</h3>
            <div className={styles.popoverSubtitle}>{subtitle}</div>
          </div>
          <button
            type="button"
            className={styles.popoverCloseBtn}
            onClick={onClose}
            aria-label="Close"
          >
            <IconX size={18} />
          </button>
        </div>

        <div className={styles.popoverScrollContent}>
          <div className={styles.editionList} data-testid="chart-variant-list">
            {variants.map((variant) => (
              <button
                key={variant.id}
                type="button"
                className={`${styles.editionItem} ${variant.isActive ? styles.editionItemActive : ''}`}
                data-testid={`variant-row-${variant.id}`}
                data-variant-written-for={variant.writtenFor}
                onClick={() => onSelectVariant(variant)}
              >
                <div className={styles.editionItemTitle}>
                  <span>{variant.title}</span>
                  <span className={styles.variantBadges}>
                    {variant.isChordChart && (
                      <span className={styles.variantChordBadge}>Chords</span>
                    )}
                    {variant.isActive && <span className={styles.placeholderBadge}>Active</span>}
                  </span>
                </div>
                <div className={styles.editionItemMeta}>
                  {variant.isChordChart ? (
                    <>
                      {variant.keyDisplay && (
                        <>
                          <span className={styles.editionKeyPrimary}>{variant.keyDisplay}</span>
                          <span className={styles.editionMetaSep}>·</span>
                        </>
                      )}
                      <span>Interactive Chords · 12-Key</span>
                    </>
                  ) : (
                    <>
                      {variant.keyDisplay && (
                        <>
                          <span className={styles.editionKeyPrimary}>{variant.keyDisplay}</span>
                          <span className={styles.editionMetaSep}>·</span>
                        </>
                      )}
                      <span className={styles.editionInstrumentSub}>
                        {INSTRUMENT_LONG_LABELS[variant.writtenFor]}
                      </span>
                      <span className={styles.editionMetaSep}>·</span>
                      <span>
                        {variant.pageCount} {variant.pageCount === 1 ? 'page' : 'pages'}
                      </span>
                    </>
                  )}
                </div>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export interface StageChordKeyPopoverProps {
  subtitle: string;
  effectiveConcertKey: MusicalKey;
  activeInstrument: InstrumentTransposition;
  canSetAsDefault?: boolean;
  canSaveToSetlist: boolean;
  onSelectConcertKey: (key: MusicalKey) => void;
  onResetToOriginal: () => void;
  onSetAsDefault?: () => void;
  onSaveKeyToSetlist: () => void;
  onSelectInstrument: (inst: InstrumentTransposition) => void;
  onClose: () => void;
}

export function StageChordKeyPopover({
  subtitle,
  effectiveConcertKey,
  activeInstrument,
  canSetAsDefault = false,
  canSaveToSetlist,
  onSelectConcertKey,
  onResetToOriginal,
  onSetAsDefault,
  onSaveKeyToSetlist,
  onSelectInstrument,
  onClose,
}: StageChordKeyPopoverProps): JSX.Element {
  const isMinor = effectiveConcertKey.quality === 'min';

  return (
    <div
      className={styles.popoverBackdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
    >
      <div className={styles.popover} data-testid="chord-key-popover" data-interactive="true">
        <div className={styles.popoverHeader}>
          <div>
            <h3 className={styles.popoverTitle}>Transpose Key &amp; Horn</h3>
            <div className={styles.popoverSubtitle}>{subtitle} · Concert Key</div>
          </div>
          <button
            type="button"
            className={styles.popoverCloseBtn}
            onClick={onClose}
            aria-label="Close"
          >
            <IconX size={18} />
          </button>
        </div>

        <div className={styles.popoverScrollContent}>
          <div className={styles.popoverSection}>
            <div className={styles.popoverSectionHeader}>
              Concert Key ({isMinor ? 'Minor' : 'Major'})
            </div>
            <div className={styles.chordKeyGrid}>
              {PITCH_CLASS_LABELS.map(({ pitchClass, label }) => {
                const prettyRoot = CHORD_KEY_DISPLAY_LABELS[pitchClass] ?? label;
                const displayLabel = isMinor ? `${prettyRoot}m` : prettyRoot;
                const canonicalDisplay = isMinor ? `${label}m` : label;
                const isSelected = effectiveConcertKey.pitchClass === pitchClass;

                return (
                  <button
                    key={pitchClass}
                    type="button"
                    className={`${styles.chordKeyBtn} ${isSelected ? styles.chordKeyBtnActive : ''}`}
                    data-testid={`chord-key-option-${label}`}
                    aria-label={`Transpose to ${displayLabel}`}
                    onClick={() => {
                      onSelectConcertKey({
                        pitchClass,
                        display: canonicalDisplay,
                        quality: effectiveConcertKey.quality,
                      });
                    }}
                  >
                    {displayLabel}
                  </button>
                );
              })}
            </div>

            <div className={styles.chordKeyActionsRow}>
              <button
                type="button"
                className={styles.chordKeyActionBtn}
                data-testid="chord-key-reset-btn"
                onClick={onResetToOriginal}
              >
                Reset to Original
              </button>

              {canSetAsDefault && onSetAsDefault && (
                <button
                  type="button"
                  className={styles.chordKeySaveBtn}
                  data-testid="chord-key-set-default-btn"
                  onClick={onSetAsDefault}
                >
                  Set as Default
                </button>
              )}

              {canSaveToSetlist && (
                <button
                  type="button"
                  className={styles.chordKeySaveBtn}
                  data-testid="chord-key-save-setlist-btn"
                  onClick={onSaveKeyToSetlist}
                >
                  Save Key to Setlist
                </button>
              )}
            </div>
          </div>

          <div className={styles.popoverSection}>
            <div className={styles.popoverSectionHeader}>Instrument Transposition</div>
            <div className={styles.chordInstrumentGrid}>
              {INSTRUMENT_OPTIONS.map((inst) => {
                const isSelected = activeInstrument === inst;
                return (
                  <button
                    key={inst}
                    type="button"
                    className={`${styles.chordInstrumentBtn} ${isSelected ? styles.chordInstrumentBtnActive : ''}`}
                    data-testid={`chord-instrument-${inst}`}
                    onClick={() => onSelectInstrument(inst)}
                  >
                    {TRANSPOSITION_LABELS[inst]}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
