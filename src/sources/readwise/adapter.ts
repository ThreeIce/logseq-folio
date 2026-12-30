import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import type { CatalogCoordinator } from '../../catalog/catalog-coordinator';
import type { ReadwiseAdmissionRules } from '../../config/graph-config';
import type { ReadwiseCursorState } from '../../config/local-config';
import { redactError } from '../../dev/redact';
import type { RemoteDocBundle } from '../../domain/types';
import type {
  AdvanceCursorParams,
  SourceAdapter,
  SourceCredentials,
  SourceError,
  SourceSingleDocContext,
  SourceSyncBatch,
  SourceSyncContext,
  VerifyCredentialsResult,
} from '../types';
import type { ReadwiseCatalogDriver, ReadwiseSyncCatalogPayload } from './catalog-driver';
import {
  assembleSingleImportBundle,
  maxIsoTimestamp,
  mergeHighlightsAndNotes,
} from './catalog-mapper';
import {
  buildTokenSecrets,
  makeReadwiseAuthError,
  makeReadwiseNotFoundError,
} from './errors';
import type { RawReaderItem, ReaderHttpClient } from './http-client';
import { fetchAndHydrateReaderBundles } from './hydrator';
import { createWaitHooks, fetchAllListPages, fetchItemById, subtractSeconds } from './list-pager';
import {
  READWISE_READER_SOURCE_ID,
  assembleDocumentBundles,
  classifyRawItem,
  readNonEmptyString,
} from './parser';

export type { ReadwiseSyncCatalogPayload };

const DEFAULT_SYNC_OVERLAP_SECONDS = 60;
const HIGHLIGHT_DELTA_OVERLAP_SECONDS = 60;

export interface ReadwiseSourceAdapterOptions {
  readonly catalog?: ReadwiseCatalogDriver;
  readonly catalogCoordinator?: CatalogCoordinator;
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
  readonly catalog?: ReadwiseCatalogDriver;
  private readonly client: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'>;
  private readonly catalogCoordinator?: CatalogCoordinator;

  constructor(
    client: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'>,
    options?: ReadwiseSourceAdapterOptions,
  ) {
    this.client = client;
    this.catalog = options?.catalog;
    this.catalogCoordinator = options?.catalogCoordinator;
  }

  verifyCredentials(
    credentials: SourceCredentials,
  ): Effect.Effect<VerifyCredentialsResult, SourceError> {
    return Effect.flatMap(this.client.verifyAuth(credentials.token), (ok) =>
      ok
        ? Effect.succeed({ ok: true })
        : Effect.fail(
            makeReadwiseAuthError(
              'Readwise access token rejected',
              buildTokenSecrets(credentials.token),
            ),
          ),
    );
  }

  fetchSyncBatch(ctx: SourceSyncContext): Effect.Effect<SourceSyncBatch, SourceError> {
    if (ctx.cursor.kind !== 'readwise-reader') {
      return Effect.die(new Error(`Expected readwise-reader cursor, got ${ctx.cursor.kind}`));
    }
    const cursor = ctx.cursor;
    const rules = ctx.admissionRules as ReadwiseAdmissionRules;
    const overlapSeconds = ctx.overlapSeconds ?? DEFAULT_SYNC_OVERLAP_SECONDS;
    const updatedAfter = ctx.isFullRescan ? null : cursor.lastUpdatedAfter;
    const updatedAfterUsed =
      updatedAfter === null || updatedAfter.trim().length === 0
        ? null
        : subtractSeconds(updatedAfter, overlapSeconds);

    return Effect.map(
      fetchAndHydrateReaderBundles({
        client: this.client,
        token: ctx.credentials.token,
        updatedAfter,
        rules,
        anchoredDocIds: ctx.anchoredDocIds,
        anchoredHighlightDocIds: ctx.anchoredHighlightDocIds,
        pendingRetryDocIds: cursor.pendingRetryDocIds,
        overlapSeconds,
        onPhaseChange: ctx.onPhaseChange,
        onProgress: ctx.onProgress,
      }),
      (result): SourceSyncBatch => ({
        bundles: result.bundles,
        scanStartedAt: result.scanStartedAt,
        watermark: {
          kind: 'readwise-reader',
          maxRemoteUpdatedAt: result.maxRemoteUpdatedAt,
        },
        fetchedItemCount: result.fetchedItemCount,
        hydratedParentCount: result.hydratedParentCount,
        skippedByAdmissionCount: result.skippedByAdmissionCount,
        clearedRetryDocIds: result.clearedRetryDocIds,
        isFullScan: result.isFullScan,
        catalogPayload: {
          rawItems: result.rawItems,
          catalogCoverage: result.catalogCoverage,
          updatedAfterUsed,
        } satisfies ReadwiseSyncCatalogPayload,
      }),
    );
  }

