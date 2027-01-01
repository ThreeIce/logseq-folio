import { useEffect, useState } from 'preact/hooks';
import type { GraphLifecycleState, UserFacingError } from '../domain/types';
import { formatUserError } from '../i18n/dictionary';
import type {
  LegacySchemaAuditResult,
  LegacySchemaCleanupMode,
  LegacySchemaCleanupReport,
  LegacySchemaCleanupSessionState,
} from '../migration/legacy-schema-audit';
import type {
  MigrationPageFailure,
  MigrationPrescanResult,
  MigrationReport,
  ZoteroMigrationSessionState,
} from '../migration/legacy-zotero-domain';
import type {
  ActiveMainOperation,
  AuditLegacyZoteroSchemaResult,
  PrescanZoteroLocalMigrationResult,
  RunLegacyZoteroSchemaCleanupResult,
  StartZoteroLocalMigrationResult,
} from '../runtime/folio-controller';
import { AlertNotice, type AlertTone } from './AlertNotice';
import { DuplicateConflictList } from './DuplicateConflictList';
import { useI18n } from './i18n';
import { LegacySchemaCleanupModal } from './LegacySchemaCleanupModal';
import { MigrationConfirmModal } from './MigrationConfirmModal';
import type { OpenNodeRefHandler } from './node-navigation';

const DEFAULT_VISIBLE_RELATED = 3;

