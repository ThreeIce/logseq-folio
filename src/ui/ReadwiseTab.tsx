import { useEffect, useState } from 'preact/hooks';
import type { CatalogFreshnessState, CatalogSnapshotView } from '../catalog/types';
import type {
  ReadwiseAdmissionRules,
  ReadwiseImportRules,
} from '../config/graph-config';
import { MIN_POLL_INTERVAL_MINUTES } from '../config/local-config';
import { formatProgress, formatUserError, type I18nDictionary } from '../i18n/dictionary';
import type { SupportedLocale } from '../i18n/locale';
import type { TokenTestResult } from '../runtime/folio-controller';
import { useI18n } from './i18n';
import { getProgressResumeAtMs, useCountdownNow } from './useCountdownNow';

const READWISE_ACCESS_TOKEN_URL = 'https://readwise.io/access_token';

export interface ReadwiseTabProps {
  readonly graphKey: string | null;
  readonly token: string;
  readonly pollIntervalMinutes: number;
  readonly admission: ReadwiseAdmissionRules;
  readonly importRules: ReadwiseImportRules;
  readonly catalog: CatalogSnapshotView;
  readonly disabled?: boolean;
  readonly canRebuildCatalog: boolean;
  readonly onTokenChange: (next: string) => void;
  readonly onPollIntervalChange: (next: number) => void;
  readonly onTestToken: (token: string) => Promise<TokenTestResult>;
  readonly onAdmissionChange: (next: ReadwiseAdmissionRules) => void;
  readonly onImportRulesChange: (next: ReadwiseImportRules) => void;
  readonly onRebuildCatalogCache: () => Promise<void>;
  readonly onOpenExternalLink?: (url: string) => void;
}

interface CacheStatusSummary {
  readonly dotClass: string | null;
  readonly label: string;
  readonly detail: string | null;
  readonly docCount: number;
  readonly isEmpty: boolean;
  readonly isActiveScan: boolean;
  readonly isRebuilding: boolean;
  readonly errorMessage: string | null;
}

function formatCacheTime(iso: string | null | undefined): string {
  if (!iso) {
    return '—';
  }
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) {
    return iso;
  }
  const d = new Date(timestamp);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

function summarizeCatalogFreshness(
  freshness: CatalogFreshnessState,
  entryCount: number,
  locale: SupportedLocale,
  cacheFreshness: I18nDictionary['readwise']['cacheFreshness'],
  nowMs?: number,
): CacheStatusSummary {
  switch (freshness.kind) {
    case 'empty':
      return {
        dotClass: null,
        label: cacheFreshness.empty,
        detail: null,
        docCount: entryCount,
        isEmpty: true,
        isActiveScan: false,
        isRebuilding: false,
        errorMessage: null,
      };
    case 'cold_phase1_library':
    case 'cold_phase2_annotations':
    case 'cold_full_all':
    case 'expanding_feed':
      return {
        dotClass: 'folio-dot--run',
        label: cacheFreshness.fetching,
        detail: formatProgress(locale, freshness.detail, nowMs),
        docCount: Math.max(entryCount, freshness.loadedCount),
        isEmpty: false,
        isActiveScan: true,
        isRebuilding: false,
        errorMessage: null,
      };
    case 'refreshing_incremental':
      return {
        dotClass: 'folio-dot--run',
        label: cacheFreshness.refreshing,
        detail: null,
        docCount: Math.max(entryCount, freshness.loadedCount),
        isEmpty: false,
        isActiveScan: false,
        isRebuilding: false,
        errorMessage: null,
      };
    case 'rebuilding':
      return {
        dotClass: 'folio-dot--run',
        label: cacheFreshness.rebuilding,
        detail: formatProgress(locale, freshness.detail, nowMs),
        docCount: freshness.loadedCount,
        isEmpty: false,
        isActiveScan: true,
        isRebuilding: true,
        errorMessage: null,
      };
    case 'ready':
      return {
        dotClass: freshness.lastError ? 'folio-dot--err' : 'folio-dot--ok',
        label:
          freshness.completeness === 'complete'
            ? cacheFreshness.readyComplete
            : cacheFreshness.readyPartial,
        detail:
          freshness.completeness === 'phase1_library_only'
            ? cacheFreshness.readyPartialDetail
            : null,
        docCount: Math.max(entryCount, freshness.loadedCount),
        isEmpty: false,
        isActiveScan: false,
        isRebuilding: false,
        errorMessage: freshness.lastError ? formatUserError(locale, freshness.lastError) : null,
      };
  }
}