  advanceCursor(params: AdvanceCursorParams): ReadwiseCursorState {
    if (params.prev.kind !== 'readwise-reader') {
      throw new Error(`Expected readwise-reader cursor, got ${params.prev.kind}`);
    }
    if (params.batch.watermark.kind !== 'readwise-reader') {
      throw new Error(`Expected readwise-reader watermark, got ${params.batch.watermark.kind}`);
    }
    const maxRemoteUpdatedAt = params.batch.watermark.maxRemoteUpdatedAt;
    return {
      kind: 'readwise-reader',
      lastUpdatedAfter: params.fullRescan
        ? (maxRemoteUpdatedAt ?? params.prev.lastUpdatedAfter ?? params.finishedAt)
        : (maxIsoTimestamp(maxRemoteUpdatedAt, params.prev.lastUpdatedAfter) ??
          params.finishedAt),
      lastAdmissionRuleHash: params.admissionRuleHash,
      pendingRetryDocIds: params.pendingRetryDocIds,
      lastSuccessAt: params.finishedAt,
    };
  }

  fetchSingleDoc(ctx: SourceSingleDocContext): Effect.Effect<RemoteDocBundle, SourceError> {
    const client = this.client;
    const catalog = this.catalog;
    const coordinator = ctx.catalogCoordinator ?? this.catalogCoordinator;
    const token = ctx.credentials.token;
    const secrets = buildTokenSecrets(token);

    return Effect.gen(function* () {
      const items = yield* fetchItemById({
        client,
        token,
        id: ctx.remoteDocId,
        hooks: createWaitHooks({ kind: 'fetch_doc' }, ctx.onProgress),
      });
      const rawDoc = pickFetchedDoc(items, ctx.remoteDocId);

      if (rawDoc === null) {
        const gate = ctx.beforeCommit
          ? yield* ctx.beforeCommit
          : { commit: true, includePureFeed: ctx.includePureFeed };
        if (gate.commit) {
          if (coordinator) {
            yield* coordinator.evictDoc(ctx.remoteDocId).pipe(
              Effect.catchDefect((error) =>
                Effect.sync(() => {
                  console.error(
                    '[logseq-folio] failed to evict missing doc from catalog cache',
                    redactError(error, secrets),
                  );
                }),
              ),
            );
          } else if (catalog) {
            yield* catalog.evictHighlightsForDoc(ctx.remoteDocId, null, null);
          }
        }
        return yield* Effect.fail(makeReadwiseNotFoundError(ctx.remoteDocId));
      }

      if (!catalog) {
        const bundles = assembleDocumentBundles({
          items: [rawDoc],
          isCompleteChildrenSnapshot: false,
        });
        const bundle = bundles[0];
        if (!bundle) {
          return yield* Effect.fail(makeReadwiseNotFoundError(ctx.remoteDocId));
        }
        return bundle;
      }

      const initialState = coordinator ? yield* coordinator.getState() : null;
      const hlState = yield* catalog.getHighlightsForImport(
        token,
        initialState?.boundConfigPageUuid ?? null,
      );
      const deltaStartedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
      const effectiveUpdatedAfter =
        hlState.highlightsSyncedThrough !== null
          ? subtractSeconds(hlState.highlightsSyncedThrough, HIGHLIGHT_DELTA_OVERLAP_SECONDS)
          : undefined;

      const hlPage = yield* fetchAllListPages({
        client,
        token,
        baseParams:
          effectiveUpdatedAfter !== undefined
            ? { category: 'highlight', updatedAfter: effectiveUpdatedAfter }
            : { category: 'highlight' },
        onProgress: ctx.onProgress,
      });
      const deltaHighlights = hlPage.items;

      let deltaNotes: readonly RawReaderItem[] = [];
      if (effectiveUpdatedAfter !== undefined) {
        const notePage = yield* fetchAllListPages({
          client,
          token,
          baseParams: { category: 'note', updatedAfter: effectiveUpdatedAfter },
          onProgress: ctx.onProgress,
        });
        deltaNotes = notePage.items;
      }

      const gate = ctx.beforeCommit
        ? yield* ctx.beforeCommit
        : { commit: true, includePureFeed: ctx.includePureFeed };

      let mergedByDocId = mergeHighlightsAndNotes(hlState.byDocId, [
        ...deltaHighlights,
        ...deltaNotes,
      ]);

      if (gate.commit) {
        const host = coordinator ? coordinator.createDriverHost() : null;
        mergedByDocId = yield* catalog
          .mergeImportDelta(host, {
            token,
            rawDoc,
            deltaHighlights,
            deltaNotes,
            nextHighlightsWatermark: deltaStartedAt,
            includePureFeed: gate.includePureFeed ?? ctx.includePureFeed ?? false,
          })
          .pipe(
            Effect.catchDefect((error) =>
              Effect.sync(() => {
                console.error(
                  '[logseq-folio] failed to merge import delta into catalog cache',
                  redactError(error, secrets),
                );
                return mergedByDocId;
              }),
            ),
          );
      }

      const docHighlights = mergedByDocId[ctx.remoteDocId] ?? [];
      return assembleSingleImportBundle(rawDoc, ctx.remoteDocId, docHighlights);
    });
  }
}

export function createReadwiseSourceAdapter(
  client: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'>,
  options?: ReadwiseSourceAdapterOptions,
): ReadwiseSourceAdapter {
  return new ReadwiseSourceAdapter(client, options);
}
