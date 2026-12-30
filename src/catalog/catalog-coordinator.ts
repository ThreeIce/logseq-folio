import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as FiberHandle from 'effect/FiberHandle';
import * as FiberSet from 'effect/FiberSet';
import * as Ref from 'effect/Ref';
import * as Scope from 'effect/Scope';
import * as Semaphore from 'effect/Semaphore';
import * as SubscriptionRef from 'effect/SubscriptionRef';
import { redactError, redactText } from '../dev/redact';
import type { UserFacingError } from '../domain/types';
import type { ErrorDescriptor } from '../i18n/descriptors';
import {
  SourceAuthError,
  SourceRateLimitError,
  SourceTransientError,
  type CatalogDriverHost,
  type SourceCatalogDriver,
} from '../sources/types';
import {
  applyCatalogPatch,
  bindCatalogGraphState,
  createInitialCatalogState,
  evictCatalogDocs,
  hydrateDocsState,
  projectCatalogView,
  resetCatalogCacheState,
  setCatalogFreshness,
  toCatalogDocsCache,
  unbindCatalogGraphState,
  type CatalogState,
} from './catalog-reducer';
import { computeTokenFingerprint, type CatalogStorageShape } from './storage';
import type { CatalogIngestSyncParams, CatalogSnapshotView } from './types';

export interface CatalogCoordinatorOptions {
  readonly driver: SourceCatalogDriver;
  readonly storage: CatalogStorageShape;
  readonly cooldownMs?: number;
}

export interface BindGraphParams {
  readonly configPageUuid: string;
  readonly token: string;
  readonly includePureFeed?: boolean;
  readonly userId?: string | null;
}

export interface EnsureFreshForPickerParams {
  readonly token: string;
  readonly includePureFeed?: boolean;
  readonly userId?: string | null;
  readonly onAuthError?: (error: SourceAuthError) => void;
}

export interface AlignIncludePureFeedParams {
  readonly token: string;
  readonly nextIncludePureFeed: boolean;
  readonly userId?: string | null;
  readonly onAuthError?: (error: SourceAuthError) => void;
}

export interface RebuildFullParams {
  readonly token: string;
  readonly includePureFeed?: boolean;
  readonly userId?: string | null;
  readonly onAuthError?: (error: SourceAuthError) => void;
}

type ActiveScanKind =
  | 'pending'
  | 'cold'
  | 'resume_phase2'
  | 'expand_feed'
  | 'incremental'
  | 'rebuild';

interface BindingContext {
  readonly id: number;
  readonly scope: Scope.Closeable;
  readonly opsSet: FiberSet.FiberSet<void, never>;
  readonly scanHandle: FiberHandle.FiberHandle<void, never>;
  readonly scanLock: Semaphore.Semaphore;
  active: boolean;
  activeScan: { readonly id: number; kind: ActiveScanKind } | null;
}

const DEFAULT_COOLDOWN_MS = 15_000;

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

function mapCatalogUserError(error: unknown, token: string, nowIso: string): UserFacingError {
  const secrets = buildTokenSecrets(token);
  if (error instanceof SourceAuthError) {
    return {
      code: error.code,
      descriptor: { kind: 'token_invalid' },
      rawDetail: redactText(error.message, secrets),
      recoverable: true,
      occurredAt: nowIso,
    };
  }
  if (error instanceof SourceRateLimitError) {
    return {
      code: error.code,
      descriptor: { kind: 'rate_limited' },
      rawDetail: redactText(error.message, secrets),
      recoverable: true,
      occurredAt: nowIso,
    };
  }
  if (error instanceof SourceTransientError) {
    const descriptor: ErrorDescriptor =
      error.status === 429 ? { kind: 'rate_limited' } : { kind: 'catalog_refresh_failed' };
    return {
      code: error.code,
      descriptor,
      rawDetail: redactText(error.message, secrets),
      recoverable: true,
      occurredAt: nowIso,
    };
  }
  return {
    code: 'CATALOG_ERROR',
    descriptor: { kind: 'catalog_error' },
    rawDetail: redactError(error, secrets),
    recoverable: true,
    occurredAt: nowIso,
  };
}

