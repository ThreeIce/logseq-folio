import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Scope from 'effect/Scope';
import {
  makeCatalogCoordinator,
  type CatalogCoordinator,
} from '../catalog/catalog-coordinator';
import {
  makeCatalogStorageFromLogseqFileStorage,
  makeCatalogStorageFromPort,
} from '../catalog/storage';
import type {
  CatalogIngestSyncParams,
  CatalogSnapshotView,
  CatalogStoragePort,
} from '../catalog/types';
import type { GraphSharedConfigV2 } from '../config/graph-config';
import {
  DEFAULT_STARTUP_DELAY_SECONDS,
  MIN_POLL_INTERVAL_MINUTES,
  createDefaultGraphLocalState,
  parseLocalPluginSettings,
  type LocalPluginSettings,
  type PerGraphLocalState,
} from '../config/local-config';
import { validateAndResolveConfig, type ValidationIssue } from '../config/validator';
import { redactError, redactText } from '../dev/redact';
import type {
  GraphSchemaCatalog,
  PluginLifecycleState,
  ReferencePageIdentity,
  SyncReport,
  SyncTrigger,
  UserFacingError,
} from '../domain/types';
import {
  redactDescriptor,
  type ErrorDescriptor,
  type SyncWarning,
} from '../i18n/descriptors';
import {
  formatErrorDescriptor,
  formatUnsupportedGraphReason,
  formatUserError,
} from '../i18n/dictionary';
import { DEFAULT_LOCALE, resolveLocale, type SupportedLocale } from '../i18n/locale';
import { loadSharedConfig, saveSharedConfig } from '../logseq/config-page-repo';
import { checkDbGraph, getCurrentGraphKey, LogseqSdk } from '../logseq/logseq-sdk';
import {
  captureEditorContext,
  insertReferenceAtCapturedEditor,
  type CapturedEditorContext,
  type ReferenceInsertOutcome,
} from '../logseq/reference-inserter';
import { provisionSchemaAndMounts } from '../logseq/schema-manager';
import { loadAnchoredReferenceIndex, loadSchemaCatalog } from '../logseq/snapshot-loader';
import {
  createReadwiseSourceAdapter,
  type ReadwiseSourceAdapter,
} from '../sources/readwise/adapter';
import { createReadwiseCatalogDriver } from '../sources/readwise/catalog-driver';
import { SourceAuthError } from '../sources/readwise/errors';
import { ReaderHttpClient } from '../sources/readwise/http-client';
import { createInitialLifecycleState, reduceLifecycleState, type LifecycleEvent } from './fsm';
import { executeImportRun } from './import-runner';
import {
  makeSyncScheduler,
  type ScheduledSyncTrigger,
  type SyncSchedulerShape,
} from './sync-scheduler';
import { executeSyncRun, type SyncExecutionOutcome } from './sync-runner';
import {
  ImportAlreadyActiveError,
  makeWriteLane,
  type SyncSettlement,
  type WriteLaneShape,
} from './write-lane';
import { buildTokenSecrets, type GraphJobTerminalFailure } from './write-session';

export type SettingsTabId = 'sync' | 'readwise' | 'schema';

export type UiSurfaceState =
  | { readonly kind: 'closed' }
  | { readonly kind: 'panel'; readonly initialTab: SettingsTabId }
  | { readonly kind: 'import_picker'; readonly editorContext: CapturedEditorContext | null };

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

export interface ControllerSnapshot {
  readonly lifecycle: PluginLifecycleState;
  readonly locale: SupportedLocale;
  readonly graphKey: string | null;
  readonly graphConfig: GraphSharedConfigV2 | null;
  readonly configPageUuid: string | null;
  readonly localState: PerGraphLocalState | null;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly lastReport: SyncReport | null;
  readonly catalog: CatalogSnapshotView;
  readonly uiSurface: UiSurfaceState;
}

export type ControllerListener = (snapshot: ControllerSnapshot) => void;

export interface LocalPrefsInput {
  readonly readwiseAccessToken: string;
  readonly autoSyncEnabled?: boolean;
  readonly pollIntervalMinutes: number;
  readonly startupDelaySeconds?: number;
}

export type TokenTestResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

export type InitializeAndEnableResult =
  | {
      readonly ok: true;
      readonly config: GraphSharedConfigV2;
      readonly configPageUuid: string;
    }
  | {
      readonly ok: false;
      readonly error: UserFacingError;
      readonly issues?: readonly ValidationIssue[];
    };

export type SaveConfigResult =
  | {
      readonly ok: true;
      readonly config: GraphSharedConfigV2;
      readonly configPageUuid: string;
    }
  | {
      readonly ok: false;
      readonly error: UserFacingError;
      readonly issues?: readonly ValidationIssue[];
    };

export interface PluginControllerOptions {
  readonly sdk: ILSPluginUser;
  readonly readerClient?: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'>;
  readonly settingsAdapter?: LocalSettingsAdapter;
  readonly clock?: Clock.Clock;
  readonly catalogStorage?: CatalogStoragePort;
  readonly settleInsert?: () => Promise<void>;
  readonly now?: () => number;
}

function clampPollIntervalMinutes(minutes: number): number {
  if (!Number.isFinite(minutes)) {
    return MIN_POLL_INTERVAL_MINUTES;
  }
  return Math.max(MIN_POLL_INTERVAL_MINUTES, Math.floor(minutes));
}

function clampStartupDelaySeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) {
    return DEFAULT_STARTUP_DELAY_SECONDS;
  }
  return Math.max(0, Math.floor(seconds));
}

let controllerRunSequence = 0;

export class PluginController {
  private readonly sdk: ILSPluginUser;
  private readonly sdkLayer: ReturnType<typeof LogseqSdk.layer>;
  private readonly readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'>;
  private readonly settingsAdapter: LocalSettingsAdapter;
  private readonly runtimeScope: Scope.Closeable;
  private readonly scheduler: SyncSchedulerShape;
  private readonly catalogCoordinator: CatalogCoordinator;
  private readonly sourceAdapter: ReadwiseSourceAdapter;
  private readonly customClock?: Clock.Clock;
  private readonly unsubscribeCatalog: () => void;
  private readonly settleInsert?: () => Promise<void>;
  private readonly now: () => number;
  private readonly listeners = new Set<ControllerListener>();

  private laneScope: Scope.Closeable;
  private writeLane: WriteLaneShape;
  private lifecycle: PluginLifecycleState = createInitialLifecycleState();
  private locale: SupportedLocale = DEFAULT_LOCALE;
  private localeSyncSeq = 0;
  private graphKey: string | null = null;
  private graphConfig: GraphSharedConfigV2 | null = null;
  private configPageUuid: string | null = null;
  private localState: PerGraphLocalState | null = null;
  private schemaCatalog: GraphSchemaCatalog | null = null;
  private lastReport: SyncReport | null = null;
  private uiSurface: UiSurfaceState = { kind: 'closed' };
  private bootEpoch = 0;
  private activeSyncPromise: Promise<SyncExecutionOutcome | null> | null = null;

