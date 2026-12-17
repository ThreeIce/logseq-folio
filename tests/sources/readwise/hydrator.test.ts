import { performance } from 'node:perf_hooks';
import * as Effect from 'effect/Effect';
import { describe, expect, it } from 'vitest';
import type { ReadwiseAdmissionRules } from '../../../src/config/graph-config';
import type { ProgressDescriptor } from '../../../src/i18n/descriptors';
import type {
  RawReaderItem,
  ReaderHttpClient,
  ReaderListPageResponse,
  ReaderListParams,
} from '../../../src/sources/readwise/http-client';
import {
  fetchAndHydrateReaderBundles,
  subtractSeconds,
  type HydrateReaderBundlesParams,
} from '../../../src/sources/readwise/hydrator';
import { formatProgress } from '../../../src/i18n/dictionary';
import { runEffect } from '../../helpers/effect-test';

const runHydrate = (params: HydrateReaderBundlesParams) =>
  runEffect(fetchAndHydrateReaderBundles(params));

const DEFAULT_RULES: ReadwiseAdmissionRules = {
  excludePureFeed: true,
  includeWithHighlights: true,
  includeWithDocumentNote: true,
  syncTags: ['sync-me'],
};

function createFakeClient(
  handler: (params: ReaderListParams) => ReaderListPageResponse,
): {
  client: Pick<ReaderHttpClient, 'listPage'>;
  calls: ReaderListParams[];
} {
  const calls: ReaderListParams[] = [];
  return {
    calls,
    client: {
      listPage(_token: string, params: ReaderListParams = {}) {
        return Effect.sync(() => {
          calls.push(params);
          return handler(params);
        });
      },
    },
  };
}

