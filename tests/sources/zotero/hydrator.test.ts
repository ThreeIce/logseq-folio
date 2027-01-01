import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { describe, expect, it, vi } from 'vitest';
import type { CatalogCoordinator } from '../../../src/catalog/catalog-coordinator';
import { DEFAULT_ZOTERO_ADMISSION_RULES, type ZoteroAdmissionRules } from '../../../src/config/graph-config';
import { createDefaultZoteroCursor, type ZoteroCursorState } from '../../../src/config/local-config';
import {
  SourceAuthError,
  SourceNotFoundError,
  SourceTransientError,
  type SourceError,
  type SourceSingleDocContext,
  type SourceSyncContext,
} from '../../../src/sources/types';
import type {
  RawZoteroCollection,
  RawZoteroItem,
  ZoteroDeletedResult,
  ZoteroListCollectionsParams,
  ZoteroListItemChildrenParams,
  ZoteroListItemsParams,
  ZoteroPaginatedResult,
} from '../../../src/sources/zotero/http-client';
import {
  ensureUserId,
  fetchZoteroDocsBatch,
  fetchZoteroSingleDoc,
  fetchZoteroSyncBatch,
  type ZoteroHydratorClient,
  type ZoteroSyncCatalogPayload,
} from '../../../src/sources/zotero/hydrator';
import { runEffect } from '../../helpers/effect-test';

interface MockClientHandlers {
  readonly getCurrentKey?: ZoteroHydratorClient['getCurrentKey'];
  readonly listCollections?: (
    apiKey: string,
    userId: string,
    params?: ZoteroListCollectionsParams,
  ) => Effect.Effect<ZoteroPaginatedResult<RawZoteroCollection>, SourceError>;
  readonly listItems?: (
    apiKey: string,
    userId: string,
    params?: ZoteroListItemsParams,
  ) => Effect.Effect<ZoteroPaginatedResult<RawZoteroItem>, SourceError>;
  readonly getItem?: (
    apiKey: string,
    userId: string,
    itemKey: string,
  ) => Effect.Effect<RawZoteroItem, SourceError>;
  readonly listItemChildren?: (
    apiKey: string,
    userId: string,
    itemKey: string,
    params?: ZoteroListItemChildrenParams,
  ) => Effect.Effect<ZoteroPaginatedResult<RawZoteroItem>, SourceError>;
  readonly getDeleted?: (
    apiKey: string,
    userId: string,
    since: number,
  ) => Effect.Effect<ZoteroDeletedResult, SourceError>;
}

function makePaginated<T>(
  items: readonly T[],
  libraryVersion: number | null,
  notModified = false,
): ZoteroPaginatedResult<T> {
  return {
    notModified,
    items,
    libraryVersion,
    totalResults: items.length,
  };
}

function makeEmptyDeleted(
  libraryVersion: number | null,
  overrides: Partial<ZoteroDeletedResult> = {},
): ZoteroDeletedResult {
  return {
    notModified: false,
    collections: [],
    items: [],
    searches: [],
    tags: [],
    settings: [],
    libraryVersion,
    ...overrides,
  };
}

function createMockClient(handlers: MockClientHandlers = {}) {
  const getCurrentKey = vi.fn(
    handlers.getCurrentKey ??
      (() =>
        Effect.succeed({
          userId: '12345',
          username: 'alice',
          libraryRead: true,
          notesRead: true,
        })),
  );
  const listCollections = vi.fn(
    handlers.listCollections ?? (() => Effect.succeed(makePaginated<RawZoteroCollection>([], 1))),
  );
  const listItems = vi.fn(
    handlers.listItems ?? (() => Effect.succeed(makePaginated<RawZoteroItem>([], 1))),
  );
  const getItem = vi.fn(
    handlers.getItem ??
      ((_apiKey: string, _userId: string, itemKey: string) =>
        Effect.fail(
          new SourceNotFoundError({
            sourceId: 'zotero',
            remoteDocId: itemKey,
            message: 'Not found',
          }),
        )),
  );
  const listItemChildren = vi.fn(
    handlers.listItemChildren ?? (() => Effect.succeed(makePaginated<RawZoteroItem>([], 1))),
  );
  const getDeleted = vi.fn(
    handlers.getDeleted ??
      ((_apiKey: string, _userId: string, since: number) =>
        Effect.succeed(makeEmptyDeleted(since))),
  );

  const client: ZoteroHydratorClient = {
    getCurrentKey,
    listCollections,
    listItems,
    getItem,
    listItemChildren,
    getDeleted,
  };

  return {
    client,
    spies: { getCurrentKey, listCollections, listItems, getItem, listItemChildren, getDeleted },
  };
}

function makeSyncContext(overrides: Partial<SourceSyncContext> = {}): SourceSyncContext {
  return {
    credentials: { token: 'zot-key', userId: '42' },
    cursor: createDefaultZoteroCursor(),
    isFullRescan: false,
    admissionRules: DEFAULT_ZOTERO_ADMISSION_RULES,
    anchoredDocIds: new Set<string>(),
    anchoredHighlightDocIds: new Set<string>(),
    ...overrides,
  };
}

