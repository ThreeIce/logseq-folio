import type { SyncTrigger } from '../domain/types';

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export type SyncAbortReason = 'user' | 'preempted_by_import' | 'graph_changed' | 'dispose';
export type SyncSettlement = 'completed' | 'preempted' | 'cancelled' | 'failed';

export interface SyncRunControl {
  readonly networkSignal: AbortSignal;
  readonly hardAbortSignal: AbortSignal;
  readonly shouldStopBeforeNextDoc: () => boolean;
  readonly getAbortReason: () => SyncAbortReason | null;
}

export type CoordinatorState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'running_sync';
      readonly runId: string;
      readonly trigger: SyncTrigger;
      readonly done: Promise<SyncSettlement>;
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
      readonly done: Promise<void>;
    };

export interface RunImportParams<T> {
  readonly importId: string;
  readonly remoteDocId: string;
  readonly onPreemptingSync?: () => void;
  readonly task: (signal: AbortSignal) => Promise<T>;
  readonly onResumeSync: (trigger: SyncTrigger) => void;
}

export class ImportAlreadyActiveError extends Error {
  readonly code = 'IMPORT_ALREADY_ACTIVE';

  constructor(message = 'Another import task is already active') {
    super(message);
    this.name = 'ImportAlreadyActiveError';
  }
}

interface ActiveSyncSlot {
  readonly runId: string;
  readonly trigger: SyncTrigger;
  readonly networkAbortController: AbortController;
  readonly hardAbortController: AbortController;
  abortReason: SyncAbortReason | null;
  readonly done: Promise<SyncSettlement>;
  resolveDone: (settlement: SyncSettlement) => void;
}

interface ActivePreemptSlot {
  readonly pendingImportId: string;
  deferredTrigger: SyncTrigger | null;
  aborted: boolean;
}

interface ActiveImportSlot {
  readonly importId: string;
  readonly remoteDocId: string;
  readonly abortController: AbortController;
  resumeSyncTrigger: SyncTrigger | null;
  suppressResume: boolean;
  readonly done: Promise<void>;
  resolveDone: () => void;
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

export class GraphTaskCoordinator {
  private state: CoordinatorState = { kind: 'idle' };
  private activeSync: ActiveSyncSlot | null = null;
  private activePreempt: ActivePreemptSlot | null = null;
  private activeImport: ActiveImportSlot | null = null;
  private epoch = 0;

  getState(): CoordinatorState {
    return this.state;
  }

  async runSync(
    runId: string,
    trigger: SyncTrigger,
    task: (control: SyncRunControl) => Promise<SyncSettlement>,
  ): Promise<SyncSettlement | 'coalesced' | 'deferred'> {
    if (this.state.kind === 'running_sync') {
      return 'coalesced';
    }

    if (this.state.kind === 'preempting_sync') {
      if (this.activePreempt !== null && !this.activePreempt.aborted) {
        this.activePreempt.deferredTrigger = coalesceSyncTrigger(
          this.activePreempt.deferredTrigger,
          trigger,
        );
      }
      return 'deferred';
    }

    if (this.state.kind === 'running_import') {
      if (this.activeImport !== null && !this.activeImport.suppressResume) {
        const nextTrigger = coalesceSyncTrigger(this.activeImport.resumeSyncTrigger, trigger);
        this.activeImport.resumeSyncTrigger = nextTrigger;
        this.state = {
          kind: 'running_import',
          importId: this.activeImport.importId,
          remoteDocId: this.activeImport.remoteDocId,
          resumeSyncTrigger: nextTrigger,
          done: this.activeImport.done,
        };
      }
      return 'deferred';
    }

    const networkAbortController = new AbortController();
    const hardAbortController = new AbortController();
    let resolveDone!: (settlement: SyncSettlement) => void;
    const done = new Promise<SyncSettlement>((resolve) => {
      resolveDone = resolve;
    });

    const slot: ActiveSyncSlot = {
      runId,
      trigger,
      networkAbortController,
      hardAbortController,
      abortReason: null,
      done,
      resolveDone,
    };

    const control: SyncRunControl = {
      networkSignal: networkAbortController.signal,
      hardAbortSignal: hardAbortController.signal,
      shouldStopBeforeNextDoc: () => slot.abortReason !== null,
      getAbortReason: () => slot.abortReason,
    };

    this.activeSync = slot;
    this.state = {
      kind: 'running_sync',
      runId,
      trigger,
      done,
    };

    let settlement: SyncSettlement = 'failed';
    try {
      settlement = await task(control);
      return settlement;
    } finally {
      if (this.activeSync === slot) {
        this.activeSync = null;
      }
      if (this.state.kind === 'running_sync' && this.state.runId === runId) {
        this.state = { kind: 'idle' };
      }
      slot.resolveDone(settlement);
    }
  }

