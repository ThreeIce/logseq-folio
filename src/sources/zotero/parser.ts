import type {
  RemoteDocumentMeta,
  RemoteDocumentNote,
  RemoteHighlight,
  TaxonomyTerm,
} from '../../domain/types';
import type { ZoteroCollectionTree } from './collections';
import { resolveZoteroAuthors, type ZoteroCreatorLike } from './creator-roles';
import { ZOTERO_SOURCE_ID } from './errors';
import { zoteroHtmlToMarkdown } from './html-to-markdown';
import type { RawZoteroItem, RawZoteroItemData, RawZoteroItemMeta } from './http-client';

const FALLBACK_EPOCH_ISO = '1970-01-01T00:00:00.000Z';

const PUBLICATION_FIELDS = [
  'publicationTitle',
  'bookTitle',
  'proceedingsTitle',
  'websiteTitle',
  'blogTitle',
  'forumTitle',
  'publisher',
  'university',
  'institution',
] as const;

export type ZoteroItemKind =
  | 'top_item'
  | 'standalone_attachment'
  | 'child_attachment'
  | 'standalone_note'
  | 'child_note'
  | 'annotation'
  | 'unknown';

export interface ZoteroAnnotationSortKey {
  readonly normalizedSortIndex: string;
  readonly dateAdded: string;
  readonly key: string;
}

export type ParsedZoteroAnnotation =
  | {
      readonly kind: 'note';
      readonly note: RemoteDocumentNote;
      readonly sortKey: ZoteroAnnotationSortKey;
    }
  | {
      readonly kind: 'highlight';
      readonly highlight: RemoteHighlight;
      readonly sortKey: ZoteroAnnotationSortKey;
    };

export interface ExtractedZoteroTags {
  readonly tags: readonly string[];
  readonly manualTags: readonly string[];
}

export interface ExtractedZoteroCollections {
  readonly collections: readonly TaxonomyTerm[];
  readonly rawCollectionKeys: readonly string[];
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

function normalizeMultilineText(value: unknown): string {
  if (typeof value !== 'string') {
    return '';
  }
  const unified = value.replace(/\r\n?/g, '\n');
  return unified.trim().length > 0 ? unified.trim() : '';
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function getItemData(rawItem: RawZoteroItem | null | undefined): RawZoteroItemData | undefined {
  if (!rawItem || !isPlainObject(rawItem.data)) {
    return undefined;
  }
  return rawItem.data as RawZoteroItemData;
}

function getItemMeta(rawItem: RawZoteroItem | null | undefined): RawZoteroItemMeta | undefined {
  if (!rawItem || !isPlainObject(rawItem.meta)) {
    return undefined;
  }
  return rawItem.meta as RawZoteroItemMeta;
}

export function buildZoteroItemUrl(itemKey: string): string {
  return `zotero://select/library/items/${itemKey}`;
}

export function buildZoteroAnnotationUrl(
  attachmentKey: string,
  annotationKey: string,
  page: number | null,
): string {
  if (page !== null) {
    return `zotero://open-pdf/library/items/${attachmentKey}?page=${page}&annotation=${annotationKey}`;
  }
  return `zotero://open-pdf/library/items/${attachmentKey}?annotation=${annotationKey}`;
}

export function parseAnnotationPage(annotationPosition: unknown): number | null {
  let candidate: unknown = annotationPosition;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return null;
    }
  }
  if (!isPlainObject(candidate)) {
    return null;
  }
  const pageIndex = candidate.pageIndex;
  if (typeof pageIndex === 'number' && Number.isInteger(pageIndex) && pageIndex >= 0) {
    return pageIndex + 1;
  }
  return null;
}

export function isZoteroTrashed(rawItem: RawZoteroItem | null | undefined): boolean {
  const data = getItemData(rawItem);
  return data?.deleted === 1 || data?.deleted === true;
}

export function getZoteroItemKey(rawItem: RawZoteroItem | null | undefined): string | null {
  if (!rawItem) {
    return null;
  }
  return readNonEmptyString(getItemData(rawItem)?.key) ?? readNonEmptyString(rawItem.key);
}