  constructor(options: PluginControllerOptions) {
    this.sdk = options.sdk;
    this.sdkLayer = LogseqSdk.layer(options.sdk);
    this.readerClient = options.readerClient ?? new ReaderHttpClient();
    this.settingsAdapter = options.settingsAdapter ?? createLogseqSettingsAdapter(options.sdk);
    this.settleInsert = options.settleInsert;
    if (options.clock) {
      this.customClock = options.clock;
      const clock = options.clock;
      this.now = options.now ?? (() => clock.currentTimeMillisUnsafe());
    } else if (options.now) {
      const nowFn = options.now;
      this.now = nowFn;
      const liveClock = Effect.runSync(Clock.clockWith(Effect.succeed));
      this.customClock = {
        currentTimeMillisUnsafe: () => nowFn(),
        currentTimeMillis: Effect.sync(() => nowFn()),
        monotonicTimeNanosUnsafe: () => BigInt(Math.floor(nowFn())) * 1_000_000n,
        monotonicTimeNanos: Effect.sync(() => BigInt(Math.floor(nowFn())) * 1_000_000n),
        currentTimeNanosUnsafe: () => BigInt(Math.floor(nowFn())) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => BigInt(Math.floor(nowFn())) * 1_000_000n),
        sleep: (duration) => liveClock.sleep(duration),
      };
    } else {
      this.now = () => Date.now();
    }

    const storageShape = options.catalogStorage
      ? makeCatalogStorageFromPort(options.catalogStorage)
      : typeof options.sdk.FileStorage?.hasItem === 'function'
        ? makeCatalogStorageFromLogseqFileStorage(options.sdk)
        : makeCatalogStorageFromPort(createInMemoryCatalogStoragePort());

