import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  createDefaultGraphConfig,
  type BindingTarget,
  type GraphSharedConfigV1,
  type ReadwiseAdmissionRules,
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
import type { ControllerSnapshot, PluginController } from '../runtime/controller';
import { BindingsTab } from './BindingsTab';
import { ConnectionTab } from './ConnectionTab';
import { RulesTab } from './RulesTab';
import { SyncStatusTab } from './SyncStatusTab';
import './styles.css';

export type AppTab = 'sync' | 'conn' | 'rules' | 'bindings';

const TAB_TITLES: Readonly<Record<AppTab, string>> = {
  sync: '同步状态',
  conn: '连接与轮询',
  rules: '入库规则',
  bindings: 'Tag 与属性映射',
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
      return 'folio-dot--run';
    case 'disabled': {
      const hasError =
        lifecycle.lastError !== null ||
        lifecycle.reason === 'token_invalidated' ||
        lifecycle.reason === 'config_page_missing' ||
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
    case 'config_page_missing':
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
  baseline: GraphSharedConfigV1 | null,
  draft: GraphSharedConfigV1,
): boolean {
  if (!baseline) {
    return false;
  }
  for (const slot of PUBLIC_TAG_SLOTS) {
    const defaultIdent = TAG_SPECS[slot].defaultIdent;
    if (
      canonicalBindingKey(baseline.bindings.tags[slot], defaultIdent) !==
      canonicalBindingKey(draft.bindings.tags[slot], defaultIdent)
    ) {
      return true;
    }
  }
  for (const slot of PUBLIC_PROP_SLOTS) {
    const defaultIdent = PROP_SPECS[slot].defaultIdent;
    if (
      canonicalBindingKey(baseline.bindings.props[slot], defaultIdent) !==
      canonicalBindingKey(draft.bindings.props[slot], defaultIdent)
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
  const [draftConfig, setDraftConfig] = useState<GraphSharedConfigV1>(
    () => snapshot.graphConfig ?? createDefaultGraphConfig(),
  );
  const [draftLocal, setDraftLocal] = useState<LocalPrefsDraft>(() =>
    extractLocalDraft(snapshot.localState),
  );
  const [isConfigDirty, setIsConfigDirty] = useState(false);
  const [isLocalDirty, setIsLocalDirty] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isRefreshingSchema, setIsRefreshingSchema] = useState(false);
  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  const prevGraphKeyRef = useRef<string | null>(snapshot.graphKey);
  const prevGraphConfigRef = useRef<GraphSharedConfigV1 | null>(snapshot.graphConfig);
  const prevLocalStateRef = useRef(snapshot.localState);

  useEffect(() => {
    if (prevGraphKeyRef.current !== snapshot.graphKey) {
      prevGraphKeyRef.current = snapshot.graphKey;
      prevGraphConfigRef.current = snapshot.graphConfig;
      prevLocalStateRef.current = snapshot.localState;
      setDraftConfig(snapshot.graphConfig ?? createDefaultGraphConfig());
      setDraftLocal(extractLocalDraft(snapshot.localState));
      setIsConfigDirty(false);
      setIsLocalDirty(false);
      setSaveConfirmOpen(false);
      setFeedback(null);
      return;
    }

    if (prevGraphConfigRef.current !== snapshot.graphConfig) {
      prevGraphConfigRef.current = snapshot.graphConfig;
      if (!isConfigDirty && snapshot.graphConfig !== null) {
        setDraftConfig(snapshot.graphConfig);
      }
    }

    if (prevLocalStateRef.current !== snapshot.localState) {
      prevLocalStateRef.current = snapshot.localState;
      if (!isLocalDirty && snapshot.localState !== null) {
        setDraftLocal(extractLocalDraft(snapshot.localState));
      }
    }
  }, [snapshot.graphKey, snapshot.graphConfig, snapshot.localState, isConfigDirty, isLocalDirty]);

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

  const { lifecycle } = snapshot;
  const isUnsupported = lifecycle.status === 'unsupported_graph';
  const isBusy =
    isSubmitting || lifecycle.status === 'initializing' || lifecycle.status === 'syncing';
  const primaryLabel = getPrimaryActionLabel(lifecycle);
  const canSubmit =
    !isUnsupported &&
    !isBusy &&
    lifecycle.status !== 'booting' &&
    (validation === null || validation.ok);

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
    setIsConfigDirty(true);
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

  const handleImportReaderTagsChange = (importReaderTags: boolean) => {
    setIsConfigDirty(true);
    setDraftConfig((prev) => ({
      ...prev,
      features: {
        ...prev.features,
        importReaderTags,
      },
    }));
  };

  const handleTitleSanitizationChange = (titleSanitization: TitleSanitizationConfig) => {
    setIsConfigDirty(true);
    setDraftConfig((prev) => ({
      ...prev,
      titleSanitization,
    }));
  };

  const handleTagBindingChange = (slot: PublicTagSlot, target: BindingTarget) => {
    setIsConfigDirty(true);
    setDraftConfig((prev) => ({
      ...prev,
      bindings: {
        ...prev.bindings,
        tags: {
          ...prev.bindings.tags,
          [slot]: target,
        },
      },
    }));
  };

  const handlePropBindingChange = (slot: PublicPropSlot, target: BindingTarget) => {
    setIsConfigDirty(true);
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
            [slot]: target,
          },
          multiClassDefaultTagIdents: nextMultiClass,
        },
      };
    });
  };

  const handleMultiClassDefaultChange = (slot: NodePropSlot, tagIdent: string | null) => {
    setIsConfigDirty(true);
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
      setActiveTab('conn');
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
        setIsConfigDirty(false);
        setIsLocalDirty(false);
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
        setIsConfigDirty(false);
        setIsLocalDirty(false);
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
      if (hasSchemaBindingChanges(snapshot.graphConfig, draftConfig)) {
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
                aria-current={activeTab === 'conn' ? 'page' : undefined}
                onClick={() => handleSelectTab('conn')}
              >
                连接与轮询
              </button>
              <button
                type="button"
                class="folio-nav-item"
                aria-current={activeTab === 'rules' ? 'page' : undefined}
                onClick={() => handleSelectTab('rules')}
              >
                入库规则
              </button>
              <button
                type="button"
                class="folio-nav-item"
                aria-current={activeTab === 'bindings' ? 'page' : undefined}
                onClick={() => handleSelectTab('bindings')}
              >
                Tag 与属性映射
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
            <button
              type="button"
              class="folio-close-btn"
              aria-label="关闭面板"
              onClick={() => onClose?.()}
            >
              ×
            </button>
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
                onGoToConnection={() => handleSelectTab('conn')}
                onInitialize={executeInitialize}
                onTriggerSync={handleTriggerSync}
                onEnableAutoSync={handleEnableAutoSync}
                onDisableAutoSync={handleDisableAutoSync}
                onCancelSync={() => {
                  controller.cancelSync();
                }}
              />
            )}

            {activeTab === 'conn' && (
              <ConnectionTab
                graphKey={snapshot.graphKey}
                token={draftLocal.readwiseAccessToken}
                pollIntervalMinutes={draftLocal.pollIntervalMinutes}
                disabled={isUnsupported || isBusy}
                onTokenChange={(next) => {
                  setIsLocalDirty(true);
                  setDraftLocal((prev) => ({ ...prev, readwiseAccessToken: next }));
                }}
                onPollIntervalChange={(next) => {
                  setIsLocalDirty(true);
                  setDraftLocal((prev) => ({ ...prev, pollIntervalMinutes: next }));
                }}
                onTestToken={(token) => controller.testToken(token)}
              />
            )}

            {activeTab === 'rules' && (
              <RulesTab
                admission={draftConfig.sources.readwiseReader.admission}
                importReaderTags={draftConfig.features.importReaderTags}
                titleSanitization={draftConfig.titleSanitization}
                disabled={isUnsupported || isBusy}
                onAdmissionChange={handleAdmissionChange}
                onImportReaderTagsChange={handleImportReaderTagsChange}
                onTitleSanitizationChange={handleTitleSanitizationChange}
              />
            )}

            {activeTab === 'bindings' && (
              <BindingsTab
                draftConfig={draftConfig}
                schemaCatalog={snapshot.schemaCatalog}
                disabled={isUnsupported || isBusy}
                isRefreshingSchema={isRefreshingSchema}
                onRefreshSchema={handleRefreshSchema}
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
            <footer class="folio-footer">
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
              aria-label="确认保存映射修改"
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setSaveConfirmOpen(false);
                }
              }}
            >
              <div class="folio-confirm-dialog">
                <div class="folio-confirm-title">确认修改 Tag 或属性映射？</div>
                <div class="folio-confirm-body">
                  保存后不会迁移历史页面，也不会删除旧页面上的原 Tag 或属性。新映射仅在后续同步触达对应文章时按需补齐。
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
