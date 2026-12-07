import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import type { GraphSharedConfigV1 } from '../config/graph-config';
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
  SyncReport,
  SyncTrigger,
  UserFacingError,
} from '../domain/types';
import { loadSharedConfig, saveSharedConfig } from '../logseq/config-page-repo';
import { checkDbGraph, getCurrentGraphKey } from '../logseq/db-guard';
import { provisionSchemaAndMounts } from '../logseq/schema-manager';
import { loadSchemaCatalog } from '../logseq/snapshot-loader';
import { ReaderAuthError, ReaderHttpClient } from '../reader/http-client';
import { createInitialLifecycleState, reduceLifecycleState, type LifecycleEvent } from './fsm';
import { SyncScheduler, type ScheduledSyncTrigger } from './scheduler';
import { SyncRunner, type SyncExecutionOutcome } from './sync-runner';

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

export interface ControllerSnapshot {
  readonly lifecycle: PluginLifecycleState;
  readonly graphKey: string | null;
  readonly graphConfig: GraphSharedConfigV1 | null;
  readonly configPageUuid: string | null;
  readonly localState: PerGraphLocalState | null;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly lastReport: SyncReport | null;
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
      readonly config: GraphSharedConfigV1;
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
      readonly config: GraphSharedConfigV1;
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
  readonly syncRunner?: SyncRunner;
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

function buildTokenSecrets(token: string): readonly string[] {
  const trimmed = token.trim();
  const secrets: string[] = [];
  if (token.length > 0) {
    secrets.push(token);
  }
  if (trimmed.length > 0 && trimmed !== token) {
    secrets.push(trimmed);
  }
  return secrets;
}

let controllerRunSequence = 0;

export class PluginController {
  private readonly sdk: ILSPluginUser;
  private readonly readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'>;
  private readonly settingsAdapter: LocalSettingsAdapter;
  private readonly scheduler: SyncScheduler;
  private readonly syncRunner: SyncRunner;
  private readonly now: () => number;
  private readonly listeners = new Set<ControllerListener>();

  private lifecycle: PluginLifecycleState = createInitialLifecycleState();
  private graphKey: string | null = null;
  private graphConfig: GraphSharedConfigV1 | null = null;
  private configPageUuid: string | null = null;
  private localState: PerGraphLocalState | null = null;
  private schemaCatalog: GraphSchemaCatalog | null = null;
  private lastReport: SyncReport | null = null;
  private bootEpoch = 0;
  private activeSyncPromise: Promise<SyncExecutionOutcome> | null = null;

