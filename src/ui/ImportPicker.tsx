import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  computeHighlightSpans,
  extractSourceDomain,
  filterAndRankCatalog,
  formatRelativeTime,
  type CatalogSearchResultItem,
} from '../catalog/search';
import type { CatalogFreshnessState } from '../catalog/types';
import { DEFAULT_TITLE_SANITIZATION } from '../config/graph-config';
import {
  SOURCE_IDS,
  type ImportRunPhase,
  type ReferencePageIdentity,
  type SourceId,
} from '../domain/types';
import type { ErrorDescriptor } from '../i18n/descriptors';
import {
  formatErrorDescriptor,
  formatProgress,
  type I18nDictionary,
} from '../i18n/dictionary';
import type { SupportedLocale } from '../i18n/locale';
import { escapePageTitle } from '../reconcile/title-resolver';
import type {
  ControllerSnapshot,
  FolioController,
  SettingsTabId,
} from '../runtime/folio-controller';
import { AlertNotice } from './AlertNotice';
import { DuplicateConflictList } from './DuplicateConflictList';
import { I18nProvider, useI18n } from './i18n';
import type { OpenNodeRefHandler } from './node-navigation';
import { getProgressResumeAtMs, useCountdownNow } from './useCountdownNow';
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
      readonly descriptor: ErrorDescriptor;
      readonly rawDetail?: string;
    };

export interface ImportPickerProps {
  readonly controller: FolioController;
  readonly sourceId: SourceId;
  readonly onOpenSettings: (tab: SettingsTabId) => void;
  readonly onOpenNodeRef?: OpenNodeRefHandler;
  readonly focusToken?: number;
  readonly now?: () => number;
}

const MAX_PICKER_RESULTS = 100;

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
    case 'book':
    case 'booksection':
    case 'dictionaryentry':
    case 'encyclopediaarticle':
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
    case 'thesis':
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
          <polygon points="12 3 2 8.5 12 14 22 8.5 12 3" />
          <path d="M6 11v5.5c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5V11" />
        </svg>
      );
    case 'webpage':
    case 'blogpost':
    case 'forumpost':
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
          <circle cx="12" cy="12" r="9" />
          <line x1="3" y1="12" x2="21" y2="12" />
          <path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18z" />
        </svg>
      );
    case 'attachment':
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
          <path d="M21.44 11.05l-8.49 8.49a5.5 5.5 0 0 1-7.78-7.78l8.49-8.49a3.5 3.5 0 0 1 4.95 4.95l-8.49 8.49a1.5 1.5 0 0 1-2.12-2.12l7.78-7.78" />
        </svg>
      );
    case 'tweet':
    case 'instantmessage':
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
    case 'videorecording':
    case 'tvbroadcast':
    case 'film':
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
    case 'letter':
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

function getFreshnessStatusText(
  freshness: CatalogFreshnessState,
  sourceId: SourceId,
  locale: SupportedLocale,
  copy: I18nDictionary['importPicker']['freshness'],
  nowMs?: number,
): string | null {
  const sourceCopy = copy.bySource[sourceId];
  switch (freshness.kind) {
    case 'cold_phase1_library':
      return copy.fetchingWithCount(
        formatProgress(locale, freshness.detail, nowMs) || sourceCopy.fetchingLibrary,
        freshness.loadedCount,
      );
    case 'cold_full_all':
      return copy.fetchingWithCount(
        formatProgress(locale, freshness.detail, nowMs) || sourceCopy.fetchingAll,
        freshness.loadedCount,
      );
    case 'cold_phase2_annotations':
      return copy.hydratingAnnotations;
    case 'expanding_feed':
      return copy.expandingFeed;
    case 'rebuilding':
      return copy.rebuilding(freshness.loadedCount);
    case 'refreshing_incremental':
      return copy.refreshing;
    case 'empty':
    case 'ready':
      return null;
  }
}

function getEmptyMessage(
  freshness: CatalogFreshnessState,
  sourceId: SourceId,
  query: string,
  copy: I18nDictionary['importPicker']['empty'],
): string {
  const sourceCopy = copy.bySource[sourceId];
  if (query.trim().length > 0) {
    return sourceCopy.noMatches;
  }
  if (freshness.kind === 'cold_phase1_library' || freshness.kind === 'cold_full_all') {
    return sourceCopy.fetching(freshness.loadedCount);
  }
  if (freshness.kind === 'empty') {
    return sourceCopy.preparing;
  }
  return sourceCopy.noneAvailable;
}

