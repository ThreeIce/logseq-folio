import {
  DEFAULT_POLL_INTERVAL_MINUTES,
  type PerGraphLocalState,
} from '../config/local-config';
import type { SourceSchemaReadiness, SourceSchemaReadinessMap } from '../config/validator';
import {
  SOURCE_IDS,
  type GraphLifecycleState,
  type SourceId,
  type SourceLifecycleState,
  type SyncReport,
} from '../domain/types';
import { SOURCE_ERROR_CODES } from '../i18n/descriptors';
import {
  formatProgress,
  formatSourceStatus,
  formatSyncWarning,
  formatUnsupportedGraphReason,
  formatUserError,
  type I18nDictionary,
} from '../i18n/dictionary';
import { AlertNotice } from './AlertNotice';
import {
  countDuplicateConflicts,
  DuplicateConflictList,
  mergeDuplicateConflicts,
} from './DuplicateConflictList';
import { useI18n } from './i18n';
import type { OpenNodeRefHandler } from './node-navigation';
import { FlatSwitch } from './source-controls';
import { getProgressResumeAtMs, useCountdownNow } from './useCountdownNow';

export interface SyncStatusTabProps {
  readonly graph: GraphLifecycleState;
  readonly sources: Readonly<Record<SourceId, SourceLifecycleState>>;
  readonly sourceSchemaReadiness?: SourceSchemaReadinessMap;
  readonly localState: PerGraphLocalState | null;
  readonly isBusy: boolean;
  readonly onGoToSource: (sourceId: SourceId) => void;
  readonly onGoToSchema: () => void;
  readonly onTriggerSync: (sourceId: SourceId) => Promise<void>;
  readonly onEnableAutoSync: (sourceId: SourceId) => Promise<void>;
  readonly onDisableAutoSync: (sourceId: SourceId) => Promise<void>;
  readonly onCancelSync: (sourceId: SourceId) => void;
  readonly onOpenNodeRef?: OpenNodeRefHandler;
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
  counts: { readonly nonDupErrorCount: number; readonly duplicateCount: number },
): string {
  const parts: string[] = [];
  if (report.createdPages > 0) {
    parts.push(summary.created(report.createdPages));
  }
  if (report.updatedPages > 0) {
    parts.push(summary.updated(report.updatedPages));
  }
  if (counts.nonDupErrorCount > 0) {
    parts.push(summary.failed(counts.nonDupErrorCount));
  }
  if (counts.duplicateCount > 0) {
    parts.push(summary.skippedDuplicate(counts.duplicateCount));
  }
  if (parts.length === 0) {
    if (report.fatalError !== null) {
      return '';
    }
    return report.status === 'cancelled' ? summary.cancelledEmpty : summary.empty;
  }
  return parts.join(summary.separator);
}

