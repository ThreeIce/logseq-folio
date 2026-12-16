import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import type { ProgressDescriptor } from '../i18n/descriptors';
import type {
  RawReaderItem,
  ReaderHttpClient,
  ReaderLocationFilter,
} from '../sources/readwise/http-client';
import {
  FULL_SCAN_NON_FEED_LOCATIONS,
  createWaitHooks,
  fetchAllListPages,
  fetchItemById,
  subtractSeconds,
} from '../sources/readwise/list-pager';
import {
  type CachedHighlightRecord,
  classifyRawItem,
  computeSortTimestampMs,
  normalizeMultilineText,
  normalizeTimestamp,
  parseCachedHighlightRecord,
  parseRemoteDocumentMeta,
  readNonEmptyString,
} from '../sources/readwise/parser';
import type { CatalogEntry } from './types';

function createAbortError(message = 'Catalog fetch aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

async function runSourceEffect<A, E>(
  effect: Effect.Effect<A, E>,
  signal?: AbortSignal,
): Promise<A> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const exit = await Effect.runPromiseExit(effect, signal ? { signal } : undefined);
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  if (Exit.hasInterrupts(exit) || signal?.aborted) {
    throw createAbortError();
  }
  throw Cause.squash(exit.cause);
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function getRawUpdatedAt(raw: RawReaderItem): string | null {
  return (
    normalizeTimestamp(raw.updated_at) ??
    normalizeTimestamp(raw.saved_at) ??
    normalizeTimestamp(raw.created_at)
  );
}

export function maxIsoTimestamp(
  a: string | null | undefined,
  b: string | null | undefined,
): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  const msA = Date.parse(a);
  const msB = Date.parse(b);
  if (Number.isFinite(msA) && Number.isFinite(msB)) {
    return msA >= msB ? a : b;
  }
  return a >= b ? a : b;
}

function updateMaxUpdatedAt(items: readonly RawReaderItem[], currentMax: string | null): string | null {
  let max = currentMax;
  for (const item of items) {
    max = maxIsoTimestamp(max, getRawUpdatedAt(item));
  }
  return max;
}

function compareCachedHighlights(a: CachedHighlightRecord, b: CachedHighlightRecord): number {
  const offsetA = a.locationOffset ?? Number.POSITIVE_INFINITY;
  const offsetB = b.locationOffset ?? Number.POSITIVE_INFINITY;
  if (offsetA !== offsetB) {
    return offsetA - offsetB;
  }
  const createdDiff = compareLex(a.createdAt, b.createdAt);
  if (createdDiff !== 0) {
    return createdDiff;
  }
  return compareLex(a.id, b.id);
}

export function rawDocToCatalogEntry(
  raw: RawReaderItem,
  existing?: CatalogEntry,
): CatalogEntry | null {
  if (classifyRawItem(raw) !== 'doc') {
    return null;
  }
  const meta = parseRemoteDocumentMeta(raw);
  if (meta === null) {
    return null;
  }
  return {
    remoteDocId: meta.remoteDocId,
    title: meta.title,
    authors: meta.authors,
    publication: meta.publication,
    sourceUrl: meta.sourceUrl,
    readerUrl: meta.sourceItemUrl,
    tags: meta.tags,
    category: meta.category,
    location: meta.location,
    hasHighlight: existing?.hasHighlight ?? false,
    hasDocumentNote: normalizeMultilineText(raw.notes).length > 0,
    savedAt: meta.savedAt,
    updatedAt: meta.updatedAt,
    sortTimestampMs: computeSortTimestampMs(meta.updatedAt, meta.savedAt),
  };
}

