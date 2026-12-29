import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import {
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconMaximize,
  IconMinimize,
  IconMoreVertical,
  IconX,
} from '../../components/Icons';
import type { InstrumentTransposition, MusicalKey } from '../../model/types';
import styles from '../StageReaderView.module.css';
import { type AnnotationTool, annotationTools } from './StageAnnotationLayer';
import { INSTRUMENT_LONG_LABELS, INSTRUMENT_SHORT_LABELS, type ToastMessage } from './stageTypes';

export interface StageHudProps {
  isHudVisible: boolean;
  isAnnotating: boolean;
  onToggleAnnotations?: () => void;
  annotationActions?: {
    tool: AnnotationTool;
    chooseTool: (tool: AnnotationTool) => void;
    hasTextDraft: boolean;
    canDelete: boolean;
    canUndo: boolean;
    deleteSelection: () => void;
    undo: () => void;
  };

  // Rotate cue (Portrait & 2+ pages)
  showRotateCue: boolean;
  resolvedPageCount: number;
  onDismissRotateCue: () => void;

  // Persistent Stage Alert Bar
  isAudible: boolean;
  audibleTitle: string;
  onReturnToSetlist: () => void;
  calledKeyMismatchLabel: string | null;
  dismissedCalledKey: boolean;
  onDismissCalledKey: () => void;

  // Toast banner
  toast: ToastMessage | null;

  // Top HUD bar
  topBarTitle: string;
  onCloseReader: () => void;
  chartVariantsCount: number;
  hasCurrentChart: boolean;
  isChordChart: boolean;
  chordKeyHudLabel: string;
  activeKey: MusicalKey | null;
  activeWrittenFor: InstrumentTransposition;
  canFixPage: boolean;
  canLabel: boolean;
  isLabelDockOpen: boolean;
  isHorizontalMode: boolean;
  isLandscape: boolean;
  landscapeTurnStep: 1 | 2;
  readerMode: 'horizontal' | 'vertical' | 'paged';
  canFullscreen: boolean;
  isFullscreen: boolean;

  onAddToSetlist?: (opener: HTMLButtonElement) => void;
  onToggleEditionPicker: () => void;
  onOpenDrawer: () => void;
  onToggleChordKeyPicker: () => void;
  onOpenFixPage: () => void;
  onToggleLabelDock: () => void;
  onToggleLandscapeTurnStep: () => void;
  onToggleReaderMode: () => void;
  onToggleFullscreen: () => void;

  // Bottom HUD bar
  canGoPrevTune: boolean;
  canGoNextTune: boolean;
  onGoToPrevTune: () => void;
  onGoToNextTune: () => void;
  setlistButtonLabel: string;
}

export function StageResetZoom({
  zoom,
  onResetZoom,
  isHudVisible = false,
}: {
  zoom: number;
  onResetZoom: () => void;
  isHudVisible?: boolean;
}): JSX.Element | null {
  if (zoom <= 1.05) return null;
  return (
    <button
      type="button"
      className={`${styles.resetZoomPill} ${isHudVisible ? styles.resetZoomPillWithHud : ''}`}
      onClick={(event) => {
        event.stopPropagation();
        onResetZoom();
      }}
      data-testid="reset-zoom-btn"
      aria-label={`Reset zoom (${zoom.toFixed(1)}x) to 1x`}
    >
      <span className={styles.resetZoomText}>{zoom.toFixed(1)}×</span>
      <span className={styles.resetZoomLabel}>Reset</span>
    </button>
  );
}

