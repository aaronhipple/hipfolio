import type { Book, CuratedIndexManifest } from '../../model/types';
import styles from '../BookManagerModal.module.css';
import { IconCheck } from '../Icons';

export interface SharedIndexesProps {
  manifest: CuratedIndexManifest | null;
  manifestLoading: boolean;
  manifestError: string | null;
  installingId: string | null;
  installErrors: Record<string, string>;
  books: Book[];
  onRetry: () => void;
  onInstallIndex: (item: CuratedIndexManifest['indexes'][number]) => void;
}

export function SharedIndexes({
  manifest,
  manifestLoading,
  manifestError,
  installingId,
  installErrors,
  books,
  onRetry,
  onInstallIndex,
}: SharedIndexesProps) {
  return (
    <>
      {manifestLoading && (
        <div className={styles.emptyState}>
          <div className={styles.spinner} style={{ width: '28px', height: '28px' }} />
          <p className={styles.emptyHint}>Loading curated fakebook indexes...</p>
        </div>
      )}

      {manifestError && (
        <div className={styles.feedbackError}>
          {manifestError}
          <button
            type="button"
            className={styles.secondaryButton}
            style={{ minHeight: '44px', marginTop: 'var(--space-2)' }}
            onClick={onRetry}
          >
            Retry
          </button>
        </div>
      )}

      {!manifestLoading && !manifestError && manifest && (
        <div className={styles.manifestList}>
          {manifest.indexes.map((item) => {
            const existingBook = books.find(
              (b) =>
                b.id === item.bookId ||
                (item.igbBookCode &&
                  b.igbBookCode?.toLowerCase() === item.igbBookCode.toLowerCase()),
            );
            const isInstalled = Boolean(existingBook);
            const isInstalling = installingId === item.bookId;

            const hasUpgrade =
              isInstalled && existingBook && item.indexVersion > (existingBook.indexVersion ?? 1);
            const buttonLabel = !isInstalled
              ? 'Install'
              : hasUpgrade
                ? `Update v${item.indexVersion}`
                : 'Installed';

            return (
              <div key={item.bookId} className={styles.manifestRow}>
                <div className={styles.manifestInfo}>
                  <div className={styles.bookTitleGroup}>
                    <h3 className={styles.bookTitle}>{item.title}</h3>
                    <span className={styles.bookMeta}>
                      {[
                        item.igbBookCode,
                        `v${item.indexVersion}`,
                        item.entryCount !== undefined ? `${item.entryCount} songs` : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </div>
                  {item.description && (
                    <p className={styles.manifestDescription}>{item.description}</p>
                  )}
                  {installErrors[item.bookId] && (
                    <div className={styles.inlineErrorText}>{installErrors[item.bookId]}</div>
                  )}
                </div>

                <button
                  type="button"
                  className={
                    isInstalled && !hasUpgrade ? styles.installedBtn : styles.primaryButton
                  }
                  onClick={() => onInstallIndex(item)}
                  disabled={isInstalling}
                  title={isInstalled && !hasUpgrade ? 'Click to re-sync index' : undefined}
                >
                  {isInstalling ? (
                    <span className={styles.spinnerSmall} />
                  ) : isInstalled && !hasUpgrade ? (
                    <IconCheck size={14} />
                  ) : null}
                  {buttonLabel}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
