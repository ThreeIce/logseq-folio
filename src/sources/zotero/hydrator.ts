import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import type { ZoteroAdmissionRules } from '../../config/graph-config';
import type { ZoteroCursorState } from '../../config/local-config';
import { redactError } from '../../dev/redact';
import type {
  RemoteDocBundle,
  RemoteDocumentNote,
  RemoteHighlight,
} from '../../domain/types';
import {
  redactDescriptor,
  type ProgressDescriptor,
  type SourceFetchScope,
} from '../../i18n/descriptors';
import {
  SourceAuthError,
  SourceNotFoundError,
  SourceRateLimitError,
  type SourceBatchDocOutcome,
  type SourceBatchDocsContext,
  type SourceCredentials,
  type SourceError,
  type SourceNotFoundReason,
  type SourceSingleDocContext,
  type SourceSyncBatch,
  type SourceSyncContext,
} from '../types';
import { buildSyncTagSet, evaluateZoteroSyncScope } from './admission';
import { buildCollectionTree, type ZoteroCollectionTree } from './collections';
import {
  buildZoteroTokenSecrets,
  makeZoteroLibraryPermissionDeniedError,
  makeZoteroNotFoundError,
} from './errors';
import {
  ZOTERO_MAX_CONCURRENCY,
  type RawZoteroCollection,
  type RawZoteroItem,
  type ZoteroHttpClient,
  type ZoteroRequestHooks,
} from './http-client';
import {
  canZoteroAttachmentHaveChildren,
  classifyZoteroItem,
  extractZoteroCollections,
  getZoteroItemKey,
  getZoteroParentItemKey,
  isZoteroTrashed,
  parseZoteroAnnotation,
  parseZoteroChildNote,
  parseZoteroDocument,
  sortZoteroAnnotations,
  type ParsedZoteroAnnotation,
} from './parser';

export const ZOTERO_ITEM_KEY_BATCH_SIZE = 50;

export type ZoteroHydratorClient = Pick<
  ZoteroHttpClient,
  'getCurrentKey' | 'listCollections' | 'listItems' | 'getItem' | 'listItemChildren' | 'getDeleted'
> &
  Partial<Pick<ZoteroHttpClient, 'listCollectionTopItems'>>;

export interface ZoteroSyncCatalogPayload {
  readonly isFull: boolean;
  readonly libraryVersion: number;
  readonly topItems: readonly RawZoteroItem[];
  readonly collections?: readonly RawZoteroCollection[];
  readonly collectionsChanged?: boolean;
  readonly evictedDocIds?: readonly string[];
}

export interface ZoteroHydratorHooks {
  readonly getCachedCollections?: () => readonly RawZoteroCollection[] | null;
  readonly getKnownCollectionDocKeys?: (
    targetCollectionKeys: ReadonlySet<string>,
  ) => readonly string[] | null;
  readonly ensureCollectionsLoaded?: () => Effect.Effect<void>;
}

export interface FetchZoteroSyncBatchParams extends ZoteroHydratorHooks {
  readonly client: ZoteroHydratorClient;
  readonly context: SourceSyncContext;
  readonly cursor: ZoteroCursorState;
}

export interface FetchZoteroSingleDocParams {
  readonly client: ZoteroHydratorClient;
  readonly context: SourceSingleDocContext;
  readonly getCachedCollections?: () => readonly RawZoteroCollection[] | null;
  readonly ensureCollectionsLoaded?: () => Effect.Effect<void>;
  readonly onCollectionsRefreshed?: (
    collections: readonly RawZoteroCollection[],
    libraryVersion?: number | null,
  ) => Effect.Effect<void>;
}

export interface FetchZoteroDocsBatchParams {
  readonly client: ZoteroHydratorClient;
  readonly context: SourceBatchDocsContext;
  readonly getCachedCollections?: () => readonly RawZoteroCollection[] | null;
  readonly ensureCollectionsLoaded?: () => Effect.Effect<void>;
  readonly onCollectionsRefreshed?: (
    collections: readonly RawZoteroCollection[],
    libraryVersion?: number | null,
  ) => Effect.Effect<void>;
}

interface AssembledBundleResult {
  readonly bundle: RemoteDocBundle;
  readonly rawCollectionKeys: readonly string[];
}

