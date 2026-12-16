import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as FiberHandle from 'effect/FiberHandle';
import * as FiberSet from 'effect/FiberSet';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as Scope from 'effect/Scope';
import type { SyncTrigger } from '../domain/types';

export type SyncAbortReason = 'user' | 'preempted_by_import' | 'graph_changed' | 'dispose';
export type SyncSettlement = 'completed' | 'preempted' | 'cancelled' | 'failed';

export class ImportAlreadyActiveError extends Schema.TaggedError<ImportAlreadyActiveError>()(
  'ImportAlreadyActiveError',
  {
    message: Schema.String,
  },
) {
  readonly code = 'IMPORT_ALREADY_ACTIVE';
}

export interface SyncControl {
  readonly runInterruptiblePhase: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly shouldStopBeforeNextDoc: Effect.Effect<boolean>;
  readonly getAbortReason: Effect.Effect<SyncAbortReason | null>;
}

export type WriteLaneState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'running_sync';
      readonly runId: string;
      readonly trigger: SyncTrigger;
    }
  | {
      readonly kind: 'preempting_sync';
      readonly pendingImportId: string;
      readonly interruptedTrigger: SyncTrigger;
    }
  | {
      readonly kind: 'running_import';
      readonly importId: string;
      readonly remoteDocId: string;
      readonly resumeSyncTrigger: SyncTrigger | null;
    };

export interface RunImportParams<A, E = never, R = never> {
  readonly importId: string;
  readonly remoteDocId: string;
  readonly onPreemptingSync?: () => void;
  readonly task: Effect.Effect<A, E, R>;
  readonly onResumeSync: (trigger: SyncTrigger) => Effect.Effect<void, never, never>;
}

export interface WriteLaneShape {
  readonly getState: () => WriteLaneState;
  readonly runSync: <R = never>(
    runId: string,
    trigger: SyncTrigger,
    task: (control: SyncControl) => Effect.Effect<SyncSettlement, never, R>,
  ) => Effect.Effect<SyncSettlement | 'coalesced' | 'deferred', never, R>;
  readonly runImport: <A, E = never, R = never>(
    params: RunImportParams<A, E, R>,
  ) => Effect.Effect<A, E | ImportAlreadyActiveError, R>;
  readonly cancelActiveSync: (reason?: SyncAbortReason) => Effect.Effect<boolean>;
  readonly abortAll: (reason: 'graph_changed' | 'dispose') => Effect.Effect<void>;
}

export class WriteLane extends Context.Service<WriteLane, WriteLaneShape>()('WriteLane') {
  static readonly layer: Layer.Layer<WriteLane> = Layer.effect(WriteLane, makeWriteLane());
}

interface ActiveSyncSlot {
  readonly runId: string;
  readonly trigger: SyncTrigger;
  readonly syncScope: Scope.Closeable;
  readonly networkHandle: FiberHandle.FiberHandle<unknown, unknown>;
  readonly done: Deferred.Deferred<SyncSettlement>;
  abortReason: SyncAbortReason | null;
}

interface ActivePreemptSlot {
  readonly pendingImportId: string;
  deferredTrigger: SyncTrigger | null;
  aborted: boolean;
}

interface ActiveImportSlot {
  readonly importId: string;
  readonly remoteDocId: string;
  resumeSyncTrigger: SyncTrigger | null;
  suppressResume: boolean;
}

function isHardAbortReason(reason: SyncAbortReason): boolean {
  return reason === 'graph_changed' || reason === 'dispose';
}

function coalesceSyncTrigger(
  existing: SyncTrigger | null,
  incoming: SyncTrigger | null,
): SyncTrigger | null {
  if (existing === null) {
    return incoming;
  }
  if (incoming === null) {
    return existing;
  }
  if (existing === 'manual' || incoming === 'manual') {
    return 'manual';
  }
  if (existing === 'startup_delay' || incoming === 'startup_delay') {
    return 'startup_delay';
  }
  return 'poll';
}

