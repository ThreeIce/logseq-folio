import { useEffect, useRef, useState } from 'preact/hooks';
import type { CatalogSnapshotView } from '../catalog/types';
import type {
  GraphSharedConfigV3,
  PropBindingTarget,
  ReadwiseSourceConfig,
  SourceTagBindingTarget,
} from '../config/graph-config';
import { MIN_POLL_INTERVAL_MINUTES } from '../config/local-config';
import { SOURCE_PROP_SLOTS } from '../domain/schema-specs';
import type {
  GraphLifecycleState,
  GraphSchemaCatalog,
  NodePropSlot,
  PublicPropSlot,
  PublicTagSlot,
  SourceLifecycleState,
} from '../domain/types';
import { formatUserError } from '../i18n/dictionary';
import type { SourceCredentialTestResult } from '../runtime/folio-controller';
import { AlertNotice } from './AlertNotice';
import { useI18n } from './i18n';
import { SchemaPropMappingList, SchemaSourceTagMappingList } from './SchemaFieldList';
import { FlatSwitch, formatCacheTime, summarizeCatalogFreshness } from './source-controls';
import { getProgressResumeAtMs, useCountdownNow } from './useCountdownNow';

const READWISE_ACCESS_TOKEN_URL = 'https://readwise.io/access_token';

export interface ReadwiseTabProps {
  readonly graphKey: string | null;
  readonly graphStatus: GraphLifecycleState['status'];
  readonly token: string;
  readonly pollIntervalMinutes: number;
  readonly admission: ReadwiseSourceConfig['admission'];
  readonly importRules: ReadwiseSourceConfig['importRules'];
  readonly schemaDraftConfig: GraphSharedConfigV3;
  readonly persistedConfig: GraphSharedConfigV3 | null;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly sourceState: SourceLifecycleState;
  readonly catalog: CatalogSnapshotView;
  readonly disabled?: boolean;
  readonly canRebuildCatalog: boolean;
  readonly onTokenChange: (next: string) => void;
  readonly onPollIntervalChange: (next: number) => void;
  readonly onTestToken: (token: string) => Promise<SourceCredentialTestResult>;
  readonly onAdmissionChange: (next: ReadwiseSourceConfig['admission']) => void;
  readonly onImportRulesChange: (next: ReadwiseSourceConfig['importRules']) => void;
  readonly onSourceTagEnabledChange: (slot: PublicTagSlot, enabled: boolean) => void;
  readonly onSourceTagBindingChange: (
    slot: PublicTagSlot,
    target: SourceTagBindingTarget,
  ) => void;
  readonly onPropEnabledChange: (slot: PublicPropSlot, enabled: boolean) => void;
  readonly onPropBindingChange: (slot: PublicPropSlot, target: PropBindingTarget) => void;
  readonly onMultiClassDefaultChange: (slot: NodePropSlot, tagIdent: string | null) => void;
  readonly onRebuildCatalogCache: () => Promise<void>;
  readonly onGoToSchema: () => void;
  readonly onOpenExternalLink?: (url: string) => void;
}