  async runImport<T>(params: RunImportParams<T>): Promise<T> {
    if (this.state.kind === 'running_import' || this.state.kind === 'preempting_sync') {
      throw new ImportAlreadyActiveError();
    }

    const startEpoch = this.epoch;
    let initialResumeTrigger: SyncTrigger | null = null;

    if (this.state.kind === 'running_sync' && this.activeSync !== null) {
      const syncSlot = this.activeSync;
      const syncDone = syncSlot.done;
      const interruptedTrigger = syncSlot.trigger;
      const preemptSlot: ActivePreemptSlot = {
        pendingImportId: params.importId,
        deferredTrigger: null,
        aborted: false,
      };

      this.activePreempt = preemptSlot;
      this.state = {
        kind: 'preempting_sync',
        pendingImportId: params.importId,
        interruptedTrigger,
      };

      try {
        params.onPreemptingSync?.();
      } catch (error) {
        if (this.activePreempt === preemptSlot) {
          this.activePreempt = null;
        }
        if (this.state.kind === 'preempting_sync' && this.state.pendingImportId === params.importId) {
          this.state =
            this.activeSync === syncSlot
              ? {
                  kind: 'running_sync',
                  runId: syncSlot.runId,
                  trigger: syncSlot.trigger,
                  done: syncSlot.done,
                }
              : { kind: 'idle' };
        }
        throw error;
      }

      this.signalSyncSlot(syncSlot, 'preempted_by_import');
      const syncOutcome = await syncDone;

      if (this.activePreempt === preemptSlot) {
        this.activePreempt = null;
      }

      if (preemptSlot.aborted || this.epoch !== startEpoch) {
        if (this.state.kind === 'preempting_sync' && this.state.pendingImportId === params.importId) {
          this.state = { kind: 'idle' };
        }
        throw createAbortError('Import aborted during sync preemption');
      }

      const preemptedResume = syncOutcome === 'preempted' ? interruptedTrigger : null;
      initialResumeTrigger = coalesceSyncTrigger(preemptedResume, preemptSlot.deferredTrigger);
    }

    if (this.epoch !== startEpoch) {
      throw createAbortError('Import aborted before start');
    }

    const abortController = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const importSlot: ActiveImportSlot = {
      importId: params.importId,
      remoteDocId: params.remoteDocId,
      abortController,
      resumeSyncTrigger: initialResumeTrigger,
      suppressResume: false,
      done,
      resolveDone,
    };

    this.activeImport = importSlot;
    this.state = {
      kind: 'running_import',
      importId: params.importId,
      remoteDocId: params.remoteDocId,
      resumeSyncTrigger: initialResumeTrigger,
      done,
    };

    try {
      return await params.task(abortController.signal);
    } finally {
      const resumeTrigger =
        importSlot.suppressResume || this.epoch !== startEpoch ? null : importSlot.resumeSyncTrigger;
      const resumeEpoch = this.epoch;

      if (this.activeImport === importSlot) {
        this.activeImport = null;
      }
      if (this.state.kind === 'running_import' && this.state.importId === params.importId) {
        this.state = { kind: 'idle' };
      }
      importSlot.resolveDone();

      if (resumeTrigger !== null) {
        queueMicrotask(() => {
          if (this.epoch !== resumeEpoch) {
            return;
          }
          params.onResumeSync(resumeTrigger);
        });
      }
    }
  }

  cancelActiveSync(reason: SyncAbortReason = 'user'): boolean {
    if (this.activeSync === null) {
      return false;
    }
    this.signalSyncSlot(this.activeSync, reason);
    return true;
  }

  abortAll(reason: 'graph_changed' | 'dispose'): void {
    this.epoch += 1;

    if (this.activeSync !== null) {
      this.signalSyncSlot(this.activeSync, reason);
    }

    if (this.activePreempt !== null) {
      this.activePreempt.aborted = true;
      this.activePreempt.deferredTrigger = null;
    }

    if (this.activeImport !== null) {
      this.activeImport.suppressResume = true;
      this.activeImport.resumeSyncTrigger = null;
      if (
        this.state.kind === 'running_import' &&
        this.state.importId === this.activeImport.importId
      ) {
        this.state = {
          kind: 'running_import',
          importId: this.activeImport.importId,
          remoteDocId: this.activeImport.remoteDocId,
          resumeSyncTrigger: null,
          done: this.activeImport.done,
        };
      }
      if (!this.activeImport.abortController.signal.aborted) {
        this.activeImport.abortController.abort(reason);
      }
    }
  }

  private signalSyncSlot(slot: ActiveSyncSlot, reason: SyncAbortReason): void {
    if (slot.abortReason === null) {
      slot.abortReason = reason;
    } else if (isHardAbortReason(reason) && !isHardAbortReason(slot.abortReason)) {
      slot.abortReason = reason;
    }

    if (!slot.networkAbortController.signal.aborted) {
      slot.networkAbortController.abort(reason);
    }
    if (isHardAbortReason(reason) && !slot.hardAbortController.signal.aborted) {
      slot.hardAbortController.abort(reason);
    }
  }
}