export function getZoteroParentItemKey(rawItem: RawZoteroItem | null | undefined): string | null {
  return readNonEmptyString(getItemData(rawItem)?.parentItem);
}

export function classifyZoteroItem(rawItem: RawZoteroItem): ZoteroItemKind {
  const data = getItemData(rawItem);
  const itemType = readNonEmptyString(data?.itemType);
  if (itemType === null) {
    return 'unknown';
  }
  const parentItem = readNonEmptyString(data?.parentItem);
  if (itemType === 'annotation') {
    return 'annotation';
  }
  if (itemType === 'note') {
    return parentItem === null ? 'standalone_note' : 'child_note';
  }
  if (itemType === 'attachment') {
    return parentItem === null ? 'standalone_attachment' : 'child_attachment';
  }
  return parentItem === null ? 'top_item' : 'unknown';
}

const ANNOTATABLE_FILE_CONTENT_TYPES = new Set<string>([
  'application/pdf',
  'application/epub+zip',
]);

const SNAPSHOT_LINK_MODES = new Set<string>(['imported_url', 'imported_file']);

export function canZoteroAttachmentHaveChildren(rawItem: RawZoteroItem): boolean {
  const kind = classifyZoteroItem(rawItem);
  if (kind !== 'child_attachment' && kind !== 'standalone_attachment') {
    return false;
  }
  const data = getItemData(rawItem);
  const linkMode = readNonEmptyString(data?.linkMode)?.toLowerCase() ?? null;
  if (linkMode === 'linked_url') {
    return false;
  }
  const contentType = readNonEmptyString(data?.contentType)?.toLowerCase() ?? null;
  if (contentType !== null) {
    if (ANNOTATABLE_FILE_CONTENT_TYPES.has(contentType)) {
      return true;
    }
    if (contentType === 'text/html') {
      return linkMode === null || SNAPSHOT_LINK_MODES.has(linkMode);
    }
    return false;
  }
  const filename = readNonEmptyString(data?.filename)?.toLowerCase() ?? null;
  if (filename !== null) {
    if (filename.endsWith('.pdf') || filename.endsWith('.epub')) {
      return true;
    }
    if (
      (filename.endsWith('.html') || filename.endsWith('.htm')) &&
      (linkMode === null || SNAPSHOT_LINK_MODES.has(linkMode))
    ) {
      return true;
    }
  }
  return false;
}

