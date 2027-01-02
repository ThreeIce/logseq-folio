import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { CatalogSnapshotView } from '../catalog/types';
import type {
  GraphSharedConfigV3,
  PropBindingTarget,
  SourceTagBindingTarget,
  ZoteroAdmissionRules,
} from '../config/graph-config';
import { MIN_POLL_INTERVAL_MINUTES, type ZoteroLocalState } from '../config/local-config';
import { SOURCE_PROP_SLOTS } from '../domain/schema-specs';
import type {
  GraphLifecycleState,
  GraphSchemaCatalog,
  NodePropSlot,
  PropSlotOptions,
  PublicPropSlot,
  PublicTagSlot,
  SourceLifecycleState,
  SourceStage,
  UserFacingError,
} from '../domain/types';
import { formatUserError } from '../i18n/dictionary';
import type { SourceCredentialTestResult } from '../runtime/folio-controller';
import type { SourceCollectionOption, VerifyCredentialsResult } from '../sources/types';
import { AlertNotice } from './AlertNotice';
import { CollectionPicker } from './CollectionPicker';
import { useI18n } from './i18n';
import { SchemaPropMappingList, SchemaSourceTagMappingList } from './SchemaFieldList';
import { FlatSwitch, formatCacheTime, summarizeCatalogFreshness } from './source-controls';
import { getProgressResumeAtMs, useCountdownNow } from './useCountdownNow';
import {
  ZoteroLocalMigrationSection,
  type ZoteroLocalMigrationBindings,
} from './ZoteroLocalMigrationSection';

const ZOTERO_API_KEY_URL = 'https://www.zotero.org/settings/keys/new';

export interface ZoteroTabProps {
  readonly graphKey: string | null;
  readonly graphStatus: GraphLifecycleState['status'];
  readonly zoteroStage: SourceStage;
  readonly apiKey: string;
  readonly localState: ZoteroLocalState;
  readonly pollIntervalMinutes: number;
  readonly admission: ZoteroAdmissionRules;
  readonly schemaDraftConfig: GraphSharedConfigV3;
  readonly persistedConfig: GraphSharedConfigV3 | null;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly sourceState: SourceLifecycleState;
  readonly catalog: CatalogSnapshotView;
  readonly disabled?: boolean;
  readonly canRebuildCatalog: boolean;
  readonly onApiKeyChange: (next: string) => void;
  readonly onPollIntervalChange: (next: number) => void;
  readonly onTestCredentials: (apiKey: string) => Promise<SourceCredentialTestResult>;
  readonly onAdmissionChange: (next: ZoteroAdmissionRules) => void;
  readonly onSourceTagEnabledChange: (slot: PublicTagSlot, enabled: boolean) => void;
  readonly onSourceTagBindingChange: (
    slot: PublicTagSlot,
    target: SourceTagBindingTarget,
  ) => void;
  readonly onPropEnabledChange: (slot: PublicPropSlot, enabled: boolean) => void;
  readonly onPropBindingChange: (slot: PublicPropSlot, target: PropBindingTarget) => void;
  readonly onMultiClassDefaultChange: (slot: NodePropSlot, tagIdent: string | null) => void;
  readonly onPropOptionsChange: (next: PropSlotOptions) => void;
  readonly onLoadCollections: () => Promise<readonly SourceCollectionOption[]>;
  readonly onRebuildCatalogCache: () => Promise<void>;
  readonly onGoToSchema: () => void;
  readonly onOpenExternalLink?: (url: string) => void;
  readonly migration: ZoteroLocalMigrationBindings;
}

type CredentialTestState =
  | { readonly status: 'idle' }
  | { readonly status: 'testing' }
  | { readonly status: 'ok'; readonly result: VerifyCredentialsResult }
  | { readonly status: 'error'; readonly message: string };

