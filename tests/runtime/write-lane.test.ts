import * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Option from 'effect/Option';
import * as Scope from 'effect/Scope';
import { describe, expect, it, vi } from 'vitest';
import type { SourceId, SyncTrigger } from '../../src/domain/types';
import {
  ImportAlreadyActiveError,
  makeWriteLane,
  type SyncControl,
  type SyncSettlement,
  type WriteLaneShape,
} from '../../src/runtime/write-lane';
import { runEffectScoped } from '../helpers/effect-test';

describe('runtime/write-lane', () => {
  it('coalesces same-source Sync runs, defers cross-source Sync runs, and rejects concurrent Import runs', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const resumed: Array<{ sourceId: SourceId; trigger: SyncTrigger }> = [];
        const zoteroResumed = yield* Deferred.make<void>();
        const lane = yield* makeWriteLane({
          onResumeSync: (sourceId, trigger) =>
            Effect.sync(() => {
              resumed.push({ sourceId, trigger });
            }).pipe(
              Effect.andThen(
                sourceId === 'zotero' ? Deferred.succeed(zoteroResumed, undefined) : Effect.void,
              ),
              Effect.asVoid,
            ),
        });
        const syncGate = yield* Deferred.make<SyncSettlement>();

        const firstSyncFiber = yield* Effect.forkChild(
          lane.runSync('readwise-reader', 'sync-1', 'manual', () => Deferred.await(syncGate)),
        );
        yield* Effect.yieldNow;
        expect(lane.getState()).toEqual({
          kind: 'running_sync',
          sourceId: 'readwise-reader',
          runId: 'sync-1',
          trigger: 'manual',
        });

        const sameSourceTask = vi.fn(() => Effect.succeed('completed' as const));
        expect(
          yield* lane.runSync('readwise-reader', 'sync-2', 'poll', sameSourceTask),
        ).toBe('coalesced');
        expect(sameSourceTask).not.toHaveBeenCalled();

        const crossSourceTask = vi.fn(() => Effect.succeed('completed' as const));
        expect(yield* lane.runSync('zotero', 'sync-z1', 'poll', crossSourceTask)).toBe('deferred');
        expect(crossSourceTask).not.toHaveBeenCalled();
        expect(lane.getDeferredSyncs().get('zotero')).toBe('poll');

        expect(yield* lane.runSync('zotero', 'sync-z2', 'manual', crossSourceTask)).toBe(
          'coalesced',
        );
        expect(lane.getDeferredSyncs().get('zotero')).toBe('manual');

        yield* Deferred.succeed(syncGate, 'completed');
        expect(yield* Fiber.join(firstSyncFiber)).toBe('completed');
        expect(lane.getState()).toEqual({ kind: 'idle' });
        yield* Deferred.await(zoteroResumed);
        expect(resumed).toEqual([{ sourceId: 'zotero', trigger: 'manual' }]);
        expect(lane.getDeferredSyncs().size).toBe(0);

        const importGate = yield* Deferred.make<string>();
        const firstImportFiber = yield* Effect.forkChild(
          lane.runImport({
            sourceId: 'readwise-reader',
            importId: 'imp-1',
            remoteDocId: 'doc-1',
            task: Deferred.await(importGate),
          }),
        );
        yield* Effect.yieldNow;
        expect(lane.getState().kind).toBe('running_import');

        const concurrentExit = yield* Effect.exit(
          lane.runImport({
            sourceId: 'zotero',
            importId: 'imp-2',
            remoteDocId: 'doc-2',
            task: Effect.succeed('nope'),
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
        const timeline: string[] = [];
        const networkStarted = yield* Deferred.make<void>();
        const importFinish = yield* Deferred.make<void>();
        const resumeDone = yield* Deferred.make<{ sourceId: SourceId; trigger: SyncTrigger }>();
        const laneRef: { current: WriteLaneShape | null } = { current: null };

        const lane = yield* makeWriteLane({
          onResumeSync: (sourceId, trigger) =>
            Effect.sync(() => {
              expect(laneRef.current?.getState()).toEqual({ kind: 'idle' });
              timeline.push(`resume:${sourceId}:${trigger}`);
            }).pipe(
              Effect.andThen(Deferred.succeed(resumeDone, { sourceId, trigger })),
              Effect.asVoid,
            ),
        });
        laneRef.current = lane;

        const syncFiber = yield* Effect.forkChild(
          lane.runSync('readwise-reader', 'sync-net', 'poll', (control) =>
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
            sourceId: 'zotero',
            importId: 'imp-net',
            remoteDocId: 'doc-99',
            onPreemptingSync: () => {
              expect(lane.getState()).toEqual({
                kind: 'preempting_sync',
                sourceId: 'zotero',
                pendingImportId: 'imp-net',
                interruptedSourceId: 'readwise-reader',
                interruptedTrigger: 'poll',
              });
              timeline.push('import:preempting_sync');
            },
            task: Effect.gen(function* () {
              expect(lane.getState()).toEqual({
                kind: 'running_import',
                sourceId: 'zotero',
                importId: 'imp-net',
                remoteDocId: 'doc-99',
              });
              expect(lane.getDeferredSyncs().get('readwise-reader')).toBe('poll');
              timeline.push('import:writing_and_inserting_ref');
              yield* Deferred.await(importFinish);
              timeline.push('import:finished');
              return 'imported-ref';
            }),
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
        expect(yield* Deferred.await(resumeDone)).toEqual({
          sourceId: 'readwise-reader',
          trigger: 'poll',
        });

        expect(timeline).toEqual([
          'sync:started',
          'import:preempting_sync',
          'sync:network_interrupted',
          'sync:settled_preempted',
          'import:writing_and_inserting_ref',
          'import:finished',
          'resume:readwise-reader:poll',
        ]);
      }),
    );
  });

  it('picks highest-priority deferred sync after Import finishes (manual > startup_delay > poll)', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const importGate = yield* Deferred.make<void>();
        const firstResumed = yield* Deferred.make<{ sourceId: SourceId; trigger: SyncTrigger }>();
        const secondResumed = yield* Deferred.make<{ sourceId: SourceId; trigger: SyncTrigger }>();
        const calls: Array<{ sourceId: SourceId; trigger: SyncTrigger }> = [];

        const laneRef: { current: WriteLaneShape | null } = {
          current: null,
        };

        const lane = yield* makeWriteLane({
          onResumeSync: (sourceId, trigger) =>
            Effect.gen(function* () {
              calls.push({ sourceId, trigger });
              if (calls.length === 1) {
                yield* Deferred.succeed(firstResumed, { sourceId, trigger });
                yield* laneRef.current!.runSync(sourceId, 'r-1', trigger, () =>
                  Effect.succeed('completed' as const),
                );
              } else if (calls.length === 2) {
                yield* Deferred.succeed(secondResumed, { sourceId, trigger });
              }
            }),
        });
        laneRef.current = lane;

        const importFiber = yield* Effect.forkChild(
          lane.runImport({
            sourceId: 'readwise-reader',
            importId: 'imp-prio',
            remoteDocId: 'doc-1',
            task: Deferred.await(importGate),
          }),
        );
        yield* Effect.yieldNow;

        expect(
          yield* lane.runSync('readwise-reader', 's-rw', 'poll', () => Effect.succeed('completed')),
        ).toBe('deferred');
        expect(
          yield* lane.runSync('zotero', 's-z', 'manual', () => Effect.succeed('completed')),
        ).toBe('deferred');

        yield* Deferred.succeed(importGate, undefined);
        yield* Fiber.join(importFiber);

        expect(yield* Deferred.await(firstResumed)).toEqual({
          sourceId: 'zotero',
          trigger: 'manual',
        });
        expect(yield* Deferred.await(secondResumed)).toEqual({
          sourceId: 'readwise-reader',
          trigger: 'poll',
        });
      }),
    );
  });

  it('lets current document mutation finish on Import preemption and stops before next doc', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const timeline: string[] = [];
        const doc1Started = yield* Deferred.make<void>();
        const releaseDoc1 = yield* Deferred.make<void>();
        const resumeDone = yield* Deferred.make<SyncTrigger>();

        const lane = yield* makeWriteLane({
          onResumeSync: (_sourceId, trigger) =>
            Effect.sync(() => {
              timeline.push(`resume:${trigger}`);
            }).pipe(Effect.andThen(Deferred.succeed(resumeDone, trigger)), Effect.asVoid),
        });

        const syncFiber = yield* Effect.forkChild(
          lane.runSync('readwise-reader', 'sync-mut', 'poll', (control) =>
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
            sourceId: 'readwise-reader',
            importId: 'imp-mut',
            remoteDocId: 'doc-mut',
            onPreemptingSync: () => {
              timeline.push('import:preempting_sync');
            },
            task: Effect.sync(() => {
              timeline.push('import:ran');
              return 'ok';
            }),
          }),
        );

        yield* Effect.yieldNow;
        expect(lane.getState()).toEqual({
          kind: 'preempting_sync',
          sourceId: 'readwise-reader',
          pendingImportId: 'imp-mut',
          interruptedSourceId: 'readwise-reader',
          interruptedTrigger: 'poll',
        });

        const concurrentExit = yield* Effect.exit(
          lane.runImport({
            sourceId: 'readwise-reader',
            importId: 'imp-concurrent-during-preempt',
            remoteDocId: 'doc-100',
            task: Effect.succeed('nope'),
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
        const syncFinish = yield* Deferred.make<void>();
        const onResumeSync = vi.fn(() => Effect.void);
        const lane = yield* makeWriteLane({ onResumeSync });

        const syncFiber = yield* Effect.forkChild(
          lane.runSync('readwise-reader', 'sync-race', 'poll', () =>
            Effect.gen(function* () {
              yield* Deferred.await(syncFinish);
              return 'completed' as const;
            }),
          ),
        );
        yield* Effect.yieldNow;

        const importFiber = yield* Effect.forkChild(
          lane.runImport({
            sourceId: 'readwise-reader',
            importId: 'imp-race',
            remoteDocId: 'doc-race',
            task: Effect.sync(() => {
              expect(lane.getDeferredSyncs().size).toBe(0);
              return 'ok';
            }),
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

  it('D3: cancelActiveSync only cancels matching source and drops its deferred entry without affecting other source', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const onResumeSync = vi.fn(() => Effect.void);
        const lane = yield* makeWriteLane({ onResumeSync });
        expect(yield* lane.cancelActiveSync('readwise-reader', 'user')).toBe(false);

        const rwStarted = yield* Deferred.make<void>();
        const rwGate = yield* Deferred.make<void>();
        const rwFiber = yield* Effect.forkChild(
          lane.runSync('readwise-reader', 'sync-rw', 'manual', (control) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(rwStarted, undefined);
              yield* Deferred.await(rwGate);
              return (yield* control.shouldStopBeforeNextDoc)
                ? ('cancelled' as const)
                : ('completed' as const);
            }),
          ),
        );
        yield* Deferred.await(rwStarted);

        expect(
          yield* lane.runSync('zotero', 'sync-z', 'poll', () => Effect.succeed('completed')),
        ).toBe('deferred');
        expect(lane.getDeferredSyncs().has('zotero')).toBe(true);

        expect(yield* lane.cancelActiveSync('zotero', 'user')).toBe(true);
        expect(lane.getDeferredSyncs().has('zotero')).toBe(false);
        expect(lane.getState()).toMatchObject({
          kind: 'running_sync',
          sourceId: 'readwise-reader',
        });

        expect(yield* lane.cancelActiveSync('zotero', 'user')).toBe(false);

        expect(
          yield* lane.runSync('zotero', 'sync-z2', 'poll', () => Effect.succeed('completed')),
        ).toBe('deferred');
        expect(yield* lane.dropDeferredSync('zotero')).toBe(true);
        expect(yield* lane.dropDeferredSync('zotero')).toBe(false);
        expect(lane.getDeferredSyncs().has('zotero')).toBe(false);

        yield* Deferred.succeed(rwGate, undefined);
        expect(yield* Fiber.join(rwFiber)).toBe('completed');
        yield* Effect.yieldNow;
        expect(onResumeSync).not.toHaveBeenCalled();
      }),
    );
  });

  it('hard-aborts mid-mutation via Scope.close and clears deferredSyncs on abortAll', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const onResumeSync = vi.fn(() => Effect.void);
        const laneScope = yield* Scope.make();
        const lane = yield* makeWriteLane({ onResumeSync }).pipe(Scope.provide(laneScope));
        const importStarted = yield* Deferred.make<void>();
        const importInterrupted = yield* Deferred.make<void>();

        const importFiber = yield* Effect.forkChild(
          lane.runImport({
            sourceId: 'readwise-reader',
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
          }),
        );

        yield* Deferred.await(importStarted);
        expect(
          yield* lane.runSync('zotero', 'sync-queued', 'poll', () => Effect.succeed('completed')),
        ).toBe('deferred');
        expect(lane.getDeferredSyncs().size).toBe(1);

        yield* Scope.close(laneScope, Exit.void);
        yield* Deferred.await(importInterrupted);

        const importExit = yield* Fiber.await(importFiber);
        expect(Exit.hasInterrupts(importExit)).toBe(true);
        yield* Effect.yieldNow;

        expect(lane.getDeferredSyncs().size).toBe(0);
        expect(onResumeSync).not.toHaveBeenCalled();
        expect(lane.getState()).toEqual({ kind: 'idle' });
      }),
    );
  });

  it('aborts pending Import and suppresses resume when abortAll occurs during preempting_sync', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const syncStarted = yield* Deferred.make<void>();
        const importTask = vi.fn(() => Effect.succeed('should-not-run'));
        const onResumeSync = vi.fn(() => Effect.void);
        const lane = yield* makeWriteLane({ onResumeSync });
        let capturedControl: SyncControl | null = null;

        const syncFiber = yield* Effect.forkChild(
          lane.runSync('readwise-reader', 'sync-preempted', 'poll', (control) =>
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
            sourceId: 'zotero',
            importId: 'imp-aborted-preempt',
            remoteDocId: 'doc-x',
            task: Effect.suspend(importTask),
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
        expect(lane.getDeferredSyncs().size).toBe(0);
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
          lane.runSync('readwise-reader', 'sync-hard-phase', 'manual', (control) =>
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
          lane.runSync('readwise-reader', 'sync-active', 'poll', () =>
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
            sourceId: 'zotero',
            importId: 'imp-cancelled',
            remoteDocId: 'doc-1',
            task: Effect.succeed('should-not-run'),
          }),
        );
        yield* Effect.yieldNow;
        expect(lane.getState()).toEqual({
          kind: 'preempting_sync',
          sourceId: 'zotero',
          pendingImportId: 'imp-cancelled',
          interruptedSourceId: 'readwise-reader',
          interruptedTrigger: 'poll',
        });

        yield* Fiber.interrupt(importFiber);
        const importExit = yield* Fiber.await(importFiber);
        expect(Exit.hasInterrupts(importExit)).toBe(true);
        expect(lane.getState()).toEqual({
          kind: 'running_sync',
          sourceId: 'readwise-reader',
          runId: 'sync-active',
          trigger: 'poll',
        });

        yield* Deferred.succeed(mutationGate, undefined);
        expect(yield* Fiber.join(syncFiber)).toBe('preempted');
        expect(lane.getState()).toEqual({ kind: 'idle' });
      }),
    );
  });

  it('advances to the next deferred source when the resumed head finishes without starting runSync', async () => {
    await runEffectScoped(
      Effect.gen(function* () {
        const resumed: string[] = [];
        const secondDone = yield* Deferred.make<void>();
        const lane = yield* makeWriteLane({
          onResumeSync: (sourceId, trigger) => {
            resumed.push(`${sourceId}:${trigger}`);
            if (sourceId === 'zotero') {
              return Deferred.succeed(secondDone, undefined);
            }
            return Effect.void;
          },
        });

        const gate = yield* Deferred.make<void>();
        const importFiber = yield* Effect.forkChild(
          lane.runImport({
            sourceId: 'readwise-reader',
            importId: 'imp-1',
            remoteDocId: 'd-1',
            task: Deferred.await(gate),
          }),
        );
        yield* Effect.yieldNow;

        expect(
          yield* lane.runSync('readwise-reader', 's-rw', 'manual', () => Effect.succeed('completed')),
        ).toBe('deferred');
        expect(
          yield* lane.runSync('zotero', 's-z', 'poll', () => Effect.succeed('completed')),
        ).toBe('deferred');

        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(importFiber);
        yield* Deferred.await(secondDone);

        expect(resumed).toEqual(['readwise-reader:manual', 'zotero:poll']);
      }),
    );
  });
});
