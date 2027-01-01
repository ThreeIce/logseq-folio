import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import { validateAndResolveConfig } from '../config/validator';
import { redactError, redactText } from '../dev/redact';
import type {
  GraphSnapshot,
  SnapshotAnchoredPage,
  UserFacingError,
} from '../domain/types';
import { SOURCE_ERROR_CODES } from '../i18n/descriptors';
import { loadSharedConfig } from '../logseq/config-page-repo';
import {
  cleanupMigratedLegacyPage,
  ensurePageSourceAnchor,
  loadLegacyMigrationCandidates,
} from '../logseq/legacy-zotero-repo';
import { checkDbGraph, type LogseqSdk } from '../logseq/logseq-sdk';
import { executeDocumentMutationPlan } from '../logseq/mutation-executor';
import { loadGraphSnapshot } from '../logseq/snapshot-loader';
import {
  buildMigrationPrescanResult,
  classifyMigrationCandidates,
  computeSuspectedAccountMismatch,
  type MigrationClassificationResult,
  type MigrationPageFailure,
  type MigrationPrescanResult,
  type MigrationProgress,
  type MigrationReport,
  type MigrationReportStatus,
} from '../migration/legacy-zotero-domain';
import { collectProtectedLegacySchema } from '../migration/protected-legacy-schema';
import { redactDuplicateConflict } from '../reconcile/duplicate-conflicts';
import type { PlannedNodePageEntry } from '../reconcile/node-ref-resolver';
import {
  createReconcileSharedState,
  reconcileDocument,
  type ReconcileSharedState,
} from '../reconcile/reconcile-doc';
import {
  SourceAuthError,
  SourceNotFoundError,
  SourceRateLimitError,
  type SourceAdapter,
  type SourceBatchDocOutcome,
} from '../sources/types';
import type { ExclusiveOpControl } from './write-lane';
import {
  buildMutationExecutionContext,
  buildTokenSecrets,
  collectActiveBoundPropIdents,
  createRedactedUserError,
  mapSourceAuthDescriptor,
  prepareGraphWriteSession,
  type GraphJobTerminalFailure,
} from './write-session';

export interface PrescanZoteroLocalMigrationParams {
  readonly token?: string;
}

export type ZoteroMigrationPrescanOutcome =
  | {
      readonly ok: true;
      readonly result: MigrationPrescanResult;
      readonly classification: MigrationClassificationResult;
    }
  | {
      readonly ok: false;
      readonly failure: GraphJobTerminalFailure;
    }
  | {
      readonly ok: false;
      readonly error: UserFacingError;
    };

export interface ExecuteZoteroLocalMigrationParams {
  readonly zoteroAdapter: Pick<SourceAdapter, 'sourceId' | 'fetchSingleDoc' | 'fetchDocsBatch'>;
  readonly token: string;
  readonly userId?: string | null;
  readonly runId?: string;
  readonly control?: ExclusiveOpControl;
  readonly onProgress?: (progress: MigrationProgress) => void;
}

const MIGRATION_FETCH_CHUNK_SIZE = 50;

export type ZoteroMigrationExecutionOutcome =
  | {
      readonly kind: 'completed';
      readonly report: MigrationReport;
    }
  | {
      readonly kind: 'token_invalidated';
      readonly sourceId: 'zotero';
      readonly error: UserFacingError;
      readonly report: MigrationReport;
    }
  | Exclude<GraphJobTerminalFailure, { readonly kind: 'token_invalidated' }>;

let migrationSequence = 0;

function generateMigrationRunId(nowMs: number): string {
  migrationSequence += 1;
  return `migration-${nowMs.toString(36)}-${migrationSequence.toString(36)}`;
}

function createDefaultExclusiveControl(): ExclusiveOpControl {
  return {
    shouldCancel: Effect.succeed(false),
    getAbortReason: Effect.succeed(null),
    runInterruptiblePhase: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.map(effect, Option.some),
  };
}

interface SharedStateCheckpoint {
  readonly reservedTitles: ReadonlySet<string>;
  readonly plannedByKey: ReadonlyMap<string, PlannedNodePageEntry>;
}

function captureSharedStateCheckpoint(state: ReconcileSharedState): SharedStateCheckpoint {
  const plannedByKey = new Map<string, PlannedNodePageEntry>();
  for (const [key, entry] of state.nodePageState.plannedByKey.entries()) {
    plannedByKey.set(key, {
      tempId: entry.tempId,
      title: entry.title,
      tagIdents: [...entry.tagIdents],
    });
  }
  return {
    reservedTitles: new Set(state.batchReservedLowerTitles),
    plannedByKey,
  };
}

