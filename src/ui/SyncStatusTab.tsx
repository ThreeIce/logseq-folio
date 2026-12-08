import type { PerGraphLocalState } from '../config/local-config';
import type {
  DisabledReason,
  ImportRunPhase,
  PluginLifecycleState,
  SyncReport,
  SyncRunPhase,
} from '../domain/types';

export interface SyncStatusTabProps {
  readonly lifecycle: PluginLifecycleState;
  readonly localState: PerGraphLocalState | null;
  readonly lastReport: SyncReport | null;
  readonly pollIntervalMinutes: number;
  readonly isBusy: boolean;
  readonly canInitialize: boolean;
  readonly initActionLabel: string;
  readonly onGoToReadwise: () => void;
  readonly onGoToSchema: () => void;
  readonly onInitialize: () => Promise<void>;
  readonly onTriggerSync: () => Promise<void>;
  readonly onEnableAutoSync: () => Promise<void>;
  readonly onDisableAutoSync: () => Promise<void>;
  readonly onCancelSync: () => void;
}

const DISABLED_REASON_COPY: Readonly<
  Record<
    DisabledReason,
    { readonly isError: boolean; readonly title: string; readonly detail: string }
  >
> = {
  fresh_install: {
    isError: false,
    title: '尚未初始化',
    detail: '当前对图谱零写入。请先在 Readwise 与 Schema 页完成配置，再执行初始化。',
  },
  device_join: {
    isError: false,
    title: '检测到图谱共享配置',
    detail: '已读取共享规则与映射。请在本机 Readwise 页填写 Access Token 后完成初始化。',
  },
  token_missing: {
    isError: false,
    title: '尚未配置 Readwise Access Token',
    detail: '请前往 Readwise 页填写本机 Access Token，再执行初始化。',
  },
  token_invalidated: {
    isError: true,
    title: 'Readwise Access Token 已失效',
    detail: '后台轮询已停止且现有图谱配置已保留。请前往 Readwise 页更新有效 Token 后重新初始化。',
  },
  user_disabled: {
    isError: false,
    title: '本机同步已停用',
    detail: '图谱共享配置与游标已保留。需要恢复时请验证 Token 并初始化。',
  },
  invalid_config: {
    isError: true,
    title: '图谱共享配置异常',
    detail: '共享配置校验未通过或格式损坏。请核对 Schema 映射与规则后重新保存。',
  },
};

const SYNC_PHASE_LABELS: Readonly<Record<SyncRunPhase, string>> = {
  checking_auth: '校验 Readwise Token',
  fetching_remote: '拉取 Readwise Reader 文档与高亮',
  hydrating_remote: '补全父文档与历史高亮',
  loading_snapshot: '读取 Logseq DB 图谱快照',
  reconciling: '计算差异与写入计划',
  applying_mutations: '写入 Logseq DB',
  finalizing: '保存本机同步游标',
};

const IMPORT_PHASE_LABELS: Readonly<Record<ImportRunPhase, string>> = {
  preempting_sync: '正在安全暂停后台同步',
  fetching_doc: '正在拉取最新文档与高亮',
  writing_graph: '正在写入 Logseq DB 图谱',
  inserting_ref: '正在光标处插入页面引用',
};

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) {
    return '—';
  }
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) {
    return iso;
  }
  const d = new Date(timestamp);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatReportStatus(status: SyncReport['status']): string {
  switch (status) {
    case 'success':
      return '完成';
    case 'partial_failure':
      return '部分失败';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '已取消';
  }
}

function formatReportSummary(report: SyncReport): string {
  const parts: string[] = [];
  if (report.createdPages > 0) {
    parts.push(`新增 ${report.createdPages} 篇`);
  }
  if (report.updatedPages > 0) {
    parts.push(`更新 ${report.updatedPages} 篇`);
  }
  if (report.docErrors.length > 0) {
    parts.push(`${report.docErrors.length} 篇失败`);
  }
  if (parts.length === 0) {
    return report.status === 'cancelled' ? '未写入变更' : '无新增或变更';
  }
  return parts.join('，');
}