function makeCollection(
  key: string,
  name: string,
  parentCollection: string | false = false,
): RawZoteroCollection {
  return {
    key,
    data: { key, name, parentCollection },
  };
}

function makeDoc(
  key: string,
  title: string,
  extra: Record<string, unknown> = {},
): RawZoteroItem {
  return {
    key,
    data: {
      key,
      itemType: 'journalArticle',
      title,
      dateAdded: '2026-01-01T00:00:00Z',
      dateModified: '2026-01-02T00:00:00Z',
      ...extra,
    },
  };
}

function makeAttachment(
  key: string,
  parentItem: string | null,
  filename: string,
  numChildren?: number,
  extra: Record<string, unknown> = {},
): RawZoteroItem {
  return {
    key,
    ...(numChildren !== undefined ? { meta: { numChildren } } : {}),
    data: {
      key,
      itemType: 'attachment',
      filename,
      title: filename,
      ...(parentItem !== null ? { parentItem } : {}),
      dateAdded: '2026-01-01T00:00:00Z',
      dateModified: '2026-01-02T00:00:00Z',
      ...extra,
    },
  };
}

function makeNote(
  key: string,
  parentItem: string | null,
  html: string,
  extra: Record<string, unknown> = {},
): RawZoteroItem {
  return {
    key,
    data: {
      key,
      itemType: 'note',
      note: html,
      ...(parentItem !== null ? { parentItem } : {}),
      dateAdded: '2026-01-01T00:00:00Z',
      dateModified: '2026-01-02T00:00:00Z',
      ...extra,
    },
  };
}

function makeAnnotation(
  key: string,
  attachmentKey: string,
  annotationType: 'highlight' | 'underline' | 'note' | 'text' | 'image' | 'ink',
  extra: Record<string, unknown> = {},
): RawZoteroItem {
  return {
    key,
    data: {
      key,
      itemType: 'annotation',
      parentItem: attachmentKey,
      annotationType,
      dateAdded: '2026-01-03T00:00:00Z',
      dateModified: '2026-01-03T00:00:00Z',
      ...extra,
    },
  };
}

function unwrapFailure<A, E>(exit: Exit.Exit<A, E>): E {
  if (Exit.isSuccess(exit)) {
    throw new Error('Expected failure exit');
  }
  const err = Cause.squash(exit.cause);
  return err as E;
}

describe('ensureUserId', () => {
  it('returns existing non-empty userId without calling getCurrentKey', async () => {
    const { client, spies } = createMockClient();
    const userId = await runEffect(ensureUserId(client, { token: 'k', userId: ' 99 ' }));
    expect(userId).toBe('99');
    expect(spies.getCurrentKey).not.toHaveBeenCalled();
  });

  it('calls getCurrentKey when userId is missing and fails if libraryRead is false', async () => {
    const { client } = createMockClient({
      getCurrentKey: () =>
        Effect.succeed({ userId: '77', username: 'bob', libraryRead: false, notesRead: true }),
    });
    const exit = await runEffect(Effect.exit(ensureUserId(client, { token: 'secret-token' })));
    const error = unwrapFailure(exit);
    expect(error).toBeInstanceOf(SourceAuthError);
    expect((error as SourceAuthError).code).toBe('ZOTERO_PERMISSION_LIBRARY_DENIED');
  });
});

