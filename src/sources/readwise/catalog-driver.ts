import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import {
  applyCatalogPatch,
  pruneCatalogEntries,
  setCatalogFreshness,
  upsertCatalogEntries,
  type CatalogState,
} from '../../catalog/catalog-reducer';
import { computeTokenFingerprint, type CatalogStorageShape } from '../../catalog/storage';
import type { CatalogEntry, CatalogFreshnessState } from '../../catalog/types';
import type { UserFacingError } from '../../domain/types';
import { redactDescriptor, type ProgressDescriptor } from '../../i18n/descriptors';
import {
  SourceAuthError,
  type CatalogDriverHost,
  type DriverColdStartParams,
  type DriverExpandOptionsParams,
  type DriverIncrementalRefreshParams,
  type DriverIngestSyncParams,
  type DriverRebuildFullParams,
  type DriverResumePhase2Params,
  type SourceCatalogDriver,
  type SourceError,
} from '../types';
import {
  applyDeltaRawItemsToDocsMap,
  buildFullSnapshotFromRawItems,
  getRawUpdatedAt,
  isContiguousWindow,
  isPureFeedCatalogEntry,
  maxIsoTimestamp,
  mergeHighlightsAndNotes,
  minIsoTimestamp,
  rawDocToCatalogEntry,
  updateMaxUpdatedAt,
  type CachedHighlightRecord,
  type CatalogHighlightsCacheV1,
} from './catalog-mapper';
import type { RawReaderItem, ReaderHttpClient, ReaderLocationFilter } from './http-client';
import type { SyncCatalogCoverage } from './hydrator';
import {
  FULL_SCAN_NON_FEED_LOCATIONS,
  createWaitHooks,
  fetchAllListPages,
  fetchItemById,
  subtractSeconds,
} from './list-pager';
import {
  READWISE_READER_SOURCE_ID,
  classifyRawItem,
  normalizeMultilineText,
  readNonEmptyString,
} from './parser';

export type { CachedHighlightRecord, CatalogHighlightsCacheV1 };

export interface ReadwiseSyncCatalogPayload {
  readonly rawItems: readonly RawReaderItem[];
  readonly catalogCoverage: SyncCatalogCoverage;
  readonly updatedAfterUsed?: string | null;
}

export interface HighlightsForImportResult {
  readonly highlightsSyncedThrough: string | null;
  readonly byDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>>;
}

export interface MergeImportDeltaParams {
  readonly token: string;
  readonly rawDoc: RawReaderItem;
  readonly deltaHighlights: readonly RawReaderItem[];
  readonly deltaNotes: readonly RawReaderItem[];
  readonly nextHighlightsWatermark: string | null;
  readonly includePureFeed: boolean;
}

export function catalogHighlightsFileKey(configPageUuid: string): string {
  return `catalog-highlights-v1-${configPageUuid}.json`;
}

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

export const CatalogHighlightsCacheV1Schema = Schema.Struct({
  version: Schema.Literal(1),
  tokenFingerprint: Schema.NonEmptyString,
  highlightsSyncedThrough: Schema.NullOr(Schema.String),
  byDocId: Schema.Record(Schema.String, Schema.Array(CachedHighlightRecordSchema)),
});

const decodeHighlightsCacheOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(CatalogHighlightsCacheV1Schema),
);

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

function buildTokenSecrets(token: string): readonly string[] {
  const trimmed = token.trim();
  const secrets: string[] = [];
  if (token.length > 0) {
    secrets.push(token);
  }
  if (trimmed.length > 0 && trimmed !== token) {
    secrets.push(trimmed);
  }
  return secrets;
}

function isReadwiseSyncCatalogPayload(payload: unknown): payload is ReadwiseSyncCatalogPayload {
  if (typeof payload !== 'object' || payload === null) {
    return false;
  }
  const record = payload as Record<string, unknown>;
  return Array.isArray(record.rawItems) && typeof record.catalogCoverage === 'string';
}

interface Phase2AnnotationScanResult {
  readonly hydratedEntries: readonly CatalogEntry[];
  readonly highlightDocIds: ReadonlySet<string>;
  readonly documentNoteDocIds: ReadonlySet<string>;
  readonly highlightsByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>>;
  readonly maxRemoteUpdatedAt: string | null;
}

interface FullAllScanResult {
  readonly entries: readonly CatalogEntry[];
  readonly highlightsByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>>;
  readonly maxRemoteUpdatedAt: string | null;
}

interface IncrementalDeltaScanResult {
  readonly rawItems: readonly RawReaderItem[];
  readonly updatedAfterUsed: string;
  readonly maxRemoteUpdatedAt: string | null;
}

export class ReadwiseCatalogDriver implements SourceCatalogDriver {
  readonly sourceId = READWISE_READER_SOURCE_ID;
  private readonly client: Pick<ReaderHttpClient, 'listPage'>;
  private readonly storage: CatalogStorageShape;

  private highlightsLoaded = false;
  private highlightsCache: CatalogHighlightsCacheV1 | null = null;

  constructor(
    client: Pick<ReaderHttpClient, 'listPage'>,
    storage: CatalogStorageShape,
  ) {
    this.client = client;
    this.storage = storage;
  }

  onCacheReset(): Effect.Effect<void> {
    return Effect.sync(() => {
      this.highlightsLoaded = false;
      this.highlightsCache = null;
    });
  }

  private persistHighlights(configPageUuid: string | null): Effect.Effect<void> {
    if (configPageUuid === null || this.highlightsCache === null) {
      return Effect.void;
    }
    return this.storage
      .writeText(
        catalogHighlightsFileKey(configPageUuid),
        JSON.stringify(this.highlightsCache),
      )
      .pipe(Effect.ignore);
  }

  private ensureHighlightsLoaded(
    configPageUuid: string | null,
    expectedFingerprint: string,
  ): Effect.Effect<CatalogHighlightsCacheV1 | null> {
    return Effect.gen({ self: this }, function* () {
      if (this.highlightsLoaded) {
        if (this.highlightsCache && this.highlightsCache.tokenFingerprint === expectedFingerprint) {
          return this.highlightsCache;
        }
        return null;
      }
      if (configPageUuid !== null && expectedFingerprint.length > 0) {
        const raw = yield* this.storage
          .readText(catalogHighlightsFileKey(configPageUuid))
          .pipe(Effect.catch(() => Effect.succeed(null)));
        const persisted = raw === null ? null : parseCatalogHighlightsCache(raw);
        if (persisted !== null && persisted.tokenFingerprint === expectedFingerprint) {
          this.highlightsCache = persisted;
        } else {
          this.highlightsCache = null;
        }
      } else {
        this.highlightsCache = null;
      }
      this.highlightsLoaded = true;
      return this.highlightsCache;
    });
  }

  private buildKnownHighlightParentDocMap(): ReadonlyMap<string, string> | undefined {
    if (!this.highlightsLoaded || !this.highlightsCache) {
      return undefined;
    }
    const map = new Map<string, string>();
    for (const [docId, records] of Object.entries(this.highlightsCache.byDocId)) {
      for (const record of records) {
        map.set(record.id, docId);
      }
    }
    return map;
  }

