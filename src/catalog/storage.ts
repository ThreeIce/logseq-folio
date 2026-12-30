import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import { SOURCE_IDS, type SourceId } from '../domain/types';
import type { CatalogDocsCacheV2, CatalogStoragePort } from './types';

function fnv1a32(input: Uint8Array, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input[i] ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function fallbackTokenFingerprint(bytes: Uint8Array): string {
  const high = fnv1a32(bytes, 0x811c9dc5).toString(16).padStart(8, '0');
  const low = fnv1a32(bytes, 0x1f83d9ab).toString(16).padStart(8, '0');
  return `${high}${low}`;
}

export async function computeTokenFingerprint(token: string): Promise<string> {
  const trimmed = token.trim();
  const bytes = new TextEncoder().encode(trimmed);
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    const digest = await subtle.digest('SHA-256', bytes);
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    return hex.slice(0, 16);
  }
  return fallbackTokenFingerprint(bytes);
}

export function catalogDocsFileKey(
  configPageUuid: string,
  sourceId: SourceId = 'readwise-reader',
): string {
  return `catalog-docs-v2-${sourceId}-${configPageUuid}.json`;
}

export const SourceIdSchema = Schema.Literals(SOURCE_IDS);

export const CatalogEntrySchema = Schema.Struct({
  sourceId: Schema.optional(SourceIdSchema),
  remoteDocId: Schema.NonEmptyString,
  title: Schema.String,
  authors: Schema.Array(Schema.String),
  publication: Schema.NullOr(Schema.String),
  sourceUrl: Schema.NullOr(Schema.String),
  readerUrl: Schema.NullOr(Schema.String),
  sourceItemUrl: Schema.optional(Schema.NullOr(Schema.String)),
  tags: Schema.Array(Schema.String),
  collections: Schema.optional(Schema.Array(Schema.String)),
  doi: Schema.optional(Schema.NullOr(Schema.String)),
  isbn: Schema.optional(Schema.NullOr(Schema.String)),
  citationKey: Schema.optional(Schema.NullOr(Schema.String)),
  category: Schema.NullOr(Schema.String),
  location: Schema.NullOr(Schema.String),
  hasHighlight: Schema.Boolean,
  hasDocumentNote: Schema.Boolean,
  savedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  sortTimestampMs: Schema.Finite,
});

export const CatalogDocsCacheV2Schema = Schema.Struct({
  version: Schema.Literal(2),
  sourceId: SourceIdSchema,
  tokenFingerprint: Schema.NonEmptyString,
  includesPureFeed: Schema.Boolean,
  completeness: Schema.Literals(['phase1_library_only', 'complete']),
  lastUpdatedAfter: Schema.NullOr(Schema.String),
  lastVersion: Schema.NullOr(Schema.Finite),
  lastSyncedAt: Schema.NullOr(Schema.String),
  entries: Schema.Array(CatalogEntrySchema),
});

const decodeDocsCacheOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(CatalogDocsCacheV2Schema),
);

export function parseCatalogDocsCache(raw: string): CatalogDocsCacheV2 | null {
  return Option.getOrNull(decodeDocsCacheOption(raw));
}

export class CatalogStorageError extends Schema.TaggedError<CatalogStorageError>()(
  'CatalogStorageError',
  {
    operation: Schema.Literals(['read', 'write', 'remove']),
    key: Schema.String,
    cause: Schema.Defect(),
  },
) {}

interface KeyedSemaphore {
  readonly withKeyLock: <A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

function makeKeyedSemaphore(): KeyedSemaphore {
  const semaphores = new Map<string, Semaphore.Semaphore>();
  const getSemaphore = (key: string): Semaphore.Semaphore => {
    let semaphore = semaphores.get(key);
    if (!semaphore) {
      semaphore = Semaphore.makeUnsafe(1);
      semaphores.set(key, semaphore);
    }
    return semaphore;
  };

  return {
    withKeyLock: <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) =>
      getSemaphore(key).withPermit(effect),
  };
}

