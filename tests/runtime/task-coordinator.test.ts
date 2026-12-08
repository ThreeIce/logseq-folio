import { describe, expect, it, vi } from 'vitest';
import type { SyncTrigger } from '../../src/domain/types';
import { ReaderAbortError } from '../../src/reader/http-client';
import {
  GraphTaskCoordinator,
  ImportAlreadyActiveError,
  type SyncRunControl,
  type SyncSettlement,
} from '../../src/runtime/task-coordinator';

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('runtime/task-coordinator', () => {
  it('coalesces concurrent Sync runs and rejects concurrent Import runs', async () => {
    const coordinator = new GraphTaskCoordinator();
    const syncGate = createDeferred<SyncSettlement>();

    const firstSync = coordinator.runSync('sync-1', 'manual', async () => syncGate.promise);
    expect(coordinator.getState().kind).toBe('running_sync');

    const secondSyncTask = vi.fn(async () => 'completed' as const);
    const secondResult = await coordinator.runSync('sync-2', 'poll', secondSyncTask);
    expect(secondResult).toBe('coalesced');
    expect(secondSyncTask).not.toHaveBeenCalled();

    syncGate.resolve('completed');
    await expect(firstSync).resolves.toBe('completed');
    expect(coordinator.getState()).toEqual({ kind: 'idle' });

    const importGate = createDeferred<string>();
    const firstImport = coordinator.runImport({
      importId: 'imp-1',
      remoteDocId: 'doc-1',
      task: async () => importGate.promise,
      onResumeSync: vi.fn(),
    });
    expect(coordinator.getState().kind).toBe('running_import');

    await expect(
      coordinator.runImport({
        importId: 'imp-2',
        remoteDocId: 'doc-2',
        task: async () => 'nope',
        onResumeSync: vi.fn(),
      }),
    ).rejects.toBeInstanceOf(ImportAlreadyActiveError);

    importGate.resolve('done');
    await expect(firstImport).resolves.toBe('done');
    expect(coordinator.getState()).toEqual({ kind: 'idle' });
  });

  it('preempts active Sync at doc boundary, runs Import exclusively, and resumes Sync only after Import finishes', async () => {
    const coordinator = new GraphTaskCoordinator();
    const timeline: string[] = [];
    const syncDocBoundary = createDeferred<void>();
    const importFinish = createDeferred<void>();
    let capturedControl: SyncRunControl | null = null;

    const syncPromise = coordinator.runSync('sync-1', 'poll', async (control) => {
      capturedControl = control;
      timeline.push('sync:started');
      await syncDocBoundary.promise;
      expect(control.networkSignal.aborted).toBe(true);
      expect(control.hardAbortSignal.aborted).toBe(false);
      expect(control.shouldStopBeforeNextDoc()).toBe(true);
      expect(control.getAbortReason()).toBe('preempted_by_import');
      timeline.push('sync:settled_preempted');
      return 'preempted';
    });

    await flushMicrotasks();
    expect(capturedControl).not.toBeNull();

    const onResumeSync = vi.fn((trigger: SyncTrigger) => {
      expect(coordinator.getState()).toEqual({ kind: 'idle' });
      timeline.push(`resume:${trigger}`);
    });

    const importPromise = coordinator.runImport({
      importId: 'imp-1',
      remoteDocId: 'doc-99',
      onPreemptingSync: () => {
        expect(coordinator.getState()).toEqual({
          kind: 'preempting_sync',
          pendingImportId: 'imp-1',
          interruptedTrigger: 'poll',
        });
        timeline.push('import:preempting_sync');
      },
      task: async (signal) => {
        expect(signal.aborted).toBe(false);
        expect(coordinator.getState()).toMatchObject({
          kind: 'running_import',
          importId: 'imp-1',
          remoteDocId: 'doc-99',
          resumeSyncTrigger: 'poll',
        });
        timeline.push('import:writing_and_inserting_ref');
        await importFinish.promise;
        timeline.push('import:finished');
        return 'imported-ref';
      },
      onResumeSync,
    });

    await flushMicrotasks();
    expect(timeline).toEqual(['sync:started', 'import:preempting_sync']);

    await expect(
      coordinator.runImport({
        importId: 'imp-concurrent-during-preempt',
        remoteDocId: 'doc-100',
        task: async () => 'nope',
        onResumeSync: vi.fn(),
      }),
    ).rejects.toBeInstanceOf(ImportAlreadyActiveError);

    syncDocBoundary.resolve();
    await expect(syncPromise).resolves.toBe('preempted');
    await flushMicrotasks();

    expect(timeline).toEqual([
      'sync:started',
      'import:preempting_sync',
      'sync:settled_preempted',
      'import:writing_and_inserting_ref',
    ]);
    expect(onResumeSync).not.toHaveBeenCalled();

    importFinish.resolve();
    await expect(importPromise).resolves.toBe('imported-ref');
    await flushMicrotasks();

    expect(onResumeSync).toHaveBeenCalledTimes(1);
    expect(onResumeSync).toHaveBeenCalledWith('poll');
    expect(timeline).toEqual([
      'sync:started',
      'import:preempting_sync',
      'sync:settled_preempted',
      'import:writing_and_inserting_ref',
      'import:finished',
      'resume:poll',
    ]);
  });

  it('does not call onResumeSync when Sync completes naturally right as Import preempts it', async () => {
    const coordinator = new GraphTaskCoordinator();
    const syncFinish = createDeferred<void>();

    const syncPromise = coordinator.runSync('sync-race', 'poll', async () => {
      await syncFinish.promise;
      return 'completed';
    });

    const onResumeSync = vi.fn();
    const importPromise = coordinator.runImport({
      importId: 'imp-race',
      remoteDocId: 'doc-race',
      task: async () => {
        expect(coordinator.getState()).toMatchObject({
          kind: 'running_import',
          resumeSyncTrigger: null,
        });
        return 'ok';
      },
      onResumeSync,
    });

    syncFinish.resolve();
    await expect(syncPromise).resolves.toBe('completed');
    await expect(importPromise).resolves.toBe('ok');
    await flushMicrotasks();

    expect(onResumeSync).not.toHaveBeenCalled();
  });

  it('coalesces deferred Sync triggers during Import with manual overriding scheduled triggers', async () => {
    const coordinator = new GraphTaskCoordinator();
    const importGate = createDeferred<void>();
    const onResumeSync = vi.fn();

    const importPromise = coordinator.runImport({
      importId: 'imp-defer',
      remoteDocId: 'doc-defer',
      task: async () => {
        await importGate.promise;
        return 'ok';
      },
      onResumeSync,
    });

    const deferredPoll = await coordinator.runSync('sync-p', 'poll', async () => 'completed');
    expect(deferredPoll).toBe('deferred');
    expect(coordinator.getState()).toMatchObject({
      kind: 'running_import',
      resumeSyncTrigger: 'poll',
    });

    const deferredManual = await coordinator.runSync('sync-m', 'manual', async () => 'completed');
    expect(deferredManual).toBe('deferred');
    expect(coordinator.getState()).toMatchObject({
      kind: 'running_import',
      resumeSyncTrigger: 'manual',
    });

    const deferredSecondPoll = await coordinator.runSync(
      'sync-p2',
      'poll',
      async () => 'completed',
    );
    expect(deferredSecondPoll).toBe('deferred');
    expect(coordinator.getState()).toMatchObject({
      kind: 'running_import',
      resumeSyncTrigger: 'manual',
    });

    importGate.resolve();
    await expect(importPromise).resolves.toBe('ok');
    await flushMicrotasks();

    expect(onResumeSync).toHaveBeenCalledTimes(1);
    expect(onResumeSync).toHaveBeenCalledWith('manual');
  });

  it('preserves a new deferred Sync arriving during preempting_sync even if old Sync completed', async () => {
    const coordinator = new GraphTaskCoordinator();
    const syncGate = createDeferred<void>();
    const onResumeSync = vi.fn();

    const syncPromise = coordinator.runSync('sync-old', 'poll', async () => {
      await syncGate.promise;
      return 'completed';
    });

    const importPromise = coordinator.runImport({
      importId: 'imp-preempt-defer',
      remoteDocId: 'doc-1',
      task: async () => 'done',
      onResumeSync,
    });

    const deferred = await coordinator.runSync('sync-new', 'startup_delay', async () => 'completed');
    expect(deferred).toBe('deferred');

    syncGate.resolve();
    await expect(syncPromise).resolves.toBe('completed');
    await expect(importPromise).resolves.toBe('done');
    await flushMicrotasks();

    expect(onResumeSync).toHaveBeenCalledTimes(1);
    expect(onResumeSync).toHaveBeenCalledWith('startup_delay');
  });

  it('aborts only networkSignal on user cancel and aborts both signals on graph_changed or dispose', async () => {
    const coordinator = new GraphTaskCoordinator();
    expect(coordinator.cancelActiveSync('user')).toBe(false);

    const syncGate1 = createDeferred<void>();
    let control1: SyncRunControl | null = null;
    const sync1 = coordinator.runSync('sync-user', 'manual', async (control) => {
      control1 = control;
      await syncGate1.promise;
      return 'cancelled';
    });

    expect(coordinator.cancelActiveSync('user')).toBe(true);
    expect(control1!.networkSignal.aborted).toBe(true);
    expect(control1!.hardAbortSignal.aborted).toBe(false);
    expect(control1!.getAbortReason()).toBe('user');
    syncGate1.resolve();
    await expect(sync1).resolves.toBe('cancelled');

    const syncGate2 = createDeferred<void>();
    let control2: SyncRunControl | null = null;
    const sync2 = coordinator.runSync('sync-hard', 'poll', async (control) => {
      control2 = control;
      await syncGate2.promise;
      return 'cancelled';
    });

    coordinator.abortAll('graph_changed');
    expect(control2!.networkSignal.aborted).toBe(true);
    expect(control2!.hardAbortSignal.aborted).toBe(true);
    expect(control2!.getAbortReason()).toBe('graph_changed');
    syncGate2.resolve();
    await expect(sync2).resolves.toBe('cancelled');
  });

  it('suppresses onResumeSync and aborts Import signal when abortAll is called during Import', async () => {
    const coordinator = new GraphTaskCoordinator();
    const importGate = createDeferred<void>();
    const onResumeSync = vi.fn();
    let importSignal: AbortSignal | null = null;

    const importPromise = coordinator.runImport({
      importId: 'imp-abort',
      remoteDocId: 'doc-abort',
      task: async (signal) => {
        importSignal = signal;
        await importGate.promise;
        return 'aborted';
      },
      onResumeSync,
    });

    await coordinator.runSync('sync-queued', 'poll', async () => 'completed');
    expect(coordinator.getState()).toMatchObject({
      kind: 'running_import',
      resumeSyncTrigger: 'poll',
    });

    coordinator.abortAll('graph_changed');
    expect(importSignal!.aborted).toBe(true);
    expect(coordinator.getState()).toMatchObject({
      kind: 'running_import',
      resumeSyncTrigger: null,
    });

    importGate.resolve();
    await expect(importPromise).resolves.toBe('aborted');
    await flushMicrotasks();

    expect(onResumeSync).not.toHaveBeenCalled();
    expect(coordinator.getState()).toEqual({ kind: 'idle' });
  });

  it('aborts pending Import and suppresses resume when abortAll occurs during preempting_sync', async () => {
    const coordinator = new GraphTaskCoordinator();
    const syncGate = createDeferred<void>();
    const importTask = vi.fn(async () => 'should-not-run');
    const onResumeSync = vi.fn();
    let syncControl: SyncRunControl | null = null;

    const syncPromise = coordinator.runSync('sync-preempted', 'poll', async (control) => {
      syncControl = control;
      await syncGate.promise;
      return 'preempted';
    });

    const importPromise = coordinator.runImport({
      importId: 'imp-aborted-preempt',
      remoteDocId: 'doc-x',
      task: importTask,
      onResumeSync,
    });

    coordinator.abortAll('dispose');
    expect(syncControl!.networkSignal.aborted).toBe(true);
    expect(syncControl!.hardAbortSignal.aborted).toBe(true);
    expect(syncControl!.getAbortReason()).toBe('dispose');

    syncGate.resolve();
    await expect(syncPromise).resolves.toBe('preempted');
    await expect(importPromise).rejects.toBeInstanceOf(ReaderAbortError);
    await flushMicrotasks();

    expect(importTask).not.toHaveBeenCalled();
    expect(onResumeSync).not.toHaveBeenCalled();
    expect(coordinator.getState()).toEqual({ kind: 'idle' });
  });
});