describe('fetchAndHydrateReaderBundles', () => {
  it('full scan queries non-feed locations + highlights without redundant note sweep, skips pure feed, and hydrates highlighted feed parents', async () => {
    const { client, calls } = createFakeClient((params) => {
      if (params.location === 'later') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'doc_later',
              parent_id: null,
              category: 'article',
              location: 'later',
              title: 'Saved Later',
              updated_at: '2026-12-05T10:00:00Z',
            },
          ],
        };
      }
      if (params.category === 'highlight') {
        return {
          count: 2,
          nextPageCursor: null,
          results: [
            {
              id: 'hl_1',
              parent_id: 'doc_later',
              category: 'highlight',
              content: 'Good insight',
              updated_at: '2026-12-05T10:05:00Z',
            },
            {
              id: 'hl_feed',
              parent_id: 'doc_feed_highlighted',
              category: 'highlight',
              content: 'Feed highlight',
              updated_at: '2026-12-05T10:04:00Z',
            },
          ],
        };
      }
      if (params.id === 'doc_feed_highlighted') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'doc_feed_highlighted',
              parent_id: null,
              category: 'rss',
              location: 'feed',
              title: 'Highlighted Feed Article',
              updated_at: '2026-12-05T10:01:00Z',
            },
          ],
        };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    let clockMs = Date.parse('2026-12-05T10:10:00.000Z');
    const result = await runHydrate({
      client: {
        listPage(token, params, hooks) {
          return Effect.suspend(() => {
            clockMs += 5000;
            return client.listPage(token, params, hooks);
          });
        },
      },
      token: 'rw_token',
      updatedAfter: null,
      rules: DEFAULT_RULES,
      anchoredDocIds: new Set(),
      anchoredHighlightDocIds: new Set(),
      now: () => clockMs,
    });

    expect(result.isFullScan).toBe(true);
    expect(result.catalogCoverage).toBe('full_non_feed_and_annotated');
    expect(result.scanStartedAt).toBe('2026-12-05T10:10:00.000Z');
    expect(result.rawItems.map((i) => i.id).sort()).toEqual([
      'doc_feed_highlighted',
      'doc_later',
      'hl_1',
      'hl_feed',
    ]);
    expect(calls.map((c) => c.location ?? c.category ?? c.id ?? 'unfiltered')).toEqual([
      'new',
      'later',
      'shortlist',
      'archive',
      'highlight',
      'note',
      'doc_feed_highlighted',
    ]);
    expect(calls.some((c) => c.location === 'feed')).toBe(false);
    expect(calls.some((c) => c.category === 'note')).toBe(true);
    expect(result.bundles.map((b) => b.doc.remoteDocId).sort()).toEqual([
      'doc_feed_highlighted',
      'doc_later',
    ]);
    expect(result.bundles.every((b) => b.isCompleteChildrenSnapshot)).toBe(true);
    expect(result.maxRemoteUpdatedAt).toBe('2026-12-05T10:05:00.000Z');
  });

  it('highlights-only full scan skips non-feed location sweeps and hydrates orphan highlight parents directly', async () => {
    const { client, calls } = createFakeClient((params) => {
      if (params.category === 'highlight') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'hl_only_1',
              parent_id: 'doc_hl_only',
              category: 'highlight',
              content: 'Highlighted sentence',
              notes: 'Inline highlight note',
              updated_at: '2026-12-05T11:00:00Z',
            },
          ],
        };
      }
      if (params.id === 'doc_hl_only') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'doc_hl_only',
              parent_id: null,
              category: 'article',
              location: 'later',
              title: 'Highlighted Only Doc',
              updated_at: '2026-12-05T10:30:00Z',
            },
          ],
        };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const result = await runHydrate({
      client,
      token: 'rw_token',
      updatedAfter: null,
      rules: {
        excludePureFeed: true,
        includeWithHighlights: true,
        includeWithDocumentNote: false,
        syncTags: [],
      },
      anchoredDocIds: new Set(),
      anchoredHighlightDocIds: new Set(),
    });

    expect(result.isFullScan).toBe(true);
    expect(result.catalogCoverage).toBe('partial_highlights_only');
    expect(calls).toEqual([{ category: 'highlight' }, { id: 'doc_hl_only' }]);
    expect(result.bundles).toHaveLength(1);
    expect(result.bundles[0]?.doc.remoteDocId).toBe('doc_hl_only');
    expect(result.bundles[0]?.highlights[0]?.note).toBe('Inline highlight note');
    expect(result.hydratedParentCount).toBe(1);
  });

  it('full scan with excludePureFeed: false queries unfiltered {} and admits tagged pure feed and inline-noted feed docs', async () => {
    const { client, calls } = createFakeClient((params) => {
      if (params.location === undefined && params.category === undefined && params.id === undefined) {
        return {
          count: 3,
          nextPageCursor: null,
          results: [
            {
              id: 'doc_feed_tagged',
              parent_id: null,
              category: 'rss',
              location: 'feed',
              title: 'Tagged Feed Article',
              tags: { 'sync-me': { name: 'sync-me' } },
              updated_at: '2026-12-05T10:01:00Z',
            },
            {
              id: 'doc_feed_inline_note',
              parent_id: null,
              category: 'rss',
              location: 'feed',
              title: 'Inline Note Feed Article',
              notes: 'Inline document note',
              updated_at: '2026-12-05T10:02:00Z',
            },
            {
              id: 'doc_feed_plain',
              parent_id: null,
              category: 'rss',
              location: 'feed',
              title: 'Plain Untouched Feed Article',
              updated_at: '2026-12-05T10:03:00Z',
            },
          ],
        };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const result = await runHydrate({
      client,
      token: 'rw_token',
      updatedAfter: null,
      rules: {
        ...DEFAULT_RULES,
        excludePureFeed: false,
      },
      anchoredDocIds: new Set(),
      anchoredHighlightDocIds: new Set(),
    });

    expect(result.isFullScan).toBe(true);
    expect(result.catalogCoverage).toBe('full_all');
    expect(result.rawItems).toHaveLength(3);
    expect(calls).toEqual([{}]);
    expect(result.bundles.map((b) => b.doc.remoteDocId).sort()).toEqual([
      'doc_feed_inline_note',
      'doc_feed_tagged',
    ]);
    expect(result.skippedByAdmissionCount).toBe(1);
    expect(result.maxRemoteUpdatedAt).toBe('2026-12-05T10:03:00.000Z');
  });

  it('incremental mode applies 60s overlap, merges pendingRetryDocIds, and performs deduplicated two-hop orphan hydration', async () => {
    const updatedAfter = '2026-12-05T12:00:00.000Z';
    expect(subtractSeconds(updatedAfter, 60)).toBe('2026-12-05T11:59:00.000Z');

    const { client, calls } = createFakeClient((params) => {
      if (params.updatedAfter) {
        return {
          count: 3,
          nextPageCursor: null,
          results: [
            {
              id: 'note_orphan',
              parent_id: 'hl_missing_parent',
              category: 'note',
              content: 'Orphan note text',
              updated_at: '2026-12-05T12:01:00Z',
            },
            {
              id: 'hl_orphan_a',
              parent_id: 'doc_shared_missing',
              category: 'highlight',
              content: 'Highlight A',
              updated_at: '2026-12-05T12:02:00Z',
            },
            {
              id: 'hl_orphan_b',
              parent_id: 'doc_shared_missing',
              category: 'highlight',
              content: 'Highlight B',
              updated_at: '2026-12-05T12:03:00Z',
            },
          ],
        };
      }
      if (params.id === 'doc_retry_1') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'doc_retry_1',
              parent_id: null,
              category: 'article',
              location: 'later',
              title: 'Retried Doc',
              notes: 'Has note',
              updated_at: '2026-12-05T11:00:00Z',
            },
          ],
        };
      }
      if (params.id === 'hl_missing_parent') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'hl_missing_parent',
              parent_id: 'doc_hop2_parent',
              category: 'highlight',
              content: 'Parent highlight',
              notes: '',
              updated_at: '2026-12-05T12:00:30Z',
            },
          ],
        };
      }
      if (params.id === 'doc_hop2_parent') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'doc_hop2_parent',
              parent_id: null,
              category: 'article',
              location: 'archive',
              title: 'Hop 2 Parent Doc',
              updated_at: '2026-12-05T10:00:00Z',
            },
          ],
        };
      }
      if (params.id === 'doc_shared_missing') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'doc_shared_missing',
              parent_id: null,
              category: 'article',
              location: 'later',
              title: 'Shared Missing Parent',
              updated_at: '2026-12-05T10:30:00Z',
            },
          ],
        };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const result = await runHydrate({
      client,
      token: 'rw_token',
      updatedAfter,
      rules: DEFAULT_RULES,
      anchoredDocIds: new Set(['doc_retry_1']),
      anchoredHighlightDocIds: new Set(),
      pendingRetryDocIds: ['doc_retry_1', 'doc_retry_1'],
    });

    expect(result.isFullScan).toBe(false);
    expect(result.catalogCoverage).toBe('incremental');
    expect(calls[0]).toEqual({ updatedAfter: '2026-12-05T11:59:00.000Z' });

    const idCalls = calls.filter((c) => c.id !== undefined).map((c) => c.id);
    expect(idCalls).toEqual([
      'doc_retry_1',
      'hl_missing_parent',
      'doc_shared_missing',
      'doc_hop2_parent',
    ]);
    expect(new Set(idCalls).size).toBe(idCalls.length);
    expect(result.hydratedParentCount).toBe(3);

    expect(result.bundles.map((b) => b.doc.remoteDocId).sort()).toEqual([
      'doc_hop2_parent',
      'doc_retry_1',
      'doc_shared_missing',
    ]);
    const hop2Bundle = result.bundles.find((b) => b.doc.remoteDocId === 'doc_hop2_parent');
    expect(hop2Bundle?.highlights[0]?.note).toBe('Orphan note text');
  });

  it('backfills historical highlights once for newly admitted unanchored docs with 0 highlights in incremental mode (A9)', async () => {
    const { client, calls } = createFakeClient((params) => {
      if (params.updatedAfter) {
        return {
          count: 2,
          nextPageCursor: null,
          results: [
            {
              id: 'doc_moved_from_feed',
              parent_id: null,
              category: 'article',
              location: 'later',
              title: 'Moved From Feed',
              tags: { 'sync-me': { name: 'sync-me' } },
              updated_at: '2026-12-05T12:05:00Z',
            },
            {
              id: 'doc_already_anchored',
              parent_id: null,
              category: 'article',
              location: 'later',
              title: 'Already Anchored',
              notes: 'Updated doc note',
              updated_at: '2026-12-05T12:06:00Z',
            },
          ],
        };
      }
      if (params.category === 'highlight') {
        return {
          count: 2,
          nextPageCursor: null,
          results: [
            {
              id: 'hl_old_1',
              parent_id: 'doc_moved_from_feed',
              category: 'highlight',
              content: 'Historical highlight',
              created_at: '2026-10-01T00:00:00Z',
              updated_at: '2026-10-01T00:00:00Z',
            },
            {
              id: 'hl_unrelated',
              parent_id: 'doc_some_other',
              category: 'highlight',
              content: 'Unrelated highlight',
              created_at: '2026-10-02T00:00:00Z',
              updated_at: '2026-10-02T00:00:00Z',
            },
          ],
        };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const result = await runHydrate({
      client,
      token: 'rw_token',
      updatedAfter: '2026-12-05T12:00:00.000Z',
      rules: DEFAULT_RULES,
      anchoredDocIds: new Set(['doc_already_anchored']),
      anchoredHighlightDocIds: new Set(),
    });

    const highlightSweeps = calls.filter((c) => c.category === 'highlight');
    expect(highlightSweeps).toHaveLength(1);

    const movedBundle = result.bundles.find((b) => b.doc.remoteDocId === 'doc_moved_from_feed');
    expect(movedBundle?.highlights).toHaveLength(1);
    expect(movedBundle?.highlights[0]?.remoteHighlightId).toBe('hl_old_1');
    expect(movedBundle?.isCompleteChildrenSnapshot).toBe(true);

    const anchoredBundle = result.bundles.find((b) => b.doc.remoteDocId === 'doc_already_anchored');
    expect(anchoredBundle?.isCompleteChildrenSnapshot).toBe(false);
  });

  it('meets performance target for 100 docs + 500 highlights (< 80ms) with zero duplicate parent fetches', async () => {
    const docsById = new Map<string, RawReaderItem>();
    const highlightPages: RawReaderItem[][] = [];

    for (let d = 0; d < 100; d += 1) {
      const id = `doc_${String(d).padStart(3, '0')}`;
      docsById.set(id, {
        id,
        parent_id: null,
        category: 'article',
        location: 'later',
        title: `Document ${d}`,
        author: `Author ${d}`,
        tags: { topic: { name: `Topic-${d % 5}` } },
        updated_at: `2026-12-05T10:${String(Math.floor(d / 60)).padStart(2, '0')}:${String(d % 60).padStart(2, '0')}Z`,
      });
    }

    const allHighlights: RawReaderItem[] = [];
    for (let h = 0; h < 500; h += 1) {
      const docIdx = h % 100;
      allHighlights.push({
        id: `hl_${String(h).padStart(4, '0')}`,
        parent_id: `doc_${String(docIdx).padStart(3, '0')}`,
        category: 'highlight',
        content: `Highlight body ${h}`,
        notes: h % 2 === 0 ? `Note ${h}` : '',
        location_offset: h * 10,
        created_at: '2026-12-05T11:00:00Z',
        updated_at: '2026-12-05T11:00:00Z',
      });
    }

    for (let i = 0; i < allHighlights.length; i += 100) {
      highlightPages.push(allHighlights.slice(i, i + 100));
    }

    const fetchedParentCounts = new Map<string, number>();

    const { client } = createFakeClient((params) => {
      if (params.updatedAfter) {
        const pageIndex = params.pageCursor ? Number(params.pageCursor) : 0;
        const page = highlightPages[pageIndex] ?? [];
        const nextCursor = pageIndex + 1 < highlightPages.length ? String(pageIndex + 1) : null;
        return {
          count: allHighlights.length,
          nextPageCursor: nextCursor,
          results: page,
        };
      }
      if (params.id) {
        fetchedParentCounts.set(params.id, (fetchedParentCounts.get(params.id) ?? 0) + 1);
        const doc = docsById.get(params.id);
        return {
          count: doc ? 1 : 0,
          nextPageCursor: null,
          results: doc ? [doc] : [],
        };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const start = performance.now();
    const result = await runHydrate({
      client,
      token: 'rw_token',
      updatedAfter: '2026-12-05T09:00:00.000Z',
      rules: DEFAULT_RULES,
      anchoredDocIds: new Set(),
      anchoredHighlightDocIds: new Set(),
    });
    const elapsedMs = performance.now() - start;

    const duplicateParentFetches = Array.from(fetchedParentCounts.values()).filter((c) => c > 1);
    expect(duplicateParentFetches).toEqual([]);
    expect(result.hydratedParentCount).toBe(100);
    expect(result.bundles).toHaveLength(100);
    expect(result.bundles.reduce((sum, b) => sum + b.highlights.length, 0)).toBe(500);
    expect(elapsedMs).toBeLessThan(80);
  });

  it('surfaces retry wait detail (truncated to 80 chars) and fallback text via onProgress', async () => {
    const progressDescriptors: ProgressDescriptor[] = [];
    const longDetail = `Error: ${'x'.repeat(120)}`;
    let callCount = 0;

    const client: Pick<ReaderHttpClient, 'listPage'> = {
      listPage(_token, params = {}, hooks) {
        return Effect.sync(() => {
          callCount += 1;
          if (callCount === 1) {
            hooks?.onWait?.({ reason: 'retry', waitMs: 2000, detail: 'HTTP 502' });
            hooks?.onWait?.({ reason: 'retry', waitMs: 4000, detail: longDetail });
            hooks?.onWait?.({ reason: 'retry', waitMs: 1000 });
            hooks?.onWait?.({ reason: 'rate_limit', waitMs: 5000, detail: 'HTTP 429' });
          }
          if (params.updatedAfter) {
            return { count: 0, nextPageCursor: null, results: [] };
          }
          return { count: 0, nextPageCursor: null, results: [] };
        });
      },
    };

    await runHydrate({
      client,
      token: 'rw_token',
      updatedAfter: '2026-12-05T12:00:00.000Z',
      rules: DEFAULT_RULES,
      anchoredDocIds: new Set(),
      anchoredHighlightDocIds: new Set(),
      onProgress: (progress) => progressDescriptors.push(progress),
    });

    expect(progressDescriptors).toContainEqual({
      kind: 'wait_retry',
      scope: { kind: 'incremental' },
      waitSeconds: 2,
      resumeAtMs: expect.any(Number),
      detail: 'HTTP 502',
    });
    expect(progressDescriptors).toContainEqual({
      kind: 'wait_retry',
      scope: { kind: 'incremental' },
      waitSeconds: 4,
      resumeAtMs: expect.any(Number),
      detail: longDetail,
    });
    expect(progressDescriptors).toContainEqual({
      kind: 'wait_retry',
      scope: { kind: 'incremental' },
      waitSeconds: 1,
      resumeAtMs: expect.any(Number),
    });
    expect(progressDescriptors).toContainEqual({
      kind: 'wait_rate_limit',
      scope: { kind: 'incremental' },
      waitSeconds: 5,
      resumeAtMs: expect.any(Number),
    });

    const formattedZh = progressDescriptors.map((p) => formatProgress('zh-CN', p));
    expect(formattedZh).toContain('增量列表 请求异常（HTTP 502），等待 2 秒后重试...');
    expect(formattedZh).toContain(
      `增量列表 请求异常（${longDetail.slice(0, 80)}），等待 4 秒后重试...`,
    );
    expect(formattedZh).toContain('增量列表 请求异常，等待 1 秒后重试...');
    expect(formattedZh).toContain('增量列表 触发 Readwise 429 限流，等待 5 秒后重试...');
  });

  it('backfills historical highlights for anchored pendingRetryDocIds in incremental mode so partial-failure retries recover missing highlights', async () => {
    const { client, calls } = createFakeClient((params) => {
      if (params.updatedAfter) {
        return { count: 0, nextPageCursor: null, results: [] };
      }
      if (params.id === 'doc_partial_retry') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'doc_partial_retry',
              parent_id: null,
              category: 'article',
              location: 'later',
              title: 'Partial Retry Article',
              updated_at: '2026-12-05T10:00:00Z',
            },
          ],
        };
      }
      if (params.category === 'highlight') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'hl_missed_1',
              parent_id: 'doc_partial_retry',
              category: 'highlight',
              content: 'Recovered highlight text',
              updated_at: '2026-12-05T10:01:00Z',
            },
          ],
        };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const result = await runHydrate({
      client,
      token: 'rw_token',
      updatedAfter: '2026-12-05T12:00:00.000Z',
      rules: DEFAULT_RULES,
      anchoredDocIds: new Set(['doc_partial_retry']),
      anchoredHighlightDocIds: new Set(),
      pendingRetryDocIds: ['doc_partial_retry'],
    });

    expect(calls.some((c) => c.category === 'highlight')).toBe(true);
    expect(result.bundles).toHaveLength(1);
    expect(result.bundles[0]?.doc.remoteDocId).toBe('doc_partial_retry');
    expect(result.bundles[0]?.highlights.map((h) => h.remoteHighlightId)).toEqual(['hl_missed_1']);
  });

  it('hydrates feed items with category=note children during excludePureFeed full scan', async () => {
    const { client, calls } = createFakeClient((params) => {
      if (params.category === 'note') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'note_on_feed_doc',
              parent_id: 'doc_feed_with_note',
              category: 'note',
              content: 'Important takeaway from feed article',
              updated_at: '2026-12-05T10:02:00Z',
            },
          ],
        };
      }
      if (params.id === 'doc_feed_with_note') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'doc_feed_with_note',
              parent_id: null,
              category: 'rss',
              location: 'feed',
              title: 'Feed Doc With Document Note',
              updated_at: '2026-12-05T10:01:00Z',
            },
          ],
        };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const result = await runHydrate({
      client,
      token: 'rw_token',
      updatedAfter: null,
      rules: DEFAULT_RULES,
      anchoredDocIds: new Set(),
      anchoredHighlightDocIds: new Set(),
    });

    expect(calls.some((c) => c.category === 'note')).toBe(true);
    expect(result.bundles.map((b) => b.doc.remoteDocId)).toEqual(['doc_feed_with_note']);
    expect(result.bundles[0]?.documentNotes[0]?.text).toBe('Important takeaway from feed article');
  });

  it('clears unadmitted or deleted pendingRetryDocIds without regressing maxRemoteUpdatedAt or running highlight scan when disabled', async () => {
    const { client, calls } = createFakeClient((params) => {
      if (params.updatedAfter) {
        return { count: 0, nextPageCursor: null, results: [] };
      }
      if (params.id === 'doc_unadmitted_retry') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'doc_unadmitted_retry',
              parent_id: null,
              category: 'article',
              location: 'later',
              title: 'No Longer Admitted',
              notes: '',
              tags: {},
              updated_at: '2025-01-01T00:00:00Z',
            },
          ],
        };
      }
      if (params.id === 'doc_deleted_retry') {
        return { count: 0, nextPageCursor: null, results: [] };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const result = await runHydrate({
      client,
      token: 'rw_token',
      updatedAfter: '2026-12-06T12:00:00.000Z',
      rules: {
        ...DEFAULT_RULES,
        includeWithHighlights: false,
      },
      anchoredDocIds: new Set(),
      anchoredHighlightDocIds: new Set(),
      pendingRetryDocIds: ['doc_unadmitted_retry', 'doc_deleted_retry'],
    });

    expect(calls.some((c) => c.category === 'highlight')).toBe(false);
    expect(result.bundles).toEqual([]);
    expect(result.clearedRetryDocIds).toEqual(['doc_unadmitted_retry', 'doc_deleted_retry']);
    expect(result.maxRemoteUpdatedAt).toBeNull();
  });

  it('uses anchoredHighlightDocIds to admit title-only incremental updates for highlighted docs while skipping manually imported out-of-scope anchored docs', async () => {
    const { client, calls } = createFakeClient((params) => {
      if (params.updatedAfter) {
        return {
          count: 2,
          nextPageCursor: null,
          results: [
            {
              id: 'doc_with_local_hl',
              parent_id: null,
              category: 'article',
              location: 'later',
              title: 'Renamed Highlighted Doc',
              notes: '',
              updated_at: '2026-12-06T12:05:00Z',
            },
            {
              id: 'doc_manual_no_hl',
              parent_id: null,
              category: 'article',
              location: 'later',
              title: 'Renamed Manual Doc',
              notes: '',
              updated_at: '2026-12-06T12:06:00Z',
            },
          ],
        };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const result = await runHydrate({
      client,
      token: 'rw_token',
      updatedAfter: '2026-12-06T12:00:00.000Z',
      rules: DEFAULT_RULES,
      anchoredDocIds: new Set(['doc_with_local_hl', 'doc_manual_no_hl']),
      anchoredHighlightDocIds: new Set(['doc_with_local_hl']),
    });

    expect(calls.some((c) => c.category === 'highlight')).toBe(false);
    expect(result.bundles.map((b) => b.doc.remoteDocId)).toEqual(['doc_with_local_hl']);
    expect(result.skippedByAdmissionCount).toBe(1);
    expect(result.rawItems.map((i) => i.id).sort()).toEqual([
      'doc_manual_no_hl',
      'doc_with_local_hl',
    ]);
  });
});
