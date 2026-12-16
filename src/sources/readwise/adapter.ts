import * as Effect from 'effect/Effect';
import type { ReadwiseAdmissionRules } from '../../config/graph-config';
import type { RemoteDocBundle } from '../../domain/types';
import type {
  SourceAdapter,
  SourceCredentials,
  SourceError,
  SourceSingleDocContext,
  SourceSyncBatch,
  SourceSyncContext,
} from '../types';
import { makeReadwiseNotFoundError } from './errors';
import type { RawReaderItem, ReaderHttpClient } from './http-client';
import { fetchAndHydrateReaderBundles, type SyncCatalogCoverage } from './hydrator';
import { createWaitHooks, fetchItemById } from './list-pager';
import {
  READWISE_READER_SOURCE_ID,
  assembleDocumentBundles,
  classifyRawItem,
  readNonEmptyString,
} from './parser';

export interface ReadwiseSyncCatalogPayload {
  readonly rawItems: readonly RawReaderItem[];
  readonly catalogCoverage: SyncCatalogCoverage;
}

function pickFetchedDoc(
  items: readonly RawReaderItem[],
  remoteDocId: string,
): RawReaderItem | null {
  const exactDoc = items.find(
    (item) => readNonEmptyString(item.id) === remoteDocId && classifyRawItem(item) === 'doc',
  );
  if (exactDoc) {
    return exactDoc;
  }
  const exactAny = items.find((item) => readNonEmptyString(item.id) === remoteDocId);
  if (exactAny) {
    return exactAny;
  }
  const firstDoc = items.find((item) => classifyRawItem(item) === 'doc');
  if (firstDoc) {
    return firstDoc;
  }
  return items[0] ?? null;
}

export class ReadwiseSourceAdapter implements SourceAdapter {
  readonly sourceId = READWISE_READER_SOURCE_ID;
  private readonly client: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'>;

  constructor(client: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'>) {
    this.client = client;
  }

  verifyCredentials(credentials: SourceCredentials): Effect.Effect<boolean, SourceError> {
    return this.client.verifyAuth(credentials.token);
  }

  fetchSyncBatch(ctx: SourceSyncContext): Effect.Effect<SourceSyncBatch, SourceError> {
    const rules = ctx.admissionRules as ReadwiseAdmissionRules;
    return Effect.map(
      fetchAndHydrateReaderBundles({
        client: this.client,
        token: ctx.credentials.token,
        updatedAfter: ctx.updatedAfter,
        rules,
        anchoredDocIds: ctx.anchoredDocIds,
        anchoredHighlightDocIds: ctx.anchoredHighlightDocIds,
        pendingRetryDocIds: ctx.pendingRetryDocIds ?? ctx.cursor.pendingRetryDocIds,
        overlapSeconds: ctx.overlapSeconds,
        onPhaseChange: ctx.onPhaseChange,
        onProgress: ctx.onProgress,
      }),
      (result): SourceSyncBatch => ({
        bundles: result.bundles,
        scanStartedAt: result.scanStartedAt,
        maxRemoteUpdatedAt: result.maxRemoteUpdatedAt,
        fetchedItemCount: result.fetchedItemCount,
        hydratedParentCount: result.hydratedParentCount,
        skippedByAdmissionCount: result.skippedByAdmissionCount,
        clearedRetryDocIds: result.clearedRetryDocIds,
        isFullScan: result.isFullScan,
        catalogPayload: {
          rawItems: result.rawItems,
          catalogCoverage: result.catalogCoverage,
        } satisfies ReadwiseSyncCatalogPayload,
      }),
    );
  }

  fetchSingleDoc(ctx: SourceSingleDocContext): Effect.Effect<RemoteDocBundle, SourceError> {
    const client = this.client;
    return Effect.gen(function* () {
      const items = yield* fetchItemById({
        client,
        token: ctx.credentials.token,
        id: ctx.remoteDocId,
        hooks: createWaitHooks({ kind: 'fetch_doc' }, ctx.onProgress),
      });
      const rawDoc = pickFetchedDoc(items, ctx.remoteDocId);
      if (rawDoc === null) {
        return yield* Effect.fail(makeReadwiseNotFoundError(ctx.remoteDocId));
      }
      const bundles = assembleDocumentBundles({
        items: [rawDoc],
        isCompleteChildrenSnapshot: false,
      });
      const bundle = bundles[0];
      if (!bundle) {
        return yield* Effect.fail(makeReadwiseNotFoundError(ctx.remoteDocId));
      }
      return bundle;
    });
  }
}

export function createReadwiseSourceAdapter(
  client: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'>,
): ReadwiseSourceAdapter {
  return new ReadwiseSourceAdapter(client);
}
