import type * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import type { CatalogCoordinator } from '../catalog/catalog-coordinator';
import type { CatalogState } from '../catalog/catalog-reducer';
import type { CatalogFreshnessState, CatalogIngestSyncParams } from '../catalog/types';
import type { SourceCursor } from '../config/local-config';
import type { RemoteDocBundle, SourceId, UserFacingError } from '../domain/types';
import type { ProgressDescriptor } from '../i18n/descriptors';

export class SourceAuthError extends Schema.TaggedError<SourceAuthError>()('SourceAuthError', {
  sourceId: Schema.String,
  code: Schema.String,
  status: Schema.Number,
  message: Schema.String,
}) {}

export class SourceRateLimitError extends Schema.TaggedError<SourceRateLimitError>()(
  'SourceRateLimitError',
  {
    sourceId: Schema.String,
    code: Schema.String,
    status: Schema.Number,
    message: Schema.String,
    retryAfterMs: Schema.NullOr(Schema.Number),
  },
) {}

export class SourceTransientError extends Schema.TaggedError<SourceTransientError>()(
  'SourceTransientError',
  {
    sourceId: Schema.String,
    code: Schema.String,
    status: Schema.NullOr(Schema.Number),
    message: Schema.String,
    retryAfterMs: Schema.NullOr(Schema.Number),
  },
) {}

export const SourceNotFoundReasonSchema = Schema.Literals([
  'not_found',
  'trashed',
  'child_item',
  'unsupported_item_type',
]);

export type SourceNotFoundReason = typeof SourceNotFoundReasonSchema.Type;

export class SourceNotFoundError extends Schema.TaggedError<SourceNotFoundError>()(
  'SourceNotFoundError',
  {
    sourceId: Schema.String,
    remoteDocId: Schema.String,
    message: Schema.String,
    reason: Schema.optional(SourceNotFoundReasonSchema),
  },
) {}

export type SourceError =
  | SourceAuthError
  | SourceRateLimitError
  | SourceTransientError
  | SourceNotFoundError;

export interface SourceCredentials {
  readonly token: string;
  readonly userId?: string | null;
}

export interface VerifyCredentialsResult {
  readonly ok: true;
  readonly userId?: string;
  readonly username?: string | null;
  readonly permissions?: {
    readonly library: boolean;
    readonly notes: boolean;
  };
}

export interface SourceCollectionOption {
  readonly key: string;
  readonly name: string;
  readonly parentKey: string | null;
  readonly pathSegments: readonly string[];
  readonly displayPath: string;
}

export type SourceSyncWatermark =
  | { readonly kind: 'readwise-reader'; readonly maxRemoteUpdatedAt: string | null }
  | { readonly kind: 'zotero'; readonly libraryVersion: number; readonly userId: string | null };

export interface SourceSyncContext {
  readonly credentials: SourceCredentials;
  readonly cursor: SourceCursor;
  readonly configPageUuid?: string | null;
  readonly isFullRescan: boolean;
  readonly admissionRules: unknown;
  readonly anchoredDocIds: ReadonlySet<string>;
  readonly anchoredHighlightDocIds: ReadonlySet<string>;
  readonly overlapSeconds?: number;
  readonly onPhaseChange?: (phase: 'fetching_remote' | 'hydrating_remote') => void;
  readonly onProgress?: (progress: ProgressDescriptor) => void;
}

export interface SourceSyncBatch {
  readonly bundles: readonly RemoteDocBundle[];
  readonly scanStartedAt: string;
  readonly watermark: SourceSyncWatermark;
  readonly fetchedItemCount: number;
  readonly hydratedParentCount: number;
  readonly skippedByAdmissionCount: number;
  readonly clearedRetryDocIds: readonly string[];
  readonly evictedDocIds?: readonly string[];
  readonly isFullScan: boolean;
  readonly catalogPayload?: unknown;
}

export interface AdvanceCursorParams {
  readonly prev: SourceCursor;
  readonly batch: SourceSyncBatch;
  readonly admissionRuleHash: string;
  readonly finishedAt: string;
  readonly pendingRetryDocIds: readonly string[];
  readonly fullRescan: boolean;
}

export interface SingleDocCommitGate {
  readonly commit: boolean;
  readonly includePureFeed?: boolean;
}

export interface SourceSingleDocContext {
  readonly credentials: SourceCredentials;
  readonly remoteDocId: string;
  readonly configPageUuid?: string | null;
  readonly includePureFeed?: boolean;
  readonly catalogCoordinator?: CatalogCoordinator;
  readonly beforeCommit?: Effect.Effect<SingleDocCommitGate>;
  readonly onProgress?: (progress: ProgressDescriptor) => void;
}

