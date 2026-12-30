import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { describe, expect, it, vi } from 'vitest';
import { makeCatalogStorageFromPort, makeInMemoryCatalogStoragePort } from '../../../src/catalog/storage';
import { DEFAULT_ZOTERO_ADMISSION_RULES } from '../../../src/config/graph-config';
import { createDefaultZoteroCursor, type ZoteroCursorState } from '../../../src/config/local-config';
import { SourceAuthError, SourceNotFoundError } from '../../../src/sources/types';
import { createZoteroSourceAdapter } from '../../../src/sources/zotero/adapter';
import { createZoteroCatalogDriver } from '../../../src/sources/zotero/catalog-driver';
import type { ZoteroHttpClient } from '../../../src/sources/zotero/http-client';
import { runEffect } from '../../helpers/effect-test';

function createMockClient() {
  const getCurrentKey = vi.fn(() =>
    Effect.succeed({
      userId: '100',
      username: 'alice' as string | null,
      libraryRead: true,
      notesRead: true,
    }),
  );
  const listCollections = vi.fn(() =>
    Effect.succeed({
      notModified: false,
      items: [{ key: 'C1', data: { key: 'C1', name: 'Books', parentCollection: false } }],
      libraryVersion: 50,
      totalResults: 1,
    }),
  );
  const listItems = vi.fn(() =>
    Effect.succeed({
      notModified: false,
      items: [],
      libraryVersion: 50,
      totalResults: 0,
    }),
  );
  const listTopItems = vi.fn(() =>
    Effect.succeed({
      notModified: false,
      items: [],
      libraryVersion: 50,
      totalResults: 0,
    }),
  );
  const getItem = vi.fn(() =>
    Effect.fail(
      new SourceNotFoundError({ sourceId: 'zotero', remoteDocId: 'X', message: 'Not found' }),
    ),
  );
  const listItemChildren = vi.fn(() =>
    Effect.succeed({ notModified: false, items: [], libraryVersion: 50, totalResults: 0 }),
  );
  const getDeleted = vi.fn((_k: string, _u: string, since: number) =>
    Effect.succeed({
      notModified: false,
      collections: [],
      items: [],
      searches: [],
      tags: [],
      settings: [],
      libraryVersion: since,
    }),
  );

  const client = {
    getCurrentKey,
    listCollections,
    listItems,
    listTopItems,
    getItem,
    listItemChildren,
    getDeleted,
  } as unknown as ZoteroHttpClient;

  return { client, spies: { getCurrentKey, listCollections, listItems, getDeleted } };
}

