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
  makeCatalogStorageFromLogseqFileStorage,
  makeCatalogStorageFromPort,
  type CatalogStorageShape,
} from '../catalog/storage';
import type { CatalogStoragePort } from '../catalog/types';
import type { GraphSharedConfigV2 } from '../config/graph-config';
import { redactError } from '../dev/redact';
import type {
  GraphSchemaCatalog,
  ReferencePageIdentity,
  SourceId,
  SyncTrigger,
} from '../domain/types';
import type { SupportedLocale } from '../i18n/locale';
import { LogseqSdk } from '../logseq/logseq-sdk';
import { loadAnchoredReferenceIndex, loadSchemaCatalog } from '../logseq/snapshot-loader';
import type { SourceRegistryShape } from '../sources/registry';
import type { SourceAdapter } from '../sources/types';
import type {
  InitializeAndEnableResult,
  LocalPrefsInput,
  SaveConfigResult,
} from './config-actions';
import {
  buildCancelledSyncOutcome,
  createLogseqSettingsAdapter,
  makeConfirmImportError,
  makeGraphSession,
  makePickerError,
  type ConfirmImportResult,
  type GraphSessionShape,
  type LocalSettingsAdapter,
  type OpenImportPickerResult,
  type TokenTestResult,
} from './graph-session';
import {
  createEmptyCatalogView,
  makeSessionStore,
  type ControllerListener,
  type ControllerSnapshot,
  type SessionStoreShape,
  type SettingsTabId,
  type UiSurfaceState,
} from './session-store';
import type { SyncExecutionOutcome } from './sync-runner';
import { buildTokenSecrets } from './write-session';

export type {
  ConfirmImportResult,
  ControllerListener,
  ControllerSnapshot,
  InitializeAndEnableResult,
  LocalPrefsInput,
  LocalSettingsAdapter,
  OpenImportPickerResult,
  SaveConfigResult,
  SettingsTabId,
  TokenTestResult,
  UiSurfaceState,
};
export { createLogseqSettingsAdapter };

export interface FolioController {
  getSnapshot(): ControllerSnapshot;
  subscribe(listener: ControllerListener): () => void;
  boot(): Promise<ControllerSnapshot>;
  handleGraphChanged(): Promise<ControllerSnapshot>;
  refreshLocale(): Promise<SupportedLocale>;
  refreshSchemaCatalog(): Promise<GraphSchemaCatalog>;
  testToken(token: string): Promise<TokenTestResult>;
  initializeAndEnable(
    draftConfig: GraphSharedConfigV2,
    localPrefs: LocalPrefsInput,
  ): Promise<InitializeAndEnableResult>;
  saveConfig(
    nextConfig: GraphSharedConfigV2,
    localPrefs?: Partial<LocalPrefsInput>,
  ): Promise<SaveConfigResult>;
  enableAutoSync(): Promise<SyncExecutionOutcome | null>;
  disableAutoSync(): Promise<void>;
  disableForCurrentGraph(): Promise<void>;
  triggerSync(trigger?: SyncTrigger): Promise<SyncExecutionOutcome | null>;
  cancelSync(): boolean;
  openSettingsPanel(initialTab?: SettingsTabId): void;
  closeUiSurface(): void;
  openImportPicker(slashEventUuid?: string): Promise<OpenImportPickerResult>;
  loadLocalAnchoredReferences(): Promise<ReadonlyMap<string, ReferencePageIdentity>>;
  confirmImport(remoteDocId: string, titleHint?: string): Promise<ConfirmImportResult>;
  rebuildCatalogCache(): Promise<void>;
  dispose(): Promise<void>;
}

export interface PluginControllerOptions {
  readonly sdk: ILSPluginUser;
  readonly sourceAdapter?: SourceAdapter;
  readonly sourceRegistry?: SourceRegistryShape;
  readonly sourceId?: SourceId;
  readonly settingsAdapter?: LocalSettingsAdapter;
  readonly clock?: Clock.Clock;
  readonly catalogStorage?: CatalogStoragePort;
  readonly catalogStorageShape?: CatalogStorageShape;
  readonly settleInsert?: () => Promise<void>;
  readonly now?: () => number;
}

function createInMemoryCatalogStoragePort(): CatalogStoragePort {
  const store = new Map<string, string>();
  return {
    async readText(key: string): Promise<string | null> {
      return store.get(key) ?? null;
    },
    async writeText(key: string, content: string): Promise<void> {
      store.set(key, content);
    },
    async remove(key: string): Promise<void> {
      store.delete(key);
    },
  };
}

export function createCatalogStorageForSdk(sdk: ILSPluginUser): CatalogStorageShape {
  return typeof sdk.FileStorage?.hasItem === 'function'
    ? makeCatalogStorageFromLogseqFileStorage(sdk)
    : makeCatalogStorageFromPort(createInMemoryCatalogStoragePort());
}

function resolveCatalogStorage(options: PluginControllerOptions): CatalogStorageShape {
  if (options.catalogStorageShape) {
    return options.catalogStorageShape;
  }
  if (options.catalogStorage) {
    return makeCatalogStorageFromPort(options.catalogStorage);
  }
  return createCatalogStorageForSdk(options.sdk);
}

function resolveSourceAdapter(options: PluginControllerOptions): SourceAdapter {
  const adapter =
    (options.sourceId ? options.sourceRegistry?.get(options.sourceId) : undefined) ??
    options.sourceRegistry?.get('readwise-reader') ??
    options.sourceRegistry?.list()[0] ??
    options.sourceAdapter;
  if (!adapter) {
    throw new Error('Missing SourceAdapter');
  }
  return adapter;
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
  readonly sourceAdapter: SourceAdapter;
  readonly nowMs: () => number;
  readonly getSession: () => GraphSessionShape | null;
  readonly switchSession: (isGraphChanged: boolean) => Effect.Effect<ControllerSnapshot, never, LogseqSdk>;
}

