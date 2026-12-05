import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  createDefaultGraphConfig,
  type BindingTarget,
  type GraphSharedConfigV1,
  type ReadwiseAdmissionRules,
} from '../config/graph-config';
import {
  createDefaultGraphLocalState,
  MIN_POLL_INTERVAL_MINUTES,
} from '../config/local-config';
import { validateAndResolveConfig } from '../config/validator';
import { BUILTIN_CLASS_IDENTS, NODE_PROP_SLOTS, PROP_SPECS } from '../domain/schema-specs';
import type {
  NodePropSlot,
  PluginLifecycleState,
  PublicPropSlot,
  PublicTagSlot,
} from '../domain/types';
import type { ControllerSnapshot, PluginController } from '../runtime/controller';
import { BindingsTab } from './BindingsTab';
import { RulesTab } from './RulesTab';
import { SyncStatusTab } from './SyncStatusTab';
import './styles.css';

export type AppTab = 'sync' | 'rules' | 'bindings';

export interface AppProps {
  readonly controller: PluginController;
  readonly onClose?: () => void;
  readonly initialTab?: AppTab;
}

interface LocalPrefsDraft {
  readonly readwiseAccessToken: string;
  readonly autoSyncEnabled: boolean;
  readonly pollIntervalMinutes: number;
}

type ActionFeedback =
  | { readonly tone: 'success'; readonly message: string }
  | { readonly tone: 'error'; readonly message: string };

function isNodePropSlot(slot: PublicPropSlot): slot is NodePropSlot {
  return (NODE_PROP_SLOTS as readonly string[]).includes(slot);
}

function getHeaderStatusPill(lifecycle: PluginLifecycleState): {
  readonly className: string;
  readonly label: string;
} {
  switch (lifecycle.status) {
    case 'booting':
      return { className: 'folio-status-pill--disabled', label: '检测中' };
    case 'unsupported_graph':
      return { className: 'folio-status-pill--unsupported', label: '非 DB 图谱' };
    case 'initializing':
      return { className: 'folio-status-pill--syncing', label: '初始化中' };
    case 'syncing':
      return { className: 'folio-status-pill--syncing', label: '同步中' };
    case 'enabled':
      return { className: 'folio-status-pill--enabled', label: '已启用' };
    case 'disabled': {
      const isErrorReason =
        lifecycle.lastError !== null ||
        lifecycle.reason === 'token_invalidated' ||
        lifecycle.reason === 'config_page_missing' ||
        lifecycle.reason === 'invalid_config';
      return isErrorReason
        ? { className: 'folio-status-pill--error', label: '需要处理' }
        : { className: 'folio-status-pill--disabled', label: '未启用' };
    }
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
      return '同步进行中...';
    case 'enabled':
      return '保存配置';
    case 'disabled':
      switch (lifecycle.reason) {
        case 'fresh_install':
          return '初始化并启用';
        case 'config_page_missing':
        case 'invalid_config':
          return '确认并重新保存配置';
        case 'device_join':
        case 'token_missing':
        case 'token_invalidated':
        case 'user_disabled':
          return '验证 Token 并启用';
      }
  }
}

