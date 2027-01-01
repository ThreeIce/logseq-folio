import * as Effect from 'effect/Effect';
import type { CatalogCoordinator } from '../../catalog/catalog-coordinator';
import type { ZoteroCursorState } from '../../config/local-config';
import type { RemoteDocBundle } from '../../domain/types';
import type {
  AdvanceCursorParams,
  SourceAdapter,
  SourceBatchDocOutcome,
  SourceBatchDocsContext,
  SourceCollectionOption,
  SourceCredentials,
  SourceError,
  SourceSingleDocContext,
  SourceSyncBatch,
  SourceSyncContext,
  VerifyCredentialsResult,
} from '../types';
import type { ZoteroCatalogDriver } from './catalog-driver';
import { buildCollectionTree } from './collections';
import {
  ZOTERO_SOURCE_ID,
  buildZoteroTokenSecrets,
  makeZoteroLibraryPermissionDeniedError,
} from './errors';
import {
  ensureUserId,
  fetchZoteroDocsBatch,
  fetchZoteroSingleDoc,
  fetchZoteroSyncBatch,
  type ZoteroHydratorClient,
  type ZoteroSyncCatalogPayload,
} from './hydrator';

export type { ZoteroSyncCatalogPayload };

export interface ZoteroSourceAdapterOptions {
  readonly catalog?: ZoteroCatalogDriver;
  readonly catalogCoordinator?: CatalogCoordinator;
}

export class ZoteroSourceAdapter implements SourceAdapter {
  readonly sourceId = ZOTERO_SOURCE_ID;
  readonly catalog?: ZoteroCatalogDriver;
  private readonly client: ZoteroHydratorClient;
  private readonly catalogCoordinator?: CatalogCoordinator;

  constructor(client: ZoteroHydratorClient, options?: ZoteroSourceAdapterOptions) {
    this.client = client;
    this.catalog = options?.catalog;
    this.catalogCoordinator = options?.catalogCoordinator;
  }

  verifyCredentials(
    credentials: SourceCredentials,
  ): Effect.Effect<VerifyCredentialsResult, SourceError> {
    const secrets = buildZoteroTokenSecrets(credentials.token);
    return Effect.flatMap(this.client.getCurrentKey(credentials.token), (info) =>
      info.libraryRead
        ? Effect.succeed({
            ok: true as const,
            userId: info.userId,
            username: info.username,
            permissions: {
              library: info.libraryRead,
              notes: info.notesRead,
            },
          })
        : Effect.fail(makeZoteroLibraryPermissionDeniedError(undefined, secrets)),
    );
  }

  fetchSyncBatch(ctx: SourceSyncContext): Effect.Effect<SourceSyncBatch, SourceError> {
    if (ctx.cursor.kind !== 'zotero') {
      return Effect.die(new Error(`Expected zotero cursor, got ${ctx.cursor.kind}`));
    }
    return fetchZoteroSyncBatch({
      client: this.client,
      context: ctx,
      cursor: ctx.cursor,
      ...(this.catalog
        ? {
            getCachedCollections: () => this.catalog!.getCachedCollections(),
            getKnownCollectionDocKeys: (targetKeys) =>
              this.catalog!.getKnownCollectionDocKeys(targetKeys),
            ensureCollectionsLoaded: () =>
              this.catalog!.ensureCollectionsLoadedForSync(ctx.credentials.token, ctx.configPageUuid),
          }
        : {}),
    });
  }

  fetchSingleDoc(ctx: SourceSingleDocContext): Effect.Effect<RemoteDocBundle, SourceError> {
    const coordinator = ctx.catalogCoordinator ?? this.catalogCoordinator;
    const context: SourceSingleDocContext =
      coordinator !== undefined ? { ...ctx, catalogCoordinator: coordinator } : ctx;
    return fetchZoteroSingleDoc({
      client: this.client,
      context,
      ...(this.catalog
        ? {
            getCachedCollections: () => this.catalog!.getCachedCollections(),
            ensureCollectionsLoaded: () =>
              this.catalog!.ensureCollectionsLoadedForSync(
                context.credentials.token,
                context.configPageUuid,
              ),
            onCollectionsRefreshed: (collections, libraryVersion) =>
              this.catalog!.updateCachedCollections(collections, libraryVersion),
          }
        : {}),
    });
  }

  fetchDocsBatch(
    ctx: SourceBatchDocsContext,
  ): Effect.Effect<ReadonlyMap<string, SourceBatchDocOutcome>, SourceError> {
    return fetchZoteroDocsBatch({
      client: this.client,
      context: ctx,
      ...(this.catalog
        ? {
            getCachedCollections: () => this.catalog!.getCachedCollections(),
            ensureCollectionsLoaded: () =>
              this.catalog!.ensureCollectionsLoadedForSync(
                ctx.credentials.token,
                ctx.configPageUuid,
              ),
            onCollectionsRefreshed: (collections, libraryVersion) =>
              this.catalog!.updateCachedCollections(collections, libraryVersion),
          }
        : {}),
    });
  }

  advanceCursor(params: AdvanceCursorParams): ZoteroCursorState {
    if (params.prev.kind !== 'zotero') {
      throw new Error(`Expected zotero cursor, got ${params.prev.kind}`);
    }
    if (params.batch.watermark.kind !== 'zotero') {
      throw new Error(`Expected zotero watermark, got ${params.batch.watermark.kind}`);
    }
    const watermark = params.batch.watermark;
    return {
      kind: 'zotero',
      userId: watermark.userId,
      lastLibraryVersion: watermark.libraryVersion,
      lastAdmissionRuleHash: params.admissionRuleHash,
      pendingRetryDocIds: params.pendingRetryDocIds,
      lastSuccessAt: params.finishedAt,
    };
  }

  listCollections(
    credentials: SourceCredentials,
    configPageUuid: string | null,
  ): Effect.Effect<readonly SourceCollectionOption[], SourceError> {
    if (this.catalog) {
      return this.catalog.listCollections(credentials, configPageUuid);
    }
    return Effect.flatMap(ensureUserId(this.client, credentials), (userId) =>
      Effect.map(this.client.listCollections(credentials.token, userId, {}), (res) =>
        buildCollectionTree(res.items).toCollectionOptions(),
      ),
    );
  }
}

export function createZoteroSourceAdapter(
  client: ZoteroHydratorClient,
  options?: ZoteroSourceAdapterOptions,
): ZoteroSourceAdapter {
  return new ZoteroSourceAdapter(client, options);
}
