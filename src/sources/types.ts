import type * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import type { CatalogCoordinator } from '../catalog/catalog-coordinator';
import type { CatalogState } from '../catalog/catalog-reducer';
import type { CatalogFreshnessState, CatalogIngestSyncParams } from '../catalog/types';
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

export class SourceNotFoundError extends Schema.TaggedError<SourceNotFoundError>()(
  'SourceNotFoundError',
  {
    sourceId: Schema.String,
    remoteDocId: Schema.String,
    message: Schema.String,
  },
) {}

export type SourceError =
  | SourceAuthError
  | SourceRateLimitError
  | SourceTransientError
  | SourceNotFoundError;

export interface SourceCredentials {
  readonly token: string;
}

export interface SourceCursorState {
  readonly lastUpdatedAfter: string | null;
  readonly lastAdmissionRuleHash: string | null;
  readonly pendingRetryDocIds: readonly string[];
  readonly lastSuccessAt: string | null;
}

export interface SourceSyncContext {
  readonly credentials: SourceCredentials;
  readonly cursor: SourceCursorState;
  readonly updatedAfter: string | null;
  readonly admissionRules: unknown;
  readonly anchoredDocIds: ReadonlySet<string>;
  readonly anchoredHighlightDocIds: ReadonlySet<string>;
  readonly pendingRetryDocIds?: readonly string[];
  readonly overlapSeconds?: number;
  readonly onPhaseChange?: (phase: 'fetching_remote' | 'hydrating_remote') => void;
  readonly onProgress?: (progress: ProgressDescriptor) => void;
}

export interface SourceSyncBatch {
  readonly bundles: readonly RemoteDocBundle[];
  readonly scanStartedAt: string;
  readonly maxRemoteUpdatedAt: string | null;
  readonly fetchedItemCount: number;
  readonly hydratedParentCount: number;
  readonly skippedByAdmissionCount: number;
  readonly clearedRetryDocIds: readonly string[];
  readonly isFullScan: boolean;
  readonly catalogPayload?: unknown;
}

export interface SingleDocCommitGate {
  readonly commit: boolean;
  readonly includePureFeed?: boolean;
}

export interface SourceSingleDocContext {
  readonly credentials: SourceCredentials;
  readonly remoteDocId: string;
  readonly includePureFeed?: boolean;
  readonly catalogCoordinator?: CatalogCoordinator;
  readonly beforeCommit?: Effect.Effect<SingleDocCommitGate>;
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
  readonly includePureFeed: boolean;
  readonly onAuthError?: (error: SourceAuthError) => void;
}

export interface DriverResumePhase2Params {
  readonly token: string;
  readonly tokenFingerprint: string;
  readonly includePureFeed: boolean;
  readonly onAuthError?: (error: SourceAuthError) => void;
}

export interface DriverIncrementalRefreshParams {
  readonly token: string;
  readonly tokenFingerprint: string;
  readonly onAuthError?: (error: SourceAuthError) => void;
}

export interface DriverExpandOptionsParams {
  readonly token: string;
  readonly tokenFingerprint: string;
  readonly onAuthError?: (error: SourceAuthError) => void;
}

export interface DriverRebuildFullParams {
  readonly token: string;
  readonly tokenFingerprint: string;
  readonly includePureFeed: boolean;
  readonly onAuthError?: (error: SourceAuthError) => void;
}

export interface DriverIngestSyncParams extends CatalogIngestSyncParams {
  readonly tokenFingerprint: string;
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
  verifyCredentials(credentials: SourceCredentials): Effect.Effect<boolean, SourceError>;
  fetchSyncBatch(ctx: SourceSyncContext): Effect.Effect<SourceSyncBatch, SourceError>;
  fetchSingleDoc(ctx: SourceSingleDocContext): Effect.Effect<RemoteDocBundle, SourceError>;
  readonly catalog?: SourceCatalogDriver;
}