function SourceStatusSection(props: {
  readonly sourceId: SourceId;
  readonly source: SourceLifecycleState;
  readonly readiness?: SourceSchemaReadiness;
  readonly localState: PerGraphLocalState | null;
  readonly isBusy: boolean;
  readonly onGoToSource: (sourceId: SourceId) => void;
  readonly onTriggerSync: (sourceId: SourceId) => Promise<void>;
  readonly onEnableAutoSync: (sourceId: SourceId) => Promise<void>;
  readonly onDisableAutoSync: (sourceId: SourceId) => Promise<void>;
  readonly onCancelSync: (sourceId: SourceId) => void;
  readonly onOpenNodeRef?: OpenNodeRefHandler;
}) {
  const {
    sourceId,
    source,
    readiness,
    localState,
    isBusy,
    onGoToSource,
    onTriggerSync,
    onEnableAutoSync,
    onDisableAutoSync,
    onCancelSync,
    onOpenNodeRef,
  } = props;
  const { locale, t } = useI18n();
  const countdownNowMs = useCountdownNow(
    source.status === 'syncing' ? getProgressResumeAtMs(source.run.detail) : null,
  );
  const sourceLabel = t.syncStatus.sources[sourceId];
  const statusLabel = formatSourceStatus(locale, source.status);

  if (source.status === 'disconnected') {
    const isTokenInvalidated = source.reason === 'token_invalidated';
    const hasError = isTokenInvalidated || source.lastError !== null;
    const hasCredentials =
      localState !== null &&
      (sourceId === 'zotero'
        ? localState.sources.zotero.apiKey.trim().length > 0
        : localState.sources['readwise-reader'].accessToken.trim().length > 0);
    let desc: string;
    switch (source.reason) {
      case 'token_invalidated':
        desc = t.syncStatus.disconnectedTokenInvalidatedDesc(sourceLabel);
        break;
      case 'schema_uninitialized': {
        const hasSchemaIssues =
          source.lastError !== null ||
          (readiness?.status === 'unready' && readiness.issues.length > 0);
        desc = hasSchemaIssues
          ? t.syncStatus.disconnectedSchemaInvalidDesc(sourceLabel)
          : hasCredentials
            ? t.syncStatus.disconnectedSchemaPendingDesc(sourceLabel)
            : t.syncStatus.disconnectedSchemaUninitializedDesc(sourceLabel);
        break;
      }
      case 'disabled':
        desc = hasCredentials
          ? t.syncStatus.disconnectedDisabledDesc(sourceLabel)
          : t.syncStatus.disconnectedNotConfiguredDesc(sourceLabel);
        break;
      case 'shared_schema_paused':
        desc = t.syncStatus.disconnectedSharedSchemaPausedDesc(sourceLabel);
        break;
    }

    return (
      <section class="folio-group" data-source-id={sourceId} aria-label={sourceLabel}>
        <div class="folio-group-head folio-source-head">
          <span class="folio-group-title">{sourceLabel}</span>
        </div>
        <div class="folio-item">
          <div class="folio-row-text">
            <div class="folio-row-title">
              <span class={`folio-dot ${hasError ? 'folio-dot--err' : 'folio-dot--idle'}`} />
              <span>{t.syncStatus.disconnected}</span>
            </div>
            <div class="folio-row-desc">{desc}</div>
            {source.lastError && (
              <div class="folio-row-desc">
                {source.lastError.code}
                {t.syncStatus.codeMessageSeparator}
                {formatUserError(locale, source.lastError)}
              </div>
            )}
          </div>
          <div class="folio-row-actions">
            <button
              type="button"
              class="folio-btn"
              disabled={isBusy}
              onClick={() => onGoToSource(sourceId)}
            >
              {t.syncStatus.configureSource}
            </button>
          </div>
        </div>
      </section>
    );
  }

  const sourceLocal = localState?.sources[sourceId];
  const isAuto = sourceLocal?.autoSyncEnabled === true;
  const effectivePollMinutes = sourceLocal?.pollIntervalMinutes ?? DEFAULT_POLL_INTERVAL_MINUTES;
  const lastSuccessAt = sourceLocal?.cursor.lastSuccessAt ?? null;
  const lastReport = source.lastReport;
  const mergedDuplicates = mergeDuplicateConflicts(
    lastReport?.duplicateConflicts,
    source.importDuplicateConflicts,
  );
  const dupCounts = countDuplicateConflicts(mergedDuplicates);
  const hasPageDuplicate = dupCounts.page > 0;
  const hasAnyDuplicate = mergedDuplicates.length > 0;
  const dupPageRemoteIds = new Set<string>();
  for (const conflict of mergedDuplicates) {
    if (conflict.kind === 'page' && conflict.remoteDocId !== undefined) {
      dupPageRemoteIds.add(conflict.remoteDocId);
    }
  }
  const nonDupDocErrors = lastReport
    ? lastReport.docErrors.filter(
        (err) =>
          !(
            err.code === SOURCE_ERROR_CODES.duplicateSourceAnchor &&
            dupPageRemoteIds.has(err.remoteDocId)
          ),
      )
    : [];
  const hasReportError =
    lastReport !== null && (lastReport.fatalError !== null || nonDupDocErrors.length > 0);
  const hasWarnings = lastReport !== null && lastReport.warnings.length > 0;

  const isSyncing = source.status === 'syncing';
  const isImporting = source.status === 'importing';
  const isQueued = source.status === 'queued';

  const dotClass =
    isSyncing || isImporting || isQueued
      ? 'folio-dot--run'
      : hasReportError || hasPageDuplicate
        ? 'folio-dot--err'
        : hasAnyDuplicate || hasWarnings
          ? 'folio-dot--warn'
          : isAuto
            ? 'folio-dot--ok'
            : 'folio-dot--idle';

  const renderPrimaryRow = () => {
    if (source.status === 'syncing') {
      const { run } = source;
      const pct =
        run.totalDocs > 0
          ? Math.min(100, Math.round((run.processedDocs / run.totalDocs) * 100))
          : 20;
      const phaseLabel = t.syncStatus.syncPhasesBySource[sourceId][run.phase];
      const progressDetail = run.detail
        ? formatProgress(locale, run.detail, countdownNowMs)
        : run.totalDocs > 0
          ? t.syncStatus.syncingProgressWithCount(phaseLabel, run.processedDocs, run.totalDocs)
          : phaseLabel;

      return (
        <div class="folio-item folio-item--stack">
          <div class="folio-row-head">
            <div class="folio-row-text">
              <div class="folio-row-title">
                <span class={`folio-dot ${dotClass}`} />
                <span>{t.syncStatus.syncingSourceTitle(sourceLabel)}</span>
              </div>
              <div class="folio-row-desc">{progressDetail}</div>
            </div>
            <button
              type="button"
              class="folio-btn"
              disabled={!run.cancellable}
              onClick={() => onCancelSync(sourceId)}
            >
              {t.syncStatus.cancelSync}
            </button>
          </div>
          <div class="folio-progress-track">
            <div class="folio-progress-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
      );
    }

    const titleText =
      source.status === 'importing'
        ? t.syncStatus.importingSourceTitle(sourceLabel)
        : source.status === 'queued'
          ? t.syncStatus.queued
          : isAuto
            ? t.syncStatus.autoSyncActiveTitle
            : t.syncStatus.autoSyncPausedTitle;

    const descText =
      source.status === 'importing'
        ? t.syncStatus.importingDetail(
            source.activeImport.title,
            t.syncStatus.importPhases[source.activeImport.phase],
          )
        : source.status === 'queued'
          ? t.syncStatus.queuedDesc
          : isAuto
            ? `${t.syncStatus.autoSyncActiveDesc(effectivePollMinutes)}${
                source.nextPollAt ? t.syncStatus.nextSyncSuffix(formatShortTime(source.nextPollAt)) : ''
              }`
            : t.syncStatus.autoSyncPausedDesc(effectivePollMinutes);

    return (
      <div class="folio-item">
        <div class="folio-row-text">
          <div class="folio-row-title">
            <span class={`folio-dot ${dotClass}`} />
            <span>{titleText}</span>
            {source.status === 'importing' && (
              <span class="folio-badge folio-badge--run">{t.syncStatus.importingBadge}</span>
            )}
          </div>
          <div class="folio-row-desc">{descText}</div>
        </div>
        <div class="folio-row-actions">
          <span class="folio-switch-field">
            <span>{t.syncStatus.autoSync}</span>
            <FlatSwitch
              label={`${sourceLabel} ${t.syncStatus.autoSync}`}
              checked={isAuto}
              disabled={isBusy || isImporting}
              onChange={(checked) => {
                if (checked) {
                  void onEnableAutoSync(sourceId);
                } else {
                  void onDisableAutoSync(sourceId);
                }
              }}
            />
          </span>
          <button
            type="button"
            class="folio-btn"
            disabled={isBusy || isImporting || isQueued}
            onClick={() => void onTriggerSync(sourceId)}
          >
            {t.syncStatus.syncNow}
          </button>
        </div>
      </div>
    );
  };

  const lastSyncDesc = (() => {
    if (!lastReport) {
      return lastSuccessAt
        ? t.syncStatus.lastSyncCompletedAt(formatShortTime(lastSuccessAt))
        : t.syncStatus.neverSynced;
    }
    const time = formatShortTime(lastReport.finishedAt);
    const statusText =
      hasReportError
        ? t.syncStatus.reportStatuses[lastReport.status]
        : lastReport.status === 'cancelled'
          ? t.syncStatus.reportStatuses.cancelled
          : hasAnyDuplicate
            ? t.syncStatus.reportStatusPartiallySkipped
            : t.syncStatus.reportStatuses[lastReport.status];
    const summaryText = formatReportSummary(lastReport, t.syncStatus.reportSummary, {
      nonDupErrorCount: nonDupDocErrors.length,
      duplicateCount: mergedDuplicates.length,
    });
    return summaryText
      ? t.syncStatus.lastSyncSummaryLine(time, statusText, summaryText)
      : t.syncStatus.lastSyncStatusOnly(time, statusText);
  })();

  return (
    <section class="folio-group" data-source-id={sourceId} aria-label={sourceLabel}>
      <div class="folio-group-head folio-source-head">
        <span class="folio-group-title">{sourceLabel}</span>
        {!isQueued && <span class="folio-source-status-text">{statusLabel}</span>}
      </div>

      {renderPrimaryRow()}

      <div class="folio-item folio-item--stack">
        <div class="folio-row-text">
          <div class="folio-row-title">{t.syncStatus.lastSyncTitle}</div>
          <div class="folio-row-desc">{lastSyncDesc}</div>
        </div>

        {(hasReportError || hasAnyDuplicate || hasWarnings) && (
          <div class="folio-source-alerts">
            {lastReport && hasReportError && (
              <AlertNotice
                tone="error"
                role="alert"
                title={
                  lastReport.fatalError
                    ? nonDupDocErrors.length > 0
                      ? t.syncStatus.syncFatalWithErrorsTitle(nonDupDocErrors.length)
                      : t.syncStatus.syncFatalTitle
                    : t.syncStatus.syncErrorsTitle(nonDupDocErrors.length)
                }
                subtitle={
                  lastReport.fatalError
                    ? `${lastReport.fatalError.code}${t.syncStatus.codeMessageSeparator}${formatUserError(locale, lastReport.fatalError)}`
                    : t.syncStatus.syncErrorsSubtitle
                }
                collapsible={nonDupDocErrors.length > 0}
                defaultOpen
              >
                {nonDupDocErrors.length > 0 && (
                  <ul class="folio-err-list">
                    {nonDupDocErrors.map((err) => (
                      <li key={err.remoteDocId}>
                        <strong>{err.title ?? err.remoteDocId}</strong>
                        {t.syncStatus.codeMessageSeparator}
                        {err.rawMessage}
                      </li>
                    ))}
                  </ul>
                )}
              </AlertNotice>
            )}

            {hasAnyDuplicate && (
              <AlertNotice
                tone={hasPageDuplicate ? 'error' : 'warn'}
                role="alert"
                title={t.duplicateConflicts.headerTitle(dupCounts)}
                subtitle={t.duplicateConflicts.headerSubtitle}
                collapsible
                defaultOpen
              >
                <DuplicateConflictList
                  conflicts={mergedDuplicates}
                  onOpenNodeRef={onOpenNodeRef}
                />
              </AlertNotice>
            )}

            {lastReport && hasWarnings && (
              <AlertNotice
                tone="warn"
                role="status"
                title={t.syncStatus.warningsTitle(lastReport.warnings.length)}
                collapsible
                defaultOpen={lastReport.warnings.length <= 3}
              >
                <ul class="folio-err-list">
                  {lastReport.warnings.map((warning, idx) => (
                    <li key={idx}>{formatSyncWarning(locale, warning)}</li>
                  ))}
                </ul>
              </AlertNotice>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

export function SyncStatusTab(props: SyncStatusTabProps) {
  const {
    graph,
    sources,
    sourceSchemaReadiness,
    localState,
    isBusy,
    onGoToSource,
    onGoToSchema,
    onTriggerSync,
    onEnableAutoSync,
    onDisableAutoSync,
    onCancelSync,
    onOpenNodeRef,
  } = props;
  const { locale, t } = useI18n();

  if (graph.status === 'booting') {
    return (
      <div class="folio-item">
        <div class="folio-row-text">
          <div class="folio-row-title">
            <span class="folio-dot folio-dot--idle" />
            <span>{t.syncStatus.booting}</span>
          </div>
        </div>
      </div>
    );
  }

  if (graph.status === 'unsupported_graph') {
    return (
      <AlertNotice
        tone="warn"
        role="alert"
        title={t.app.unsupportedGraphTitle}
        subtitle={formatUnsupportedGraphReason(locale, graph.reason)}
      />
    );
  }

  if (graph.status === 'initializing') {
    return (
      <div class="folio-item">
        <div class="folio-row-text">
          <div class="folio-row-title">
            <span class="folio-dot folio-dot--run" />
            <span>{t.syncStatus.initializingTitle}</span>
          </div>
          <div class="folio-row-desc">{t.syncStatus.initializingSchemaDesc}</div>
        </div>
      </div>
    );
  }

  if (graph.status === 'uninitialized') {
    const hasExistingConfig = Boolean(graph.configPageUuid);
    return (
      <div class="folio-item">
        <div class="folio-row-text">
          <div class="folio-row-title">
            <span class="folio-dot folio-dot--idle" />
            <span>
              {hasExistingConfig
                ? t.syncStatus.pendingSchemaInitTitle
                : t.syncStatus.uninitializedTitle}
            </span>
          </div>
          <div class="folio-row-desc">
            {hasExistingConfig
              ? t.syncStatus.pendingSchemaInitDesc
              : t.syncStatus.uninitializedDesc}
          </div>
          {graph.lastError && (
            <div class="folio-row-desc">
              {graph.lastError.code}
              {t.syncStatus.codeMessageSeparator}
              {formatUserError(locale, graph.lastError)}
            </div>
          )}
        </div>
        <div class="folio-row-actions">
          <button
            type="button"
            class="folio-btn folio-btn--primary"
            disabled={isBusy}
            onClick={onGoToSchema}
          >
            {t.syncStatus.goToSchema}
          </button>
        </div>
      </div>
    );
  }

  if (graph.status === 'invalid_config') {
    return (
      <div class="folio-item">
        <div class="folio-row-text">
          <div class="folio-row-title">
            <span class="folio-dot folio-dot--err" />
            <span>{t.syncStatus.invalidConfigTitle}</span>
          </div>
          <div class="folio-row-desc">{t.syncStatus.invalidConfigDesc}</div>
          <div class="folio-row-desc">
            {graph.error.code}
            {t.syncStatus.codeMessageSeparator}
            {formatUserError(locale, graph.error)}
          </div>
        </div>
        <div class="folio-row-actions">
          <button
            type="button"
            class="folio-btn folio-btn--primary"
            disabled={isBusy}
            onClick={onGoToSchema}
          >
            {t.syncStatus.goToSchema}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div class="folio-groups">
      {SOURCE_IDS.map((sourceId) => (
        <SourceStatusSection
          key={sourceId}
          sourceId={sourceId}
          source={sources[sourceId]}
          {...(sourceSchemaReadiness !== undefined
            ? { readiness: sourceSchemaReadiness[sourceId] }
            : {})}
          localState={localState}
          isBusy={isBusy}
          onGoToSource={onGoToSource}
          onTriggerSync={onTriggerSync}
          onEnableAutoSync={onEnableAutoSync}
          onDisableAutoSync={onDisableAutoSync}
          onCancelSync={onCancelSync}
          onOpenNodeRef={onOpenNodeRef}
        />
      ))}
    </div>
  );
}
