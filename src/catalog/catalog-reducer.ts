import type {
  CatalogCompleteness,
  CatalogDocsCacheV1,
  CatalogEntry,
  CatalogFreshnessState,
  CatalogSnapshotView,
} from './types';

export interface CatalogState {
  readonly boundConfigPageUuid: string | null;
  readonly tokenFingerprint: string | null;
  readonly docsById: ReadonlyMap<string, CatalogEntry>;
  readonly sortedEntries: readonly CatalogEntry[];
  readonly completeness: CatalogCompleteness | null;
  readonly includesPureFeed: boolean;
  readonly lastUpdatedAfter: string | null;
  readonly lastSyncedAt: string | null;
  readonly lastRefreshCompletedAtMs: number | null;
  readonly freshness: CatalogFreshnessState;
}

export interface CatalogStatePatch {
  readonly tokenFingerprint?: string | null;
  readonly docsById?: ReadonlyMap<string, CatalogEntry>;
  readonly completeness?: CatalogCompleteness | null;
  readonly includesPureFeed?: boolean;
  readonly lastUpdatedAfter?: string | null;
  readonly lastSyncedAt?: string | null;
  readonly lastRefreshCompletedAtMs?: number | null;
  readonly freshness?: CatalogFreshnessState;
}

export function compareEntriesDesc(a: CatalogEntry, b: CatalogEntry): number {
  const timeDiff = b.sortTimestampMs - a.sortTimestampMs;
  if (timeDiff !== 0) {
    return timeDiff;
  }
  if (a.remoteDocId < b.remoteDocId) return -1;
  if (a.remoteDocId > b.remoteDocId) return 1;
  return 0;
}

function sortDocsMap(docsById: ReadonlyMap<string, CatalogEntry>): readonly CatalogEntry[] {
  if (docsById.size === 0) {
    return [];
  }
  return Array.from(docsById.values()).sort(compareEntriesDesc);
}

export function createInitialCatalogState(includePureFeed = false): CatalogState {
  return {
    boundConfigPageUuid: null,
    tokenFingerprint: null,
    docsById: new Map(),
    sortedEntries: [],
    completeness: null,
    includesPureFeed: includePureFeed,
    lastUpdatedAfter: null,
    lastSyncedAt: null,
    lastRefreshCompletedAtMs: null,
    freshness: { kind: 'empty' },
  };
}

export function projectCatalogView(state: CatalogState): CatalogSnapshotView {
  return {
    freshness: state.freshness,
    entries: state.sortedEntries,
    includesPureFeed: state.includesPureFeed,
    lastSyncedAt: state.lastSyncedAt,
  };
}

export function bindCatalogGraphState(
  configPageUuid: string,
  includePureFeed: boolean,
): CatalogState {
  return {
    ...createInitialCatalogState(includePureFeed),
    boundConfigPageUuid: configPageUuid,
  };
}

export function unbindCatalogGraphState(): CatalogState {
  return createInitialCatalogState(false);
}

export function resetCatalogCacheState(
  state: CatalogState,
  tokenFingerprint: string,
  includePureFeed: boolean,
): CatalogState {
  return {
    boundConfigPageUuid: state.boundConfigPageUuid,
    tokenFingerprint,
    docsById: new Map(),
    sortedEntries: [],
    completeness: null,
    includesPureFeed: includePureFeed,
    lastUpdatedAfter: null,
    lastSyncedAt: null,
    lastRefreshCompletedAtMs: null,
    freshness: { kind: 'empty' },
  };
}

export function hydrateDocsState(
  state: CatalogState,
  persisted: CatalogDocsCacheV1,
  tokenFingerprint: string,
): CatalogState {
  const docsById = new Map<string, CatalogEntry>();
  for (const entry of persisted.entries) {
    docsById.set(entry.remoteDocId, entry);
  }
  const sortedEntries = sortDocsMap(docsById);
  return {
    boundConfigPageUuid: state.boundConfigPageUuid,
    tokenFingerprint,
    docsById,
    sortedEntries,
    completeness: persisted.completeness,
    includesPureFeed: persisted.includesPureFeed,
    lastUpdatedAfter: persisted.lastUpdatedAfter,
    lastSyncedAt: persisted.lastSyncedAt,
    lastRefreshCompletedAtMs: null,
    freshness: {
      kind: 'ready',
      completeness: persisted.completeness,
      loadedCount: docsById.size,
      lastSyncedAt: persisted.lastSyncedAt,
      lastError: null,
    },
  };
}