export type SourceBatchDocOutcome =
  | { readonly kind: 'ok'; readonly remoteDocId: string; readonly bundle: RemoteDocBundle }
  | {
      readonly kind: 'not_found';
      readonly remoteDocId: string;
      readonly reason: SourceNotFoundReason;
      readonly message: string;
    }
  | { readonly kind: 'error'; readonly remoteDocId: string; readonly error: SourceError };

export interface SourceBatchDocsContext {
  readonly credentials: SourceCredentials;
  readonly remoteDocIds: readonly string[];
  readonly configPageUuid?: string | null;
  readonly onProgress?: (progress: ProgressDescriptor) => void;
}

export interface CatalogDriverHost {
  readonly getState: Effect.Effect<CatalogState>;
  readonly updateState: (
    updater: (state: CatalogState) => CatalogState,
  ) => Effect.Effect<CatalogState>;
  readonly notifyProgress: (updater: (state: CatalogState) => CatalogFreshnessState) => void;
  readonly persistDocs: Effect.Effect<void>;
  readonly isScanActive: Effect.Effect<boolean>;
  readonly toUserFacingError: (error: unknown, token: string) => Effect.Effect<UserFacingError>;
}

export interface DriverColdStartParams {
  readonly token: string;
  readonly tokenFingerprint: string;
  readonly includePureFeed?: boolean;
  readonly userId?: string | null;
  readonly configPageUuid?: string | null;
  readonly onAuthError?: (error: SourceAuthError) => void;
}

export interface DriverResumePhase2Params {
  readonly token: string;
  readonly tokenFingerprint: string;
  readonly includePureFeed?: boolean;
  readonly userId?: string | null;
  readonly configPageUuid?: string | null;
  readonly onAuthError?: (error: SourceAuthError) => void;
}

export interface DriverIncrementalRefreshParams {
  readonly token: string;
  readonly tokenFingerprint: string;
  readonly userId?: string | null;
  readonly configPageUuid?: string | null;
  readonly onAuthError?: (error: SourceAuthError) => void;
}

export interface DriverExpandOptionsParams {
  readonly token: string;
  readonly tokenFingerprint: string;
  readonly userId?: string | null;
  readonly configPageUuid?: string | null;
  readonly onAuthError?: (error: SourceAuthError) => void;
}

export interface DriverRebuildFullParams {
  readonly token: string;
  readonly tokenFingerprint: string;
  readonly includePureFeed?: boolean;
  readonly userId?: string | null;
  readonly configPageUuid?: string | null;
  readonly onAuthError?: (error: SourceAuthError) => void;
}

export interface DriverIngestSyncParams extends CatalogIngestSyncParams {
  readonly tokenFingerprint: string;
  readonly userId?: string | null;
  readonly configPageUuid?: string | null;
}

export interface SourceCatalogDriver {
  readonly sourceId: SourceId;
  runColdStart(host: CatalogDriverHost, params: DriverColdStartParams): Effect.Effect<void>;
  runResumePhase2(host: CatalogDriverHost, params: DriverResumePhase2Params): Effect.Effect<void>;
  runIncrementalRefresh(
    host: CatalogDriverHost,
    params: DriverIncrementalRefreshParams,
  ): Effect.Effect<void>;
  pruneForOptions(host: CatalogDriverHost): Effect.Effect<void>;
  expandForOptions(host: CatalogDriverHost, params: DriverExpandOptionsParams): Effect.Effect<void>;
  runRebuildFull(host: CatalogDriverHost, params: DriverRebuildFullParams): Effect.Effect<void>;
  ingestFromSync(host: CatalogDriverHost, params: DriverIngestSyncParams): Effect.Effect<void>;
  onDocEvicted?(
    remoteDocId: string,
    configPageUuid: string | null,
    tokenFingerprint: string | null,
  ): Effect.Effect<void>;
  onCacheReset?(): Effect.Effect<void>;
}

export interface SourceAdapter {
  readonly sourceId: SourceId;
  verifyCredentials(
    credentials: SourceCredentials,
  ): Effect.Effect<VerifyCredentialsResult, SourceError>;
  fetchSyncBatch(ctx: SourceSyncContext): Effect.Effect<SourceSyncBatch, SourceError>;
  fetchSingleDoc(ctx: SourceSingleDocContext): Effect.Effect<RemoteDocBundle, SourceError>;
  fetchDocsBatch?(
    ctx: SourceBatchDocsContext,
  ): Effect.Effect<ReadonlyMap<string, SourceBatchDocOutcome>, SourceError>;
  advanceCursor(params: AdvanceCursorParams): SourceCursor;
  readonly listCollections?: (
    credentials: SourceCredentials,
    configPageUuid: string | null,
  ) => Effect.Effect<readonly SourceCollectionOption[], SourceError>;
  readonly catalog?: SourceCatalogDriver;
}
