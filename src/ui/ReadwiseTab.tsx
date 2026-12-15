import { useEffect, useState } from 'preact/hooks';
import type { CatalogFreshnessState, CatalogSnapshotView } from '../catalog/types';
import type {
  ReadwiseAdmissionRules,
  ReadwiseImportRules,
} from '../config/graph-config';
import { MIN_POLL_INTERVAL_MINUTES } from '../config/local-config';
import type { TokenTestResult } from '../runtime/controller';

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
): CacheStatusSummary {
  switch (freshness.kind) {
    case 'empty':
      return {
        dotClass: null,
        label: '未建立',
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
        label: '正在拉取...',
        detail: freshness.detail,
        docCount: Math.max(entryCount, freshness.loadedCount),
        isEmpty: false,
        isActiveScan: true,
        isRebuilding: false,
        errorMessage: null,
      };
    case 'refreshing_incremental':
      return {
        dotClass: 'folio-dot--run',
        label: '正在增量刷新...',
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
        label: '正在重建...',
        detail: freshness.detail,
        docCount: freshness.loadedCount,
        isEmpty: false,
        isActiveScan: true,
        isRebuilding: true,
        errorMessage: null,
      };
    case 'ready':
      return {
        dotClass: freshness.lastError ? 'folio-dot--err' : 'folio-dot--ok',
        label: freshness.completeness === 'complete' ? '已就绪' : '部分就绪',
        detail:
          freshness.completeness === 'phase1_library_only'
            ? '已完成主体目录拉取，下次打开选择框时将自动补全带批注条目。'
            : null,
        docCount: Math.max(entryCount, freshness.loadedCount),
        isEmpty: false,
        isActiveScan: false,
        isRebuilding: false,
        errorMessage: freshness.lastError?.message ?? null,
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
  } = props;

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
    | { readonly status: 'error'; readonly message: string }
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
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const cacheSummary = summarizeCatalogFreshness(catalog.freshness, catalog.entries.length);
  const isRebuildingNow = cacheSummary.isRebuilding || rebuildState.status === 'running';
  const rebuildButtonDisabled =
    disabled || !canRebuildCatalog || cacheSummary.isActiveScan || isRebuildingNow;
  const effectiveLastSyncedAt =
    catalog.freshness.kind === 'ready'
      ? (catalog.freshness.lastSyncedAt ?? catalog.lastSyncedAt)
      : catalog.lastSyncedAt;
  const scopeLabel = catalog.includesPureFeed ? '包含纯 Feed' : '不含纯 Feed';

  return (
    <div class="folio-groups">
      <section class="folio-group" aria-label="连接">
        <div class="folio-group-head">
          <span class="folio-group-title">连接</span>
        </div>

        <div class="folio-item folio-item--stack">
          <div class="folio-row-text">
            <label class="folio-row-title" for="folio-readwise-token">
              Readwise Access Token
            </label>
            <div class="folio-row-desc">
              仅保存在本机，按图谱独立，绝不写入图谱页面或日志。
            </div>
          </div>
          <div class="folio-input-row">
            <input
              id="folio-readwise-token"
              type={showToken ? 'text' : 'password'}
              class="folio-input"
              placeholder="粘贴 Readwise Access Token"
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
              {showToken ? '隐藏' : '显示'}
            </button>
            <button
              type="button"
              class="folio-btn"
              disabled={disabled || tokenTest.status === 'testing'}
              onClick={() => void handleTestClick()}
            >
              {tokenTest.status === 'testing' ? '测试中...' : '测试连接'}
            </button>
          </div>

          {tokenTest.status === 'ok' && (
            <div class="folio-notice folio-notice--ok">连接验证通过（Readwise Token 有效）</div>
          )}
          {tokenTest.status === 'error' && (
            <div class="folio-notice folio-notice--err">连接验证失败：{tokenTest.message}</div>
          )}
        </div>
      </section>

      <section class="folio-group" aria-label="同步设置">
        <div class="folio-group-head">
          <span class="folio-group-title">同步设置</span>
        </div>

        <div class="folio-item">
          <div class="folio-row-text">
            <label class="folio-row-title" for="folio-poll-interval">
              自动同步间隔（分钟）
            </label>
            <div class="folio-row-desc">最小 {MIN_POLL_INTERVAL_MINUTES} 分钟，默认 30 分钟。</div>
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
            <div class="folio-row-title">排除纯 Feed 信息流</div>
            <div class="folio-row-desc">
              跳过无高亮且无文档笔记的 Feed 条目（避免被 RSS 自动标签带入，并加速首次全量扫描）；含高亮或文档笔记的 Feed 仍按下方规则同步。
            </div>
          </div>
          <FlatSwitch
            label="排除纯 Feed 信息流"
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
            <div class="folio-row-title">含 Highlight 的文章</div>
            <div class="folio-row-desc">文档包含至少一条高亮时自动同步。</div>
          </div>
          <FlatSwitch
            label="含 Highlight 的文章"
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
            <div class="folio-row-title">含 Document Note 的文章</div>
            <div class="folio-row-desc">文档包含非空文档笔记时自动同步。</div>
          </div>
          <FlatSwitch
            label="含 Document Note 的文章"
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
              指定同步标签
            </label>
            <div class="folio-row-desc">
              带有以下任意 Reader 标签的文章也会同步（不区分大小写）。
            </div>
          </div>
          <div class="folio-input-row">
            <input
              id="folio-sync-tag-input"
              type="text"
              class="folio-input"
              placeholder="输入标签名，例如 logseq"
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
              添加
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
                    aria-label={`移除同步标签 ${tag}`}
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

      <section class="folio-group" aria-label="导入设置">
        <div class="folio-group-head">
          <span class="folio-group-title">导入设置</span>
        </div>

        <div class="folio-item">
          <div class="folio-row-text">
            <div class="folio-row-title">包含纯 Feed 信息流</div>
            <div class="folio-row-desc">
              关闭时，纯 Feed 条目不会纳入本机 Catalog Cache 与 /import from readwise 搜索范围（含高亮或非空 Document Note 的 Feed 文档仍可搜索与导入），且不影响上方 Sync Scope。
            </div>
          </div>
          <FlatSwitch
            label="包含纯 Feed 信息流"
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
              <div class="folio-row-title">本机 Catalog Cache</div>
              {cacheSummary.isEmpty ? (
                <div class="folio-row-desc">{cacheSummary.label}</div>
              ) : (
                <div class="folio-cache-meta">
                  <span class="folio-cache-status">
                    {cacheSummary.dotClass && <span class={`folio-dot ${cacheSummary.dotClass}`} />}
                    <span>{cacheSummary.label}</span>
                  </span>
                  <span>·</span>
                  <span>{cacheSummary.docCount} 篇</span>
                  <span>·</span>
                  <span>{scopeLabel}</span>
                  {effectiveLastSyncedAt && (
                    <>
                      <span>·</span>
                      <span>{formatCacheTime(effectiveLastSyncedAt)} 刷新</span>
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
              {isRebuildingNow ? '重建中...' : cacheSummary.isEmpty ? '建立本地缓存' : '重建本地缓存'}
            </button>
          </div>

          {isRebuildingNow && (
            <div class="folio-notice" role="status">
              {cacheSummary.detail ?? '正在全量重获取 Readwise 目录缓存...'}
            </div>
          )}
          {!isRebuildingNow && rebuildState.status === 'error' && (
            <div class="folio-notice folio-notice--err" role="alert">
              重建本地缓存失败：{rebuildState.message}
            </div>
          )}
          {!isRebuildingNow && rebuildState.status !== 'error' && cacheSummary.errorMessage && (
            <div class="folio-notice folio-notice--err" role="alert">
              缓存更新异常：{cacheSummary.errorMessage}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
