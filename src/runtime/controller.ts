import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { CatalogManager } from '../catalog/catalog-manager';
import { createLogseqFileStorageAdapter } from '../catalog/storage';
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
import { loadSharedConfig, saveSharedConfig } from '../logseq/config-page-repo';
import { checkDbGraph, getCurrentGraphKey } from '../logseq/db-guard';
import {
  captureEditorContext,
  insertReferenceAtCapturedEditor,
  type CapturedEditorContext,
  type ReferenceInsertOutcome,
} from '../logseq/reference-inserter';
import { provisionSchemaAndMounts } from '../logseq/schema-manager';
import { loadAnchoredReferenceIndex, loadSchemaCatalog } from '../logseq/snapshot-loader';
import { ReaderAbortError, ReaderAuthError, ReaderHttpClient } from '../reader/http-client';
import { createInitialLifecycleState, reduceLifecycleState, type LifecycleEvent } from './fsm';
import { executeImportRun } from './import-runner';
import { SyncScheduler, type ScheduledSyncTrigger } from './scheduler';
import { executeSyncRun, type SyncExecutionOutcome } from './sync-runner';
import {
  GraphTaskCoordinator,
  ImportAlreadyActiveError,
  type SyncSettlement,
} from './task-coordinator';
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
      readonly warnings: readonly string[];
    }
  | {
      readonly ok: false;
      readonly kind:
        | 'not_found'
        | 'cancelled'
        | 'transient_error'
        | 'unavailable'
        | GraphJobTerminalFailure['kind'];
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
  readonly scheduler?: SyncScheduler;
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
  private readonly readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'>;
  private readonly settingsAdapter: LocalSettingsAdapter;
  private readonly scheduler: SyncScheduler;
  private readonly catalogManager: CatalogManager;
  private readonly unsubscribeCatalog: () => void;
  private readonly settleInsert?: () => Promise<void>;
  private readonly now: () => number;
  private readonly listeners = new Set<ControllerListener>();

  private coordinator: GraphTaskCoordinator = new GraphTaskCoordinator();
  private lifecycle: PluginLifecycleState = createInitialLifecycleState();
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
    this.readerClient = options.readerClient ?? new ReaderHttpClient();
    this.settingsAdapter = options.settingsAdapter ?? createLogseqSettingsAdapter(options.sdk);
    this.scheduler = options.scheduler ?? new SyncScheduler();
    this.settleInsert = options.settleInsert;
    this.now = options.now ?? (() => Date.now());

    const storagePort: CatalogStoragePort =
      options.catalogStorage ??
      (typeof options.sdk.FileStorage?.hasItem === 'function'
        ? createLogseqFileStorageAdapter(options.sdk)
        : createInMemoryCatalogStoragePort());

    this.catalogManager = new CatalogManager({
      readerClient: this.readerClient,
      storage: storagePort,
      now: this.now,
    });
    this.unsubscribeCatalog = this.catalogManager.subscribe(() => {
      this.notify();
    });
  }

  getSnapshot(): ControllerSnapshot {
    return {
      lifecycle: this.lifecycle,
      graphKey: this.graphKey,
      graphConfig: this.graphConfig,
      configPageUuid: this.configPageUuid,
      localState: this.localState,
      schemaCatalog: this.schemaCatalog,
      lastReport: this.lastReport,
      catalog: this.catalogManager.getView(),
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
    message: string,
    recoverable: boolean,
    secrets: readonly string[] = [],
  ): UserFacingError {
    return {
      code,
      message: redactText(message, secrets),
      recoverable,
      occurredAt: new Date(this.now()).toISOString(),
    };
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
      await this.catalogManager.bindGraph({
        configPageUuid,
        token,
        includePureFeed,
      });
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
      await this.catalogManager.ingestFromSync(ingestParams);
    } catch (error) {
      const secrets = buildTokenSecrets(tokenForRedaction);
      console.error(
        '[logseq-folio] failed to ingest sync data into catalog cache',
        redactError(error, secrets),
      );
    }
  }

  private createCatalogAuthErrorHandler(epoch: number): (error: ReaderAuthError) => void {
    const configPageUuid = this.configPageUuid;
    const localStateAtStart = this.localState;
    const secrets = localStateAtStart
      ? buildTokenSecrets(localStateAtStart.readwiseAccessToken)
      : [];
    return (error: ReaderAuthError) => {
      if (epoch !== this.bootEpoch) {
        return;
      }
      const userError = this.makeError(error.code, error.message, true, secrets);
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

    this.scheduler.clear();
    const graphKey = this.graphKey;

    switch (failure.kind) {
      case 'token_invalidated': {
        this.catalogManager.cancelActiveScan();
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
        this.catalogManager.unbindGraph();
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
        this.catalogManager.cancelActiveScan();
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
        this.catalogManager.unbindGraph();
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

  private async handleScheduledTrigger(trigger: ScheduledSyncTrigger): Promise<void> {
    if (
      this.lifecycle.status !== 'enabled' &&
      this.lifecycle.status !== 'importing' &&
      this.lifecycle.status !== 'syncing'
    ) {
      this.scheduler.clear();
      return;
    }
    await this.triggerSync(trigger);
  }

  async boot(): Promise<ControllerSnapshot> {
    this.bootEpoch += 1;
    const epoch = this.bootEpoch;
    this.coordinator.abortAll('graph_changed');
    this.coordinator = new GraphTaskCoordinator();
    this.catalogManager.unbindGraph();
    this.scheduler.clear();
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
      const isDb = await checkDbGraph(this.sdk);
      if (epoch !== this.bootEpoch) {
        return this.getSnapshot();
      }
      if (!isDb) {
        this.dispatch({
          type: 'GRAPH_UNSUPPORTED',
          graphKey: null,
          reason: 'Logseq Folio only supports Logseq DB graphs',
        });
        return this.getSnapshot();
      }

      const graphKey = await getCurrentGraphKey(this.sdk);
      if (epoch !== this.bootEpoch) {
        return this.getSnapshot();
      }
      if (!graphKey) {
        this.dispatch({
          type: 'GRAPH_UNSUPPORTED',
          graphKey: null,
          reason: 'No active Logseq graph detected',
        });
        return this.getSnapshot();
      }

      this.graphKey = graphKey;
      this.dispatch({ type: 'BOOT_START', graphKey });

      const [loadedConfig, schemaCatalog] = await Promise.all([
        loadSharedConfig(this.sdk),
        loadSchemaCatalog(this.sdk),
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
            loadedConfig.error ?? 'Graph shared configuration is malformed',
            true,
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
        nextPollAt = this.scheduler.scheduleAfterBootEnabled(
          existingLocal.startupDelaySeconds,
          existingLocal.pollIntervalMinutes,
          (trigger) => this.handleScheduledTrigger(trigger),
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
        error: this.makeError('BOOT_FAILED', message, true, secrets),
      });
      return this.getSnapshot();
    }
  }

  async refreshSchemaCatalog(): Promise<GraphSchemaCatalog> {
    const catalog = await loadSchemaCatalog(this.sdk);
    this.schemaCatalog = catalog;
    this.notify();
    return catalog;
  }

  async testToken(token: string): Promise<TokenTestResult> {
    const secrets = buildTokenSecrets(token);
    try {
      await this.readerClient.verifyAuth(token);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        message: redactError(error, secrets),
      };
    }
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
          `Cannot initialize plugin while in "${this.lifecycle.status}" state`,
          true,
        ),
      };
    }

    const graphKey = this.graphKey;
    const previousReason = this.lifecycle.reason;
    const epoch = this.bootEpoch;
    const secrets = buildTokenSecrets(localPrefs.readwiseAccessToken);

    this.dispatch({ type: 'INIT_START', graphKey });

    try {
      await this.readerClient.verifyAuth(localPrefs.readwiseAccessToken);
    } catch (error) {
      if (epoch !== this.bootEpoch) {
        return {
          ok: false,
          error: this.makeError('GRAPH_CHANGED', 'Active graph changed during initialization', true),
        };
      }
      const isAuthFailure = error instanceof ReaderAuthError;
      const failReason = isAuthFailure
        ? localPrefs.readwiseAccessToken.trim().length === 0
          ? 'token_missing'
          : 'token_invalidated'
        : previousReason;
      const userError = this.makeError(
        isAuthFailure ? error.code : 'TOKEN_VERIFY_FAILED',
        redactError(error, secrets),
        true,
        secrets,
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
        error: this.makeError('GRAPH_CHANGED', 'Active graph changed during initialization', true),
      };
    }

    const catalog = await loadSchemaCatalog(this.sdk);
    if (epoch !== this.bootEpoch) {
      return {
        ok: false,
        error: this.makeError('GRAPH_CHANGED', 'Active graph changed during initialization', true),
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
        validation.issues.map((issue) => issue.message).join('; '),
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
      const provisioned = await provisionSchemaAndMounts(this.sdk, draftConfig, catalog);
      const configToSave: GraphSharedConfigV2 = {
        ...provisioned.updatedConfig,
        updatedAt: new Date(this.now()).toISOString(),
      };
      const saved = await saveSharedConfig(
        this.sdk,
        configToSave,
        this.configPageUuid ?? undefined,
      );

      if (epoch !== this.bootEpoch) {
        return {
          ok: false,
          error: this.makeError('GRAPH_CHANGED', 'Active graph changed during initialization', true),
        };
      }

      const refreshedCatalog = await loadSchemaCatalog(this.sdk);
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
          error: this.makeError('GRAPH_CHANGED', 'Active graph changed during initialization', true),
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
          error: this.makeError('GRAPH_CHANGED', 'Active graph changed during initialization', true),
        };
      }

      let nextPollAt: string | null = null;
      if (nextLocalState.autoSyncEnabled) {
        nextPollAt = this.scheduler.scheduleAfterInit(
          nextLocalState.pollIntervalMinutes,
          (trigger) => this.handleScheduledTrigger(trigger),
        );
      } else {
        this.scheduler.clear();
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
      const userError = this.makeError(
        'INIT_PROVISION_FAILED',
        redactError(error, secrets),
        true,
        secrets,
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
          `Cannot save config while in "${this.lifecycle.status}" state`,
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
      try {
        await this.readerClient.verifyAuth(nextToken);
      } catch (error) {
        return {
          ok: false,
          error: this.makeError(
            error instanceof ReaderAuthError ? error.code : 'TOKEN_VERIFY_FAILED',
            redactError(error, secrets),
            true,
            secrets,
          ),
        };
      }
    }

    if (epoch !== this.bootEpoch) {
      return {
        ok: false,
        error: this.makeError('GRAPH_CHANGED', 'Active graph changed while saving config', true),
      };
    }

    const catalog = await loadSchemaCatalog(this.sdk);
    if (epoch !== this.bootEpoch) {
      return {
        ok: false,
        error: this.makeError('GRAPH_CHANGED', 'Active graph changed while saving config', true),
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
          validation.issues.map((issue) => issue.message).join('; '),
          true,
          secrets,
        ),
        issues: validation.issues,
      };
    }

    try {
      const provisioned = await provisionSchemaAndMounts(this.sdk, nextConfig, catalog);
      const configToSave: GraphSharedConfigV2 = {
        ...provisioned.updatedConfig,
        updatedAt: new Date(this.now()).toISOString(),
      };
      const saved = await saveSharedConfig(this.sdk, configToSave, this.configPageUuid ?? undefined);
      const refreshedCatalog = await loadSchemaCatalog(this.sdk);

      if (epoch !== this.bootEpoch) {
        return {
          ok: false,
          error: this.makeError('GRAPH_CHANGED', 'Active graph changed while saving config', true),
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
          error: this.makeError('GRAPH_CHANGED', 'Active graph changed while saving config', true),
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
            error: this.makeError('GRAPH_CHANGED', 'Active graph changed while saving config', true),
          };
        }
      } else if (nextIncludePureFeed !== prevIncludePureFeed) {
        void this.catalogManager.alignIncludePureFeed({
          token: nextToken,
          nextIncludePureFeed,
          onAuthError: this.createCatalogAuthErrorHandler(epoch),
        });
      }

      if (this.lifecycle.status === 'enabled') {
        let nextPollAt: string | null = null;
        if (nextLocalState.autoSyncEnabled) {
          nextPollAt = this.scheduler.scheduleNextPoll(
            nextLocalState.pollIntervalMinutes,
            (trigger) => this.handleScheduledTrigger(trigger),
          );
        } else {
          this.scheduler.clear();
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
      return {
        ok: false,
        error: this.makeError(
          'SAVE_CONFIG_FAILED',
          redactError(error, secrets),
          true,
          secrets,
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
    this.scheduler.clear();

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
    this.coordinator.cancelActiveSync('user');
    this.catalogManager.cancelActiveScan();
    this.scheduler.clear();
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
  }

  closeUiSurface(): void {
    if (this.uiSurface.kind === 'closed') {
      return;
    }
    if (
      this.uiSurface.kind === 'import_picker' &&
      this.catalogManager.getView().freshness.kind !== 'rebuilding'
    ) {
      this.catalogManager.cancelActiveScan();
    }
    this.uiSurface = { kind: 'closed' };
    this.notify();
  }

  async openImportPicker(slashEventUuid?: string): Promise<OpenImportPickerResult> {
    switch (this.lifecycle.status) {
      case 'unsupported_graph':
        return {
          ok: false,
          reason: 'unsupported_graph',
          message: '当前图谱不受支持，Logseq Folio 仅支持 Logseq DB 图谱',
        };
      case 'booting':
      case 'initializing':
        return {
          ok: false,
          reason: 'booting',
          message: 'Logseq Folio 正在初始化中，请稍候重试',
        };
      case 'importing':
        return {
          ok: false,
          reason: 'busy_importing',
          message: '正在导入另一篇文章，请稍候完成',
        };
      case 'disabled': {
        if (this.lifecycle.reason === 'token_invalidated') {
          return {
            ok: false,
            reason: 'token_invalidated',
            message: 'Readwise Access Token 已失效，请打开设置面板重新验证 Token',
          };
        }
        if (this.lifecycle.reason === 'invalid_config') {
          return {
            ok: false,
            reason: 'invalid_config',
            message: '图谱共享配置异常，请打开设置面板修复配置',
          };
        }
        return {
          ok: false,
          reason: 'not_initialized',
          message: '请先打开 Logseq Folio 设置面板完成初始化并配置 Readwise Token',
        };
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
      return {
        ok: false,
        reason: 'not_initialized',
        message: '请先打开 Logseq Folio 设置面板完成初始化并配置 Readwise Token',
      };
    }

    const epoch = this.bootEpoch;
    const editorContext = await captureEditorContext(this.sdk, slashEventUuid);
    if (
      epoch !== this.bootEpoch ||
      (this.lifecycle.status !== 'enabled' && this.lifecycle.status !== 'syncing') ||
      this.graphConfig === null ||
      this.localState === null
    ) {
      return {
        ok: false,
        reason: 'booting',
        message: '图谱状态已变化，请重新触发命令',
      };
    }

    this.uiSurface = { kind: 'import_picker', editorContext };
    this.notify();

    void this.catalogManager.ensureFreshForPicker({
      token: this.localState.readwiseAccessToken,
      includePureFeed: this.graphConfig.sources.readwiseReader.importRules.includePureFeed,
      onAuthError: this.createCatalogAuthErrorHandler(epoch),
    });

    return { ok: true };
  }

  async loadLocalAnchoredReferences(): Promise<ReadonlyMap<string, ReferencePageIdentity>> {
    return loadAnchoredReferenceIndex(this.sdk);
  }

  async confirmImport(remoteDocId: string, titleHint?: string): Promise<ConfirmImportResult> {
    if (this.lifecycle.status === 'importing') {
      return {
        ok: false,
        kind: 'unavailable',
        message: '正在导入另一篇文章，请稍候完成',
      };
    }
    if (
      (this.lifecycle.status !== 'enabled' && this.lifecycle.status !== 'syncing') ||
      this.graphKey === null ||
      this.graphConfig === null ||
      this.localState === null ||
      this.localState.readwiseAccessToken.trim().length === 0
    ) {
      return {
        ok: false,
        kind: 'unavailable',
        message: '插件尚未就绪，请先在设置面板完成初始化',
      };
    }

    const epoch = this.bootEpoch;
    const configPageUuid = this.configPageUuid;
    const localStateAtStart = this.localState;
    const token = localStateAtStart.readwiseAccessToken;
    const editorContext =
      this.uiSurface.kind === 'import_picker' ? this.uiSurface.editorContext : null;
    const catalogTitle = this.catalogManager
      .getView()
      .entries.find((entry) => entry.remoteDocId === remoteDocId)?.title;
    const resolvedTitleHint =
      titleHint !== undefined && titleHint.trim().length > 0
        ? titleHint.trim()
        : (catalogTitle ?? remoteDocId);

    controllerRunSequence += 1;
    const importId = `import-${this.now().toString(36)}-${controllerRunSequence.toString(36)}`;

    this.catalogManager.cancelActiveScan();
    const coordinator = this.coordinator;

    try {
      return await coordinator.runImport<ConfirmImportResult>({
        importId,
        remoteDocId,
        task: async (signal) => {
          if (epoch !== this.bootEpoch) {
            return {
              ok: false,
              kind: 'cancelled',
              message: '图谱已切换，导入已取消',
            };
          }
          if (this.lifecycle.status !== 'enabled') {
            if (this.lifecycle.status === 'disabled' && this.lifecycle.reason === 'token_invalidated') {
              return {
                ok: false,
                kind: 'token_invalidated',
                message: this.lifecycle.lastError?.message ?? 'Readwise Access Token 已失效',
                ...(this.lifecycle.lastError ? { error: this.lifecycle.lastError } : {}),
              };
            }
            return {
              ok: false,
              kind: 'unavailable',
              message: '插件状态已变化，无法继续导入',
            };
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

          const outcome = await executeImportRun({
            sdk: this.sdk,
            readerClient: this.readerClient,
            catalogManager: this.catalogManager,
            token,
            remoteDocId,
            signal,
            now: this.now,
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
            return {
              ok: false,
              kind: 'cancelled',
              message: '图谱已切换，导入已取消',
            };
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

              const insertOutcome = await insertReferenceAtCapturedEditor(
                this.sdk,
                outcome.page,
                editorContext,
                this.settleInsert ? { settle: this.settleInsert } : undefined,
              );

              if (epoch !== this.bootEpoch) {
                return {
                  ok: false,
                  kind: 'cancelled',
                  message: '图谱已切换，导入已取消',
                };
              }

              if (!insertOutcome.ok && typeof this.sdk.UI?.showMsg === 'function') {
                await Promise.resolve(this.sdk.UI.showMsg(insertOutcome.message, 'warning')).catch(
                  () => undefined,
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
              await this.applyJobTerminalFailure(outcome, epoch, configPageUuid, localStateAtStart);
              return {
                ok: false,
                kind: outcome.kind,
                message:
                  outcome.kind === 'unsupported_graph' ? outcome.reason : outcome.error.message,
                ...(outcome.kind !== 'unsupported_graph' ? { error: outcome.error } : {}),
              };
            }

            case 'not_found': {
              this.dispatch({
                type: 'IMPORT_COMPLETED',
                nextPollAt: this.scheduler.getNextPollAt(),
              });
              return {
                ok: false,
                kind: 'not_found',
                message: '该文章在 Readwise Reader 中已不存在，已从本地目录缓存移除',
              };
            }

            case 'transient_error': {
              this.dispatch({
                type: 'IMPORT_COMPLETED',
                nextPollAt: this.scheduler.getNextPollAt(),
              });
              return {
                ok: false,
                kind: 'transient_error',
                message: outcome.error.message,
                error: outcome.error,
              };
            }

            case 'cancelled': {
              this.dispatch({
                type: 'IMPORT_COMPLETED',
                nextPollAt: this.scheduler.getNextPollAt(),
              });
              return {
                ok: false,
                kind: 'cancelled',
                message: '导入已取消',
              };
            }
          }
        },
        onResumeSync: (trigger) => {
          if (epoch === this.bootEpoch && this.lifecycle.status === 'enabled') {
            void this.triggerSync(trigger);
          }
        },
      });
    } catch (error) {
      if (error instanceof ImportAlreadyActiveError) {
        return {
          ok: false,
          kind: 'unavailable',
          message: '正在导入另一篇文章，请稍候完成',
        };
      }
      if (error instanceof ReaderAbortError) {
        return {
          ok: false,
          kind: 'cancelled',
          message: '图谱已切换，导入已取消',
        };
      }
      const secrets = buildTokenSecrets(token);
      const userError = this.makeError(
        'IMPORT_UNEXPECTED_ERROR',
        redactError(error, secrets),
        true,
        secrets,
      );
      if (epoch === this.bootEpoch && this.getSnapshot().lifecycle.status === 'importing') {
        this.dispatch({
          type: 'IMPORT_COMPLETED',
          nextPollAt: this.scheduler.getNextPollAt(),
        });
      }
      return {
        ok: false,
        kind: 'transient_error',
        message: userError.message,
        error: userError,
      };
    }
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
    await this.catalogManager.rebuildFull({
      token: this.localState.readwiseAccessToken,
      includePureFeed: this.graphConfig.sources.readwiseReader.importRules.includePureFeed,
      onAuthError: this.createCatalogAuthErrorHandler(epoch),
    });
  }

  triggerSync(trigger: SyncTrigger = 'manual'): Promise<SyncExecutionOutcome | null> {
    const coordState = this.coordinator.getState();
    if (coordState.kind === 'running_sync' && this.activeSyncPromise !== null) {
      return this.activeSyncPromise;
    }
    if (coordState.kind === 'preempting_sync' || coordState.kind === 'running_import') {
      if (this.graphKey === null || this.localState === null) {
        return Promise.resolve(null);
      }
      return this.coordinator
        .runSync('deferred', trigger, async () => 'completed')
        .then(() => null);
    }

    if (
      this.lifecycle.status !== 'enabled' ||
      this.graphKey === null ||
      this.localState === null
    ) {
      this.scheduler.clear();
      return Promise.resolve(null);
    }

    const configPageUuid = this.configPageUuid;
    const epoch = this.bootEpoch;
    const localStateAtStart = this.localState;
    const coordinator = this.coordinator;

    this.scheduler.clear();

    controllerRunSequence += 1;
    const startedAtMs = this.now();
    const runId = `sync-${startedAtMs.toString(36)}-${controllerRunSequence.toString(36)}`;

    let capturedOutcome: SyncExecutionOutcome | null = null;

    const syncPromise = coordinator
      .runSync(runId, trigger, async (control): Promise<SyncSettlement> => {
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

        const outcome = await executeSyncRun({
          sdk: this.sdk,
          readerClient: this.readerClient,
          localState: localStateAtStart,
          trigger,
          runId,
          control,
          now: this.now,
          onProgress: (progress) => {
            if (epoch !== this.bootEpoch) {
              return;
            }
            this.dispatch({
              type: 'SYNC_PROGRESS',
              ...progress,
            });
          },
        });
        capturedOutcome = outcome;

        if (outcome.kind === 'completed' && outcome.catalogIngest && epoch === this.bootEpoch) {
          await this.tryIngestCatalogFromSync(
            outcome.catalogIngest,
            localStateAtStart.readwiseAccessToken,
          );
        }

        if (epoch !== this.bootEpoch || this.lifecycle.status !== 'syncing') {
          return outcome.kind === 'completed' && outcome.preempted ? 'preempted' : 'cancelled';
        }
        if (outcome.kind === 'completed' && outcome.report.runId !== runId) {
          return 'cancelled';
        }

        switch (outcome.kind) {
          case 'token_invalidated':
          case 'config_missing':
          case 'invalid_config':
          case 'unsupported_graph': {
            await this.applyJobTerminalFailure(outcome, epoch, configPageUuid, localStateAtStart);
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
              await this.tryPersistGraphLocalState(configPageUuid, nextLocalState);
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
              nextPollAt = this.scheduler.scheduleNextPoll(
                nextLocalState.pollIntervalMinutes,
                (nextTrigger) => this.handleScheduledTrigger(nextTrigger),
              );
            } else {
              this.scheduler.clear();
            }

            this.dispatch({
              type: 'SYNC_COMPLETED',
              report: outcome.report,
              nextPollAt,
            });
            return outcome.report.status === 'cancelled' ? 'cancelled' : 'completed';
          }
        }
      })
      .then(() => capturedOutcome)
      .finally(() => {
        if (this.activeSyncPromise === syncPromise) {
          this.activeSyncPromise = null;
        }
      });

    this.activeSyncPromise = syncPromise;
    return syncPromise;
  }

  cancelSync(): boolean {
    return this.coordinator.cancelActiveSync('user');
  }

  async handleGraphChanged(): Promise<ControllerSnapshot> {
    this.coordinator.abortAll('graph_changed');
    this.coordinator = new GraphTaskCoordinator();
    this.catalogManager.unbindGraph();
    this.scheduler.clear();
    this.activeSyncPromise = null;
    this.uiSurface = { kind: 'closed' };
    this.dispatch({ type: 'GRAPH_CHANGED', graphKey: null });
    return await this.boot();
  }

  dispose(): void {
    this.bootEpoch += 1;
    this.coordinator.abortAll('dispose');
    this.scheduler.clear();
    this.activeSyncPromise = null;
    this.uiSurface = { kind: 'closed' };
    this.unsubscribeCatalog();
    this.catalogManager.unbindGraph();
    this.listeners.clear();
  }
}
