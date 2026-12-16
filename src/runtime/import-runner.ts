import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import type { CatalogManager } from '../catalog/catalog-manager';
import { redactError, redactText } from '../dev/redact';
import type {
  ReferencePageIdentity,
  RemoteDocBundle,
  RemoteDocumentNote,
  RemoteHighlight,
  UserFacingError,
} from '../domain/types';
import {
  redactDescriptor,
  redactWarning,
  type ProgressDescriptor,
  type SyncWarning,
} from '../i18n/descriptors';
import { LogseqSdk } from '../logseq/logseq-sdk';
import { executeDocumentMutationPlan } from '../logseq/mutation-executor';
import {
  SourceAuthError,
  SourceRateLimitError,
  SourceTransientError,
} from '../sources/readwise/errors';
import type { RawReaderItem, ReaderHttpClient } from '../sources/readwise/http-client';
import {
  createWaitHooks,
  fetchAllListPages,
  fetchItemById,
  subtractSeconds,
} from '../sources/readwise/list-pager';
import {
  READWISE_READER_SOURCE_ID,
  classifyRawItem,
  normalizeMultilineText,
  parseRemoteDocumentMeta,
  readNonEmptyString,
  type CachedHighlightRecord,
} from '../sources/readwise/parser';
import { reconcileDocument } from '../reconcile/reconcile-doc';
import {
  buildMutationExecutionContext,
  buildTokenSecrets,
  createRedactedUserError,
  prepareGraphWriteSession,
  type GraphJobTerminalFailure,
} from './write-session';

const HIGHLIGHT_DELTA_OVERLAP_SECONDS = 60;

export interface ExecuteImportRunParams {
  readonly sdk: ILSPluginUser;
  readonly readerClient: Pick<ReaderHttpClient, 'listPage'>;
  readonly catalogManager: CatalogManager;
  readonly token: string;
  readonly remoteDocId: string;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly onPhase?: (phase: 'fetching_doc' | 'writing_graph', detail?: ProgressDescriptor) => void;
}

export type ImportExecutionOutcome =
  | {
      readonly kind: 'imported';
      readonly remoteDocId: string;
      readonly page: ReferencePageIdentity;
      readonly action: 'created' | 'updated' | 'noop';
      readonly warnings: readonly SyncWarning[];
    }
  | { readonly kind: 'not_found'; readonly remoteDocId: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'transient_error'; readonly error: UserFacingError }
  | GraphJobTerminalFailure;

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareHighlights(a: RemoteHighlight, b: RemoteHighlight): number {
  const offsetA = a.sortOrder.locationOffset ?? Number.POSITIVE_INFINITY;
  const offsetB = b.sortOrder.locationOffset ?? Number.POSITIVE_INFINITY;
  if (offsetA !== offsetB) {
    return offsetA - offsetB;
  }
  const createdDiff = compareLex(a.sortOrder.createdAt, b.sortOrder.createdAt);
  if (createdDiff !== 0) {
    return createdDiff;
  }
  return compareLex(a.sortOrder.remoteHighlightId, b.sortOrder.remoteHighlightId);
}

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return error instanceof Error && error.name === 'AbortError';
}

function createAbortError(message = 'Import aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

async function runSourceEffect<A, E>(
  effect: Effect.Effect<A, E>,
  signal?: AbortSignal,
): Promise<A> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const exit = await Effect.runPromiseExit(effect, signal ? { signal } : undefined);
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  if (Exit.hasInterrupts(exit) || signal?.aborted) {
    throw createAbortError();
  }
  throw Cause.squash(exit.cause);
}

function pickFetchedDoc(
  items: readonly RawReaderItem[],
  remoteDocId: string,
): RawReaderItem | null {
  const exactDoc = items.find(
    (item) => readNonEmptyString(item.id) === remoteDocId && classifyRawItem(item) === 'doc',
  );
  if (exactDoc) {
    return exactDoc;
  }
  const exactAny = items.find((item) => readNonEmptyString(item.id) === remoteDocId);
  if (exactAny) {
    return exactAny;
  }
  const firstDoc = items.find((item) => classifyRawItem(item) === 'doc');
  if (firstDoc) {
    return firstDoc;
  }
  return items[0] ?? null;
}

