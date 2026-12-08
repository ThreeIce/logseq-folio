import { describe, expect, it } from 'vitest';
import type {
  ActiveImportState,
  ActiveSyncRunState,
  DisabledReason,
  PluginLifecycleState,
  SyncReport,
  UserFacingError,
} from '../../src/domain/types';
import {
  createInitialLifecycleState,
  reduceLifecycleState,
} from '../../src/runtime/fsm';

const SAMPLE_ERROR: UserFacingError = {
  code: 'TEST_ERR',
  message: 'Something failed',
  recoverable: true,
  occurredAt: '2026-12-05T12:00:00.000Z',
};

const SAMPLE_RUN: ActiveSyncRunState = {
  runId: 'sync-1',
  trigger: 'manual',
  phase: 'loading_snapshot',
  startedAt: '2026-12-05T12:00:00.000Z',
  processedDocs: 0,
  totalDocs: 0,
  cancellable: true,
};

const SAMPLE_IMPORT: ActiveImportState = {
  importId: 'import-1',
  remoteDocId: 'doc-42',
  title: 'Target Article',
  phase: 'fetching_doc',
  startedAt: '2026-12-05T12:01:00.000Z',
};

const SAMPLE_REPORT: SyncReport = {
  runId: 'sync-1',
  trigger: 'manual',
  startedAt: '2026-12-05T12:00:00.000Z',
  finishedAt: '2026-12-05T12:00:05.000Z',
  status: 'success',
  fullRescan: false,
  fetchedDocCount: 2,
  admittedDocCount: 2,
  createdPages: 1,
  updatedPages: 0,
  noOpDocs: 1,
  createdBlocks: 2,
  updatedBlocks: 0,
  totalWriteCalls: 5,
  warnings: [],
  docErrors: [],
  fatalError: null,
};

