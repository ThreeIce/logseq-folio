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
} from '../domain/types';
import type {
  ControllerSnapshot,
  PluginController,
  SettingsTabId,
} from '../runtime/controller';
import { ReadwiseTab } from './ReadwiseTab';
import { SchemaTab } from './SchemaTab';
import { SyncStatusTab } from './SyncStatusTab';
import './styles.css';

export type AppTab = SettingsTabId;

const TAB_TITLES: Readonly<Record<AppTab, string>> = {
  sync: '同步状态',
  readwise: 'Readwise',
  schema: 'Schema',
};

export interface AppProps {
  readonly controller: PluginController;
  readonly onClose?: () => void;
  readonly initialTab?: AppTab;
}

interface LocalPrefsDraft {
  readonly readwiseAccessToken: string;
  readonly pollIntervalMinutes: number;
}

type ActionFeedback =
  | { readonly tone: 'success'; readonly message: string }
  | { readonly tone: 'error'; readonly message: string };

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

function formatShortGraphName(graphKey: string | null): string {
  if (!graphKey) {
    return '未检测到图谱';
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
): string {
  switch (reason) {
    case 'fresh_install':
      return '初始化';
    case 'invalid_config':
      return '确认并重新保存配置';
    case 'device_join':
    case 'token_missing':
    case 'token_invalidated':
    case 'user_disabled':
      return '验证 Token 并初始化';
  }
}

function getPrimaryActionLabel(lifecycle: PluginLifecycleState): string {
  switch (lifecycle.status) {
    case 'booting':
      return '正在检测图谱...';
    case 'unsupported_graph':
      return '当前图谱不支持';
    case 'initializing':
      return '正在初始化...';
    case 'syncing':
      return '同步中...';
    case 'importing':
      return '导入中...';
    case 'enabled':
      return '保存设置';
    case 'disabled':
      return getDisabledPrimaryLabel(lifecycle.reason);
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
  const { controller, onClose, initialTab = 'sync' } = props;
  const [snapshot, setSnapshot] = useState<ControllerSnapshot>(() => controller.getSnapshot());

  useEffect(() => {
    setSnapshot(controller.getSnapshot());
    return controller.subscribe(setSnapshot);
  }, [controller]);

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
  const primaryLabel = getPrimaryActionLabel(lifecycle);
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
        message: error instanceof Error ? error.message : String(error),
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
        message: '请先填写 Readwise Access Token 后再执行初始化。',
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
          message: result.error.message,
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
          message: '设置已保存。',
        });
      } else {
        setFeedback({
          tone: 'error',
          message: result.error.message,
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
        message: error instanceof Error ? error.message : String(error),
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
        message: error instanceof Error ? error.message : String(error),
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
  const shortGraphName = formatShortGraphName(snapshot.graphKey);
  const sidebarDotClass = getSidebarDotClass(snapshot);
  const footerMetaParts: string[] = [];
  if (activeTab === 'schema' && pendingMultiClassCount > 0) {
    footerMetaParts.push(`${pendingMultiClassCount} 项待选新建节点默认 Tag`);
  }
  if (lifecycle.status === 'enabled' && hasUnsavedChanges) {
    footerMetaParts.push('有未保存更改');
  }
  const footerMetaText = footerMetaParts.join(' · ');

  return (
    <div
      class="folio-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose?.();
        }
      }}
    >
      <div class="folio-shell" role="dialog" aria-modal="true" aria-label="Logseq Folio 设置与同步">
        <aside class="folio-sidebar">
          <div>
            <div class="folio-sidebar-brand">Logseq Folio</div>
            <nav class="folio-sidebar-nav" aria-label="Logseq Folio 导航">
              <button
                type="button"
                class="folio-nav-item"
                aria-current={activeTab === 'sync' ? 'page' : undefined}
                onClick={() => handleSelectTab('sync')}
              >
                同步状态
              </button>
              <button
                type="button"
                class="folio-nav-item"
                aria-current={activeTab === 'readwise' ? 'page' : undefined}
                onClick={() => handleSelectTab('readwise')}
              >
                Readwise
              </button>
              <button
                type="button"
                class="folio-nav-item"
                aria-current={activeTab === 'schema' ? 'page' : undefined}
                onClick={() => handleSelectTab('schema')}
              >
                Schema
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
            <div class="folio-pane-title">{TAB_TITLES[activeTab]}</div>
            <div class="folio-pane-header-right">
              {activeTab === 'schema' && (
                <button
                  type="button"
                  class="folio-btn folio-btn--sm"
                  disabled={isUnsupported || isBusy || isRefreshingSchema}
                  onClick={() => void handleRefreshSchema()}
                >
                  {isRefreshingSchema ? '刷新中...' : '刷新 Schema'}
                </button>
              )}
              <button
                type="button"
                class="folio-close-btn"
                aria-label="关闭面板"
                onClick={() => onClose?.()}
              >
                ×
              </button>
            </div>
          </header>

          <main class="folio-content">
            {isUnsupported && activeTab !== 'sync' && (
              <div class="folio-notice" role="alert">
                <div class="folio-notice-title">仅支持 Logseq DB 图谱</div>
                <div>{lifecycle.reason}</div>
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
                  <div class="folio-notice-title">配置校验未通过</div>
                  <ul class="folio-err-list">
                    {validation.issues.map((issue, idx) => (
                      <li key={`${issue.code}-${issue.slot}-${idx}`}>{issue.message}</li>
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
                  {feedback.message}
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
              aria-label="确认修改 Schema 映射或启停状态"
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setSaveConfirmOpen(false);
                }
              }}
            >
              <div class="folio-confirm-dialog">
                <div class="folio-confirm-title">确认修改 Schema 映射或启停状态？</div>
                <div class="folio-confirm-body">
                  本次变更仅影响后续同步与导入，不会迁移或清理历史页面上的旧 Tag 与旧属性。
                </div>
                <div class="folio-confirm-actions">
                  <button
                    type="button"
                    class="folio-btn"
                    onClick={() => setSaveConfirmOpen(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    class="folio-btn folio-btn--primary"
                    disabled={isSubmitting}
                    onClick={() => void executeSave()}
                  >
                    确认保存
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
