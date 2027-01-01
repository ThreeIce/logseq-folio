import { useLayoutEffect, useState } from 'preact/hooks';
import type { PublicPropSlot, PublicTagSlot } from '../domain/types';
import type { I18nDictionary } from '../i18n/dictionary';
import type {
  LegacySchemaAuditResult,
  LegacySchemaCleanupMode,
} from '../migration/legacy-schema-audit';
import { AlertNotice } from './AlertNotice';
import { useI18n } from './i18n';
import type { OpenNodeRefHandler } from './node-navigation';

export interface LegacySchemaCleanupModalProps {
  readonly audit: LegacySchemaAuditResult;
  readonly onConfirm: (mode: LegacySchemaCleanupMode) => void;
  readonly onClose: () => void;
  readonly onOpenNodeRef?: OpenNodeRefHandler;
}

function getSlotLabel(slot: PublicPropSlot | PublicTagSlot, t: I18nDictionary): string {
  if (slot in t.schema.tags) {
    return t.schema.tags[slot as PublicTagSlot];
  }
  return t.schema.props[slot as PublicPropSlot];
}

export function LegacySchemaCleanupModal(props: LegacySchemaCleanupModalProps) {
  const { audit, onConfirm, onClose, onOpenNodeRef } = props;
  const { t } = useI18n();
  const copy = t.zoteroMigration.cleanupModal;
  const kindLabels = t.zoteroMigration.cleanupReport.kindLabels;
  const linkTitle = t.zoteroMigration.migrationReport.linkTitle;
  const [confirmed, setConfirmed] = useState(false);

  const safeCount = audit.safeToDelete.length;
  const inUseCount = audit.inUse.length;
  const protectedCount = audit.protectedItems.length;
  const isEmpty = safeCount === 0 && inUseCount === 0;
  const hasInUse = inUseCount > 0;
  const hasProtected = protectedCount > 0;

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

  const summaryText = isEmpty
    ? copy.emptySummary
    : hasInUse
      ? copy.hasInUseSummary(safeCount, inUseCount)
      : copy.allSafeSummary(safeCount);

  return (
    <div
      class="folio-confirm-overlay"
      role="dialog"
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

        <div class="folio-modal-text">{summaryText}</div>

        {(hasInUse || hasProtected) && (
          <div class="folio-modal-cards">
            {hasInUse && (
              <AlertNotice
                tone="warn"
                collapsible
                defaultOpen
                bodyMaxHeight={160}
                title={copy.inUseCardTitle(inUseCount)}
                subtitle={copy.inUseCardSubtitle}
              >
                <div class="folio-legacy-list">
                  {audit.inUse.map((item) => (
                    <div key={`${item.kind}-${item.ident}`} class="folio-legacy-item">
                      <div class="folio-legacy-item-left">
                        <span class="folio-kind-pill">{kindLabels[item.kind]}</span>
                        <button
                          type="button"
                          class="folio-node-link folio-legacy-link"
                          title={linkTitle}
                          onClick={(e) =>
                            onOpenNodeRef?.(
                              { uuid: item.uuid, isPage: true, title: item.title },
                              { shiftKey: e.shiftKey },
                            )
                          }
                        >
                          {item.title}
                        </button>
                        <span class="folio-mono folio-legacy-suffix" title={item.ident}>
                          {item.shortSuffix}
                        </span>
                      </div>
                      <span class="folio-legacy-meta">{copy.refCount(item.refCount)}</span>
                    </div>
                  ))}
                </div>
              </AlertNotice>
            )}

            {hasProtected && (
              <AlertNotice
                tone="muted"
                collapsible
                defaultOpen={false}
                bodyMaxHeight={160}
                title={copy.protectedCardTitle(protectedCount)}
                subtitle={copy.protectedCardSubtitle}
              >
                <div class="folio-legacy-list">
                  {audit.protectedItems.map((item) => (
                    <div key={`${item.kind}-${item.ident}`} class="folio-legacy-item">
                      <div class="folio-legacy-item-left">
                        <span class="folio-kind-pill">{kindLabels[item.kind]}</span>
                        <button
                          type="button"
                          class="folio-node-link folio-legacy-link"
                          title={linkTitle}
                          onClick={(e) =>
                            onOpenNodeRef?.(
                              { uuid: item.uuid, isPage: true, title: item.title },
                              { shiftKey: e.shiftKey },
                            )
                          }
                        >
                          {item.title}
                        </button>
                        <span class="folio-mono folio-legacy-suffix" title={item.ident}>
                          {item.shortSuffix}
                        </span>
                      </div>
                      <span class="folio-legacy-meta">
                        {item.boundSlots.map((slot) => getSlotLabel(slot, t)).join(', ')}
                      </span>
                    </div>
                  ))}
                </div>
              </AlertNotice>
            )}
          </div>
        )}

        {!isEmpty && (
          <label class="folio-modal-checkbox">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed((e.target as HTMLInputElement).checked)}
            />
            <span>{copy.confirmCheckboxLabel(hasInUse)}</span>
          </label>
        )}

        <div class="folio-confirm-actions">
          {isEmpty ? (
            <button type="button" class="folio-btn" onClick={onClose}>
              {copy.close}
            </button>
          ) : hasInUse ? (
            <>
              <button type="button" class="folio-btn" onClick={onClose}>
                {copy.cancel}
              </button>
              <button
                type="button"
                class="folio-btn"
                disabled={!confirmed || safeCount === 0}
                onClick={() => onConfirm('unused_only')}
              >
                {copy.cleanUnusedOnly}
              </button>
              <button
                type="button"
                class="folio-btn folio-btn--danger"
                disabled={!confirmed}
                onClick={() => onConfirm('force_all_unprotected')}
              >
                {copy.forceDeleteAll}
              </button>
            </>
          ) : (
            <>
              <button type="button" class="folio-btn" onClick={onClose}>
                {copy.cancel}
              </button>
              <button
                type="button"
                class="folio-btn folio-btn--primary"
                disabled={!confirmed}
                onClick={() => onConfirm('unused_only')}
              >
                {copy.confirmCleanup}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
