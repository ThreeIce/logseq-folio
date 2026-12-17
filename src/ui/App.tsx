import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { CatalogFreshnessState } from '../catalog/types';
import {
  createDefaultGraphConfig,
  serializeGraphSharedConfig,
  type BindingTarget,
  type GraphSharedConfigV2,
  type ReadwiseAdmissionRules,
  type ReadwiseImportRules,
  type TitleSanitizationConfig,
} from '../config/graph-config';
import {
  createDefaultGraphLocalState,
  MIN_POLL_INTERVAL_MINUTES,
} from '../config/local-config';
import { validateAndResolveConfig } from '../config/validator';
import {
  BUILTIN_CLASS_IDENTS,
  NODE_PROP_SLOTS,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  TAG_SPECS,
} from '../domain/schema-specs';
import type {
  NodePropSlot,
  PluginLifecycleState,
  PublicPropSlot,
  PublicTagSlot,
  UserFacingError,
} from '../domain/types';
import type { ErrorDescriptor } from '../i18n/descriptors';
import {
  formatErrorDescriptor,
  formatUnsupportedGraphReason,
  formatUserError,
  formatValidationIssue,
  getMessages,
  type I18nDictionary,
} from '../i18n/dictionary';
import type { SupportedLocale } from '../i18n/locale';
import type {
  ControllerSnapshot,
  FolioController,
  SettingsTabId,
} from '../runtime/folio-controller';
import { I18nProvider, useI18n } from './i18n';
import { ReadwiseTab } from './ReadwiseTab';
import { SchemaTab } from './SchemaTab';
import { SyncStatusTab } from './SyncStatusTab';
import './styles.css';

export type AppTab = SettingsTabId;

export interface AppProps {
  readonly controller: FolioController;
  readonly onClose?: () => void;
  readonly initialTab?: AppTab;
  readonly onOpenExternalLink?: (url: string) => void;
}

interface LocalPrefsDraft {
  readonly readwiseAccessToken: string;
  readonly pollIntervalMinutes: number;
}

type ActionFeedback =
  | { readonly tone: 'success'; readonly kind: 'settings_saved' }
  | { readonly tone: 'error'; readonly error: UserFacingError }
  | { readonly tone: 'error'; readonly descriptor: ErrorDescriptor };

function formatActionFeedback(locale: SupportedLocale, feedback: ActionFeedback): string {
  if (feedback.tone === 'success') {
    switch (feedback.kind) {
      case 'settings_saved':
        return getMessages(locale).app.settingsSaved;
    }
  }
  if ('error' in feedback) {
    return formatUserError(locale, feedback.error);
  }
  return formatErrorDescriptor(locale, feedback.descriptor);
}

function isNodePropSlot(slot: PublicPropSlot): slot is NodePropSlot {
  return (NODE_PROP_SLOTS as readonly string[]).includes(slot);
}

function isCatalogActiveScan(kind: CatalogFreshnessState['kind']): boolean {
  return (
    kind === 'rebuilding' ||
    kind === 'cold_phase1_library' ||
    kind === 'cold_phase2_annotations' ||
    kind === 'cold_full_all' ||
    kind === 'expanding_feed'
  );
}

function areConfigsEqual(a: GraphSharedConfigV2, b: GraphSharedConfigV2): boolean {
  return (
    serializeGraphSharedConfig({ ...a, updatedAt: '' }) ===
    serializeGraphSharedConfig({ ...b, updatedAt: '' })
  );
}

function formatShortGraphName(graphKey: string | null, noGraphDetected: string): string {
  if (!graphKey) {
    return noGraphDetected;
  }
  const trimmed = graphKey.trim();
  const withoutPrefix = trimmed.replace(/^logseq_(?:db|local)_/i, '');
  const segments = withoutPrefix.split(/[\\/]/).filter((part) => part.length > 0);
  return segments[segments.length - 1] ?? withoutPrefix;
}

