import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import type {
  CachedHighlightRecord,
  CatalogDocsCacheV1,
  CatalogHighlightsCacheV1,
  CatalogStoragePort,
} from './types';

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

export function catalogDocsFileKey(configPageUuid: string): string {
  return `catalog-docs-v1-${configPageUuid}.json`;
}

export function catalogHighlightsFileKey(configPageUuid: string): string {
  return `catalog-highlights-v1-${configPageUuid}.json`;
}

export const CatalogEntrySchema = Schema.Struct({
  remoteDocId: Schema.NonEmptyString,
  title: Schema.String,
  authors: Schema.Array(Schema.String),
  publication: Schema.NullOr(Schema.String),
  sourceUrl: Schema.NullOr(Schema.String),
  readerUrl: Schema.NullOr(Schema.String),
  tags: Schema.Array(Schema.String),
  category: Schema.NullOr(Schema.String),
  location: Schema.NullOr(Schema.String),
  hasHighlight: Schema.Boolean,
  hasDocumentNote: Schema.Boolean,
  savedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  sortTimestampMs: Schema.Finite,
});

export const CachedHighlightRecordSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  parentDocId: Schema.NonEmptyString,
  content: Schema.String,
  notes: Schema.String,
  tags: Schema.Array(Schema.String),
  url: Schema.NullOr(Schema.String),
  locationOffset: Schema.NullOr(Schema.Finite),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

export const CatalogDocsCacheV1Schema = Schema.Struct({
  version: Schema.Literal(1),
  tokenFingerprint: Schema.NonEmptyString,
  includesPureFeed: Schema.Boolean,
  completeness: Schema.Literals(['phase1_library_only', 'complete']),
  lastUpdatedAfter: Schema.NullOr(Schema.String),
  lastSyncedAt: Schema.NullOr(Schema.String),
  entries: Schema.Array(CatalogEntrySchema),
});

export const CatalogHighlightsCacheV1Schema = Schema.Struct({
  version: Schema.Literal(1),
  tokenFingerprint: Schema.NonEmptyString,
  highlightsSyncedThrough: Schema.NullOr(Schema.String),
  byDocId: Schema.Record(Schema.String, Schema.Array(CachedHighlightRecordSchema)),
});

const decodeDocsCacheOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(CatalogDocsCacheV1Schema),
);
const decodeHighlightsCacheOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(CatalogHighlightsCacheV1Schema),
);

export function parseCatalogDocsCache(raw: string): CatalogDocsCacheV1 | null {
  return Option.getOrNull(decodeDocsCacheOption(raw));
}

export function parseCatalogHighlightsCache(raw: string): CatalogHighlightsCacheV1 | null {
  const decoded = Option.getOrNull(decodeHighlightsCacheOption(raw));
  if (decoded === null) {
    return null;
  }
  const byDocId: Record<string, readonly CachedHighlightRecord[]> = { ...decoded.byDocId };
  return {
    ...decoded,
    byDocId,
  };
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
  readonly readDocs: (
    configPageUuid: string,
  ) => Effect.Effect<CatalogDocsCacheV1 | null, CatalogStorageError>;
  readonly writeDocs: (
    configPageUuid: string,
    cache: CatalogDocsCacheV1,
  ) => Effect.Effect<void, CatalogStorageError>;
  readonly removeDocs: (configPageUuid: string) => Effect.Effect<void, CatalogStorageError>;
  readonly readHighlights: (
    configPageUuid: string,
  ) => Effect.Effect<CatalogHighlightsCacheV1 | null, CatalogStorageError>;
  readonly writeHighlights: (
    configPageUuid: string,
    cache: CatalogHighlightsCacheV1,
  ) => Effect.Effect<void, CatalogStorageError>;
  readonly removeHighlights: (
    configPageUuid: string,
  ) => Effect.Effect<void, CatalogStorageError>;
  readonly removeAll: (configPageUuid: string) => Effect.Effect<void, CatalogStorageError>;
}