    this.runtimeScope = Scope.makeUnsafe();
    this.scheduler = Effect.runSync(
      this.withClock(makeSyncScheduler().pipe(Scope.provide(this.runtimeScope))),
    );
    this.laneScope = Scope.makeUnsafe();
    this.writeLane = Effect.runSync(
      this.withClock(makeWriteLane().pipe(Scope.provide(this.laneScope))),
    );
    const catalogDriver = createReadwiseCatalogDriver(this.readerClient, storageShape);
    this.catalogCoordinator = Effect.runSync(
      this.withClock(
        makeCatalogCoordinator({
          driver: catalogDriver,
          storage: storageShape,
        }).pipe(Scope.provide(this.runtimeScope)),
      ),
    );
    this.sourceAdapter = createReadwiseSourceAdapter(this.readerClient, {
      catalog: catalogDriver,
      catalogCoordinator: this.catalogCoordinator,
    });
    this.unsubscribeCatalog = this.catalogCoordinator.subscribe(() => {
      this.notify();
    });
  }

  private withClock<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return this.customClock
      ? Effect.provideService(effect, Clock.Clock, this.customClock)
      : effect;
  }

  private runClock<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
    return Effect.runPromise(this.withClock(effect));
  }

  private runClockBg(effect: Effect.Effect<void>): void {
    void Effect.runPromiseExit(this.withClock(effect));
  }

  private runCatalog<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
    return this.runClock(effect);
  }

  private runCatalogBg(effect: Effect.Effect<void>): void {
    this.runClockBg(effect);
  }

  private runSdk<A, E>(effect: Effect.Effect<A, E, LogseqSdk>): Promise<A> {
    return Effect.runPromise(this.withClock(effect.pipe(Effect.provide(this.sdkLayer))));
  }

  private resetWriteLane(reason: 'graph_changed' | 'dispose'): void {
    const prevLane = this.writeLane;
    const prevScope = this.laneScope;
    this.laneScope = Scope.makeUnsafe();
    this.writeLane = Effect.runSync(
      this.withClock(makeWriteLane().pipe(Scope.provide(this.laneScope))),
    );
    this.runClockBg(
      Effect.gen(function* () {
        yield* prevLane.abortAll(reason);
        yield* Scope.close(prevScope, Exit.void);
      }),
    );
  }

  getSnapshot(): ControllerSnapshot {
    return {
      lifecycle: this.lifecycle,
      locale: this.locale,
      graphKey: this.graphKey,
      graphConfig: this.graphConfig,
      configPageUuid: this.configPageUuid,
      localState: this.localState,
      schemaCatalog: this.schemaCatalog,
      lastReport: this.lastReport,
      catalog: this.catalogCoordinator.getView(),
      uiSurface: this.uiSurface,
    };
  }

  subscribe(listener: ControllerListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  private dispatch(event: LifecycleEvent): void {
    this.lifecycle = reduceLifecycleState(this.lifecycle, event);
    this.notify();
  }

  private makeError(
    code: string,
    descriptor: ErrorDescriptor,
    recoverable: boolean,
    secrets: readonly string[] = [],
    rawDetail?: string,
  ): UserFacingError {
    return {
      code,
      descriptor: redactDescriptor(descriptor, secrets),
      ...(rawDetail !== undefined ? { rawDetail: redactText(rawDetail, secrets) } : {}),
      recoverable,
      occurredAt: new Date(this.now()).toISOString(),
    };
  }

  private pickerError(
    reason: Extract<OpenImportPickerResult, { readonly ok: false }>['reason'],
    descriptor: ErrorDescriptor,
    rawDetail?: string,
  ): OpenImportPickerResult {
    return {
      ok: false,
      reason,
      descriptor,
      ...(rawDetail !== undefined ? { rawDetail } : {}),
      message: formatErrorDescriptor(this.locale, descriptor),
    };
  }

  private confirmImportError(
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
        ? formatUserError(this.locale, options.error)
        : formatErrorDescriptor(this.locale, descriptor));
    return {
      ok: false,
      kind,
      descriptor,
      ...(rawDetail !== undefined ? { rawDetail } : {}),
      message,
      ...(options?.error !== undefined ? { error: options.error } : {}),
    };
  }

  async refreshLocale(): Promise<SupportedLocale> {
    if (typeof this.sdk.App?.getUserConfigs !== 'function') {
      return this.locale;
    }
    const epoch = this.bootEpoch;
    this.localeSyncSeq += 1;
    const seq = this.localeSyncSeq;
    try {
      const configs = await Promise.resolve(this.sdk.App.getUserConfigs());
      if (epoch !== this.bootEpoch || seq !== this.localeSyncSeq) {
        return this.locale;
      }
      const nextLocale = resolveLocale(configs?.preferredLanguage);
      if (nextLocale !== this.locale) {
        this.locale = nextLocale;
        this.notify();
      }
      return this.locale;
    } catch {
      return this.locale;
    }
  }

  private async persistGraphLocalState(
    configPageUuid: string,
    nextState: PerGraphLocalState,
  ): Promise<void> {
    const current = this.settingsAdapter.read();
    await this.settingsAdapter.write({
      byGraphKey: {
        ...current.byGraphKey,
        [configPageUuid]: nextState,
      },
    });
  }

  private async removeGraphLocalState(configPageUuid: string): Promise<void> {
    const current = this.settingsAdapter.read();
    if (!(configPageUuid in current.byGraphKey)) {
      return;
    }
    const nextByGraphKey = { ...current.byGraphKey };
    delete nextByGraphKey[configPageUuid];
    await this.settingsAdapter.write({
      byGraphKey: nextByGraphKey,
    });
  }

  private async tryPersistGraphLocalState(
    configPageUuid: string,
    nextState: PerGraphLocalState,
  ): Promise<void> {
    try {
      await this.persistGraphLocalState(configPageUuid, nextState);
    } catch (error) {
      const secrets = buildTokenSecrets(nextState.readwiseAccessToken);
      console.error(
        '[logseq-folio] failed to persist local graph state',
        redactError(error, secrets),
      );
    }
  }

  private async tryRemoveGraphLocalState(
    configPageUuid: string,
    tokenForRedaction: string,
  ): Promise<void> {
    try {
      await this.removeGraphLocalState(configPageUuid);
    } catch (error) {
      const secrets = buildTokenSecrets(tokenForRedaction);
      console.error(
        '[logseq-folio] failed to remove local graph state',
        redactError(error, secrets),
      );
    }
  }

  private async tryBindCatalog(
    configPageUuid: string,
    token: string,
    includePureFeed: boolean,
  ): Promise<void> {
    try {
      await this.runCatalog(
        this.catalogCoordinator.bindGraph({
          configPageUuid,
          token,
          includePureFeed,
        }),
      );
    } catch (error) {
      const secrets = buildTokenSecrets(token);
      console.error('[logseq-folio] failed to bind catalog cache', redactError(error, secrets));
    }
  }

  private async tryIngestCatalogFromSync(
    ingestParams: CatalogIngestSyncParams,
    tokenForRedaction: string,
  ): Promise<void> {
    try {
      await this.runCatalog(this.catalogCoordinator.ingestFromSync(ingestParams));
    } catch (error) {
      const secrets = buildTokenSecrets(tokenForRedaction);
      console.error(
        '[logseq-folio] failed to ingest sync data into catalog cache',
        redactError(error, secrets),
      );
    }
  }

  private createCatalogAuthErrorHandler(epoch: number): (error: SourceAuthError) => void {
    const configPageUuid = this.configPageUuid;
    const localStateAtStart = this.localState;
    const secrets = localStateAtStart
      ? buildTokenSecrets(localStateAtStart.readwiseAccessToken)
      : [];
    return (error: SourceAuthError) => {
      if (epoch !== this.bootEpoch) {
        return;
      }
      const userError = this.makeError(
        error.code,
        { kind: 'token_invalid' },
        true,
        secrets,
        error.message,
      );
      void this.applyJobTerminalFailure(
        { kind: 'token_invalidated', error: userError },
        epoch,
        configPageUuid,
        localStateAtStart,
      );
    };
  }

  private async applyJobTerminalFailure(
    failure: GraphJobTerminalFailure,
    epoch: number,
    configPageUuid: string | null,
    localStateFallback: PerGraphLocalState | null,
  ): Promise<void> {
    if (epoch !== this.bootEpoch) {
      return;
    }

    await this.runClock(this.scheduler.clear());
    const graphKey = this.graphKey;

    switch (failure.kind) {
      case 'token_invalidated': {
        this.runCatalogBg(this.catalogCoordinator.cancelActiveScan());
        const baseLocal = this.localState ?? localStateFallback;
        if (baseLocal !== null) {
          const disabledLocal: PerGraphLocalState = {
            ...baseLocal,
            enabled: false,
          };
          this.localState = disabledLocal;
          if (configPageUuid !== null) {
            await this.tryPersistGraphLocalState(configPageUuid, disabledLocal);
            if (epoch !== this.bootEpoch) {
              return;
            }
          }
        }
        this.dispatch({ type: 'JOB_TOKEN_INVALIDATED', error: failure.error });
        break;
      }

      case 'config_missing': {
        this.runCatalogBg(this.catalogCoordinator.unbindGraph());
        const tokenForRedaction = (this.localState ?? localStateFallback)?.readwiseAccessToken ?? '';
        this.graphConfig = null;
        this.configPageUuid = null;
        this.localState = createDefaultGraphLocalState('fresh_init');
        if (configPageUuid !== null) {
          await this.tryRemoveGraphLocalState(configPageUuid, tokenForRedaction);
          if (epoch !== this.bootEpoch) {
            return;
          }
        }
        this.dispatch({ type: 'JOB_CONFIG_MISSING', error: failure.error });
        break;
      }

      case 'invalid_config': {
        this.runCatalogBg(this.catalogCoordinator.cancelActiveScan());
        const baseLocal = this.localState ?? localStateFallback;
        if (baseLocal !== null) {
          const disabledLocal: PerGraphLocalState = {
            ...baseLocal,
            enabled: false,
          };
          this.localState = disabledLocal;
          if (configPageUuid !== null) {
            await this.tryPersistGraphLocalState(configPageUuid, disabledLocal);
            if (epoch !== this.bootEpoch) {
              return;
            }
          }
        }
        this.dispatch({ type: 'JOB_INVALID_CONFIG', error: failure.error });
        break;
      }

      case 'unsupported_graph': {
        this.runCatalogBg(this.catalogCoordinator.unbindGraph());
        this.uiSurface = { kind: 'closed' };
        this.dispatch({
          type: 'GRAPH_UNSUPPORTED',
          graphKey,
          reason: failure.reason,
        });
        break;
      }
    }
  }

  private handleScheduledTriggerEffect(trigger: ScheduledSyncTrigger): Effect.Effect<void> {
    return Effect.promise(() => this.handleScheduledTrigger(trigger));
  }

  private async handleScheduledTrigger(trigger: ScheduledSyncTrigger): Promise<void> {
    if (
      this.lifecycle.status !== 'enabled' &&
      this.lifecycle.status !== 'importing' &&
      this.lifecycle.status !== 'syncing'
    ) {
      await this.runClock(this.scheduler.clear());
      return;
    }
    await this.triggerSync(trigger);
  }

  async boot(): Promise<ControllerSnapshot> {
    this.bootEpoch += 1;
    const epoch = this.bootEpoch;
    this.resetWriteLane('graph_changed');
    this.runCatalogBg(this.catalogCoordinator.unbindGraph());
    await this.runClock(this.scheduler.clear());
    this.activeSyncPromise = null;
    this.graphKey = null;
    this.graphConfig = null;
    this.configPageUuid = null;
    this.localState = null;
    this.schemaCatalog = null;
    this.lastReport = null;
    this.uiSurface = { kind: 'closed' };
    this.dispatch({ type: 'BOOT_START', graphKey: null });

    try {
      const [isDb] = await Promise.all([this.runSdk(checkDbGraph()), this.refreshLocale()]);
      if (epoch !== this.bootEpoch) {
        return this.getSnapshot();
      }
      if (!isDb) {
        this.dispatch({
          type: 'GRAPH_UNSUPPORTED',
          graphKey: null,
          reason: 'not_db_graph',
        });
        return this.getSnapshot();
      }

      const graphKey = await this.runSdk(getCurrentGraphKey());
      if (epoch !== this.bootEpoch) {
        return this.getSnapshot();
      }
      if (!graphKey) {
        this.dispatch({
          type: 'GRAPH_UNSUPPORTED',
          graphKey: null,
          reason: 'no_active_graph',
        });
        return this.getSnapshot();
      }

      this.graphKey = graphKey;
      this.dispatch({ type: 'BOOT_START', graphKey });

      const [loadedConfig, schemaCatalog] = await Promise.all([
        this.runSdk(loadSharedConfig()),
        this.runSdk(loadSchemaCatalog()),
      ]);
      if (epoch !== this.bootEpoch) {
        return this.getSnapshot();
      }

      this.schemaCatalog = schemaCatalog;

      if (loadedConfig === null) {
        this.graphConfig = null;
        this.configPageUuid = null;
        this.localState = createDefaultGraphLocalState('fresh_init');
        this.dispatch({
          type: 'BOOT_DISABLED',
          graphKey,
          reason: 'fresh_install',
        });
        return this.getSnapshot();
      }

      const allSettings = this.settingsAdapter.read();
      const pageUuid = loadedConfig.pageUuid;
      const existingLocal = allSettings.byGraphKey[pageUuid] ?? null;

      if (loadedConfig.error !== undefined || !loadedConfig.config) {
        this.graphConfig = null;
        this.configPageUuid = pageUuid;
        this.localState = existingLocal ?? createDefaultGraphLocalState('device_join');
        this.dispatch({
          type: 'BOOT_DISABLED',
          graphKey,
          reason: 'invalid_config',
          error: this.makeError(
            'INVALID_GRAPH_CONFIG',
            {
              kind: 'config_malformed',
              ...(loadedConfig.errorKind !== undefined ? { errorKind: loadedConfig.errorKind } : {}),
              ...(loadedConfig.error !== undefined ? { detail: loadedConfig.error } : {}),
            },
            true,
            [],
            loadedConfig.error,
          ),
        });
        return this.getSnapshot();
      }

      this.graphConfig = loadedConfig.config;
      this.configPageUuid = pageUuid;

      if (existingLocal === null) {
        this.localState = createDefaultGraphLocalState('device_join');
        this.dispatch({
          type: 'BOOT_DISABLED',
          graphKey,
          reason: 'device_join',
        });
        return this.getSnapshot();
      }

      this.localState = existingLocal;
      const hasToken = existingLocal.readwiseAccessToken.trim().length > 0;

      if (!existingLocal.enabled) {
        this.dispatch({
          type: 'BOOT_DISABLED',
          graphKey,
          reason: hasToken ? 'user_disabled' : 'token_missing',
        });
        return this.getSnapshot();
      }

      if (!hasToken) {
        this.dispatch({
          type: 'BOOT_DISABLED',
          graphKey,
          reason: 'token_missing',
        });
        return this.getSnapshot();
      }

      await this.tryBindCatalog(
        pageUuid,
        existingLocal.readwiseAccessToken,
        loadedConfig.config.sources.readwiseReader.importRules.includePureFeed,
      );
      if (epoch !== this.bootEpoch) {
        return this.getSnapshot();
      }

      let nextPollAt: string | null = null;
      if (existingLocal.autoSyncEnabled) {
        nextPollAt = await this.runClock(
          this.scheduler.scheduleAfterBootEnabled(
            existingLocal.startupDelaySeconds,
            existingLocal.pollIntervalMinutes,
            (trigger) => this.handleScheduledTriggerEffect(trigger),
          ),
        );
      }

      this.dispatch({
        type: 'BOOT_ENABLED',
        graphKey,
        nextPollAt,
      });
      return this.getSnapshot();
    } catch (error) {
      if (epoch !== this.bootEpoch) {
        return this.getSnapshot();
      }
      const secrets = this.localState
        ? buildTokenSecrets(this.localState.readwiseAccessToken)
        : [];
      const message = redactError(error, secrets);
      console.error('[logseq-folio] boot failed:', message);
      this.dispatch({
        type: 'BOOT_DISABLED',
        graphKey: this.graphKey ?? '',
        reason: 'invalid_config',
        error: this.makeError('BOOT_FAILED', { kind: 'raw', detail: message }, true, secrets, message),
      });
      return this.getSnapshot();
    }
  }

  async refreshSchemaCatalog(): Promise<GraphSchemaCatalog> {
    const catalog = await this.runSdk(loadSchemaCatalog());
    this.schemaCatalog = catalog;
    this.notify();
    return catalog;
  }

  async testToken(token: string): Promise<TokenTestResult> {
    const secrets = buildTokenSecrets(token);
    const exit = await Effect.runPromiseExit(this.readerClient.verifyAuth(token));
    if (Exit.isSuccess(exit)) {
      return { ok: true };
    }
    return {
      ok: false,
      message: redactError(Cause.squash(exit.cause), secrets),
    };
  }

  async initializeAndEnable(
    draftConfig: GraphSharedConfigV2,
    localPrefs: LocalPrefsInput,
  ): Promise<InitializeAndEnableResult> {
    if (this.lifecycle.status !== 'disabled' || this.graphKey === null) {
      return {
        ok: false,
        error: this.makeError(
          'INVALID_LIFECYCLE_STATE',
          {
            kind: 'invalid_lifecycle_state',
            operation: 'initialize',
            status: this.lifecycle.status,
          },
          true,
        ),
      };
    }

    const graphKey = this.graphKey;
    const previousReason = this.lifecycle.reason;
    const epoch = this.bootEpoch;
    const secrets = buildTokenSecrets(localPrefs.readwiseAccessToken);

    this.dispatch({ type: 'INIT_START', graphKey });

    const authExit = await Effect.runPromiseExit(
      this.readerClient.verifyAuth(localPrefs.readwiseAccessToken),
    );
    if (Exit.isFailure(authExit)) {
      const error = Cause.squash(authExit.cause);
      if (epoch !== this.bootEpoch) {
        return {
          ok: false,
          error: this.makeError(
            'GRAPH_CHANGED',
            { kind: 'graph_changed_during_operation', operation: 'initialize' },
            true,
          ),
        };
      }
      const isAuthFailure = error instanceof SourceAuthError;
      const failReason = isAuthFailure
        ? localPrefs.readwiseAccessToken.trim().length === 0
          ? 'token_missing'
          : 'token_invalidated'
        : previousReason;
      const detail = redactError(error, secrets);
      const userError = this.makeError(
        isAuthFailure ? error.code : 'TOKEN_VERIFY_FAILED',
        isAuthFailure ? { kind: 'token_invalid' } : { kind: 'raw', detail },
        true,
        secrets,
        detail,
      );
      this.dispatch({
        type: 'INIT_FAILED',
        graphKey,
        reason: failReason,
        error: userError,
      });
      return { ok: false, error: userError };
    }

    if (epoch !== this.bootEpoch) {
      return {
        ok: false,
        error: this.makeError(
          'GRAPH_CHANGED',
          { kind: 'graph_changed_during_operation', operation: 'initialize' },
          true,
        ),
      };
    }

    const catalog = await this.runSdk(loadSchemaCatalog());
    if (epoch !== this.bootEpoch) {
      return {
        ok: false,
        error: this.makeError(
          'GRAPH_CHANGED',
          { kind: 'graph_changed_during_operation', operation: 'initialize' },
          true,
        ),
      };
    }
    this.schemaCatalog = catalog;

    const validation = validateAndResolveConfig(draftConfig, catalog, {
      allowPendingDefaults: true,
      allowMultiClassFallback: false,
    });
    if (!validation.ok) {
      const userError = this.makeError(
        'INVALID_CONFIG_BINDINGS',
        { kind: 'config_bindings_invalid', issues: validation.issues },
        true,
        secrets,
      );
      this.dispatch({
        type: 'INIT_FAILED',
        graphKey,
        reason: previousReason,
        error: userError,
      });
      return { ok: false, error: userError, issues: validation.issues };
    }

    try {
      const provisioned = await this.runSdk(provisionSchemaAndMounts(draftConfig, catalog));
      const configToSave: GraphSharedConfigV2 = {
        ...provisioned.updatedConfig,
        updatedAt: new Date(this.now()).toISOString(),
      };
      const saved = await this.runSdk(
        saveSharedConfig(configToSave, this.configPageUuid ?? undefined, { locale: this.locale }),
      );

      if (epoch !== this.bootEpoch) {
        return {
          ok: false,
          error: this.makeError(
            'GRAPH_CHANGED',
            { kind: 'graph_changed_during_operation', operation: 'initialize' },
            true,
          ),
        };
      }

      const refreshedCatalog = await this.runSdk(loadSchemaCatalog());
      const baseLocal = this.localState ?? createDefaultGraphLocalState('fresh_init');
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

      await this.persistGraphLocalState(saved.pageUuid, nextLocalState);
      if (epoch !== this.bootEpoch) {
        return {
          ok: false,
          error: this.makeError(
            'GRAPH_CHANGED',
            { kind: 'graph_changed_during_operation', operation: 'initialize' },
            true,
          ),
        };
      }

      this.graphConfig = configToSave;
      this.configPageUuid = saved.pageUuid;
      this.localState = nextLocalState;
      this.schemaCatalog = refreshedCatalog;

      await this.tryBindCatalog(
        saved.pageUuid,
        nextLocalState.readwiseAccessToken,
        configToSave.sources.readwiseReader.importRules.includePureFeed,
      );
      if (epoch !== this.bootEpoch) {
        return {
          ok: false,
          error: this.makeError(
            'GRAPH_CHANGED',
            { kind: 'graph_changed_during_operation', operation: 'initialize' },
            true,
          ),
        };
      }

      let nextPollAt: string | null = null;
      if (nextLocalState.autoSyncEnabled) {
        nextPollAt = await this.runClock(
          this.scheduler.scheduleAfterInit(nextLocalState.pollIntervalMinutes, (trigger) =>
            this.handleScheduledTriggerEffect(trigger),
          ),
        );
      } else {
        await this.runClock(this.scheduler.clear());
      }

      this.dispatch({
        type: 'INIT_SUCCEEDED',
        graphKey,
        nextPollAt,
      });

      return {
        ok: true,
        config: configToSave,
        configPageUuid: saved.pageUuid,
      };
    } catch (error) {
      const detail = redactError(error, secrets);
      const userError = this.makeError(
        'INIT_PROVISION_FAILED',
        { kind: 'raw', detail },
        true,
        secrets,
        detail,
      );
      if (epoch === this.bootEpoch) {
        this.dispatch({
          type: 'INIT_FAILED',
          graphKey,
          reason: previousReason,
          error: userError,
        });
      }
      return { ok: false, error: userError };
    }
  }

  async saveConfig(
    nextConfig: GraphSharedConfigV2,
    localPrefs?: Partial<LocalPrefsInput>,
  ): Promise<SaveConfigResult> {
    if (
      this.lifecycle.status !== 'enabled' ||
      this.graphKey === null ||
      this.localState === null
    ) {
      return {
        ok: false,
        error: this.makeError(
          'INVALID_LIFECYCLE_STATE',
          {
            kind: 'invalid_lifecycle_state',
            operation: 'save_config',
            status: this.lifecycle.status,
          },
          true,
        ),
      };
    }

    const epoch = this.bootEpoch;
    const prevToken = this.localState.readwiseAccessToken;
    const prevIncludePureFeed =
      this.graphConfig?.sources.readwiseReader.importRules.includePureFeed ?? false;
    const nextToken =
      localPrefs?.readwiseAccessToken !== undefined
        ? localPrefs.readwiseAccessToken.trim()
        : this.localState.readwiseAccessToken;
    const secrets = buildTokenSecrets(nextToken);

    if (localPrefs?.readwiseAccessToken !== undefined && nextToken !== prevToken) {
      const authExit = await Effect.runPromiseExit(this.readerClient.verifyAuth(nextToken));
      if (Exit.isFailure(authExit)) {
        const error = Cause.squash(authExit.cause);
        const isAuthFailure = error instanceof SourceAuthError;
        const detail = redactError(error, secrets);
        return {
          ok: false,
          error: this.makeError(
            isAuthFailure ? error.code : 'TOKEN_VERIFY_FAILED',
            isAuthFailure ? { kind: 'token_invalid' } : { kind: 'raw', detail },
            true,
            secrets,
            detail,
          ),
        };
      }
    }

    if (epoch !== this.bootEpoch) {
      return {
        ok: false,
        error: this.makeError(
          'GRAPH_CHANGED',
          { kind: 'graph_changed_during_operation', operation: 'save_config' },
          true,
        ),
      };
    }

    const catalog = await this.runSdk(loadSchemaCatalog());
    if (epoch !== this.bootEpoch) {
      return {
        ok: false,
        error: this.makeError(
          'GRAPH_CHANGED',
          { kind: 'graph_changed_during_operation', operation: 'save_config' },
          true,
        ),
      };
    }
    this.schemaCatalog = catalog;

    const validation = validateAndResolveConfig(nextConfig, catalog, {
      allowPendingDefaults: true,
      allowMultiClassFallback: false,
    });
    if (!validation.ok) {
      return {
        ok: false,
        error: this.makeError(
          'INVALID_CONFIG_BINDINGS',
          { kind: 'config_bindings_invalid', issues: validation.issues },
          true,
          secrets,
        ),
        issues: validation.issues,
      };
    }

    try {
      const provisioned = await this.runSdk(provisionSchemaAndMounts(nextConfig, catalog));
      const configToSave: GraphSharedConfigV2 = {
        ...provisioned.updatedConfig,
        updatedAt: new Date(this.now()).toISOString(),
      };
      const saved = await this.runSdk(
        saveSharedConfig(configToSave, this.configPageUuid ?? undefined, { locale: this.locale }),
      );
      const refreshedCatalog = await this.runSdk(loadSchemaCatalog());

      if (epoch !== this.bootEpoch) {
        return {
          ok: false,
          error: this.makeError(
            'GRAPH_CHANGED',
            { kind: 'graph_changed_during_operation', operation: 'save_config' },
            true,
          ),
        };
      }

      const nextLocalState: PerGraphLocalState = {
        ...this.localState,
        readwiseAccessToken: nextToken,
        autoSyncEnabled: localPrefs?.autoSyncEnabled ?? this.localState.autoSyncEnabled,
        pollIntervalMinutes:
          localPrefs?.pollIntervalMinutes !== undefined
            ? clampPollIntervalMinutes(localPrefs.pollIntervalMinutes)
            : this.localState.pollIntervalMinutes,
        startupDelaySeconds:
          localPrefs?.startupDelaySeconds !== undefined
            ? clampStartupDelaySeconds(localPrefs.startupDelaySeconds)
            : this.localState.startupDelaySeconds,
      };

      await this.persistGraphLocalState(saved.pageUuid, nextLocalState);
      if (epoch !== this.bootEpoch) {
        return {
          ok: false,
          error: this.makeError(
            'GRAPH_CHANGED',
            { kind: 'graph_changed_during_operation', operation: 'save_config' },
            true,
          ),
        };
      }

      this.graphConfig = configToSave;
      this.configPageUuid = saved.pageUuid;
      this.localState = nextLocalState;
      this.schemaCatalog = refreshedCatalog;

      const nextIncludePureFeed = configToSave.sources.readwiseReader.importRules.includePureFeed;
      if (nextToken !== prevToken) {
        await this.tryBindCatalog(saved.pageUuid, nextToken, nextIncludePureFeed);
        if (epoch !== this.bootEpoch) {
          return {
            ok: false,
            error: this.makeError(
              'GRAPH_CHANGED',
              { kind: 'graph_changed_during_operation', operation: 'save_config' },
              true,
            ),
          };
        }
      } else if (nextIncludePureFeed !== prevIncludePureFeed) {
        this.runCatalogBg(
          this.catalogCoordinator.alignIncludePureFeed({
            token: nextToken,
            nextIncludePureFeed,
            onAuthError: this.createCatalogAuthErrorHandler(epoch),
          }),
        );
      }

      if (this.lifecycle.status === 'enabled') {
        let nextPollAt: string | null = null;
        if (nextLocalState.autoSyncEnabled) {
          nextPollAt = await this.runClock(
            this.scheduler.scheduleNextPoll(nextLocalState.pollIntervalMinutes, (trigger) =>
              this.handleScheduledTriggerEffect(trigger),
            ),
          );
        } else {
          await this.runClock(this.scheduler.clear());
        }

        this.dispatch({
          type: 'SCHEDULE_UPDATED',
          nextPollAt,
        });
      } else {
        this.notify();
      }

      return {
        ok: true,
        config: configToSave,
        configPageUuid: saved.pageUuid,
      };
    } catch (error) {
      const detail = redactError(error, secrets);
      return {
        ok: false,
        error: this.makeError(
          'SAVE_CONFIG_FAILED',
          { kind: 'raw', detail },
          true,
          secrets,
          detail,
        ),
      };
    }
  }

  async enableAutoSync(): Promise<SyncExecutionOutcome | null> {
    if (this.lifecycle.status === 'syncing') {
      return this.activeSyncPromise;
    }
    if (
      this.lifecycle.status !== 'enabled' ||
      this.graphKey === null ||
      this.configPageUuid === null ||
      this.localState === null
    ) {
      return null;
    }

    const configPageUuid = this.configPageUuid;
    const epoch = this.bootEpoch;
    const nextLocalState: PerGraphLocalState = {
      ...this.localState,
      autoSyncEnabled: true,
    };

    await this.persistGraphLocalState(configPageUuid, nextLocalState);
    if (epoch !== this.bootEpoch || this.lifecycle.status !== 'enabled') {
      return null;
    }

    this.localState = nextLocalState;
    return this.triggerSync('manual');
  }

  async disableAutoSync(): Promise<void> {
    if (
      this.graphKey === null ||
      this.configPageUuid === null ||
      this.localState === null ||
      (this.lifecycle.status !== 'enabled' &&
        this.lifecycle.status !== 'syncing' &&
        this.lifecycle.status !== 'importing')
    ) {
      return;
    }

    const configPageUuid = this.configPageUuid;
    const epoch = this.bootEpoch;
    await this.runClock(this.scheduler.clear());

    const nextLocalState: PerGraphLocalState = {
      ...this.localState,
      autoSyncEnabled: false,
    };
    this.localState = nextLocalState;
    await this.persistGraphLocalState(configPageUuid, nextLocalState);

    if (epoch !== this.bootEpoch) {
      return;
    }

    if (this.lifecycle.status === 'enabled') {
      this.dispatch({ type: 'SCHEDULE_UPDATED', nextPollAt: null });
    } else {
      this.notify();
    }
  }

  async disableForCurrentGraph(): Promise<void> {
    await this.runClock(this.writeLane.cancelActiveSync('user'));
    this.runCatalogBg(this.catalogCoordinator.cancelActiveScan());
    await this.runClock(this.scheduler.clear());
    this.activeSyncPromise = null;
    this.uiSurface = { kind: 'closed' };

    if (this.graphKey !== null) {
      const nextLocalState: PerGraphLocalState = {
        ...(this.localState ?? createDefaultGraphLocalState('fresh_init')),
        enabled: false,
      };
      this.localState = nextLocalState;
      if (this.configPageUuid !== null) {
        await this.persistGraphLocalState(this.configPageUuid, nextLocalState);
      }
      this.dispatch({ type: 'USER_DISABLED' });
    }
  }

  openSettingsPanel(initialTab: SettingsTabId = 'sync'): void {
    this.uiSurface = { kind: 'panel', initialTab };
    this.notify();
    void this.refreshLocale();
  }

  closeUiSurface(): void {
    if (this.uiSurface.kind === 'closed') {
      return;
    }
    if (
      this.uiSurface.kind === 'import_picker' &&
      this.catalogCoordinator.getView().freshness.kind !== 'rebuilding'
    ) {
      this.runCatalogBg(this.catalogCoordinator.cancelActiveScan());
    }
    this.uiSurface = { kind: 'closed' };
    this.notify();
  }

  async openImportPicker(slashEventUuid?: string): Promise<OpenImportPickerResult> {
    const epoch = this.bootEpoch;
    await this.refreshLocale();
    if (epoch !== this.bootEpoch) {
      return this.pickerError('booting', { kind: 'picker_graph_state_changed' });
    }

    switch (this.lifecycle.status) {
      case 'unsupported_graph':
        return this.pickerError('unsupported_graph', { kind: 'picker_unsupported_graph' });
      case 'booting':
      case 'initializing':
        return this.pickerError('booting', { kind: 'picker_booting' });
      case 'importing':
        return this.pickerError('busy_importing', { kind: 'picker_busy_importing' });
      case 'disabled': {
        if (this.lifecycle.reason === 'token_invalidated') {
          return this.pickerError('token_invalidated', { kind: 'picker_token_invalidated' });
        }
        if (this.lifecycle.reason === 'invalid_config') {
          return this.pickerError('invalid_config', { kind: 'picker_invalid_config' });
        }
        return this.pickerError('not_initialized', { kind: 'picker_not_initialized' });
      }
      case 'enabled':
      case 'syncing':
        break;
    }

    if (
      this.graphConfig === null ||
      this.localState === null ||
      this.localState.readwiseAccessToken.trim().length === 0
    ) {
      return this.pickerError('not_initialized', { kind: 'picker_not_initialized' });
    }

    const editorContext = await this.runSdk(captureEditorContext(slashEventUuid));
    if (
      epoch !== this.bootEpoch ||
      (this.lifecycle.status !== 'enabled' && this.lifecycle.status !== 'syncing') ||
      this.graphConfig === null ||
      this.localState === null
    ) {
      return this.pickerError('booting', { kind: 'picker_graph_state_changed' });
    }

    this.uiSurface = { kind: 'import_picker', editorContext };
    this.notify();

    this.runCatalogBg(
      this.catalogCoordinator.ensureFreshForPicker({
        token: this.localState.readwiseAccessToken,
        includePureFeed: this.graphConfig.sources.readwiseReader.importRules.includePureFeed,
        onAuthError: this.createCatalogAuthErrorHandler(epoch),
      }),
    );

    return { ok: true };
  }

  async loadLocalAnchoredReferences(): Promise<ReadonlyMap<string, ReferencePageIdentity>> {
    return this.runSdk(loadAnchoredReferenceIndex());
  }

  async confirmImport(remoteDocId: string, titleHint?: string): Promise<ConfirmImportResult> {
    if (this.lifecycle.status === 'importing') {
      return this.confirmImportError('unavailable', { kind: 'import_unavailable_busy' });
    }
    if (
      (this.lifecycle.status !== 'enabled' && this.lifecycle.status !== 'syncing') ||
      this.graphKey === null ||
      this.graphConfig === null ||
      this.localState === null ||
      this.localState.readwiseAccessToken.trim().length === 0
    ) {
      return this.confirmImportError('unavailable', { kind: 'import_unavailable_not_ready' });
    }

    const epoch = this.bootEpoch;
    const configPageUuid = this.configPageUuid;
    const localStateAtStart = this.localState;
    const token = localStateAtStart.readwiseAccessToken;
    const editorContext =
      this.uiSurface.kind === 'import_picker' ? this.uiSurface.editorContext : null;
    const catalogTitle = this.catalogCoordinator
      .getView()
      .entries.find((entry) => entry.remoteDocId === remoteDocId)?.title;
    const resolvedTitleHint =
      titleHint !== undefined && titleHint.trim().length > 0
        ? titleHint.trim()
        : (catalogTitle ?? remoteDocId);

    controllerRunSequence += 1;
    const importId = `import-${this.now().toString(36)}-${controllerRunSequence.toString(36)}`;

    this.runCatalogBg(this.catalogCoordinator.cancelActiveScan());
    const writeLane = this.writeLane;

    const importExit = await Effect.runPromiseExit(
      this.withClock(
        writeLane
          .runImport<ConfirmImportResult, never, LogseqSdk>({
            importId,
            remoteDocId,
            task: Effect.gen({ self: this }, function* () {
              if (epoch !== this.bootEpoch) {
                return this.confirmImportError('cancelled', {
                  kind: 'import_cancelled_graph_changed',
                });
              }
              if (this.lifecycle.status !== 'enabled') {
                if (
                  this.lifecycle.status === 'disabled' &&
                  this.lifecycle.reason === 'token_invalidated'
                ) {
                  const descriptor: ErrorDescriptor =
                    this.lifecycle.lastError?.descriptor ?? { kind: 'token_invalid' };
                  return this.confirmImportError('token_invalidated', descriptor, {
                    ...(this.lifecycle.lastError ? { error: this.lifecycle.lastError } : {}),
                  });
                }
                return this.confirmImportError('unavailable', {
                  kind: 'import_unavailable_state_changed',
                });
              }

              this.dispatch({
                type: 'IMPORT_STARTED',
                activeImport: {
                  importId,
                  remoteDocId,
                  title: resolvedTitleHint,
                  phase: 'fetching_doc',
                  startedAt: new Date(this.now()).toISOString(),
                },
              });

              const outcome = yield* executeImportRun({
                sourceAdapter: this.sourceAdapter,
                token,
                remoteDocId,
                onPhase: (phase, detail) => {
                  if (epoch !== this.bootEpoch) {
                    return;
                  }
                  this.dispatch({
                    type: 'IMPORT_PROGRESS',
                    phase,
                    ...(detail !== undefined ? { detail } : {}),
                  });
                },
              });

              if (epoch !== this.bootEpoch) {
                return this.confirmImportError('cancelled', {
                  kind: 'import_cancelled_graph_changed',
                });
              }

              switch (outcome.kind) {
                case 'imported': {
                  this.dispatch({
                    type: 'IMPORT_PROGRESS',
                    phase: 'inserting_ref',
                    title: outcome.page.title,
                  });
                  this.uiSurface = { kind: 'closed' };
                  this.notify();

                  const insertOutcome = yield* insertReferenceAtCapturedEditor(
                    outcome.page,
                    editorContext,
                    this.settleInsert ? { settle: this.settleInsert } : undefined,
                  );

                  if (epoch !== this.bootEpoch) {
                    return this.confirmImportError('cancelled', {
                      kind: 'import_cancelled_graph_changed',
                    });
                  }

                  if (!insertOutcome.ok && typeof this.sdk.UI?.showMsg === 'function') {
                    const insertMessage = formatErrorDescriptor(
                      this.locale,
                      insertOutcome.descriptor,
                    );
                    yield* Effect.promise(() =>
                      Promise.resolve(this.sdk.UI.showMsg(insertMessage, 'warning')).catch(
                        () => undefined,
                      ),
                    );
                  }

                  this.dispatch({
                    type: 'IMPORT_COMPLETED',
                    nextPollAt: this.scheduler.getNextPollAt(),
                  });

                  return {
                    ok: true,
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
                  yield* Effect.promise(() =>
                    this.applyJobTerminalFailure(outcome, epoch, configPageUuid, localStateAtStart),
                  );
                  if (outcome.kind === 'unsupported_graph') {
                    return this.confirmImportError(
                      outcome.kind,
                      { kind: 'picker_unsupported_graph' },
                      { message: formatUnsupportedGraphReason(this.locale, outcome.reason) },
                    );
                  }
                  return this.confirmImportError(outcome.kind, outcome.error.descriptor, {
                    error: outcome.error,
                  });
                }

                case 'not_found': {
                  this.dispatch({
                    type: 'IMPORT_COMPLETED',
                    nextPollAt: this.scheduler.getNextPollAt(),
                  });
                  return this.confirmImportError('not_found', { kind: 'import_not_found' });
                }

                case 'transient_error': {
                  this.dispatch({
                    type: 'IMPORT_COMPLETED',
                    nextPollAt: this.scheduler.getNextPollAt(),
                  });
                  return this.confirmImportError('transient_error', outcome.error.descriptor, {
                    error: outcome.error,
                  });
                }

                case 'cancelled': {
                  this.dispatch({
                    type: 'IMPORT_COMPLETED',
                    nextPollAt: this.scheduler.getNextPollAt(),
                  });
                  return this.confirmImportError('cancelled', { kind: 'import_cancelled' });
                }
              }
            }),
            onResumeSync: (trigger) =>
              Effect.sync(() => {
                if (epoch === this.bootEpoch && this.lifecycle.status === 'enabled') {
                  void this.triggerSync(trigger);
                }
              }),
          })
          .pipe(Effect.provide(this.sdkLayer)),
      ),
    );

    if (Exit.isSuccess(importExit)) {
      return importExit.value;
    }

    if (Exit.hasInterrupts(importExit)) {
      return this.confirmImportError('cancelled', { kind: 'import_cancelled_graph_changed' });
    }

    const error = Cause.squash(importExit.cause);
    if (error instanceof ImportAlreadyActiveError) {
      return this.confirmImportError('unavailable', { kind: 'import_unavailable_busy' });
    }
    const secrets = buildTokenSecrets(token);
    const detail = redactError(error, secrets);
    const userError = this.makeError(
      'IMPORT_UNEXPECTED_ERROR',
      { kind: 'raw', detail },
      true,
      secrets,
      detail,
    );
    if (epoch === this.bootEpoch && this.getSnapshot().lifecycle.status === 'importing') {
      this.dispatch({
        type: 'IMPORT_COMPLETED',
        nextPollAt: this.scheduler.getNextPollAt(),
      });
    }
    return this.confirmImportError('transient_error', userError.descriptor, {
      error: userError,
    });
  }

  async rebuildCatalogCache(): Promise<void> {
    if (
      (this.lifecycle.status !== 'enabled' && this.lifecycle.status !== 'syncing') ||
      this.graphConfig === null ||
      this.localState === null ||
      this.localState.readwiseAccessToken.trim().length === 0
    ) {
      return;
    }
    const epoch = this.bootEpoch;
    await this.runCatalog(
      this.catalogCoordinator.rebuildFull({
        token: this.localState.readwiseAccessToken,
        includePureFeed: this.graphConfig.sources.readwiseReader.importRules.includePureFeed,
        onAuthError: this.createCatalogAuthErrorHandler(epoch),
      }),
    );
  }

  triggerSync(trigger: SyncTrigger = 'manual'): Promise<SyncExecutionOutcome | null> {
    const laneState = this.writeLane.getState();
    if (laneState.kind === 'running_sync' && this.activeSyncPromise !== null) {
      return this.activeSyncPromise;
    }
    if (laneState.kind === 'preempting_sync' || laneState.kind === 'running_import') {
      if (this.graphKey === null || this.localState === null) {
        return Promise.resolve(null);
      }
      return this.runClock(
        this.writeLane.runSync('deferred', trigger, () => Effect.succeed('completed' as const)),
      ).then(() => null);
    }

    if (
      this.lifecycle.status !== 'enabled' ||
      this.graphKey === null ||
      this.localState === null
    ) {
      this.runClockBg(this.scheduler.clear());
      return Promise.resolve(null);
    }

    const configPageUuid = this.configPageUuid;
    const epoch = this.bootEpoch;
    const localStateAtStart = this.localState;
    const writeLane = this.writeLane;

    this.runClockBg(this.scheduler.clear());

    controllerRunSequence += 1;
    const startedAtMs = this.now();
    const runId = `sync-${startedAtMs.toString(36)}-${controllerRunSequence.toString(36)}`;

    let capturedOutcome: SyncExecutionOutcome | null = null;

    const syncPromise = Effect.runPromiseExit(
      this.withClock(
        writeLane
          .runSync(runId, trigger, (control) =>
            Effect.gen({ self: this }, function* (): Generator<
              Effect.Effect<unknown, never, LogseqSdk>,
              SyncSettlement,
              unknown
            > {
              this.dispatch({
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
                sourceAdapter: this.sourceAdapter,
                localState: localStateAtStart,
                trigger,
                runId,
                control,
                onProgress: (progress) => {
                  if (epoch !== this.bootEpoch) {
                    return;
                  }
                  this.dispatch({
                    type: 'SYNC_PROGRESS',
                    ...progress,
                  });
                },
              })) as SyncExecutionOutcome;
              capturedOutcome = outcome;

              if (
                outcome.kind === 'completed' &&
                outcome.catalogIngest &&
                epoch === this.bootEpoch
              ) {
                yield* Effect.promise(() =>
                  this.tryIngestCatalogFromSync(
                    outcome.catalogIngest!,
                    localStateAtStart.readwiseAccessToken,
                  ),
                );
              }

              if (epoch !== this.bootEpoch || this.lifecycle.status !== 'syncing') {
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
                  yield* Effect.promise(() =>
                    this.applyJobTerminalFailure(outcome, epoch, configPageUuid, localStateAtStart),
                  );
                  return 'failed';
                }

                case 'completed': {
                  const currentLocal = this.localState ?? localStateAtStart;
                  const nextLocalState: PerGraphLocalState = {
                    ...currentLocal,
                    readwiseCursor: outcome.nextCursor,
                  };
                  this.localState = nextLocalState;
                  if (configPageUuid !== null) {
                    yield* Effect.promise(() =>
                      this.tryPersistGraphLocalState(configPageUuid, nextLocalState),
                    );
                    if (epoch !== this.bootEpoch) {
                      return outcome.preempted ? 'preempted' : 'cancelled';
                    }
                  }

                  if (outcome.preempted) {
                    this.dispatch({ type: 'SYNC_PREEMPTED' });
                    return 'preempted';
                  }

                  this.lastReport = outcome.report;
                  let nextPollAt: string | null = null;
                  if (nextLocalState.autoSyncEnabled) {
                    nextPollAt = (yield* this.scheduler.scheduleNextPoll(
                      nextLocalState.pollIntervalMinutes,
                      (nextTrigger) => this.handleScheduledTriggerEffect(nextTrigger),
                    )) as string;
                  } else {
                    yield* this.scheduler.clear();
                  }

                  this.dispatch({
                    type: 'SYNC_COMPLETED',
                    report: outcome.report,
                    nextPollAt,
                  });
                  return outcome.report.status === 'cancelled' ? 'cancelled' : 'completed';
                }
              }
            }),
          )
          .pipe(Effect.provide(this.sdkLayer)),
      ),
    )
      .then((exit): SyncExecutionOutcome | null => {
        if (capturedOutcome !== null) {
          return capturedOutcome;
        }
        const wasCancelled =
          Exit.hasInterrupts(exit) || (Exit.isSuccess(exit) && exit.value === 'cancelled');
        if (wasCancelled) {
          return {
            kind: 'completed',
            report: {
              runId,
              trigger,
              startedAt: new Date(startedAtMs).toISOString(),
              finishedAt: new Date(this.now()).toISOString(),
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
            nextCursor: localStateAtStart.readwiseCursor,
            preempted: false,
          };
        }
        return null;
      })
      .finally(() => {
        if (this.activeSyncPromise === syncPromise) {
          this.activeSyncPromise = null;
        }
      });

    this.activeSyncPromise = syncPromise;
    return syncPromise;
  }

  cancelSync(): boolean {
    const state = this.writeLane.getState();
    if (state.kind !== 'running_sync' && state.kind !== 'preempting_sync') {
      return false;
    }
    this.runClockBg(
      Effect.asVoid(this.writeLane.cancelActiveSync('user')),
    );
    return true;
  }

  async handleGraphChanged(): Promise<ControllerSnapshot> {
    this.bootEpoch += 1;
    this.resetWriteLane('graph_changed');
    await this.runCatalog(this.catalogCoordinator.unbindGraph());
    await this.runClock(this.scheduler.clear());
    this.activeSyncPromise = null;
    this.uiSurface = { kind: 'closed' };
    this.dispatch({ type: 'GRAPH_CHANGED', graphKey: null });
    return await this.boot();
  }

  dispose(): void {
    this.bootEpoch += 1;
    const prevLane = this.writeLane;
    const prevLaneScope = this.laneScope;
    const scheduler = this.scheduler;
    const runtimeScope = this.runtimeScope;
    this.activeSyncPromise = null;
    this.uiSurface = { kind: 'closed' };
    this.unsubscribeCatalog();
    this.runClockBg(
      Effect.gen(function* () {
        yield* prevLane.abortAll('dispose');
        yield* Scope.close(prevLaneScope, Exit.void);
        yield* scheduler.clear();
        yield* Scope.close(runtimeScope, Exit.void);
      }),
    );
    this.listeners.clear();
  }
}
