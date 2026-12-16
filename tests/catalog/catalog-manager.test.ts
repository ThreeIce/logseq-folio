import { describe, expect, it, vi } from 'vitest';
import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { mergeHighlightsAndNotes } from '../../src/catalog/catalog-fetcher';
import { CatalogManager } from '../../src/catalog/catalog-manager';
import {
  CatalogCacheStorage,
  catalogDocsFileKey,
  catalogHighlightsFileKey,
  computeTokenFingerprint,
  createLogseqFileStorageAdapter,
  parseCatalogDocsCache,
  parseCatalogHighlightsCache,
} from '../../src/catalog/storage';
import type {
  CatalogFreshnessState,
  CatalogStoragePort,
} from '../../src/catalog/types';
import * as Effect from 'effect/Effect';
import {
  makeReadwiseAuthError,
  makeReadwiseRateLimitError,
  makeReadwiseTransientError,
  type SourceError,
} from '../../src/sources/readwise/errors';
import type {
  RawReaderItem,
  ReaderHttpClient,
  ReaderListPageResponse,
  ReaderListParams,
} from '../../src/sources/readwise/http-client';

function createAbortError(): Error {
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

class MemoryStoragePort implements CatalogStoragePort {
  readonly files = new Map<string, string>();
  readonly readCounts = new Map<string, number>();
  readonly writeCounts = new Map<string, number>();

  async readText(key: string): Promise<string | null> {
    this.readCounts.set(key, (this.readCounts.get(key) ?? 0) + 1);
    return this.files.get(key) ?? null;
  }

  async writeText(key: string, content: string): Promise<void> {
    this.writeCounts.set(key, (this.writeCounts.get(key) ?? 0) + 1);
    this.files.set(key, content);
  }

  async remove(key: string): Promise<void> {
    this.files.delete(key);
  }
}

function makeRawDoc(
  id: string,
  overrides: Partial<Record<string, unknown>> = {},
): RawReaderItem {
  return {
    id,
    title: `Title ${id}`,
    author: 'Author One',
    site_name: 'Example Site',
    source_url: `https://example.com/${id}`,
    url: `https://read.readwise.io/read/${id}`,
    category: 'article',
    location: 'later',
    notes: '',
    tags: {},
    saved_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

function makeRawHighlight(
  id: string,
  parentDocId: string,
  overrides: Partial<Record<string, unknown>> = {},
): RawReaderItem {
  return {
    id,
    parent_id: parentDocId,
    category: 'highlight',
    content: `Highlight text ${id}`,
    notes: '',
    tags: {},
    url: `https://read.readwise.io/read/${id}`,
    location_offset: 10,
    created_at: '2026-12-02T10:00:00.000Z',
    updated_at: '2026-12-02T10:00:00.000Z',
    ...overrides,
  };
}

function makeRawNote(
  id: string,
  parentId: string,
  content: string,
  overrides: Partial<Record<string, unknown>> = {},
): RawReaderItem {
  return {
    id,
    parent_id: parentId,
    category: 'note',
    content,
    created_at: '2026-12-02T11:00:00.000Z',
    updated_at: '2026-12-02T11:00:00.000Z',
    ...overrides,
  };
}

interface RecordedCall {
  readonly token: string;
  readonly params: ReaderListParams;
}

function createFakeReaderClient(
  handler: (
    params: ReaderListParams,
    signal?: AbortSignal,
    callIndex?: number,
  ) => Promise<ReaderListPageResponse> | ReaderListPageResponse,
): {
  readonly client: Pick<ReaderHttpClient, 'listPage'>;
  readonly calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const client: Pick<ReaderHttpClient, 'listPage'> = {
    listPage(token, params = {}) {
      return Effect.tryPromise({
        try: async (signal) => {
          if (signal.aborted) {
            throw createAbortError();
          }
          const index = calls.length;
          calls.push({ token, params });
          return await handler(params, signal, index);
        },
        catch: (error): SourceError =>
          error && typeof error === 'object' && '_tag' in error
            ? (error as SourceError)
            : makeReadwiseTransientError(error instanceof Error ? error.message : String(error)),
      });
    },
  };
  return { client, calls };
}

describe('Catalog storage & parsing boundary', () => {
  it('returns null for corrupt JSON or mismatched version and serializes FileStorage writes', async () => {
    expect(parseCatalogDocsCache('{corrupt')).toBeNull();
    expect(parseCatalogDocsCache(JSON.stringify({ version: 2 }))).toBeNull();
    expect(parseCatalogHighlightsCache('{corrupt')).toBeNull();
    expect(parseCatalogHighlightsCache(JSON.stringify({ version: 2 }))).toBeNull();

    const store = new Map<string, string>();
    const order: string[] = [];
    const fakeSdk = {
      FileStorage: {
        hasItem: async (k: string) => store.has(k),
        getItem: async (k: string) => store.get(k),
        setItem: async (k: string, v: string) => {
          order.push(`start:${v}`);
          await new Promise((r) => setTimeout(r, v === 'first' ? 15 : 1));
          store.set(k, v);
          order.push(`end:${v}`);
        },
        removeItem: async (k: string) => {
          store.delete(k);
        },
      },
    } as unknown as Pick<ILSPluginUser, 'FileStorage'>;

    const adapter = createLogseqFileStorageAdapter(fakeSdk);
    await Promise.all([
      adapter.writeText('k1', 'first'),
      adapter.writeText('k1', 'second'),
    ]);

    expect(order).toEqual(['start:first', 'end:first', 'start:second', 'end:second']);
    expect(await adapter.readText('k1')).toBe('second');
  });
});

describe('mergeHighlightsAndNotes ghost-note prevention', () => {
  it('keeps cleared highlight notes empty when stale or equal-timestamp category=note arrives, and accepts strictly newer note', () => {
    const initial = mergeHighlightsAndNotes({}, [
      makeRawHighlight('hl-1', 'doc-1', {
        notes: 'old note',
        updated_at: '2026-12-01T10:00:00.000Z',
      }),
    ]);
    expect(initial['doc-1']?.[0]?.notes).toBe('old note');

    const afterClearWithStaleNote = mergeHighlightsAndNotes(initial, [
      makeRawHighlight('hl-1', 'doc-1', {
        notes: '',
        updated_at: '2026-12-02T10:00:00.000Z',
      }),
      makeRawNote('note-stale', 'hl-1', 'old note', {
        updated_at: '2026-12-01T10:00:00.000Z',
      }),
      makeRawNote('note-equal', 'hl-1', 'same-ts ghost', {
        updated_at: '2026-12-02T10:00:00.000Z',
      }),
    ]);
    expect(afterClearWithStaleNote['doc-1']?.[0]?.notes).toBe('');

    const afterNewerNote = mergeHighlightsAndNotes(afterClearWithStaleNote, [
      makeRawNote('note-fresh', 'hl-1', 'brand new thought', {
        updated_at: '2026-12-03T10:00:00.000Z',
      }),
    ]);
    expect(afterNewerNote['doc-1']?.[0]?.notes).toBe('brand new thought');
    expect(afterNewerNote['doc-1']?.[0]?.updatedAt).toBe('2026-12-03T10:00:00.000Z');
  });
});

describe('CatalogManager', () => {
  it('runs two-phase cold start streaming, skips highlight parent_ids, hydrates annotated feed doc, and seals scanStartedAt', async () => {
    const storage = new MemoryStoragePort();
    let clockMs = Date.parse('2026-12-08T08:00:00.000Z');
    const token = 'rw-secret-token-alpha-123456';
    const graphId = 'cfg-graph-1';

    const { client, calls } = createFakeReaderClient((params) => {
      clockMs += 5_000;
      if (params.location === 'new') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [makeRawDoc('doc-new', { location: 'new', updated_at: '2026-12-07T01:00:00.000Z' })],
        };
      }
      if (params.location === 'later') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [makeRawDoc('doc-later', { location: 'later', updated_at: '2026-12-07T02:00:00.000Z' })],
        };
      }
      if (params.location === 'shortlist' || params.location === 'archive') {
        return { count: 0, nextPageCursor: null, results: [] };
      }
      if (params.category === 'highlight') {
        return {
          count: 2,
          nextPageCursor: null,
          results: [
            makeRawHighlight('hl-lib', 'doc-later', { updated_at: '2026-12-07T03:00:00.000Z' }),
            makeRawHighlight('hl-feed', 'doc-feed-hl', { updated_at: '2026-12-07T04:00:00.000Z' }),
          ],
        };
      }
      if (params.category === 'note') {
        return {
          count: 2,
          nextPageCursor: null,
          results: [
            makeRawNote('note-on-hl', 'hl-feed', 'fresh hl note', {
              updated_at: '2026-12-07T05:00:00.000Z',
            }),
            makeRawNote('note-on-feed-doc', 'doc-feed-note', 'doc level note', {
              updated_at: '2026-12-07T06:00:00.000Z',
            }),
          ],
        };
      }
      if (params.id === 'doc-feed-hl') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [makeRawDoc('doc-feed-hl', { location: 'feed', updated_at: '2026-12-07T04:00:00.000Z' })],
        };
      }
      if (params.id === 'doc-feed-note') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            makeRawDoc('doc-feed-note', {
              location: 'feed',
              notes: 'doc level note',
              updated_at: '2026-12-07T06:00:00.000Z',
            }),
          ],
        };
      }
      throw new Error(`Unexpected listPage call: ${JSON.stringify(params)}`);
    });

    const manager = new CatalogManager({
      readerClient: client,
      storage: new CatalogCacheStorage(storage),
      now: () => clockMs,
    });

    const seenFreshness: CatalogFreshnessState['kind'][] = [];
    const streamingCounts: number[] = [];
    manager.subscribe((view) => {
      seenFreshness.push(view.freshness.kind);
      streamingCounts.push(view.entries.length);
    });

    await manager.bindGraph({ configPageUuid: graphId, token, includePureFeed: false });
    expect(manager.getView().freshness.kind).toBe('empty');

    await manager.ensureFreshForPicker({ token, includePureFeed: false });

    expect(calls.length).toBe(8);
    expect(calls.some((c) => c.params.id === 'hl-feed')).toBe(false);
    expect(seenFreshness).toContain('cold_phase1_library');
    expect(seenFreshness).toContain('cold_phase2_annotations');
    expect(streamingCounts).toContain(1);
    expect(streamingCounts).toContain(2);

    const view = manager.getView();
    expect(view.freshness.kind).toBe('ready');
    if (view.freshness.kind === 'ready') {
      expect(view.freshness.completeness).toBe('complete');
    }
    expect(view.entries.map((e) => e.remoteDocId).sort()).toEqual([
      'doc-feed-hl',
      'doc-feed-note',
      'doc-later',
      'doc-new',
    ]);
    expect(view.entries.find((e) => e.remoteDocId === 'doc-later')?.hasHighlight).toBe(true);
    expect(view.entries.find((e) => e.remoteDocId === 'doc-feed-hl')?.hasHighlight).toBe(true);
    expect(view.entries.find((e) => e.remoteDocId === 'doc-feed-note')?.hasDocumentNote).toBe(true);

    const rawDocsJson = storage.files.get(catalogDocsFileKey(graphId)) ?? '';
    const rawHlJson = storage.files.get(catalogHighlightsFileKey(graphId)) ?? '';
    expect(rawDocsJson).not.toContain(token);
    expect(rawHlJson).not.toContain(token);

    const parsedDocs = parseCatalogDocsCache(rawDocsJson);
    const parsedHl = parseCatalogHighlightsCache(rawHlJson);
    expect(parsedDocs?.lastUpdatedAfter).toBe('2026-12-08T08:00:00.000Z');
    expect(parsedHl?.highlightsSyncedThrough).toBe('2026-12-08T08:00:00.000Z');
    expect(parsedHl?.byDocId['doc-feed-hl']?.[0]?.notes).toBe('fresh hl note');
  });

  it('preserves Phase 1 checkpoint on cancel mid-Phase 2 and resumes only Phase 2 on next open', async () => {
    const storage = new MemoryStoragePort();
    let clockMs = Date.parse('2026-12-08T09:00:00.000Z');
    const token = 'rw-token-cancel-phase2';
    const graphId = 'cfg-graph-2';

    let cancelTriggered = false;
    let managerRef: CatalogManager | null = null;

    const { client, calls } = createFakeReaderClient((params, signal) => {
      if (params.location === 'new') {
        return { count: 1, nextPageCursor: null, results: [makeRawDoc('doc-lib-1', { location: 'new' })] };
      }
      if (params.location === 'later' || params.location === 'shortlist' || params.location === 'archive') {
        return { count: 0, nextPageCursor: null, results: [] };
      }
      if (params.category === 'highlight') {
        if (!cancelTriggered) {
          cancelTriggered = true;
          managerRef?.cancelActiveScan();
          if (signal?.aborted) {
            throw createAbortError();
          }
        }
        return {
          count: 1,
          nextPageCursor: null,
          results: [makeRawHighlight('hl-1', 'doc-feed-1')],
        };
      }
      if (params.category === 'note') {
        return { count: 0, nextPageCursor: null, results: [] };
      }
      if (params.id === 'doc-feed-1') {
        return { count: 1, nextPageCursor: null, results: [makeRawDoc('doc-feed-1', { location: 'feed' })] };
      }
      throw new Error(`Unexpected call: ${JSON.stringify(params)}`);
    });

    const manager = new CatalogManager({
      readerClient: client,
      storage,
      now: () => clockMs,
    });
    managerRef = manager;

    await manager.bindGraph({ configPageUuid: graphId, token, includePureFeed: false });
    await manager.ensureFreshForPicker({ token, includePureFeed: false });

    const midView = manager.getView();
    expect(midView.freshness.kind).toBe('ready');
    if (midView.freshness.kind === 'ready') {
      expect(midView.freshness.completeness).toBe('phase1_library_only');
    }
    expect(midView.entries.map((e) => e.remoteDocId)).toEqual(['doc-lib-1']);

    const callsBeforeResume = calls.length;
    clockMs += 20_000;

    const restartedManager = new CatalogManager({
      readerClient: client,
      storage,
      now: () => clockMs,
    });
    await restartedManager.bindGraph({ configPageUuid: graphId, token, includePureFeed: false });
    expect(restartedManager.getView().entries.map((e) => e.remoteDocId)).toEqual(['doc-lib-1']);

    await restartedManager.ensureFreshForPicker({ token, includePureFeed: false });

    const resumeCalls = calls.slice(callsBeforeResume);
    expect(resumeCalls.some((c) => c.params.location !== undefined)).toBe(false);
    expect(resumeCalls.map((c) => c.params)).toEqual([
      { category: 'highlight' },
      { category: 'note' },
      { id: 'doc-feed-1' },
    ]);

    const finalView = restartedManager.getView();
    expect(finalView.freshness.kind).toBe('ready');
    if (finalView.freshness.kind === 'ready') {
      expect(finalView.freshness.completeness).toBe('complete');
    }
    expect(finalView.entries.map((e) => e.remoteDocId).sort()).toEqual(['doc-feed-1', 'doc-lib-1']);
  });

  it('serves warm cache in 0 ms without loading highlights, enforces 15 s cooldown, handles 429 fallback and 401 onAuthError', async () => {
    const storage = new MemoryStoragePort();
    let clockMs = Date.parse('2026-12-08T10:00:00.000Z');
    const token = 'rw-warm-token-999999';
    const graphId = 'cfg-graph-3';
    const fp = await computeTokenFingerprint(token);

    await storage.writeText(
      catalogDocsFileKey(graphId),
      JSON.stringify({
        version: 1,
        tokenFingerprint: fp,
        includesPureFeed: false,
        completeness: 'complete',
        lastUpdatedAfter: '2026-12-08T09:50:00.000Z',
        lastSyncedAt: '2026-12-08T09:50:00.000Z',
        entries: [
          {
            remoteDocId: 'doc-warm',
            title: 'Warm Doc',
            authors: [],
            publication: null,
            sourceUrl: null,
            readerUrl: null,
            tags: [],
            category: 'article',
            location: 'later',
            hasHighlight: false,
            hasDocumentNote: false,
            savedAt: '2026-12-08T09:00:00.000Z',
            updatedAt: '2026-12-08T09:00:00.000Z',
            sortTimestampMs: Date.parse('2026-12-08T09:00:00.000Z'),
          },
        ],
      }),
    );

    let mode: 'ok' | 'rate_limit' | 'auth_fail' = 'ok';
    const { client, calls } = createFakeReaderClient((params) => {
      if (mode === 'rate_limit') {
        throw makeReadwiseRateLimitError(`HTTP 429 for ${token}`, null);
      }
      if (mode === 'auth_fail') {
        throw makeReadwiseAuthError(`HTTP 401 rejected ${token}`);
      }
      expect(params.updatedAfter).toBe('2026-12-08T09:49:00.000Z');
      return {
        count: 1,
        nextPageCursor: null,
        results: [makeRawDoc('doc-delta', { location: 'new', updated_at: '2026-12-08T09:59:00.000Z' })],
      };
    });

    const manager = new CatalogManager({
      readerClient: client,
      storage,
      now: () => clockMs,
      cooldownMs: 15_000,
    });

    await manager.bindGraph({ configPageUuid: graphId, token, includePureFeed: false });
    expect(storage.readCounts.get(catalogHighlightsFileKey(graphId)) ?? 0).toBe(0);
    expect(manager.getView().entries.map((e) => e.remoteDocId)).toEqual(['doc-warm']);

    await manager.ensureFreshForPicker({ token, includePureFeed: false });
    expect(calls).toHaveLength(1);
    expect(manager.getView().entries.map((e) => e.remoteDocId).sort()).toEqual([
      'doc-delta',
      'doc-warm',
    ]);

    clockMs += 10_000;
    await manager.ensureFreshForPicker({ token, includePureFeed: false });
    expect(calls).toHaveLength(1);

    clockMs += 6_000;
    mode = 'rate_limit';
    await manager.ensureFreshForPicker({ token, includePureFeed: false });
    expect(calls).toHaveLength(2);
    expect(manager.getView().entries.map((e) => e.remoteDocId).sort()).toEqual([
      'doc-delta',
      'doc-warm',
    ]);
    const rateLimitedView = manager.getView();
    if (rateLimitedView.freshness.kind === 'ready') {
      expect(rateLimitedView.freshness.lastError?.code).toBe('READER_RATE_LIMITED');
      expect(rateLimitedView.freshness.lastError?.descriptor).toEqual({ kind: 'rate_limited' });
      expect(rateLimitedView.freshness.lastError?.rawDetail).not.toContain(token);
    }

    const onAuthError = vi.fn();
    mode = 'auth_fail';
    await manager.ensureFreshForPicker({ token, includePureFeed: false, onAuthError });
    expect(onAuthError).toHaveBeenCalledTimes(1);
    expect(manager.getView().entries).toHaveLength(2);
    const authErrView = manager.getView();
    if (authErrView.freshness.kind === 'ready') {
      expect(authErrView.freshness.lastError?.descriptor).toEqual({ kind: 'token_invalid' });
      expect(authErrView.freshness.lastError?.rawDetail).not.toContain(token);
    }
  });

  it('invalidates stale account caches when tokenFingerprint mismatches', async () => {
    const storage = new MemoryStoragePort();
    const graphId = 'cfg-graph-fp';
    const oldFp = await computeTokenFingerprint('token-account-A');

    await storage.writeText(
      catalogDocsFileKey(graphId),
      JSON.stringify({
        version: 1,
        tokenFingerprint: oldFp,
        includesPureFeed: false,
        completeness: 'complete',
        lastUpdatedAfter: '2026-12-08T09:00:00.000Z',
        lastSyncedAt: '2026-12-08T09:00:00.000Z',
        entries: [
          {
            remoteDocId: 'doc-a',
            title: 'Account A Doc',
            authors: [],
            publication: null,
            sourceUrl: null,
            readerUrl: null,
            tags: [],
            category: 'article',
            location: 'later',
            hasHighlight: false,
            hasDocumentNote: false,
            savedAt: null,
            updatedAt: '2026-12-08T09:00:00.000Z',
            sortTimestampMs: 1000,
          },
        ],
      }),
    );

    await storage.writeText(
      catalogHighlightsFileKey(graphId),
      JSON.stringify({
        version: 1,
        tokenFingerprint: oldFp,
        highlightsSyncedThrough: '2026-12-08T09:00:00.000Z',
        byDocId: {
          'doc-a': [
            {
              id: 'hl-a',
              parentDocId: 'doc-a',
              content: 'Private highlight',
              notes: '',
              tags: [],
              url: null,
              locationOffset: 1,
              createdAt: '2026-12-08T08:00:00.000Z',
              updatedAt: '2026-12-08T08:00:00.000Z',
            },
          ],
        },
      }),
    );

    const { client } = createFakeReaderClient(() => ({ count: 0, nextPageCursor: null, results: [] }));
    const manager = new CatalogManager({ readerClient: client, storage });

    await manager.bindGraph({
      configPageUuid: graphId,
      token: 'token-account-B',
      includePureFeed: false,
    });
    expect(manager.getView().freshness.kind).toBe('empty');
    expect(manager.getView().entries).toEqual([]);

    const hl = await manager.getHighlightsForImport('token-account-B');
    expect(hl).toEqual({ highlightsSyncedThrough: null, byDocId: {} });
  });

  it('alignIncludePureFeed prunes locally with 0 API calls (true -> false) and widens via location=feed only (false -> true)', async () => {
    const storage = new MemoryStoragePort();
    const token = 'rw-align-token';
    const graphId = 'cfg-graph-align';
    const fp = await computeTokenFingerprint(token);

    await storage.writeText(
      catalogDocsFileKey(graphId),
      JSON.stringify({
        version: 1,
        tokenFingerprint: fp,
        includesPureFeed: true,
        completeness: 'complete',
        lastUpdatedAfter: '2026-12-08T09:00:00.000Z',
        lastSyncedAt: '2026-12-08T09:00:00.000Z',
        entries: [
          {
            remoteDocId: 'doc-lib',
            title: 'Library Doc',
            authors: [],
            publication: null,
            sourceUrl: null,
            readerUrl: null,
            tags: [],
            category: 'article',
            location: 'later',
            hasHighlight: false,
            hasDocumentNote: false,
            savedAt: null,
            updatedAt: '2026-12-08T09:00:00.000Z',
            sortTimestampMs: 3000,
          },
          {
            remoteDocId: 'doc-feed-annotated',
            title: 'Annotated Feed',
            authors: [],
            publication: null,
            sourceUrl: null,
            readerUrl: null,
            tags: [],
            category: 'rss',
            location: 'feed',
            hasHighlight: true,
            hasDocumentNote: false,
            savedAt: null,
            updatedAt: '2026-12-08T08:00:00.000Z',
            sortTimestampMs: 2000,
          },
          {
            remoteDocId: 'doc-feed-pure',
            title: 'Pure Feed',
            authors: [],
            publication: null,
            sourceUrl: null,
            readerUrl: null,
            tags: [],
            category: 'rss',
            location: 'feed',
            hasHighlight: false,
            hasDocumentNote: false,
            savedAt: null,
            updatedAt: '2026-12-08T07:00:00.000Z',
            sortTimestampMs: 1000,
          },
        ],
      }),
    );

    const { client, calls } = createFakeReaderClient((params) => {
      if (params.location === 'feed') {
        return {
          count: 2,
          nextPageCursor: null,
          results: [
            makeRawDoc('doc-feed-annotated', { location: 'feed', category: 'rss' }),
            makeRawDoc('doc-feed-pure', { location: 'feed', category: 'rss' }),
          ],
        };
      }
      throw new Error(`Unexpected call: ${JSON.stringify(params)}`);
    });

    const manager = new CatalogManager({ readerClient: client, storage });
    await manager.bindGraph({ configPageUuid: graphId, token, includePureFeed: true });

    await manager.alignIncludePureFeed({ token, nextIncludePureFeed: false });
    expect(calls).toHaveLength(0);
    expect(manager.getView().includesPureFeed).toBe(false);
    expect(manager.getView().entries.map((e) => e.remoteDocId)).toEqual([
      'doc-lib',
      'doc-feed-annotated',
    ]);

    await manager.alignIncludePureFeed({ token, nextIncludePureFeed: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toEqual({ location: 'feed' });
    expect(manager.getView().includesPureFeed).toBe(true);
    expect(manager.getView().entries.map((e) => e.remoteDocId).sort()).toEqual([
      'doc-feed-annotated',
      'doc-feed-pure',
      'doc-lib',
    ]);
    expect(
      manager.getView().entries.find((e) => e.remoteDocId === 'doc-feed-annotated')?.hasHighlight,
    ).toBe(true);

    const emptyManager = new CatalogManager({ readerClient: client, storage: new MemoryStoragePort() });
    await emptyManager.alignIncludePureFeed({ token, nextIncludePureFeed: true });
    expect(calls).toHaveLength(1);
  });

  it('rebuildFull stages atomically so cancelling mid-rebuild preserves previous cache, while completion swaps cleanly', async () => {
    const storage = new MemoryStoragePort();
    const token = 'rw-rebuild-token';
    const graphId = 'cfg-graph-rebuild';
    const fp = await computeTokenFingerprint(token);

    await storage.writeText(
      catalogDocsFileKey(graphId),
      JSON.stringify({
        version: 1,
        tokenFingerprint: fp,
        includesPureFeed: true,
        completeness: 'complete',
        lastUpdatedAfter: '2026-12-08T08:00:00.000Z',
        lastSyncedAt: '2026-12-08T08:00:00.000Z',
        entries: [
          {
            remoteDocId: 'doc-old-kept',
            title: 'Old Kept',
            authors: [],
            publication: null,
            sourceUrl: null,
            readerUrl: null,
            tags: [],
            category: 'article',
            location: 'later',
            hasHighlight: false,
            hasDocumentNote: false,
            savedAt: null,
            updatedAt: '2026-12-08T08:00:00.000Z',
            sortTimestampMs: 2000,
          },
          {
            remoteDocId: 'doc-remotely-deleted',
            title: 'Deleted Remotely',
            authors: [],
            publication: null,
            sourceUrl: null,
            readerUrl: null,
            tags: [],
            category: 'article',
            location: 'later',
            hasHighlight: false,
            hasDocumentNote: false,
            savedAt: null,
            updatedAt: '2026-12-08T07:00:00.000Z',
            sortTimestampMs: 1000,
          },
        ],
      }),
    );

    let shouldCancel = true;
    let managerRef: CatalogManager | null = null;

    const { client } = createFakeReaderClient((params, signal) => {
      if (shouldCancel) {
        if (!params.pageCursor) {
          return {
            count: 2,
            nextPageCursor: 'p2',
            results: [makeRawDoc('doc-staging-only', { location: 'new' })],
          };
        }
        managerRef?.cancelActiveScan();
        if (signal?.aborted) {
          throw createAbortError();
        }
      }
      return {
        count: 1,
        nextPageCursor: null,
        results: [makeRawDoc('doc-old-kept', { location: 'later', title: 'Rebuilt Title' })],
      };
    });

    const manager = new CatalogManager({ readerClient: client, storage });
    managerRef = manager;
    await manager.bindGraph({ configPageUuid: graphId, token, includePureFeed: true });

    await manager.rebuildFull({ token, includePureFeed: true });
    expect(manager.getView().entries.map((e) => e.remoteDocId)).toEqual([
      'doc-old-kept',
      'doc-remotely-deleted',
    ]);
    expect(manager.getView().freshness.kind).toBe('ready');

    shouldCancel = false;
    await manager.rebuildFull({ token, includePureFeed: true });
    expect(manager.getView().entries.map((e) => e.remoteDocId)).toEqual(['doc-old-kept']);
    expect(manager.getView().entries[0]?.title).toBe('Rebuilt Title');
  });

  it('enforces all 4 ingestFromSync coverage guards, incremental gap safety, and pure-feed eviction', async () => {
    const token = 'rw-ingest-token';
    const graphId = 'cfg-graph-ingest';
    const { client } = createFakeReaderClient(() => ({ count: 0, nextPageCursor: null, results: [] }));

    const storage1 = new MemoryStoragePort();
    const m1 = new CatalogManager({ readerClient: client, storage: storage1 });
    await m1.bindGraph({ configPageUuid: graphId, token, includePureFeed: false });

    await m1.ingestFromSync({
      rawItems: [
        makeRawDoc('doc-1', { location: 'later' }),
        makeRawHighlight('hl-1', 'doc-1'),
      ],
      coverage: 'partial_highlights_only',
      scanStartedAt: '2026-12-08T10:00:00.000Z',
      maxRemoteUpdatedAt: '2026-12-08T09:55:00.000Z',
      updatedAfterUsed: null,
      includePureFeed: false,
      token,
    });
    expect(m1.getView().freshness.kind).toBe('empty');
    expect(m1.getView().entries).toEqual([]);
    expect(storage1.files.has(catalogDocsFileKey(graphId))).toBe(false);
    const hl1 = await m1.getHighlightsForImport(token);
    expect(hl1.highlightsSyncedThrough).toBe('2026-12-08T10:00:00.000Z');
    expect(hl1.byDocId['doc-1']).toHaveLength(1);

    await m1.ingestFromSync({
      rawItems: [
        makeRawDoc('doc-lib', { location: 'later', updated_at: '2026-12-08T09:00:00.000Z' }),
        makeRawDoc('doc-feed-note', {
          location: 'feed',
          notes: 'keep me',
          updated_at: '2026-12-08T09:10:00.000Z',
        }),
        makeRawDoc('doc-feed-pure', { location: 'feed', updated_at: '2026-12-08T09:20:00.000Z' }),
      ],
      coverage: 'full_non_feed_and_annotated',
      scanStartedAt: '2026-12-08T10:05:00.000Z',
      maxRemoteUpdatedAt: '2026-12-08T09:20:00.000Z',
      updatedAfterUsed: null,
      includePureFeed: false,
      token,
    });
    expect(m1.getView().freshness.kind).toBe('ready');
    expect(m1.getView().entries.map((e) => e.remoteDocId).sort()).toEqual([
      'doc-feed-note',
      'doc-lib',
    ]);

    await m1.ingestFromSync({
      rawItems: [makeRawDoc('doc-gap-item', { location: 'new', updated_at: '2026-12-08T10:25:00.000Z' })],
      coverage: 'incremental',
      scanStartedAt: '2026-12-08T10:30:00.000Z',
      maxRemoteUpdatedAt: '2026-12-08T10:25:00.000Z',
      updatedAfterUsed: '2026-12-08T10:20:00.000Z',
      includePureFeed: false,
      token,
    });
    const docsAfterGap = parseCatalogDocsCache(storage1.files.get(catalogDocsFileKey(graphId)) ?? '');
    expect(docsAfterGap?.lastUpdatedAfter).toBe('2026-12-08T10:05:00.000Z');
    expect(m1.getView().entries.some((e) => e.remoteDocId === 'doc-gap-item')).toBe(true);

    await m1.ingestFromSync({
      rawItems: [
        makeRawDoc('doc-feed-note', {
          location: 'feed',
          notes: '',
          updated_at: '2026-12-08T10:35:00.000Z',
        }),
      ],
      coverage: 'incremental',
      scanStartedAt: '2026-12-08T10:40:00.000Z',
      maxRemoteUpdatedAt: '2026-12-08T10:35:00.000Z',
      updatedAfterUsed: '2026-12-08T10:04:00.000Z',
      includePureFeed: false,
      token,
    });
    const docsAfterContiguous = parseCatalogDocsCache(
      storage1.files.get(catalogDocsFileKey(graphId)) ?? '',
    );
    expect(docsAfterContiguous?.lastUpdatedAfter).toBe('2026-12-08T10:40:00.000Z');
    expect(m1.getView().entries.some((e) => e.remoteDocId === 'doc-feed-note')).toBe(false);

    const storage2 = new MemoryStoragePort();
    const m2 = new CatalogManager({ readerClient: client, storage: storage2 });
    await m2.bindGraph({ configPageUuid: graphId, token, includePureFeed: true });
    await m2.ingestFromSync({
      rawItems: [makeRawDoc('doc-only-lib', { location: 'later' })],
      coverage: 'full_non_feed_and_annotated',
      scanStartedAt: '2026-12-08T11:00:00.000Z',
      maxRemoteUpdatedAt: null,
      updatedAfterUsed: null,
      includePureFeed: true,
      token,
    });
    expect(m2.getView().freshness.kind).toBe('empty');

    await m2.ingestFromSync({
      rawItems: [
        makeRawDoc('doc-lib-2', { location: 'later' }),
        makeRawDoc('doc-pure-feed-2', { location: 'feed' }),
      ],
      coverage: 'full_all',
      scanStartedAt: '2026-12-08T11:05:00.000Z',
      maxRemoteUpdatedAt: null,
      updatedAfterUsed: null,
      includePureFeed: true,
      token,
    });
    expect(m2.getView().freshness.kind).toBe('ready');
    expect(m2.getView().entries.map((e) => e.remoteDocId).sort()).toEqual([
      'doc-lib-2',
      'doc-pure-feed-2',
    ]);
  });

  it('merges single-doc import deltas without ghost-note resurrection and evicts deleted docs from both caches', async () => {
    const storage = new MemoryStoragePort();
    const token = 'rw-import-evict-token';
    const graphId = 'cfg-graph-evict';
    const { client } = createFakeReaderClient(() => ({ count: 0, nextPageCursor: null, results: [] }));
    const manager = new CatalogManager({ readerClient: client, storage });
    await manager.bindGraph({ configPageUuid: graphId, token, includePureFeed: false });

    await manager.ingestFromSync({
      rawItems: [
        makeRawDoc('doc-1', { location: 'later', updated_at: '2026-12-08T08:00:00.000Z' }),
        makeRawHighlight('hl-1', 'doc-1', {
          notes: 'initial note',
          updated_at: '2026-12-08T08:00:00.000Z',
        }),
      ],
      coverage: 'full_all',
      scanStartedAt: '2026-12-08T08:05:00.000Z',
      maxRemoteUpdatedAt: '2026-12-08T08:00:00.000Z',
      updatedAfterUsed: null,
      includePureFeed: false,
      token,
    });

    await manager.mergeImportDelta({
      token,
      rawDoc: makeRawDoc('doc-1', {
        location: 'later',
        title: 'Updated Imported Title',
        updated_at: '2026-12-08T09:00:00.000Z',
      }),
      deltaHighlights: [
        makeRawHighlight('hl-1', 'doc-1', {
          notes: '',
          updated_at: '2026-12-08T09:00:00.000Z',
        }),
      ],
      deltaNotes: [
        makeRawNote('note-old', 'hl-1', 'initial note', {
          updated_at: '2026-12-08T08:00:00.000Z',
        }),
      ],
      nextHighlightsWatermark: '2026-12-08T09:05:00.000Z',
      includePureFeed: false,
    });

    expect(manager.getView().entries[0]?.title).toBe('Updated Imported Title');
    const hlAfterImport = await manager.getHighlightsForImport(token);
    expect(hlAfterImport.highlightsSyncedThrough).toBe('2026-12-08T09:05:00.000Z');
    expect(hlAfterImport.byDocId['doc-1']?.[0]?.notes).toBe('');

    await manager.evictDoc('doc-1');
    expect(manager.getView().entries).toEqual([]);
    const hlAfterEvict = await manager.getHighlightsForImport(token);
    expect(hlAfterEvict.byDocId['doc-1']).toBeUndefined();

    const persistedDocs = parseCatalogDocsCache(storage.files.get(catalogDocsFileKey(graphId)) ?? '');
    const persistedHl = parseCatalogHighlightsCache(
      storage.files.get(catalogHighlightsFileKey(graphId)) ?? '',
    );
    expect(persistedDocs?.entries).toEqual([]);
    expect(persistedHl?.byDocId['doc-1']).toBeUndefined();
  });

  it('runs single-pass cold_full_all when includePureFeed is true and hydrates 1-hop note -> highlight -> feed parent on incremental refresh', async () => {
    const storage = new MemoryStoragePort();
    let clockMs = Date.parse('2026-12-08T12:00:00.000Z');
    const token = 'rw-full-and-hop-token';
    const graphId = 'cfg-graph-hop';

    const { client, calls } = createFakeReaderClient((params) => {
      if (params.updatedAfter) {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            makeRawNote('note-new', 'hl-unknown', 'new annotation on unknown feed highlight', {
              updated_at: '2026-12-08T12:02:00.000Z',
            }),
          ],
        };
      }
      if (params.id === 'hl-unknown') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            makeRawHighlight('hl-unknown', 'doc-feed-unknown', {
              notes: '',
              updated_at: '2026-12-08T12:01:00.000Z',
            }),
          ],
        };
      }
      if (params.id === 'doc-feed-unknown') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            makeRawDoc('doc-feed-unknown', {
              location: 'feed',
              updated_at: '2026-12-08T12:00:30.000Z',
            }),
          ],
        };
      }
      return {
        count: 2,
        nextPageCursor: null,
        results: [
          makeRawDoc('doc-all-1', { location: 'feed', updated_at: '2026-12-08T11:50:00.000Z' }),
          makeRawHighlight('hl-all-1', 'doc-all-1', { updated_at: '2026-12-08T11:51:00.000Z' }),
        ],
      };
    });

    const manager = new CatalogManager({
      readerClient: client,
      storage,
      now: () => clockMs,
      cooldownMs: 15_000,
    });

    await manager.bindGraph({ configPageUuid: graphId, token, includePureFeed: true });
    await manager.ensureFreshForPicker({ token, includePureFeed: true });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toEqual({});
    expect(manager.getView().entries.map((e) => e.remoteDocId)).toEqual(['doc-all-1']);
    expect(manager.getView().entries[0]?.hasHighlight).toBe(true);

    clockMs += 20_000;
    await manager.ensureFreshForPicker({ token, includePureFeed: true });

    expect(calls.slice(1).map((c) => c.params)).toEqual([
      { updatedAfter: '2026-12-08T11:59:00.000Z' },
      { id: 'hl-unknown' },
      { id: 'doc-feed-unknown' },
    ]);
    expect(manager.getView().entries.map((e) => e.remoteDocId).sort()).toEqual([
      'doc-all-1',
      'doc-feed-unknown',
    ]);
    const hl = await manager.getHighlightsForImport(token);
    expect(hl.byDocId['doc-feed-unknown']?.[0]?.notes).toBe(
      'new annotation on unknown feed highlight',
    );
  });

  it('checkpoints highlightsCache immediately after Phase 2 category=highlight even if cancelled during category=note', async () => {
    const storage = new MemoryStoragePort();
    const clockMs = Date.parse('2026-12-08T13:00:00.000Z');
    const token = 'rw-checkpoint-hl-token';
    const graphId = 'cfg-graph-hl-checkpoint';

    let managerRef: CatalogManager | null = null;
    const { client } = createFakeReaderClient((params, signal) => {
      if (params.location === 'new') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [makeRawDoc('doc-lib-cp', { location: 'new' })],
        };
      }
      if (
        params.location === 'later' ||
        params.location === 'shortlist' ||
        params.location === 'archive'
      ) {
        return { count: 0, nextPageCursor: null, results: [] };
      }
      if (params.category === 'highlight') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            makeRawHighlight('hl-cp-1', 'doc-lib-cp', {
              content: 'Checkpointed quote',
              notes: 'Inline checkpoint note',
            }),
          ],
        };
      }
      if (params.category === 'note') {
        managerRef?.cancelActiveScan();
        if (signal?.aborted) {
          throw createAbortError();
        }
        return { count: 0, nextPageCursor: null, results: [] };
      }
      throw new Error(`Unexpected call: ${JSON.stringify(params)}`);
    });

    const manager = new CatalogManager({
      readerClient: client,
      storage,
      now: () => clockMs,
    });
    managerRef = manager;

    await manager.bindGraph({ configPageUuid: graphId, token, includePureFeed: false });
    await manager.ensureFreshForPicker({ token, includePureFeed: false });

    const view = manager.getView();
    expect(view.freshness.kind).toBe('ready');
    if (view.freshness.kind === 'ready') {
      expect(view.freshness.completeness).toBe('phase1_library_only');
    }

    const persistedHl = parseCatalogHighlightsCache(
      storage.files.get(catalogHighlightsFileKey(graphId)) ?? '',
    );
    expect(persistedHl?.highlightsSyncedThrough).toBe('2026-12-08T13:00:00.000Z');
    expect(persistedHl?.byDocId['doc-lib-cp']?.[0]?.content).toBe('Checkpointed quote');
    expect(persistedHl?.byDocId['doc-lib-cp']?.[0]?.notes).toBe('Inline checkpoint note');

    const hlForImport = await manager.getHighlightsForImport(token);
    expect(hlForImport.highlightsSyncedThrough).toBe('2026-12-08T13:00:00.000Z');
    expect(hlForImport.byDocId['doc-lib-cp']).toHaveLength(1);
  });

  it('advances highlightsSyncedThrough on 0-annotation incremental refreshes when highlightsCache is loaded and window is contiguous', async () => {
    const storage = new MemoryStoragePort();
    let clockMs = Date.parse('2026-12-08T14:00:00.000Z');
    const token = 'rw-zero-ann-advance-token';
    const graphId = 'cfg-graph-zero-ann';

    const { client } = createFakeReaderClient((params) => {
      if (params.updatedAfter) {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            makeRawDoc('doc-only-update', {
              location: 'later',
              updated_at: '2026-12-08T14:04:00.000Z',
            }),
          ],
        };
      }
      return {
        count: 1,
        nextPageCursor: null,
        results: [
          makeRawDoc('doc-init', {
            location: 'later',
            updated_at: '2026-12-08T13:55:00.000Z',
          }),
        ],
      };
    });

    const manager = new CatalogManager({
      readerClient: client,
      storage,
      now: () => clockMs,
      cooldownMs: 15_000,
    });

    await manager.bindGraph({ configPageUuid: graphId, token, includePureFeed: true });
    await manager.ensureFreshForPicker({ token, includePureFeed: true });

    const beforeHl = await manager.getHighlightsForImport(token);
    expect(beforeHl.highlightsSyncedThrough).toBe('2026-12-08T14:00:00.000Z');

    clockMs = Date.parse('2026-12-08T14:05:00.000Z');
    await manager.ensureFreshForPicker({ token, includePureFeed: true });

    const afterHl = await manager.getHighlightsForImport(token);
    expect(afterHl.highlightsSyncedThrough).toBe('2026-12-08T14:05:00.000Z');

    const persistedHl = parseCatalogHighlightsCache(
      storage.files.get(catalogHighlightsFileKey(graphId)) ?? '',
    );
    expect(persistedHl?.highlightsSyncedThrough).toBe('2026-12-08T14:05:00.000Z');
  });
});
