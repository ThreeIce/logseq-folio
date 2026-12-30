import type { SourceId, UserFacingError } from '../domain/types';
import type { ProgressDescriptor } from '../i18n/descriptors';

export interface CatalogEntry {
  readonly sourceId?: SourceId;
  readonly remoteDocId: string;
  readonly title: string;
  readonly authors: readonly string[];
  readonly publication: string | null;
  readonly sourceUrl: string | null;
  readonly readerUrl: string | null;
  readonly sourceItemUrl?: string | null;
  readonly tags: readonly string[];
  readonly collections?: readonly string[];
  readonly doi?: string | null;
  readonly isbn?: string | null;
  readonly citationKey?: string | null;
  readonly category: string | null;
  readonly location: string | null;
  readonly hasHighlight: boolean;
  readonly hasDocumentNote: boolean;
  readonly savedAt: string | null;
  readonly updatedAt: string;
  readonly sortTimestampMs: number;
}

export type CatalogCompleteness = 'phase1_library_only' | 'complete';

export interface CatalogDocsCacheV2 {
  readonly version: 2;
  readonly sourceId: SourceId;
  readonly tokenFingerprint: string;
  readonly includesPureFeed: boolean;
  readonly completeness: CatalogCompleteness;
  readonly lastUpdatedAfter: string | null;
  readonly lastVersion: number | null;
  readonly lastSyncedAt: string | null;
  readonly entries: readonly CatalogEntry[];
}

export type CatalogFreshnessState =
  | { readonly kind: 'empty' }
  | {
      readonly kind: 'cold_phase1_library';
      readonly loadedCount: number;
      readonly currentLocation: string;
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
  readonly payload: unknown;
  readonly scanStartedAt: string;
  readonly maxRemoteUpdatedAt?: string | null;
  readonly updatedAfterUsed?: string | null;
  readonly includePureFeed?: boolean;
  readonly lastVersion?: number | null;
  readonly evictedDocIds?: readonly string[];
  readonly userId?: string | null;
  readonly token: string;
}

export interface CatalogStoragePort {
  readText(key: string): Promise<string | null>;
  writeText(key: string, content: string): Promise<void>;
  remove(key: string): Promise<void>;
}
