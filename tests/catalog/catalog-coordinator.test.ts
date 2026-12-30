import { Deferred, Effect, Exit, Fiber, Scope, SubscriptionRef } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';
import {
  makeCatalogCoordinator,
  type CatalogCoordinator,
} from '../../src/catalog/catalog-coordinator';
import { applyCatalogPatch } from '../../src/catalog/catalog-reducer';
import {
  catalogDocsFileKey,
  computeTokenFingerprint,
  makeCatalogStorageFromPort,
  parseCatalogDocsCache,
} from '../../src/catalog/storage';
import type {
  CatalogDocsCacheV2,
  CatalogFreshnessState,
  CatalogStoragePort,
} from '../../src/catalog/types';
import type { SourceCatalogDriver } from '../../src/sources/types';
import {
  catalogHighlightsFileKey,
  createReadwiseCatalogDriver,
  parseCatalogHighlightsCache,
  type ReadwiseCatalogDriver,
  type ReadwiseSyncCatalogPayload,
} from '../../src/sources/readwise/catalog-driver';
import {
  makeReadwiseAuthError,
  makeReadwiseTransientError,
  type SourceError,
} from '../../src/sources/readwise/errors';
import type {
  RawReaderItem,
  ReaderListPageResponse,
  ReaderListParams,
} from '../../src/sources/readwise/http-client';
import { runWithTestClock } from '../helpers/effect-test';

const CFG_UUID = 'cfg-graph-1';
const TOKEN = 'rw_test_secret_token_999';

function createMemoryPort(): {
  readonly port: CatalogStoragePort;
  readonly files: Map<string, string>;
  readonly readCountByKey: Map<string, number>;
} {
  const files = new Map<string, string>();
  const readCountByKey = new Map<string, number>();
  const port: CatalogStoragePort = {
    async readText(key) {
      readCountByKey.set(key, (readCountByKey.get(key) ?? 0) + 1);
      return files.get(key) ?? null;
    },
    async writeText(key, content) {
      files.set(key, content);
    },
    async remove(key) {
      files.delete(key);
    },
  };
  return { port, files, readCountByKey };
}

function makeRawDoc(
  overrides: Partial<RawReaderItem> & { id: string; title: string },
): RawReaderItem {
  return {
    id: overrides.id,
    title: overrides.title,
    category: overrides.category ?? 'article',
    location: overrides.location ?? 'later',
    author: overrides.author ?? 'Ada Lovelace',
    site_name: overrides.site_name ?? 'Example Press',
    source_url: overrides.source_url ?? `https://example.com/${overrides.id}`,
    url: overrides.url ?? `https://read.readwise.io/read/${overrides.id}`,
    tags: overrides.tags ?? {},
    notes: overrides.notes ?? '',
    saved_at: overrides.saved_at ?? '2026-12-07T08:00:00.000Z',
    updated_at: overrides.updated_at ?? '2026-12-07T09:00:00.000Z',
    parent_id: overrides.parent_id ?? null,
  };
}

function makeCoordinatorStack(
  listPage: (token: string, params?: ReaderListParams) => Effect.Effect<ReaderListPageResponse, SourceError>,
  port: CatalogStoragePort,
  cooldownMs?: number,
): Effect.Effect<
  { readonly coordinator: CatalogCoordinator; readonly driver: ReadwiseCatalogDriver },
  never,
  Scope.Scope
> {
  const storage = makeCatalogStorageFromPort(port);
  const driver = createReadwiseCatalogDriver({ listPage }, storage);
  return Effect.map(
    makeCatalogCoordinator({
      driver,
      storage,
      ...(cooldownMs !== undefined ? { cooldownMs } : {}),
    }),
    (coordinator) => ({ coordinator, driver }),
  );
}

