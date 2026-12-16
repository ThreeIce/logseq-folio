import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Option from 'effect/Option';
import type { CatalogIngestSyncParams } from '../catalog/types';
import { computeAdmissionRuleHash } from '../config/graph-config';
import type { PerGraphLocalState, ReadwiseCursorState } from '../config/local-config';
import { redactError, redactText, redactValue } from '../dev/redact';
import type {
  DocumentSyncError,
  SyncReport,
  SyncRunPhase,
  SyncTrigger,
  UserFacingError,
} from '../domain/types';
import {
  redactDescriptor,
  redactWarning,
  type ProgressDescriptor,
  type SyncWarning,
} from '../i18n/descriptors';
import type { LogseqSdk } from '../logseq/logseq-sdk';
import { executeDocumentMutationPlan, MutationStepError } from '../logseq/mutation-executor';
import { reconcileBatch } from '../reconcile/reconcile-batch';
import {
  SourceAuthError,
  SourceRateLimitError,
  SourceTransientError,
  type SourceAdapter,
} from '../sources/types';
import type { SyncControl } from './write-lane';
import {
  buildMutationExecutionContext,
  buildTokenSecrets,
  collectActiveBoundPropIdents,
  createRedactedUserError,
  extractLocalSyncEvidence,
  prepareGraphWriteSession,
  type GraphJobTerminalFailure,
} from './write-session';

export { collectActiveBoundPropIdents };

const DEFAULT_OVERLAP_SECONDS = 60;

export interface SyncProgressUpdate {
  readonly phase?: SyncRunPhase;
  readonly detail?: ProgressDescriptor;
  readonly processedDocs?: number;
  readonly totalDocs?: number;
  readonly cancellable?: boolean;
}

export interface ExecuteSyncRunParams {
  readonly sourceAdapter: Pick<SourceAdapter, 'sourceId' | 'fetchSyncBatch'>;
  readonly localState: PerGraphLocalState;
  readonly trigger: SyncTrigger;
  readonly runId?: string;
  readonly control?: SyncControl;
  readonly onProgress?: (progress: SyncProgressUpdate) => void;
}

export type SyncExecutionOutcome =
  | {
      readonly kind: 'completed';
      readonly report: SyncReport;
      readonly nextCursor: ReadwiseCursorState;
      readonly preempted: boolean;
      readonly catalogIngest?: CatalogIngestSyncParams;
    }
  | GraphJobTerminalFailure;

let runSequence = 0;

function generateRunId(nowMs: number): string {
  runSequence += 1;
  return `sync-${nowMs.toString(36)}-${runSequence.toString(36)}`;
}

function createDefaultSyncControl(): SyncControl {
  return {
    runInterruptiblePhase: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.map(effect, Option.some),
    shouldStopBeforeNextDoc: Effect.succeed(false),
    getAbortReason: Effect.succeed(null),
  };
}

function subtractSeconds(iso: string, seconds: number): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) {
    return iso;
  }
  return new Date(parsed - seconds * 1000).toISOString();
}

function maxIsoTimestamp(a: string | null, b: string | null): string | null {
  if (a === null) {
    return b;
  }
  if (b === null) {
    return a;
  }
  return a >= b ? a : b;
}

function mergePendingRetryDocIds(
  previous: readonly string[],
  succeededDocIds: ReadonlySet<string>,
  failedDocIds: readonly string[],
): readonly string[] {
  const seen = new Set<string>();
  const next: string[] = [];

  for (const id of previous) {
    if (id.length > 0 && !succeededDocIds.has(id) && !seen.has(id)) {
      seen.add(id);
      next.push(id);
    }
  }
  for (const id of failedDocIds) {
    if (id.length > 0 && !seen.has(id)) {
      seen.add(id);
      next.push(id);
    }
  }

  return next;
}