function restoreSharedState(
  state: ReconcileSharedState,
  checkpoint: SharedStateCheckpoint,
  committedTempIds?: ReadonlySet<string>,
): void {
  state.batchReservedLowerTitles.clear();
  for (const title of checkpoint.reservedTitles) {
    state.batchReservedLowerTitles.add(title);
  }

  for (const [key, entry] of Array.from(state.nodePageState.plannedByKey.entries())) {
    if (committedTempIds?.has(entry.tempId)) {
      continue;
    }
    const prev = checkpoint.plannedByKey.get(key);
    if (prev) {
      state.nodePageState.plannedByKey.set(key, {
        tempId: prev.tempId,
        title: prev.title,
        tagIdents: [...prev.tagIdents],
      });
    } else {
      state.nodePageState.plannedByKey.delete(key);
    }
  }
}

function mergePublicProps(
  candidateProps: ReadonlyMap<string, unknown>,
  snapshotProps: ReadonlyMap<string, unknown> | undefined,
): ReadonlyMap<string, unknown> {
  if (!snapshotProps || snapshotProps.size === 0) {
    return candidateProps;
  }
  if (candidateProps.size === 0) {
    return snapshotProps;
  }
  const merged = new Map<string, unknown>(snapshotProps);
  for (const [key, value] of candidateProps.entries()) {
    merged.set(key, value);
  }
  return merged;
}

export function prescanZoteroLocalMigration(
  params: PrescanZoteroLocalMigrationParams = {},
): Effect.Effect<ZoteroMigrationPrescanOutcome, never, LogseqSdk> {
  return Effect.gen(function* () {
    const secrets = buildTokenSecrets(params.token ?? '');

    const scanResult = yield* Effect.result(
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
        const activeBoundPropIdents = collectActiveBoundPropIdents(sharedConfig);
        const snapshot = yield* loadGraphSnapshot(activeBoundPropIdents);

        const validation = validateAndResolveConfig(sharedConfig, snapshot.schema, {
          allowPendingDefaults: false,
          allowMultiClassFallback: true,
        });
        if (!validation.ok) {
          const nowMs = yield* Clock.currentTimeMillis;
          return {
            ok: false as const,
            failure: {
              kind: 'invalid_config' as const,
              configPageUuid: loadedConfig.pageUuid,
              error: createRedactedUserError(
                'INVALID_CONFIG_BINDINGS',
                { kind: 'config_bindings_invalid', issues: validation.issues },
                true,
                nowMs,
                secrets,
              ),
            },
          };
        }

        const protectedSet = collectProtectedLegacySchema(sharedConfig);
        const candidates = yield* loadLegacyMigrationCandidates(
          snapshot.schema,
          activeBoundPropIdents,
          protectedSet,
        );
        const classification = classifyMigrationCandidates(candidates, snapshot, protectedSet);
        const result = buildMigrationPrescanResult(classification, protectedSet);

        return {
          ok: true as const,
          result,
          classification,
        };
      }),
    );

    if (scanResult._tag === 'Success') {
      return scanResult.success;
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const detail = redactError(scanResult.failure, secrets);
    return {
      ok: false as const,
      error: createRedactedUserError(
        SOURCE_ERROR_CODES.migrationFailed,
        { kind: 'raw', detail },
        true,
        nowMs,
        secrets,
        detail,
      ),
    };
  });
}

