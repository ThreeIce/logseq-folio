import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as FiberHandle from 'effect/FiberHandle';
import * as FiberSet from 'effect/FiberSet';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as Scope from 'effect/Scope';
import { SOURCE_IDS, type SourceId, type SyncTrigger } from '../domain/types';

export type SyncAbortReason = 'user' | 'preempted_by_import' | 'graph_changed' | 'dispose';
export type ExclusiveAbortReason = 'user' | 'graph_changed' | 'dispose';
export type SyncSettlement = 'completed' | 'preempted' | 'cancelled' | 'failed';

export type ExclusiveMainOpKind =
  | 'schema_init'
  | 'schema_save'
  | 'migration'
  | 'legacy_schema_cleanup';

export type ActiveMainOperation =
  | {
      readonly kind: 'sync';
      readonly sourceId: SourceId;
      readonly runId: string;
      readonly trigger: SyncTrigger;
    }
  | {
      readonly kind: 'import';
      readonly sourceId: SourceId;
      readonly importId: string;
      readonly remoteDocId: string;
    }
  | {
      readonly kind: 'schema_init' | 'schema_save';
      readonly opId: string;
      readonly sourceId?: SourceId;
    }
  | {
      readonly kind: 'migration' | 'legacy_schema_cleanup';
      readonly opId: string;
    };

const SourceIdSchema = Schema.Literals(SOURCE_IDS);
const SyncTriggerSchema = Schema.Literals(['manual', 'poll', 'startup_delay']);

const ActiveMainOperationSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('sync'),
    sourceId: SourceIdSchema,
    runId: Schema.String,
    trigger: SyncTriggerSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal('import'),
    sourceId: SourceIdSchema,
    importId: Schema.String,
    remoteDocId: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literals(['schema_init', 'schema_save']),
    opId: Schema.String,
    sourceId: Schema.optional(SourceIdSchema),
  }),
  Schema.Struct({
    kind: Schema.Literals(['migration', 'legacy_schema_cleanup']),
    opId: Schema.String,
  }),
]);

export class MainOperationBusyError extends Schema.TaggedError<MainOperationBusyError>()(
  'MainOperationBusyError',
  {
    activeOp: ActiveMainOperationSchema,
    message: Schema.String,
  },
) {
  readonly code = 'MAIN_OPERATION_BUSY';
}

export interface SyncControl {
  readonly runInterruptiblePhase: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly shouldStopBeforeNextDoc: Effect.Effect<boolean>;
  readonly getAbortReason: Effect.Effect<SyncAbortReason | null>;
}

export interface ExclusiveOpControl {
  readonly shouldCancel: Effect.Effect<boolean>;
  readonly getAbortReason: Effect.Effect<ExclusiveAbortReason | null>;
  readonly runInterruptiblePhase: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
}

export type WriteLaneState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'running_sync';
      readonly sourceId: SourceId;
      readonly runId: string;
      readonly trigger: SyncTrigger;
    }
  | {
      readonly kind: 'preempting_sync';
      readonly sourceId: SourceId;
      readonly pendingImportId: string;
      readonly interruptedSourceId: SourceId;
      readonly interruptedTrigger: SyncTrigger;
    }
  | {
      readonly kind: 'running_import';
      readonly sourceId: SourceId;
      readonly importId: string;
      readonly remoteDocId: string;
    }
  | {
      readonly kind: 'running_exclusive';
      readonly opKind: ExclusiveMainOpKind;
      readonly opId: string;
      readonly sourceId?: SourceId;
    };

export interface MakeWriteLaneOptions {
  readonly onResumeSync: (
    sourceId: SourceId,
    trigger: SyncTrigger,
  ) => Effect.Effect<void, never, never>;
  readonly onDeferredChange?: (deferred: ReadonlyMap<SourceId, SyncTrigger>) => void;
  readonly onStateChange?: (activeOp: ActiveMainOperation | null) => void;
}

export interface RunImportParams<A, E = never, R = never> {
  readonly sourceId: SourceId;
  readonly importId: string;
  readonly remoteDocId: string;
  readonly onPreemptingSync?: () => void;
  readonly task: Effect.Effect<A, E, R>;
}

export interface RunExclusiveParams<A, E = never, R = never> {
  readonly opKind: ExclusiveMainOpKind;
  readonly opId: string;
  readonly sourceId?: SourceId;
  readonly task: (control: ExclusiveOpControl) => Effect.Effect<A, E, R>;
}

