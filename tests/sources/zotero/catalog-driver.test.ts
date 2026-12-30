import * as Effect from 'effect/Effect';
import { describe, expect, it, vi } from 'vitest';
import {
  bindCatalogGraphState,
  createInitialCatalogState,
  type CatalogState,
} from '../../../src/catalog/catalog-reducer';
import {
  computeTokenFingerprint,
  makeCatalogStorageFromPort,
  makeInMemoryCatalogStoragePort,
} from '../../../src/catalog/storage';
import type { CatalogDriverHost, SourceError } from '../../../src/sources/types';
import {
  catalogCollectionsFileKey,
  createZoteroCatalogDriver,
  type ZoteroCatalogClient,
} from '../../../src/sources/zotero/catalog-driver';
import type {
  RawZoteroCollection,
  RawZoteroItem,
  ZoteroDeletedResult,
  ZoteroListCollectionsParams,
  ZoteroListItemsParams,
  ZoteroPaginatedResult,
} from '../../../src/sources/zotero/http-client';
import type { ZoteroSyncCatalogPayload } from '../../../src/sources/zotero/hydrator';
import { runEffect } from '../../helpers/effect-test';

function makePaginated<T>(
  items: readonly T[],
  libraryVersion: number | null,
  notModified = false,
): ZoteroPaginatedResult<T> {
  return { notModified, items, libraryVersion, totalResults: items.length };
}

function makeEmptyDeleted(
  libraryVersion: number | null,
  overrides: Partial<ZoteroDeletedResult> = {},
): ZoteroDeletedResult {
  return {
    notModified: false,
    collections: [],
    items: [],
    searches: [],
    tags: [],
    settings: [],
    libraryVersion,
    ...overrides,
  };
}

function makeCollection(
  key: string,
  name: string,
  parentCollection: string | false = false,
): RawZoteroCollection {
  return { key, data: { key, name, parentCollection } };
}

function makeDoc(
  key: string,
  title: string,
  extra: Record<string, unknown> = {},
): RawZoteroItem {
  return {
    key,
    data: {
      key,
      itemType: 'journalArticle',
      title,
      DOI: '10.1000/xyz',
      ISBN: '978-0-123456-47-2',
      citationKey: 'smith2026',
      dateAdded: '2026-01-01T00:00:00Z',
      dateModified: '2026-01-02T00:00:00Z',
      ...extra,
    },
  };
}

function createMockHost(configPageUuid: string | null = 'cfg-1') {
  let state: CatalogState =
    configPageUuid !== null
      ? bindCatalogGraphState(configPageUuid, false)
      : createInitialCatalogState(false);
  const persistDocs = vi.fn(() => Effect.void);

  const host: CatalogDriverHost = {
    getState: Effect.sync(() => state),
    updateState: (updater) =>
      Effect.sync(() => {
        state = updater(state);
        return state;
      }),
    notifyProgress: (updater) => {
      state = { ...state, freshness: updater(state) };
    },
    persistDocs: Effect.suspend(() => persistDocs()),
    isScanActive: Effect.succeed(false),
    toUserFacingError: (error) =>
      Effect.succeed({
        code: 'CATALOG_ERR',
        descriptor: { kind: 'raw', detail: String(error) },
        recoverable: true,
        occurredAt: '2026-01-01T00:00:00Z',
      }),
  };

  return { host, getState: () => state, persistDocs };
}