function getSidebarDotClass(snapshot: ControllerSnapshot): string {
  const { lifecycle, localState, lastReport } = snapshot;
  switch (lifecycle.status) {
    case 'booting':
      return 'folio-dot--idle';
    case 'unsupported_graph':
      return 'folio-dot--err';
    case 'initializing':
    case 'syncing':
    case 'importing':
      return 'folio-dot--run';
    case 'disabled': {
      const hasError =
        lifecycle.lastError !== null ||
        lifecycle.reason === 'token_invalidated' ||
        lifecycle.reason === 'invalid_config';
      return hasError ? 'folio-dot--err' : 'folio-dot--idle';
    }
    case 'enabled': {
      const hasReportError =
        lastReport !== null &&
        (lastReport.status === 'failed' ||
          lastReport.status === 'partial_failure' ||
          lastReport.docErrors.length > 0 ||
          lastReport.fatalError !== null);
      if (hasReportError) {
        return 'folio-dot--err';
      }
      return localState?.autoSyncEnabled ? 'folio-dot--ok' : 'folio-dot--idle';
    }
  }
}

function getDisabledPrimaryLabel(
  reason: Extract<PluginLifecycleState, { readonly status: 'disabled' }>['reason'],
  actions: I18nDictionary['app']['actions'],
): string {
  switch (reason) {
    case 'fresh_install':
      return actions.freshInstall;
    case 'invalid_config':
      return actions.invalidConfig;
    case 'device_join':
    case 'token_missing':
    case 'token_invalidated':
    case 'user_disabled':
      return actions.verifyTokenAndInit;
  }
}

function getPrimaryActionLabel(
  lifecycle: PluginLifecycleState,
  actions: I18nDictionary['app']['actions'],
): string {
  switch (lifecycle.status) {
    case 'booting':
      return actions.booting;
    case 'unsupported_graph':
      return actions.unsupportedGraph;
    case 'initializing':
      return actions.initializing;
    case 'syncing':
      return actions.syncing;
    case 'importing':
      return actions.importing;
    case 'enabled':
      return actions.saveSettings;
    case 'disabled':
      return getDisabledPrimaryLabel(lifecycle.reason, actions);
  }
}

function extractLocalDraft(
  localState: ControllerSnapshot['localState'],
): LocalPrefsDraft {
  const base = localState ?? createDefaultGraphLocalState('fresh_init');
  return {
    readwiseAccessToken: base.readwiseAccessToken,
    pollIntervalMinutes: base.pollIntervalMinutes,
  };
}

function canonicalBindingKey(target: BindingTarget, defaultIdent: string): string {
  if (target.mode === 'existing') {
    return `existing:${target.ident}`;
  }
  return `default:${target.resolvedIdent ?? defaultIdent}`;
}

function hasSchemaBindingChanges(
  baseline: GraphSharedConfigV2 | null,
  draft: GraphSharedConfigV2,
): boolean {
  if (!baseline) {
    return false;
  }
  for (const slot of PUBLIC_TAG_SLOTS) {
    const baseSlot = baseline.bindings.tags[slot];
    const draftSlot = draft.bindings.tags[slot];
    const defaultIdent = TAG_SPECS[slot].defaultIdent;
    if (
      baseSlot.enabled !== draftSlot.enabled ||
      canonicalBindingKey(baseSlot.target, defaultIdent) !==
        canonicalBindingKey(draftSlot.target, defaultIdent)
    ) {
      return true;
    }
  }
  for (const slot of PUBLIC_PROP_SLOTS) {
    const baseSlot = baseline.bindings.props[slot];
    const draftSlot = draft.bindings.props[slot];
    const defaultIdent = PROP_SPECS[slot].defaultIdent;
    if (
      baseSlot.enabled !== draftSlot.enabled ||
      canonicalBindingKey(baseSlot.target, defaultIdent) !==
        canonicalBindingKey(draftSlot.target, defaultIdent)
    ) {
      return true;
    }
  }
  return false;
}

export function App(props: AppProps) {
  const { controller, onClose, initialTab = 'sync', onOpenExternalLink } = props;
  const [snapshot, setSnapshot] = useState<ControllerSnapshot>(() => controller.getSnapshot());

  useEffect(() => {
    setSnapshot(controller.getSnapshot());
    return controller.subscribe(setSnapshot);
  }, [controller]);

  return (
    <I18nProvider locale={snapshot.locale}>
      <AppContent
        controller={controller}
        snapshot={snapshot}
        onClose={onClose}
        initialTab={initialTab}
        onOpenExternalLink={onOpenExternalLink}
      />
    </I18nProvider>
  );
}

