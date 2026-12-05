import type {
  ActiveSyncRunState,
  DisabledReason,
  PluginLifecycleState,
  SyncReport,
  SyncRunPhase,
  UserFacingError,
} from '../domain/types';

export type LifecycleEvent =
  | { readonly type: 'BOOT_START'; readonly graphKey: string | null }
  | { readonly type: 'GRAPH_UNSUPPORTED'; readonly graphKey: string | null; readonly reason: string }
  | {
      readonly type: 'BOOT_DISABLED';
      readonly graphKey: string;
      readonly reason: DisabledReason;
      readonly error?: UserFacingError | null;
    }
  | {
      readonly type: 'BOOT_ENABLED';
      readonly graphKey: string;
      readonly nextPollAt: string | null;
    }
  | { readonly type: 'INIT_START'; readonly graphKey: string }
  | {
      readonly type: 'INIT_FAILED';
      readonly graphKey: string;
      readonly reason: DisabledReason;
      readonly error: UserFacingError;
    }
  | {
      readonly type: 'INIT_SUCCEEDED';
      readonly graphKey: string;
      readonly nextPollAt: string | null;
    }
  | { readonly type: 'SYNC_STARTED'; readonly run: ActiveSyncRunState }
  | {
      readonly type: 'SYNC_PROGRESS';
      readonly phase?: SyncRunPhase;
      readonly detail?: string;
      readonly processedDocs?: number;
      readonly totalDocs?: number;
      readonly cancellable?: boolean;
    }
  | {
      readonly type: 'SYNC_COMPLETED';
      readonly report: SyncReport;
      readonly nextPollAt: string | null;
    }
  | { readonly type: 'SYNC_TOKEN_INVALIDATED'; readonly error: UserFacingError }
  | { readonly type: 'SYNC_CONFIG_MISSING'; readonly error: UserFacingError }
  | { readonly type: 'SYNC_INVALID_CONFIG'; readonly error: UserFacingError }
  | { readonly type: 'SCHEDULE_UPDATED'; readonly nextPollAt: string | null }
  | { readonly type: 'USER_DISABLED' }
  | { readonly type: 'GRAPH_CHANGED'; readonly graphKey: string | null };

export function createInitialLifecycleState(): PluginLifecycleState {
  return { status: 'booting', graphKey: null };
}

export function reduceLifecycleState(
  state: PluginLifecycleState,
  event: LifecycleEvent,
): PluginLifecycleState {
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

    case 'BOOT_DISABLED':
      if (state.status !== 'booting') {
        return state;
      }
      return {
        status: 'disabled',
        graphKey: event.graphKey,
        reason: event.reason,
        lastError: event.error ?? null,
      };

    case 'BOOT_ENABLED':
      if (state.status !== 'booting') {
        return state;
      }
      return {
        status: 'enabled',
        graphKey: event.graphKey,
        nextPollAt: event.nextPollAt,
        lastReport: null,
      };

    case 'INIT_START':
      if (state.status !== 'disabled') {
        return state;
      }
      return {
        status: 'initializing',
        graphKey: event.graphKey,
      };

    case 'INIT_FAILED':
      if (state.status !== 'initializing') {
        return state;
      }
      return {
        status: 'disabled',
        graphKey: event.graphKey,
        reason: event.reason,
        lastError: event.error,
      };

    case 'INIT_SUCCEEDED':
      if (state.status !== 'initializing') {
        return state;
      }
      return {
        status: 'enabled',
        graphKey: event.graphKey,
        nextPollAt: event.nextPollAt,
        lastReport: null,
      };

    case 'SYNC_STARTED':
      if (state.status !== 'enabled') {
        return state;
      }
      return {
        status: 'syncing',
        graphKey: state.graphKey,
        run: event.run,
        lastReport: state.lastReport,
      };

    case 'SYNC_PROGRESS':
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

    case 'SYNC_COMPLETED':
      if (state.status !== 'syncing') {
        return state;
      }
      return {
        status: 'enabled',
        graphKey: state.graphKey,
        nextPollAt: event.nextPollAt,
        lastReport: event.report,
      };

    case 'SYNC_TOKEN_INVALIDATED':
      if (state.status !== 'syncing' && state.status !== 'enabled') {
        return state;
      }
      return {
        status: 'disabled',
        graphKey: state.graphKey,
        reason: 'token_invalidated',
        lastError: event.error,
      };

    case 'SYNC_CONFIG_MISSING':
      if (state.status !== 'syncing' && state.status !== 'enabled') {
        return state;
      }
      return {
        status: 'disabled',
        graphKey: state.graphKey,
        reason: 'config_page_missing',
        lastError: event.error,
      };

    case 'SYNC_INVALID_CONFIG':
      if (state.status !== 'syncing' && state.status !== 'enabled') {
        return state;
      }
      return {
        status: 'disabled',
        graphKey: state.graphKey,
        reason: 'invalid_config',
        lastError: event.error,
      };

    case 'SCHEDULE_UPDATED':
      if (state.status !== 'enabled') {
        return state;
      }
      return {
        ...state,
        nextPollAt: event.nextPollAt,
      };

    case 'USER_DISABLED':
      if (
        state.status !== 'enabled' &&
        state.status !== 'syncing' &&
        state.status !== 'initializing' &&
        state.status !== 'disabled'
      ) {
        return state;
      }
      return {
        status: 'disabled',
        graphKey: state.graphKey,
        reason: 'user_disabled',
        lastError: null,
      };
  }
}
