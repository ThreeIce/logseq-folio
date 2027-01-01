import { useState } from 'preact/hooks';
import type { MigrationPrescanResult } from '../migration/legacy-zotero-domain';
import { AlertNotice } from './AlertNotice';
import { CompactModal } from './CompactModal';
import { useI18n } from './i18n';
import { MigrationFailureList } from './MigrationFailureList';
import type { OpenNodeRefHandler } from './node-navigation';

export interface MigrationConfirmModalProps {
  readonly prescan: MigrationPrescanResult;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
  readonly onOpenNodeRef?: OpenNodeRefHandler;
}

export function MigrationConfirmModal(props: MigrationConfirmModalProps) {
  const { prescan, onConfirm, onClose, onOpenNodeRef } = props;
  const { t } = useI18n();
  const copy = t.zoteroMigration.migrationModal;
  const [backupConfirmed, setBackupConfirmed] = useState(false);

  const total = prescan.totalCandidatePages;
  const runnable = prescan.runnableCount;
  const blocked = prescan.preflightFailureCount;

  let summaryText: string;
  if (total === 0) {
    summaryText = copy.emptySummary;
  } else if (runnable === 0 && blocked > 0) {
    summaryText = copy.allBlockedSummary(total);
  } else if (runnable > 0 && blocked > 0) {
    summaryText = copy.mixedSummary(total, runnable, blocked);
  } else {
    summaryText = copy.allRunnableSummary(total);
  }

  const footer =
    runnable > 0 ? (
      <>
        <button type="button" class="folio-btn" onClick={onClose}>
          {copy.cancel}
        </button>
        <button
          type="button"
          class="folio-btn folio-btn--primary"
          disabled={!backupConfirmed}
          onClick={onConfirm}
        >
          {copy.confirm(runnable)}
        </button>
      </>
    ) : (
      <button type="button" class="folio-btn" onClick={onClose}>
        {copy.close}
      </button>
    );

  return (
    <CompactModal
      ariaLabel={copy.ariaLabel}
      title={copy.title}
      onClose={onClose}
      footer={footer}
    >
      <p class="folio-modal-sub">{summaryText}</p>

      {prescan.preflightFailures.length > 0 && (
        <AlertNotice
          tone="warn"
          compact
          collapsible
          defaultOpen
          bodyMaxHeight={185}
          title={copy.blockedCardTitle(prescan.preflightFailureCount)}
        >
          <MigrationFailureList
            failures={prescan.preflightFailures}
            onOpenNodeRef={onOpenNodeRef}
          />
        </AlertNotice>
      )}

      {runnable > 0 && (
        <label class="folio-modal-checkbox">
          <input
            type="checkbox"
            checked={backupConfirmed}
            onChange={(e) => setBackupConfirmed((e.target as HTMLInputElement).checked)}
          />
          <span>{copy.backupCheckboxLabel}</span>
        </label>
      )}
    </CompactModal>
  );
}