export function StageHud({
  isHudVisible,
  isAnnotating,
  onToggleAnnotations,
  annotationActions,
  showRotateCue,
  resolvedPageCount,
  onDismissRotateCue,
  isAudible,
  audibleTitle,
  onReturnToSetlist,
  calledKeyMismatchLabel,
  dismissedCalledKey,
  onDismissCalledKey,
  toast,
  topBarTitle,
  onCloseReader,
  chartVariantsCount,
  hasCurrentChart,
  isChordChart,
  chordKeyHudLabel,
  activeKey,
  activeWrittenFor,
  canFixPage,
  canLabel,
  isLabelDockOpen,
  isHorizontalMode,
  isLandscape,
  landscapeTurnStep,
  readerMode,
  canFullscreen,
  isFullscreen,
  onAddToSetlist,
  onToggleEditionPicker,
  onOpenDrawer,
  onToggleChordKeyPicker,
  onOpenFixPage,
  onToggleLabelDock,
  onToggleLandscapeTurnStep,
  onToggleReaderMode,
  onToggleFullscreen,
  canGoPrevTune,
  canGoNextTune,
  onGoToPrevTune,
  onGoToNextTune,
  setlistButtonLabel,
}: StageHudProps): JSX.Element {
  const [isMobileHudMenuOpen, setIsMobileHudMenuOpen] = useState(false);

  const readerModeLabel =
    readerMode === 'horizontal' ? 'Horizontal' : readerMode === 'vertical' ? 'Vertical' : 'Paged';

  const hasAlwaysOverflowItems =
    Boolean(onAddToSetlist) || (isHorizontalMode && isLandscape) || !isChordChart;
  const hasCompactOverflowItems =
    (isChordChart && chartVariantsCount > 1) || canFixPage || canLabel || canFullscreen;
  const hasOverflowItems = hasAlwaysOverflowItems || hasCompactOverflowItems;

  useEffect(() => {
    if (!isHudVisible) {
      setIsMobileHudMenuOpen(false);
    }
  }, [isHudVisible]);

  return (
    <>
      {/* Subtle Corner Rotate Cue Icon (Portrait & 2+ pages) */}
      {showRotateCue && (
        <button
          type="button"
          className={`${styles.rotateCue} ${isHudVisible ? styles.rotateCueWithHud : ''}`}
          data-testid="rotate-cue"
          aria-label={`${resolvedPageCount} pages — rotate to landscape for 2-page spread. Tap to dismiss.`}
          title={`${resolvedPageCount} pages — rotate for 2-page spread`}
          onClick={(e) => {
            e.stopPropagation();
            onDismissRotateCue();
          }}
        >
          <svg
            className={styles.rotateCueIcon}
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="7" y="4" width="10" height="16" rx="2" />
            <path d="M19 9a7 7 0 0 0-3-3.5" />
            <polyline points="19 5.5 19 9 15.5 9" />
          </svg>
          <span className={styles.rotateCueCount} aria-hidden="true">
            {resolvedPageCount}
          </span>
        </button>
      )}

      {/* Persistent Stage Status Pills (permanently mounted fixed layer — zero container DOM insertion mid-scroll) */}
      <div
        className={`${styles.stageAlertBar} ${isHudVisible ? styles.stageAlertBarWithHud : ''}`}
        data-interactive="true"
        aria-hidden={
          !(isAudible && !isHudVisible) && !(calledKeyMismatchLabel && !dismissedCalledKey)
        }
      >
        {isAudible && !isHudVisible && (
          <button
            type="button"
            className={styles.floatingAudiblePill}
            data-testid="floating-audible-pill"
            onClick={onReturnToSetlist}
          >
            <IconChevronLeft size={16} />
            <span className={styles.floatingAudibleText}>Audible: {audibleTitle} · Return</span>
          </button>
        )}
        {calledKeyMismatchLabel && !dismissedCalledKey && (
          <button
            type="button"
            className={styles.stageWarningPill}
            data-testid="called-key-badge"
            onClick={onDismissCalledKey}
            title="Tap to dismiss"
            aria-label={`${calledKeyMismatchLabel}. Tap to dismiss.`}
          >
            <span>{calledKeyMismatchLabel}</span>
            <IconX size={13} />
          </button>
        )}
      </div>

      {/* Toast Banner */}
      {toast && (
        <output
          className={`${styles.toastBanner} ${isHudVisible ? styles.toastBannerWithHud : ''}`}
        >
          <span className={styles.toastTitle}>{toast.title}</span>
          {toast.subtitle && <span className={styles.toastSubtitle}> — {toast.subtitle}</span>}
        </output>
      )}

      {/* Oversized Stage HUD */}
      {isHudVisible && (
        <div
          className={styles.stageHud}
          data-testid="stage-hud"
          data-interactive="true"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.key !== 'Escape' && (!isAnnotating || e.key === 'Enter' || e.key === ' ')) {
              e.stopPropagation();
            }
          }}
          role="toolbar"
          aria-label="Stage HUD"
        >
          {/* Top Bar */}
          <div className={styles.hudTop}>
            <div className={styles.hudLeftGroup}>
              <button
                type="button"
                className={styles.hudButton}
                onClick={onCloseReader}
                data-testid="close-reader-button"
                aria-label="Back"
              >
                <IconChevronLeft size={18} />
                <span className={styles.hudBackLabel}>Back</span>
              </button>

              {isAudible && (
                <button
                  type="button"
                  className={styles.audibleReturnPill}
                  onClick={onReturnToSetlist}
                  data-testid="return-to-setlist"
                >
                  <IconChevronLeft size={16} />
                  Return to Setlist
                </button>
              )}
            </div>

            {/* Tune Title & Switch Variant */}
            <div className={styles.titleContainer}>
              {chartVariantsCount > 1 ? (
                <button
                  type="button"
                  className={styles.titleEditionButton}
                  onClick={onToggleEditionPicker}
                  data-testid="edition-picker-button"
                >
                  <span className={styles.titleEditionText}>{topBarTitle}</span>
                  <IconChevronDown size={14} className={styles.dropdownArrow} />
                </button>
              ) : (
                <div className={styles.titleDisplay}>{topBarTitle}</div>
              )}
            </div>

            {/* Top Right: Search, Unified Chart/Variant Pill & Fix Page */}
            <div className={styles.hudRightGroup}>
              {onToggleAnnotations && (
                <button
                  type="button"
                  className={`${styles.hudButton} ${isAnnotating ? styles.hudButtonActive : ''}`}
                  onClick={onToggleAnnotations}
                  data-testid="annotation-mode-toggle"
                >
                  {isAnnotating ? 'Done' : 'Annotate'}
                </button>
              )}
              <button
                type="button"
                className={styles.hudButton}
                onClick={onOpenDrawer}
                data-testid="search-button"
                aria-label="Search setlist and library"
                title="Search"
              >
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
              </button>

              {isChordChart && (
                <button
                  type="button"
                  className={`${styles.hudButton} ${styles.transpositionBtn}`}
                  onClick={() => {
                    setIsMobileHudMenuOpen(false);
                    onToggleChordKeyPicker();
                  }}
                  data-testid="chord-key-btn"
                  aria-label={`Transpose key and horn (${chordKeyHudLabel})`}
                  title="Transpose Key & Horn"
                >
                  <span className={styles.transpositionText}>{chordKeyHudLabel}</span>
                  <IconChevronDown size={12} className={styles.transpositionSubtleIndicator} />
                </button>
              )}

              {hasCurrentChart && (!isChordChart || chartVariantsCount > 1) && (
                <button
                  type="button"
                  className={`${styles.hudButton} ${styles.transpositionBtn} ${isChordChart ? styles.hudExpandedOnly : ''}`}
                  onClick={() => {
                    setIsMobileHudMenuOpen(false);
                    onToggleEditionPicker();
                  }}
                  data-testid="transposition-edition-btn"
                  aria-label={
                    isChordChart
                      ? 'Charts and editions'
                      : `${activeKey?.display ? `Key ${activeKey.display}, ` : ''}${INSTRUMENT_LONG_LABELS[activeWrittenFor]}. Open editions picker`
                  }
                  title="Chart & Editions"
                >
                  {isChordChart ? (
                    <span className={styles.transpositionText}>Editions</span>
                  ) : activeKey?.display ? (
                    <span className={styles.transpositionLabelRow}>
                      <span className={styles.transpositionKeyText}>{activeKey.display}</span>
                      <span className={styles.transpositionDivider} aria-hidden="true" />
                      <span className={styles.transpositionEditionSub}>
                        {INSTRUMENT_SHORT_LABELS[activeWrittenFor]}
                      </span>
                    </span>
                  ) : (
                    <span className={styles.transpositionText}>
                      {INSTRUMENT_SHORT_LABELS[activeWrittenFor]}
                    </span>
                  )}
                  {chartVariantsCount > 1 && (
                    <IconChevronDown size={12} className={styles.transpositionSubtleIndicator} />
                  )}
                </button>
              )}

              {canFixPage && (
                <button
                  type="button"
                  className={`${styles.hudButton} ${styles.hudExpandedOnly}`}
                  onClick={onOpenFixPage}
                  data-testid="fix-page-button"
                >
                  Fix Page
                </button>
              )}

              {canLabel && (
                <button
                  type="button"
                  className={`${styles.hudButton} ${styles.hudExpandedOnly} ${isLabelDockOpen ? styles.hudButtonActive : ''}`}
                  onClick={onToggleLabelDock}
                  data-testid="label-dock-toggle-btn"
                  aria-pressed={isLabelDockOpen}
                  title="Quick Label (L)"
                >
                  Label
                </button>
              )}

              {canFullscreen && (
                <button
                  type="button"
                  className={`${styles.hudButton} ${styles.hudExpandedOnly}`}
                  onClick={onToggleFullscreen}
                  data-testid="fullscreen-btn"
                  title={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
                  aria-label={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
                >
                  {isFullscreen ? (
                    <>
                      <IconMinimize size={16} />
                      <span>Exit</span>
                    </>
                  ) : (
                    <>
                      <IconMaximize size={16} />
                      <span>Fullscreen</span>
                    </>
                  )}
                </button>
              )}

              {/* Secondary actions move here when the HUD itself is compact. */}
              {hasOverflowItems && (
                <div
                  className={
                    hasAlwaysOverflowItems
                      ? styles.hudMobileOverflowWrap
                      : styles.hudOverflowWrapCompactOnly
                  }
                >
                  <button
                    type="button"
                    className={`${styles.hudButton} ${isMobileHudMenuOpen ? styles.hudButtonActive : ''}`}
                    data-testid="hud-mobile-more-btn"
                    aria-label="More reader controls"
                    aria-haspopup="menu"
                    aria-expanded={isMobileHudMenuOpen}
                    onClick={() => setIsMobileHudMenuOpen((v) => !v)}
                  >
                    <IconMoreVertical size={18} />
                  </button>
                  {isMobileHudMenuOpen && (
                    <>
                      <div
                        className={styles.hudMobileOverflowBackdrop}
                        onClick={() => setIsMobileHudMenuOpen(false)}
                      />
                      <div
                        className={`${styles.hudMobileOverflowMenu} ${onAddToSetlist ? styles.hudCurationMenu : ''}`}
                        role="menu"
                        data-testid="hud-mobile-more-menu"
                      >
                        {onAddToSetlist && (
                          <button
                            type="button"
                            role="menuitem"
                            className={`${styles.hudMobileOverflowItem} ${styles.hudAddToSetlist}`}
                            aria-haspopup="dialog"
                            onClick={(event) => onAddToSetlist(event.currentTarget)}
                          >
                            Add to Setlist
                          </button>
                        )}
                        {isHorizontalMode && isLandscape && (
                          <button
                            type="button"
                            role="menuitem"
                            className={styles.hudMobileOverflowItem}
                            data-testid="hud-landscape-turn-step-toggle"
                            aria-label={`Landscape turn step: ${landscapeTurnStep} page${landscapeTurnStep === 2 ? 's' : ''}. Tap to switch.`}
                            onClick={() => {
                              setIsMobileHudMenuOpen(false);
                              onToggleLandscapeTurnStep();
                            }}
                          >
                            Turn Step: {landscapeTurnStep === 1 ? '1p (Continuous)' : '2p (Spread)'}
                          </button>
                        )}
                        {!isChordChart && (
                          <button
                            type="button"
                            role="menuitem"
                            className={styles.hudMobileOverflowItem}
                            data-testid="hud-reader-mode-toggle"
                            aria-label={`Reading mode: ${readerModeLabel}. Tap to switch.`}
                            onClick={() => {
                              setIsMobileHudMenuOpen(false);
                              onToggleReaderMode();
                            }}
                          >
                            Mode: {readerModeLabel}
                          </button>
                        )}
                        {isChordChart && chartVariantsCount > 1 && (
                          <button
                            type="button"
                            role="menuitem"
                            className={`${styles.hudMobileOverflowItem} ${styles.hudCompactOnlyItem}`}
                            onClick={() => {
                              setIsMobileHudMenuOpen(false);
                              onToggleEditionPicker();
                            }}
                          >
                            Editions ({chartVariantsCount})
                          </button>
                        )}
                        {canFixPage && (
                          <button
                            type="button"
                            role="menuitem"
                            className={`${styles.hudMobileOverflowItem} ${styles.hudCompactOnlyItem}`}
                            onClick={() => {
                              setIsMobileHudMenuOpen(false);
                              onOpenFixPage();
                            }}
                          >
                            Fix Page Offset
                          </button>
                        )}
                        {canLabel && (
                          <button
                            type="button"
                            role="menuitem"
                            className={`${styles.hudMobileOverflowItem} ${styles.hudCompactOnlyItem}`}
                            onClick={() => {
                              setIsMobileHudMenuOpen(false);
                              onToggleLabelDock();
                            }}
                          >
                            {isLabelDockOpen ? 'Hide Quick Label' : 'Quick Label'}
                          </button>
                        )}
                        {canFullscreen && (
                          <button
                            type="button"
                            role="menuitem"
                            className={`${styles.hudMobileOverflowItem} ${styles.hudCompactOnlyItem}`}
                            onClick={() => {
                              setIsMobileHudMenuOpen(false);
                              onToggleFullscreen();
                            }}
                          >
                            {isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Bottom Bar */}
          <div
            className={`${styles.hudBottom} ${annotationActions ? styles.hudBottomEditing : ''}`}
          >
            <button
              type="button"
              className={styles.hudButton}
              onClick={onGoToPrevTune}
              data-testid="prev-tune-button"
              aria-label="Prev Tune"
              disabled={!canGoPrevTune}
            >
              <IconChevronLeft size={18} />
              <span className={styles.hudTuneStepLabel}>Prev Tune</span>
            </button>

            {annotationActions ? (
              <>
                <div
                  className={styles.annotationActions}
                  role="group"
                  aria-label="Annotation tools"
                  onKeyDown={(event) => {
                    if (event.key !== 'Escape') event.stopPropagation();
                  }}
                >
                  {annotationTools.map(({ id, label }) => (
                    <button
                      key={id}
                      type="button"
                      className={`${styles.hudButton} ${annotationActions.tool === id ? styles.hudButtonActive : ''}`}
                      aria-pressed={annotationActions.tool === id}
                      onClick={() => annotationActions.chooseTool(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div
                  className={styles.annotationActions}
                  role="group"
                  aria-label="Annotation edits"
                >
                  <button
                    type="button"
                    className={styles.hudButton}
                    data-annotation-undo=""
                    onPointerDown={(event) => {
                      if (annotationActions.hasTextDraft) event.preventDefault();
                    }}
                    onMouseDown={(event) => {
                      if (annotationActions.hasTextDraft) event.preventDefault();
                    }}
                    onClick={annotationActions.undo}
                    disabled={!annotationActions.canUndo}
                  >
                    Undo
                  </button>
                  <button
                    type="button"
                    className={styles.hudButton}
                    onClick={annotationActions.deleteSelection}
                    disabled={!annotationActions.canDelete}
                  >
                    Delete
                  </button>
                </div>
              </>
            ) : (
              <button
                type="button"
                className={styles.hudButton}
                onClick={onOpenDrawer}
                data-testid="setlist-button"
              >
                {setlistButtonLabel}
              </button>
            )}

            <button
              type="button"
              className={styles.hudButton}
              onClick={onGoToNextTune}
              data-testid="next-tune-button"
              aria-label="Next Tune"
              disabled={!canGoNextTune}
            >
              <span className={styles.hudTuneStepLabel}>Next Tune</span>
              <IconChevronRight size={18} />
            </button>
          </div>
        </div>
      )}
    </>
  );
}