function createMockClient(
  overrides: Partial<{
    listCollections: (
      apiKey: string,
      userId: string,
      params?: ZoteroListCollectionsParams,
    ) => Effect.Effect<ZoteroPaginatedResult<RawZoteroCollection>, SourceError>;
    listTopItems: (
      apiKey: string,
      userId: string,
      params?: ZoteroListItemsParams,
    ) => Effect.Effect<ZoteroPaginatedResult<RawZoteroItem>, SourceError>;
    getDeleted: (
      apiKey: string,
      userId: string,
      since: number,
    ) => Effect.Effect<ZoteroDeletedResult, SourceError>;
  }> = {},
) {
  const getCurrentKey = vi.fn(() =>
    Effect.succeed({ userId: '42', username: 'alice', libraryRead: true, notesRead: true }),
  );
  const listCollections = vi.fn(
    overrides.listCollections ?? (() => Effect.succeed(makePaginated<RawZoteroCollection>([], 1))),
  );
  const listTopItems = vi.fn(
    overrides.listTopItems ?? (() => Effect.succeed(makePaginated<RawZoteroItem>([], 1))),
  );
  const getDeleted = vi.fn(
    overrides.getDeleted ??
      ((_k: string, _u: string, since: number) => Effect.succeed(makeEmptyDeleted(since))),
  );

  const client: ZoteroCatalogClient = {
    getCurrentKey,
    listCollections,
    listTopItems,
    getDeleted,
  };
  return { client, spies: { getCurrentKey, listCollections, listTopItems, getDeleted } };
}

