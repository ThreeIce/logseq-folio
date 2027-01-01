import { useState } from 'preact/hooks';
import type { I18nDictionary } from '../i18n/dictionary';
import type {
  MigrationFailureReason,
  MigrationPageFailure,
  MigrationRelatedNodeRef,
} from '../migration/legacy-zotero-domain';
import { DuplicateConflictList } from './DuplicateConflictList';
import { useI18n } from './i18n';
import type { OpenNodeRefHandler } from './node-navigation';

const DEFAULT_VISIBLE_RELATED = 3;

export interface MigrationFailureListProps {
  readonly failures: readonly MigrationPageFailure[];
  readonly onOpenNodeRef?: OpenNodeRefHandler;
}

export function groupMigrationFailuresForDisplay(
  failures: readonly MigrationPageFailure[],
): readonly MigrationPageFailure[] {
  const legacyGroups = new Map<string, MigrationPageFailure[]>();
  for (const failure of failures) {
    const key = failure.zoteroKey?.trim() ?? '';
    if (failure.reason === 'duplicate_legacy_pages' && key.length > 0) {
      const group = legacyGroups.get(key);
      if (group) {
        group.push(failure);
      } else {
        legacyGroups.set(key, [failure]);
      }
    }
  }

  const emittedKeys = new Set<string>();
  const result: MigrationPageFailure[] = [];

  for (const failure of failures) {
    const key = failure.zoteroKey?.trim() ?? '';
    if (failure.reason !== 'duplicate_legacy_pages' || key.length === 0) {
      result.push(failure);
      continue;
    }
    if (emittedKeys.has(key)) {
      continue;
    }
    emittedKeys.add(key);

    const group = legacyGroups.get(key)!;
    const primary = group[0]!;
    const seenEntityIds = new Set<number>([primary.pageEntityId]);
    const mergedRelated: MigrationRelatedNodeRef[] = [];

    const pushIfNew = (node: MigrationRelatedNodeRef) => {
      if (!seenEntityIds.has(node.entityId)) {
        seenEntityIds.add(node.entityId);
        mergedRelated.push(node);
      }
    };

    for (let i = 1; i < group.length; i += 1) {
      const other = group[i]!;
      pushIfNew({
        entityId: other.pageEntityId,
        uuid: other.pageUuid,
        title: other.pageTitle,
        isPage: true,
      });
    }
    for (const item of group) {
      for (const node of item.relatedNodes) {
        pushIfNew(node);
      }
    }

    result.push({
      ...primary,
      relatedNodes: mergedRelated,
    });
  }

  return result;
}

function resolveRelatedCopy(
  reason: MigrationFailureReason,
  reportCopy: I18nDictionary['zoteroMigration']['migrationReport'],
): { readonly prefix: string; readonly advice: string } | null {
  if (reason === 'duplicate_folio_page') {
    return {
      prefix: reportCopy.relatedFormat.duplicateFolioPrefix,
      advice: reportCopy.relatedFormat.duplicateFolioAdvice,
    };
  }
  if (reason === 'duplicate_legacy_pages') {
    return {
      prefix: reportCopy.relatedFormat.duplicateLegacyPrefix,
      advice: reportCopy.relatedFormat.duplicateLegacyAdvice,
    };
  }
  return null;
}

function MigrationFailureItem(props: {
  readonly failure: MigrationPageFailure;
  readonly onOpenNodeRef?: OpenNodeRefHandler;
}) {
  const { failure, onOpenNodeRef } = props;
  const { locale, t } = useI18n();
  const reportCopy = t.zoteroMigration.migrationReport;
  const [expandedRelated, setExpandedRelated] = useState(false);

  const pageTitle = failure.pageTitle.trim().length > 0 ? failure.pageTitle : reportCopy.untitledPage;
  const baseReason = reportCopy.reasonText(failure.reason, failure.subReason);
  const detailText =
    failure.reason === 'fetch_or_write_error' &&
    failure.detail !== undefined &&
    failure.detail.trim().length > 0 &&
    (failure.zoteroKey === null || !failure.detail.includes(failure.zoteroKey))
      ? `${baseReason} (${failure.detail.trim()})`
      : baseReason;

  const reasonSep = locale === 'zh-CN' ? '：' : ': ';
  const relatedCopy = resolveRelatedCopy(failure.reason, reportCopy);
  const visibleRelated = expandedRelated
    ? failure.relatedNodes
    : failure.relatedNodes.slice(0, DEFAULT_VISIBLE_RELATED);
  const hiddenRelatedCount = failure.relatedNodes.length - visibleRelated.length;

  return (
    <div
      class="folio-dup-item"
      data-failure-reason={failure.reason}
      data-page-uuid={failure.pageUuid}
    >
      <div class="folio-dup-title-line">
        <button
          type="button"
          class="folio-node-link"
          title={reportCopy.linkTitle}
          onClick={(e) =>
            onOpenNodeRef?.(
              { uuid: failure.pageUuid, isPage: true, title: pageTitle },
              { shiftKey: e.shiftKey },
            )
          }
        >
          {pageTitle}
        </button>
        {failure.zoteroKey && (
          <span class="folio-mono folio-migration-key">{failure.zoteroKey}</span>
        )}
      </div>

      <div class="folio-dup-reason">
        {failure.relatedNodes.length > 0 ? (
          <>
            {relatedCopy ? relatedCopy.prefix : detailText}
            {reasonSep}
            {visibleRelated.map((node, index) => {
              const label = node.title.trim().length > 0 ? node.title : reportCopy.untitledPage;
              return (
                <span key={`${node.uuid}-${index}`}>
                  {index > 0 ? ' · ' : ''}
                  <button
                    type="button"
                    class="folio-node-link folio-node-link--sub"
                    title={reportCopy.linkTitle}
                    onClick={(e) =>
                      onOpenNodeRef?.(
                        { uuid: node.uuid, isPage: node.isPage, title: label },
                        { shiftKey: e.shiftKey },
                      )
                    }
                  >
                    {label}
                  </button>
                </span>
              );
            })}
            {failure.relatedNodes.length > DEFAULT_VISIBLE_RELATED && (
              <span>
                {' · '}
                <button
                  type="button"
                  class="folio-alert-toggle folio-dup-more"
                  aria-expanded={expandedRelated}
                  onClick={() => setExpandedRelated((prev) => !prev)}
                >
                  {expandedRelated
                    ? reportCopy.collapseRelated
                    : reportCopy.moreRelated(hiddenRelatedCount)}
                </button>
              </span>
            )}
            {relatedCopy &&
              (locale === 'zh-CN' ? `（${relatedCopy.advice}）` : ` (${relatedCopy.advice})`)}
          </>
        ) : (
          detailText
        )}
      </div>

      {failure.reason === 'resumed_duplicate_conflict' &&
        failure.duplicateConflicts !== undefined &&
        failure.duplicateConflicts.length > 0 && (
          <div class="folio-migration-dup-wrap">
            <DuplicateConflictList
              conflicts={failure.duplicateConflicts}
              onOpenNodeRef={onOpenNodeRef}
            />
          </div>
        )}
    </div>
  );
}

export function MigrationFailureList(props: MigrationFailureListProps) {
  const { failures, onOpenNodeRef } = props;
  const displayFailures = groupMigrationFailuresForDisplay(failures);

  return (
    <div class="folio-dup-list">
      {displayFailures.map((failure, index) => (
        <MigrationFailureItem
          key={`${failure.pageUuid}-${failure.reason}-${index}`}
          failure={failure}
          onOpenNodeRef={onOpenNodeRef}
        />
      ))}
    </div>
  );
}
