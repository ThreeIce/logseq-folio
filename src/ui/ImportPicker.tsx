import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  computeHighlightSpans,
  extractSourceDomain,
  filterAndRankCatalog,
  formatRelativeTimeZh,
  type CatalogSearchResultItem,
} from '../catalog/search';
import type { CatalogFreshnessState } from '../catalog/types';
import { DEFAULT_TITLE_SANITIZATION } from '../config/graph-config';
import type { ImportRunPhase, ReferencePageIdentity } from '../domain/types';
import { escapePageTitle } from '../reconcile/title-resolver';
import type {
  ControllerSnapshot,
  PluginController,
  SettingsTabId,
} from '../runtime/controller';
import './styles.css';

export type PickerSessionState =
  | { readonly kind: 'browsing' }
  | {
      readonly kind: 'importing';
      readonly remoteDocId: string;
      readonly title: string;
      readonly phase: ImportRunPhase;
    }
  | {
      readonly kind: 'import_error';
      readonly remoteDocId: string;
      readonly title: string;
      readonly kindCode: string;
      readonly message: string;
    };

export interface ImportPickerProps {
  readonly controller: PluginController;
  readonly onOpenSettings: (tab: SettingsTabId) => void;
  readonly focusToken?: number;
  readonly now?: () => number;
}

const MAX_PICKER_RESULTS = 100;

const IMPORT_PHASE_LABELS: Readonly<Record<ImportRunPhase, string>> = {
  preempting_sync: '正在安全暂停后台同步...',
  fetching_doc: '正在拉取最新元数据与高亮...',
  writing_graph: '正在写入图谱...',
  inserting_ref: '正在插入页面引用...',
};

function HighlightedText(props: { readonly text: string; readonly query: string }) {
  const spans = computeHighlightSpans(props.text, props.query);
  return (
    <>
      {spans.map((span, idx) =>
        span.matched ? (
          <mark key={idx} class="folio-picker-mark">
            {span.text}
          </mark>
        ) : (
          <span key={idx}>{span.text}</span>
        ),
      )}
    </>
  );
}

function CategoryIcon(props: { readonly category: string | null }) {
  const normalized = (props.category ?? '').trim().toLowerCase();
  switch (normalized) {
    case 'rss':
      return (
        <svg
          class="folio-picker-icon"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M4 11a9 9 0 0 1 9 9" />
          <path d="M4 4a16 16 0 0 1 16 16" />
          <circle cx="5" cy="19" r="1.5" fill="currentColor" />
        </svg>
      );
    case 'pdf':
      return (
        <svg
          class="folio-picker-icon"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
          <path d="M8 15h8" />
        </svg>
      );
    case 'epub':
      return (
        <svg
          class="folio-picker-icon"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
          <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
        </svg>
      );
    case 'tweet':
      return (
        <svg
          class="folio-picker-icon"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      );
    case 'video':
      return (
        <svg
          class="folio-picker-icon"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <polygon points="5 3 19 12 5 21 5 3" />
        </svg>
      );
    case 'email':
      return (
        <svg
          class="folio-picker-icon"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <rect x="2" y="4" width="20" height="16" rx="2" />
          <polyline points="22 6 12 13 2 6" />
        </svg>
      );
    default:
      return (
        <svg
          class="folio-picker-icon"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
          <line x1="8" y1="13" x2="16" y2="13" />
          <line x1="8" y1="17" x2="13" y2="17" />
        </svg>
      );
  }
}

function getFreshnessStatusText(freshness: CatalogFreshnessState): string | null {
  switch (freshness.kind) {
    case 'cold_phase1_library':
      return `${freshness.detail || '正在拉取 Readwise 目录'}（已加载 ${freshness.loadedCount} 篇）`;
    case 'cold_full_all':
      return `${freshness.detail || '正在拉取 Readwise 全部目录'}（已加载 ${freshness.loadedCount} 篇）`;
    case 'cold_phase2_annotations':
      return '正在后台补全带批注的 Feed 文档…';
    case 'expanding_feed':
      return '正在后台补全纯 Feed 文档…';
    case 'rebuilding':
      return `正在后台重建目录缓存（已加载 ${freshness.loadedCount} 篇）…`;
    case 'refreshing_incremental':
      return '正在后台增量更新目录…';
    case 'empty':
    case 'ready':
      return null;
  }
}