export function mergeHighlightsAndNotes(
  existingByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>>,
  rawItems: readonly RawReaderItem[],
): Readonly<Record<string, readonly CachedHighlightRecord[]>> {
  const highlightsById = new Map<string, CachedHighlightRecord>();
  for (const list of Object.values(existingByDocId)) {
    for (const record of list) {
      highlightsById.set(record.id, record);
    }
  }

  const dedupedRawById = new Map<string, RawReaderItem>();
  for (const raw of rawItems) {
    const id = readNonEmptyString(raw.id);
    if (id === null) {
      continue;
    }
    const existing = dedupedRawById.get(id);
    if (!existing) {
      dedupedRawById.set(id, raw);
      continue;
    }
    const nextUpdatedAt = getRawUpdatedAt(raw);
    const prevUpdatedAt = getRawUpdatedAt(existing);
    if (nextUpdatedAt !== null && (prevUpdatedAt === null || nextUpdatedAt >= prevUpdatedAt)) {
      dedupedRawById.set(id, raw);
    }
  }

  const notes: RawReaderItem[] = [];
  for (const raw of dedupedRawById.values()) {
    const kind = classifyRawItem(raw);
    if (kind === 'highlight') {
      const parsed = parseCachedHighlightRecord(raw);
      if (parsed !== null) {
        highlightsById.set(parsed.id, parsed);
      }
    } else if (kind === 'note') {
      notes.push(raw);
    }
  }

  const newestNoteByHighlightId = new Map<
    string,
    { readonly id: string; readonly updatedAt: string; readonly updatedMs: number; readonly content: string }
  >();

  for (const noteRaw of notes) {
    const parentId = readNonEmptyString(noteRaw.parent_id);
    if (parentId === null) {
      continue;
    }
    const targetHighlight = highlightsById.get(parentId);
    if (!targetHighlight) {
      continue;
    }
    const noteUpdatedAt = getRawUpdatedAt(noteRaw);
    if (noteUpdatedAt === null) {
      continue;
    }
    const noteUpdatedMs = Date.parse(noteUpdatedAt);
    const highlightUpdatedMs = Date.parse(targetHighlight.updatedAt);
    if (!Number.isFinite(noteUpdatedMs) || !Number.isFinite(highlightUpdatedMs)) {
      continue;
    }
    if (noteUpdatedMs <= highlightUpdatedMs) {
      continue;
    }
    const noteId = readNonEmptyString(noteRaw.id) ?? '';
    const candidate = {
      id: noteId,
      updatedAt: noteUpdatedAt,
      updatedMs: noteUpdatedMs,
      content: normalizeMultilineText(noteRaw.content),
    };
    const prev = newestNoteByHighlightId.get(parentId);
    if (
      !prev ||
      candidate.updatedMs > prev.updatedMs ||
      (candidate.updatedMs === prev.updatedMs && compareLex(candidate.id, prev.id) > 0)
    ) {
      newestNoteByHighlightId.set(parentId, candidate);
    }
  }

  for (const [highlightId, note] of newestNoteByHighlightId.entries()) {
    const target = highlightsById.get(highlightId);
    if (!target) {
      continue;
    }
    highlightsById.set(highlightId, {
      ...target,
      notes: note.content,
      updatedAt: note.updatedAt,
    });
  }

  const grouped = new Map<string, CachedHighlightRecord[]>();
  for (const record of highlightsById.values()) {
    const bucket = grouped.get(record.parentDocId);
    if (bucket) {
      bucket.push(record);
    } else {
      grouped.set(record.parentDocId, [record]);
    }
  }

  const result: Record<string, readonly CachedHighlightRecord[]> = {};
  const sortedDocIds = Array.from(grouped.keys()).sort(compareLex);
  for (const docId of sortedDocIds) {
    const bucket = grouped.get(docId);
    if (bucket && bucket.length > 0) {
      bucket.sort(compareCachedHighlights);
      result[docId] = bucket;
    }
  }
  return result;
}

export interface Phase1LibraryScanParams {
  readonly client: Pick<ReaderHttpClient, 'listPage'>;
  readonly token: string;
  readonly existingEntries?: ReadonlyMap<string, CatalogEntry>;
  readonly signal?: AbortSignal;
  readonly onLocationStart?: (location: ReaderLocationFilter) => void;
  readonly onBatch?: (
    entries: readonly CatalogEntry[],
    location: ReaderLocationFilter,
  ) => void | Promise<void>;
  readonly onProgress?: (progress: ProgressDescriptor, location: ReaderLocationFilter) => void;
}