function assembleSingleImportBundle(
  rawDoc: RawReaderItem,
  remoteDocId: string,
  cachedHighlights: readonly CachedHighlightRecord[],
): RemoteDocBundle {
  const docMeta = parseRemoteDocumentMeta(rawDoc, remoteDocId);
  const inlineDocNote = normalizeMultilineText(rawDoc.notes);
  const documentNotes: readonly RemoteDocumentNote[] =
    inlineDocNote.length > 0
      ? [
          {
            sourceId: READWISE_READER_SOURCE_ID,
            remoteNoteId: remoteDocId,
            text: inlineDocNote,
            updatedAt: docMeta.updatedAt,
          },
        ]
      : [];

  const highlights: RemoteHighlight[] = [];
  for (const record of cachedHighlights) {
    if (record.content.length === 0 && record.notes.length === 0) {
      continue;
    }
    highlights.push({
      sourceId: READWISE_READER_SOURCE_ID,
      remoteHighlightId: record.id,
      text: record.content,
      note: record.notes,
      tags: record.tags,
      sourceItemUrl: record.url,
      sortOrder: {
        locationOffset: record.locationOffset,
        createdAt: record.createdAt,
        remoteHighlightId: record.id,
      },
      updatedAt: record.updatedAt,
    });
  }
  highlights.sort(compareHighlights);

  return {
    doc: docMeta,
    documentNotes,
    highlights,
    isCompleteChildrenSnapshot: true,
  };
}

