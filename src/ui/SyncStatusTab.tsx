import { useEffect, useState } from 'preact/hooks';
import { MIN_POLL_INTERVAL_MINUTES, type PerGraphLocalState } from '../config/local-config';
import type {
  DisabledReason,
  PluginLifecycleState,
  SyncReport,
  SyncRunPhase,
} from '../domain/types';
import type { TokenTestResult } from '../runtime/controller';

export interface SyncStatusTabProps {
  readonly lifecycle: PluginLifecycleState;
  readonly localState: PerGraphLocalState | null;
  readonly lastReport: SyncReport | null;
  readonly token: string;
  readonly autoSyncEnabled: boolean;
  readonly pollIntervalMinutes: number;
  readonly onTokenChange: (next: string) => void;
  readonly onAutoSyncChange: (next: boolean) => void;
  readonly onPollIntervalChange: (next: number) => void;
  readonly onTestToken: (token: string) => Promise<TokenTestResult>;
  readonly onTriggerSync: () => Promise<void>;
  readonly onCancelSync: () => void;
}

const DISABLED_REASON_COPY: Readonly<
  Record<DisabledReason, { readonly tone: 'info' | 'warning' | 'error'; readonly title: string; readonly detail: string }>
> = {
  fresh_install: {
    tone: 'info',
    title: '尚未初始化（当前对图谱零写入）',
    detail: '请填写 Readwise Access Token、调整入库规则与 Schema 绑定，然后点击底部「初始化并启用」。启用后不会立即强制拉取数据，方便您先在 Logseq 原生界面重命名或限定 Tag。',
  },
  device_join: {
    tone: 'info',
    title: '检测到图谱共享配置（新设备接入）',
    detail: '已从图谱专属配置页还原共享规则与映射（本机自动同步默认关闭）。请在本机填入 Readwise Access Token 后点击「验证 Token 并启用」。',
  },
  config_page_missing: {
    tone: 'error',
    title: '图谱专属配置页缺失',
    detail: '未在当前图谱找到插件专属配置页（可能已被误删）。为避免静默创建冲突默认项，同步已暂停；请核对规则与映射后点击底部「确认并重新保存配置」。',
  },
  token_missing: {
    tone: 'warning',
    title: '本机尚未配置 Readwise Access Token',
    detail: '请在下方填写本机 Access Token（仅存本机，绝不写入图谱），然后点击「验证 Token 并启用」。',
  },
  token_invalidated: {
    tone: 'error',
    title: 'Readwise Access Token 已失效（HTTP 401）',
    detail: '插件已自动停止后台轮询并保持现有图谱配置不变。请更新有效的 Access Token 后点击「验证 Token 并启用」。',
  },
  user_disabled: {
    tone: 'info',
    title: '本机已手动停用同步',
    detail: '图谱共享配置与历史游标已保留。需要恢复时请点击底部「验证 Token 并启用」。',
  },
  invalid_config: {
    tone: 'error',
    title: '图谱共享配置异常或校验未通过',
    detail: '图谱中的共享配置无法通过校验或格式损坏。请检查配置与映射后点击底部「确认并重新保存配置」。',
  },
};

const SYNC_PHASE_LABELS: Readonly<Record<SyncRunPhase, string>> = {
  checking_auth: '校验 Readwise Token',
  fetching_remote: '拉取 Readwise Reader 文档与高亮',
  hydrating_remote: '补全孤儿父实体与历史高亮',
  loading_snapshot: '读取 Logseq DB 图谱快照',
  reconciling: '计算差异与最小写入计划',
  applying_mutations: '写入 Logseq DB',
  finalizing: '保存本机同步游标',
};

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) {
    return '—';
  }
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) {
    return iso;
  }
  return new Date(timestamp).toLocaleString();
}

function formatDuration(startedAt: string, finishedAt: string): string {
  const ms = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt));
  if (!Number.isFinite(ms)) {
    return '—';
  }
  if (ms < 1000) {
    return `${ms} ms`;
  }
  return `${(ms / 1000).toFixed(2)} s`;
}

