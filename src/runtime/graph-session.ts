import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as FiberSet from 'effect/FiberSet';
import * as Scope from 'effect/Scope';
import {
  makeCatalogCoordinator,
  type CatalogCoordinator,
} from '../catalog/catalog-coordinator';
import type { CatalogStorageShape } from '../catalog/storage';
import type { CatalogIngestSyncParams } from '../catalog/types';
import type { GraphSharedConfigV2 } from '../config/graph-config';
import {
  createDefaultGraphLocalState,
  parseLocalPluginSettings,
  type LocalPluginSettings,
  type PerGraphLocalState,
} from '../config/local-config';
import { redactError } from '../dev/redact';
import type {
  GraphSchemaCatalog,
  ReferencePageIdentity,
  SyncTrigger,
  UserFacingError,
} from '../domain/types';
import type { ErrorDescriptor, SyncWarning } from '../i18n/descriptors';
import {
  formatErrorDescriptor,
  formatUnsupportedGraphReason,
  formatUserError,
} from '../i18n/dictionary';
import type { SupportedLocale } from '../i18n/locale';
import { loadSharedConfig } from '../logseq/config-page-repo';
import { checkDbGraph, getCurrentGraphKey, LogseqSdk } from '../logseq/logseq-sdk';
import {
  captureEditorContext,
  insertReferenceAtCapturedEditor,
  type ReferenceInsertOutcome,
} from '../logseq/reference-inserter';
import { loadAnchoredReferenceIndex, loadSchemaCatalog } from '../logseq/snapshot-loader';
import type {
  SourceAdapter,
  SourceAuthError,
  SourceCatalogDriver,
} from '../sources/types';
import {
  clampPollIntervalMinutes,
  clampStartupDelaySeconds,
  executeConfigSavePipeline,
  type InitializeAndEnableResult,
  type LocalPrefsInput,
  type SaveConfigResult,
} from './config-actions';
import { executeImportRun } from './import-runner';
import type { ControllerSnapshot, SessionStoreShape } from './session-store';
import {
  makeSyncScheduler,
  type ScheduledSyncTrigger,
} from './sync-scheduler';
import { executeSyncRun, type SyncExecutionOutcome } from './sync-runner';
import {
  ImportAlreadyActiveError,
  makeWriteLane,
  type SyncSettlement,
} from './write-lane';
import { buildTokenSecrets, type GraphJobTerminalFailure } from './write-session';

export type ConfirmImportResult =
  | {
      readonly ok: true;
      readonly remoteDocId: string;
      readonly page: ReferencePageIdentity;
      readonly action: 'created' | 'updated' | 'noop';
      readonly insertOutcome: ReferenceInsertOutcome;
      readonly warnings: readonly SyncWarning[];
    }
  | {
      readonly ok: false;
      readonly kind:
        | 'not_found'
        | 'cancelled'
        | 'transient_error'
        | 'unavailable'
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
        | 'token_invalidated'
        | 'invalid_config'
        | 'busy_importing'
        | 'booting';
      readonly descriptor: ErrorDescriptor;
      readonly rawDetail?: string;
      readonly message: string;
    };

export type TokenTestResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

export interface LocalSettingsAdapter {
  read(): LocalPluginSettings;
  write(next: LocalPluginSettings): Promise<void>;
}

export function createLogseqSettingsAdapter(sdk: ILSPluginUser): LocalSettingsAdapter {
  return {
    read(): LocalPluginSettings {
      return parseLocalPluginSettings(sdk.settings);
    },
    async write(next: LocalPluginSettings): Promise<void> {
      await Promise.resolve(
        sdk.updateSettings({
          byGraphKey: next.byGraphKey,
        }),
      );
    },
  };
}

function createNoopCatalogDriver(sourceId: SourceAdapter['sourceId']): SourceCatalogDriver {
  const noop = () => Effect.void;
  return {
    sourceId,
    runColdStart: noop,
    runResumePhase2: noop,
    runIncrementalRefresh: noop,
    pruneForOptions: noop,
    expandForOptions: noop,
    runRebuildFull: noop,
    ingestFromSync: noop,
  };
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
    message: formatErrorDescriptor(locale, descriptor),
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
  const message =
    options?.message ??
    (options?.error
      ? formatUserError(locale, options.error)
      : formatErrorDescriptor(locale, descriptor));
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
  nextCursor: PerGraphLocalState['readwiseCursor'],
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
  readonly sourceAdapter: SourceAdapter;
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
  readonly initializeAndEnable: (
    draftConfig: GraphSharedConfigV2,
    localPrefs: LocalPrefsInput,
  ) => Effect.Effect<InitializeAndEnableResult>;
  readonly saveConfig: (
    nextConfig: GraphSharedConfigV2,
    localPrefs?: Partial<LocalPrefsInput>,
  ) => Effect.Effect<SaveConfigResult>;
  readonly enableAutoSync: () => Effect.Effect<SyncExecutionOutcome | null>;
  readonly disableAutoSync: () => Effect.Effect<void>;
  readonly disableForCurrentGraph: () => Effect.Effect<void>;
  readonly triggerSync: (trigger?: SyncTrigger) => Effect.Effect<SyncExecutionOutcome | null>;
  readonly cancelSync: () => boolean;
  readonly cancelPickerScanIfNeeded: () => Effect.Effect<void>;
  readonly openImportPicker: (slashEventUuid?: string) => Effect.Effect<OpenImportPickerResult>;
  readonly loadLocalAnchoredReferences: () => Effect.Effect<
    ReadonlyMap<string, ReferencePageIdentity>
  >;
  readonly confirmImport: (
    remoteDocId: string,
    titleHint?: string,
  ) => Effect.Effect<ConfirmImportResult>;
  readonly rebuildCatalogCache: () => Effect.Effect<void>;
}

