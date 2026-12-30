import * as Effect from 'effect/Effect';
import { describe, expect, it } from 'vitest';
import {
  catalogDocsFileKey,
  makeCatalogStorageFromPort,
  makeDefaultCatalogStorage,
  makeInMemoryCatalogStoragePort,
  makeIndexedDbCatalogStoragePort,
  parseCatalogDocsCache,
} from '../../src/catalog/storage';
import type { CatalogDocsCacheV2 } from '../../src/catalog/types';

interface FakeIdbControl {
  readonly factory: IDBFactory;
  readonly stores: Map<string, Map<string, unknown>>;
  failNextOpenWith: Error | 'throw' | 'blocked' | null;
  openCount: number;
  triggerVersionChange(): void;
}

function createFakeIdbFactory(): FakeIdbControl {
  const stores = new Map<string, Map<string, unknown>>();
  let activeDb: { onclose: (() => void) | null; onversionchange: (() => void) | null } | null =
    null;

  const control: FakeIdbControl = {
    stores,
    failNextOpenWith: null,
    openCount: 0,
    triggerVersionChange() {
      activeDb?.onversionchange?.();
    },
    factory: {
      open(): IDBOpenDBRequest {
        control.openCount += 1;
        const failure = control.failNextOpenWith;
        control.failNextOpenWith = null;

        if (failure === 'throw') {
          throw new DOMException('Blocked by sandbox', 'SecurityError');
        }

        const request: Record<string, unknown> = {
          result: undefined,
          error: null,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };

        queueMicrotask(() => {
          if (failure === 'blocked') {
            const onblocked = request.onblocked as (() => void) | null;
            onblocked?.();
            return;
          }
          if (failure instanceof Error) {
            request.error = failure;
            const onerror = request.onerror as (() => void) | null;
            onerror?.();
            return;
          }

          const db = {
            onclose: null as (() => void) | null,
            onversionchange: null as (() => void) | null,
            objectStoreNames: {
              contains: (storeName: string) => stores.has(storeName),
            },
            createObjectStore: (storeName: string) => {
              if (!stores.has(storeName)) {
                stores.set(storeName, new Map());
              }
              return {};
            },
            close: () => {
              db.onclose?.();
            },
            transaction: (storeName: string) => {
              const bucket = stores.get(storeName);
              if (!bucket) {
                throw new Error(`Missing object store ${storeName}`);
              }
              const tx: Record<string, unknown> = {
                error: null,
                oncomplete: null,
                onerror: null,
                onabort: null,
                objectStore: () => ({
                  get: (key: string) => {
                    const getReq: Record<string, unknown> = {
                      result: undefined,
                      error: null,
                      onsuccess: null,
                      onerror: null,
                    };
                    queueMicrotask(() => {
                      getReq.result = bucket.get(key);
                      (getReq.onsuccess as (() => void) | null)?.();
                      (tx.oncomplete as (() => void) | null)?.();
                    });
                    return getReq;
                  },
                  put: (value: unknown, key: string) => {
                    queueMicrotask(() => {
                      bucket.set(key, value);
                      (tx.oncomplete as (() => void) | null)?.();
                    });
                    return {};
                  },
                  delete: (key: string) => {
                    queueMicrotask(() => {
                      bucket.delete(key);
                      (tx.oncomplete as (() => void) | null)?.();
                    });
                    return {};
                  },
                }),
              };
              return tx;
            },
          };

          activeDb = db;
          request.result = db;
          (request.onupgradeneeded as (() => void) | null)?.();
          (request.onsuccess as (() => void) | null)?.();
        });

        return request as unknown as IDBOpenDBRequest;
      },
    } as unknown as IDBFactory,
  };

  return control;
}

