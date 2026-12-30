import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { describe, expect, it, vi } from 'vitest';
import type { ReadwiseAdmissionRules } from '../../../src/config/graph-config';
import type { ReadwiseCursorState } from '../../../src/config/local-config';
import { createReadwiseSourceAdapter } from '../../../src/sources/readwise/adapter';
import { SourceAuthError } from '../../../src/sources/readwise/errors';
import type {
  RawReaderItem,
  ReaderListPageResponse,
  ReaderListParams,
} from '../../../src/sources/readwise/http-client';
import type { SourceSyncBatch } from '../../../src/sources/types';
import { runEffect } from '../../helpers/effect-test';

const DEFAULT_RULES: ReadwiseAdmissionRules = {
  excludePureFeed: true,
  includeWithHighlights: true,
  includeWithDocumentNote: true,
  syncTags: [],
};

function makeCursor(overrides: Partial<ReadwiseCursorState> = {}): ReadwiseCursorState {
  return {
    kind: 'readwise-reader',
    lastUpdatedAfter: null,
    lastAdmissionRuleHash: null,
    pendingRetryDocIds: [],
    lastSuccessAt: null,
    ...overrides,
  };
}

function makeRawDoc(overrides: Partial<RawReaderItem> & { id: string; title: string }): RawReaderItem {
  return {
    category: 'article',
    location: 'later',
    parent_id: null,
    author: 'Jane Doe',
    source_url: `https://example.com/${overrides.id}`,
    site_name: 'Example',
    summary: null,
    published_date: null,
    saved_at: '2026-12-05T10:00:00.000Z',
    created_at: '2026-12-05T10:00:00.000Z',
    updated_at: '2026-12-05T10:05:00.000Z',
    url: `https://read.readwise.io/read/${overrides.id}`,
    notes: 'Document note',
    tags: {},
    ...overrides,
  };
}