describe('ZoteroSourceAdapter', () => {
  it('verifyCredentials succeeds with library: true and notes: true/false', async () => {
    const { client, spies } = createMockClient();
    const adapter = createZoteroSourceAdapter(client);

    const resFull = await runEffect(adapter.verifyCredentials({ token: 'k1' }));
    expect(resFull).toEqual({
      ok: true,
      userId: '100',
      username: 'alice',
      permissions: { library: true, notes: true },
    });

    spies.getCurrentKey.mockImplementationOnce(() =>
      Effect.succeed({ userId: '101', username: null, libraryRead: true, notesRead: false }),
    );
    const resNoNotes = await runEffect(adapter.verifyCredentials({ token: 'k2' }));
    expect(resNoNotes).toEqual({
      ok: true,
      userId: '101',
      username: null,
      permissions: { library: true, notes: false },
    });
  });

  it('verifyCredentials fails with ZOTERO_PERMISSION_LIBRARY_DENIED when libraryRead is false', async () => {
    const { client, spies } = createMockClient();
    spies.getCurrentKey.mockImplementationOnce(() =>
      Effect.succeed({ userId: '102', username: 'bob', libraryRead: false, notesRead: true }),
    );
    const adapter = createZoteroSourceAdapter(client);

    const exit = await runEffect(Effect.exit(adapter.verifyCredentials({ token: 'k3' })));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause);
      expect(error).toBeInstanceOf(SourceAuthError);
      expect((error as SourceAuthError).code).toBe('ZOTERO_PERMISSION_LIBRARY_DENIED');
    }
  });

  it('forces full rescan when credentials userId mismatches cursor userId', async () => {
    const { client, spies } = createMockClient();
    const adapter = createZoteroSourceAdapter(client);
    const prevCursor: ZoteroCursorState = {
      kind: 'zotero',
      userId: 'OLD_USER',
      lastLibraryVersion: 40,
      lastAdmissionRuleHash: 'h1',
      pendingRetryDocIds: ['RETRY_1'],
      lastSuccessAt: '2026-01-01T00:00:00Z',
    };

    const batch = await runEffect(
      adapter.fetchSyncBatch({
        credentials: { token: 'k1', userId: 'NEW_USER' },
        cursor: prevCursor,
        isFullRescan: false,
        admissionRules: DEFAULT_ZOTERO_ADMISSION_RULES,
        anchoredDocIds: new Set(),
        anchoredHighlightDocIds: new Set(),
      }),
    );

    expect(batch.isFullScan).toBe(true);
    expect(batch.watermark).toEqual({ kind: 'zotero', libraryVersion: 50, userId: 'NEW_USER' });
    expect(batch.clearedRetryDocIds).toEqual(['RETRY_1']);
    expect(spies.listItems).toHaveBeenCalledWith(
      'k1',
      'NEW_USER',
      { includeTrashed: false },
      undefined,
    );
    expect(spies.getDeleted).not.toHaveBeenCalled();
  });

  it('advanceCursor produces updated ZoteroCursorState from batch watermark', () => {
    const { client } = createMockClient();
    const adapter = createZoteroSourceAdapter(client);
    const next = adapter.advanceCursor({
      prev: createDefaultZoteroCursor(),
      batch: {
        bundles: [],
        scanStartedAt: '2026-01-01T00:00:00Z',
        watermark: { kind: 'zotero', libraryVersion: 88, userId: '100' },
        fetchedItemCount: 0,
        hydratedParentCount: 0,
        skippedByAdmissionCount: 0,
        clearedRetryDocIds: [],
        isFullScan: true,
      },
      admissionRuleHash: 'rule-hash',
      finishedAt: '2026-01-01T00:01:00Z',
      pendingRetryDocIds: ['D9'],
      fullRescan: true,
    });

    expect(next).toEqual({
      kind: 'zotero',
      userId: '100',
      lastLibraryVersion: 88,
      lastAdmissionRuleHash: 'rule-hash',
      pendingRetryDocIds: ['D9'],
      lastSuccessAt: '2026-01-01T00:01:00Z',
    });
  });

  it('listCollections delegates to catalog driver and refreshes conditionally on since', async () => {
    const { client, spies } = createMockClient();
    spies.listCollections.mockImplementation((_k?: string, _u?: string, params?: { since?: number | null }) =>
      params?.since === 50
        ? Effect.succeed({ notModified: true, items: [], libraryVersion: 50, totalResults: 0 })
        : Effect.succeed({
            notModified: false,
            items: [{ key: 'C1', data: { key: 'C1', name: 'Books', parentCollection: false } }],
            libraryVersion: 50,
            totalResults: 1,
          }),
    );
    const storage = makeCatalogStorageFromPort(makeInMemoryCatalogStoragePort());
    const catalog = createZoteroCatalogDriver(client, storage);
    const adapter = createZoteroSourceAdapter(client, { catalog });

    const first = await runEffect(adapter.listCollections({ token: 'k1', userId: '100' }, 'cfg-1'));
    const second = await runEffect(adapter.listCollections({ token: 'k1', userId: '100' }, 'cfg-1'));

    expect(first.map((c) => c.displayPath)).toEqual(['Books']);
    expect(second.map((c) => c.displayPath)).toEqual(['Books']);
    expect(spies.listCollections).toHaveBeenCalledTimes(2);
    expect(spies.listCollections).toHaveBeenNthCalledWith(2, 'k1', '100', { since: 50 });
  });
});
