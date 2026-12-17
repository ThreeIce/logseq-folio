import type { PerGraphLocalState } from '../config/local-config';
import type {
  DisabledReason,
  PluginLifecycleState,
  SyncReport,
} from '../domain/types';
import {
  formatProgress,
  formatSyncWarning,
  formatUnsupportedGraphReason,
  formatUserError,
  type I18nDictionary,
} from '../i18n/dictionary';
import { useI18n } from './i18n';
import { getProgressResumeAtMs, useCountdownNow } from './useCountdownNow';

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

function isErrorDisabledReason(reason: DisabledReason): boolean {
  return reason === 'token_invalidated' || reason === 'invalid_config';
}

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

function formatReportSummary(
  report: SyncReport,
  summary: I18nDictionary['syncStatus']['reportSummary'],
): string {
  const parts: string[] = [];
  if (report.createdPages > 0) {
    parts.push(summary.created(report.createdPages));
  }
  if (report.updatedPages > 0) {
    parts.push(summary.updated(report.updatedPages));
  }
  if (report.docErrors.length > 0) {
    parts.push(summary.failed(report.docErrors.length));
  }
  if (parts.length === 0) {
    return report.status === 'cancelled' ? summary.cancelledEmpty : summary.empty;
  }
  return parts.join(summary.separator);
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
  const { locale, t } = useI18n();
  const countdownNowMs = useCountdownNow(
    lifecycle.status === 'syncing' ? getProgressResumeAtMs(lifecycle.run.detail) : null,
  );

  if (lifecycle.status === 'booting') {
    return (
      <div class="folio-row">
        <div class="folio-row-text">
          <div class="folio-row-title">
            <span class="folio-dot folio-dot--idle" />
            <span>{t.syncStatus.booting}</span>
          </div>
        </div>
      </div>
    );
  }

  if (lifecycle.status === 'unsupported_graph') {
    return (
      <div class="folio-notice" role="alert">
        <div class="folio-notice-title">{t.app.unsupportedGraphTitle}</div>
        <div>{formatUnsupportedGraphReason(locale, lifecycle.reason)}</div>
      </div>
    );
  }

  if (lifecycle.status === 'initializing') {
    return (
      <div class="folio-row">
        <div class="folio-row-text">
          <div class="folio-row-title">
            <span class="folio-dot folio-dot--run" />
            <span>{t.syncStatus.initializingTitle}</span>
          </div>
          <div class="folio-row-desc">{t.syncStatus.initializingDesc}</div>
        </div>
      </div>
    );
  }

  if (lifecycle.status === 'disabled') {
    const copy = t.syncStatus.disabledReasons[lifecycle.reason];
    const hasError = isErrorDisabledReason(lifecycle.reason) || lifecycle.lastError !== null;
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
              {lifecycle.lastError.code}
              {t.syncStatus.codeMessageSeparator}
              {formatUserError(locale, lifecycle.lastError)}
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
            {t.syncStatus.configureButton}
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
    const phaseLabel = t.syncStatus.syncPhases[run.phase];
    const progressDetail = run.detail
      ? formatProgress(locale, run.detail, countdownNowMs)
      : run.totalDocs > 0
        ? t.syncStatus.syncingProgressWithCount(phaseLabel, run.processedDocs, run.totalDocs)
        : phaseLabel;

    return (
      <div class="folio-row folio-row--stack">
        <div class="folio-row-head">
          <div class="folio-row-text">
            <div class="folio-row-title">
              <span class="folio-dot folio-dot--run" />
              <span>{t.syncStatus.syncingTitle}</span>
            </div>
            <div class="folio-row-desc">{progressDetail}</div>
          </div>
          <button
            type="button"
            class="folio-btn"
            disabled={!run.cancellable}
            onClick={onCancelSync}
          >
            {t.syncStatus.cancelButton}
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
            <span>{t.syncStatus.importingTitle}</span>
            <span class="folio-badge folio-badge--run">{t.syncStatus.importingBadge}</span>
          </div>
          <div class="folio-row-desc">
            {t.syncStatus.importingDetail(
              lifecycle.activeImport.title,
              t.syncStatus.importPhases[lifecycle.activeImport.phase],
            )}
          </div>
        </div>
      )}

      {isAuto ? (
        <div class="folio-row">
          <div class="folio-row-text">
            <div class="folio-row-title">
              <span class={`folio-dot ${hasReportError ? 'folio-dot--err' : 'folio-dot--ok'}`} />
              <span>{t.syncStatus.autoSyncActiveTitle}</span>
            </div>
            <div class="folio-row-desc">
              {t.syncStatus.autoSyncActiveDesc(effectivePollMinutes)}
              {nextPollAt ? t.syncStatus.nextSyncSuffix(formatShortTime(nextPollAt)) : ''}
            </div>
          </div>
          <div class="folio-row-actions">
            <button
              type="button"
              class="folio-btn folio-btn--danger"
              disabled={controlsDisabled}
              onClick={() => void onDisableAutoSync()}
            >
              {t.syncStatus.pauseAutoSync}
            </button>
            <button
              type="button"
              class="folio-btn folio-btn--primary"
              disabled={controlsDisabled}
              onClick={() => void onTriggerSync()}
            >
              {t.syncStatus.syncNow}
            </button>
          </div>
        </div>
      ) : (
        <div class="folio-row">
          <div class="folio-row-text">
            <div class="folio-row-title">
              <span class={`folio-dot ${hasReportError ? 'folio-dot--err' : 'folio-dot--idle'}`} />
              <span>{t.syncStatus.autoSyncPausedTitle}</span>
            </div>
            <div class="folio-row-desc">
              {t.syncStatus.autoSyncPausedDesc(effectivePollMinutes)}
            </div>
          </div>
          <div class="folio-row-actions">
            <button
              type="button"
              class="folio-btn"
              disabled={controlsDisabled}
              onClick={() => void onTriggerSync()}
            >
              {t.syncStatus.syncNow}
            </button>
            <button
              type="button"
              class="folio-btn folio-btn--primary"
              disabled={controlsDisabled}
              onClick={() => void onEnableAutoSync()}
            >
              {t.syncStatus.enableAutoSync}
            </button>
          </div>
        </div>
      )}

      {lastReport && (lastReport.fatalError !== null || lastReport.docErrors.length > 0) ? (
        <div class="folio-notice folio-notice--err" role="alert">
          <div>
            <strong>{t.syncStatus.lastSyncErrorPrefix(formatShortTime(lastReport.finishedAt))}</strong>
            {formatReportSummary(lastReport, t.syncStatus.reportSummary)}
          </div>
          {lastReport.fatalError && (
            <div class="folio-row-desc">
              {lastReport.fatalError.code}
              {t.syncStatus.codeMessageSeparator}
              {formatUserError(locale, lastReport.fatalError)}
            </div>
          )}
          {lastReport.docErrors.length > 0 && (
            <ul class="folio-err-list">
              {lastReport.docErrors.map((err) => (
                <li key={err.remoteDocId}>
                  <strong>{err.title ?? err.remoteDocId}</strong>
                  {t.syncStatus.codeMessageSeparator}
                  {err.rawMessage}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <div class="folio-row">
          <div class="folio-row-text">
            <div class="folio-row-title">{t.syncStatus.lastSyncTitle}</div>
            <div class="folio-row-desc">
              {lastReport
                ? t.syncStatus.lastSyncSummaryLine(
                    formatShortTime(lastReport.finishedAt),
                    t.syncStatus.reportStatuses[lastReport.status],
                    formatReportSummary(lastReport, t.syncStatus.reportSummary),
                  )
                : localState?.readwiseCursor.lastSuccessAt
                  ? t.syncStatus.lastSyncCompletedAt(
                      formatShortTime(localState.readwiseCursor.lastSuccessAt),
                    )
                  : t.syncStatus.neverSynced}
            </div>
          </div>
        </div>
      )}

      {lastReport && lastReport.warnings.length > 0 && (
        <div class="folio-notice">
          <div class="folio-notice-title">
            {t.syncStatus.warningsTitle(lastReport.warnings.length)}
          </div>
          <ul class="folio-err-list">
            {lastReport.warnings.map((warning, idx) => (
              <li key={idx}>{formatSyncWarning(locale, warning)}</li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
