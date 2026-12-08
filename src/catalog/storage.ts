import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import type {
  CachedHighlightRecord,
  CatalogCompleteness,
  CatalogDocsCacheV1,
  CatalogEntry,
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isCatalogCompleteness(value: unknown): value is CatalogCompleteness {
  return value === 'phase1_library_only' || value === 'complete';
}

function parseCatalogEntry(raw: unknown): CatalogEntry | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  if (
    !isNonEmptyString(raw.remoteDocId) ||
    typeof raw.title !== 'string' ||
    !isStringArray(raw.authors) ||
    !isNullableString(raw.publication) ||
    !isNullableString(raw.sourceUrl) ||
    !isNullableString(raw.readerUrl) ||
    !isStringArray(raw.tags) ||
    !isNullableString(raw.category) ||
    !isNullableString(raw.location) ||
    typeof raw.hasHighlight !== 'boolean' ||
    typeof raw.hasDocumentNote !== 'boolean' ||
    !isNullableString(raw.savedAt) ||
    typeof raw.updatedAt !== 'string' ||
    typeof raw.sortTimestampMs !== 'number' ||
    !Number.isFinite(raw.sortTimestampMs)
  ) {
    return null;
  }
  return {
    remoteDocId: raw.remoteDocId,
    title: raw.title,
    authors: [...raw.authors],
    publication: raw.publication,
    sourceUrl: raw.sourceUrl,
    readerUrl: raw.readerUrl,
    tags: [...raw.tags],
    category: raw.category,
    location: raw.location,
    hasHighlight: raw.hasHighlight,
    hasDocumentNote: raw.hasDocumentNote,
    savedAt: raw.savedAt,
    updatedAt: raw.updatedAt,
    sortTimestampMs: raw.sortTimestampMs,
  };
}

function parseCachedHighlight(raw: unknown): CachedHighlightRecord | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  const locationValid =
    raw.locationOffset === null ||
    (typeof raw.locationOffset === 'number' && Number.isFinite(raw.locationOffset));
  if (
    !isNonEmptyString(raw.id) ||
    !isNonEmptyString(raw.parentDocId) ||
    typeof raw.content !== 'string' ||
    typeof raw.notes !== 'string' ||
    !isStringArray(raw.tags) ||
    !isNullableString(raw.url) ||
    !locationValid ||
    typeof raw.createdAt !== 'string' ||
    typeof raw.updatedAt !== 'string'
  ) {
    return null;
  }
  return {
    id: raw.id,
    parentDocId: raw.parentDocId,
    content: raw.content,
    notes: raw.notes,
    tags: [...raw.tags],
    url: raw.url,
    locationOffset: raw.locationOffset as number | null,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

export function parseCatalogDocsCache(raw: string): CatalogDocsCacheV1 | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) {
    return null;
  }
  if (
    parsed.version !== 1 ||
    !isNonEmptyString(parsed.tokenFingerprint) ||
    typeof parsed.includesPureFeed !== 'boolean' ||
    !isCatalogCompleteness(parsed.completeness) ||
    !isNullableString(parsed.lastUpdatedAfter) ||
    !isNullableString(parsed.lastSyncedAt) ||
    !Array.isArray(parsed.entries)
  ) {
    return null;
  }
  const entries: CatalogEntry[] = [];
  for (const rawEntry of parsed.entries) {
    const entry = parseCatalogEntry(rawEntry);
    if (entry === null) {
      return null;
    }
    entries.push(entry);
  }
  return {
    version: 1,
    tokenFingerprint: parsed.tokenFingerprint,
    includesPureFeed: parsed.includesPureFeed,
    completeness: parsed.completeness,
    lastUpdatedAfter: parsed.lastUpdatedAfter,
    lastSyncedAt: parsed.lastSyncedAt,
    entries,
  };
}