function mapReaderError(
  error: unknown,
  signal: AbortSignal | undefined,
  nowMs: number,
  secrets: readonly string[],
): ImportExecutionOutcome {
  if (error instanceof SourceAuthError) {
    return {
      kind: 'token_invalidated',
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
  if (isAbortLikeError(error, signal)) {
    return { kind: 'cancelled' };
  }
  if (error instanceof SourceRateLimitError) {
    return {
      kind: 'transient_error',
      error: createRedactedUserError(
        error.code,
        { kind: 'rate_limited' },
        true,
        nowMs,
        secrets,
        error.message,
      ),
    };
  }
  if (error instanceof SourceTransientError) {
    const detail = redactText(error.message, secrets);
    return {
      kind: 'transient_error',
      error: createRedactedUserError(
        error.code,
        error.status === 429 ? { kind: 'rate_limited' } : { kind: 'raw', detail },
        true,
        nowMs,
        secrets,
        error.message,
      ),
    };
  }
  const detail = redactError(error, secrets);
  return {
    kind: 'transient_error',
    error: createRedactedUserError(
      'IMPORT_FETCH_FAILED',
      { kind: 'raw', detail },
      true,
      nowMs,
      secrets,
      detail,
    ),
  };
}

type RemoteImportFetchResult =
  | {
      readonly kind: 'ok';
      readonly rawDoc: RawReaderItem;
      readonly deltaHighlights: readonly RawReaderItem[];
      readonly deltaNotes: readonly RawReaderItem[];
      readonly deltaStartedAt: string;
    }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'error'; readonly outcome: ImportExecutionOutcome };

export async function executeImportRun(
  params: ExecuteImportRunParams,
): Promise<ImportExecutionOutcome> {
  const nowFn = params.now ?? (() => Date.now());
  const secrets = buildTokenSecrets(params.token);

  try {
    if (params.signal?.aborted) {
      return { kind: 'cancelled' };
    }

    if (params.token.trim().length === 0) {
      const sessionResult = await prepareGraphWriteSession({
        sdk: params.sdk,
        token: params.token,
        signal: params.signal,
        now: nowFn,
      });
      if (!sessionResult.ok) {
        return sessionResult.failure;
      }
      return {
        kind: 'token_invalidated',
        error: createRedactedUserError(
          'READER_AUTH_INVALID',
          { kind: 'token_missing' },
          true,
          nowFn(),
          secrets,
        ),
      };
    }

    params.onPhase?.('fetching_doc');

    const fetchAbortController = new AbortController();
    const fetchSignal = fetchAbortController.signal;
    const onParentAbort = () => {
      fetchAbortController.abort();
    };
    params.signal?.addEventListener('abort', onParentAbort, { once: true });

    const emitFetchProgress = (detail: ProgressDescriptor) => {
      if (!fetchSignal.aborted) {
        params.onPhase?.('fetching_doc', redactDescriptor(detail, secrets));
      }
    };

    const sessionPromise = prepareGraphWriteSession({
      sdk: params.sdk,
      token: params.token,
      signal: params.signal,
      now: nowFn,
    });

    const remoteFetchPromise: Promise<RemoteImportFetchResult> = (async (): Promise<RemoteImportFetchResult> => {
      let fetchedItems: readonly RawReaderItem[];
      try {
        fetchedItems = await runSourceEffect(
          fetchItemById({
            client: params.readerClient,
            token: params.token,
            id: params.remoteDocId,
            hooks: createWaitHooks({ kind: 'fetch_doc' }, emitFetchProgress),
          }),
          fetchSignal,
        );
      } catch (error) {
        return {
          kind: 'error',
          outcome: mapReaderError(error, fetchSignal, nowFn(), secrets),
        };
      }

      if (fetchSignal.aborted) {
        return { kind: 'error', outcome: { kind: 'cancelled' } };
      }

      const rawDoc = pickFetchedDoc(fetchedItems, params.remoteDocId);
      if (rawDoc === null) {
        return { kind: 'not_found' };
      }

      const hlState = await params.catalogManager.getHighlightsForImport(params.token);
      if (fetchSignal.aborted) {
        return { kind: 'error', outcome: { kind: 'cancelled' } };
      }

      const deltaStartedAt = new Date(nowFn()).toISOString();
      const effectiveUpdatedAfter =
        hlState.highlightsSyncedThrough !== null
          ? subtractSeconds(hlState.highlightsSyncedThrough, HIGHLIGHT_DELTA_OVERLAP_SECONDS)
          : undefined;

      let deltaHighlights: readonly RawReaderItem[];
      let deltaNotes: readonly RawReaderItem[];
      try {
        const hlPage = await runSourceEffect(
          fetchAllListPages({
            client: params.readerClient,
            token: params.token,
            baseParams:
              effectiveUpdatedAfter !== undefined
                ? { category: 'highlight', updatedAfter: effectiveUpdatedAfter }
                : { category: 'highlight' },
            onProgress: emitFetchProgress,
          }),
          fetchSignal,
        );
        deltaHighlights = hlPage.items;

        if (effectiveUpdatedAfter !== undefined) {
          const notePage = await runSourceEffect(
            fetchAllListPages({
              client: params.readerClient,
              token: params.token,
              baseParams: { category: 'note', updatedAfter: effectiveUpdatedAfter },
              onProgress: emitFetchProgress,
            }),
            fetchSignal,
          );
          deltaNotes = notePage.items;
        } else {
          deltaNotes = [];
        }
      } catch (error) {
        return {
          kind: 'error',
          outcome: mapReaderError(error, fetchSignal, nowFn(), secrets),
        };
      }

      if (fetchSignal.aborted) {
        return { kind: 'error', outcome: { kind: 'cancelled' } };
      }

      return {
        kind: 'ok',
        rawDoc,
        deltaHighlights,
        deltaNotes,
        deltaStartedAt,
      };
    })().catch((error: unknown): RemoteImportFetchResult => ({
      kind: 'error',
      outcome: mapReaderError(error, fetchSignal, nowFn(), secrets),
    }));

    let sessionResult;
    let remoteResult: RemoteImportFetchResult;
    try {
      sessionResult = await sessionPromise;
      if (!sessionResult.ok) {
        fetchAbortController.abort();
        return sessionResult.failure;
      }

      if (params.signal?.aborted) {
        fetchAbortController.abort();
        return { kind: 'cancelled' };
      }

      remoteResult = await remoteFetchPromise;
    } finally {
      fetchAbortController.abort();
      params.signal?.removeEventListener('abort', onParentAbort);
    }

    if (params.signal?.aborted) {
      return { kind: 'cancelled' };
    }

    if (remoteResult.kind === 'error') {
      return remoteResult.outcome;
    }

    if (remoteResult.kind === 'not_found') {
      try {
        await params.catalogManager.evictDoc(params.remoteDocId);
      } catch (error) {
        console.error(
          '[logseq-folio] failed to evict missing doc from catalog cache',
          redactError(error, secrets),
        );
      }
      return { kind: 'not_found', remoteDocId: params.remoteDocId };
    }

    const { sharedConfig, snapshot, bindings } = sessionResult.session;
    const warnings: SyncWarning[] = [...sessionResult.session.warnings];
    const { rawDoc, deltaHighlights, deltaNotes, deltaStartedAt } = remoteResult;

    try {
      await params.catalogManager.mergeImportDelta({
        token: params.token,
        rawDoc,
        deltaHighlights,
        deltaNotes,
        nextHighlightsWatermark: deltaStartedAt,
        includePureFeed: sharedConfig.sources.readwiseReader.importRules.includePureFeed,
      });
    } catch (error) {
      console.error(
        '[logseq-folio] failed to merge import delta into catalog cache',
        redactError(error, secrets),
      );
    }

    const mergedState = await params.catalogManager.getHighlightsForImport(params.token);
    const docHighlights = mergedState.byDocId[params.remoteDocId] ?? [];
    const bundle = assembleSingleImportBundle(rawDoc, params.remoteDocId, docHighlights);

    if (params.signal?.aborted) {
      return { kind: 'cancelled' };
    }

    params.onPhase?.('writing_graph');

    const plan = await reconcileDocument(bundle, {
      snapshot,
      bindings,
      titleSanitization: sharedConfig.titleSanitization,
    });

    for (const warning of plan.warnings) {
      warnings.push(redactWarning(warning, secrets));
    }

    if (params.signal?.aborted) {
      return { kind: 'cancelled' };
    }

    const execCtx = buildMutationExecutionContext(snapshot, bindings);

    const execExit = await Effect.runPromiseExit(
      executeDocumentMutationPlan(plan, execCtx).pipe(Effect.provide(LogseqSdk.layer(params.sdk))),
      params.signal ? { signal: params.signal } : undefined,
    );
    if (Exit.isFailure(execExit)) {
      if (Exit.hasInterrupts(execExit) || params.signal?.aborted) {
        return { kind: 'cancelled' };
      }
      const error = Cause.squash(execExit.cause);
      const detail = redactError(error, secrets);
      return {
        kind: 'transient_error',
        error: createRedactedUserError(
          'IMPORT_WRITE_FAILED',
          { kind: 'raw', detail },
          true,
          nowFn(),
          secrets,
          detail,
        ),
      };
    }
    const execResult = execExit.value;

    let page: ReferencePageIdentity;
    if (plan.targetPage.kind === 'existing') {
      page = {
        entityId: plan.targetPage.entityId,
        uuid: plan.targetPage.uuid,
        title: plan.targetPage.title,
      };
    } else {
      const resolved = execResult.resolvedTempRefs.get(plan.targetPage.tempId);
      if (!resolved) {
        return {
          kind: 'transient_error',
          error: createRedactedUserError(
            'IMPORT_PAGE_UNRESOLVED',
            { kind: 'import_page_unresolved', tempId: plan.targetPage.tempId },
            true,
            nowFn(),
            secrets,
          ),
        };
      }
      page = {
        entityId: resolved.entityId,
        uuid: resolved.uuid,
        title: plan.targetPage.title,
      };
    }

    const action: 'created' | 'updated' | 'noop' = plan.isNoOp
      ? 'noop'
      : plan.targetPage.kind === 'created'
        ? 'created'
        : 'updated';

    return {
      kind: 'imported',
      remoteDocId: params.remoteDocId,
      page,
      action,
      warnings,
    };
  } catch (error) {
    if (isAbortLikeError(error, params.signal)) {
      return { kind: 'cancelled' };
    }
    const detail = redactError(error, secrets);
    return {
      kind: 'transient_error',
      error: createRedactedUserError(
        'IMPORT_UNEXPECTED_ERROR',
        { kind: 'raw', detail },
        true,
        nowFn(),
        secrets,
        detail,
      ),
    };
  }
}