  private scanPhase1Library(params: {
    readonly token: string;
    readonly existingEntries?: ReadonlyMap<string, CatalogEntry>;
    readonly onLocationStart?: (location: ReaderLocationFilter) => Effect.Effect<void>;
    readonly onBatch?: (
      entries: readonly CatalogEntry[],
      location: ReaderLocationFilter,
    ) => Effect.Effect<void>;
    readonly onProgress?: (progress: ProgressDescriptor, location: ReaderLocationFilter) => void;
  }): Effect.Effect<readonly CatalogEntry[], SourceError> {
    return Effect.gen({ self: this }, function* () {
      const collectedById = new Map<string, CatalogEntry>();

      for (const location of FULL_SCAN_NON_FEED_LOCATIONS) {
        if (params.onLocationStart) {
          yield* params.onLocationStart(location);
        }
        yield* fetchAllListPages({
          client: this.client,
          token: params.token,
          baseParams: { location },
          getTotalFetched: () => collectedById.size,
          onProgress: params.onProgress
            ? (detail) => params.onProgress?.(detail, location)
            : undefined,
          onPage: (items) => {
            const batch: CatalogEntry[] = [];
            for (const raw of items) {
              const id = readNonEmptyString(raw.id);
              const existing =
                id !== null ? (collectedById.get(id) ?? params.existingEntries?.get(id)) : undefined;
              const entry = rawDocToCatalogEntry(raw, existing);
              if (entry !== null) {
                collectedById.set(entry.remoteDocId, entry);
                batch.push(entry);
              }
            }
            if (batch.length > 0 && params.onBatch) {
              return params.onBatch(batch, location);
            }
            return undefined;
          },
        });
      }

      return Array.from(collectedById.values());
    });
  }

  private scanPhase2Annotations(params: {
    readonly token: string;
    readonly knownDocIds: ReadonlySet<string>;
    readonly existingEntries?: ReadonlyMap<string, CatalogEntry>;
    readonly existingHighlightsByDocId?: Readonly<Record<string, readonly CachedHighlightRecord[]>>;
    readonly onProgress?: (progress: ProgressDescriptor) => void;
    readonly onHighlightsReady?: (
      highlightsByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>>,
    ) => Effect.Effect<void>;
  }): Effect.Effect<Phase2AnnotationScanResult, SourceError> {
    return Effect.gen({ self: this }, function* () {
      let maxRemoteUpdatedAt: string | null = null;

      const highlightPage = yield* fetchAllListPages({
        client: this.client,
        token: params.token,
        baseParams: { category: 'highlight' },
        onProgress: params.onProgress,
      });
      maxRemoteUpdatedAt = updateMaxUpdatedAt(highlightPage.items, maxRemoteUpdatedAt);

      const initialHighlightsByDocId = mergeHighlightsAndNotes(
        params.existingHighlightsByDocId ?? {},
        highlightPage.items,
      );
      if (params.onHighlightsReady) {
        yield* params.onHighlightsReady(initialHighlightsByDocId);
      }

      const notePage = yield* fetchAllListPages({
        client: this.client,
        token: params.token,
        baseParams: { category: 'note' },
        onProgress: params.onProgress,
      });
      maxRemoteUpdatedAt = updateMaxUpdatedAt(notePage.items, maxRemoteUpdatedAt);

      const highlightsByDocId = mergeHighlightsAndNotes(initialHighlightsByDocId, notePage.items);

      const highlightIds = new Set<string>();
      const highlightDocIds = new Set<string>();
      for (const [docId, records] of Object.entries(highlightsByDocId)) {
        if (records.length > 0) {
          highlightDocIds.add(docId);
          for (const record of records) {
            highlightIds.add(record.id);
          }
        }
      }
      for (const raw of highlightPage.items) {
        if (classifyRawItem(raw) === 'highlight') {
          const id = readNonEmptyString(raw.id);
          if (id !== null) {
            highlightIds.add(id);
          }
        }
      }

      const documentNoteDocIds = new Set<string>();
      for (const raw of notePage.items) {
        if (classifyRawItem(raw) !== 'note') {
          continue;
        }
        const parentId = readNonEmptyString(raw.parent_id);
        if (parentId === null || highlightIds.has(parentId)) {
          continue;
        }
        if (normalizeMultilineText(raw.content).length > 0) {
          documentNoteDocIds.add(parentId);
        }
      }

      const missingDocIds = new Set<string>();
      for (const docId of highlightDocIds) {
        if (!params.knownDocIds.has(docId)) {
          missingDocIds.add(docId);
        }
      }
      for (const docId of documentNoteDocIds) {
        if (!params.knownDocIds.has(docId)) {
          missingDocIds.add(docId);
        }
      }

      const hydratedById = new Map<string, CatalogEntry>();
      const hydrateHooks = createWaitHooks({ kind: 'hydrate_annotation_parents' }, params.onProgress);
      let hydratedIndex = 0;

      for (const docId of missingDocIds) {
        hydratedIndex += 1;
        params.onProgress?.({
          kind: 'hydrating_annotated_docs',
          current: hydratedIndex,
          total: missingDocIds.size,
        });
        const results = yield* fetchItemById({
          client: this.client,
          token: params.token,
          id: docId,
          hooks: hydrateHooks,
        });
        maxRemoteUpdatedAt = updateMaxUpdatedAt(results, maxRemoteUpdatedAt);

        for (const raw of results) {
          const entry = rawDocToCatalogEntry(raw, params.existingEntries?.get(docId));
          if (entry === null) {
            continue;
          }
          hydratedById.set(entry.remoteDocId, {
            ...entry,
            hasHighlight: entry.hasHighlight || highlightDocIds.has(entry.remoteDocId),
            hasDocumentNote: entry.hasDocumentNote || documentNoteDocIds.has(entry.remoteDocId),
          });
        }
      }

      return {
        hydratedEntries: Array.from(hydratedById.values()),
        highlightDocIds,
        documentNoteDocIds,
        highlightsByDocId,
        maxRemoteUpdatedAt,
      };
    });
  }

  private scanFullAll(params: {
    readonly token: string;
    readonly onBatch?: (entries: readonly CatalogEntry[]) => Effect.Effect<void>;
    readonly onProgress?: (progress: ProgressDescriptor) => void;
  }): Effect.Effect<FullAllScanResult, SourceError> {
    return Effect.gen({ self: this }, function* () {
      const docsById = new Map<string, CatalogEntry>();
      const annotationItems: RawReaderItem[] = [];
      let maxRemoteUpdatedAt: string | null = null;

      yield* fetchAllListPages({
        client: this.client,
        token: params.token,
        baseParams: {},
        getTotalFetched: () => docsById.size,
        onProgress: params.onProgress,
        onPage: (items) => {
          maxRemoteUpdatedAt = updateMaxUpdatedAt(items, maxRemoteUpdatedAt);
          const batch: CatalogEntry[] = [];
          for (const raw of items) {
            const kind = classifyRawItem(raw);
            if (kind === 'doc') {
              const id = readNonEmptyString(raw.id);
              const existing = id !== null ? docsById.get(id) : undefined;
              const entry = rawDocToCatalogEntry(raw, existing);
              if (entry !== null) {
                docsById.set(entry.remoteDocId, entry);
                batch.push(entry);
              }
            } else if (kind === 'highlight' || kind === 'note') {
              annotationItems.push(raw);
            }
          }
          if (batch.length > 0 && params.onBatch) {
            return params.onBatch(batch);
          }
          return undefined;
        },
      });

      const highlightsByDocId = mergeHighlightsAndNotes({}, annotationItems);
      const highlightIds = new Set<string>();
      for (const [docId, records] of Object.entries(highlightsByDocId)) {
        if (records.length > 0) {
          for (const record of records) {
            highlightIds.add(record.id);
          }
          const doc = docsById.get(docId);
          if (doc && !doc.hasHighlight) {
            docsById.set(docId, { ...doc, hasHighlight: true });
          }
        }
      }

      for (const raw of annotationItems) {
        if (classifyRawItem(raw) !== 'note') {
          continue;
        }
        const parentId = readNonEmptyString(raw.parent_id);
        if (parentId === null || highlightIds.has(parentId)) {
          continue;
        }
        if (normalizeMultilineText(raw.content).length > 0) {
          const doc = docsById.get(parentId);
          if (doc && !doc.hasDocumentNote) {
            docsById.set(parentId, { ...doc, hasDocumentNote: true });
          }
        }
      }

      return {
        entries: Array.from(docsById.values()),
        highlightsByDocId,
        maxRemoteUpdatedAt,
      };
    });
  }