function makeAppController(params: {
  readonly sdk: ILSPluginUser;
  readonly sourceAdapter: SourceAdapter;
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
                  store.resetForBoot(createEmptyCatalogView(), isGraphChanged);
                  const session = yield* makeGraphSession({
                    sdk: params.sdk,
                    store,
                    sourceAdapter: params.sourceAdapter,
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
      sourceAdapter: params.sourceAdapter,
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
  const adapter = resolveSourceAdapter(options);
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
        sourceAdapter: adapter,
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

  const makeGraphChangedError = (operation: 'initialize' | 'save_config') => ({
    ok: false as const,
    error: app.store.makeError(
      'GRAPH_CHANGED',
      { kind: 'graph_changed_during_operation', operation },
      true,
      nowMs(),
    ),
  });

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

  const runSessionVoid = (fn: (session: GraphSessionShape) => Effect.Effect<void>): Promise<void> => {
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

  const runConfigMutation = async (
    operation: 'initialize' | 'save_config',
    errorCode: 'INIT_PROVISION_FAILED' | 'SAVE_CONFIG_FAILED',
    token: string,
    run: (session: GraphSessionShape) => Effect.Effect<InitializeAndEnableResult>,
  ): Promise<InitializeAndEnableResult> => {
    if (disposed) {
      return makeGraphChangedError(operation);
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
            status: app.store.getSnapshot().lifecycle.status,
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
      return makeGraphChangedError(operation);
    }
    const secrets = buildTokenSecrets(token);
    const detail = redactError(Cause.squash(exit.cause), secrets);
    return {
      ok: false,
      error: app.store.makeError(errorCode, { kind: 'raw', detail }, true, nowMs(), secrets, detail),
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

    async testToken(token) {
      if (disposed) {
        return { ok: false, message: 'Disposed' };
      }
      const secrets = buildTokenSecrets(token);
      const exit = await runExit(app.sourceAdapter.verifyCredentials({ token }));
      return Exit.isSuccess(exit)
        ? { ok: true }
        : { ok: false, message: redactError(Cause.squash(exit.cause), secrets) };
    },

    initializeAndEnable: (draftConfig, localPrefs) =>
      runConfigMutation(
        'initialize',
        'INIT_PROVISION_FAILED',
        localPrefs.readwiseAccessToken,
        (session) => session.initializeAndEnable(draftConfig, localPrefs),
      ),

    saveConfig: (nextConfig, localPrefs) =>
      runConfigMutation(
        'save_config',
        'SAVE_CONFIG_FAILED',
        localPrefs?.readwiseAccessToken ??
          app.store.getSnapshot().localState?.readwiseAccessToken ??
          '',
        (session) => session.saveConfig(nextConfig, localPrefs),
      ),

    enableAutoSync() {
      const session = disposed ? null : app.getSession();
      return session ? runOrThrow(session.enableAutoSync(), () => null) : Promise.resolve(null);
    },

    disableAutoSync: () => runSessionVoid((s) => s.disableAutoSync()),

    disableForCurrentGraph: () => runSessionVoid((s) => s.disableForCurrentGraph()),

    async triggerSync(trigger = 'manual') {
      const session = disposed ? null : app.getSession();
      if (!session) {
        return null;
      }
      const exit = await runExit(session.triggerSync(trigger));
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      if (Exit.hasInterrupts(exit)) {
        const now = nowMs();
        return buildCancelledSyncOutcome(
          `sync-cancelled-${now.toString(36)}`,
          trigger,
          now,
          now,
          app.store.getSnapshot().localState?.readwiseCursor ?? {
            lastUpdatedAfter: null,
            lastAdmissionRuleHash: null,
            pendingRetryDocIds: [],
            lastSuccessAt: null,
          },
        );
      }
      return null;
    },

    cancelSync: () => {
      const session = disposed ? null : app.getSession();
      return session ? session.cancelSync() : false;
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
        runtime.runFork(withClock(session.cancelPickerScanIfNeeded()));
      }
      app.store.setUiSurface({ kind: 'closed' });
    },

    async openImportPicker(slashEventUuid) {
      if (disposed) {
        return makePickerInterruptedError();
      }
      const session = app.getSession();
      if (!session) {
        const snap = app.store.getSnapshot();
        const isUnsupported = snap.lifecycle.status === 'unsupported_graph';
        return makePickerError(
          snap.locale,
          isUnsupported ? 'unsupported_graph' : 'booting',
          isUnsupported ? { kind: 'picker_unsupported_graph' } : { kind: 'picker_booting' },
        );
      }
      const exit = await runExit(session.openImportPicker(slashEventUuid));
      return Exit.isSuccess(exit) ? exit.value : makePickerInterruptedError();
    },

    loadLocalAnchoredReferences() {
      if (disposed) {
        return Promise.resolve(new Map());
      }
      const session = app.getSession();
      return runOrThrow(
        session
          ? session.loadLocalAnchoredReferences()
          : loadAnchoredReferenceIndex().pipe(Effect.orDie),
        () => new Map(),
      );
    },

    async confirmImport(remoteDocId, titleHint) {
      if (disposed) {
        return makeConfirmInterruptedError();
      }
      const session = app.getSession();
      if (!session) {
        return makeConfirmImportError(app.store.getSnapshot().locale, 'unavailable', {
          kind: 'import_unavailable_not_ready',
        });
      }
      const exit = await runExit(session.confirmImport(remoteDocId, titleHint));
      return Exit.isSuccess(exit) ? exit.value : makeConfirmInterruptedError();
    },

    rebuildCatalogCache: () => runSessionVoid((s) => s.rebuildCatalogCache()),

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
