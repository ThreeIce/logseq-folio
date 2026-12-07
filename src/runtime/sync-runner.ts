import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { computeAdmissionRuleHash, type GraphSharedConfigV1 } from '../config/graph-config';
import type { PerGraphLocalState, ReadwiseCursorState } from '../config/local-config';
import { validateAndResolveConfig } from '../config/validator';
import { redactError, redactText, redactValue } from '../dev/redact';
import { parseAnchorKey } from '../domain/anchors';
import { getActivePropSpecs } from '../domain/schema-specs';
import type {
  DocumentSyncError,
  GraphSnapshot,
  PropValueType,
  ResolvedBindings,
  SyncReport,
  SyncRunPhase,
  SyncTrigger,
  UserFacingError,
} from '../domain/types';
import { JournalDateResolver } from '../logseq/codecs';
import { loadSharedConfig } from '../logseq/config-page-repo';
import { checkDbGraph } from '../logseq/db-guard';
import {
  executeDocumentMutationPlan,
  MutationAbortError,
  MutationStepError,
  type MutationExecutionContext,
  type ResolvedTempRef,
} from '../logseq/mutation-executor';
import { loadGraphSnapshot } from '../logseq/snapshot-loader';
import {
  ReaderAbortError,
  ReaderAuthError,
  ReaderTransientError,
  type ReaderHttpClient,
} from '../reader/http-client';
import { fetchAndHydrateReaderBundles } from '../reader/hydrator';
import { reconcileBatch } from '../reconcile/reconcile-batch';

export interface SyncProgressUpdate {
  readonly phase?: SyncRunPhase;
  readonly detail?: string;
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
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly onProgress?: (progress: SyncProgressUpdate) => void;
}

export type SyncExecutionOutcome =
  | {
      readonly kind: 'completed';
      readonly report: SyncReport;
      readonly nextCursor: ReadwiseCursorState;
    }
  | {
      readonly kind: 'token_invalidated';
      readonly error: UserFacingError;
    }
  | {
      readonly kind: 'config_missing';
      readonly error: UserFacingError;
    }
  | {
      readonly kind: 'invalid_config';
      readonly error: UserFacingError;
    }
  | {
      readonly kind: 'unsupported_graph';
      readonly reason: string;
    };

let runSequence = 0;

function generateRunId(nowMs: number): string {
  runSequence += 1;
  return `sync-${nowMs.toString(36)}-${runSequence.toString(36)}`;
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

function createRedactedUserError(
  code: string,
  message: string,
  recoverable: boolean,
  nowMs: number,
  secrets: readonly string[],
  detail?: string,
): UserFacingError {
  return {
    code,
    message: redactText(message, secrets),
    ...(detail !== undefined ? { detail: redactText(detail, secrets) } : {}),
    recoverable,
    occurredAt: new Date(nowMs).toISOString(),
  };
}

export function collectActiveBoundPropIdents(config: GraphSharedConfigV1): readonly string[] {
  const activeSpecs = getActivePropSpecs(config.features);
  const idents: string[] = [];
  const seen = new Set<string>();
  for (const spec of activeSpecs) {
    const binding = config.bindings.props[spec.slot];
    const ident =
      binding.mode === 'existing' ? binding.ident : (binding.resolvedIdent ?? spec.defaultIdent);
    if (ident.length > 0 && !seen.has(ident)) {
      seen.add(ident);
      idents.push(ident);
    }
  }
  return idents;
}

function extractAnchoredReadwiseDocIds(snapshot: GraphSnapshot): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const anchor of snapshot.pagesBySourceAnchor.keys()) {
    const parsed = parseAnchorKey(anchor);
    if (parsed !== null && parsed.source === 'readwise-reader' && parsed.kind === 'doc') {
      ids.add(parsed.remoteId);
    }
  }
  return ids;
}

