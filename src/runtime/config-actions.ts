import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import type {
  GraphSharedConfigV3,
  ReadwiseAdmissionRules,
  ReadwiseImportRules,
  ZoteroAdmissionRules,
} from '../config/graph-config';
import {
  DEFAULT_STARTUP_DELAY_SECONDS,
  MIN_POLL_INTERVAL_MINUTES,
  type PerGraphLocalState,
} from '../config/local-config';
import { validateAndResolveConfig, type ValidationIssue } from '../config/validator';
import { redactError } from '../dev/redact';
import type { GraphSchemaCatalog, SourceId, UserFacingError } from '../domain/types';
import { SOURCE_ERROR_CODES, type ErrorDescriptor } from '../i18n/descriptors';
import type { SupportedLocale } from '../i18n/locale';
import { saveSharedConfig } from '../logseq/config-page-repo';
import type { LogseqSdk } from '../logseq/logseq-sdk';
import { provisionSchemaAndMounts } from '../logseq/schema-manager';
import { loadSchemaCatalog } from '../logseq/snapshot-loader';
import {
  SourceAuthError,
  type SourceAdapter,
  type SourceCredentials,
  type VerifyCredentialsResult,
} from '../sources/types';
import { buildTokenSecrets, mapSourceAuthDescriptor } from './write-session';

export interface SaveReadwiseSourceSettingsInput {
  readonly token?: string;
  readonly autoSyncEnabled?: boolean;
  readonly pollIntervalMinutes?: number;
  readonly startupDelaySeconds?: number;
  readonly admission?: ReadwiseAdmissionRules;
  readonly importRules?: ReadwiseImportRules;
}

export interface SaveZoteroSourceSettingsInput {
  readonly token?: string;
  readonly autoSyncEnabled?: boolean;
  readonly pollIntervalMinutes?: number;
  readonly startupDelaySeconds?: number;
  readonly admission?: ZoteroAdmissionRules;
}

export type SaveSourceSettingsInput =
  | SaveReadwiseSourceSettingsInput
  | SaveZoteroSourceSettingsInput;

export type SaveSchemaResult =
  | {
      readonly ok: true;
      readonly config: GraphSharedConfigV3;
      readonly configPageUuid: string;
    }
  | {
      readonly ok: false;
      readonly error: UserFacingError;
      readonly issues?: readonly ValidationIssue[];
    };

export type SaveSourceSettingsResult =
  | {
      readonly ok: true;
      readonly sourceId: SourceId;
      readonly config: GraphSharedConfigV3;
      readonly localState: PerGraphLocalState;
      readonly verified: VerifyCredentialsResult | null;
    }
  | {
      readonly ok: false;
      readonly sourceId: SourceId;
      readonly error: UserFacingError;
    };

export type SourceCredentialTestResult =
  | VerifyCredentialsResult
  | {
      readonly ok: false;
      readonly code?: string;
      readonly message: string;
      readonly error?: UserFacingError;
    };

export type MakeUserErrorFn = (
  code: string,
  descriptor: ErrorDescriptor,
  recoverable: boolean,
  nowMs: number,
  secrets?: readonly string[],
  rawDetail?: string,
) => UserFacingError;

export function clampPollIntervalMinutes(minutes: number): number {
  if (!Number.isFinite(minutes)) {
    return MIN_POLL_INTERVAL_MINUTES;
  }
  return Math.max(MIN_POLL_INTERVAL_MINUTES, Math.floor(minutes));
}

export function clampStartupDelaySeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) {
    return DEFAULT_STARTUP_DELAY_SECONDS;
  }
  return Math.max(0, Math.floor(seconds));
}

export interface SchemaSavePipelineParams {
  readonly mode: 'initialize' | 'save_config';
  readonly draftConfig: GraphSharedConfigV3;
  readonly existingConfigPageUuid: string | null;
  readonly locale: SupportedLocale;
  readonly onSchemaCatalogLoaded: (catalog: GraphSchemaCatalog) => void;
  readonly makeError: MakeUserErrorFn;
}

export type SchemaSavePipelineResult =
  | {
      readonly ok: true;
      readonly config: GraphSharedConfigV3;
      readonly configPageUuid: string;
      readonly schemaCatalog: GraphSchemaCatalog;
    }
  | {
      readonly ok: false;
      readonly stage: 'validation' | 'provision';
      readonly error: UserFacingError;
      readonly issues?: readonly ValidationIssue[];
    };