export interface CatalogCoordinator {
  readonly viewRef: SubscriptionRef.SubscriptionRef<CatalogSnapshotView>;
  readonly getView: () => CatalogSnapshotView;
  readonly subscribe: (listener: (view: CatalogSnapshotView) => void) => () => void;
  readonly getState: () => Effect.Effect<CatalogState>;
  readonly bindGraph: (params: BindGraphParams) => Effect.Effect<void>;
  readonly unbindGraph: () => Effect.Effect<void>;
  readonly cancelActiveScan: () => Effect.Effect<void>;
  readonly ensureFreshForPicker: (params: EnsureFreshForPickerParams) => Effect.Effect<void>;
  readonly alignIncludePureFeed: (params: AlignIncludePureFeedParams) => Effect.Effect<void>;
  readonly rebuildFull: (params: RebuildFullParams) => Effect.Effect<void>;
  readonly ingestFromSync: (params: CatalogIngestSyncParams) => Effect.Effect<void>;
  readonly evictDoc: (remoteDocId: string) => Effect.Effect<void>;
  readonly evictDocs: (remoteDocIds: readonly string[]) => Effect.Effect<void>;
  readonly createDriverHost: () => CatalogDriverHost;
}

export function makeCatalogCoordinator(
  options: CatalogCoordinatorOptions,
): Effect.Effect<CatalogCoordinator, never, Scope.Scope> {
  return Effect.gen(function* () {
    const { driver, storage } = options;
    const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;

    const initialState = createInitialCatalogState(false);
    const initialView = projectCatalogView(initialState);

    const stateRef = yield* Ref.make<CatalogState>(initialState);
    const viewRef = yield* SubscriptionRef.make<CatalogSnapshotView>(initialView);
    const bindLock = Semaphore.makeUnsafe(1);

    let currentView: CatalogSnapshotView = initialView;
    const listeners = new Set<(view: CatalogSnapshotView) => void>();
    let coordinatorClosed = false;
    let nextBindingId = 0;
    let nextScanId = 0;

    const createBinding = (): Effect.Effect<BindingContext> =>
      Effect.gen(function* () {
        const scope = Scope.makeUnsafe();
        const opsSet = yield* FiberSet.make<void, never>().pipe(Scope.provide(scope));
        const scanHandle = yield* FiberHandle.make<void, never>().pipe(Scope.provide(scope));
        return {
          id: ++nextBindingId,
          scope,
          opsSet,
          scanHandle,
          scanLock: Semaphore.makeUnsafe(1),
          active: true,
          activeScan: null,
        };
      });

    let currentBinding: BindingContext | null = yield* createBinding();

    const closeBinding = (binding: BindingContext | null): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (binding === null) {
          return;
        }
        binding.active = false;
        binding.activeScan = null;
        yield* Scope.close(binding.scope, Exit.void);
      });

    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        coordinatorClosed = true;
        const prev = currentBinding;
        currentBinding = null;
        return closeBinding(prev);
      }),
    );

    const isBindingActive = (binding: BindingContext): boolean =>
      !coordinatorClosed && binding.active && currentBinding === binding;

    const publishViewSync = (nextState: CatalogState): void => {
      const nextView = projectCatalogView(nextState);
      currentView = nextView;
      Effect.runSync(SubscriptionRef.set(viewRef, nextView));
      for (const listener of listeners) {
        listener(nextView);
      }
    };

    const updateStateSync = (updater: (state: CatalogState) => CatalogState): CatalogState => {
      const nextState = Effect.runSync(Ref.updateAndGet(stateRef, updater));
      publishViewSync(nextState);
      return nextState;
    };

    const updateState = (
      updater: (state: CatalogState) => CatalogState,
    ): Effect.Effect<CatalogState> => Effect.sync(() => updateStateSync(updater));

    const makeBindingHost = (binding: BindingContext): CatalogDriverHost => ({
      getState: Ref.get(stateRef),
      updateState: (updater) =>
        Effect.sync(() => {
          if (!isBindingActive(binding)) {
            return Effect.runSync(Ref.get(stateRef));
          }
          return updateStateSync(updater);
        }),
      notifyProgress: (updater) => {
        if (!isBindingActive(binding)) {
          return;
        }
        updateStateSync((state) => setCatalogFreshness(state, updater(state)));
      },
      persistDocs: Effect.gen(function* () {
        if (!isBindingActive(binding)) {
          return;
        }
        const state = yield* Ref.get(stateRef);
        const payload = toCatalogDocsCache(state, driver.sourceId);
        if (payload === null || state.boundConfigPageUuid === null) {
          return;
        }
        yield* storage
          .writeDocs(state.boundConfigPageUuid, payload, driver.sourceId)
          .pipe(Effect.ignore);
      }),
      isScanActive: Effect.sync(() => isBindingActive(binding) && binding.activeScan !== null),
      toUserFacingError: (error, token) =>
        Effect.map(Clock.currentTimeMillis, (nowMs) =>
          mapCatalogUserError(error, token, new Date(nowMs).toISOString()),
        ),
    });

    const computeFp = (token: string): Effect.Effect<string> => {
      const trimmed = token.trim();
      if (trimmed.length === 0) {
        return Effect.succeed('');
      }
      return Effect.promise((signal) =>
        signal.aborted ? Promise.resolve('') : computeTokenFingerprint(trimmed),
      );
    };

    const getActiveBinding = (): Effect.Effect<BindingContext | null> =>
      bindLock.withPermit(
        Effect.sync(() => {
          if (coordinatorClosed || currentBinding === null || !currentBinding.active) {
            return null;
          }
          return currentBinding;
        }),
      );

    const runInBinding = (
      fn: (binding: BindingContext, bindingHost: CatalogDriverHost) => Effect.Effect<void>,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const fiber = yield* bindLock.withPermit(
          Effect.gen(function* () {
            const binding = currentBinding;
            if (coordinatorClosed || binding === null || !binding.active) {
              return null;
            }
            const bindingHost = makeBindingHost(binding);
            return yield* FiberSet.run(binding.opsSet, fn(binding, bindingHost));
          }),
        );
        if (fiber !== null) {
          yield* Fiber.await(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)));
        }
      });

    const ensureTokenAligned = (
      binding: BindingContext,
      bindingHost: CatalogDriverHost,
      token: string,
      includePureFeed: boolean,
    ): Effect.Effect<string | null> =>
      Effect.gen(function* () {
        const fp = yield* computeFp(token);
        if (!isBindingActive(binding)) {
          return null;
        }
        const current = yield* Ref.get(stateRef);
        if (current.tokenFingerprint === fp) {
          return fp;
        }
        yield* bindingHost.updateState((s) => resetCatalogCacheState(s, fp, includePureFeed));
        if (!isBindingActive(binding)) {
          return null;
        }
        if (driver.onCacheReset) {
          yield* driver.onCacheReset();
        }
        if (!isBindingActive(binding)) {
          return null;
        }
        const configPageUuid = current.boundConfigPageUuid;
        if (configPageUuid !== null && fp.length > 0) {
          const persisted = yield* storage
            .readDocs(configPageUuid, driver.sourceId)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          if (!isBindingActive(binding)) {
            return null;
          }
          if (
            persisted !== null &&
            persisted.sourceId === driver.sourceId &&
            persisted.tokenFingerprint === fp
          ) {
            yield* bindingHost.updateState((s) => hydrateDocsState(s, persisted, fp));
          }
        }
        return fp;
      });

    const runTrackedScanInBinding = (
      binding: BindingContext,
      initialKind: ActiveScanKind,
      run: (
        bindingHost: CatalogDriverHost,
        setKind: (kind: ActiveScanKind) => void,
      ) => Effect.Effect<void>,
      runOptions?: { readonly joinIfActive?: boolean },
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const outcome = yield* binding.scanLock.withPermit(
          Effect.gen(function* () {
            if (!isBindingActive(binding)) {
              return { kind: 'noop' as const };
            }
            if (runOptions?.joinIfActive && binding.activeScan !== null) {
              return { kind: 'join' as const };
            }
            yield* FiberHandle.clear(binding.scanHandle);
            yield* FiberHandle.awaitEmpty(binding.scanHandle);
            if (!isBindingActive(binding)) {
              return { kind: 'noop' as const };
            }
            const scanId = ++nextScanId;
            binding.activeScan = { id: scanId, kind: initialKind };
            const bindingHost = makeBindingHost(binding);
            const setKind = (nextKind: ActiveScanKind): void => {
              if (binding.activeScan?.id === scanId) {
                binding.activeScan.kind = nextKind;
              }
            };
            const fiber = yield* FiberHandle.run(
              binding.scanHandle,
              run(bindingHost, setKind).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    if (binding.activeScan?.id === scanId) {
                      binding.activeScan = null;
                    }
                  }),
                ),
              ),
              { startImmediately: false },
            );
            fiber.addObserver(() => {
              if (binding.activeScan?.id === scanId) {
                binding.activeScan = null;
              }
            });
            return { kind: 'started' as const, fiber };
          }),
        );

        if (outcome.kind === 'join') {
          yield* FiberHandle.awaitEmpty(binding.scanHandle);
          return;
        }
        if (outcome.kind === 'started') {
          yield* Fiber.await(outcome.fiber);
        }
      });

    const cancelActiveScan = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        const binding = currentBinding;
        if (binding === null) {
          return;
        }
        yield* binding.scanLock.withPermit(
          Effect.gen(function* () {
            yield* FiberHandle.clear(binding.scanHandle);
            yield* FiberHandle.awaitEmpty(binding.scanHandle);
            binding.activeScan = null;
          }),
        );
      });

    const bindGraph = (params: BindGraphParams): Effect.Effect<void> =>
      bindLock.withPermit(
        Effect.gen(function* () {
          const prev = currentBinding;
          currentBinding = null;
          yield* closeBinding(prev);
          if (coordinatorClosed) {
            return;
          }
          yield* updateState(() =>
            bindCatalogGraphState(params.configPageUuid, params.includePureFeed ?? false),
          );
          if (driver.onCacheReset) {
            yield* driver.onCacheReset();
          }
          const fp = yield* computeFp(params.token);
          yield* updateState((s) => applyCatalogPatch(s, { tokenFingerprint: fp }));
          const persisted = yield* storage
            .readDocs(params.configPageUuid, driver.sourceId)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          if (
            persisted !== null &&
            persisted.sourceId === driver.sourceId &&
            fp.length > 0 &&
            persisted.tokenFingerprint === fp
          ) {
            yield* updateState((s) => hydrateDocsState(s, persisted, fp));
          }
          if (!coordinatorClosed) {
            currentBinding = yield* createBinding();
          }
        }),
      );

    const unbindGraph = (): Effect.Effect<void> =>
      bindLock.withPermit(
        Effect.gen(function* () {
          const prev = currentBinding;
          currentBinding = null;
          yield* closeBinding(prev);
          if (coordinatorClosed) {
            return;
          }
          yield* updateState(() => unbindCatalogGraphState());
          if (driver.onCacheReset) {
            yield* driver.onCacheReset();
          }
          if (!coordinatorClosed) {
            currentBinding = yield* createBinding();
          }
        }),
      );

    const alignIncludePureFeed = (params: AlignIncludePureFeedParams): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (params.nextIncludePureFeed) {
          const binding = yield* getActiveBinding();
          if (binding === null) {
            return;
          }
          yield* runTrackedScanInBinding(binding, 'expand_feed', (bindingHost) =>
            Effect.gen(function* () {
              const fp = yield* ensureTokenAligned(
                binding,
                bindingHost,
                params.token,
                true,
              );
              if (fp === null || !isBindingActive(binding)) {
                return;
              }
              const state = yield* Ref.get(stateRef);
              if (state.completeness === null) {
                yield* bindingHost.updateState((s) =>
                  applyCatalogPatch(s, { includesPureFeed: true }),
                );
                return;
              }
              if (state.includesPureFeed) {
                return;
              }
              yield* driver.expandForOptions(bindingHost, {
                token: params.token,
                tokenFingerprint: fp,
                userId: params.userId,
                configPageUuid: state.boundConfigPageUuid,
                onAuthError: params.onAuthError,
              });
            }),
          );
          return;
        }

        yield* runInBinding((binding, bindingHost) =>
          Effect.gen(function* () {
            const fp = yield* ensureTokenAligned(
              binding,
              bindingHost,
              params.token,
              false,
            );
            if (fp === null || !isBindingActive(binding)) {
              return;
            }
            const state = yield* Ref.get(stateRef);
            if (state.completeness === null) {
              yield* bindingHost.updateState((s) =>
                applyCatalogPatch(s, { includesPureFeed: false }),
              );
              return;
            }
            if (!state.includesPureFeed) {
              return;
            }
            yield* binding.scanLock.withPermit(
              Effect.gen(function* () {
                if (isBindingActive(binding) && binding.activeScan?.kind === 'expand_feed') {
                  yield* FiberHandle.clear(binding.scanHandle);
                  yield* FiberHandle.awaitEmpty(binding.scanHandle);
                  binding.activeScan = null;
                }
              }),
            );
            if (!isBindingActive(binding)) {
              return;
            }
            yield* driver.pruneForOptions(bindingHost);
          }),
        );
      });

    const rebuildFull = (params: RebuildFullParams): Effect.Effect<void> =>
      Effect.gen(function* () {
        const binding = yield* getActiveBinding();
        if (binding === null) {
          return;
        }
        yield* runTrackedScanInBinding(binding, 'rebuild', (bindingHost) =>
          Effect.gen(function* () {
            const fp = yield* computeFp(params.token);
            if (!isBindingActive(binding)) {
              return;
            }
            const state = yield* Ref.get(stateRef);
            yield* driver.runRebuildFull(bindingHost, {
              token: params.token,
              tokenFingerprint: fp,
              includePureFeed: params.includePureFeed,
              userId: params.userId,
              configPageUuid: state.boundConfigPageUuid,
              onAuthError: params.onAuthError,
            });
          }),
        );
      });

    const ensureFreshForPicker = (params: EnsureFreshForPickerParams): Effect.Effect<void> =>
      Effect.gen(function* () {
        const binding = yield* getActiveBinding();
        if (binding === null) {
          return;
        }
        yield* runTrackedScanInBinding(
          binding,
          'pending',
          (bindingHost, setKind) =>
            Effect.gen(function* () {
              const includePureFeed = params.includePureFeed ?? false;
              const fp = yield* ensureTokenAligned(
                binding,
                bindingHost,
                params.token,
                includePureFeed,
              );
              if (fp === null || !isBindingActive(binding)) {
                return;
              }

              const state = yield* Ref.get(stateRef);
              if (state.completeness === null) {
                setKind('cold');
                yield* driver.runColdStart(bindingHost, {
                  token: params.token,
                  tokenFingerprint: fp,
                  includePureFeed,
                  userId: params.userId,
                  configPageUuid: state.boundConfigPageUuid,
                  onAuthError: params.onAuthError,
                });
                return;
              }

              if (state.completeness === 'phase1_library_only') {
                setKind('resume_phase2');
                yield* driver.runResumePhase2(bindingHost, {
                  token: params.token,
                  tokenFingerprint: fp,
                  includePureFeed,
                  userId: params.userId,
                  configPageUuid: state.boundConfigPageUuid,
                  onAuthError: params.onAuthError,
                });
                return;
              }

              if (state.includesPureFeed !== includePureFeed) {
                if (!includePureFeed) {
                  yield* driver.pruneForOptions(bindingHost);
                  return;
                }
                setKind('expand_feed');
                yield* driver.expandForOptions(bindingHost, {
                  token: params.token,
                  tokenFingerprint: fp,
                  userId: params.userId,
                  configPageUuid: state.boundConfigPageUuid,
                  onAuthError: params.onAuthError,
                });
                return;
              }

              const nowMs = yield* Clock.currentTimeMillis;
              if (
                state.lastRefreshCompletedAtMs !== null &&
                nowMs - state.lastRefreshCompletedAtMs < cooldownMs
              ) {
                return;
              }

              if (state.lastUpdatedAfter === null && state.lastVersion === null) {
                setKind('rebuild');
                yield* driver.runRebuildFull(bindingHost, {
                  token: params.token,
                  tokenFingerprint: fp,
                  includePureFeed,
                  userId: params.userId,
                  configPageUuid: state.boundConfigPageUuid,
                  onAuthError: params.onAuthError,
                });
                return;
              }

              setKind('incremental');
              yield* driver.runIncrementalRefresh(bindingHost, {
                token: params.token,
                tokenFingerprint: fp,
                userId: params.userId,
                configPageUuid: state.boundConfigPageUuid,
                onAuthError: params.onAuthError,
              });
            }),
          { joinIfActive: true },
        );
      });

    const ingestFromSync = (params: CatalogIngestSyncParams): Effect.Effect<void> =>
      runInBinding((binding, bindingHost) =>
        Effect.gen(function* () {
          const trimmed = params.token.trim();
          if (trimmed.length === 0) {
            return;
          }
          const fp = yield* computeFp(trimmed);
          if (!isBindingActive(binding)) {
            return;
          }
          const state = yield* Ref.get(stateRef);
          if (state.tokenFingerprint !== null && state.tokenFingerprint !== fp) {
            yield* bindingHost.updateState((s) =>
              resetCatalogCacheState(s, fp, params.includePureFeed ?? false),
            );
            if (!isBindingActive(binding)) {
              return;
            }
            if (driver.onCacheReset) {
              yield* driver.onCacheReset();
            }
          } else if (state.tokenFingerprint === null) {
            yield* bindingHost.updateState((s) => applyCatalogPatch(s, { tokenFingerprint: fp }));
          }
          if (!isBindingActive(binding)) {
            return;
          }
          const latestState = yield* Ref.get(stateRef);
          yield* driver.ingestFromSync(bindingHost, {
            ...params,
            tokenFingerprint: fp,
            configPageUuid: latestState.boundConfigPageUuid,
          });
        }),
      );

    const evictDocs = (remoteDocIds: readonly string[]): Effect.Effect<void> => {
      if (remoteDocIds.length === 0) {
        return Effect.void;
      }
      const uniqueIds = Array.from(new Set(remoteDocIds));
      return runInBinding((binding, bindingHost) =>
        Effect.gen(function* () {
          const eviction = yield* Effect.sync(() => {
            if (!isBindingActive(binding)) {
              return null;
            }
            let removedCount = 0;
            const nextState = Effect.runSync(
              Ref.modify(stateRef, (state) => {
                const result = evictCatalogDocs(state, uniqueIds);
                removedCount = result.removedIds.length;
                return [result.state, result.state] as const;
              }),
            );
            if (removedCount > 0) {
              publishViewSync(nextState);
            }
            return { removed: removedCount > 0, state: nextState };
          });
          if (eviction === null) {
            return;
          }

          const tasks: Effect.Effect<void>[] = [];
          if (eviction.removed && eviction.state.completeness !== null) {
            tasks.push(bindingHost.persistDocs);
          }
          if (driver.onDocEvicted) {
            for (const remoteDocId of uniqueIds) {
              tasks.push(
                driver.onDocEvicted(
                  remoteDocId,
                  eviction.state.boundConfigPageUuid,
                  eviction.state.tokenFingerprint,
                ),
              );
            }
          }
          if (tasks.length > 0) {
            yield* Effect.all(tasks, { concurrency: 'unbounded', discard: true });
          }
        }),
      );
    };

    const evictDoc = (remoteDocId: string): Effect.Effect<void> => evictDocs([remoteDocId]);

    return {
      viewRef,
      getView: () => currentView,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getState: () => Ref.get(stateRef),
      bindGraph,
      unbindGraph,
      cancelActiveScan,
      ensureFreshForPicker,
      alignIncludePureFeed,
      rebuildFull,
      ingestFromSync,
      evictDoc,
      evictDocs,
      createDriverHost: () => {
        const binding = currentBinding;
        if (binding !== null) {
          return makeBindingHost(binding);
        }
        return {
          getState: Ref.get(stateRef),
          updateState: () => Ref.get(stateRef),
          notifyProgress: () => undefined,
          persistDocs: Effect.void,
          isScanActive: Effect.succeed(false),
          toUserFacingError: (error, token) =>
            Effect.map(Clock.currentTimeMillis, (nowMs) =>
              mapCatalogUserError(error, token, new Date(nowMs).toISOString()),
            ),
        };
      },
    };
  });
}