export interface Phase1LibraryScanResult {
  readonly entries: readonly CatalogEntry[];
  readonly maxRemoteUpdatedAt: string | null;
  readonly requestCount: number;
}

export async function runPhase1LibraryScan(
  params: Phase1LibraryScanParams,
): Promise<Phase1LibraryScanResult> {
  const { client, token, existingEntries, signal, onLocationStart, onBatch, onProgress } = params;
  const collectedById = new Map<string, CatalogEntry>();
  let maxRemoteUpdatedAt: string | null = null;
  let requestCount = 0;

  for (const location of FULL_SCAN_NON_FEED_LOCATIONS) {
    onLocationStart?.(location);
    const pageResult = await runSourceEffect(
      fetchAllListPages({
        client,
        token,
        baseParams: { location },
        getTotalFetched: () => collectedById.size,
        onProgress: onProgress ? (detail) => onProgress(detail, location) : undefined,
        onPage: async (items) => {
          maxRemoteUpdatedAt = updateMaxUpdatedAt(items, maxRemoteUpdatedAt);
          const batch: CatalogEntry[] = [];
          for (const raw of items) {
            const id = readNonEmptyString(raw.id);
            const existing =
              id !== null ? (collectedById.get(id) ?? existingEntries?.get(id)) : undefined;
            const entry = rawDocToCatalogEntry(raw, existing);
            if (entry !== null) {
              collectedById.set(entry.remoteDocId, entry);
              batch.push(entry);
            }
          }
          if (batch.length > 0) {
            await onBatch?.(batch, location);
          }
        },
      }),
      signal,
    );
    requestCount += pageResult.pageCount;
  }

  return {
    entries: Array.from(collectedById.values()),
    maxRemoteUpdatedAt,
    requestCount,
  };
}

export interface Phase2AnnotationScanParams {
  readonly client: Pick<ReaderHttpClient, 'listPage'>;
  readonly token: string;
  readonly knownDocIds: ReadonlySet<string>;
  readonly existingEntries?: ReadonlyMap<string, CatalogEntry>;
  readonly existingHighlightsByDocId?: Readonly<Record<string, readonly CachedHighlightRecord[]>>;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: ProgressDescriptor) => void;
  readonly onHighlightsReady?: (
    highlightsByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>>,
  ) => void | Promise<void>;
}

export interface Phase2AnnotationScanResult {
  readonly hydratedEntries: readonly CatalogEntry[];
  readonly highlightDocIds: ReadonlySet<string>;
  readonly documentNoteDocIds: ReadonlySet<string>;
  readonly highlightsByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>>;
  readonly maxRemoteUpdatedAt: string | null;
  readonly requestCount: number;
}

