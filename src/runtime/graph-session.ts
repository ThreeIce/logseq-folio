import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as FiberSet from 'effect/FiberSet';
import * as Scope from 'effect/Scope';
import * as Semaphore from 'effect/Semaphore';
import {
  makeCatalogCoordinator,
  type CatalogCoordinator,
} from '../catalog/catalog-coordinator';
import type { CatalogStorageShape } from '../catalog/storage';
import {
  hasUnconfiguredSourceSlots,
  withUnconfiguredSourceScopes,
  type GraphSharedConfigV3,
} from '../config/graph-config';
import {
  createDefaultGraphLocalState,
  createDefaultReadwiseCursor,
  createDefaultZoteroCursor,
  parseLocalPluginSettings,
  type LocalPluginSettingsV2,
  type PerGraphLocalState,
  type ReadwiseLocalState,
  type SourceCursor,
  type ZoteroKeyInfo,
  type ZoteroLocalState,
} from '../config/local-config';
import {
  evaluateSharedSchemaReadiness,
  evaluateSourceSchemaReadiness,
  validateAndResolveConfig,
  type ValidationIssue,
} from '../config/validator';
import { redactError } from '../dev/redact';
import { makeAnchorKey } from '../domain/anchors';
import {
  SOURCE_IDS,
  type DuplicateAnchorConflict,
  type GraphSchemaCatalog,
  type ReferencePageIdentity,
  type SourceId,
  type SyncReport,
  type SyncTrigger,
  type UserFacingError,
} from '../domain/types';
import {
  SOURCE_ERROR_CODES,
  type ErrorDescriptor,
  type SyncWarning,
} from '../i18n/descriptors';
import {
  formatErrorDescriptor,
  formatUnsupportedGraphReason,
  formatUserError,
  getMessages,
} from '../i18n/dictionary';
import type { SupportedLocale } from '../i18n/locale';
import { loadSharedConfig, saveSharedConfig } from '../logseq/config-page-repo';
import { checkDbGraph, getCurrentGraphKey, LogseqSdk } from '../logseq/logseq-sdk';
import {
  captureEditorContext,
  insertReferenceAtCapturedEditor,
  type ReferenceInsertOutcome,
} from '../logseq/reference-inserter';
import { loadAnchoredReferenceIndex, loadSchemaCatalog } from '../logseq/snapshot-loader';
import type {
  LegacySchemaAuditResult,
  LegacySchemaCleanupMode,
  LegacySchemaCleanupReport,
} from '../migration/legacy-schema-audit';
import type {
  MigrationPrescanResult,
  MigrationReport,
} from '../migration/legacy-zotero-domain';
import type { SourceRegistryShape } from '../sources/registry';
import {
  SourceAuthError,
  SourceRateLimitError,
  type SourceCollectionOption,
  type VerifyCredentialsResult,
} from '../sources/types';
import {
  clampPollIntervalMinutes,
  clampStartupDelaySeconds,
  computeAllowedPendingDefaultPropSlots,
  computeAllowedPendingDefaultTagSlots,
  executeSharedSchemaSavePipeline,
  executeSourceSchemaSavePipeline,
  hasSourceSchemaBindingChanges,
  hasSourceSharedConfigChanges,
  mergeSharedSchemaIntoConfig,
  mergeSourceDraftIntoConfig,
  verifySourceCredentialsWithError,
  type DisableSourceResult,
  type EnableSourceInput,
  type EnableSourceResult,
  type InitializeSourceSchemaInput,
  type InitializeSourceSchemaResult,
  type SaveSchemaResult,
  type SaveSourceSettingsInput,
  type SaveSourceSettingsResult,
} from './config-actions';
import { isSourceImportAvailable } from './import-availability';
import { executeImportRun } from './import-runner';
import {
  auditLegacyZoteroSchema as runLegacySchemaAudit,
  executeLegacyZoteroSchemaCleanup,
} from './legacy-schema-cleanup-runner';
import {
  executeZoteroLocalMigration,
  prescanZoteroLocalMigration as runZoteroLocalMigrationPrescan,
} from './migration-runner';
import type { ControllerSnapshot, SessionStoreShape } from './session-store';
import {
  makeSyncScheduler,
  type ScheduledSyncTrigger,
  type SyncSchedulerShape,
} from './sync-scheduler';
import { executeSyncRun, type SyncExecutionOutcome } from './sync-runner';
import {
  MainOperationBusyError,
  makeWriteLane,
  type ActiveMainOperation,
  type SyncSettlement,
  type WriteLaneState,
} from './write-lane';
import {
  buildTokenSecrets,
  mapSourceAuthDescriptor,
  type GraphJobTerminalFailure,
} from './write-session';

export type ConfirmImportResult =
  | {
      readonly ok: true;
      readonly remoteDocId: string;
      readonly page: ReferencePageIdentity;
      readonly action: 'created' | 'updated' | 'noop';
      readonly insertOutcome: ReferenceInsertOutcome;
      readonly warnings: readonly SyncWarning[];
      readonly duplicateConflicts?: readonly DuplicateAnchorConflict[];
    }
  | {
      readonly ok: false;
      readonly kind:
        | 'not_found'
        | 'cancelled'
        | 'transient_error'
        | 'unavailable'
        | 'duplicate_page'
        | GraphJobTerminalFailure['kind'];
      readonly descriptor: ErrorDescriptor;
      readonly rawDetail?: string;
      readonly message: string;
      readonly error?: UserFacingError;
    };

export type OpenImportPickerResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        | 'unsupported_graph'
        | 'not_initialized'
        | 'source_schema_invalid'
        | 'disabled'
        | 'token_invalidated'
        | 'invalid_config'
        | 'busy_importing'
        | 'booting';
      readonly descriptor: ErrorDescriptor;
      readonly rawDetail?: string;
      readonly message: string;
    };

export type PrescanZoteroLocalMigrationResult =
  | {
      readonly ok: true;
      readonly result: MigrationPrescanResult;
    }
  | {
      readonly ok: false;
      readonly error: UserFacingError;
    };

export type StartZoteroLocalMigrationResult =
  | {
      readonly ok: true;
      readonly report: MigrationReport;
    }
  | {
      readonly ok: false;
      readonly error: UserFacingError;
      readonly report?: MigrationReport;
    };

export type AuditLegacyZoteroSchemaResult =
  | {
      readonly ok: true;
      readonly result: LegacySchemaAuditResult;
    }
  | {
      readonly ok: false;
      readonly error: UserFacingError;
    };

export type RunLegacyZoteroSchemaCleanupResult =
  | {
      readonly ok: true;
      readonly report: LegacySchemaCleanupReport;
    }
  | {
      readonly ok: false;
      readonly error: UserFacingError;
      readonly report?: LegacySchemaCleanupReport;
    };

export interface LocalSettingsAdapter {
  read(): LocalPluginSettingsV2;
  write(next: LocalPluginSettingsV2): Promise<void>;
}

export function createLogseqSettingsAdapter(sdk: ILSPluginUser): LocalSettingsAdapter {
  return {
    read(): LocalPluginSettingsV2 {
      return parseLocalPluginSettings(sdk.settings);
    },
    async write(next: LocalPluginSettingsV2): Promise<void> {
      await Promise.resolve(
        sdk.updateSettings({
          version: 2,
          byConfigPageUuid: next.byConfigPageUuid,
          byGraphKey: null,
        }),
      );
    },
  };
}

export function createDefaultCursorForSource(sourceId: SourceId): SourceCursor {
  return sourceId === 'zotero' ? createDefaultZoteroCursor() : createDefaultReadwiseCursor();
}

export function getSourceLocalToken(localState: PerGraphLocalState, sourceId: SourceId): string {
  return sourceId === 'zotero'
    ? localState.sources.zotero.apiKey
    : localState.sources['readwise-reader'].accessToken;
}

export function getSourceLocalCursor(
  localState: PerGraphLocalState,
  sourceId: SourceId,
): SourceCursor {
  return sourceId === 'zotero'
    ? localState.sources.zotero.cursor
    : localState.sources['readwise-reader'].cursor;
}

function getSourceUserId(localState: PerGraphLocalState, sourceId: SourceId): string | null {
  if (sourceId !== 'zotero') {
    return null;
  }
  const zotero = localState.sources.zotero;
  return zotero.keyInfo?.userId ?? zotero.cursor.userId ?? null;
}

function collectAllTokenSecrets(localState: PerGraphLocalState | null): readonly string[] {
  if (localState === null) {
    return [];
  }
  return [
    ...buildTokenSecrets(localState.sources['readwise-reader'].accessToken),
    ...buildTokenSecrets(localState.sources.zotero.apiKey),
  ];
}

function updateSourceSlice(
  localState: PerGraphLocalState,
  sourceId: SourceId,
  updater: (
    slice: ReadwiseLocalState | ZoteroLocalState,
  ) => ReadwiseLocalState | ZoteroLocalState,
): PerGraphLocalState {
  if (sourceId === 'zotero') {
    return {
      sources: {
        ...localState.sources,
        zotero: updater(localState.sources.zotero) as ZoteroLocalState,
      },
    };
  }
  return {
    sources: {
      ...localState.sources,
      'readwise-reader': updater(localState.sources['readwise-reader']) as ReadwiseLocalState,
    },
  };
}

function safeFormatDescriptor(
  locale: SupportedLocale,
  descriptor: ErrorDescriptor,
  rawDetail?: string,
): string {
  const formatted = formatErrorDescriptor(locale, descriptor);
  if (typeof formatted === 'string' && formatted.length > 0) {
    return formatted;
  }
  return rawDetail ?? descriptor.kind;
}

function makeMainOpBusyDescriptor(activeOp: ActiveMainOperation): ErrorDescriptor {
  if (activeOp.kind === 'sync' || activeOp.kind === 'import') {
    return {
      kind: 'main_operation_busy',
      activeOpKind: activeOp.kind,
      sourceId: activeOp.sourceId,
    };
  }
  if (
    (activeOp.kind === 'schema_init' || activeOp.kind === 'schema_save') &&
    activeOp.sourceId !== undefined
  ) {
    return {
      kind: 'main_operation_busy',
      activeOpKind: activeOp.kind,
      sourceId: activeOp.sourceId,
    };
  }
  return {
    kind: 'main_operation_busy',
    activeOpKind: activeOp.kind,
  };
}

function getBlockingOpForImport(laneState: WriteLaneState): ActiveMainOperation | null {
  switch (laneState.kind) {
    case 'idle':
    case 'running_sync':
      return null;
    case 'preempting_sync':
      return {
        kind: 'import',
        sourceId: laneState.sourceId,
        importId: laneState.pendingImportId,
        remoteDocId: '',
      };
    case 'running_import':
      return {
        kind: 'import',
        sourceId: laneState.sourceId,
        importId: laneState.importId,
        remoteDocId: laneState.remoteDocId,
      };
    case 'running_exclusive':
      if (laneState.opKind === 'schema_init' || laneState.opKind === 'schema_save') {
        return {
          kind: laneState.opKind,
          opId: laneState.opId,
          ...(laneState.sourceId !== undefined ? { sourceId: laneState.sourceId } : {}),
        };
      }
      return {
        kind: laneState.opKind,
        opId: laneState.opId,
      };
  }
}

export function makePickerError(
  locale: SupportedLocale,
  reason: Extract<OpenImportPickerResult, { readonly ok: false }>['reason'],
  descriptor: ErrorDescriptor,
  rawDetail?: string,
): OpenImportPickerResult {
  return {
    ok: false,
    reason,
    descriptor,
    ...(rawDetail !== undefined ? { rawDetail } : {}),
    message: safeFormatDescriptor(locale, descriptor, rawDetail),
  };
}

export function makeConfirmImportError(
  locale: SupportedLocale,
  kind: Extract<ConfirmImportResult, { readonly ok: false }>['kind'],
  descriptor: ErrorDescriptor,
  options?: {
    readonly error?: UserFacingError;
    readonly rawDetail?: string;
    readonly message?: string;
  },
): ConfirmImportResult {
  const rawDetail = options?.rawDetail ?? options?.error?.rawDetail;
  let message = options?.message;
  if (message === undefined) {
    if (options?.error) {
      const formatted = formatUserError(locale, options.error);
      message =
        typeof formatted === 'string' && formatted.length > 0
          ? formatted
          : safeFormatDescriptor(locale, descriptor, rawDetail);
    } else {
      message = safeFormatDescriptor(locale, descriptor, rawDetail);
    }
  }
  return {
    ok: false,
    kind,
    descriptor,
    ...(rawDetail !== undefined ? { rawDetail } : {}),
    message,
    ...(options?.error !== undefined ? { error: options.error } : {}),
  };
}

export function buildCancelledSyncOutcome(
  runId: string,
  trigger: SyncTrigger,
  startedAtMs: number,
  finishedAtMs: number,
  nextCursor: SourceCursor,
): SyncExecutionOutcome {
  return {
    kind: 'completed',
    report: {
      runId,
      trigger,
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: new Date(finishedAtMs).toISOString(),
      status: 'cancelled',
      fullRescan: false,
      fetchedDocCount: 0,
      admittedDocCount: 0,
      createdPages: 0,
      updatedPages: 0,
      noOpDocs: 0,
      createdBlocks: 0,
      updatedBlocks: 0,
      totalWriteCalls: 0,
      warnings: [],
      docErrors: [],
      fatalError: null,
    },
    nextCursor,
    preempted: false,
  };
}

export interface GraphSessionDeps {
  readonly sdk: ILSPluginUser;
  readonly store: SessionStoreShape;
  readonly sourceRegistry: SourceRegistryShape;
  readonly settingsAdapter: LocalSettingsAdapter;
  readonly catalogStorage: CatalogStorageShape;
  readonly settleInsert?: () => Promise<void>;
  readonly nowMs: () => number;
}

export interface GraphSessionShape {
  readonly scope: Scope.Closeable;
  readonly isActive: () => boolean;
  readonly close: (reason: 'graph_changed' | 'dispose') => Effect.Effect<void>;
  readonly bootSequence: () => Effect.Effect<ControllerSnapshot>;
  readonly refreshSchemaCatalog: () => Effect.Effect<GraphSchemaCatalog>;
  readonly initializeSchema: (draftConfig: GraphSharedConfigV3) => Effect.Effect<SaveSchemaResult>;
  readonly saveSchemaConfig: (nextConfig: GraphSharedConfigV3) => Effect.Effect<SaveSchemaResult>;
  readonly initializeSourceSchema: (
    sourceId: SourceId,
    input?: InitializeSourceSchemaInput,
  ) => Effect.Effect<InitializeSourceSchemaResult>;
  readonly saveSourceSettings: (
    sourceId: SourceId,
    input: SaveSourceSettingsInput,
  ) => Effect.Effect<SaveSourceSettingsResult>;
  readonly enableSource: (
    sourceId: SourceId,
    input?: EnableSourceInput,
  ) => Effect.Effect<EnableSourceResult>;
  readonly disableSource: (sourceId: SourceId) => Effect.Effect<DisableSourceResult>;
  readonly enableAutoSync: (sourceId: SourceId) => Effect.Effect<SyncExecutionOutcome | null>;
  readonly disableAutoSync: (sourceId: SourceId) => Effect.Effect<void>;
  readonly triggerSync: (
    sourceId: SourceId,
    trigger?: SyncTrigger,
  ) => Effect.Effect<SyncExecutionOutcome | null>;
  readonly cancelSync: (sourceId: SourceId) => boolean;
  readonly cancelPickerScanIfNeeded: (sourceId: SourceId) => Effect.Effect<void>;
  readonly openImportPicker: (
    sourceId: SourceId,
    slashEventUuid?: string,
  ) => Effect.Effect<OpenImportPickerResult>;
  readonly loadLocalAnchoredReferences: (
    sourceId: SourceId,
  ) => Effect.Effect<ReadonlyMap<string, ReferencePageIdentity>>;
  readonly confirmImport: (
    sourceId: SourceId,
    remoteDocId: string,
    titleHint?: string,
  ) => Effect.Effect<ConfirmImportResult>;
  readonly rebuildCatalogCache: (sourceId: SourceId) => Effect.Effect<void>;
  readonly loadSourceCollections: (
    sourceId: SourceId,
  ) => Effect.Effect<readonly SourceCollectionOption[], unknown>;
  readonly prescanZoteroLocalMigration: () => Effect.Effect<PrescanZoteroLocalMigrationResult>;
  readonly startZoteroLocalMigration: () => Effect.Effect<StartZoteroLocalMigrationResult>;
  readonly cancelZoteroLocalMigration: () => boolean;
  readonly auditLegacyZoteroSchema: () => Effect.Effect<AuditLegacyZoteroSchemaResult>;
  readonly runLegacyZoteroSchemaCleanup: (
    mode: LegacySchemaCleanupMode,
  ) => Effect.Effect<RunLegacyZoteroSchemaCleanupResult>;
}