export function ReadwiseTab(props: ReadwiseTabProps) {
  const {
    graphKey,
    graphStatus,
    token,
    pollIntervalMinutes,
    admission,
    importRules,
    schemaDraftConfig,
    persistedConfig,
    schemaCatalog,
    sourceState,
    catalog,
    disabled = false,
    canRebuildCatalog,
    onTokenChange,
    onPollIntervalChange,
    onTestToken,
    onAdmissionChange,
    onImportRulesChange,
    onSourceTagEnabledChange,
    onSourceTagBindingChange,
    onPropEnabledChange,
    onPropBindingChange,
    onMultiClassDefaultChange,
    onRebuildCatalogCache,
    onGoToSchema,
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

  const testSeqRef = useRef(0);
  const latestTokenRef = useRef(token);
  latestTokenRef.current = token;
  const latestGraphKeyRef = useRef(graphKey);
  latestGraphKeyRef.current = graphKey;

  useEffect(() => {
    setTokenTest({ status: 'idle' });
  }, [token, graphKey]);

  useEffect(() => {
    setRebuildState({ status: 'idle' });
  }, [graphKey]);

  const handleTestClick = async () => {
    const seq = testSeqRef.current + 1;
    testSeqRef.current = seq;
    const requestedToken = token;
    const requestedGraphKey = graphKey;
    setTokenTest({ status: 'testing' });
    const result = await onTestToken(requestedToken);
    if (
      testSeqRef.current !== seq ||
      latestTokenRef.current !== requestedToken ||
      latestGraphKeyRef.current !== requestedGraphKey
    ) {
      return;
    }
    if (result.ok) {
      setTokenTest({ status: 'ok' });
    } else {
      const message = result.error ? formatUserError(locale, result.error) : result.message;
      setTokenTest({ status: 'error', message });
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

  const showSchemaBanner = graphStatus !== 'ready' && graphStatus !== 'unsupported_graph';

  return (
    <div class="folio-groups">
      {showSchemaBanner && (
        <AlertNotice
          tone="warn"
          role="status"
          compact
          className="folio-schema-banner"
          title={t.schema.schemaNotInitializedHint}
          action={
            <button type="button" class="folio-btn folio-btn--sm" onClick={onGoToSchema}>
              {t.schema.goToSchema}
            </button>
          }
        />
      )}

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
            <AlertNotice
              tone="ok"
              role="status"
              compact
              title={t.readwise.connection.testOk}
            />
          )}
          {tokenTest.status === 'error' && (
            <AlertNotice
              tone="error"
              role="alert"
              compact
              title={t.readwise.connection.testError(tokenTest.message)}
            />
          )}
          {tokenTest.status === 'idle' &&
            sourceState.status === 'disconnected' &&
            sourceState.reason === 'token_invalidated' &&
            sourceState.lastError && (
              <AlertNotice
                tone="error"
                role="alert"
                compact
                title={formatUserError(locale, sourceState.lastError)}
              />
            )}
        </div>
      </section>

      <section class="folio-group" aria-label={t.schema.sourceSectionTitle}>
        <div class="folio-group-head">
          <span class="folio-group-title">{t.schema.sourceSectionTitle}</span>
        </div>
        <SchemaSourceTagMappingList
          sourceId="readwise-reader"
          draftConfig={schemaDraftConfig}
          persistedConfig={persistedConfig}
          schemaCatalog={schemaCatalog}
          graphUninitialized={graphStatus === 'uninitialized' && persistedConfig === null}
          disabled={disabled}
          onSourceTagEnabledChange={onSourceTagEnabledChange}
          onSourceTagBindingChange={onSourceTagBindingChange}
        />
        <div class="folio-schema-subgap" aria-hidden="true" />
        <SchemaPropMappingList
          slots={SOURCE_PROP_SLOTS['readwise-reader']}
          draftConfig={schemaDraftConfig}
          persistedConfig={persistedConfig}
          schemaCatalog={schemaCatalog}
          graphUninitialized={graphStatus === 'uninitialized' && persistedConfig === null}
          disabled={disabled}
          onPropEnabledChange={onPropEnabledChange}
          onPropBindingChange={onPropBindingChange}
          onMultiClassDefaultChange={onMultiClassDefaultChange}
        />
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
            <AlertNotice
              tone="muted"
              role="status"
              compact
              title={cacheSummary.detail ?? t.readwise.importSettings.rebuildingFallback}
            />
          )}
          {!isRebuildingNow && rebuildState.status === 'error' && (
            <AlertNotice
              tone="error"
              role="alert"
              compact
              title={t.readwise.importSettings.rebuildError(rebuildState.detail)}
            />
          )}
          {!isRebuildingNow && rebuildState.status !== 'error' && cacheSummary.errorMessage && (
            <AlertNotice
              tone="error"
              role="alert"
              compact
              title={t.readwise.importSettings.cacheError(cacheSummary.errorMessage)}
            />
          )}
        </div>
      </section>
    </div>
  );
}
