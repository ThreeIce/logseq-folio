import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as FiberHandle from 'effect/FiberHandle';
import * as ManagedRuntime from 'effect/ManagedRuntime';
import * as Scope from 'effect/Scope';
import * as Semaphore from 'effect/Semaphore';
import {
  makeCatalogStorageFromPort,
  makeDefaultCatalogStorage,
  type CatalogStorageShape,
} from '../catalog/storage';
import type { CatalogStoragePort } from '../catalog/types';
import type { GraphSharedConfigV3 } from '../config/graph-config';
import { redactError } from '../dev/redact';
import type {
  GraphSchemaCatalog,
  ReferencePageIdentity,
  SourceId,
  SyncTrigger,
} from '../domain/types';
import { SOURCE_ERROR_CODES } from '../i18n/descriptors';
import type { SupportedLocale } from '../i18n/locale';
import { LogseqSdk } from '../logseq/logseq-sdk';
import { loadAnchoredReferenceIndex, loadSchemaCatalog } from '../logseq/snapshot-loader';
import type {
  LegacySchemaAuditResult,
  LegacySchemaCleanupFailure,
  LegacySchemaCleanupMode,
  LegacySchemaCleanupReport,
  LegacySchemaCleanupSessionState,
  LegacySchemaEntityInfo,
  LegacySchemaInUseItem,
  LegacySchemaItemKind,
  LegacySchemaProtectedItem,
} from '../migration/legacy-schema-audit';
import type {
  MigrationPageFailure,
  MigrationPrescanResult,
  MigrationProgress,
  MigrationReport,
  ZoteroMigrationSessionState,
} from '../migration/legacy-zotero-domain';
import { createSourceRegistry, type SourceRegistryShape } from '../sources/registry';
import {
  SourceAuthError,
  type SourceAdapter,
  type SourceCollectionOption,
} from '../sources/types';
import type {
  DisableSourceResult,
  EnableSourceInput,
  EnableSourceResult,
  InitializeSourceSchemaInput,
  InitializeSourceSchemaResult,
  SaveReadwiseSourceSettingsInput,
  SaveSchemaResult,
  SaveSourceSettingsInput,
  SaveSourceSettingsResult,
  SaveZoteroSourceSettingsInput,
  SourceCredentialTestResult,
  SourceSchemaBindingsInput,
} from './config-actions';
import { isSourceImportAvailable } from './import-availability';
import {
  buildCancelledSyncOutcome,
  createDefaultCursorForSource,
  createLogseqSettingsAdapter,
  getSourceLocalCursor,
  getSourceLocalToken,
  makeConfirmImportError,
  makeGraphSession,
  makePickerError,
  type AuditLegacyZoteroSchemaResult,
  type ConfirmImportResult,
  type GraphSessionShape,
  type LocalSettingsAdapter,
  type OpenImportPickerResult,
  type PrescanZoteroLocalMigrationResult,
  type RunLegacyZoteroSchemaCleanupResult,
  type StartZoteroLocalMigrationResult,
} from './graph-session';
import {
  createEmptyCatalogsMap,
  makeSessionStore,
  type ControllerListener,
  type ControllerSnapshot,
  type SessionStoreShape,
  type SettingsTabId,
  type UiSurfaceState,
} from './session-store';
import type { SyncExecutionOutcome } from './sync-runner';
import {
  MainOperationBusyError,
  type ActiveMainOperation,
  type ExclusiveMainOpKind,
} from './write-lane';
import { buildTokenSecrets, mapSourceAuthDescriptor } from './write-session';

export type {
  ActiveMainOperation,
  AuditLegacyZoteroSchemaResult,
  ConfirmImportResult,
  ControllerListener,
  ControllerSnapshot,
  DisableSourceResult,
  EnableSourceInput,
  EnableSourceResult,
  ExclusiveMainOpKind,
  InitializeSourceSchemaInput,
  InitializeSourceSchemaResult,
  LegacySchemaAuditResult,
  LegacySchemaCleanupFailure,
  LegacySchemaCleanupMode,
  LegacySchemaCleanupReport,
  LegacySchemaCleanupSessionState,
  LegacySchemaEntityInfo,
  LegacySchemaInUseItem,
  LegacySchemaItemKind,
  LegacySchemaProtectedItem,
  LocalSettingsAdapter,
  MigrationPageFailure,
  MigrationPrescanResult,
  MigrationProgress,
  MigrationReport,
  OpenImportPickerResult,
  PrescanZoteroLocalMigrationResult,
  RunLegacyZoteroSchemaCleanupResult,
  SaveReadwiseSourceSettingsInput,
  SaveSchemaResult,
  SaveSourceSettingsInput,
  SaveSourceSettingsResult,
  SaveZoteroSourceSettingsInput,
  SettingsTabId,
  SourceCredentialTestResult,
  SourceSchemaBindingsInput,
  StartZoteroLocalMigrationResult,
  UiSurfaceState,
  ZoteroMigrationSessionState,
};
export { createLogseqSettingsAdapter, isSourceImportAvailable, MainOperationBusyError };

