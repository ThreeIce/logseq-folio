import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import {
  applyCatalogPatch,
  setCatalogFreshness,
} from '../../catalog/catalog-reducer';
import { computeTokenFingerprint, type CatalogStorageShape } from '../../catalog/storage';
import type { CatalogEntry, CatalogFreshnessState } from '../../catalog/types';
import type { UserFacingError } from '../../domain/types';
import {
  SourceAuthError,
  type CatalogDriverHost,
  type DriverColdStartParams,
  type DriverIncrementalRefreshParams,
  type DriverIngestSyncParams,
  type DriverRebuildFullParams,
  type SourceCatalogDriver,
  type SourceCollectionOption,
  type SourceCredentials,
  type SourceError,
} from '../types';
import { buildCollectionTree, type ZoteroCollectionTree } from './collections';
import { ZOTERO_SOURCE_ID } from './errors';
import type { RawZoteroCollection, RawZoteroItem, ZoteroHttpClient } from './http-client';
import {
  ensureUserId,
  extractRawCollectionKeys,
  type ZoteroSyncCatalogPayload,
} from './hydrator';
import {
  extractZoteroCollections,
  getZoteroItemKey,
  isZoteroTrashed,
  parseZoteroDocument,
} from './parser';

export type { ZoteroSyncCatalogPayload };

export type ZoteroCatalogClient = Pick<
  ZoteroHttpClient,
  'getCurrentKey' | 'listCollections' | 'listTopItems' | 'getDeleted'
>;

export interface ZoteroCollectionsCacheV2 {
  readonly version: 2;
  readonly tokenFingerprint: string;
  readonly collections: readonly RawZoteroCollection[];
  readonly collectionsVersion?: number | null;
  readonly rawCollectionKeysByDocId?: Readonly<Record<string, readonly string[]>>;
}

export function catalogCollectionsFileKey(configPageUuid: string): string {
  return `catalog-collections-v2-zotero-${configPageUuid}.json`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseCollectionsCache(raw: unknown): ZoteroCollectionsCacheV2 | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  if (raw.version !== 2) {
    return null;
  }
  if (typeof raw.tokenFingerprint !== 'string' || raw.tokenFingerprint.trim().length === 0) {
    return null;
  }
  if (!Array.isArray(raw.collections)) {
    return null;
  }
  const collectionsVersion =
    typeof raw.collectionsVersion === 'number' && Number.isFinite(raw.collectionsVersion)
      ? raw.collectionsVersion
      : null;
  let rawCollectionKeysByDocId: Record<string, readonly string[]> | undefined;
  if (isPlainObject(raw.rawCollectionKeysByDocId)) {
    const parsedMap: Record<string, readonly string[]> = {};
    for (const [docId, value] of Object.entries(raw.rawCollectionKeysByDocId)) {
      if (Array.isArray(value) && value.every((item): item is string => typeof item === 'string')) {
        parsedMap[docId] = value;
      }
    }
    rawCollectionKeysByDocId = parsedMap;
  }
  return {
    version: 2,
    tokenFingerprint: raw.tokenFingerprint,
    collections: raw.collections as readonly RawZoteroCollection[],
    collectionsVersion,
    ...(rawCollectionKeysByDocId !== undefined ? { rawCollectionKeysByDocId } : {}),
  };
}

function isZoteroSyncCatalogPayload(payload: unknown): payload is ZoteroSyncCatalogPayload {
  if (!isPlainObject(payload)) {
    return false;
  }
  return (
    typeof payload.isFull === 'boolean' &&
    typeof payload.libraryVersion === 'number' &&
    Number.isFinite(payload.libraryVersion) &&
    Array.isArray(payload.topItems)
  );
}

function parseTimestampMs(primary: string, fallback: string | null): number {
  const parsedPrimary = Date.parse(primary);
  if (Number.isFinite(parsedPrimary)) {
    return parsedPrimary;
  }
  if (fallback !== null) {
    const parsedFallback = Date.parse(fallback);
    if (Number.isFinite(parsedFallback)) {
      return parsedFallback;
    }
  }
  return 0;
}

