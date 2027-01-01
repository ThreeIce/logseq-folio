import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import type { CatalogCoordinator } from '../catalog/catalog-coordinator';
import { redactError, redactText } from '../dev/redact';
import type {
  DuplicateAnchorConflict,
  ReferencePageIdentity,
  RemoteDocBundle,
  SourceId,
  UserFacingError,
} from '../domain/types';
import {
  redactDescriptor,
  redactWarning,
  SOURCE_ERROR_CODES,
  type ProgressDescriptor,
  type SyncWarning,
} from '../i18n/descriptors';
import type { LogseqSdk } from '../logseq/logseq-sdk';
import { executeDocumentMutationPlan } from '../logseq/mutation-executor';
import { redactDuplicateConflict } from '../reconcile/duplicate-conflicts';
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
  mapSourceAuthDescriptor,
  prepareGraphWriteSession,
  type GraphJobTerminalFailure,
} from './write-session';

export interface ExecuteImportRunParams {
  readonly sourceAdapter: Pick<SourceAdapter, 'sourceId' | 'fetchSingleDoc'>;
  readonly token: string;
  readonly userId?: string | null;
  readonly remoteDocId: string;
  readonly catalogCoordinator?: CatalogCoordinator;
  readonly onPhase?: (phase: 'fetching_doc' | 'writing_graph', detail?: ProgressDescriptor) => void;
}

export type ImportExecutionOutcome =
  | {
      readonly kind: 'imported';
      readonly remoteDocId: string;
      readonly page: ReferencePageIdentity;
      readonly action: 'created' | 'updated' | 'noop';
      readonly warnings: readonly SyncWarning[];
      readonly duplicateConflicts?: readonly DuplicateAnchorConflict[];
    }
  | {
      readonly kind: 'duplicate_page';
      readonly remoteDocId: string;
      readonly conflict: DuplicateAnchorConflict;
    }
  | { readonly kind: 'not_found'; readonly remoteDocId: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'transient_error'; readonly error: UserFacingError }
  | GraphJobTerminalFailure;

