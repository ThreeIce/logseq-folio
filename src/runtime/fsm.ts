import { parseAnchorKey } from '../domain/anchors';
import type {
  ActiveImportState,
  ActiveSyncRunState,
  DuplicateAnchorConflict,
  GraphLifecycleState,
  ImportRunPhase,
  SourceDisconnectedReason,
  SourceLifecycleState,
  SyncReport,
  SyncRunPhase,
  SyncTrigger,
  UserFacingError,
} from '../domain/types';
import type { ProgressDescriptor, UnsupportedGraphReason } from '../i18n/descriptors';

export type GraphLifecycleEvent =
  | { readonly type: 'BOOT_START'; readonly graphKey: string | null }
  | { readonly type: 'GRAPH_CHANGED'; readonly graphKey: string | null }
  | {
      readonly type: 'GRAPH_UNSUPPORTED';
      readonly graphKey: string | null;
      readonly reason: UnsupportedGraphReason;
    }
  | {
      readonly type: 'BOOT_UNINITIALIZED';
      readonly graphKey: string;
      readonly configPageUuid?: string | null;
      readonly error?: UserFacingError | null;
    }
  | {
      readonly type: 'BOOT_INVALID_CONFIG';
      readonly graphKey: string;
      readonly configPageUuid: string;
      readonly error: UserFacingError;
    }
  | {
      readonly type: 'BOOT_READY';
      readonly graphKey: string;
      readonly configPageUuid: string;
    }
  | { readonly type: 'INIT_START'; readonly graphKey: string }
  | {
      readonly type: 'INIT_FAILED';
      readonly graphKey: string;
      readonly error: UserFacingError;
      readonly configPageUuid?: string | null;
      readonly returnToInvalidConfig?: boolean;
    }
  | {
      readonly type: 'INIT_SUCCEEDED';
      readonly graphKey: string;
      readonly configPageUuid: string;
    }
  | { readonly type: 'JOB_CONFIG_MISSING'; readonly error?: UserFacingError | null }
  | {
      readonly type: 'JOB_UNINITIALIZED';
      readonly configPageUuid: string;
      readonly error?: UserFacingError | null;
    }
  | {
      readonly type: 'JOB_INVALID_CONFIG';
      readonly configPageUuid: string;
      readonly error: UserFacingError;
    };

export type SourceLifecycleEvent =
  | {
      readonly type: 'SOURCE_CONNECTED';
      readonly nextPollAt: string | null;
      readonly lastReport?: SyncReport | null;
    }
  | {
      readonly type: 'SOURCE_DISCONNECTED';
      readonly reason?: SourceDisconnectedReason;
      readonly error?: UserFacingError | null;
    }
  | {
      readonly type: 'SOURCE_TOKEN_INVALIDATED';
      readonly error: UserFacingError;
    }
  | {
      readonly type: 'SOURCE_SCHEMA_INVALIDATED';
      readonly error: UserFacingError | null;
    }
  | {
      readonly type: 'SOURCE_SHARED_PAUSED';
    }
  | { readonly type: 'SOURCE_QUEUED'; readonly trigger: SyncTrigger }
  | { readonly type: 'SOURCE_DEQUEUED'; readonly nextPollAt: string | null }
  | { readonly type: 'SOURCE_SYNC_STARTED'; readonly run: ActiveSyncRunState }
  | {
      readonly type: 'SOURCE_SYNC_PROGRESS';
      readonly phase?: SyncRunPhase;
      readonly detail?: ProgressDescriptor;
      readonly processedDocs?: number;
      readonly totalDocs?: number;
      readonly cancellable?: boolean;
    }
  | {
      readonly type: 'SOURCE_SYNC_COMPLETED';
      readonly report: SyncReport;
      readonly nextPollAt: string | null;
    }
  | { readonly type: 'SOURCE_SYNC_PREEMPTED' }
  | { readonly type: 'SOURCE_IMPORT_STARTED'; readonly activeImport: ActiveImportState }
  | {
      readonly type: 'SOURCE_IMPORT_PROGRESS';
      readonly phase: ImportRunPhase;
      readonly title?: string;
      readonly detail?: ProgressDescriptor;
    }
  | {
      readonly type: 'SOURCE_IMPORT_COMPLETED';
      readonly nextPollAt: string | null;
      readonly duplicateConflicts?: readonly DuplicateAnchorConflict[];
      readonly resolvedDocKey?: string;
    }
  | { readonly type: 'SOURCE_SCHEDULE_UPDATED'; readonly nextPollAt: string | null };

function preserveImportDuplicateConflicts(
  conflicts: readonly DuplicateAnchorConflict[] | undefined,
): { readonly importDuplicateConflicts?: readonly DuplicateAnchorConflict[] } {
  return conflicts !== undefined && conflicts.length > 0
    ? { importDuplicateConflicts: conflicts }
    : {};
}