describe('fetchZoteroSyncBatch - full sync', () => {
  it('assembles 3-level hierarchy, standalone attachment, excludes standalone note, and sorts annotations', async () => {
    const collections = [
      makeCollection('COL1', 'Research'),
      makeCollection('COL2', 'AI', 'COL1'),
    ];
    const items: RawZoteroItem[] = [
      makeDoc('DOC1', 'Paper One', { collections: ['COL2'] }),
      makeAttachment('ATT1', 'DOC1', 'part1.pdf', 2),
      makeAttachment('ATT2', 'DOC1', 'part2.pdf', 1),
      makeNote('NOTE1', 'DOC1', '<p>Child HTML note</p>'),
      makeAnnotation('HL2', 'ATT2', 'highlight', {
        annotationText: 'Second highlight',
        annotationSortIndex: '00002|000001|00001',
      }),
      makeAnnotation('HL1', 'ATT1', 'highlight', {
        annotationText: 'First highlight',
        annotationSortIndex: '00001|000001|00001',
      }),
      makeAnnotation('STICKY1', 'ATT1', 'note', {
        annotationComment: 'Sticky thought',
        annotationSortIndex: '00001|000002|00001',
      }),
      makeAnnotation('IMG_SKIP', 'ATT1', 'image', {
        annotationComment: '',
      }),
      makeAttachment('SA1', null, 'standalone.pdf', 1),
      makeAnnotation('SA_HL', 'SA1', 'highlight', {
        annotationText: 'Standalone quote',
        annotationSortIndex: '00000|000001|00001',
      }),
      makeNote('SN1', null, '<p>Standalone note must be excluded</p>'),
      makeDoc('DOC_SKIP', 'No highlights or notes'),
    ];

    const { client, spies } = createMockClient({
      listCollections: () => Effect.succeed(makePaginated(collections, 12)),
      listItems: () => Effect.succeed(makePaginated(items, 12)),
    });

    const batch = await runEffect(
      fetchZoteroSyncBatch({
        client,
        context: makeSyncContext({ anchoredDocIds: new Set(['DOC_SKIP']) }),
        cursor: {
          ...createDefaultZoteroCursor(),
          pendingRetryDocIds: ['DOC1', 'SN1', 'GONE'],
        },
      }),
    );

    expect(spies.listItems).toHaveBeenCalledWith(
      'zot-key',
      '42',
      { includeTrashed: false },
      undefined,
    );
    expect(batch.isFullScan).toBe(true);
    expect(batch.watermark).toEqual({ kind: 'zotero', libraryVersion: 12, userId: '42' });
    expect(batch.bundles).toHaveLength(3);
    expect(batch.clearedRetryDocIds).toEqual(['SN1', 'GONE']);

    const doc1 = batch.bundles.find((b) => b.doc.remoteDocId === 'DOC1')!;
    expect(doc1.isCompleteChildrenSnapshot).toBe(true);
    expect(doc1.doc.collections).toEqual([{ segments: ['Research', 'AI'] }]);
    expect(doc1.highlights.map((h) => h.remoteHighlightId)).toEqual(['HL1', 'HL2']);
    expect(doc1.documentNotes.map((n) => n.remoteNoteId)).toEqual(['NOTE1', 'STICKY1']);

    const sa1 = batch.bundles.find((b) => b.doc.remoteDocId === 'SA1')!;
    expect(sa1.doc.title).toBe('standalone.pdf');
    expect(sa1.highlights.map((h) => h.remoteHighlightId)).toEqual(['SA_HL']);

    const payload = batch.catalogPayload as ZoteroSyncCatalogPayload;
    expect(payload.isFull).toBe(true);
    expect(payload.libraryVersion).toBe(12);
    expect(payload.topItems).toHaveLength(3);
    expect(payload.collections).toHaveLength(2);
  });
});

