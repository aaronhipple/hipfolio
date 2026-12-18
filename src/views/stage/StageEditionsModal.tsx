import type { JSX } from 'preact';
import { IconX } from '../../components/Icons';
import { PITCH_CLASS_LABELS } from '../../engine/transposition';
import type {
  InstrumentTransposition,
  MusicalKey,
  MusicXmlClefMode,
  MusicXmlEngineId,
} from '../../model/types';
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
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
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
                    {variant.isMusicXmlChart && (
                      <span className={styles.variantChordBadge}>Lead Sheet</span>
                    )}
                    {variant.isActive && <span className={styles.placeholderBadge}>Active</span>}
                  </span>
                </div>
                <div className={styles.editionItemMeta}>
                  {variant.isChordChart || variant.isMusicXmlChart ? (
                    <>
                      {variant.keyDisplay && (
                        <>
                          <span className={styles.editionKeyPrimary}>{variant.keyDisplay}</span>
                          <span className={styles.editionMetaSep}>·</span>
                        </>
                      )}
                      <span>
                        {variant.isMusicXmlChart
                          ? 'Transposable Lead Sheet · 12-Key'
                          : 'Interactive Chords · 12-Key'}
                      </span>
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

export interface StageMusicXmlControlsProps {
  engineId: MusicXmlEngineId;
  octaveShift: number;
  clef: MusicXmlClefMode;
  showLyrics: boolean;
  hasLyrics?: boolean;
  avoidDoubleAccidentals: boolean;
  onSelectEngine: (engine: MusicXmlEngineId) => void;
  onSelectOctaveShift: (octave: number) => void;
  onSelectClef: (clef: MusicXmlClefMode) => void;
  onToggleLyrics: (show: boolean) => void;
  onToggleAvoidDoubleAccidentals: (avoid: boolean) => void;
}

export interface StageChordKeyPopoverProps {
  subtitle: string;
  effectiveConcertKey: MusicalKey;
  activeInstrument: InstrumentTransposition;
  canSetAsDefault?: boolean;
  canSaveToSetlist: boolean;
  musicXmlControls?: StageMusicXmlControlsProps;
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
  musicXmlControls,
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
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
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

          {musicXmlControls && (
            <>
              <div className={styles.popoverSection}>
                <div className={styles.popoverSectionHeader}>Lead Sheet Notation</div>
                <div className={styles.mxlControlRow} data-testid="mxl-octave-group">
                  {(
                    [
                      { value: -1, label: '-1 Oct' },
                      { value: 0, label: 'As Written' },
                      { value: 1, label: '+1 Oct' },
                    ] as const
                  ).map((opt) => {
                    const active = musicXmlControls.octaveShift === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        className={`${styles.chordInstrumentBtn} ${active ? styles.chordInstrumentBtnActive : ''}`}
                        data-testid={`mxl-octave-${opt.value}`}
                        onClick={() => musicXmlControls.onSelectOctaveShift(opt.value)}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>

                <div className={styles.mxlControlRow} data-testid="mxl-clef-group">
                  {(
                    [
                      { value: 'auto', label: 'Auto' },
                      { value: 'treble', label: 'Treble 𝄞' },
                      { value: 'bass', label: 'Bass 𝄢' },
                    ] as const
                  ).map((opt) => {
                    const active = musicXmlControls.clef === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        className={`${styles.chordInstrumentBtn} ${active ? styles.chordInstrumentBtnActive : ''}`}
                        data-testid={`mxl-clef-${opt.value}`}
                        onClick={() => musicXmlControls.onSelectClef(opt.value)}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>

                <div className={styles.mxlToggleRow}>
                  <button
                    type="button"
                    className={`${styles.mxlTogglePill} ${musicXmlControls.showLyrics ? styles.mxlTogglePillActive : ''}`}
                    data-testid="mxl-lyrics-toggle"
                    aria-pressed={musicXmlControls.showLyrics}
                    onClick={() => musicXmlControls.onToggleLyrics(!musicXmlControls.showLyrics)}
                  >
                    Lyrics: {musicXmlControls.showLyrics ? 'On' : 'Off'}
                  </button>
                  <button
                    type="button"
                    className={`${styles.mxlTogglePill} ${musicXmlControls.avoidDoubleAccidentals ? styles.mxlTogglePillActive : ''}`}
                    data-testid="mxl-avoid-double-acc-toggle"
                    aria-pressed={musicXmlControls.avoidDoubleAccidentals}
                    onClick={() =>
                      musicXmlControls.onToggleAvoidDoubleAccidentals(
                        !musicXmlControls.avoidDoubleAccidentals,
                      )
                    }
                  >
                    Simplify Double-Sharps/Flats
                  </button>
                </div>
              </div>

              <div className={styles.popoverSection}>
                <div className={styles.popoverSectionHeader}>Engraving Engine (Compare)</div>
                <div className={styles.mxlEngineGrid}>
                  <button
                    type="button"
                    className={`${styles.chordInstrumentBtn} ${musicXmlControls.engineId === 'osmd' ? styles.chordInstrumentBtnActive : ''}`}
                    data-testid="mxl-engine-osmd"
                    onClick={() => musicXmlControls.onSelectEngine('osmd')}
                  >
                    OSMD (VexFlow)
                  </button>
                  <button
                    type="button"
                    className={`${styles.chordInstrumentBtn} ${musicXmlControls.engineId === 'verovio' ? styles.chordInstrumentBtnActive : ''}`}
                    data-testid="mxl-engine-verovio"
                    onClick={() => musicXmlControls.onSelectEngine('verovio')}
                  >
                    Verovio (SMuFL)
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