function extractLocalDraft(
  localState: ReturnType<PluginController['getSnapshot']>['localState'],
): LocalPrefsDraft {
  const base = localState ?? createDefaultGraphLocalState('fresh_init');
  return {
    readwiseAccessToken: base.readwiseAccessToken,
    autoSyncEnabled: base.autoSyncEnabled,
    pollIntervalMinutes: base.pollIntervalMinutes,
  };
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
  const [isUnlocked, setIsUnlocked] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isRefreshingSchema, setIsRefreshingSchema] = useState(false);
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
      setIsUnlocked(false);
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
  const requiresUnlockLock =
    snapshot.graphConfig !== null ||
    lifecycle.status === 'enabled' ||
    lifecycle.status === 'syncing';

  const statusPill = getHeaderStatusPill(lifecycle);
  const primaryLabel = getPrimaryActionLabel(lifecycle);
  const canSubmit =
    !isUnsupported &&
    !isBusy &&
    lifecycle.status !== 'booting' &&
    (validation === null || validation.ok);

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

  const handlePrimarySubmit = async () => {
    if (!canSubmit) {
      return;
    }
    setIsSubmitting(true);
    setFeedback(null);
    const localPrefs = {
      readwiseAccessToken: draftLocal.readwiseAccessToken,
      autoSyncEnabled: draftLocal.autoSyncEnabled,
      pollIntervalMinutes: Math.max(
        MIN_POLL_INTERVAL_MINUTES,
        Math.floor(draftLocal.pollIntervalMinutes || MIN_POLL_INTERVAL_MINUTES),
      ),
    };

    try {
      if (lifecycle.status === 'disabled') {
        const prevReason = lifecycle.reason;
        const result = await controller.initializeAndEnable(draftConfig, localPrefs);
        if (result.ok) {
          setDraftConfig(result.config);
          setIsConfigDirty(false);
          setIsLocalDirty(false);
          setIsUnlocked(false);
          setFeedback({
            tone: 'success',
            message:
              prevReason === 'fresh_install'
                ? '初始化并启用成功！尚未立即拉取数据，您可先在 Logseq 原生界面重命名默认 Tag/属性或配置原生 Tag 限定，随后点击「立即同步」或等待定时轮询。'
                : '配置与 Token 已验证并启用同步！可点击「立即同步」或等待定时轮询。',
          });
        } else {
          setFeedback({
            tone: 'error',
            message: result.error.message,
          });
        }
        return;
      }

      if (lifecycle.status === 'enabled') {
        const result = await controller.saveConfig(draftConfig, localPrefs);
        if (result.ok) {
          setDraftConfig(result.config);
          setIsConfigDirty(false);
          setIsLocalDirty(false);
          setIsUnlocked(false);
          setFeedback({
            tone: 'success',
            message:
              '配置已保存（不自动迁移历史数据，新绑定将在后续同步触达对应实体时按需应用）。',
          });
        } else {
          setFeedback({
            tone: 'error',
            message: result.error.message,
          });
        }
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDisable = async () => {
    setIsSubmitting(true);
    setFeedback(null);
    try {
      await controller.disableForCurrentGraph();
      setIsUnlocked(false);
      setFeedback({
        tone: 'success',
        message: '已停用本机同步（图谱共享配置与游标已保留）。',
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      class="folio-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose?.();
        }
      }}
    >
      <div class="folio-panel" role="dialog" aria-modal="true" aria-label="Logseq Folio 设置与同步">
        <header class="folio-header">
          <div class="folio-header-top">
            <div class="folio-title-group">
              <h2 class="folio-title">Logseq Folio</h2>
              {snapshot.graphKey && (
                <span class="folio-graph-badge" title={snapshot.graphKey}>
                  {snapshot.graphKey}
                </span>
              )}
            </div>
            <div class="folio-header-actions">
              <span class={`folio-status-pill ${statusPill.className}`}>{statusPill.label}</span>
              <button
                type="button"
                class="folio-close-btn"
                aria-label="关闭面板"
                onClick={() => onClose?.()}
              >
                ×
              </button>
            </div>
          </div>

          <nav class="folio-tabs" role="tablist" aria-label="Logseq Folio 功能标签页">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'sync'}
              class={`folio-tab ${activeTab === 'sync' ? 'folio-tab--active' : ''}`}
              onClick={() => setActiveTab('sync')}
            >
              同步与凭据
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'rules'}
              class={`folio-tab ${activeTab === 'rules' ? 'folio-tab--active' : ''}`}
              onClick={() => setActiveTab('rules')}
            >
              入库规则
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'bindings'}
              class={`folio-tab ${activeTab === 'bindings' ? 'folio-tab--active' : ''}`}
              onClick={() => setActiveTab('bindings')}
            >
              Tag 与属性映射
            </button>
          </nav>
        </header>

        <main class="folio-body">
          {isUnsupported && (
            <div class="folio-banner folio-banner--warning" role="alert">
              <div class="folio-banner-title">仅支持 Logseq DB 图谱</div>
              <div>
                Logseq Folio 依赖于 Logseq DB 的 Tag 继承与强类型属性 Schema，当前图谱不受支持。插件保持只读，不会执行任何写入。
              </div>
            </div>
          )}

          {activeTab === 'sync' && (
            <SyncStatusTab
              lifecycle={lifecycle}
              localState={snapshot.localState}
              lastReport={snapshot.lastReport}
              token={draftLocal.readwiseAccessToken}
              autoSyncEnabled={draftLocal.autoSyncEnabled}
              pollIntervalMinutes={draftLocal.pollIntervalMinutes}
              onTokenChange={(next) => {
                setIsLocalDirty(true);
                setDraftLocal((prev) => ({ ...prev, readwiseAccessToken: next }));
              }}
              onAutoSyncChange={(next) => {
                setIsLocalDirty(true);
                setDraftLocal((prev) => ({ ...prev, autoSyncEnabled: next }));
              }}
              onPollIntervalChange={(next) => {
                setIsLocalDirty(true);
                setDraftLocal((prev) => ({ ...prev, pollIntervalMinutes: next }));
              }}
              onTestToken={(token) => controller.testToken(token)}
              onTriggerSync={async () => {
                await controller.triggerSync('manual');
              }}
              onCancelSync={() => {
                controller.cancelSync();
              }}
            />
          )}

          {activeTab === 'rules' && (
            <RulesTab
              admission={draftConfig.sources.readwiseReader.admission}
              importReaderTags={draftConfig.features.importReaderTags}
              disabled={isUnsupported || isBusy}
              onAdmissionChange={handleAdmissionChange}
              onImportReaderTagsChange={handleImportReaderTagsChange}
            />
          )}

          {activeTab === 'bindings' && (
            <BindingsTab
              draftConfig={draftConfig}
              schemaCatalog={snapshot.schemaCatalog}
              requiresUnlockLock={requiresUnlockLock}
              isUnlocked={isUnlocked}
              disabled={isUnsupported || isBusy}
              isRefreshingSchema={isRefreshingSchema}
              onConfirmUnlock={() => setIsUnlocked(true)}
              onRefreshSchema={handleRefreshSchema}
              onTagBindingChange={handleTagBindingChange}
              onPropBindingChange={handlePropBindingChange}
              onMultiClassDefaultChange={handleMultiClassDefaultChange}
            />
          )}
        </main>

        <footer class="folio-footer">
          {validation && !validation.ok && (
            <div class="folio-banner folio-banner--error" role="alert">
              <div class="folio-banner-title">配置校验未通过（请修正后提交）</div>
              <ul class="folio-error-list">
                {validation.issues.map((issue, idx) => (
                  <li key={`${issue.code}-${issue.slot}-${idx}`}>{issue.message}</li>
                ))}
              </ul>
            </div>
          )}

          {feedback && (
            <div
              class={`folio-banner ${
                feedback.tone === 'success' ? 'folio-banner--success' : 'folio-banner--error'
              }`}
            >
              {feedback.message}
            </div>
          )}

          <div class="folio-footer-row">
            <div class="folio-footer-note">
              {lifecycle.status === 'disabled' && lifecycle.reason === 'fresh_install'
                ? '初始化启用后不会立即强制拉取数据，方便您先在 Logseq 原生界面重命名或限定 Tag。'
                : '图谱共享配置跨设备同步，Token 与同步游标仅保存在本机。'}
            </div>
            <div class="folio-footer-buttons">
              {lifecycle.status === 'enabled' && (
                <button
                  type="button"
                  class="folio-btn folio-btn--danger"
                  disabled={isBusy}
                  onClick={() => void handleDisable()}
                >
                  停用本机同步
                </button>
              )}
              {!isUnsupported && (
                <button
                  type="button"
                  class="folio-btn folio-btn--primary"
                  disabled={!canSubmit}
                  onClick={() => void handlePrimarySubmit()}
                >
                  {primaryLabel}
                </button>
              )}
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}