export interface WriteLaneShape {
  readonly getState: () => WriteLaneState;
  readonly getDeferredSyncs: () => ReadonlyMap<SourceId, SyncTrigger>;
  readonly runSync: <R = never>(
    sourceId: SourceId,
    runId: string,
    trigger: SyncTrigger,
    task: (control: SyncControl) => Effect.Effect<SyncSettlement, never, R>,
  ) => Effect.Effect<SyncSettlement | 'coalesced' | 'deferred', never, R>;
  readonly runImport: <A, E = never, R = never>(
    params: RunImportParams<A, E, R>,
  ) => Effect.Effect<A, E | MainOperationBusyError, R>;
  readonly runExclusive: <A, E = never, R = never>(
    params: RunExclusiveParams<A, E, R>,
  ) => Effect.Effect<A, E | MainOperationBusyError, R>;
  readonly cancelExclusive: (
    opKind?: ExclusiveMainOpKind,
    reason?: ExclusiveAbortReason,
  ) => Effect.Effect<boolean>;
  readonly cancelActiveSync: (
    sourceId: SourceId,
    reason?: SyncAbortReason,
  ) => Effect.Effect<boolean>;
  readonly dropDeferredSync: (sourceId: SourceId) => Effect.Effect<boolean>;
  readonly abortAll: (reason: 'graph_changed' | 'dispose') => Effect.Effect<void>;
}

export class WriteLane extends Context.Service<WriteLane, WriteLaneShape>()('WriteLane') {}

interface ActiveSyncSlot {
  readonly sourceId: SourceId;
  readonly runId: string;
  readonly trigger: SyncTrigger;
  readonly syncScope: Scope.Closeable;
  readonly networkHandle: FiberHandle.FiberHandle<unknown, unknown>;
  readonly done: Deferred.Deferred<SyncSettlement>;
  abortReason: SyncAbortReason | null;
}

interface ActivePreemptSlot {
  readonly pendingImportId: string;
  readonly remoteDocId: string;
  aborted: boolean;
}

interface ActiveImportSlot {
  readonly sourceId: SourceId;
  readonly importId: string;
  readonly remoteDocId: string;
  suppressResume: boolean;
}

interface ActiveExclusiveSlot {
  readonly opKind: ExclusiveMainOpKind;
  readonly opId: string;
  readonly sourceId?: SourceId;
  readonly opScope: Scope.Closeable;
  readonly networkHandle: FiberHandle.FiberHandle<unknown, unknown>;
  abortReason: ExclusiveAbortReason | null;
}

function isHardAbortReason(reason: SyncAbortReason | ExclusiveAbortReason): boolean {
  return reason === 'graph_changed' || reason === 'dispose';
}

function triggerPriority(trigger: SyncTrigger): number {
  if (trigger === 'manual') {
    return 3;
  }
  if (trigger === 'startup_delay') {
    return 2;
  }
  return 1;
}

function coalesceSyncTrigger(
  existing: SyncTrigger | undefined,
  incoming: SyncTrigger,
): SyncTrigger {
  if (existing === undefined) {
    return incoming;
  }
  return triggerPriority(existing) >= triggerPriority(incoming) ? existing : incoming;
}

function describeBusyActiveOp(activeOp: ActiveMainOperation): string {
  switch (activeOp.kind) {
    case 'sync':
      return `Cannot start operation while sync (${activeOp.sourceId}) is active`;
    case 'import':
      return `Cannot start operation while import (${activeOp.sourceId}) is active`;
    case 'schema_init':
      return activeOp.sourceId !== undefined
        ? `Cannot start operation while schema initialization (${activeOp.sourceId}) is active`
        : 'Cannot start operation while schema initialization is active';
    case 'schema_save':
      return activeOp.sourceId !== undefined
        ? `Cannot start operation while schema save (${activeOp.sourceId}) is active`
        : 'Cannot start operation while schema save is active';
    case 'migration':
      return 'Cannot start operation while Logseq Zotero Local migration is active';
    case 'legacy_schema_cleanup':
      return 'Cannot start operation while legacy schema cleanup is active';
  }
}

function makeBusyError(activeOp: ActiveMainOperation): MainOperationBusyError {
  return new MainOperationBusyError({
    activeOp,
    message: describeBusyActiveOp(activeOp),
  });
}