describe('CatalogCoordinator + ReadwiseCatalogDriver (Effect + TestClock)', () => {
  it('runs 2-phase cold start streaming, hydrates annotated feed parent, skips highlight parent_ids, and seals scanStartedAt', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        const startMs = Date.parse('2026-12-07T10:00:00.000Z');
        yield* TestClock.setTime(startMs);

        const { port, files } = createMemoryPort();
        const requests: ReaderListParams[] = [];

        const listPage = (
          _token: string,
          params: ReaderListParams = {},
        ): Effect.Effect<ReaderListPageResponse, SourceError> =>
          Effect.sync(() => {
            requests.push(params);
            if (params.location === 'new') {
              return {
                count: 1,
                nextPageCursor: null,
                results: [
                  makeRawDoc({
                    id: 'doc-new',
                    title: 'New Article',
                    location: 'new',
                    updated_at: '2026-12-07T09:50:00.000Z',
                  }),
                ],
              };
            }
            if (params.location === 'later') {
              return {
                count: 1,
                nextPageCursor: null,
                results: [
                  makeRawDoc({
                    id: 'doc-later',
                    title: 'Later Article',
                    location: 'later',
                    updated_at: '2026-12-07T09:40:00.000Z',
                  }),
                ],
              };
            }
            if (params.category === 'highlight') {
              return {
                count: 2,
                nextPageCursor: null,
                results: [
                  {
                    id: 'hl-lib',
                    category: 'highlight',
                    parent_id: 'doc-later',
                    content: 'Library quote',
                    notes: '',
                    created_at: '2026-12-07T09:41:00.000Z',
                    updated_at: '2026-12-07T09:41:00.000Z',
                  },
                  {
                    id: 'hl-feed',
                    category: 'highlight',
                    parent_id: 'doc-feed-hl',
                    content: 'Annotated feed quote',
                    notes: '',
                    created_at: '2026-12-07T09:42:00.000Z',
                    updated_at: '2026-12-07T09:42:00.000Z',
                  },
                ],
              };
            }
            if (params.category === 'note') {
              return {
                count: 1,
                nextPageCursor: null,
                results: [
                  {
                    id: 'note-on-hl',
                    category: 'note',
                    parent_id: 'hl-lib',
                    content: 'Note on highlight (must not trigger ?id=hl-lib)',
                    created_at: '2026-12-07T09:45:00.000Z',
                    updated_at: '2026-12-07T09:45:00.000Z',
                  },
                ],
              };
            }
            if (params.id === 'doc-feed-hl') {
              return {
                count: 1,
                nextPageCursor: null,
                results: [
                  makeRawDoc({
                    id: 'doc-feed-hl',
                    title: 'Annotated Feed Doc',
                    location: 'feed',
                    updated_at: '2026-12-07T09:55:00.000Z',
                  }),
                ],
              };
            }
            return { count: 0, nextPageCursor: null, results: [] };
          });

        const { coordinator } = yield* makeCoordinatorStack(listPage, port);
        const freshnessHistory: CatalogFreshnessState['kind'][] = [];
        coordinator.subscribe((view) => {
          freshnessHistory.push(view.freshness.kind);
        });

        yield* coordinator.bindGraph({
          configPageUuid: CFG_UUID,
          token: TOKEN,
          includePureFeed: false,
        });
        yield* coordinator.ensureFreshForPicker({ token: TOKEN, includePureFeed: false });

        const view = coordinator.getView();
        expect(view.freshness).toMatchObject({
          kind: 'ready',
          completeness: 'complete',
          loadedCount: 3,
          lastError: null,
        });
        expect(view.entries.map((e) => e.remoteDocId)).toEqual([
          'doc-feed-hl',
          'doc-new',
          'doc-later',
        ]);
        expect(view.entries.find((e) => e.remoteDocId === 'doc-later')?.hasHighlight).toBe(true);
        expect(view.entries.find((e) => e.remoteDocId === 'doc-feed-hl')?.hasHighlight).toBe(true);

        expect(freshnessHistory).toContain('cold_phase1_library');
        expect(freshnessHistory).toContain('cold_phase2_annotations');
        expect(requests.some((r) => r.id === 'hl-lib')).toBe(false);
        expect(requests.some((r) => r.id === 'doc-feed-hl')).toBe(true);

        const persistedDocs = parseCatalogDocsCache(files.get(catalogDocsFileKey(CFG_UUID)) ?? '');
        expect(persistedDocs?.completeness).toBe('complete');
        expect(persistedDocs?.lastUpdatedAfter).toBe('2026-12-07T10:00:00.000Z');
      }),
    );
  });

  it('preserves Phase 1 checkpoint on cancel mid-Phase 2 and resumes only Phase 2 on next open', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-12-07T10:00:00.000Z'));
        const { port, files } = createMemoryPort();

        const phase2Entered = yield* Deferred.make<void>();
        let blockPhase2 = true;
        const requests: ReaderListParams[] = [];

        const listPage = (
          _token: string,
          params: ReaderListParams = {},
        ): Effect.Effect<ReaderListPageResponse, SourceError> =>
          Effect.gen(function* () {
            requests.push(params);
            if (params.location === 'new') {
              return {
                count: 1,
                nextPageCursor: null,
                results: [makeRawDoc({ id: 'doc-p1', title: 'Phase 1 Doc', location: 'new' })],
              };
            }
            if (params.category === 'highlight' && blockPhase2) {
              yield* Deferred.succeed(phase2Entered, undefined);
              return yield* Effect.never;
            }
            return { count: 0, nextPageCursor: null, results: [] };
          });

        const { coordinator } = yield* makeCoordinatorStack(listPage, port);
        yield* coordinator.bindGraph({
          configPageUuid: CFG_UUID,
          token: TOKEN,
          includePureFeed: false,
        });

        const scanFiber = yield* Effect.forkChild(
          coordinator.ensureFreshForPicker({ token: TOKEN, includePureFeed: false }),
        );
        yield* Deferred.await(phase2Entered);
        yield* coordinator.cancelActiveScan();
        yield* Fiber.await(scanFiber);

        expect(coordinator.getView().freshness).toMatchObject({
          kind: 'ready',
          completeness: 'phase1_library_only',
          loadedCount: 1,
          lastError: null,
        });
        const checkpointDocs = parseCatalogDocsCache(files.get(catalogDocsFileKey(CFG_UUID)) ?? '');
        expect(checkpointDocs?.completeness).toBe('phase1_library_only');

        blockPhase2 = false;
        requests.length = 0;
        yield* coordinator.ensureFreshForPicker({ token: TOKEN, includePureFeed: false });

        expect(requests.some((r) => r.location !== undefined)).toBe(false);
        expect(requests.some((r) => r.category === 'highlight')).toBe(true);
        expect(coordinator.getView().freshness).toMatchObject({
          kind: 'ready',
          completeness: 'complete',
          loadedCount: 1,
        });
      }),
    );
  });

  it('serves warm cache without loading highlights, enforces 15s cooldown via TestClock, handles 429 fallback and 401 onAuthError', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-12-07T10:00:00.000Z'));
        const { port, files, readCountByKey } = createMemoryPort();
        const fp = yield* Effect.promise(() => computeTokenFingerprint(TOKEN));

        const warmDocs: CatalogDocsCacheV2 = {
          version: 2,
          sourceId: 'readwise-reader',
          tokenFingerprint: fp,
          includesPureFeed: false,
          completeness: 'complete',
          lastUpdatedAfter: '2026-12-07T09:50:00.000Z',
          lastVersion: null,
          lastSyncedAt: '2026-12-07T09:50:00.000Z',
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
              savedAt: '2026-12-07T09:00:00.000Z',
              updatedAt: '2026-12-07T09:50:00.000Z',
              sortTimestampMs: Date.parse('2026-12-07T09:50:00.000Z'),
            },
          ],
        };
        files.set(catalogDocsFileKey(CFG_UUID), JSON.stringify(warmDocs));

        let mode: 'ok' | '429' | '401' = 'ok';
        let calls = 0;
        const listPage = (): Effect.Effect<ReaderListPageResponse, SourceError> =>
          Effect.suspend((): Effect.Effect<ReaderListPageResponse, SourceError> => {
            calls += 1;
            if (mode === '429') {
              return Effect.fail(
                makeReadwiseTransientError('Rate limited', { status: 429, code: 'READER_HTTP_429' }),
              );
            }
            if (mode === '401') {
              return Effect.fail(makeReadwiseAuthError(`Unauthorized ${TOKEN}`));
            }
            return Effect.succeed({ count: 0, nextPageCursor: null, results: [] });
          });

        const { coordinator } = yield* makeCoordinatorStack(listPage, port);
        yield* coordinator.bindGraph({
          configPageUuid: CFG_UUID,
          token: TOKEN,
          includePureFeed: false,
        });

        expect(coordinator.getView().entries).toHaveLength(1);
        expect(readCountByKey.get(catalogHighlightsFileKey(CFG_UUID)) ?? 0).toBe(0);

        yield* coordinator.ensureFreshForPicker({ token: TOKEN, includePureFeed: false });
        expect(calls).toBe(1);

        yield* TestClock.adjust('10 seconds');
        yield* coordinator.ensureFreshForPicker({ token: TOKEN, includePureFeed: false });
        expect(calls).toBe(1);

        yield* TestClock.adjust('5 seconds');
        mode = '429';
        yield* coordinator.ensureFreshForPicker({ token: TOKEN, includePureFeed: false });
        expect(calls).toBe(2);
        expect(coordinator.getView().freshness).toMatchObject({
          kind: 'ready',
          loadedCount: 1,
          lastError: { descriptor: { kind: 'rate_limited' } },
        });

        const onAuthError = vi.fn();
        mode = '401';
        yield* coordinator.ensureFreshForPicker({
          token: TOKEN,
          includePureFeed: false,
          onAuthError,
        });
        expect(onAuthError).toHaveBeenCalledTimes(1);
        expect(coordinator.getView().freshness).toMatchObject({
          kind: 'ready',
          lastError: { descriptor: { kind: 'token_invalid' } },
        });
      }),
    );
  });

  it('invalidates stale caches on tokenFingerprint mismatch', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        const { port, files } = createMemoryPort();
        const oldFp = yield* Effect.promise(() => computeTokenFingerprint('old_token'));
        const oldDocs: CatalogDocsCacheV2 = {
          version: 2,
          sourceId: 'readwise-reader',
          tokenFingerprint: oldFp,
          includesPureFeed: false,
          completeness: 'complete',
          lastUpdatedAfter: '2026-12-07T09:00:00.000Z',
          lastVersion: null,
          lastSyncedAt: '2026-12-07T09:00:00.000Z',
          entries: [
            {
              remoteDocId: 'old-doc',
              title: 'Old Account Doc',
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
              updatedAt: '2026-12-07T09:00:00.000Z',
              sortTimestampMs: 1,
            },
          ],
        };
        files.set(catalogDocsFileKey(CFG_UUID), JSON.stringify(oldDocs));

        const { coordinator } = yield* makeCoordinatorStack(
          () => Effect.succeed({ count: 0, nextPageCursor: null, results: [] }),
          port,
        );
        yield* coordinator.bindGraph({
          configPageUuid: CFG_UUID,
          token: 'new_account_token',
          includePureFeed: false,
        });

        expect(coordinator.getView().freshness).toEqual({ kind: 'empty' });
        expect(coordinator.getView().entries).toHaveLength(0);
      }),
    );
  });

  it('alignIncludePureFeed prunes locally with 0 API calls (true -> false) and widens via location=feed (false -> true)', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-12-07T10:00:00.000Z'));
        const { port, files } = createMemoryPort();
        const fp = yield* Effect.promise(() => computeTokenFingerprint(TOKEN));

        const initialDocs: CatalogDocsCacheV2 = {
          version: 2,
          sourceId: 'readwise-reader',
          tokenFingerprint: fp,
          includesPureFeed: true,
          completeness: 'complete',
          lastUpdatedAfter: '2026-12-07T09:00:00.000Z',
          lastVersion: null,
          lastSyncedAt: '2026-12-07T09:00:00.000Z',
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
              updatedAt: '2026-12-07T09:00:00.000Z',
              sortTimestampMs: 200,
            },
            {
              remoteDocId: 'doc-feed',
              title: 'Pure Feed Doc',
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
              updatedAt: '2026-12-07T09:00:00.000Z',
              sortTimestampMs: 100,
            },
          ],
        };
        files.set(catalogDocsFileKey(CFG_UUID), JSON.stringify(initialDocs));

        const requests: ReaderListParams[] = [];
        const listPage = (
          _token: string,
          params: ReaderListParams = {},
        ): Effect.Effect<ReaderListPageResponse, SourceError> =>
          Effect.sync(() => {
            requests.push(params);
            if (params.location === 'feed') {
              return {
                count: 1,
                nextPageCursor: null,
                results: [makeRawDoc({ id: 'doc-feed-2', title: 'Feed Widened', location: 'feed' })],
              };
            }
            return { count: 0, nextPageCursor: null, results: [] };
          });

        const { coordinator } = yield* makeCoordinatorStack(listPage, port);
        yield* coordinator.bindGraph({
          configPageUuid: CFG_UUID,
          token: TOKEN,
          includePureFeed: true,
        });

        yield* coordinator.alignIncludePureFeed({ token: TOKEN, nextIncludePureFeed: false });
        expect(requests).toHaveLength(0);
        expect(coordinator.getView().includesPureFeed).toBe(false);
        expect(coordinator.getView().entries.map((e) => e.remoteDocId)).toEqual(['doc-lib']);

        yield* coordinator.alignIncludePureFeed({ token: TOKEN, nextIncludePureFeed: true });
        expect(requests).toEqual([{ location: 'feed' }]);
        expect(coordinator.getView().includesPureFeed).toBe(true);
        expect(coordinator.getView().entries.map((e) => e.remoteDocId).sort()).toEqual([
          'doc-feed-2',
          'doc-lib',
        ]);
      }),
    );
  });

  it('preempts active scan via FiberHandle on rebuildFull, preserves previous cache on cancel, and swaps atomically on completion', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-12-07T10:00:00.000Z'));
        const { port, files } = createMemoryPort();
        const fp = yield* Effect.promise(() => computeTokenFingerprint(TOKEN));

        const existingDocs: CatalogDocsCacheV2 = {
          version: 2,
          sourceId: 'readwise-reader',
          tokenFingerprint: fp,
          includesPureFeed: false,
          completeness: 'complete',
          lastUpdatedAfter: '2026-12-07T09:00:00.000Z',
          lastVersion: null,
          lastSyncedAt: '2026-12-07T09:00:00.000Z',
          entries: [
            {
              remoteDocId: 'doc-old',
              title: 'Existing Doc',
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
              updatedAt: '2026-12-07T09:00:00.000Z',
              sortTimestampMs: 100,
            },
          ],
        };
        files.set(catalogDocsFileKey(CFG_UUID), JSON.stringify(existingDocs));

        const incrStarted = yield* Deferred.make<void>();
        const rebuildBlocked = yield* Deferred.make<void>();
        let incrInterrupted = false;
        let blockRebuild = true;

        const listPage = (
          _token: string,
          params: ReaderListParams = {},
        ): Effect.Effect<ReaderListPageResponse, SourceError> => {
          if (params.updatedAfter) {
            return Deferred.succeed(incrStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  incrInterrupted = true;
                }),
              ),
            );
          }
          if (params.location === 'new' && blockRebuild) {
            return Deferred.succeed(rebuildBlocked, undefined).pipe(Effect.andThen(Effect.never));
          }
          if (params.location === 'new') {
            return Effect.succeed({
              count: 1,
              nextPageCursor: null,
              results: [makeRawDoc({ id: 'doc-rebuilt', title: 'Rebuilt Doc', location: 'new' })],
            });
          }
          return Effect.succeed({ count: 0, nextPageCursor: null, results: [] });
        };

        const { coordinator } = yield* makeCoordinatorStack(listPage, port);
        yield* coordinator.bindGraph({
          configPageUuid: CFG_UUID,
          token: TOKEN,
          includePureFeed: false,
        });

        const incrFiber = yield* Effect.forkChild(
          coordinator.ensureFreshForPicker({ token: TOKEN, includePureFeed: false }),
        );
        yield* Deferred.await(incrStarted);

        const rebuildFiber = yield* Effect.forkChild(
          coordinator.rebuildFull({ token: TOKEN, includePureFeed: false }),
        );
        yield* Deferred.await(rebuildBlocked);
        expect(incrInterrupted).toBe(true);

        yield* coordinator.cancelActiveScan();
        yield* Fiber.await(rebuildFiber);
        yield* Fiber.await(incrFiber);

        expect(coordinator.getView().entries.map((e) => e.remoteDocId)).toEqual(['doc-old']);
        expect(coordinator.getView().freshness).toMatchObject({ kind: 'ready', loadedCount: 1 });

        blockRebuild = false;
        yield* coordinator.rebuildFull({ token: TOKEN, includePureFeed: false });
        expect(coordinator.getView().entries.map((e) => e.remoteDocId)).toEqual(['doc-rebuilt']);
      }),
    );
  });

  it('interrupts active scan automatically when coordinator Scope closes', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        const { port } = createMemoryPort();
        const scanStarted = yield* Deferred.make<void>();
        let scanInterrupted = false;

        const listPage = (): Effect.Effect<ReaderListPageResponse, SourceError> =>
          Deferred.succeed(scanStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                scanInterrupted = true;
              }),
            ),
          );

        const childScope = yield* Scope.make();
        const { coordinator } = yield* makeCoordinatorStack(listPage, port).pipe(
          Scope.provide(childScope),
        );
        yield* coordinator.bindGraph({
          configPageUuid: CFG_UUID,
          token: TOKEN,
          includePureFeed: false,
        });

        const scanFiber = yield* Effect.forkChild(
          coordinator.ensureFreshForPicker({ token: TOKEN, includePureFeed: false }),
        );
        yield* Deferred.await(scanStarted);

        const emittedOnClose: CatalogFreshnessState['kind'][] = [];
        const unsub = coordinator.subscribe((view) => {
          emittedOnClose.push(view.freshness.kind);
        });

        yield* Scope.close(childScope, Exit.void);
        yield* Fiber.await(scanFiber);
        unsub();

        expect(scanInterrupted).toBe(true);
        expect(emittedOnClose).not.toContain('ready');
      }),
    );
  });

  it('enforces ingestFromSync coverage guards, checkpoints Phase 2 highlights immediately, advances 0-annotation watermark, and evicts deleted docs', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-12-07T10:00:00.000Z'));
        const { port, files } = createMemoryPort();
        const noteStarted = yield* Deferred.make<void>();

        const listPage = (
          _token: string,
          params: ReaderListParams = {},
        ): Effect.Effect<ReaderListPageResponse, SourceError> => {
          if (params.location === 'new') {
            return Effect.succeed({
              count: 1,
              nextPageCursor: null,
              results: [makeRawDoc({ id: 'doc-1', title: 'Doc 1', location: 'new' })],
            });
          }
          if (params.category === 'highlight') {
            return Effect.succeed({
              count: 1,
              nextPageCursor: null,
              results: [
                {
                  id: 'hl-1',
                  category: 'highlight',
                  parent_id: 'doc-1',
                  content: 'Checkpointed quote',
                  notes: '',
                  created_at: '2026-12-07T09:00:00.000Z',
                  updated_at: '2026-12-07T09:00:00.000Z',
                },
              ],
            });
          }
          if (params.category === 'note') {
            return Deferred.succeed(noteStarted, undefined).pipe(Effect.andThen(Effect.never));
          }
          if (params.updatedAfter) {
            return Effect.succeed({ count: 0, nextPageCursor: null, results: [] });
          }
          return Effect.succeed({ count: 0, nextPageCursor: null, results: [] });
        };

        const { coordinator, driver } = yield* makeCoordinatorStack(listPage, port);
        yield* coordinator.bindGraph({
          configPageUuid: CFG_UUID,
          token: TOKEN,
          includePureFeed: false,
        });

        const coldFiber = yield* Effect.forkChild(
          coordinator.ensureFreshForPicker({ token: TOKEN, includePureFeed: false }),
        );
        yield* Deferred.await(noteStarted);
        yield* coordinator.cancelActiveScan();
        yield* Fiber.await(coldFiber);

        const hlAfterCancel = parseCatalogHighlightsCache(
          files.get(catalogHighlightsFileKey(CFG_UUID)) ?? '',
        );
        expect(hlAfterCancel?.byDocId['doc-1']?.[0]?.id).toBe('hl-1');

        const fullPayload: ReadwiseSyncCatalogPayload = {
          catalogCoverage: 'full_all',
          rawItems: [
            makeRawDoc({ id: 'doc-1', title: 'Doc 1', location: 'later' }),
            makeRawDoc({ id: 'doc-feed', title: 'Pure Feed', location: 'feed' }),
            {
              id: 'hl-1',
              category: 'highlight',
              parent_id: 'doc-1',
              content: 'Checkpointed quote',
              notes: '',
              created_at: '2026-12-07T09:00:00.000Z',
              updated_at: '2026-12-07T09:00:00.000Z',
            },
          ],
        };
        yield* coordinator.ingestFromSync({
          payload: fullPayload,
          scanStartedAt: '2026-12-07T10:00:00.000Z',
          maxRemoteUpdatedAt: '2026-12-07T09:59:00.000Z',
          updatedAfterUsed: null,
          includePureFeed: false,
          token: TOKEN,
        });

        expect(coordinator.getView().entries.map((e) => e.remoteDocId)).toEqual(['doc-1']);

        yield* TestClock.adjust('20 seconds');
        yield* coordinator.ensureFreshForPicker({ token: TOKEN, includePureFeed: false });

        const hlAfterZeroAnnotation = parseCatalogHighlightsCache(
          files.get(catalogHighlightsFileKey(CFG_UUID)) ?? '',
        );
        expect(hlAfterZeroAnnotation?.highlightsSyncedThrough).toBe('2026-12-07T10:00:20.000Z');

        yield* coordinator.evictDoc('doc-1');
        expect(coordinator.getView().entries).toHaveLength(0);
        const hlAfterEvict = yield* driver.getHighlightsForImport(TOKEN, CFG_UUID);
        expect(hlAfterEvict.byDocId['doc-1']).toBeUndefined();
      }),
    );
  });

  it('runs single-pass cold_full_all when includePureFeed is true and hydrates 1-hop note -> highlight -> feed parent on incremental refresh', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-12-07T10:00:00.000Z'));
        const { port } = createMemoryPort();
        const requests: ReaderListParams[] = [];

        const listPage = (
          _token: string,
          params: ReaderListParams = {},
        ): Effect.Effect<ReaderListPageResponse, SourceError> =>
          Effect.sync(() => {
            requests.push(params);
            if (!params.updatedAfter && !params.id) {
              return {
                count: 2,
                nextPageCursor: null,
                results: [
                  makeRawDoc({ id: 'doc-a', title: 'Doc A', location: 'later' }),
                  makeRawDoc({ id: 'doc-feed-a', title: 'Feed A', location: 'feed' }),
                ],
              };
            }
            if (params.updatedAfter) {
              return {
                count: 1,
                nextPageCursor: null,
                results: [
                  {
                    id: 'note-new',
                    category: 'note',
                    parent_id: 'hl-unknown',
                    content: 'New highlight note',
                    created_at: '2026-12-07T10:01:00.000Z',
                    updated_at: '2026-12-07T10:01:00.000Z',
                  },
                ],
              };
            }
            if (params.id === 'hl-unknown') {
              return {
                count: 1,
                nextPageCursor: null,
                results: [
                  {
                    id: 'hl-unknown',
                    category: 'highlight',
                    parent_id: 'doc-feed-b',
                    content: 'Feed highlight',
                    notes: '',
                    created_at: '2026-12-07T10:00:30.000Z',
                    updated_at: '2026-12-07T10:00:30.000Z',
                  },
                ],
              };
            }
            if (params.id === 'doc-feed-b') {
              return {
                count: 1,
                nextPageCursor: null,
                results: [
                  makeRawDoc({
                    id: 'doc-feed-b',
                    title: 'Hydrated Feed Parent',
                    location: 'feed',
                    updated_at: '2026-12-07T10:00:30.000Z',
                  }),
                ],
              };
            }
            return { count: 0, nextPageCursor: null, results: [] };
          });

        const { coordinator } = yield* makeCoordinatorStack(listPage, port);
        yield* coordinator.bindGraph({
          configPageUuid: CFG_UUID,
          token: TOKEN,
          includePureFeed: true,
        });
        yield* coordinator.ensureFreshForPicker({ token: TOKEN, includePureFeed: true });
        expect(requests).toEqual([{}]);
        expect(coordinator.getView().entries.map((e) => e.remoteDocId).sort()).toEqual([
          'doc-a',
          'doc-feed-a',
        ]);

        yield* TestClock.adjust('20 seconds');
        yield* coordinator.ensureFreshForPicker({ token: TOKEN, includePureFeed: true });

        expect(coordinator.getView().entries.map((e) => e.remoteDocId).sort()).toEqual([
          'doc-a',
          'doc-feed-a',
          'doc-feed-b',
        ]);
        expect(coordinator.getView().entries.find((e) => e.remoteDocId === 'doc-feed-b')?.hasHighlight).toBe(
          true,
        );
      }),
    );
  });

  it('preserves non-null lastError when onAuthError synchronously triggers cancelActiveScan()', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-12-07T10:00:00.000Z'));
        const { port, files } = createMemoryPort();
        const fp = yield* Effect.promise(() => computeTokenFingerprint(TOKEN));

        const warmDocs: CatalogDocsCacheV2 = {
          version: 2,
          sourceId: 'readwise-reader',
          tokenFingerprint: fp,
          includesPureFeed: false,
          completeness: 'complete',
          lastUpdatedAfter: '2026-12-07T09:50:00.000Z',
          lastVersion: null,
          lastSyncedAt: '2026-12-07T09:50:00.000Z',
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
              savedAt: '2026-12-07T09:00:00.000Z',
              updatedAt: '2026-12-07T09:50:00.000Z',
              sortTimestampMs: Date.parse('2026-12-07T09:50:00.000Z'),
            },
          ],
        };
        files.set(catalogDocsFileKey(CFG_UUID), JSON.stringify(warmDocs));

        const listPage = (): Effect.Effect<ReaderListPageResponse, SourceError> =>
          Effect.fail(makeReadwiseAuthError(`Unauthorized ${TOKEN}`));

        const { coordinator } = yield* makeCoordinatorStack(listPage, port);
        yield* coordinator.bindGraph({
          configPageUuid: CFG_UUID,
          token: TOKEN,
          includePureFeed: false,
        });

        let cancelFiber: Fiber.Fiber<void, never> | null = null;
        const onAuthError = vi.fn(() => {
          cancelFiber = Effect.runFork(coordinator.cancelActiveScan());
        });

        yield* coordinator.ensureFreshForPicker({
          token: TOKEN,
          includePureFeed: false,
          onAuthError,
        });
        if (cancelFiber !== null) {
          yield* Fiber.await(cancelFiber);
        }

        expect(onAuthError).toHaveBeenCalledTimes(1);
        expect(coordinator.getView().freshness).toMatchObject({
          kind: 'ready',
          loadedCount: 1,
          lastError: { descriptor: { kind: 'token_invalid' } },
        });
        const subView = yield* SubscriptionRef.get(coordinator.viewRef);
        expect(subView.freshness).toEqual(coordinator.getView().freshness);
      }),
    );
  });

  it('serializes overlapping scan replacement so old scan finalizers never clobber rebuildFull state or activeScanKind', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-12-07T10:00:00.000Z'));
        const { port, files } = createMemoryPort();
        const fp = yield* Effect.promise(() => computeTokenFingerprint(TOKEN));

        const warmDocs: CatalogDocsCacheV2 = {
          version: 2,
          sourceId: 'readwise-reader',
          tokenFingerprint: fp,
          includesPureFeed: false,
          completeness: 'complete',
          lastUpdatedAfter: '2026-12-07T09:00:00.000Z',
          lastVersion: null,
          lastSyncedAt: '2026-12-07T09:00:00.000Z',
          entries: [
            {
              remoteDocId: 'doc-old',
              title: 'Old Doc',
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
              updatedAt: '2026-12-07T09:00:00.000Z',
              sortTimestampMs: 100,
            },
          ],
        };
        files.set(catalogDocsFileKey(CFG_UUID), JSON.stringify(warmDocs));

        const events: string[] = [];
        const incrStarted = yield* Deferred.make<void>();
        const rebuildEntered = yield* Deferred.make<void>();
        const releaseRebuild = yield* Deferred.make<void>();

        const listPage = (
          _token: string,
          params: ReaderListParams = {},
        ): Effect.Effect<ReaderListPageResponse, SourceError> => {
          if (params.updatedAfter) {
            return Deferred.succeed(incrStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Effect.yieldNow.pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      events.push('old_finalizer_done');
                    }),
                  ),
                ),
              ),
            );
          }
          if (params.location === 'new') {
            return Effect.gen(function* () {
              events.push('rebuild_started');
              yield* Deferred.succeed(rebuildEntered, undefined);
              yield* Deferred.await(releaseRebuild);
              return {
                count: 1,
                nextPageCursor: null,
                results: [makeRawDoc({ id: 'doc-new', title: 'New Doc', location: 'new' })],
              };
            });
          }
          return Effect.succeed({ count: 0, nextPageCursor: null, results: [] });
        };

        const { coordinator } = yield* makeCoordinatorStack(listPage, port);
        yield* coordinator.bindGraph({
          configPageUuid: CFG_UUID,
          token: TOKEN,
          includePureFeed: false,
        });

        const incrFiber = yield* Effect.forkChild(
          coordinator.ensureFreshForPicker({ token: TOKEN, includePureFeed: false }),
        );
        yield* Deferred.await(incrStarted);

        const rebuildFiber = yield* Effect.forkChild(
          coordinator.rebuildFull({ token: TOKEN, includePureFeed: false }),
        );
        yield* Deferred.await(rebuildEntered);

        expect(events).toEqual(['old_finalizer_done', 'rebuild_started']);
        expect(coordinator.getView().freshness.kind).toBe('rebuilding');
        expect(yield* coordinator.createDriverHost().isScanActive).toBe(true);
        const midSubView = yield* SubscriptionRef.get(coordinator.viewRef);
        expect(midSubView.freshness).toEqual(coordinator.getView().freshness);

        yield* Deferred.succeed(releaseRebuild, undefined);
        yield* Fiber.await(rebuildFiber);
        yield* Fiber.await(incrFiber);

        expect(coordinator.getView().freshness).toMatchObject({
          kind: 'ready',
          completeness: 'complete',
          loadedCount: 1,
          lastError: null,
        });
        expect(coordinator.getView().entries.map((e) => e.remoteDocId)).toEqual(['doc-new']);
      }),
    );
  });

  it('interrupts pre-scan computeFp on cancelActiveScan and fences Graph A ingestFromSync on bindGraph(graphB) without spurious ready on unbindGraph', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-12-07T10:00:00.000Z'));
        const { port, files } = createMemoryPort();
        const apiCalls: ReaderListParams[] = [];

        const listPage = (
          _token: string,
          params: ReaderListParams = {},
        ): Effect.Effect<ReaderListPageResponse, SourceError> =>
          Effect.sync(() => {
            apiCalls.push(params);
            return { count: 0, nextPageCursor: null, results: [] };
          });

        const { coordinator } = yield* makeCoordinatorStack(listPage, port);
        yield* coordinator.bindGraph({
          configPageUuid: 'cfg-graph-a',
          token: TOKEN,
          includePureFeed: false,
        });

        const subtle = globalThis.crypto.subtle;
        const originalDigest = subtle.digest.bind(subtle);
        let holdNextDigest = false;
        const digestGate: {
          entered: (() => void) | null;
          release: (() => void) | null;
        } = { entered: null, release: null };

        const digestSpy = vi.spyOn(subtle, 'digest').mockImplementation((algorithm, data) => {
          if (holdNextDigest) {
            holdNextDigest = false;
            digestGate.entered?.();
            return new Promise<ArrayBuffer>((resolve, reject) => {
              digestGate.release = () => {
                void originalDigest(algorithm, data).then(resolve, reject);
              };
            });
          }
          return originalDigest(algorithm, data);
        });

        try {
          const fp1Entered = new Promise<void>((resolve) => {
            digestGate.entered = resolve;
          });
          holdNextDigest = true;

          const scanFiber = yield* Effect.forkChild(
            coordinator.ensureFreshForPicker({ token: TOKEN, includePureFeed: false }),
          );
          yield* Effect.promise(() => fp1Entered);

          yield* coordinator.cancelActiveScan();
          yield* Fiber.await(scanFiber);

          digestGate.release?.();
          yield* Effect.yieldNow;
          expect(apiCalls).toHaveLength(0);

          const fp2Entered = new Promise<void>((resolve) => {
            digestGate.entered = resolve;
          });
          holdNextDigest = true;

          const graphAPayload: ReadwiseSyncCatalogPayload = {
            catalogCoverage: 'full_all',
            rawItems: [makeRawDoc({ id: 'doc-from-a', title: 'Stale A Doc', location: 'later' })],
          };
          const ingestFiber = yield* Effect.forkChild(
            coordinator.ingestFromSync({
              payload: graphAPayload,
              scanStartedAt: '2026-12-07T10:00:00.000Z',
              maxRemoteUpdatedAt: '2026-12-07T09:59:00.000Z',
              updatedAfterUsed: null,
              includePureFeed: false,
              token: TOKEN,
            }),
          );
          yield* Effect.promise(() => fp2Entered);

          yield* coordinator.bindGraph({
            configPageUuid: 'cfg-graph-b',
            token: 'rw_graph_b_token_123',
            includePureFeed: false,
          });

          digestGate.release?.();
          yield* Fiber.await(ingestFiber);
          yield* Effect.yieldNow;

          expect(coordinator.getView().entries).toHaveLength(0);
          expect(files.has(catalogDocsFileKey('cfg-graph-b'))).toBe(false);
          expect(files.has(catalogDocsFileKey('cfg-graph-a'))).toBe(false);

          const emittedDuringUnbind: CatalogFreshnessState['kind'][] = [];
          const unsub = coordinator.subscribe((view) => {
            emittedDuringUnbind.push(view.freshness.kind);
          });
          yield* coordinator.unbindGraph();
          unsub();
          expect(emittedDuringUnbind).toEqual(['empty']);
        } finally {
          digestSpy.mockRestore();
        }
      }),
    );
  });

  it('does not resurrect evicted or old graph state when evictDoc is interleaved with unbindGraph during disk I/O', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-12-07T10:00:00.000Z'));
        const files = new Map<string, string>();
        const fp = yield* Effect.promise(() => computeTokenFingerprint(TOKEN));

        const initialDocs: CatalogDocsCacheV2 = {
          version: 2,
          sourceId: 'readwise-reader',
          tokenFingerprint: fp,
          includesPureFeed: false,
          completeness: 'complete',
          lastUpdatedAfter: '2026-12-07T09:50:00.000Z',
          lastVersion: null,
          lastSyncedAt: '2026-12-07T09:50:00.000Z',
          entries: [
            {
              remoteDocId: 'doc-1',
              title: 'Doc 1',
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
              updatedAt: '2026-12-07T09:50:00.000Z',
              sortTimestampMs: 200,
            },
            {
              remoteDocId: 'doc-2',
              title: 'Doc 2',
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
              updatedAt: '2026-12-07T09:40:00.000Z',
              sortTimestampMs: 100,
            },
          ],
        };
        files.set(catalogDocsFileKey(CFG_UUID), JSON.stringify(initialDocs));

        let blockWrite = false;
        const writeGate: {
          entered: (() => void) | null;
          release: (() => void) | null;
        } = { entered: null, release: null };
        const writeEntered = new Promise<void>((resolve) => {
          writeGate.entered = resolve;
        });

        const port: CatalogStoragePort = {
          async readText(key) {
            return files.get(key) ?? null;
          },
          async writeText(key, content) {
            if (blockWrite && key === catalogDocsFileKey(CFG_UUID)) {
              blockWrite = false;
              writeGate.entered?.();
              await new Promise<void>((resolve) => {
                writeGate.release = resolve;
              });
            }
            files.set(key, content);
          },
          async remove(key) {
            files.delete(key);
          },
        };

        const { coordinator } = yield* makeCoordinatorStack(
          () => Effect.succeed({ count: 0, nextPageCursor: null, results: [] }),
          port,
        );
        yield* coordinator.bindGraph({
          configPageUuid: CFG_UUID,
          token: TOKEN,
          includePureFeed: false,
        });

        blockWrite = true;
        const evictFiber = yield* Effect.forkChild(coordinator.evictDoc('doc-1'));
        yield* Effect.promise(() => writeEntered);

        expect(coordinator.getView().entries.map((e) => e.remoteDocId)).toEqual(['doc-2']);

        const unbindFiber = yield* Effect.forkChild(coordinator.unbindGraph());
        yield* Effect.yieldNow;

        writeGate.release?.();
        yield* Fiber.await(unbindFiber);
        yield* Fiber.await(evictFiber);

        expect(coordinator.getView().freshness).toEqual({ kind: 'empty' });
        expect(coordinator.getView().entries).toHaveLength(0);
        const subView = yield* SubscriptionRef.get(coordinator.viewRef);
        expect(subView).toEqual(coordinator.getView());
      }),
    );
  });

  it('clears activeScan when a scan is cancelled before its first tick so a later scan still runs', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        let listCalls = 0;
        const { port } = createMemoryPort();
        const { coordinator } = yield* makeCoordinatorStack((_token, params) => {
          listCalls += 1;
          if (params?.location === 'new') {
            return Effect.succeed({
              count: 1,
              nextPageCursor: null,
              results: [
                makeRawDoc({
                  id: 'doc-after-cancel',
                  location: 'new',
                  title: 'Recovered After Immediate Cancel',
                  updated_at: '2026-12-08T10:00:00.000Z',
                  saved_at: '2026-12-08T09:00:00.000Z',
                }),
              ],
            });
          }
          return Effect.succeed({ count: 0, nextPageCursor: null, results: [] });
        }, port);

        yield* coordinator.bindGraph({
          configPageUuid: CFG_UUID,
          token: TOKEN,
          includePureFeed: false,
        });

        const firstScan = yield* Effect.forkChild(
          coordinator.ensureFreshForPicker({ token: TOKEN, includePureFeed: false }),
        );
        yield* coordinator.cancelActiveScan();
        yield* Fiber.await(firstScan);

        yield* coordinator.ensureFreshForPicker({ token: TOKEN, includePureFeed: false });

        expect(listCalls).toBeGreaterThan(0);
        expect(coordinator.getView().entries.map((e) => e.remoteDocId)).toEqual([
          'doc-after-cancel',
        ]);
        expect(coordinator.getView().freshness.kind).toBe('ready');
      }),
    );
  });

  it('scopes storage by driver.sourceId, forwards userId/configPageUuid, uses lastVersion for incremental refresh, and batches evictDocs', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-12-18T00:00:00.000Z'));
        const { port, files } = createMemoryPort();
        const storage = makeCatalogStorageFromPort(port);
        const calls: Array<{
          readonly method: string;
          readonly userId?: string | null;
          readonly configPageUuid?: string | null;
        }> = [];
        const evicted: string[] = [];

        const zoteroDriver: SourceCatalogDriver = {
          sourceId: 'zotero',
          runColdStart: (host, params) =>
            Effect.gen(function* () {
              calls.push({
                method: 'cold',
                userId: params.userId,
                configPageUuid: params.configPageUuid,
              });
              yield* host.updateState((s) =>
                applyCatalogPatch(s, {
                  completeness: 'complete',
                  lastUpdatedAfter: null,
                  lastVersion: 10,
                  lastSyncedAt: '2026-12-18T00:00:00.000Z',
                  docsById: new Map([
                    [
                      'Z1',
                      {
                        sourceId: 'zotero',
                        remoteDocId: 'Z1',
                        title: 'Zotero Paper 1',
                        authors: [],
                        publication: null,
                        sourceUrl: null,
                        readerUrl: null,
                        tags: [],
                        category: 'journalArticle',
                        location: null,
                        hasHighlight: false,
                        hasDocumentNote: false,
                        savedAt: null,
                        updatedAt: '2026-12-18T00:00:00.000Z',
                        sortTimestampMs: 200,
                      },
                    ],
                    [
                      'Z2',
                      {
                        sourceId: 'zotero',
                        remoteDocId: 'Z2',
                        title: 'Zotero Paper 2',
                        authors: [],
                        publication: null,
                        sourceUrl: null,
                        readerUrl: null,
                        tags: [],
                        category: 'book',
                        location: null,
                        hasHighlight: false,
                        hasDocumentNote: false,
                        savedAt: null,
                        updatedAt: '2026-12-18T00:00:00.000Z',
                        sortTimestampMs: 100,
                      },
                    ],
                  ]),
                  freshness: {
                    kind: 'ready',
                    completeness: 'complete',
                    loadedCount: 2,
                    lastSyncedAt: '2026-12-18T00:00:00.000Z',
                    lastError: null,
                  },
                }),
              );
              yield* host.persistDocs;
            }),
          runResumePhase2: () => Effect.void,
          runIncrementalRefresh: (host, params) =>
            Effect.gen(function* () {
              calls.push({
                method: 'incremental',
                userId: params.userId,
                configPageUuid: params.configPageUuid,
              });
              yield* host.updateState((s) => applyCatalogPatch(s, { lastVersion: 11 }));
              yield* host.persistDocs;
            }),
          pruneForOptions: () => Effect.void,
          expandForOptions: () => Effect.void,
          runRebuildFull: (_host, params) =>
            Effect.sync(() => {
              calls.push({
                method: 'rebuild',
                userId: params.userId,
                configPageUuid: params.configPageUuid,
              });
            }),
          ingestFromSync: (_host, params) =>
            Effect.sync(() => {
              calls.push({
                method: 'ingest',
                userId: params.userId,
                configPageUuid: params.configPageUuid,
              });
            }),
          onDocEvicted: (remoteDocId) =>
            Effect.sync(() => {
              evicted.push(remoteDocId);
            }),
        };

        const coordinator = yield* makeCatalogCoordinator({ driver: zoteroDriver, storage });
        yield* coordinator.bindGraph({
          configPageUuid: CFG_UUID,
          token: 'z_api_key',
          userId: '12345',
        });
        yield* coordinator.ensureFreshForPicker({ token: 'z_api_key', userId: '12345' });

        expect(files.has(catalogDocsFileKey(CFG_UUID, 'zotero'))).toBe(true);
        expect(files.has(catalogDocsFileKey(CFG_UUID, 'readwise-reader'))).toBe(false);
        const persisted = parseCatalogDocsCache(
          files.get(catalogDocsFileKey(CFG_UUID, 'zotero')) ?? '',
        );
        expect(persisted?.version).toBe(2);
        expect(persisted?.sourceId).toBe('zotero');
        expect(persisted?.lastVersion).toBe(10);

        yield* coordinator.ensureFreshForPicker({ token: 'z_api_key', userId: '12345' });
        yield* coordinator.rebuildFull({ token: 'z_api_key', userId: '12345' });
        yield* coordinator.ingestFromSync({
          payload: null,
          scanStartedAt: '2026-12-18T00:01:00.000Z',
          lastVersion: 12,
          userId: '12345',
          token: 'z_api_key',
        });

        expect(calls).toEqual([
          { method: 'cold', userId: '12345', configPageUuid: CFG_UUID },
          { method: 'incremental', userId: '12345', configPageUuid: CFG_UUID },
          { method: 'rebuild', userId: '12345', configPageUuid: CFG_UUID },
          { method: 'ingest', userId: '12345', configPageUuid: CFG_UUID },
        ]);

        yield* coordinator.evictDocs(['Z1', 'Z1', 'Z3']);
        expect(coordinator.getView().entries.map((e) => e.remoteDocId)).toEqual(['Z2']);
        expect(evicted).toEqual(['Z1', 'Z3']);
      }),
    );
  });
});