describe('fetchZoteroSyncBatch - incremental sync', () => {
  const baseCursor: ZoteroCursorState = {
    kind: 'zotero',
    userId: '42',
    lastLibraryVersion: 10,
    lastAdmissionRuleHash: 'h1',
    pendingRetryDocIds: [],
    lastSuccessAt: '2026-01-01T00:00:00Z',
  };

  it('returns empty batch immediately on 304 Not Modified without extra HTTP calls', async () => {
    const { client, spies } = createMockClient({
      listItems: () => Effect.succeed(makePaginated([], 10, true)),
    });

    const batch = await runEffect(
      fetchZoteroSyncBatch({
        client,
        context: makeSyncContext({ cursor: baseCursor }),
        cursor: baseCursor,
      }),
    );

    expect(batch.bundles).toEqual([]);
    expect(batch.isFullScan).toBe(false);
    expect(batch.watermark).toEqual({ kind: 'zotero', libraryVersion: 10, userId: '42' });
    expect(batch.catalogPayload).toBeUndefined();
    expect(spies.listCollections).not.toHaveBeenCalled();
    expect(spies.getDeleted).not.toHaveBeenCalled();
  });

  it('still hydrates pendingRetryDocIds on 304 Not Modified and clears unadmitted retry docs', async () => {
    const cursor: ZoteroCursorState = {
      ...baseCursor,
      pendingRetryDocIds: ['RETRY_OK', 'RETRY_DROP'],
    };
    const rules: ZoteroAdmissionRules = {
      includeWithHighlights: false,
      includeWithDocumentNote: false,
      syncTags: ['keep'],
      syncCollectionKeys: [],
    };
    const { client, spies } = createMockClient({
      listItems: (_k, _u, params) => {
        if (params?.itemKey) {
          return Effect.succeed(
            makePaginated(
              [
                makeDoc('RETRY_OK', 'Keep Me', { tags: [{ tag: 'keep' }] }),
                makeDoc('RETRY_DROP', 'Drop Me', { tags: [] }),
              ],
              10,
            ),
          );
        }
        return Effect.succeed(makePaginated([], 10, true));
      },
      listItemChildren: () => Effect.succeed(makePaginated([], 10)),
    });

    const batch = await runEffect(
      fetchZoteroSyncBatch({
        client,
        context: makeSyncContext({ cursor, admissionRules: rules }),
        cursor,
        getCachedCollections: () => [],
      }),
    );

    expect(batch.bundles.map((b) => b.doc.remoteDocId)).toEqual(['RETRY_OK']);
    expect(batch.clearedRetryDocIds).toEqual(['RETRY_DROP']);
    expect(batch.watermark).toEqual({ kind: 'zotero', libraryVersion: 10, userId: '42' });
    expect(spies.listCollections).not.toHaveBeenCalled();
    expect(spies.getDeleted).not.toHaveBeenCalled();
  });

  it('falls back to listCollectionTopItems when collections change and sidecar map is unavailable', async () => {
    const rules: ZoteroAdmissionRules = {
      includeWithHighlights: false,
      includeWithDocumentNote: false,
      syncTags: [],
      syncCollectionKeys: ['COL_ROOT'],
    };
    const movedDoc = makeDoc('DOC_MOVED', 'Moved Subcollection Paper', {
      collections: ['COL_SUB'],
    });
    const listCollectionTopItems = vi.fn((_k: string, _u: string, colKey: string) =>
      Effect.succeed(makePaginated(colKey === 'COL_SUB' ? [movedDoc] : [], 12)),
    );
    const { client } = createMockClient({
      listItems: () => Effect.succeed(makePaginated([], 12)),
      listCollections: (_k, _u, params) =>
        params?.since === 10
          ? Effect.succeed(makePaginated([makeCollection('COL_SUB', 'Sub', 'COL_ROOT')], 12))
          : Effect.succeed(
              makePaginated(
                [
                  makeCollection('COL_ROOT', 'Root'),
                  makeCollection('COL_SUB', 'Sub', 'COL_ROOT'),
                ],
                12,
              ),
            ),
      listItemChildren: () => Effect.succeed(makePaginated([], 12)),
    });
    const clientWithFallback = { ...client, listCollectionTopItems };

    const batch = await runEffect(
      fetchZoteroSyncBatch({
        client: clientWithFallback,
        context: makeSyncContext({ cursor: baseCursor, admissionRules: rules }),
        cursor: baseCursor,
        getKnownCollectionDocKeys: () => null,
      }),
    );

    expect(listCollectionTopItems).toHaveBeenCalledTimes(2);
    expect(batch.bundles.map((b) => b.doc.remoteDocId)).toEqual(['DOC_MOVED']);
  });

  it('fully hydrates newly admitted doc whose highlights were not in the delta', async () => {
    const rules: ZoteroAdmissionRules = {
      includeWithHighlights: false,
      includeWithDocumentNote: false,
      syncTags: ['sync-me'],
      syncCollectionKeys: [],
    };
    const parentDoc = makeDoc('DOC1', 'Tagged Later', { tags: [{ tag: 'sync-me' }] });

    const { client } = createMockClient({
      listItems: (_k, _u, params) => {
        if (params?.since === 10) {
          return Effect.succeed(makePaginated([parentDoc], 15));
        }
        return Effect.succeed(makePaginated([], 15));
      },
      listCollections: () => Effect.succeed(makePaginated([], 15, true)),
      getDeleted: () => Effect.succeed(makeEmptyDeleted(15)),
      listItemChildren: (_k, _u, itemKey) => {
        if (itemKey === 'DOC1') {
          return Effect.succeed(makePaginated([makeAttachment('ATT1', 'DOC1', 'file.pdf', 1)], 15));
        }
        if (itemKey === 'ATT1') {
          return Effect.succeed(
            makePaginated([makeAnnotation('OLD_HL', 'ATT1', 'highlight', { annotationText: 'Old' })], 15),
          );
        }
        return Effect.succeed(makePaginated([], 15));
      },
    });

    const batch = await runEffect(
      fetchZoteroSyncBatch({
        client,
        context: makeSyncContext({ cursor: baseCursor, admissionRules: rules }),
        cursor: baseCursor,
        getCachedCollections: () => [],
      }),
    );

    expect(batch.bundles).toHaveLength(1);
    expect(batch.bundles[0]!.isCompleteChildrenSnapshot).toBe(true);
    expect(batch.bundles[0]!.highlights.map((h) => h.remoteHighlightId)).toEqual(['OLD_HL']);
    expect(batch.watermark).toEqual({ kind: 'zotero', libraryVersion: 15, userId: '42' });
  });

  it('populates evictedDocIds and clearedRetryDocIds for trashed, deleted, standalone note, and missing items', async () => {
    const cursorWithRetries: ZoteroCursorState = {
      ...baseCursor,
      pendingRetryDocIds: ['TRASHED1', 'DEL1', 'NOTE_RETRY', 'MISSING_RETRY'],
    };

    const { client, spies } = createMockClient({
      listItems: (_k, _u, params) => {
        if (params?.since === 10) {
          return Effect.succeed(
            makePaginated(
              [
                makeDoc('TRASHED1', 'Moved to trash', { deleted: 1 }),
                makeNote('NOTE_RETRY', null, '<p>Standalone</p>'),
              ],
              20,
            ),
          );
        }
        if (params?.itemKey?.includes('MISSING_RETRY')) {
          return Effect.succeed(makePaginated([], 20));
        }
        return Effect.succeed(makePaginated([], 20));
      },
      listCollections: () => Effect.succeed(makePaginated([], 20, true)),
      getDeleted: () => Effect.succeed(makeEmptyDeleted(20, { items: ['DEL1'] })),
    });

    const batch = await runEffect(
      fetchZoteroSyncBatch({
        client,
        context: makeSyncContext({ cursor: cursorWithRetries }),
        cursor: cursorWithRetries,
        getCachedCollections: () => [],
      }),
    );

    expect(spies.listItems).toHaveBeenCalledWith(
      'zot-key',
      '42',
      { since: 10, includeTrashed: true },
      undefined,
    );
    expect(new Set(batch.evictedDocIds)).toEqual(new Set(['TRASHED1', 'DEL1']));
    expect(new Set(batch.clearedRetryDocIds)).toEqual(
      new Set(['TRASHED1', 'DEL1', 'NOTE_RETRY', 'MISSING_RETRY']),
    );
    expect(batch.bundles).toEqual([]);
  });

  it('performs 2-hop lookup for annotation whose attachment was not in the delta', async () => {
    const newAnn = makeAnnotation('ANN1', 'ATT_MISSING', 'highlight', {
      annotationText: 'Deep highlight',
    });

    const { client } = createMockClient({
      listItems: (_k, _u, params) => {
        if (params?.since === 10) {
          return Effect.succeed(makePaginated([newAnn], 25));
        }
        if (params?.itemKey?.includes('ATT_MISSING')) {
          return Effect.succeed(
            makePaginated([makeAttachment('ATT_MISSING', 'DOC_PARENT', 'p.pdf', 1)], 25),
          );
        }
        if (params?.itemKey?.includes('DOC_PARENT')) {
          return Effect.succeed(makePaginated([makeDoc('DOC_PARENT', 'Parent Paper')], 25));
        }
        return Effect.succeed(makePaginated([], 25));
      },
      listCollections: () => Effect.succeed(makePaginated([], 25, true)),
      getDeleted: () => Effect.succeed(makeEmptyDeleted(25)),
      listItemChildren: (_k, _u, itemKey) => {
        if (itemKey === 'DOC_PARENT') {
          return Effect.succeed(
            makePaginated([makeAttachment('ATT_MISSING', 'DOC_PARENT', 'p.pdf', 1)], 25),
          );
        }
        if (itemKey === 'ATT_MISSING') {
          return Effect.succeed(makePaginated([newAnn], 25));
        }
        return Effect.succeed(makePaginated([], 25));
      },
    });

    const batch = await runEffect(
      fetchZoteroSyncBatch({
        client,
        context: makeSyncContext({ cursor: baseCursor }),
        cursor: baseCursor,
        getCachedCollections: () => [],
      }),
    );

    expect(batch.bundles).toHaveLength(1);
    expect(batch.bundles[0]!.doc.remoteDocId).toBe('DOC_PARENT');
    expect(batch.bundles[0]!.highlights.map((h) => h.remoteHighlightId)).toEqual(['ANN1']);
  });

  it('refreshes affected docs when a collection is renamed', async () => {
    const renamedParent = makeCollection('COL1', 'ML');
    const childCol = makeCollection('COL2', 'Agents', 'COL1');
    const rules: ZoteroAdmissionRules = {
      includeWithHighlights: false,
      includeWithDocumentNote: false,
      syncTags: [],
      syncCollectionKeys: ['COL1'],
    };

    const { client } = createMockClient({
      listItems: (_k, _u, params) => {
        if (params?.since === 10) {
          return Effect.succeed(makePaginated([], 30));
        }
        if (params?.itemKey?.includes('DOC_IN_CHILD')) {
          return Effect.succeed(
            makePaginated([makeDoc('DOC_IN_CHILD', 'Agent Paper', { collections: ['COL2'] })], 30),
          );
        }
        return Effect.succeed(makePaginated([], 30));
      },
      listCollections: (_k, _u, params) => {
        if (params?.since === 10) {
          return Effect.succeed(makePaginated([renamedParent], 30));
        }
        return Effect.succeed(makePaginated([renamedParent, childCol], 30));
      },
      getDeleted: () => Effect.succeed(makeEmptyDeleted(30)),
      listItemChildren: () => Effect.succeed(makePaginated([], 30)),
    });

    const getKnownCollectionDocKeys = vi.fn((targets: ReadonlySet<string>) =>
      targets.has('COL2') ? ['DOC_IN_CHILD'] : [],
    );

    const batch = await runEffect(
      fetchZoteroSyncBatch({
        client,
        context: makeSyncContext({ cursor: baseCursor, admissionRules: rules }),
        cursor: baseCursor,
        getKnownCollectionDocKeys,
      }),
    );

    expect(getKnownCollectionDocKeys).toHaveBeenCalledTimes(1);
    expect(batch.bundles).toHaveLength(1);
    expect(batch.bundles[0]!.doc.collections).toEqual([{ segments: ['ML', 'Agents'] }]);
    const payload = batch.catalogPayload as ZoteroSyncCatalogPayload;
    expect(payload.collectionsChanged).toBe(true);
    expect(payload.collections).toHaveLength(2);
  });
});