export function makeGraphSession(
  deps: GraphSessionDeps,
): Effect.Effect<GraphSessionShape, never, LogseqSdk> {
  return Effect.gen(function* () {
    const logseqSdk = yield* LogseqSdk;
    const clock = yield* Clock.clockWith(Effect.succeed);
    const { store: rawStore } = deps;
    const scope = yield* Scope.make();
    const configWriteLock = Semaphore.makeUnsafe(1);

    const schedulers = {} as Record<SourceId, SyncSchedulerShape>;
    const catalogs: Partial<Record<SourceId, CatalogCoordinator>> = {};
    const catalogUnsubscribers: Array<() => void> = [];

    for (const sourceId of SOURCE_IDS) {
      schedulers[sourceId] = yield* makeSyncScheduler().pipe(Scope.provide(scope));
      const adapter = deps.sourceRegistry.get(sourceId);
      if (adapter?.catalog) {
        const coordinator = yield* makeCatalogCoordinator({
          driver: adapter.catalog,
          storage: deps.catalogStorage,
        }).pipe(Scope.provide(scope));
        catalogs[sourceId] = coordinator;
      }
    }

    const opsFibers = yield* FiberSet.make<unknown, unknown>().pipe(Scope.provide(scope));
    const bgFibers = yield* FiberSet.make<void, never>().pipe(Scope.provide(scope));

    let active = true;
    let runSequence = 0;
    const lastSyncNotifySignature = new Map<SourceId, string>();
    let lastSharedNotifySignature: string | null = null;
    const activeSyncDeferreds: Partial<
      Record<SourceId, Deferred.Deferred<SyncExecutionOutcome | null>>
    > = {};

    const store: SessionStoreShape = {
      ...rawStore,
      dispatchGraph: (event) => (active ? rawStore.dispatchGraph(event) : rawStore.getSnapshot()),
      dispatchSource: (sourceId, event) =>
        active ? rawStore.dispatchSource(sourceId, event) : rawStore.getSnapshot(),
      resetAllSources: () => (active ? rawStore.resetAllSources() : rawStore.getSnapshot()),
      patch: (partial) => (active ? rawStore.patch(partial) : rawStore.getSnapshot()),
      setUiSurface: (uiSurface) =>
        active ? rawStore.setUiSurface(uiSurface) : rawStore.getSnapshot(),
      setCatalogView: (sourceId, view) =>
        active ? rawStore.setCatalogView(sourceId, view) : rawStore.getSnapshot(),
    };

    for (const sourceId of SOURCE_IDS) {
      const coordinator = catalogs[sourceId];
      if (coordinator) {
        catalogUnsubscribers.push(
          coordinator.subscribe((view) => {
            store.setCatalogView(sourceId, view);
          }),
        );
      }
    }

    const unsubscribeAllCatalogs = (): void => {
      for (const unsub of catalogUnsubscribers) {
        unsub();
      }
      catalogUnsubscribers.length = 0;
    };

    const syncQueuedStates = (deferred: ReadonlyMap<SourceId, SyncTrigger>): void => {
      if (!active) {
        return;
      }
      const snap = store.getSnapshot();
      for (const sourceId of SOURCE_IDS) {
        const queuedTrigger = deferred.get(sourceId);
        const sourceState = snap.sources[sourceId];
        if (queuedTrigger !== undefined) {
          if (sourceState.status === 'idle' || sourceState.status === 'queued') {
            store.dispatchSource(sourceId, { type: 'SOURCE_QUEUED', trigger: queuedTrigger });
          }
        } else if (sourceState.status === 'queued') {
          store.dispatchSource(sourceId, {
            type: 'SOURCE_DEQUEUED',
            nextPollAt: schedulers[sourceId].getNextPollAt(),
          });
        }
      }
    };

    const writeLane = yield* makeWriteLane({
      onResumeSync: (sourceId, trigger) =>
        Effect.gen(function* () {
          if (!active) {
            return;
          }
          const snap = store.getSnapshot();
          const sourceState = snap.sources[sourceId];
          if (
            snap.graph.status === 'ready' &&
            (sourceState.status === 'idle' || sourceState.status === 'queued')
          ) {
            yield* Effect.asVoid(triggerSync(sourceId, trigger));
          }
        }),
      onDeferredChange: syncQueuedStates,
      onStateChange: (activeMainOp) => {
        if (!active) {
          return;
        }
        store.patch({ activeMainOp });
      },
    }).pipe(Scope.provide(scope));

    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        active = false;
        unsubscribeAllCatalogs();
      }),
    );

    const provideSdk = <A, E>(effect: Effect.Effect<A, E, LogseqSdk>): Effect.Effect<A, E> =>
      Effect.provideService(effect, LogseqSdk, logseqSdk);

    const forkBg = (effect: Effect.Effect<void>): Effect.Effect<void> =>
      active
        ? Effect.asVoid(
            FiberSet.run(
              bgFibers,
              Effect.interruptible(effect).pipe(Effect.catchCause(() => Effect.void)),
            ),
          )
        : Effect.void;

    const runInSession = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (!active) {
            return yield* Effect.interrupt;
          }
          const fiber = yield* FiberSet.run(opsFibers, Effect.interruptible(effect));
          const exit = yield* restore(Fiber.await(fiber)).pipe(
            Effect.onInterrupt(() => Fiber.interrupt(fiber)),
          );
          if (Exit.isSuccess(exit)) {
            return exit.value as A;
          }
          return yield* Effect.failCause(exit.cause as Cause.Cause<E>);
        }),
      );

    const pickerError = (
      reason: Extract<OpenImportPickerResult, { readonly ok: false }>['reason'],
      descriptor: ErrorDescriptor,
      rawDetail?: string,
    ): OpenImportPickerResult =>
      makePickerError(store.getSnapshot().locale, reason, descriptor, rawDetail);

    const confirmImportError = (
      kind: Extract<ConfirmImportResult, { readonly ok: false }>['kind'],
      descriptor: ErrorDescriptor,
      options?: {
        readonly error?: UserFacingError;
        readonly rawDetail?: string;
        readonly message?: string;
      },
    ): ConfirmImportResult =>
      makeConfirmImportError(store.getSnapshot().locale, kind, descriptor, options);

    const logRedacted = (label: string, secrets: readonly string[], error: unknown): Effect.Effect<void> =>
      Effect.sync(() => {
        console.error(label, redactError(error, secrets));
      });

    const maybeNotifySharedSchemaIssue = (error: UserFacingError): Effect.Effect<void> => {
      const snap = store.getSnapshot();
      if (snap.uiSurface.kind === 'panel') {
        return Effect.void;
      }
      if (typeof deps.sdk.UI?.showMsg !== 'function') {
        return Effect.void;
      }
      const summary = formatUserError(snap.locale, error);
      const signature = `shared|${error.code}|${summary}`;
      if (lastSharedNotifySignature === signature) {
        return Effect.void;
      }
      lastSharedNotifySignature = signature;
      return Effect.promise(() =>
        Promise.resolve(deps.sdk.UI.showMsg(summary, 'error')).catch(() => undefined),
      );
    };

    const maybeNotifySyncIssue = (
      sourceId: SourceId,
      trigger: SyncTrigger,
      subject:
        | { readonly kind: 'report'; readonly report: SyncReport }
        | {
            readonly kind: 'terminal_failure';
            readonly failure: Extract<
              GraphJobTerminalFailure,
              {
                readonly kind:
                  | 'token_invalidated'
                  | 'source_schema_invalid'
                  | 'config_missing'
                  | 'invalid_config';
              }
            >;
          },
    ): Effect.Effect<void> => {
      const snap = store.getSnapshot();
      const messages = getMessages(snap.locale);
      const sourceLabel = messages.syncStatus.sources[sourceId];

      let summary: string;
      let severity: 'error' | 'warning';
      let signature: string;

      if (subject.kind === 'terminal_failure') {
        if (subject.failure.kind === 'source_schema_invalid') {
          summary = formatUserError(snap.locale, subject.failure.error);
        } else {
          summary = messages.duplicateConflicts.syncSummaryFatal(sourceLabel);
        }
        severity = 'error';
        signature = `terminal|${subject.failure.kind}|${subject.failure.error.code}`;
      } else {
        const { report } = subject;
        if (report.status === 'cancelled') {
          return Effect.void;
        }
        const fatalError = report.fatalError;
        const duplicateConflicts = report.duplicateConflicts ?? [];
        const nonDupDocErrors = report.docErrors.filter(
          (e) => e.code !== SOURCE_ERROR_CODES.duplicateSourceAnchor,
        );
        const dupCount = duplicateConflicts.length;
        const failedCount =
          nonDupDocErrors.length > 0
            ? nonDupDocErrors.length
            : dupCount === 0
              ? report.docErrors.length
              : 0;

        if (fatalError === null && report.docErrors.length === 0 && dupCount === 0) {
          lastSyncNotifySignature.delete(sourceId);
          return Effect.void;
        }

        if (fatalError !== null) {
          summary = messages.duplicateConflicts.syncSummaryFatal(sourceLabel);
        } else if (failedCount > 0 && dupCount > 0) {
          summary = messages.duplicateConflicts.syncSummaryMixed(
            sourceLabel,
            failedCount,
            dupCount,
          );
        } else if (failedCount > 0) {
          summary = messages.duplicateConflicts.syncSummaryOnlyFailures(sourceLabel, failedCount);
        } else {
          summary = messages.duplicateConflicts.syncSummaryOnlyDuplicates(sourceLabel, dupCount);
        }

        const hasPageDuplicate = duplicateConflicts.some((conflict) => conflict.kind === 'page');
        severity =
          fatalError !== null || failedCount > 0 || hasPageDuplicate ? 'error' : 'warning';

        const nonDupErrorIds = nonDupDocErrors
          .map((e) => `${e.remoteDocId}:${e.code}`)
          .sort()
          .join(',');
        const dupSignature = duplicateConflicts
          .map((c) => `${c.key}#${c.copies.length}`)
          .sort()
          .join(',');
        signature = [report.status, fatalError?.code ?? '', nonDupErrorIds, dupSignature].join('|');
      }

      if (snap.uiSurface.kind === 'panel') {
        return Effect.void;
      }
      if (typeof deps.sdk.UI?.showMsg !== 'function') {
        return Effect.void;
      }
      if (trigger === 'manual' || lastSyncNotifySignature.get(sourceId) !== signature) {
        lastSyncNotifySignature.set(sourceId, signature);
        return Effect.promise(() =>
          Promise.resolve(deps.sdk.UI.showMsg(summary, severity)).catch(() => undefined),
        );
      }
      return Effect.void;
    };

    const updateGraphLocalState = (
      configPageUuid: string,
      updater: (current: PerGraphLocalState) => PerGraphLocalState,
    ): Effect.Effect<PerGraphLocalState, unknown> =>
      configWriteLock.withPermit(
        Effect.tryPromise(async () => {
          const all = deps.settingsAdapter.read();
          const current = all.byConfigPageUuid[configPageUuid] ?? createDefaultGraphLocalState();
          const next = updater(current);
          await deps.settingsAdapter.write({
            version: 2,
            byConfigPageUuid: {
              ...all.byConfigPageUuid,
              [configPageUuid]: next,
            },
          });
          return next;
        }),
      );

    const tryUpdateGraphLocalState = (
      configPageUuid: string,
      updater: (current: PerGraphLocalState) => PerGraphLocalState,
      secrets: readonly string[],
    ): Effect.Effect<PerGraphLocalState | null> =>
      updateGraphLocalState(configPageUuid, updater).pipe(
        Effect.catch((error) =>
          logRedacted('[logseq-folio] failed to persist local graph state', secrets, error).pipe(
            Effect.as(null),
          ),
        ),
      );

    const removeGraphLocalState = (configPageUuid: string): Effect.Effect<void, unknown> =>
      configWriteLock.withPermit(
        Effect.tryPromise(async () => {
          const current = deps.settingsAdapter.read();
          if (!(configPageUuid in current.byConfigPageUuid)) {
            return;
          }
          const nextByUuid = { ...current.byConfigPageUuid };
          delete nextByUuid[configPageUuid];
          await deps.settingsAdapter.write({
            version: 2,
            byConfigPageUuid: nextByUuid,
          });
        }),
      );

    const tryRemoveGraphLocalState = (
      configPageUuid: string,
      secrets: readonly string[],
    ): Effect.Effect<void> =>
      removeGraphLocalState(configPageUuid).pipe(
        Effect.catch((error) =>
          logRedacted('[logseq-folio] failed to remove local graph state', secrets, error),
        ),
      );

    const tryBindCatalog = (
      sourceId: SourceId,
      configPageUuid: string,
      token: string,
      includePureFeed: boolean,
      userId?: string | null,
    ): Effect.Effect<void> => {
      const coordinator = catalogs[sourceId];
      if (!coordinator) {
        return Effect.void;
      }
      return coordinator
        .bindGraph({
          configPageUuid,
          token,
          includePureFeed,
          ...(userId !== undefined ? { userId } : {}),
        })
        .pipe(
          Effect.catchDefect((error) =>
            logRedacted(
              '[logseq-folio] failed to bind catalog cache',
              buildTokenSecrets(token),
              error,
            ),
          ),
          Effect.andThen(Effect.suspend(() => (active ? Effect.void : Effect.interrupt))),
        );
    };

    const stopAllSchedulersAndDeferred = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        for (const sid of SOURCE_IDS) {
          yield* schedulers[sid].clear();
          yield* writeLane.dropDeferredSync(sid);
        }
      });

    const cancelAllCatalogScans = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        for (const sid of SOURCE_IDS) {
          const coordinator = catalogs[sid];
          if (coordinator) {
            yield* forkBg(coordinator.cancelActiveScan());
          }
        }
      });

    const unbindAllCatalogs = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        for (const sid of SOURCE_IDS) {
          const coordinator = catalogs[sid];
          if (coordinator) {
            yield* forkBg(coordinator.unbindGraph());
          }
        }
      });

    const clearSourceLocalCache = (
      sourceId: SourceId,
      configPageUuid: string,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* writeLane.cancelActiveSync(sourceId, 'user');
        yield* writeLane.dropDeferredSync(sourceId);
        const coord = catalogs[sourceId];
        if (coord) {
          yield* coord.unbindGraph().pipe(Effect.catchDefect(() => Effect.void));
        }
        yield* deps.catalogStorage.removeDocs(configPageUuid, sourceId).pipe(Effect.ignore);
        const adapter = deps.sourceRegistry.get(sourceId);
        if (adapter?.catalog?.onCacheReset) {
          yield* adapter.catalog.onCacheReset().pipe(Effect.ignore);
        }
      });

    const pauseSourcesForSharedSchemaInvalid = (
      localState: PerGraphLocalState | null,
      graphConfig: GraphSharedConfigV3 | null,
      schemaCatalog: GraphSchemaCatalog | null,
    ): void => {
      const snap = store.getSnapshot();
      for (const sid of SOURCE_IDS) {
        const wasEnabled =
          localState?.sources[sid].enabled === true ||
          snap.sources[sid].status !== 'disconnected';
        if (wasEnabled) {
          store.dispatchSource(sid, { type: 'SOURCE_SHARED_PAUSED' });
        } else {
          const readiness = evaluateSourceSchemaReadiness(sid, graphConfig, schemaCatalog);
          if (readiness.status === 'ready') {
            store.dispatchSource(sid, {
              type: 'SOURCE_DISCONNECTED',
              reason: 'disabled',
              error: null,
            });
          } else {
            store.dispatchSource(sid, {
              type: 'SOURCE_SCHEMA_INVALIDATED',
              error: null,
            });
          }
        }
      }
    };

    const degradeSharedSchema = (
      configPageUuid: string,
      error: UserFacingError,
      localStateFallback: PerGraphLocalState | null,
      options?: {
        readonly mode?: 'boot' | 'job';
        readonly graphKey?: string;
        readonly schemaCatalog?: GraphSchemaCatalog;
        readonly graphConfig?: GraphSharedConfigV3;
        readonly unconfiguredOnly?: boolean;
        readonly notifyIfPanelClosed?: boolean;
      },
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (!active) {
          return;
        }
        const snap = store.getSnapshot();
        const effectiveLocal = snap.localState ?? localStateFallback;
        const hadEnabledSource =
          effectiveLocal !== null &&
          SOURCE_IDS.some((sid) => effectiveLocal.sources[sid].enabled === true);

        yield* stopAllSchedulersAndDeferred();
        yield* cancelAllCatalogScans();
        if (options?.schemaCatalog !== undefined || options?.graphConfig !== undefined) {
          store.patch({
            ...(options.schemaCatalog !== undefined
              ? { schemaCatalog: options.schemaCatalog }
              : {}),
            ...(options.graphConfig !== undefined ? { graphConfig: options.graphConfig } : {}),
          });
        }
        if (options?.unconfiguredOnly === true) {
          if (options.mode === 'boot') {
            store.dispatchGraph({
              type: 'BOOT_UNINITIALIZED',
              graphKey: options.graphKey ?? snap.graph.graphKey ?? '',
              configPageUuid,
            });
          } else {
            store.dispatchGraph({
              type: 'JOB_UNINITIALIZED',
              configPageUuid,
              error: null,
            });
          }
        } else if (options?.mode === 'boot') {
          store.dispatchGraph({
            type: 'BOOT_INVALID_CONFIG',
            graphKey: options.graphKey ?? snap.graph.graphKey ?? '',
            configPageUuid,
            error,
          });
        } else {
          store.dispatchGraph({
            type: 'JOB_INVALID_CONFIG',
            configPageUuid,
            error,
          });
        }
        const latestSnap = store.getSnapshot();
        pauseSourcesForSharedSchemaInvalid(
          latestSnap.localState ?? effectiveLocal,
          latestSnap.graphConfig,
          latestSnap.schemaCatalog,
        );
        if (options?.notifyIfPanelClosed && hadEnabledSource && options.unconfiguredOnly !== true) {
          yield* maybeNotifySharedSchemaIssue(error);
        }
      });

    const degradeSourceSchema = (
      sourceId: SourceId,
      configPageUuid: string | null,
      error: UserFacingError | null,
      localStateFallback: PerGraphLocalState | null,
      options?: {
        readonly schemaCatalog?: GraphSchemaCatalog;
        readonly graphConfig?: GraphSharedConfigV3;
        readonly notify?: boolean;
      },
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (!active) {
          return;
        }
        if (options?.schemaCatalog !== undefined || options?.graphConfig !== undefined) {
          store.patch({
            ...(options.schemaCatalog !== undefined
              ? { schemaCatalog: options.schemaCatalog }
              : {}),
            ...(options.graphConfig !== undefined ? { graphConfig: options.graphConfig } : {}),
          });
        }
        const snap = store.getSnapshot();
        const baseLocal = snap.localState ?? localStateFallback;
        const wasEnabled =
          baseLocal?.sources[sourceId].enabled === true ||
          snap.sources[sourceId].status !== 'disconnected';

        yield* writeLane.cancelActiveSync(sourceId, 'user');
        yield* writeLane.dropDeferredSync(sourceId);
        yield* schedulers[sourceId].clear();
        const coordinator = catalogs[sourceId];
        if (coordinator) {
          yield* forkBg(coordinator.cancelActiveScan());
        }

        if (wasEnabled) {
          if (baseLocal !== null) {
            const patchedLocal = updateSourceSlice(baseLocal, sourceId, (slice) => ({
              ...slice,
              enabled: false,
            }));
            store.patch({ localState: patchedLocal });
            if (configPageUuid !== null) {
              const persisted = yield* tryUpdateGraphLocalState(
                configPageUuid,
                (current) =>
                  updateSourceSlice(current, sourceId, (slice) => ({
                    ...slice,
                    enabled: false,
                  })),
                buildTokenSecrets(getSourceLocalToken(baseLocal, sourceId)),
              );
              if (!active) {
                return;
              }
              if (persisted !== null) {
                store.patch({ localState: persisted });
              }
            }
          }
          store.dispatchSource(sourceId, {
            type: 'SOURCE_SCHEMA_INVALIDATED',
            error,
          });
          if (options?.notify && error !== null && configPageUuid !== null) {
            yield* maybeNotifySyncIssue(sourceId, 'poll', {
              kind: 'terminal_failure',
              failure: {
                kind: 'source_schema_invalid',
                sourceId,
                configPageUuid,
                error,
              },
            });
          }
        } else {
          store.dispatchSource(sourceId, {
            type: 'SOURCE_SCHEMA_INVALIDATED',
            error: null,
          });
        }
      });

    const applyJobTerminalFailure = (
      failure: GraphJobTerminalFailure,
      configPageUuid: string | null,
      localStateFallback: PerGraphLocalState | null,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (!active) {
          return;
        }
        const snap = store.getSnapshot();
        const graphKey = snap.graph.graphKey;

        switch (failure.kind) {
          case 'token_invalidated': {
            const sid = failure.sourceId;
            yield* writeLane.cancelActiveSync(sid, 'user');
            yield* schedulers[sid].clear();
            const coordinator = catalogs[sid];
            if (coordinator) {
              yield* forkBg(coordinator.cancelActiveScan());
            }
            const baseLocal = snap.localState ?? localStateFallback;
            if (baseLocal !== null) {
              const patchedLocal = updateSourceSlice(baseLocal, sid, (slice) => ({
                ...slice,
                enabled: false,
              }));
              store.patch({ localState: patchedLocal });
              if (configPageUuid !== null) {
                const persisted = yield* tryUpdateGraphLocalState(
                  configPageUuid,
                  (current) =>
                    updateSourceSlice(current, sid, (slice) => ({
                      ...slice,
                      enabled: false,
                    })),
                  buildTokenSecrets(getSourceLocalToken(baseLocal, sid)),
                );
                if (!active) {
                  return;
                }
                if (persisted !== null) {
                  store.patch({ localState: persisted });
                }
              }
            }
            store.dispatchSource(sid, {
              type: 'SOURCE_TOKEN_INVALIDATED',
              error: failure.error,
            });
            break;
          }

          case 'source_schema_invalid': {
            yield* degradeSourceSchema(
              failure.sourceId,
              failure.configPageUuid ?? configPageUuid,
              failure.unconfiguredOnly === true ? null : failure.error,
              localStateFallback,
              {
                ...(failure.schemaCatalog !== undefined
                  ? { schemaCatalog: failure.schemaCatalog }
                  : {}),
                ...(failure.graphConfig !== undefined
                  ? { graphConfig: failure.graphConfig }
                  : {}),
                notify: false,
              },
            );
            break;
          }

          case 'invalid_config': {
            yield* degradeSharedSchema(
              failure.configPageUuid,
              failure.error,
              localStateFallback,
              {
                mode: 'job',
                ...(failure.schemaCatalog !== undefined
                  ? { schemaCatalog: failure.schemaCatalog }
                  : {}),
                ...(failure.graphConfig !== undefined
                  ? { graphConfig: failure.graphConfig }
                  : {}),
                ...(failure.unconfiguredOnly === true ? { unconfiguredOnly: true } : {}),
                notifyIfPanelClosed: false,
              },
            );
            break;
          }

          case 'config_missing': {
            yield* stopAllSchedulersAndDeferred();
            yield* unbindAllCatalogs();
            const secrets = collectAllTokenSecrets(snap.localState ?? localStateFallback);
            store.patch({
              graphConfig: null,
              configPageUuid: null,
              localState: createDefaultGraphLocalState(),
            });
            if (configPageUuid !== null) {
              yield* tryRemoveGraphLocalState(configPageUuid, secrets);
              if (!active) {
                return;
              }
            }
            store.dispatchGraph({ type: 'JOB_CONFIG_MISSING', error: null });
            store.resetAllSources();
            break;
          }

          case 'unsupported_graph': {
            yield* stopAllSchedulersAndDeferred();
            yield* unbindAllCatalogs();
            store.setUiSurface({ kind: 'closed' });
            store.dispatchGraph({
              type: 'GRAPH_UNSUPPORTED',
              graphKey,
              reason: failure.reason,
            });
            store.resetAllSources();
            break;
          }
        }
      });

    const createCatalogAuthErrorHandler = (
      sourceId: SourceId,
    ): ((error: SourceAuthError) => void) => {
      const snap = store.getSnapshot();
      const configPageUuid = snap.configPageUuid;
      const localStateAtStart = snap.localState;
      const secrets = localStateAtStart
        ? buildTokenSecrets(getSourceLocalToken(localStateAtStart, sourceId))
        : [];
      return (error: SourceAuthError) => {
        if (!active) {
          return;
        }
        const userError = store.makeError(
          error.code,
          mapSourceAuthDescriptor(sourceId, error),
          true,
          deps.nowMs(),
          secrets,
          error.message,
        );
        Effect.runFork(
          Effect.provideService(
            forkBg(
              applyJobTerminalFailure(
                { kind: 'token_invalidated', sourceId, error: userError },
                configPageUuid,
                localStateAtStart,
              ),
            ),
            Clock.Clock,
            clock,
          ),
        );
      };
    };

    const handleScheduledTrigger = (
      sourceId: SourceId,
      trigger: ScheduledSyncTrigger,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (!active) {
          return;
        }
        const snap = store.getSnapshot();
        const sourceState = snap.sources[sourceId];
        if (snap.graph.status !== 'ready' || sourceState.status === 'disconnected') {
          yield* schedulers[sourceId].clear();
          return;
        }
        yield* Effect.asVoid(triggerSync(sourceId, trigger));
      });

    const reconcileSourcesAfterSharedReady = (
      configPageUuid: string,
      graphConfig: GraphSharedConfigV3,
      schemaCatalog: GraphSchemaCatalog,
      initialLocalState: PerGraphLocalState,
      options: { readonly isBoot: boolean; readonly notify: boolean },
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        let currentLocal = initialLocalState;
        for (const sourceId of SOURCE_IDS) {
          const slice = currentLocal.sources[sourceId];
          const token = getSourceLocalToken(currentLocal, sourceId);
          const readiness = evaluateSourceSchemaReadiness(sourceId, graphConfig, schemaCatalog);

          if (readiness.status !== 'ready') {
            if (slice.enabled) {
              const nowMs = yield* Clock.currentTimeMillis;
              const issues: readonly ValidationIssue[] =
                readiness.status === 'unready' ? readiness.issues : [];
              const hasIssues = issues.length > 0;
              const sourceError = hasIssues
                ? store.makeError(
                    SOURCE_ERROR_CODES.sourceSchemaInvalid,
                    { kind: 'source_schema_invalid', sourceId, issues },
                    true,
                    nowMs,
                    buildTokenSecrets(token),
                  )
                : null;
              const patchedLocal = updateSourceSlice(currentLocal, sourceId, (s) => ({
                ...s,
                enabled: false,
              }));
              currentLocal = patchedLocal;
              store.patch({ localState: patchedLocal });
              const persisted = yield* tryUpdateGraphLocalState(
                configPageUuid,
                (existing) =>
                  updateSourceSlice(existing, sourceId, (s) => ({
                    ...s,
                    enabled: false,
                  })),
                buildTokenSecrets(token),
              );
              if (!active) {
                return;
              }
              if (persisted !== null) {
                currentLocal = persisted;
                store.patch({ localState: persisted });
              }
              store.dispatchSource(sourceId, {
                type: 'SOURCE_SCHEMA_INVALIDATED',
                error: sourceError,
              });
              if (options.notify && sourceError !== null) {
                yield* maybeNotifySyncIssue(sourceId, 'poll', {
                  kind: 'terminal_failure',
                  failure: {
                    kind: 'source_schema_invalid',
                    sourceId,
                    configPageUuid,
                    error: sourceError,
                  },
                });
              }
            } else {
              store.dispatchSource(sourceId, {
                type: 'SOURCE_SCHEMA_INVALIDATED',
                error: null,
              });
            }
            continue;
          }

          if (slice.enabled && token.trim().length > 0) {
            const includePureFeed =
              sourceId === 'readwise-reader'
                ? graphConfig.sources['readwise-reader'].importRules.includePureFeed
                : false;
            const userId = getSourceUserId(currentLocal, sourceId);
            yield* tryBindCatalog(sourceId, configPageUuid, token, includePureFeed, userId);

            let nextPollAt: string | null = null;
            if (slice.autoSyncEnabled) {
              nextPollAt = options.isBoot
                ? yield* schedulers[sourceId].scheduleAfterBootEnabled(
                    slice.startupDelaySeconds,
                    slice.pollIntervalMinutes,
                    (trigger) => handleScheduledTrigger(sourceId, trigger),
                  )
                : yield* schedulers[sourceId].scheduleNextPoll(
                    slice.pollIntervalMinutes,
                    (trigger) => handleScheduledTrigger(sourceId, trigger),
                  );
            }

            store.dispatchSource(sourceId, {
              type: 'SOURCE_CONNECTED',
              nextPollAt,
            });
          } else {
            if (slice.enabled && token.trim().length === 0) {
              const patchedLocal = updateSourceSlice(currentLocal, sourceId, (s) => ({
                ...s,
                enabled: false,
              }));
              currentLocal = patchedLocal;
              store.patch({ localState: patchedLocal });
              const persisted = yield* tryUpdateGraphLocalState(
                configPageUuid,
                (existing) =>
                  updateSourceSlice(existing, sourceId, (s) => ({
                    ...s,
                    enabled: false,
                  })),
                [],
              );
              if (!active) {
                return;
              }
              if (persisted !== null) {
                currentLocal = persisted;
                store.patch({ localState: persisted });
              }
            }
            const currentSourceState = store.getSnapshot().sources[sourceId];
            if (
              currentSourceState.status !== 'disconnected' ||
              currentSourceState.reason !== 'token_invalidated'
            ) {
              store.dispatchSource(sourceId, {
                type: 'SOURCE_DISCONNECTED',
                reason: 'disabled',
                error: null,
              });
            }
          }
        }
      });

    const reconcileLiveSchemaCatalog = (
      catalog: GraphSchemaCatalog,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (!active) {
          return;
        }
        store.patch({ schemaCatalog: catalog });
        const snap = store.getSnapshot();
        if (
          snap.graph.status !== 'ready' ||
          snap.graphConfig === null ||
          snap.configPageUuid === null
        ) {
          return;
        }

        const sharedReadiness = evaluateSharedSchemaReadiness(snap.graphConfig, catalog);
        if (!sharedReadiness.ready) {
          const nowMs = yield* Clock.currentTimeMillis;
          const unconfiguredOnly = sharedReadiness.issues.length === 0;
          const sharedError = store.makeError(
            unconfiguredOnly
              ? SOURCE_ERROR_CODES.schemaNotInitialized
              : 'INVALID_CONFIG_BINDINGS',
            unconfiguredOnly
              ? { kind: 'schema_not_initialized' }
              : { kind: 'config_bindings_invalid', issues: sharedReadiness.issues },
            true,
            nowMs,
          );
          yield* degradeSharedSchema(snap.configPageUuid, sharedError, snap.localState, {
            mode: 'job',
            ...(unconfiguredOnly ? { unconfiguredOnly: true } : {}),
            notifyIfPanelClosed: !unconfiguredOnly,
          });
          return;
        }

        for (const sourceId of SOURCE_IDS) {
          const latestSnap = store.getSnapshot();
          if (latestSnap.graph.status !== 'ready' || latestSnap.graphConfig === null) {
            return;
          }
          const readiness = evaluateSourceSchemaReadiness(sourceId, latestSnap.graphConfig, catalog);
          const currentSource = latestSnap.sources[sourceId];
          const localSlice = latestSnap.localState?.sources[sourceId];
          if (readiness.status !== 'ready') {
            const nowMs = yield* Clock.currentTimeMillis;
            const issues: readonly ValidationIssue[] =
              readiness.status === 'unready' ? readiness.issues : [];
            const token =
              latestSnap.localState !== null
                ? getSourceLocalToken(latestSnap.localState, sourceId)
                : '';
            const sourceError =
              issues.length > 0
                ? store.makeError(
                    SOURCE_ERROR_CODES.sourceSchemaInvalid,
                    { kind: 'source_schema_invalid', sourceId, issues },
                    true,
                    nowMs,
                    buildTokenSecrets(token),
                  )
                : null;
            if (localSlice?.enabled === true || currentSource.status !== 'disconnected') {
              yield* degradeSourceSchema(
                sourceId,
                latestSnap.configPageUuid,
                sourceError,
                latestSnap.localState,
                { notify: sourceError !== null },
              );
            } else if (
              currentSource.status === 'disconnected' &&
              currentSource.reason !== 'schema_uninitialized'
            ) {
              store.dispatchSource(sourceId, {
                type: 'SOURCE_SCHEMA_INVALIDATED',
                error: null,
              });
            }
          } else if (
            currentSource.status === 'disconnected' &&
            currentSource.reason === 'schema_uninitialized'
          ) {
            store.dispatchSource(sourceId, {
              type: 'SOURCE_DISCONNECTED',
              reason: 'disabled',
              error: null,
            });
          }
        }
      });

    const bootSequence = (): Effect.Effect<ControllerSnapshot> =>
      runInSession(
        Effect.gen(function* () {
          const bootExit = yield* Effect.exit(
            Effect.gen(function* () {
              const [isDb] = yield* Effect.all(
                [provideSdk(checkDbGraph()), store.refreshLocale()],
                { concurrency: 'unbounded' },
              );
              if (!isDb) {
                store.dispatchGraph({
                  type: 'GRAPH_UNSUPPORTED',
                  graphKey: null,
                  reason: 'not_db_graph',
                });
                return store.getSnapshot();
              }

              const graphKey = yield* provideSdk(getCurrentGraphKey());
              if (!graphKey) {
                store.dispatchGraph({
                  type: 'GRAPH_UNSUPPORTED',
                  graphKey: null,
                  reason: 'no_active_graph',
                });
                return store.getSnapshot();
              }

              store.dispatchGraph({ type: 'BOOT_START', graphKey });

              const [loadedConfig, schemaCatalog] = yield* Effect.all(
                [provideSdk(loadSharedConfig()), provideSdk(loadSchemaCatalog())],
                { concurrency: 'unbounded' },
              );

              store.patch({ schemaCatalog });

              if (loadedConfig === null) {
                store.patch({
                  graphConfig: null,
                  configPageUuid: null,
                  localState: createDefaultGraphLocalState(),
                });
                store.dispatchGraph({
                  type: 'BOOT_UNINITIALIZED',
                  graphKey,
                });
                return store.getSnapshot();
              }

              const allSettings = deps.settingsAdapter.read();
              const pageUuid = loadedConfig.pageUuid;
              const existingLocal = allSettings.byConfigPageUuid[pageUuid] ?? null;
              const resolvedLocal = existingLocal ?? createDefaultGraphLocalState();

              if (loadedConfig.error !== undefined || !loadedConfig.config) {
                const nowMs = yield* Clock.currentTimeMillis;
                const malformedError = store.makeError(
                  'INVALID_GRAPH_CONFIG',
                  {
                    kind: 'config_malformed',
                    ...(loadedConfig.errorKind !== undefined
                      ? { errorKind: loadedConfig.errorKind }
                      : {}),
                    ...(loadedConfig.error !== undefined ? { detail: loadedConfig.error } : {}),
                  },
                  true,
                  nowMs,
                  [],
                  loadedConfig.error,
                );
                store.patch({
                  graphConfig: null,
                  configPageUuid: pageUuid,
                  localState: resolvedLocal,
                });
                yield* degradeSharedSchema(pageUuid, malformedError, resolvedLocal, {
                  mode: 'boot',
                  graphKey,
                  notifyIfPanelClosed: true,
                });
                return store.getSnapshot();
              }

              const sharedReadiness = evaluateSharedSchemaReadiness(
                loadedConfig.config,
                schemaCatalog,
              );
              if (!sharedReadiness.ready) {
                store.patch({
                  graphConfig: loadedConfig.config,
                  configPageUuid: pageUuid,
                  localState: resolvedLocal,
                });
                if (sharedReadiness.issues.length === 0) {
                  store.dispatchGraph({
                    type: 'BOOT_UNINITIALIZED',
                    graphKey,
                    configPageUuid: pageUuid,
                  });
                  pauseSourcesForSharedSchemaInvalid(
                    resolvedLocal,
                    loadedConfig.config,
                    schemaCatalog,
                  );
                  return store.getSnapshot();
                }
                const nowMs = yield* Clock.currentTimeMillis;
                const sharedError = store.makeError(
                  'INVALID_CONFIG_BINDINGS',
                  { kind: 'config_bindings_invalid', issues: sharedReadiness.issues },
                  true,
                  nowMs,
                );
                yield* degradeSharedSchema(pageUuid, sharedError, resolvedLocal, {
                  mode: 'boot',
                  graphKey,
                  notifyIfPanelClosed: true,
                });
                return store.getSnapshot();
              }

              store.patch({
                graphConfig: loadedConfig.config,
                configPageUuid: pageUuid,
                localState: resolvedLocal,
              });
              store.dispatchGraph({
                type: 'BOOT_READY',
                graphKey,
                configPageUuid: pageUuid,
              });

              yield* reconcileSourcesAfterSharedReady(
                pageUuid,
                loadedConfig.config,
                schemaCatalog,
                resolvedLocal,
                { isBoot: true, notify: true },
              );

              return store.getSnapshot();
            }),
          );

          if (Exit.isSuccess(bootExit)) {
            return bootExit.value;
          }
          if (Exit.hasInterrupts(bootExit)) {
            return yield* Effect.interrupt;
          }
          const error = Cause.squash(bootExit.cause);
          const snap = store.getSnapshot();
          const secrets = collectAllTokenSecrets(snap.localState);
          const message = redactError(error, secrets);
          console.error('[logseq-folio] boot failed:', message);
          const nowMs = yield* Clock.currentTimeMillis;
          const bootError = store.makeError(
            'BOOT_FAILED',
            { kind: 'raw', detail: message },
            true,
            nowMs,
            secrets,
            message,
          );
          if (snap.configPageUuid !== null) {
            store.dispatchGraph({
              type: 'BOOT_INVALID_CONFIG',
              graphKey: snap.graph.graphKey ?? '',
              configPageUuid: snap.configPageUuid,
              error: bootError,
            });
          } else {
            store.dispatchGraph({
              type: 'BOOT_UNINITIALIZED',
              graphKey: snap.graph.graphKey ?? '',
              error: bootError,
            });
          }
          return store.getSnapshot();
        }),
      );

    const refreshSchemaCatalog = (): Effect.Effect<GraphSchemaCatalog> =>
      runInSession(
        Effect.gen(function* () {
          const catalog = yield* provideSdk(loadSchemaCatalog()).pipe(Effect.orDie);
          if (writeLane.getState().kind === 'idle') {
            yield* reconcileLiveSchemaCatalog(catalog);
          } else {
            store.patch({ schemaCatalog: catalog });
          }
          return catalog;
        }),
      );

    const initializeSchema = (
      draftConfig: GraphSharedConfigV3,
    ): Effect.Effect<SaveSchemaResult> =>
      runInSession(
        Effect.gen(function* () {
          const initialSnap = store.getSnapshot();
          if (
            writeLane.getState().kind === 'idle' &&
            ((initialSnap.graph.status !== 'uninitialized' &&
              initialSnap.graph.status !== 'invalid_config') ||
              initialSnap.graph.graphKey === null)
          ) {
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              error: store.makeError(
                'INVALID_LIFECYCLE_STATE',
                {
                  kind: 'invalid_lifecycle_state',
                  operation: 'initialize',
                  status: initialSnap.graph.status,
                },
                true,
                nowMs,
              ),
            };
          }

          runSequence += 1;
          const opNowMs = yield* Clock.currentTimeMillis;
          const opId = `schema-init-${opNowMs.toString(36)}-${runSequence.toString(36)}`;

          const exclusiveExit = yield* Effect.exit(
            writeLane.runExclusive<SaveSchemaResult>({
              opKind: 'schema_init',
              opId,
              task: () =>
                Effect.gen(function* () {
                  const snap = store.getSnapshot();
                  const graphKey = snap.graph.graphKey;
                  if (
                    (snap.graph.status !== 'uninitialized' &&
                      snap.graph.status !== 'invalid_config') ||
                    graphKey === null
                  ) {
                    const nowMs = yield* Clock.currentTimeMillis;
                    return {
                      ok: false as const,
                      error: store.makeError(
                        'INVALID_LIFECYCLE_STATE',
                        {
                          kind: 'invalid_lifecycle_state',
                          operation: 'initialize',
                          status: snap.graph.status,
                        },
                        true,
                        nowMs,
                      ),
                    };
                  }

                  const prevConfigPageUuid = snap.configPageUuid;
                  const wasInvalidConfig = snap.graph.status === 'invalid_config';
                  store.dispatchGraph({ type: 'INIT_START', graphKey });

                  const pipelineResult = yield* configWriteLock.withPermit(
                    Effect.gen(function* () {
                      const lockedSnap = store.getSnapshot();
                      const effectiveDraft =
                        lockedSnap.graphConfig !== null
                          ? mergeSharedSchemaIntoConfig(lockedSnap.graphConfig, draftConfig)
                          : withUnconfiguredSourceScopes(draftConfig);
                      return yield* provideSdk(
                        executeSharedSchemaSavePipeline({
                          mode: 'initialize',
                          draftConfig: effectiveDraft,
                          existingConfigPageUuid: prevConfigPageUuid,
                          locale: lockedSnap.locale,
                          onSchemaCatalogLoaded: (catalog) => {
                            store.patch({ schemaCatalog: catalog });
                          },
                          makeError: store.makeError,
                        }),
                      );
                    }),
                  );

                  if (!pipelineResult.ok) {
                    store.dispatchGraph({
                      type: 'INIT_FAILED',
                      graphKey,
                      error: pipelineResult.error,
                      ...(prevConfigPageUuid !== null
                        ? {
                            configPageUuid: prevConfigPageUuid,
                            returnToInvalidConfig: wasInvalidConfig,
                          }
                        : {}),
                    });
                    return {
                      ok: false as const,
                      error: pipelineResult.error,
                      ...(pipelineResult.issues !== undefined
                        ? { issues: pipelineResult.issues }
                        : {}),
                    };
                  }

                  const nextLocal = store.getSnapshot().localState ?? createDefaultGraphLocalState();
                  store.patch({
                    graphConfig: pipelineResult.config,
                    configPageUuid: pipelineResult.configPageUuid,
                    schemaCatalog: pipelineResult.schemaCatalog,
                    localState: nextLocal,
                  });
                  store.dispatchGraph({
                    type: 'INIT_SUCCEEDED',
                    graphKey,
                    configPageUuid: pipelineResult.configPageUuid,
                  });
                  yield* reconcileSourcesAfterSharedReady(
                    pipelineResult.configPageUuid,
                    pipelineResult.config,
                    pipelineResult.schemaCatalog,
                    nextLocal,
                    { isBoot: false, notify: false },
                  );

                  lastSyncNotifySignature.clear();
                  lastSharedNotifySignature = null;

                  return {
                    ok: true as const,
                    config: pipelineResult.config,
                    configPageUuid: pipelineResult.configPageUuid,
                  };
                }),
            }),
          );

          if (Exit.isSuccess(exclusiveExit)) {
            return exclusiveExit.value;
          }
          if (Exit.hasInterrupts(exclusiveExit)) {
            return yield* Effect.interrupt;
          }
          const error = Cause.squash(exclusiveExit.cause);
          if (error instanceof MainOperationBusyError) {
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              error: store.makeError(
                error.code,
                makeMainOpBusyDescriptor(error.activeOp),
                true,
                nowMs,
              ),
            };
          }
          return yield* Effect.die(error);
        }),
      );

    const saveSchemaConfig = (
      nextConfig: GraphSharedConfigV3,
    ): Effect.Effect<SaveSchemaResult> =>
      runInSession(
        Effect.gen(function* () {
          const initialSnap = store.getSnapshot();
          if (
            writeLane.getState().kind === 'idle' &&
            ((initialSnap.graph.status !== 'ready' &&
              initialSnap.graph.status !== 'invalid_config') ||
              initialSnap.graph.graphKey === null)
          ) {
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              error: store.makeError(
                'INVALID_LIFECYCLE_STATE',
                {
                  kind: 'invalid_lifecycle_state',
                  operation: 'save_config',
                  status: initialSnap.graph.status,
                },
                true,
                nowMs,
              ),
            };
          }

          runSequence += 1;
          const opNowMs = yield* Clock.currentTimeMillis;
          const opId = `schema-save-${opNowMs.toString(36)}-${runSequence.toString(36)}`;

          const exclusiveExit = yield* Effect.exit(
            writeLane.runExclusive<SaveSchemaResult>({
              opKind: 'schema_save',
              opId,
              task: () =>
                Effect.gen(function* () {
                  const snap = store.getSnapshot();
                  const graphKey = snap.graph.graphKey;
                  if (
                    (snap.graph.status !== 'ready' && snap.graph.status !== 'invalid_config') ||
                    graphKey === null
                  ) {
                    const nowMs = yield* Clock.currentTimeMillis;
                    return {
                      ok: false as const,
                      error: store.makeError(
                        'INVALID_LIFECYCLE_STATE',
                        {
                          kind: 'invalid_lifecycle_state',
                          operation: 'save_config',
                          status: snap.graph.status,
                        },
                        true,
                        nowMs,
                      ),
                    };
                  }

                  const wasInvalidConfig = snap.graph.status === 'invalid_config';
                  const pipelineResult = yield* configWriteLock.withPermit(
                    Effect.gen(function* () {
                      const lockedSnap = store.getSnapshot();
                      const mergedDraft =
                        lockedSnap.graphConfig !== null
                          ? mergeSharedSchemaIntoConfig(lockedSnap.graphConfig, nextConfig)
                          : withUnconfiguredSourceScopes(nextConfig);
                      const result = yield* provideSdk(
                        executeSharedSchemaSavePipeline({
                          mode: 'save_config',
                          draftConfig: mergedDraft,
                          existingConfigPageUuid: lockedSnap.configPageUuid ?? snap.configPageUuid,
                          locale: lockedSnap.locale,
                          onSchemaCatalogLoaded: (catalog) => {
                            store.patch({ schemaCatalog: catalog });
                          },
                          makeError: store.makeError,
                        }),
                      );
                      if (result.ok) {
                        store.patch({
                          graphConfig: result.config,
                          configPageUuid: result.configPageUuid,
                          schemaCatalog: result.schemaCatalog,
                        });
                      }
                      return result;
                    }),
                  );

                  if (!pipelineResult.ok) {
                    return {
                      ok: false as const,
                      error: pipelineResult.error,
                      ...(pipelineResult.issues !== undefined
                        ? { issues: pipelineResult.issues }
                        : {}),
                    };
                  }

                  if (wasInvalidConfig) {
                    store.dispatchGraph({
                      type: 'BOOT_READY',
                      graphKey,
                      configPageUuid: pipelineResult.configPageUuid,
                    });
                    const localAfterSave =
                      store.getSnapshot().localState ?? createDefaultGraphLocalState();
                    yield* reconcileSourcesAfterSharedReady(
                      pipelineResult.configPageUuid,
                      pipelineResult.config,
                      pipelineResult.schemaCatalog,
                      localAfterSave,
                      { isBoot: false, notify: false },
                    );
                  } else {
                    yield* reconcileLiveSchemaCatalog(pipelineResult.schemaCatalog);
                  }

                  lastSyncNotifySignature.clear();
                  lastSharedNotifySignature = null;

                  return {
                    ok: true as const,
                    config: pipelineResult.config,
                    configPageUuid: pipelineResult.configPageUuid,
                  };
                }),
            }),
          );

          if (Exit.isSuccess(exclusiveExit)) {
            return exclusiveExit.value;
          }
          if (Exit.hasInterrupts(exclusiveExit)) {
            return yield* Effect.interrupt;
          }
          const error = Cause.squash(exclusiveExit.cause);
          if (error instanceof MainOperationBusyError) {
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              error: store.makeError(
                error.code,
                makeMainOpBusyDescriptor(error.activeOp),
                true,
                nowMs,
              ),
            };
          }
          return yield* Effect.die(error);
        }),
      );

    const initializeSourceSchema = (
      sourceId: SourceId,
      input: InitializeSourceSchemaInput = {},
    ): Effect.Effect<InitializeSourceSchemaResult> =>
      runInSession(
        Effect.gen(function* () {
          const initialSnap = store.getSnapshot();
          if (
            writeLane.getState().kind === 'idle' &&
            (initialSnap.graph.status !== 'ready' ||
              initialSnap.configPageUuid === null ||
              initialSnap.graphConfig === null)
          ) {
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              sourceId,
              error: store.makeError(
                SOURCE_ERROR_CODES.schemaNotInitialized,
                { kind: 'schema_not_initialized' },
                true,
                nowMs,
              ),
            };
          }

          runSequence += 1;
          const opNowMs = yield* Clock.currentTimeMillis;
          const opId = `source-schema-init-${sourceId}-${opNowMs.toString(36)}-${runSequence.toString(36)}`;

          const exclusiveExit = yield* Effect.exit(
            writeLane.runExclusive<InitializeSourceSchemaResult>({
              opKind: 'schema_init',
              opId,
              sourceId,
              task: () =>
                Effect.gen(function* () {
                  const snap = store.getSnapshot();
                  if (
                    snap.graph.status !== 'ready' ||
                    snap.configPageUuid === null ||
                    snap.graphConfig === null
                  ) {
                    const nowMs = yield* Clock.currentTimeMillis;
                    return {
                      ok: false as const,
                      sourceId,
                      error: store.makeError(
                        SOURCE_ERROR_CODES.schemaNotInitialized,
                        { kind: 'schema_not_initialized' },
                        true,
                        nowMs,
                      ),
                    };
                  }

                  const configPageUuid = snap.configPageUuid;
                  const resultAndCleanup = yield* configWriteLock.withPermit(
                    Effect.gen(function* () {
                      const lockedSnap = store.getSnapshot();
                      const persistedConfig = lockedSnap.graphConfig ?? snap.graphConfig!;
                      const draftConfig = mergeSourceDraftIntoConfig(
                        persistedConfig,
                        sourceId,
                        input,
                      );

                      const pipelineResult = yield* provideSdk(
                        executeSourceSchemaSavePipeline({
                          sourceId,
                          mode: 'initialize',
                          draftConfig,
                          existingConfigPageUuid: configPageUuid,
                          locale: lockedSnap.locale,
                          allowPendingDefaults: true,
                          onSchemaCatalogLoaded: (catalog) => {
                            store.patch({ schemaCatalog: catalog });
                          },
                          makeError: store.makeError,
                        }),
                      );

                      if (!pipelineResult.ok) {
                        return {
                          ok: false as const,
                          pipelineResult,
                        };
                      }

                      const baseLocal = lockedSnap.localState ?? createDefaultGraphLocalState();
                      const prevToken = getSourceLocalToken(baseLocal, sourceId);
                      const nextToken =
                        input.token !== undefined ? input.token.trim() : prevToken;
                      const tokenChanged = input.token !== undefined && nextToken !== prevToken;
                      const tokenIsEmpty = nextToken.length === 0;
                      const secrets = buildTokenSecrets(nextToken);

                      const localExit = yield* Effect.exit(
                        Effect.tryPromise(async () => {
                          const all = deps.settingsAdapter.read();
                          const currentGraphLocal =
                            all.byConfigPageUuid[configPageUuid] ?? createDefaultGraphLocalState();
                          const nextGraphLocal = updateSourceSlice(
                            currentGraphLocal,
                            sourceId,
                            (slice) => {
                              const common = {
                                enabled: false,
                                autoSyncEnabled: input.autoSyncEnabled ?? slice.autoSyncEnabled,
                                pollIntervalMinutes:
                                  input.pollIntervalMinutes !== undefined
                                    ? clampPollIntervalMinutes(input.pollIntervalMinutes)
                                    : slice.pollIntervalMinutes,
                                startupDelaySeconds:
                                  input.startupDelaySeconds !== undefined
                                    ? clampStartupDelaySeconds(input.startupDelaySeconds)
                                    : slice.startupDelaySeconds,
                              };
                              if (sourceId === 'zotero') {
                                const zSlice = slice as ZoteroLocalState;
                                return {
                                  ...zSlice,
                                  ...common,
                                  apiKey: nextToken,
                                  keyInfo: tokenIsEmpty || tokenChanged ? null : zSlice.keyInfo,
                                  cursor: tokenIsEmpty ? createDefaultZoteroCursor() : zSlice.cursor,
                                };
                              }
                              const rwSlice = slice as ReadwiseLocalState;
                              return {
                                ...rwSlice,
                                ...common,
                                accessToken: nextToken,
                                cursor: tokenIsEmpty
                                  ? createDefaultReadwiseCursor()
                                  : rwSlice.cursor,
                              };
                            },
                          );
                          await deps.settingsAdapter.write({
                            version: 2,
                            byConfigPageUuid: {
                              ...all.byConfigPageUuid,
                              [configPageUuid]: nextGraphLocal,
                            },
                          });
                          return nextGraphLocal;
                        }),
                      );

                      if (Exit.isFailure(localExit)) {
                        if (Exit.hasInterrupts(localExit)) {
                          return yield* Effect.interrupt;
                        }
                        const detail = redactError(Cause.squash(localExit.cause), secrets);
                        const nowMs = yield* Clock.currentTimeMillis;
                        store.patch({
                          graphConfig: pipelineResult.config,
                          configPageUuid: pipelineResult.configPageUuid,
                          schemaCatalog: pipelineResult.schemaCatalog,
                        });
                        return {
                          ok: false as const,
                          localError: store.makeError(
                            'SAVE_SOURCE_SETTINGS_FAILED',
                            { kind: 'raw', detail },
                            true,
                            nowMs,
                            secrets,
                            detail,
                          ),
                        };
                      }

                      store.patch({
                        graphConfig: pipelineResult.config,
                        configPageUuid: pipelineResult.configPageUuid,
                        schemaCatalog: pipelineResult.schemaCatalog,
                        localState: localExit.value,
                      });

                      return {
                        ok: true as const,
                        config: pipelineResult.config,
                        localState: localExit.value,
                        tokenIsEmpty,
                      };
                    }),
                  );

                  if (!resultAndCleanup.ok) {
                    if ('localError' in resultAndCleanup && resultAndCleanup.localError !== undefined) {
                      return {
                        ok: false as const,
                        sourceId,
                        error: resultAndCleanup.localError,
                      };
                    }
                    if (!('pipelineResult' in resultAndCleanup) || resultAndCleanup.pipelineResult === undefined) {
                      const nowMs = yield* Clock.currentTimeMillis;
                      return {
                        ok: false as const,
                        sourceId,
                        error: store.makeError(
                          'INIT_PROVISION_FAILED',
                          { kind: 'raw', detail: 'Source schema initialization failed' },
                          true,
                          nowMs,
                        ),
                      };
                    }
                    const pr = resultAndCleanup.pipelineResult;
                    if (pr.stage === 'shared_validation') {
                      yield* degradeSharedSchema(configPageUuid, pr.error, snap.localState, {
                        mode: 'job',
                        ...(pr.schemaCatalog !== undefined
                          ? { schemaCatalog: pr.schemaCatalog }
                          : {}),
                        notifyIfPanelClosed: false,
                      });
                    }
                    return {
                      ok: false as const,
                      sourceId,
                      error: pr.error,
                      ...(pr.issues !== undefined ? { issues: pr.issues } : {}),
                    };
                  }

                  if (resultAndCleanup.tokenIsEmpty) {
                    yield* clearSourceLocalCache(sourceId, configPageUuid);
                  }

                  yield* schedulers[sourceId].clear();
                  store.dispatchSource(sourceId, {
                    type: 'SOURCE_DISCONNECTED',
                    reason: 'disabled',
                    error: null,
                  });
                  lastSyncNotifySignature.delete(sourceId);

                  return {
                    ok: true as const,
                    sourceId,
                    config: resultAndCleanup.config,
                    localState: resultAndCleanup.localState,
                  };
                }),
            }),
          );

          if (Exit.isSuccess(exclusiveExit)) {
            return exclusiveExit.value;
          }
          if (Exit.hasInterrupts(exclusiveExit)) {
            return yield* Effect.interrupt;
          }
          const error = Cause.squash(exclusiveExit.cause);
          if (error instanceof MainOperationBusyError) {
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              sourceId,
              error: store.makeError(
                error.code,
                makeMainOpBusyDescriptor(error.activeOp),
                true,
                nowMs,
              ),
            };
          }
          return yield* Effect.die(error);
        }),
      );

    const saveSourceSettings = (
      sourceId: SourceId,
      input: SaveSourceSettingsInput,
    ): Effect.Effect<SaveSourceSettingsResult> =>
      runInSession(
        Effect.gen(function* () {
          const snap = store.getSnapshot();
          if (
            snap.graph.status !== 'ready' ||
            snap.configPageUuid === null ||
            snap.graphConfig === null
          ) {
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              sourceId,
              error: store.makeError(
                SOURCE_ERROR_CODES.schemaNotInitialized,
                { kind: 'schema_not_initialized' },
                true,
                nowMs,
              ),
            };
          }

          const configPageUuid = snap.configPageUuid;
          const persistedConfig = snap.graphConfig;
          const baseLocal = snap.localState ?? createDefaultGraphLocalState();
          const prevSlice = baseLocal.sources[sourceId];
          const prevSourceState = snap.sources[sourceId];
          const prevToken = getSourceLocalToken(baseLocal, sourceId);
          const prevIncludePureFeed =
            sourceId === 'readwise-reader'
              ? persistedConfig.sources['readwise-reader'].importRules.includePureFeed
              : false;
          const nextToken = input.token !== undefined ? input.token.trim() : prevToken;
          const tokenChanged = input.token !== undefined && nextToken !== prevToken;
          const tokenIsEmpty = nextToken.length === 0;
          const secrets = buildTokenSecrets(nextToken);

          const catalogExit = yield* Effect.exit(provideSdk(loadSchemaCatalog()));
          if (Exit.isFailure(catalogExit)) {
            if (Exit.hasInterrupts(catalogExit)) {
              return yield* Effect.interrupt;
            }
            const detail = redactError(Cause.squash(catalogExit.cause), secrets);
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              sourceId,
              error: store.makeError(
                'SAVE_SOURCE_SETTINGS_FAILED',
                { kind: 'raw', detail },
                true,
                nowMs,
                secrets,
                detail,
              ),
            };
          }

          const freshCatalog = catalogExit.value;
          const sharedReadiness = evaluateSharedSchemaReadiness(persistedConfig, freshCatalog);
          if (!sharedReadiness.ready) {
            const nowMs = yield* Clock.currentTimeMillis;
            const unconfiguredOnly = sharedReadiness.issues.length === 0;
            const sharedError = store.makeError(
              unconfiguredOnly
                ? SOURCE_ERROR_CODES.schemaNotInitialized
                : 'INVALID_CONFIG_BINDINGS',
              unconfiguredOnly
                ? { kind: 'schema_not_initialized' }
                : { kind: 'config_bindings_invalid', issues: sharedReadiness.issues },
              true,
              nowMs,
              secrets,
            );
            yield* degradeSharedSchema(configPageUuid, sharedError, baseLocal, {
              mode: 'job',
              schemaCatalog: freshCatalog,
              ...(unconfiguredOnly ? { unconfiguredOnly: true } : {}),
              notifyIfPanelClosed: false,
            });
            return {
              ok: false as const,
              sourceId,
              error: sharedError,
              issues: sharedReadiness.issues,
            };
          }

          if (hasUnconfiguredSourceSlots(persistedConfig, sourceId)) {
            const nowMs = yield* Clock.currentTimeMillis;
            const sourceError = store.makeError(
              SOURCE_ERROR_CODES.sourceSchemaInvalid,
              { kind: 'source_schema_not_initialized', sourceId },
              true,
              nowMs,
              secrets,
            );
            yield* degradeSourceSchema(sourceId, configPageUuid, null, baseLocal, {
              schemaCatalog: freshCatalog,
              notify: false,
            });
            return {
              ok: false as const,
              sourceId,
              error: sourceError,
              issues: [],
            };
          }

          const draftConfig = mergeSourceDraftIntoConfig(persistedConfig, sourceId, input);
          const allowedPendingDefaultPropSlots = computeAllowedPendingDefaultPropSlots(
            persistedConfig,
            draftConfig,
            sourceId,
          );
          const allowedPendingDefaultTagSlots = computeAllowedPendingDefaultTagSlots(
            persistedConfig,
            draftConfig,
            sourceId,
          );
          const preflightValidation = validateAndResolveConfig(draftConfig, freshCatalog, {
            scope: { kind: 'source_only', sourceId },
            allowPendingDefaults:
              allowedPendingDefaultPropSlots.size > 0 || allowedPendingDefaultTagSlots.size > 0,
            allowMultiClassFallback: false,
            allowedPendingDefaultPropSlots,
            allowedPendingDefaultTagSlots,
          });
          if (!preflightValidation.ok) {
            const nowMs = yield* Clock.currentTimeMillis;
            const sourceError = store.makeError(
              SOURCE_ERROR_CODES.sourceSchemaInvalid,
              {
                kind: 'source_schema_invalid',
                sourceId,
                issues: preflightValidation.issues,
              },
              true,
              nowMs,
              secrets,
            );
            store.patch({ schemaCatalog: freshCatalog });
            const persistedReadiness = evaluateSourceSchemaReadiness(
              sourceId,
              persistedConfig,
              freshCatalog,
            );
            if (persistedReadiness.status !== 'ready') {
              const degradeError = store.makeError(
                SOURCE_ERROR_CODES.sourceSchemaInvalid,
                {
                  kind: 'source_schema_invalid',
                  sourceId,
                  issues:
                    persistedReadiness.status === 'unready'
                      ? persistedReadiness.issues
                      : preflightValidation.issues,
                },
                true,
                nowMs,
                secrets,
              );
              yield* degradeSourceSchema(sourceId, configPageUuid, degradeError, baseLocal, {
                schemaCatalog: freshCatalog,
                notify: false,
              });
            }
            return {
              ok: false as const,
              sourceId,
              error: sourceError,
              issues: preflightValidation.issues,
            };
          }

          const needsSchemaWriteLane = hasSourceSchemaBindingChanges(
            persistedConfig,
            draftConfig,
            sourceId,
          );

          let savedConfig = persistedConfig;

          if (needsSchemaWriteLane) {
            runSequence += 1;
            const opNowMs = yield* Clock.currentTimeMillis;
            const opId = `source-schema-save-${sourceId}-${opNowMs.toString(36)}-${runSequence.toString(36)}`;

            const schemaExit = yield* Effect.exit(
              writeLane.runExclusive<
                | { readonly ok: true; readonly config: GraphSharedConfigV3 }
                | {
                    readonly ok: false;
                    readonly error: UserFacingError;
                    readonly issues?: readonly ValidationIssue[];
                  }
              >({
                opKind: 'schema_save',
                opId,
                sourceId,
                task: () =>
                  configWriteLock.withPermit(
                    Effect.gen(function* () {
                      const lockedSnap = store.getSnapshot();
                      if (
                        lockedSnap.graph.status !== 'ready' ||
                        lockedSnap.graphConfig === null ||
                        lockedSnap.configPageUuid === null
                      ) {
                        const nowMs = yield* Clock.currentTimeMillis;
                        return {
                          ok: false as const,
                          error: store.makeError(
                            SOURCE_ERROR_CODES.schemaNotInitialized,
                            { kind: 'schema_not_initialized' },
                            true,
                            nowMs,
                          ),
                        };
                      }
                      const lockedPersisted = lockedSnap.graphConfig;
                      const lockedDraft = mergeSourceDraftIntoConfig(
                        lockedPersisted,
                        sourceId,
                        input,
                      );
                      const lockedAllowedPendingProps = computeAllowedPendingDefaultPropSlots(
                        lockedPersisted,
                        lockedDraft,
                        sourceId,
                      );
                      const lockedAllowedPendingTags = computeAllowedPendingDefaultTagSlots(
                        lockedPersisted,
                        lockedDraft,
                        sourceId,
                      );
                      const pipelineResult = yield* provideSdk(
                        executeSourceSchemaSavePipeline({
                          sourceId,
                          mode: 'save_config',
                          draftConfig: lockedDraft,
                          existingConfigPageUuid: lockedSnap.configPageUuid,
                          locale: lockedSnap.locale,
                          allowPendingDefaults:
                            lockedAllowedPendingProps.size > 0 ||
                            lockedAllowedPendingTags.size > 0,
                          allowedPendingDefaultPropSlots: lockedAllowedPendingProps,
                          allowedPendingDefaultTagSlots: lockedAllowedPendingTags,
                          onSchemaCatalogLoaded: (catalog) => {
                            store.patch({ schemaCatalog: catalog });
                          },
                          makeError: store.makeError,
                        }),
                      );
                      if (!pipelineResult.ok) {
                        if (pipelineResult.stage === 'shared_validation') {
                          const unconfiguredOnly = (pipelineResult.issues?.length ?? 0) === 0;
                          yield* degradeSharedSchema(
                            lockedSnap.configPageUuid,
                            pipelineResult.error,
                            lockedSnap.localState,
                            {
                              mode: 'job',
                              ...(pipelineResult.schemaCatalog !== undefined
                                ? { schemaCatalog: pipelineResult.schemaCatalog }
                                : {}),
                              ...(unconfiguredOnly ? { unconfiguredOnly: true } : {}),
                              notifyIfPanelClosed: false,
                            },
                          );
                        } else if (
                          pipelineResult.stage === 'source_validation' &&
                          pipelineResult.schemaCatalog !== undefined
                        ) {
                          const lockedPersistedReadiness = evaluateSourceSchemaReadiness(
                            sourceId,
                            lockedPersisted,
                            pipelineResult.schemaCatalog,
                          );
                          if (lockedPersistedReadiness.status !== 'ready') {
                            const nowMs = yield* Clock.currentTimeMillis;
                            const degradeError = store.makeError(
                              SOURCE_ERROR_CODES.sourceSchemaInvalid,
                              {
                                kind: 'source_schema_invalid',
                                sourceId,
                                issues:
                                  lockedPersistedReadiness.status === 'unready'
                                    ? lockedPersistedReadiness.issues
                                    : (pipelineResult.issues ?? []),
                              },
                              true,
                              nowMs,
                              secrets,
                            );
                            yield* degradeSourceSchema(
                              sourceId,
                              lockedSnap.configPageUuid,
                              degradeError,
                              lockedSnap.localState,
                              {
                                schemaCatalog: pipelineResult.schemaCatalog,
                                notify: false,
                              },
                            );
                          }
                        }
                        return {
                          ok: false as const,
                          error: pipelineResult.error,
                          ...(pipelineResult.issues !== undefined
                            ? { issues: pipelineResult.issues }
                            : {}),
                        };
                      }
                      store.patch({
                        graphConfig: pipelineResult.config,
                        configPageUuid: pipelineResult.configPageUuid,
                        schemaCatalog: pipelineResult.schemaCatalog,
                      });
                      return {
                        ok: true as const,
                        config: pipelineResult.config,
                      };
                    }),
                  ),
              }),
            );

            if (Exit.isFailure(schemaExit)) {
              if (Exit.hasInterrupts(schemaExit)) {
                return yield* Effect.interrupt;
              }
              const error = Cause.squash(schemaExit.cause);
              if (error instanceof MainOperationBusyError) {
                const nowMs = yield* Clock.currentTimeMillis;
                return {
                  ok: false as const,
                  sourceId,
                  error: store.makeError(
                    error.code,
                    makeMainOpBusyDescriptor(error.activeOp),
                    true,
                    nowMs,
                  ),
                };
              }
              return yield* Effect.die(error);
            }
            if (!schemaExit.value.ok) {
              return {
                ok: false as const,
                sourceId,
                error: schemaExit.value.error,
                ...(schemaExit.value.issues !== undefined
                  ? { issues: schemaExit.value.issues }
                  : {}),
              };
            }
            savedConfig = schemaExit.value.config;
          } else {
            store.patch({ schemaCatalog: freshCatalog });
            if (hasSourceSharedConfigChanges(persistedConfig, draftConfig, sourceId)) {
              const saveConfigExit = yield* Effect.exit(
                configWriteLock.withPermit(
                  Effect.gen(function* () {
                    const lockedSnap = store.getSnapshot();
                    const lockedPersisted = lockedSnap.graphConfig ?? persistedConfig;
                    const merged = mergeSourceDraftIntoConfig(lockedPersisted, sourceId, input);
                    const nowIso = new Date(yield* Clock.currentTimeMillis).toISOString();
                    const configToSave: GraphSharedConfigV3 = {
                      ...merged,
                      updatedAt: nowIso,
                    };
                    yield* provideSdk(
                      saveSharedConfig(configToSave, configPageUuid, {
                        locale: lockedSnap.locale,
                      }),
                    );
                    store.patch({ graphConfig: configToSave });
                    return configToSave;
                  }),
                ),
              );
              if (Exit.isFailure(saveConfigExit)) {
                if (Exit.hasInterrupts(saveConfigExit)) {
                  return yield* Effect.interrupt;
                }
                const detail = redactError(Cause.squash(saveConfigExit.cause), secrets);
                const nowMs = yield* Clock.currentTimeMillis;
                return {
                  ok: false as const,
                  sourceId,
                  error: store.makeError(
                    'SAVE_SOURCE_SETTINGS_FAILED',
                    { kind: 'raw', detail },
                    true,
                    nowMs,
                    secrets,
                    detail,
                  ),
                };
              }
              savedConfig = saveConfigExit.value;
            }
          }

          const isActiveStage = prevSlice.enabled && prevSourceState.status !== 'disconnected';
          const adapter = deps.sourceRegistry.get(sourceId);

          let verified: VerifyCredentialsResult | null = null;
          let downgradedToDisabled: 'empty_credentials' | 'invalid_credentials' | undefined;
          let credentialError: UserFacingError | undefined;
          let nextEnabled = isActiveStage;
          let shouldClearCacheAndCursor = false;
          let shouldResetZoteroCache = false;
          let zoteroNextUserId: string | null = getSourceUserId(baseLocal, sourceId);

          if (!isActiveStage) {
            nextEnabled = false;
            if (tokenIsEmpty) {
              shouldClearCacheAndCursor = true;
            }
          } else if (tokenChanged) {
            if (tokenIsEmpty) {
              nextEnabled = false;
              downgradedToDisabled = 'empty_credentials';
              shouldClearCacheAndCursor = true;
            } else {
              const verifyOutcome = yield* verifySourceCredentialsWithError({
                sourceId,
                sourceAdapter: adapter,
                credentials: { token: nextToken },
                makeError: store.makeError,
              });
              if (verifyOutcome.ok) {
                verified = verifyOutcome.verified;
                nextEnabled = true;
              } else {
                nextEnabled = false;
                downgradedToDisabled = 'invalid_credentials';
                credentialError = verifyOutcome.error;
              }
            }
          }

          if (downgradedToDisabled !== undefined) {
            yield* writeLane.cancelActiveSync(sourceId, 'user');
            yield* writeLane.dropDeferredSync(sourceId);
            yield* schedulers[sourceId].clear();
            const coord = catalogs[sourceId];
            if (coord) {
              yield* forkBg(coord.cancelActiveScan());
            }
          }

          const localExit = yield* Effect.exit(
            updateGraphLocalState(configPageUuid, (currentGraphLocal) =>
              updateSourceSlice(currentGraphLocal, sourceId, (slice) => {
                const common = {
                  enabled: nextEnabled,
                  autoSyncEnabled: input.autoSyncEnabled ?? slice.autoSyncEnabled,
                  pollIntervalMinutes:
                    input.pollIntervalMinutes !== undefined
                      ? clampPollIntervalMinutes(input.pollIntervalMinutes)
                      : slice.pollIntervalMinutes,
                  startupDelaySeconds:
                    input.startupDelaySeconds !== undefined
                      ? clampStartupDelaySeconds(input.startupDelaySeconds)
                      : slice.startupDelaySeconds,
                };
                if (sourceId === 'zotero') {
                  const zSlice = slice as ZoteroLocalState;
                  let nextKeyInfo: ZoteroKeyInfo | null = zSlice.keyInfo;
                  let nextCursor = zSlice.cursor;
                  if (shouldClearCacheAndCursor) {
                    nextKeyInfo = null;
                    nextCursor = createDefaultZoteroCursor();
                    zoteroNextUserId = null;
                  } else if (verified?.userId) {
                    nextKeyInfo = {
                      userId: verified.userId,
                      username: verified.username ?? null,
                      libraryRead: verified.permissions?.library ?? true,
                      notesRead: verified.permissions?.notes ?? false,
                    };
                    if (
                      zSlice.cursor.userId !== null &&
                      zSlice.cursor.userId !== verified.userId
                    ) {
                      nextCursor = {
                        ...createDefaultZoteroCursor(),
                        userId: verified.userId,
                      };
                      shouldResetZoteroCache = true;
                    } else if (zSlice.cursor.userId === null) {
                      nextCursor = {
                        ...zSlice.cursor,
                        userId: verified.userId,
                      };
                    }
                    zoteroNextUserId = verified.userId;
                  } else if (tokenChanged) {
                    nextKeyInfo = null;
                  }
                  return {
                    ...zSlice,
                    ...common,
                    apiKey: nextToken,
                    keyInfo: nextKeyInfo,
                    cursor: nextCursor,
                  };
                }
                const rwSlice = slice as ReadwiseLocalState;
                return {
                  ...rwSlice,
                  ...common,
                  accessToken: nextToken,
                  cursor: shouldClearCacheAndCursor
                    ? createDefaultReadwiseCursor()
                    : rwSlice.cursor,
                };
              }),
            ),
          );

          if (Exit.isFailure(localExit)) {
            if (Exit.hasInterrupts(localExit)) {
              return yield* Effect.interrupt;
            }
            const detail = redactError(Cause.squash(localExit.cause), secrets);
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              sourceId,
              error: store.makeError(
                'SAVE_SOURCE_SETTINGS_FAILED',
                { kind: 'raw', detail },
                true,
                nowMs,
                secrets,
                detail,
              ),
            };
          }

          const nextLocal = localExit.value;
          store.patch({ localState: nextLocal });

          if (shouldClearCacheAndCursor || (sourceId === 'zotero' && shouldResetZoteroCache)) {
            yield* clearSourceLocalCache(sourceId, configPageUuid);
          }

          const nextSlice = nextLocal.sources[sourceId];
          const nextIncludePureFeed =
            sourceId === 'readwise-reader'
              ? savedConfig.sources['readwise-reader'].importRules.includePureFeed
              : false;

          if (downgradedToDisabled !== undefined) {
            store.dispatchSource(sourceId, {
              type: 'SOURCE_DISCONNECTED',
              reason: 'disabled',
              error: null,
            });
          } else if (nextSlice.enabled && nextToken.length > 0) {
            const coordinator = catalogs[sourceId];
            if (coordinator) {
              if (tokenChanged || shouldResetZoteroCache) {
                yield* tryBindCatalog(
                  sourceId,
                  configPageUuid,
                  nextToken,
                  nextIncludePureFeed,
                  sourceId === 'zotero' ? zoteroNextUserId : undefined,
                );
              } else if (
                sourceId === 'readwise-reader' &&
                nextIncludePureFeed !== prevIncludePureFeed
              ) {
                yield* forkBg(
                  coordinator.alignIncludePureFeed({
                    token: nextToken,
                    nextIncludePureFeed,
                    onAuthError: createCatalogAuthErrorHandler(sourceId),
                  }),
                );
              }
            }

            const latestSnap = store.getSnapshot();
            if (latestSnap.graph.status === 'ready') {
              let nextPollAt: string | null = null;
              if (nextSlice.autoSyncEnabled) {
                if (latestSnap.sources[sourceId].status === 'idle') {
                  nextPollAt = yield* schedulers[sourceId].scheduleNextPoll(
                    nextSlice.pollIntervalMinutes,
                    (trigger) => handleScheduledTrigger(sourceId, trigger),
                  );
                }
              } else {
                yield* schedulers[sourceId].clear();
                yield* writeLane.dropDeferredSync(sourceId);
              }
              if (latestSnap.sources[sourceId].status === 'idle') {
                store.dispatchSource(sourceId, {
                  type: 'SOURCE_SCHEDULE_UPDATED',
                  nextPollAt,
                });
              }
            }
          } else {
            yield* schedulers[sourceId].clear();
            const latestSnap = store.getSnapshot();
            const latestSource = latestSnap.sources[sourceId];
            if (
              latestSource.status === 'disconnected' &&
              latestSource.reason === 'schema_uninitialized'
            ) {
              store.dispatchSource(sourceId, {
                type: 'SOURCE_DISCONNECTED',
                reason: 'disabled',
                error: null,
              });
            }
          }

          lastSyncNotifySignature.delete(sourceId);

          return {
            ok: true as const,
            sourceId,
            config: savedConfig,
            localState: nextLocal,
            verified,
            ...(downgradedToDisabled !== undefined ? { downgradedToDisabled } : {}),
            ...(credentialError !== undefined ? { credentialError } : {}),
          };
        }),
      );

    const enableSource = (
      sourceId: SourceId,
      input: EnableSourceInput = {},
    ): Effect.Effect<EnableSourceResult> =>
      runInSession(
        Effect.gen(function* () {
          const snap = store.getSnapshot();
          if (
            snap.graph.status !== 'ready' ||
            snap.configPageUuid === null ||
            snap.graphConfig === null
          ) {
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              sourceId,
              error: store.makeError(
                SOURCE_ERROR_CODES.schemaNotInitialized,
                { kind: 'schema_not_initialized' },
                true,
                nowMs,
              ),
            };
          }

          const configPageUuid = snap.configPageUuid;
          const persistedConfig = snap.graphConfig;
          const baseLocal = snap.localState ?? createDefaultGraphLocalState();
          const prevToken = getSourceLocalToken(baseLocal, sourceId);
          const nextToken = input.token !== undefined ? input.token.trim() : prevToken.trim();
          const secrets = buildTokenSecrets(nextToken);

          if (nextToken.length === 0) {
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              sourceId,
              error: store.makeError(
                sourceId === 'zotero'
                  ? SOURCE_ERROR_CODES.zoteroKeyInvalid
                  : 'READER_AUTH_INVALID',
                { kind: 'token_missing', sourceId },
                true,
                nowMs,
              ),
            };
          }

          const adapter = deps.sourceRegistry.get(sourceId);
          if (!adapter) {
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              sourceId,
              error: store.makeError(
                SOURCE_ERROR_CODES.sourceNotConfigured,
                { kind: 'source_not_configured', sourceId },
                true,
                nowMs,
                secrets,
              ),
            };
          }

          const catalogExit = yield* Effect.exit(provideSdk(loadSchemaCatalog()));
          if (Exit.isFailure(catalogExit)) {
            if (Exit.hasInterrupts(catalogExit)) {
              return yield* Effect.interrupt;
            }
            const detail = redactError(Cause.squash(catalogExit.cause), secrets);
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              sourceId,
              error: store.makeError(
                'ENABLE_SOURCE_FAILED',
                { kind: 'raw', detail },
                true,
                nowMs,
                secrets,
                detail,
              ),
            };
          }

          const freshCatalog = catalogExit.value;
          const sharedReadiness = evaluateSharedSchemaReadiness(persistedConfig, freshCatalog);
          if (!sharedReadiness.ready) {
            const nowMs = yield* Clock.currentTimeMillis;
            const unconfiguredOnly = sharedReadiness.issues.length === 0;
            const sharedError = store.makeError(
              unconfiguredOnly
                ? SOURCE_ERROR_CODES.schemaNotInitialized
                : 'INVALID_CONFIG_BINDINGS',
              unconfiguredOnly
                ? { kind: 'schema_not_initialized' }
                : { kind: 'config_bindings_invalid', issues: sharedReadiness.issues },
              true,
              nowMs,
              secrets,
            );
            yield* degradeSharedSchema(configPageUuid, sharedError, baseLocal, {
              mode: 'job',
              schemaCatalog: freshCatalog,
              ...(unconfiguredOnly ? { unconfiguredOnly: true } : {}),
              notifyIfPanelClosed: false,
            });
            return {
              ok: false as const,
              sourceId,
              error: sharedError,
              issues: sharedReadiness.issues,
            };
          }

          if (hasUnconfiguredSourceSlots(persistedConfig, sourceId)) {
            const nowMs = yield* Clock.currentTimeMillis;
            const sourceError = store.makeError(
              SOURCE_ERROR_CODES.sourceSchemaInvalid,
              { kind: 'source_schema_not_initialized', sourceId },
              true,
              nowMs,
              secrets,
            );
            yield* degradeSourceSchema(sourceId, configPageUuid, null, baseLocal, {
              schemaCatalog: freshCatalog,
              notify: false,
            });
            return {
              ok: false as const,
              sourceId,
              error: sourceError,
              issues: [],
            };
          }

          const draftConfig = mergeSourceDraftIntoConfig(persistedConfig, sourceId, input);
          const allowedPendingDefaultPropSlots = computeAllowedPendingDefaultPropSlots(
            persistedConfig,
            draftConfig,
            sourceId,
          );
          const allowedPendingDefaultTagSlots = computeAllowedPendingDefaultTagSlots(
            persistedConfig,
            draftConfig,
            sourceId,
          );
          const preflightValidation = validateAndResolveConfig(draftConfig, freshCatalog, {
            scope: { kind: 'source_only', sourceId },
            allowPendingDefaults:
              allowedPendingDefaultPropSlots.size > 0 || allowedPendingDefaultTagSlots.size > 0,
            allowMultiClassFallback: false,
            allowedPendingDefaultPropSlots,
            allowedPendingDefaultTagSlots,
          });
          if (!preflightValidation.ok) {
            const nowMs = yield* Clock.currentTimeMillis;
            const sourceError = store.makeError(
              SOURCE_ERROR_CODES.sourceSchemaInvalid,
              {
                kind: 'source_schema_invalid',
                sourceId,
                issues: preflightValidation.issues,
              },
              true,
              nowMs,
              secrets,
            );
            store.patch({ schemaCatalog: freshCatalog });
            const persistedReadiness = evaluateSourceSchemaReadiness(
              sourceId,
              persistedConfig,
              freshCatalog,
            );
            if (persistedReadiness.status !== 'ready') {
              const degradeError = store.makeError(
                SOURCE_ERROR_CODES.sourceSchemaInvalid,
                {
                  kind: 'source_schema_invalid',
                  sourceId,
                  issues:
                    persistedReadiness.status === 'unready'
                      ? persistedReadiness.issues
                      : preflightValidation.issues,
                },
                true,
                nowMs,
                secrets,
              );
              yield* degradeSourceSchema(sourceId, configPageUuid, degradeError, baseLocal, {
                schemaCatalog: freshCatalog,
                notify: false,
              });
            }
            return {
              ok: false as const,
              sourceId,
              error: sourceError,
              issues: preflightValidation.issues,
            };
          }

          const verifyOutcome = yield* verifySourceCredentialsWithError({
            sourceId,
            sourceAdapter: adapter,
            credentials: { token: nextToken },
            makeError: store.makeError,
          });
          if (!verifyOutcome.ok) {
            return {
              ok: false as const,
              sourceId,
              error: verifyOutcome.error,
            };
          }
          const verified = verifyOutcome.verified;

          const needsSchemaWriteLane = hasSourceSchemaBindingChanges(
            persistedConfig,
            draftConfig,
            sourceId,
          );

          let savedConfig = persistedConfig;

          if (needsSchemaWriteLane) {
            runSequence += 1;
            const opNowMs = yield* Clock.currentTimeMillis;
            const opId = `source-enable-schema-${sourceId}-${opNowMs.toString(36)}-${runSequence.toString(36)}`;

            const schemaExit = yield* Effect.exit(
              writeLane.runExclusive<
                | { readonly ok: true; readonly config: GraphSharedConfigV3 }
                | {
                    readonly ok: false;
                    readonly error: UserFacingError;
                    readonly issues?: readonly ValidationIssue[];
                  }
              >({
                opKind: 'schema_save',
                opId,
                sourceId,
                task: () =>
                  configWriteLock.withPermit(
                    Effect.gen(function* () {
                      const lockedSnap = store.getSnapshot();
                      if (
                        lockedSnap.graph.status !== 'ready' ||
                        lockedSnap.graphConfig === null ||
                        lockedSnap.configPageUuid === null
                      ) {
                        const nowMs = yield* Clock.currentTimeMillis;
                        return {
                          ok: false as const,
                          error: store.makeError(
                            SOURCE_ERROR_CODES.schemaNotInitialized,
                            { kind: 'schema_not_initialized' },
                            true,
                            nowMs,
                          ),
                        };
                      }
                      const lockedPersisted = lockedSnap.graphConfig;
                      const lockedDraft = mergeSourceDraftIntoConfig(
                        lockedPersisted,
                        sourceId,
                        input,
                      );
                      const lockedAllowedPendingProps = computeAllowedPendingDefaultPropSlots(
                        lockedPersisted,
                        lockedDraft,
                        sourceId,
                      );
                      const lockedAllowedPendingTags = computeAllowedPendingDefaultTagSlots(
                        lockedPersisted,
                        lockedDraft,
                        sourceId,
                      );
                      const pipelineResult = yield* provideSdk(
                        executeSourceSchemaSavePipeline({
                          sourceId,
                          mode: 'save_config',
                          draftConfig: lockedDraft,
                          existingConfigPageUuid: lockedSnap.configPageUuid,
                          locale: lockedSnap.locale,
                          allowPendingDefaults:
                            lockedAllowedPendingProps.size > 0 ||
                            lockedAllowedPendingTags.size > 0,
                          allowedPendingDefaultPropSlots: lockedAllowedPendingProps,
                          allowedPendingDefaultTagSlots: lockedAllowedPendingTags,
                          onSchemaCatalogLoaded: (catalog) => {
                            store.patch({ schemaCatalog: catalog });
                          },
                          makeError: store.makeError,
                        }),
                      );
                      if (!pipelineResult.ok) {
                        if (pipelineResult.stage === 'shared_validation') {
                          const unconfiguredOnly = (pipelineResult.issues?.length ?? 0) === 0;
                          yield* degradeSharedSchema(
                            lockedSnap.configPageUuid,
                            pipelineResult.error,
                            lockedSnap.localState,
                            {
                              mode: 'job',
                              ...(pipelineResult.schemaCatalog !== undefined
                                ? { schemaCatalog: pipelineResult.schemaCatalog }
                                : {}),
                              ...(unconfiguredOnly ? { unconfiguredOnly: true } : {}),
                              notifyIfPanelClosed: false,
                            },
                          );
                        }
                        return {
                          ok: false as const,
                          error: pipelineResult.error,
                          ...(pipelineResult.issues !== undefined
                            ? { issues: pipelineResult.issues }
                            : {}),
                        };
                      }
                      store.patch({
                        graphConfig: pipelineResult.config,
                        configPageUuid: pipelineResult.configPageUuid,
                        schemaCatalog: pipelineResult.schemaCatalog,
                      });
                      return {
                        ok: true as const,
                        config: pipelineResult.config,
                      };
                    }),
                  ),
              }),
            );

            if (Exit.isFailure(schemaExit)) {
              if (Exit.hasInterrupts(schemaExit)) {
                return yield* Effect.interrupt;
              }
              const error = Cause.squash(schemaExit.cause);
              if (error instanceof MainOperationBusyError) {
                const nowMs = yield* Clock.currentTimeMillis;
                return {
                  ok: false as const,
                  sourceId,
                  error: store.makeError(
                    error.code,
                    makeMainOpBusyDescriptor(error.activeOp),
                    true,
                    nowMs,
                  ),
                };
              }
              return yield* Effect.die(error);
            }
            if (!schemaExit.value.ok) {
              return {
                ok: false as const,
                sourceId,
                error: schemaExit.value.error,
                ...(schemaExit.value.issues !== undefined
                  ? { issues: schemaExit.value.issues }
                  : {}),
              };
            }
            savedConfig = schemaExit.value.config;
          } else {
            store.patch({ schemaCatalog: freshCatalog });
            if (hasSourceSharedConfigChanges(persistedConfig, draftConfig, sourceId)) {
              const saveConfigExit = yield* Effect.exit(
                configWriteLock.withPermit(
                  Effect.gen(function* () {
                    const lockedSnap = store.getSnapshot();
                    const lockedPersisted = lockedSnap.graphConfig ?? persistedConfig;
                    const merged = mergeSourceDraftIntoConfig(lockedPersisted, sourceId, input);
                    const nowIso = new Date(yield* Clock.currentTimeMillis).toISOString();
                    const configToSave: GraphSharedConfigV3 = {
                      ...merged,
                      updatedAt: nowIso,
                    };
                    yield* provideSdk(
                      saveSharedConfig(configToSave, configPageUuid, {
                        locale: lockedSnap.locale,
                      }),
                    );
                    store.patch({ graphConfig: configToSave });
                    return configToSave;
                  }),
                ),
              );
              if (Exit.isFailure(saveConfigExit)) {
                if (Exit.hasInterrupts(saveConfigExit)) {
                  return yield* Effect.interrupt;
                }
                const detail = redactError(Cause.squash(saveConfigExit.cause), secrets);
                const nowMs = yield* Clock.currentTimeMillis;
                return {
                  ok: false as const,
                  sourceId,
                  error: store.makeError(
                    'ENABLE_SOURCE_FAILED',
                    { kind: 'raw', detail },
                    true,
                    nowMs,
                    secrets,
                    detail,
                  ),
                };
              }
              savedConfig = saveConfigExit.value;
            }
          }

          let shouldResetZoteroCache = false;
          let zoteroNextUserId: string | null = getSourceUserId(baseLocal, sourceId);

          const localExit = yield* Effect.exit(
            updateGraphLocalState(configPageUuid, (currentGraphLocal) =>
              updateSourceSlice(currentGraphLocal, sourceId, (slice) => {
                const common = {
                  enabled: true,
                  autoSyncEnabled: input.autoSyncEnabled ?? slice.autoSyncEnabled,
                  pollIntervalMinutes:
                    input.pollIntervalMinutes !== undefined
                      ? clampPollIntervalMinutes(input.pollIntervalMinutes)
                      : slice.pollIntervalMinutes,
                  startupDelaySeconds:
                    input.startupDelaySeconds !== undefined
                      ? clampStartupDelaySeconds(input.startupDelaySeconds)
                      : slice.startupDelaySeconds,
                };
                if (sourceId === 'zotero') {
                  const zSlice = slice as ZoteroLocalState;
                  let nextKeyInfo: ZoteroKeyInfo | null = zSlice.keyInfo;
                  let nextCursor = zSlice.cursor;
                  if (verified.userId) {
                    nextKeyInfo = {
                      userId: verified.userId,
                      username: verified.username ?? null,
                      libraryRead: verified.permissions?.library ?? true,
                      notesRead: verified.permissions?.notes ?? false,
                    };
                    if (
                      zSlice.cursor.userId !== null &&
                      zSlice.cursor.userId !== verified.userId
                    ) {
                      nextCursor = {
                        ...createDefaultZoteroCursor(),
                        userId: verified.userId,
                      };
                      shouldResetZoteroCache = true;
                    } else if (zSlice.cursor.userId === null) {
                      nextCursor = {
                        ...zSlice.cursor,
                        userId: verified.userId,
                      };
                    }
                    zoteroNextUserId = verified.userId;
                  }
                  return {
                    ...zSlice,
                    ...common,
                    apiKey: nextToken,
                    keyInfo: nextKeyInfo,
                    cursor: nextCursor,
                  };
                }
                const rwSlice = slice as ReadwiseLocalState;
                return {
                  ...rwSlice,
                  ...common,
                  accessToken: nextToken,
                };
              }),
            ),
          );

          if (Exit.isFailure(localExit)) {
            if (Exit.hasInterrupts(localExit)) {
              return yield* Effect.interrupt;
            }
            const detail = redactError(Cause.squash(localExit.cause), secrets);
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              sourceId,
              error: store.makeError(
                'ENABLE_SOURCE_FAILED',
                { kind: 'raw', detail },
                true,
                nowMs,
                secrets,
                detail,
              ),
            };
          }

          const nextLocal = localExit.value;
          store.patch({ localState: nextLocal });

          if (sourceId === 'zotero' && shouldResetZoteroCache) {
            yield* clearSourceLocalCache('zotero', configPageUuid);
          }

          const nextSlice = nextLocal.sources[sourceId];
          const nextIncludePureFeed =
            sourceId === 'readwise-reader'
              ? savedConfig.sources['readwise-reader'].importRules.includePureFeed
              : false;
          yield* tryBindCatalog(
            sourceId,
            configPageUuid,
            nextToken,
            nextIncludePureFeed,
            sourceId === 'zotero' ? zoteroNextUserId : undefined,
          );

          let nextPollAt: string | null = null;
          if (nextSlice.autoSyncEnabled) {
            nextPollAt = yield* schedulers[sourceId].scheduleNextPoll(
              nextSlice.pollIntervalMinutes,
              (trigger) => handleScheduledTrigger(sourceId, trigger),
            );
          } else {
            yield* schedulers[sourceId].clear();
            const latestSnap = store.getSnapshot();
            const latestSource = latestSnap.sources[sourceId];
            if (
              latestSource.status === 'disconnected' &&
              latestSource.reason === 'schema_uninitialized'
            ) {
              store.dispatchSource(sourceId, {
                type: 'SOURCE_DISCONNECTED',
                reason: 'disabled',
                error: null,
              });
            }
          }

          store.dispatchSource(sourceId, {
            type: 'SOURCE_CONNECTED',
            nextPollAt,
          });
          lastSyncNotifySignature.delete(sourceId);

          return {
            ok: true as const,
            sourceId,
            config: savedConfig,
            localState: nextLocal,
            verified,
          };
        }),
      );

    const disableSource = (sourceId: SourceId): Effect.Effect<DisableSourceResult> =>
      runInSession(
        Effect.gen(function* () {
          const snap = store.getSnapshot();
          if (
            snap.graph.status !== 'ready' ||
            snap.configPageUuid === null ||
            snap.localState === null
          ) {
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              sourceId,
              error: store.makeError(
                SOURCE_ERROR_CODES.schemaNotInitialized,
                { kind: 'schema_not_initialized' },
                true,
                nowMs,
              ),
            };
          }

          const laneState = writeLane.getState();
          const isImportingSource =
            snap.sources[sourceId].status === 'importing' ||
            ((laneState.kind === 'running_import' || laneState.kind === 'preempting_sync') &&
              laneState.sourceId === sourceId);
          if (isImportingSource) {
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              sourceId,
              error: store.makeError(
                'MAIN_OPERATION_BUSY',
                { kind: 'main_operation_busy', activeOpKind: 'import', sourceId },
                true,
                nowMs,
              ),
            };
          }

          const configPageUuid = snap.configPageUuid;
          const secrets = buildTokenSecrets(getSourceLocalToken(snap.localState, sourceId));

          yield* writeLane.cancelActiveSync(sourceId, 'user');
          yield* writeLane.dropDeferredSync(sourceId);
          yield* schedulers[sourceId].clear();
          const coordinator = catalogs[sourceId];
          if (coordinator) {
            yield* forkBg(coordinator.cancelActiveScan());
          }

          const localExit = yield* Effect.exit(
            updateGraphLocalState(configPageUuid, (current) =>
              updateSourceSlice(current, sourceId, (slice) => ({
                ...slice,
                enabled: false,
              })),
            ),
          );

          if (Exit.isFailure(localExit)) {
            if (Exit.hasInterrupts(localExit)) {
              return yield* Effect.interrupt;
            }
            const detail = redactError(Cause.squash(localExit.cause), secrets);
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              sourceId,
              error: store.makeError(
                'DISABLE_SOURCE_FAILED',
                { kind: 'raw', detail },
                true,
                nowMs,
                secrets,
                detail,
              ),
            };
          }

          const nextLocal = localExit.value;
          store.patch({ localState: nextLocal });
          store.dispatchSource(sourceId, {
            type: 'SOURCE_DISCONNECTED',
            reason: 'disabled',
            error: null,
          });
          lastSyncNotifySignature.delete(sourceId);

          return {
            ok: true as const,
            sourceId,
            localState: nextLocal,
          };
        }),
      );

    const enableAutoSync = (
      sourceId: SourceId,
    ): Effect.Effect<SyncExecutionOutcome | null> =>
      runInSession(
        Effect.gen(function* () {
          const snap = store.getSnapshot();
          const initialStatus = snap.sources[sourceId].status;
          if (
            snap.graph.status !== 'ready' ||
            (initialStatus !== 'idle' && initialStatus !== 'queued' && initialStatus !== 'syncing') ||
            snap.configPageUuid === null ||
            snap.localState === null
          ) {
            return null;
          }

          const configPageUuid = snap.configPageUuid;
          const nextLocal = yield* updateGraphLocalState(configPageUuid, (current) =>
            updateSourceSlice(current, sourceId, (slice) => ({
              ...slice,
              autoSyncEnabled: true,
            })),
          ).pipe(Effect.orDie);

          store.patch({ localState: nextLocal });

          const latest = store.getSnapshot();
          const latestStatus = latest.sources[sourceId].status;
          if (latest.graph.status !== 'ready') {
            return null;
          }
          if (latestStatus === 'syncing') {
            const existingDeferred = activeSyncDeferreds[sourceId];
            return existingDeferred !== undefined ? yield* Deferred.await(existingDeferred) : null;
          }
          if (latestStatus !== 'idle') {
            return null;
          }

          return yield* triggerSync(sourceId, 'manual');
        }),
      );

    const disableAutoSync = (sourceId: SourceId): Effect.Effect<void> =>
      runInSession(
        Effect.gen(function* () {
          const snap = store.getSnapshot();
          if (
            snap.graph.status !== 'ready' ||
            snap.configPageUuid === null ||
            snap.localState === null
          ) {
            return;
          }

          yield* schedulers[sourceId].clear();
          yield* writeLane.dropDeferredSync(sourceId);

          const nextLocal = yield* updateGraphLocalState(snap.configPageUuid, (current) =>
            updateSourceSlice(current, sourceId, (slice) => ({
              ...slice,
              autoSyncEnabled: false,
            })),
          ).pipe(Effect.orDie);

          store.patch({ localState: nextLocal });

          if (store.getSnapshot().sources[sourceId].status === 'idle') {
            store.dispatchSource(sourceId, { type: 'SOURCE_SCHEDULE_UPDATED', nextPollAt: null });
          }
        }),
      );

    const triggerSync = (
      sourceId: SourceId,
      trigger: SyncTrigger = 'manual',
    ): Effect.Effect<SyncExecutionOutcome | null> =>
      runInSession(
        Effect.gen(function* () {
          const adapter = deps.sourceRegistry.get(sourceId);
          if (!adapter) {
            return null;
          }

          const laneState = writeLane.getState();
          if (laneState.kind === 'running_sync' && laneState.sourceId === sourceId) {
            const existingDeferred = activeSyncDeferreds[sourceId];
            return existingDeferred !== undefined ? yield* Deferred.await(existingDeferred) : null;
          }

          const snap = store.getSnapshot();
          const sourceState = snap.sources[sourceId];
          if (
            snap.graph.status !== 'ready' ||
            snap.configPageUuid === null ||
            snap.localState === null ||
            sourceState.status === 'disconnected'
          ) {
            yield* schedulers[sourceId].clear();
            return null;
          }

          const configPageUuid = snap.configPageUuid;
          const localStateAtStart = snap.localState;
          const cursorAtStart = getSourceLocalCursor(localStateAtStart, sourceId);

          runSequence += 1;
          const startedAtMs = yield* Clock.currentTimeMillis;
          const runId = `sync-${startedAtMs.toString(36)}-${runSequence.toString(36)}`;
          const outcomeDeferred = yield* Deferred.make<SyncExecutionOutcome | null>();

          let capturedOutcome: SyncExecutionOutcome | null = null;
          let outcomeResolved = false;

          const buildCancelledFallback = (finishedAtMs: number): SyncExecutionOutcome =>
            buildCancelledSyncOutcome(runId, trigger, startedAtMs, finishedAtMs, cursorAtStart);

          const laneExit = yield* Effect.exit(
            provideSdk(
              writeLane.runSync(sourceId, runId, trigger, (control) =>
                Effect.gen(function* (): Generator<
                  Effect.Effect<unknown, never, LogseqSdk>,
                  SyncSettlement,
                  unknown
                > {
                  yield* schedulers[sourceId].clear();
                  activeSyncDeferreds[sourceId] = outcomeDeferred;
                  store.dispatchSource(sourceId, {
                    type: 'SOURCE_SYNC_STARTED',
                    run: {
                      runId,
                      trigger,
                      phase: 'loading_snapshot',
                      startedAt: new Date(startedAtMs).toISOString(),
                      processedDocs: 0,
                      totalDocs: 0,
                      cancellable: true,
                    },
                  });

                  const coordinator = catalogs[sourceId];
                  const outcome = (yield* executeSyncRun({
                    sourceAdapter: adapter,
                    localState: localStateAtStart,
                    locale: store.getSnapshot().locale,
                    trigger,
                    runId,
                    control,
                    ...(coordinator !== undefined ? { catalogCoordinator: coordinator } : {}),
                    onProgress: (progress) => {
                      if (!active) {
                        return;
                      }
                      store.dispatchSource(sourceId, {
                        type: 'SOURCE_SYNC_PROGRESS',
                        ...progress,
                      });
                    },
                  })) as SyncExecutionOutcome;
                  capturedOutcome = outcome;

                  if (!active || store.getSnapshot().sources[sourceId].status !== 'syncing') {
                    return outcome.kind === 'completed' && outcome.preempted
                      ? 'preempted'
                      : 'cancelled';
                  }
                  if (outcome.kind === 'completed' && outcome.report.runId !== runId) {
                    return 'cancelled';
                  }

                  switch (outcome.kind) {
                    case 'token_invalidated':
                    case 'source_schema_invalid':
                    case 'config_missing':
                    case 'invalid_config':
                    case 'unsupported_graph': {
                      yield* applyJobTerminalFailure(outcome, configPageUuid, localStateAtStart);
                      if (outcome.kind !== 'unsupported_graph') {
                        yield* maybeNotifySyncIssue(sourceId, trigger, {
                          kind: 'terminal_failure',
                          failure: outcome,
                        });
                      }
                      return 'failed';
                    }

                    case 'completed': {
                      const shouldWriteCursor = (current: PerGraphLocalState): boolean => {
                        if (sourceId !== 'zotero' || outcome.nextCursor.kind !== 'zotero') {
                          return true;
                        }
                        const currentUserId = current.sources.zotero.cursor.userId;
                        const startedUserId =
                          cursorAtStart.kind === 'zotero' ? cursorAtStart.userId : null;
                        if (currentUserId === startedUserId) {
                          return true;
                        }
                        return (
                          outcome.nextCursor.userId !== null &&
                          currentUserId === outcome.nextCursor.userId
                        );
                      };
                      const applyCursorIfMatching = (
                        current: PerGraphLocalState,
                      ): PerGraphLocalState =>
                        shouldWriteCursor(current)
                          ? updateSourceSlice(current, sourceId, (slice) =>
                              sourceId === 'zotero'
                                ? {
                                    ...(slice as ZoteroLocalState),
                                    cursor: outcome.nextCursor as ZoteroLocalState['cursor'],
                                  }
                                : {
                                    ...(slice as ReadwiseLocalState),
                                    cursor: outcome.nextCursor as ReadwiseLocalState['cursor'],
                                  },
                            )
                          : current;

                      const currentLocal = store.getSnapshot().localState ?? localStateAtStart;
                      const patchedLocal = applyCursorIfMatching(currentLocal);
                      if (patchedLocal !== currentLocal) {
                        store.patch({ localState: patchedLocal });
                      }
                      const persisted = (yield* tryUpdateGraphLocalState(
                        configPageUuid,
                        applyCursorIfMatching,
                        buildTokenSecrets(getSourceLocalToken(localStateAtStart, sourceId)),
                      )) as PerGraphLocalState | null;
                      if (!active) {
                        return outcome.preempted ? 'preempted' : 'cancelled';
                      }
                      const finalLocal = persisted ?? patchedLocal;
                      if (persisted !== null) {
                        store.patch({ localState: persisted });
                      }

                      if (outcome.preempted) {
                        store.dispatchSource(sourceId, { type: 'SOURCE_SYNC_PREEMPTED' });
                        return 'preempted';
                      }

                      const finalSlice = finalLocal.sources[sourceId];
                      let nextPollAt: string | null = null;
                      if (finalSlice.autoSyncEnabled) {
                        nextPollAt = (yield* schedulers[sourceId].scheduleNextPoll(
                          finalSlice.pollIntervalMinutes,
                          (nextTrigger) => handleScheduledTrigger(sourceId, nextTrigger),
                        )) as string;
                      } else {
                        yield* schedulers[sourceId].clear();
                      }

                      store.dispatchSource(sourceId, {
                        type: 'SOURCE_SYNC_COMPLETED',
                        report: outcome.report,
                        nextPollAt,
                      });
                      if (outcome.report.status !== 'cancelled') {
                        yield* maybeNotifySyncIssue(sourceId, trigger, {
                          kind: 'report',
                          report: outcome.report,
                        });
                      }
                      return outcome.report.status === 'cancelled' ? 'cancelled' : 'completed';
                    }
                  }
                }),
              ),
            ),
          ).pipe(
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                if (activeSyncDeferreds[sourceId] === outcomeDeferred) {
                  delete activeSyncDeferreds[sourceId];
                }
                if (!outcomeResolved) {
                  outcomeResolved = true;
                  yield* Deferred.succeed(
                    outcomeDeferred,
                    capturedOutcome ?? buildCancelledFallback(deps.nowMs()),
                  );
                }
              }),
            ),
          );

          if (activeSyncDeferreds[sourceId] === outcomeDeferred) {
            delete activeSyncDeferreds[sourceId];
          }

          let resolvedOutcome: SyncExecutionOutcome | null;
          if (capturedOutcome !== null) {
            resolvedOutcome = capturedOutcome;
          } else {
            const wasCancelled =
              Exit.hasInterrupts(laneExit) ||
              (Exit.isSuccess(laneExit) && laneExit.value === 'cancelled');
            resolvedOutcome = wasCancelled ? buildCancelledFallback(deps.nowMs()) : null;
          }

          if (!outcomeResolved) {
            outcomeResolved = true;
            yield* Deferred.succeed(outcomeDeferred, resolvedOutcome);
          }
          return resolvedOutcome;
        }),
      );

    const cancelSync = (sourceId: SourceId): boolean => {
      const state = writeLane.getState();
      const hasDeferred = writeLane.getDeferredSyncs().has(sourceId);
      const isMatchingActive =
        (state.kind === 'running_sync' && state.sourceId === sourceId) ||
        (state.kind === 'preempting_sync' && state.interruptedSourceId === sourceId);
      if (!isMatchingActive && !hasDeferred) {
        return false;
      }
      const cancelQueuedOnly = !isMatchingActive && hasDeferred;
      Effect.runFork(
        Effect.provideService(
          forkBg(
            Effect.gen(function* () {
              yield* writeLane.cancelActiveSync(sourceId, 'user');
              if (!active || !cancelQueuedOnly) {
                return;
              }
              const snap = store.getSnapshot();
              const slice = snap.localState?.sources[sourceId];
              if (
                snap.graph.status === 'ready' &&
                snap.sources[sourceId].status === 'idle' &&
                slice?.autoSyncEnabled &&
                schedulers[sourceId].getNextPollAt() === null
              ) {
                const nextPollAt = yield* schedulers[sourceId].scheduleNextPoll(
                  slice.pollIntervalMinutes,
                  (trigger) => handleScheduledTrigger(sourceId, trigger),
                );
                store.dispatchSource(sourceId, {
                  type: 'SOURCE_SCHEDULE_UPDATED',
                  nextPollAt,
                });
              }
            }),
          ),
          Clock.Clock,
          clock,
        ),
      );
      return true;
    };

    const cancelPickerScanIfNeeded = (sourceId: SourceId): Effect.Effect<void> => {
      const coordinator = catalogs[sourceId];
      if (!coordinator) {
        return Effect.void;
      }
      return coordinator.getView().freshness.kind !== 'rebuilding'
        ? forkBg(coordinator.cancelActiveScan())
        : Effect.void;
    };

    const openImportPicker = (
      sourceId: SourceId,
      slashEventUuid?: string,
    ): Effect.Effect<OpenImportPickerResult> =>
      runInSession(
        Effect.gen(function* () {
          yield* store.refreshLocale();
          const snap = store.getSnapshot();

          switch (snap.graph.status) {
            case 'unsupported_graph':
              return pickerError('unsupported_graph', { kind: 'picker_unsupported_graph' });
            case 'booting':
            case 'initializing':
              return pickerError('booting', { kind: 'picker_booting' });
            case 'invalid_config':
              return pickerError('invalid_config', { kind: 'picker_invalid_config' });
            case 'uninitialized':
              return pickerError('not_initialized', { kind: 'picker_not_initialized' });
            case 'ready':
              break;
          }

          const blockingOp = getBlockingOpForImport(writeLane.getState());
          if (blockingOp !== null) {
            return pickerError('busy_importing', makeMainOpBusyDescriptor(blockingOp));
          }

          const adapter = deps.sourceRegistry.get(sourceId);
          const hasAdapter = adapter !== undefined;

          if (!isSourceImportAvailable(snap, sourceId, hasAdapter)) {
            if (!hasAdapter) {
              return pickerError('disabled', { kind: 'source_not_configured', sourceId });
            }
            if (
              snap.graphConfig !== null &&
              snap.schemaCatalog !== null &&
              !evaluateSharedSchemaReadiness(snap.graphConfig, snap.schemaCatalog).ready
            ) {
              return pickerError('invalid_config', { kind: 'picker_invalid_config' });
            }
            const sourceReadiness = snap.sourceSchemaReadiness[sourceId];
            if (sourceReadiness.status !== 'ready') {
              const sourceState = snap.sources[sourceId];
              if (
                sourceState.status === 'disconnected' &&
                sourceState.reason === 'schema_uninitialized' &&
                sourceState.lastError !== null
              ) {
                return pickerError(
                  'source_schema_invalid',
                  sourceState.lastError.descriptor,
                  sourceState.lastError.rawDetail,
                );
              }
              return pickerError('source_schema_invalid', {
                kind: 'source_schema_not_initialized',
                sourceId,
              });
            }
            const sourceState = snap.sources[sourceId];
            if (sourceState.status === 'disconnected' && sourceState.reason === 'token_invalidated') {
              return pickerError('token_invalidated', {
                kind: 'picker_token_invalidated',
                sourceId,
              });
            }
            return pickerError('disabled', { kind: 'source_not_configured', sourceId });
          }

          const editorContext = yield* provideSdk(captureEditorContext(slashEventUuid));
          if (!active) {
            return yield* Effect.interrupt;
          }
          const blockingOpAfterCapture = getBlockingOpForImport(writeLane.getState());
          if (blockingOpAfterCapture !== null) {
            return pickerError('busy_importing', makeMainOpBusyDescriptor(blockingOpAfterCapture));
          }
          const latest = store.getSnapshot();
          if (
            !isSourceImportAvailable(latest, sourceId, hasAdapter) ||
            latest.graphConfig === null ||
            latest.localState === null
          ) {
            return pickerError('booting', { kind: 'picker_graph_state_changed' });
          }

          store.setUiSurface({ kind: 'import_picker', sourceId, editorContext });

          const coordinator = catalogs[sourceId];
          if (coordinator) {
            yield* forkBg(
              coordinator.ensureFreshForPicker({
                token: getSourceLocalToken(latest.localState, sourceId),
                ...(sourceId === 'readwise-reader'
                  ? {
                      includePureFeed:
                        latest.graphConfig.sources['readwise-reader'].importRules.includePureFeed,
                    }
                  : {
                      userId: getSourceUserId(latest.localState, 'zotero'),
                    }),
                onAuthError: createCatalogAuthErrorHandler(sourceId),
              }),
            );
          }

          return { ok: true as const };
        }),
      );

    const loadLocalAnchoredReferences = (
      sourceId: SourceId,
    ): Effect.Effect<ReadonlyMap<string, ReferencePageIdentity>> =>
      runInSession(provideSdk(loadAnchoredReferenceIndex(sourceId)).pipe(Effect.orDie));

    const confirmImport = (
      sourceId: SourceId,
      remoteDocId: string,
      titleHint?: string,
    ): Effect.Effect<ConfirmImportResult> =>
      runInSession(
        Effect.gen(function* () {
          const snap = store.getSnapshot();
          const blockingOp = getBlockingOpForImport(writeLane.getState());
          if (blockingOp !== null) {
            return confirmImportError('unavailable', makeMainOpBusyDescriptor(blockingOp));
          }
          const adapter = deps.sourceRegistry.get(sourceId);
          if (
            !adapter ||
            !isSourceImportAvailable(snap, sourceId, true) ||
            snap.configPageUuid === null ||
            snap.graphConfig === null ||
            snap.localState === null
          ) {
            return confirmImportError('unavailable', { kind: 'import_unavailable_not_ready' });
          }

          const configPageUuid = snap.configPageUuid;
          const localStateAtStart = snap.localState;
          const token = getSourceLocalToken(localStateAtStart, sourceId);
          const userId = getSourceUserId(localStateAtStart, sourceId);
          const editorContext =
            snap.uiSurface.kind === 'import_picker' && snap.uiSurface.sourceId === sourceId
              ? snap.uiSurface.editorContext
              : null;
          const coordinator = catalogs[sourceId];
          const catalogTitle = coordinator
            ?.getView()
            .entries.find((entry) => entry.remoteDocId === remoteDocId)?.title;
          const resolvedTitleHint =
            titleHint !== undefined && titleHint.trim().length > 0
              ? titleHint.trim()
              : (catalogTitle ?? remoteDocId);

          runSequence += 1;
          const nowMs = yield* Clock.currentTimeMillis;
          const importId = `import-${nowMs.toString(36)}-${runSequence.toString(36)}`;

          if (coordinator) {
            yield* forkBg(coordinator.cancelActiveScan());
          }

          const importExit = yield* Effect.exit(
            provideSdk(
              writeLane.runImport<ConfirmImportResult, never, LogseqSdk>({
                sourceId,
                importId,
                remoteDocId,
                task: Effect.gen(function* () {
                  const currentSnap = store.getSnapshot();
                  const currentSource = currentSnap.sources[sourceId];
                  if (
                    currentSnap.graph.status !== 'ready' ||
                    (currentSource.status !== 'idle' && currentSource.status !== 'queued')
                  ) {
                    if (
                      currentSource.status === 'disconnected' &&
                      currentSource.reason === 'token_invalidated'
                    ) {
                      const descriptor: ErrorDescriptor = currentSource.lastError?.descriptor ?? {
                        kind: 'token_invalid',
                        sourceId,
                      };
                      return confirmImportError('token_invalidated', descriptor, {
                        ...(currentSource.lastError ? { error: currentSource.lastError } : {}),
                      });
                    }
                    return confirmImportError('unavailable', {
                      kind: 'import_unavailable_state_changed',
                    });
                  }

                  const startedAtMs = yield* Clock.currentTimeMillis;
                  store.dispatchSource(sourceId, {
                    type: 'SOURCE_IMPORT_STARTED',
                    activeImport: {
                      importId,
                      remoteDocId,
                      title: resolvedTitleHint,
                      phase: 'fetching_doc',
                      startedAt: new Date(startedAtMs).toISOString(),
                    },
                  });

                  const outcome = yield* executeImportRun({
                    sourceAdapter: adapter,
                    token,
                    ...(userId !== null ? { userId } : {}),
                    remoteDocId,
                    ...(coordinator !== undefined ? { catalogCoordinator: coordinator } : {}),
                    onPhase: (phase, detail) => {
                      if (!active) {
                        return;
                      }
                      store.dispatchSource(sourceId, {
                        type: 'SOURCE_IMPORT_PROGRESS',
                        phase,
                        ...(detail !== undefined ? { detail } : {}),
                      });
                    },
                  });

                  switch (outcome.kind) {
                    case 'imported': {
                      store.dispatchSource(sourceId, {
                        type: 'SOURCE_IMPORT_PROGRESS',
                        phase: 'inserting_ref',
                        title: outcome.page.title,
                      });
                      store.setUiSurface({ kind: 'closed' });

                      const insertOutcome = yield* insertReferenceAtCapturedEditor(
                        outcome.page,
                        editorContext,
                        deps.settleInsert ? { settle: deps.settleInsert } : undefined,
                      );

                      if (!insertOutcome.ok && typeof deps.sdk.UI?.showMsg === 'function') {
                        const insertMessage = safeFormatDescriptor(
                          store.getSnapshot().locale,
                          insertOutcome.descriptor,
                        );
                        yield* Effect.promise(() =>
                          Promise.resolve(deps.sdk.UI.showMsg(insertMessage, 'warning')).catch(
                            () => undefined,
                          ),
                        );
                      }

                      store.dispatchSource(sourceId, {
                        type: 'SOURCE_IMPORT_COMPLETED',
                        nextPollAt: schedulers[sourceId].getNextPollAt(),
                        ...(outcome.duplicateConflicts !== undefined
                          ? { duplicateConflicts: outcome.duplicateConflicts }
                          : {}),
                        resolvedDocKey: makeAnchorKey(sourceId, 'doc', outcome.remoteDocId),
                      });

                      if (
                        outcome.duplicateConflicts &&
                        outcome.duplicateConflicts.length > 0 &&
                        typeof deps.sdk.UI?.showMsg === 'function'
                      ) {
                        const skipMessage = getMessages(
                          store.getSnapshot().locale,
                        ).duplicateConflicts.importBlockSkipToast(
                          outcome.page.title,
                          outcome.duplicateConflicts.length,
                        );
                        yield* Effect.promise(() =>
                          Promise.resolve(deps.sdk.UI.showMsg(skipMessage, 'warning')).catch(
                            () => undefined,
                          ),
                        );
                      }

                      return {
                        ok: true as const,
                        remoteDocId: outcome.remoteDocId,
                        page: outcome.page,
                        action: outcome.action,
                        insertOutcome,
                        warnings: outcome.warnings,
                        ...(outcome.duplicateConflicts !== undefined
                          ? { duplicateConflicts: outcome.duplicateConflicts }
                          : {}),
                      };
                    }

                    case 'duplicate_page': {
                      store.dispatchSource(sourceId, {
                        type: 'SOURCE_IMPORT_COMPLETED',
                        nextPollAt: schedulers[sourceId].getNextPollAt(),
                        duplicateConflicts: [outcome.conflict],
                      });
                      return confirmImportError('duplicate_page', {
                        kind: 'import_duplicate_page',
                        conflict: outcome.conflict,
                      });
                    }

                    case 'token_invalidated':
                    case 'source_schema_invalid':
                    case 'config_missing':
                    case 'invalid_config':
                    case 'unsupported_graph': {
                      yield* applyJobTerminalFailure(outcome, configPageUuid, localStateAtStart);
                      if (outcome.kind === 'unsupported_graph') {
                        return confirmImportError(
                          outcome.kind,
                          { kind: 'picker_unsupported_graph' },
                          {
                            message: formatUnsupportedGraphReason(
                              store.getSnapshot().locale,
                              outcome.reason,
                            ),
                          },
                        );
                      }
                      return confirmImportError(outcome.kind, outcome.error.descriptor, {
                        error: outcome.error,
                      });
                    }

                    case 'not_found':
                    case 'transient_error':
                    case 'cancelled': {
                      store.dispatchSource(sourceId, {
                        type: 'SOURCE_IMPORT_COMPLETED',
                        nextPollAt: schedulers[sourceId].getNextPollAt(),
                      });
                      if (outcome.kind === 'not_found') {
                        return confirmImportError('not_found', {
                          kind: 'import_not_found',
                          sourceId,
                        });
                      }
                      if (outcome.kind === 'cancelled') {
                        return confirmImportError('cancelled', { kind: 'import_cancelled' });
                      }
                      return confirmImportError('transient_error', outcome.error.descriptor, {
                        error: outcome.error,
                      });
                    }
                  }
                }),
              }),
            ),
          );

          if (Exit.isSuccess(importExit)) {
            return importExit.value;
          }

          if (Exit.hasInterrupts(importExit)) {
            return confirmImportError('cancelled', { kind: 'import_cancelled_graph_changed' });
          }

          const error = Cause.squash(importExit.cause);
          if (error instanceof MainOperationBusyError) {
            return confirmImportError('unavailable', makeMainOpBusyDescriptor(error.activeOp));
          }
          const secrets = buildTokenSecrets(token);
          const detail = redactError(error, secrets);
          const errNowMs = yield* Clock.currentTimeMillis;
          const userError = store.makeError(
            'IMPORT_UNEXPECTED_ERROR',
            { kind: 'raw', detail },
            true,
            errNowMs,
            secrets,
            detail,
          );
          if (active && store.getSnapshot().sources[sourceId].status === 'importing') {
            store.dispatchSource(sourceId, {
              type: 'SOURCE_IMPORT_COMPLETED',
              nextPollAt: schedulers[sourceId].getNextPollAt(),
            });
          }
          return confirmImportError('transient_error', userError.descriptor, {
            error: userError,
          });
        }),
      );

    const rebuildCatalogCache = (sourceId: SourceId): Effect.Effect<void> =>
      runInSession(
        Effect.gen(function* () {
          const coordinator = catalogs[sourceId];
          const snap = store.getSnapshot();
          if (
            !coordinator ||
            snap.graph.status !== 'ready' ||
            snap.sources[sourceId].status === 'disconnected' ||
            snap.graphConfig === null ||
            snap.localState === null
          ) {
            return;
          }
          const token = getSourceLocalToken(snap.localState, sourceId);
          if (token.trim().length === 0) {
            return;
          }
          yield* coordinator.rebuildFull({
            token,
            ...(sourceId === 'readwise-reader'
              ? {
                  includePureFeed:
                    snap.graphConfig.sources['readwise-reader'].importRules.includePureFeed,
                }
              : {
                  userId: getSourceUserId(snap.localState, 'zotero'),
                }),
            onAuthError: createCatalogAuthErrorHandler(sourceId),
          });
        }),
      );

    const loadSourceCollections = (
      sourceId: SourceId,
    ): Effect.Effect<readonly SourceCollectionOption[], unknown> =>
      runInSession(
        Effect.gen(function* () {
          const adapter = deps.sourceRegistry.get(sourceId);
          if (!adapter?.listCollections) {
            return [];
          }
          const snap = store.getSnapshot();
          if (
            snap.graph.status !== 'ready' ||
            snap.sources[sourceId].status === 'disconnected' ||
            snap.localState === null
          ) {
            return [];
          }
          const token = getSourceLocalToken(snap.localState, sourceId);
          if (token.trim().length === 0) {
            return [];
          }
          const userId = getSourceUserId(snap.localState, sourceId);
          return yield* adapter
            .listCollections(
              { token, ...(userId !== null ? { userId } : {}) },
              snap.configPageUuid,
            )
            .pipe(
              Effect.catch((error) =>
                Effect.gen(function* () {
                  const secrets = buildTokenSecrets(token);
                  yield* logRedacted(
                    '[logseq-folio] failed to load source collections',
                    secrets,
                    error,
                  );
                  const nowMs = yield* Clock.currentTimeMillis;
                  const detail = redactError(error, secrets);
                  const userError =
                    error instanceof SourceAuthError
                      ? store.makeError(
                          error.code,
                          mapSourceAuthDescriptor(sourceId, error),
                          true,
                          nowMs,
                          secrets,
                          error.message,
                        )
                      : error instanceof SourceRateLimitError
                        ? store.makeError(
                            error.code,
                            { kind: 'rate_limited' },
                            true,
                            nowMs,
                            secrets,
                            error.message,
                          )
                        : store.makeError(
                            'CATALOG_REFRESH_FAILED',
                            { kind: 'catalog_refresh_failed' },
                            true,
                            nowMs,
                            secrets,
                            detail,
                          );
                  return yield* Effect.fail(Object.assign(new Error(detail), { userError }));
                }),
              ),
            );
        }),
      );

    const prescanZoteroLocalMigration = (): Effect.Effect<PrescanZoteroLocalMigrationResult> =>
      runInSession(
        Effect.gen(function* () {
          const snap = store.getSnapshot();
          const nowMs = yield* Clock.currentTimeMillis;

          if (
            snap.graph.status !== 'ready' ||
            snap.configPageUuid === null ||
            snap.graphConfig === null
          ) {
            return {
              ok: false as const,
              error: store.makeError(
                SOURCE_ERROR_CODES.schemaNotInitialized,
                { kind: 'schema_not_initialized' },
                true,
                nowMs,
              ),
            };
          }

          if (snap.sourceSchemaReadiness.zotero.status !== 'ready') {
            return {
              ok: false as const,
              error: store.makeError(
                SOURCE_ERROR_CODES.sourceSchemaNotInitialized,
                { kind: 'source_schema_not_initialized', sourceId: 'zotero' },
                true,
                nowMs,
              ),
            };
          }

          const zoteroState = snap.sources.zotero;
          const token =
            snap.localState !== null ? getSourceLocalToken(snap.localState, 'zotero') : '';
          if (zoteroState.status === 'disconnected' || token.trim().length === 0) {
            if (zoteroState.status === 'disconnected' && zoteroState.reason === 'token_invalidated') {
              return {
                ok: false as const,
                error:
                  zoteroState.lastError ??
                  store.makeError(
                    SOURCE_ERROR_CODES.zoteroKeyInvalid,
                    { kind: 'zotero_key_invalid' },
                    true,
                    nowMs,
                  ),
              };
            }
            return {
              ok: false as const,
              error: store.makeError(
                SOURCE_ERROR_CODES.sourceNotConfigured,
                { kind: 'source_not_configured', sourceId: 'zotero' },
                true,
                nowMs,
              ),
            };
          }

          const outcome = yield* provideSdk(runZoteroLocalMigrationPrescan({ token }));
          if (outcome.ok) {
            return {
              ok: true as const,
              result: outcome.result,
            };
          }
          if ('failure' in outcome) {
            if (outcome.failure.kind === 'unsupported_graph') {
              return {
                ok: false as const,
                error: store.makeError(
                  'UNSUPPORTED_GRAPH',
                  { kind: 'picker_unsupported_graph' },
                  true,
                  yield* Clock.currentTimeMillis,
                ),
              };
            }
            return {
              ok: false as const,
              error: outcome.failure.error,
            };
          }
          return {
            ok: false as const,
            error: outcome.error,
          };
        }),
      );

    const startZoteroLocalMigration = (): Effect.Effect<StartZoteroLocalMigrationResult> =>
      runInSession(
        Effect.gen(function* () {
          const initialSnap = store.getSnapshot();
          const zoteroAdapter = deps.sourceRegistry.get('zotero');

          if (writeLane.getState().kind === 'idle') {
            const nowMs = yield* Clock.currentTimeMillis;
            if (
              initialSnap.graph.status !== 'ready' ||
              initialSnap.configPageUuid === null ||
              initialSnap.graphConfig === null
            ) {
              return {
                ok: false as const,
                error: store.makeError(
                  SOURCE_ERROR_CODES.schemaNotInitialized,
                  { kind: 'schema_not_initialized' },
                  true,
                  nowMs,
                ),
              };
            }

            if (initialSnap.sourceSchemaReadiness.zotero.status !== 'ready') {
              return {
                ok: false as const,
                error: store.makeError(
                  SOURCE_ERROR_CODES.sourceSchemaNotInitialized,
                  { kind: 'source_schema_not_initialized', sourceId: 'zotero' },
                  true,
                  nowMs,
                ),
              };
            }

            const zoteroState = initialSnap.sources.zotero;
            const initialToken =
              initialSnap.localState !== null
                ? getSourceLocalToken(initialSnap.localState, 'zotero')
                : '';
            if (!zoteroAdapter || zoteroState.status === 'disconnected' || initialToken.trim().length === 0) {
              if (
                zoteroState.status === 'disconnected' &&
                zoteroState.reason === 'token_invalidated'
              ) {
                return {
                  ok: false as const,
                  error:
                    zoteroState.lastError ??
                    store.makeError(
                      SOURCE_ERROR_CODES.zoteroKeyInvalid,
                      { kind: 'zotero_key_invalid' },
                      true,
                      nowMs,
                    ),
                };
              }
              return {
                ok: false as const,
                error: store.makeError(
                  SOURCE_ERROR_CODES.sourceNotConfigured,
                  { kind: 'source_not_configured', sourceId: 'zotero' },
                  true,
                  nowMs,
                ),
              };
            }
          }

          runSequence += 1;
          const opNowMs = yield* Clock.currentTimeMillis;
          const opId = `migration-${opNowMs.toString(36)}-${runSequence.toString(36)}`;

          const exclusiveExit = yield* Effect.exit(
            writeLane.runExclusive<StartZoteroLocalMigrationResult>({
              opKind: 'migration',
              opId,
              task: (control) =>
                Effect.gen(function* () {
                  const snap = store.getSnapshot();
                  const nowMs = yield* Clock.currentTimeMillis;
                  if (
                    snap.graph.status !== 'ready' ||
                    snap.configPageUuid === null ||
                    snap.graphConfig === null
                  ) {
                    return {
                      ok: false as const,
                      error: store.makeError(
                        SOURCE_ERROR_CODES.schemaNotInitialized,
                        { kind: 'schema_not_initialized' },
                        true,
                        nowMs,
                      ),
                    };
                  }

                  const adapter = deps.sourceRegistry.get('zotero');
                  if (snap.sourceSchemaReadiness.zotero.status !== 'ready') {
                    return {
                      ok: false as const,
                      error: store.makeError(
                        SOURCE_ERROR_CODES.sourceSchemaNotInitialized,
                        { kind: 'source_schema_not_initialized', sourceId: 'zotero' },
                        true,
                        nowMs,
                      ),
                    };
                  }

                  const zoteroState = snap.sources.zotero;
                  const localStateAtStart = snap.localState;
                  const token =
                    localStateAtStart !== null
                      ? getSourceLocalToken(localStateAtStart, 'zotero')
                      : '';
                  if (
                    !adapter ||
                    zoteroState.status === 'disconnected' ||
                    localStateAtStart === null ||
                    token.trim().length === 0
                  ) {
                    return {
                      ok: false as const,
                      error: store.makeError(
                        SOURCE_ERROR_CODES.sourceNotConfigured,
                        { kind: 'source_not_configured', sourceId: 'zotero' },
                        true,
                        nowMs,
                      ),
                    };
                  }

                  const configPageUuid = snap.configPageUuid;
                  const userId = getSourceUserId(localStateAtStart, 'zotero');

                  store.patch({
                    zoteroMigration: {
                      status: 'running',
                      progress: {
                        totalPages: 0,
                        processedPages: 0,
                        succeededCount: 0,
                        failedCount: 0,
                        currentPageTitle: null,
                        currentZoteroKey: null,
                      },
                      lastReport: store.getSnapshot().zoteroMigration.lastReport,
                    },
                  });

                  const outcome = yield* provideSdk(
                    executeZoteroLocalMigration({
                      zoteroAdapter: adapter,
                      token,
                      ...(userId !== null ? { userId } : {}),
                      runId: opId,
                      control,
                      onProgress: (progress) => {
                        if (!active) {
                          return;
                        }
                        store.patch({
                          zoteroMigration: {
                            status: 'running',
                            progress,
                            lastReport: store.getSnapshot().zoteroMigration.lastReport,
                          },
                        });
                      },
                    }),
                  ).pipe(
                    Effect.onInterrupt(() =>
                      Effect.sync(() => {
                        if (!active) {
                          return;
                        }
                        const current = store.getSnapshot().zoteroMigration;
                        if (current.status === 'running') {
                          store.patch({
                            zoteroMigration: {
                              status: 'idle',
                              progress: null,
                              lastReport: current.lastReport,
                            },
                          });
                        }
                      }),
                    ),
                  );

                  if (!active) {
                    return yield* Effect.interrupt;
                  }

                  switch (outcome.kind) {
                    case 'completed': {
                      store.patch({
                        zoteroMigration: {
                          status: 'idle',
                          progress: null,
                          lastReport: outcome.report,
                        },
                      });
                      return {
                        ok: true as const,
                        report: outcome.report,
                      };
                    }

                    case 'token_invalidated': {
                      store.patch({
                        zoteroMigration: {
                          status: 'idle',
                          progress: null,
                          lastReport: outcome.report,
                        },
                      });
                      yield* applyJobTerminalFailure(
                        {
                          kind: 'token_invalidated',
                          sourceId: 'zotero',
                          error: outcome.error,
                        },
                        configPageUuid,
                        localStateAtStart,
                      );
                      return {
                        ok: false as const,
                        error: outcome.error,
                        report: outcome.report,
                      };
                    }

                    case 'source_schema_invalid':
                    case 'config_missing':
                    case 'invalid_config':
                    case 'unsupported_graph': {
                      store.patch({
                        zoteroMigration: {
                          status: 'idle',
                          progress: null,
                          lastReport: store.getSnapshot().zoteroMigration.lastReport,
                        },
                      });
                      yield* applyJobTerminalFailure(outcome, configPageUuid, localStateAtStart);
                      if (outcome.kind === 'unsupported_graph') {
                        return {
                          ok: false as const,
                          error: store.makeError(
                            'UNSUPPORTED_GRAPH',
                            { kind: 'picker_unsupported_graph' },
                            true,
                            yield* Clock.currentTimeMillis,
                          ),
                        };
                      }
                      return {
                        ok: false as const,
                        error: outcome.error,
                      };
                    }
                  }
                }),
            }),
          );

          if (Exit.isSuccess(exclusiveExit)) {
            return exclusiveExit.value;
          }
          if (Exit.hasInterrupts(exclusiveExit)) {
            return yield* Effect.interrupt;
          }
          const error = Cause.squash(exclusiveExit.cause);
          if (error instanceof MainOperationBusyError) {
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              error: store.makeError(
                error.code,
                makeMainOpBusyDescriptor(error.activeOp),
                true,
                nowMs,
              ),
            };
          }
          return yield* Effect.die(error);
        }),
      );

    const cancelZoteroLocalMigration = (): boolean => {
      const state = writeLane.getState();
      if (state.kind !== 'running_exclusive' || state.opKind !== 'migration') {
        return false;
      }
      Effect.runFork(
        Effect.provideService(
          forkBg(Effect.asVoid(writeLane.cancelExclusive('migration', 'user'))),
          Clock.Clock,
          clock,
        ),
      );
      return true;
    };

    const auditLegacyZoteroSchema = (): Effect.Effect<AuditLegacyZoteroSchemaResult> =>
      runInSession(
        Effect.gen(function* () {
          const snap = store.getSnapshot();
          const nowMs = yield* Clock.currentTimeMillis;

          if (snap.graph.status === 'invalid_config') {
            return {
              ok: false as const,
              error: snap.graph.error,
            };
          }

          if (
            snap.graph.status !== 'ready' ||
            snap.configPageUuid === null ||
            snap.graphConfig === null
          ) {
            return {
              ok: false as const,
              error: store.makeError(
                SOURCE_ERROR_CODES.schemaNotInitialized,
                { kind: 'schema_not_initialized' },
                true,
                nowMs,
              ),
            };
          }

          const secrets = collectAllTokenSecrets(snap.localState);
          const didSetAuditing = snap.legacySchemaCleanup.status === 'idle';
          if (didSetAuditing) {
            store.patch({
              legacySchemaCleanup: {
                status: 'auditing',
                lastReport: snap.legacySchemaCleanup.lastReport,
              },
            });
          }

          const outcome = yield* provideSdk(runLegacySchemaAudit({ secrets })).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (!active || !didSetAuditing) {
                  return;
                }
                const current = store.getSnapshot().legacySchemaCleanup;
                if (current.status === 'auditing') {
                  store.patch({
                    legacySchemaCleanup: {
                      status: 'idle',
                      lastReport: current.lastReport,
                    },
                  });
                }
              }),
            ),
          );

          if (outcome.ok) {
            return {
              ok: true as const,
              result: outcome.result,
            };
          }
          if ('failure' in outcome) {
            if (outcome.failure.kind === 'unsupported_graph') {
              return {
                ok: false as const,
                error: store.makeError(
                  'UNSUPPORTED_GRAPH',
                  { kind: 'picker_unsupported_graph' },
                  true,
                  yield* Clock.currentTimeMillis,
                ),
              };
            }
            return {
              ok: false as const,
              error: outcome.failure.error,
            };
          }
          return {
            ok: false as const,
            error: outcome.error,
          };
        }),
      );

    const runLegacyZoteroSchemaCleanup = (
      mode: LegacySchemaCleanupMode,
    ): Effect.Effect<RunLegacyZoteroSchemaCleanupResult> =>
      runInSession(
        Effect.gen(function* () {
          const initialSnap = store.getSnapshot();

          if (writeLane.getState().kind === 'idle') {
            const nowMs = yield* Clock.currentTimeMillis;
            if (initialSnap.graph.status === 'invalid_config') {
              return {
                ok: false as const,
                error: initialSnap.graph.error,
              };
            }
            if (
              initialSnap.graph.status !== 'ready' ||
              initialSnap.configPageUuid === null ||
              initialSnap.graphConfig === null
            ) {
              return {
                ok: false as const,
                error: store.makeError(
                  SOURCE_ERROR_CODES.schemaNotInitialized,
                  { kind: 'schema_not_initialized' },
                  true,
                  nowMs,
                ),
              };
            }
          }

          runSequence += 1;
          const opNowMs = yield* Clock.currentTimeMillis;
          const opId = `legacy-cleanup-${opNowMs.toString(36)}-${runSequence.toString(36)}`;

          let postCleanupRefreshedSchema: GraphSchemaCatalog | null = null;

          const exclusiveExit = yield* Effect.exit(
            writeLane.runExclusive<RunLegacyZoteroSchemaCleanupResult>({
              opKind: 'legacy_schema_cleanup',
              opId,
              task: (control) =>
                Effect.gen(function* () {
                  const snap = store.getSnapshot();
                  const nowMs = yield* Clock.currentTimeMillis;
                  if (snap.graph.status === 'invalid_config') {
                    return {
                      ok: false as const,
                      error: snap.graph.error,
                    };
                  }
                  if (
                    snap.graph.status !== 'ready' ||
                    snap.configPageUuid === null ||
                    snap.graphConfig === null
                  ) {
                    return {
                      ok: false as const,
                      error: store.makeError(
                        SOURCE_ERROR_CODES.schemaNotInitialized,
                        { kind: 'schema_not_initialized' },
                        true,
                        nowMs,
                      ),
                    };
                  }

                  const configPageUuid = snap.configPageUuid;
                  const localStateAtStart = snap.localState;
                  const secrets = collectAllTokenSecrets(localStateAtStart);

                  store.patch({
                    legacySchemaCleanup: {
                      status: 'running',
                      lastReport: snap.legacySchemaCleanup.lastReport,
                    },
                  });

                  const outcome = yield* provideSdk(
                    executeLegacyZoteroSchemaCleanup({
                      mode,
                      runId: opId,
                      control,
                      secrets,
                    }),
                  ).pipe(
                    Effect.onInterrupt(() =>
                      Effect.sync(() => {
                        if (!active) {
                          return;
                        }
                        const current = store.getSnapshot().legacySchemaCleanup;
                        if (current.status === 'running') {
                          store.patch({
                            legacySchemaCleanup: {
                              status: 'idle',
                              lastReport: current.lastReport,
                            },
                          });
                        }
                      }),
                    ),
                  );

                  if (!active) {
                    return yield* Effect.interrupt;
                  }

                  switch (outcome.kind) {
                    case 'completed': {
                      postCleanupRefreshedSchema = outcome.refreshedSchema;
                      store.patch({
                        ...(outcome.refreshedSchema !== null
                          ? { schemaCatalog: outcome.refreshedSchema }
                          : {}),
                        legacySchemaCleanup: {
                          status: 'idle',
                          lastReport: outcome.report,
                        },
                      });
                      return {
                        ok: true as const,
                        report: outcome.report,
                      };
                    }

                    case 'source_schema_invalid':
                    case 'config_missing':
                    case 'invalid_config':
                    case 'unsupported_graph': {
                      store.patch({
                        legacySchemaCleanup: {
                          status: 'idle',
                          lastReport: store.getSnapshot().legacySchemaCleanup.lastReport,
                        },
                      });
                      yield* applyJobTerminalFailure(outcome, configPageUuid, localStateAtStart);
                      if (outcome.kind === 'unsupported_graph') {
                        return {
                          ok: false as const,
                          error: store.makeError(
                            'UNSUPPORTED_GRAPH',
                            { kind: 'picker_unsupported_graph' },
                            true,
                            yield* Clock.currentTimeMillis,
                          ),
                        };
                      }
                      return {
                        ok: false as const,
                        error: outcome.error,
                      };
                    }
                  }
                }),
            }),
          );

          if (Exit.isSuccess(exclusiveExit)) {
            if (postCleanupRefreshedSchema !== null && writeLane.getState().kind === 'idle') {
              yield* reconcileLiveSchemaCatalog(postCleanupRefreshedSchema);
            }
            return exclusiveExit.value;
          }
          if (Exit.hasInterrupts(exclusiveExit)) {
            return yield* Effect.interrupt;
          }
          const error = Cause.squash(exclusiveExit.cause);
          if (error instanceof MainOperationBusyError) {
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              error: store.makeError(
                error.code,
                makeMainOpBusyDescriptor(error.activeOp),
                true,
                nowMs,
              ),
            };
          }
          return yield* Effect.die(error);
        }),
      );

    const close = (reason: 'graph_changed' | 'dispose'): Effect.Effect<void> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (!active) {
            return;
          }
          active = false;
          unsubscribeAllCatalogs();
          yield* FiberSet.clear(opsFibers);
          yield* FiberSet.clear(bgFibers);
          yield* writeLane.abortAll(reason);
          yield* stopAllSchedulersAndDeferred();
          yield* Scope.close(scope, Exit.void);
        }),
      );

    return {
      scope,
      isActive: () => active,
      close,
      bootSequence,
      refreshSchemaCatalog,
      initializeSchema,
      saveSchemaConfig,
      initializeSourceSchema,
      saveSourceSettings,
      enableSource,
      disableSource,
      enableAutoSync,
      disableAutoSync,
      triggerSync,
      cancelSync,
      cancelPickerScanIfNeeded,
      openImportPicker,
      loadLocalAnchoredReferences,
      confirmImport,
      rebuildCatalogCache,
      loadSourceCollections,
      prescanZoteroLocalMigration,
      startZoteroLocalMigration,
      cancelZoteroLocalMigration,
      auditLegacyZoteroSchema,
      runLegacyZoteroSchemaCleanup,
    };
  });
}
