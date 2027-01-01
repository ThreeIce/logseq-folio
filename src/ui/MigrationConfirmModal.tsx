import { useLayoutEffect } from 'preact/hooks';
import type { MigrationPrescanResult } from '../migration/legacy-zotero-domain';
import { useI18n } from './i18n';

export interface MigrationConfirmModalProps {
  readonly prescan: MigrationPrescanResult;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}

export function MigrationConfirmModal(props: MigrationConfirmModalProps) {
  const { prescan, onConfirm, onClose } = props;
  const { t } = useI18n();
  const copy = t.zoteroMigration.migrationModal;
  const hasCandidates = prescan.totalCandidatePages > 0;

  useLayoutEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, [onClose]);

  return (
    <div
      class="folio-confirm-overlay"
      role="alertdialog"
      aria-modal="true"
      aria-label={copy.ariaLabel}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div class="folio-confirm-dialog folio-modal--compact">
        <div class="folio-confirm-title">{copy.title}</div>

        {hasCandidates ? (
          <div class="folio-modal-summary">
            <div class="folio-modal-text folio-modal-text--strong">
              {copy.candidateCount(prescan.totalCandidatePages)}
            </div>
            <p class="folio-confirm-body">
              {copy.runnableDetail(
                prescan.runnableCount,
                prescan.preflightFailureCount,
                prescan.resumedCount,
              )}
            </p>
          </div>
        ) : (
          <p class="folio-confirm-body">{copy.zeroCandidates}</p>
        )}

        <p class="folio-confirm-body">{copy.preserveNote}</p>

        <div class="folio-modal-warn-line" role="status">
          <span class="folio-alert-dot-wrap" aria-hidden="true">
            <span class="folio-alert-dot folio-alert-dot--warn" />
          </span>
          <span class="folio-modal-warn-text">{copy.backupNotice}</span>
        </div>

        <div class="folio-modal-foot">
          <button type="button" class="folio-btn" onClick={onClose}>
            {hasCandidates ? copy.cancel : copy.close}
          </button>
          <button
            type="button"
            class="folio-btn folio-btn--primary"
            disabled={!hasCandidates}
            onClick={onConfirm}
          >
            {copy.confirm}
          </button>
        </div>
      </div>
    </div>
  );
}
