import { useState } from 'preact/hooks';
import type {
  DuplicateAnchorConflict,
  DuplicateAnchorKind,
  DuplicateCopyRef,
} from '../domain/types';
import { useI18n } from './i18n';
import type { OpenNodeRefHandler } from './node-navigation';

export interface DuplicateConflictCounts {
  readonly page: number;
  readonly block: number;
  readonly container: number;
}

export interface DuplicateConflictListProps {
  readonly conflicts: readonly DuplicateAnchorConflict[];
  readonly onOpenNodeRef?: OpenNodeRefHandler;
}

const KIND_SORT_RANK: Readonly<Record<DuplicateAnchorKind, number>> = {
  page: 0,
  container: 1,
  block: 2,
};

const DEFAULT_VISIBLE_COPIES = 3;

export function mergeDuplicateConflicts(
  reportConflicts: readonly DuplicateAnchorConflict[] | undefined,
  importConflicts: readonly DuplicateAnchorConflict[] | undefined,
): DuplicateAnchorConflict[] {
  const byKey = new Map<string, DuplicateAnchorConflict>();
  for (const conflict of reportConflicts ?? []) {
    byKey.set(conflict.key, conflict);
  }
  for (const conflict of importConflicts ?? []) {
    if (!byKey.has(conflict.key)) {
      byKey.set(conflict.key, conflict);
    }
  }
  return Array.from(byKey.values()).sort((a, b) => {
    const rankDiff = KIND_SORT_RANK[a.kind] - KIND_SORT_RANK[b.kind];
    if (rankDiff !== 0) {
      return rankDiff;
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

export function countDuplicateConflicts(
  conflicts: readonly DuplicateAnchorConflict[],
): DuplicateConflictCounts {
  let page = 0;
  let block = 0;
  let container = 0;
  for (const conflict of conflicts) {
    if (conflict.kind === 'page') {
      page += 1;
    } else if (conflict.kind === 'block') {
      block += 1;
    } else {
      container += 1;
    }
  }
  return { page, block, container };
}

function getCopyBaseLabel(
  copy: DuplicateCopyRef,
  untitledCopy: string,
  inPagePrefix: (pageTitle: string) => string,
): string {
  if (copy.isPage) {
    const trimmed = copy.title.trim();
    return trimmed.length > 0 ? trimmed : untitledCopy;
  }
  const pageTitle = copy.pageTitle?.trim() ?? '';
  if (pageTitle.length > 0) {
    return inPagePrefix(pageTitle);
  }
  const title = copy.title.trim();
  return title.length > 0 ? title : untitledCopy;
}

function formatCopyLabels(
  copies: readonly DuplicateCopyRef[],
  untitledCopy: string,
  inPagePrefix: (pageTitle: string) => string,
): string[] {
  const baseLabels = copies.map((copy) => getCopyBaseLabel(copy, untitledCopy, inPagePrefix));
  const counts = new Map<string, number>();
  for (const label of baseLabels) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  return copies.map((copy, index) => {
    const base = baseLabels[index]!;
    if ((counts.get(base) ?? 0) <= 1) {
      return base;
    }
    const nextIdx = (seen.get(base) ?? 0) + 1;
    seen.set(base, nextIdx);
    if (copy.isPage) {
      return `${base} (${copy.uuid.slice(0, 6)})`;
    }
    return `${base} #${nextIdx}`;
  });
}

export function DuplicateConflictList(props: DuplicateConflictListProps) {
  const { conflicts, onOpenNodeRef } = props;
  const { locale, t } = useI18n();
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const reasonSep = locale === 'zh-CN' ? '：' : ': ';

  const toggleExpanded = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  return (
    <div class="folio-dup-list">
      {conflicts.map((conflict) => {
        const isExpanded = expandedKeys.has(conflict.key);
        const allLabels = formatCopyLabels(
          conflict.copies,
          t.duplicateConflicts.untitledCopy,
          t.duplicateConflicts.inPagePrefix,
        );
        const visibleCopies = isExpanded
          ? conflict.copies
          : conflict.copies.slice(0, DEFAULT_VISIBLE_COPIES);
        const restCount = conflict.copies.length - visibleCopies.length;

        let kindLabel: string;
        let displayTitle: string;
        let reasonText: string;

        if (conflict.kind === 'page') {
          kindLabel = t.duplicateConflicts.kinds.page;
          displayTitle =
            conflict.docTitle || conflict.copies[0]?.title || t.duplicateConflicts.untitledCopy;
          reasonText = t.duplicateConflicts.pageReason(conflict.copies.length);
        } else if (conflict.kind === 'container') {
          const roleLabel =
            conflict.containerRole === 'document-notes'
              ? t.duplicateConflicts.containerRoles.documentNotes
              : t.duplicateConflicts.containerRoles.highlights;
          kindLabel = t.duplicateConflicts.kinds.container;
          displayTitle = `${conflict.docTitle || t.duplicateConflicts.untitledCopy} · ${roleLabel}`;
          reasonText = t.duplicateConflicts.containerReason(conflict.copies.length, roleLabel);
        } else {
          const blockRole = conflict.blockRole ?? 'highlight';
          kindLabel = t.duplicateConflicts.kinds[blockRole];
          displayTitle =
            conflict.snippet || conflict.docTitle || t.duplicateConflicts.untitledCopy;
          reasonText = t.duplicateConflicts.blockReason(conflict.copies.length);
        }

        return (
          <div key={conflict.key} class="folio-dup-item" data-conflict-key={conflict.key}>
            <div class="folio-dup-title-line">
              <span class="folio-kind-pill">{kindLabel}</span>
              <strong>{displayTitle}</strong>
            </div>
            <div class="folio-dup-reason">
              {reasonText}
              {reasonSep}
              {visibleCopies.map((copy, index) => (
                <span key={copy.uuid}>
                  {index > 0 ? ' · ' : ''}
                  <button
                    type="button"
                    class="folio-node-link folio-node-link--sub"
                    title={t.duplicateConflicts.copyLinkTitle}
                    onClick={(e) =>
                      onOpenNodeRef?.(
                        {
                          uuid: copy.uuid,
                          isPage: copy.isPage,
                          title: copy.title,
                          ...(copy.pageTitle !== undefined ? { pageTitle: copy.pageTitle } : {}),
                        },
                        { shiftKey: e.shiftKey },
                      )
                    }
                  >
                    {allLabels[index]}
                  </button>
                </span>
              ))}
              {conflict.copies.length > DEFAULT_VISIBLE_COPIES && (
                <span>
                  {' · '}
                  <button
                    type="button"
                    class="folio-alert-toggle folio-dup-more"
                    aria-expanded={isExpanded}
                    onClick={() => toggleExpanded(conflict.key)}
                  >
                    {isExpanded
                      ? t.duplicateConflicts.collapseCopies
                      : t.duplicateConflicts.moreCopies(restCount)}
                  </button>
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