function buildExecutionContext(
  sdk: ILSPluginUser,
  snapshot: GraphSnapshot,
  bindings: ResolvedBindings,
  signal?: AbortSignal,
): MutationExecutionContext {
  const propTypesByIdent = new Map<string, PropValueType | (string & {})>();
  for (const [ident, prop] of snapshot.schema.propertiesByIdent) {
    propTypesByIdent.set(ident, prop.type);
  }
  for (const boundProp of Object.values(bindings.props)) {
    if (!propTypesByIdent.has(boundProp.ident)) {
      propTypesByIdent.set(boundProp.ident, boundProp.type);
    }
  }

  const tagUuidByIdent = new Map<string, string>();
  for (const [ident, tag] of snapshot.schema.tagsByIdent) {
    if (tag.uuid.length > 0) {
      tagUuidByIdent.set(ident, tag.uuid);
    }
  }
  for (const boundTag of Object.values(bindings.tags)) {
    if (boundTag.uuid && !tagUuidByIdent.has(boundTag.ident)) {
      tagUuidByIdent.set(boundTag.ident, boundTag.uuid);
    }
  }

  const existingPageUuids = new Set<string>();
  for (const page of snapshot.pagesBySourceAnchor.values()) {
    if (page.uuid.length > 0) {
      existingPageUuids.add(page.uuid);
    }
  }
  for (const page of snapshot.allPages) {
    if (page.uuid.length > 0) {
      existingPageUuids.add(page.uuid);
    }
  }

  return {
    propTypesByIdent,
    tagUuidByIdent,
    journalDates: new JournalDateResolver(sdk),
    existingPageUuids,
    sharedTempRefs: new Map<string, ResolvedTempRef>(),
    signal,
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
  readonly warnings?: readonly string[];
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
  const prevCursor = params.localState.readwiseCursor;
  const secrets = buildTokenSecrets(params.localState.readwiseAccessToken);

  let fullRescan = false;

  try {
    if (params.signal?.aborted) {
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
      };
    }

    const isDb = await checkDbGraph(params.sdk);
    if (!isDb) {
      return {
        kind: 'unsupported_graph',
        reason: 'Logseq Folio only supports Logseq DB graphs',
      };
    }

    const loadedConfig = await loadSharedConfig(params.sdk);
    if (loadedConfig === null) {
      return {
        kind: 'config_missing',
        error: createRedactedUserError(
          'CONFIG_PAGE_MISSING',
          'Shared plugin configuration page is missing from this graph',
          true,
          nowFn(),
          secrets,
        ),
      };
    }
    if (loadedConfig.error !== undefined || !loadedConfig.config) {
      return {
        kind: 'invalid_config',
        error: createRedactedUserError(
          'INVALID_GRAPH_CONFIG',
          loadedConfig.error ?? 'Graph shared configuration is malformed',
          true,
          nowFn(),
          secrets,
        ),
      };
    }

    const sharedConfig = loadedConfig.config;
    const admissionRuleHash = computeAdmissionRuleHash(sharedConfig);
    fullRescan =
      prevCursor.lastUpdatedAfter === null ||
      prevCursor.lastAdmissionRuleHash !== admissionRuleHash;
    const updatedAfter = fullRescan ? null : prevCursor.lastUpdatedAfter;

    if (params.signal?.aborted) {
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
      };
    }

    params.onProgress?.({ phase: 'loading_snapshot', cancellable: true });

    const activeBoundPropIdents = collectActiveBoundPropIdents(sharedConfig);
    const snapshot = await loadGraphSnapshot(params.sdk, activeBoundPropIdents);

    const validation = validateAndResolveConfig(sharedConfig, snapshot.schema, {
      allowPendingDefaults: false,
      allowMultiClassFallback: true,
    });
    if (!validation.ok) {
      return {
        kind: 'invalid_config',
        error: createRedactedUserError(
          'INVALID_CONFIG_BINDINGS',
          validation.issues.map((issue) => issue.message).join('; '),
          true,
          nowFn(),
          secrets,
        ),
      };
    }

    const bindings = validation.resolved;
    const warnings: string[] = [...validation.warnings];

    if (params.localState.readwiseAccessToken.trim().length === 0) {
      return {
        kind: 'token_invalidated',
        error: createRedactedUserError(
          'READER_AUTH_INVALID',
          'Readwise access token is missing',
          true,
          nowFn(),
          secrets,
        ),
      };
    }

    if (params.signal?.aborted) {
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
      };
    }

    const anchoredDocIds = extractAnchoredReadwiseDocIds(snapshot);

    let hydrated;
    try {
      hydrated = await fetchAndHydrateReaderBundles({
        client: params.readerClient,
        token: params.localState.readwiseAccessToken,
        updatedAfter,
        rules: sharedConfig.sources.readwiseReader.admission,
        anchoredDocIds,
        pendingRetryDocIds: prevCursor.pendingRetryDocIds,
        signal: params.signal,
        onPhaseChange: (phase) => {
          params.onProgress?.({ phase, cancellable: true });
        },
        onProgress: (detail) => {
          params.onProgress?.({ detail, cancellable: true });
        },
      });
    } catch (error) {
      if (error instanceof ReaderAuthError) {
        return {
          kind: 'token_invalidated',
          error: createRedactedUserError(error.code, error.message, true, nowFn(), secrets),
        };
      }
      if (error instanceof ReaderAbortError || params.signal?.aborted) {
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
        };
      }
      if (error instanceof ReaderTransientError) {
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
            fatalError: createRedactedUserError(error.code, error.message, true, nowFn(), secrets),
          }),
          nextCursor: prevCursor,
        };
      }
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
            redactError(error, secrets),
            true,
            nowFn(),
            secrets,
          ),
        }),
        nextCursor: prevCursor,
      };
    }

    const admittedDocCount = hydrated.bundles.length;
    const fetchedDocCount = hydrated.bundles.length + hydrated.skippedByAdmissionCount;

    if (params.signal?.aborted) {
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
      };
    }

    params.onProgress?.({
      phase: 'reconciling',
      detail: `正在计算 ${admittedDocCount} 篇准入文档的最小差异计划...`,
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
      features: sharedConfig.features,
      titleSanitization: sharedConfig.titleSanitization,
    });

    if (params.signal?.aborted) {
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
      };
    }

    const totalPlans = batchResult.plans.length;
    params.onProgress?.({
      phase: 'applying_mutations',
      detail: `正在写入 ${totalPlans} 篇文档...`,
      processedDocs: 0,
      totalDocs: totalPlans,
      cancellable: true,
    });

    const execCtx = buildExecutionContext(params.sdk, snapshot, bindings, params.signal);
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
      if (params.signal?.aborted) {
        wasCancelled = true;
        break;
      }

      for (const warning of plan.warnings) {
        warnings.push(redactText(warning, secrets));
      }

      try {
        const execResult = await executeDocumentMutationPlan(params.sdk, plan, execCtx);
        succeededDocIds.add(plan.remoteDocId);
        createdPages += execResult.createdPages;
        updatedPages += execResult.updatedPages;
        createdBlocks += execResult.createdBlocks;
        updatedBlocks += execResult.updatedBlocks;
        totalWriteCalls += execResult.writeCalls;
        if (execResult.isNoOp) {
          noOpDocs += 1;
        }
      } catch (error) {
        if (error instanceof MutationAbortError || params.signal?.aborted) {
          wasCancelled = true;
          break;
        }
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
          message: redactedMessage,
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
    };
  } catch (error) {
    if (error instanceof ReaderAbortError || params.signal?.aborted) {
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
      };
    }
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
          redactError(error, secrets),
          true,
          nowFn(),
          secrets,
        ),
      }),
      nextCursor: prevCursor,
    };
  }
}