export interface FolioController {
  getSnapshot(): ControllerSnapshot;
  subscribe(listener: ControllerListener): () => void;
  boot(): Promise<ControllerSnapshot>;
  handleGraphChanged(): Promise<ControllerSnapshot>;
  refreshLocale(): Promise<SupportedLocale>;
  refreshSchemaCatalog(): Promise<GraphSchemaCatalog>;
  initializeSchema(draftConfig: GraphSharedConfigV3): Promise<SaveSchemaResult>;
  saveSchemaConfig(nextConfig: GraphSharedConfigV3): Promise<SaveSchemaResult>;
  initializeSourceSchema(
    sourceId: SourceId,
    input?: InitializeSourceSchemaInput,
  ): Promise<InitializeSourceSchemaResult>;
  testSourceCredentials(sourceId: SourceId, token: string): Promise<SourceCredentialTestResult>;
  saveSourceSettings(
    sourceId: SourceId,
    input: SaveSourceSettingsInput,
  ): Promise<SaveSourceSettingsResult>;
  enableSource(sourceId: SourceId, input?: EnableSourceInput): Promise<EnableSourceResult>;
  disableSource(sourceId: SourceId): Promise<DisableSourceResult>;
  enableAutoSync(sourceId: SourceId): Promise<SyncExecutionOutcome | null>;
  disableAutoSync(sourceId: SourceId): Promise<void>;
  triggerSync(sourceId: SourceId, trigger?: SyncTrigger): Promise<SyncExecutionOutcome | null>;
  cancelSync(sourceId: SourceId): boolean;
  openSettingsPanel(initialTab?: SettingsTabId): void;
  closeUiSurface(): void;
  openImportPicker(sourceId: SourceId, slashEventUuid?: string): Promise<OpenImportPickerResult>;
  loadLocalAnchoredReferences(
    sourceId: SourceId,
  ): Promise<ReadonlyMap<string, ReferencePageIdentity>>;
  confirmImport(
    sourceId: SourceId,
    remoteDocId: string,
    titleHint?: string,
  ): Promise<ConfirmImportResult>;
  rebuildCatalogCache(sourceId: SourceId): Promise<void>;
  loadSourceCollections(sourceId: SourceId): Promise<readonly SourceCollectionOption[]>;
  prescanZoteroLocalMigration(): Promise<PrescanZoteroLocalMigrationResult>;
  startZoteroLocalMigration(): Promise<StartZoteroLocalMigrationResult>;
  cancelZoteroLocalMigration(): boolean;
  auditLegacyZoteroSchema(): Promise<AuditLegacyZoteroSchemaResult>;
  runLegacyZoteroSchemaCleanup(
    mode: LegacySchemaCleanupMode,
  ): Promise<RunLegacyZoteroSchemaCleanupResult>;
  dispose(): Promise<void>;
}

export interface PluginControllerOptions {
  readonly sdk: ILSPluginUser;
  readonly sourceAdapter?: SourceAdapter;
  readonly sourceRegistry?: SourceRegistryShape;
  readonly settingsAdapter?: LocalSettingsAdapter;
  readonly clock?: Clock.Clock;
  readonly catalogStorage?: CatalogStoragePort;
  readonly catalogStorageShape?: CatalogStorageShape;
  readonly settleInsert?: () => Promise<void>;
  readonly now?: () => number;
}

function resolveCatalogStorage(options: PluginControllerOptions): CatalogStorageShape {
  if (options.catalogStorageShape) {
    return options.catalogStorageShape;
  }
  if (options.catalogStorage) {
    return makeCatalogStorageFromPort(options.catalogStorage);
  }
  return makeDefaultCatalogStorage();
}

