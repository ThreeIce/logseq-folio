import { describe, expect, it } from 'vitest';
import type {
  ActiveImportState,
  ActiveSyncRunState,
  GraphLifecycleState,
  SourceLifecycleState,
  SyncReport,
  UserFacingError,
} from '../../src/domain/types';
import {
  createInitialGraphLifecycleState,
  createInitialSourceLifecycleState,
  reduceGraphLifecycle,
  reduceSourceLifecycle,
} from '../../src/runtime/fsm';

const SAMPLE_ERROR: UserFacingError = {
  code: 'TEST_ERR',
  descriptor: { kind: 'raw', detail: 'Something failed' },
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
  describe('reduceGraphLifecycle', () => {
    it('starts in booting and transitions to unsupported_graph, uninitialized, invalid_config, or ready', () => {
      const initial = createInitialGraphLifecycleState();
      expect(initial).toEqual({ status: 'booting', graphKey: null });

      expect(
        reduceGraphLifecycle(initial, {
          type: 'GRAPH_UNSUPPORTED',
          graphKey: null,
          reason: 'not_db_graph',
        }),
      ).toEqual({
        status: 'unsupported_graph',
        graphKey: null,
        reason: 'not_db_graph',
      });

      const booting = reduceGraphLifecycle(initial, { type: 'BOOT_START', graphKey: 'graph-a' });
      expect(
        reduceGraphLifecycle(booting, { type: 'BOOT_UNINITIALIZED', graphKey: 'graph-a' }),
      ).toEqual({
        status: 'uninitialized',
        graphKey: 'graph-a',
        lastError: null,
      });

      expect(
        reduceGraphLifecycle(booting, {
          type: 'BOOT_INVALID_CONFIG',
          graphKey: 'graph-a',
          configPageUuid: 'cfg-1',
          error: SAMPLE_ERROR,
        }),
      ).toEqual({
        status: 'invalid_config',
        graphKey: 'graph-a',
        configPageUuid: 'cfg-1',
        error: SAMPLE_ERROR,
      });

      expect(
        reduceGraphLifecycle(booting, {
          type: 'BOOT_READY',
          graphKey: 'graph-a',
          configPageUuid: 'cfg-1',
        }),
      ).toEqual({
        status: 'ready',
        graphKey: 'graph-a',
        configPageUuid: 'cfg-1',
      });
    });

    it('handles uninitialized -> initializing -> ready and INIT_FAILED recovery', () => {
      let state: GraphLifecycleState = {
        status: 'uninitialized',
        graphKey: 'graph-a',
        lastError: null,
      };

      state = reduceGraphLifecycle(state, { type: 'INIT_START', graphKey: 'graph-a' });
      expect(state).toEqual({ status: 'initializing', graphKey: 'graph-a' });

      state = reduceGraphLifecycle(state, {
        type: 'INIT_FAILED',
        graphKey: 'graph-a',
        error: SAMPLE_ERROR,
      });
      expect(state).toEqual({
        status: 'uninitialized',
        graphKey: 'graph-a',
        lastError: SAMPLE_ERROR,
      });

      state = reduceGraphLifecycle(state, { type: 'INIT_START', graphKey: 'graph-a' });
      state = reduceGraphLifecycle(state, {
        type: 'INIT_FAILED',
        graphKey: 'graph-a',
        configPageUuid: 'cfg-bad',
        error: SAMPLE_ERROR,
      });
      expect(state).toEqual({
        status: 'invalid_config',
        graphKey: 'graph-a',
        configPageUuid: 'cfg-bad',
        error: SAMPLE_ERROR,
      });

      state = reduceGraphLifecycle(state, { type: 'INIT_START', graphKey: 'graph-a' });
      state = reduceGraphLifecycle(state, {
        type: 'INIT_SUCCEEDED',
        graphKey: 'graph-a',
        configPageUuid: 'cfg-ok',
      });
      expect(state).toEqual({
        status: 'ready',
        graphKey: 'graph-a',
        configPageUuid: 'cfg-ok',
      });
    });

    it('handles JOB_CONFIG_MISSING, JOB_INVALID_CONFIG, and GRAPH_CHANGED', () => {
      const ready: GraphLifecycleState = {
        status: 'ready',
        graphKey: 'graph-a',
        configPageUuid: 'cfg-1',
      };

      expect(reduceGraphLifecycle(ready, { type: 'JOB_CONFIG_MISSING' })).toEqual({
        status: 'uninitialized',
        graphKey: 'graph-a',
        lastError: null,
      });

      expect(
        reduceGraphLifecycle(ready, {
          type: 'JOB_INVALID_CONFIG',
          configPageUuid: 'cfg-1',
          error: SAMPLE_ERROR,
        }),
      ).toEqual({
        status: 'invalid_config',
        graphKey: 'graph-a',
        configPageUuid: 'cfg-1',
        error: SAMPLE_ERROR,
      });

      expect(reduceGraphLifecycle(ready, { type: 'GRAPH_CHANGED', graphKey: 'graph-b' })).toEqual({
        status: 'booting',
        graphKey: 'graph-b',
      });
    });

    it('ignores invalid graph transitions without mutating state', () => {
      const ready: GraphLifecycleState = {
        status: 'ready',
        graphKey: 'graph-a',
        configPageUuid: 'cfg-1',
      };
      expect(reduceGraphLifecycle(ready, { type: 'INIT_START', graphKey: 'graph-a' })).toBe(ready);
      expect(
        reduceGraphLifecycle(ready, { type: 'BOOT_UNINITIALIZED', graphKey: 'graph-a' }),
      ).toBe(ready);

      const uninit: GraphLifecycleState = {
        status: 'uninitialized',
        graphKey: 'graph-a',
        lastError: null,
      };
      expect(reduceGraphLifecycle(uninit, { type: 'JOB_CONFIG_MISSING' })).toBe(uninit);
      expect(
        reduceGraphLifecycle(uninit, {
          type: 'INIT_SUCCEEDED',
          graphKey: 'graph-a',
          configPageUuid: 'cfg-1',
        }),
      ).toBe(uninit);
    });

    it('preserves configPageUuid across uninitialized upgrade boot and INIT_FAILED rollback', () => {
      let state: GraphLifecycleState = { status: 'booting', graphKey: 'graph-up' };
      state = reduceGraphLifecycle(state, {
        type: 'BOOT_UNINITIALIZED',
        graphKey: 'graph-up',
        configPageUuid: 'cfg-existing',
      });
      expect(state).toEqual({
        status: 'uninitialized',
        graphKey: 'graph-up',
        configPageUuid: 'cfg-existing',
        lastError: null,
      });

      state = reduceGraphLifecycle(state, { type: 'INIT_START', graphKey: 'graph-up' });
      expect(state).toEqual({ status: 'initializing', graphKey: 'graph-up' });

      const returnedUninit = reduceGraphLifecycle(state, {
        type: 'INIT_FAILED',
        graphKey: 'graph-up',
        configPageUuid: 'cfg-existing',
        returnToInvalidConfig: false,
        error: SAMPLE_ERROR,
      });
      expect(returnedUninit).toEqual({
        status: 'uninitialized',
        graphKey: 'graph-up',
        configPageUuid: 'cfg-existing',
        lastError: SAMPLE_ERROR,
      });

      const returnedInvalid = reduceGraphLifecycle(state, {
        type: 'INIT_FAILED',
        graphKey: 'graph-up',
        configPageUuid: 'cfg-existing',
        returnToInvalidConfig: true,
        error: SAMPLE_ERROR,
      });
      expect(returnedInvalid).toEqual({
        status: 'invalid_config',
        graphKey: 'graph-up',
        configPageUuid: 'cfg-existing',
        error: SAMPLE_ERROR,
      });
    });
  });

  describe('reduceSourceLifecycle', () => {
    it('starts disconnected(schema_uninitialized) and transitions through idle, queued, syncing, importing', () => {
      let state: SourceLifecycleState = createInitialSourceLifecycleState();
      expect(state).toEqual({
        status: 'disconnected',
        reason: 'schema_uninitialized',
        lastError: null,
      });

      state = reduceSourceLifecycle(state, {
        type: 'SOURCE_CONNECTED',
        nextPollAt: '2026-12-05T12:30:00.000Z',
      });
      expect(state).toEqual({
        status: 'idle',
        nextPollAt: '2026-12-05T12:30:00.000Z',
        lastReport: null,
      });

      state = reduceSourceLifecycle(state, { type: 'SOURCE_QUEUED', trigger: 'poll' });
      expect(state).toEqual({
        status: 'queued',
        trigger: 'poll',
        lastReport: null,
      });

      state = reduceSourceLifecycle(state, { type: 'SOURCE_QUEUED', trigger: 'manual' });
      expect(state).toEqual({
        status: 'queued',
        trigger: 'manual',
        lastReport: null,
      });

      state = reduceSourceLifecycle(state, {
        type: 'SOURCE_DEQUEUED',
        nextPollAt: '2026-12-05T12:45:00.000Z',
      });
      expect(state).toEqual({
        status: 'idle',
        nextPollAt: '2026-12-05T12:45:00.000Z',
        lastReport: null,
      });

      state = reduceSourceLifecycle(state, { type: 'SOURCE_SYNC_STARTED', run: SAMPLE_RUN });
      expect(state).toEqual({
        status: 'syncing',
        run: SAMPLE_RUN,
        lastReport: null,
      });

      state = reduceSourceLifecycle(state, {
        type: 'SOURCE_SYNC_PROGRESS',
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

      state = reduceSourceLifecycle(state, {
        type: 'SOURCE_SYNC_COMPLETED',
        report: SAMPLE_REPORT,
        nextPollAt: '2026-12-05T13:00:00.000Z',
      });
      expect(state).toEqual({
        status: 'idle',
        nextPollAt: '2026-12-05T13:00:00.000Z',
        lastReport: SAMPLE_REPORT,
      });
    });

    it('handles preemption, import progress, and schedule updates preserving lastReport', () => {
      const syncing: SourceLifecycleState = {
        status: 'syncing',
        run: SAMPLE_RUN,
        lastReport: SAMPLE_REPORT,
      };
      const preempted = reduceSourceLifecycle(syncing, { type: 'SOURCE_SYNC_PREEMPTED' });
      expect(preempted).toEqual({
        status: 'idle',
        nextPollAt: null,
        lastReport: SAMPLE_REPORT,
      });

      const importing = reduceSourceLifecycle(preempted, {
        type: 'SOURCE_IMPORT_STARTED',
        activeImport: SAMPLE_IMPORT,
      });
      expect(importing).toEqual({
        status: 'importing',
        activeImport: SAMPLE_IMPORT,
        lastReport: SAMPLE_REPORT,
      });

      const writing = reduceSourceLifecycle(importing, {
        type: 'SOURCE_IMPORT_PROGRESS',
        phase: 'writing_graph',
        title: 'Resolved Title',
      });
      expect(writing).toMatchObject({
        status: 'importing',
        activeImport: {
          phase: 'writing_graph',
          title: 'Resolved Title',
        },
        lastReport: SAMPLE_REPORT,
      });

      const completed = reduceSourceLifecycle(writing, {
        type: 'SOURCE_IMPORT_COMPLETED',
        nextPollAt: '2026-12-05T13:15:00.000Z',
      });
      expect(completed).toEqual({
        status: 'idle',
        nextPollAt: '2026-12-05T13:15:00.000Z',
        lastReport: SAMPLE_REPORT,
      });

      const rescheduled = reduceSourceLifecycle(completed, {
        type: 'SOURCE_SCHEDULE_UPDATED',
        nextPollAt: null,
      });
      expect(rescheduled).toEqual({
        status: 'idle',
        nextPollAt: null,
        lastReport: SAMPLE_REPORT,
      });
    });

    it('transitions only that source to disconnected(token_invalidated), schema_uninitialized, shared_schema_paused, or disabled', () => {
      const activeStates: readonly SourceLifecycleState[] = [
        { status: 'idle', nextPollAt: null, lastReport: SAMPLE_REPORT },
        { status: 'queued', trigger: 'poll', lastReport: SAMPLE_REPORT },
        { status: 'syncing', run: SAMPLE_RUN, lastReport: SAMPLE_REPORT },
        { status: 'importing', activeImport: SAMPLE_IMPORT, lastReport: SAMPLE_REPORT },
      ];

      for (const state of activeStates) {
        expect(
          reduceSourceLifecycle(state, { type: 'SOURCE_TOKEN_INVALIDATED', error: SAMPLE_ERROR }),
        ).toEqual({
          status: 'disconnected',
          reason: 'token_invalidated',
          lastError: SAMPLE_ERROR,
        });
        expect(
          reduceSourceLifecycle(state, { type: 'SOURCE_SCHEMA_INVALIDATED', error: SAMPLE_ERROR }),
        ).toEqual({
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: SAMPLE_ERROR,
        });
        expect(
          reduceSourceLifecycle(state, { type: 'SOURCE_SCHEMA_INVALIDATED', error: null }),
        ).toEqual({
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: null,
        });
        expect(reduceSourceLifecycle(state, { type: 'SOURCE_SHARED_PAUSED' })).toEqual({
          status: 'disconnected',
          reason: 'shared_schema_paused',
          lastError: null,
        });
        expect(reduceSourceLifecycle(state, { type: 'SOURCE_DISCONNECTED' })).toEqual({
          status: 'disconnected',
          reason: 'disabled',
          lastError: null,
        });
      }
    });

    it('ignores invalid source transitions without mutating state', () => {
      const disconnected = createInitialSourceLifecycleState();
      expect(reduceSourceLifecycle(disconnected, { type: 'SOURCE_SYNC_STARTED', run: SAMPLE_RUN })).toBe(
        disconnected,
      );
      expect(reduceSourceLifecycle(disconnected, { type: 'SOURCE_QUEUED', trigger: 'poll' })).toBe(
        disconnected,
      );
      expect(
        reduceSourceLifecycle(disconnected, {
          type: 'SOURCE_IMPORT_STARTED',
          activeImport: SAMPLE_IMPORT,
        }),
      ).toBe(disconnected);

      const idle: SourceLifecycleState = { status: 'idle', nextPollAt: null, lastReport: null };
      expect(reduceSourceLifecycle(idle, { type: 'SOURCE_DEQUEUED', nextPollAt: null })).toBe(idle);
      expect(reduceSourceLifecycle(idle, { type: 'SOURCE_SYNC_PREEMPTED' })).toBe(idle);
      expect(reduceSourceLifecycle(idle, { type: 'SOURCE_IMPORT_COMPLETED', nextPollAt: null })).toBe(
        idle,
      );
    });
  });
});