export function makeWriteLane(): Effect.Effect<WriteLaneShape, never, Scope.Scope> {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const syncFiberHandle = yield* FiberHandle.make<SyncSettlement, never>();
    const importFiberHandle = yield* FiberHandle.make<unknown, unknown>();
    const resumeFiberSet = yield* FiberSet.make<void, never>();

    let state: WriteLaneState = { kind: 'idle' };
    let activeSync: ActiveSyncSlot | null = null;
    let activePreempt: ActivePreemptSlot | null = null;
    let activeImport: ActiveImportSlot | null = null;
    let closed = false;

    const signalSyncSlot = (slot: ActiveSyncSlot, reason: SyncAbortReason): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (slot.abortReason === null) {
          slot.abortReason = reason;
        } else if (isHardAbortReason(reason) && !isHardAbortReason(slot.abortReason)) {
          slot.abortReason = reason;
        }
        if (isHardAbortReason(reason)) {
          yield* FiberHandle.clear(syncFiberHandle);
          yield* FiberHandle.clear(slot.networkHandle);
        } else {
          yield* FiberHandle.clear(slot.networkHandle);
        }
      });

    const abortAllInternal = (
      reason: 'graph_changed' | 'dispose',
      markClosed: boolean,
    ): Effect.Effect<void> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (markClosed) {
            closed = true;
          }

          if (activePreempt !== null) {
            activePreempt.aborted = true;
            activePreempt.deferredTrigger = null;
          }

          if (activeImport !== null) {
            activeImport.suppressResume = true;
            activeImport.resumeSyncTrigger = null;
            if (state.kind === 'running_import' && state.importId === activeImport.importId) {
              state = {
                kind: 'running_import',
                importId: activeImport.importId,
                remoteDocId: activeImport.remoteDocId,
                resumeSyncTrigger: null,
              };
            }
          }

          if (activeSync !== null) {
            yield* signalSyncSlot(activeSync, reason);
          }

          yield* FiberHandle.clear(importFiberHandle);
          yield* FiberSet.clear(resumeFiberSet);
        }),
      );

    yield* Scope.addFinalizer(scope, abortAllInternal('dispose', true));

    const getState = (): WriteLaneState => state;

    const runSync = <R = never>(
      runId: string,
      trigger: SyncTrigger,
      task: (control: SyncControl) => Effect.Effect<SyncSettlement, never, R>,
    ): Effect.Effect<SyncSettlement | 'coalesced' | 'deferred', never, R> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (state.kind === 'running_sync') {
            return 'coalesced' as const;
          }

          if (state.kind === 'preempting_sync') {
            if (activePreempt !== null && !activePreempt.aborted && !closed) {
              activePreempt.deferredTrigger = coalesceSyncTrigger(
                activePreempt.deferredTrigger,
                trigger,
              );
            }
            return 'deferred' as const;
          }

          if (state.kind === 'running_import') {
            if (activeImport !== null && !activeImport.suppressResume && !closed) {
              const nextTrigger = coalesceSyncTrigger(activeImport.resumeSyncTrigger, trigger);
              activeImport.resumeSyncTrigger = nextTrigger;
              state = {
                kind: 'running_import',
                importId: activeImport.importId,
                remoteDocId: activeImport.remoteDocId,
                resumeSyncTrigger: nextTrigger,
              };
            }
            return 'deferred' as const;
          }

          if (closed) {
            return 'cancelled' as const;
          }

          const syncScope = yield* Scope.make();
          const networkHandle = yield* FiberHandle.make<unknown, unknown>().pipe(
            Scope.provide(syncScope),
          );
          const done = yield* Deferred.make<SyncSettlement>();

          const slot: ActiveSyncSlot = {
            runId,
            trigger,
            syncScope,
            networkHandle,
            done,
            abortReason: null,
          };

          const control: SyncControl = {
            runInterruptiblePhase: <A, E, RP>(
              effect: Effect.Effect<A, E, RP>,
            ): Effect.Effect<Option.Option<A>, E, RP> =>
              Effect.uninterruptibleMask((restorePhase) =>
                Effect.gen(function* () {
                  if (slot.abortReason !== null) {
                    if (isHardAbortReason(slot.abortReason)) {
                      return yield* Effect.interrupt;
                    }
                    return Option.none<A>();
                  }
                  const phaseFiber = yield* FiberHandle.run(
                    slot.networkHandle,
                    Effect.interruptible(effect),
                  );
                  if (slot.abortReason !== null) {
                    yield* FiberHandle.clear(slot.networkHandle);
                    if (isHardAbortReason(slot.abortReason)) {
                      return yield* Effect.interrupt;
                    }
                    return Option.none<A>();
                  }
                  const phaseExit = yield* restorePhase(Fiber.await(phaseFiber)).pipe(
                    Effect.onInterrupt(() => FiberHandle.clear(slot.networkHandle)),
                  );
                  if (Exit.isSuccess(phaseExit)) {
                    return Option.some(phaseExit.value as A);
                  }
                  if (Exit.hasInterrupts(phaseExit) && slot.abortReason !== null) {
                    if (isHardAbortReason(slot.abortReason)) {
                      return yield* Effect.interrupt;
                    }
                    return Option.none<A>();
                  }
                  return yield* Effect.failCause(phaseExit.cause as Cause.Cause<E>);
                }),
              ),
            shouldStopBeforeNextDoc: Effect.sync(() => slot.abortReason !== null),
            getAbortReason: Effect.sync(() => slot.abortReason),
          };

          activeSync = slot;
          state = {
            kind: 'running_sync',
            runId,
            trigger,
          };

          let settlement: SyncSettlement = 'failed';
          const syncFiber = yield* FiberHandle.run(
            syncFiberHandle,
            Effect.interruptible(Effect.suspend(() => task(control))),
          );
          if (slot.abortReason !== null && isHardAbortReason(slot.abortReason)) {
            yield* FiberHandle.clear(syncFiberHandle);
          }

          const cleanup = Effect.gen(function* () {
            if (activeSync === slot) {
              activeSync = null;
            }
            if (state.kind === 'running_sync' && state.runId === runId) {
              state = { kind: 'idle' };
            }
            yield* Scope.close(syncScope, Exit.void);
            yield* Deferred.succeed(done, settlement);
          });

          const exit = yield* restore(Fiber.await(syncFiber)).pipe(
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                settlement = 'cancelled';
                yield* Fiber.interrupt(syncFiber);
              }),
            ),
            Effect.tap((resolvedExit) =>
              Effect.sync(() => {
                if (Exit.isSuccess(resolvedExit)) {
                  settlement = resolvedExit.value;
                } else if (Exit.hasInterrupts(resolvedExit)) {
                  settlement = 'cancelled';
                } else {
                  settlement = 'failed';
                }
              }),
            ),
            Effect.ensuring(cleanup),
          );

          if (Exit.isSuccess(exit)) {
            return exit.value;
          }
          if (Exit.hasInterrupts(exit)) {
            return 'cancelled' as const;
          }
          return yield* Effect.failCause(exit.cause);
        }),
      );

    const runImport = <A, E = never, R = never>(
      params: RunImportParams<A, E, R>,
    ): Effect.Effect<A, E | ImportAlreadyActiveError, R> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (state.kind === 'running_import' || state.kind === 'preempting_sync') {
            return yield* Effect.fail(
              new ImportAlreadyActiveError({
                message: 'Another import task is already active',
              }),
            );
          }

          if (closed) {
            return yield* Effect.interrupt;
          }

          let initialResumeTrigger: SyncTrigger | null = null;

          if (state.kind === 'running_sync' && activeSync !== null) {
            const syncSlot = activeSync;
            const interruptedTrigger = syncSlot.trigger;
            const preemptSlot: ActivePreemptSlot = {
              pendingImportId: params.importId,
              deferredTrigger: null,
              aborted: false,
            };

            activePreempt = preemptSlot;
            state = {
              kind: 'preempting_sync',
              pendingImportId: params.importId,
              interruptedTrigger,
            };

            if (params.onPreemptingSync) {
              try {
                params.onPreemptingSync();
              } catch (error) {
                if (activePreempt === preemptSlot) {
                  activePreempt = null;
                }
                if (
                  state.kind === 'preempting_sync' &&
                  state.pendingImportId === params.importId
                ) {
                  state =
                    activeSync === syncSlot
                      ? {
                          kind: 'running_sync',
                          runId: syncSlot.runId,
                          trigger: syncSlot.trigger,
                        }
                      : { kind: 'idle' };
                }
                return yield* Effect.die(error);
              }
            }

            yield* signalSyncSlot(syncSlot, 'preempted_by_import');

            const syncOutcome = yield* restore(Deferred.await(syncSlot.done)).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  if (activePreempt === preemptSlot) {
                    activePreempt = null;
                  }
                  if (
                    state.kind === 'preempting_sync' &&
                    state.pendingImportId === params.importId
                  ) {
                    state =
                      activeSync === syncSlot
                        ? {
                            kind: 'running_sync',
                            runId: syncSlot.runId,
                            trigger: syncSlot.trigger,
                          }
                        : { kind: 'idle' };
                  }
                }),
              ),
            );

            if (activePreempt === preemptSlot) {
              activePreempt = null;
            }

            if (preemptSlot.aborted || closed) {
              if (
                state.kind === 'preempting_sync' &&
                state.pendingImportId === params.importId
              ) {
                state = { kind: 'idle' };
              }
              return yield* Effect.interrupt;
            }

            const preemptedResume = syncOutcome === 'preempted' ? interruptedTrigger : null;
            initialResumeTrigger = coalesceSyncTrigger(
              preemptedResume,
              preemptSlot.deferredTrigger,
            );
          }

          if (closed) {
            return yield* Effect.interrupt;
          }

          const importSlot: ActiveImportSlot = {
            importId: params.importId,
            remoteDocId: params.remoteDocId,
            resumeSyncTrigger: initialResumeTrigger,
            suppressResume: false,
          };

          activeImport = importSlot;
          state = {
            kind: 'running_import',
            importId: params.importId,
            remoteDocId: params.remoteDocId,
            resumeSyncTrigger: initialResumeTrigger,
          };

          const importFiber = yield* FiberHandle.run(
            importFiberHandle,
            Effect.interruptible(params.task),
          );
          if (importSlot.suppressResume || closed) {
            yield* FiberHandle.clear(importFiberHandle);
          }

          const cleanupImport = Effect.gen(function* () {
            const resumeTrigger =
              importSlot.suppressResume || closed ? null : importSlot.resumeSyncTrigger;

            if (activeImport === importSlot) {
              activeImport = null;
            }
            if (state.kind === 'running_import' && state.importId === params.importId) {
              state = { kind: 'idle' };
            }

            if (resumeTrigger !== null) {
              yield* FiberSet.run(
                resumeFiberSet,
                Effect.interruptible(params.onResumeSync(resumeTrigger)),
              );
            }
          });

          const exit = yield* restore(Fiber.await(importFiber)).pipe(
            Effect.onInterrupt(() => Fiber.interrupt(importFiber)),
            Effect.ensuring(cleanupImport),
          );

          if (Exit.isSuccess(exit)) {
            return exit.value as A;
          }
          return yield* Effect.failCause(exit.cause as Cause.Cause<E>);
        }),
      );

    const cancelActiveSync = (reason: SyncAbortReason = 'user'): Effect.Effect<boolean> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (activeSync === null) {
            return false;
          }
          yield* signalSyncSlot(activeSync, reason);
          return true;
        }),
      );

    const abortAll = (reason: 'graph_changed' | 'dispose'): Effect.Effect<void> =>
      abortAllInternal(reason, false);

    return {
      getState,
      runSync,
      runImport,
      cancelActiveSync,
      abortAll,
    };
  });
}
