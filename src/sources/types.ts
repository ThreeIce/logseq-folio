import type * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import type { RemoteDocBundle, SourceId } from '../domain/types';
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

export interface SourceSingleDocContext {
  readonly credentials: SourceCredentials;
  readonly remoteDocId: string;
  readonly onProgress?: (progress: ProgressDescriptor) => void;
}

export interface SourceCatalogDriver {
  readonly sourceId: SourceId;
}

export interface SourceAdapter {
  readonly sourceId: SourceId;
  verifyCredentials(credentials: SourceCredentials): Effect.Effect<boolean, SourceError>;
  fetchSyncBatch(ctx: SourceSyncContext): Effect.Effect<SourceSyncBatch, SourceError>;
  fetchSingleDoc(ctx: SourceSingleDocContext): Effect.Effect<RemoteDocBundle, SourceError>;
  readonly catalog?: SourceCatalogDriver;
}
