import { useState } from 'preact/hooks';
import { PUBLIC_TAG_SLOTS } from '../domain/schema-specs';
import type { PublicPropSlot, PublicTagSlot } from '../domain/types';
import type { I18nDictionary } from '../i18n/dictionary';
import type {
  LegacySchemaAuditResult,
  LegacySchemaCleanupMode,
  LegacySchemaEntityInfo,
} from '../migration/legacy-schema-audit';
import { AlertNotice } from './AlertNotice';
import { CompactModal } from './CompactModal';
import { useI18n } from './i18n';
import type { OpenNodeRefHandler } from './node-navigation';

export interface LegacySchemaCleanupModalProps {
  readonly audit: LegacySchemaAuditResult;
  readonly onConfirm: (mode: LegacySchemaCleanupMode) => void;
  readonly onClose: () => void;
  readonly onOpenNodeRef?: OpenNodeRefHandler;
}

function isPublicTagSlot(slot: PublicPropSlot | PublicTagSlot): slot is PublicTagSlot {
  return PUBLIC_TAG_SLOTS.some((tagSlot) => tagSlot === slot);
}

function getSlotLabel(slot: PublicPropSlot | PublicTagSlot, t: I18nDictionary): string {
  return isPublicTagSlot(slot) ? t.schema.tags[slot] : t.schema.props[slot];
}

function LegacySchemaRow(props: {
  readonly item: LegacySchemaEntityInfo;
  readonly kindLabel: string;
  readonly linkTitle: string;
  readonly rightText: string;
  readonly rightClassName: string;
  readonly onOpenNodeRef?: OpenNodeRefHandler;
}) {
  const { item, kindLabel, linkTitle, rightText, rightClassName, onOpenNodeRef } = props;
  return (
    <div class="folio-legacy-item">
      <div class="folio-legacy-item-left">
        <span class="folio-kind-pill">{kindLabel}</span>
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
      <span class={rightClassName}>{rightText}</span>
    </div>
  );
}

export function LegacySchemaCleanupModal(props: LegacySchemaCleanupModalProps) {
  const { audit, onConfirm, onClose, onOpenNodeRef } = props;
  const { t } = useI18n();
  const copy = t.zoteroMigration.cleanupModal;
  const kindLabels = t.zoteroMigration.cleanupReport.kindLabels;
  const [confirmed, setConfirmed] = useState(false);

  const safeCount = audit.safeToDelete.length;
  const inUseCount = audit.inUse.length;
  const protectedCount = audit.protectedItems.length;
  const totalCleanable = safeCount + inUseCount;
  const isEmpty = totalCleanable === 0;
  const hasInUse = inUseCount > 0;
  const hasProtected = protectedCount > 0;

  let summaryText = copy.allSafeSummary(totalCleanable);
  if (isEmpty) {
    summaryText = copy.emptySummary;
  } else if (hasInUse) {
    summaryText = copy.hasInUseSummary(totalCleanable);
  }

  const footer = isEmpty ? (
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
        class="folio-btn folio-btn--danger"
        disabled={!confirmed}
        onClick={() => onConfirm('force_all_unprotected')}
      >
        {copy.forceDeleteAll(totalCleanable)}
      </button>
      <button
        type="button"
        class="folio-btn folio-btn--primary"
        disabled={!confirmed || safeCount === 0}
        onClick={() => onConfirm('unused_only')}
      >
        {copy.cleanUnusedOnly(safeCount)}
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
        {copy.confirmCleanup(totalCleanable)}
      </button>
    </>
  );

  return (
    <CompactModal
      ariaLabel={copy.ariaLabel}
      title={copy.title}
      onClose={onClose}
      footer={footer}
    >
      <p class="folio-modal-sub">{summaryText}</p>

      {(hasInUse || hasProtected) && (
        <div class="folio-modal-cards">
          {hasInUse && (
            <AlertNotice
              tone="warn"
              compact
              collapsible
              defaultOpen
              bodyMaxHeight={165}
              title={copy.inUseCardTitle(inUseCount)}
            >
              <div class="folio-legacy-list">
                {audit.inUse.map((item) => (
                  <LegacySchemaRow
                    key={`${item.kind}-${item.ident}`}
                    item={item}
                    kindLabel={kindLabels[item.kind]}
                    linkTitle={copy.itemLinkTitle(item.ident)}
                    rightText={copy.refCount(item.refCount)}
                    rightClassName="folio-legacy-count--warn"
                    onOpenNodeRef={onOpenNodeRef}
                  />
                ))}
              </div>
            </AlertNotice>
          )}

          {hasProtected && (
            <AlertNotice
              tone="muted"
              compact
              collapsible
              defaultOpen={false}
              bodyMaxHeight={150}
              title={copy.protectedCardTitle(protectedCount)}
            >
              <div class="folio-legacy-list">
                {audit.protectedItems.map((item) => (
                  <LegacySchemaRow
                    key={`${item.kind}-${item.ident}`}
                    item={item}
                    kindLabel={kindLabels[item.kind]}
                    linkTitle={copy.itemLinkTitle(item.ident)}
                    rightText={copy.protectedSlotMeta(
                      item.boundSlots.map((slot) => getSlotLabel(slot, t)).join(', '),
                    )}
                    rightClassName="folio-legacy-meta"
                    onOpenNodeRef={onOpenNodeRef}
                  />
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
    </CompactModal>
  );
}