function matchesResolvedDocKey(
  conflict: DuplicateAnchorConflict,
  resolvedDocKey: string,
): boolean {
  if (conflict.key === resolvedDocKey || conflict.remoteDocId === resolvedDocKey) {
    return true;
  }
  const parsed = parseAnchorKey(resolvedDocKey);
  return (
    parsed !== null &&
    parsed.kind === 'doc' &&
    conflict.sourceId === parsed.source &&
    conflict.remoteDocId === parsed.remoteId
  );
}

function mergeImportDuplicateConflicts(
  existing: readonly DuplicateAnchorConflict[] | undefined,
  incoming: readonly DuplicateAnchorConflict[] | undefined,
  resolvedDocKey: string | undefined,
): readonly DuplicateAnchorConflict[] | undefined {
  const merged = new Map<string, DuplicateAnchorConflict>();
  if (existing) {
    for (const conflict of existing) {
      if (resolvedDocKey !== undefined && matchesResolvedDocKey(conflict, resolvedDocKey)) {
        continue;
      }
      merged.set(conflict.key, conflict);
    }
  }
  if (incoming) {
    for (const conflict of incoming) {
      merged.set(conflict.key, conflict);
    }
  }
  return merged.size > 0 ? Array.from(merged.values()) : undefined;
}

export function createInitialGraphLifecycleState(): GraphLifecycleState {
  return { status: 'booting', graphKey: null };
}

export function createInitialSourceLifecycleState(): SourceLifecycleState {
  return { status: 'disconnected', reason: 'schema_uninitialized', lastError: null };
}

export function reduceGraphLifecycle(
  state: GraphLifecycleState,
  event: GraphLifecycleEvent,
): GraphLifecycleState {
  switch (event.type) {
    case 'BOOT_START':
    case 'GRAPH_CHANGED':
      return {
        status: 'booting',
        graphKey: event.graphKey,
      };

    case 'GRAPH_UNSUPPORTED':
      return {
        status: 'unsupported_graph',
        graphKey: event.graphKey,
        reason: event.reason,
      };

    case 'BOOT_UNINITIALIZED':
      if (state.status !== 'booting') {
        return state;
      }
      return {
        status: 'uninitialized',
        graphKey: event.graphKey,
        ...(event.configPageUuid !== undefined ? { configPageUuid: event.configPageUuid } : {}),
        lastError: event.error ?? null,
      };

    case 'BOOT_INVALID_CONFIG':
      if (state.status !== 'booting') {
        return state;
      }
      return {
        status: 'invalid_config',
        graphKey: event.graphKey,
        configPageUuid: event.configPageUuid,
        error: event.error,
      };

    case 'BOOT_READY':
      if (state.status !== 'booting' && state.status !== 'invalid_config') {
        return state;
      }
      return {
        status: 'ready',
        graphKey: event.graphKey,
        configPageUuid: event.configPageUuid,
      };

    case 'INIT_START':
      if (state.status !== 'uninitialized' && state.status !== 'invalid_config') {
        return state;
      }
      return {
        status: 'initializing',
        graphKey: event.graphKey,
      };

    case 'INIT_FAILED': {
      if (state.status !== 'initializing') {
        return state;
      }
      const shouldReturnInvalid =
        event.returnToInvalidConfig ?? Boolean(event.configPageUuid);
      if (shouldReturnInvalid && event.configPageUuid) {
        return {
          status: 'invalid_config',
          graphKey: event.graphKey,
          configPageUuid: event.configPageUuid,
          error: event.error,
        };
      }
      return {
        status: 'uninitialized',
        graphKey: event.graphKey,
        ...(event.configPageUuid !== undefined ? { configPageUuid: event.configPageUuid } : {}),
        lastError: event.error,
      };
    }

    case 'INIT_SUCCEEDED':
      if (state.status !== 'initializing') {
        return state;
      }
      return {
        status: 'ready',
        graphKey: event.graphKey,
        configPageUuid: event.configPageUuid,
      };

    case 'JOB_CONFIG_MISSING':
      if (state.status !== 'ready') {
        return state;
      }
      return {
        status: 'uninitialized',
        graphKey: state.graphKey,
        lastError: event.error ?? null,
      };

    case 'JOB_UNINITIALIZED':
      if (state.status !== 'ready') {
        return state;
      }
      return {
        status: 'uninitialized',
        graphKey: state.graphKey,
        configPageUuid: event.configPageUuid,
        lastError: event.error ?? null,
      };

    case 'JOB_INVALID_CONFIG':
      if (state.status !== 'ready') {
        return state;
      }
      return {
        status: 'invalid_config',
        graphKey: state.graphKey,
        configPageUuid: event.configPageUuid,
        error: event.error,
      };
  }
}