  private scanFeedOnly(params: {
    readonly token: string;
    readonly existingEntries?: ReadonlyMap<string, CatalogEntry>;
    readonly onBatch?: (entries: readonly CatalogEntry[]) => Effect.Effect<void>;
    readonly onProgress?: (progress: ProgressDescriptor) => void;
  }): Effect.Effect<readonly CatalogEntry[], SourceError> {
    return Effect.gen({ self: this }, function* () {
      const collectedById = new Map<string, CatalogEntry>();

      yield* fetchAllListPages({
        client: this.client,
        token: params.token,
        baseParams: { location: 'feed' },
        getTotalFetched: () => collectedById.size,
        onProgress: params.onProgress,
        onPage: (items) => {
          const batch: CatalogEntry[] = [];
          for (const raw of items) {
            const id = readNonEmptyString(raw.id);
            const existing =
              id !== null ? (collectedById.get(id) ?? params.existingEntries?.get(id)) : undefined;
            const entry = rawDocToCatalogEntry(raw, existing);
            if (entry !== null) {
              collectedById.set(entry.remoteDocId, entry);
              batch.push(entry);
            }
          }
          if (batch.length > 0 && params.onBatch) {
            return params.onBatch(batch);
          }
          return undefined;
        },
      });

      return Array.from(collectedById.values());
    });
  }

  private scanIncrementalDelta(params: {
    readonly token: string;
    readonly lastUpdatedAfter: string;
    readonly overlapSeconds?: number;
    readonly knownDocIds: ReadonlySet<string>;
    readonly knownHighlightParentDocById?: ReadonlyMap<string, string>;
    readonly onProgress?: (progress: ProgressDescriptor) => void;
  }): Effect.Effect<IncrementalDeltaScanResult, SourceError> {
    return Effect.gen({ self: this }, function* () {
      const updatedAfterUsed = subtractSeconds(
        params.lastUpdatedAfter,
        params.overlapSeconds ?? 60,
      );
      const itemsById = new Map<string, RawReaderItem>();
      const fetchedById = new Set<string>();
      let maxRemoteUpdatedAt: string | null = null;

      const ingest = (items: readonly RawReaderItem[]): void => {
        maxRemoteUpdatedAt = updateMaxUpdatedAt(items, maxRemoteUpdatedAt);
        for (const raw of items) {
          const id = readNonEmptyString(raw.id);
          if (id === null) {
            continue;
          }
          const prev = itemsById.get(id);
          if (!prev) {
            itemsById.set(id, raw);
            continue;
          }
          const nextTs = getRawUpdatedAt(raw);
          const prevTs = getRawUpdatedAt(prev);
          if (nextTs !== null && (prevTs === null || nextTs >= prevTs)) {
            itemsById.set(id, raw);
          }
        }
      };

      yield* fetchAllListPages({
        client: this.client,
        token: params.token,
        baseParams: { updatedAfter: updatedAfterUsed },
        onProgress: params.onProgress,
        onPage: (items) => {
          ingest(items);
        },
      });

      const hydrateHooks = createWaitHooks(
        { kind: 'hydrate_incremental_parents' },
        params.onProgress,
      );

      const fetchParent = (id: string): Effect.Effect<void, SourceError> =>
        Effect.gen({ self: this }, function* () {
          if (fetchedById.has(id) || itemsById.has(id)) {
            return;
          }
          fetchedById.add(id);
          const results = yield* fetchItemById({
            client: this.client,
            token: params.token,
            id,
            hooks: hydrateHooks,
          });
          ingest(results);
        });

      const hop1ParentIds = new Set<string>();
      for (const raw of itemsById.values()) {
        if (classifyRawItem(raw) !== 'note') {
          continue;
        }
        const parentId = readNonEmptyString(raw.parent_id);
        if (parentId === null || itemsById.has(parentId) || params.knownDocIds.has(parentId)) {
          continue;
        }
        const knownParentDocId = params.knownHighlightParentDocById?.get(parentId);
        if (knownParentDocId !== undefined) {
          if (!params.knownDocIds.has(knownParentDocId) && !itemsById.has(knownParentDocId)) {
            hop1ParentIds.add(knownParentDocId);
          }
          continue;
        }
        hop1ParentIds.add(parentId);
      }

      for (const parentId of hop1ParentIds) {
        yield* fetchParent(parentId);
      }

      const hop2DocIds = new Set<string>();
      for (const raw of itemsById.values()) {
        if (classifyRawItem(raw) !== 'highlight') {
          continue;
        }
        const parentId = readNonEmptyString(raw.parent_id);
        if (parentId !== null && !itemsById.has(parentId) && !params.knownDocIds.has(parentId)) {
          hop2DocIds.add(parentId);
        }
      }

      for (const docId of hop2DocIds) {
        yield* fetchParent(docId);
      }

      return {
        rawItems: Array.from(itemsById.values()),
        updatedAfterUsed,
        maxRemoteUpdatedAt,
      };
    });
  }

