import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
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
import { LogseqSdk } from '../logseq/logseq-sdk';
import {
  executeDocumentMutationPlan,
  MutationStepError,
} from '../logseq/mutation-executor';
import {
  SourceAuthError,
  SourceRateLimitError,
  SourceTransientError,
} from '../sources/readwise/errors';
import type { ReaderHttpClient } from '../sources/readwise/http-client';
import { fetchAndHydrateReaderBundles } from '../sources/readwise/hydrator';
import { subtractSeconds } from '../sources/readwise/list-pager';
import { reconcileBatch } from '../reconcile/reconcile-batch';
import type { SyncRunControl } from './task-coordinator';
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
  readonly sdk: ILSPluginUser;
  readonly readerClient: Pick<ReaderHttpClient, 'listPage'>;
  readonly localState: PerGraphLocalState;
  readonly trigger: SyncTrigger;
  readonly runId?: string;
  readonly control?: SyncRunControl;
  readonly now?: () => number;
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

function createDefaultSyncRunControl(): SyncRunControl {
  const network = new AbortController();
  const hard = new AbortController();
  return {
    networkSignal: network.signal,
    hardAbortSignal: hard.signal,
    shouldStopBeforeNextDoc: () => false,
    getAbortReason: () => null,
  };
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

export async function executeSyncRun(params: ExecuteSyncRunParams): Promise<SyncExecutionOutcome> {
  const nowFn = params.now ?? (() => Date.now());
  const startedAt = new Date(nowFn()).toISOString();
  const runId = params.runId ?? generateRunId(nowFn());
  const control = params.control ?? createDefaultSyncRunControl();
  const prevCursor = params.localState.readwiseCursor;
  const secrets = buildTokenSecrets(params.localState.readwiseAccessToken);

  const isPreempted = (): boolean => control.getAbortReason() === 'preempted_by_import';
  const isNetworkCancelled = (): boolean =>
    control.networkSignal.aborted || control.shouldStopBeforeNextDoc();

  let fullRescan = false;
  let catalogIngest: CatalogIngestSyncParams | undefined;

  try {
    if (isNetworkCancelled()) {
      return {
        kind: 'completed',
        report: buildTerminalReport({
          runId,
          trigger: params.trigger,
          startedAt,
          finishedAt: new Date(nowFn()).toISOString(),
          status: 'cancelled',
          fullRescan: false,
        }),
        nextCursor: prevCursor,
        preempted: isPreempted(),
      };
    }

    let admissionRuleHash = '';
    const sessionResult = await prepareGraphWriteSession({
      sdk: params.sdk,
      token: params.localState.readwiseAccessToken,
      signal: control.networkSignal,
      now: nowFn,
      onConfigLoaded: (config) => {
        admissionRuleHash = computeAdmissionRuleHash(config);
        fullRescan =
          prevCursor.lastUpdatedAfter === null ||
          prevCursor.lastAdmissionRuleHash !== admissionRuleHash;
        if (!isNetworkCancelled()) {
          params.onProgress?.({ phase: 'loading_snapshot', cancellable: true });
        }
      },
    });

    if (!sessionResult.ok) {
      return sessionResult.failure;
    }

    const { sharedConfig, snapshot, bindings } = sessionResult.session;
    const warnings: SyncWarning[] = [...sessionResult.session.warnings];
    const updatedAfter = fullRescan ? null : prevCursor.lastUpdatedAfter;

    if (isNetworkCancelled()) {
      return {
        kind: 'completed',
        report: buildTerminalReport({
          runId,
          trigger: params.trigger,
          startedAt,
          finishedAt: new Date(nowFn()).toISOString(),
          status: 'cancelled',
          fullRescan,
          warnings,
        }),
        nextCursor: prevCursor,
        preempted: isPreempted(),
      };
    }

    const { anchoredDocIds, anchoredHighlightDocIds } = extractLocalSyncEvidence(snapshot);

    const hydrateExit = await Effect.runPromiseExit(
      fetchAndHydrateReaderBundles({
        client: params.readerClient,
        token: params.localState.readwiseAccessToken,
        updatedAfter,
        rules: sharedConfig.sources.readwiseReader.admission,
        anchoredDocIds,
        anchoredHighlightDocIds,
        pendingRetryDocIds: prevCursor.pendingRetryDocIds,
        now: nowFn,
        onPhaseChange: (phase) => {
          params.onProgress?.({ phase, cancellable: true });
        },
        onProgress: (detail) => {
          params.onProgress?.({ detail: redactDescriptor(detail, secrets), cancellable: true });
        },
      }),
      { signal: control.networkSignal },
    );

    if (Exit.isFailure(hydrateExit)) {
      if (Exit.hasInterrupts(hydrateExit) || isNetworkCancelled()) {
        return {
          kind: 'completed',
          report: buildTerminalReport({
            runId,
            trigger: params.trigger,
            startedAt,
            finishedAt: new Date(nowFn()).toISOString(),
            status: 'cancelled',
            fullRescan,
            warnings,
          }),
          nextCursor: prevCursor,
          preempted: isPreempted(),
        };
      }
      const error = Cause.squash(hydrateExit.cause);
      if (error instanceof SourceAuthError) {
        return {
          kind: 'token_invalidated',
          error: createRedactedUserError(
            error.code,
            { kind: 'token_invalid' },
            true,
            nowFn(),
            secrets,
            error.message,
          ),
        };
      }
      if (error instanceof SourceRateLimitError) {
        return {
          kind: 'completed',
          report: buildTerminalReport({
            runId,
            trigger: params.trigger,
            startedAt,
            finishedAt: new Date(nowFn()).toISOString(),
            status: 'failed',
            fullRescan,
            warnings,
            fatalError: createRedactedUserError(
              error.code,
              { kind: 'rate_limited' },
              true,
              nowFn(),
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
          kind: 'completed',
          report: buildTerminalReport({
            runId,
            trigger: params.trigger,
            startedAt,
            finishedAt: new Date(nowFn()).toISOString(),
            status: 'failed',
            fullRescan,
            warnings,
            fatalError: createRedactedUserError(
              error.code,
              error.status === 429
                ? { kind: 'rate_limited' }
                : { kind: 'raw', detail },
              true,
              nowFn(),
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
        kind: 'completed',
        report: buildTerminalReport({
          runId,
          trigger: params.trigger,
          startedAt,
          finishedAt: new Date(nowFn()).toISOString(),
          status: 'failed',
          fullRescan,
          warnings,
          fatalError: createRedactedUserError(
            'READER_SYNC_ERROR',
            { kind: 'raw', detail: unexpectedDetail },
            true,
            nowFn(),
            secrets,
            unexpectedDetail,
          ),
        }),
        nextCursor: prevCursor,
        preempted: false,
      };
    }

    const hydrated = hydrateExit.value;

    const updatedAfterUsed =
      updatedAfter === null || updatedAfter.trim().length === 0
        ? null
        : subtractSeconds(updatedAfter, DEFAULT_OVERLAP_SECONDS);
    catalogIngest = {
      payload: {
        rawItems: hydrated.rawItems,
        catalogCoverage: hydrated.catalogCoverage,
      },
      scanStartedAt: hydrated.scanStartedAt,
      maxRemoteUpdatedAt: hydrated.maxRemoteUpdatedAt,
      updatedAfterUsed,
      includePureFeed: sharedConfig.sources.readwiseReader.importRules.includePureFeed,
      token: params.localState.readwiseAccessToken,
    };

    const admittedDocCount = hydrated.bundles.length;
    const fetchedDocCount = hydrated.bundles.length + hydrated.skippedByAdmissionCount;

    if (isNetworkCancelled()) {
      return {
        kind: 'completed',
        report: buildTerminalReport({
          runId,
          trigger: params.trigger,
          startedAt,
          finishedAt: new Date(nowFn()).toISOString(),
          status: 'cancelled',
          fullRescan,
          fetchedDocCount,
          admittedDocCount,
          warnings,
        }),
        nextCursor: prevCursor,
        preempted: isPreempted(),
        catalogIngest,
      };
    }

    params.onProgress?.({
      phase: 'reconciling',
      detail: { kind: 'reconciling_docs', admittedDocCount },
      processedDocs: 0,
      totalDocs: admittedDocCount,
      cancellable: true,
    });

    const bundleTitleByDocId = new Map<string, string>();
    for (const bundle of hydrated.bundles) {
      bundleTitleByDocId.set(bundle.doc.remoteDocId, bundle.doc.title);
    }

    const batchResult = await reconcileBatch(hydrated.bundles, {
      snapshot,
      bindings,
      titleSanitization: sharedConfig.titleSanitization,
    });

    if (isNetworkCancelled()) {
      return {
        kind: 'completed',
        report: buildTerminalReport({
          runId,
          trigger: params.trigger,
          startedAt,
          finishedAt: new Date(nowFn()).toISOString(),
          status: 'cancelled',
          fullRescan,
          fetchedDocCount,
          admittedDocCount,
          warnings,
        }),
        nextCursor: prevCursor,
        preempted: isPreempted(),
        catalogIngest,
      };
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
    const sdkLayer = LogseqSdk.layer(params.sdk);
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
      if (control.shouldStopBeforeNextDoc() || control.hardAbortSignal.aborted) {
        wasCancelled = true;
        break;
      }

      for (const warning of plan.warnings) {
        warnings.push(redactWarning(warning, secrets));
      }

      const execExit = await Effect.runPromiseExit(
        executeDocumentMutationPlan(plan, execCtx).pipe(Effect.provide(sdkLayer)),
        { signal: control.hardAbortSignal },
      );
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
        if (Exit.hasInterrupts(execExit) || control.hardAbortSignal.aborted) {
          wasCancelled = true;
          break;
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
        docErrors.push({
          sourceId: plan.sourceId,
          remoteDocId: plan.remoteDocId,
          title: rawTitle,
          code: 'DOC_MUTATION_FAILED',
          rawMessage: redactedMessage,
          occurredAt: new Date(nowFn()).toISOString(),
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

    const finishedAt = new Date(nowFn()).toISOString();
    const resolvedRetryDocIds = new Set<string>(succeededDocIds);
    if (!wasCancelled) {
      for (const clearedId of hydrated.clearedRetryDocIds) {
        resolvedRetryDocIds.add(clearedId);
      }
    }
    const nextPendingRetryDocIds = mergePendingRetryDocIds(
      prevCursor.pendingRetryDocIds,
      resolvedRetryDocIds,
      failedDocIds,
    );

    if (wasCancelled) {
      return {
        kind: 'completed',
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
        preempted: isPreempted(),
        catalogIngest,
      };
    }

    const failedCount = failedDocIds.length;
    const shouldAdvanceCursor = totalPlans === 0 || failedCount < totalPlans;
    const status: SyncReport['status'] =
      failedCount === 0 ? 'success' : shouldAdvanceCursor ? 'partial_failure' : 'failed';

    const nextCursor: ReadwiseCursorState = shouldAdvanceCursor
      ? {
          lastUpdatedAfter: fullRescan
            ? (hydrated.maxRemoteUpdatedAt ?? prevCursor.lastUpdatedAfter ?? finishedAt)
            : (maxIsoTimestamp(hydrated.maxRemoteUpdatedAt, prevCursor.lastUpdatedAfter) ??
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
      kind: 'completed',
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
      catalogIngest,
    };
  } catch (error) {
    if (
      (error instanceof Error && error.name === 'AbortError') ||
      control.networkSignal.aborted ||
      control.hardAbortSignal.aborted ||
      control.shouldStopBeforeNextDoc()
    ) {
      return {
        kind: 'completed',
        report: buildTerminalReport({
          runId,
          trigger: params.trigger,
          startedAt,
          finishedAt: new Date(nowFn()).toISOString(),
          status: 'cancelled',
          fullRescan,
        }),
        nextCursor: prevCursor,
        preempted: isPreempted(),
        ...(catalogIngest !== undefined ? { catalogIngest } : {}),
      };
    }
    const unexpectedDetail = redactError(error, secrets);
    return {
      kind: 'completed',
      report: buildTerminalReport({
        runId,
        trigger: params.trigger,
        startedAt,
        finishedAt: new Date(nowFn()).toISOString(),
        status: 'failed',
        fullRescan,
        fatalError: createRedactedUserError(
          'SYNC_UNEXPECTED_ERROR',
          { kind: 'raw', detail: unexpectedDetail },
          true,
          nowFn(),
          secrets,
          unexpectedDetail,
        ),
      }),
      nextCursor: prevCursor,
      preempted: false,
      ...(catalogIngest !== undefined ? { catalogIngest } : {}),
    };
  }
}