describe('catalog/storage', () => {
  it('reads, writes, overwrites, and removes text entries via IndexedDB', async () => {
    const idb = createFakeIdbFactory();
    const port = makeIndexedDbCatalogStoragePort({ indexedDB: idb.factory });

    expect(await port.readText('doc-cache')).toBeNull();
    await port.writeText('doc-cache', '{"v":1}');
    expect(await port.readText('doc-cache')).toBe('{"v":1}');

    await port.writeText('doc-cache', '{"v":2}');
    expect(await port.readText('doc-cache')).toBe('{"v":2}');

    await port.remove('doc-cache');
    expect(await port.readText('doc-cache')).toBeNull();
    expect(idb.openCount).toBe(1);
  });

  it('recovers after a transient IndexedDB open failure or versionchange', async () => {
    const idb = createFakeIdbFactory();
    const port = makeIndexedDbCatalogStoragePort({ indexedDB: idb.factory });

    idb.failNextOpenWith = new Error('transient open error');
    await expect(port.writeText('k1', 'v1')).rejects.toThrow('transient open error');

    await port.writeText('k1', 'v1');
    expect(await port.readText('k1')).toBe('v1');

    idb.triggerVersionChange();
    expect(await port.readText('k1')).toBe('v1');
    expect(idb.openCount).toBe(3);
  });

  it('uses IndexedDB as primary storage via makeDefaultCatalogStorage', async () => {
    const idb = createFakeIdbFactory();
    const storage = makeDefaultCatalogStorage({ indexedDB: idb.factory });

    expect(await Effect.runPromise(storage.readText('missing.json'))).toBeNull();

    await Effect.runPromise(storage.writeText('cache.json', '{"docs":3}'));
    expect(await Effect.runPromise(storage.readText('cache.json'))).toBe('{"docs":3}');

    await Effect.runPromise(storage.removeKey('cache.json'));
    expect(await Effect.runPromise(storage.readText('cache.json'))).toBeNull();
    expect(idb.openCount).toBe(1);
  });

  it('falls back stickily to in-memory storage when IndexedDB throws SecurityError', async () => {
    const idb = createFakeIdbFactory();
    idb.failNextOpenWith = 'throw';
    const storage = makeDefaultCatalogStorage({ indexedDB: idb.factory });

    await Effect.runPromise(storage.writeText('cache.json', '{"mem":true}'));
    expect(await Effect.runPromise(storage.readText('cache.json'))).toBe('{"mem":true}');

    await Effect.runPromise(storage.removeKey('cache.json'));
    expect(await Effect.runPromise(storage.readText('cache.json'))).toBeNull();
    expect(idb.openCount).toBe(1);
  });

  it('falls back to in-memory storage when IndexedDB open is blocked', async () => {
    const idb = createFakeIdbFactory();
    idb.failNextOpenWith = 'blocked';
    const storage = makeDefaultCatalogStorage({ indexedDB: idb.factory });

    await Effect.runPromise(storage.writeText('blocked.json', '{"fallback":1}'));
    expect(await Effect.runPromise(storage.readText('blocked.json'))).toBe('{"fallback":1}');
    expect(idb.openCount).toBe(1);
  });

  it('uses in-memory storage when IndexedDB is unavailable', async () => {
    const storage = makeDefaultCatalogStorage({ indexedDB: undefined });

    expect(await Effect.runPromise(storage.readText('absent.json'))).toBeNull();
    await Effect.runPromise(storage.writeText('absent.json', '{"ok":true}'));
    expect(await Effect.runPromise(storage.readText('absent.json'))).toBe('{"ok":true}');

    await Effect.runPromise(storage.removeKey('absent.json'));
    expect(await Effect.runPromise(storage.readText('absent.json'))).toBeNull();
  });

  it('isolates docs caches by (configPageUuid, sourceId) and preserves default readwise-reader parameter order', async () => {
    expect(catalogDocsFileKey('cfg-1')).toBe('catalog-docs-v2-readwise-reader-cfg-1.json');
    expect(catalogDocsFileKey('cfg-1', 'readwise-reader')).toBe(
      'catalog-docs-v2-readwise-reader-cfg-1.json',
    );
    expect(catalogDocsFileKey('cfg-1', 'zotero')).toBe('catalog-docs-v2-zotero-cfg-1.json');

    const storage = makeCatalogStorageFromPort(makeInMemoryCatalogStoragePort());
    const makeCache = (
      sourceId: 'readwise-reader' | 'zotero',
      docId: string,
      lastVersion: number | null,
    ): CatalogDocsCacheV2 => ({
      version: 2,
      sourceId,
      tokenFingerprint: '0123456789abcdef',
      includesPureFeed: false,
      completeness: 'complete',
      lastUpdatedAfter: sourceId === 'readwise-reader' ? '2026-12-18T00:00:00.000Z' : null,
      lastVersion,
      lastSyncedAt: '2026-12-18T00:00:00.000Z',
      entries: [
        {
          sourceId,
          remoteDocId: docId,
          title: `Doc ${docId}`,
          authors: [],
          publication: null,
          sourceUrl: null,
          readerUrl: null,
          ...(sourceId === 'zotero'
            ? {
                sourceItemUrl: `zotero://select/library/items/${docId}`,
                collections: ['Research/AI'],
                doi: '10.1000/xyz',
                isbn: '978-0-13-468599-1',
                citationKey: 'smith2026',
              }
            : {}),
          tags: [],
          category: 'article',
          location: null,
          hasHighlight: false,
          hasDocumentNote: false,
          savedAt: null,
          updatedAt: '2026-12-18T00:00:00.000Z',
          sortTimestampMs: 1,
        },
      ],
    });

    const rwCache = makeCache('readwise-reader', 'rw-1', null);
    const zotCache = makeCache('zotero', 'Z1', 42);

    await Effect.runPromise(storage.writeDocs('cfg-1', rwCache));
    await Effect.runPromise(storage.writeDocs('cfg-1', zotCache, 'zotero'));

    expect(await Effect.runPromise(storage.readDocs('cfg-1'))).toEqual(rwCache);
    expect(await Effect.runPromise(storage.readDocs('cfg-1', 'readwise-reader'))).toEqual(rwCache);
    expect(await Effect.runPromise(storage.readDocs('cfg-1', 'zotero'))).toEqual(zotCache);

    await Effect.runPromise(storage.removeDocs('cfg-1', 'zotero'));
    expect(await Effect.runPromise(storage.readDocs('cfg-1', 'zotero'))).toBeNull();
    expect(await Effect.runPromise(storage.readDocs('cfg-1'))).toEqual(rwCache);

    await Effect.runPromise(storage.removeDocs('cfg-1'));
    expect(await Effect.runPromise(storage.readDocs('cfg-1'))).toBeNull();

    expect(parseCatalogDocsCache(JSON.stringify({ ...rwCache, version: 1 }))).toBeNull();
    expect(
      parseCatalogDocsCache(JSON.stringify({ ...rwCache, sourceId: 'unknown' })),
    ).toBeNull();
  });

  it('reads and writes generic sidecar JSON payloads via readJson/writeJson', async () => {
    const storage = makeCatalogStorageFromPort(makeInMemoryCatalogStoragePort());
    const key = 'catalog-collections-v2-zotero-cfg-1.json';

    expect(await Effect.runPromise(storage.readJson(key))).toBeNull();
    await Effect.runPromise(storage.writeJson(key, { version: 12, items: [{ key: 'C1' }] }));
    expect(await Effect.runPromise(storage.readJson(key))).toEqual({
      version: 12,
      items: [{ key: 'C1' }],
    });

    await Effect.runPromise(storage.writeText(key, '{not valid json'));
    expect(await Effect.runPromise(storage.readJson(key))).toBeNull();
  });
});