function resolveSourceRegistry(options: PluginControllerOptions): SourceRegistryShape {
  if (options.sourceRegistry) {
    return options.sourceRegistry;
  }
  if (options.sourceAdapter) {
    return createSourceRegistry([options.sourceAdapter]);
  }
  throw new Error('Missing SourceRegistry or SourceAdapter');
}

function resolveClock(options: PluginControllerOptions): {
  readonly customClock?: Clock.Clock;
  readonly nowMs: () => number;
} {
  if (options.clock) {
    const clock = options.clock;
    return {
      customClock: clock,
      nowMs: options.now ?? (() => clock.currentTimeMillisUnsafe()),
    };
  }
  if (options.now) {
    const nowFn = options.now;
    const liveClock = Effect.runSync(Clock.clockWith(Effect.succeed));
    const customClock: Clock.Clock = {
      currentTimeMillisUnsafe: () => nowFn(),
      currentTimeMillis: Effect.sync(() => nowFn()),
      monotonicTimeNanosUnsafe: () => BigInt(Math.floor(nowFn())) * 1_000_000n,
      monotonicTimeNanos: Effect.sync(() => BigInt(Math.floor(nowFn())) * 1_000_000n),
      currentTimeNanosUnsafe: () => BigInt(Math.floor(nowFn())) * 1_000_000n,
      currentTimeNanos: Effect.sync(() => BigInt(Math.floor(nowFn())) * 1_000_000n),
      sleep: (duration) => liveClock.sleep(duration),
    };
    return { customClock, nowMs: nowFn };
  }
  return { nowMs: () => Date.now() };
}

interface AppControllerShape {
  readonly store: SessionStoreShape;
  readonly sourceRegistry: SourceRegistryShape;
  readonly nowMs: () => number;
  readonly getSession: () => GraphSessionShape | null;
  readonly switchSession: (
    isGraphChanged: boolean,
  ) => Effect.Effect<ControllerSnapshot, never, LogseqSdk>;
}

function makeAppController(params: {
  readonly sdk: ILSPluginUser;
  readonly sourceRegistry: SourceRegistryShape;
  readonly settingsAdapter: LocalSettingsAdapter;
  readonly catalogStorage: CatalogStorageShape;
  readonly settleInsert?: () => Promise<void>;
  readonly nowMs: () => number;
}): Effect.Effect<AppControllerShape, never, Scope.Scope | LogseqSdk> {
  return Effect.gen(function* () {
    const appScope = yield* Effect.scope;
    const store = yield* makeSessionStore(params.sdk);
    const switchLock = Semaphore.makeUnsafe(1);
    const bootHandle = yield* FiberHandle.make<ControllerSnapshot, never>();
    let currentSession: GraphSessionShape | null = null;
    let shuttingDown = false;

    const closeCurrentSession = (reason: 'graph_changed' | 'dispose'): Effect.Effect<void> =>
      Effect.gen(function* () {
        const prev = currentSession;
        currentSession = null;
        if (prev !== null) {
          yield* prev.close(reason);
        }
      });

    const shutdownSessions = (): Effect.Effect<void> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          shuttingDown = true;
          yield* FiberHandle.clear(bootHandle);
          yield* switchLock.withPermit(closeCurrentSession('dispose'));
          store.dispose();
        }),
      );

    yield* Scope.addFinalizer(appScope, shutdownSessions());

    const switchSession = (
      isGraphChanged: boolean,
    ): Effect.Effect<ControllerSnapshot, never, LogseqSdk> =>
      Effect.gen(function* () {
        if (shuttingDown) {
          return store.getSnapshot();
        }
        const fiber = yield* FiberHandle.run(
          bootHandle,
          Effect.gen(function* () {
            const nextSession = yield* switchLock.withPermit(
              Effect.uninterruptible(
                Effect.gen(function* () {
                  if (shuttingDown) {
                    return null;
                  }
                  yield* closeCurrentSession('graph_changed');
                  store.resetForBoot(createEmptyCatalogsMap(), isGraphChanged);
                  const session = yield* makeGraphSession({
                    sdk: params.sdk,
                    store,
                    sourceRegistry: params.sourceRegistry,
                    settingsAdapter: params.settingsAdapter,
                    catalogStorage: params.catalogStorage,
                    ...(params.settleInsert ? { settleInsert: params.settleInsert } : {}),
                    nowMs: params.nowMs,
                  });
                  currentSession = session;
                  return session;
                }),
              ),
            );
            if (nextSession === null || shuttingDown) {
              return store.getSnapshot();
            }
            return yield* nextSession.bootSequence();
          }),
        );
        const exit = yield* Fiber.await(fiber);
        if (Exit.isSuccess(exit)) {
          return exit.value;
        }
        return store.getSnapshot();
      });

    return {
      store,
      sourceRegistry: params.sourceRegistry,
      nowMs: params.nowMs,
      getSession: () => currentSession,
      switchSession,
    };
  });
}

