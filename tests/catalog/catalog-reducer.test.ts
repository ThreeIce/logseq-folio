import { describe, expect, it } from 'vitest';
import {
  applyCatalogPatch,
  bindCatalogGraphState,
  compareEntriesDesc,
  createInitialCatalogState,
  evictCatalogDoc,
  evictCatalogDocs,
  hydrateDocsState,
  projectCatalogView,
  pruneCatalogEntries,
  replaceCatalogEntries,
  resetCatalogCacheState,
  setCatalogFreshness,
  toCatalogDocsCache,
  unbindCatalogGraphState,
  upsertCatalogEntries,
} from '../../src/catalog/catalog-reducer';
import { filterAndRankCatalog } from '../../src/catalog/search';
import type { CatalogDocsCacheV2, CatalogEntry } from '../../src/catalog/types';

function makeEntry(overrides: Partial<CatalogEntry> & { remoteDocId: string }): CatalogEntry {
  const updatedAt = overrides.updatedAt ?? '2026-12-07T10:00:00.000Z';
  return {
    remoteDocId: overrides.remoteDocId,
    title: overrides.title ?? `Title ${overrides.remoteDocId}`,
    authors: overrides.authors ?? ['Author A'],
    publication: overrides.publication ?? 'Example Press',
    sourceUrl: overrides.sourceUrl ?? `https://example.com/${overrides.remoteDocId}`,
    readerUrl: overrides.readerUrl ?? `https://read.readwise.io/read/${overrides.remoteDocId}`,
    tags: overrides.tags ?? ['research'],
    category: overrides.category ?? 'article',
    location: overrides.location ?? 'later',
    hasHighlight: overrides.hasHighlight ?? false,
    hasDocumentNote: overrides.hasDocumentNote ?? false,
    savedAt: overrides.savedAt ?? '2026-12-07T09:00:00.000Z',
    updatedAt,
    sortTimestampMs: overrides.sortTimestampMs ?? Date.parse(updatedAt),
  };
}