function mapSourceError(
  sourceId: SourceId,
  error: unknown,
  nowMs: number,
  secrets: readonly string[],
): ImportExecutionOutcome {
  if (error instanceof SourceAuthError) {
    return {
      kind: 'token_invalidated',
      sourceId,
      error: createRedactedUserError(
        error.code,
        mapSourceAuthDescriptor(sourceId, error),
        true,
        nowMs,
        secrets,
        error.message,
      ),
    };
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

export function executeImportRun(
  params: ExecuteImportRunParams,
): Effect.Effect<ImportExecutionOutcome, never, LogseqSdk> {
  return Effect.gen(function* () {
    const sourceId = params.sourceAdapter.sourceId;
    const secrets = buildTokenSecrets(params.token);

    const unexpectedFailure = (error: unknown): Effect.Effect<ImportExecutionOutcome> =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const detail = redactError(error, secrets);
        return {
          kind: 'transient_error' as const,
          error: createRedactedUserError(
            'IMPORT_UNEXPECTED_ERROR',
            { kind: 'raw', detail },
            true,
            nowMs,
            secrets,
            detail,
          ),
        };
      });

    if (params.token.trim().length === 0) {
      const sessionExit = yield* Effect.exit(
        prepareGraphWriteSession({ sourceId, token: params.token }),
      );
      if (Exit.isFailure(sessionExit)) {
        if (Exit.hasInterrupts(sessionExit)) {
          return yield* Effect.interrupt;
        }
        return yield* unexpectedFailure(Cause.squash(sessionExit.cause));
      }
      if (!sessionExit.value.ok) {
        return sessionExit.value.failure;
      }
      const nowMs = yield* Clock.currentTimeMillis;
      return {
        kind: 'token_invalidated' as const,
        sourceId,
        error: createRedactedUserError(
          sourceId === 'zotero' ? SOURCE_ERROR_CODES.zoteroKeyInvalid : 'READER_AUTH_INVALID',
          { kind: 'token_missing', sourceId },
          true,
          nowMs,
          secrets,
        ),
      };
    }

    params.onPhase?.('fetching_doc');

    let fetchActive = true;
    const emitFetchProgress = (detail: ProgressDescriptor): void => {
      if (fetchActive) {
        params.onPhase?.('fetching_doc', redactDescriptor(detail, secrets));
      }
    };

    const commitGate = yield* Deferred.make<SingleDocCommitGate>();
    const remoteFiber = yield* Effect.forkChild(
      params.sourceAdapter
        .fetchSingleDoc({
          credentials: {
            token: params.token,
            ...(params.userId !== undefined ? { userId: params.userId } : {}),
          },
          remoteDocId: params.remoteDocId,
          ...(params.catalogCoordinator !== undefined
            ? { catalogCoordinator: params.catalogCoordinator }
            : {}),
          beforeCommit: Deferred.await(commitGate),
          onProgress: emitFetchProgress,
        })
        .pipe(Effect.exit),
      { startImmediately: true },
    );

    const cleanupSpeculativeFetch = Effect.gen(function* () {
      fetchActive = false;
      yield* Deferred.succeed(commitGate, { commit: false });
      yield* Fiber.interrupt(remoteFiber);
    });

    const parallelResult = yield* Effect.gen(function* () {
      const sessionExit = yield* Effect.exit(
        prepareGraphWriteSession({ sourceId, token: params.token }),
      );
      if (Exit.isFailure(sessionExit)) {
        if (Exit.hasInterrupts(sessionExit)) {
          return yield* Effect.interrupt;
        }
        return {
          kind: 'done' as const,
          outcome: yield* unexpectedFailure(Cause.squash(sessionExit.cause)),
        };
      }

      const sessionResult = sessionExit.value;
      if (!sessionResult.ok) {
        return { kind: 'done' as const, outcome: sessionResult.failure };
      }

      yield* Deferred.succeed(commitGate, {
        commit: true,
        ...(sourceId === 'readwise-reader'
          ? {
              includePureFeed:
                sessionResult.session.sharedConfig.sources['readwise-reader'].importRules
                  .includePureFeed,
            }
          : {}),
      });

      const remoteExit: Exit.Exit<RemoteDocBundle, unknown> = yield* Fiber.join(remoteFiber);
      if (Exit.isFailure(remoteExit)) {
        if (Exit.hasInterrupts(remoteExit)) {
          return { kind: 'done' as const, outcome: { kind: 'cancelled' as const } };
        }
        const error = Cause.squash(remoteExit.cause);
        if (error instanceof SourceNotFoundError) {
          return {
            kind: 'done' as const,
            outcome: { kind: 'not_found' as const, remoteDocId: params.remoteDocId },
          };
        }
        const nowMs = yield* Clock.currentTimeMillis;
        return { kind: 'done' as const, outcome: mapSourceError(sourceId, error, nowMs, secrets) };
      }

      return {
        kind: 'ready' as const,
        session: sessionResult.session,
        bundle: remoteExit.value,
      };
    }).pipe(Effect.ensuring(cleanupSpeculativeFetch));

    if (parallelResult.kind === 'done') {
      return parallelResult.outcome;
    }

    const { sharedConfig, snapshot, bindings } = parallelResult.session;
    const warnings: SyncWarning[] = [...parallelResult.session.warnings];
    const { bundle } = parallelResult;

    params.onPhase?.('writing_graph');

    const reconcileExit = yield* Effect.exit(
      Effect.promise(() =>
        reconcileDocument(bundle, {
          snapshot,
          bindings,
          titleSanitization: sharedConfig.titleSanitization,
          propOptions: sharedConfig.bindings.propOptions,
        }),
      ),
    );
    if (Exit.isFailure(reconcileExit)) {
      if (Exit.hasInterrupts(reconcileExit)) {
        return yield* Effect.interrupt;
      }
      return yield* unexpectedFailure(Cause.squash(reconcileExit.cause));
    }

    const plan = reconcileExit.value;
    for (const warning of plan.warnings) {
      warnings.push(redactWarning(warning, secrets));
    }

    if (plan.rejectedByDuplicatePage !== undefined) {
      return {
        kind: 'duplicate_page' as const,
        remoteDocId: params.remoteDocId,
        conflict: redactDuplicateConflict(plan.rejectedByDuplicatePage, secrets),
      };
    }

    const execCtx = buildMutationExecutionContext(snapshot, bindings);
    const execExit = yield* Effect.exit(executeDocumentMutationPlan(plan, execCtx));
    if (Exit.isFailure(execExit)) {
      if (Exit.hasInterrupts(execExit)) {
        return yield* Effect.interrupt;
      }
      const error = Cause.squash(execExit.cause);
      const detail = redactError(error, secrets);
      const nowMs = yield* Clock.currentTimeMillis;
      return {
        kind: 'transient_error' as const,
        error: createRedactedUserError(
          'IMPORT_WRITE_FAILED',
          { kind: 'raw', detail },
          true,
          nowMs,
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
        const nowMs = yield* Clock.currentTimeMillis;
        return {
          kind: 'transient_error' as const,
          error: createRedactedUserError(
            'IMPORT_PAGE_UNRESOLVED',
            { kind: 'import_page_unresolved', tempId: plan.targetPage.tempId },
            true,
            nowMs,
            secrets,
          ),
        };
      }
      page = {
        entityId: resolved.entityId,
        uuid: resolved.uuid,
        title: resolved.title ?? plan.targetPage.title,
      };
    }

    const action: 'created' | 'updated' | 'noop' = plan.isNoOp
      ? 'noop'
      : plan.targetPage.kind === 'created'
        ? 'created'
        : 'updated';

    const duplicateConflicts =
      plan.duplicateConflicts && plan.duplicateConflicts.length > 0
        ? plan.duplicateConflicts.map((conflict) => redactDuplicateConflict(conflict, secrets))
        : undefined;

    return {
      kind: 'imported' as const,
      remoteDocId: params.remoteDocId,
      page,
      action,
      warnings,
      ...(duplicateConflicts !== undefined ? { duplicateConflicts } : {}),
    };
  });
}
