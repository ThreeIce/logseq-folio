import { useCallback, useMemo } from 'preact/hooks';
import type { SourceCollectionOption } from '../sources/types';
import {
  DropdownPopover,
  MAX_RENDERED_POPOVER_OPTIONS,
  type PopoverRow,
  type PopoverRowBuildResult,
} from './DropdownPopover';
import { useI18n } from './i18n';

export interface CollectionPickerProps {
  readonly id?: string;
  readonly ariaLabel: string;
  readonly placeholder: string;
  readonly searchPlaceholder: string;
  readonly emptyText: string;
  readonly options: readonly SourceCollectionOption[];
  readonly selectedKeys: ReadonlySet<string>;
  readonly disabled?: boolean;
  readonly onToggle: (key: string) => void;
}

interface CollectionTreeNode {
  readonly option: SourceCollectionOption;
  readonly depth: number;
}

const MAX_INDENT_DEPTH = 5;

function compareOptionOrder(a: SourceCollectionOption, b: SourceCollectionOption): number {
  return (
    a.name.localeCompare(b.name) ||
    a.displayPath.localeCompare(b.displayPath) ||
    a.key.localeCompare(b.key)
  );
}

function buildOrderedTreeNodes(options: readonly SourceCollectionOption[]): CollectionTreeNode[] {
  const byKey = new Map<string, SourceCollectionOption>();
  for (const option of options) {
    byKey.set(option.key, option);
  }

  const childrenByParent = new Map<string | null, SourceCollectionOption[]>();
  for (const option of options) {
    const parentKey =
      option.parentKey !== null && option.parentKey !== option.key && byKey.has(option.parentKey)
        ? option.parentKey
        : null;
    const list = childrenByParent.get(parentKey);
    if (list) {
      list.push(option);
    } else {
      childrenByParent.set(parentKey, [option]);
    }
  }

  for (const siblings of childrenByParent.values()) {
    siblings.sort(compareOptionOrder);
  }

  const ordered: CollectionTreeNode[] = [];
  const visited = new Set<string>();

  const visit = (parentKey: string | null, depth: number) => {
    const children = childrenByParent.get(parentKey);
    if (!children) {
      return;
    }
    for (const child of children) {
      if (visited.has(child.key)) {
        continue;
      }
      visited.add(child.key);
      ordered.push({ option: child, depth });
      visit(child.key, depth + 1);
    }
  };

  visit(null, 0);

  if (visited.size < options.length) {
    const remaining = options.filter((opt) => !visited.has(opt.key)).sort(compareOptionOrder);
    for (const option of remaining) {
      ordered.push({ option, depth: Math.max(0, option.pathSegments.length - 1) });
    }
  }

  return ordered;
}

function findCoveringAncestorPath(
  option: SourceCollectionOption,
  byKey: ReadonlyMap<string, SourceCollectionOption>,
  selectedKeys: ReadonlySet<string>,
): string | null {
  const visited = new Set<string>([option.key]);
  let parentKey = option.parentKey;
  while (parentKey !== null && !visited.has(parentKey)) {
    visited.add(parentKey);
    const parent = byKey.get(parentKey);
    if (!parent) {
      break;
    }
    if (selectedKeys.has(parent.key)) {
      return parent.displayPath;
    }
    parentKey = parent.parentKey;
  }
  return null;
}