export async function runPhase2AnnotationScan(
  params: Phase2AnnotationScanParams,
): Promise<Phase2AnnotationScanResult> {
  const {
    client,
    token,
    knownDocIds,
    existingEntries,
    existingHighlightsByDocId = {},
    signal,
    onProgress,
    onHighlightsReady,
  } = params;

  let maxRemoteUpdatedAt: string | null = null;
  let requestCount = 0;

  const highlightPage = await runSourceEffect(
    fetchAllListPages({
      client,
      token,
      baseParams: { category: 'highlight' },
      onProgress,
    }),
    signal,
  );
  requestCount += highlightPage.pageCount;
  maxRemoteUpdatedAt = updateMaxUpdatedAt(highlightPage.items, maxRemoteUpdatedAt);

  const initialHighlightsByDocId = mergeHighlightsAndNotes(
    existingHighlightsByDocId,
    highlightPage.items,
  );
  await onHighlightsReady?.(initialHighlightsByDocId);

  const notePage = await runSourceEffect(
    fetchAllListPages({
      client,
      token,
      baseParams: { category: 'note' },
      onProgress,
    }),
    signal,
  );
  requestCount += notePage.pageCount;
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
    if (!knownDocIds.has(docId)) {
      missingDocIds.add(docId);
    }
  }
  for (const docId of documentNoteDocIds) {
    if (!knownDocIds.has(docId)) {
      missingDocIds.add(docId);
    }
  }

  const hydratedById = new Map<string, CatalogEntry>();
  const hydrateHooks = createWaitHooks({ kind: 'hydrate_annotation_parents' }, onProgress);
  let hydratedIndex = 0;

  for (const docId of missingDocIds) {
    hydratedIndex += 1;
    onProgress?.({
      kind: 'hydrating_annotated_docs',
      current: hydratedIndex,
      total: missingDocIds.size,
    });
    const results = await runSourceEffect(
      fetchItemById({
        client,
        token,
        id: docId,
        hooks: hydrateHooks,
      }),
      signal,
    );
    requestCount += 1;
    maxRemoteUpdatedAt = updateMaxUpdatedAt(results, maxRemoteUpdatedAt);

    for (const raw of results) {
      const entry = rawDocToCatalogEntry(raw, existingEntries?.get(docId));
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
    requestCount,
  };
}

export interface FullAllScanParams {
  readonly client: Pick<ReaderHttpClient, 'listPage'>;
  readonly token: string;
  readonly signal?: AbortSignal;
  readonly onBatch?: (entries: readonly CatalogEntry[]) => void | Promise<void>;
  readonly onProgress?: (progress: ProgressDescriptor) => void;
}

export interface FullAllScanResult {
  readonly entries: readonly CatalogEntry[];
  readonly highlightsByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>>;
  readonly maxRemoteUpdatedAt: string | null;
  readonly requestCount: number;
}

export async function runFullAllScan(params: FullAllScanParams): Promise<FullAllScanResult> {
  const { client, token, signal, onBatch, onProgress } = params;
  const docsById = new Map<string, CatalogEntry>();
  const annotationItems: RawReaderItem[] = [];
  let maxRemoteUpdatedAt: string | null = null;

  const pageResult = await runSourceEffect(
    fetchAllListPages({
      client,
      token,
      baseParams: {},
      getTotalFetched: () => docsById.size,
      onProgress,
      onPage: async (items) => {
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
        if (batch.length > 0) {
          await onBatch?.(batch);
        }
      },
    }),
    signal,
  );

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
    requestCount: pageResult.pageCount,
  };
}

export interface FeedOnlyScanParams {
  readonly client: Pick<ReaderHttpClient, 'listPage'>;
  readonly token: string;
  readonly existingEntries?: ReadonlyMap<string, CatalogEntry>;
  readonly signal?: AbortSignal;
  readonly onBatch?: (entries: readonly CatalogEntry[]) => void | Promise<void>;
  readonly onProgress?: (progress: ProgressDescriptor) => void;
}

export interface FeedOnlyScanResult {
  readonly entries: readonly CatalogEntry[];
  readonly maxRemoteUpdatedAt: string | null;
  readonly requestCount: number;
}

export async function runFeedOnlyScan(params: FeedOnlyScanParams): Promise<FeedOnlyScanResult> {
  const { client, token, existingEntries, signal, onBatch, onProgress } = params;
  const collectedById = new Map<string, CatalogEntry>();
  let maxRemoteUpdatedAt: string | null = null;

  const pageResult = await runSourceEffect(
    fetchAllListPages({
      client,
      token,
      baseParams: { location: 'feed' },
      getTotalFetched: () => collectedById.size,
      onProgress,
      onPage: async (items) => {
        maxRemoteUpdatedAt = updateMaxUpdatedAt(items, maxRemoteUpdatedAt);
        const batch: CatalogEntry[] = [];
        for (const raw of items) {
          const id = readNonEmptyString(raw.id);
          const existing =
            id !== null ? (collectedById.get(id) ?? existingEntries?.get(id)) : undefined;
          const entry = rawDocToCatalogEntry(raw, existing);
          if (entry !== null) {
            collectedById.set(entry.remoteDocId, entry);
            batch.push(entry);
          }
        }
        if (batch.length > 0) {
          await onBatch?.(batch);
        }
      },
    }),
    signal,
  );

  return {
    entries: Array.from(collectedById.values()),
    maxRemoteUpdatedAt,
    requestCount: pageResult.pageCount,
  };
}