function AppContent(props: {
  readonly controller: FolioController;
  readonly snapshot: ControllerSnapshot;
  readonly onClose?: () => void;
  readonly initialTab: AppTab;
  readonly onOpenExternalLink?: (url: string) => void;
}) {
  const { controller, snapshot, onClose, initialTab, onOpenExternalLink } = props;
  const { locale, t } = useI18n();

  const [activeTab, setActiveTab] = useState<AppTab>(initialTab);
  const [draftConfig, setDraftConfig] = useState<GraphSharedConfigV2>(
    () => (snapshot.graphConfig as GraphSharedConfigV2 | null) ?? createDefaultGraphConfig(),
  );
  const [draftLocal, setDraftLocal] = useState<LocalPrefsDraft>(() =>
    extractLocalDraft(snapshot.localState),
  );
  const [isConfigEdited, setIsConfigEdited] = useState(false);
  const [isLocalEdited, setIsLocalEdited] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isRefreshingSchema, setIsRefreshingSchema] = useState(false);
  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  const prevInitialTabRef = useRef<AppTab>(initialTab);
  const prevGraphKeyRef = useRef<string | null>(snapshot.graphKey);
  const prevGraphConfigRef = useRef<GraphSharedConfigV2 | null>(
    snapshot.graphConfig as GraphSharedConfigV2 | null,
  );
  const prevLocalStateRef = useRef(snapshot.localState);

  useLayoutEffect(() => {
    if (prevInitialTabRef.current !== initialTab) {
      prevInitialTabRef.current = initialTab;
      setActiveTab(initialTab);
      setSaveConfirmOpen(false);
      setFeedback(null);
    }
  }, [initialTab]);

  const graphConfigBaseline = snapshot.graphConfig as GraphSharedConfigV2 | null;

  const hasConfigChanges = useMemo(() => {
    if (graphConfigBaseline === null) {
      return isConfigEdited;
    }
    return !areConfigsEqual(graphConfigBaseline, draftConfig);
  }, [graphConfigBaseline, draftConfig, isConfigEdited]);

  const hasLocalChanges = useMemo(() => {
    if (snapshot.localState === null) {
      return isLocalEdited;
    }
    return (
      draftLocal.readwiseAccessToken !== snapshot.localState.readwiseAccessToken ||
      draftLocal.pollIntervalMinutes !== snapshot.localState.pollIntervalMinutes
    );
  }, [snapshot.localState, draftLocal, isLocalEdited]);

  const hasUnsavedChanges = hasConfigChanges || hasLocalChanges;

  useEffect(() => {
    if (prevGraphKeyRef.current !== snapshot.graphKey) {
      prevGraphKeyRef.current = snapshot.graphKey;
      prevGraphConfigRef.current = graphConfigBaseline;
      prevLocalStateRef.current = snapshot.localState;
      setDraftConfig(graphConfigBaseline ?? createDefaultGraphConfig());
      setDraftLocal(extractLocalDraft(snapshot.localState));
      setIsConfigEdited(false);
      setIsLocalEdited(false);
      setSaveConfirmOpen(false);
      setFeedback(null);
      return;
    }

    if (prevGraphConfigRef.current !== graphConfigBaseline) {
      prevGraphConfigRef.current = graphConfigBaseline;
      if (!hasConfigChanges && graphConfigBaseline !== null) {
        setDraftConfig(graphConfigBaseline);
      }
    }

    if (prevLocalStateRef.current !== snapshot.localState) {
      prevLocalStateRef.current = snapshot.localState;
      if (!hasLocalChanges && snapshot.localState !== null) {
        setDraftLocal(extractLocalDraft(snapshot.localState));
      }
    }
  }, [
    snapshot.graphKey,
    graphConfigBaseline,
    snapshot.localState,
    hasConfigChanges,
    hasLocalChanges,
  ]);

  useEffect(() => {
    if (saveConfirmOpen || !onClose) {
      return;
    }
    const handlePanelEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handlePanelEscape);
    return () => {
      document.removeEventListener('keydown', handlePanelEscape);
    };
  }, [saveConfirmOpen, onClose]);

  useEffect(() => {
    if (!saveConfirmOpen) {
      return;
    }
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setSaveConfirmOpen(false);
      }
    };
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, [saveConfirmOpen]);

  const validation = useMemo(() => {
    if (!snapshot.schemaCatalog) {
      return null;
    }
    return validateAndResolveConfig(draftConfig, snapshot.schemaCatalog, {
      allowPendingDefaults: true,
      allowMultiClassFallback: false,
    });
  }, [draftConfig, snapshot.schemaCatalog]);

  const pendingMultiClassCount = useMemo(() => {
    if (!snapshot.schemaCatalog) {
      return 0;
    }
    let count = 0;
    for (const slot of NODE_PROP_SLOTS) {
      const slotCfg = draftConfig.bindings.props[slot];
      if (!slotCfg.enabled) {
        continue;
      }
      const target = slotCfg.target;
      const targetIdent =
        target.mode === 'existing'
          ? target.ident
          : (target.resolvedIdent ?? PROP_SPECS[slot].defaultIdent);
      const schemaProp = snapshot.schemaCatalog.propertiesByIdent.get(targetIdent);
      if (!schemaProp) {
        continue;
      }
      const allowedBusinessTagIdents = Array.from(
        new Set(
          schemaProp.classes.filter((classIdent) => classIdent !== BUILTIN_CLASS_IDENTS.page),
        ),
      );
      if (allowedBusinessTagIdents.length < 2) {
        continue;
      }
      const selected = draftConfig.bindings.multiClassDefaultTagIdents[slot];
      if (!selected || !allowedBusinessTagIdents.includes(selected)) {
        count += 1;
      }
    }
    return count;
  }, [draftConfig, snapshot.schemaCatalog]);

  const { lifecycle } = snapshot;
  const isUnsupported = lifecycle.status === 'unsupported_graph';
  const isBusy =
    isSubmitting ||
    lifecycle.status === 'initializing' ||
    lifecycle.status === 'syncing' ||
    lifecycle.status === 'importing';
  const primaryLabel = getPrimaryActionLabel(lifecycle, t.app.actions);
  const canSubmit =
    !isUnsupported &&
    !isBusy &&
    lifecycle.status !== 'booting' &&
    (validation === null || validation.ok);
  const canRebuildCatalog =
    lifecycle.status === 'enabled' &&
    !isBusy &&
    draftLocal.readwiseAccessToken.trim().length > 0 &&
    (snapshot.localState?.readwiseAccessToken.trim().length ?? 0) > 0 &&
    !isCatalogActiveScan(snapshot.catalog.freshness.kind);

  const handleSelectTab = (nextTab: AppTab) => {
    setActiveTab(nextTab);
    setSaveConfirmOpen(false);
    setFeedback(null);
  };

  const handleRefreshSchema = async () => {
    setIsRefreshingSchema(true);
    try {
      await controller.refreshSchemaCatalog();
    } catch (error) {
      setFeedback({
        tone: 'error',
        descriptor: {
          kind: 'raw',
          detail: error instanceof Error ? error.message : String(error),
        },
      });
    } finally {
      setIsRefreshingSchema(false);
    }
  };

  const handleAdmissionChange = (nextAdmission: ReadwiseAdmissionRules) => {
    setIsConfigEdited(true);
    setDraftConfig((prev) => ({
      ...prev,
      sources: {
        ...prev.sources,
        readwiseReader: {
          ...prev.sources.readwiseReader,
          admission: nextAdmission,
        },
      },
    }));
  };

  const handleImportRulesChange = (nextImportRules: ReadwiseImportRules) => {
    setIsConfigEdited(true);
    setDraftConfig((prev) => ({
      ...prev,
      sources: {
        ...prev.sources,
        readwiseReader: {
          ...prev.sources.readwiseReader,
          importRules: nextImportRules,
        },
      },
    }));
  };

  const handleTitleSanitizationChange = (titleSanitization: TitleSanitizationConfig) => {
    setIsConfigEdited(true);
    setDraftConfig((prev) => ({
      ...prev,
      titleSanitization,
    }));
  };

  const handleTagEnabledChange = (slot: PublicTagSlot, enabled: boolean) => {
    setIsConfigEdited(true);
    setDraftConfig((prev) => ({
      ...prev,
      bindings: {
        ...prev.bindings,
        tags: {
          ...prev.bindings.tags,
          [slot]: {
            ...prev.bindings.tags[slot],
            enabled,
          },
        },
      },
    }));
  };

  const handlePropEnabledChange = (slot: PublicPropSlot, enabled: boolean) => {
    setIsConfigEdited(true);
    setDraftConfig((prev) => ({
      ...prev,
      bindings: {
        ...prev.bindings,
        props: {
          ...prev.bindings.props,
          [slot]: {
            ...prev.bindings.props[slot],
            enabled,
          },
        },
      },
    }));
  };

  const handleTagBindingChange = (slot: PublicTagSlot, target: BindingTarget) => {
    setIsConfigEdited(true);
    setDraftConfig((prev) => ({
      ...prev,
      bindings: {
        ...prev.bindings,
        tags: {
          ...prev.bindings.tags,
          [slot]: {
            ...prev.bindings.tags[slot],
            target,
          },
        },
      },
    }));
  };

  const handlePropBindingChange = (slot: PublicPropSlot, target: BindingTarget) => {
    setIsConfigEdited(true);
    setDraftConfig((prev) => {
      let nextMultiClass = prev.bindings.multiClassDefaultTagIdents;
      if (isNodePropSlot(slot)) {
        const currentDefault = prev.bindings.multiClassDefaultTagIdents[slot];
        if (currentDefault !== undefined) {
          const targetIdent =
            target.mode === 'existing'
              ? target.ident
              : (target.resolvedIdent ?? PROP_SPECS[slot].defaultIdent);
          const allowed = targetIdent
            ? snapshot.schemaCatalog?.propertiesByIdent
                .get(targetIdent)
                ?.classes.filter((c) => c !== BUILTIN_CLASS_IDENTS.page) ?? []
            : [];
          if (!allowed.includes(currentDefault)) {
            const copy = { ...prev.bindings.multiClassDefaultTagIdents };
            delete copy[slot];
            nextMultiClass = copy;
          }
        }
      }
      return {
        ...prev,
        bindings: {
          ...prev.bindings,
          props: {
            ...prev.bindings.props,
            [slot]: {
              ...prev.bindings.props[slot],
              target,
            },
          },
          multiClassDefaultTagIdents: nextMultiClass,
        },
      };
    });
  };

  const handleMultiClassDefaultChange = (slot: NodePropSlot, tagIdent: string | null) => {
    setIsConfigEdited(true);
    setDraftConfig((prev) => {
      const next = { ...prev.bindings.multiClassDefaultTagIdents };
      if (tagIdent === null) {
        delete next[slot];
      } else {
        next[slot] = tagIdent;
      }
      return {
        ...prev,
        bindings: {
          ...prev.bindings,
          multiClassDefaultTagIdents: next,
        },
      };
    });
  };

  const buildLocalPrefsPayload = () => ({
    readwiseAccessToken: draftLocal.readwiseAccessToken,
    pollIntervalMinutes: Math.max(
      MIN_POLL_INTERVAL_MINUTES,
      Math.floor(draftLocal.pollIntervalMinutes || MIN_POLL_INTERVAL_MINUTES),
    ),
  });

  const executeInitialize = async () => {
    if (!canSubmit || lifecycle.status !== 'disabled') {
      return;
    }
    if (
      lifecycle.reason === 'fresh_install' &&
      draftLocal.readwiseAccessToken.trim().length === 0
    ) {
      setActiveTab('readwise');
      setFeedback({
        tone: 'error',
        descriptor: { kind: 'token_required_before_init' },
      });
      return;
    }

    setIsSubmitting(true);
    setFeedback(null);
    try {
      const result = await controller.initializeAndEnable(draftConfig, buildLocalPrefsPayload());
      if (result.ok) {
        setDraftConfig(result.config);
        setIsConfigEdited(false);
        setIsLocalEdited(false);
        setActiveTab('sync');
      } else {
        setFeedback({
          tone: 'error',
          error: result.error,
        });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const executeSave = async () => {
    if (!canSubmit || lifecycle.status !== 'enabled') {
      return;
    }
    setIsSubmitting(true);
    setSaveConfirmOpen(false);
    setFeedback(null);
    try {
      const result = await controller.saveConfig(draftConfig, buildLocalPrefsPayload());
      if (result.ok) {
        setDraftConfig(result.config);
        setIsConfigEdited(false);
        setIsLocalEdited(false);
        setFeedback({
          tone: 'success',
          kind: 'settings_saved',
        });
      } else {
        setFeedback({
          tone: 'error',
          error: result.error,
        });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handlePrimarySubmit = async () => {
    if (!canSubmit) {
      return;
    }
    if (lifecycle.status === 'disabled') {
      await executeInitialize();
      return;
    }
    if (lifecycle.status === 'enabled') {
      if (hasSchemaBindingChanges(graphConfigBaseline, draftConfig)) {
        setSaveConfirmOpen(true);
        return;
      }
      await executeSave();
    }
  };

  const handleEnableAutoSync = async () => {
    setIsSubmitting(true);
    setFeedback(null);
    try {
      await controller.enableAutoSync();
    } catch (error) {
      setFeedback({
        tone: 'error',
        descriptor: {
          kind: 'raw',
          detail: error instanceof Error ? error.message : String(error),
        },
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDisableAutoSync = async () => {
    setIsSubmitting(true);
    setFeedback(null);
    try {
      await controller.disableAutoSync();
    } catch (error) {
      setFeedback({
        tone: 'error',
        descriptor: {
          kind: 'raw',
          detail: error instanceof Error ? error.message : String(error),
        },
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleTriggerSync = async () => {
    setFeedback(null);
    await controller.triggerSync('manual');
  };

  const showFooter = activeTab !== 'sync' && !isUnsupported;
  const hasValidationErrors = !isUnsupported && validation !== null && !validation.ok;
  const shortGraphName = formatShortGraphName(snapshot.graphKey, t.app.noGraphDetected);
  const sidebarDotClass = getSidebarDotClass(snapshot);
  const footerMetaParts: string[] = [];
  if (activeTab === 'schema' && pendingMultiClassCount > 0) {
    footerMetaParts.push(t.app.pendingDefaultTags(pendingMultiClassCount));
  }
  if (lifecycle.status === 'enabled' && hasUnsavedChanges) {
    footerMetaParts.push(t.app.unsavedChanges);
  }
  const footerMetaText = footerMetaParts.join(t.app.footerMetaSeparator);

  return (
    <div
      class="folio-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose?.();
        }
      }}
    >
      <div class="folio-shell" role="dialog" aria-modal="true" aria-label={t.app.dialogAriaLabel}>
        <aside class="folio-sidebar">
          <div>
            <div class="folio-sidebar-brand">Logseq Folio</div>
            <nav class="folio-sidebar-nav" aria-label={t.app.navAriaLabel}>
              <button
                type="button"
                class="folio-nav-item"
                aria-current={activeTab === 'sync' ? 'page' : undefined}
                onClick={() => handleSelectTab('sync')}
              >
                {t.app.tabs.sync}
              </button>
              <button
                type="button"
                class="folio-nav-item"
                aria-current={activeTab === 'readwise' ? 'page' : undefined}
                onClick={() => handleSelectTab('readwise')}
              >
                {t.app.tabs.readwise}
              </button>
              <button
                type="button"
                class="folio-nav-item"
                aria-current={activeTab === 'schema' ? 'page' : undefined}
                onClick={() => handleSelectTab('schema')}
              >
                {t.app.tabs.schema}
              </button>
            </nav>
          </div>
          <div class="folio-sidebar-graph" title={snapshot.graphKey ?? shortGraphName}>
            <span class={`folio-dot ${sidebarDotClass}`} />
            <span class="folio-sidebar-graph-name">{shortGraphName}</span>
          </div>
        </aside>

        <div class="folio-main-col">
          <header class="folio-pane-header">
            <div class="folio-pane-title">{t.app.tabs[activeTab]}</div>
            <div class="folio-pane-header-right">
              {activeTab === 'schema' && (
                <button
                  type="button"
                  class="folio-btn folio-btn--sm"
                  disabled={isUnsupported || isBusy || isRefreshingSchema}
                  onClick={() => void handleRefreshSchema()}
                >
                  {isRefreshingSchema ? t.app.refreshingSchema : t.app.refreshSchema}
                </button>
              )}
              <button
                type="button"
                class="folio-close-btn"
                aria-label={t.app.closePanel}
                onClick={() => onClose?.()}
              >
                ×
              </button>
            </div>
          </header>

          <main class="folio-content">
            {isUnsupported && activeTab !== 'sync' && (
              <div class="folio-notice" role="alert">
                <div class="folio-notice-title">{t.app.unsupportedGraphTitle}</div>
                <div>{formatUnsupportedGraphReason(locale, lifecycle.reason)}</div>
              </div>
            )}

            {activeTab === 'sync' && (
              <SyncStatusTab
                lifecycle={lifecycle}
                localState={snapshot.localState}
                lastReport={snapshot.lastReport}
                pollIntervalMinutes={draftLocal.pollIntervalMinutes}
                isBusy={isBusy}
                canInitialize={canSubmit}
                initActionLabel={primaryLabel}
                onGoToReadwise={() => handleSelectTab('readwise')}
                onGoToSchema={() => handleSelectTab('schema')}
                onInitialize={executeInitialize}
                onTriggerSync={handleTriggerSync}
                onEnableAutoSync={handleEnableAutoSync}
                onDisableAutoSync={handleDisableAutoSync}
                onCancelSync={() => {
                  controller.cancelSync();
                }}
              />
            )}

            {activeTab === 'readwise' && (
              <ReadwiseTab
                graphKey={snapshot.graphKey}
                token={draftLocal.readwiseAccessToken}
                pollIntervalMinutes={draftLocal.pollIntervalMinutes}
                admission={draftConfig.sources.readwiseReader.admission}
                importRules={draftConfig.sources.readwiseReader.importRules}
                catalog={snapshot.catalog}
                disabled={isUnsupported || isBusy}
                canRebuildCatalog={canRebuildCatalog}
                onTokenChange={(next) => {
                  setIsLocalEdited(true);
                  setDraftLocal((prev) => ({ ...prev, readwiseAccessToken: next }));
                }}
                onPollIntervalChange={(next) => {
                  setIsLocalEdited(true);
                  setDraftLocal((prev) => ({ ...prev, pollIntervalMinutes: next }));
                }}
                onTestToken={(token) => controller.testToken(token)}
                onAdmissionChange={handleAdmissionChange}
                onImportRulesChange={handleImportRulesChange}
                onRebuildCatalogCache={() => controller.rebuildCatalogCache()}
                onOpenExternalLink={onOpenExternalLink}
              />
            )}

            {activeTab === 'schema' && (
              <SchemaTab
                draftConfig={draftConfig}
                schemaCatalog={snapshot.schemaCatalog}
                disabled={isUnsupported || isBusy}
                onTitleSanitizationChange={handleTitleSanitizationChange}
                onTagEnabledChange={handleTagEnabledChange}
                onPropEnabledChange={handlePropEnabledChange}
                onTagBindingChange={handleTagBindingChange}
                onPropBindingChange={handlePropBindingChange}
                onMultiClassDefaultChange={handleMultiClassDefaultChange}
              />
            )}
          </main>

          {(hasValidationErrors || feedback !== null) && (
            <div class="folio-alerts">
              {hasValidationErrors && validation && !validation.ok && (
                <div class="folio-notice folio-notice--err" role="alert">
                  <div class="folio-notice-title">{t.app.validationFailedTitle}</div>
                  <ul class="folio-err-list">
                    {validation.issues.map((issue, idx) => (
                      <li key={`${issue.code}-${issue.slot}-${idx}`}>
                        {formatValidationIssue(locale, issue)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {feedback && (
                <div
                  class={`folio-notice ${
                    feedback.tone === 'success' ? 'folio-notice--ok' : 'folio-notice--err'
                  }`}
                  role={feedback.tone === 'error' ? 'alert' : 'status'}
                >
                  {formatActionFeedback(locale, feedback)}
                </div>
              )}
            </div>
          )}

          {showFooter && (
            <footer class="folio-footer" data-dirty={hasUnsavedChanges ? 'true' : 'false'}>
              <span class="folio-footer-meta" role="status">
                {footerMetaText}
              </span>
              <button
                type="button"
                class="folio-btn folio-btn--primary"
                disabled={!canSubmit}
                onClick={() => void handlePrimarySubmit()}
              >
                {primaryLabel}
              </button>
            </footer>
          )}

          {saveConfirmOpen && (
            <div
              class="folio-confirm-overlay"
              role="alertdialog"
              aria-modal="true"
              aria-label={t.app.saveConfirm.ariaLabel}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setSaveConfirmOpen(false);
                }
              }}
            >
              <div class="folio-confirm-dialog">
                <div class="folio-confirm-title">{t.app.saveConfirm.title}</div>
                <div class="folio-confirm-body">{t.app.saveConfirm.body}</div>
                <div class="folio-confirm-actions">
                  <button
                    type="button"
                    class="folio-btn"
                    onClick={() => setSaveConfirmOpen(false)}
                  >
                    {t.app.saveConfirm.cancel}
                  </button>
                  <button
                    type="button"
                    class="folio-btn folio-btn--primary"
                    disabled={isSubmitting}
                    onClick={() => void executeSave()}
                  >
                    {t.app.saveConfirm.confirm}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