export interface ZoteroLocalMigrationSectionProps {
  readonly graphKey: string | null;
  readonly graphStatus: GraphLifecycleState['status'];
  readonly zoteroConnected: boolean;
  readonly activeMainOp: ActiveMainOperation | null;
  readonly zoteroMigration: ZoteroMigrationSessionState;
  readonly legacySchemaCleanup: LegacySchemaCleanupSessionState;
  readonly onPrescanMigration: () => Promise<PrescanZoteroLocalMigrationResult>;
  readonly onStartMigration: () => Promise<StartZoteroLocalMigrationResult>;
  readonly onCancelMigration: () => boolean;
  readonly onAuditLegacySchema: () => Promise<AuditLegacyZoteroSchemaResult>;
  readonly onRunLegacySchemaCleanup: (
    mode: LegacySchemaCleanupMode,
  ) => Promise<RunLegacyZoteroSchemaCleanupResult>;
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

function getMigrationReportTone(report: MigrationReport): AlertTone {
  if (report.status === 'success' && report.failures.length === 0) {
    return 'ok';
  }
  if (report.status === 'failed' || report.status === 'aborted_auth') {
    return 'error';
  }
  return 'warn';
}

function getCleanupReportTone(report: LegacySchemaCleanupReport): AlertTone {
  if (report.status === 'success' && report.failures.length === 0) {
    return 'ok';
  }
  if (report.status === 'failed') {
    return 'error';
  }
  return 'warn';
}

function MigrationFailureItem(props: {
  readonly failure: MigrationPageFailure;
  readonly onOpenNodeRef?: OpenNodeRefHandler;
}) {
  const { failure, onOpenNodeRef } = props;
  const { locale, t } = useI18n();
  const reportCopy = t.zoteroMigration.migrationReport;
  const [expandedRelated, setExpandedRelated] = useState(false);

  const pageTitle = failure.pageTitle.trim().length > 0 ? failure.pageTitle : reportCopy.untitledPage;
  const reasonBadge = reportCopy.reasonBadge(failure.reason, failure.subReason);
  const baseReason = reportCopy.reasonText(failure.reason, failure.subReason);
  const detailText =
    failure.reason === 'fetch_or_write_error' &&
    failure.detail !== undefined &&
    failure.detail.trim().length > 0 &&
    (failure.zoteroKey === null || !failure.detail.includes(failure.zoteroKey))
      ? `${baseReason} (${failure.detail.trim()})`
      : baseReason;

  const reasonSep = locale === 'zh-CN' ? '：' : ': ';
  const visibleRelated = expandedRelated
    ? failure.relatedNodes
    : failure.relatedNodes.slice(0, DEFAULT_VISIBLE_RELATED);
  const hiddenRelatedCount = failure.relatedNodes.length - visibleRelated.length;

  return (
    <div
      class="folio-dup-item"
      data-failure-reason={failure.reason}
      data-page-uuid={failure.pageUuid}
    >
      <div class="folio-dup-title-line">
        <span class="folio-kind-pill">{reasonBadge}</span>
        <button
          type="button"
          class="folio-node-link"
          title={reportCopy.linkTitle}
          onClick={(e) =>
            onOpenNodeRef?.(
              { uuid: failure.pageUuid, isPage: true, title: pageTitle },
              { shiftKey: e.shiftKey },
            )
          }
        >
          {pageTitle}
        </button>
        {failure.zoteroKey && (
          <span class="folio-mono folio-migration-key">{failure.zoteroKey}</span>
        )}
      </div>

      <div class="folio-dup-reason">
        {detailText}
        {failure.relatedNodes.length > 0 && (
          <>
            {reasonSep}
            {visibleRelated.map((node, index) => {
              const label = node.title.trim().length > 0 ? node.title : reportCopy.untitledPage;
              return (
                <span key={`${node.uuid}-${index}`}>
                  {index > 0 ? ' · ' : ''}
                  <button
                    type="button"
                    class="folio-node-link folio-node-link--sub"
                    title={reportCopy.linkTitle}
                    onClick={(e) =>
                      onOpenNodeRef?.(
                        { uuid: node.uuid, isPage: node.isPage, title: label },
                        { shiftKey: e.shiftKey },
                      )
                    }
                  >
                    {label}
                  </button>
                </span>
              );
            })}
            {failure.relatedNodes.length > DEFAULT_VISIBLE_RELATED && (
              <span>
                {' · '}
                <button
                  type="button"
                  class="folio-alert-toggle folio-dup-more"
                  aria-expanded={expandedRelated}
                  onClick={() => setExpandedRelated((prev) => !prev)}
                >
                  {expandedRelated
                    ? reportCopy.collapseRelated
                    : reportCopy.moreRelated(hiddenRelatedCount)}
                </button>
              </span>
            )}
          </>
        )}
      </div>

      {failure.reason === 'resumed_duplicate_conflict' &&
        failure.duplicateConflicts !== undefined &&
        failure.duplicateConflicts.length > 0 && (
          <div class="folio-migration-dup-wrap">
            <DuplicateConflictList
              conflicts={failure.duplicateConflicts}
              onOpenNodeRef={onOpenNodeRef}
            />
          </div>
        )}
    </div>
  );
}

export function ZoteroLocalMigrationSection(props: ZoteroLocalMigrationSectionProps) {
  const {
    graphKey,
    graphStatus,
    zoteroConnected,
    activeMainOp,
    zoteroMigration,
    legacySchemaCleanup,
    onPrescanMigration,
    onStartMigration,
    onCancelMigration,
    onAuditLegacySchema,
    onRunLegacySchemaCleanup,
    onOpenNodeRef,
  } = props;
  const { locale, t } = useI18n();
  const copy = t.zoteroMigration;

  const [isPrescanning, setIsPrescanning] = useState(false);
  const [isAuditing, setIsAuditing] = useState(false);
  const [prescanModal, setPrescanModal] = useState<MigrationPrescanResult | null>(null);
  const [cleanupModal, setCleanupModal] = useState<LegacySchemaAuditResult | null>(null);
  const [migrationError, setMigrationError] = useState<UserFacingError | null>(null);
  const [cleanupError, setCleanupError] = useState<UserFacingError | null>(null);

  useEffect(() => {
    setPrescanModal(null);
    setCleanupModal(null);
    setMigrationError(null);
    setCleanupError(null);
  }, [graphKey]);

  const isSchemaReady = graphStatus === 'ready';
  const isMainOpBusy = activeMainOp !== null;
  const isMigrating = zoteroMigration.status === 'running';
  const isCleaning =
    legacySchemaCleanup.status === 'running' || legacySchemaCleanup.status === 'auditing';

  const migrateDisabled =
    !isSchemaReady ||
    !zoteroConnected ||
    isMainOpBusy ||
    isMigrating ||
    isCleaning ||
    isPrescanning ||
    isAuditing;
  const cleanupDisabled =
    !isSchemaReady || isMainOpBusy || isMigrating || isCleaning || isPrescanning || isAuditing;

  const migrateHint = !isSchemaReady
    ? copy.migrateRow.hintNeedSchema
    : !zoteroConnected
      ? copy.migrateRow.hintNeedZotero
      : isMainOpBusy && !isMigrating
        ? copy.migrateRow.hintBusy
        : null;

  const cleanupHint = !isSchemaReady
    ? copy.cleanupRow.hintNeedSchema
    : isMainOpBusy && !isCleaning
      ? copy.cleanupRow.hintBusy
      : null;

  const handleOpenMigrationModal = async () => {
    setMigrationError(null);
    setIsPrescanning(true);
    try {
      const result = await onPrescanMigration();
      if (result.ok) {
        setPrescanModal(result.result);
      } else {
        setMigrationError(result.error);
      }
    } finally {
      setIsPrescanning(false);
    }
  };

  const handleConfirmMigration = () => {
    setPrescanModal(null);
    setMigrationError(null);
    void onStartMigration().then((result) => {
      if (!result.ok && result.report === undefined) {
        setMigrationError(result.error);
      }
    });
  };

  const handleOpenCleanupModal = async () => {
    setCleanupError(null);
    setIsAuditing(true);
    try {
      const result = await onAuditLegacySchema();
      if (result.ok) {
        setCleanupModal(result.result);
      } else {
        setCleanupError(result.error);
      }
    } finally {
      setIsAuditing(false);
    }
  };

  const handleConfirmCleanup = (mode: LegacySchemaCleanupMode) => {
    setCleanupModal(null);
    setCleanupError(null);
    void onRunLegacySchemaCleanup(mode).then((result) => {
      if (!result.ok && result.report === undefined) {
        setCleanupError(result.error);
      }
    });
  };

  const progress = zoteroMigration.progress;
  const progressPct =
    progress && progress.totalPages > 0
      ? Math.min(100, Math.round((progress.processedPages / progress.totalPages) * 100))
      : 0;

  const migrationReport = zoteroMigration.lastReport;
  const cleanupReport = legacySchemaCleanup.lastReport;

  const migrationSubtitle = migrationReport
    ? migrationReport.suspectedAccountMismatch
      ? copy.migrationReport.subtitleAccountMismatch
      : migrationReport.status === 'aborted_auth'
        ? copy.migrationReport.subtitleAuthAborted
        : migrationReport.status === 'aborted_rate_limit'
          ? copy.migrationReport.subtitleRateLimitAborted
          : migrationReport.status === 'cancelled'
            ? copy.migrationReport.subtitleCancelled
            : migrationReport.failures.length > 0
              ? copy.migrationReport.subtitleWithFailures
              : migrationReport.fatalError !== null
                ? formatUserError(locale, migrationReport.fatalError)
                : copy.migrationReport.subtitleOk
    : undefined;

  const cleanupSubtitle = cleanupReport
    ? cleanupReport.status === 'success' && cleanupReport.failures.length === 0
      ? copy.cleanupReport.subtitleOk
      : cleanupReport.status === 'failed'
        ? copy.cleanupReport.subtitleFailed
        : copy.cleanupReport.subtitlePartial
    : undefined;

  return (
    <section
      class="folio-group"
      data-section="zotero-local-migration"
      aria-label={copy.sectionTitle}
    >
      <div class="folio-group-head">
        <span class="folio-group-title">{copy.sectionTitle}</span>
      </div>

      <div class="folio-migration-row-group" data-migration-group="migrate">
        <div class="folio-item">
          <div class="folio-row-text">
            <div class="folio-row-title">{copy.migrateRow.title}</div>
            <div class="folio-row-desc">{copy.migrateRow.desc}</div>
            {migrateHint && <div class="folio-row-desc folio-migration-hint">{migrateHint}</div>}
          </div>
          <button
            type="button"
            class="folio-btn"
            disabled={migrateDisabled}
            onClick={() => void handleOpenMigrationModal()}
          >
            {isPrescanning ? copy.migrateRow.scanningButton : copy.migrateRow.button}
          </button>
        </div>

        {isMigrating && (
          <div class="folio-item folio-item--stack folio-migration-progress" role="status">
            <div class="folio-row-head">
              <div class="folio-row-text">
                <div class="folio-row-title">
                  <span class="folio-dot folio-dot--run" />
                  <span>{copy.migrateRow.runningTitle}</span>
                  {progress && (
                    <span class="folio-mono">
                      {copy.migrateRow.progressCount(progress.processedPages, progress.totalPages)}
                    </span>
                  )}
                </div>
                {progress?.currentPageTitle && (
                  <div class="folio-row-desc">
                    {copy.migrateRow.progressCurrent(progress.currentPageTitle)}
                  </div>
                )}
              </div>
              <button
                type="button"
                class="folio-btn"
                onClick={() => {
                  onCancelMigration();
                }}
              >
                {copy.migrateRow.cancelButton}
              </button>
            </div>
            <div class="folio-progress-track">
              <div class="folio-progress-fill" style={{ width: `${progressPct}%` }} />
            </div>
          </div>
        )}

        {(migrationError !== null || migrationReport !== null) && (
          <div class="folio-source-alerts folio-migration-alerts">
            {migrationError !== null && (
              <AlertNotice
                tone="error"
                compact
                role="alert"
                title={formatUserError(locale, migrationError)}
              />
            )}

            {migrationReport !== null && (
              <AlertNotice
                tone={getMigrationReportTone(migrationReport)}
                role={
                  migrationReport.status === 'failed' || migrationReport.status === 'aborted_auth'
                    ? 'alert'
                    : 'status'
                }
                collapsible={migrationReport.failures.length > 0}
                defaultOpen={migrationReport.failures.length > 0}
                bodyMaxHeight={240}
                meta={formatShortTime(migrationReport.finishedAt)}
                title={`${copy.migrationReport.countsLine(
                  migrationReport.succeededCount,
                  migrationReport.failedCount,
                  migrationReport.unprocessedCount,
                )}${
                  migrationReport.skippedCompletedCount > 0
                    ? copy.migrationReport.skippedCompletedSuffix(
                        migrationReport.skippedCompletedCount,
                      )
                    : ''
                }`}
                subtitle={migrationSubtitle}
              >
                {migrationReport.failures.length > 0 && (
                  <div class="folio-dup-list">
                    {migrationReport.failures.map((failure, index) => (
                      <MigrationFailureItem
                        key={`${failure.pageUuid}-${failure.reason}-${index}`}
                        failure={failure}
                        onOpenNodeRef={onOpenNodeRef}
                      />
                    ))}
                  </div>
                )}
              </AlertNotice>
            )}
          </div>
        )}
      </div>

      <div class="folio-migration-row-group" data-migration-group="cleanup">
        <div class="folio-item">
          <div class="folio-row-text">
            <div class="folio-row-title">{copy.cleanupRow.title}</div>
            <div class="folio-row-desc">{copy.cleanupRow.desc}</div>
            {cleanupHint && <div class="folio-row-desc folio-migration-hint">{cleanupHint}</div>}
          </div>
          <button
            type="button"
            class="folio-btn"
            disabled={cleanupDisabled}
            onClick={() => void handleOpenCleanupModal()}
          >
            {isAuditing
              ? copy.cleanupRow.auditingButton
              : legacySchemaCleanup.status === 'running'
                ? copy.cleanupRow.runningTitle
                : copy.cleanupRow.button}
          </button>
        </div>

        {(cleanupError !== null || cleanupReport !== null) && (
          <div class="folio-source-alerts folio-migration-alerts">
            {cleanupError !== null && (
              <AlertNotice
                tone="error"
                compact
                role="alert"
                title={formatUserError(locale, cleanupError)}
              />
            )}

            {cleanupReport !== null && (
              <AlertNotice
                tone={getCleanupReportTone(cleanupReport)}
                role={cleanupReport.status === 'failed' ? 'alert' : 'status'}
                collapsible={cleanupReport.failures.length > 0}
                defaultOpen={cleanupReport.failures.length > 0}
                bodyMaxHeight={240}
                meta={formatShortTime(cleanupReport.finishedAt)}
                title={copy.cleanupReport.countsLine(
                  cleanupReport.deletedCount,
                  cleanupReport.skippedInUseCount,
                  cleanupReport.preservedProtectedCount,
                )}
                subtitle={cleanupSubtitle}
              >
                {cleanupReport.failures.length > 0 && (
                  <div class="folio-legacy-list">
                    {cleanupReport.failures.map((failure, index) => {
                      const hasTargetMeta =
                        failure.title.trim().length > 0 || failure.ident.trim().length > 0;
                      return (
                        <div
                          key={`${failure.kind}-${failure.ident}-${index}`}
                          class="folio-legacy-failure-item"
                        >
                          {hasTargetMeta && (
                            <div class="folio-legacy-item-left">
                              <span class="folio-kind-pill">
                                {copy.cleanupReport.kindLabels[failure.kind]}
                              </span>
                              <span class="folio-legacy-failure-title">{failure.title}</span>
                              {failure.shortSuffix.length > 0 && (
                                <span
                                  class="folio-mono folio-legacy-suffix"
                                  title={failure.ident}
                                >
                                  {failure.shortSuffix}
                                </span>
                              )}
                            </div>
                          )}
                          <div class="folio-dup-reason">{failure.reason}</div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </AlertNotice>
            )}
          </div>
        )}
      </div>

      {prescanModal !== null && (
        <MigrationConfirmModal
          prescan={prescanModal}
          onConfirm={handleConfirmMigration}
          onClose={() => setPrescanModal(null)}
        />
      )}

      {cleanupModal !== null && (
        <LegacySchemaCleanupModal
          key={cleanupModal.scannedAt}
          audit={cleanupModal}
          onConfirm={handleConfirmCleanup}
          onClose={() => setCleanupModal(null)}
          onOpenNodeRef={onOpenNodeRef}
        />
      )}
    </section>
  );
}
