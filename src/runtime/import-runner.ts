import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { redactError, redactText } from '../dev/redact';
import type { ReferencePageIdentity, RemoteDocBundle, UserFacingError } from '../domain/types';
import {
  redactDescriptor,
  redactWarning,
  type ProgressDescriptor,
  type SyncWarning,
} from '../i18n/descriptors';
import { LogseqSdk } from '../logseq/logseq-sdk';
import { executeDocumentMutationPlan } from '../logseq/mutation-executor';
import { reconcileDocument } from '../reconcile/reconcile-doc';
import {
  SourceAuthError,
  SourceNotFoundError,
  SourceRateLimitError,
  SourceTransientError,
  type SingleDocCommitGate,
  type SourceAdapter,
} from '../sources/types';
import {
  buildMutationExecutionContext,
  buildTokenSecrets,
  createRedactedUserError,
  prepareGraphWriteSession,
  type GraphJobTerminalFailure,
} from './write-session';

export interface ExecuteImportRunParams {
  readonly sdk: ILSPluginUser;
  readonly sourceAdapter: Pick<SourceAdapter, 'fetchSingleDoc'>;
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

function makeClockFromNow(nowFn: () => number): Clock.Clock {
  const live = Effect.runSync(Clock.clockWith(Effect.succeed));
  return {
    currentTimeMillisUnsafe: () => nowFn(),
    currentTimeMillis: Effect.sync(() => nowFn()),
    monotonicTimeNanosUnsafe: () => BigInt(Math.floor(nowFn())) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(Math.floor(nowFn())) * 1_000_000n),
    currentTimeNanosUnsafe: () => BigInt(Math.floor(nowFn())) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(Math.floor(nowFn())) * 1_000_000n),
    sleep: (duration) => live.sleep(duration),
  };
}

async function runSourceEffect<A, E>(
  effect: Effect.Effect<A, E>,
  signal?: AbortSignal,
  now?: () => number,
): Promise<A> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const provided = now ? Effect.provideService(effect, Clock.Clock, makeClockFromNow(now)) : effect;
  const exit = await Effect.runPromiseExit(provided, signal ? { signal } : undefined);
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  if (Exit.hasInterrupts(exit) || signal?.aborted) {
    throw createAbortError();
  }
  throw Cause.squash(exit.cause);
}

function mapSourceError(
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
  | { readonly kind: 'ok'; readonly bundle: RemoteDocBundle }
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

    let resolveCommitGate!: (gate: SingleDocCommitGate) => void;
    const commitGatePromise = new Promise<SingleDocCommitGate>((resolve) => {
      resolveCommitGate = resolve;
    });

    const sessionPromise = prepareGraphWriteSession({
      sdk: params.sdk,
      token: params.token,
      signal: params.signal,
      now: nowFn,
    });

    const remoteFetchPromise: Promise<RemoteImportFetchResult> = runSourceEffect(
      params.sourceAdapter.fetchSingleDoc({
        credentials: { token: params.token },
        remoteDocId: params.remoteDocId,
        beforeCommit: Effect.promise(() => commitGatePromise),
        onProgress: emitFetchProgress,
      }),
      fetchSignal,
      params.now,
    )
      .then((bundle): RemoteImportFetchResult => ({ kind: 'ok', bundle }))
      .catch((error: unknown): RemoteImportFetchResult => {
        if (error instanceof SourceNotFoundError) {
          return { kind: 'not_found' };
        }
        return {
          kind: 'error',
          outcome: mapSourceError(error, fetchSignal, nowFn(), secrets),
        };
      });

    let sessionResult;
    let remoteResult: RemoteImportFetchResult;
    try {
      sessionResult = await sessionPromise;
      if (!sessionResult.ok) {
        resolveCommitGate({ commit: false });
        fetchAbortController.abort();
        return sessionResult.failure;
      }

      if (params.signal?.aborted) {
        resolveCommitGate({ commit: false });
        fetchAbortController.abort();
        return { kind: 'cancelled' };
      }

      resolveCommitGate({
        commit: true,
        includePureFeed:
          sessionResult.session.sharedConfig.sources.readwiseReader.importRules.includePureFeed,
      });

      remoteResult = await remoteFetchPromise;
    } finally {
      resolveCommitGate({ commit: false });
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
      return { kind: 'not_found', remoteDocId: params.remoteDocId };
    }

    const { sharedConfig, snapshot, bindings } = sessionResult.session;
    const warnings: SyncWarning[] = [...sessionResult.session.warnings];
    const { bundle } = remoteResult;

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