export function ImportPicker(props: ImportPickerProps) {
  const {
    controller,
    sourceId,
    onOpenSettings,
    onOpenNodeRef,
    focusToken = 0,
    now = () => Date.now(),
  } = props;
  const [snapshot, setSnapshot] = useState<ControllerSnapshot>(() => controller.getSnapshot());

  useEffect(() => {
    setSnapshot(controller.getSnapshot());
    return controller.subscribe(setSnapshot);
  }, [controller]);

  return (
    <I18nProvider locale={snapshot.locale}>
      <ImportPickerContent
        controller={controller}
        sourceId={sourceId}
        snapshot={snapshot}
        onOpenSettings={onOpenSettings}
        onOpenNodeRef={onOpenNodeRef}
        focusToken={focusToken}
        now={now}
      />
    </I18nProvider>
  );
}

function ImportPickerContent(props: {
  readonly controller: FolioController;
  readonly sourceId: SourceId;
  readonly snapshot: ControllerSnapshot;
  readonly onOpenSettings: (tab: SettingsTabId) => void;
  readonly onOpenNodeRef?: OpenNodeRefHandler;
  readonly focusToken: number;
  readonly now: () => number;
}) {
  const { controller, sourceId, snapshot, onOpenSettings, onOpenNodeRef, focusToken, now } = props;
  const { locale, t } = useI18n();
  const sourceCopy = t.importPicker.bySource[sourceId];
  const catalog = snapshot.catalogs[sourceId];
  const sourceState = snapshot.sources[sourceId];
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
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const prevSourceIdRef = useRef(sourceId);

  useLayoutEffect(() => {
    if (prevSourceIdRef.current !== sourceId) {
      prevSourceIdRef.current = sourceId;
      setQuery('');
      setSelectedDocId(null);
      setSession({ kind: 'browsing' });
      setLocalPagesByDocId(new Map());
    }
    let cancelled = false;
    void controller
      .loadLocalAnchoredReferences(sourceId)
      .then((index) => {
        if (!cancelled) {
          setLocalPagesByDocId(index);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [controller, sourceId]);

  const titleSanitization =
    snapshot.graphConfig?.titleSanitization ?? DEFAULT_TITLE_SANITIZATION;

  const allMatchedItems = useMemo(
    () => filterAndRankCatalog(catalog.entries, localPagesByDocId, query),
    [catalog.entries, localPagesByDocId, query],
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

    const result = await controller.confirmImport(sourceId, remoteDocId, title);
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
      descriptor: result.descriptor,
      ...(result.rawDetail !== undefined ? { rawDetail: result.rawDetail } : {}),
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
      if (
        event.target instanceof HTMLElement &&
        event.target.closest('.folio-picker-alert-slot') !== null
      ) {
        return;
      }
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
        activeEl.closest('.folio-picker-alert-slot') !== null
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
  const anySourceSyncing = SOURCE_IDS.some((id) => snapshot.sources[id].status === 'syncing');
  const liveImportPhase: ImportRunPhase | null =
    session.kind === 'importing'
      ? sourceState.status === 'importing'
        ? sourceState.activeImport.phase
        : anySourceSyncing
          ? 'preempting_sync'
          : session.phase
      : null;
  const activeImportDetail =
    session.kind === 'importing' && sourceState.status === 'importing'
      ? sourceState.activeImport.detail
      : undefined;
  const freshnessDetail =
    catalog.freshness.kind === 'cold_phase1_library' ||
    catalog.freshness.kind === 'cold_full_all'
      ? catalog.freshness.detail
      : undefined;
  const countdownNowMs = useCountdownNow(
    getProgressResumeAtMs(activeImportDetail) ?? getProgressResumeAtMs(freshnessDetail),
  );

  const liveImportDetail: string | null = activeImportDetail
    ? formatProgress(locale, activeImportDetail, countdownNowMs)
    : null;

  const statusText = getFreshnessStatusText(
    catalog.freshness,
    sourceId,
    locale,
    t.importPicker.freshness,
    countdownNowMs,
  );
  const nowMs = now();
  const hasQuery = query.trim().length > 0;
  const totalCount = hasQuery ? allMatchedItems.length : catalog.entries.length;
  const countText =
    totalCount > MAX_PICKER_RESULTS
      ? t.importPicker.count.showingOf(MAX_PICKER_RESULTS, totalCount)
      : hasQuery
        ? t.importPicker.count.matched(totalCount)
        : t.importPicker.count.total(totalCount);

  const importErrorMessage =
    session.kind === 'import_error'
      ? formatErrorDescriptor(locale, session.descriptor) ||
        session.rawDetail ||
        session.kindCode
      : '';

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
        aria-label={sourceCopy.dialogAriaLabel}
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
            aria-label={sourceCopy.searchAriaLabel}
            placeholder={sourceCopy.searchPlaceholder}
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
              aria-label={t.importPicker.clearSearchAriaLabel}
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
              {t.importPicker.importingBanner(
                session.title,
                liveImportDetail ?? t.importPicker.importPhases[liveImportPhase],
              )}
            </span>
          </div>
        )}

        {session.kind === 'import_error' && (
          <div class="folio-picker-alert-slot">
            {session.descriptor.kind === 'import_duplicate_page' ? (
              <AlertNotice
                tone="error"
                role="alert"
                title={t.duplicateConflicts.importPageTitle(
                  session.descriptor.conflict.copies.length,
                )}
                subtitle={t.duplicateConflicts.importPageSubtitle}
                action={
                  <button
                    type="button"
                    class="folio-btn folio-btn--sm"
                    onClick={() => setSession({ kind: 'browsing' })}
                  >
                    {t.alerts.dismiss}
                  </button>
                }
              >
                <DuplicateConflictList
                  conflicts={[session.descriptor.conflict]}
                  onOpenNodeRef={onOpenNodeRef}
                />
              </AlertNotice>
            ) : (
              <AlertNotice
                tone="error"
                role="alert"
                compact
                title={t.importPicker.importErrorPrefix(session.title)}
                subtitle={importErrorMessage}
                action={
                  session.kindCode === 'token_invalidated' ||
                  session.kindCode === 'source_schema_invalid' ? (
                    <button
                      type="button"
                      class="folio-btn folio-btn--sm"
                      onClick={() =>
                        onOpenSettings(sourceId === 'zotero' ? 'zotero' : 'readwise')
                      }
                    >
                      {sourceCopy.openSourceSettings}
                    </button>
                  ) : session.kindCode === 'not_initialized' ||
                    session.kindCode === 'config_missing' ||
                    session.kindCode === 'invalid_config' ? (
                    <button
                      type="button"
                      class="folio-btn folio-btn--sm"
                      onClick={() => onOpenSettings('schema')}
                    >
                      {t.schema.goToSchema}
                    </button>
                  ) : undefined
                }
              />
            )}
          </div>
        )}

        <div class="folio-picker-list" role="listbox" aria-label={sourceCopy.listAriaLabel}>
          {items.length === 0 ? (
            <div class="folio-picker-empty" role="status">
              {getEmptyMessage(catalog.freshness, sourceId, query, t.importPicker.empty)}
            </div>
          ) : (
            items.map((item, index) => {
              const isSelected = index === activeIndex;
              const isRowImporting =
                session.kind === 'importing' && session.remoteDocId === item.entry.remoteDocId;
              const authorsText = item.entry.authors.join(', ').trim();
              const sourceText =
                (item.entry.publication?.trim() || extractSourceDomain(item.entry.sourceUrl)) ?? '';
              const relativeTime = formatRelativeTime(item.entry.sortTimestampMs, nowMs, locale);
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
                      <span class="folio-picker-pill">{t.importPicker.importedPill}</span>
                    )}
                  </div>
                  <div class="folio-picker-row-bottom">
                    <div class="folio-picker-meta">
                      {metaParts.length > 0 && <span>{metaParts.join(' · ')}</span>}
                      {showLocalTitle && item.localPage !== null && (
                        <span class="folio-picker-local-title">
                          {metaParts.length > 0 ? ' · ' : ''}
                          {t.importPicker.localTitlePrefix}
                          <HighlightedText text={item.localPage.title} query={query} />
                        </span>
                      )}
                    </div>
                    <span class="folio-picker-action-hint" aria-hidden="true">
                      {item.localPage !== null
                        ? t.importPicker.actionUpdateAndRef
                        : t.importPicker.actionImport}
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
                <kbd class="folio-picker-kbd">↑↓</kbd> {t.importPicker.hintSelect}
              </span>
              <span class="folio-picker-hint">
                <kbd class="folio-picker-kbd">↵</kbd> {t.importPicker.hintImport}
              </span>
              <span class="folio-picker-hint">
                <kbd class="folio-picker-kbd">Esc</kbd> {t.importPicker.hintClose}
              </span>
            </span>
          )}
          <span class="folio-picker-count">{countText}</span>
        </footer>
      </div>
    </div>
  );
}
