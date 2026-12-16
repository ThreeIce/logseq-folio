import type {
  RemoteDocBundle,
  RemoteDocumentMeta,
  RemoteDocumentNote,
  RemoteHighlight,
  SourceId,
} from '../../domain/types';
import type { RawReaderItem } from './http-client';

export const READWISE_READER_SOURCE_ID: SourceId = 'readwise-reader';

const FALLBACK_EPOCH_ISO = '1970-01-01T00:00:00.000Z';

export type RawItemClassification = 'doc' | 'highlight' | 'note' | 'unknown';

export interface AssembleDocumentBundlesParams {
  readonly items: readonly RawReaderItem[];
  readonly completeChildrenDocIds?: ReadonlySet<string>;
  readonly isCompleteChildrenSnapshot?: boolean;
}

export interface CachedHighlightRecord {
  readonly id: string;
  readonly parentDocId: string;
  readonly content: string;
  readonly notes: string;
  readonly tags: readonly string[];
  readonly url: string | null;
  readonly locationOffset: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function readString(raw: unknown): string | null {
  return typeof raw === 'string' ? raw : null;
}

export function readNonEmptyString(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractNonEmptyString(raw: unknown): string | null {
  return readNonEmptyString(raw);
}

export function normalizeMultilineText(raw: unknown): string {
  if (typeof raw !== 'string') {
    return '';
  }
  const unified = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (unified.trim().length === 0) {
    return '';
  }
  return unified.trim();
}

export function normalizeTags(rawTags: unknown): readonly string[] {
  if (rawTags === null || rawTags === undefined) {
    return [];
  }

  const collected = new Set<string>();

  if (Array.isArray(rawTags)) {
    for (const entry of rawTags) {
      if (typeof entry === 'string') {
        const trimmed = entry.trim();
        if (trimmed.length > 0) {
          collected.add(trimmed);
        }
      } else if (isPlainObject(entry)) {
        const name = extractNonEmptyString(entry.name);
        if (name !== null) {
          collected.add(name);
        }
      }
    }
  } else if (isPlainObject(rawTags)) {
    for (const [slug, entry] of Object.entries(rawTags)) {
      if (isPlainObject(entry)) {
        const name = extractNonEmptyString(entry.name);
        if (name !== null) {
          collected.add(name);
          continue;
        }
      } else if (typeof entry === 'string') {
        const trimmed = entry.trim();
        if (trimmed.length > 0) {
          collected.add(trimmed);
          continue;
        }
      }
      const fallbackSlug = slug.trim();
      if (fallbackSlug.length > 0) {
        collected.add(fallbackSlug);
      }
    }
  }

  return Array.from(collected).sort(compareLex);
}

export function extractTagNames(rawTags: unknown): readonly string[] {
  return normalizeTags(rawTags);
}

export function normalizeAuthors(rawAuthor: unknown): readonly string[] {
  if (typeof rawAuthor === 'string') {
    const trimmed = rawAuthor.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  if (Array.isArray(rawAuthor)) {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of rawAuthor) {
      if (typeof entry !== 'string') {
        continue;
      }
      const trimmed = entry.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
    return out;
  }
  return [];
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function epochToDate(num: number): Date | null {
  if (!Number.isFinite(num)) {
    return null;
  }
  const ms = Math.abs(num) < 1e11 ? num * 1000 : num;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function normalizePublishedDate(raw: unknown): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === 'number') {
    const date = epochToDate(raw);
    return date ? date.toISOString().slice(0, 10) : null;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const ymdMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (ymdMatch) {
    const year = Number(ymdMatch[1]);
    const month = Number(ymdMatch[2]);
    const day = Number(ymdMatch[3]);
    return isValidCalendarDate(year, month, day) ? trimmed : null;
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const date = epochToDate(Number(trimmed));
    return date ? date.toISOString().slice(0, 10) : null;
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedMs)) {
    return new Date(parsedMs).toISOString().slice(0, 10);
  }
  return null;
}

export function normalizeIsoTimestamp(raw: unknown): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === 'number') {
    const date = epochToDate(raw);
    return date ? date.toISOString() : null;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) {
    return null;
  }
  return new Date(parsedMs).toISOString();
}

export function normalizeTimestamp(raw: unknown): string | null {
  return normalizeIsoTimestamp(raw);
}

export function computeSortTimestampMs(
  updatedAt: string | null | undefined,
  savedAt: string | null | undefined,
): number {
  const updatedMs = typeof updatedAt === 'string' ? Date.parse(updatedAt) : Number.NaN;
  if (Number.isFinite(updatedMs) && updatedAt !== FALLBACK_EPOCH_ISO) {
    return updatedMs;
  }
  const savedMs = typeof savedAt === 'string' ? Date.parse(savedAt) : Number.NaN;
  if (Number.isFinite(savedMs)) {
    return savedMs;
  }
  return Number.isFinite(updatedMs) ? updatedMs : 0;
}

export function classifyRawItem(raw: RawReaderItem): RawItemClassification {
  const id = extractNonEmptyString(raw.id);
  if (id === null) {
    return 'unknown';
  }
  const category = extractNonEmptyString(raw.category)?.toLowerCase() ?? '';
  if (category === 'highlight') {
    return 'highlight';
  }
  if (category === 'note') {
    return 'note';
  }
  const parentId = extractNonEmptyString(raw.parent_id);
  if (parentId === null && (category.length > 0 || extractNonEmptyString(raw.title) !== null)) {
    return 'doc';
  }
  return 'unknown';
}

function getItemUpdatedAt(raw: RawReaderItem): string {
  return (
    normalizeIsoTimestamp(raw.updated_at) ??
    normalizeIsoTimestamp(raw.saved_at) ??
    normalizeIsoTimestamp(raw.created_at) ??
    FALLBACK_EPOCH_ISO
  );
}

function getItemCreatedAt(raw: RawReaderItem): string {
  return (
    normalizeIsoTimestamp(raw.created_at) ??
    normalizeIsoTimestamp(raw.saved_at) ??
    getItemUpdatedAt(raw)
  );
}

function maxIsoTimestamp(a: string, b: string): string {
  return a >= b ? a : b;
}

function extractLocationOffset(raw: RawReaderItem): number | null {
  if (typeof raw.location_offset === 'number' && Number.isFinite(raw.location_offset)) {
    return raw.location_offset;
  }
  if (typeof raw.location === 'number' && Number.isFinite(raw.location)) {
    return raw.location;
  }
  return null;
}

function deduplicateNotes(primary: string, extras: readonly string[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  if (primary.length > 0) {
    seen.add(primary);
    parts.push(primary);
  }
  for (const extra of extras) {
    if (extra.length > 0 && !seen.has(extra)) {
      seen.add(extra);
      parts.push(extra);
    }
  }
  return parts.join('\n\n');
}

export function parseRemoteDocumentMeta(raw: RawReaderItem, id: string): RemoteDocumentMeta;
export function parseRemoteDocumentMeta(raw: RawReaderItem): RemoteDocumentMeta | null;
export function parseRemoteDocumentMeta(
  raw: RawReaderItem,
  id?: string,
): RemoteDocumentMeta | null {
  const resolvedId = id ?? extractNonEmptyString(raw.id);
  if (resolvedId === null) {
    return null;
  }
  const title =
    extractNonEmptyString(raw.title) ??
    extractNonEmptyString(raw.source_url) ??
    `Untitled (${resolvedId})`;
  const summaryText = normalizeMultilineText(raw.summary);
  const location = extractNonEmptyString(raw.location)?.toLowerCase() ?? null;
  const category = extractNonEmptyString(raw.category)?.toLowerCase() ?? null;

  return {
    sourceId: READWISE_READER_SOURCE_ID,
    remoteDocId: resolvedId,
    title,
    authors: normalizeAuthors(raw.author),
    sourceUrl: extractNonEmptyString(raw.source_url),
    publication: extractNonEmptyString(raw.site_name),
    summary: summaryText.length > 0 ? summaryText : null,
    publishedDate: normalizePublishedDate(raw.published_date),
    savedAt: normalizeIsoTimestamp(raw.saved_at) ?? normalizeIsoTimestamp(raw.created_at),
    tags: normalizeTags(raw.tags),
    sourceItemUrl: extractNonEmptyString(raw.url),
    location,
    category,
    updatedAt: getItemUpdatedAt(raw),
  };
}

export function parseCachedHighlightRecord(
  raw: RawReaderItem,
  childNotes: readonly RawReaderItem[] = [],
): CachedHighlightRecord | null {
  if (classifyRawItem(raw) !== 'highlight') {
    return null;
  }
  const id = extractNonEmptyString(raw.id);
  const parentDocId = extractNonEmptyString(raw.parent_id);
  if (id === null || parentDocId === null) {
    return null;
  }

  const sortedNotes =
    childNotes.length > 1
      ? [...childNotes].sort((a, b) => {
          const createdDiff = compareLex(getItemCreatedAt(a), getItemCreatedAt(b));
          if (createdDiff !== 0) {
            return createdDiff;
          }
          return compareLex(extractNonEmptyString(a.id) ?? '', extractNonEmptyString(b.id) ?? '');
        })
      : childNotes;

  const content = normalizeMultilineText(raw.content);
  const inlineNote = normalizeMultilineText(raw.notes);
  const childNoteTexts = sortedNotes.map((n) => normalizeMultilineText(n.content));
  const notes = deduplicateNotes(inlineNote, childNoteTexts);

  let updatedAt = getItemUpdatedAt(raw);
  for (const childNote of sortedNotes) {
    updatedAt = maxIsoTimestamp(updatedAt, getItemUpdatedAt(childNote));
  }

  return {
    id,
    parentDocId,
    content,
    notes,
    tags: normalizeTags(raw.tags),
    url: extractNonEmptyString(raw.url),
    locationOffset: extractLocationOffset(raw),
    createdAt: getItemCreatedAt(raw),
    updatedAt,
  };
}

function compareHighlights(a: RemoteHighlight, b: RemoteHighlight): number {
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

export function getPrimaryDocumentNote(bundle: RemoteDocBundle): RemoteDocumentNote | null {
  return bundle.documentNotes[0] ?? null;
}

export function hasNonEmptyDocumentNote(bundle: RemoteDocBundle): boolean {
  return bundle.documentNotes.some((note) => note.text.trim().length > 0);
}

export function assembleDocumentBundles(
  params: AssembleDocumentBundlesParams,
): readonly RemoteDocBundle[] {
  const dedupedById = new Map<string, RawReaderItem>();
  for (const raw of params.items) {
    const id = extractNonEmptyString(raw.id);
    if (id === null) {
      continue;
    }
    const existing = dedupedById.get(id);
    if (!existing || getItemUpdatedAt(raw) >= getItemUpdatedAt(existing)) {
      dedupedById.set(id, raw);
    }
  }

  const docsById = new Map<string, RawReaderItem>();
  const highlightsById = new Map<string, RawReaderItem>();
  const notesById = new Map<string, RawReaderItem>();

  for (const [id, raw] of dedupedById.entries()) {
    const kind = classifyRawItem(raw);
    if (kind === 'doc') {
      docsById.set(id, raw);
    } else if (kind === 'highlight') {
      highlightsById.set(id, raw);
    } else if (kind === 'note') {
      notesById.set(id, raw);
    }
  }

  const notesByParentId = new Map<string, RawReaderItem[]>();
  for (const noteRaw of notesById.values()) {
    const parentId = extractNonEmptyString(noteRaw.parent_id);
    if (parentId === null) {
      continue;
    }
    const list = notesByParentId.get(parentId);
    if (list) {
      list.push(noteRaw);
    } else {
      notesByParentId.set(parentId, [noteRaw]);
    }
  }

  for (const list of notesByParentId.values()) {
    list.sort((a, b) => {
      const createdDiff = compareLex(getItemCreatedAt(a), getItemCreatedAt(b));
      if (createdDiff !== 0) {
        return createdDiff;
      }
      return compareLex(extractNonEmptyString(a.id) ?? '', extractNonEmptyString(b.id) ?? '');
    });
  }

  const highlightsByDocId = new Map<string, RemoteHighlight[]>();

  for (const [highlightId, raw] of highlightsById.entries()) {
    const docId = extractNonEmptyString(raw.parent_id);
    if (docId === null || !docsById.has(docId)) {
      continue;
    }
    const text = normalizeMultilineText(raw.content);
    const childNotes = notesByParentId.get(highlightId) ?? [];
    const childNoteTexts = childNotes.map((n) => normalizeMultilineText(n.content));
    const inlineNote = normalizeMultilineText(raw.notes);
    const mergedNote = deduplicateNotes(inlineNote, childNoteTexts);

    if (text.length === 0 && mergedNote.length === 0) {
      continue;
    }

    let updatedAt = getItemUpdatedAt(raw);
    for (const childNote of childNotes) {
      updatedAt = maxIsoTimestamp(updatedAt, getItemUpdatedAt(childNote));
    }

    const highlight: RemoteHighlight = {
      sourceId: READWISE_READER_SOURCE_ID,
      remoteHighlightId: highlightId,
      text,
      note: mergedNote,
      tags: normalizeTags(raw.tags),
      sourceItemUrl: extractNonEmptyString(raw.url),
      sortOrder: {
        locationOffset: extractLocationOffset(raw),
        createdAt: getItemCreatedAt(raw),
        remoteHighlightId: highlightId,
      },
      updatedAt,
    };

    const bucket = highlightsByDocId.get(docId);
    if (bucket) {
      bucket.push(highlight);
    } else {
      highlightsByDocId.set(docId, [highlight]);
    }
  }

  const bundles: RemoteDocBundle[] = [];

  for (const [docId, rawDoc] of docsById.entries()) {
    const docMeta = parseRemoteDocumentMeta(rawDoc, docId);
    const docChildNotes = notesByParentId.get(docId) ?? [];
    const inlineDocNote = normalizeMultilineText(rawDoc.notes);
    const childDocNoteTexts = docChildNotes.map((n) => normalizeMultilineText(n.content));
    const mergedDocNote = deduplicateNotes(inlineDocNote, childDocNoteTexts);

    let docNoteUpdatedAt = docMeta.updatedAt;
    for (const childNote of docChildNotes) {
      docNoteUpdatedAt = maxIsoTimestamp(docNoteUpdatedAt, getItemUpdatedAt(childNote));
    }

    const documentNotes: readonly RemoteDocumentNote[] =
      mergedDocNote.length > 0
        ? [
            {
              sourceId: READWISE_READER_SOURCE_ID,
              remoteNoteId: docId,
              text: mergedDocNote,
              updatedAt: docNoteUpdatedAt,
            },
          ]
        : [];

    const docHighlights = highlightsByDocId.get(docId) ?? [];
    docHighlights.sort(compareHighlights);

    const isComplete = params.completeChildrenDocIds
      ? params.completeChildrenDocIds.has(docId)
      : Boolean(params.isCompleteChildrenSnapshot);

    bundles.push({
      doc: docMeta,
      documentNotes,
      highlights: docHighlights,
      isCompleteChildrenSnapshot: isComplete,
    });
  }

  bundles.sort((a, b) => {
    const updatedDiff = compareLex(a.doc.updatedAt, b.doc.updatedAt);
    if (updatedDiff !== 0) {
      return updatedDiff;
    }
    return compareLex(a.doc.remoteDocId, b.doc.remoteDocId);
  });

  return bundles;
}