  constructor(options: PluginControllerOptions) {
    this.sdk = options.sdk;
    this.readerClient = options.readerClient ?? new ReaderHttpClient();
    this.settingsAdapter = options.settingsAdapter ?? createLogseqSettingsAdapter(options.sdk);
    this.scheduler = options.scheduler ?? new SyncScheduler();
    this.syncRunner = options.syncRunner ?? new SyncRunner();
    this.now = options.now ?? (() => Date.now());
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

  private async handleScheduledTrigger(trigger: ScheduledSyncTrigger): Promise<void> {
    if (this.lifecycle.status !== 'enabled') {
      this.scheduler.clear();
      return;
    }
    await this.triggerSync(trigger);
  }

  async boot(): Promise<ControllerSnapshot> {
    this.bootEpoch += 1;
    const epoch = this.bootEpoch;
    this.scheduler.clear();
    this.activeSyncPromise = null;
    this.graphKey = null;
    this.graphConfig = null;
    this.configPageUuid = null;
    this.localState = null;
    this.schemaCatalog = null;
    this.lastReport = null;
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
    draftConfig: GraphSharedConfigV1,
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
      const configToSave: GraphSharedConfigV1 = {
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
    nextConfig: GraphSharedConfigV1,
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
    const nextToken =
      localPrefs?.readwiseAccessToken !== undefined
        ? localPrefs.readwiseAccessToken.trim()
        : this.localState.readwiseAccessToken;
    const secrets = buildTokenSecrets(nextToken);

    if (
      localPrefs?.readwiseAccessToken !== undefined &&
      nextToken !== this.localState.readwiseAccessToken
    ) {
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
      const configToSave: GraphSharedConfigV1 = {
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
      (this.lifecycle.status !== 'enabled' && this.lifecycle.status !== 'syncing')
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
    this.syncRunner.cancel();
    this.scheduler.clear();
    this.activeSyncPromise = null;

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

  triggerSync(trigger: SyncTrigger = 'manual'): Promise<SyncExecutionOutcome | null> {
    if (this.activeSyncPromise !== null) {
      return this.activeSyncPromise;
    }

    if (
      this.lifecycle.status !== 'enabled' ||
      this.graphKey === null ||
      this.localState === null
    ) {
      this.scheduler.clear();
      return Promise.resolve(null);
    }

    const graphKey = this.graphKey;
    const configPageUuid = this.configPageUuid;
    const epoch = this.bootEpoch;
    const localStateAtStart = this.localState;

    this.scheduler.clear();

    controllerRunSequence += 1;
    const startedAtMs = this.now();
    const runId = `sync-${startedAtMs.toString(36)}-${controllerRunSequence.toString(36)}`;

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

    const syncPromise = this.syncRunner
      .run({
        sdk: this.sdk,
        readerClient: this.readerClient,
        localState: localStateAtStart,
        trigger,
        runId,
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
      })
      .then(async (outcome) => {
        if (this.activeSyncPromise === syncPromise) {
          this.activeSyncPromise = null;
        }
        if (epoch !== this.bootEpoch || this.lifecycle.status !== 'syncing') {
          return outcome;
        }
        if (outcome.kind === 'completed' && outcome.report.runId !== runId) {
          return outcome;
        }

        switch (outcome.kind) {
          case 'token_invalidated': {
            this.scheduler.clear();
            const disabledLocal: PerGraphLocalState = {
              ...(this.localState ?? localStateAtStart),
              enabled: false,
            };
            this.localState = disabledLocal;
            if (configPageUuid !== null) {
              await this.tryPersistGraphLocalState(configPageUuid, disabledLocal);
              if (epoch !== this.bootEpoch) {
                return outcome;
              }
            }
            this.dispatch({ type: 'SYNC_TOKEN_INVALIDATED', error: outcome.error });
            break;
          }

          case 'config_missing': {
            this.scheduler.clear();
            this.graphConfig = null;
            this.configPageUuid = null;
            this.localState = createDefaultGraphLocalState('fresh_init');
            if (configPageUuid !== null) {
              await this.tryRemoveGraphLocalState(
                configPageUuid,
                localStateAtStart.readwiseAccessToken,
              );
              if (epoch !== this.bootEpoch) {
                return outcome;
              }
            }
            this.dispatch({ type: 'SYNC_CONFIG_MISSING', error: outcome.error });
            break;
          }

          case 'invalid_config': {
            this.scheduler.clear();
            const disabledLocal: PerGraphLocalState = {
              ...(this.localState ?? localStateAtStart),
              enabled: false,
            };
            this.localState = disabledLocal;
            if (configPageUuid !== null) {
              await this.tryPersistGraphLocalState(configPageUuid, disabledLocal);
              if (epoch !== this.bootEpoch) {
                return outcome;
              }
            }
            this.dispatch({ type: 'SYNC_INVALID_CONFIG', error: outcome.error });
            break;
          }

          case 'unsupported_graph': {
            this.scheduler.clear();
            this.dispatch({
              type: 'GRAPH_UNSUPPORTED',
              graphKey,
              reason: outcome.reason,
            });
            break;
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
                return outcome;
              }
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
            break;
          }
        }

        return outcome;
      });

    this.activeSyncPromise = syncPromise;
    return syncPromise;
  }

  cancelSync(): boolean {
    return this.syncRunner.cancel();
  }

  async handleGraphChanged(): Promise<ControllerSnapshot> {
    this.syncRunner.cancel();
    this.scheduler.clear();
    this.activeSyncPromise = null;
    this.dispatch({ type: 'GRAPH_CHANGED', graphKey: null });
    return await this.boot();
  }

  dispose(): void {
    this.bootEpoch += 1;
    this.syncRunner.cancel();
    this.scheduler.clear();
    this.activeSyncPromise = null;
    this.listeners.clear();
  }
}
