import type { MigrationPrescanResult } from '../migration/legacy-zotero-domain';
import { CompactModal } from './CompactModal';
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
  const summaryText = hasCandidates
    ? copy.candidateSummary(
        prescan.totalCandidatePages,
        prescan.runnableCount,
        prescan.resumedCount,
        prescan.preflightFailureCount,
      )
    : copy.zeroCandidatesSummary;

  return (
    <CompactModal
      ariaLabel={copy.ariaLabel}
      title={copy.title}
      onClose={onClose}
      footer={
        <>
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
        </>
      }
    >
      <p class="folio-modal-sub">{summaryText}</p>
      <div class="folio-modal-warn-line" role="status">
        <span class="folio-alert-dot-wrap" aria-hidden="true">
          <span class="folio-alert-dot folio-alert-dot--warn" />
        </span>
        <span class="folio-modal-warn-text">{copy.backupNotice}</span>
      </div>
    </CompactModal>
  );
}
