import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { GraphLifecycleState, UserFacingError } from '../domain/types';
import { formatUserError, type I18nDictionary } from '../i18n/dictionary';
import type { SupportedLocale } from '../i18n/locale';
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

export interface ZoteroLocalMigrationBindings {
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

export interface ZoteroLocalMigrationSectionProps {
  readonly graphKey: string | null;
  readonly graphStatus: GraphLifecycleState['status'];
  readonly zoteroConnected: boolean;
  readonly bindings: ZoteroLocalMigrationBindings;
}

interface ReportAlertView {
  readonly tone: AlertTone;
  readonly role: 'alert' | 'status';
  readonly compact: boolean;
  readonly collapsible: boolean;
  readonly title: string;
  readonly subtitle?: string;
}

function toFallbackUserError(error: unknown): UserFacingError {
  const detail = error instanceof Error ? error.message : String(error);
  return {
    code: 'UNEXPECTED_ERROR',
    descriptor: { kind: 'raw', detail },
    recoverable: true,
    occurredAt: new Date().toISOString(),
  };
}

function resolveActionHint(params: {
  readonly isSchemaReady: boolean;
  readonly requiresZotero: boolean;
  readonly zoteroConnected: boolean;
  readonly isOtherMainOpBusy: boolean;
  readonly hintNeedSchema: string;
  readonly hintNeedZotero?: string;
  readonly hintBusy: string;
}): string | null {
  if (!params.isSchemaReady) {
    return params.hintNeedSchema;
  }
  if (params.requiresZotero && !params.zoteroConnected) {
    return params.hintNeedZotero ?? null;
  }
  if (params.isOtherMainOpBusy) {
    return params.hintBusy;
  }
  return null;
}

function resolveCleanupButtonLabel(
  isAuditing: boolean,
  cleanupStatus: LegacySchemaCleanupSessionState['status'],
  copy: I18nDictionary['zoteroMigration']['cleanupRow'],
): string {
  if (isAuditing) {
    return copy.auditingButton;
  }
  if (cleanupStatus === 'running') {
    return copy.runningTitle;
  }
  return copy.button;
}

function resolveMigrationSubtitle(
  report: MigrationReport,
  locale: SupportedLocale,
  copy: I18nDictionary['zoteroMigration']['migrationReport'],
): string {
  if (report.suspectedAccountMismatch) {
    if (report.failures.length > 0) {
      return copy.subtitleAccountMismatchWithFailures;
    }
    return copy.subtitleAccountMismatch;
  }
  if (report.status === 'aborted_auth') {
    return copy.subtitleAuthAborted;
  }
  if (report.status === 'aborted_rate_limit') {
    return copy.subtitleRateLimitAborted;
  }
  if (report.status === 'cancelled') {
    return copy.subtitleCancelled;
  }
  if (report.failures.length > 0) {
    return copy.subtitleWithFailures;
  }
  if (report.fatalError !== null) {
    return formatUserError(locale, report.fatalError);
  }
  return copy.subtitleOk;
}

function buildMigrationReportView(
  report: MigrationReport,
  locale: SupportedLocale,
  copy: I18nDictionary['zoteroMigration']['migrationReport'],
): ReportAlertView {
  const hasFailures = report.failures.length > 0;
  let tone: AlertTone = 'warn';
  if (report.status === 'success' && !hasFailures) {
    tone = 'ok';
  } else if (report.status === 'failed' || report.status === 'aborted_auth') {
    tone = 'error';
  }
  const isErrorRole = report.status === 'failed' || report.status === 'aborted_auth';
  const baseTitle = copy.countsLine(
    report.succeededCount,
    report.failedCount,
    report.unprocessedCount,
  );
  const title =
    report.skippedCompletedCount > 0
      ? `${baseTitle}${copy.skippedCompletedSuffix(report.skippedCompletedCount)}`
      : baseTitle;

  return {
    tone,
    role: isErrorRole ? 'alert' : 'status',
    compact: false,
    collapsible: hasFailures,
    title,
    subtitle: resolveMigrationSubtitle(report, locale, copy),
  };
}

function buildCleanupReportView(
  report: LegacySchemaCleanupReport,
  copy: I18nDictionary['zoteroMigration']['cleanupReport'],
): ReportAlertView {
  const hasFailures = report.failures.length > 0;
  const title = copy.countsLine(
    report.deletedCount,
    report.skippedInUseCount,
    report.preservedProtectedCount,
  );
  if (report.status === 'success' && !hasFailures) {
    return {
      tone: 'ok',
      role: 'status',
      compact: true,
      collapsible: false,
      title,
    };
  }
  if (report.status === 'failed') {
    return {
      tone: 'error',
      role: 'alert',
      compact: false,
      collapsible: hasFailures,
      title,
      subtitle: copy.subtitleFailed,
    };
  }
  return {
    tone: 'warn',
    role: 'status',
    compact: false,
    collapsible: hasFailures,
    title,
    subtitle: copy.subtitlePartial,
  };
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
  const { graphKey, graphStatus, zoteroConnected, bindings } = props;
  const {
    activeMainOp,
    zoteroMigration,
    legacySchemaCleanup,
    onPrescanMigration,
    onStartMigration,
    onCancelMigration,
    onAuditLegacySchema,
    onRunLegacySchemaCleanup,
    onOpenNodeRef,
  } = bindings;
  const { locale, t } = useI18n();
  const copy = t.zoteroMigration;

  const [isPrescanning, setIsPrescanning] = useState(false);
  const [isAuditing, setIsAuditing] = useState(false);
  const [prescanModal, setPrescanModal] = useState<MigrationPrescanResult | null>(null);
  const [cleanupModal, setCleanupModal] = useState<LegacySchemaAuditResult | null>(null);
  const [migrationError, setMigrationError] = useState<UserFacingError | null>(null);
  const [cleanupError, setCleanupError] = useState<UserFacingError | null>(null);
  const actionSeqRef = useRef(0);
  const prevGraphKeyRef = useRef<string | null>(graphKey);

  useLayoutEffect(() => {
    return () => {
      actionSeqRef.current += 1;
    };
  }, []);

  useLayoutEffect(() => {
    if (prevGraphKeyRef.current === graphKey) {
      return;
    }
    prevGraphKeyRef.current = graphKey;
    actionSeqRef.current += 1;
    setIsPrescanning(false);
    setIsAuditing(false);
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
  const isAnyBusy = isMainOpBusy || isMigrating || isCleaning || isPrescanning || isAuditing;

  const migrateDisabled = !isSchemaReady || !zoteroConnected || isAnyBusy;
  const cleanupDisabled = !isSchemaReady || isAnyBusy;

  const migrateHint = resolveActionHint({
    isSchemaReady,
    requiresZotero: true,
    zoteroConnected,
    isOtherMainOpBusy: isMainOpBusy && !isMigrating,
    hintNeedSchema: copy.migrateRow.hintNeedSchema,
    hintNeedZotero: copy.migrateRow.hintNeedZotero,
    hintBusy: copy.migrateRow.hintBusy,
  });

  const cleanupHint = resolveActionHint({
    isSchemaReady,
    requiresZotero: false,
    zoteroConnected,
    isOtherMainOpBusy: isMainOpBusy && !isCleaning,
    hintNeedSchema: copy.cleanupRow.hintNeedSchema,
    hintBusy: copy.cleanupRow.hintBusy,
  });

  const handleOpenMigrationModal = async () => {
    const seq = actionSeqRef.current + 1;
    actionSeqRef.current = seq;
    setMigrationError(null);
    setIsPrescanning(true);
    try {
      const result = await onPrescanMigration();
      if (actionSeqRef.current !== seq) {
        return;
      }
      if (result.ok) {
        setPrescanModal(result.result);
      } else {
        setMigrationError(result.error);
      }
    } catch (error) {
      if (actionSeqRef.current !== seq) {
        return;
      }
      setMigrationError(toFallbackUserError(error));
    } finally {
      if (actionSeqRef.current === seq) {
        setIsPrescanning(false);
      }
    }
  };

  const handleConfirmMigration = async () => {
    const seq = actionSeqRef.current + 1;
    actionSeqRef.current = seq;
    setPrescanModal(null);
    setMigrationError(null);
    try {
      const result = await onStartMigration();
      if (actionSeqRef.current !== seq) {
        return;
      }
      if (!result.ok && result.report === undefined) {
        setMigrationError(result.error);
      }
    } catch (error) {
      if (actionSeqRef.current !== seq) {
        return;
      }
      setMigrationError(toFallbackUserError(error));
    }
  };

  const handleOpenCleanupModal = async () => {
    const seq = actionSeqRef.current + 1;
    actionSeqRef.current = seq;
    setCleanupError(null);
    setIsAuditing(true);
    try {
      const result = await onAuditLegacySchema();
      if (actionSeqRef.current !== seq) {
        return;
      }
      if (result.ok) {
        setCleanupModal(result.result);
      } else {
        setCleanupError(result.error);
      }
    } catch (error) {
      if (actionSeqRef.current !== seq) {
        return;
      }
      setCleanupError(toFallbackUserError(error));
    } finally {
      if (actionSeqRef.current === seq) {
        setIsAuditing(false);
      }
    }
  };

  const handleConfirmCleanup = async (mode: LegacySchemaCleanupMode) => {
    const seq = actionSeqRef.current + 1;
    actionSeqRef.current = seq;
    setCleanupModal(null);
    setCleanupError(null);
    try {
      const result = await onRunLegacySchemaCleanup(mode);
      if (actionSeqRef.current !== seq) {
        return;
      }
      if (!result.ok && result.report === undefined) {
        setCleanupError(result.error);
      }
    } catch (error) {
      if (actionSeqRef.current !== seq) {
        return;
      }
      setCleanupError(toFallbackUserError(error));
    }
  };

  const progress = zoteroMigration.progress;
  const progressPct =
    progress && progress.totalPages > 0
      ? Math.min(100, Math.round((progress.processedPages / progress.totalPages) * 100))
      : 0;

  const migrationReport = zoteroMigration.lastReport;
  const cleanupReport = legacySchemaCleanup.lastReport;
  const migrationView = migrationReport
    ? buildMigrationReportView(migrationReport, locale, copy.migrationReport)
    : null;
  const cleanupView = cleanupReport
    ? buildCleanupReportView(cleanupReport, copy.cleanupReport)
    : null;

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

        {(migrationError !== null || migrationView !== null) && (
          <div class="folio-source-alerts folio-migration-alerts">
            {migrationError !== null && (
              <AlertNotice
                tone="error"
                compact
                role="alert"
                title={formatUserError(locale, migrationError)}
              />
            )}

            {migrationReport !== null && migrationView !== null && (
              <AlertNotice
                tone={migrationView.tone}
                role={migrationView.role}
                compact={migrationView.compact}
                collapsible={migrationView.collapsible}
                defaultOpen={migrationView.collapsible}
                bodyMaxHeight={240}
                title={migrationView.title}
                subtitle={migrationView.subtitle}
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
            {resolveCleanupButtonLabel(isAuditing, legacySchemaCleanup.status, copy.cleanupRow)}
          </button>
        </div>

        {(cleanupError !== null || cleanupView !== null) && (
          <div class="folio-source-alerts folio-migration-alerts">
            {cleanupError !== null && (
              <AlertNotice
                tone="error"
                compact
                role="alert"
                title={formatUserError(locale, cleanupError)}
              />
            )}

            {cleanupReport !== null && cleanupView !== null && (
              <AlertNotice
                tone={cleanupView.tone}
                role={cleanupView.role}
                compact={cleanupView.compact}
                collapsible={cleanupView.collapsible}
                defaultOpen={cleanupView.collapsible}
                bodyMaxHeight={240}
                title={cleanupView.title}
                subtitle={cleanupView.subtitle}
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
          onConfirm={() => void handleConfirmMigration()}
          onClose={() => setPrescanModal(null)}
        />
      )}

      {cleanupModal !== null && (
        <LegacySchemaCleanupModal
          key={cleanupModal.scannedAt}
          audit={cleanupModal}
          onConfirm={(mode) => void handleConfirmCleanup(mode)}
          onClose={() => setCleanupModal(null)}
          onOpenNodeRef={onOpenNodeRef}
        />
      )}
    </section>
  );
}