export interface CatalogStorageShape {
  readonly readText: (key: string) => Effect.Effect<string | null, CatalogStorageError>;
  readonly writeText: (key: string, content: string) => Effect.Effect<void, CatalogStorageError>;
  readonly removeKey: (key: string) => Effect.Effect<void, CatalogStorageError>;
  readonly readJson: (key: string) => Effect.Effect<unknown, CatalogStorageError>;
  readonly writeJson: (key: string, value: unknown) => Effect.Effect<void, CatalogStorageError>;
  readonly readDocs: (
    configPageUuid: string,
    sourceId?: SourceId,
  ) => Effect.Effect<CatalogDocsCacheV2 | null, CatalogStorageError>;
  readonly writeDocs: (
    configPageUuid: string,
    cache: CatalogDocsCacheV2,
    sourceId?: SourceId,
  ) => Effect.Effect<void, CatalogStorageError>;
  readonly removeDocs: (
    configPageUuid: string,
    sourceId?: SourceId,
  ) => Effect.Effect<void, CatalogStorageError>;
}

function buildCatalogStorageShape(rawPort: CatalogStoragePort): CatalogStorageShape {
  const lock = makeKeyedSemaphore();

  const readText = (key: string): Effect.Effect<string | null, CatalogStorageError> =>
    lock.withKeyLock(
      key,
      Effect.tryPromise({
        try: () => rawPort.readText(key),
        catch: (cause) => new CatalogStorageError({ operation: 'read', key, cause }),
      }),
    );

  const writeText = (key: string, content: string): Effect.Effect<void, CatalogStorageError> =>
    lock.withKeyLock(
      key,
      Effect.tryPromise({
        try: () => rawPort.writeText(key, content),
        catch: (cause) => new CatalogStorageError({ operation: 'write', key, cause }),
      }),
    );

  const removeKey = (key: string): Effect.Effect<void, CatalogStorageError> =>
    lock.withKeyLock(
      key,
      Effect.tryPromise({
        try: () => rawPort.remove(key),
        catch: (cause) => new CatalogStorageError({ operation: 'remove', key, cause }),
      }),
    );

  const readJson = (key: string): Effect.Effect<unknown, CatalogStorageError> =>
    Effect.map(readText(key), (raw) => {
      if (raw === null) {
        return null;
      }
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        return null;
      }
    });

  const writeJson = (key: string, value: unknown): Effect.Effect<void, CatalogStorageError> =>
    writeText(key, JSON.stringify(value));

  return {
    readText,
    writeText,
    removeKey,
    readJson,
    writeJson,
    readDocs: (configPageUuid, sourceId = 'readwise-reader') =>
      Effect.map(readText(catalogDocsFileKey(configPageUuid, sourceId)), (raw) =>
        raw === null ? null : parseCatalogDocsCache(raw),
      ),
    writeDocs: (configPageUuid, cache, sourceId = cache.sourceId) =>
      writeText(catalogDocsFileKey(configPageUuid, sourceId), JSON.stringify(cache)),
    removeDocs: (configPageUuid, sourceId = 'readwise-reader') =>
      removeKey(catalogDocsFileKey(configPageUuid, sourceId)),
  };
}

export function makeInMemoryCatalogStoragePort(): CatalogStoragePort {
  const store = new Map<string, string>();
  return {
    async readText(key: string): Promise<string | null> {
      return store.get(key) ?? null;
    },
    async writeText(key: string, content: string): Promise<void> {
      store.set(key, content);
    },
    async remove(key: string): Promise<void> {
      store.delete(key);
    },
  };
}

export interface IndexedDbCatalogStorageOptions {
  readonly dbName?: string;
  readonly storeName?: string;
  readonly indexedDB?: IDBFactory | undefined;
}

const DEFAULT_IDB_NAME = 'logseq-folio-catalog-v1';
const DEFAULT_IDB_STORE = 'kv';