function buildTerminalReport(params: {
  readonly runId: string;
  readonly trigger: SyncTrigger;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly status: SyncReport['status'];
  readonly fullRescan: boolean;
  readonly fetchedDocCount?: number;
  readonly admittedDocCount?: number;
  readonly createdPages?: number;
  readonly updatedPages?: number;
  readonly noOpDocs?: number;
  readonly createdBlocks?: number;
  readonly updatedBlocks?: number;
  readonly totalWriteCalls?: number;
  readonly warnings?: readonly SyncWarning[];
  readonly docErrors?: readonly DocumentSyncError[];
  readonly fatalError?: UserFacingError | null;
}): SyncReport {
  return {
    runId: params.runId,
    trigger: params.trigger,
    startedAt: params.startedAt,
    finishedAt: params.finishedAt,
    status: params.status,
    fullRescan: params.fullRescan,
    fetchedDocCount: params.fetchedDocCount ?? 0,
    admittedDocCount: params.admittedDocCount ?? 0,
    createdPages: params.createdPages ?? 0,
    updatedPages: params.updatedPages ?? 0,
    noOpDocs: params.noOpDocs ?? 0,
    createdBlocks: params.createdBlocks ?? 0,
    updatedBlocks: params.updatedBlocks ?? 0,
    totalWriteCalls: params.totalWriteCalls ?? 0,
    warnings: params.warnings ?? [],
    docErrors: params.docErrors ?? [],
    fatalError: params.fatalError ?? null,
  };
}