export class SyncRunner {
  private inflightPromise: Promise<SyncExecutionOutcome> | null = null;
  private activeAbortController: AbortController | null = null;

  isRunning(): boolean {
    return this.inflightPromise !== null;
  }

  run(params: Omit<ExecuteSyncRunParams, 'signal'>): Promise<SyncExecutionOutcome> {
    if (this.inflightPromise !== null && !this.activeAbortController?.signal.aborted) {
      return this.inflightPromise;
    }

    const previousPromise = this.inflightPromise;
    const abortController = new AbortController();
    this.activeAbortController = abortController;

    const executeFresh = (): Promise<SyncExecutionOutcome> =>
      executeSyncRun({
        ...params,
        signal: abortController.signal,
      });

    const promise = (
      previousPromise !== null
        ? previousPromise.catch(() => undefined).then(executeFresh)
        : executeFresh()
    ).finally(() => {
      if (this.inflightPromise === promise) {
        this.inflightPromise = null;
      }
      if (this.activeAbortController === abortController) {
        this.activeAbortController = null;
      }
    });

    this.inflightPromise = promise;
    return promise;
  }

  cancel(): boolean {
    if (this.activeAbortController && !this.activeAbortController.signal.aborted) {
      this.activeAbortController.abort();
      return true;
    }
    return false;
  }
}