export function executeSchemaSavePipeline(
  params: SchemaSavePipelineParams,
): Effect.Effect<SchemaSavePipelineResult, never, LogseqSdk> {
  return Effect.gen(function* () {
    const provisionFailure = (error: unknown): Effect.Effect<SchemaSavePipelineResult> =>
      Effect.map(Clock.currentTimeMillis, (nowMs) => {
        const detail = redactError(error);
        return {
          ok: false as const,
          stage: 'provision' as const,
          error: params.makeError(
            params.mode === 'initialize' ? 'INIT_PROVISION_FAILED' : 'SAVE_CONFIG_FAILED',
            { kind: 'raw', detail },
            true,
            nowMs,
            [],
            detail,
          ),
        };
      });

    const catalogExit = yield* Effect.exit(loadSchemaCatalog());
    if (Exit.isFailure(catalogExit)) {
      if (Exit.hasInterrupts(catalogExit)) {
        return yield* Effect.interrupt;
      }
      return yield* provisionFailure(Cause.squash(catalogExit.cause));
    }

    const catalog = catalogExit.value;
    params.onSchemaCatalogLoaded(catalog);

    const validation = validateAndResolveConfig(params.draftConfig, catalog, {
      allowPendingDefaults: true,
      allowMultiClassFallback: false,
    });
    if (!validation.ok) {
      const nowMs = yield* Clock.currentTimeMillis;
      return {
        ok: false as const,
        stage: 'validation' as const,
        error: params.makeError(
          'INVALID_CONFIG_BINDINGS',
          { kind: 'config_bindings_invalid', issues: validation.issues },
          true,
          nowMs,
        ),
        issues: validation.issues,
      };
    }

    const provisionExit = yield* Effect.exit(
      Effect.gen(function* () {
        const provisioned = yield* provisionSchemaAndMounts(params.draftConfig, catalog);
        const nowMs = yield* Clock.currentTimeMillis;
        const configToSave: GraphSharedConfigV3 = {
          ...provisioned.updatedConfig,
          updatedAt: new Date(nowMs).toISOString(),
        };
        const saved = yield* saveSharedConfig(
          configToSave,
          params.existingConfigPageUuid ?? undefined,
          { locale: params.locale },
        );
        const refreshedCatalog = yield* loadSchemaCatalog();
        return {
          config: configToSave,
          configPageUuid: saved.pageUuid,
          schemaCatalog: refreshedCatalog,
        };
      }),
    );

    if (Exit.isFailure(provisionExit)) {
      if (Exit.hasInterrupts(provisionExit)) {
        return yield* Effect.interrupt;
      }
      return yield* provisionFailure(Cause.squash(provisionExit.cause));
    }

    return {
      ok: true as const,
      ...provisionExit.value,
    };
  });
}

export interface SourceSavePersistResult {
  readonly config: GraphSharedConfigV3;
  readonly localState: PerGraphLocalState;
}

export interface SourceSavePipelineParams {
  readonly sourceId: SourceId;
  readonly sourceAdapter: Pick<SourceAdapter, 'verifyCredentials'> | undefined;
  readonly verifyCredentials: boolean;
  readonly credentials: SourceCredentials;
  readonly persist: (
    verified: VerifyCredentialsResult | null,
  ) => Effect.Effect<SourceSavePersistResult, unknown, LogseqSdk>;
  readonly makeError: MakeUserErrorFn;
}

export type SourceSavePipelineResult =
  | {
      readonly ok: true;
      readonly config: GraphSharedConfigV3;
      readonly localState: PerGraphLocalState;
      readonly verified: VerifyCredentialsResult | null;
    }
  | {
      readonly ok: false;
      readonly stage: 'auth' | 'persist';
      readonly isAuthFailure: boolean;
      readonly error: UserFacingError;
    };

export function executeSourceSavePipeline(
  params: SourceSavePipelineParams,
): Effect.Effect<SourceSavePipelineResult, never, LogseqSdk> {
  return Effect.gen(function* () {
    const secrets = buildTokenSecrets(params.credentials.token);
    let verified: VerifyCredentialsResult | null = null;

    if (params.verifyCredentials) {
      if (!params.sourceAdapter) {
        const nowMs = yield* Clock.currentTimeMillis;
        return {
          ok: false as const,
          stage: 'auth' as const,
          isAuthFailure: false,
          error: params.makeError(
            SOURCE_ERROR_CODES.sourceNotConfigured,
            { kind: 'source_not_configured', sourceId: params.sourceId },
            true,
            nowMs,
            secrets,
          ),
        };
      }

      const authExit = yield* Effect.exit(
        params.sourceAdapter.verifyCredentials(params.credentials),
      );
      if (Exit.isFailure(authExit)) {
        if (Exit.hasInterrupts(authExit)) {
          return yield* Effect.interrupt;
        }
        const error = Cause.squash(authExit.cause);
        const isAuthFailure = error instanceof SourceAuthError;
        const detail = redactError(error, secrets);
        const nowMs = yield* Clock.currentTimeMillis;
        return {
          ok: false as const,
          stage: 'auth' as const,
          isAuthFailure,
          error: params.makeError(
            isAuthFailure ? error.code : 'TOKEN_VERIFY_FAILED',
            isAuthFailure
              ? mapSourceAuthDescriptor(params.sourceId, error)
              : { kind: 'raw', detail },
            true,
            nowMs,
            secrets,
            detail,
          ),
        };
      }
      verified = authExit.value;
    }

    const persistExit = yield* Effect.exit(params.persist(verified));
    if (Exit.isFailure(persistExit)) {
      if (Exit.hasInterrupts(persistExit)) {
        return yield* Effect.interrupt;
      }
      const error = Cause.squash(persistExit.cause);
      const detail = redactError(error, secrets);
      const nowMs = yield* Clock.currentTimeMillis;
      return {
        ok: false as const,
        stage: 'persist' as const,
        isAuthFailure: false,
        error: params.makeError(
          'SAVE_SOURCE_SETTINGS_FAILED',
          { kind: 'raw', detail },
          true,
          nowMs,
          secrets,
          detail,
        ),
      };
    }

    return {
      ok: true as const,
      config: persistExit.value.config,
      localState: persistExit.value.localState,
      verified,
    };
  });
}