  private executePhase2Annotations(
    host: CatalogDriverHost,
    token: string,
    fp: string,
    docsWatermark: string,
    highlightsWatermark: string,
    onAuthError?: (error: SourceAuthError) => void,
    onEntered?: () => void,
  ): Effect.Effect<boolean> {
    const secrets = buildTokenSecrets(token);
    let settled = false;

    const restorePhase1Ready = (lastError: UserFacingError | null) =>
      host.updateState((s) =>
        setCatalogFreshness(s, {
          kind: 'ready',
          completeness: 'phase1_library_only',
          loadedCount: s.docsById.size,
          lastSyncedAt: s.lastSyncedAt,
          lastError,
        }),
      );

    return Effect.gen({ self: this }, function* () {
      onEntered?.();
      const state = yield* host.getState;
      yield* host.updateState((s) =>
        setCatalogFreshness(s, {
          kind: 'cold_phase2_annotations',
          loadedCount: s.docsById.size,
          detail: { kind: 'catalog_hydrating_annotations' },
        }),
      );

      const phase2 = yield* this.scanPhase2Annotations({
        token,
        knownDocIds: new Set(state.docsById.keys()),
        existingEntries: state.docsById,
        onHighlightsReady: (highlightsByDocId) =>
          Effect.gen({ self: this }, function* () {
            const currentState = yield* host.getState;
            this.highlightsCache = {
              version: 1,
              tokenFingerprint: fp,
              highlightsSyncedThrough: highlightsWatermark,
              byDocId: highlightsByDocId,
            };
            this.highlightsLoaded = true;
            yield* this.persistHighlights(currentState.boundConfigPageUuid);
          }),
        onProgress: (detail) => {
          host.notifyProgress((s) => ({
            kind: 'cold_phase2_annotations',
            loadedCount: s.docsById.size,
            detail: redactDescriptor(detail, secrets),
          }));
        },
      });

      const nowMs = yield* Clock.currentTimeMillis;
      const nowIso = new Date(nowMs).toISOString();

      const updatedState = yield* host.updateState((s) => {
        const nextDocs = new Map(s.docsById);
        for (const docId of phase2.highlightDocIds) {
          const existing = nextDocs.get(docId);
          if (existing && !existing.hasHighlight) {
            nextDocs.set(docId, { ...existing, hasHighlight: true });
          }
        }
        for (const docId of phase2.documentNoteDocIds) {
          const existing = nextDocs.get(docId);
          if (existing && !existing.hasDocumentNote) {
            nextDocs.set(docId, { ...existing, hasDocumentNote: true });
          }
        }
        for (const hydrated of phase2.hydratedEntries) {
          nextDocs.set(hydrated.remoteDocId, hydrated);
        }
        return applyCatalogPatch(s, {
          docsById: nextDocs,
          completeness: 'complete',
          includesPureFeed: false,
          lastUpdatedAfter: docsWatermark,
          lastSyncedAt: nowIso,
          lastRefreshCompletedAtMs: nowMs,
        });
      });

      this.highlightsCache = {
        version: 1,
        tokenFingerprint: fp,
        highlightsSyncedThrough: highlightsWatermark,
        byDocId: phase2.highlightsByDocId,
      };
      this.highlightsLoaded = true;

      yield* Effect.all(
        [host.persistDocs, this.persistHighlights(updatedState.boundConfigPageUuid)],
        { concurrency: 'unbounded', discard: true },
      );

      yield* host.updateState((s) =>
        setCatalogFreshness(s, {
          kind: 'ready',
          completeness: 'complete',
          loadedCount: s.docsById.size,
          lastSyncedAt: s.lastSyncedAt,
          lastError: null,
        }),
      );
      settled = true;
      return true;
    }).pipe(
      Effect.catch((error) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            const userError = yield* host.toUserFacingError(error, token);
            yield* restorePhase1Ready(userError);
            settled = true;
            if (error instanceof SourceAuthError) {
              onAuthError?.(error);
            }
            return false;
          }),
        ),
      ),
      Effect.onInterrupt(() => (settled ? Effect.void : restorePhase1Ready(null).pipe(Effect.asVoid))),
    );
  }

  runColdStart(host: CatalogDriverHost, params: DriverColdStartParams): Effect.Effect<void> {
    const { token, tokenFingerprint: fp, onAuthError } = params;
    const includePureFeed = params.includePureFeed ?? false;
    const secrets = buildTokenSecrets(token);

    const resetToEmpty = () =>
      host
        .updateState((s) =>
          applyCatalogPatch(s, {
            docsById: new Map(),
            completeness: null,
            freshness: { kind: 'empty' },
          }),
        )
        .pipe(Effect.asVoid);

    if (includePureFeed) {
      let settled = false;
      return Effect.gen({ self: this }, function* () {
        const scanStartedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
        yield* host.updateState((s) =>
          setCatalogFreshness(s, {
            kind: 'cold_full_all',
            loadedCount: 0,
            detail: { kind: 'catalog_fetching_all' },
          }),
        );

        const fullResult = yield* this.scanFullAll({
          token,
          onProgress: (detail) => {
            host.notifyProgress((s) => ({
              kind: 'cold_full_all',
              loadedCount: s.docsById.size,
              detail: redactDescriptor(detail, secrets),
            }));
          },
          onBatch: (batch) =>
            host
              .updateState((s) => {
                const withDocs = upsertCatalogEntries(s, batch);
                const detail: ProgressDescriptor =
                  withDocs.freshness.kind === 'cold_full_all'
                    ? withDocs.freshness.detail
                    : { kind: 'catalog_fetching_all' };
                return setCatalogFreshness(withDocs, {
                  kind: 'cold_full_all',
                  loadedCount: withDocs.docsById.size,
                  detail,
                });
              })
              .pipe(Effect.asVoid),
        });

        const nowMs = yield* Clock.currentTimeMillis;
        const nowIso = new Date(nowMs).toISOString();
        const finalDocs = new Map<string, CatalogEntry>();
        for (const entry of fullResult.entries) {
          finalDocs.set(entry.remoteDocId, entry);
        }

        const updatedState = yield* host.updateState((s) =>
          applyCatalogPatch(s, {
            docsById: finalDocs,
            completeness: 'complete',
            includesPureFeed: true,
            lastUpdatedAfter: scanStartedAt,
            lastSyncedAt: nowIso,
            lastRefreshCompletedAtMs: nowMs,
          }),
        );

        this.highlightsCache = {
          version: 1,
          tokenFingerprint: fp,
          highlightsSyncedThrough: scanStartedAt,
          byDocId: fullResult.highlightsByDocId,
        };
        this.highlightsLoaded = true;

        yield* Effect.all(
          [host.persistDocs, this.persistHighlights(updatedState.boundConfigPageUuid)],
          { concurrency: 'unbounded', discard: true },
        );

        yield* host.updateState((s) =>
          setCatalogFreshness(s, {
            kind: 'ready',
            completeness: 'complete',
            loadedCount: s.docsById.size,
            lastSyncedAt: s.lastSyncedAt,
            lastError: null,
          }),
        );
        settled = true;
      }).pipe(
        Effect.catch((error) =>
          Effect.uninterruptible(
            Effect.gen(function* () {
              yield* resetToEmpty();
              settled = true;
              if (error instanceof SourceAuthError) {
                onAuthError?.(error);
              }
            }),
          ),
        ),
        Effect.onInterrupt(() => (settled ? Effect.void : resetToEmpty())),
      );
    }

    const restorePhase1Ready = () =>
      host
        .updateState((s) =>
          setCatalogFreshness(s, {
            kind: 'ready',
            completeness: 'phase1_library_only',
            loadedCount: s.docsById.size,
            lastSyncedAt: s.lastSyncedAt,
            lastError: null,
          }),
        )
        .pipe(Effect.asVoid);

    let phase1Committed = false;
    let phase1Settled = false;
    let phase2Entered = false;

    return Effect.gen({ self: this }, function* () {
      const scanStartedAt = new Date(yield* Clock.currentTimeMillis).toISOString();

      const phase1Effect = Effect.gen({ self: this }, function* () {
        yield* host.updateState((s) =>
          setCatalogFreshness(s, {
            kind: 'cold_phase1_library',
            loadedCount: 0,
            currentLocation: 'new',
            detail: { kind: 'catalog_fetching_library' },
          }),
        );

        yield* this.scanPhase1Library({
          token,
          onLocationStart: (location) =>
            host
              .updateState((s) =>
                setCatalogFreshness(s, {
                  kind: 'cold_phase1_library',
                  loadedCount: s.docsById.size,
                  currentLocation: location,
                  detail: { kind: 'catalog_fetching_location', location },
                }),
              )
              .pipe(Effect.asVoid),
          onProgress: (detail, location) => {
            host.notifyProgress((s) => ({
              kind: 'cold_phase1_library',
              loadedCount: s.docsById.size,
              currentLocation: location,
              detail: redactDescriptor(detail, secrets),
            }));
          },
          onBatch: (batch, location) =>
            host
              .updateState((s) => {
                const withDocs = upsertCatalogEntries(s, batch);
                const detail: ProgressDescriptor =
                  withDocs.freshness.kind === 'cold_phase1_library'
                    ? withDocs.freshness.detail
                    : { kind: 'catalog_fetching_location', location };
                return setCatalogFreshness(withDocs, {
                  kind: 'cold_phase1_library',
                  loadedCount: withDocs.docsById.size,
                  currentLocation: location,
                  detail,
                });
              })
              .pipe(Effect.asVoid),
        });

        yield* host.updateState((s) =>
          applyCatalogPatch(s, {
            completeness: 'phase1_library_only',
            includesPureFeed: false,
            lastUpdatedAfter: null,
            lastSyncedAt: scanStartedAt,
          }),
        );
        yield* host.persistDocs;
        phase1Committed = true;
      }).pipe(
        Effect.catch((error) =>
          Effect.uninterruptible(
            Effect.gen(function* () {
              yield* resetToEmpty();
              phase1Settled = true;
              if (error instanceof SourceAuthError) {
                onAuthError?.(error);
              }
            }),
          ),
        ),
        Effect.onInterrupt(() =>
          phase1Committed || phase1Settled ? Effect.void : resetToEmpty(),
        ),
      );

      yield* phase1Effect;
      if (!phase1Committed) {
        return;
      }

      yield* this.executePhase2Annotations(
        host,
        token,
        fp,
        scanStartedAt,
        scanStartedAt,
        onAuthError,
        () => {
          phase2Entered = true;
        },
      );
    }).pipe(
      Effect.onInterrupt(() =>
        phase1Committed && !phase2Entered ? restorePhase1Ready() : Effect.void,
      ),
    );
  }

  runResumePhase2(host: CatalogDriverHost, params: DriverResumePhase2Params): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const state = yield* host.getState;
      const scanStartedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
      const docsWatermark = minIsoTimestamp(state.lastSyncedAt, scanStartedAt) ?? scanStartedAt;

      const phase2Succeeded = yield* this.executePhase2Annotations(
        host,
        params.token,
        params.tokenFingerprint,
        docsWatermark,
        scanStartedAt,
        params.onAuthError,
      );

      if (!phase2Succeeded) {
        return;
      }

      const afterPhase2 = yield* host.getState;
      if (params.includePureFeed && !afterPhase2.includesPureFeed) {
        yield* this.expandForOptions(host, {
          token: params.token,
          tokenFingerprint: params.tokenFingerprint,
          onAuthError: params.onAuthError,
        });
      }
    });
  }

  runIncrementalRefresh(
    host: CatalogDriverHost,
    params: DriverIncrementalRefreshParams,
  ): Effect.Effect<void> {
    const { token, tokenFingerprint: fp, onAuthError } = params;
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

    return Effect.gen({ self: this }, function* () {
      const state = yield* host.getState;
      const currentWatermark = state.lastUpdatedAfter;
      if (currentWatermark === null) {
        return;
      }
      const scanStartedAt = new Date(yield* Clock.currentTimeMillis).toISOString();

      yield* host.updateState((s) =>
        setCatalogFreshness(s, {
          kind: 'refreshing_incremental',
          loadedCount: s.docsById.size,
        }),
      );

      const delta = yield* this.scanIncrementalDelta({
        token,
        lastUpdatedAfter: currentWatermark,
        knownDocIds: new Set(state.docsById.keys()),
        knownHighlightParentDocById: this.buildKnownHighlightParentDocMap(),
      });

      const hasAnnotationItems = delta.rawItems.some((item) => {
        const kind = classifyRawItem(item);
        return kind === 'highlight' || kind === 'note';
      });

      let highlightsPersisted = false;
      let mergedHighlightsByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>> | null =
        this.highlightsCache?.byDocId ?? null;

      if (hasAnnotationItems) {
        const loaded = yield* this.ensureHighlightsLoaded(state.boundConfigPageUuid, fp);
        if (loaded !== null) {
          mergedHighlightsByDocId = mergeHighlightsAndNotes(loaded.byDocId, delta.rawItems);
          const nextHlWatermark = isContiguousWindow(
            delta.updatedAfterUsed,
            loaded.highlightsSyncedThrough,
          )
            ? maxIsoTimestamp(
                loaded.highlightsSyncedThrough,
                maxIsoTimestamp(scanStartedAt, delta.maxRemoteUpdatedAt),
              )
            : loaded.highlightsSyncedThrough;
          this.highlightsCache = {
            version: 1,
            tokenFingerprint: fp,
            highlightsSyncedThrough: nextHlWatermark,
            byDocId: mergedHighlightsByDocId,
          };
          highlightsPersisted = true;
        }
      } else if (
        this.highlightsCache !== null &&
        this.highlightsCache.tokenFingerprint === fp &&
        isContiguousWindow(delta.updatedAfterUsed, this.highlightsCache.highlightsSyncedThrough)
      ) {
        const nextHlWatermark = maxIsoTimestamp(
          this.highlightsCache.highlightsSyncedThrough,
          maxIsoTimestamp(scanStartedAt, delta.maxRemoteUpdatedAt),
        );
        if (nextHlWatermark !== this.highlightsCache.highlightsSyncedThrough) {
          this.highlightsCache = {
            ...this.highlightsCache,
            highlightsSyncedThrough: nextHlWatermark,
          };
          highlightsPersisted = true;
        }
      }

      const nowMs = yield* Clock.currentTimeMillis;
      const nowIso = new Date(nowMs).toISOString();

      const updatedState = yield* host.updateState((s) => {
        const { nextDocs } = applyDeltaRawItemsToDocsMap(
          s.docsById,
          delta.rawItems,
          mergedHighlightsByDocId,
          s.includesPureFeed,
        );
        return applyCatalogPatch(s, {
          docsById: nextDocs,
          lastUpdatedAfter: maxIsoTimestamp(
            s.lastUpdatedAfter,
            maxIsoTimestamp(scanStartedAt, delta.maxRemoteUpdatedAt),
          ),
          lastSyncedAt: nowIso,
          lastRefreshCompletedAtMs: nowMs,
        });
      });

      if (highlightsPersisted) {
        yield* Effect.all(
          [host.persistDocs, this.persistHighlights(updatedState.boundConfigPageUuid)],
          { concurrency: 'unbounded', discard: true },
        );
      } else {
        yield* host.persistDocs;
      }

      yield* restoreReady(null);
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
  }

  pruneForOptions(host: CatalogDriverHost): Effect.Effect<void> {
    return Effect.gen(function* () {
      yield* host.updateState((s) => {
        const { state: pruned } = pruneCatalogEntries(s, isPureFeedCatalogEntry);
        const nextFreshness: CatalogFreshnessState =
          pruned.freshness.kind === 'ready'
            ? { ...pruned.freshness, loadedCount: pruned.docsById.size }
            : pruned.freshness;
        return applyCatalogPatch(pruned, {
          includesPureFeed: false,
          freshness: nextFreshness,
        });
      });
      yield* host.persistDocs;
    });
  }

  expandForOptions(
    host: CatalogDriverHost,
    params: DriverExpandOptionsParams,
  ): Effect.Effect<void> {
    const { token, onAuthError } = params;
    const secrets = buildTokenSecrets(token);
    let settled = false;

    const rollbackAndRestoreReady = (lastError: UserFacingError | null) =>
      host
        .updateState((s) => {
          const { state: pruned } = pruneCatalogEntries(s, isPureFeedCatalogEntry);
          return setCatalogFreshness(pruned, {
            kind: 'ready',
            completeness: pruned.completeness ?? 'complete',
            loadedCount: pruned.docsById.size,
            lastSyncedAt: pruned.lastSyncedAt,
            lastError,
          });
        })
        .pipe(Effect.asVoid);

    return Effect.gen({ self: this }, function* () {
      const state = yield* host.getState;
      yield* host.updateState((s) =>
        setCatalogFreshness(s, {
          kind: 'expanding_feed',
          loadedCount: s.docsById.size,
          detail: { kind: 'catalog_expanding_feed' },
        }),
      );

      yield* this.scanFeedOnly({
        token,
        existingEntries: state.docsById,
        onProgress: (detail) => {
          host.notifyProgress((s) => ({
            kind: 'expanding_feed',
            loadedCount: s.docsById.size,
            detail: redactDescriptor(detail, secrets),
          }));
        },
        onBatch: (batch) =>
          host
            .updateState((s) => {
              const withDocs = upsertCatalogEntries(s, batch);
              const detail: ProgressDescriptor =
                withDocs.freshness.kind === 'expanding_feed'
                  ? withDocs.freshness.detail
                  : { kind: 'catalog_expanding_feed' };
              return setCatalogFreshness(withDocs, {
                kind: 'expanding_feed',
                loadedCount: withDocs.docsById.size,
                detail,
              });
            })
            .pipe(Effect.asVoid),
      });

      const nowIso = new Date(yield* Clock.currentTimeMillis).toISOString();
      yield* host.updateState((s) =>
        applyCatalogPatch(s, {
          includesPureFeed: true,
          lastSyncedAt: nowIso,
        }),
      );
      yield* host.persistDocs;

      yield* host.updateState((s) =>
        setCatalogFreshness(s, {
          kind: 'ready',
          completeness: s.completeness ?? 'complete',
          loadedCount: s.docsById.size,
          lastSyncedAt: s.lastSyncedAt,
          lastError: null,
        }),
      );
      settled = true;
    }).pipe(
      Effect.catch((error) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            const userError = yield* host.toUserFacingError(error, token);
            yield* rollbackAndRestoreReady(userError);
            settled = true;
            if (error instanceof SourceAuthError) {
              onAuthError?.(error);
            }
          }),
        ),
      ),
      Effect.onInterrupt(() => (settled ? Effect.void : rollbackAndRestoreReady(null))),
    );
  }

  runRebuildFull(host: CatalogDriverHost, params: DriverRebuildFullParams): Effect.Effect<void> {
    const { token, tokenFingerprint: fp, onAuthError } = params;
    const includePureFeed = params.includePureFeed ?? false;
    const secrets = buildTokenSecrets(token);
    let settled = false;

    const restoreAfterFailure = (lastError: UserFacingError | null) =>
      host
        .updateState((s) => {
          if (s.completeness !== null) {
            return setCatalogFreshness(s, {
              kind: 'ready',
              completeness: s.completeness,
              loadedCount: s.docsById.size,
              lastSyncedAt: s.lastSyncedAt,
              lastError,
            });
          }
          return setCatalogFreshness(s, { kind: 'empty' });
        })
        .pipe(Effect.asVoid);

    return Effect.gen({ self: this }, function* () {
      const scanStartedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
      const stagingDocs = new Map<string, CatalogEntry>();
      let stagingHighlightsByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>> = {};

      const initialPhase = includePureFeed ? 'all' : 'library';
      yield* host.updateState((s) =>
        setCatalogFreshness(s, {
          kind: 'rebuilding',
          phase: initialPhase,
          loadedCount: 0,
          detail: { kind: 'catalog_rebuilding_all' },
        }),
      );

      if (includePureFeed) {
        const fullResult = yield* this.scanFullAll({
          token,
          onProgress: (detail) => {
            host.notifyProgress(() => ({
              kind: 'rebuilding',
              phase: 'all',
              loadedCount: stagingDocs.size,
              detail: redactDescriptor(detail, secrets),
            }));
          },
          onBatch: (batch) =>
            Effect.gen(function* () {
              for (const entry of batch) {
                stagingDocs.set(entry.remoteDocId, entry);
              }
              yield* host.updateState((s) =>
                setCatalogFreshness(s, {
                  kind: 'rebuilding',
                  phase: 'all',
                  loadedCount: stagingDocs.size,
                  detail:
                    s.freshness.kind === 'rebuilding'
                      ? s.freshness.detail
                      : { kind: 'catalog_rebuilding_all' },
                }),
              );
            }),
        });

        stagingDocs.clear();
        for (const entry of fullResult.entries) {
          stagingDocs.set(entry.remoteDocId, entry);
        }
        stagingHighlightsByDocId = fullResult.highlightsByDocId;
      } else {
        yield* this.scanPhase1Library({
          token,
          onProgress: (detail) => {
            host.notifyProgress(() => ({
              kind: 'rebuilding',
              phase: 'library',
              loadedCount: stagingDocs.size,
              detail: redactDescriptor(detail, secrets),
            }));
          },
          onBatch: (batch) =>
            Effect.gen(function* () {
              for (const entry of batch) {
                stagingDocs.set(entry.remoteDocId, entry);
              }
              yield* host.updateState((s) =>
                setCatalogFreshness(s, {
                  kind: 'rebuilding',
                  phase: 'library',
                  loadedCount: stagingDocs.size,
                  detail:
                    s.freshness.kind === 'rebuilding'
                      ? s.freshness.detail
                      : { kind: 'catalog_rebuilding_library' },
                }),
              );
            }),
        });

        yield* host.updateState((s) =>
          setCatalogFreshness(s, {
            kind: 'rebuilding',
            phase: 'annotations',
            loadedCount: stagingDocs.size,
            detail: { kind: 'catalog_rebuilding_annotations' },
          }),
        );

        const phase2 = yield* this.scanPhase2Annotations({
          token,
          knownDocIds: new Set(stagingDocs.keys()),
          existingEntries: stagingDocs,
          onProgress: (detail) => {
            host.notifyProgress(() => ({
              kind: 'rebuilding',
              phase: 'annotations',
              loadedCount: stagingDocs.size,
              detail: redactDescriptor(detail, secrets),
            }));
          },
        });

        for (const docId of phase2.highlightDocIds) {
          const existing = stagingDocs.get(docId);
          if (existing && !existing.hasHighlight) {
            stagingDocs.set(docId, { ...existing, hasHighlight: true });
          }
        }
        for (const docId of phase2.documentNoteDocIds) {
          const existing = stagingDocs.get(docId);
          if (existing && !existing.hasDocumentNote) {
            stagingDocs.set(docId, { ...existing, hasDocumentNote: true });
          }
        }
        for (const hydrated of phase2.hydratedEntries) {
          stagingDocs.set(hydrated.remoteDocId, hydrated);
        }
        stagingHighlightsByDocId = phase2.highlightsByDocId;
      }

      const nowMs = yield* Clock.currentTimeMillis;
      const nowIso = new Date(nowMs).toISOString();

      const updatedState = yield* host.updateState((s) =>
        applyCatalogPatch(s, {
          tokenFingerprint: fp,
          docsById: stagingDocs,
          completeness: 'complete',
          includesPureFeed: includePureFeed,
          lastUpdatedAfter: scanStartedAt,
          lastSyncedAt: nowIso,
          lastRefreshCompletedAtMs: nowMs,
        }),
      );

      this.highlightsCache = {
        version: 1,
        tokenFingerprint: fp,
        highlightsSyncedThrough: scanStartedAt,
        byDocId: stagingHighlightsByDocId,
      };
      this.highlightsLoaded = true;

      yield* Effect.all(
        [host.persistDocs, this.persistHighlights(updatedState.boundConfigPageUuid)],
        { concurrency: 'unbounded', discard: true },
      );

      yield* host.updateState((s) =>
        setCatalogFreshness(s, {
          kind: 'ready',
          completeness: 'complete',
          loadedCount: s.docsById.size,
          lastSyncedAt: s.lastSyncedAt,
          lastError: null,
        }),
      );
      settled = true;
    }).pipe(
      Effect.catch((error) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            const userError = yield* host.toUserFacingError(error, token);
            yield* restoreAfterFailure(userError);
            settled = true;
            if (error instanceof SourceAuthError) {
              onAuthError?.(error);
            }
          }),
        ),
      ),
      Effect.onInterrupt(() => (settled ? Effect.void : restoreAfterFailure(null))),
    );
  }

  ingestFromSync(host: CatalogDriverHost, params: DriverIngestSyncParams): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      if (!isReadwiseSyncCatalogPayload(params.payload)) {
        return;
      }
      const { rawItems, catalogCoverage: coverage } = params.payload;
      const fp = params.tokenFingerprint;
      const state = yield* host.getState;

      if (coverage === 'partial_highlights_only') {
        const existingHighlights = yield* this.ensureHighlightsLoaded(
          state.boundConfigPageUuid,
          fp,
        );
        const mergedByDocId = mergeHighlightsAndNotes(
          existingHighlights?.byDocId ?? {},
          rawItems,
        );
        this.highlightsCache = {
          version: 1,
          tokenFingerprint: fp,
          highlightsSyncedThrough: maxIsoTimestamp(
            existingHighlights?.highlightsSyncedThrough ?? null,
            params.scanStartedAt,
          ),
          byDocId: mergedByDocId,
        };
        this.highlightsLoaded = true;
        yield* this.persistHighlights(state.boundConfigPageUuid);
        return;
      }

      const includePureFeed = params.includePureFeed ?? false;
      const updatedAfterUsed = params.updatedAfterUsed ?? null;
      const maxRemoteUpdatedAt = params.maxRemoteUpdatedAt ?? null;

      if (coverage === 'full_all') {
        const { docsMap, highlightsByDocId } = buildFullSnapshotFromRawItems(
          rawItems,
          includePureFeed,
        );
        const nowMs = yield* Clock.currentTimeMillis;
        const nowIso = new Date(nowMs).toISOString();
        const scanActive = yield* host.isScanActive;

        const updatedState = yield* host.updateState((s) =>
          applyCatalogPatch(s, {
            docsById: docsMap,
            completeness: 'complete',
            includesPureFeed: includePureFeed,
            lastUpdatedAfter: params.scanStartedAt,
            lastSyncedAt: nowIso,
            lastRefreshCompletedAtMs: nowMs,
            freshness: scanActive
              ? s.freshness
              : {
                  kind: 'ready',
                  completeness: 'complete',
                  loadedCount: docsMap.size,
                  lastSyncedAt: nowIso,
                  lastError: null,
                },
          }),
        );

        this.highlightsCache = {
          version: 1,
          tokenFingerprint: fp,
          highlightsSyncedThrough: params.scanStartedAt,
          byDocId: highlightsByDocId,
        };
        this.highlightsLoaded = true;
        yield* Effect.all(
          [host.persistDocs, this.persistHighlights(updatedState.boundConfigPageUuid)],
          { concurrency: 'unbounded', discard: true },
        );
        return;
      }

      if (coverage === 'full_non_feed_and_annotated') {
        const { docsMap, highlightsByDocId } = buildFullSnapshotFromRawItems(rawItems, false);
        this.highlightsCache = {
          version: 1,
          tokenFingerprint: fp,
          highlightsSyncedThrough: params.scanStartedAt,
          byDocId: highlightsByDocId,
        };
        this.highlightsLoaded = true;

        if (!params.includePureFeed) {
          const nowMs = yield* Clock.currentTimeMillis;
          const nowIso = new Date(nowMs).toISOString();
          const scanActive = yield* host.isScanActive;
          const updatedState = yield* host.updateState((s) =>
            applyCatalogPatch(s, {
              docsById: docsMap,
              completeness: 'complete',
              includesPureFeed: false,
              lastUpdatedAfter: params.scanStartedAt,
              lastSyncedAt: nowIso,
              lastRefreshCompletedAtMs: nowMs,
              freshness: scanActive
                ? s.freshness
                : {
                    kind: 'ready',
                    completeness: 'complete',
                    loadedCount: docsMap.size,
                    lastSyncedAt: nowIso,
                    lastError: null,
                  },
            }),
          );
          yield* Effect.all(
            [host.persistDocs, this.persistHighlights(updatedState.boundConfigPageUuid)],
            { concurrency: 'unbounded', discard: true },
          );
          return;
        }

        if (state.completeness === 'complete') {
          const updatedState = yield* host.updateState((s) => {
            const nextDocs = new Map(s.docsById);
            for (const [docId, entry] of docsMap.entries()) {
              nextDocs.set(docId, entry);
            }
            return applyCatalogPatch(s, {
              docsById: nextDocs,
              freshness:
                s.freshness.kind === 'ready'
                  ? { ...s.freshness, loadedCount: nextDocs.size }
                  : s.freshness,
            });
          });
          yield* Effect.all(
            [host.persistDocs, this.persistHighlights(updatedState.boundConfigPageUuid)],
            { concurrency: 'unbounded', discard: true },
          );
          return;
        }

        yield* this.persistHighlights(state.boundConfigPageUuid);
        return;
      }

      const hasAnnotationItems = rawItems.some((item) => {
        const kind = classifyRawItem(item);
        return kind === 'highlight' || kind === 'note';
      });

      let highlightsChanged = false;
      let mergedHighlightsByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>> | null =
        this.highlightsCache?.byDocId ?? null;

      const existingHighlights = yield* this.ensureHighlightsLoaded(
        state.boundConfigPageUuid,
        fp,
      );

      if (existingHighlights !== null) {
        const contiguousHighlights = isContiguousWindow(
          updatedAfterUsed,
          existingHighlights.highlightsSyncedThrough,
        );
        if (hasAnnotationItems || contiguousHighlights) {
          mergedHighlightsByDocId = hasAnnotationItems
            ? mergeHighlightsAndNotes(existingHighlights.byDocId, rawItems)
            : existingHighlights.byDocId;
          const nextHighlightsWatermark = contiguousHighlights
            ? maxIsoTimestamp(
                existingHighlights.highlightsSyncedThrough,
                maxIsoTimestamp(params.scanStartedAt, maxRemoteUpdatedAt),
              )
            : existingHighlights.highlightsSyncedThrough;
          this.highlightsCache = {
            version: 1,
            tokenFingerprint: fp,
            highlightsSyncedThrough: nextHighlightsWatermark,
            byDocId: mergedHighlightsByDocId,
          };
          highlightsChanged = true;
        }
      }

      let docsChanged = false;
      const latestState = yield* host.getState;
      if (latestState.completeness === 'complete') {
        const nowIso = new Date(yield* Clock.currentTimeMillis).toISOString();
        yield* host.updateState((s) => {
          const { nextDocs } = applyDeltaRawItemsToDocsMap(
            s.docsById,
            rawItems,
            mergedHighlightsByDocId,
            s.includesPureFeed,
          );
          const nextWatermark = isContiguousWindow(updatedAfterUsed, s.lastUpdatedAfter)
            ? maxIsoTimestamp(
                s.lastUpdatedAfter,
                maxIsoTimestamp(params.scanStartedAt, maxRemoteUpdatedAt),
              )
            : s.lastUpdatedAfter;
          return applyCatalogPatch(s, {
            docsById: nextDocs,
            lastUpdatedAfter: nextWatermark,
            lastSyncedAt: nowIso,
            freshness:
              s.freshness.kind === 'ready'
                ? { ...s.freshness, loadedCount: nextDocs.size, lastSyncedAt: nowIso }
                : s.freshness,
          });
        });
        docsChanged = true;
      }

      if (docsChanged && highlightsChanged) {
        yield* Effect.all(
          [host.persistDocs, this.persistHighlights(latestState.boundConfigPageUuid)],
          { concurrency: 'unbounded', discard: true },
        );
      } else if (docsChanged) {
        yield* host.persistDocs;
      } else if (highlightsChanged) {
        yield* this.persistHighlights(latestState.boundConfigPageUuid);
      }
    });
  }

  onDocEvicted(
    remoteDocId: string,
    configPageUuid: string | null,
    tokenFingerprint: string | null,
  ): Effect.Effect<void> {
    return this.evictHighlightsForDoc(remoteDocId, configPageUuid, tokenFingerprint);
  }

  evictHighlightsForDoc(
    remoteDocId: string,
    configPageUuid: string | null,
    tokenFingerprint: string | null,
  ): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      if (!this.highlightsLoaded && configPageUuid !== null && tokenFingerprint) {
        yield* this.ensureHighlightsLoaded(configPageUuid, tokenFingerprint);
      }

      if (
        this.highlightsCache !== null &&
        Object.prototype.hasOwnProperty.call(this.highlightsCache.byDocId, remoteDocId)
      ) {
        const nextByDocId: Record<string, readonly CachedHighlightRecord[]> = {};
        for (const [docId, records] of Object.entries(this.highlightsCache.byDocId)) {
          if (docId !== remoteDocId) {
            nextByDocId[docId] = records;
          }
        }
        this.highlightsCache = {
          ...this.highlightsCache,
          byDocId: nextByDocId,
        };
        yield* this.persistHighlights(configPageUuid);
      }
    });
  }

  getHighlightsForImport(
    token: string,
    configPageUuid: string | null,
  ): Effect.Effect<HighlightsForImportResult> {
    return Effect.gen({ self: this }, function* () {
      const trimmed = token.trim();
      if (trimmed.length === 0) {
        return { highlightsSyncedThrough: null, byDocId: {} };
      }
      const fp = yield* Effect.promise(() => computeTokenFingerprint(trimmed));
      const loaded = yield* this.ensureHighlightsLoaded(configPageUuid, fp);
      if (loaded === null || loaded.tokenFingerprint !== fp) {
        return { highlightsSyncedThrough: null, byDocId: {} };
      }
      return {
        highlightsSyncedThrough: loaded.highlightsSyncedThrough,
        byDocId: loaded.byDocId,
      };
    });
  }

  mergeImportDelta(
    host: CatalogDriverHost | null,
    params: MergeImportDeltaParams,
  ): Effect.Effect<Readonly<Record<string, readonly CachedHighlightRecord[]>>> {
    return Effect.gen({ self: this }, function* () {
      const trimmed = params.token.trim();
      if (trimmed.length === 0) {
        return this.highlightsCache?.byDocId ?? {};
      }
      const fp = yield* Effect.promise(() => computeTokenFingerprint(trimmed));
      const state: CatalogState | null = host ? yield* host.getState : null;
      const configPageUuid = state?.boundConfigPageUuid ?? null;

      const existingHighlights = yield* this.ensureHighlightsLoaded(configPageUuid, fp);
      const baseByDocId = existingHighlights?.byDocId ?? {};
      const mergedByDocId = mergeHighlightsAndNotes(baseByDocId, [
        ...params.deltaHighlights,
        ...params.deltaNotes,
      ]);

      const nextWatermark =
        params.nextHighlightsWatermark !== null
          ? maxIsoTimestamp(
              existingHighlights?.highlightsSyncedThrough ?? null,
              params.nextHighlightsWatermark,
            )
          : (existingHighlights?.highlightsSyncedThrough ?? null);

      this.highlightsCache = {
        version: 1,
        tokenFingerprint: fp,
        highlightsSyncedThrough: nextWatermark,
        byDocId: mergedByDocId,
      };
      this.highlightsLoaded = true;

      let docsUpdated = false;
      if (host !== null && state !== null && state.completeness !== null && state.tokenFingerprint === fp) {
        const rawDocId = readNonEmptyString(params.rawDoc.id);
        const existingDoc = rawDocId !== null ? state.docsById.get(rawDocId) : undefined;
        const entry = rawDocToCatalogEntry(params.rawDoc, existingDoc);
        if (entry !== null) {
          const highlightIds = new Set<string>();
          for (const records of Object.values(mergedByDocId)) {
            for (const record of records) {
              highlightIds.add(record.id);
            }
          }
          const docHasHighlights = (mergedByDocId[entry.remoteDocId]?.length ?? 0) > 0;
          let docHasNote = entry.hasDocumentNote;
          if (!docHasNote) {
            const docMs = Date.parse(entry.updatedAt);
            for (const noteRaw of params.deltaNotes) {
              if (classifyRawItem(noteRaw) !== 'note') continue;
              const parentId = readNonEmptyString(noteRaw.parent_id);
              if (parentId !== entry.remoteDocId || highlightIds.has(parentId)) continue;
              if (normalizeMultilineText(noteRaw.content).length === 0) continue;
              const noteUpdatedAt = getRawUpdatedAt(noteRaw);
              const noteMs = noteUpdatedAt !== null ? Date.parse(noteUpdatedAt) : Number.NaN;
              if (Number.isFinite(noteMs) && Number.isFinite(docMs) && noteMs > docMs) {
                docHasNote = true;
                break;
              }
            }
          }

          const updatedEntry: CatalogEntry = {
            ...entry,
            hasHighlight: docHasHighlights,
            hasDocumentNote: docHasNote,
          };

          yield* host.updateState((s) => {
            const nextDocs = new Map(s.docsById);
            const allowPureFeed = s.includesPureFeed && params.includePureFeed;
            if (!allowPureFeed && isPureFeedCatalogEntry(updatedEntry)) {
              nextDocs.delete(updatedEntry.remoteDocId);
            } else {
              nextDocs.set(updatedEntry.remoteDocId, updatedEntry);
            }
            return applyCatalogPatch(s, {
              docsById: nextDocs,
              freshness:
                s.freshness.kind === 'ready'
                  ? { ...s.freshness, loadedCount: nextDocs.size }
                  : s.freshness,
            });
          });
          docsUpdated = true;
        }
      }

      if (docsUpdated && host !== null) {
        yield* Effect.all([host.persistDocs, this.persistHighlights(configPageUuid)], {
          concurrency: 'unbounded',
          discard: true,
        });
      } else {
        yield* this.persistHighlights(configPageUuid);
      }

      return mergedByDocId;
    });
  }
}

export function createReadwiseCatalogDriver(
  client: Pick<ReaderHttpClient, 'listPage'>,
  storage: CatalogStorageShape,
): ReadwiseCatalogDriver {
  return new ReadwiseCatalogDriver(client, storage);
}