function runInterruptiblePhaseForSlot<A, E, R, Reason extends SyncAbortReason | ExclusiveAbortReason>(
  networkHandle: FiberHandle.FiberHandle<unknown, unknown>,
  getAbortReason: () => Reason | null,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<Option.Option<A>, E, R> {
  return Effect.uninterruptibleMask((restorePhase) =>
    Effect.gen(function* () {
      const initialReason = getAbortReason();
      if (initialReason !== null) {
        if (isHardAbortReason(initialReason)) {
          return yield* Effect.interrupt;
        }
        return Option.none<A>();
      }
      const phaseFiber = yield* FiberHandle.run(networkHandle, Effect.interruptible(effect));
      const postLaunchReason = getAbortReason();
      if (postLaunchReason !== null) {
        yield* FiberHandle.clear(networkHandle);
        if (isHardAbortReason(postLaunchReason)) {
          return yield* Effect.interrupt;
        }
        return Option.none<A>();
      }
      const phaseExit = yield* restorePhase(Fiber.await(phaseFiber)).pipe(
        Effect.onInterrupt(() => FiberHandle.clear(networkHandle)),
      );
      if (Exit.isSuccess(phaseExit)) {
        return Option.some(phaseExit.value as A);
      }
      const exitReason = getAbortReason();
      if (Exit.hasInterrupts(phaseExit) && exitReason !== null) {
        if (isHardAbortReason(exitReason)) {
          return yield* Effect.interrupt;
        }
        return Option.none<A>();
      }
      return yield* Effect.failCause(phaseExit.cause as Cause.Cause<E>);
    }),
  );
}

export function makeWriteLane(
  options: MakeWriteLaneOptions = { onResumeSync: () => Effect.void },
): Effect.Effect<WriteLaneShape, never, Scope.Scope> {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const syncFiberHandle = yield* FiberHandle.make<SyncSettlement, never>();
    const importFiberHandle = yield* FiberHandle.make<unknown, unknown>();
    const exclusiveFiberHandle = yield* FiberHandle.make<unknown, unknown>();
    const resumeFiberSet = yield* FiberSet.make<void, never>();

    let state: WriteLaneState = { kind: 'idle' };
    let activeSync: ActiveSyncSlot | null = null;
    let activePreempt: ActivePreemptSlot | null = null;
    let activeImport: ActiveImportSlot | null = null;
    let activeExclusive: ActiveExclusiveSlot | null = null;
    let closed = false;
    const deferredSyncs = new Map<SourceId, SyncTrigger>();

    const projectActiveOp = (laneState: WriteLaneState): ActiveMainOperation | null => {
      switch (laneState.kind) {
        case 'idle':
          return null;
        case 'running_sync':
          return {
            kind: 'sync',
            sourceId: laneState.sourceId,
            runId: laneState.runId,
            trigger: laneState.trigger,
          };
        case 'preempting_sync':
          return {
            kind: 'import',
            sourceId: laneState.sourceId,
            importId: laneState.pendingImportId,
            remoteDocId: activePreempt?.remoteDocId ?? '',
          };
        case 'running_import':
          return {
            kind: 'import',
            sourceId: laneState.sourceId,
            importId: laneState.importId,
            remoteDocId: laneState.remoteDocId,
          };
        case 'running_exclusive':
          if (laneState.opKind === 'schema_init' || laneState.opKind === 'schema_save') {
            return {
              kind: laneState.opKind,
              opId: laneState.opId,
              ...(laneState.sourceId !== undefined ? { sourceId: laneState.sourceId } : {}),
            };
          }
          return {
            kind: laneState.opKind,
            opId: laneState.opId,
          };
      }
    };

    const setState = (next: WriteLaneState): void => {
      state = next;
      options.onStateChange?.(projectActiveOp(next));
    };

    const notifyDeferredChange = (): void => {
      options.onDeferredChange?.(new Map(deferredSyncs));
    };

    const enqueueDeferred = (sourceId: SourceId, trigger: SyncTrigger): boolean => {
      const existing = deferredSyncs.get(sourceId);
      const next = coalesceSyncTrigger(existing, trigger);
      if (existing === next) {
        return false;
      }
      deferredSyncs.set(sourceId, next);
      notifyDeferredChange();
      return true;
    };

    const popHighestPriorityDeferred = (): {
      readonly sourceId: SourceId;
      readonly trigger: SyncTrigger;
    } | null => {
      let bestSourceId: SourceId | null = null;
      let bestTrigger: SyncTrigger | null = null;
      let bestPriority = -1;
      for (const [sourceId, trigger] of deferredSyncs.entries()) {
        const priority = triggerPriority(trigger);
        if (priority > bestPriority) {
          bestPriority = priority;
          bestSourceId = sourceId;
          bestTrigger = trigger;
        }
      }
      if (bestSourceId === null || bestTrigger === null) {
        return null;
      }
      deferredSyncs.delete(bestSourceId);
      notifyDeferredChange();
      return { sourceId: bestSourceId, trigger: bestTrigger };
    };

    const scheduleNextDeferred = (): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (closed || state.kind !== 'idle') {
          return Effect.void;
        }
        const next = popHighestPriorityDeferred();
        if (next === null) {
          return Effect.void;
        }
        return Effect.asVoid(
          FiberSet.run(
            resumeFiberSet,
            Effect.interruptible(options.onResumeSync(next.sourceId, next.trigger)).pipe(
              Effect.catchCause(() => Effect.void),
              Effect.ensuring(scheduleNextDeferred()),
            ),
          ),
        );
      });

    const signalSyncSlot = (slot: ActiveSyncSlot, reason: SyncAbortReason): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (slot.abortReason === null) {
          slot.abortReason = reason;
        } else if (isHardAbortReason(reason) && !isHardAbortReason(slot.abortReason)) {
          slot.abortReason = reason;
        } else if (reason === 'user' && slot.abortReason === 'preempted_by_import') {
          slot.abortReason = 'user';
        }
        if (isHardAbortReason(reason)) {
          yield* FiberHandle.clear(syncFiberHandle);
          yield* FiberHandle.clear(slot.networkHandle);
        } else {
          yield* FiberHandle.clear(slot.networkHandle);
        }
      });

    const signalExclusiveSlot = (
      slot: ActiveExclusiveSlot,
      reason: ExclusiveAbortReason,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (slot.abortReason === null) {
          slot.abortReason = reason;
        } else if (isHardAbortReason(reason) && !isHardAbortReason(slot.abortReason)) {
          slot.abortReason = reason;
        }
        if (isHardAbortReason(reason)) {
          yield* FiberHandle.clear(exclusiveFiberHandle);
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

          if (deferredSyncs.size > 0) {
            deferredSyncs.clear();
            notifyDeferredChange();
          }

          if (activePreempt !== null) {
            activePreempt.aborted = true;
          }

          if (activeImport !== null) {
            activeImport.suppressResume = true;
          }

          if (activeSync !== null) {
            yield* signalSyncSlot(activeSync, reason);
          }

          if (activeExclusive !== null) {
            yield* signalExclusiveSlot(activeExclusive, reason);
          }

          yield* FiberHandle.clear(importFiberHandle);
          yield* FiberHandle.clear(exclusiveFiberHandle);
          yield* FiberSet.clear(resumeFiberSet);
        }),
      );

    yield* Scope.addFinalizer(scope, abortAllInternal('dispose', true));

    const getState = (): WriteLaneState => state;

    const getDeferredSyncs = (): ReadonlyMap<SourceId, SyncTrigger> => new Map(deferredSyncs);

    const canEnqueueDeferred = (): boolean =>
      !closed &&
      !(activePreempt !== null && activePreempt.aborted) &&
      !(activeImport !== null && activeImport.suppressResume) &&
      !(
        activeExclusive !== null &&
        activeExclusive.abortReason !== null &&
        isHardAbortReason(activeExclusive.abortReason)
      );

    const runSync = <R = never>(
      sourceId: SourceId,
      runId: string,
      trigger: SyncTrigger,
      task: (control: SyncControl) => Effect.Effect<SyncSettlement, never, R>,
    ): Effect.Effect<SyncSettlement | 'coalesced' | 'deferred', never, R> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (state.kind === 'running_sync' && state.sourceId === sourceId) {
            return 'coalesced' as const;
          }

          if (deferredSyncs.has(sourceId)) {
            if (canEnqueueDeferred()) {
              enqueueDeferred(sourceId, trigger);
            }
            return 'coalesced' as const;
          }

          if (state.kind !== 'idle') {
            if (canEnqueueDeferred()) {
              enqueueDeferred(sourceId, trigger);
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
            sourceId,
            runId,
            trigger,
            syncScope,
            networkHandle,
            done,
            abortReason: null,
          };

          const control: SyncControl = {
            runInterruptiblePhase: <A, E, RP>(effect: Effect.Effect<A, E, RP>) =>
              runInterruptiblePhaseForSlot(slot.networkHandle, () => slot.abortReason, effect),
            shouldStopBeforeNextDoc: Effect.sync(() => slot.abortReason !== null),
            getAbortReason: Effect.sync(() => slot.abortReason),
          };

          activeSync = slot;
          setState({
            kind: 'running_sync',
            sourceId,
            runId,
            trigger,
          });

          let settlement: SyncSettlement = 'failed';
          const syncFiber = yield* FiberHandle.run(
            syncFiberHandle,
            Effect.interruptible(Effect.suspend(() => task(control))),
          );
          if (slot.abortReason !== null && isHardAbortReason(slot.abortReason)) {
            yield* FiberHandle.clear(syncFiberHandle);
          }

          const cleanup = Effect.gen(function* () {
            const hardAborted = slot.abortReason !== null && isHardAbortReason(slot.abortReason);
            if (activeSync === slot) {
              activeSync = null;
            }
            if (state.kind === 'running_sync' && state.runId === runId) {
              setState({ kind: 'idle' });
            }
            yield* Scope.close(syncScope, Exit.void);
            yield* Deferred.succeed(done, settlement);
            if (!hardAborted) {
              yield* scheduleNextDeferred();
            }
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
    ): Effect.Effect<A, E | MainOperationBusyError, R> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (
            state.kind === 'running_import' ||
            state.kind === 'preempting_sync' ||
            state.kind === 'running_exclusive'
          ) {
            return yield* Effect.fail(makeBusyError(projectActiveOp(state)!));
          }

          if (closed) {
            return yield* Effect.interrupt;
          }

          if (state.kind === 'running_sync' && activeSync !== null) {
            const syncSlot = activeSync;
            const interruptedSourceId = syncSlot.sourceId;
            const interruptedTrigger = syncSlot.trigger;
            const preemptSlot: ActivePreemptSlot = {
              pendingImportId: params.importId,
              remoteDocId: params.remoteDocId,
              aborted: false,
            };

            activePreempt = preemptSlot;
            setState({
              kind: 'preempting_sync',
              sourceId: params.sourceId,
              pendingImportId: params.importId,
              interruptedSourceId,
              interruptedTrigger,
            });

            if (params.onPreemptingSync) {
              try {
                params.onPreemptingSync();
              } catch (error) {
                if (activePreempt === preemptSlot) {
                  activePreempt = null;
                }
                const currentState = getState();
                if (
                  currentState.kind === 'preempting_sync' &&
                  currentState.pendingImportId === params.importId
                ) {
                  setState(
                    activeSync === syncSlot
                      ? {
                          kind: 'running_sync',
                          sourceId: syncSlot.sourceId,
                          runId: syncSlot.runId,
                          trigger: syncSlot.trigger,
                        }
                      : { kind: 'idle' },
                  );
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
                    setState(
                      activeSync === syncSlot
                        ? {
                            kind: 'running_sync',
                            sourceId: syncSlot.sourceId,
                            runId: syncSlot.runId,
                            trigger: syncSlot.trigger,
                          }
                        : { kind: 'idle' },
                    );
                  }
                }),
              ),
            );

            if (activePreempt === preemptSlot) {
              activePreempt = null;
            }

            if (preemptSlot.aborted || closed) {
              const currentState = getState();
              if (
                currentState.kind === 'preempting_sync' &&
                currentState.pendingImportId === params.importId
              ) {
                setState({ kind: 'idle' });
              }
              return yield* Effect.interrupt;
            }

            if (syncOutcome === 'preempted' && syncSlot.abortReason === 'preempted_by_import') {
              enqueueDeferred(interruptedSourceId, interruptedTrigger);
            }
          }

          if (closed) {
            return yield* Effect.interrupt;
          }

          const importSlot: ActiveImportSlot = {
            sourceId: params.sourceId,
            importId: params.importId,
            remoteDocId: params.remoteDocId,
            suppressResume: false,
          };

          activeImport = importSlot;
          setState({
            kind: 'running_import',
            sourceId: params.sourceId,
            importId: params.importId,
            remoteDocId: params.remoteDocId,
          });

          const importFiber = yield* FiberHandle.run(
            importFiberHandle,
            Effect.interruptible(params.task),
          );
          if (importSlot.suppressResume || closed) {
            yield* FiberHandle.clear(importFiberHandle);
          }

          const cleanupImport = Effect.gen(function* () {
            const suppressResume = importSlot.suppressResume || closed;

            if (activeImport === importSlot) {
              activeImport = null;
            }
            if (state.kind === 'running_import' && state.importId === params.importId) {
              setState({ kind: 'idle' });
            }

            if (!suppressResume) {
              yield* scheduleNextDeferred();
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

    const runExclusive = <A, E = never, R = never>(
      params: RunExclusiveParams<A, E, R>,
    ): Effect.Effect<A, E | MainOperationBusyError, R> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (state.kind !== 'idle') {
            return yield* Effect.fail(makeBusyError(projectActiveOp(state)!));
          }

          if (closed) {
            return yield* Effect.interrupt;
          }

          const opScope = yield* Scope.make();
          const networkHandle = yield* FiberHandle.make<unknown, unknown>().pipe(
            Scope.provide(opScope),
          );
          const slot: ActiveExclusiveSlot = {
            opKind: params.opKind,
            opId: params.opId,
            ...(params.sourceId !== undefined ? { sourceId: params.sourceId } : {}),
            opScope,
            networkHandle,
            abortReason: null,
          };

          const control: ExclusiveOpControl = {
            shouldCancel: Effect.sync(() => slot.abortReason !== null),
            getAbortReason: Effect.sync(() => slot.abortReason),
            runInterruptiblePhase: <PA, PE, PR>(effect: Effect.Effect<PA, PE, PR>) =>
              runInterruptiblePhaseForSlot(slot.networkHandle, () => slot.abortReason, effect),
          };

          activeExclusive = slot;
          setState({
            kind: 'running_exclusive',
            opKind: params.opKind,
            opId: params.opId,
            ...(params.sourceId !== undefined ? { sourceId: params.sourceId } : {}),
          });

          const exclusiveFiber = yield* FiberHandle.run(
            exclusiveFiberHandle,
            Effect.interruptible(Effect.suspend(() => params.task(control))),
          );
          if (closed || (slot.abortReason !== null && isHardAbortReason(slot.abortReason))) {
            yield* FiberHandle.clear(exclusiveFiberHandle);
          }

          const cleanup = Effect.gen(function* () {
            const hardAborted =
              closed || (slot.abortReason !== null && isHardAbortReason(slot.abortReason));
            if (activeExclusive === slot) {
              activeExclusive = null;
            }
            if (state.kind === 'running_exclusive' && state.opId === params.opId) {
              setState({ kind: 'idle' });
            }
            yield* Scope.close(opScope, Exit.void);
            if (!hardAborted) {
              yield* scheduleNextDeferred();
            }
          });

          const exit = yield* restore(Fiber.await(exclusiveFiber)).pipe(
            Effect.onInterrupt(() => Fiber.interrupt(exclusiveFiber)),
            Effect.ensuring(cleanup),
          );

          if (Exit.isSuccess(exit)) {
            return exit.value as A;
          }
          return yield* Effect.failCause(exit.cause as Cause.Cause<E>);
        }),
      );

    const cancelExclusive = (
      opKind?: ExclusiveMainOpKind,
      reason: ExclusiveAbortReason = 'user',
    ): Effect.Effect<boolean> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (activeExclusive === null) {
            return false;
          }
          if (opKind !== undefined && activeExclusive.opKind !== opKind) {
            return false;
          }
          yield* signalExclusiveSlot(activeExclusive, reason);
          return true;
        }),
      );

    const dropDeferredSync = (sourceId: SourceId): Effect.Effect<boolean> =>
      Effect.sync(() => {
        const existed = deferredSyncs.delete(sourceId);
        if (existed) {
          notifyDeferredChange();
        }
        return existed;
      });

    const cancelActiveSync = (
      sourceId: SourceId,
      reason: SyncAbortReason = 'user',
    ): Effect.Effect<boolean> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const removedDeferred = deferredSyncs.delete(sourceId);
          if (removedDeferred) {
            notifyDeferredChange();
          }
          if (activeSync !== null && activeSync.sourceId === sourceId) {
            yield* signalSyncSlot(activeSync, reason);
            return true;
          }
          return removedDeferred;
        }),
      );

    const abortAll = (reason: 'graph_changed' | 'dispose'): Effect.Effect<void> =>
      abortAllInternal(reason, false);

    return {
      getState,
      getDeferredSyncs,
      runSync,
      runImport,
      runExclusive,
      cancelExclusive,
      cancelActiveSync,
      dropDeferredSync,
      abortAll,
    };
  });
}