export function makeGraphSession(
  deps: GraphSessionDeps,
): Effect.Effect<GraphSessionShape, never, LogseqSdk> {
  return Effect.gen(function* () {
    const logseqSdk = yield* LogseqSdk;
    const clock = yield* Clock.clockWith(Effect.succeed);
    const { store: rawStore } = deps;
    const scope = yield* Scope.make();
    const writeLane = yield* makeWriteLane().pipe(Scope.provide(scope));
    const scheduler = yield* makeSyncScheduler().pipe(Scope.provide(scope));
    const catalogDriver = deps.sourceAdapter.catalog ?? createNoopCatalogDriver(deps.sourceAdapter.sourceId);
    const catalogCoordinator: CatalogCoordinator = yield* makeCatalogCoordinator({
      driver: catalogDriver,
      storage: deps.catalogStorage,
    }).pipe(Scope.provide(scope));
    const opsFibers = yield* FiberSet.make<unknown, unknown>().pipe(Scope.provide(scope));
    const bgFibers = yield* FiberSet.make<void, never>().pipe(Scope.provide(scope));

    let active = true;
    let runSequence = 0;
    let activeSyncDeferred: Deferred.Deferred<SyncExecutionOutcome | null> | null = null;

    const store: SessionStoreShape = {
      ...rawStore,
      dispatch: (event) => (active ? rawStore.dispatch(event) : rawStore.getSnapshot()),
      patch: (partial) => (active ? rawStore.patch(partial) : rawStore.getSnapshot()),
      setUiSurface: (uiSurface) =>
        active ? rawStore.setUiSurface(uiSurface) : rawStore.getSnapshot(),
      setCatalogView: (view) => (active ? rawStore.setCatalogView(view) : rawStore.getSnapshot()),
    };

    const unsubscribeCatalog = catalogCoordinator.subscribe((view) => {
      store.setCatalogView(view);
    });

    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        active = false;
        unsubscribeCatalog();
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

    const persistGraphLocalState = (
      configPageUuid: string,
      nextState: PerGraphLocalState,
    ): Effect.Effect<void, unknown> =>
      Effect.tryPromise(() => {
        const current = deps.settingsAdapter.read();
        return deps.settingsAdapter.write({
          byGraphKey: {
            ...current.byGraphKey,
            [configPageUuid]: nextState,
          },
        });
      });

    const removeGraphLocalState = (configPageUuid: string): Effect.Effect<void, unknown> =>
      Effect.tryPromise(() => {
        const current = deps.settingsAdapter.read();
        if (!(configPageUuid in current.byGraphKey)) {
          return Promise.resolve();
        }
        const nextByGraphKey = { ...current.byGraphKey };
        delete nextByGraphKey[configPageUuid];
        return deps.settingsAdapter.write({
          byGraphKey: nextByGraphKey,
        });
      });

    const logRedacted = (label: string, token: string, error: unknown): Effect.Effect<void> =>
      Effect.sync(() => {
        console.error(label, redactError(error, buildTokenSecrets(token)));
      });

    const tryPersistGraphLocalState = (
      configPageUuid: string,
      nextState: PerGraphLocalState,
    ): Effect.Effect<void> =>
      persistGraphLocalState(configPageUuid, nextState).pipe(
        Effect.catch((error) =>
          logRedacted(
            '[logseq-folio] failed to persist local graph state',
            nextState.readwiseAccessToken,
            error,
          ),
        ),
      );

    const tryRemoveGraphLocalState = (
      configPageUuid: string,
      tokenForRedaction: string,
    ): Effect.Effect<void> =>
      removeGraphLocalState(configPageUuid).pipe(
        Effect.catch((error) =>
          logRedacted(
            '[logseq-folio] failed to remove local graph state',
            tokenForRedaction,
            error,
          ),
        ),
      );

    const tryBindCatalog = (
      configPageUuid: string,
      token: string,
      includePureFeed: boolean,
    ): Effect.Effect<void> =>
      catalogCoordinator
        .bindGraph({
          configPageUuid,
          token,
          includePureFeed,
        })
        .pipe(
          Effect.catchDefect((error) =>
            logRedacted('[logseq-folio] failed to bind catalog cache', token, error),
          ),
          Effect.andThen(Effect.suspend(() => (active ? Effect.void : Effect.interrupt))),
        );

    const tryIngestCatalogFromSync = (
      ingestParams: CatalogIngestSyncParams,
      tokenForRedaction: string,
    ): Effect.Effect<void> =>
      catalogCoordinator.ingestFromSync(ingestParams).pipe(
        Effect.catchDefect((error) =>
          logRedacted(
            '[logseq-folio] failed to ingest sync data into catalog cache',
            tokenForRedaction,
            error,
          ),
        ),
      );

    const disableLocalAndPersist = (
      baseLocal: PerGraphLocalState | null,
      configPageUuid: string | null,
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (baseLocal !== null) {
          const disabledLocal: PerGraphLocalState = { ...baseLocal, enabled: false };
          store.patch({ localState: disabledLocal });
          if (configPageUuid !== null) {
            yield* tryPersistGraphLocalState(configPageUuid, disabledLocal);
            if (!active) {
              return false;
            }
          }
        }
        return true;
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
        yield* scheduler.clear();
        const snap = store.getSnapshot();
        const graphKey = snap.graphKey;

        switch (failure.kind) {
          case 'token_invalidated':
          case 'invalid_config': {
            yield* forkBg(catalogCoordinator.cancelActiveScan());
            if (!(yield* disableLocalAndPersist(snap.localState ?? localStateFallback, configPageUuid))) {
              return;
            }
            store.dispatch({
              type:
                failure.kind === 'token_invalidated'
                  ? 'JOB_TOKEN_INVALIDATED'
                  : 'JOB_INVALID_CONFIG',
              error: failure.error,
            });
            break;
          }

          case 'config_missing': {
            yield* forkBg(catalogCoordinator.unbindGraph());
            const tokenForRedaction =
              (snap.localState ?? localStateFallback)?.readwiseAccessToken ?? '';
            store.patch({
              graphConfig: null,
              configPageUuid: null,
              localState: createDefaultGraphLocalState('fresh_init'),
            });
            if (configPageUuid !== null) {
              yield* tryRemoveGraphLocalState(configPageUuid, tokenForRedaction);
              if (!active) {
                return;
              }
            }
            store.dispatch({ type: 'JOB_CONFIG_MISSING', error: failure.error });
            break;
          }

          case 'unsupported_graph': {
            yield* forkBg(catalogCoordinator.unbindGraph());
            store.setUiSurface({ kind: 'closed' });
            store.dispatch({
              type: 'GRAPH_UNSUPPORTED',
              graphKey,
              reason: failure.reason,
            });
            break;
          }
        }
      });

    const createCatalogAuthErrorHandler = (): ((error: SourceAuthError) => void) => {
      const snap = store.getSnapshot();
      const configPageUuid = snap.configPageUuid;
      const localStateAtStart = snap.localState;
      const secrets = localStateAtStart
        ? buildTokenSecrets(localStateAtStart.readwiseAccessToken)
        : [];
      return (error: SourceAuthError) => {
        if (!active) {
          return;
        }
        const userError = store.makeError(
          error.code,
          { kind: 'token_invalid' },
          true,
          deps.nowMs(),
          secrets,
          error.message,
        );
        Effect.runFork(
          Effect.provideService(
            forkBg(
              applyJobTerminalFailure(
                { kind: 'token_invalidated', error: userError },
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

    const handleScheduledTrigger = (trigger: ScheduledSyncTrigger): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (!active) {
          return;
        }
        const status = store.getSnapshot().lifecycle.status;
        if (status !== 'enabled' && status !== 'importing' && status !== 'syncing') {
          yield* scheduler.clear();
          return;
        }
        yield* Effect.asVoid(triggerSync(trigger));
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
                store.dispatch({
                  type: 'GRAPH_UNSUPPORTED',
                  graphKey: null,
                  reason: 'not_db_graph',
                });
                return store.getSnapshot();
              }

              const graphKey = yield* provideSdk(getCurrentGraphKey());
              if (!graphKey) {
                store.dispatch({
                  type: 'GRAPH_UNSUPPORTED',
                  graphKey: null,
                  reason: 'no_active_graph',
                });
                return store.getSnapshot();
              }

              store.patch({ graphKey });
              store.dispatch({ type: 'BOOT_START', graphKey });

              const [loadedConfig, schemaCatalog] = yield* Effect.all(
                [provideSdk(loadSharedConfig()), provideSdk(loadSchemaCatalog())],
                { concurrency: 'unbounded' },
              );

              store.patch({ schemaCatalog });

              if (loadedConfig === null) {
                store.patch({
                  graphConfig: null,
                  configPageUuid: null,
                  localState: createDefaultGraphLocalState('fresh_init'),
                });
                store.dispatch({
                  type: 'BOOT_DISABLED',
                  graphKey,
                  reason: 'fresh_install',
                });
                return store.getSnapshot();
              }

              const allSettings = deps.settingsAdapter.read();
              const pageUuid = loadedConfig.pageUuid;
              const existingLocal = allSettings.byGraphKey[pageUuid] ?? null;

              if (loadedConfig.error !== undefined || !loadedConfig.config) {
                const nowMs = yield* Clock.currentTimeMillis;
                store.patch({
                  graphConfig: null,
                  configPageUuid: pageUuid,
                  localState: existingLocal ?? createDefaultGraphLocalState('device_join'),
                });
                store.dispatch({
                  type: 'BOOT_DISABLED',
                  graphKey,
                  reason: 'invalid_config',
                  error: store.makeError(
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
                  ),
                });
                return store.getSnapshot();
              }

              store.patch({
                graphConfig: loadedConfig.config,
                configPageUuid: pageUuid,
              });

              if (existingLocal === null) {
                store.patch({
                  localState: createDefaultGraphLocalState('device_join'),
                });
                store.dispatch({
                  type: 'BOOT_DISABLED',
                  graphKey,
                  reason: 'device_join',
                });
                return store.getSnapshot();
              }

              store.patch({ localState: existingLocal });
              const hasToken = existingLocal.readwiseAccessToken.trim().length > 0;

              if (!existingLocal.enabled) {
                store.dispatch({
                  type: 'BOOT_DISABLED',
                  graphKey,
                  reason: hasToken ? 'user_disabled' : 'token_missing',
                });
                return store.getSnapshot();
              }

              if (!hasToken) {
                store.dispatch({
                  type: 'BOOT_DISABLED',
                  graphKey,
                  reason: 'token_missing',
                });
                return store.getSnapshot();
              }

              yield* tryBindCatalog(
                pageUuid,
                existingLocal.readwiseAccessToken,
                loadedConfig.config.sources.readwiseReader.importRules.includePureFeed,
              );

              let nextPollAt: string | null = null;
              if (existingLocal.autoSyncEnabled) {
                nextPollAt = yield* scheduler.scheduleAfterBootEnabled(
                  existingLocal.startupDelaySeconds,
                  existingLocal.pollIntervalMinutes,
                  (trigger) => handleScheduledTrigger(trigger),
                );
              }

              store.dispatch({
                type: 'BOOT_ENABLED',
                graphKey,
                nextPollAt,
              });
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
          const secrets = snap.localState
            ? buildTokenSecrets(snap.localState.readwiseAccessToken)
            : [];
          const message = redactError(error, secrets);
          console.error('[logseq-folio] boot failed:', message);
          const nowMs = yield* Clock.currentTimeMillis;
          store.dispatch({
            type: 'BOOT_DISABLED',
            graphKey: snap.graphKey ?? '',
            reason: 'invalid_config',
            error: store.makeError(
              'BOOT_FAILED',
              { kind: 'raw', detail: message },
              true,
              nowMs,
              secrets,
              message,
            ),
          });
          return store.getSnapshot();
        }),
      );

    const refreshSchemaCatalog = (): Effect.Effect<GraphSchemaCatalog> =>
      runInSession(
        Effect.gen(function* () {
          const catalog = yield* provideSdk(loadSchemaCatalog()).pipe(
            Effect.orDie,
          );
          store.patch({ schemaCatalog: catalog });
          return catalog;
        }),
      );

    const initializeAndEnable = (
      draftConfig: GraphSharedConfigV2,
      localPrefs: LocalPrefsInput,
    ): Effect.Effect<InitializeAndEnableResult> =>
      runInSession(
        Effect.gen(function* () {
          const snap = store.getSnapshot();
          if (snap.lifecycle.status !== 'disabled' || snap.graphKey === null) {
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              error: store.makeError(
                'INVALID_LIFECYCLE_STATE',
                {
                  kind: 'invalid_lifecycle_state',
                  operation: 'initialize',
                  status: snap.lifecycle.status,
                },
                true,
                nowMs,
              ),
            };
          }

          const graphKey = snap.graphKey;
          const previousReason = snap.lifecycle.reason;
          const baseLocal = snap.localState ?? createDefaultGraphLocalState('fresh_init');
          const nextLocalState: PerGraphLocalState = {
            readwiseAccessToken: localPrefs.readwiseAccessToken.trim(),
            enabled: true,
            autoSyncEnabled: localPrefs.autoSyncEnabled ?? false,
            pollIntervalMinutes: clampPollIntervalMinutes(localPrefs.pollIntervalMinutes),
            startupDelaySeconds: clampStartupDelaySeconds(
              localPrefs.startupDelaySeconds ?? baseLocal.startupDelaySeconds,
            ),
            readwiseCursor: baseLocal.readwiseCursor,
          };

          store.dispatch({ type: 'INIT_START', graphKey });

          const pipelineResult = yield* provideSdk(
            executeConfigSavePipeline({
              mode: 'initialize',
              sourceAdapter: deps.sourceAdapter,
              draftConfig,
              verifyToken: true,
              nextToken: localPrefs.readwiseAccessToken,
              existingConfigPageUuid: snap.configPageUuid,
              locale: snap.locale,
              nextLocalState,
              persistLocalState: persistGraphLocalState,
              onSchemaCatalogLoaded: (catalog) => {
                store.patch({ schemaCatalog: catalog });
              },
              makeError: store.makeError,
            }),
          );

          if (!pipelineResult.ok) {
            const failReason =
              pipelineResult.stage === 'auth' && pipelineResult.isAuthFailure
                ? localPrefs.readwiseAccessToken.trim().length === 0
                  ? 'token_missing'
                  : 'token_invalidated'
                : previousReason;
            store.dispatch({
              type: 'INIT_FAILED',
              graphKey,
              reason: failReason,
              error: pipelineResult.error,
            });
            return {
              ok: false as const,
              error: pipelineResult.error,
              ...(pipelineResult.issues !== undefined ? { issues: pipelineResult.issues } : {}),
            };
          }

          store.patch({
            graphConfig: pipelineResult.config,
            configPageUuid: pipelineResult.configPageUuid,
            localState: pipelineResult.localState,
            schemaCatalog: pipelineResult.schemaCatalog,
          });

          yield* tryBindCatalog(
            pipelineResult.configPageUuid,
            pipelineResult.localState.readwiseAccessToken,
            pipelineResult.config.sources.readwiseReader.importRules.includePureFeed,
          );

          let nextPollAt: string | null = null;
          if (pipelineResult.localState.autoSyncEnabled) {
            nextPollAt = yield* scheduler.scheduleAfterInit(
              pipelineResult.localState.pollIntervalMinutes,
              (trigger) => handleScheduledTrigger(trigger),
            );
          } else {
            yield* scheduler.clear();
          }

          store.dispatch({
            type: 'INIT_SUCCEEDED',
            graphKey,
            nextPollAt,
          });

          return {
            ok: true as const,
            config: pipelineResult.config,
            configPageUuid: pipelineResult.configPageUuid,
          };
        }),
      );

    const saveConfig = (
      nextConfig: GraphSharedConfigV2,
      localPrefs?: Partial<LocalPrefsInput>,
    ): Effect.Effect<SaveConfigResult> =>
      runInSession(
        Effect.gen(function* () {
          const snap = store.getSnapshot();
          if (
            snap.lifecycle.status !== 'enabled' ||
            snap.graphKey === null ||
            snap.localState === null
          ) {
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              ok: false as const,
              error: store.makeError(
                'INVALID_LIFECYCLE_STATE',
                {
                  kind: 'invalid_lifecycle_state',
                  operation: 'save_config',
                  status: snap.lifecycle.status,
                },
                true,
                nowMs,
              ),
            };
          }

          const prevToken = snap.localState.readwiseAccessToken;
          const prevIncludePureFeed =
            snap.graphConfig?.sources.readwiseReader.importRules.includePureFeed ?? false;
          const nextToken =
            localPrefs?.readwiseAccessToken !== undefined
              ? localPrefs.readwiseAccessToken.trim()
              : snap.localState.readwiseAccessToken;
          const verifyToken =
            localPrefs?.readwiseAccessToken !== undefined && nextToken !== prevToken;

          const nextLocalState: PerGraphLocalState = {
            ...snap.localState,
            readwiseAccessToken: nextToken,
            autoSyncEnabled: localPrefs?.autoSyncEnabled ?? snap.localState.autoSyncEnabled,
            pollIntervalMinutes:
              localPrefs?.pollIntervalMinutes !== undefined
                ? clampPollIntervalMinutes(localPrefs.pollIntervalMinutes)
                : snap.localState.pollIntervalMinutes,
            startupDelaySeconds:
              localPrefs?.startupDelaySeconds !== undefined
                ? clampStartupDelaySeconds(localPrefs.startupDelaySeconds)
                : snap.localState.startupDelaySeconds,
          };

          const pipelineResult = yield* provideSdk(
            executeConfigSavePipeline({
              mode: 'save_config',
              sourceAdapter: deps.sourceAdapter,
              draftConfig: nextConfig,
              verifyToken,
              nextToken,
              existingConfigPageUuid: snap.configPageUuid,
              locale: snap.locale,
              nextLocalState,
              persistLocalState: persistGraphLocalState,
              onSchemaCatalogLoaded: (catalog) => {
                store.patch({ schemaCatalog: catalog });
              },
              makeError: store.makeError,
            }),
          );

          if (!pipelineResult.ok) {
            return {
              ok: false as const,
              error: pipelineResult.error,
              ...(pipelineResult.issues !== undefined ? { issues: pipelineResult.issues } : {}),
            };
          }

          store.patch({
            graphConfig: pipelineResult.config,
            configPageUuid: pipelineResult.configPageUuid,
            localState: pipelineResult.localState,
            schemaCatalog: pipelineResult.schemaCatalog,
          });

          const nextIncludePureFeed =
            pipelineResult.config.sources.readwiseReader.importRules.includePureFeed;
          if (nextToken !== prevToken) {
            yield* tryBindCatalog(
              pipelineResult.configPageUuid,
              nextToken,
              nextIncludePureFeed,
            );
          } else if (nextIncludePureFeed !== prevIncludePureFeed) {
            yield* forkBg(
              catalogCoordinator.alignIncludePureFeed({
                token: nextToken,
                nextIncludePureFeed,
                onAuthError: createCatalogAuthErrorHandler(),
              }),
            );
          }

          if (store.getSnapshot().lifecycle.status === 'enabled') {
            let nextPollAt: string | null = null;
            if (pipelineResult.localState.autoSyncEnabled) {
              nextPollAt = yield* scheduler.scheduleNextPoll(
                pipelineResult.localState.pollIntervalMinutes,
                (trigger) => handleScheduledTrigger(trigger),
              );
            } else {
              yield* scheduler.clear();
            }
            store.dispatch({
              type: 'SCHEDULE_UPDATED',
              nextPollAt,
            });
          }

          return {
            ok: true as const,
            config: pipelineResult.config,
            configPageUuid: pipelineResult.configPageUuid,
          };
        }),
      );

    const enableAutoSync = (): Effect.Effect<SyncExecutionOutcome | null> =>
      runInSession(
        Effect.gen(function* () {
          const snap = store.getSnapshot();
          if (snap.lifecycle.status === 'syncing') {
            return activeSyncDeferred !== null ? yield* Deferred.await(activeSyncDeferred) : null;
          }
          if (
            snap.lifecycle.status !== 'enabled' ||
            snap.graphKey === null ||
            snap.configPageUuid === null ||
            snap.localState === null
          ) {
            return null;
          }

          const nextLocalState: PerGraphLocalState = {
            ...snap.localState,
            autoSyncEnabled: true,
          };

          yield* persistGraphLocalState(snap.configPageUuid, nextLocalState).pipe(Effect.orDie);
          if (store.getSnapshot().lifecycle.status !== 'enabled') {
            return null;
          }

          store.patch({ localState: nextLocalState });
          return yield* triggerSync('manual');
        }),
      );

    const disableAutoSync = (): Effect.Effect<void> =>
      runInSession(
        Effect.gen(function* () {
          const snap = store.getSnapshot();
          if (
            snap.graphKey === null ||
            snap.configPageUuid === null ||
            snap.localState === null ||
            (snap.lifecycle.status !== 'enabled' &&
              snap.lifecycle.status !== 'syncing' &&
              snap.lifecycle.status !== 'importing')
          ) {
            return;
          }

          yield* scheduler.clear();

          const nextLocalState: PerGraphLocalState = {
            ...snap.localState,
            autoSyncEnabled: false,
          };
          store.patch({ localState: nextLocalState });
          yield* persistGraphLocalState(snap.configPageUuid, nextLocalState).pipe(Effect.orDie);

          if (store.getSnapshot().lifecycle.status === 'enabled') {
            store.dispatch({ type: 'SCHEDULE_UPDATED', nextPollAt: null });
          }
        }),
      );

    const disableForCurrentGraph = (): Effect.Effect<void> =>
      runInSession(
        Effect.gen(function* () {
          yield* writeLane.cancelActiveSync('user');
          yield* forkBg(catalogCoordinator.cancelActiveScan());
          yield* scheduler.clear();
          store.setUiSurface({ kind: 'closed' });

          const snap = store.getSnapshot();
          if (snap.graphKey !== null) {
            const nextLocalState: PerGraphLocalState = {
              ...(snap.localState ?? createDefaultGraphLocalState('fresh_init')),
              enabled: false,
            };
            store.patch({ localState: nextLocalState });
            if (snap.configPageUuid !== null) {
              yield* persistGraphLocalState(snap.configPageUuid, nextLocalState).pipe(
                Effect.orDie,
              );
            }
            store.dispatch({ type: 'USER_DISABLED' });
          }
        }),
      );

    const triggerSync = (
      trigger: SyncTrigger = 'manual',
    ): Effect.Effect<SyncExecutionOutcome | null> =>
      runInSession(
        Effect.gen(function* () {
          const laneState = writeLane.getState();
          if (laneState.kind === 'running_sync' && activeSyncDeferred !== null) {
            return yield* Deferred.await(activeSyncDeferred);
          }

          const snap = store.getSnapshot();
          if (laneState.kind === 'preempting_sync' || laneState.kind === 'running_import') {
            if (snap.graphKey === null || snap.localState === null) {
              return null;
            }
            yield* writeLane.runSync('deferred', trigger, () =>
              Effect.succeed('completed' as const),
            );
            return null;
          }

          if (
            snap.lifecycle.status !== 'enabled' ||
            snap.graphKey === null ||
            snap.localState === null
          ) {
            yield* scheduler.clear();
            return null;
          }

          const configPageUuid = snap.configPageUuid;
          const localStateAtStart = snap.localState;

          yield* scheduler.clear();

          runSequence += 1;
          const startedAtMs = yield* Clock.currentTimeMillis;
          const runId = `sync-${startedAtMs.toString(36)}-${runSequence.toString(36)}`;
          const outcomeDeferred = yield* Deferred.make<SyncExecutionOutcome | null>();
          activeSyncDeferred = outcomeDeferred;

          let capturedOutcome: SyncExecutionOutcome | null = null;

          const buildCancelledFallback = (finishedAtMs: number): SyncExecutionOutcome =>
            buildCancelledSyncOutcome(
              runId,
              trigger,
              startedAtMs,
              finishedAtMs,
              localStateAtStart.readwiseCursor,
            );

          let outcomeResolved = false;

          const laneExit = yield* Effect.exit(
            provideSdk(
              writeLane.runSync(runId, trigger, (control) =>
                Effect.gen(function* (): Generator<
                  Effect.Effect<unknown, never, LogseqSdk>,
                  SyncSettlement,
                  unknown
                > {
                  store.dispatch({
                    type: 'SYNC_STARTED',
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

                  const outcome = (yield* executeSyncRun({
                    sourceAdapter: deps.sourceAdapter,
                    localState: localStateAtStart,
                    trigger,
                    runId,
                    control,
                    onProgress: (progress) => {
                      if (!active) {
                        return;
                      }
                      store.dispatch({
                        type: 'SYNC_PROGRESS',
                        ...progress,
                      });
                    },
                  })) as SyncExecutionOutcome;
                  capturedOutcome = outcome;

                  if (outcome.kind === 'completed' && outcome.catalogIngest && active) {
                    yield* tryIngestCatalogFromSync(
                      outcome.catalogIngest,
                      localStateAtStart.readwiseAccessToken,
                    );
                  }

                  if (!active || store.getSnapshot().lifecycle.status !== 'syncing') {
                    return outcome.kind === 'completed' && outcome.preempted
                      ? 'preempted'
                      : 'cancelled';
                  }
                  if (outcome.kind === 'completed' && outcome.report.runId !== runId) {
                    return 'cancelled';
                  }

                  switch (outcome.kind) {
                    case 'token_invalidated':
                    case 'config_missing':
                    case 'invalid_config':
                    case 'unsupported_graph': {
                      yield* applyJobTerminalFailure(outcome, configPageUuid, localStateAtStart);
                      return 'failed';
                    }

                    case 'completed': {
                      const currentLocal =
                        store.getSnapshot().localState ?? localStateAtStart;
                      const nextLocalState: PerGraphLocalState = {
                        ...currentLocal,
                        readwiseCursor: outcome.nextCursor,
                      };
                      store.patch({ localState: nextLocalState });
                      if (configPageUuid !== null) {
                        yield* tryPersistGraphLocalState(configPageUuid, nextLocalState);
                        if (!active) {
                          return outcome.preempted ? 'preempted' : 'cancelled';
                        }
                      }

                      if (outcome.preempted) {
                        store.dispatch({ type: 'SYNC_PREEMPTED' });
                        return 'preempted';
                      }

                      let nextPollAt: string | null = null;
                      if (nextLocalState.autoSyncEnabled) {
                        nextPollAt = (yield* scheduler.scheduleNextPoll(
                          nextLocalState.pollIntervalMinutes,
                          (nextTrigger) => handleScheduledTrigger(nextTrigger),
                        )) as string;
                      } else {
                        yield* scheduler.clear();
                      }

                      store.dispatch({
                        type: 'SYNC_COMPLETED',
                        report: outcome.report,
                        nextPollAt,
                      });
                      return outcome.report.status === 'cancelled' ? 'cancelled' : 'completed';
                    }
                  }
                }),
              ),
            ),
          ).pipe(
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                if (activeSyncDeferred === outcomeDeferred) {
                  activeSyncDeferred = null;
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

          if (activeSyncDeferred === outcomeDeferred) {
            activeSyncDeferred = null;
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

    const cancelSync = (): boolean => {
      const state = writeLane.getState();
      if (state.kind !== 'running_sync' && state.kind !== 'preempting_sync') {
        return false;
      }
      Effect.runFork(
        Effect.provideService(
          forkBg(Effect.asVoid(writeLane.cancelActiveSync('user'))),
          Clock.Clock,
          clock,
        ),
      );
      return true;
    };

    const cancelPickerScanIfNeeded = (): Effect.Effect<void> =>
      catalogCoordinator.getView().freshness.kind !== 'rebuilding'
        ? forkBg(catalogCoordinator.cancelActiveScan())
        : Effect.void;

    const openImportPicker = (slashEventUuid?: string): Effect.Effect<OpenImportPickerResult> =>
      runInSession(
        Effect.gen(function* () {
          yield* store.refreshLocale();
          const snap = store.getSnapshot();

          switch (snap.lifecycle.status) {
            case 'unsupported_graph':
              return pickerError('unsupported_graph', { kind: 'picker_unsupported_graph' });
            case 'booting':
            case 'initializing':
              return pickerError('booting', { kind: 'picker_booting' });
            case 'importing':
              return pickerError('busy_importing', { kind: 'picker_busy_importing' });
            case 'disabled': {
              if (snap.lifecycle.reason === 'token_invalidated') {
                return pickerError('token_invalidated', { kind: 'picker_token_invalidated' });
              }
              if (snap.lifecycle.reason === 'invalid_config') {
                return pickerError('invalid_config', { kind: 'picker_invalid_config' });
              }
              return pickerError('not_initialized', { kind: 'picker_not_initialized' });
            }
            case 'enabled':
            case 'syncing':
              break;
          }

          if (
            snap.graphConfig === null ||
            snap.localState === null ||
            snap.localState.readwiseAccessToken.trim().length === 0
          ) {
            return pickerError('not_initialized', { kind: 'picker_not_initialized' });
          }

          const editorContext = yield* provideSdk(captureEditorContext(slashEventUuid));
          if (!active) {
            return yield* Effect.interrupt;
          }
          const latest = store.getSnapshot();
          if (
            (latest.lifecycle.status !== 'enabled' && latest.lifecycle.status !== 'syncing') ||
            latest.graphConfig === null ||
            latest.localState === null
          ) {
            return pickerError('booting', { kind: 'picker_graph_state_changed' });
          }

          store.setUiSurface({ kind: 'import_picker', editorContext });

          yield* forkBg(
            catalogCoordinator.ensureFreshForPicker({
              token: latest.localState.readwiseAccessToken,
              includePureFeed:
                latest.graphConfig.sources.readwiseReader.importRules.includePureFeed,
              onAuthError: createCatalogAuthErrorHandler(),
            }),
          );

          return { ok: true as const };
        }),
      );

    const loadLocalAnchoredReferences = (): Effect.Effect<
      ReadonlyMap<string, ReferencePageIdentity>
    > => runInSession(provideSdk(loadAnchoredReferenceIndex()).pipe(Effect.orDie));

    const confirmImport = (
      remoteDocId: string,
      titleHint?: string,
    ): Effect.Effect<ConfirmImportResult> =>
      runInSession(
        Effect.gen(function* () {
          const snap = store.getSnapshot();
          if (snap.lifecycle.status === 'importing') {
            return confirmImportError('unavailable', { kind: 'import_unavailable_busy' });
          }
          if (
            (snap.lifecycle.status !== 'enabled' && snap.lifecycle.status !== 'syncing') ||
            snap.graphKey === null ||
            snap.graphConfig === null ||
            snap.localState === null ||
            snap.localState.readwiseAccessToken.trim().length === 0
          ) {
            return confirmImportError('unavailable', { kind: 'import_unavailable_not_ready' });
          }

          const configPageUuid = snap.configPageUuid;
          const localStateAtStart = snap.localState;
          const token = localStateAtStart.readwiseAccessToken;
          const editorContext =
            snap.uiSurface.kind === 'import_picker' ? snap.uiSurface.editorContext : null;
          const catalogTitle = catalogCoordinator
            .getView()
            .entries.find((entry) => entry.remoteDocId === remoteDocId)?.title;
          const resolvedTitleHint =
            titleHint !== undefined && titleHint.trim().length > 0
              ? titleHint.trim()
              : (catalogTitle ?? remoteDocId);

          runSequence += 1;
          const nowMs = yield* Clock.currentTimeMillis;
          const importId = `import-${nowMs.toString(36)}-${runSequence.toString(36)}`;

          yield* forkBg(catalogCoordinator.cancelActiveScan());

          const importExit = yield* Effect.exit(
            provideSdk(
              writeLane.runImport<ConfirmImportResult, never, LogseqSdk>({
                importId,
                remoteDocId,
                task: Effect.gen(function* () {
                  const currentSnap = store.getSnapshot();
                  if (currentSnap.lifecycle.status !== 'enabled') {
                    if (
                      currentSnap.lifecycle.status === 'disabled' &&
                      currentSnap.lifecycle.reason === 'token_invalidated'
                    ) {
                      const descriptor: ErrorDescriptor =
                        currentSnap.lifecycle.lastError?.descriptor ?? { kind: 'token_invalid' };
                      return confirmImportError('token_invalidated', descriptor, {
                        ...(currentSnap.lifecycle.lastError
                          ? { error: currentSnap.lifecycle.lastError }
                          : {}),
                      });
                    }
                    return confirmImportError('unavailable', {
                      kind: 'import_unavailable_state_changed',
                    });
                  }

                  const startedAtMs = yield* Clock.currentTimeMillis;
                  store.dispatch({
                    type: 'IMPORT_STARTED',
                    activeImport: {
                      importId,
                      remoteDocId,
                      title: resolvedTitleHint,
                      phase: 'fetching_doc',
                      startedAt: new Date(startedAtMs).toISOString(),
                    },
                  });

                  const outcome = yield* executeImportRun({
                    sourceAdapter: deps.sourceAdapter,
                    token,
                    remoteDocId,
                    catalogCoordinator,
                    onPhase: (phase, detail) => {
                      if (!active) {
                        return;
                      }
                      store.dispatch({
                        type: 'IMPORT_PROGRESS',
                        phase,
                        ...(detail !== undefined ? { detail } : {}),
                      });
                    },
                  });

                  switch (outcome.kind) {
                    case 'imported': {
                      store.dispatch({
                        type: 'IMPORT_PROGRESS',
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
                        const insertMessage = formatErrorDescriptor(
                          store.getSnapshot().locale,
                          insertOutcome.descriptor,
                        );
                        yield* Effect.promise(() =>
                          Promise.resolve(deps.sdk.UI.showMsg(insertMessage, 'warning')).catch(
                            () => undefined,
                          ),
                        );
                      }

                      store.dispatch({
                        type: 'IMPORT_COMPLETED',
                        nextPollAt: scheduler.getNextPollAt(),
                      });

                      return {
                        ok: true as const,
                        remoteDocId: outcome.remoteDocId,
                        page: outcome.page,
                        action: outcome.action,
                        insertOutcome,
                        warnings: outcome.warnings,
                      };
                    }

                    case 'token_invalidated':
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
                      store.dispatch({
                        type: 'IMPORT_COMPLETED',
                        nextPollAt: scheduler.getNextPollAt(),
                      });
                      if (outcome.kind === 'not_found') {
                        return confirmImportError('not_found', { kind: 'import_not_found' });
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
                onResumeSync: (trigger) =>
                  Effect.gen(function* () {
                    if (active && store.getSnapshot().lifecycle.status === 'enabled') {
                      yield* Effect.asVoid(triggerSync(trigger));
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
          if (error instanceof ImportAlreadyActiveError) {
            return confirmImportError('unavailable', { kind: 'import_unavailable_busy' });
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
          if (active && store.getSnapshot().lifecycle.status === 'importing') {
            store.dispatch({
              type: 'IMPORT_COMPLETED',
              nextPollAt: scheduler.getNextPollAt(),
            });
          }
          return confirmImportError('transient_error', userError.descriptor, {
            error: userError,
          });
        }),
      );

    const rebuildCatalogCache = (): Effect.Effect<void> =>
      runInSession(
        Effect.gen(function* () {
          const snap = store.getSnapshot();
          if (
            (snap.lifecycle.status !== 'enabled' && snap.lifecycle.status !== 'syncing') ||
            snap.graphConfig === null ||
            snap.localState === null ||
            snap.localState.readwiseAccessToken.trim().length === 0
          ) {
            return;
          }
          yield* catalogCoordinator.rebuildFull({
            token: snap.localState.readwiseAccessToken,
            includePureFeed: snap.graphConfig.sources.readwiseReader.importRules.includePureFeed,
            onAuthError: createCatalogAuthErrorHandler(),
          });
        }),
      );

    const close = (reason: 'graph_changed' | 'dispose'): Effect.Effect<void> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (!active) {
            return;
          }
          active = false;
          unsubscribeCatalog();
          yield* FiberSet.clear(opsFibers);
          yield* FiberSet.clear(bgFibers);
          yield* writeLane.abortAll(reason);
          yield* scheduler.clear();
          yield* Scope.close(scope, Exit.void);
        }),
      );

    return {
      scope,
      isActive: () => active,
      close,
      bootSequence,
      refreshSchemaCatalog,
      initializeAndEnable,
      saveConfig,
      enableAutoSync,
      disableAutoSync,
      disableForCurrentGraph,
      triggerSync,
      cancelSync,
      cancelPickerScanIfNeeded,
      openImportPicker,
      loadLocalAnchoredReferences,
      confirmImport,
      rebuildCatalogCache,
    };
  });
}