function buildEmptySchemaCatalog(): GraphSchemaCatalog {
  return {
    propertiesByIdent: new Map(),
    tagsByIdent: new Map(),
  };
}

export function createPluginController(options: PluginControllerOptions): FolioController {
  const sourceRegistry = resolveSourceRegistry(options);
  const settingsAdapter = options.settingsAdapter ?? createLogseqSettingsAdapter(options.sdk);
  const catalogStorage = resolveCatalogStorage(options);
  const { customClock, nowMs } = resolveClock(options);

  const withClock = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    customClock ? Effect.provideService(effect, Clock.Clock, customClock) : effect;

  const runtime = ManagedRuntime.make(LogseqSdk.layer(options.sdk));
  const app = runtime.runSync(
    withClock(
      makeAppController({
        sdk: options.sdk,
        sourceRegistry,
        settingsAdapter,
        catalogStorage,
        ...(options.settleInsert ? { settleInsert: options.settleInsert } : {}),
        nowMs,
      }).pipe(Scope.provide(runtime.scope)),
    ),
  );
  let disposed = false;
  let disposePromise: Promise<void> | null = null;

  const runExit = <A, E>(effect: Effect.Effect<A, E, LogseqSdk>) =>
    runtime.runPromiseExit(withClock(effect));

  const makeGraphChangedError = (operation: 'initialize' | 'save_config') =>
    app.store.makeError(
      'GRAPH_CHANGED',
      { kind: 'graph_changed_during_operation', operation },
      true,
      nowMs(),
    );

  const makePickerInterruptedError = () =>
    makePickerError(app.store.getSnapshot().locale, 'booting', {
      kind: 'picker_graph_state_changed',
    });

  const makeConfirmInterruptedError = () =>
    makeConfirmImportError(app.store.getSnapshot().locale, 'cancelled', {
      kind: 'import_cancelled_graph_changed',
    });

  const runOrThrow = async <A>(
    effect: Effect.Effect<A, unknown, LogseqSdk>,
    onInterrupt: () => A,
  ): Promise<A> => {
    const exit = await runExit(effect);
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    if (Exit.hasInterrupts(exit)) {
      return onInterrupt();
    }
    throw Cause.squash(exit.cause);
  };

  const runSessionVoid = (
    fn: (session: GraphSessionShape) => Effect.Effect<void>,
  ): Promise<void> => {
    const session = disposed ? null : app.getSession();
    return session ? runOrThrow(fn(session), () => undefined) : Promise.resolve();
  };

  const runSwitch = async (isGraphChanged: boolean): Promise<ControllerSnapshot> => {
    if (disposed) {
      return app.store.getSnapshot();
    }
    const exit = await runExit(app.switchSession(isGraphChanged));
    return Exit.isSuccess(exit) ? exit.value : app.store.getSnapshot();
  };

  const runSchemaMutation = async (
    operation: 'initialize' | 'save_config',
    errorCode: 'INIT_PROVISION_FAILED' | 'SAVE_CONFIG_FAILED',
    run: (session: GraphSessionShape) => Effect.Effect<SaveSchemaResult>,
  ): Promise<SaveSchemaResult> => {
    if (disposed) {
      return { ok: false, error: makeGraphChangedError(operation) };
    }
    const session = app.getSession();
    if (!session) {
      return {
        ok: false,
        error: app.store.makeError(
          'INVALID_LIFECYCLE_STATE',
          {
            kind: 'invalid_lifecycle_state',
            operation,
            status: app.store.getSnapshot().graph.status,
          },
          true,
          nowMs(),
        ),
      };
    }
    const exit = await runExit(run(session));
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    if (Exit.hasInterrupts(exit)) {
      return { ok: false, error: makeGraphChangedError(operation) };
    }
    const detail = redactError(Cause.squash(exit.cause));
    return {
      ok: false,
      error: app.store.makeError(errorCode, { kind: 'raw', detail }, true, nowMs(), [], detail),
    };
  };

  const controller: FolioController = {
    getSnapshot: () => app.store.getSnapshot(),

    subscribe: (listener) => (disposed ? () => undefined : app.store.subscribe(listener)),

    boot: () => runSwitch(false),

    handleGraphChanged: () => runSwitch(true),

    async refreshLocale() {
      if (disposed) {
        return app.store.getSnapshot().locale;
      }
      const exit = await runExit(app.store.refreshLocale());
      return Exit.isSuccess(exit) ? exit.value : app.store.getSnapshot().locale;
    },

    refreshSchemaCatalog() {
      const fallback = () => app.store.getSnapshot().schemaCatalog ?? buildEmptySchemaCatalog();
      if (disposed) {
        return Promise.resolve(fallback());
      }
      const session = app.getSession();
      const effect = session
        ? session.refreshSchemaCatalog()
        : Effect.tap(loadSchemaCatalog().pipe(Effect.orDie), (catalog) =>
            Effect.sync(() => {
              if (!disposed && app.getSession() === null) {
                app.store.patch({ schemaCatalog: catalog });
              }
            }),
          );
      return runOrThrow(effect, fallback);
    },

    initializeSchema: (draftConfig) =>
      runSchemaMutation('initialize', 'INIT_PROVISION_FAILED', (session) =>
        session.initializeSchema(draftConfig),
      ),

    saveSchemaConfig: (nextConfig) =>
      runSchemaMutation('save_config', 'SAVE_CONFIG_FAILED', (session) =>
        session.saveSchemaConfig(nextConfig),
      ),

    async initializeSourceSchema(sourceId, input = {}) {
      if (disposed) {
        return { ok: false, sourceId, error: makeGraphChangedError('initialize') };
      }
      const session = app.getSession();
      if (!session) {
        return {
          ok: false,
          sourceId,
          error: app.store.makeError(
            'INVALID_LIFECYCLE_STATE',
            {
              kind: 'invalid_lifecycle_state',
              operation: 'initialize',
              status: app.store.getSnapshot().graph.status,
            },
            true,
            nowMs(),
          ),
        };
      }
      const exit = await runExit(session.initializeSourceSchema(sourceId, input));
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      if (Exit.hasInterrupts(exit)) {
        return { ok: false, sourceId, error: makeGraphChangedError('initialize') };
      }
      const fallbackToken =
        input.token ??
        (app.store.getSnapshot().localState
          ? getSourceLocalToken(app.store.getSnapshot().localState!, sourceId)
          : '');
      const secrets = buildTokenSecrets(fallbackToken);
      const detail = redactError(Cause.squash(exit.cause), secrets);
      return {
        ok: false,
        sourceId,
        error: app.store.makeError(
          'INIT_PROVISION_FAILED',
          { kind: 'raw', detail },
          true,
          nowMs(),
          secrets,
          detail,
        ),
      };
    },

    async testSourceCredentials(sourceId, token) {
      if (disposed) {
        return { ok: false, message: 'Disposed' };
      }
      const adapter = app.sourceRegistry.get(sourceId);
      if (!adapter) {
        return {
          ok: false,
          code: SOURCE_ERROR_CODES.sourceNotConfigured,
          message: `Source adapter not registered: ${sourceId}`,
        };
      }
      const trimmed = token.trim();
      const secrets = buildTokenSecrets(token);
      if (trimmed.length === 0) {
        return {
          ok: false,
          code:
            sourceId === 'zotero' ? SOURCE_ERROR_CODES.zoteroKeyInvalid : 'READER_AUTH_INVALID',
          message: 'Missing credentials',
        };
      }
      const exit = await runExit(adapter.verifyCredentials({ token: trimmed }));
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      const error = Cause.squash(exit.cause);
      const message = redactError(error, secrets);
      if (error instanceof SourceAuthError) {
        const userError = app.store.makeError(
          error.code,
          mapSourceAuthDescriptor(sourceId, error),
          true,
          nowMs(),
          secrets,
          error.message,
        );
        return { ok: false, code: error.code, message, error: userError };
      }
      return { ok: false, message };
    },

    async saveSourceSettings(sourceId, input) {
      if (disposed) {
        return { ok: false, sourceId, error: makeGraphChangedError('save_config') };
      }
      const session = app.getSession();
      if (!session) {
        return {
          ok: false,
          sourceId,
          error: app.store.makeError(
            'INVALID_LIFECYCLE_STATE',
            {
              kind: 'invalid_lifecycle_state',
              operation: 'save_config',
              status: app.store.getSnapshot().graph.status,
            },
            true,
            nowMs(),
          ),
        };
      }
      const exit = await runExit(session.saveSourceSettings(sourceId, input));
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      if (Exit.hasInterrupts(exit)) {
        return { ok: false, sourceId, error: makeGraphChangedError('save_config') };
      }
      const fallbackToken =
        input.token ??
        (app.store.getSnapshot().localState
          ? getSourceLocalToken(app.store.getSnapshot().localState!, sourceId)
          : '');
      const secrets = buildTokenSecrets(fallbackToken);
      const detail = redactError(Cause.squash(exit.cause), secrets);
      return {
        ok: false,
        sourceId,
        error: app.store.makeError(
          'SAVE_SOURCE_SETTINGS_FAILED',
          { kind: 'raw', detail },
          true,
          nowMs(),
          secrets,
          detail,
        ),
      };
    },

    async enableSource(sourceId, input = {}) {
      if (disposed) {
        return { ok: false, sourceId, error: makeGraphChangedError('save_config') };
      }
      const session = app.getSession();
      if (!session) {
        return {
          ok: false,
          sourceId,
          error: app.store.makeError(
            'INVALID_LIFECYCLE_STATE',
            {
              kind: 'invalid_lifecycle_state',
              operation: 'save_config',
              status: app.store.getSnapshot().graph.status,
            },
            true,
            nowMs(),
          ),
        };
      }
      const exit = await runExit(session.enableSource(sourceId, input));
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      if (Exit.hasInterrupts(exit)) {
        return { ok: false, sourceId, error: makeGraphChangedError('save_config') };
      }
      const fallbackToken =
        input.token ??
        (app.store.getSnapshot().localState
          ? getSourceLocalToken(app.store.getSnapshot().localState!, sourceId)
          : '');
      const secrets = buildTokenSecrets(fallbackToken);
      const detail = redactError(Cause.squash(exit.cause), secrets);
      return {
        ok: false,
        sourceId,
        error: app.store.makeError(
          'ENABLE_SOURCE_FAILED',
          { kind: 'raw', detail },
          true,
          nowMs(),
          secrets,
          detail,
        ),
      };
    },

    async disableSource(sourceId) {
      if (disposed) {
        return { ok: false, sourceId, error: makeGraphChangedError('save_config') };
      }
      const session = app.getSession();
      if (!session) {
        return {
          ok: false,
          sourceId,
          error: app.store.makeError(
            'INVALID_LIFECYCLE_STATE',
            {
              kind: 'invalid_lifecycle_state',
              operation: 'save_config',
              status: app.store.getSnapshot().graph.status,
            },
            true,
            nowMs(),
          ),
        };
      }
      const exit = await runExit(session.disableSource(sourceId));
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      if (Exit.hasInterrupts(exit)) {
        return { ok: false, sourceId, error: makeGraphChangedError('save_config') };
      }
      const fallbackToken = app.store.getSnapshot().localState
        ? getSourceLocalToken(app.store.getSnapshot().localState!, sourceId)
        : '';
      const secrets = buildTokenSecrets(fallbackToken);
      const detail = redactError(Cause.squash(exit.cause), secrets);
      return {
        ok: false,
        sourceId,
        error: app.store.makeError(
          'DISABLE_SOURCE_FAILED',
          { kind: 'raw', detail },
          true,
          nowMs(),
          secrets,
          detail,
        ),
      };
    },

    enableAutoSync(sourceId) {
      const session = disposed ? null : app.getSession();
      return session
        ? runOrThrow(session.enableAutoSync(sourceId), () => null)
        : Promise.resolve(null);
    },

    disableAutoSync: (sourceId) => runSessionVoid((s) => s.disableAutoSync(sourceId)),

    async triggerSync(sourceId, trigger = 'manual') {
      const session = disposed ? null : app.getSession();
      if (!session) {
        return null;
      }
      const exit = await runExit(session.triggerSync(sourceId, trigger));
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      if (Exit.hasInterrupts(exit)) {
        const now = nowMs();
        const local = app.store.getSnapshot().localState;
        const cursor = local
          ? getSourceLocalCursor(local, sourceId)
          : createDefaultCursorForSource(sourceId);
        return buildCancelledSyncOutcome(
          `sync-cancelled-${now.toString(36)}`,
          trigger,
          now,
          now,
          cursor,
        );
      }
      return null;
    },

    cancelSync: (sourceId) => {
      const session = disposed ? null : app.getSession();
      return session ? session.cancelSync(sourceId) : false;
    },

    openSettingsPanel(initialTab = 'sync') {
      if (disposed) {
        return;
      }
      app.store.setUiSurface({ kind: 'panel', initialTab });
      void controller.refreshLocale();
    },

    closeUiSurface() {
      if (disposed) {
        return;
      }
      const currentSurface = app.store.getSnapshot().uiSurface;
      if (currentSurface.kind === 'closed') {
        return;
      }
      const session = app.getSession();
      if (currentSurface.kind === 'import_picker' && session) {
        runtime.runFork(withClock(session.cancelPickerScanIfNeeded(currentSurface.sourceId)));
      }
      app.store.setUiSurface({ kind: 'closed' });
    },

    async openImportPicker(sourceId, slashEventUuid) {
      if (disposed) {
        return makePickerInterruptedError();
      }
      const session = app.getSession();
      if (!session) {
        const snap = app.store.getSnapshot();
        const isUnsupported = snap.graph.status === 'unsupported_graph';
        return makePickerError(
          snap.locale,
          isUnsupported ? 'unsupported_graph' : 'booting',
          isUnsupported ? { kind: 'picker_unsupported_graph' } : { kind: 'picker_booting' },
        );
      }
      const exit = await runExit(session.openImportPicker(sourceId, slashEventUuid));
      return Exit.isSuccess(exit) ? exit.value : makePickerInterruptedError();
    },

    loadLocalAnchoredReferences(sourceId) {
      if (disposed) {
        return Promise.resolve(new Map());
      }
      const session = app.getSession();
      return runOrThrow(
        session
          ? session.loadLocalAnchoredReferences(sourceId)
          : loadAnchoredReferenceIndex(sourceId).pipe(Effect.orDie),
        () => new Map(),
      );
    },

    async confirmImport(sourceId, remoteDocId, titleHint) {
      if (disposed) {
        return makeConfirmInterruptedError();
      }
      const session = app.getSession();
      if (!session) {
        return makeConfirmImportError(app.store.getSnapshot().locale, 'unavailable', {
          kind: 'import_unavailable_not_ready',
        });
      }
      const exit = await runExit(session.confirmImport(sourceId, remoteDocId, titleHint));
      return Exit.isSuccess(exit) ? exit.value : makeConfirmInterruptedError();
    },

    rebuildCatalogCache: (sourceId) => runSessionVoid((s) => s.rebuildCatalogCache(sourceId)),

    loadSourceCollections(sourceId) {
      const session = disposed ? null : app.getSession();
      return session
        ? runOrThrow(session.loadSourceCollections(sourceId), () => [])
        : Promise.resolve([]);
    },

    async prescanZoteroLocalMigration() {
      if (disposed) {
        return {
          ok: false as const,
          error: app.store.makeError(
            SOURCE_ERROR_CODES.migrationFailed,
            { kind: 'raw', detail: 'Controller disposed' },
            true,
            nowMs(),
          ),
        };
      }
      const session = app.getSession();
      if (!session) {
        return {
          ok: false as const,
          error: app.store.makeError(
            SOURCE_ERROR_CODES.schemaNotInitialized,
            { kind: 'schema_not_initialized' },
            true,
            nowMs(),
          ),
        };
      }
      const exit = await runExit(session.prescanZoteroLocalMigration());
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      if (Exit.hasInterrupts(exit)) {
        return {
          ok: false as const,
          error: app.store.makeError(
            SOURCE_ERROR_CODES.migrationFailed,
            { kind: 'raw', detail: 'Migration prescan interrupted' },
            true,
            nowMs(),
          ),
        };
      }
      const detail = redactError(Cause.squash(exit.cause));
      return {
        ok: false as const,
        error: app.store.makeError(
          SOURCE_ERROR_CODES.migrationFailed,
          { kind: 'raw', detail },
          true,
          nowMs(),
          [],
          detail,
        ),
      };
    },

    async startZoteroLocalMigration() {
      if (disposed) {
        return {
          ok: false as const,
          error: app.store.makeError(
            SOURCE_ERROR_CODES.migrationFailed,
            { kind: 'raw', detail: 'Controller disposed' },
            true,
            nowMs(),
          ),
        };
      }
      const session = app.getSession();
      if (!session) {
        return {
          ok: false as const,
          error: app.store.makeError(
            SOURCE_ERROR_CODES.schemaNotInitialized,
            { kind: 'schema_not_initialized' },
            true,
            nowMs(),
          ),
        };
      }
      const exit = await runExit(session.startZoteroLocalMigration());
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      if (Exit.hasInterrupts(exit)) {
        return {
          ok: false as const,
          error: app.store.makeError(
            SOURCE_ERROR_CODES.migrationFailed,
            { kind: 'raw', detail: 'Migration interrupted' },
            true,
            nowMs(),
          ),
        };
      }
      const detail = redactError(Cause.squash(exit.cause));
      return {
        ok: false as const,
        error: app.store.makeError(
          SOURCE_ERROR_CODES.migrationFailed,
          { kind: 'raw', detail },
          true,
          nowMs(),
          [],
          detail,
        ),
      };
    },

    cancelZoteroLocalMigration: () => {
      const session = disposed ? null : app.getSession();
      return session ? session.cancelZoteroLocalMigration() : false;
    },

    async auditLegacyZoteroSchema() {
      if (disposed) {
        return {
          ok: false as const,
          error: app.store.makeError(
            SOURCE_ERROR_CODES.legacySchemaAuditFailed,
            { kind: 'raw', detail: 'Controller disposed' },
            true,
            nowMs(),
          ),
        };
      }
      const session = app.getSession();
      if (!session) {
        return {
          ok: false as const,
          error: app.store.makeError(
            SOURCE_ERROR_CODES.schemaNotInitialized,
            { kind: 'schema_not_initialized' },
            true,
            nowMs(),
          ),
        };
      }
      const exit = await runExit(session.auditLegacyZoteroSchema());
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      if (Exit.hasInterrupts(exit)) {
        return {
          ok: false as const,
          error: app.store.makeError(
            SOURCE_ERROR_CODES.legacySchemaAuditFailed,
            { kind: 'raw', detail: 'Legacy schema audit interrupted' },
            true,
            nowMs(),
          ),
        };
      }
      const detail = redactError(Cause.squash(exit.cause));
      return {
        ok: false as const,
        error: app.store.makeError(
          SOURCE_ERROR_CODES.legacySchemaAuditFailed,
          { kind: 'raw', detail },
          true,
          nowMs(),
          [],
          detail,
        ),
      };
    },

    async runLegacyZoteroSchemaCleanup(mode) {
      if (disposed) {
        return {
          ok: false as const,
          error: app.store.makeError(
            SOURCE_ERROR_CODES.legacySchemaCleanupFailed,
            { kind: 'raw', detail: 'Controller disposed' },
            true,
            nowMs(),
          ),
        };
      }
      const session = app.getSession();
      if (!session) {
        return {
          ok: false as const,
          error: app.store.makeError(
            SOURCE_ERROR_CODES.schemaNotInitialized,
            { kind: 'schema_not_initialized' },
            true,
            nowMs(),
          ),
        };
      }
      const exit = await runExit(session.runLegacyZoteroSchemaCleanup(mode));
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      if (Exit.hasInterrupts(exit)) {
        return {
          ok: false as const,
          error: app.store.makeError(
            SOURCE_ERROR_CODES.legacySchemaCleanupFailed,
            { kind: 'raw', detail: 'Legacy schema cleanup interrupted' },
            true,
            nowMs(),
          ),
        };
      }
      const detail = redactError(Cause.squash(exit.cause));
      return {
        ok: false as const,
        error: app.store.makeError(
          SOURCE_ERROR_CODES.legacySchemaCleanupFailed,
          { kind: 'raw', detail },
          true,
          nowMs(),
          [],
          detail,
        ),
      };
    },

    dispose() {
      if (disposePromise !== null) {
        return disposePromise;
      }
      disposed = true;
      disposePromise = runtime.dispose().then(() => undefined);
      return disposePromise;
    },
  };

  return controller;
}
