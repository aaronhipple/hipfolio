import { IconChevronDown, IconChevronUp } from '../../components/Icons';
import type { AppSettings, Book } from '../../model/types';
import styles from '../SettingsView.module.css';

export interface LibrarySettingsSectionProps {
  settings: AppSettings;
  orderedBooks: Book[];
  bookTranspositionsHintById: Map<string, string>;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onMoveBook: (index: number, delta: -1 | 1) => void;
}

export function LibrarySettingsSection({
  settings,
  orderedBooks,
  bookTranspositionsHintById,
  onUpdateSettings,
  onMoveBook,
}: LibrarySettingsSectionProps) {
  return (
    <section
      className={styles.section}
      aria-labelledby="section-library-editions"
      data-testid="library-editions-section"
    >
      <div className={styles.sectionHeader}>
        <h2 id="section-library-editions" className={styles.sectionTitle}>
          Library &amp; Editions
        </h2>
        <p className={styles.sectionDesc}>
          Choose how multi-edition tunes open and rank your preferred fakebooks.
        </p>
      </div>

      {/* Multi-Edition Song Tap */}
      <div className={styles.settingRow}>
        <div className={styles.settingMeta}>
          <span className={styles.settingLabel}>Multi-Edition Song Tap</span>
          <span className={styles.settingHelp}>
            Expand all editions inline, or open your top-ranked playable edition immediately.
          </span>
        </div>
        <div
          className={styles.segmentedGroup}
          aria-label="Multi-Edition Song Tap"
          data-testid="multi-edition-action-setting"
        >
          <button
            type="button"
            className={`${styles.segmentedBtn} ${
              settings.multiEditionClickAction === 'expand' ? styles.segmentedBtnActive : ''
            }`}
            onClick={() => onUpdateSettings({ multiEditionClickAction: 'expand' })}
            aria-pressed={settings.multiEditionClickAction === 'expand'}
            data-testid="multi-edition-action-expand"
          >
            Expand Editions
          </button>
          <button
            type="button"
            className={`${styles.segmentedBtn} ${
              settings.multiEditionClickAction === 'open-preferred' ? styles.segmentedBtnActive : ''
            }`}
            onClick={() => onUpdateSettings({ multiEditionClickAction: 'open-preferred' })}
            aria-pressed={settings.multiEditionClickAction === 'open-preferred'}
            data-testid="multi-edition-action-open-preferred"
          >
            Open Preferred
          </button>
        </div>
      </div>

      {/* Preferred Book Order */}
      {orderedBooks.length > 0 && (
        <div className={styles.bookOrderBlock}>
          <div className={styles.bookOrderHeader}>
            <div className={styles.settingMeta}>
              <span className={styles.settingLabel}>Preferred Book Order</span>
              <span className={styles.settingHelp}>
                Higher-ranked playable books appear first in Library, Setlists, and Reader.
              </span>
            </div>
            {settings.preferredBookIds.length > 0 && (
              <button
                type="button"
                className={styles.resetOrderBtn}
                onClick={() => onUpdateSettings({ preferredBookIds: [] })}
                data-testid="reset-preferred-books-btn"
              >
                Reset Order
              </button>
            )}
          </div>

          <div className={styles.bookOrderList} role="list" aria-label="Preferred Book Order">
            {orderedBooks.map((book, idx) => {
              const hint = bookTranspositionsHintById.get(book.id) ?? 'Unlinked';
              const isUnlinked = hint === 'Unlinked';
              return (
                <div
                  key={book.id}
                  className={styles.bookOrderRow}
                  role="listitem"
                  data-testid="preferred-book-row"
                  data-book-id={book.id}
                >
                  <span className={styles.bookRank}>{idx + 1}</span>
                  <div className={styles.bookOrderInfo}>
                    <span className={styles.bookOrderTitle}>{book.title}</span>
                    <span
                      className={`${styles.bookOrderHint} ${
                        isUnlinked ? styles.bookOrderHintUnlinked : ''
                      }`}
                    >
                      {hint}
                    </span>
                  </div>
                  <div className={styles.bookOrderActions}>
                    <button
                      type="button"
                      className={styles.bookMoveBtn}
                      onClick={() => onMoveBook(idx, -1)}
                      disabled={idx === 0}
                      aria-label={`Move ${book.title} up`}
                      title="Move Up"
                      data-testid={`book-move-up-${book.id}`}
                    >
                      <IconChevronUp size={16} />
                    </button>
                    <button
                      type="button"
                      className={styles.bookMoveBtn}
                      onClick={() => onMoveBook(idx, 1)}
                      disabled={idx === orderedBooks.length - 1}
                      aria-label={`Move ${book.title} down`}
                      title="Move Down"
                      data-testid={`book-move-down-${book.id}`}
                    >
                      <IconChevronDown size={16} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