function formatReportStatus(status: SyncReport['status']): string {
  switch (status) {
    case 'success':
      return '同步完成';
    case 'partial_failure':
      return '部分文档失败';
    case 'failed':
      return '同步失败';
    case 'cancelled':
      return '已取消';
  }
}

export function SyncStatusTab(props: SyncStatusTabProps) {
  const {
    lifecycle,
    localState,
    lastReport,
    token,
    autoSyncEnabled,
    pollIntervalMinutes,
    onTokenChange,
    onAutoSyncChange,
    onPollIntervalChange,
    onTestToken,
    onTriggerSync,
    onCancelSync,
  } = props;

  const [showToken, setShowToken] = useState(false);
  const [tokenTest, setTokenTest] = useState<
    | { readonly status: 'idle' }
    | { readonly status: 'testing' }
    | { readonly status: 'ok' }
    | { readonly status: 'error'; readonly message: string }
  >({ status: 'idle' });
  const [errorsExpanded, setErrorsExpanded] = useState(false);

  useEffect(() => {
    setTokenTest({ status: 'idle' });
  }, [token, lifecycle.graphKey]);

  const handleTestClick = async () => {
    setTokenTest({ status: 'testing' });
    const result = await onTestToken(token);
    if (result.ok) {
      setTokenTest({ status: 'ok' });
    } else {
      setTokenTest({ status: 'error', message: result.message });
    }
  };

  const renderStatusBanner = () => {
    switch (lifecycle.status) {
      case 'booting':
        return (
          <div class="folio-banner folio-banner--info">
            <div class="folio-banner-title">正在检查当前图谱状态...</div>
          </div>
        );
      case 'unsupported_graph':
        return (
          <div class="folio-banner folio-banner--warning">
            <div class="folio-banner-title">当前图谱不受支持</div>
            <div>{lifecycle.reason}</div>
          </div>
        );
      case 'initializing':
        return (
          <div class="folio-banner folio-banner--info">
            <div class="folio-banner-title">正在初始化并保存配置...</div>
            <div>正在验证 Token、按需创建默认 Tag/属性并写入图谱专属配置页。</div>
          </div>
        );
      case 'disabled': {
        const copy = DISABLED_REASON_COPY[lifecycle.reason];
        return (
          <div class={`folio-banner folio-banner--${copy.tone}`}>
            <div class="folio-banner-title">{copy.title}</div>
            <div>{copy.detail}</div>
            {lifecycle.lastError && (
              <div class="folio-muted" style={{ marginTop: '6px' }}>
                详情（{lifecycle.lastError.code}）：{lifecycle.lastError.message}
              </div>
            )}
          </div>
        );
      }
      case 'enabled':
        return (
          <div class="folio-banner folio-banner--success">
            <div class="folio-banner-title">已启用同步</div>
            <div>
              {lifecycle.nextPollAt
                ? `下次自动轮询：${formatDateTime(lifecycle.nextPollAt)}`
                : '本机自动轮询已关闭，可通过「立即同步」或命令面板手动触发。'}
            </div>
          </div>
        );
      case 'syncing': {
        const { run } = lifecycle;
        const pct =
          run.totalDocs > 0
            ? Math.min(100, Math.round((run.processedDocs / run.totalDocs) * 100))
            : 15;
        return (
          <div class="folio-banner folio-banner--info">
            <div class="folio-card-header">
              <div class="folio-banner-title">
                正在同步（{SYNC_PHASE_LABELS[run.phase]}）
              </div>
              {run.totalDocs > 0 && (
                <span class="folio-muted">
                  进度：{run.processedDocs} / {run.totalDocs} 篇
                </span>
              )}
            </div>
            {run.detail && (
              <div class="folio-muted" style={{ marginTop: '4px' }}>
                {run.detail}
              </div>
            )}
            <div class="folio-progress-track" style={{ marginTop: '6px' }}>
              <div class="folio-progress-fill" style={{ width: `${pct}%` }} />
            </div>
          </div>
        );
      }
    }
  };

  const isUnsupported = lifecycle.status === 'unsupported_graph';
  const isBusy = lifecycle.status === 'initializing' || lifecycle.status === 'syncing';

  return (
    <>
      {renderStatusBanner()}

      <div class="folio-card">
        <div class="folio-card-header">
          <div>
            <h3 class="folio-card-title">手动同步控制</h3>
            <div class="folio-muted">
              统一增量同步入口（自动处理首次建库、增量拉取、容器自愈与 No-op 零冗余写入）
            </div>
          </div>
          <div class="folio-input-group">
            <button
              type="button"
              class="folio-btn folio-btn--primary"
              disabled={lifecycle.status !== 'enabled'}
              onClick={() => void onTriggerSync()}
            >
              立即同步
            </button>
            {lifecycle.status === 'syncing' && (
              <button
                type="button"
                class="folio-btn folio-btn--danger"
                disabled={!lifecycle.run.cancellable}
                onClick={onCancelSync}
              >
                取消同步
              </button>
            )}
          </div>
        </div>
        <div class="folio-muted">
          本机增量游标：
          <span class="folio-mono">
            {localState?.readwiseCursor.lastUpdatedAfter ?? '尚未建立（下次同步将执行全量扫描）'}
          </span>
          {localState?.readwiseCursor.lastSuccessAt && (
            <span> · 上次成功：{formatDateTime(localState.readwiseCursor.lastSuccessAt)}</span>
          )}
          {localState && localState.readwiseCursor.pendingRetryDocIds.length > 0 && (
            <span> · 待重试文档：{localState.readwiseCursor.pendingRetryDocIds.length} 篇</span>
          )}
        </div>
      </div>

      {lastReport && (
        <div class="folio-card">
          <div class="folio-card-header">
            <h3 class="folio-card-title">
              最近一次同步报告 · {formatReportStatus(lastReport.status)}
            </h3>
            <span class="folio-muted">
              耗时 {formatDuration(lastReport.startedAt, lastReport.finishedAt)} · 完成于{' '}
              {formatDateTime(lastReport.finishedAt)}
            </span>
          </div>

          <div class="folio-metrics-grid">
            <div class="folio-metric">
              <div class="folio-metric-label">新建 #Reference</div>
              <div class="folio-metric-value">{lastReport.createdPages}</div>
            </div>
            <div class="folio-metric">
              <div class="folio-metric-label">更新 #Reference</div>
              <div class="folio-metric-value">{lastReport.updatedPages}</div>
            </div>
            <div class="folio-metric">
              <div class="folio-metric-label">No-op 跳过</div>
              <div class="folio-metric-value">{lastReport.noOpDocs}</div>
            </div>
            <div class="folio-metric">
              <div class="folio-metric-label">新增 / 更新块</div>
              <div class="folio-metric-value">
                {lastReport.createdBlocks} / {lastReport.updatedBlocks}
              </div>
            </div>
            <div class="folio-metric">
              <div class="folio-metric-label">DB 写入次数</div>
              <div class="folio-metric-value">{lastReport.totalWriteCalls}</div>
            </div>
            <div class="folio-metric">
              <div class="folio-metric-label">失败文档</div>
              <div class="folio-metric-value">{lastReport.docErrors.length}</div>
            </div>
          </div>

          {lastReport.fatalError && (
            <div class="folio-banner folio-banner--error">
              <div class="folio-banner-title">错误（{lastReport.fatalError.code}）</div>
              <div>{lastReport.fatalError.message}</div>
            </div>
          )}

          {lastReport.warnings.length > 0 && (
            <div class="folio-banner folio-banner--warning">
              <div class="folio-banner-title">非阻塞提醒（{lastReport.warnings.length}）</div>
              <ul class="folio-error-list">
                {lastReport.warnings.map((warning, idx) => (
                  <li key={idx}>{warning}</li>
                ))}
              </ul>
            </div>
          )}

          {lastReport.docErrors.length > 0 && (
            <div>
              <button
                type="button"
                class="folio-btn folio-btn--sm"
                onClick={() => setErrorsExpanded((prev) => !prev)}
              >
                {errorsExpanded ? '收起' : '展开'}单篇文档错误明细（{lastReport.docErrors.length}）
              </button>
              {errorsExpanded && (
                <ul class="folio-error-list" style={{ marginTop: '8px' }}>
                  {lastReport.docErrors.map((err) => (
                    <li key={err.remoteDocId}>
                      <strong>{err.title ?? err.remoteDocId}</strong>（
                      <span class="folio-mono">{err.code}</span>）：{err.message}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      <div class="folio-card">
        <div>
          <h3 class="folio-card-title">本机凭据与自动轮询（按图谱独立隔离）</h3>
          <div class="folio-muted">
            仅保存在本机插件设置中，绝不会写入图谱配置页、页面属性或同步日志。
          </div>
        </div>

        <div class="folio-field">
          <label class="folio-label" for="folio-readwise-token">
            Readwise Access Token
          </label>
          <div class="folio-input-group">
            <input
              id="folio-readwise-token"
              type={showToken ? 'text' : 'password'}
              class="folio-input"
              placeholder="粘贴 Readwise Access Token（https://readwise.io/access_token）"
              autocomplete="off"
              disabled={isUnsupported || isBusy}
              value={token}
              onInput={(e) => onTokenChange((e.target as HTMLInputElement).value)}
            />
            <button
              type="button"
              class="folio-btn"
              disabled={isUnsupported}
              onClick={() => setShowToken((prev) => !prev)}
            >
              {showToken ? '隐藏' : '显示'}
            </button>
            <button
              type="button"
              class="folio-btn"
              disabled={isUnsupported || tokenTest.status === 'testing'}
              onClick={() => void handleTestClick()}
            >
              {tokenTest.status === 'testing' ? '测试中...' : '测试连接'}
            </button>
          </div>

          {tokenTest.status === 'ok' && (
            <div class="folio-banner folio-banner--success">连接验证通过（Readwise Token 有效）</div>
          )}
          {tokenTest.status === 'error' && (
            <div class="folio-banner folio-banner--error">连接验证失败：{tokenTest.message}</div>
          )}
        </div>

        <div class="folio-field-row">
          <div>
            <div class="folio-label">开启后台自动同步</div>
            <div class="folio-muted">
              {lifecycle.status === 'disabled' && lifecycle.reason === 'device_join'
                ? '新设备接入默认关闭自动同步，可按需开启。'
                : '开启后按设定周期后台增量轮询，无变更时对图谱执行 0 次写入。'}
            </div>
          </div>
          <label class="folio-switch">
            <input
              type="checkbox"
              aria-label="开启后台自动同步"
              disabled={isUnsupported || isBusy}
              checked={autoSyncEnabled}
              onChange={(e) => onAutoSyncChange((e.target as HTMLInputElement).checked)}
            />
            <span>{autoSyncEnabled ? '已开启' : '已关闭'}</span>
          </label>
        </div>

        <div class="folio-field-row">
          <div>
            <label class="folio-label" for="folio-poll-interval">
              自动同步周期（分钟）
            </label>
            <div class="folio-muted">最小 {MIN_POLL_INTERVAL_MINUTES} 分钟，默认 30 分钟</div>
          </div>
          <input
            id="folio-poll-interval"
            type="number"
            min={MIN_POLL_INTERVAL_MINUTES}
            step={1}
            class="folio-input folio-input--sm"
            disabled={isUnsupported || isBusy}
            value={pollIntervalMinutes}
            onInput={(e) => {
              const raw = Number((e.target as HTMLInputElement).value);
              onPollIntervalChange(Number.isFinite(raw) ? raw : MIN_POLL_INTERVAL_MINUTES);
            }}
          />
        </div>
      </div>
    </>
  );
}