export function SyncStatusTab(props: SyncStatusTabProps) {
  const {
    lifecycle,
    localState,
    lastReport,
    pollIntervalMinutes,
    isBusy,
    canInitialize,
    initActionLabel,
    onGoToReadwise,
    onGoToSchema,
    onInitialize,
    onTriggerSync,
    onEnableAutoSync,
    onDisableAutoSync,
    onCancelSync,
  } = props;

  if (lifecycle.status === 'booting') {
    return (
      <div class="folio-row">
        <div class="folio-row-text">
          <div class="folio-row-title">
            <span class="folio-dot folio-dot--idle" />
            <span>正在检测当前图谱...</span>
          </div>
        </div>
      </div>
    );
  }

  if (lifecycle.status === 'unsupported_graph') {
    return (
      <div class="folio-notice" role="alert">
        <div class="folio-notice-title">仅支持 Logseq DB 图谱</div>
        <div>{lifecycle.reason}</div>
      </div>
    );
  }

  if (lifecycle.status === 'initializing') {
    return (
      <div class="folio-row">
        <div class="folio-row-text">
          <div class="folio-row-title">
            <span class="folio-dot folio-dot--run" />
            <span>正在初始化...</span>
          </div>
          <div class="folio-row-desc">
            正在验证 Token、按需创建默认 Tag/属性并写入图谱专属配置页。
          </div>
        </div>
      </div>
    );
  }

  if (lifecycle.status === 'disabled') {
    const copy = DISABLED_REASON_COPY[lifecycle.reason];
    const hasError = copy.isError || lifecycle.lastError !== null;
    const handleGoToConfig =
      lifecycle.reason === 'invalid_config' ? onGoToSchema : onGoToReadwise;
    return (
      <div class="folio-row">
        <div class="folio-row-text">
          <div class="folio-row-title">
            <span class={`folio-dot ${hasError ? 'folio-dot--err' : 'folio-dot--idle'}`} />
            <span>{copy.title}</span>
          </div>
          <div class="folio-row-desc">{copy.detail}</div>
          {lifecycle.lastError && (
            <div class="folio-row-desc">
              {lifecycle.lastError.code}：{lifecycle.lastError.message}
            </div>
          )}
        </div>
        <div class="folio-row-actions">
          <button
            type="button"
            class="folio-btn"
            disabled={isBusy}
            onClick={handleGoToConfig}
          >
            前往配置
          </button>
          <button
            type="button"
            class="folio-btn folio-btn--primary"
            disabled={isBusy || !canInitialize}
            onClick={() => void onInitialize()}
          >
            {initActionLabel}
          </button>
        </div>
      </div>
    );
  }

  if (lifecycle.status === 'syncing') {
    const { run } = lifecycle;
    const pct =
      run.totalDocs > 0
        ? Math.min(100, Math.round((run.processedDocs / run.totalDocs) * 100))
        : 20;
    const progressDetail =
      run.detail ??
      (run.totalDocs > 0
        ? `${SYNC_PHASE_LABELS[run.phase]}（${run.processedDocs} / ${run.totalDocs}）`
        : SYNC_PHASE_LABELS[run.phase]);

    return (
      <div class="folio-row folio-row--stack">
        <div class="folio-row-head">
          <div class="folio-row-text">
            <div class="folio-row-title">
              <span class="folio-dot folio-dot--run" />
              <span>正在同步 Readwise Reader</span>
            </div>
            <div class="folio-row-desc">{progressDetail}</div>
          </div>
          <button
            type="button"
            class="folio-btn"
            disabled={!run.cancellable}
            onClick={onCancelSync}
          >
            取消
          </button>
        </div>
        <div class="folio-progress-track">
          <div class="folio-progress-fill" style={{ width: `${pct}%` }} />
        </div>
      </div>
    );
  }

  const isImporting = lifecycle.status === 'importing';
  const controlsDisabled = isBusy || isImporting;
  const nextPollAt = lifecycle.status === 'enabled' ? lifecycle.nextPollAt : null;
  const isAuto = localState?.autoSyncEnabled === true;
  const effectivePollMinutes = localState?.pollIntervalMinutes ?? pollIntervalMinutes;
  const hasReportError =
    lastReport !== null &&
    (lastReport.status === 'failed' ||
      lastReport.status === 'partial_failure' ||
      lastReport.docErrors.length > 0 ||
      lastReport.fatalError !== null);

  return (
    <>
      {isImporting && (
        <div class="folio-notice folio-import-banner" role="status">
          <div class="folio-row-title">
            <span class="folio-dot folio-dot--run" />
            <span>正在导入单篇文档</span>
            <span class="folio-badge folio-badge--run">单篇导入占用写通道</span>
          </div>
          <div class="folio-row-desc">
            《{lifecycle.activeImport.title}》 · {IMPORT_PHASE_LABELS[lifecycle.activeImport.phase]}
          </div>
        </div>
      )}

      {isAuto ? (
        <div class="folio-row">
          <div class="folio-row-text">
            <div class="folio-row-title">
              <span class={`folio-dot ${hasReportError ? 'folio-dot--err' : 'folio-dot--ok'}`} />
              <span>自动同步运行中</span>
            </div>
            <div class="folio-row-desc">
              每 {effectivePollMinutes} 分钟自动增量同步
              {nextPollAt ? ` · 下次同步 ${formatShortTime(nextPollAt)}` : ''}
            </div>
          </div>
          <div class="folio-row-actions">
            <button
              type="button"
              class="folio-btn folio-btn--danger"
              disabled={controlsDisabled}
              onClick={() => void onDisableAutoSync()}
            >
              停用自动同步
            </button>
            <button
              type="button"
              class="folio-btn folio-btn--primary"
              disabled={controlsDisabled}
              onClick={() => void onTriggerSync()}
            >
              立即同步
            </button>
          </div>
        </div>
      ) : (
        <div class="folio-row">
          <div class="folio-row-text">
            <div class="folio-row-title">
              <span class={`folio-dot ${hasReportError ? 'folio-dot--err' : 'folio-dot--idle'}`} />
              <span>已初始化 · 自动同步未启用</span>
            </div>
            <div class="folio-row-desc">
              启用自动同步后将立即执行一次同步，并按每 {effectivePollMinutes} 分钟增量轮询。
            </div>
          </div>
          <div class="folio-row-actions">
            <button
              type="button"
              class="folio-btn"
              disabled={controlsDisabled}
              onClick={() => void onTriggerSync()}
            >
              立即同步
            </button>
            <button
              type="button"
              class="folio-btn folio-btn--primary"
              disabled={controlsDisabled}
              onClick={() => void onEnableAutoSync()}
            >
              启用自动同步
            </button>
          </div>
        </div>
      )}

      {lastReport && (lastReport.fatalError !== null || lastReport.docErrors.length > 0) ? (
        <div class="folio-notice folio-notice--err" role="alert">
          <div>
            <strong>上次同步（{formatShortTime(lastReport.finishedAt)}）：</strong>
            {formatReportSummary(lastReport)}
          </div>
          {lastReport.fatalError && (
            <div class="folio-row-desc">
              {lastReport.fatalError.code}：{lastReport.fatalError.message}
            </div>
          )}
          {lastReport.docErrors.length > 0 && (
            <ul class="folio-err-list">
              {lastReport.docErrors.map((err) => (
                <li key={err.remoteDocId}>
                  <strong>{err.title ?? err.remoteDocId}</strong>：{err.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <div class="folio-row">
          <div class="folio-row-text">
            <div class="folio-row-title">上次同步</div>
            <div class="folio-row-desc">
              {lastReport
                ? `${formatShortTime(lastReport.finishedAt)} ${formatReportStatus(lastReport.status)} · ${formatReportSummary(lastReport)}`
                : localState?.readwiseCursor.lastSuccessAt
                  ? `${formatShortTime(localState.readwiseCursor.lastSuccessAt)} 完成`
                  : '尚未同步'}
            </div>
          </div>
        </div>
      )}

      {lastReport && lastReport.warnings.length > 0 && (
        <div class="folio-notice">
          <div class="folio-notice-title">提醒（{lastReport.warnings.length}）</div>
          <ul class="folio-err-list">
            {lastReport.warnings.map((warning, idx) => (
              <li key={idx}>{warning}</li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