function getEmptyMessage(freshness: CatalogFreshnessState, query: string): string {
  if (query.trim().length > 0) {
    return '未找到匹配的 Readwise 文档';
  }
  if (freshness.kind === 'cold_phase1_library' || freshness.kind === 'cold_full_all') {
    return `正在拉取 Readwise 目录（已加载 ${freshness.loadedCount} 篇）…`;
  }
  if (freshness.kind === 'empty') {
    return '正在准备 Readwise 目录…';
  }
  return '暂无可导入的 Readwise 文档';
}

export function ImportPicker(props: ImportPickerProps) {
  const { controller, onOpenSettings, focusToken = 0, now = () => Date.now() } = props;
  const [snapshot, setSnapshot] = useState<ControllerSnapshot>(() => controller.getSnapshot());
  const [localPagesByDocId, setLocalPagesByDocId] = useState<
    ReadonlyMap<string, ReferencePageIdentity>
  >(() => new Map());
  const [query, setQuery] = useState('');
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const [session, setSession] = useState<PickerSessionState>({ kind: 'browsing' });

  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeRowRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const sessionKindRef = useRef<PickerSessionState['kind']>(session.kind);
  sessionKindRef.current = session.kind;
  const keyHandlerRef = useRef<(event: KeyboardEvent) => void>(() => undefined);

  const focusSearchInput = () => {
    if (sessionKindRef.current === 'importing') {
      return;
    }
    const input = inputRef.current;
    if (input && !input.disabled) {
      input.focus();
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    setSnapshot(controller.getSnapshot());
    const unsubscribe = controller.subscribe(setSnapshot);
    return () => {
      mountedRef.current = false;
      unsubscribe();
    };
  }, [controller]);

  useLayoutEffect(() => {
    let cancelled = false;
    void controller
      .loadLocalAnchoredReferences()
      .then((index) => {
        if (!cancelled) {
          setLocalPagesByDocId(index);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [controller]);

  const titleSanitization =
    snapshot.graphConfig?.titleSanitization ?? DEFAULT_TITLE_SANITIZATION;

  const allMatchedItems = useMemo(
    () =>
      filterAndRankCatalog(
        snapshot.catalog.entries,
        localPagesByDocId,
        query,
      ),
    [snapshot.catalog.entries, localPagesByDocId, query],
  );

  const items = useMemo(
    () => allMatchedItems.slice(0, MAX_PICKER_RESULTS),
    [allMatchedItems],
  );

  const activeIndex = useMemo(() => {
    if (items.length === 0) {
      return -1;
    }
    if (selectedDocId !== null) {
      const idx = items.findIndex((item) => item.entry.remoteDocId === selectedDocId);
      if (idx !== -1) {
        return idx;
      }
    }
    return 0;
  }, [items, selectedDocId]);

  const activeItem = activeIndex >= 0 ? (items[activeIndex] ?? null) : null;

  useEffect(() => {
    const el = activeRowRef.current;
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, activeItem?.entry.remoteDocId]);

  const handleConfirm = async (item: CatalogSearchResultItem) => {
    if (session.kind === 'importing') {
      return;
    }
    const { remoteDocId, title } = item.entry;
    setSession({
      kind: 'importing',
      remoteDocId,
      title,
      phase: 'fetching_doc',
    });

    const result = await controller.confirmImport(remoteDocId, title);
    if (!mountedRef.current) {
      return;
    }

    if (result.ok) {
      return;
    }

    if (result.kind === 'cancelled') {
      setSession({ kind: 'browsing' });
      return;
    }

    setSession({
      kind: 'import_error',
      remoteDocId,
      title,
      kindCode: result.kind,
      message: result.message,
    });
  };

  keyHandlerRef.current = (event: KeyboardEvent) => {
    if (session.kind === 'importing') {
      if (event.key === 'Escape') {
        event.preventDefault();
      }
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      controller.closeUiSurface();
      return;
    }

    if (event.key === 'ArrowDown') {
      if (items.length === 0) {
        return;
      }
      event.preventDefault();
      const nextIndex = activeIndex < items.length - 1 ? activeIndex + 1 : items.length - 1;
      const nextItem = items[nextIndex];
      if (nextItem) {
        setSelectedDocId(nextItem.entry.remoteDocId);
      }
      return;
    }

    if (event.key === 'ArrowUp') {
      if (items.length === 0) {
        return;
      }
      event.preventDefault();
      const nextIndex = activeIndex > 0 ? activeIndex - 1 : 0;
      const nextItem = items[nextIndex];
      if (nextItem) {
        setSelectedDocId(nextItem.entry.remoteDocId);
      }
      return;
    }

    if (event.key === 'Enter' && !event.isComposing && activeItem !== null) {
      event.preventDefault();
      void handleConfirm(activeItem);
    }
  };

  useLayoutEffect(() => {
    focusSearchInput();
    let rafId: number | null = null;
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => {
        focusSearchInput();
      });
    }
    const timerId = setTimeout(() => {
      focusSearchInput();
    }, 40);
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      clearTimeout(timerId);
    };
  }, [focusToken]);

  useLayoutEffect(() => {
    const onDocumentKeyDown = (event: KeyboardEvent) => {
      keyHandlerRef.current(event);
    };
    const onWindowFocus = () => {
      if (sessionKindRef.current === 'importing') {
        return;
      }
      const activeEl = document.activeElement;
      if (
        activeEl instanceof HTMLButtonElement &&
        activeEl.closest('.folio-picker-error') !== null
      ) {
        return;
      }
      focusSearchInput();
    };
    document.addEventListener('keydown', onDocumentKeyDown);
    window.addEventListener('focus', onWindowFocus);
    return () => {
      document.removeEventListener('keydown', onDocumentKeyDown);
      window.removeEventListener('focus', onWindowFocus);
    };
  }, []);

  const isImporting = session.kind === 'importing';
  const liveImportPhase: ImportRunPhase | null =
    session.kind === 'importing'
      ? snapshot.lifecycle.status === 'importing'
        ? snapshot.lifecycle.activeImport.phase
        : snapshot.lifecycle.status === 'syncing'
          ? 'preempting_sync'
          : session.phase
      : null;
  const liveImportDetail: string | null =
    session.kind === 'importing' &&
    snapshot.lifecycle.status === 'importing' &&
    snapshot.lifecycle.activeImport.detail &&
    snapshot.lifecycle.activeImport.detail.trim().length > 0
      ? snapshot.lifecycle.activeImport.detail
      : null;

  const statusText = getFreshnessStatusText(snapshot.catalog.freshness);
  const nowMs = now();
  const hasQuery = query.trim().length > 0;
  const totalCount = hasQuery ? allMatchedItems.length : snapshot.catalog.entries.length;
  const countText =
    totalCount > MAX_PICKER_RESULTS
      ? `显示前 ${MAX_PICKER_RESULTS} / 共 ${totalCount} 篇`
      : hasQuery
        ? `匹配 ${totalCount} 篇`
        : `共 ${totalCount} 篇`;

  return (
    <div
      class="folio-backdrop folio-picker-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isImporting) {
          controller.closeUiSurface();
        }
      }}
    >
      <div
        class="folio-picker"
        role="dialog"
        aria-modal="true"
        aria-label="从 Readwise Reader 导入"
      >
        <div class="folio-picker-header">
          <svg
            class="folio-picker-search-icon"
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            ref={inputRef}
            type="text"
            class="folio-picker-input"
            aria-label="搜索 Readwise Reader 文档"
            placeholder="搜索标题、本地页名、作者、来源、标签或链接..."
            value={query}
            disabled={isImporting}
            onInput={(e) => {
              const nextQuery = (e.target as HTMLInputElement).value;
              setQuery(nextQuery);
              if (session.kind === 'import_error') {
                setSession({ kind: 'browsing' });
              }
            }}
          />
          {query.length > 0 && !isImporting && (
            <button
              type="button"
              class="folio-picker-clear"
              aria-label="清空搜索"
              onClick={() => {
                setQuery('');
                if (session.kind === 'import_error') {
                  setSession({ kind: 'browsing' });
                }
                focusSearchInput();
              }}
            >
              ×
            </button>
          )}
        </div>

        {session.kind === 'importing' && liveImportPhase !== null && (
          <div class="folio-picker-importing" role="status" aria-live="polite">
            <span class="folio-dot folio-dot--run" />
            <span class="folio-picker-importing-text">
              正在导入《{session.title}》 · {liveImportDetail ?? IMPORT_PHASE_LABELS[liveImportPhase]}
            </span>
          </div>
        )}

        {session.kind === 'import_error' && (
          <div class="folio-picker-error" role="alert">
            <div class="folio-picker-error-text">
              <strong>导入《{session.title}》失败：</strong>
              <span>{session.message}</span>
            </div>
            {session.kindCode === 'token_invalidated' && (
              <button
                type="button"
                class="folio-btn"
                onClick={() => onOpenSettings('readwise')}
              >
                前往 Readwise 设置
              </button>
            )}
            {(session.kindCode === 'config_missing' ||
              session.kindCode === 'invalid_config') && (
              <button
                type="button"
                class="folio-btn"
                onClick={() => onOpenSettings('sync')}
              >
                前往设置面板
              </button>
            )}
          </div>
        )}

        <div class="folio-picker-list" role="listbox" aria-label="Readwise 文档列表">
          {items.length === 0 ? (
            <div class="folio-picker-empty" role="status">
              {getEmptyMessage(snapshot.catalog.freshness, query)}
            </div>
          ) : (
            items.map((item, index) => {
              const isSelected = index === activeIndex;
              const isRowImporting =
                session.kind === 'importing' && session.remoteDocId === item.entry.remoteDocId;
              const authorsText = item.entry.authors.join(', ').trim();
              const sourceText =
                (item.entry.publication?.trim() || extractSourceDomain(item.entry.sourceUrl)) ?? '';
              const relativeTime = formatRelativeTimeZh(item.entry.sortTimestampMs, nowMs);
              const metaParts: string[] = [];
              if (authorsText.length > 0) {
                metaParts.push(authorsText);
              }
              if (sourceText.length > 0) {
                metaParts.push(sourceText);
              }
              if (relativeTime.length > 0) {
                metaParts.push(relativeTime);
              }
              const escapedRemoteTitle = escapePageTitle(
                item.entry.title,
                titleSanitization,
              ).trim();
              const showLocalTitle =
                item.localPage !== null &&
                item.localPage.title.trim() !== escapedRemoteTitle;

              return (
                <button
                  key={item.entry.remoteDocId}
                  ref={isSelected ? activeRowRef : undefined}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={isImporting}
                  class={`folio-picker-row${isSelected ? ' folio-picker-row--active' : ''}${
                    isRowImporting ? ' folio-picker-row--importing' : ''
                  }`}
                  data-doc-id={item.entry.remoteDocId}
                  onMouseEnter={() => {
                    if (!isImporting) {
                      setSelectedDocId(item.entry.remoteDocId);
                    }
                  }}
                  onClick={() => {
                    setSelectedDocId(item.entry.remoteDocId);
                    void handleConfirm(item);
                  }}
                >
                  <div class="folio-picker-row-top">
                    <CategoryIcon category={item.entry.category} />
                    <span class="folio-picker-title">
                      <HighlightedText text={item.entry.title} query={query} />
                    </span>
                    {item.localPage !== null && (
                      <span class="folio-picker-pill">● 已导入</span>
                    )}
                  </div>
                  <div class="folio-picker-row-bottom">
                    <div class="folio-picker-meta">
                      {metaParts.length > 0 && <span>{metaParts.join(' · ')}</span>}
                      {showLocalTitle && item.localPage !== null && (
                        <span class="folio-picker-local-title">
                          {metaParts.length > 0 ? ' · ' : ''}
                          本地: <HighlightedText text={item.localPage.title} query={query} />
                        </span>
                      )}
                    </div>
                    <span class="folio-picker-action-hint" aria-hidden="true">
                      {item.localPage !== null ? '↵ 更新并引用' : '↵ 导入'}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>

        <footer class="folio-picker-footer">
          {statusText !== null ? (
            <span class="folio-picker-status" role="status">
              <span class="folio-picker-status-dot" aria-hidden="true" />
              {statusText}
            </span>
          ) : (
            <span class="folio-picker-hints">
              <span class="folio-picker-hint">
                <kbd class="folio-picker-kbd">↑↓</kbd> 选择
              </span>
              <span class="folio-picker-hint">
                <kbd class="folio-picker-kbd">↵</kbd> 导入
              </span>
              <span class="folio-picker-hint">
                <kbd class="folio-picker-kbd">Esc</kbd> 关闭
              </span>
            </span>
          )}
          <span class="folio-picker-count">{countText}</span>
        </footer>
      </div>
    </div>
  );
}