describe('catalog-reducer (pure sync)', () => {
  it('sorts deterministically by sortTimestampMs desc then remoteDocId asc and preserves sortedEntries reference on non-doc patches', () => {
    const a = makeEntry({ remoteDocId: 'doc-b', sortTimestampMs: 200 });
    const b = makeEntry({ remoteDocId: 'doc-a', sortTimestampMs: 200 });
    const c = makeEntry({ remoteDocId: 'doc-c', sortTimestampMs: 300 });
    expect([a, b, c].sort(compareEntriesDesc).map((e) => e.remoteDocId)).toEqual([
      'doc-c',
      'doc-a',
      'doc-b',
    ]);

    let state = bindCatalogGraphState('cfg-1', false);
    state = upsertCatalogEntries(state, [a, b, c]);
    const view1 = projectCatalogView(state);
    expect(view1.entries.map((e) => e.remoteDocId)).toEqual(['doc-c', 'doc-a', 'doc-b']);

    const freshnessUpdated = setCatalogFreshness(state, {
      kind: 'refreshing_incremental',
      loadedCount: 3,
    });
    expect(projectCatalogView(freshnessUpdated).entries).toBe(view1.entries);
  });

  it('hydrates, resets, replaces, prunes, evicts, and serializes CatalogDocsCacheV2 cleanly', () => {
    const persisted: CatalogDocsCacheV2 = {
      version: 2,
      sourceId: 'readwise-reader',
      tokenFingerprint: 'fp-1234567890abcd',
      includesPureFeed: true,
      completeness: 'complete',
      lastUpdatedAfter: '2026-12-07T10:00:00.000Z',
      lastVersion: 7,
      lastSyncedAt: '2026-12-07T10:00:00.000Z',
      entries: [
        makeEntry({ remoteDocId: 'doc-1', location: 'later', sortTimestampMs: 100 }),
        makeEntry({
          remoteDocId: 'doc-feed',
          location: 'feed',
          hasHighlight: false,
          hasDocumentNote: false,
          sortTimestampMs: 200,
        }),
      ],
    };

    const bound = bindCatalogGraphState('cfg-1', false);
    expect(bound.lastVersion).toBeNull();
    expect(toCatalogDocsCache(bound)).toBeNull();

    const hydrated = hydrateDocsState(bound, persisted, persisted.tokenFingerprint);
    expect(hydrated.freshness.kind).toBe('ready');
    expect(hydrated.lastVersion).toBe(7);
    expect(hydrated.sortedEntries.map((e) => e.remoteDocId)).toEqual(['doc-feed', 'doc-1']);
    const serialized = toCatalogDocsCache(hydrated);
    expect(serialized?.version).toBe(2);
    expect(serialized?.sourceId).toBe('readwise-reader');
    expect(serialized?.lastVersion).toBe(7);
    expect(serialized?.entries.map((e) => e.remoteDocId)).toEqual(['doc-feed', 'doc-1']);
    expect(toCatalogDocsCache(hydrated, 'zotero')?.sourceId).toBe('zotero');

    const pruned = pruneCatalogEntries(hydrated, (e) => e.location === 'feed');
    expect(pruned.removed).toBe(true);
    expect(pruned.state.sortedEntries.map((e) => e.remoteDocId)).toEqual(['doc-1']);

    const evictedMiss = evictCatalogDoc(pruned.state, 'non-existent');
    expect(evictedMiss.removed).toBe(false);
    expect(evictedMiss.state).toBe(pruned.state);

    const evictedHit = evictCatalogDoc(pruned.state, 'doc-1');
    expect(evictedHit.removed).toBe(true);
    expect(evictedHit.state.sortedEntries).toHaveLength(0);
    expect(evictedHit.state.freshness).toMatchObject({ kind: 'ready', loadedCount: 0 });

    const replaced = replaceCatalogEntries(evictedHit.state, [
      makeEntry({ remoteDocId: 'doc-new', sortTimestampMs: 500 }),
      makeEntry({ remoteDocId: 'doc-keep', sortTimestampMs: 400 }),
      makeEntry({ remoteDocId: 'doc-drop', sortTimestampMs: 300 }),
    ]);
    const batchEvicted = evictCatalogDocs(replaced, ['doc-new', 'missing', 'doc-drop', 'doc-new']);
    expect(batchEvicted.removedIds).toEqual(['doc-new', 'doc-drop']);
    expect(batchEvicted.state.sortedEntries.map((e) => e.remoteDocId)).toEqual(['doc-keep']);

    const patched = applyCatalogPatch(batchEvicted.state, {
      includesPureFeed: false,
      lastVersion: 15,
    });
    expect(patched.includesPureFeed).toBe(false);
    expect(patched.lastVersion).toBe(15);
    expect(patched.sortedEntries).toBe(batchEvicted.state.sortedEntries);

    const reset = resetCatalogCacheState(patched, 'fp-new', true);
    expect(reset.boundConfigPageUuid).toBe('cfg-1');
    expect(reset.docsById.size).toBe(0);
    expect(reset.completeness).toBeNull();
    expect(reset.lastVersion).toBeNull();

    const unbound = unbindCatalogGraphState();
    expect(unbound).toEqual(createInitialCatalogState(false));
  });

  it('sorts and filters 2,000 catalog entries in under 20 ms', () => {
    const entries: CatalogEntry[] = [];
    const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
    for (let i = 0; i < 2000; i += 1) {
      entries.push(
        makeEntry({
          remoteDocId: `doc-${String(i).padStart(4, '0')}`,
          title:
            i % 50 === 0
              ? `Effect Runtime Architecture Part ${i}`
              : `Distributed Systems Reading Note ${i}`,
          authors: [i % 2 === 0 ? 'Ada Lovelace' : 'Grace Hopper'],
          publication: i % 3 === 0 ? 'Systems Journal' : 'Web Weekly',
          tags: i % 10 === 0 ? ['effect', 'ts'] : ['reading'],
          sortTimestampMs: baseMs + ((i * 7919) % 2000) * 1000,
        }),
      );
    }

    const emptyMap = new Map();
    const initial = bindCatalogGraphState('cfg-perf', true);

    const runOnce = () => {
      const reduced = replaceCatalogEntries(initial, entries);
      const view = projectCatalogView(reduced);
      const ranked = filterAndRankCatalog(view.entries, emptyMap, 'effect architecture', 50);
      return { view, ranked };
    };

    let lastResult = runOnce();

    const samples: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const start = performance.now();
      lastResult = runOnce();
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[1] ?? Number.POSITIVE_INFINITY;

    expect(lastResult.view.entries).toHaveLength(2000);
    expect(lastResult.ranked.length).toBeGreaterThan(0);
    expect(lastResult.ranked.length).toBeLessThanOrEqual(50);
    expect(medianMs).toBeLessThan(20);
  });
});
