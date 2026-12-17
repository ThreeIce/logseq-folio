import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import type { GraphSharedConfigV2 } from '../config/graph-config';
import {
  DEFAULT_STARTUP_DELAY_SECONDS,
  MIN_POLL_INTERVAL_MINUTES,
  type PerGraphLocalState,
} from '../config/local-config';
import { validateAndResolveConfig, type ValidationIssue } from '../config/validator';
import { redactError } from '../dev/redact';
import type { GraphSchemaCatalog, UserFacingError } from '../domain/types';
import type { ErrorDescriptor } from '../i18n/descriptors';
import type { SupportedLocale } from '../i18n/locale';
import { saveSharedConfig } from '../logseq/config-page-repo';
import type { LogseqSdk } from '../logseq/logseq-sdk';
import { provisionSchemaAndMounts } from '../logseq/schema-manager';
import { loadSchemaCatalog } from '../logseq/snapshot-loader';
import { SourceAuthError, type SourceAdapter } from '../sources/types';
import { buildTokenSecrets } from './write-session';

export interface LocalPrefsInput {
  readonly readwiseAccessToken: string;
  readonly autoSyncEnabled?: boolean;
  readonly pollIntervalMinutes: number;
  readonly startupDelaySeconds?: number;
}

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

export interface ConfigSavePipelineParams {
  readonly mode: 'initialize' | 'save_config';
  readonly sourceAdapter: Pick<SourceAdapter, 'verifyCredentials'>;
  readonly draftConfig: GraphSharedConfigV2;
  readonly verifyToken: boolean;
  readonly nextToken: string;
  readonly existingConfigPageUuid: string | null;
  readonly locale: SupportedLocale;
  readonly nextLocalState: PerGraphLocalState;
  readonly persistLocalState: (
    configPageUuid: string,
    nextState: PerGraphLocalState,
  ) => Effect.Effect<void, unknown>;
  readonly onSchemaCatalogLoaded: (catalog: GraphSchemaCatalog) => void;
  readonly makeError: (
    code: string,
    descriptor: ErrorDescriptor,
    recoverable: boolean,
    nowMs: number,
    secrets?: readonly string[],
    rawDetail?: string,
  ) => UserFacingError;
}

export type ConfigSavePipelineResult =
  | {
      readonly ok: true;
      readonly config: GraphSharedConfigV2;
      readonly configPageUuid: string;
      readonly localState: PerGraphLocalState;
      readonly schemaCatalog: GraphSchemaCatalog;
    }
  | {
      readonly ok: false;
      readonly stage: 'auth' | 'validation' | 'provision';
      readonly isAuthFailure: boolean;
      readonly error: UserFacingError;
      readonly issues?: readonly ValidationIssue[];
    };

export function executeConfigSavePipeline(
  params: ConfigSavePipelineParams,
): Effect.Effect<ConfigSavePipelineResult, never, LogseqSdk> {
  return Effect.gen(function* () {
    const secrets = buildTokenSecrets(params.nextToken);

    if (params.verifyToken) {
      const authExit = yield* Effect.exit(
        params.sourceAdapter.verifyCredentials({ token: params.nextToken }),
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
            isAuthFailure ? { kind: 'token_invalid' } : { kind: 'raw', detail },
            true,
            nowMs,
            secrets,
            detail,
          ),
        };
      }
    }

    const provisionFailure = (error: unknown): Effect.Effect<ConfigSavePipelineResult> =>
      Effect.map(Clock.currentTimeMillis, (nowMs) => {
        const detail = redactError(error, secrets);
        return {
          ok: false as const,
          stage: 'provision' as const,
          isAuthFailure: false,
          error: params.makeError(
            params.mode === 'initialize' ? 'INIT_PROVISION_FAILED' : 'SAVE_CONFIG_FAILED',
            { kind: 'raw', detail },
            true,
            nowMs,
            secrets,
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
        isAuthFailure: false,
        error: params.makeError(
          'INVALID_CONFIG_BINDINGS',
          { kind: 'config_bindings_invalid', issues: validation.issues },
          true,
          nowMs,
          secrets,
        ),
        issues: validation.issues,
      };
    }

    const provisionExit = yield* Effect.exit(
      Effect.gen(function* () {
        const provisioned = yield* provisionSchemaAndMounts(params.draftConfig, catalog);
        const nowMs = yield* Clock.currentTimeMillis;
        const configToSave: GraphSharedConfigV2 = {
          ...provisioned.updatedConfig,
          updatedAt: new Date(nowMs).toISOString(),
        };
        const saved = yield* saveSharedConfig(
          configToSave,
          params.existingConfigPageUuid ?? undefined,
          { locale: params.locale },
        );
        const refreshedCatalog = yield* loadSchemaCatalog();
        yield* params.persistLocalState(saved.pageUuid, params.nextLocalState);
        return {
          config: configToSave,
          configPageUuid: saved.pageUuid,
          localState: params.nextLocalState,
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