function pickMinVersion(
  candidates: readonly (number | null | undefined)[],
  fallback: number,
): number {
  let min: number | null = null;
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      min = min === null ? value : Math.min(min, value);
    }
  }
  return min ?? fallback;
}

function stringArraysEqual(a: readonly string[] | undefined, b: readonly string[]): boolean {
  const left = a ?? [];
  if (left.length !== b.length) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

export function toZoteroCatalogEntry(
  rawItem: RawZoteroItem,
  collectionTree?: ZoteroCollectionTree,
): CatalogEntry | null {
  if (isZoteroTrashed(rawItem)) {
    return null;
  }
  const doc = parseZoteroDocument(rawItem, collectionTree);
  if (doc === null) {
    return null;
  }
  const collections = (doc.collections ?? []).map((term) => term.segments.join(' / '));
  return {
    sourceId: ZOTERO_SOURCE_ID,
    remoteDocId: doc.remoteDocId,
    title: doc.title,
    authors: doc.authors,
    publication: doc.publication,
    sourceUrl: doc.sourceUrl,
    readerUrl: null,
    sourceItemUrl: doc.sourceItemUrl,
    tags: doc.tags,
    collections,
    doi: doc.doi ?? null,
    isbn: doc.isbn ?? null,
    citationKey: doc.citationKey ?? null,
    category: doc.category,
    location: null,
    hasHighlight: false,
    hasDocumentNote: false,
    savedAt: doc.savedAt,
    updatedAt: doc.updatedAt,
    sortTimestampMs: parseTimestampMs(doc.updatedAt, doc.savedAt),
  };
}

export class ZoteroCatalogDriver implements SourceCatalogDriver {
  readonly sourceId = ZOTERO_SOURCE_ID;
  private readonly client: ZoteroCatalogClient;
  private readonly storage: CatalogStorageShape;

  private collectionsLoaded = false;
  private collectionsCache: ZoteroCollectionsCacheV2 | null = null;
  private collectionTree: ZoteroCollectionTree | null = null;
  private trackedConfigPageUuid: string | null = null;
  private lastTokenFingerprint = '';
  private rawCollectionKeysComplete = false;
  private readonly rawCollectionKeysByDocId = new Map<string, readonly string[]>();

  constructor(client: ZoteroCatalogClient, storage: CatalogStorageShape) {
    this.client = client;
    this.storage = storage;
  }

  getCachedCollections(): readonly RawZoteroCollection[] | null {
    return this.collectionsCache?.collections ?? null;
  }

  updateCachedCollections(
    collections: readonly RawZoteroCollection[],
    libraryVersion?: number | null,
  ): Effect.Effect<void> {
    return Effect.sync(() => {
      const tokenFingerprint =
        this.collectionsCache?.tokenFingerprint || this.lastTokenFingerprint;
      const resolvedVersion =
        libraryVersion !== undefined
          ? libraryVersion
          : (this.collectionsCache?.collectionsVersion ?? null);
      this.collectionsCache = {
        version: 2,
        tokenFingerprint,
        collections,
        collectionsVersion: resolvedVersion,
        ...(this.rawCollectionKeysComplete
          ? { rawCollectionKeysByDocId: this.snapshotRawCollectionKeys() }
          : {}),
      };
      this.collectionTree = buildCollectionTree(collections);
      this.collectionsLoaded = true;
    });
  }

  getKnownCollectionDocKeys(targetCollectionKeys?: ReadonlySet<string>): readonly string[] | null {
    if (!this.rawCollectionKeysComplete) {
      return null;
    }
    const result: string[] = [];
    for (const [docId, keys] of this.rawCollectionKeysByDocId.entries()) {
      if (keys.length === 0) {
        continue;
      }
      if (targetCollectionKeys === undefined || keys.some((key) => targetCollectionKeys.has(key))) {
        result.push(docId);
      }
    }
    return result;
  }

  private snapshotRawCollectionKeys(): Record<string, readonly string[]> {
    const snapshot: Record<string, readonly string[]> = {};
    for (const [docId, keys] of this.rawCollectionKeysByDocId.entries()) {
      snapshot[docId] = keys;
    }
    return snapshot;
  }

  private saveCollections(
    configPageUuid: string | null,
    tokenFingerprint: string,
    collections: readonly RawZoteroCollection[],
    collectionsVersion?: number | null,
  ): Effect.Effect<ZoteroCollectionTree> {
    const tree = buildCollectionTree(collections);
    const resolvedVersion =
      collectionsVersion !== undefined
        ? collectionsVersion
        : (this.collectionsCache?.collectionsVersion ?? null);
    this.collectionsCache = {
      version: 2,
      tokenFingerprint,
      collections,
      collectionsVersion: resolvedVersion,
      ...(this.rawCollectionKeysComplete
        ? { rawCollectionKeysByDocId: this.snapshotRawCollectionKeys() }
        : {}),
    };
    this.collectionTree = tree;
    this.collectionsLoaded = true;
    if (configPageUuid !== null && configPageUuid.trim().length > 0) {
      this.trackedConfigPageUuid = configPageUuid;
      if (tokenFingerprint.length > 0) {
        return this.storage
          .writeJson(catalogCollectionsFileKey(configPageUuid), this.collectionsCache)
          .pipe(Effect.ignore, Effect.as(tree));
      }
    }
    return Effect.succeed(tree);
  }

  private persistSidecarIfCached(
    configPageUuid: string | null,
    tokenFingerprint: string,
    collectionsVersion?: number | null,
  ): Effect.Effect<void> {
    if (this.collectionsCache === null) {
      return Effect.void;
    }
    return this.saveCollections(
      configPageUuid,
      tokenFingerprint,
      this.collectionsCache.collections,
      collectionsVersion,
    ).pipe(Effect.asVoid);
  }

  private ensureCollectionsLoaded(
    configPageUuid: string | null,
    expectedFingerprint: string,
  ): Effect.Effect<ZoteroCollectionsCacheV2 | null> {
    return Effect.gen({ self: this }, function* () {
      if (expectedFingerprint.length > 0) {
        this.lastTokenFingerprint = expectedFingerprint;
      }
      const normalizedUuid =
        configPageUuid !== null && configPageUuid.trim().length > 0 ? configPageUuid : null;
      if (normalizedUuid !== null && this.trackedConfigPageUuid !== normalizedUuid) {
        this.collectionsLoaded = false;
        this.collectionsCache = null;
        this.collectionTree = null;
        this.rawCollectionKeysComplete = false;
        this.rawCollectionKeysByDocId.clear();
        this.trackedConfigPageUuid = normalizedUuid;
      }
      if (this.collectionsLoaded) {
        if (
          this.collectionsCache !== null &&
          this.collectionsCache.tokenFingerprint === expectedFingerprint
        ) {
          return this.collectionsCache;
        }
        return null;
      }
      if (normalizedUuid !== null && expectedFingerprint.length > 0) {
        const fileKey = catalogCollectionsFileKey(normalizedUuid);
        const raw = yield* this.storage
          .readJson(fileKey)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        const parsed = parseCollectionsCache(raw);
        if (parsed !== null && parsed.tokenFingerprint === expectedFingerprint) {
          this.collectionsCache = parsed;
          this.collectionTree = buildCollectionTree(parsed.collections);
          this.rawCollectionKeysByDocId.clear();
          if (parsed.rawCollectionKeysByDocId !== undefined) {
            for (const [docId, keys] of Object.entries(parsed.rawCollectionKeysByDocId)) {
              this.rawCollectionKeysByDocId.set(docId, keys);
            }
            this.rawCollectionKeysComplete = true;
          } else {
            this.rawCollectionKeysComplete = false;
          }
        } else {
          if (parsed !== null && parsed.tokenFingerprint !== expectedFingerprint) {
            yield* this.storage.removeKey(fileKey).pipe(Effect.ignore);
          }
          this.collectionsCache = null;
          this.collectionTree = null;
          this.rawCollectionKeysComplete = false;
          this.rawCollectionKeysByDocId.clear();
        }
      } else {
        this.collectionsCache = null;
        this.collectionTree = null;
        this.rawCollectionKeysComplete = false;
        this.rawCollectionKeysByDocId.clear();
      }
      this.collectionsLoaded = true;
      return this.collectionsCache;
    });
  }

  ensureCollectionsLoadedForSync(
    token: string,
    configPageUuid?: string | null,
  ): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const trimmed = token.trim();
      const fp =
        trimmed.length > 0
          ? yield* Effect.promise((signal) =>
              signal.aborted ? Promise.resolve('') : computeTokenFingerprint(trimmed),
            )
          : '';
      const resolvedUuid = configPageUuid ?? this.trackedConfigPageUuid;
      yield* this.ensureCollectionsLoaded(resolvedUuid, fp);
    });
  }

  private refreshEntryCollections(
    docsById: Map<string, CatalogEntry>,
    tree: ZoteroCollectionTree,
  ): void {
    for (const [docId, entry] of docsById.entries()) {
      const rawKeys = this.rawCollectionKeysByDocId.get(docId);
      if (rawKeys === undefined) {
        continue;
      }
      const nextPaths = extractZoteroCollections(rawKeys, tree).collections.map((term) =>
        term.segments.join(' / '),
      );
      if (!stringArraysEqual(entry.collections, nextPaths)) {
        docsById.set(docId, { ...entry, collections: nextPaths });
      }
    }
  }

  private runFullScan(
    host: CatalogDriverHost,
    params: DriverColdStartParams | DriverRebuildFullParams,
    mode: 'cold' | 'rebuild',
  ): Effect.Effect<void> {
    const { token, tokenFingerprint, userId: rawUserId, onAuthError } = params;
    let settled = false;

    const resetToEmpty = () =>
      host
        .updateState((s) =>
          applyCatalogPatch(s, {
            docsById: new Map(),
            completeness: null,
            lastVersion: null,
            freshness: { kind: 'empty' },
          }),
        )
        .pipe(Effect.asVoid);

    const restoreAfterRebuildFailure = (lastError: UserFacingError | null) =>
      host
        .updateState((s) => {
          const nextFreshness: CatalogFreshnessState =
            s.completeness === null
              ? { kind: 'empty' }
              : {
                  kind: 'ready',
                  completeness: s.completeness,
                  loadedCount: s.docsById.size,
                  lastSyncedAt: s.lastSyncedAt,
                  lastError,
                };
          return setCatalogFreshness(s, nextFreshness);
        })
        .pipe(Effect.asVoid);

    return Effect.gen({ self: this }, function* () {
      const initialState = yield* host.getState;
      const configPageUuid = params.configPageUuid ?? initialState.boundConfigPageUuid;

      yield* host.updateState((s) =>
        setCatalogFreshness(
          s,
          mode === 'cold'
            ? {
                kind: 'cold_full_all',
                loadedCount: 0,
                detail: { kind: 'catalog_fetching_all' },
              }
            : {
                kind: 'rebuilding',
                phase: 'all',
                loadedCount: s.docsById.size,
                detail: { kind: 'catalog_rebuilding_all' },
              },
        ),
      );

      const userId = yield* ensureUserId(this.client, { token, userId: rawUserId ?? null });
      const [collectionsRes, topItemsRes] = yield* Effect.all(
        [
          this.client.listCollections(token, userId, {}),
          this.client.listTopItems(token, userId, { includeTrashed: false, itemType: '-note' }),
        ],
        { concurrency: 2 },
      );

      const libraryVersion = pickMinVersion(
        [topItemsRes.libraryVersion, collectionsRes.libraryVersion],
        0,
      );
      const tree = buildCollectionTree(collectionsRes.items);

      const nextDocs = new Map<string, CatalogEntry>();
      this.rawCollectionKeysByDocId.clear();
      for (const rawItem of topItemsRes.items) {
        const entry = toZoteroCatalogEntry(rawItem, tree);
        if (entry !== null) {
          nextDocs.set(entry.remoteDocId, entry);
          this.rawCollectionKeysByDocId.set(entry.remoteDocId, extractRawCollectionKeys(rawItem));
        }
      }
      this.rawCollectionKeysComplete = true;

      yield* this.saveCollections(
        configPageUuid,
        tokenFingerprint,
        collectionsRes.items,
        collectionsRes.libraryVersion ?? libraryVersion,
      );

      const nowMs = yield* Clock.currentTimeMillis;
      const nowIso = new Date(nowMs).toISOString();

      yield* host.updateState((s) =>
        applyCatalogPatch(s, {
          docsById: nextDocs,
          completeness: 'complete',
          lastVersion: libraryVersion,
          lastSyncedAt: nowIso,
          lastRefreshCompletedAtMs: nowMs,
          freshness: {
            kind: 'ready',
            completeness: 'complete',
            loadedCount: nextDocs.size,
            lastSyncedAt: nowIso,
            lastError: null,
          },
        }),
      );

      yield* host.persistDocs;
      settled = true;
    }).pipe(
      Effect.catch((error) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            if (mode === 'cold') {
              yield* resetToEmpty();
            } else {
              const userError = yield* host.toUserFacingError(error, token);
              yield* restoreAfterRebuildFailure(userError);
            }
            settled = true;
            if (error instanceof SourceAuthError) {
              onAuthError?.(error);
            }
          }),
        ),
      ),
      Effect.onInterrupt(() =>
        settled
          ? Effect.void
          : mode === 'cold'
            ? resetToEmpty()
            : restoreAfterRebuildFailure(null),
      ),
    );
  }

  runColdStart(host: CatalogDriverHost, params: DriverColdStartParams): Effect.Effect<void> {
    return this.runFullScan(host, params, 'cold');
  }

  runRebuildFull(host: CatalogDriverHost, params: DriverRebuildFullParams): Effect.Effect<void> {
    return this.runFullScan(host, params, 'rebuild');
  }

  runIncrementalRefresh(
    host: CatalogDriverHost,
    params: DriverIncrementalRefreshParams,
  ): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const initialState = yield* host.getState;
      if (initialState.lastVersion === null) {
        yield* this.runColdStart(host, params);
        return;
      }

      const sinceVersion = initialState.lastVersion;
      const { token, tokenFingerprint, userId: rawUserId, onAuthError } = params;
      const configPageUuid = params.configPageUuid ?? initialState.boundConfigPageUuid;
      let settled = false;

      const restoreReady = (lastError: UserFacingError | null) =>
        host
          .updateState((s) =>
            setCatalogFreshness(s, {
              kind: 'ready',
              completeness: s.completeness ?? 'complete',
              loadedCount: s.docsById.size,
              lastSyncedAt: s.lastSyncedAt,
              lastError,
            }),
          )
          .pipe(Effect.asVoid);

      yield* Effect.gen({ self: this }, function* () {
        yield* host.updateState((s) =>
          setCatalogFreshness(s, {
            kind: 'refreshing_incremental',
            loadedCount: s.docsById.size,
          }),
        );

        const userId = yield* ensureUserId(this.client, { token, userId: rawUserId ?? null });
        const topRes = yield* this.client.listTopItems(token, userId, {
          since: sinceVersion,
          includeTrashed: true,
          itemType: '-note',
        });

        if (topRes.notModified) {
          const nowMs = yield* Clock.currentTimeMillis;
          const nowIso = new Date(nowMs).toISOString();
          yield* host.updateState((s) =>
            applyCatalogPatch(s, {
              lastSyncedAt: nowIso,
              lastRefreshCompletedAtMs: nowMs,
              freshness: {
                kind: 'ready',
                completeness: s.completeness ?? 'complete',
                loadedCount: s.docsById.size,
                lastSyncedAt: nowIso,
                lastError: null,
              },
            }),
          );
          settled = true;
          return;
        }

        const [colDelta, deletedRes] = yield* Effect.all(
          [
            this.client.listCollections(token, userId, { since: sinceVersion }),
            this.client.getDeleted(token, userId, sinceVersion),
          ],
          { concurrency: 2 },
        );

        const didCollectionsChange =
          (!colDelta.notModified && colDelta.items.length > 0) || deletedRes.collections.length > 0;

        const loaded = yield* this.ensureCollectionsLoaded(configPageUuid, tokenFingerprint);
        let tree: ZoteroCollectionTree;
        let fullColVersion: number | null = null;
        let fetchedCollections: readonly RawZoteroCollection[] | null = null;
        if (didCollectionsChange || loaded === null) {
          const fullColRes = yield* this.client.listCollections(token, userId, {});
          fullColVersion = fullColRes.libraryVersion;
          fetchedCollections = fullColRes.items;
          tree = buildCollectionTree(fullColRes.items);
        } else {
          tree = this.collectionTree ?? buildCollectionTree(loaded.collections);
          this.collectionTree = tree;
        }

        const nextVersion = pickMinVersion(
          [
            topRes.libraryVersion,
            colDelta.notModified ? null : colDelta.libraryVersion,
            deletedRes.notModified ? null : deletedRes.libraryVersion,
            fullColVersion,
          ],
          sinceVersion,
        );

        const nowMs = yield* Clock.currentTimeMillis;
        const nowIso = new Date(nowMs).toISOString();

        yield* host.updateState((s) => {
          const nextDocs = new Map(s.docsById);
          for (const deletedId of deletedRes.items) {
            nextDocs.delete(deletedId);
            this.rawCollectionKeysByDocId.delete(deletedId);
          }
          for (const rawItem of topRes.items) {
            const key = getZoteroItemKey(rawItem);
            if (key === null) {
              continue;
            }
            if (isZoteroTrashed(rawItem)) {
              nextDocs.delete(key);
              this.rawCollectionKeysByDocId.delete(key);
              continue;
            }
            const entry = toZoteroCatalogEntry(rawItem, tree);
            if (entry !== null) {
              nextDocs.set(key, entry);
              this.rawCollectionKeysByDocId.set(key, extractRawCollectionKeys(rawItem));
            }
          }
          if (didCollectionsChange) {
            this.refreshEntryCollections(nextDocs, tree);
          }
          return applyCatalogPatch(s, {
            docsById: nextDocs,
            completeness: 'complete',
            lastVersion: nextVersion,
            lastSyncedAt: nowIso,
            lastRefreshCompletedAtMs: nowMs,
            freshness: {
              kind: 'ready',
              completeness: 'complete',
              loadedCount: nextDocs.size,
              lastSyncedAt: nowIso,
              lastError: null,
            },
          });
        });

        if (fetchedCollections !== null) {
          yield* this.saveCollections(
            configPageUuid,
            tokenFingerprint,
            fetchedCollections,
            fullColVersion ?? nextVersion,
          );
        } else {
          yield* this.persistSidecarIfCached(configPageUuid, tokenFingerprint);
        }
        yield* host.persistDocs;
        settled = true;
      }).pipe(
        Effect.catch((error) =>
          Effect.uninterruptible(
            Effect.gen(function* () {
              const userError = yield* host.toUserFacingError(error, token);
              yield* restoreReady(userError);
              settled = true;
              if (error instanceof SourceAuthError) {
                onAuthError?.(error);
              }
            }),
          ),
        ),
        Effect.onInterrupt(() => (settled ? Effect.void : restoreReady(null))),
      );
    });
  }

  ingestFromSync(host: CatalogDriverHost, params: DriverIngestSyncParams): Effect.Effect<void> {
    if (!isZoteroSyncCatalogPayload(params.payload)) {
      return Effect.void;
    }
    const payload = params.payload;

    return Effect.gen({ self: this }, function* () {
      const state = yield* host.getState;
      const configPageUuid = params.configPageUuid ?? state.boundConfigPageUuid;
      const tokenFingerprint = params.tokenFingerprint;

      if (!payload.isFull) {
        yield* this.ensureCollectionsLoaded(configPageUuid, tokenFingerprint);
      }

      let tree: ZoteroCollectionTree | null = null;
      let collectionsToSave: readonly RawZoteroCollection[] | null = null;
      if (payload.collections !== undefined) {
        tree = buildCollectionTree(payload.collections);
        if (payload.isFull || payload.collectionsChanged || this.collectionsCache === null) {
          collectionsToSave = payload.collections;
        }
      } else {
        const loaded = payload.isFull
          ? yield* this.ensureCollectionsLoaded(configPageUuid, tokenFingerprint)
          : this.collectionsCache;
        if (loaded !== null) {
          tree = this.collectionTree ?? buildCollectionTree(loaded.collections);
          this.collectionTree = tree;
        }
      }

      const nowMs = yield* Clock.currentTimeMillis;
      const nowIso = new Date(nowMs).toISOString();
      const scanActive = yield* host.isScanActive;

      if (payload.isFull) {
        const nextDocs = new Map<string, CatalogEntry>();
        this.rawCollectionKeysByDocId.clear();
        for (const rawItem of payload.topItems) {
          const entry = toZoteroCatalogEntry(rawItem, tree ?? undefined);
          if (entry !== null) {
            nextDocs.set(entry.remoteDocId, entry);
            this.rawCollectionKeysByDocId.set(entry.remoteDocId, extractRawCollectionKeys(rawItem));
          }
        }
        this.rawCollectionKeysComplete = true;

        if (collectionsToSave !== null) {
          yield* this.saveCollections(
            configPageUuid,
            tokenFingerprint,
            collectionsToSave,
            payload.libraryVersion,
          );
        }

        yield* host.updateState((s) =>
          applyCatalogPatch(s, {
            docsById: nextDocs,
            completeness: 'complete',
            lastVersion: payload.libraryVersion,
            lastSyncedAt: nowIso,
            lastRefreshCompletedAtMs: nowMs,
            ...(!scanActive
              ? {
                  freshness: {
                    kind: 'ready' as const,
                    completeness: 'complete' as const,
                    loadedCount: nextDocs.size,
                    lastSyncedAt: nowIso,
                    lastError: null,
                  },
                }
              : {}),
          }),
        );
        yield* host.persistDocs;
        return;
      }

      const evictSet = new Set<string>();
      for (const id of payload.evictedDocIds ?? []) {
        evictSet.add(id);
      }
      for (const id of params.evictedDocIds ?? []) {
        evictSet.add(id);
      }

      const updated = yield* host.updateState((s) => {
        if (s.completeness !== 'complete') {
          return s;
        }
        const nextDocs = new Map(s.docsById);
        for (const evictedId of evictSet) {
          nextDocs.delete(evictedId);
          this.rawCollectionKeysByDocId.delete(evictedId);
        }
        for (const rawItem of payload.topItems) {
          const key = getZoteroItemKey(rawItem);
          if (key === null) {
            continue;
          }
          if (isZoteroTrashed(rawItem)) {
            nextDocs.delete(key);
            this.rawCollectionKeysByDocId.delete(key);
            continue;
          }
          const entry = toZoteroCatalogEntry(rawItem, tree ?? undefined);
          if (entry !== null) {
            nextDocs.set(key, entry);
            this.rawCollectionKeysByDocId.set(key, extractRawCollectionKeys(rawItem));
          }
        }
        if (payload.collectionsChanged && tree !== null) {
          this.refreshEntryCollections(nextDocs, tree);
        }
        return applyCatalogPatch(s, {
          docsById: nextDocs,
          lastVersion: payload.libraryVersion,
          lastSyncedAt: nowIso,
          lastRefreshCompletedAtMs: nowMs,
          ...(!scanActive
            ? {
                freshness: {
                  kind: 'ready' as const,
                  completeness: 'complete' as const,
                  loadedCount: nextDocs.size,
                  lastSyncedAt: nowIso,
                  lastError: null,
                },
              }
            : {}),
        });
      });

      if (collectionsToSave !== null) {
        yield* this.saveCollections(
          configPageUuid,
          tokenFingerprint,
          collectionsToSave,
          payload.libraryVersion,
        );
      } else if (updated.completeness === 'complete') {
        yield* this.persistSidecarIfCached(configPageUuid, tokenFingerprint);
      }

      if (updated.completeness === 'complete') {
        yield* host.persistDocs;
      }
    });
  }

  runResumePhase2(): Effect.Effect<void> {
    return Effect.void;
  }

  pruneForOptions(): Effect.Effect<void> {
    return Effect.void;
  }

  expandForOptions(): Effect.Effect<void> {
    return Effect.void;
  }

  onDocEvicted(remoteDocId: string): Effect.Effect<void> {
    return Effect.sync(() => {
      this.rawCollectionKeysByDocId.delete(remoteDocId);
    });
  }

  onCacheReset(): Effect.Effect<void> {
    return Effect.sync(() => {
      this.collectionsLoaded = false;
      this.collectionsCache = null;
      this.collectionTree = null;
      this.rawCollectionKeysComplete = false;
      this.rawCollectionKeysByDocId.clear();
      this.trackedConfigPageUuid = null;
      this.lastTokenFingerprint = '';
    });
  }

  listCollections(
    credentials: SourceCredentials,
    configPageUuid: string | null,
  ): Effect.Effect<readonly SourceCollectionOption[], SourceError> {
    return Effect.gen({ self: this }, function* () {
      const trimmed = credentials.token.trim();
      const fp =
        trimmed.length > 0
          ? yield* Effect.promise((signal) =>
              signal.aborted ? Promise.resolve('') : computeTokenFingerprint(trimmed),
            )
          : '';
      const loaded = yield* this.ensureCollectionsLoaded(configPageUuid, fp);
      if (loaded !== null) {
        const cachedVersion = loaded.collectionsVersion ?? null;
        if (cachedVersion !== null) {
          const userId = yield* ensureUserId(this.client, credentials);
          const delta = yield* this.client.listCollections(credentials.token, userId, {
            since: cachedVersion,
          });
          let changed = !delta.notModified && delta.items.length > 0;
          let latestVersion = delta.libraryVersion;
          if (!delta.notModified && !changed) {
            const deleted = yield* this.client.getDeleted(
              credentials.token,
              userId,
              cachedVersion,
            );
            changed = deleted.collections.length > 0;
            latestVersion = pickMinVersion(
              [delta.libraryVersion, deleted.notModified ? null : deleted.libraryVersion],
              cachedVersion,
            );
          }
          if (changed) {
            const full = yield* this.client.listCollections(credentials.token, userId, {});
            const tree = yield* this.saveCollections(
              configPageUuid,
              fp,
              full.items,
              full.libraryVersion,
            );
            return tree.toCollectionOptions();
          }
          if (!delta.notModified && latestVersion !== null && latestVersion > cachedVersion) {
            const tree = yield* this.saveCollections(
              configPageUuid,
              fp,
              loaded.collections,
              latestVersion,
            );
            return tree.toCollectionOptions();
          }
        }
        const tree = this.collectionTree ?? buildCollectionTree(loaded.collections);
        this.collectionTree = tree;
        return tree.toCollectionOptions();
      }
      const userId = yield* ensureUserId(this.client, credentials);
      const res = yield* this.client.listCollections(credentials.token, userId, {});
      const tree = yield* this.saveCollections(configPageUuid, fp, res.items, res.libraryVersion);
      return tree.toCollectionOptions();
    });
  }
}

export function createZoteroCatalogDriver(
  client: ZoteroCatalogClient,
  storage: CatalogStorageShape,
): ZoteroCatalogDriver {
  return new ZoteroCatalogDriver(client, storage);
}