export function executeZoteroLocalMigration(
  params: ExecuteZoteroLocalMigrationParams,
): Effect.Effect<ZoteroMigrationExecutionOutcome, never, LogseqSdk> {
  return Effect.gen(function* () {
    const startMs = yield* Clock.currentTimeMillis;
    const startedAt = new Date(startMs).toISOString();
    const runId = params.runId ?? generateMigrationRunId(startMs);
    const control = params.control ?? createDefaultExclusiveControl();
    const secrets = buildTokenSecrets(params.token);

    const buildReport = (fields: {
      readonly finishedAt: string;
      readonly status: MigrationReportStatus;
      readonly totalCandidates: number;
      readonly succeededCount: number;
      readonly unprocessedCount: number;
      readonly skippedCompletedCount: number;
      readonly suspectedAccountMismatch: boolean;
      readonly failures: readonly MigrationPageFailure[];
      readonly fatalError: UserFacingError | null;
    }): MigrationReport => ({
      runId,
      startedAt,
      finishedAt: fields.finishedAt,
      status: fields.status,
      totalCandidates: fields.totalCandidates,
      succeededCount: fields.succeededCount,
      failedCount: fields.failures.length,
      unprocessedCount: fields.unprocessedCount,
      skippedCompletedCount: fields.skippedCompletedCount,
      suspectedAccountMismatch: fields.suspectedAccountMismatch,
      failures: fields.failures,
      fatalError: fields.fatalError,
    });

    const preparedResult = yield* Effect.result(
      prepareGraphWriteSession({
        sourceId: 'zotero',
        token: params.token,
      }),
    );
    if (preparedResult._tag === 'Failure') {
      const nowMs = yield* Clock.currentTimeMillis;
      const detail = redactError(preparedResult.failure, secrets);
      const fatalError = createRedactedUserError(
        SOURCE_ERROR_CODES.migrationFailed,
        { kind: 'raw', detail },
        true,
        nowMs,
        secrets,
        detail,
      );
      return {
        kind: 'completed' as const,
        report: buildReport({
          finishedAt: new Date(nowMs).toISOString(),
          status: 'failed',
          totalCandidates: 0,
          succeededCount: 0,
          unprocessedCount: 0,
          skippedCompletedCount: 0,
          suspectedAccountMismatch: false,
          failures: [],
          fatalError,
        }),
      };
    }

    const prepared = preparedResult.success;
    if (!prepared.ok) {
      if (prepared.failure.kind === 'token_invalidated') {
        const nowMs = yield* Clock.currentTimeMillis;
        const report = buildReport({
          finishedAt: new Date(nowMs).toISOString(),
          status: 'aborted_auth',
          totalCandidates: 0,
          succeededCount: 0,
          unprocessedCount: 0,
          skippedCompletedCount: 0,
          suspectedAccountMismatch: false,
          failures: [],
          fatalError: prepared.failure.error,
        });
        return {
          kind: 'token_invalidated' as const,
          sourceId: 'zotero' as const,
          error: prepared.failure.error,
          report,
        };
      }
      return prepared.failure;
    }

    const { session } = prepared;
    const protectedSet = collectProtectedLegacySchema(session.sharedConfig);
    const activeBoundPropIdents = collectActiveBoundPropIdents(session.sharedConfig);

    const candidatesResult = yield* Effect.result(
      loadLegacyMigrationCandidates(session.snapshot.schema, activeBoundPropIdents, protectedSet),
    );
    if (candidatesResult._tag === 'Failure') {
      const nowMs = yield* Clock.currentTimeMillis;
      const detail = redactError(candidatesResult.failure, secrets);
      const fatalError = createRedactedUserError(
        SOURCE_ERROR_CODES.migrationFailed,
        { kind: 'raw', detail },
        true,
        nowMs,
        secrets,
        detail,
      );
      return {
        kind: 'completed' as const,
        report: buildReport({
          finishedAt: new Date(nowMs).toISOString(),
          status: 'failed',
          totalCandidates: 0,
          succeededCount: 0,
          unprocessedCount: 0,
          skippedCompletedCount: 0,
          suspectedAccountMismatch: false,
          failures: [],
          fatalError,
        }),
      };
    }

    const classification = classifyMigrationCandidates(
      candidatesResult.success,
      session.snapshot,
      protectedSet,
    );

    const sharedState = createReconcileSharedState();
    const mutationCtx = buildMutationExecutionContext(session.snapshot, session.bindings);
    const batchPagesBySourceAnchor = new Map(session.snapshot.pagesBySourceAnchor);
    const batchSnapshot: GraphSnapshot = {
      ...session.snapshot,
      pagesBySourceAnchor: batchPagesBySourceAnchor,
    };

    const failures: MigrationPageFailure[] = [...classification.preflightFailures];
    const totalRunnable = classification.runnable.length;
    const totalCandidates = totalRunnable + classification.preflightFailures.length;

    let succeededCount = 0;
    let processedRunnable = 0;
    let attemptedRemoteCount = 0;
    let notFoundRemoteCount = 0;
    let unprocessedCount = 0;
    let abortKind: 'none' | 'cancelled' | 'auth' | 'rate_limit' = 'none';
    let fatalError: UserFacingError | null = null;
    let authErrorForTerminal: UserFacingError | null = null;

    const emitProgress = (currentPageTitle: string | null, currentZoteroKey: string | null) => {
      params.onProgress?.({
        totalPages: totalRunnable,
        processedPages: processedRunnable,
        succeededCount,
        failedCount: failures.length,
        currentPageTitle,
        currentZoteroKey,
      });
    };

    emitProgress(null, null);

    const fetchBatchFn = params.zoteroAdapter.fetchDocsBatch?.bind(params.zoteroAdapter);
    let chunkOutcomes: ReadonlyMap<string, SourceBatchDocOutcome> | null = null;
    let chunkEnd = 0;

    for (let index = 0; index < totalRunnable; index += 1) {
      const item = classification.runnable[index]!;

      const shouldCancel = yield* control.shouldCancel;
      if (shouldCancel) {
        const abortReason = yield* control.getAbortReason;
        if (abortReason === 'graph_changed' || abortReason === 'dispose') {
          return yield* Effect.interrupt;
        }
        abortKind = 'cancelled';
        unprocessedCount = totalRunnable - index;
        break;
      }

      emitProgress(item.candidate.title, item.zoteroKey);

      let resolvedOutcome: SourceBatchDocOutcome;
      if (fetchBatchFn !== undefined) {
        if (chunkOutcomes === null || index >= chunkEnd) {
          const nextEnd = Math.min(totalRunnable, index + MIGRATION_FETCH_CHUNK_SIZE);
          const chunkKeys = classification.runnable
            .slice(index, nextEnd)
            .map((entry) => entry.zoteroKey);
          const batchFetchResult = yield* Effect.result(
            control.runInterruptiblePhase(
              fetchBatchFn({
                credentials: {
                  token: session.token,
                  ...(params.userId !== undefined ? { userId: params.userId } : {}),
                },
                remoteDocIds: chunkKeys,
                configPageUuid: session.configPageUuid,
              }),
            ),
          );

          if (batchFetchResult._tag === 'Failure') {
            const err = batchFetchResult.failure;
            if (err instanceof SourceAuthError) {
              const nowMs = yield* Clock.currentTimeMillis;
              const userError = createRedactedUserError(
                err.code,
                mapSourceAuthDescriptor('zotero', err),
                true,
                nowMs,
                secrets,
                err.message,
              );
              abortKind = 'auth';
              fatalError = userError;
              authErrorForTerminal = userError;
              unprocessedCount = totalRunnable - index;
              break;
            }

            if (err instanceof SourceRateLimitError) {
              const nowMs = yield* Clock.currentTimeMillis;
              fatalError = createRedactedUserError(
                SOURCE_ERROR_CODES.migrationRateLimited,
                { kind: 'rate_limited' },
                true,
                nowMs,
                secrets,
                err.message,
              );
              abortKind = 'rate_limit';
              unprocessedCount = totalRunnable - index;
              break;
            }

            const errorMap = new Map<string, SourceBatchDocOutcome>();
            for (const key of chunkKeys) {
              errorMap.set(key, { kind: 'error', remoteDocId: key, error: err });
            }
            chunkOutcomes = errorMap;
            chunkEnd = nextEnd;
          } else if (Option.isNone(batchFetchResult.success)) {
            const abortReason = yield* control.getAbortReason;
            if (abortReason === 'graph_changed' || abortReason === 'dispose') {
              return yield* Effect.interrupt;
            }
            abortKind = 'cancelled';
            unprocessedCount = totalRunnable - index;
            break;
          } else {
            chunkOutcomes = batchFetchResult.success.value;
            chunkEnd = nextEnd;
          }
        }

        resolvedOutcome = chunkOutcomes.get(item.zoteroKey) ?? {
          kind: 'not_found',
          remoteDocId: item.zoteroKey,
          reason: 'not_found',
          message: `Zotero item ${item.zoteroKey} not found`,
        };
      } else {
        const fetchOutcome = yield* Effect.result(
          control.runInterruptiblePhase(
            params.zoteroAdapter.fetchSingleDoc({
              credentials: {
                token: session.token,
                ...(params.userId !== undefined ? { userId: params.userId } : {}),
              },
              remoteDocId: item.zoteroKey,
              configPageUuid: session.configPageUuid,
              beforeCommit: Effect.succeed({ commit: false }),
            }),
          ),
        );

        if (fetchOutcome._tag === 'Failure') {
          const err = fetchOutcome.failure;
          if (err instanceof SourceAuthError) {
            const nowMs = yield* Clock.currentTimeMillis;
            const userError = createRedactedUserError(
              err.code,
              mapSourceAuthDescriptor('zotero', err),
              true,
              nowMs,
              secrets,
              err.message,
            );
            abortKind = 'auth';
            fatalError = userError;
            authErrorForTerminal = userError;
            unprocessedCount = totalRunnable - index;
            break;
          }

          if (err instanceof SourceRateLimitError) {
            const nowMs = yield* Clock.currentTimeMillis;
            fatalError = createRedactedUserError(
              SOURCE_ERROR_CODES.migrationRateLimited,
              { kind: 'rate_limited' },
              true,
              nowMs,
              secrets,
              err.message,
            );
            abortKind = 'rate_limit';
            unprocessedCount = totalRunnable - index;
            break;
          }

          if (err instanceof SourceNotFoundError) {
            resolvedOutcome = {
              kind: 'not_found',
              remoteDocId: item.zoteroKey,
              reason: err.reason ?? 'not_found',
              message: err.message,
            };
          } else {
            resolvedOutcome = {
              kind: 'error',
              remoteDocId: item.zoteroKey,
              error: err,
            };
          }
        } else if (Option.isNone(fetchOutcome.success)) {
          const abortReason = yield* control.getAbortReason;
          if (abortReason === 'graph_changed' || abortReason === 'dispose') {
            return yield* Effect.interrupt;
          }
          abortKind = 'cancelled';
          unprocessedCount = totalRunnable - index;
          break;
        } else {
          resolvedOutcome = {
            kind: 'ok',
            remoteDocId: item.zoteroKey,
            bundle: fetchOutcome.success.value,
          };
        }
      }

      if (resolvedOutcome.kind === 'not_found') {
        attemptedRemoteCount += 1;
        if (resolvedOutcome.reason === 'child_item') {
          failures.push({
            pageEntityId: item.candidate.entityId,
            pageUuid: item.candidate.uuid,
            pageTitle: item.candidate.title,
            zoteroKey: item.zoteroKey,
            reason: 'invalid_or_unsupported',
            subReason: 'child_item',
            detail: redactText(resolvedOutcome.message, secrets),
            relatedNodes: [],
          });
        } else {
          notFoundRemoteCount += 1;
          failures.push({
            pageEntityId: item.candidate.entityId,
            pageUuid: item.candidate.uuid,
            pageTitle: item.candidate.title,
            zoteroKey: item.zoteroKey,
            reason: 'not_found_remote',
            subReason: resolvedOutcome.reason,
            detail: redactText(resolvedOutcome.message, secrets),
            relatedNodes: [],
          });
        }
        processedRunnable += 1;
        emitProgress(item.candidate.title, item.zoteroKey);
        continue;
      }

      if (resolvedOutcome.kind === 'error') {
        failures.push({
          pageEntityId: item.candidate.entityId,
          pageUuid: item.candidate.uuid,
          pageTitle: item.candidate.title,
          zoteroKey: item.zoteroKey,
          reason: 'fetch_or_write_error',
          detail: redactError(resolvedOutcome.error, secrets),
          relatedNodes: [],
        });
        processedRunnable += 1;
        emitProgress(item.candidate.title, item.zoteroKey);
        continue;
      }

      const bundle = resolvedOutcome.bundle;
      attemptedRemoteCount += 1;

      const existingFromSnapshot = session.snapshot.pagesBySourceAnchor.get(item.docAnchor);
      const mergedAnchors = item.candidate.sourceAnchors.includes(item.docAnchor)
        ? item.candidate.sourceAnchors
        : [...item.candidate.sourceAnchors, item.docAnchor];
      const mergedTagIdents =
        existingFromSnapshot !== undefined
          ? Array.from(new Set([...existingFromSnapshot.tagIdents, ...item.candidate.tagIdents]))
          : item.candidate.tagIdents;

      const candidateAnchoredPage: SnapshotAnchoredPage = {
        entityId: item.candidate.entityId,
        uuid: item.candidate.uuid,
        title: item.candidate.title,
        ...(item.candidate.createdAt !== undefined ? { createdAt: item.candidate.createdAt } : {}),
        sourceAnchors: mergedAnchors,
        tagIdents: mergedTagIdents,
        syncFingerprint:
          item.candidate.syncFingerprint ?? existingFromSnapshot?.syncFingerprint ?? null,
        syncBaseline: item.candidate.syncBaseline ?? existingFromSnapshot?.syncBaseline ?? null,
        publicProps: mergePublicProps(
          item.candidate.publicProps,
          existingFromSnapshot?.publicProps,
        ),
      };

      const hadOriginalAnchor = session.snapshot.pagesBySourceAnchor.has(item.docAnchor);
      const sharedCheckpoint = captureSharedStateCheckpoint(sharedState);
      batchPagesBySourceAnchor.set(item.docAnchor, candidateAnchoredPage);

      const planResult = yield* Effect.result(
        Effect.tryPromise(() =>
          reconcileDocument(
            bundle,
            {
              snapshot: batchSnapshot,
              bindings: session.bindings,
              titleSanitization: session.sharedConfig.titleSanitization,
              propOptions: session.sharedConfig.bindings.propOptions,
            },
            sharedState,
          ),
        ),
      );

      if (planResult._tag === 'Failure') {
        restoreSharedState(sharedState, sharedCheckpoint);
        if (!hadOriginalAnchor) {
          batchPagesBySourceAnchor.delete(item.docAnchor);
        }
        failures.push({
          pageEntityId: item.candidate.entityId,
          pageUuid: item.candidate.uuid,
          pageTitle: item.candidate.title,
          zoteroKey: item.zoteroKey,
          reason: 'fetch_or_write_error',
          detail: redactError(planResult.failure, secrets),
          relatedNodes: [],
        });
        processedRunnable += 1;
        emitProgress(item.candidate.title, item.zoteroKey);
        continue;
      }

      const plan = planResult.success;
      if (plan.duplicateConflicts && plan.duplicateConflicts.length > 0) {
        restoreSharedState(sharedState, sharedCheckpoint);
        if (!hadOriginalAnchor) {
          batchPagesBySourceAnchor.delete(item.docAnchor);
        }
        failures.push({
          pageEntityId: item.candidate.entityId,
          pageUuid: item.candidate.uuid,
          pageTitle: item.candidate.title,
          zoteroKey: item.zoteroKey,
          reason: 'resumed_duplicate_conflict',
          relatedNodes: [],
          duplicateConflicts: plan.duplicateConflicts.map((conflict) =>
            redactDuplicateConflict(conflict, secrets),
          ),
        });
        processedRunnable += 1;
        emitProgress(item.candidate.title, item.zoteroKey);
        continue;
      }

      let anchorPersisted = hadOriginalAnchor;
      const writeResult = yield* Effect.result(
        Effect.gen(function* () {
          yield* ensurePageSourceAnchor(
            item.candidate.uuid,
            item.candidate.sourceAnchors,
            item.docAnchor,
          );
          anchorPersisted = true;
          yield* executeDocumentMutationPlan(plan, mutationCtx);
          yield* cleanupMigratedLegacyPage(
            item.candidate,
            protectedSet,
            mutationCtx.tagUuidByIdent,
          );
        }),
      );

      if (writeResult._tag === 'Failure') {
        const committedTempIds = new Set<string>(mutationCtx.sharedTempRefs?.keys() ?? []);
        restoreSharedState(sharedState, sharedCheckpoint, committedTempIds);
        if (!anchorPersisted) {
          batchPagesBySourceAnchor.delete(item.docAnchor);
        }
        failures.push({
          pageEntityId: item.candidate.entityId,
          pageUuid: item.candidate.uuid,
          pageTitle: item.candidate.title,
          zoteroKey: item.zoteroKey,
          reason: 'fetch_or_write_error',
          detail: redactError(writeResult.failure, secrets),
          relatedNodes: [],
        });
      } else {
        succeededCount += 1;
      }

      processedRunnable += 1;
      emitProgress(item.candidate.title, item.zoteroKey);
    }

    const finishedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    let status: MigrationReportStatus;
    if (abortKind === 'auth') {
      status = 'aborted_auth';
    } else if (abortKind === 'rate_limit') {
      status = 'aborted_rate_limit';
    } else if (abortKind === 'cancelled') {
      status = 'cancelled';
    } else if (failures.length === 0) {
      status = 'success';
    } else if (succeededCount > 0) {
      status = 'partial_failure';
    } else {
      status = 'failed';
    }

    const report = buildReport({
      finishedAt,
      status,
      totalCandidates,
      succeededCount,
      unprocessedCount,
      skippedCompletedCount: classification.skippedCompletedCount,
      suspectedAccountMismatch: computeSuspectedAccountMismatch(
        attemptedRemoteCount,
        notFoundRemoteCount,
      ),
      failures,
      fatalError,
    });

    if (abortKind === 'auth' && authErrorForTerminal !== null) {
      return {
        kind: 'token_invalidated' as const,
        sourceId: 'zotero' as const,
        error: authErrorForTerminal,
        report,
      };
    }

    return {
      kind: 'completed' as const,
      report,
    };
  });
}