export function makeIndexedDbCatalogStoragePort(
  options: IndexedDbCatalogStorageOptions = {},
): CatalogStoragePort {
  const dbName = options.dbName ?? DEFAULT_IDB_NAME;
  const storeName = options.storeName ?? DEFAULT_IDB_STORE;
  let dbPromise: Promise<IDBDatabase> | null = null;

  const openDb = (): Promise<IDBDatabase> => {
    if (dbPromise !== null) {
      return dbPromise;
    }
    const factory =
      'indexedDB' in options ? options.indexedDB : globalThis.indexedDB;
    if (!factory || typeof factory.open !== 'function') {
      return Promise.reject(new Error('IndexedDB is not available'));
    }
    let currentPromise: Promise<IDBDatabase> | null = null;
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest;
      try {
        request = factory.open(dbName, 1);
      } catch (error) {
        reject(error);
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName);
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onclose = () => {
          if (dbPromise === currentPromise) {
            dbPromise = null;
          }
        };
        db.onversionchange = () => {
          db.close();
          if (dbPromise === currentPromise) {
            dbPromise = null;
          }
        };
        resolve(db);
      };
      request.onerror = () => {
        reject(request.error ?? new Error('Failed to open IndexedDB'));
      };
      request.onblocked = () => {
        reject(new Error('IndexedDB open blocked'));
      };
    });
    currentPromise = pending.catch((error: unknown) => {
      if (dbPromise === currentPromise) {
        dbPromise = null;
      }
      throw error;
    });
    dbPromise = currentPromise;
    return currentPromise;
  };

  return {
    async readText(key: string): Promise<string | null> {
      const db = await openDb();
      return await new Promise<string | null>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const request = store.get(key);
        request.onsuccess = () => {
          const result: unknown = request.result;
          resolve(typeof result === 'string' ? result : null);
        };
        request.onerror = () => {
          reject(request.error ?? new Error('IndexedDB read failed'));
        };
      });
    },
    async writeText(key: string, content: string): Promise<void> {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        store.put(content, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'));
      });
    },
    async remove(key: string): Promise<void> {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        store.delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB remove failed'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB remove aborted'));
      });
    },
  };
}

export function makeFallbackCatalogStoragePort(
  ports: readonly [CatalogStoragePort, ...CatalogStoragePort[]],
): CatalogStoragePort {
  let activeIndex = 0;

  const runWithFallback = async <A>(
    op: (port: CatalogStoragePort) => Promise<A>,
  ): Promise<A> => {
    let lastError: unknown;
    while (activeIndex < ports.length) {
      const current = ports[activeIndex];
      if (!current) {
        break;
      }
      try {
        return await op(current);
      } catch (error) {
        lastError = error;
        if (activeIndex + 1 >= ports.length) {
          throw error;
        }
        activeIndex += 1;
      }
    }
    throw lastError ?? new Error('No catalog storage backend available');
  };

  return {
    readText: (key) => runWithFallback((port) => port.readText(key)),
    writeText: (key, content) => runWithFallback((port) => port.writeText(key, content)),
    remove: (key) => runWithFallback((port) => port.remove(key)),
  };
}

export function makeCatalogStorageFromPort(port: CatalogStoragePort): CatalogStorageShape {
  return buildCatalogStorageShape(port);
}

export function makeDefaultCatalogStorage(
  options?: IndexedDbCatalogStorageOptions,
): CatalogStorageShape {
  const candidates: CatalogStoragePort[] = [];
  const idbFactory =
    options && 'indexedDB' in options ? options.indexedDB : globalThis.indexedDB;
  if (idbFactory && typeof idbFactory.open === 'function') {
    candidates.push(makeIndexedDbCatalogStoragePort(options));
  }
  candidates.push(makeInMemoryCatalogStoragePort());
  const [first, ...rest] = candidates;
  return buildCatalogStorageShape(makeFallbackCatalogStoragePort([first!, ...rest]));
}

export class CatalogStorage extends Context.Service<CatalogStorage, CatalogStorageShape>()(
  '@logseq-folio/CatalogStorage',
) {
  static readonly layerFromPort = (port: CatalogStoragePort): Layer.Layer<CatalogStorage> =>
    Layer.sync(CatalogStorage, () => makeCatalogStorageFromPort(port));

  static readonly layerDefault = (
    options?: IndexedDbCatalogStorageOptions,
  ): Layer.Layer<CatalogStorage> =>
    Layer.sync(CatalogStorage, () => makeDefaultCatalogStorage(options));
}
