import { useLayoutEffect } from 'preact/hooks';
import type { MigrationPrescanResult } from '../migration/legacy-zotero-domain';
import { AlertNotice } from './AlertNotice';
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

        <AlertNotice tone="warn" compact role="status" title={copy.backupNotice} />

        <div class="folio-modal-section">
          <div class="folio-modal-label">{copy.summaryHeading}</div>
          {hasCandidates ? (
            <>
              <div class="folio-modal-text folio-modal-text--strong">
                {copy.candidateCount(prescan.totalCandidatePages)}
              </div>
              <div class="folio-modal-sub">
                {copy.runnableDetail(
                  prescan.runnableCount,
                  prescan.preflightFailureCount,
                  prescan.resumedCount,
                )}
              </div>
            </>
          ) : (
            <div class="folio-modal-text">{copy.zeroCandidates}</div>
          )}
        </div>

        <div class="folio-modal-sub">{copy.preserveNote}</div>

        <div class="folio-confirm-actions">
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
