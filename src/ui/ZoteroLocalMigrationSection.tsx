import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { GraphLifecycleState, SourceStage, UserFacingError } from '../domain/types';
import { formatUserError, type I18nDictionary } from '../i18n/dictionary';
import type { SupportedLocale } from '../i18n/locale';
import type {
  LegacySchemaAuditResult,
  LegacySchemaCleanupMode,
  LegacySchemaCleanupReport,
  LegacySchemaCleanupSessionState,
} from '../migration/legacy-schema-audit';
import type {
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
import { useI18n } from './i18n';
import { LegacySchemaCleanupModal } from './LegacySchemaCleanupModal';
import { MigrationConfirmModal } from './MigrationConfirmModal';
import { MigrationFailureList } from './MigrationFailureList';
import type { OpenNodeRefHandler } from './node-navigation';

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
  readonly zoteroStage: SourceStage;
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

function resolveMigrateHint(params: {
  readonly isSchemaReady: boolean;
  readonly zoteroStage: SourceStage;
  readonly isOtherMainOpBusy: boolean;
  readonly hintNeedSchema: string;
  readonly hintNeedSourceSchema: string;
  readonly hintNeedZoteroEnabled: string;
  readonly hintBusy: string;
}): string | null {
  if (!params.isSchemaReady) {
    return params.hintNeedSchema;
  }
  if (params.zoteroStage === 'uninitialized') {
    return params.hintNeedSourceSchema;
  }
  if (params.zoteroStage === 'disabled') {
    return params.hintNeedZoteroEnabled;
  }
  if (params.isOtherMainOpBusy) {
    return params.hintBusy;
  }
  return null;
}

function resolveCleanupHint(params: {
  readonly isSchemaReady: boolean;
  readonly isOtherMainOpBusy: boolean;
  readonly hintNeedSchema: string;
  readonly hintBusy: string;
}): string | null {
  if (!params.isSchemaReady) {
    return params.hintNeedSchema;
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

export function ZoteroLocalMigrationSection(props: ZoteroLocalMigrationSectionProps) {
  const { graphKey, graphStatus, zoteroStage, bindings } = props;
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
  const [prescanModal, setPrescanModal] = useState<{
    readonly key: number;
    readonly prescan: MigrationPrescanResult;
  } | null>(null);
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

  const migrateDisabled = !isSchemaReady || zoteroStage !== 'active' || isAnyBusy;
  const cleanupDisabled = !isSchemaReady || isAnyBusy;

  const migrateHint = resolveMigrateHint({
    isSchemaReady,
    zoteroStage,
    isOtherMainOpBusy: isMainOpBusy && !isMigrating,
    hintNeedSchema: copy.migrateRow.hintNeedSchema,
    hintNeedSourceSchema: copy.migrateRow.hintNeedSourceSchema,
    hintNeedZoteroEnabled: copy.migrateRow.hintNeedZoteroEnabled,
    hintBusy: copy.migrateRow.hintBusy,
  });

  const cleanupHint = resolveCleanupHint({
    isSchemaReady,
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
        setPrescanModal({ key: seq, prescan: result.result });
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
                  <MigrationFailureList
                    failures={migrationReport.failures}
                    onOpenNodeRef={onOpenNodeRef}
                  />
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
          key={prescanModal.key}
          prescan={prescanModal.prescan}
          onConfirm={() => void handleConfirmMigration()}
          onClose={() => setPrescanModal(null)}
          onOpenNodeRef={onOpenNodeRef}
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