export function setCatalogFreshness(
  state: CatalogState,
  freshness: CatalogFreshnessState,
): CatalogState {
  return {
    ...state,
    freshness,
  };
}

export function upsertCatalogEntries(
  state: CatalogState,
  entries: readonly CatalogEntry[],
): CatalogState {
  if (entries.length === 0) {
    return state;
  }
  const nextDocs = new Map(state.docsById);
  for (const entry of entries) {
    nextDocs.set(entry.remoteDocId, entry);
  }
  return {
    ...state,
    docsById: nextDocs,
    sortedEntries: sortDocsMap(nextDocs),
  };
}

export function replaceCatalogEntries(
  state: CatalogState,
  entries: readonly CatalogEntry[],
): CatalogState {
  const nextDocs = new Map<string, CatalogEntry>();
  for (const entry of entries) {
    nextDocs.set(entry.remoteDocId, entry);
  }
  return {
    ...state,
    docsById: nextDocs,
    sortedEntries: sortDocsMap(nextDocs),
  };
}

export function applyCatalogPatch(state: CatalogState, patch: CatalogStatePatch): CatalogState {
  const nextDocs = patch.docsById ?? state.docsById;
  const docsChanged = patch.docsById !== undefined && patch.docsById !== state.docsById;
  return {
    boundConfigPageUuid: state.boundConfigPageUuid,
    tokenFingerprint:
      patch.tokenFingerprint !== undefined ? patch.tokenFingerprint : state.tokenFingerprint,
    docsById: nextDocs,
    sortedEntries: docsChanged ? sortDocsMap(nextDocs) : state.sortedEntries,
    completeness: patch.completeness !== undefined ? patch.completeness : state.completeness,
    includesPureFeed:
      patch.includesPureFeed !== undefined ? patch.includesPureFeed : state.includesPureFeed,
    lastUpdatedAfter:
      patch.lastUpdatedAfter !== undefined ? patch.lastUpdatedAfter : state.lastUpdatedAfter,
    lastSyncedAt: patch.lastSyncedAt !== undefined ? patch.lastSyncedAt : state.lastSyncedAt,
    lastRefreshCompletedAtMs:
      patch.lastRefreshCompletedAtMs !== undefined
        ? patch.lastRefreshCompletedAtMs
        : state.lastRefreshCompletedAtMs,
    freshness: patch.freshness !== undefined ? patch.freshness : state.freshness,
  };
}

export function evictCatalogDoc(
  state: CatalogState,
  remoteDocId: string,
): { readonly state: CatalogState; readonly removed: boolean } {
  if (!state.docsById.has(remoteDocId)) {
    return { state, removed: false };
  }
  const nextDocs = new Map(state.docsById);
  nextDocs.delete(remoteDocId);
  const nextFreshness: CatalogFreshnessState =
    state.freshness.kind === 'ready'
      ? { ...state.freshness, loadedCount: nextDocs.size }
      : state.freshness;
  return {
    removed: true,
    state: {
      ...state,
      docsById: nextDocs,
      sortedEntries: sortDocsMap(nextDocs),
      freshness: nextFreshness,
    },
  };
}

export function pruneCatalogEntries(
  state: CatalogState,
  predicate: (entry: CatalogEntry) => boolean,
): { readonly state: CatalogState; readonly removed: boolean } {
  let removed = false;
  const nextDocs = new Map<string, CatalogEntry>();
  for (const [docId, entry] of state.docsById.entries()) {
    if (predicate(entry)) {
      removed = true;
    } else {
      nextDocs.set(docId, entry);
    }
  }
  if (!removed) {
    return { state, removed: false };
  }
  return {
    removed: true,
    state: {
      ...state,
      docsById: nextDocs,
      sortedEntries: sortDocsMap(nextDocs),
    },
  };
}

export function toCatalogDocsCache(state: CatalogState): CatalogDocsCacheV1 | null {
  if (
    state.boundConfigPageUuid === null ||
    state.tokenFingerprint === null ||
    state.tokenFingerprint.length === 0 ||
    state.completeness === null
  ) {
    return null;
  }
  return {
    version: 1,
    tokenFingerprint: state.tokenFingerprint,
    includesPureFeed: state.includesPureFeed,
    completeness: state.completeness,
    lastUpdatedAfter: state.lastUpdatedAfter,
    lastSyncedAt: state.lastSyncedAt,
    entries: state.sortedEntries,
  };
}
