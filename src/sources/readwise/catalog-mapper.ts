import type { CatalogEntry } from '../../catalog/types';
import type { RemoteDocBundle, RemoteDocumentNote, RemoteHighlight } from '../../domain/types';
import type { RawReaderItem } from './http-client';
import {
  READWISE_READER_SOURCE_ID,
  classifyRawItem,
  computeSortTimestampMs,
  normalizeMultilineText,
  normalizeTimestamp,
  parseCachedHighlightRecord,
  parseRemoteDocumentMeta,
  readNonEmptyString,
  type CachedHighlightRecord,
} from './parser';

export type { CachedHighlightRecord };

export interface CatalogHighlightsCacheV1 {
  readonly version: 1;
  readonly tokenFingerprint: string;
  readonly highlightsSyncedThrough: string | null;
  readonly byDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>>;
}

export function isPureFeedCatalogEntry(entry: CatalogEntry): boolean {
  return entry.location === 'feed' && !entry.hasHighlight && !entry.hasDocumentNote;
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function getRawUpdatedAt(raw: RawReaderItem): string | null {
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

export function minIsoTimestamp(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  const msA = Date.parse(a);
  const msB = Date.parse(b);
  if (Number.isFinite(msA) && Number.isFinite(msB)) {
    return msA <= msB ? a : b;
  }
  return a <= b ? a : b;
}

export function isContiguousWindow(
  updatedAfterUsed: string | null,
  currentWatermark: string | null,
): boolean {
  if (updatedAfterUsed === null || currentWatermark === null) {
    return false;
  }
  const usedMs = Date.parse(updatedAfterUsed);
  const currentMs = Date.parse(currentWatermark);
  if (!Number.isFinite(usedMs) || !Number.isFinite(currentMs)) {
    return false;
  }
  return usedMs <= currentMs;
}

export function updateMaxUpdatedAt(
  items: readonly RawReaderItem[],
  currentMax: string | null,
): string | null {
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

function compareRemoteHighlights(a: RemoteHighlight, b: RemoteHighlight): number {
  const offsetA = a.sortOrder.locationOffset ?? Number.POSITIVE_INFINITY;
  const offsetB = b.sortOrder.locationOffset ?? Number.POSITIVE_INFINITY;
  if (offsetA !== offsetB) {
    return offsetA - offsetB;
  }
  const createdDiff = compareLex(a.sortOrder.createdAt, b.sortOrder.createdAt);
  if (createdDiff !== 0) {
    return createdDiff;
  }
  return compareLex(a.sortOrder.remoteHighlightId, b.sortOrder.remoteHighlightId);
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
    {
      readonly id: string;
      readonly updatedAt: string;
      readonly updatedMs: number;
      readonly content: string;
    }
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

export function buildFullSnapshotFromRawItems(
  rawItems: readonly RawReaderItem[],
  includePureFeed: boolean,
): {
  readonly docsMap: Map<string, CatalogEntry>;
  readonly highlightsByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>>;
} {
  const docsMap = new Map<string, CatalogEntry>();
  for (const raw of rawItems) {
    if (classifyRawItem(raw) !== 'doc') {
      continue;
    }
    const id = readNonEmptyString(raw.id);
    const existing = id !== null ? docsMap.get(id) : undefined;
    const entry = rawDocToCatalogEntry(raw, existing);
    if (entry !== null) {
      if (!existing || entry.updatedAt >= existing.updatedAt) {
        docsMap.set(entry.remoteDocId, entry);
      }
    }
  }

  const highlightsByDocId = mergeHighlightsAndNotes({}, rawItems);
  const highlightIds = new Set<string>();
  for (const [docId, records] of Object.entries(highlightsByDocId)) {
    if (records.length > 0) {
      for (const record of records) {
        highlightIds.add(record.id);
      }
      const doc = docsMap.get(docId);
      if (doc && !doc.hasHighlight) {
        docsMap.set(docId, { ...doc, hasHighlight: true });
      }
    }
  }

  for (const raw of rawItems) {
    if (classifyRawItem(raw) !== 'note') {
      continue;
    }
    const parentId = readNonEmptyString(raw.parent_id);
    if (parentId === null || highlightIds.has(parentId)) {
      continue;
    }
    if (normalizeMultilineText(raw.content).length > 0) {
      const doc = docsMap.get(parentId);
      if (doc && !doc.hasDocumentNote) {
        docsMap.set(parentId, { ...doc, hasDocumentNote: true });
      }
    }
  }

  if (!includePureFeed) {
    for (const [docId, entry] of docsMap.entries()) {
      if (isPureFeedCatalogEntry(entry)) {
        docsMap.delete(docId);
      }
    }
  }

  return { docsMap, highlightsByDocId };
}

export function applyDeltaRawItemsToDocsMap(
  currentDocs: ReadonlyMap<string, CatalogEntry>,
  rawItems: readonly RawReaderItem[],
  mergedHighlightsByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>> | null,
  includesPureFeed: boolean,
): {
  readonly nextDocs: ReadonlyMap<string, CatalogEntry>;
  readonly changed: boolean;
} {
  const highlightIds = new Set<string>();
  const highlightDocIdsFromDelta = new Set<string>();
  if (mergedHighlightsByDocId !== null) {
    for (const records of Object.values(mergedHighlightsByDocId)) {
      if (records.length > 0) {
        for (const record of records) {
          highlightIds.add(record.id);
        }
      }
    }
  }

  const docsInDelta = new Map<string, RawReaderItem>();
  const notesInDelta: RawReaderItem[] = [];

  for (const raw of rawItems) {
    const kind = classifyRawItem(raw);
    if (kind === 'doc') {
      const id = readNonEmptyString(raw.id);
      if (id !== null) {
        const prev = docsInDelta.get(id);
        if (!prev || (getRawUpdatedAt(raw) ?? '') >= (getRawUpdatedAt(prev) ?? '')) {
          docsInDelta.set(id, raw);
        }
      }
    } else if (kind === 'highlight') {
      const id = readNonEmptyString(raw.id);
      if (id !== null) {
        highlightIds.add(id);
      }
      const parentDocId = readNonEmptyString(raw.parent_id);
      if (parentDocId !== null) {
        highlightDocIdsFromDelta.add(parentDocId);
      }
    } else if (kind === 'note') {
      notesInDelta.push(raw);
    }
  }

  const nextDocs = new Map(currentDocs);
  const affectedDocIds = new Set<string>();

  for (const [docId, rawDoc] of docsInDelta.entries()) {
    const existing = nextDocs.get(docId);
    const entry = rawDocToCatalogEntry(rawDoc, existing);
    if (entry === null) {
      continue;
    }
    const hasHighlight =
      entry.hasHighlight ||
      highlightDocIdsFromDelta.has(docId) ||
      (mergedHighlightsByDocId !== null && (mergedHighlightsByDocId[docId]?.length ?? 0) > 0);
    nextDocs.set(docId, {
      ...entry,
      hasHighlight,
    });
    affectedDocIds.add(docId);
  }

  for (const docId of highlightDocIdsFromDelta) {
    const existing = nextDocs.get(docId);
    if (existing && !existing.hasHighlight) {
      nextDocs.set(docId, { ...existing, hasHighlight: true });
      affectedDocIds.add(docId);
    }
  }

  for (const noteRaw of notesInDelta) {
    const parentId = readNonEmptyString(noteRaw.parent_id);
    if (parentId === null || highlightIds.has(parentId)) {
      continue;
    }
    const existing = nextDocs.get(parentId);
    if (!existing) {
      continue;
    }
    const noteText = normalizeMultilineText(noteRaw.content);
    if (noteText.length === 0) {
      continue;
    }
    const docWasInDelta = docsInDelta.has(parentId);
    if (!docWasInDelta) {
      if (!existing.hasDocumentNote) {
        nextDocs.set(parentId, { ...existing, hasDocumentNote: true });
        affectedDocIds.add(parentId);
      }
      continue;
    }
    const noteUpdatedAt = getRawUpdatedAt(noteRaw);
    const noteMs = noteUpdatedAt !== null ? Date.parse(noteUpdatedAt) : Number.NaN;
    const docMs = Date.parse(existing.updatedAt);
    if (Number.isFinite(noteMs) && Number.isFinite(docMs) && noteMs > docMs) {
      nextDocs.set(parentId, { ...existing, hasDocumentNote: true });
      affectedDocIds.add(parentId);
    }
  }

  if (!includesPureFeed) {
    for (const docId of affectedDocIds) {
      const entry = nextDocs.get(docId);
      if (entry && isPureFeedCatalogEntry(entry)) {
        nextDocs.delete(docId);
      }
    }
  }

  return {
    nextDocs: affectedDocIds.size > 0 ? nextDocs : currentDocs,
    changed: affectedDocIds.size > 0,
  };
}

export function assembleSingleImportBundle(
  rawDoc: RawReaderItem,
  remoteDocId: string,
  cachedHighlights: readonly CachedHighlightRecord[],
): RemoteDocBundle {
  const docMeta = parseRemoteDocumentMeta(rawDoc, remoteDocId);
  const inlineDocNote = normalizeMultilineText(rawDoc.notes);
  const documentNotes: readonly RemoteDocumentNote[] =
    inlineDocNote.length > 0
      ? [
          {
            sourceId: READWISE_READER_SOURCE_ID,
            remoteNoteId: remoteDocId,
            text: inlineDocNote,
            updatedAt: docMeta.updatedAt,
          },
        ]
      : [];

  const highlights: RemoteHighlight[] = [];
  for (const record of cachedHighlights) {
    if (record.content.length === 0 && record.notes.length === 0) {
      continue;
    }
    highlights.push({
      sourceId: READWISE_READER_SOURCE_ID,
      remoteHighlightId: record.id,
      text: record.content,
      note: record.notes,
      tags: record.tags,
      sourceItemUrl: record.url,
      sortOrder: {
        locationOffset: record.locationOffset,
        createdAt: record.createdAt,
        remoteHighlightId: record.id,
      },
      updatedAt: record.updatedAt,
    });
  }
  highlights.sort(compareRemoteHighlights);

  return {
    doc: docMeta,
    documentNotes,
    highlights,
    isCompleteChildrenSnapshot: true,
  };
}