interface FlatSwitchProps {
  readonly label: string;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onChange: (checked: boolean) => void;
}

function FlatSwitch(props: FlatSwitchProps) {
  const { label, checked, disabled, onChange } = props;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      class="folio-switch"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span class="folio-switch-knob" />
    </button>
  );
}

export function ReadwiseTab(props: ReadwiseTabProps) {
  const {
    graphKey,
    token,
    pollIntervalMinutes,
    admission,
    importRules,
    catalog,
    disabled = false,
    canRebuildCatalog,
    onTokenChange,
    onPollIntervalChange,
    onTestToken,
    onAdmissionChange,
    onImportRulesChange,
    onRebuildCatalogCache,
    onOpenExternalLink,
  } = props;
  const { locale, t } = useI18n();

  const [showToken, setShowToken] = useState(false);
  const [tagDraft, setTagDraft] = useState('');
  const [tokenTest, setTokenTest] = useState<
    | { readonly status: 'idle' }
    | { readonly status: 'testing' }
    | { readonly status: 'ok' }
    | { readonly status: 'error'; readonly message: string }
  >({ status: 'idle' });
  const [rebuildState, setRebuildState] = useState<
    | { readonly status: 'idle' }
    | { readonly status: 'running' }
    | { readonly status: 'done' }
    | { readonly status: 'error'; readonly detail: string }
  >({ status: 'idle' });

  useEffect(() => {
    setTokenTest({ status: 'idle' });
  }, [token, graphKey]);

  useEffect(() => {
    setRebuildState({ status: 'idle' });
  }, [graphKey]);

  const handleTestClick = async () => {
    setTokenTest({ status: 'testing' });
    const result = await onTestToken(token);
    if (result.ok) {
      setTokenTest({ status: 'ok' });
    } else {
      setTokenTest({ status: 'error', message: result.message });
    }
  };

  const addSyncTag = () => {
    const trimmed = tagDraft.trim();
    if (trimmed.length === 0) {
      return;
    }
    const normalized = trimmed.toLowerCase();
    if (admission.syncTags.some((existing) => existing.trim().toLowerCase() === normalized)) {
      setTagDraft('');
      return;
    }
    onAdmissionChange({
      ...admission,
      syncTags: [...admission.syncTags, trimmed],
    });
    setTagDraft('');
  };

  const removeSyncTag = (tagToRemove: string) => {
    onAdmissionChange({
      ...admission,
      syncTags: admission.syncTags.filter((tag) => tag !== tagToRemove),
    });
  };

  const handleRebuildClick = async () => {
    setRebuildState({ status: 'running' });
    try {
      await onRebuildCatalogCache();
      setRebuildState({ status: 'done' });
    } catch (error) {
      setRebuildState({
        status: 'error',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const freshnessDetail =
    'detail' in catalog.freshness ? catalog.freshness.detail : undefined;
  const countdownNowMs = useCountdownNow(getProgressResumeAtMs(freshnessDetail));

  const cacheSummary = summarizeCatalogFreshness(
    catalog.freshness,
    catalog.entries.length,
    locale,
    t.readwise.cacheFreshness,
    countdownNowMs,
  );
  const isRebuildingNow = cacheSummary.isRebuilding || rebuildState.status === 'running';
  const rebuildButtonDisabled =
    disabled || !canRebuildCatalog || cacheSummary.isActiveScan || isRebuildingNow;
  const effectiveLastSyncedAt =
    catalog.freshness.kind === 'ready'
      ? (catalog.freshness.lastSyncedAt ?? catalog.lastSyncedAt)
      : catalog.lastSyncedAt;
  const scopeLabel = catalog.includesPureFeed
    ? t.readwise.importSettings.scopeIncludesPureFeed
    : t.readwise.importSettings.scopeExcludesPureFeed;

  return (
    <div class="folio-groups">
      <section class="folio-group" aria-label={t.readwise.connection.sectionTitle}>
        <div class="folio-group-head">
          <span class="folio-group-title">{t.readwise.connection.sectionTitle}</span>
        </div>

        <div class="folio-item folio-item--stack">
          <div class="folio-row-head">
            <div class="folio-row-text">
              <label class="folio-row-title" for="folio-readwise-token">
                {t.readwise.connection.tokenLabel}
              </label>
              <div class="folio-row-desc">{t.readwise.connection.tokenDesc}</div>
            </div>
            <a
              href={READWISE_ACCESS_TOKEN_URL}
              target="_blank"
              rel="noopener noreferrer"
              class="folio-inline-link"
              onClick={(e) => {
                if (onOpenExternalLink) {
                  e.preventDefault();
                  onOpenExternalLink(READWISE_ACCESS_TOKEN_URL);
                }
              }}
            >
              {t.readwise.connection.getTokenLink}
            </a>
          </div>
          <div class="folio-input-row">
            <input
              id="folio-readwise-token"
              type={showToken ? 'text' : 'password'}
              class="folio-input"
              placeholder={t.readwise.connection.tokenPlaceholder}
              autocomplete="off"
              disabled={disabled}
              value={token}
              onInput={(e) => onTokenChange((e.target as HTMLInputElement).value)}
            />
            <button
              type="button"
              class="folio-btn"
              disabled={disabled}
              onClick={() => setShowToken((prev) => !prev)}
            >
              {showToken ? t.readwise.connection.hide : t.readwise.connection.show}
            </button>
            <button
              type="button"
              class="folio-btn"
              disabled={disabled || tokenTest.status === 'testing'}
              onClick={() => void handleTestClick()}
            >
              {tokenTest.status === 'testing'
                ? t.readwise.connection.testing
                : t.readwise.connection.testConnection}
            </button>
          </div>

          {tokenTest.status === 'ok' && (
            <div class="folio-notice folio-notice--ok">{t.readwise.connection.testOk}</div>
          )}
          {tokenTest.status === 'error' && (
            <div class="folio-notice folio-notice--err">
              {t.readwise.connection.testError(tokenTest.message)}
            </div>
          )}
        </div>
      </section>

      <section class="folio-group" aria-label={t.readwise.syncSettings.sectionTitle}>
        <div class="folio-group-head">
          <span class="folio-group-title">{t.readwise.syncSettings.sectionTitle}</span>
        </div>

        <div class="folio-item">
          <div class="folio-row-text">
            <label class="folio-row-title" for="folio-poll-interval">
              {t.readwise.syncSettings.pollIntervalLabel}
            </label>
            <div class="folio-row-desc">
              {t.readwise.syncSettings.pollIntervalDesc(MIN_POLL_INTERVAL_MINUTES)}
            </div>
          </div>
          <input
            id="folio-poll-interval"
            type="number"
            min={MIN_POLL_INTERVAL_MINUTES}
            step={1}
            class="folio-input folio-input--num"
            disabled={disabled}
            value={pollIntervalMinutes}
            onInput={(e) => {
              const raw = Number((e.target as HTMLInputElement).value);
              onPollIntervalChange(Number.isFinite(raw) ? raw : MIN_POLL_INTERVAL_MINUTES);
            }}
          />
        </div>

        <div class="folio-item">
          <div class="folio-row-text">
            <div class="folio-row-title">{t.readwise.syncSettings.excludePureFeedTitle}</div>
            <div class="folio-row-desc">{t.readwise.syncSettings.excludePureFeedDesc}</div>
          </div>
          <FlatSwitch
            label={t.readwise.syncSettings.excludePureFeedTitle}
            checked={admission.excludePureFeed}
            disabled={disabled}
            onChange={(checked) =>
              onAdmissionChange({
                ...admission,
                excludePureFeed: checked,
              })
            }
          />
        </div>

        <div class="folio-item">
          <div class="folio-row-text">
            <div class="folio-row-title">{t.readwise.syncSettings.includeHighlightsTitle}</div>
            <div class="folio-row-desc">{t.readwise.syncSettings.includeHighlightsDesc}</div>
          </div>
          <FlatSwitch
            label={t.readwise.syncSettings.includeHighlightsTitle}
            checked={admission.includeWithHighlights}
            disabled={disabled}
            onChange={(checked) =>
              onAdmissionChange({
                ...admission,
                includeWithHighlights: checked,
              })
            }
          />
        </div>

        <div class="folio-item">
          <div class="folio-row-text">
            <div class="folio-row-title">{t.readwise.syncSettings.includeDocNoteTitle}</div>
            <div class="folio-row-desc">{t.readwise.syncSettings.includeDocNoteDesc}</div>
          </div>
          <FlatSwitch
            label={t.readwise.syncSettings.includeDocNoteTitle}
            checked={admission.includeWithDocumentNote}
            disabled={disabled}
            onChange={(checked) =>
              onAdmissionChange({
                ...admission,
                includeWithDocumentNote: checked,
              })
            }
          />
        </div>

        <div class="folio-item folio-item--stack">
          <div class="folio-row-text">
            <label class="folio-row-title" for="folio-sync-tag-input">
              {t.readwise.syncSettings.syncTagsTitle}
            </label>
            <div class="folio-row-desc">{t.readwise.syncSettings.syncTagsDesc}</div>
          </div>
          <div class="folio-input-row">
            <input
              id="folio-sync-tag-input"
              type="text"
              class="folio-input"
              placeholder={t.readwise.syncSettings.syncTagsPlaceholder}
              disabled={disabled}
              value={tagDraft}
              onInput={(e) => setTagDraft((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addSyncTag();
                }
              }}
            />
            <button
              type="button"
              class="folio-btn"
              disabled={disabled || tagDraft.trim().length === 0}
              onClick={addSyncTag}
            >
              {t.readwise.syncSettings.addButton}
            </button>
          </div>
          {admission.syncTags.length > 0 && (
            <div class="folio-chips">
              {admission.syncTags.map((tag) => (
                <span key={tag} class="folio-chip">
                  <span>{tag}</span>
                  <button
                    type="button"
                    class="folio-chip-remove"
                    aria-label={t.readwise.syncSettings.removeTagAriaLabel(tag)}
                    disabled={disabled}
                    onClick={() => removeSyncTag(tag)}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      </section>

      <section class="folio-group" aria-label={t.readwise.importSettings.sectionTitle}>
        <div class="folio-group-head">
          <span class="folio-group-title">{t.readwise.importSettings.sectionTitle}</span>
        </div>

        <div class="folio-item">
          <div class="folio-row-text">
            <div class="folio-row-title">{t.readwise.importSettings.includePureFeedTitle}</div>
            <div class="folio-row-desc">{t.readwise.importSettings.includePureFeedDesc}</div>
          </div>
          <FlatSwitch
            label={t.readwise.importSettings.includePureFeedTitle}
            checked={importRules.includePureFeed}
            disabled={disabled}
            onChange={(checked) =>
              onImportRulesChange({
                includePureFeed: checked,
              })
            }
          />
        </div>

        <div class="folio-item folio-item--stack">
          <div class="folio-cache-row">
            <div class="folio-row-text">
              <div class="folio-row-title">{t.readwise.importSettings.catalogCacheTitle}</div>
              {cacheSummary.isEmpty ? (
                <div class="folio-row-desc">{cacheSummary.label}</div>
              ) : (
                <div class="folio-cache-meta">
                  <span class="folio-cache-status">
                    {cacheSummary.dotClass && <span class={`folio-dot ${cacheSummary.dotClass}`} />}
                    <span>{cacheSummary.label}</span>
                  </span>
                  <span>·</span>
                  <span>{t.readwise.importSettings.docCount(cacheSummary.docCount)}</span>
                  <span>·</span>
                  <span>{scopeLabel}</span>
                  {effectiveLastSyncedAt && (
                    <>
                      <span>·</span>
                      <span>
                        {t.readwise.importSettings.updatedAt(
                          formatCacheTime(effectiveLastSyncedAt),
                        )}
                      </span>
                    </>
                  )}
                </div>
              )}
              {!isRebuildingNow && cacheSummary.detail && (
                <div class="folio-row-desc">{cacheSummary.detail}</div>
              )}
            </div>
            <button
              type="button"
              class="folio-btn"
              disabled={rebuildButtonDisabled}
              onClick={() => void handleRebuildClick()}
            >
              {isRebuildingNow
                ? t.readwise.importSettings.rebuildingButton
                : cacheSummary.isEmpty
                  ? t.readwise.importSettings.buildCacheButton
                  : t.readwise.importSettings.rebuildCacheButton}
            </button>
          </div>

          {isRebuildingNow && (
            <div class="folio-notice" role="status">
              {cacheSummary.detail ?? t.readwise.importSettings.rebuildingFallback}
            </div>
          )}
          {!isRebuildingNow && rebuildState.status === 'error' && (
            <div class="folio-notice folio-notice--err" role="alert">
              {t.readwise.importSettings.rebuildError(rebuildState.detail)}
            </div>
          )}
          {!isRebuildingNow && rebuildState.status !== 'error' && cacheSummary.errorMessage && (
            <div class="folio-notice folio-notice--err" role="alert">
              {t.readwise.importSettings.cacheError(cacheSummary.errorMessage)}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