export function parseCatalogHighlightsCache(raw: string): CatalogHighlightsCacheV1 | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) {
    return null;
  }
  if (
    parsed.version !== 1 ||
    !isNonEmptyString(parsed.tokenFingerprint) ||
    !isNullableString(parsed.highlightsSyncedThrough) ||
    !isPlainObject(parsed.byDocId)
  ) {
    return null;
  }
  const byDocId: Record<string, readonly CachedHighlightRecord[]> = {};
  for (const [docId, rawList] of Object.entries(parsed.byDocId)) {
    if (!Array.isArray(rawList)) {
      return null;
    }
    const list: CachedHighlightRecord[] = [];
    for (const item of rawList) {
      const record = parseCachedHighlight(item);
      if (record === null) {
        return null;
      }
      list.push(record);
    }
    byDocId[docId] = list;
  }
  return {
    version: 1,
    tokenFingerprint: parsed.tokenFingerprint,
    highlightsSyncedThrough: parsed.highlightsSyncedThrough,
    byDocId,
  };
}

class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();

  enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const resultPromise = previous.then(task, task);
    const nextTail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, nextTail);
    void nextTail.finally(() => {
      if (this.tails.get(key) === nextTail) {
        this.tails.delete(key);
      }
    });
    return resultPromise;
  }
}

export function createLogseqFileStorageAdapter(
  sdk: Pick<ILSPluginUser, 'FileStorage'>,
): CatalogStoragePort {
  const queue = new KeyedSerialQueue();
  const fs = sdk.FileStorage;

  return {
    readText(key: string): Promise<string | null> {
      return queue.enqueue(key, async () => {
        const exists = await fs.hasItem(key);
        if (!exists) {
          return null;
        }
        const value: unknown = await fs.getItem(key);
        return typeof value === 'string' ? value : null;
      });
    },
    writeText(key: string, content: string): Promise<void> {
      return queue.enqueue(key, async () => {
        await fs.setItem(key, content);
      });
    },
    remove(key: string): Promise<void> {
      return queue.enqueue(key, async () => {
        const exists = await fs.hasItem(key);
        if (!exists) {
          return;
        }
        await fs.removeItem(key);
      });
    },
  };
}

export class CatalogCacheStorage {
  private readonly port: CatalogStoragePort;
  private readonly queue = new KeyedSerialQueue();

  constructor(port: CatalogStoragePort) {
    this.port = port;
  }

  readDocs(configPageUuid: string): Promise<CatalogDocsCacheV1 | null> {
    const key = catalogDocsFileKey(configPageUuid);
    return this.queue.enqueue(key, async () => {
      const raw = await this.port.readText(key);
      if (raw === null) {
        return null;
      }
      return parseCatalogDocsCache(raw);
    });
  }

  writeDocs(configPageUuid: string, cache: CatalogDocsCacheV1): Promise<void> {
    const key = catalogDocsFileKey(configPageUuid);
    const serialized = JSON.stringify(cache);
    return this.queue.enqueue(key, async () => {
      await this.port.writeText(key, serialized);
    });
  }

  removeDocs(configPageUuid: string): Promise<void> {
    const key = catalogDocsFileKey(configPageUuid);
    return this.queue.enqueue(key, async () => {
      await this.port.remove(key);
    });
  }

  readHighlights(configPageUuid: string): Promise<CatalogHighlightsCacheV1 | null> {
    const key = catalogHighlightsFileKey(configPageUuid);
    return this.queue.enqueue(key, async () => {
      const raw = await this.port.readText(key);
      if (raw === null) {
        return null;
      }
      return parseCatalogHighlightsCache(raw);
    });
  }

  writeHighlights(configPageUuid: string, cache: CatalogHighlightsCacheV1): Promise<void> {
    const key = catalogHighlightsFileKey(configPageUuid);
    const serialized = JSON.stringify(cache);
    return this.queue.enqueue(key, async () => {
      await this.port.writeText(key, serialized);
    });
  }

  removeHighlights(configPageUuid: string): Promise<void> {
    const key = catalogHighlightsFileKey(configPageUuid);
    return this.queue.enqueue(key, async () => {
      await this.port.remove(key);
    });
  }

  async removeAll(configPageUuid: string): Promise<void> {
    await Promise.all([this.removeDocs(configPageUuid), this.removeHighlights(configPageUuid)]);
  }
}