export function ZoteroTab(props: ZoteroTabProps) {
  const {
    graphKey,
    graphStatus,
    zoteroStage,
    apiKey,
    localState,
    pollIntervalMinutes,
    admission,
    schemaDraftConfig,
    persistedConfig,
    schemaCatalog,
    sourceState,
    catalog,
    disabled = false,
    canRebuildCatalog,
    onApiKeyChange,
    onPollIntervalChange,
    onTestCredentials,
    onAdmissionChange,
    onSourceTagEnabledChange,
    onSourceTagBindingChange,
    onPropEnabledChange,
    onPropBindingChange,
    onMultiClassDefaultChange,
    onPropOptionsChange,
    onLoadCollections,
    onRebuildCatalogCache,
    onGoToSchema,
    onOpenExternalLink,
    migration,
  } = props;
  const { locale, t } = useI18n();

  const [showKey, setShowKey] = useState(false);
  const [tagDraft, setTagDraft] = useState('');
  const [testState, setTestState] = useState<CredentialTestState>({ status: 'idle' });
  const [collections, setCollections] = useState<readonly SourceCollectionOption[]>([]);
  const [collectionsStatus, setCollectionsStatus] = useState<
    'idle' | 'loading' | 'loaded' | 'error'
  >('idle');
  const [collectionsError, setCollectionsError] = useState<{
    readonly userError?: UserFacingError;
    readonly fallback: string;
  } | null>(null);
  const [rebuildState, setRebuildState] = useState<
    | { readonly status: 'idle' }
    | { readonly status: 'running' }
    | { readonly status: 'done' }
    | { readonly status: 'error'; readonly detail: string }
  >({ status: 'idle' });

  const loadSeqRef = useRef(0);
  const testSeqRef = useRef(0);
  const latestApiKeyRef = useRef(apiKey);
  latestApiKeyRef.current = apiKey;
  const latestGraphKeyRef = useRef(graphKey);
  latestGraphKeyRef.current = graphKey;
  const onLoadCollectionsRef = useRef(onLoadCollections);
  onLoadCollectionsRef.current = onLoadCollections;
  const userId = localState.keyInfo?.userId ?? null;

  useEffect(() => {
    setTestState({ status: 'idle' });
  }, [apiKey, graphKey]);

  useEffect(() => {
    setRebuildState({ status: 'idle' });
  }, [graphKey]);

  useEffect(() => {
    loadSeqRef.current += 1;
    setCollections([]);
    setCollectionsStatus('idle');
    setCollectionsError(null);
  }, [graphKey, userId]);

  const canFetchCollections = graphStatus === 'ready' && sourceState.status !== 'disconnected';

  const loadCollections = useCallback(async () => {
    if (!canFetchCollections) {
      return;
    }
    const seq = loadSeqRef.current + 1;
    loadSeqRef.current = seq;
    setCollectionsStatus('loading');
    setCollectionsError(null);
    try {
      const next = await onLoadCollectionsRef.current();
      if (loadSeqRef.current !== seq) {
        return;
      }
      setCollections(next);
      setCollectionsStatus('loaded');
    } catch (error) {
      if (loadSeqRef.current !== seq) {
        return;
      }
      setCollectionsStatus('error');
      const attachedUserError =
        error !== null &&
        typeof error === 'object' &&
        'userError' in error &&
        (error as { userError?: UserFacingError }).userError !== undefined
          ? (error as { userError: UserFacingError }).userError
          : undefined;
      setCollectionsError({
        ...(attachedUserError !== undefined ? { userError: attachedUserError } : {}),
        fallback: error instanceof Error ? error.message : String(error),
      });
    }
  }, [canFetchCollections]);

  useEffect(() => {
    if (!canFetchCollections) {
      loadSeqRef.current += 1;
      setCollections([]);
      setCollectionsStatus('idle');
      setCollectionsError(null);
      return;
    }
    void loadCollections();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [canFetchCollections, graphKey, userId, loadCollections]);

  const handleTestClick = async () => {
    const seq = testSeqRef.current + 1;
    testSeqRef.current = seq;
    const requestedApiKey = apiKey;
    const requestedGraphKey = graphKey;
    setTestState({ status: 'testing' });
    const result = await onTestCredentials(requestedApiKey);
    if (
      testSeqRef.current !== seq ||
      latestApiKeyRef.current !== requestedApiKey ||
      latestGraphKeyRef.current !== requestedGraphKey
    ) {
      return;
    }
    if (result.ok) {
      setTestState({ status: 'ok', result });
    } else {
      const message = result.error ? formatUserError(locale, result.error) : result.message;
      setTestState({ status: 'error', message });
    }
  };

  const addSyncTag = () => {
    const trimmed = tagDraft.trim();
    if (trimmed.length === 0) {
      return;
    }
    if (admission.syncTags.some((existing) => existing.trim() === trimmed)) {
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

  const toggleCollectionKey = (key: string) => {
    const trimmed = key.trim();
    if (trimmed.length === 0) {
      return;
    }
    if (admission.syncCollectionKeys.includes(trimmed)) {
      onAdmissionChange({
        ...admission,
        syncCollectionKeys: admission.syncCollectionKeys.filter((existing) => existing !== trimmed),
      });
      return;
    }
    onAdmissionChange({
      ...admission,
      syncCollectionKeys: [...admission.syncCollectionKeys, trimmed],
    });
  };

  const removeCollectionKey = (keyToRemove: string) => {
    onAdmissionChange({
      ...admission,
      syncCollectionKeys: admission.syncCollectionKeys.filter((key) => key !== keyToRemove),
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

  const collectionsByKey = useMemo(() => {
    const map = new Map<string, SourceCollectionOption>();
    for (const col of collections) {
      map.set(col.key, col);
    }
    return map;
  }, [collections]);

  const selectedKeySet = useMemo(
    () => new Set(admission.syncCollectionKeys),
    [admission.syncCollectionKeys],
  );

  const verifiedInfo =
    testState.status === 'ok' && testState.result.userId
      ? {
          userId: testState.result.userId,
          username: testState.result.username ?? null,
          notesRead: testState.result.permissions?.notes,
        }
      : null;

  const accountInfo =
    verifiedInfo ??
    (localState.keyInfo
      ? {
          userId: localState.keyInfo.userId,
          username: localState.keyInfo.username,
          notesRead: localState.keyInfo.notesRead,
        }
      : null);

  const showNotesPermissionWarning =
    testState.status === 'ok'
      ? testState.result.permissions?.notes === false
      : localState.keyInfo?.notesRead === false;

  const freshnessDetail =
    'detail' in catalog.freshness ? catalog.freshness.detail : undefined;
  const countdownNowMs = useCountdownNow(getProgressResumeAtMs(freshnessDetail));

  const cacheSummary = summarizeCatalogFreshness(
    catalog.freshness,
    catalog.entries.length,
    locale,
    t.zotero.cacheFreshness,
    countdownNowMs,
  );
  const isRebuildingNow = cacheSummary.isRebuilding || rebuildState.status === 'running';
  const rebuildButtonDisabled =
    disabled || !canRebuildCatalog || cacheSummary.isActiveScan || isRebuildingNow;
  const effectiveLastSyncedAt =
    catalog.freshness.kind === 'ready'
      ? (catalog.freshness.lastSyncedAt ?? catalog.lastSyncedAt)
      : catalog.lastSyncedAt;

  const collectionPlaceholder =
    collectionsStatus === 'loading'
      ? t.zotero.syncSettings.loadingCollections
      : collectionsStatus === 'loaded' && collections.length === 0
        ? t.zotero.syncSettings.noCollections
        : t.zotero.syncSettings.syncCollectionsPlaceholder;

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

      <section class="folio-group" aria-label={t.zotero.connection.sectionTitle}>
        <div class="folio-group-head">
          <span class="folio-group-title">{t.zotero.connection.sectionTitle}</span>
        </div>

        <div class="folio-item folio-item--stack">
          <div class="folio-row-head">
            <div class="folio-row-text">
              <label class="folio-row-title" for="folio-zotero-api-key">
                {t.zotero.connection.apiKeyLabel}
              </label>
              <div class="folio-row-desc">{t.zotero.connection.apiKeyDesc}</div>
            </div>
            <a
              href={ZOTERO_API_KEY_URL}
              target="_blank"
              rel="noopener noreferrer"
              class="folio-inline-link"
              onClick={(e) => {
                if (onOpenExternalLink) {
                  e.preventDefault();
                  onOpenExternalLink(ZOTERO_API_KEY_URL);
                }
              }}
            >
              {t.zotero.connection.createKeyLink}
            </a>
          </div>
          <div class="folio-input-row">
            <input
              id="folio-zotero-api-key"
              type={showKey ? 'text' : 'password'}
              class="folio-input"
              placeholder={t.zotero.connection.apiKeyPlaceholder}
              autocomplete="off"
              disabled={disabled}
              value={apiKey}
              onInput={(e) => onApiKeyChange((e.target as HTMLInputElement).value)}
            />
            <button
              type="button"
              class="folio-btn"
              disabled={disabled}
              onClick={() => setShowKey((prev) => !prev)}
            >
              {showKey ? t.zotero.connection.hide : t.zotero.connection.show}
            </button>
            <button
              type="button"
              class="folio-btn"
              disabled={disabled || testState.status === 'testing'}
              onClick={() => void handleTestClick()}
            >
              {testState.status === 'testing'
                ? t.zotero.connection.testing
                : t.zotero.connection.testConnection}
            </button>
          </div>

          {accountInfo && (
            <div class="folio-account-line">
              {t.zotero.connection.connectedAs(accountInfo.username, accountInfo.userId)}
            </div>
          )}

          {testState.status === 'ok' && (
            <AlertNotice
              tone="ok"
              role="status"
              compact
              title={t.zotero.connection.testOk}
            />
          )}
          {testState.status === 'error' && (
            <AlertNotice
              tone="error"
              role="alert"
              compact
              title={t.zotero.connection.testError(testState.message)}
            />
          )}
          {testState.status === 'idle' &&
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
          {showNotesPermissionWarning && (
            <AlertNotice
              tone="warn"
              role="status"
              compact
              title={t.zotero.connection.notesPermissionWarning}
            />
          )}
        </div>
      </section>

      <section class="folio-group" aria-label={t.schema.sourceSectionTitle}>
        <div class="folio-group-head">
          <span class="folio-group-title">{t.schema.sourceSectionTitle}</span>
        </div>
        <SchemaSourceTagMappingList
          sourceId="zotero"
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
          slots={SOURCE_PROP_SLOTS.zotero}
          draftConfig={schemaDraftConfig}
          persistedConfig={persistedConfig}
          schemaCatalog={schemaCatalog}
          graphUninitialized={graphStatus === 'uninitialized' && persistedConfig === null}
          disabled={disabled}
          onPropEnabledChange={onPropEnabledChange}
          onPropBindingChange={onPropBindingChange}
          onMultiClassDefaultChange={onMultiClassDefaultChange}
          onPropOptionsChange={onPropOptionsChange}
        />
      </section>

      <section class="folio-group" aria-label={t.zotero.syncSettings.sectionTitle}>
        <div class="folio-group-head">
          <span class="folio-group-title">{t.zotero.syncSettings.sectionTitle}</span>
        </div>

        <div class="folio-item">
          <div class="folio-row-text">
            <label class="folio-row-title" for="folio-zotero-poll-interval">
              {t.zotero.syncSettings.pollIntervalLabel}
            </label>
            <div class="folio-row-desc">
              {t.zotero.syncSettings.pollIntervalDesc(MIN_POLL_INTERVAL_MINUTES)}
            </div>
          </div>
          <input
            id="folio-zotero-poll-interval"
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
            <div class="folio-row-title">{t.zotero.syncSettings.includeWithHighlights}</div>
            <div class="folio-row-desc">{t.zotero.syncSettings.includeWithHighlightsDesc}</div>
          </div>
          <FlatSwitch
            label={t.zotero.syncSettings.includeWithHighlights}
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
            <div class="folio-row-title">{t.zotero.syncSettings.includeWithDocumentNote}</div>
            <div class="folio-row-desc">{t.zotero.syncSettings.includeWithDocumentNoteDesc}</div>
          </div>
          <FlatSwitch
            label={t.zotero.syncSettings.includeWithDocumentNote}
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
            <label class="folio-row-title" for="folio-zotero-sync-tag-input">
              {t.zotero.syncSettings.syncTags}
            </label>
            <div class="folio-row-desc">{t.zotero.syncSettings.syncTagsDesc}</div>
          </div>
          <div class="folio-input-row">
            <input
              id="folio-zotero-sync-tag-input"
              type="text"
              class="folio-input"
              placeholder={t.zotero.syncSettings.syncTagsPlaceholder}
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
              {t.zotero.syncSettings.addButton}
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
                    aria-label={t.zotero.syncSettings.removeTagAriaLabel(tag)}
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

        <div class="folio-item folio-item--stack">
          <div class="folio-row-text">
            <label class="folio-row-title" for="folio-zotero-collection-select">
              {t.zotero.syncSettings.syncCollections}
            </label>
            <div class="folio-row-desc">{t.zotero.syncSettings.syncCollectionsDesc}</div>
          </div>
          <div class="folio-input-row folio-input-row--stretch">
            <CollectionPicker
              id="folio-zotero-collection-select"
              ariaLabel={t.zotero.syncSettings.syncCollections}
              placeholder={collectionPlaceholder}
              searchPlaceholder={t.zotero.syncSettings.searchCollectionsPlaceholder}
              emptyText={t.zotero.syncSettings.noCollections}
              options={collections}
              selectedKeys={selectedKeySet}
              disabled={
                disabled ||
                !canFetchCollections ||
                collectionsStatus === 'loading' ||
                (collectionsStatus === 'loaded' && collections.length === 0)
              }
              onToggle={toggleCollectionKey}
            />
            <button
              type="button"
              class="folio-btn"
              disabled={disabled || !canFetchCollections || collectionsStatus === 'loading'}
              onClick={() => void loadCollections()}
            >
              {t.zotero.syncSettings.refreshCollections}
            </button>
          </div>
          {collectionsStatus === 'error' && collectionsError && (
            <AlertNotice
              tone="error"
              role="alert"
              compact
              title={
                collectionsError.userError
                  ? formatUserError(locale, collectionsError.userError)
                  : collectionsError.fallback
              }
            />
          )}
          {admission.syncCollectionKeys.length > 0 && (
            <div class="folio-chips">
              {admission.syncCollectionKeys.map((key) => {
                const matched = collectionsByKey.get(key);
                const label = matched
                  ? matched.displayPath
                  : t.zotero.syncSettings.unknownCollectionLabel(key);
                return (
                  <span key={key} class="folio-chip" data-collection-key={key}>
                    <span>{label}</span>
                    <button
                      type="button"
                      class="folio-chip-remove"
                      aria-label={t.zotero.syncSettings.removeCollectionAriaLabel(label)}
                      disabled={disabled}
                      onClick={() => removeCollectionKey(key)}
                    >
                      ×
                    </button>
                  </span>
                );
              })}
            </div>
          )}
        </div>
      </section>

      <section class="folio-group" aria-label={t.zotero.importSettings.sectionTitle}>
        <div class="folio-group-head">
          <span class="folio-group-title">{t.zotero.importSettings.sectionTitle}</span>
        </div>

        <div class="folio-item folio-item--stack">
          <div class="folio-cache-row">
            <div class="folio-row-text">
              <div class="folio-row-title">{t.zotero.importSettings.catalogCache}</div>
              {cacheSummary.isEmpty ? (
                <div class="folio-row-desc">{cacheSummary.label}</div>
              ) : (
                <div class="folio-cache-meta">
                  <span class="folio-cache-status">
                    {cacheSummary.dotClass && <span class={`folio-dot ${cacheSummary.dotClass}`} />}
                    <span>{cacheSummary.label}</span>
                  </span>
                  <span>·</span>
                  <span>{t.zotero.importSettings.docCount(cacheSummary.docCount)}</span>
                  {effectiveLastSyncedAt && (
                    <>
                      <span>·</span>
                      <span>
                        {t.zotero.importSettings.updatedAt(formatCacheTime(effectiveLastSyncedAt))}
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
                ? t.zotero.importSettings.rebuildingButton
                : cacheSummary.isEmpty
                  ? t.zotero.importSettings.buildCache
                  : t.zotero.importSettings.rebuildCache}
            </button>
          </div>

          {isRebuildingNow && (
            <AlertNotice
              tone="muted"
              role="status"
              compact
              title={cacheSummary.detail ?? t.zotero.importSettings.rebuildingFallback}
            />
          )}
          {!isRebuildingNow && rebuildState.status === 'error' && (
            <AlertNotice
              tone="error"
              role="alert"
              compact
              title={t.zotero.importSettings.rebuildError(rebuildState.detail)}
            />
          )}
          {!isRebuildingNow && rebuildState.status !== 'error' && cacheSummary.errorMessage && (
            <AlertNotice
              tone="error"
              role="alert"
              compact
              title={t.zotero.importSettings.cacheError(cacheSummary.errorMessage)}
            />
          )}
        </div>
      </section>

      <ZoteroLocalMigrationSection
        graphKey={graphKey}
        graphStatus={graphStatus}
        zoteroStage={zoteroStage}
        bindings={migration}
      />
    </div>
  );
}
