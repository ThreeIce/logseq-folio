import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import { evaluateSharedSchemaReadiness } from '../config/validator';
import { redactError } from '../dev/redact';
import type { GraphSchemaCatalog, UserFacingError } from '../domain/types';
import { SOURCE_ERROR_CODES } from '../i18n/descriptors';
import { loadSharedConfig } from '../logseq/config-page-repo';
import {
  executeLegacySchemaCleanupMutations,
  loadLegacySchemaReferenceData,
  type LegacySchemaReferenceData,
} from '../logseq/legacy-zotero-repo';
import { checkDbGraph, type LogseqSdk } from '../logseq/logseq-sdk';
import { loadSchemaCatalog } from '../logseq/snapshot-loader';
import {
  auditLegacySchemaReferences,
  collectLegacySchemaEntities,
  type LegacySchemaAuditResult,
  type LegacySchemaCleanupMode,
  type LegacySchemaCleanupReport,
} from '../migration/legacy-schema-audit';
import { collectProtectedLegacySchema } from '../migration/protected-legacy-schema';
import type { ExclusiveOpControl } from './write-lane';
import { createRedactedUserError, type GraphJobTerminalFailure } from './write-session';

export interface AuditLegacyZoteroSchemaParams {
  readonly secrets?: readonly string[];
}

export type AuditLegacyZoteroSchemaOutcome =
  | {
      readonly ok: true;
      readonly result: LegacySchemaAuditResult;
      readonly schema: GraphSchemaCatalog;
      readonly referenceData: LegacySchemaReferenceData;
    }
  | {
      readonly ok: false;
      readonly failure: Exclude<GraphJobTerminalFailure, { readonly kind: 'token_invalidated' }>;
    }
  | {
      readonly ok: false;
      readonly error: UserFacingError;
    };

export interface ExecuteLegacyZoteroSchemaCleanupParams {
  readonly mode: LegacySchemaCleanupMode;
  readonly runId?: string;
  readonly control?: ExclusiveOpControl;
  readonly secrets?: readonly string[];
}

export type ExecuteLegacyZoteroSchemaCleanupOutcome =
  | {
      readonly kind: 'completed';
      readonly report: LegacySchemaCleanupReport;
      readonly refreshedSchema: GraphSchemaCatalog | null;
    }
  | Exclude<GraphJobTerminalFailure, { readonly kind: 'token_invalidated' }>;

let cleanupSequence = 0;

function generateCleanupRunId(nowMs: number): string {
  cleanupSequence += 1;
  return `legacy-cleanup-${nowMs.toString(36)}-${cleanupSequence.toString(36)}`;
}