describe('runtime/fsm', () => {
  it('starts in booting state and transitions to unsupported_graph', () => {
    const initial = createInitialLifecycleState();
    expect(initial).toEqual({ status: 'booting', graphKey: null });

    const unsupported = reduceLifecycleState(initial, {
      type: 'GRAPH_UNSUPPORTED',
      graphKey: null,
      reason: 'Markdown graph not supported',
    });
    expect(unsupported).toEqual({
      status: 'unsupported_graph',
      graphKey: null,
      reason: 'Markdown graph not supported',
    });
  });

  it('transitions from booting to disabled for all DisabledReasons', () => {
    const reasons: readonly DisabledReason[] = [
      'fresh_install',
      'device_join',
      'token_missing',
      'token_invalidated',
      'user_disabled',
      'invalid_config',
    ];

    for (const reason of reasons) {
      const next = reduceLifecycleState(
        { status: 'booting', graphKey: 'graph-a' },
        { type: 'BOOT_DISABLED', graphKey: 'graph-a', reason, error: SAMPLE_ERROR },
      );
      expect(next).toEqual({
        status: 'disabled',
        graphKey: 'graph-a',
        reason,
        lastError: SAMPLE_ERROR,
      });
    }
  });

  it('handles disabled -> initializing -> enabled -> syncing -> enabled lifecycle', () => {
    let state: PluginLifecycleState = {
      status: 'disabled',
      graphKey: 'graph-a',
      reason: 'fresh_install',
      lastError: null,
    };

    state = reduceLifecycleState(state, { type: 'INIT_START', graphKey: 'graph-a' });
    expect(state).toEqual({ status: 'initializing', graphKey: 'graph-a' });

    state = reduceLifecycleState(state, {
      type: 'INIT_SUCCEEDED',
      graphKey: 'graph-a',
      nextPollAt: '2026-12-05T12:30:00.000Z',
    });
    expect(state).toEqual({
      status: 'enabled',
      graphKey: 'graph-a',
      nextPollAt: '2026-12-05T12:30:00.000Z',
      lastReport: null,
    });

    state = reduceLifecycleState(state, { type: 'SYNC_STARTED', run: SAMPLE_RUN });
    expect(state).toEqual({
      status: 'syncing',
      graphKey: 'graph-a',
      run: SAMPLE_RUN,
      lastReport: null,
    });

    state = reduceLifecycleState(state, {
      type: 'SYNC_PROGRESS',
      phase: 'applying_mutations',
      processedDocs: 1,
      totalDocs: 3,
    });
    expect(state).toMatchObject({
      status: 'syncing',
      run: {
        phase: 'applying_mutations',
        processedDocs: 1,
        totalDocs: 3,
        cancellable: true,
      },
    });

    state = reduceLifecycleState(state, {
      type: 'SYNC_COMPLETED',
      report: SAMPLE_REPORT,
      nextPollAt: '2026-12-05T13:00:00.000Z',
    });
    expect(state).toEqual({
      status: 'enabled',
      graphKey: 'graph-a',
      nextPollAt: '2026-12-05T13:00:00.000Z',
      lastReport: SAMPLE_REPORT,
    });
  });

  it('handles INIT_FAILED back to disabled with reason and error', () => {
    const state = reduceLifecycleState(
      { status: 'initializing', graphKey: 'graph-a' },
      {
        type: 'INIT_FAILED',
        graphKey: 'graph-a',
        reason: 'token_invalidated',
        error: SAMPLE_ERROR,
      },
    );
    expect(state).toEqual({
      status: 'disabled',
      graphKey: 'graph-a',
      reason: 'token_invalidated',
      lastError: SAMPLE_ERROR,
    });
  });

  it('transitions from syncing, importing, and enabled to disabled on JOB_* fatal events', () => {
    const syncing: PluginLifecycleState = {
      status: 'syncing',
      graphKey: 'graph-a',
      run: SAMPLE_RUN,
      lastReport: SAMPLE_REPORT,
    };
    const importing: PluginLifecycleState = {
      status: 'importing',
      graphKey: 'graph-a',
      activeImport: SAMPLE_IMPORT,
      lastReport: SAMPLE_REPORT,
    };
    const enabled: PluginLifecycleState = {
      status: 'enabled',
      graphKey: 'graph-a',
      nextPollAt: null,
      lastReport: SAMPLE_REPORT,
    };

    for (const sourceState of [syncing, importing, enabled]) {
      expect(
        reduceLifecycleState(sourceState, { type: 'JOB_TOKEN_INVALIDATED', error: SAMPLE_ERROR }),
      ).toEqual({
        status: 'disabled',
        graphKey: 'graph-a',
        reason: 'token_invalidated',
        lastError: SAMPLE_ERROR,
      });

      expect(
        reduceLifecycleState(sourceState, { type: 'JOB_CONFIG_MISSING', error: SAMPLE_ERROR }),
      ).toEqual({
        status: 'disabled',
        graphKey: 'graph-a',
        reason: 'fresh_install',
        lastError: null,
      });

      expect(
        reduceLifecycleState(sourceState, { type: 'JOB_INVALID_CONFIG', error: SAMPLE_ERROR }),
      ).toEqual({
        status: 'disabled',
        graphKey: 'graph-a',
        reason: 'invalid_config',
        lastError: SAMPLE_ERROR,
      });
    }
  });

  it('handles SYNC_PREEMPTED and IMPORT_STARTED -> IMPORT_PROGRESS -> IMPORT_COMPLETED preserving lastReport', () => {
    const syncing: PluginLifecycleState = {
      status: 'syncing',
      graphKey: 'graph-a',
      run: SAMPLE_RUN,
      lastReport: SAMPLE_REPORT,
    };

    const preempted = reduceLifecycleState(syncing, { type: 'SYNC_PREEMPTED' });
    expect(preempted).toEqual({
      status: 'enabled',
      graphKey: 'graph-a',
      nextPollAt: null,
      lastReport: SAMPLE_REPORT,
    });

    const importing = reduceLifecycleState(preempted, {
      type: 'IMPORT_STARTED',
      activeImport: SAMPLE_IMPORT,
    });
    expect(importing).toEqual({
      status: 'importing',
      graphKey: 'graph-a',
      activeImport: SAMPLE_IMPORT,
      lastReport: SAMPLE_REPORT,
    });

    const writing = reduceLifecycleState(importing, {
      type: 'IMPORT_PROGRESS',
      phase: 'writing_graph',
    });
    expect(writing).toEqual({
      status: 'importing',
      graphKey: 'graph-a',
      activeImport: {
        ...SAMPLE_IMPORT,
        phase: 'writing_graph',
      },
      lastReport: SAMPLE_REPORT,
    });

    const inserting = reduceLifecycleState(writing, {
      type: 'IMPORT_PROGRESS',
      phase: 'inserting_ref',
      title: 'Resolved Page Title',
    });
    expect(inserting).toEqual({
      status: 'importing',
      graphKey: 'graph-a',
      activeImport: {
        ...SAMPLE_IMPORT,
        phase: 'inserting_ref',
        title: 'Resolved Page Title',
      },
      lastReport: SAMPLE_REPORT,
    });

    const completed = reduceLifecycleState(inserting, {
      type: 'IMPORT_COMPLETED',
      nextPollAt: '2026-12-05T13:00:00.000Z',
    });
    expect(completed).toEqual({
      status: 'enabled',
      graphKey: 'graph-a',
      nextPollAt: '2026-12-05T13:00:00.000Z',
      lastReport: SAMPLE_REPORT,
    });
  });

  it('supports SCHEDULE_UPDATED, USER_DISABLED (including from importing), and GRAPH_CHANGED from active states', () => {
    const enabled: PluginLifecycleState = {
      status: 'enabled',
      graphKey: 'graph-a',
      nextPollAt: null,
      lastReport: SAMPLE_REPORT,
    };

    const updatedSchedule = reduceLifecycleState(enabled, {
      type: 'SCHEDULE_UPDATED',
      nextPollAt: '2026-12-05T13:30:00.000Z',
    });
    expect(updatedSchedule).toEqual({
      status: 'enabled',
      graphKey: 'graph-a',
      nextPollAt: '2026-12-05T13:30:00.000Z',
      lastReport: SAMPLE_REPORT,
    });

    const userDisabled = reduceLifecycleState(updatedSchedule, { type: 'USER_DISABLED' });
    expect(userDisabled).toEqual({
      status: 'disabled',
      graphKey: 'graph-a',
      reason: 'user_disabled',
      lastError: null,
    });

    const disabledFromImporting = reduceLifecycleState(
      {
        status: 'importing',
        graphKey: 'graph-a',
        activeImport: SAMPLE_IMPORT,
        lastReport: SAMPLE_REPORT,
      },
      { type: 'USER_DISABLED' },
    );
    expect(disabledFromImporting).toEqual({
      status: 'disabled',
      graphKey: 'graph-a',
      reason: 'user_disabled',
      lastError: null,
    });

    const graphChanged = reduceLifecycleState(
      { status: 'syncing', graphKey: 'graph-a', run: SAMPLE_RUN, lastReport: null },
      { type: 'GRAPH_CHANGED', graphKey: 'graph-b' },
    );
    expect(graphChanged).toEqual({
      status: 'booting',
      graphKey: 'graph-b',
    });
  });

  it('ignores invalid state transitions without mutating state', () => {
    const disabled: PluginLifecycleState = {
      status: 'disabled',
      graphKey: 'graph-a',
      reason: 'fresh_install',
      lastError: null,
    };
    expect(reduceLifecycleState(disabled, { type: 'SYNC_STARTED', run: SAMPLE_RUN })).toBe(
      disabled,
    );
    expect(
      reduceLifecycleState(disabled, {
        type: 'SYNC_COMPLETED',
        report: SAMPLE_REPORT,
        nextPollAt: null,
      }),
    ).toBe(disabled);
    expect(reduceLifecycleState(disabled, { type: 'IMPORT_STARTED', activeImport: SAMPLE_IMPORT })).toBe(
      disabled,
    );

    const enabled: PluginLifecycleState = {
      status: 'enabled',
      graphKey: 'graph-a',
      nextPollAt: null,
      lastReport: null,
    };
    expect(reduceLifecycleState(enabled, { type: 'INIT_START', graphKey: 'graph-a' })).toBe(
      enabled,
    );
    expect(reduceLifecycleState(enabled, { type: 'SYNC_PROGRESS', processedDocs: 1 })).toBe(
      enabled,
    );
    expect(reduceLifecycleState(enabled, { type: 'SYNC_PREEMPTED' })).toBe(enabled);
    expect(reduceLifecycleState(enabled, { type: 'IMPORT_PROGRESS', phase: 'writing_graph' })).toBe(
      enabled,
    );
    expect(reduceLifecycleState(enabled, { type: 'IMPORT_COMPLETED', nextPollAt: null })).toBe(
      enabled,
    );

    const syncing: PluginLifecycleState = {
      status: 'syncing',
      graphKey: 'graph-a',
      run: SAMPLE_RUN,
      lastReport: null,
    };
    expect(reduceLifecycleState(syncing, { type: 'IMPORT_STARTED', activeImport: SAMPLE_IMPORT })).toBe(
      syncing,
    );
  });
});
