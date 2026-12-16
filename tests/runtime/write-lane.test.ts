import * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Option from 'effect/Option';
import * as Scope from 'effect/Scope';
import { describe, expect, it, vi } from 'vitest';
import type { SyncTrigger } from '../../src/domain/types';
import {
  ImportAlreadyActiveError,
  makeWriteLane,
  type SyncControl,
  type SyncSettlement,
} from '../../src/runtime/write-lane';
import { runEffectScoped } from '../helpers/effect-test';

describe('runtime/write-lane', () => {
  it('coalesces concurrent Sync runs and rejects concurrent Import runs', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const lane = yield* makeWriteLane();
        const syncGate = yield* Deferred.make<SyncSettlement>();

        const firstSyncFiber = yield* Effect.forkChild(
          lane.runSync('sync-1', 'manual', () => Deferred.await(syncGate)),
        );
        yield* Effect.yieldNow;
        expect(lane.getState().kind).toBe('running_sync');

        const secondSyncTask = vi.fn(() => Effect.succeed('completed' as const));
        const secondResult = yield* lane.runSync('sync-2', 'poll', secondSyncTask);
        expect(secondResult).toBe('coalesced');
        expect(secondSyncTask).not.toHaveBeenCalled();

        yield* Deferred.succeed(syncGate, 'completed');
        expect(yield* Fiber.join(firstSyncFiber)).toBe('completed');
        expect(lane.getState()).toEqual({ kind: 'idle' });

        const importGate = yield* Deferred.make<string>();
        const firstImportFiber = yield* Effect.forkChild(
          lane.runImport({
            importId: 'imp-1',
            remoteDocId: 'doc-1',
            task: Deferred.await(importGate),
            onResumeSync: () => Effect.void,
          }),
        );
        yield* Effect.yieldNow;
        expect(lane.getState().kind).toBe('running_import');

        const concurrentExit = yield* Effect.exit(
          lane.runImport({
            importId: 'imp-2',
            remoteDocId: 'doc-2',
            task: Effect.succeed('nope'),
            onResumeSync: () => Effect.void,
          }),
        );
        expect(Exit.isFailure(concurrentExit)).toBe(true);
        if (Exit.isFailure(concurrentExit)) {
          expect(Cause.squash(concurrentExit.cause)).toBeInstanceOf(ImportAlreadyActiveError);
        }

        yield* Deferred.succeed(importGate, 'done');
        expect(yield* Fiber.join(firstImportFiber)).toBe('done');
        expect(lane.getState()).toEqual({ kind: 'idle' });
      }),
    );
  });

  it('preempts active Sync immediately during network phase and resumes Sync only after Import finishes', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const lane = yield* makeWriteLane();
        const timeline: string[] = [];
        const networkStarted = yield* Deferred.make<void>();
        const importFinish = yield* Deferred.make<void>();
        const resumeDone = yield* Deferred.make<SyncTrigger>();

        const syncFiber = yield* Effect.forkChild(
          lane.runSync('sync-net', 'poll', (control) =>
            Effect.gen(function* () {
              timeline.push('sync:started');
              const phaseResult = yield* control.runInterruptiblePhase(
                Effect.gen(function* () {
                  yield* Deferred.succeed(networkStarted, undefined);
                  return yield* Effect.never;
                }).pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      timeline.push('sync:network_interrupted');
                    }),
                  ),
                ),
              );
              expect(Option.isNone(phaseResult)).toBe(true);
              expect(yield* control.shouldStopBeforeNextDoc).toBe(true);
              expect(yield* control.getAbortReason).toBe('preempted_by_import');
              timeline.push('sync:settled_preempted');
              return 'preempted' as const;
            }),
          ),
        );

        yield* Deferred.await(networkStarted);

        const importFiber = yield* Effect.forkChild(
          lane.runImport({
            importId: 'imp-net',
            remoteDocId: 'doc-99',
            onPreemptingSync: () => {
              expect(lane.getState()).toEqual({
                kind: 'preempting_sync',
                pendingImportId: 'imp-net',
                interruptedTrigger: 'poll',
              });
              timeline.push('import:preempting_sync');
            },
            task: Effect.gen(function* () {
              expect(lane.getState()).toEqual({
                kind: 'running_import',
                importId: 'imp-net',
                remoteDocId: 'doc-99',
                resumeSyncTrigger: 'poll',
              });
              timeline.push('import:writing_and_inserting_ref');
              yield* Deferred.await(importFinish);
              timeline.push('import:finished');
              return 'imported-ref';
            }),
            onResumeSync: (trigger) =>
              Effect.sync(() => {
                expect(lane.getState()).toEqual({ kind: 'idle' });
                timeline.push(`resume:${trigger}`);
              }).pipe(Effect.andThen(Deferred.succeed(resumeDone, trigger)), Effect.asVoid),
          }),
        );

        expect(yield* Fiber.join(syncFiber)).toBe('preempted');
        yield* Effect.yieldNow;
        expect(timeline).toEqual([
          'sync:started',
          'import:preempting_sync',
          'sync:network_interrupted',
          'sync:settled_preempted',
          'import:writing_and_inserting_ref',
        ]);

        yield* Deferred.succeed(importFinish, undefined);
        expect(yield* Fiber.join(importFiber)).toBe('imported-ref');
        expect(yield* Deferred.await(resumeDone)).toBe('poll');

        expect(timeline).toEqual([
          'sync:started',
          'import:preempting_sync',
          'sync:network_interrupted',
          'sync:settled_preempted',
          'import:writing_and_inserting_ref',
          'import:finished',
          'resume:poll',
        ]);
      }),
    );
  });

  it('lets current document mutation finish on soft-stop / Import preemption and stops before next doc', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const lane = yield* makeWriteLane();
        const timeline: string[] = [];
        const doc1Started = yield* Deferred.make<void>();
        const releaseDoc1 = yield* Deferred.make<void>();
        const resumeDone = yield* Deferred.make<SyncTrigger>();

        const syncFiber = yield* Effect.forkChild(
          lane.runSync('sync-mut', 'poll', (control) =>
            Effect.gen(function* () {
              timeline.push('doc1:start');
              yield* Deferred.succeed(doc1Started, undefined);
              yield* Deferred.await(releaseDoc1);
              timeline.push('doc1:finished');

              if (yield* control.shouldStopBeforeNextDoc) {
                expect(yield* control.getAbortReason).toBe('preempted_by_import');
                timeline.push('sync:stopped_before_doc2');
                return 'preempted' as const;
              }
              timeline.push('doc2:should_not_run');
              return 'completed' as const;
            }),
          ),
        );

        yield* Deferred.await(doc1Started);

        const importFiber = yield* Effect.forkChild(
          lane.runImport({
            importId: 'imp-mut',
            remoteDocId: 'doc-mut',
            onPreemptingSync: () => {
              timeline.push('import:preempting_sync');
            },
            task: Effect.sync(() => {
              timeline.push('import:ran');
              return 'ok';
            }),
            onResumeSync: (trigger) =>
              Effect.sync(() => {
                timeline.push(`resume:${trigger}`);
              }).pipe(Effect.andThen(Deferred.succeed(resumeDone, trigger)), Effect.asVoid),
          }),
        );

        yield* Effect.yieldNow;
        expect(lane.getState()).toEqual({
          kind: 'preempting_sync',
          pendingImportId: 'imp-mut',
          interruptedTrigger: 'poll',
        });

        const concurrentExit = yield* Effect.exit(
          lane.runImport({
            importId: 'imp-concurrent-during-preempt',
            remoteDocId: 'doc-100',
            task: Effect.succeed('nope'),
            onResumeSync: () => Effect.void,
          }),
        );
        expect(Exit.isFailure(concurrentExit)).toBe(true);
        if (Exit.isFailure(concurrentExit)) {
          expect(Cause.squash(concurrentExit.cause)).toBeInstanceOf(ImportAlreadyActiveError);
        }

        yield* Deferred.succeed(releaseDoc1, undefined);
        expect(yield* Fiber.join(syncFiber)).toBe('preempted');
        expect(yield* Fiber.join(importFiber)).toBe('ok');
        expect(yield* Deferred.await(resumeDone)).toBe('poll');

        expect(timeline).toEqual([
          'doc1:start',
          'import:preempting_sync',
          'doc1:finished',
          'sync:stopped_before_doc2',
          'import:ran',
          'resume:poll',
        ]);
      }),
    );
  });

  it('does not call onResumeSync when Sync completes naturally right as Import preempts it', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const lane = yield* makeWriteLane();
        const syncFinish = yield* Deferred.make<void>();
        const onResumeSync = vi.fn(() => Effect.void);

        const syncFiber = yield* Effect.forkChild(
          lane.runSync('sync-race', 'poll', () =>
            Effect.gen(function* () {
              yield* Deferred.await(syncFinish);
              return 'completed' as const;
            }),
          ),
        );
        yield* Effect.yieldNow;

        const importFiber = yield* Effect.forkChild(
          lane.runImport({
            importId: 'imp-race',
            remoteDocId: 'doc-race',
            task: Effect.sync(() => {
              expect(lane.getState()).toMatchObject({
                kind: 'running_import',
                resumeSyncTrigger: null,
              });
              return 'ok';
            }),
            onResumeSync,
          }),
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(syncFinish, undefined);
        expect(yield* Fiber.join(syncFiber)).toBe('completed');
        expect(yield* Fiber.join(importFiber)).toBe('ok');
        yield* Effect.yieldNow;

        expect(onResumeSync).not.toHaveBeenCalled();
      }),
    );
  });

  it('coalesces deferred Sync triggers during Import with manual overriding scheduled triggers', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const lane = yield* makeWriteLane();
        const importGate = yield* Deferred.make<void>();
        const resumeDone = yield* Deferred.make<SyncTrigger>();
        const resumeCalls: SyncTrigger[] = [];

        const importFiber = yield* Effect.forkChild(
          lane.runImport({
            importId: 'imp-defer',
            remoteDocId: 'doc-defer',
            task: Effect.gen(function* () {
              yield* Deferred.await(importGate);
              return 'ok';
            }),
            onResumeSync: (trigger) =>
              Effect.sync(() => {
                resumeCalls.push(trigger);
              }).pipe(Effect.andThen(Deferred.succeed(resumeDone, trigger)), Effect.asVoid),
          }),
        );
        yield* Effect.yieldNow;

        expect(yield* lane.runSync('sync-p', 'poll', () => Effect.succeed('completed'))).toBe(
          'deferred',
        );
        expect(lane.getState()).toMatchObject({
          kind: 'running_import',
          resumeSyncTrigger: 'poll',
        });

        expect(yield* lane.runSync('sync-m', 'manual', () => Effect.succeed('completed'))).toBe(
          'deferred',
        );
        expect(lane.getState()).toMatchObject({
          kind: 'running_import',
          resumeSyncTrigger: 'manual',
        });

        expect(yield* lane.runSync('sync-p2', 'poll', () => Effect.succeed('completed'))).toBe(
          'deferred',
        );
        expect(lane.getState()).toMatchObject({
          kind: 'running_import',
          resumeSyncTrigger: 'manual',
        });

        yield* Deferred.succeed(importGate, undefined);
        expect(yield* Fiber.join(importFiber)).toBe('ok');
        expect(yield* Deferred.await(resumeDone)).toBe('manual');
        expect(resumeCalls).toEqual(['manual']);
      }),
    );
  });

  it('preserves a new deferred Sync arriving during preempting_sync even if old Sync completed', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const lane = yield* makeWriteLane();
        const syncGate = yield* Deferred.make<void>();
        const resumeDone = yield* Deferred.make<SyncTrigger>();

        const syncFiber = yield* Effect.forkChild(
          lane.runSync('sync-old', 'poll', () =>
            Effect.gen(function* () {
              yield* Deferred.await(syncGate);
              return 'completed' as const;
            }),
          ),
        );
        yield* Effect.yieldNow;

        const importFiber = yield* Effect.forkChild(
          lane.runImport({
            importId: 'imp-preempt-defer',
            remoteDocId: 'doc-1',
            task: Effect.succeed('done'),
            onResumeSync: (trigger) => Effect.asVoid(Deferred.succeed(resumeDone, trigger)),
          }),
        );
        yield* Effect.yieldNow;

        expect(
          yield* lane.runSync('sync-new', 'startup_delay', () => Effect.succeed('completed')),
        ).toBe('deferred');

        yield* Deferred.succeed(syncGate, undefined);
        expect(yield* Fiber.join(syncFiber)).toBe('completed');
        expect(yield* Fiber.join(importFiber)).toBe('done');
        expect(yield* Deferred.await(resumeDone)).toBe('startup_delay');
      }),
    );
  });

  it('hard-aborts mid-mutation via Scope.close and suppresses deferred resume', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const laneScope = yield* Scope.make();
        const lane = yield* makeWriteLane().pipe(Scope.provide(laneScope));
        const mutationStarted = yield* Deferred.make<void>();
        const mutationInterrupted = yield* Deferred.make<void>();

        const syncFiber = yield* Effect.forkChild(
          lane.runSync('sync-hard', 'poll', () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(mutationStarted, undefined);
              yield* Effect.never;
              return 'completed' as const;
            }).pipe(
              Effect.onInterrupt(() =>
                Effect.asVoid(Deferred.succeed(mutationInterrupted, undefined)),
              ),
            ),
          ),
        );

        yield* Deferred.await(mutationStarted);
        yield* Scope.close(laneScope, Exit.void);

        yield* Deferred.await(mutationInterrupted);
        expect(yield* Fiber.join(syncFiber)).toBe('cancelled');
        expect(lane.getState()).toEqual({ kind: 'idle' });
      }),
    );
  });

  it('suppresses onResumeSync and interrupts active Import on abortAll and Scope.close', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const laneScope = yield* Scope.make();
        const lane = yield* makeWriteLane().pipe(Scope.provide(laneScope));
        const importStarted = yield* Deferred.make<void>();
        const importInterrupted = yield* Deferred.make<void>();
        const onResumeSync = vi.fn(() => Effect.void);

        const importFiber = yield* Effect.forkChild(
          lane.runImport({
            importId: 'imp-abort',
            remoteDocId: 'doc-abort',
            task: Effect.gen(function* () {
              yield* Deferred.succeed(importStarted, undefined);
              return yield* Effect.never;
            }).pipe(
              Effect.onInterrupt(() =>
                Effect.asVoid(Deferred.succeed(importInterrupted, undefined)),
              ),
            ),
            onResumeSync,
          }),
        );

        yield* Deferred.await(importStarted);
        expect(yield* lane.runSync('sync-queued', 'poll', () => Effect.succeed('completed'))).toBe(
          'deferred',
        );
        expect(lane.getState()).toMatchObject({
          kind: 'running_import',
          resumeSyncTrigger: 'poll',
        });

        yield* Scope.close(laneScope, Exit.void);
        yield* Deferred.await(importInterrupted);

        const importExit = yield* Fiber.await(importFiber);
        expect(Exit.hasInterrupts(importExit)).toBe(true);
        yield* Effect.yieldNow;

        expect(onResumeSync).not.toHaveBeenCalled();
        expect(lane.getState()).toEqual({ kind: 'idle' });
      }),
    );
  });

  it('aborts pending Import and suppresses resume when abortAll occurs during preempting_sync', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const lane = yield* makeWriteLane();
        const syncStarted = yield* Deferred.make<void>();
        const importTask = vi.fn(() => Effect.succeed('should-not-run'));
        const onResumeSync = vi.fn(() => Effect.void);
        let capturedControl: SyncControl | null = null;

        const syncFiber = yield* Effect.forkChild(
          lane.runSync('sync-preempted', 'poll', (control) =>
            Effect.gen(function* () {
              capturedControl = control;
              yield* Deferred.succeed(syncStarted, undefined);
              yield* Effect.never;
              return 'preempted' as const;
            }),
          ),
        );

        yield* Deferred.await(syncStarted);

        const importFiber = yield* Effect.forkChild(
          lane.runImport({
            importId: 'imp-aborted-preempt',
            remoteDocId: 'doc-x',
            task: Effect.suspend(importTask),
            onResumeSync,
          }),
        );
        yield* Effect.yieldNow;

        yield* lane.abortAll('dispose');
        expect(yield* capturedControl!.getAbortReason).toBe('dispose');

        expect(yield* Fiber.join(syncFiber)).toBe('cancelled');
        const importExit = yield* Fiber.await(importFiber);
        expect(Exit.hasInterrupts(importExit)).toBe(true);
        yield* Effect.yieldNow;

        expect(importTask).not.toHaveBeenCalled();
        expect(onResumeSync).not.toHaveBeenCalled();
        expect(lane.getState()).toEqual({ kind: 'idle' });
      }),
    );
  });

  it('returns false from cancelActiveSync when idle and soft-stops only network phase on user cancel', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const lane = yield* makeWriteLane();
        expect(yield* lane.cancelActiveSync('user')).toBe(false);

        const networkStarted = yield* Deferred.make<void>();
        const syncFiber = yield* Effect.forkChild(
          lane.runSync('sync-user', 'manual', (control) =>
            Effect.gen(function* () {
              const phase = yield* control.runInterruptiblePhase(
                Effect.gen(function* () {
                  yield* Deferred.succeed(networkStarted, undefined);
                  return yield* Effect.never;
                }),
              );
              expect(Option.isNone(phase)).toBe(true);
              expect(yield* control.getAbortReason).toBe('user');
              return 'cancelled' as const;
            }),
          ),
        );

        yield* Deferred.await(networkStarted);
        expect(yield* lane.cancelActiveSync('user')).toBe(true);
        expect(yield* Fiber.join(syncFiber)).toBe('cancelled');
        expect(lane.getState()).toEqual({ kind: 'idle' });
      }),
    );
  });

  it('propagates interrupt instead of Option.none on hard abort during runInterruptiblePhase', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const lane = yield* makeWriteLane();
        const phaseStarted = yield* Deferred.make<void>();
        let resumedAfterPhase = false;

        const syncFiber = yield* Effect.forkChild(
          lane.runSync('sync-hard-phase', 'manual', (control) =>
            Effect.gen(function* () {
              yield* control.runInterruptiblePhase(
                Effect.gen(function* () {
                  yield* Deferred.succeed(phaseStarted, undefined);
                  return yield* Effect.never;
                }),
              );
              resumedAfterPhase = true;
              return 'completed' as const;
            }),
          ),
        );

        yield* Deferred.await(phaseStarted);
        yield* lane.abortAll('graph_changed');
        expect(yield* Fiber.join(syncFiber)).toBe('cancelled');
        expect(resumedAfterPhase).toBe(false);
        expect(lane.getState()).toEqual({ kind: 'idle' });
      }),
    );
  });

  it('restores running_sync state when runImport is interrupted during preempting_sync', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const lane = yield* makeWriteLane();
        const mutationGate = yield* Deferred.make<void>();
        const mutationStarted = yield* Deferred.make<void>();

        const syncFiber = yield* Effect.forkChild(
          lane.runSync('sync-active', 'poll', () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(mutationStarted, undefined);
              yield* Deferred.await(mutationGate);
              return 'preempted' as const;
            }),
          ),
        );

        yield* Deferred.await(mutationStarted);

        const importFiber = yield* Effect.forkChild(
          lane.runImport({
            importId: 'imp-cancelled',
            remoteDocId: 'doc-1',
            task: Effect.succeed('should-not-run'),
            onResumeSync: () => Effect.void,
          }),
        );
        yield* Effect.yieldNow;
        expect(lane.getState()).toEqual({
          kind: 'preempting_sync',
          pendingImportId: 'imp-cancelled',
          interruptedTrigger: 'poll',
        });

        yield* Fiber.interrupt(importFiber);
        const importExit = yield* Fiber.await(importFiber);
        expect(Exit.hasInterrupts(importExit)).toBe(true);
        expect(lane.getState()).toEqual({
          kind: 'running_sync',
          runId: 'sync-active',
          trigger: 'poll',
        });

        yield* Deferred.succeed(mutationGate, undefined);
        expect(yield* Fiber.join(syncFiber)).toBe('preempted');
        expect(lane.getState()).toEqual({ kind: 'idle' });
      }),
    );
  });
});