function parseSingleStrictDate(value: unknown): string | null {
  const trimmed = readNonEmptyString(value);
  if (trimmed === null) {
    return null;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(trimmed);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

export function parseStrictPublishedDate(metaParsedDate: unknown, rawDate: unknown): string | null {
  return parseSingleStrictDate(metaParsedDate) ?? parseSingleStrictDate(rawDate);
}

export function extractZoteroTags(rawTags: unknown): ExtractedZoteroTags {
  if (!Array.isArray(rawTags)) {
    return { tags: [], manualTags: [] };
  }
  const tags: string[] = [];
  const tagsSeen = new Set<string>();
  const manualTags: string[] = [];
  const manualSeen = new Set<string>();

  for (const entry of rawTags) {
    if (!isPlainObject(entry)) {
      continue;
    }
    const name = readNonEmptyString(entry.tag);
    if (name === null) {
      continue;
    }
    if (!tagsSeen.has(name)) {
      tagsSeen.add(name);
      tags.push(name);
    }
    if (entry.type !== 1 && !manualSeen.has(name)) {
      manualSeen.add(name);
      manualTags.push(name);
    }
  }

  return { tags, manualTags };
}

export function extractZoteroCollections(
  rawCollectionKeys: unknown,
  collectionTree?: ZoteroCollectionTree,
): ExtractedZoteroCollections {
  if (!Array.isArray(rawCollectionKeys)) {
    return { collections: [], rawCollectionKeys: [] };
  }
  const keys: string[] = [];
  const seen = new Set<string>();
  const collections: TaxonomyTerm[] = [];

  for (const entry of rawCollectionKeys) {
    const key = readNonEmptyString(entry);
    if (key === null || seen.has(key)) {
      continue;
    }
    seen.add(key);
    keys.push(key);
    const node = collectionTree?.byKey.get(key);
    if (node) {
      collections.push({ segments: node.pathSegments });
    }
  }

  return { collections, rawCollectionKeys: keys };
}

function resolvePublication(data: RawZoteroItemData): string | null {
  for (const field of PUBLICATION_FIELDS) {
    const value = readNonEmptyString(data[field]);
    if (value !== null) {
      return value;
    }
  }
  return null;
}

export function parseZoteroDocument(
  rawItem: RawZoteroItem,
  collectionTree?: ZoteroCollectionTree,
): RemoteDocumentMeta | null {
  const kind = classifyZoteroItem(rawItem);
  if (kind !== 'top_item' && kind !== 'standalone_attachment') {
    return null;
  }
  const data = getItemData(rawItem);
  const key = getZoteroItemKey(rawItem);
  if (!data || key === null) {
    return null;
  }
  const itemType = readNonEmptyString(data.itemType) ?? '';
  const meta = getItemMeta(rawItem);

  const title =
    kind === 'standalone_attachment'
      ? (readNonEmptyString(data.filename) ?? readNonEmptyString(data.title) ?? key)
      : (readNonEmptyString(data.title) ?? key);

  const creators = Array.isArray(data.creators)
    ? (data.creators.filter((entry) => isPlainObject(entry)) as ZoteroCreatorLike[])
    : [];
  const { authors, allAuthors } = resolveZoteroAuthors(itemType, creators);

  const doi = readNonEmptyString(data.DOI);
  const isbn = readNonEmptyString(data.ISBN);
  const citationKey = readNonEmptyString(data.citationKey);
  const rawUrl = readNonEmptyString(data.url);
  const sourceUrl = rawUrl ?? (doi !== null ? `https://doi.org/${doi}` : null);
  const publication = resolvePublication(data);
  const summary = readNonEmptyString(data.abstractNote);
  const publishedDate = parseStrictPublishedDate(meta?.parsedDate, data.date);
  const savedAt = readNonEmptyString(data.dateAdded);
  const updatedAt = readNonEmptyString(data.dateModified) ?? savedAt ?? FALLBACK_EPOCH_ISO;
  const { tags, manualTags } = extractZoteroTags(data.tags);
  const { collections } = extractZoteroCollections(data.collections, collectionTree);

  return {
    sourceId: ZOTERO_SOURCE_ID,
    remoteDocId: key,
    title,
    authors,
    allAuthors,
    sourceUrl,
    publication,
    summary,
    publishedDate,
    savedAt,
    doi,
    isbn,
    citationKey,
    tags,
    manualTags,
    collections,
    sourceItemUrl: buildZoteroItemUrl(key),
    location: null,
    category: itemType,
    updatedAt,
  };
}

export function parseZoteroChildNote(rawItem: RawZoteroItem): RemoteDocumentNote | null {
  if (classifyZoteroItem(rawItem) !== 'child_note') {
    return null;
  }
  const data = getItemData(rawItem);
  const key = getZoteroItemKey(rawItem);
  if (!data || key === null) {
    return null;
  }
  const text = zoteroHtmlToMarkdown(typeof data.note === 'string' ? data.note : '');
  const updatedAt =
    readNonEmptyString(data.dateModified) ??
    readNonEmptyString(data.dateAdded) ??
    FALLBACK_EPOCH_ISO;

  return {
    sourceId: ZOTERO_SOURCE_ID,
    remoteNoteId: key,
    text,
    sourceItemUrl: buildZoteroItemUrl(key),
    updatedAt,
  };
}

export function normalizeAnnotationSortIndex(raw: unknown): string {
  const trimmed = readNonEmptyString(raw);
  if (trimmed === null) {
    return '';
  }
  return trimmed
    .split('|')
    .map((segment) => {
      const clean = segment.trim();
      return /^\d+$/.test(clean) ? clean.padStart(8, '0') : clean;
    })
    .join('|');
}

function parseFirstSortIndexSegment(raw: unknown): number | null {
  const trimmed = readNonEmptyString(raw);
  if (trimmed === null) {
    return null;
  }
  const first = trimmed.split('|')[0]?.trim() ?? '';
  if (!/^\d+$/.test(first)) {
    return null;
  }
  const parsed = Number(first);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function compareAnnotationSortKeys(
  a: ZoteroAnnotationSortKey,
  b: ZoteroAnnotationSortKey,
): number {
  const aHasIndex = a.normalizedSortIndex.length > 0;
  const bHasIndex = b.normalizedSortIndex.length > 0;
  if (aHasIndex && !bHasIndex) return -1;
  if (!aHasIndex && bHasIndex) return 1;
  if (aHasIndex && bHasIndex) {
    const byIndex = compareLex(a.normalizedSortIndex, b.normalizedSortIndex);
    if (byIndex !== 0) return byIndex;
  }
  const byDate = compareLex(a.dateAdded, b.dateAdded);
  if (byDate !== 0) return byDate;
  return compareLex(a.key, b.key);
}

export function sortZoteroAnnotations<T extends { readonly sortKey: ZoteroAnnotationSortKey }>(
  items: readonly T[],
): T[] {
  return [...items].sort((a, b) => compareAnnotationSortKeys(a.sortKey, b.sortKey));
}

export function parseZoteroAnnotation(rawItem: RawZoteroItem): ParsedZoteroAnnotation | null {
  if (classifyZoteroItem(rawItem) !== 'annotation') {
    return null;
  }
  const data = getItemData(rawItem);
  const key = getZoteroItemKey(rawItem);
  const attachmentKey = getZoteroParentItemKey(rawItem);
  if (!data || key === null || attachmentKey === null) {
    return null;
  }

  const annotationType = readNonEmptyString(data.annotationType)?.toLowerCase() ?? '';
  const annotationText = normalizeMultilineText(data.annotationText);
  const annotationComment = normalizeMultilineText(data.annotationComment);
  const page = parseAnnotationPage(data.annotationPosition);
  const sourceItemUrl = buildZoteroAnnotationUrl(attachmentKey, key, page);
  const dateAdded = readNonEmptyString(data.dateAdded) ?? FALLBACK_EPOCH_ISO;
  const updatedAt = readNonEmptyString(data.dateModified) ?? dateAdded;
  const sortKey: ZoteroAnnotationSortKey = {
    normalizedSortIndex: normalizeAnnotationSortIndex(data.annotationSortIndex),
    dateAdded,
    key,
  };

  if (annotationType === 'note' || annotationType === 'text') {
    const text = (annotationComment.length > 0 ? annotationComment : annotationText).trim();
    if (text.length === 0) {
      return null;
    }
    return {
      kind: 'note',
      note: {
        sourceId: ZOTERO_SOURCE_ID,
        remoteNoteId: key,
        text,
        sourceItemUrl,
        updatedAt,
      },
      sortKey,
    };
  }

  if (annotationType === 'highlight' || annotationType === 'underline') {
    if (annotationText.length === 0 && annotationComment.length === 0) {
      return null;
    }
    const { tags } = extractZoteroTags(data.tags);
    return {
      kind: 'highlight',
      highlight: {
        sourceId: ZOTERO_SOURCE_ID,
        remoteHighlightId: key,
        text: annotationText,
        note: annotationComment,
        tags,
        sourceItemUrl,
        sortOrder: {
          locationOffset: parseFirstSortIndexSegment(data.annotationSortIndex),
          createdAt: dateAdded,
          remoteHighlightId: key,
        },
        updatedAt,
      },
      sortKey,
    };
  }

  if (annotationType === 'image' || annotationType === 'ink') {
    if (annotationComment.length === 0) {
      return null;
    }
    const { tags } = extractZoteroTags(data.tags);
    return {
      kind: 'highlight',
      highlight: {
        sourceId: ZOTERO_SOURCE_ID,
        remoteHighlightId: key,
        text: annotationType === 'image' ? '[Image]' : '[Ink]',
        note: annotationComment,
        tags,
        sourceItemUrl,
        sortOrder: {
          locationOffset: parseFirstSortIndexSegment(data.annotationSortIndex),
          createdAt: dateAdded,
          remoteHighlightId: key,
        },
        updatedAt,
      },
      sortKey,
    };
  }

  return null;
}
