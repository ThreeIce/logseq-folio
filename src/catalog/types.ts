import type { UserFacingError } from '../domain/types';
import type { ProgressDescriptor } from '../i18n/descriptors';
import type { RawReaderItem, ReaderLocationFilter } from '../sources/readwise/http-client';
import type { SyncCatalogCoverage } from '../sources/readwise/hydrator';
import type { CachedHighlightRecord } from '../sources/readwise/parser';

export type { CachedHighlightRecord };

export interface CatalogEntry {
  readonly remoteDocId: string;
  readonly title: string;
  readonly authors: readonly string[];
  readonly publication: string | null;
  readonly sourceUrl: string | null;
  readonly readerUrl: string | null;
  readonly tags: readonly string[];
  readonly category: string | null;
  readonly location: string | null;
  readonly hasHighlight: boolean;
  readonly hasDocumentNote: boolean;
  readonly savedAt: string | null;
  readonly updatedAt: string;
  readonly sortTimestampMs: number;
}

export function isPureFeedCatalogEntry(entry: CatalogEntry): boolean {
  return entry.location === 'feed' && !entry.hasHighlight && !entry.hasDocumentNote;
}

export type CatalogCompleteness = 'phase1_library_only' | 'complete';

export interface CatalogDocsCacheV1 {
  readonly version: 1;
  readonly tokenFingerprint: string;
  readonly includesPureFeed: boolean;
  readonly completeness: CatalogCompleteness;
  readonly lastUpdatedAfter: string | null;
  readonly lastSyncedAt: string | null;
  readonly entries: readonly CatalogEntry[];
}

export interface CatalogHighlightsCacheV1 {
  readonly version: 1;
  readonly tokenFingerprint: string;
  readonly highlightsSyncedThrough: string | null;
  readonly byDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>>;
}

export type CatalogFreshnessState =
  | { readonly kind: 'empty' }
  | {
      readonly kind: 'cold_phase1_library';
      readonly loadedCount: number;
      readonly currentLocation: ReaderLocationFilter;
      readonly detail: ProgressDescriptor;
    }
  | {
      readonly kind: 'cold_phase2_annotations';
      readonly loadedCount: number;
      readonly detail: ProgressDescriptor;
    }
  | {
      readonly kind: 'cold_full_all';
      readonly loadedCount: number;
      readonly detail: ProgressDescriptor;
    }
  | {
      readonly kind: 'expanding_feed';
      readonly loadedCount: number;
      readonly detail: ProgressDescriptor;
    }
  | {
      readonly kind: 'refreshing_incremental';
      readonly loadedCount: number;
    }
  | {
      readonly kind: 'rebuilding';
      readonly phase: 'library' | 'annotations' | 'all';
      readonly loadedCount: number;
      readonly detail: ProgressDescriptor;
    }
  | {
      readonly kind: 'ready';
      readonly completeness: CatalogCompleteness;
      readonly loadedCount: number;
      readonly lastSyncedAt: string | null;
      readonly lastError: UserFacingError | null;
    };

export interface CatalogSnapshotView {
  readonly freshness: CatalogFreshnessState;
  readonly entries: readonly CatalogEntry[];
  readonly includesPureFeed: boolean;
  readonly lastSyncedAt: string | null;
}

export interface CatalogIngestSyncParams {
  readonly rawItems: readonly RawReaderItem[];
  readonly coverage: SyncCatalogCoverage;
  readonly scanStartedAt: string;
  readonly maxRemoteUpdatedAt: string | null;
  readonly updatedAfterUsed: string | null;
  readonly includePureFeed: boolean;
  readonly token: string;
}

export interface CatalogStoragePort {
  readText(key: string): Promise<string | null>;
  writeText(key: string, content: string): Promise<void>;
  remove(key: string): Promise<void>;
}