export function executeSyncRun(
  params: ExecuteSyncRunParams,
): Effect.Effect<SyncExecutionOutcome, never, LogseqSdk> {
  return Effect.gen(function* () {
    const startMs = yield* Clock.currentTimeMillis;
    const startedAt = new Date(startMs).toISOString();
    const runId = params.runId ?? generateRunId(startMs);
    const control = params.control ?? createDefaultSyncControl();
    const prevCursor = params.localState.readwiseCursor;
    const secrets = buildTokenSecrets(params.localState.readwiseAccessToken);

    const isPreempted = (): Effect.Effect<boolean> =>
      Effect.map(control.getAbortReason, (reason) => reason === 'preempted_by_import');

    let fullRescan = false;
    let catalogIngest: CatalogIngestSyncParams | undefined;

    const cancelledOutcome = (extras?: {
      readonly fetchedDocCount?: number;
      readonly admittedDocCount?: number;
      readonly warnings?: readonly SyncWarning[];
    }): Effect.Effect<SyncExecutionOutcome> =>
      Effect.gen(function* () {
        const finishedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
        const preempted = yield* isPreempted();
        return {
          kind: 'completed' as const,
          report: buildTerminalReport({
            runId,
            trigger: params.trigger,
            startedAt,
            finishedAt,
            status: 'cancelled',
            fullRescan,
            ...extras,
          }),
          nextCursor: prevCursor,
          preempted,
          ...(catalogIngest !== undefined ? { catalogIngest } : {}),
        };
      });

    const unexpectedFailureOutcome = (error: unknown): Effect.Effect<SyncExecutionOutcome> =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const unexpectedDetail = redactError(error, secrets);
        return {
          kind: 'completed' as const,
          report: buildTerminalReport({
            runId,
            trigger: params.trigger,
            startedAt,
            finishedAt: new Date(nowMs).toISOString(),
            status: 'failed',
            fullRescan,
            fatalError: createRedactedUserError(
              'SYNC_UNEXPECTED_ERROR',
              { kind: 'raw', detail: unexpectedDetail },
              true,
              nowMs,
              secrets,
              unexpectedDetail,
            ),
          }),
          nextCursor: prevCursor,
          preempted: false,
          ...(catalogIngest !== undefined ? { catalogIngest } : {}),
        };
      });

    if (yield* control.shouldStopBeforeNextDoc) {
      return yield* cancelledOutcome();
    }

    let admissionRuleHash = '';
    const sessionExit = yield* Effect.exit(
      control.runInterruptiblePhase(
        prepareGraphWriteSession({
          token: params.localState.readwiseAccessToken,
          onConfigLoaded: (config) => {
            admissionRuleHash = computeAdmissionRuleHash(config);
            fullRescan =
              prevCursor.lastUpdatedAfter === null ||
              prevCursor.lastAdmissionRuleHash !== admissionRuleHash;
            params.onProgress?.({ phase: 'loading_snapshot', cancellable: true });
          },
        }),
      ),
    );

    if (Exit.isFailure(sessionExit)) {
      if (Exit.hasInterrupts(sessionExit)) {
        return yield* Effect.interrupt;
      }
      return yield* unexpectedFailureOutcome(Cause.squash(sessionExit.cause));
    }

    if (Option.isNone(sessionExit.value)) {
      return yield* cancelledOutcome();
    }

    const sessionResult = sessionExit.value.value;
    if (!sessionResult.ok) {
      return sessionResult.failure;
    }

    const { sharedConfig, snapshot, bindings } = sessionResult.session;
    const warnings: SyncWarning[] = [...sessionResult.session.warnings];
    const updatedAfter = fullRescan ? null : prevCursor.lastUpdatedAfter;

    if (yield* control.shouldStopBeforeNextDoc) {
      return yield* cancelledOutcome({ warnings });
    }

    const { anchoredDocIds, anchoredHighlightDocIds } = extractLocalSyncEvidence(
      snapshot,
      params.sourceAdapter.sourceId,
    );

    const batchExit = yield* Effect.exit(
      control.runInterruptiblePhase(
        params.sourceAdapter.fetchSyncBatch({
          credentials: { token: params.localState.readwiseAccessToken },
          cursor: prevCursor,
          updatedAfter,
          admissionRules: sharedConfig.sources.readwiseReader.admission,
          anchoredDocIds,
          anchoredHighlightDocIds,
          pendingRetryDocIds: prevCursor.pendingRetryDocIds,
          overlapSeconds: DEFAULT_OVERLAP_SECONDS,
          onPhaseChange: (phase) => {
            params.onProgress?.({ phase, cancellable: true });
          },
          onProgress: (detail) => {
            params.onProgress?.({ detail: redactDescriptor(detail, secrets), cancellable: true });
          },
        }),
      ),
    );

    if (Exit.isFailure(batchExit)) {
      if (Exit.hasInterrupts(batchExit)) {
        return yield* Effect.interrupt;
      }
      const error = Cause.squash(batchExit.cause);
      const nowMs = yield* Clock.currentTimeMillis;
      if (error instanceof SourceAuthError) {
        return {
          kind: 'token_invalidated' as const,
          error: createRedactedUserError(
            error.code,
            { kind: 'token_invalid' },
            true,
            nowMs,
            secrets,
            error.message,
          ),
        };
      }
      if (error instanceof SourceRateLimitError) {
        return {
          kind: 'completed' as const,
          report: buildTerminalReport({
            runId,
            trigger: params.trigger,
            startedAt,
            finishedAt: new Date(nowMs).toISOString(),
            status: 'failed',
            fullRescan,
            warnings,
            fatalError: createRedactedUserError(
              error.code,
              { kind: 'rate_limited' },
              true,
              nowMs,
              secrets,
              error.message,
            ),
          }),
          nextCursor: prevCursor,
          preempted: false,
        };
      }
      if (error instanceof SourceTransientError) {
        const detail = redactText(error.message, secrets);
        return {
          kind: 'completed' as const,
          report: buildTerminalReport({
            runId,
            trigger: params.trigger,
            startedAt,
            finishedAt: new Date(nowMs).toISOString(),
            status: 'failed',
            fullRescan,
            warnings,
            fatalError: createRedactedUserError(
              error.code,
              error.status === 429 ? { kind: 'rate_limited' } : { kind: 'raw', detail },
              true,
              nowMs,
              secrets,
              error.message,
            ),
          }),
          nextCursor: prevCursor,
          preempted: false,
        };
      }
      const unexpectedDetail = redactError(error, secrets);
      return {
        kind: 'completed' as const,
        report: buildTerminalReport({
          runId,
          trigger: params.trigger,
          startedAt,
          finishedAt: new Date(nowMs).toISOString(),
          status: 'failed',
          fullRescan,
          warnings,
          fatalError: createRedactedUserError(
            'READER_SYNC_ERROR',
            { kind: 'raw', detail: unexpectedDetail },
            true,
            nowMs,
            secrets,
            unexpectedDetail,
          ),
        }),
        nextCursor: prevCursor,
        preempted: false,
      };
    }

    if (Option.isNone(batchExit.value)) {
      return yield* cancelledOutcome({ warnings });
    }

    const batch = batchExit.value.value;

    const updatedAfterUsed =
      updatedAfter === null || updatedAfter.trim().length === 0
        ? null
        : subtractSeconds(updatedAfter, DEFAULT_OVERLAP_SECONDS);
    if (batch.catalogPayload !== undefined) {
      catalogIngest = {
        payload: batch.catalogPayload,
        scanStartedAt: batch.scanStartedAt,
        maxRemoteUpdatedAt: batch.maxRemoteUpdatedAt,
        updatedAfterUsed,
        includePureFeed: sharedConfig.sources.readwiseReader.importRules.includePureFeed,
        token: params.localState.readwiseAccessToken,
      };
    }

    const admittedDocCount = batch.bundles.length;
    const fetchedDocCount = batch.bundles.length + batch.skippedByAdmissionCount;

    if (yield* control.shouldStopBeforeNextDoc) {
      return yield* cancelledOutcome({ fetchedDocCount, admittedDocCount, warnings });
    }

    params.onProgress?.({
      phase: 'reconciling',
      detail: { kind: 'reconciling_docs', admittedDocCount },
      processedDocs: 0,
      totalDocs: admittedDocCount,
      cancellable: true,
    });

    const bundleTitleByDocId = new Map<string, string>();
    for (const bundle of batch.bundles) {
      bundleTitleByDocId.set(bundle.doc.remoteDocId, bundle.doc.title);
    }

    const reconcileExit = yield* Effect.exit(
      control.runInterruptiblePhase(
        Effect.promise(() =>
          reconcileBatch(batch.bundles, {
            snapshot,
            bindings,
            titleSanitization: sharedConfig.titleSanitization,
          }),
        ),
      ),
    );

    if (Exit.isFailure(reconcileExit)) {
      if (Exit.hasInterrupts(reconcileExit)) {
        return yield* Effect.interrupt;
      }
      return yield* unexpectedFailureOutcome(Cause.squash(reconcileExit.cause));
    }

    if (Option.isNone(reconcileExit.value)) {
      return yield* cancelledOutcome({ fetchedDocCount, admittedDocCount, warnings });
    }

    const batchResult = reconcileExit.value.value;

    if (yield* control.shouldStopBeforeNextDoc) {
      return yield* cancelledOutcome({ fetchedDocCount, admittedDocCount, warnings });
    }

    const totalPlans = batchResult.plans.length;
    params.onProgress?.({
      phase: 'applying_mutations',
      detail: { kind: 'applying_mutations', totalPlans },
      processedDocs: 0,
      totalDocs: totalPlans,
      cancellable: true,
    });

    const execCtx = buildMutationExecutionContext(snapshot, bindings);
    const succeededDocIds = new Set<string>();
    const failedDocIds: string[] = [];
    const docErrors: DocumentSyncError[] = [];

    let createdPages = 0;
    let updatedPages = 0;
    let noOpDocs = 0;
    let createdBlocks = 0;
    let updatedBlocks = 0;
    let totalWriteCalls = 0;
    let processedDocs = 0;
    let wasCancelled = false;

    for (const plan of batchResult.plans) {
      if (yield* control.shouldStopBeforeNextDoc) {
        wasCancelled = true;
        break;
      }

      for (const warning of plan.warnings) {
        warnings.push(redactWarning(warning, secrets));
      }

      const execExit = yield* Effect.exit(executeDocumentMutationPlan(plan, execCtx));
      if (Exit.isSuccess(execExit)) {
        const execResult = execExit.value;
        succeededDocIds.add(plan.remoteDocId);
        createdPages += execResult.createdPages;
        updatedPages += execResult.updatedPages;
        createdBlocks += execResult.createdBlocks;
        updatedBlocks += execResult.updatedBlocks;
        totalWriteCalls += execResult.writeCalls;
        if (execResult.isNoOp) {
          noOpDocs += 1;
        }
      } else {
        if (Exit.hasInterrupts(execExit)) {
          return yield* Effect.interrupt;
        }
        const error = Cause.squash(execExit.cause);
        failedDocIds.push(plan.remoteDocId);
        const rawTitle = bundleTitleByDocId.get(plan.remoteDocId) ?? null;
        const redactedMessage = redactError(error, secrets);
        const redactedPayload = {
          remoteDocId: redactText(plan.remoteDocId, secrets),
          title: rawTitle !== null ? redactText(rawTitle, secrets) : null,
          ...(error instanceof MutationStepError
            ? {
                step: redactText(error.step, secrets),
                detail: redactValue(error.detail, secrets),
              }
            : {}),
          message: redactedMessage,
        };
        console.error('[logseq-folio] doc mutation failed', JSON.stringify(redactedPayload));
        const errNowMs = yield* Clock.currentTimeMillis;
        docErrors.push({
          sourceId: plan.sourceId,
          remoteDocId: plan.remoteDocId,
          title: rawTitle,
          code: 'DOC_MUTATION_FAILED',
          rawMessage: redactedMessage,
          occurredAt: new Date(errNowMs).toISOString(),
        });
      }

      processedDocs += 1;
      params.onProgress?.({
        phase: 'applying_mutations',
        processedDocs,
        totalDocs: totalPlans,
        cancellable: true,
      });
    }

    params.onProgress?.({
      phase: 'finalizing',
      processedDocs,
      totalDocs: totalPlans,
      cancellable: false,
    });

    const finishedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    const resolvedRetryDocIds = new Set<string>(succeededDocIds);
    if (!wasCancelled) {
      for (const clearedId of batch.clearedRetryDocIds) {
        resolvedRetryDocIds.add(clearedId);
      }
    }
    const nextPendingRetryDocIds = mergePendingRetryDocIds(
      prevCursor.pendingRetryDocIds,
      resolvedRetryDocIds,
      failedDocIds,
    );

    if (wasCancelled) {
      const preempted = yield* isPreempted();
      return {
        kind: 'completed' as const,
        report: buildTerminalReport({
          runId,
          trigger: params.trigger,
          startedAt,
          finishedAt,
          status: 'cancelled',
          fullRescan,
          fetchedDocCount,
          admittedDocCount,
          createdPages,
          updatedPages,
          noOpDocs,
          createdBlocks,
          updatedBlocks,
          totalWriteCalls,
          warnings,
          docErrors,
        }),
        nextCursor: {
          ...prevCursor,
          pendingRetryDocIds: nextPendingRetryDocIds,
        },
        preempted,
        ...(catalogIngest !== undefined ? { catalogIngest } : {}),
      };
    }

    const failedCount = failedDocIds.length;
    const shouldAdvanceCursor = totalPlans === 0 || failedCount < totalPlans;
    const status: SyncReport['status'] =
      failedCount === 0 ? 'success' : shouldAdvanceCursor ? 'partial_failure' : 'failed';

    const nextCursor: ReadwiseCursorState = shouldAdvanceCursor
      ? {
          lastUpdatedAfter: fullRescan
            ? (batch.maxRemoteUpdatedAt ?? prevCursor.lastUpdatedAfter ?? finishedAt)
            : (maxIsoTimestamp(batch.maxRemoteUpdatedAt, prevCursor.lastUpdatedAfter) ??
              finishedAt),
          lastAdmissionRuleHash: admissionRuleHash,
          pendingRetryDocIds: nextPendingRetryDocIds,
          lastSuccessAt: finishedAt,
        }
      : {
          ...prevCursor,
          pendingRetryDocIds: nextPendingRetryDocIds,
        };

    return {
      kind: 'completed' as const,
      report: buildTerminalReport({
        runId,
        trigger: params.trigger,
        startedAt,
        finishedAt,
        status,
        fullRescan,
        fetchedDocCount,
        admittedDocCount,
        createdPages,
        updatedPages,
        noOpDocs,
        createdBlocks,
        updatedBlocks,
        totalWriteCalls,
        warnings,
        docErrors,
      }),
      nextCursor,
      preempted: false,
      ...(catalogIngest !== undefined ? { catalogIngest } : {}),
    };
  });
}