describe('fetchZoteroSingleDoc', () => {
  function makeCoordinatorSpy() {
    const evictDoc = vi.fn(() => Effect.void);
    return {
      coordinator: { evictDoc } as unknown as CatalogCoordinator,
      evictDoc,
    };
  }

  function makeSingleCtx(
    remoteDocId: string,
    coordinator: CatalogCoordinator,
  ): SourceSingleDocContext {
    return {
      credentials: { token: 'zot-key', userId: '42' },
      remoteDocId,
      catalogCoordinator: coordinator,
    };
  }

  it.each([
    [
      '404',
      'MISSING',
      'not_found',
      () =>
        Effect.fail(
          new SourceNotFoundError({ sourceId: 'zotero', remoteDocId: 'MISSING', message: '404' }),
        ),
    ],
    ['trashed', 'TRASHED', 'trashed', () => Effect.succeed(makeDoc('TRASHED', 'Old', { deleted: 1 }))],
    [
      'child attachment',
      'ATT_CHILD',
      'child_item',
      () => Effect.succeed(makeAttachment('ATT_CHILD', 'DOC1', 'child.pdf')),
    ],
    [
      'child note',
      'NOTE_CHILD',
      'child_item',
      () => Effect.succeed(makeNote('NOTE_CHILD', 'DOC1', '<p>child</p>')),
    ],
    [
      'annotation',
      'ANN_CHILD',
      'child_item',
      () => Effect.succeed(makeAnnotation('ANN_CHILD', 'ATT1', 'highlight', { annotationText: 'q' })),
    ],
    [
      'standalone note',
      'NOTE1',
      'unsupported_item_type',
      () => Effect.succeed(makeNote('NOTE1', null, '<p>hi</p>')),
    ],
  ])(
    'fails with SourceNotFoundError(reason=%s) and evicts for %s',
    async (_label, docId, expectedReason, getItemFn) => {
      const { client } = createMockClient({ getItem: getItemFn });
      const { coordinator, evictDoc } = makeCoordinatorSpy();

      const exit = await runEffect(
        Effect.exit(fetchZoteroSingleDoc({ client, context: makeSingleCtx(docId, coordinator) })),
      );

      const error = unwrapFailure(exit);
      expect(error).toBeInstanceOf(SourceNotFoundError);
      expect((error as SourceNotFoundError).reason).toBe(expectedReason);
      expect(evictDoc).toHaveBeenCalledWith(docId);
    },
  );

  it('skips catalog eviction when beforeCommit returns commit=false', async () => {
    const { client } = createMockClient({
      getItem: () =>
        Effect.fail(
          new SourceNotFoundError({ sourceId: 'zotero', remoteDocId: 'NOEVICT1', message: '404' }),
        ),
    });
    const { coordinator, evictDoc } = makeCoordinatorSpy();

    const exit = await runEffect(
      Effect.exit(
        fetchZoteroSingleDoc({
          client,
          context: {
            ...makeSingleCtx('NOEVICT1', coordinator),
            beforeCommit: Effect.succeed({ commit: false }),
          },
        }),
      ),
    );

    const error = unwrapFailure(exit);
    expect(error).toBeInstanceOf(SourceNotFoundError);
    expect((error as SourceNotFoundError).reason).toBe('not_found');
    expect(evictDoc).not.toHaveBeenCalled();
  });

  it('invokes onCollectionsRefreshed when doc references an unknown cached collection key', async () => {
    const staleCollections = [makeCollection('COL_OLD', 'Old')];
    const freshCollections = [
      makeCollection('COL_OLD', 'Old'),
      makeCollection('COL_NEW', 'Fresh'),
    ];
    const doc = makeDoc('DOC_COL1', 'Doc with new col', { collections: ['COL_NEW'] });
    const { client, spies } = createMockClient({
      getItem: () => Effect.succeed(doc),
      listCollections: () => Effect.succeed(makePaginated(freshCollections, 19)),
      listItemChildren: () => Effect.succeed(makePaginated([], 19)),
    });
    const { coordinator } = makeCoordinatorSpy();
    const onCollectionsRefreshed = vi.fn(() => Effect.void);

    const bundle = await runEffect(
      fetchZoteroSingleDoc({
        client,
        context: makeSingleCtx('DOC_COL1', coordinator),
        getCachedCollections: () => staleCollections,
        onCollectionsRefreshed,
      }),
    );

    expect(spies.listCollections).toHaveBeenCalledTimes(1);
    expect(onCollectionsRefreshed).toHaveBeenCalledWith(freshCollections, 19);
    expect(bundle.doc.collections).toEqual([{ segments: ['Fresh'] }]);
  });

  it('fetches standalone attachment and its direct annotations', async () => {
    const sa = makeAttachment('SA1', null, 'slides.pdf', 1);
    const ann = makeAnnotation('A1', 'SA1', 'highlight', { annotationText: 'Key slide' });
    const { client } = createMockClient({
      getItem: () => Effect.succeed(sa),
      listItemChildren: (_k, _u, key) =>
        Effect.succeed(makePaginated(key === 'SA1' ? [ann] : [], 5)),
    });
    const { coordinator, evictDoc } = makeCoordinatorSpy();

    const bundle = await runEffect(
      fetchZoteroSingleDoc({
        client,
        context: makeSingleCtx('SA1', coordinator),
        getCachedCollections: () => [],
      }),
    );

    expect(evictDoc).not.toHaveBeenCalled();
    expect(bundle.doc.title).toBe('slides.pdf');
    expect(bundle.highlights.map((h) => h.remoteHighlightId)).toEqual(['A1']);
    expect(bundle.isCompleteChildrenSnapshot).toBe(true);
  });

  it('skips /children on linked_url and non-annotatable child attachments without triggering HTTP 400', async () => {
    const doc = makeDoc('DOC_LINKED', 'Article with web link attachment');
    const webLink = makeAttachment('ATT_LINK', 'DOC_LINKED', '', undefined, {
      linkMode: 'linked_url',
      contentType: 'text/html',
      title: 'Original URL',
    });
    const imageAtt = makeAttachment('ATT_IMG', 'DOC_LINKED', 'diagram.png', undefined, {
      linkMode: 'imported_file',
      contentType: 'image/png',
    });
    const pdfAtt = makeAttachment('ATT_PDF', 'DOC_LINKED', 'paper.pdf', 1, {
      linkMode: 'imported_file',
      contentType: 'application/pdf',
    });
    const ann = makeAnnotation('ANN_PDF1', 'ATT_PDF', 'highlight', {
      annotationText: 'Kept highlight',
    });

    const { client, spies } = createMockClient({
      getItem: () => Effect.succeed(doc),
      listItemChildren: (_k, _u, key) => {
        if (key === 'DOC_LINKED') {
          return Effect.succeed(makePaginated([webLink, imageAtt, pdfAtt], 10));
        }
        if (key === 'ATT_PDF') {
          return Effect.succeed(makePaginated([ann], 10));
        }
        return Effect.fail(
          new SourceTransientError({
            sourceId: 'zotero',
            code: 'ZOTERO_HTTP_400',
            status: 400,
            retryAfterMs: null,
            message:
              'Zotero API request failed (HTTP 400): /children can only be called on PDF, EPUB, and snapshot attachments',
          }),
        );
      },
    });
    const { coordinator } = makeCoordinatorSpy();

    const bundle = await runEffect(
      fetchZoteroSingleDoc({
        client,
        context: makeSingleCtx('DOC_LINKED', coordinator),
        getCachedCollections: () => [],
      }),
    );

    expect(bundle.highlights.map((h) => h.remoteHighlightId)).toEqual(['ANN_PDF1']);
    expect(spies.listItemChildren).toHaveBeenCalledTimes(2);
    expect(spies.listItemChildren.mock.calls.map((c) => c[2])).toEqual(['DOC_LINKED', 'ATT_PDF']);
  });

  it('skips /children on non-annotatable standalone attachments and zero-child top items', async () => {
    const standaloneLink = makeAttachment('SA_LINK', null, '', undefined, {
      linkMode: 'linked_url',
      contentType: 'text/html',
      title: 'Standalone Web Link',
    });
    const zeroChildDoc: RawZoteroItem = {
      ...makeDoc('DOC_ZERO', 'No children doc'),
      meta: { numChildren: 0 },
    };

    const { client, spies } = createMockClient({
      getItem: (_k, _u, key) => Effect.succeed(key === 'SA_LINK' ? standaloneLink : zeroChildDoc),
      listItemChildren: () =>
        Effect.fail(
          new SourceTransientError({
            sourceId: 'zotero',
            code: 'ZOTERO_HTTP_400',
            status: 400,
            retryAfterMs: null,
            message:
              'Zotero API request failed (HTTP 400): /children can only be called on PDF, EPUB, and snapshot attachments',
          }),
        ),
    });
    const { coordinator } = makeCoordinatorSpy();

    const linkBundle = await runEffect(
      fetchZoteroSingleDoc({
        client,
        context: makeSingleCtx('SA_LINK', coordinator),
        getCachedCollections: () => [],
      }),
    );
    const zeroBundle = await runEffect(
      fetchZoteroSingleDoc({
        client,
        context: makeSingleCtx('DOC_ZERO', coordinator),
        getCachedCollections: () => [],
      }),
    );

    expect(linkBundle.doc.title).toBe('Standalone Web Link');
    expect(linkBundle.highlights).toEqual([]);
    expect(zeroBundle.doc.title).toBe('No children doc');
    expect(zeroBundle.documentNotes).toEqual([]);
    expect(spies.listItemChildren).not.toHaveBeenCalled();
  });
});