export function CollectionPicker(props: CollectionPickerProps) {
  const {
    id,
    ariaLabel,
    placeholder,
    searchPlaceholder,
    emptyText,
    options,
    selectedKeys,
    disabled = false,
    onToggle,
  } = props;
  const { t } = useI18n();

  const byKey = useMemo(() => {
    const map = new Map<string, SourceCollectionOption>();
    for (const option of options) {
      map.set(option.key, option);
    }
    return map;
  }, [options]);

  const orderedTree = useMemo(() => buildOrderedTreeNodes(options), [options]);

  const buildRows = useCallback(
    (query: string): PopoverRowBuildResult => {
      const trimmed = query.trim().toLowerCase();
      const isSearching = trimmed.length > 0;

      const matchedNodes: readonly CollectionTreeNode[] = isSearching
        ? orderedTree.filter((node) => node.option.displayPath.toLowerCase().includes(trimmed))
        : orderedTree;

      const visibleNodes =
        matchedNodes.length > MAX_RENDERED_POPOVER_OPTIONS
          ? matchedNodes.slice(0, MAX_RENDERED_POPOVER_OPTIONS)
          : matchedNodes;

      const rows: PopoverRow[] = visibleNodes.map(({ option, depth }) => {
        const isDirectlySelected = selectedKeys.has(option.key);
        const coveredByAncestorPath = findCoveringAncestorPath(option, byKey, selectedKeys);
        const isImplicitlyCovered = !isDirectlySelected && coveredByAncestorPath !== null;
        const parentPath =
          isSearching && option.pathSegments.length > 1
            ? `${option.pathSegments.slice(0, -1).join(' / ')} / `
            : null;
        const displayLabel = isSearching
          ? option.pathSegments.length > 1
            ? option.pathSegments[option.pathSegments.length - 1]
            : option.displayPath
          : option.name;
        const indentPx = isSearching ? 0 : Math.min(depth, MAX_INDENT_DEPTH) * 14;
        const rowTitle =
          coveredByAncestorPath !== null
            ? t.zotero.syncSettings.includedByParentTitle(coveredByAncestorPath)
            : option.displayPath;

        return {
          id: option.key,
          selected: isDirectlySelected,
          disabled: isImplicitlyCovered,
          className: isImplicitlyCovered ? 'folio-ss-opt--inherited' : undefined,
          title: rowTitle,
          ariaLabel: option.displayPath,
          dataAttributes: {
            'data-collection-key': option.key,
            ...(isImplicitlyCovered ? { 'data-collection-inherited': 'true' } : {}),
          },
          onSelect: () => onToggle(option.key),
          renderContent: () => (
            <>
              <span class="folio-ss-opt-left">
                <span
                  class={`folio-ss-check ${isImplicitlyCovered ? 'folio-ss-check--inherited' : ''}`}
                  aria-hidden="true"
                >
                  {isDirectlySelected || isImplicitlyCovered ? '✓' : ''}
                </span>
                <span
                  class="folio-ss-opt-title folio-col-label"
                  style={indentPx > 0 ? { paddingLeft: `${indentPx}px` } : undefined}
                >
                  {!isSearching && depth > 0 && (
                    <span class="folio-col-branch" aria-hidden="true">
                      └
                    </span>
                  )}
                  {parentPath !== null && (
                    <span class="folio-col-path-parent">{parentPath}</span>
                  )}
                  <span>{displayLabel}</span>
                </span>
              </span>
              {coveredByAncestorPath !== null && (
                <span class="folio-ss-opt-right">
                  <span class="folio-ss-reason">{t.zotero.syncSettings.includedByParent}</span>
                </span>
              )}
            </>
          ),
        };
      });

      return {
        rows,
        emptyText: options.length === 0 ? emptyText : t.searchSelect.noMatchingItems,
        footerNotice:
          matchedNodes.length > MAX_RENDERED_POPOVER_OPTIONS
            ? t.searchSelect.truncatedNotice(matchedNodes.length, MAX_RENDERED_POPOVER_OPTIONS)
            : undefined,
      };
    },
    [byKey, emptyText, onToggle, options.length, orderedTree, selectedKeys, t],
  );

  const selectedCount = selectedKeys.size;

  return (
    <DropdownPopover
      id={id}
      ariaLabel={ariaLabel}
      wrapClassName="folio-ss-wrap--full"
      triggerClassName="folio-select-trigger"
      triggerOpenClassName="folio-select-trigger--open"
      dropdownClassName="folio-ss-dropdown--full"
      align="match-trigger"
      chromeHeight={56}
      multiSelect
      closeOnSelect={false}
      disabled={disabled}
      searchable
      searchPlaceholder={searchPlaceholder}
      buildRows={buildRows}
      renderTrigger={() => (
        <>
          <span class="folio-select-trigger-text">{placeholder}</span>
          {selectedCount > 0 && (
            <span class="folio-select-count">
              {t.zotero.syncSettings.selectedCollectionsCount(selectedCount)}
            </span>
          )}
          <svg
            class="folio-select-chevron"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M4.25 6.25L8 10L11.75 6.25"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </>
      )}
    />
  );
}