function loadAndAuditLiveGraph(
  secrets: readonly string[],
  errorCode: string,
): Effect.Effect<AuditLegacyZoteroSchemaOutcome, never, LogseqSdk> {
  return Effect.gen(function* () {
    const outcome = yield* Effect.result(
      Effect.gen(function* () {
        const isDb = yield* checkDbGraph();
        if (!isDb) {
          return {
            ok: false as const,
            failure: {
              kind: 'unsupported_graph' as const,
              reason: 'not_db_graph' as const,
            },
          };
        }

        const loadedConfig = yield* loadSharedConfig();
        if (loadedConfig === null) {
          const nowMs = yield* Clock.currentTimeMillis;
          return {
            ok: false as const,
            failure: {
              kind: 'config_missing' as const,
              error: createRedactedUserError(
                'CONFIG_PAGE_MISSING',
                { kind: 'config_missing' },
                true,
                nowMs,
                secrets,
              ),
            },
          };
        }

        if (loadedConfig.error !== undefined || !loadedConfig.config) {
          const nowMs = yield* Clock.currentTimeMillis;
          return {
            ok: false as const,
            failure: {
              kind: 'invalid_config' as const,
              configPageUuid: loadedConfig.pageUuid,
              error: createRedactedUserError(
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
                secrets,
                loadedConfig.error,
              ),
            },
          };
        }

        const sharedConfig = loadedConfig.config;
        const schema = yield* loadSchemaCatalog();

        const sharedReadiness = evaluateSharedSchemaReadiness(sharedConfig, schema);
        if (!sharedReadiness.ready) {
          const nowMs = yield* Clock.currentTimeMillis;
          const unconfiguredOnly = sharedReadiness.issues.length === 0;
          return {
            ok: false as const,
            failure: {
              kind: 'invalid_config' as const,
              configPageUuid: loadedConfig.pageUuid,
              schemaCatalog: schema,
              graphConfig: sharedConfig,
              ...(unconfiguredOnly ? { unconfiguredOnly: true } : {}),
              error: createRedactedUserError(
                unconfiguredOnly
                  ? SOURCE_ERROR_CODES.schemaNotInitialized
                  : 'INVALID_CONFIG_BINDINGS',
                unconfiguredOnly
                  ? { kind: 'schema_not_initialized' }
                  : { kind: 'config_bindings_invalid', issues: sharedReadiness.issues },
                true,
                nowMs,
                secrets,
              ),
            },
          };
        }

        const allLegacyEntities = collectLegacySchemaEntities(schema);
        const protectedSet = collectProtectedLegacySchema(sharedConfig);
        const candidateItems = allLegacyEntities.filter((item) =>
          item.kind === 'tag'
            ? !protectedSet.tagIdents.has(item.ident)
            : !protectedSet.propIdents.has(item.ident),
        );

        const referenceData = yield* loadLegacySchemaReferenceData(schema, candidateItems);
        const scannedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
        const result = auditLegacySchemaReferences({
          schema,
          config: sharedConfig,
          rawEdges: referenceData.rawEdges,
          scannedAt,
        });

        return {
          ok: true as const,
          result,
          schema,
          referenceData,
        };
      }),
    );

    if (outcome._tag === 'Success') {
      return outcome.success;
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const detail = redactError(outcome.failure, secrets);
    return {
      ok: false as const,
      error: createRedactedUserError(
        errorCode,
        { kind: 'raw', detail },
        true,
        nowMs,
        secrets,
        detail,
      ),
    };
  });
}

export function auditLegacyZoteroSchema(
  params: AuditLegacyZoteroSchemaParams = {},
): Effect.Effect<AuditLegacyZoteroSchemaOutcome, never, LogseqSdk> {
  return loadAndAuditLiveGraph(params.secrets ?? [], SOURCE_ERROR_CODES.legacySchemaAuditFailed);
}

export function executeLegacyZoteroSchemaCleanup(
  params: ExecuteLegacyZoteroSchemaCleanupParams,
): Effect.Effect<ExecuteLegacyZoteroSchemaCleanupOutcome, never, LogseqSdk> {
  return Effect.gen(function* () {
    const startMs = yield* Clock.currentTimeMillis;
    const runId = params.runId ?? generateCleanupRunId(startMs);
    const secrets = params.secrets ?? [];

    if (params.control) {
      const shouldCancel = yield* params.control.shouldCancel;
      if (shouldCancel) {
        const abortReason = yield* params.control.getAbortReason;
        if (abortReason === 'graph_changed' || abortReason === 'dispose') {
          return yield* Effect.interrupt;
        }
      }
    }

    const liveAudit = yield* loadAndAuditLiveGraph(
      secrets,
      SOURCE_ERROR_CODES.legacySchemaCleanupFailed,
    );

    if (!liveAudit.ok) {
      if ('failure' in liveAudit) {
        return liveAudit.failure;
      }
      const finishedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
      const failureDetail =
        liveAudit.error.rawDetail ??
        (liveAudit.error.descriptor.kind === 'raw'
          ? liveAudit.error.descriptor.detail
          : liveAudit.error.code);
      return {
        kind: 'completed' as const,
        report: {
          runId,
          mode: params.mode,
          status: 'failed',
          finishedAt,
          deletedCount: 0,
          skippedInUseCount: 0,
          preservedProtectedCount: 0,
          failures: [
            {
              entityId: 0,
              ident: '',
              shortSuffix: '',
              title: '',
              kind: 'property',
              reason: failureDetail,
            },
          ],
        },
        refreshedSchema: null,
      };
    }

    const mutationResult = yield* executeLegacySchemaCleanupMutations({
      mode: params.mode,
      auditResult: liveAudit.result,
      referenceData: liveAudit.referenceData,
      secrets,
    });

    const refreshedSchemaResult = yield* Effect.result(loadSchemaCatalog());
    const refreshedSchema =
      refreshedSchemaResult._tag === 'Success' ? refreshedSchemaResult.success : null;

    const finishedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    const status: LegacySchemaCleanupReport['status'] =
      mutationResult.failures.length === 0
        ? 'success'
        : mutationResult.deletedCount > 0
          ? 'partial_failure'
          : 'failed';

    return {
      kind: 'completed' as const,
      report: {
        runId,
        mode: params.mode,
        status,
        finishedAt,
        deletedCount: mutationResult.deletedCount,
        skippedInUseCount: mutationResult.skippedInUseCount,
        preservedProtectedCount: mutationResult.preservedProtectedCount,
        failures: mutationResult.failures,
      },
      refreshedSchema,
    };
  });
}