interface FetchedDocChildrenResult {
  readonly notFound: boolean;
  readonly childNotes: readonly RawZoteroItem[];
  readonly annotations: readonly RawZoteroItem[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readCollectionKey(raw: RawZoteroCollection): string | null {
  const data = isPlainObject(raw.data) ? raw.data : undefined;
  return readNonEmptyString(data?.key) ?? readNonEmptyString(raw.key);
}

function readNumChildren(rawItem: RawZoteroItem): number | null {
  const meta = isPlainObject(rawItem.meta) ? rawItem.meta : undefined;
  const value = meta?.numChildren;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function extractRawCollectionKeys(rawItem: RawZoteroItem): readonly string[] {
  const data = isPlainObject(rawItem.data) ? rawItem.data : undefined;
  return extractZoteroCollections(data?.collections).rawCollectionKeys;
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function chunkKeys(keys: readonly string[], size: number): readonly (readonly string[])[] {
  const unique = Array.from(new Set(keys));
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += size) {
    chunks.push(unique.slice(i, i + size));
  }
  return chunks;
}

function pickMinLibraryVersion(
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

function createRequestHooks(
  scope: SourceFetchScope,
  secrets: readonly string[],
  onProgress?: (progress: ProgressDescriptor) => void,
): ZoteroRequestHooks | undefined {
  if (!onProgress) {
    return undefined;
  }
  let pageCount = 0;
  return {
    onWait: (info) => {
      const waitSeconds = Math.max(1, Math.ceil(info.waitMs / 1000));
      const descriptor: ProgressDescriptor =
        info.reason === 'rate_limit'
          ? { kind: 'wait_rate_limit', scope, waitSeconds }
          : {
              kind: 'wait_retry',
              scope,
              waitSeconds,
              ...(info.detail !== undefined ? { detail: info.detail } : {}),
            };
      onProgress(redactDescriptor(descriptor, secrets));
    },
    onPage: (info) => {
      pageCount += 1;
      onProgress(
        redactDescriptor(
          {
            kind: 'fetched_page',
            scope,
            pageCount,
            pageSize: info.pageSize,
            totalFetched: info.fetched,
          },
          secrets,
        ),
      );
    },
  };
}

function appendToGroup<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) {
    list.push(value);
  } else {
    map.set(key, [value]);
  }
}

function assembleBundle(
  rawDoc: RawZoteroItem,
  rawChildNotes: readonly RawZoteroItem[],
  rawAnnotations: readonly RawZoteroItem[],
  collectionTree: ZoteroCollectionTree,
): AssembledBundleResult | null {
  const doc = parseZoteroDocument(rawDoc, collectionTree);
  if (doc === null) {
    return null;
  }

  const seenNoteIds = new Set<string>();
  const childNotes: { readonly note: RemoteDocumentNote; readonly dateAdded: string }[] = [];
  for (const rawNote of rawChildNotes) {
    if (isZoteroTrashed(rawNote)) {
      continue;
    }
    const parsed = parseZoteroChildNote(rawNote);
    if (parsed === null || seenNoteIds.has(parsed.remoteNoteId)) {
      continue;
    }
    seenNoteIds.add(parsed.remoteNoteId);
    const data = isPlainObject(rawNote.data) ? rawNote.data : undefined;
    const dateAdded = readNonEmptyString(data?.dateAdded) ?? parsed.updatedAt;
    childNotes.push({ note: parsed, dateAdded });
  }
  childNotes.sort(
    (a, b) =>
      compareLex(a.dateAdded, b.dateAdded) ||
      compareLex(a.note.remoteNoteId, b.note.remoteNoteId),
  );

  const parsedAnnotations: ParsedZoteroAnnotation[] = [];
  for (const rawAnnotation of rawAnnotations) {
    if (isZoteroTrashed(rawAnnotation)) {
      continue;
    }
    const parsed = parseZoteroAnnotation(rawAnnotation);
    if (parsed !== null) {
      parsedAnnotations.push(parsed);
    }
  }
  const sortedAnnotations = sortZoteroAnnotations(parsedAnnotations);

  const documentNotes: RemoteDocumentNote[] = childNotes.map((entry) => entry.note);
  const highlights: RemoteHighlight[] = [];
  const seenHighlightIds = new Set<string>();

  for (const entry of sortedAnnotations) {
    if (entry.kind === 'note') {
      if (!seenNoteIds.has(entry.note.remoteNoteId)) {
        seenNoteIds.add(entry.note.remoteNoteId);
        documentNotes.push(entry.note);
      }
    } else if (!seenHighlightIds.has(entry.highlight.remoteHighlightId)) {
      seenHighlightIds.add(entry.highlight.remoteHighlightId);
      highlights.push(entry.highlight);
    }
  }

  return {
    bundle: {
      doc,
      documentNotes,
      highlights,
      isCompleteChildrenSnapshot: true,
    },
    rawCollectionKeys: extractRawCollectionKeys(rawDoc),
  };
}

function batchFetchItemsByKeys(
  client: Pick<ZoteroHttpClient, 'listItems'>,
  apiKey: string,
  userId: string,
  keys: readonly string[],
  includeTrashed: boolean,
  hooks?: ZoteroRequestHooks,
): Effect.Effect<Map<string, RawZoteroItem>, SourceError> {
  const chunks = chunkKeys(keys, ZOTERO_ITEM_KEY_BATCH_SIZE);
  if (chunks.length === 0) {
    return Effect.succeed(new Map());
  }
  return Effect.map(
    Effect.forEach(
      chunks,
      (chunk) =>
        client.listItems(
          apiKey,
          userId,
          { itemKey: chunk, includeTrashed },
          hooks,
        ),
      { concurrency: ZOTERO_MAX_CONCURRENCY },
    ),
    (results) => {
      const map = new Map<string, RawZoteroItem>();
      for (const result of results) {
        for (const item of result.items) {
          const key = getZoteroItemKey(item);
          if (key !== null) {
            map.set(key, item);
          }
        }
      }
      return map;
    },
  );
}

function fetchChildrenForDoc(
  client: Pick<ZoteroHttpClient, 'listItemChildren'>,
  apiKey: string,
  userId: string,
  docItem: RawZoteroItem,
  docKey: string,
  hooks?: ZoteroRequestHooks,
): Effect.Effect<FetchedDocChildrenResult, SourceError> {
  return Effect.gen(function* () {
    const isStandaloneAttachment = classifyZoteroItem(docItem) === 'standalone_attachment';
    if (isStandaloneAttachment && !canZoteroAttachmentHaveChildren(docItem)) {
      return { notFound: false, childNotes: [], annotations: [] };
    }
    if (readNumChildren(docItem) === 0) {
      return { notFound: false, childNotes: [], annotations: [] };
    }

    const directResult = yield* Effect.result(
      client.listItemChildren(apiKey, userId, docKey, { includeTrashed: false }, hooks),
    );
    if (directResult._tag === 'Failure') {
      if (directResult.failure instanceof SourceNotFoundError) {
        return { notFound: true, childNotes: [], annotations: [] };
      }
      return yield* Effect.fail(directResult.failure);
    }

    const childNotes: RawZoteroItem[] = [];
    const annotations: RawZoteroItem[] = [];
    const attachmentKeysToFetch: string[] = [];

    for (const child of directResult.success.items) {
      if (isZoteroTrashed(child)) {
        continue;
      }
      const kind = classifyZoteroItem(child);
      if (kind === 'child_note') {
        childNotes.push(child);
      } else if (kind === 'annotation') {
        annotations.push(child);
      } else if (
        kind === 'child_attachment' &&
        !isStandaloneAttachment &&
        canZoteroAttachmentHaveChildren(child)
      ) {
        const attKey = getZoteroItemKey(child);
        const numChildren = readNumChildren(child);
        if (attKey !== null && numChildren !== 0) {
          attachmentKeysToFetch.push(attKey);
        }
      }
    }

    if (attachmentKeysToFetch.length > 0) {
      const attachmentResults = yield* Effect.forEach(
        attachmentKeysToFetch,
        (attKey) =>
          Effect.gen(function* () {
            const res = yield* Effect.result(
              client.listItemChildren(apiKey, userId, attKey, { includeTrashed: false }, hooks),
            );
            if (res._tag === 'Failure') {
              if (res.failure instanceof SourceNotFoundError) {
                return [] as readonly RawZoteroItem[];
              }
              return yield* Effect.fail(res.failure);
            }
            return res.success.items;
          }),
        { concurrency: ZOTERO_MAX_CONCURRENCY },
      );

      for (const attChildren of attachmentResults) {
        for (const item of attChildren) {
          if (!isZoteroTrashed(item) && classifyZoteroItem(item) === 'annotation') {
            annotations.push(item);
          }
        }
      }
    }

    return { notFound: false, childNotes, annotations };
  });
}

export function ensureUserId(
  client: Pick<ZoteroHttpClient, 'getCurrentKey'>,
  credentials: SourceCredentials,
): Effect.Effect<string, SourceError> {
  const existing = readNonEmptyString(credentials.userId);
  if (existing !== null) {
    return Effect.succeed(existing);
  }
  const secrets = buildZoteroTokenSecrets(credentials.token);
  return Effect.flatMap(client.getCurrentKey(credentials.token), (info) =>
    info.libraryRead
      ? Effect.succeed(info.userId)
      : Effect.fail(makeZoteroLibraryPermissionDeniedError(undefined, secrets)),
  );
}

export function fetchZoteroSyncBatch(
  params: FetchZoteroSyncBatchParams,
): Effect.Effect<SourceSyncBatch, SourceError> {
  const {
    client,
    context,
    cursor,
    getCachedCollections,
    getKnownCollectionDocKeys,
    ensureCollectionsLoaded,
  } = params;
  const apiKey = context.credentials.token;
  const secrets = buildZoteroTokenSecrets(apiKey);
  const rules = context.admissionRules as ZoteroAdmissionRules;
  const syncTagSet = buildSyncTagSet(rules.syncTags);

  return Effect.gen(function* () {
    const scanStartedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    const userId = yield* ensureUserId(client, context.credentials);
    const cursorUserId = readNonEmptyString(cursor.userId);
    const userIdMismatch = cursorUserId !== null && cursorUserId !== userId;
    const isFull = context.isFullRescan || cursor.lastLibraryVersion === null || userIdMismatch;
    const pendingRetryDocIds = userIdMismatch ? [] : cursor.pendingRetryDocIds;
    const retrySet = new Set(pendingRetryDocIds);

    context.onPhaseChange?.('fetching_remote');

    if (isFull) {
      const collectionsHooks = createRequestHooks(
        { kind: 'collections' },
        secrets,
        context.onProgress,
      );
      const itemsHooks = createRequestHooks({ kind: 'full' }, secrets, context.onProgress);

      const [collectionsRes, itemsRes] = yield* Effect.all(
        [
          client.listCollections(apiKey, userId, {}, collectionsHooks),
          client.listItems(apiKey, userId, { includeTrashed: false }, itemsHooks),
        ],
        { concurrency: 2 },
      );

      const libraryVersion = pickMinLibraryVersion(
        [itemsRes.libraryVersion, collectionsRes.libraryVersion],
        0,
      );
      const collectionTree = buildCollectionTree(collectionsRes.items);
      const expandedSyncCollectionKeys = collectionTree.expandCollectionKeys(
        rules.syncCollectionKeys,
      );

      const topDocsByKey = new Map<string, RawZoteroItem>();
      const childNotesByParent = new Map<string, RawZoteroItem[]>();
      const childAttachmentsByParent = new Map<string, string[]>();
      const annotationsByParent = new Map<string, RawZoteroItem[]>();

      for (const item of itemsRes.items) {
        if (isZoteroTrashed(item)) {
          continue;
        }
        const key = getZoteroItemKey(item);
        if (key === null) {
          continue;
        }
        const kind = classifyZoteroItem(item);
        if (kind === 'top_item' || kind === 'standalone_attachment') {
          topDocsByKey.set(key, item);
        } else if (kind === 'child_note') {
          const parentKey = getZoteroParentItemKey(item);
          if (parentKey !== null) {
            appendToGroup(childNotesByParent, parentKey, item);
          }
        } else if (kind === 'child_attachment') {
          const parentKey = getZoteroParentItemKey(item);
          if (parentKey !== null) {
            appendToGroup(childAttachmentsByParent, parentKey, key);
          }
        } else if (kind === 'annotation') {
          const parentKey = getZoteroParentItemKey(item);
          if (parentKey !== null) {
            appendToGroup(annotationsByParent, parentKey, item);
          }
        }
      }

      const bundles: RemoteDocBundle[] = [];
      let skippedByAdmissionCount = 0;

      const admittedDocIds = new Set<string>();
      for (const [docKey, rawDoc] of topDocsByKey.entries()) {
        const childNotes = childNotesByParent.get(docKey) ?? [];
        const annotations: RawZoteroItem[] = [];
        const directAnnotations = annotationsByParent.get(docKey);
        if (directAnnotations) {
          annotations.push(...directAnnotations);
        }
        if (classifyZoteroItem(rawDoc) !== 'standalone_attachment') {
          const attachmentKeys = childAttachmentsByParent.get(docKey) ?? [];
          for (const attKey of attachmentKeys) {
            const attAnnotations = annotationsByParent.get(attKey);
            if (attAnnotations) {
              annotations.push(...attAnnotations);
            }
          }
        }

        const assembled = assembleBundle(rawDoc, childNotes, annotations, collectionTree);
        if (assembled === null) {
          continue;
        }

        const admitted = evaluateZoteroSyncScope({
          bundle: assembled.bundle,
          rules,
          isAnchored: context.anchoredDocIds.has(docKey),
          rawCollectionKeys: assembled.rawCollectionKeys,
          expandedSyncCollectionKeys,
          syncTagSet,
        });
        if (admitted) {
          admittedDocIds.add(docKey);
          bundles.push(assembled.bundle);
        } else {
          skippedByAdmissionCount += 1;
        }
      }

      const clearedRetryDocIds = userIdMismatch
        ? [...cursor.pendingRetryDocIds]
        : pendingRetryDocIds.filter((id) => !admittedDocIds.has(id));

      return {
        bundles,
        scanStartedAt,
        watermark: { kind: 'zotero', libraryVersion, userId },
        fetchedItemCount: itemsRes.items.length,
        hydratedParentCount: 0,
        skippedByAdmissionCount,
        clearedRetryDocIds,
        evictedDocIds: [],
        isFullScan: true,
        catalogPayload: {
          isFull: true,
          libraryVersion,
          topItems: Array.from(topDocsByKey.values()),
          collections: collectionsRes.items,
          collectionsChanged: true,
        } satisfies ZoteroSyncCatalogPayload,
      };
    }

    const sinceVersion = cursor.lastLibraryVersion!;
    const incrementalHooks = createRequestHooks(
      { kind: 'incremental' },
      secrets,
      context.onProgress,
    );
    const itemsRes = yield* client.listItems(
      apiKey,
      userId,
      { since: sinceVersion, includeTrashed: true },
      incrementalHooks,
    );

    if (itemsRes.notModified && pendingRetryDocIds.length === 0) {
      return {
        bundles: [],
        scanStartedAt,
        watermark: { kind: 'zotero', libraryVersion: sinceVersion, userId },
        fetchedItemCount: 0,
        hydratedParentCount: 0,
        skippedByAdmissionCount: 0,
        clearedRetryDocIds: [],
        evictedDocIds: [],
        isFullScan: false,
      };
    }

    if (ensureCollectionsLoaded) {
      yield* ensureCollectionsLoaded();
    }

    const collectionsHooks = createRequestHooks(
      { kind: 'collections' },
      secrets,
      context.onProgress,
    );
    const deletedHooks = createRequestHooks({ kind: 'deleted' }, secrets, context.onProgress);

    const [collectionsDelta, deletedRes] = itemsRes.notModified
      ? [
          {
            notModified: true as const,
            items: [] as readonly RawZoteroCollection[],
            libraryVersion: sinceVersion,
            totalResults: 0,
          },
          {
            notModified: true as const,
            items: [] as readonly string[],
            collections: [] as readonly string[],
            libraryVersion: sinceVersion,
          },
        ]
      : yield* Effect.all(
          [
            client.listCollections(apiKey, userId, { since: sinceVersion }, collectionsHooks),
            client.getDeleted(apiKey, userId, sinceVersion, deletedHooks),
          ],
          { concurrency: 2 },
        );

    const changedCollectionKeys = new Set<string>();
    if (!collectionsDelta.notModified) {
      for (const rawCol of collectionsDelta.items) {
        const key = readCollectionKey(rawCol);
        if (key !== null) {
          changedCollectionKeys.add(key);
        }
      }
    }
    for (const deletedColKey of deletedRes.collections) {
      changedCollectionKeys.add(deletedColKey);
    }

    const didCollectionsChange =
      (!collectionsDelta.notModified && collectionsDelta.items.length > 0) ||
      deletedRes.collections.length > 0;

    let fullCollections: readonly RawZoteroCollection[];
    let fullCollectionsVersion: number | null = null;
    if (didCollectionsChange) {
      const fullColRes = yield* client.listCollections(apiKey, userId, {}, collectionsHooks);
      fullCollections = fullColRes.items;
      fullCollectionsVersion = fullColRes.libraryVersion;
    } else {
      const cached = getCachedCollections?.() ?? null;
      if (cached !== null) {
        fullCollections = cached;
      } else {
        const fullColRes = yield* client.listCollections(apiKey, userId, {}, collectionsHooks);
        fullCollections = fullColRes.items;
        fullCollectionsVersion = fullColRes.libraryVersion;
      }
    }

    const libraryVersion = pickMinLibraryVersion(
      [
        itemsRes.libraryVersion,
        collectionsDelta.notModified ? null : collectionsDelta.libraryVersion,
        deletedRes.notModified ? null : deletedRes.libraryVersion,
        fullCollectionsVersion,
      ],
      sinceVersion,
    );

    const collectionTree = buildCollectionTree(fullCollections);
    const expandedSyncCollectionKeys = collectionTree.expandCollectionKeys(
      rules.syncCollectionKeys,
    );

    const evictedSet = new Set<string>(deletedRes.items);
    const standaloneNoteKeys = new Set<string>();
    const deltaByKey = new Map<string, RawZoteroItem>();
    const affectedDocKeys = new Set<string>();
    const pendingAttachmentKeys = new Set<string>();

    for (const item of itemsRes.items) {
      const key = getZoteroItemKey(item);
      if (key === null) {
        continue;
      }
      deltaByKey.set(key, item);
      const kind = classifyZoteroItem(item);
      const trashed = isZoteroTrashed(item);

      if (kind === 'standalone_note') {
        standaloneNoteKeys.add(key);
        continue;
      }

      if (kind === 'top_item' || kind === 'standalone_attachment') {
        if (trashed) {
          evictedSet.add(key);
        } else {
          affectedDocKeys.add(key);
        }
        continue;
      }

      if (kind === 'child_note' || kind === 'child_attachment') {
        const parentKey = getZoteroParentItemKey(item);
        if (parentKey !== null) {
          affectedDocKeys.add(parentKey);
        }
        continue;
      }

      if (kind === 'annotation') {
        const attKey = getZoteroParentItemKey(item);
        if (attKey !== null) {
          pendingAttachmentKeys.add(attKey);
        }
      }
    }

    const missingAttachmentKeys: string[] = [];
    for (const attKey of pendingAttachmentKeys) {
      const att = deltaByKey.get(attKey);
      if (att !== undefined) {
        const parentOfAtt = getZoteroParentItemKey(att);
        if (parentOfAtt !== null) {
          affectedDocKeys.add(parentOfAtt);
        } else if (classifyZoteroItem(att) === 'standalone_attachment' && !isZoteroTrashed(att)) {
          affectedDocKeys.add(attKey);
        }
      } else if (!evictedSet.has(attKey)) {
        missingAttachmentKeys.push(attKey);
      }
    }

    let enteredHydrating = false;
    const enterHydrating = () => {
      if (!enteredHydrating) {
        enteredHydrating = true;
        context.onPhaseChange?.('hydrating_remote');
      }
    };

    if (missingAttachmentKeys.length > 0) {
      enterHydrating();
      const hydrateAttHooks = createRequestHooks(
        { kind: 'hydrate_annotation_parents' },
        secrets,
        context.onProgress,
      );
      const fetchedAttachments = yield* batchFetchItemsByKeys(
        client,
        apiKey,
        userId,
        missingAttachmentKeys,
        true,
        hydrateAttHooks,
      );
      for (const attKey of missingAttachmentKeys) {
        const att = fetchedAttachments.get(attKey);
        if (!att) {
          continue;
        }
        deltaByKey.set(attKey, att);
        const parentOfAtt = getZoteroParentItemKey(att);
        if (parentOfAtt !== null) {
          affectedDocKeys.add(parentOfAtt);
        } else if (classifyZoteroItem(att) === 'standalone_attachment') {
          if (isZoteroTrashed(att)) {
            evictedSet.add(attKey);
          } else {
            affectedDocKeys.add(attKey);
          }
        }
      }
    }

    if (didCollectionsChange) {
      const expandedChanged = collectionTree.expandCollectionKeys(
        Array.from(changedCollectionKeys),
      );
      const targetCollectionKeys = new Set<string>(expandedChanged);
      for (const key of expandedSyncCollectionKeys) {
        targetCollectionKeys.add(key);
      }
      const knownKeys = getKnownCollectionDocKeys
        ? getKnownCollectionDocKeys(targetCollectionKeys)
        : null;
      if (knownKeys !== null) {
        for (const docKey of knownKeys) {
          affectedDocKeys.add(docKey);
        }
      } else if (
        expandedSyncCollectionKeys.size > 0 &&
        client.listCollectionTopItems !== undefined
      ) {
        enterHydrating();
        const fallbackResults = yield* Effect.forEach(
          Array.from(expandedSyncCollectionKeys),
          (colKey) =>
            client.listCollectionTopItems!(
              apiKey,
              userId,
              colKey,
              { includeTrashed: false, itemType: '-note' },
              incrementalHooks,
            ),
          { concurrency: ZOTERO_MAX_CONCURRENCY },
        );
        for (const res of fallbackResults) {
          for (const rawItem of res.items) {
            if (isZoteroTrashed(rawItem)) {
              continue;
            }
            const docKey = getZoteroItemKey(rawItem);
            if (docKey === null) {
              continue;
            }
            const kind = classifyZoteroItem(rawItem);
            if (kind === 'top_item' || kind === 'standalone_attachment') {
              affectedDocKeys.add(docKey);
              if (!deltaByKey.has(docKey)) {
                deltaByKey.set(docKey, rawItem);
              }
            }
          }
        }
      }
      for (const anchoredDocId of context.anchoredDocIds) {
        affectedDocKeys.add(anchoredDocId);
      }
    }

    for (const retryId of pendingRetryDocIds) {
      affectedDocKeys.add(retryId);
    }

    const clearedRetrySet = new Set<string>();
    for (const retryId of pendingRetryDocIds) {
      if (evictedSet.has(retryId) || standaloneNoteKeys.has(retryId)) {
        clearedRetrySet.add(retryId);
      }
    }

    for (const evictedId of evictedSet) {
      affectedDocKeys.delete(evictedId);
    }

    const missingParentKeys: string[] = [];
    for (const docKey of affectedDocKeys) {
      if (!deltaByKey.has(docKey)) {
        missingParentKeys.push(docKey);
      }
    }

    if (affectedDocKeys.size > 0) {
      enterHydrating();
    }

    if (missingParentKeys.length > 0) {
      const hydrateParentsHooks = createRequestHooks(
        { kind: 'hydrate_parents' },
        secrets,
        context.onProgress,
      );
      const fetchedParents = yield* batchFetchItemsByKeys(
        client,
        apiKey,
        userId,
        missingParentKeys,
        true,
        hydrateParentsHooks,
      );
      for (const [key, item] of fetchedParents.entries()) {
        deltaByKey.set(key, item);
      }
    }

    const docsToHydrate: { readonly docKey: string; readonly rawDoc: RawZoteroItem }[] = [];
    for (const docKey of affectedDocKeys) {
      const rawDoc = deltaByKey.get(docKey);
      if (!rawDoc) {
        if (retrySet.has(docKey)) {
          clearedRetrySet.add(docKey);
        }
        continue;
      }
      if (isZoteroTrashed(rawDoc)) {
        evictedSet.add(docKey);
        if (retrySet.has(docKey)) {
          clearedRetrySet.add(docKey);
        }
        continue;
      }
      const kind = classifyZoteroItem(rawDoc);
      if (kind !== 'top_item' && kind !== 'standalone_attachment') {
        if (retrySet.has(docKey)) {
          clearedRetrySet.add(docKey);
        }
        continue;
      }
      docsToHydrate.push({ docKey, rawDoc });
    }

    const hydrateChildrenHooks = createRequestHooks(
      { kind: 'hydrate_children' },
      secrets,
      context.onProgress,
    );
    const hydratedResults = yield* Effect.forEach(
      docsToHydrate,
      ({ docKey, rawDoc }) =>
        Effect.map(
          fetchChildrenForDoc(client, apiKey, userId, rawDoc, docKey, hydrateChildrenHooks),
          (children) => ({ docKey, rawDoc, children }),
        ),
      { concurrency: ZOTERO_MAX_CONCURRENCY },
    );

    const bundles: RemoteDocBundle[] = [];
    const updatedTopItems: RawZoteroItem[] = [];
    let skippedByAdmissionCount = 0;

    for (const { docKey, rawDoc, children } of hydratedResults) {
      if (children.notFound) {
        evictedSet.add(docKey);
        if (retrySet.has(docKey)) {
          clearedRetrySet.add(docKey);
        }
        continue;
      }

      const assembled = assembleBundle(
        rawDoc,
        children.childNotes,
        children.annotations,
        collectionTree,
      );
      if (assembled === null) {
        continue;
      }

      updatedTopItems.push(rawDoc);

      const admitted = evaluateZoteroSyncScope({
        bundle: assembled.bundle,
        rules,
        isAnchored: context.anchoredDocIds.has(docKey),
        rawCollectionKeys: assembled.rawCollectionKeys,
        expandedSyncCollectionKeys,
        syncTagSet,
      });
      if (admitted) {
        bundles.push(assembled.bundle);
      } else {
        skippedByAdmissionCount += 1;
        if (retrySet.has(docKey)) {
          clearedRetrySet.add(docKey);
        }
      }
    }

    const evictedDocIds = Array.from(evictedSet);

    return {
      bundles,
      scanStartedAt,
      watermark: { kind: 'zotero', libraryVersion, userId },
      fetchedItemCount: itemsRes.items.length,
      hydratedParentCount: docsToHydrate.length,
      skippedByAdmissionCount,
      clearedRetryDocIds: Array.from(clearedRetrySet),
      evictedDocIds,
      isFullScan: false,
      catalogPayload: {
        isFull: false,
        libraryVersion,
        topItems: updatedTopItems,
        collections: fullCollections,
        collectionsChanged: didCollectionsChange,
        evictedDocIds,
      } satisfies ZoteroSyncCatalogPayload,
    };
  });
}

export function fetchZoteroSingleDoc(
  params: FetchZoteroSingleDocParams,
): Effect.Effect<RemoteDocBundle, SourceError> {
  const {
    client,
    context,
    getCachedCollections,
    ensureCollectionsLoaded,
    onCollectionsRefreshed,
  } = params;
  const apiKey = context.credentials.token;
  const secrets = buildZoteroTokenSecrets(apiKey);
  const remoteDocId = context.remoteDocId;

  const evictAndFail = (reason: SourceNotFoundReason): Effect.Effect<never, SourceError> =>
    Effect.gen(function* () {
      const gate = context.beforeCommit ? yield* context.beforeCommit : { commit: true };
      if (gate.commit && context.catalogCoordinator) {
        yield* context.catalogCoordinator.evictDoc(remoteDocId).pipe(
          Effect.catchDefect((error) =>
            Effect.sync(() => {
              console.error(
                '[logseq-folio] failed to evict missing zotero doc from catalog cache',
                redactError(error, secrets),
              );
            }),
          ),
        );
      }
      return yield* Effect.fail(makeZoteroNotFoundError(remoteDocId, undefined, secrets, reason));
    });

  return Effect.gen(function* () {
    const userId = yield* ensureUserId(client, context.credentials);
    const fetchHooks = createRequestHooks({ kind: 'fetch_doc' }, secrets, context.onProgress);

    const itemResult = yield* Effect.result(client.getItem(apiKey, userId, remoteDocId, fetchHooks));
    if (itemResult._tag === 'Failure') {
      if (itemResult.failure instanceof SourceNotFoundError) {
        return yield* evictAndFail(itemResult.failure.reason ?? 'not_found');
      }
      return yield* Effect.fail(itemResult.failure);
    }

    const rawDoc = itemResult.success;
    if (isZoteroTrashed(rawDoc)) {
      return yield* evictAndFail('trashed');
    }
    const kind = classifyZoteroItem(rawDoc);
    if (kind === 'child_attachment' || kind === 'child_note' || kind === 'annotation') {
      return yield* evictAndFail('child_item');
    }
    if (kind !== 'top_item' && kind !== 'standalone_attachment') {
      return yield* evictAndFail('unsupported_item_type');
    }

    if (ensureCollectionsLoaded) {
      yield* ensureCollectionsLoaded();
    }
    const cachedCollections = getCachedCollections?.() ?? null;
    const rawDocCollectionKeys = extractRawCollectionKeys(rawDoc);
    const hasUnknownCachedCollection =
      cachedCollections !== null &&
      rawDocCollectionKeys.some(
        (key) => !cachedCollections.some((col) => readCollectionKey(col) === key),
      );
    const childrenHooks = createRequestHooks(
      { kind: 'hydrate_children' },
      secrets,
      context.onProgress,
    );

    const [collections, children] = yield* Effect.all(
      [
        cachedCollections !== null && !hasUnknownCachedCollection
          ? Effect.succeed(cachedCollections)
          : Effect.flatMap(
              client.listCollections(
                apiKey,
                userId,
                {},
                createRequestHooks({ kind: 'collections' }, secrets, context.onProgress),
              ),
              (res) =>
                onCollectionsRefreshed
                  ? onCollectionsRefreshed(res.items, res.libraryVersion).pipe(
                      Effect.as(res.items),
                    )
                  : Effect.succeed(res.items),
            ),
        fetchChildrenForDoc(client, apiKey, userId, rawDoc, remoteDocId, childrenHooks),
      ],
      { concurrency: 2 },
    );

    if (children.notFound) {
      return yield* evictAndFail('not_found');
    }

    const collectionTree = buildCollectionTree(collections);
    const assembled = assembleBundle(
      rawDoc,
      children.childNotes,
      children.annotations,
      collectionTree,
    );
    if (assembled === null) {
      return yield* evictAndFail('unsupported_item_type');
    }

    return assembled.bundle;
  });
}

export function fetchZoteroDocsBatch(
  params: FetchZoteroDocsBatchParams,
): Effect.Effect<ReadonlyMap<string, SourceBatchDocOutcome>, SourceError> {
  const {
    client,
    context,
    getCachedCollections,
    ensureCollectionsLoaded,
    onCollectionsRefreshed,
  } = params;
  const apiKey = context.credentials.token;
  const secrets = buildZoteroTokenSecrets(apiKey);
  const uniqueKeys = Array.from(new Set(context.remoteDocIds));

  return Effect.gen(function* () {
    const outcomes = new Map<string, SourceBatchDocOutcome>();
    if (uniqueKeys.length === 0) {
      return outcomes;
    }

    const userId = yield* ensureUserId(client, context.credentials);
    const fetchHooks = createRequestHooks({ kind: 'fetch_doc' }, secrets, context.onProgress);
    const rawItemsByKey = yield* batchFetchItemsByKeys(
      client,
      apiKey,
      userId,
      uniqueKeys,
      true,
      fetchHooks,
    );

    const validDocs: { readonly docKey: string; readonly rawDoc: RawZoteroItem }[] = [];
    for (const key of uniqueKeys) {
      const rawDoc = rawItemsByKey.get(key);
      if (!rawDoc) {
        outcomes.set(key, {
          kind: 'not_found',
          remoteDocId: key,
          reason: 'not_found',
          message: makeZoteroNotFoundError(key, undefined, secrets, 'not_found').message,
        });
        continue;
      }
      if (isZoteroTrashed(rawDoc)) {
        outcomes.set(key, {
          kind: 'not_found',
          remoteDocId: key,
          reason: 'trashed',
          message: makeZoteroNotFoundError(key, undefined, secrets, 'trashed').message,
        });
        continue;
      }
      const kind = classifyZoteroItem(rawDoc);
      if (kind === 'child_attachment' || kind === 'child_note' || kind === 'annotation') {
        outcomes.set(key, {
          kind: 'not_found',
          remoteDocId: key,
          reason: 'child_item',
          message: makeZoteroNotFoundError(key, undefined, secrets, 'child_item').message,
        });
        continue;
      }
      if (kind !== 'top_item' && kind !== 'standalone_attachment') {
        outcomes.set(key, {
          kind: 'not_found',
          remoteDocId: key,
          reason: 'unsupported_item_type',
          message: makeZoteroNotFoundError(key, undefined, secrets, 'unsupported_item_type')
            .message,
        });
        continue;
      }
      validDocs.push({ docKey: key, rawDoc });
    }

    if (validDocs.length === 0) {
      return outcomes;
    }

    if (ensureCollectionsLoaded) {
      yield* ensureCollectionsLoaded();
    }
    const cachedCollections = getCachedCollections?.() ?? null;
    const knownCollectionKeys = new Set<string>();
    if (cachedCollections !== null) {
      for (const col of cachedCollections) {
        const colKey = readCollectionKey(col);
        if (colKey !== null) {
          knownCollectionKeys.add(colKey);
        }
      }
    }
    const needsCollectionsRefresh =
      cachedCollections === null ||
      validDocs.some(({ rawDoc }) =>
        extractRawCollectionKeys(rawDoc).some((colKey) => !knownCollectionKeys.has(colKey)),
      );

    const childrenHooks = createRequestHooks(
      { kind: 'hydrate_children' },
      secrets,
      context.onProgress,
    );

    const [collections, hydratedEntries] = yield* Effect.all(
      [
        needsCollectionsRefresh
          ? Effect.flatMap(
              client.listCollections(
                apiKey,
                userId,
                {},
                createRequestHooks({ kind: 'collections' }, secrets, context.onProgress),
              ),
              (res) =>
                onCollectionsRefreshed
                  ? onCollectionsRefreshed(res.items, res.libraryVersion).pipe(
                      Effect.as(res.items),
                    )
                  : Effect.succeed(res.items),
            )
          : Effect.succeed(cachedCollections),
        Effect.forEach(
          validDocs,
          ({ docKey, rawDoc }) =>
            Effect.gen(function* () {
              const childResult = yield* Effect.result(
                fetchChildrenForDoc(client, apiKey, userId, rawDoc, docKey, childrenHooks),
              );
              if (childResult._tag === 'Failure') {
                const err = childResult.failure;
                if (err instanceof SourceAuthError || err instanceof SourceRateLimitError) {
                  return yield* Effect.fail(err);
                }
                return { kind: 'error' as const, docKey, error: err };
              }
              return { kind: 'ok' as const, docKey, rawDoc, children: childResult.success };
            }),
          { concurrency: ZOTERO_MAX_CONCURRENCY },
        ),
      ],
      { concurrency: 2 },
    );

    const collectionTree = buildCollectionTree(collections);
    for (const entry of hydratedEntries) {
      if (entry.kind === 'error') {
        outcomes.set(entry.docKey, {
          kind: 'error',
          remoteDocId: entry.docKey,
          error: entry.error,
        });
        continue;
      }
      if (entry.children.notFound) {
        outcomes.set(entry.docKey, {
          kind: 'not_found',
          remoteDocId: entry.docKey,
          reason: 'not_found',
          message: makeZoteroNotFoundError(entry.docKey, undefined, secrets, 'not_found').message,
        });
        continue;
      }
      const assembled = assembleBundle(
        entry.rawDoc,
        entry.children.childNotes,
        entry.children.annotations,
        collectionTree,
      );
      if (assembled === null) {
        outcomes.set(entry.docKey, {
          kind: 'not_found',
          remoteDocId: entry.docKey,
          reason: 'unsupported_item_type',
          message: makeZoteroNotFoundError(
            entry.docKey,
            undefined,
            secrets,
            'unsupported_item_type',
          ).message,
        });
        continue;
      }
      outcomes.set(entry.docKey, {
        kind: 'ok',
        remoteDocId: entry.docKey,
        bundle: assembled.bundle,
      });
    }

    return outcomes;
  });
}