export interface IncrementalDeltaScanParams {
  readonly client: Pick<ReaderHttpClient, 'listPage'>;
  readonly token: string;
  readonly lastUpdatedAfter: string;
  readonly overlapSeconds?: number;
  readonly knownDocIds: ReadonlySet<string>;
  readonly knownHighlightParentDocById?: ReadonlyMap<string, string>;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: ProgressDescriptor) => void;
}

export interface IncrementalDeltaScanResult {
  readonly rawItems: readonly RawReaderItem[];
  readonly updatedAfterUsed: string;
  readonly maxRemoteUpdatedAt: string | null;
  readonly requestCount: number;
}

export async function runIncrementalDeltaScan(
  params: IncrementalDeltaScanParams,
): Promise<IncrementalDeltaScanResult> {
  const {
    client,
    token,
    lastUpdatedAfter,
    overlapSeconds = 60,
    knownDocIds,
    knownHighlightParentDocById,
    signal,
    onProgress,
  } = params;

  const updatedAfterUsed = subtractSeconds(lastUpdatedAfter, overlapSeconds);
  const itemsById = new Map<string, RawReaderItem>();
  const fetchedById = new Set<string>();
  let maxRemoteUpdatedAt: string | null = null;
  let requestCount = 0;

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

  const pageResult = await runSourceEffect(
    fetchAllListPages({
      client,
      token,
      baseParams: { updatedAfter: updatedAfterUsed },
      onProgress,
      onPage: (items) => ingest(items),
    }),
    signal,
  );
  requestCount += pageResult.pageCount;

  const hydrateHooks = createWaitHooks({ kind: 'hydrate_incremental_parents' }, onProgress);

  const fetchParent = async (id: string): Promise<void> => {
    if (fetchedById.has(id) || itemsById.has(id)) {
      return;
    }
    fetchedById.add(id);
    const results = await runSourceEffect(
      fetchItemById({
        client,
        token,
        id,
        hooks: hydrateHooks,
      }),
      signal,
    );
    requestCount += 1;
    ingest(results);
  };

  const hop1ParentIds = new Set<string>();
  for (const raw of itemsById.values()) {
    if (classifyRawItem(raw) !== 'note') {
      continue;
    }
    const parentId = readNonEmptyString(raw.parent_id);
    if (parentId === null || itemsById.has(parentId) || knownDocIds.has(parentId)) {
      continue;
    }
    const knownParentDocId = knownHighlightParentDocById?.get(parentId);
    if (knownParentDocId !== undefined) {
      if (!knownDocIds.has(knownParentDocId) && !itemsById.has(knownParentDocId)) {
        hop1ParentIds.add(knownParentDocId);
      }
      continue;
    }
    hop1ParentIds.add(parentId);
  }

  for (const parentId of hop1ParentIds) {
    await fetchParent(parentId);
  }

  const hop2DocIds = new Set<string>();
  for (const raw of itemsById.values()) {
    if (classifyRawItem(raw) !== 'highlight') {
      continue;
    }
    const parentId = readNonEmptyString(raw.parent_id);
    if (parentId !== null && !itemsById.has(parentId) && !knownDocIds.has(parentId)) {
      hop2DocIds.add(parentId);
    }
  }

  for (const docId of hop2DocIds) {
    await fetchParent(docId);
  }

  return {
    rawItems: Array.from(itemsById.values()),
    updatedAfterUsed,
    maxRemoteUpdatedAt,
    requestCount,
  };
}