describe('ZoteroCatalogDriver', () => {
  it('runs cold start, excludes standalone notes, persists docs and collections sidecar', async () => {
    const port = makeInMemoryCatalogStoragePort();
    const storage = makeCatalogStorageFromPort(port);
    const cols = [makeCollection('C1', 'Science'), makeCollection('C2', 'Physics', 'C1')];
    const items: RawZoteroItem[] = [
      makeDoc('D1', 'Quantum Notes', { collections: ['C2'] }),
      { key: 'N1', data: { key: 'N1', itemType: 'note', note: '<p>Standalone</p>' } },
    ];
    const { client } = createMockClient({
      listCollections: () => Effect.succeed(makePaginated(cols, 7)),
      listTopItems: () => Effect.succeed(makePaginated(items, 7)),
    });
    const driver = createZoteroCatalogDriver(client, storage);
    const { host, getState, persistDocs } = createMockHost('cfg-1');

    await runEffect(
      driver.runColdStart(host, {
        token: 'tok',
        tokenFingerprint: 'fp-1',
        userId: '42',
        configPageUuid: 'cfg-1',
      }),
    );

    const state = getState();
    expect(state.completeness).toBe('complete');
    expect(state.lastVersion).toBe(7);
    expect(state.docsById.size).toBe(1);
    const entry = state.docsById.get('D1')!;
    expect(entry.sourceId).toBe('zotero');
    expect(entry.readerUrl).toBeNull();
    expect(entry.sourceItemUrl).toBe('zotero://select/library/items/D1');
    expect(entry.collections).toEqual(['Science / Physics']);
    expect(entry.doi).toBe('10.1000/xyz');
    expect(entry.isbn).toBe('978-0-123456-47-2');
    expect(entry.citationKey).toBe('smith2026');
    expect(state.freshness.kind).toBe('ready');
    expect(persistDocs).toHaveBeenCalledTimes(1);

    const persistedSidecar = await port.readText(catalogCollectionsFileKey('cfg-1'));
    expect(persistedSidecar).not.toBeNull();
    expect(JSON.parse(persistedSidecar!)).toEqual({
      version: 2,
      tokenFingerprint: 'fp-1',
      collections: cols,
      collectionsVersion: 7,
      rawCollectionKeysByDocId: { D1: ['C2'] },
    });

    expect(driver.getKnownCollectionDocKeys(new Set(['C2']))).toEqual(['D1']);
    expect(driver.getKnownCollectionDocKeys(new Set(['C1']))).toEqual([]);
  });

  it('handles incremental refresh 304, delta upsert, eviction, and collection rename', async () => {
    const port = makeInMemoryCatalogStoragePort();
    const storage = makeCatalogStorageFromPort(port);
    let phase: 'cold' | '304' | 'delta' = 'cold';
    const { client, spies } = createMockClient({
      listCollections: (_k, _u, params) => {
        if (phase === 'cold') {
          return Effect.succeed(makePaginated([makeCollection('C1', 'OldName')], 10));
        }
        if (phase === 'delta') {
          if (params?.since === 10) {
            return Effect.succeed(makePaginated([makeCollection('C1', 'NewName')], 15));
          }
          return Effect.succeed(makePaginated([makeCollection('C1', 'NewName')], 15));
        }
        return Effect.succeed(makePaginated([], 10, true));
      },
      listTopItems: () => {
        if (phase === 'cold') {
          return Effect.succeed(
            makePaginated(
              [
                makeDoc('D1', 'Keep', { collections: ['C1'] }),
                makeDoc('D2', 'ToTrash'),
                makeDoc('D3', 'ToDelete'),
              ],
              10,
            ),
          );
        }
        if (phase === '304') {
          return Effect.succeed(makePaginated([], 10, true));
        }
        return Effect.succeed(
          makePaginated(
            [makeDoc('D2', 'ToTrash', { deleted: 1 }), makeDoc('D4', 'Added')],
            15,
          ),
        );
      },
      getDeleted: () =>
        Effect.succeed(makeEmptyDeleted(phase === 'delta' ? 15 : 10, phase === 'delta' ? { items: ['D3'] } : {})),
    });

    const driver = createZoteroCatalogDriver(client, storage);
    const { host, getState, persistDocs } = createMockHost('cfg-1');

    await runEffect(
      driver.runColdStart(host, {
        token: 'tok',
        tokenFingerprint: 'fp-1',
        userId: '42',
        configPageUuid: 'cfg-1',
      }),
    );

    phase = '304';
    await runEffect(
      driver.runIncrementalRefresh(host, {
        token: 'tok',
        tokenFingerprint: 'fp-1',
        userId: '42',
        configPageUuid: 'cfg-1',
      }),
    );
    expect(getState().lastVersion).toBe(10);
    expect(getState().freshness.kind).toBe('ready');
    expect(persistDocs).toHaveBeenCalledTimes(1);
    expect(spies.getDeleted).not.toHaveBeenCalled();

    phase = 'delta';
    await runEffect(
      driver.runIncrementalRefresh(host, {
        token: 'tok',
        tokenFingerprint: 'fp-1',
        userId: '42',
        configPageUuid: 'cfg-1',
      }),
    );
    const state = getState();
    expect(state.lastVersion).toBe(15);
    expect(Array.from(state.docsById.keys()).sort()).toEqual(['D1', 'D4']);
    expect(state.docsById.get('D1')!.collections).toEqual(['NewName']);
    expect(persistDocs).toHaveBeenCalledTimes(2);
  });

  it('ingests full and incremental sync payloads and clears sidecar on onCacheReset', async () => {
    const port = makeInMemoryCatalogStoragePort();
    const storage = makeCatalogStorageFromPort(port);
    const { client, spies } = createMockClient();
    const driver = createZoteroCatalogDriver(client, storage);
    const { host, getState, persistDocs } = createMockHost('cfg-2');
    const fp = await computeTokenFingerprint('secret-key');

    const fullPayload: ZoteroSyncCatalogPayload = {
      isFull: true,
      libraryVersion: 20,
      collections: [makeCollection('C1', 'Topic')],
      collectionsChanged: true,
      topItems: [makeDoc('D1', 'One', { collections: ['C1'] }), makeDoc('D2', 'Two')],
    };
    await runEffect(
      driver.ingestFromSync(host, {
        payload: fullPayload,
        scanStartedAt: '2026-01-01T00:00:00Z',
        token: 'secret-key',
        tokenFingerprint: fp,
        configPageUuid: 'cfg-2',
      }),
    );
    expect(getState().completeness).toBe('complete');
    expect(getState().lastVersion).toBe(20);
    expect(getState().docsById.size).toBe(2);
    expect(persistDocs).toHaveBeenCalledTimes(1);

    const incPayload: ZoteroSyncCatalogPayload = {
      isFull: false,
      libraryVersion: 21,
      topItems: [makeDoc('D3', 'Three')],
      evictedDocIds: ['D2'],
      collectionsChanged: false,
    };
    await runEffect(
      driver.ingestFromSync(host, {
        payload: incPayload,
        scanStartedAt: '2026-01-01T00:05:00Z',
        token: 'secret-key',
        tokenFingerprint: fp,
        configPageUuid: 'cfg-2',
      }),
    );
    expect(getState().lastVersion).toBe(21);
    expect(Array.from(getState().docsById.keys()).sort()).toEqual(['D1', 'D3']);

    spies.listCollections.mockImplementation((_k, _u, params) =>
      params?.since === 20
        ? Effect.succeed(makePaginated([], 20, true))
        : Effect.succeed(makePaginated([makeCollection('C1', 'Topic')], 20)),
    );
    const driver2 = createZoteroCatalogDriver(client, storage);
    const options = await runEffect(driver2.listCollections({ token: 'secret-key', userId: '42' }, 'cfg-2'));
    expect(options.map((o) => o.displayPath)).toEqual(['Topic']);
    expect(spies.listCollections).toHaveBeenCalledTimes(1);
    expect(spies.listCollections).toHaveBeenCalledWith('secret-key', '42', { since: 20 });

    await runEffect(driver2.onCacheReset());
    expect(driver2.getCachedCollections()).toBeNull();
    expect(await port.readText(catalogCollectionsFileKey('cfg-2'))).not.toBeNull();
  });

  it('persists rawCollectionKeysByDocId across restart and reloads on configPageUuid change', async () => {
    const port = makeInMemoryCatalogStoragePort();
    const storage = makeCatalogStorageFromPort(port);
    const { client } = createMockClient({
      listCollections: (_k, _u, params) =>
        params?.since === 7
          ? Effect.succeed(makePaginated([], 7, true))
          : Effect.succeed(makePaginated([makeCollection('C1', 'AI')], 7)),
      listTopItems: () =>
        Effect.succeed(makePaginated([makeDoc('D1', 'Paper', { collections: ['C1'] })], 7)),
    });
    const fp = await computeTokenFingerprint('tok');
    const driver1 = createZoteroCatalogDriver(client, storage);
    const { host } = createMockHost('cfg-a');
    await runEffect(
      driver1.runColdStart(host, {
        token: 'tok',
        tokenFingerprint: fp,
        userId: '42',
        configPageUuid: 'cfg-a',
      }),
    );

    const driver2 = createZoteroCatalogDriver(client, storage);
    await runEffect(driver2.ensureCollectionsLoadedForSync('tok', 'cfg-a'));
    expect(driver2.getKnownCollectionDocKeys(new Set(['C1']))).toEqual(['D1']);

    await runEffect(driver2.ensureCollectionsLoadedForSync('tok', 'cfg-b'));
    expect(driver2.getCachedCollections()).toBeNull();
    expect(driver2.getKnownCollectionDocKeys(new Set(['C1']))).toBeNull();
  });

  it('advances collectionsVersion when library advances without collection changes', async () => {
    const port = makeInMemoryCatalogStoragePort();
    const storage = makeCatalogStorageFromPort(port);
    let version = 10;
    const { client, spies } = createMockClient({
      listCollections: (_k, _u, params) => {
        if (params?.since === undefined || params.since === null) {
          return Effect.succeed(makePaginated([makeCollection('C1', 'AI')], version));
        }
        if (params.since >= version) {
          return Effect.succeed(makePaginated([], version, true));
        }
        return Effect.succeed(makePaginated([], version, false));
      },
      getDeleted: (_k, _u, since) => Effect.succeed(makeEmptyDeleted(Math.max(since, version))),
    });
    const driver = createZoteroCatalogDriver(client, storage);

    await runEffect(driver.listCollections({ token: 'tok', userId: '42' }, 'cfg-v'));
    version = 15;
    await runEffect(driver.listCollections({ token: 'tok', userId: '42' }, 'cfg-v'));
    expect(spies.getDeleted).toHaveBeenCalledTimes(1);

    await runEffect(driver.listCollections({ token: 'tok', userId: '42' }, 'cfg-v'));
    expect(spies.getDeleted).toHaveBeenCalledTimes(1);
    expect(spies.listCollections).toHaveBeenLastCalledWith('tok', '42', { since: 15 });
  });
});