function makeCatalogStorageFromPort(port: CatalogStoragePort): CatalogStorageShape {
  const lock = makeKeyedSemaphore();

  const readKey = <T>(
    key: string,
    parse: (raw: string) => T | null,
  ): Effect.Effect<T | null, CatalogStorageError> =>
    lock.withKeyLock(
      key,
      Effect.tryPromise({
        try: async () => {
          const raw = await port.readText(key);
          return raw === null ? null : parse(raw);
        },
        catch: (cause) => new CatalogStorageError({ operation: 'read', key, cause }),
      }),
    );

  const writeKey = (key: string, serialized: string): Effect.Effect<void, CatalogStorageError> =>
    lock.withKeyLock(
      key,
      Effect.tryPromise({
        try: () => port.writeText(key, serialized),
        catch: (cause) => new CatalogStorageError({ operation: 'write', key, cause }),
      }),
    );

  const removeKey = (key: string): Effect.Effect<void, CatalogStorageError> =>
    lock.withKeyLock(
      key,
      Effect.tryPromise({
        try: () => port.remove(key),
        catch: (cause) => new CatalogStorageError({ operation: 'remove', key, cause }),
      }),
    );

  return {
    readDocs: (configPageUuid) =>
      readKey(catalogDocsFileKey(configPageUuid), parseCatalogDocsCache),
    writeDocs: (configPageUuid, cache) =>
      writeKey(catalogDocsFileKey(configPageUuid), JSON.stringify(cache)),
    removeDocs: (configPageUuid) => removeKey(catalogDocsFileKey(configPageUuid)),
    readHighlights: (configPageUuid) =>
      readKey(catalogHighlightsFileKey(configPageUuid), parseCatalogHighlightsCache),
    writeHighlights: (configPageUuid, cache) =>
      writeKey(catalogHighlightsFileKey(configPageUuid), JSON.stringify(cache)),
    removeHighlights: (configPageUuid) => removeKey(catalogHighlightsFileKey(configPageUuid)),
    removeAll: (configPageUuid) =>
      Effect.all(
        [
          removeKey(catalogDocsFileKey(configPageUuid)),
          removeKey(catalogHighlightsFileKey(configPageUuid)),
        ],
        { concurrency: 'unbounded', discard: true },
      ),
  };
}

export class CatalogStorage extends Context.Service<CatalogStorage, CatalogStorageShape>()(
  '@logseq-folio/CatalogStorage',
) {
  static readonly layerFromPort = (port: CatalogStoragePort): Layer.Layer<CatalogStorage> =>
    Layer.sync(CatalogStorage, () => makeCatalogStorageFromPort(port));

  static readonly layerFromLogseqFileStorage = (
    sdk: Pick<ILSPluginUser, 'FileStorage'>,
  ): Layer.Layer<CatalogStorage> =>
    Layer.sync(CatalogStorage, () =>
      makeCatalogStorageFromPort(createLogseqFileStorageAdapter(sdk)),
    );
}

export function createLogseqFileStorageAdapter(
  sdk: Pick<ILSPluginUser, 'FileStorage'>,
): CatalogStoragePort {
  const lock = makeKeyedSemaphore();
  const fs = sdk.FileStorage;

  return {
    readText(key: string): Promise<string | null> {
      return Effect.runPromise(
        lock.withKeyLock(
          key,
          Effect.tryPromise(async () => {
            const exists = await fs.hasItem(key);
            if (!exists) {
              return null;
            }
            const value: unknown = await fs.getItem(key);
            return typeof value === 'string' ? value : null;
          }),
        ),
      );
    },
    writeText(key: string, content: string): Promise<void> {
      return Effect.runPromise(
        lock.withKeyLock(
          key,
          Effect.tryPromise(() => fs.setItem(key, content)),
        ),
      );
    },
    remove(key: string): Promise<void> {
      return Effect.runPromise(
        lock.withKeyLock(
          key,
          Effect.tryPromise(async () => {
            const exists = await fs.hasItem(key);
            if (!exists) {
              return;
            }
            await fs.removeItem(key);
          }),
        ),
      );
    },
  };
}

export class CatalogCacheStorage {
  private readonly service: CatalogStorageShape;

  constructor(port: CatalogStoragePort) {
    this.service = makeCatalogStorageFromPort(port);
  }

  readDocs(configPageUuid: string): Promise<CatalogDocsCacheV1 | null> {
    return Effect.runPromise(this.service.readDocs(configPageUuid));
  }

  writeDocs(configPageUuid: string, cache: CatalogDocsCacheV1): Promise<void> {
    return Effect.runPromise(this.service.writeDocs(configPageUuid, cache));
  }

  removeDocs(configPageUuid: string): Promise<void> {
    return Effect.runPromise(this.service.removeDocs(configPageUuid));
  }

  readHighlights(configPageUuid: string): Promise<CatalogHighlightsCacheV1 | null> {
    return Effect.runPromise(this.service.readHighlights(configPageUuid));
  }

  writeHighlights(configPageUuid: string, cache: CatalogHighlightsCacheV1): Promise<void> {
    return Effect.runPromise(this.service.writeHighlights(configPageUuid, cache));
  }

  removeHighlights(configPageUuid: string): Promise<void> {
    return Effect.runPromise(this.service.removeHighlights(configPageUuid));
  }

  removeAll(configPageUuid: string): Promise<void> {
    return Effect.runPromise(this.service.removeAll(configPageUuid));
  }
}