describe('sources/readwise/adapter', () => {
  it('verifyCredentials returns { ok: true } when client auth succeeds and fails with SourceAuthError when false', async () => {
    const adapter = createReadwiseSourceAdapter({
      verifyAuth: (token) => Effect.succeed(token === 'valid-token'),
      listPage: () => Effect.succeed({ count: 0, nextPageCursor: null, results: [] }),
    });

    const okResult = await runEffect(adapter.verifyCredentials({ token: 'valid-token' }));
    expect(okResult).toEqual({ ok: true });

    const failExit = await runEffect(
      Effect.exit(adapter.verifyCredentials({ token: 'bad-token' })),
    );
    expect(Exit.isFailure(failExit)).toBe(true);
    if (Exit.isFailure(failExit)) {
      const error = Cause.squash(failExit.cause);
      expect(error).toBeInstanceOf(SourceAuthError);
    }
  });

  it('fetchSyncBatch computes overlap-adjusted updatedAfter on incremental runs and ignores lastUpdatedAfter on fullRescan', async () => {
    const listCalls: ReaderListParams[] = [];
    const listPage = vi.fn((_token: string, params: ReaderListParams = {}) => {
      listCalls.push(params);
      const response: ReaderListPageResponse =
        params.updatedAfter !== undefined
          ? {
              count: 1,
              nextPageCursor: null,
              results: [
                makeRawDoc({
                  id: 'doc-inc',
                  title: 'Incremental Doc',
                  updated_at: '2026-12-06T12:05:00.000Z',
                }),
              ],
            }
          : { count: 0, nextPageCursor: null, results: [] };
      return Effect.succeed(response);
    });

    const adapter = createReadwiseSourceAdapter({
      verifyAuth: () => Effect.succeed(true),
      listPage,
    });

    const incBatch = await runEffect(
      adapter.fetchSyncBatch({
        credentials: { token: 'rw-token' },
        cursor: makeCursor({
          lastUpdatedAfter: '2026-12-06T12:00:00.000Z',
          pendingRetryDocIds: ['doc-retry'],
        }),
        isFullRescan: false,
        admissionRules: DEFAULT_RULES,
        anchoredDocIds: new Set(),
        anchoredHighlightDocIds: new Set(),
      }),
    );

    expect(incBatch.isFullScan).toBe(false);
    expect(incBatch.watermark).toEqual({
      kind: 'readwise-reader',
      maxRemoteUpdatedAt: '2026-12-06T12:05:00.000Z',
    });
    expect(listCalls[0]?.updatedAfter).toBe('2026-12-06T11:59:00.000Z');
    expect(listCalls.some((c) => c.id === 'doc-retry')).toBe(true);
    expect((incBatch.catalogPayload as { updatedAfterUsed?: string | null }).updatedAfterUsed).toBe(
      '2026-12-06T11:59:00.000Z',
    );

    listCalls.length = 0;
    const fullBatch = await runEffect(
      adapter.fetchSyncBatch({
        credentials: { token: 'rw-token' },
        cursor: makeCursor({ lastUpdatedAfter: '2026-12-06T12:00:00.000Z' }),
        isFullRescan: true,
        admissionRules: DEFAULT_RULES,
        anchoredDocIds: new Set(),
        anchoredHighlightDocIds: new Set(),
      }),
    );

    expect(fullBatch.isFullScan).toBe(true);
    expect(listCalls.every((c) => c.updatedAfter === undefined)).toBe(true);
    expect((fullBatch.catalogPayload as { updatedAfterUsed?: string | null }).updatedAfterUsed).toBe(
      null,
    );
  });

  it('advanceCursor matches Readwise watermark progression on full rescan and incremental runs', () => {
    const adapter = createReadwiseSourceAdapter({
      verifyAuth: () => Effect.succeed(true),
      listPage: () => Effect.succeed({ count: 0, nextPageCursor: null, results: [] }),
    });

    const baseBatch: SourceSyncBatch = {
      bundles: [],
      scanStartedAt: '2026-12-06T12:00:00.000Z',
      watermark: {
        kind: 'readwise-reader',
        maxRemoteUpdatedAt: '2026-12-06T11:30:00.000Z',
      },
      fetchedItemCount: 1,
      hydratedParentCount: 0,
      skippedByAdmissionCount: 0,
      clearedRetryDocIds: [],
      isFullScan: false,
    };

    const incNoRegress = adapter.advanceCursor({
      prev: makeCursor({
        lastUpdatedAfter: '2026-12-06T12:00:00.000Z',
        lastAdmissionRuleHash: 'old-hash',
      }),
      batch: baseBatch,
      admissionRuleHash: 'new-hash',
      finishedAt: '2026-12-06T12:05:00.000Z',
      pendingRetryDocIds: ['doc-a'],
      fullRescan: false,
    });
    expect(incNoRegress).toEqual({
      kind: 'readwise-reader',
      lastUpdatedAfter: '2026-12-06T12:00:00.000Z',
      lastAdmissionRuleHash: 'new-hash',
      pendingRetryDocIds: ['doc-a'],
      lastSuccessAt: '2026-12-06T12:05:00.000Z',
    });

    const fullRescanCursor = adapter.advanceCursor({
      prev: makeCursor({
        lastUpdatedAfter: '2026-12-06T12:00:00.000Z',
      }),
      batch: {
        ...baseBatch,
        isFullScan: true,
        watermark: {
          kind: 'readwise-reader',
          maxRemoteUpdatedAt: '2026-12-06T11:30:00.000Z',
        },
      },
      admissionRuleHash: 'new-hash',
      finishedAt: '2026-12-06T12:05:00.000Z',
      pendingRetryDocIds: [],
      fullRescan: true,
    });
    expect(fullRescanCursor.lastUpdatedAfter).toBe('2026-12-06T11:30:00.000Z');

    const emptyBatchFallback = adapter.advanceCursor({
      prev: makeCursor({ lastUpdatedAfter: null }),
      batch: {
        ...baseBatch,
        watermark: { kind: 'readwise-reader', maxRemoteUpdatedAt: null },
      },
      admissionRuleHash: 'hash-1',
      finishedAt: '2026-12-06T12:05:00.000Z',
      pendingRetryDocIds: [],
      fullRescan: false,
    });
    expect(emptyBatchFallback.lastUpdatedAfter).toBe('2026-12-06T12:05:00.000Z');
  });
});
