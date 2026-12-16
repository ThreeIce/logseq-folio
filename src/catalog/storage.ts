import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import type { CatalogDocsCacheV1, CatalogStoragePort } from './types';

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

export const CatalogDocsCacheV1Schema = Schema.Struct({
  version: Schema.Literal(1),
  tokenFingerprint: Schema.NonEmptyString,
  includesPureFeed: Schema.Boolean,
  completeness: Schema.Literals(['phase1_library_only', 'complete']),
  lastUpdatedAfter: Schema.NullOr(Schema.String),
  lastSyncedAt: Schema.NullOr(Schema.String),
  entries: Schema.Array(CatalogEntrySchema),
});

const decodeDocsCacheOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(CatalogDocsCacheV1Schema),
);

export function parseCatalogDocsCache(raw: string): CatalogDocsCacheV1 | null {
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
  readonly readDocs: (
    configPageUuid: string,
  ) => Effect.Effect<CatalogDocsCacheV1 | null, CatalogStorageError>;
  readonly writeDocs: (
    configPageUuid: string,
    cache: CatalogDocsCacheV1,
  ) => Effect.Effect<void, CatalogStorageError>;
  readonly removeDocs: (configPageUuid: string) => Effect.Effect<void, CatalogStorageError>;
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

  return {
    readText,
    writeText,
    removeKey,
    readDocs: (configPageUuid) =>
      Effect.map(readText(catalogDocsFileKey(configPageUuid)), (raw) =>
        raw === null ? null : parseCatalogDocsCache(raw),
      ),
    writeDocs: (configPageUuid, cache) =>
      writeText(catalogDocsFileKey(configPageUuid), JSON.stringify(cache)),
    removeDocs: (configPageUuid) => removeKey(catalogDocsFileKey(configPageUuid)),
  };
}

export function makeCatalogStorageFromPort(port: CatalogStoragePort): CatalogStorageShape {
  return buildCatalogStorageShape(port);
}

export function makeCatalogStorageFromLogseqFileStorage(
  sdk: Pick<ILSPluginUser, 'FileStorage'>,
): CatalogStorageShape {
  const fs = sdk.FileStorage;
  return buildCatalogStorageShape({
    async readText(key: string): Promise<string | null> {
      const exists = await fs.hasItem(key);
      if (!exists) {
        return null;
      }
      const value: unknown = await fs.getItem(key);
      return typeof value === 'string' ? value : null;
    },
    writeText(key: string, content: string): Promise<void> {
      return fs.setItem(key, content);
    },
    async remove(key: string): Promise<void> {
      const exists = await fs.hasItem(key);
      if (!exists) {
        return;
      }
      await fs.removeItem(key);
    },
  });
}

export class CatalogStorage extends Context.Service<CatalogStorage, CatalogStorageShape>()(
  '@logseq-folio/CatalogStorage',
) {
  static readonly layerFromPort = (port: CatalogStoragePort): Layer.Layer<CatalogStorage> =>
    Layer.sync(CatalogStorage, () => makeCatalogStorageFromPort(port));

  static readonly layerFromLogseqFileStorage = (
    sdk: Pick<ILSPluginUser, 'FileStorage'>,
  ): Layer.Layer<CatalogStorage> =>
    Layer.sync(CatalogStorage, () => makeCatalogStorageFromLogseqFileStorage(sdk));
}