export function reduceSourceLifecycle(
  state: SourceLifecycleState,
  event: SourceLifecycleEvent,
): SourceLifecycleState {
  switch (event.type) {
    case 'SOURCE_CONNECTED':
      if (state.status === 'disconnected') {
        return {
          status: 'idle',
          nextPollAt: event.nextPollAt,
          lastReport: event.lastReport ?? null,
        };
      }
      if (state.status === 'idle') {
        return {
          status: 'idle',
          nextPollAt: event.nextPollAt,
          lastReport: event.lastReport !== undefined ? event.lastReport : state.lastReport,
        };
      }
      return state;

    case 'SOURCE_DISCONNECTED':
      return {
        status: 'disconnected',
        reason: event.reason ?? 'disabled',
        lastError: event.error ?? null,
      };

    case 'SOURCE_TOKEN_INVALIDATED':
      return {
        status: 'disconnected',
        reason: 'token_invalidated',
        lastError: event.error,
      };

    case 'SOURCE_SCHEMA_INVALIDATED':
      return {
        status: 'disconnected',
        reason: 'schema_uninitialized',
        lastError: event.error,
      };

    case 'SOURCE_SHARED_PAUSED':
      return {
        status: 'disconnected',
        reason: 'shared_schema_paused',
        lastError: null,
      };

    case 'SOURCE_QUEUED':
      if (state.status !== 'idle' && state.status !== 'queued') {
        return state;
      }
      return {
        status: 'queued',
        trigger: event.trigger,
        lastReport: state.lastReport,
        ...preserveImportDuplicateConflicts(state.importDuplicateConflicts),
      };

    case 'SOURCE_DEQUEUED':
      if (state.status !== 'queued') {
        return state;
      }
      return {
        status: 'idle',
        nextPollAt: event.nextPollAt,
        lastReport: state.lastReport,
        ...preserveImportDuplicateConflicts(state.importDuplicateConflicts),
      };

    case 'SOURCE_SYNC_STARTED':
      if (state.status !== 'idle' && state.status !== 'queued') {
        return state;
      }
      return {
        status: 'syncing',
        run: event.run,
        lastReport: state.lastReport,
        ...preserveImportDuplicateConflicts(state.importDuplicateConflicts),
      };

    case 'SOURCE_SYNC_PROGRESS':
      if (state.status !== 'syncing') {
        return state;
      }
      return {
        ...state,
        run: {
          ...state.run,
          ...(event.phase !== undefined ? { phase: event.phase } : {}),
          ...(event.detail !== undefined ? { detail: event.detail } : {}),
          ...(event.processedDocs !== undefined ? { processedDocs: event.processedDocs } : {}),
          ...(event.totalDocs !== undefined ? { totalDocs: event.totalDocs } : {}),
          ...(event.cancellable !== undefined ? { cancellable: event.cancellable } : {}),
        },
      };

    case 'SOURCE_SYNC_COMPLETED':
      if (state.status !== 'syncing') {
        return state;
      }
      return {
        status: 'idle',
        nextPollAt: event.nextPollAt,
        lastReport: event.report,
        ...(event.report.status === 'cancelled' && event.report.duplicateConflicts === undefined
          ? preserveImportDuplicateConflicts(state.importDuplicateConflicts)
          : {}),
      };

    case 'SOURCE_SYNC_PREEMPTED':
      if (state.status !== 'syncing') {
        return state;
      }
      return {
        status: 'idle',
        nextPollAt: null,
        lastReport: state.lastReport,
        ...preserveImportDuplicateConflicts(state.importDuplicateConflicts),
      };

    case 'SOURCE_IMPORT_STARTED':
      if (state.status !== 'idle' && state.status !== 'queued') {
        return state;
      }
      return {
        status: 'importing',
        activeImport: event.activeImport,
        lastReport: state.lastReport,
        ...preserveImportDuplicateConflicts(state.importDuplicateConflicts),
      };

    case 'SOURCE_IMPORT_PROGRESS': {
      if (state.status !== 'importing') {
        return state;
      }
      const { detail: prevDetail, ...restImport } = state.activeImport;
      const nextDetail =
        event.detail !== undefined
          ? event.detail
          : event.phase === state.activeImport.phase
            ? prevDetail
            : undefined;
      return {
        ...state,
        activeImport: {
          ...restImport,
          phase: event.phase,
          ...(event.title !== undefined ? { title: event.title } : {}),
          ...(nextDetail !== undefined ? { detail: nextDetail } : {}),
        },
      };
    }

    case 'SOURCE_IMPORT_COMPLETED': {
      if (state.status !== 'importing') {
        return state;
      }
      const nextConflicts = mergeImportDuplicateConflicts(
        state.importDuplicateConflicts,
        event.duplicateConflicts,
        event.resolvedDocKey,
      );
      return {
        status: 'idle',
        nextPollAt: event.nextPollAt,
        lastReport: state.lastReport,
        ...preserveImportDuplicateConflicts(nextConflicts),
      };
    }

    case 'SOURCE_SCHEDULE_UPDATED':
      if (state.status !== 'idle') {
        return state;
      }
      return {
        ...state,
        nextPollAt: event.nextPollAt,
      };
  }
}