describe('fetchZoteroDocsBatch', () => {
  it('batches top-item fetches, hydrates children concurrently, classifies non-doc outcomes, and isolates per-doc transient errors', async () => {
    const docOk: RawZoteroItem = {
      ...makeDoc('OK1', 'Ok Paper', { collections: ['C1'] }),
      meta: { numChildren: 1 },
    };
    const docZero: RawZoteroItem = {
      ...makeDoc('ZERO1', 'Zero Children Paper'),
      meta: { numChildren: 0 },
    };
    const docErr: RawZoteroItem = {
      ...makeDoc('ERR1', 'Child Fail Paper'),
      meta: { numChildren: 1 },
    };
    const trashedDoc = makeDoc('TRASH1', 'Trashed Paper', { deleted: 1 });
    const childAtt = makeAttachment('CHATT1', 'OK1', 'paper.pdf', 0, {
      linkMode: 'imported_file',
      contentType: 'application/pdf',
    });
    const standaloneNote = makeNote('SNOTE1', null, '<p>Standalone</p>');
    const okNote = makeNote('N_OK1', 'OK1', '<p>Doc note</p>');

    const { client, spies } = createMockClient({
      listCollections: () => Effect.succeed(makePaginated([makeCollection('C1', 'Col 1')], 20)),
      listItems: () =>
        Effect.succeed(
          makePaginated([docOk, docZero, docErr, trashedDoc, childAtt, standaloneNote], 20),
        ),
      listItemChildren: (_k, _u, key) => {
        if (key === 'OK1') {
          return Effect.succeed(makePaginated([okNote], 20));
        }
        if (key === 'ERR1') {
          return Effect.fail(
            new SourceTransientError({
              sourceId: 'zotero',
              code: 'ZOTERO_HTTP_500',
              status: 500,
              retryAfterMs: null,
              message: 'Temporary 500',
            }),
          );
        }
        return Effect.succeed(makePaginated([], 20));
      },
    });

    const outcomes = await runEffect(
      fetchZoteroDocsBatch({
        client,
        context: {
          credentials: { token: 'zot-key', userId: '42' },
          remoteDocIds: ['OK1', 'ZERO1', 'ERR1', 'TRASH1', 'CHATT1', 'SNOTE1', 'MISSING1'],
        },
        getCachedCollections: () => null,
      }),
    );

    expect(spies.listItems).toHaveBeenCalledTimes(1);
    expect(spies.listCollections).toHaveBeenCalledTimes(1);
    expect(spies.getItem).not.toHaveBeenCalled();
    expect(spies.listItemChildren.mock.calls.map((c) => c[2]).sort()).toEqual(['ERR1', 'OK1']);

    const ok1 = outcomes.get('OK1');
    expect(ok1?.kind).toBe('ok');
    if (ok1?.kind === 'ok') {
      expect(ok1.bundle.doc.collections).toEqual([{ segments: ['Col 1'] }]);
      expect(ok1.bundle.documentNotes.map((n) => n.remoteNoteId)).toEqual(['N_OK1']);
    }

    expect(outcomes.get('ZERO1')?.kind).toBe('ok');
    expect(outcomes.get('ERR1')?.kind).toBe('error');
    expect(outcomes.get('TRASH1')).toMatchObject({ kind: 'not_found', reason: 'trashed' });
    expect(outcomes.get('CHATT1')).toMatchObject({ kind: 'not_found', reason: 'child_item' });
    expect(outcomes.get('SNOTE1')).toMatchObject({
      kind: 'not_found',
      reason: 'unsupported_item_type',
    });
    expect(outcomes.get('MISSING1')).toMatchObject({ kind: 'not_found', reason: 'not_found' });
  });

  it('aborts the entire batch immediately on SourceAuthError during child hydration', async () => {
    const doc = { ...makeDoc('AUTH1', 'Auth Paper'), meta: { numChildren: 1 } };
    const { client } = createMockClient({
      listItems: () => Effect.succeed(makePaginated([doc], 5)),
      listItemChildren: () =>
        Effect.fail(
          new SourceAuthError({
            sourceId: 'zotero',
            code: 'ZOTERO_HTTP_403',
            status: 403,
            message: 'Forbidden',
          }),
        ),
    });

    const exit = await runEffect(
      Effect.exit(
        fetchZoteroDocsBatch({
          client,
          context: {
            credentials: { token: 'zot-key', userId: '42' },
            remoteDocIds: ['AUTH1'],
          },
          getCachedCollections: () => [],
        }),
      ),
    );

    expect(unwrapFailure(exit)).toBeInstanceOf(SourceAuthError);
  });
});
