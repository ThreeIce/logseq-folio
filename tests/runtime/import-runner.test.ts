import type { BlockEntity, ILSPluginUser, PageEntity } from '@logseq/libs/dist/LSPlugin';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Scope from 'effect/Scope';
import { describe, expect, it, vi } from 'vitest';
import { LogseqSdk } from '../../src/logseq/logseq-sdk';
import { makeCatalogCoordinator } from '../../src/catalog/catalog-coordinator';
import type { ProgressDescriptor } from '../../src/i18n/descriptors';
import { formatProgress } from '../../src/i18n/dictionary';
import {
  catalogDocsFileKey,
  computeTokenFingerprint,
  makeCatalogStorageFromPort,
} from '../../src/catalog/storage';
import type {
  CatalogDocsCacheV2,
  CatalogStoragePort,
} from '../../src/catalog/types';
import { createReadwiseSourceAdapter } from '../../src/sources/readwise/adapter';
import {
  catalogHighlightsFileKey,
  createReadwiseCatalogDriver,
  type CatalogHighlightsCacheV1,
} from '../../src/sources/readwise/catalog-driver';
import {
  createDefaultGraphConfig,
  extractPropEnablement,
  serializeGraphSharedConfig,
  type GraphSharedConfigV3,
} from '../../src/config/graph-config';
import { CONTAINER_ROLES, makeAnchorKey } from '../../src/domain/anchors';
import {
  BUILTIN_CLASS_IDENTS,
  DEFAULT_PROP_TARGETS,
  INTERNAL_PROPS,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  TAG_SPECS,
} from '../../src/domain/schema-specs';
import type { RemoteDocumentMeta } from '../../src/domain/types';
import {
  makeReadwiseAuthError,
  makeReadwiseTransientError,
  type SourceError,
} from '../../src/sources/readwise/errors';
import type {
  RawReaderItem,
  ReaderListHooks,
  ReaderListPageResponse,
  ReaderListParams,
} from '../../src/sources/readwise/http-client';

function createTestCacheWriter(port: CatalogStoragePort) {
  return {
    writeDocs: (configPageUuid: string, data: CatalogDocsCacheV2) =>
      port.writeText(catalogDocsFileKey(configPageUuid, 'readwise-reader'), JSON.stringify(data)),
    writeHighlights: (configPageUuid: string, data: CatalogHighlightsCacheV1) =>
      port.writeText(catalogHighlightsFileKey(configPageUuid), JSON.stringify(data)),
  };
}

function createTestImportStack(
  readerClient: {
    readonly listPage: ReturnType<typeof mockListPage>;
  },
  port: CatalogStoragePort,
) {
  const storage = makeCatalogStorageFromPort(port);
  const scope = Scope.makeUnsafe();
  const driver = createReadwiseCatalogDriver(readerClient, storage);
  const coordinator = Effect.runSync(
    makeCatalogCoordinator({ driver, storage }).pipe(Scope.provide(scope)),
  );
  const sourceAdapter = createReadwiseSourceAdapter(
    {
      verifyAuth: () => Effect.succeed(true),
      listPage: readerClient.listPage,
    },
    { catalog: driver, catalogCoordinator: coordinator },
  );
  return {
    driver,
    coordinator,
    sourceAdapter,
    bindGraph: (params: { configPageUuid: string; token: string; includePureFeed: boolean }) =>
      Effect.runPromise(coordinator.bindGraph(params)),
    getView: () => coordinator.getView(),
    getHighlightsForImport: async (token: string) => {
      const state = await Effect.runPromise(coordinator.getState());
      return Effect.runPromise(driver.getHighlightsForImport(token, state.boundConfigPageUuid));
    },
  };
}

function mockListPage(
  fn: (
    token: string,
    params?: ReaderListParams,
    signal?: AbortSignal,
    hooks?: ReaderListHooks,
  ) => Promise<ReaderListPageResponse> | ReaderListPageResponse,
) {
  return vi.fn((token: string, params?: ReaderListParams, hooks?: ReaderListHooks) =>
    Effect.tryPromise({
      try: (signal) => Promise.resolve(fn(token, params, signal, hooks)),
      catch: (error): SourceError =>
        error && typeof error === 'object' && '_tag' in error
          ? (error as SourceError)
          : makeReadwiseTransientError(error instanceof Error ? error.message : String(error)),
    }),
  );
}
import {
  computeDocFingerprint,
  computeHighlightFingerprint,
  computeTextBlockFingerprint,
  formatPageFingerprints,
} from '../../src/reconcile/fingerprint';
import {
  executeImportRun as executeImportRunEffect,
  type ExecuteImportRunParams,
  type ImportExecutionOutcome,
} from '../../src/runtime/import-runner';

function makeClockFromNow(nowFn: () => number): Clock.Clock {
  const live = Effect.runSync(Clock.clockWith(Effect.succeed));
  return {
    currentTimeMillisUnsafe: () => nowFn(),
    currentTimeMillis: Effect.sync(() => nowFn()),
    monotonicTimeNanosUnsafe: () => BigInt(Math.floor(nowFn())) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(Math.floor(nowFn())) * 1_000_000n),
    currentTimeNanosUnsafe: () => BigInt(Math.floor(nowFn())) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(Math.floor(nowFn())) * 1_000_000n),
    sleep: (duration) => live.sleep(duration),
  };
}

function executeImportRun(
  params: ExecuteImportRunParams & {
    readonly sdk: ILSPluginUser;
    readonly now?: () => number;
  },
): Promise<ImportExecutionOutcome> {
  const baseEffect = executeImportRunEffect({
    sourceAdapter: params.sourceAdapter,
    token: params.token,
    remoteDocId: params.remoteDocId,
    onPhase: params.onPhase,
  }).pipe(Effect.provide(LogseqSdk.layer(params.sdk)));
  const provided = params.now
    ? Effect.provideService(baseEffect, Clock.Clock, makeClockFromNow(params.now))
    : baseEffect;
  return Effect.runPromise(provided);
}

const TEST_TOKEN = 'rw_import_secret_token_987654';
const CONFIG_PAGE_UUID = 'cfg-import-page-uuid';

interface MockImportGraphState {
  isDbGraph: boolean;
  configPage: { id: number; uuid: string; title: string; rawConfig: unknown } | null;
  anchoredEntities: Array<Record<string, unknown>>;
  allPages: Array<Record<string, unknown>>;
  pageTagPairs: Array<[number, string]>;
  omitProps?: readonly string[];
}

function buildProvisionedConfig(): GraphSharedConfigV3 {
  const base = createDefaultGraphConfig('2026-12-07T00:00:00.000Z');
  const tags = { ...base.bindings.tags };
  for (const slot of PUBLIC_TAG_SLOTS) {
    tags[slot] = { enabled: true, target: { mode: 'default', resolvedIdent: TAG_SPECS[slot].defaultIdent } };
  }
  const props = { ...base.bindings.props };
  for (const slot of PUBLIC_PROP_SLOTS) {
    const defaultKey = PROP_SPECS[slot].defaultKey;
    props[slot] = {
      enabled: true,
      target: { mode: 'default', defaultKey, resolvedIdent: DEFAULT_PROP_TARGETS[defaultKey].ident },
    };
  }
  return {
    ...base,
    bindings: { ...base.bindings, tags, props },
  };
}

function createMemoryStoragePort(): {
  readonly port: CatalogStoragePort;
  readonly files: Map<string, string>;
} {
  const files = new Map<string, string>();
  const port: CatalogStoragePort = {
    async readText(key: string): Promise<string | null> {
      return files.get(key) ?? null;
    },
    async writeText(key: string, content: string): Promise<void> {
      files.set(key, content);
    },
    async remove(key: string): Promise<void> {
      files.delete(key);
    },
  };
  return { port, files };
}

function createMockSdk(state: MockImportGraphState) {
  let nextEntityId = 2000;
  const omitted = new Set(state.omitProps ?? []);
  const uniqueProps = Object.values(DEFAULT_PROP_TARGETS).filter(
    (spec) => !omitted.has(spec.ident),
  );

  const propEntities: PageEntity[] = uniqueProps.map((spec, idx) => ({
    id: 100 + idx,
    uuid: `prop-uuid-${spec.key}`,
    ident: spec.ident,
    title: spec.displayName,
    name: spec.key,
    ':logseq.property/type': spec.type,
    cardinality: spec.cardinality === 'many' ? ':db.cardinality/many' : ':db.cardinality/one',
  })) as unknown as PageEntity[];

  const tagEntities: PageEntity[] = PUBLIC_TAG_SLOTS.map((slot, idx) => ({
    id: 200 + idx,
    uuid: `tag-uuid-${slot}`,
    ident: TAG_SPECS[slot].defaultIdent,
    title: TAG_SPECS[slot].defaultName,
    name: TAG_SPECS[slot].defaultName,
  })) as unknown as PageEntity[];

  const q1Rows = [
    ...propEntities.map((p, idx) => [
      {
        ':db/id': p.id,
        ':db/ident': p.ident,
        ':block/uuid': p.uuid,
        ':block/title': p.title,
        ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.property }],
        ':db/cardinality':
          uniqueProps[idx]?.cardinality === 'many' ? ':db.cardinality/many' : ':db.cardinality/one',
        ':logseq.property/type': uniqueProps[idx]?.type ?? 'default',
        ':logseq.property/classes': [],
      },
    ]),
    ...tagEntities.map((t) => [
      {
        ':db/id': t.id,
        ':db/ident': t.ident,
        ':block/uuid': t.uuid,
        ':block/title': t.title,
        ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.tag }],
        ':logseq.property.class/extends': [],
        ':logseq.property.class/properties': [],
      },
    ]),
  ];

  const writeCalls: Array<{ method: string; args: unknown[] }> = [];

  const sdk = {
    App: {
      checkCurrentIsDbGraph: vi.fn(async () => state.isDbGraph),
      getCurrentGraph: vi.fn(async () => ({
        url: 'logseq_db_import_test',
        name: 'import_test',
        path: '/graphs/import_test',
      })),
    },
    DB: {
      datascriptQuery: vi.fn(async (query: string) => {
        if (
          query.includes(INTERNAL_PROPS.config.ident) &&
          !query.includes(INTERNAL_PROPS.sourceAnchors.ident)
        ) {
          if (!state.configPage) {
            return [];
          }
          return [
            [
              {
                ':db/id': state.configPage.id,
                ':block/uuid': state.configPage.uuid,
                ':block/title': state.configPage.title,
                [INTERNAL_PROPS.config.ident]: state.configPage.rawConfig,
              },
            ],
          ];
        }
        if (query.includes(BUILTIN_CLASS_IDENTS.property) && query.includes(BUILTIN_CLASS_IDENTS.tag)) {
          return q1Rows;
        }
        if (query.includes(INTERNAL_PROPS.sourceAnchors.ident)) {
          const rows = [...state.anchoredEntities.map((e) => [e])];
          if (state.configPage) {
            rows.push([
              {
                ':db/id': state.configPage.id,
                ':block/uuid': state.configPage.uuid,
                ':block/title': state.configPage.title,
                [INTERNAL_PROPS.config.ident]: state.configPage.rawConfig,
              },
            ]);
          }
          return rows;
        }
        if (query.includes(':logseq.property/alias')) {
          return state.allPages.map((p) => [p]);
        }
        if (query.includes('?tagIdent')) {
          return state.pageTagPairs;
        }
        return [];
      }),
    },
    Editor: {
      getAllProperties: vi.fn(async () => propEntities),
      getAllTags: vi.fn(async () => tagEntities),
      createPage: vi.fn(
        async (title: string, _props?: unknown, opts?: { customUUID?: string }) => {
          writeCalls.push({ method: 'createPage', args: [title, opts] });
          const id = nextEntityId++;
          const uuid = opts?.customUUID ?? `created-page-uuid-${id}`;
          return { id, uuid, title, name: title } as unknown as PageEntity;
        },
      ),
      insertBlock: vi.fn(
        async (parent: unknown, content: string, opts?: { customUUID?: string }) => {
          writeCalls.push({ method: 'insertBlock', args: [parent, content, opts] });
          const id = nextEntityId++;
          const uuid = opts?.customUUID ?? `created-block-uuid-${id}`;
          return { id, uuid, title: content, content } as unknown as BlockEntity;
        },
      ),
      insertBatchBlock: vi.fn(async (parent: unknown, batch: unknown[]) => {
        writeCalls.push({ method: 'insertBatchBlock', args: [parent, batch] });
        const created: BlockEntity[] = [];
        const visit = (nodes: unknown[]): void => {
          for (const item of nodes) {
            const node = item as { content: string; children?: unknown[] };
            const id = nextEntityId++;
            created.push({
              id,
              uuid: `batch-uuid-${id}`,
              title: node.content,
              content: node.content,
            } as unknown as BlockEntity);
            if (node.children) {
              visit(node.children);
            }
          }
        };
        visit(batch);
        return created;
      }),
      addBlockTag: vi.fn(async (target: unknown, tag: unknown) => {
        writeCalls.push({ method: 'addBlockTag', args: [target, tag] });
      }),
      upsertBlockProperty: vi.fn(
        async (target: unknown, key: string, value: unknown, opts?: unknown) => {
          writeCalls.push({ method: 'upsertBlockProperty', args: [target, key, value, opts] });
        },
      ),
      removeBlockProperty: vi.fn(async (target: unknown, key: string) => {
        writeCalls.push({ method: 'removeBlockProperty', args: [target, key] });
      }),
      updateBlock: vi.fn(async (target: unknown, content: string) => {
        writeCalls.push({ method: 'updateBlock', args: [target, content] });
      }),
      createJournalPage: vi.fn(async (date: string) => {
        writeCalls.push({ method: 'createJournalPage', args: [date] });
        const id = nextEntityId++;
        return { id, uuid: `journal-${date}`, title: date } as unknown as PageEntity;
      }),
    },
  } as unknown as ILSPluginUser;

  return { sdk, writeCalls };
}

function makeRawDoc(
  overrides: Partial<RawReaderItem> & { id: string; title: string },
): RawReaderItem {
  return {
    category: 'article',
    location: 'later',
    parent_id: null,
    author: 'Ada Lovelace',
    source_url: `https://example.com/${overrides.id}`,
    site_name: 'Example Press',
    summary: 'Article summary',
    published_date: null,
    saved_at: '2026-12-07T09:00:00.000Z',
    created_at: '2026-12-07T09:00:00.000Z',
    updated_at: '2026-12-07T10:00:00.000Z',
    url: `https://read.readwise.io/read/${overrides.id}`,
    notes: '',
    tags: {},
    ...overrides,
  };
}

describe('runtime/import-runner', () => {
  it('performs warm 3-request O(1) import using highlightsSyncedThrough - 60s delta and merges cached + live highlights', async () => {
    const config = buildProvisionedConfig();
    const { sdk, writeCalls } = createMockSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: CONFIG_PAGE_UUID,
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
    });

    const { port } = createMemoryStoragePort();
    const storage = createTestCacheWriter(port);
    const fp = await computeTokenFingerprint(TEST_TOKEN);

    const warmHighlights: CatalogHighlightsCacheV1 = {
      version: 1,
      tokenFingerprint: fp,
      highlightsSyncedThrough: '2026-12-07T10:00:00.000Z',
      byDocId: {
        'doc-warm': [
          {
            id: 'hl-cached-1',
            parentDocId: 'doc-warm',
            content: 'Cached historical quote',
            notes: '',
            tags: [],
            url: 'https://read.readwise.io/read/hl-cached-1',
            locationOffset: 10,
            createdAt: '2026-12-07T08:00:00.000Z',
            updatedAt: '2026-12-07T08:00:00.000Z',
          },
        ],
      },
    };
    await storage.writeHighlights(CONFIG_PAGE_UUID, warmHighlights);

    const requestedParams: ReaderListParams[] = [];
    const listPage = mockListPage(
      async (_token: string, params: ReaderListParams = {}): Promise<ReaderListPageResponse> => {
        requestedParams.push(params);
        if (params.id === 'doc-warm') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [
              makeRawDoc({
                id: 'doc-warm',
                title: 'Warm Cached Article',
                notes: 'Fresh live document note',
              }),
            ],
          };
        }
        if (params.category === 'highlight') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [
              {
                id: 'hl-live-2',
                category: 'highlight',
                parent_id: 'doc-warm',
                content: 'Newly added live highlight',
                notes: 'Fresh highlight note',
                tags: {},
                url: 'https://read.readwise.io/read/hl-live-2',
                location_offset: 25,
                created_at: '2026-12-07T10:01:00.000Z',
                updated_at: '2026-12-07T10:01:00.000Z',
              },
            ],
          };
        }
        if (params.category === 'note') {
          return { count: 0, nextPageCursor: null, results: [] };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const stack = createTestImportStack({ listPage }, port);
    await stack.bindGraph({
      configPageUuid: CONFIG_PAGE_UUID,
      token: TEST_TOKEN,
      includePureFeed: false,
    });

    const phaseEvents: Array<{ phase: string; detail?: ProgressDescriptor }> = [];
    const outcome = await executeImportRun({
      sdk,
      sourceAdapter: stack.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: 'doc-warm',
      now: () => Date.parse('2026-12-07T10:05:00.000Z'),
      onPhase: (phase, detail) => phaseEvents.push({ phase, detail }),
    });

    expect(requestedParams).toEqual([
      { id: 'doc-warm' },
      { category: 'highlight', updatedAfter: '2026-12-07T09:59:00.000Z' },
      { category: 'note', updatedAfter: '2026-12-07T09:59:00.000Z' },
    ]);
    expect(phaseEvents[0]).toEqual({ phase: 'fetching_doc', detail: undefined });
    expect(phaseEvents[phaseEvents.length - 1]).toEqual({ phase: 'writing_graph', detail: undefined });
    expect(
      phaseEvents.some(
        (e) =>
          e.phase === 'fetching_doc' &&
          e.detail?.kind === 'fetching_page' &&
          e.detail.scope.kind === 'category' &&
          e.detail.scope.category === 'highlight',
      ),
    ).toBe(true);
    expect(
      phaseEvents.some(
        (e) =>
          e.phase === 'fetching_doc' &&
          e.detail?.kind === 'fetching_page' &&
          e.detail.scope.kind === 'category' &&
          e.detail.scope.category === 'note',
      ),
    ).toBe(true);

    expect(outcome.kind).toBe('imported');
    if (outcome.kind !== 'imported') {
      return;
    }
    expect(outcome.action).toBe('created');
    expect(outcome.page.title).toBe('Warm Cached Article');
    expect(outcome.page.entityId).toBeGreaterThan(0);
    expect(outcome.page.uuid.length).toBeGreaterThan(0);

    const insertedTexts = writeCalls
      .filter((c) => c.method === 'insertBlock')
      .map((c) => c.args[1]);
    expect(insertedTexts).toContain('Fresh live document note');
    expect(insertedTexts).toContain('Cached historical quote');
    expect(insertedTexts).toContain('Newly added live highlight');
    expect(insertedTexts).toContain('Fresh highlight note');
  });

  it('skips full category=note scan when highlights cache is cold (preserving inline notes), then uses 3 O(1) incremental requests on next import', async () => {
    const config = buildProvisionedConfig();
    const { sdk, writeCalls } = createMockSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: CONFIG_PAGE_UUID,
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
    });

    const { port } = createMemoryStoragePort();
    const requestedParams: ReaderListParams[] = [];

    const listPage = mockListPage(
      async (_token: string, params: ReaderListParams = {}): Promise<ReaderListPageResponse> => {
        requestedParams.push(params);
        if (params.id === 'doc-cold-1') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [
              makeRawDoc({
                id: 'doc-cold-1',
                title: 'Cold First',
                notes: 'Inline cold doc note',
              }),
            ],
          };
        }
        if (params.category === 'highlight' && params.updatedAfter === undefined) {
          return {
            count: 1,
            nextPageCursor: null,
            results: [
              {
                id: 'hl-cold-1',
                category: 'highlight',
                parent_id: 'doc-cold-1',
                content: 'Cold highlight quote',
                notes: 'Inline cold highlight note',
                tags: {},
                url: 'https://read.readwise.io/read/hl-cold-1',
                location_offset: 12,
                created_at: '2026-12-07T10:30:00.000Z',
                updated_at: '2026-12-07T10:30:00.000Z',
              },
            ],
          };
        }
        if (params.id === 'doc-cold-2') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [makeRawDoc({ id: 'doc-cold-2', title: 'Cold Second' })],
          };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const stack = createTestImportStack({ listPage }, port);
    await stack.bindGraph({
      configPageUuid: CONFIG_PAGE_UUID,
      token: TEST_TOKEN,
      includePureFeed: false,
    });

    const first = await executeImportRun({
      sdk,
      sourceAdapter: stack.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: 'doc-cold-1',
      now: () => Date.parse('2026-12-07T11:00:00.000Z'),
    });
    expect(first.kind).toBe('imported');
    expect(requestedParams).toEqual([
      { id: 'doc-cold-1' },
      { category: 'highlight' },
    ]);
    const insertedTexts = writeCalls
      .filter((c) => c.method === 'insertBlock')
      .map((c) => c.args[1]);
    expect(insertedTexts).toContain('Inline cold doc note');
    expect(insertedTexts).toContain('Cold highlight quote');
    expect(insertedTexts).toContain('Inline cold highlight note');

    requestedParams.length = 0;

    const second = await executeImportRun({
      sdk,
      sourceAdapter: stack.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: 'doc-cold-2',
      now: () => Date.parse('2026-12-07T11:05:00.000Z'),
    });
    expect(second.kind).toBe('imported');
    expect(requestedParams).toEqual([
      { id: 'doc-cold-2' },
      { category: 'highlight', updatedAfter: '2026-12-07T10:59:00.000Z' },
      { category: 'note', updatedAfter: '2026-12-07T10:59:00.000Z' },
    ]);
  });

  it('bypasses Sync Scope completely (imports pure feed doc with no highlights, notes, or sync tags)', async () => {
    const config = buildProvisionedConfig();
    const { sdk, writeCalls } = createMockSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: CONFIG_PAGE_UUID,
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
    });

    const { port } = createMemoryStoragePort();
    const listPage = mockListPage(
      async (_token: string, params: ReaderListParams = {}): Promise<ReaderListPageResponse> => {
        if (params.id === 'doc-pure-feed') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [
              makeRawDoc({
                id: 'doc-pure-feed',
                title: 'Pure Feed Item',
                location: 'feed',
                notes: '',
                tags: {},
              }),
            ],
          };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const stack = createTestImportStack({ listPage }, port);

    const outcome = await executeImportRun({
      sdk,
      sourceAdapter: stack.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: 'doc-pure-feed',
    });

    expect(outcome.kind).toBe('imported');
    if (outcome.kind === 'imported') {
      expect(outcome.action).toBe('created');
      expect(outcome.page.title).toBe('Pure Feed Item');
    }
    expect(writeCalls.some((c) => c.method === 'createPage' && c.args[0] === 'Pure Feed Item')).toBe(
      true,
    );
  });

  it('evicts doc from CatalogManager and returns not_found when ?id= returns empty results', async () => {
    const config = buildProvisionedConfig();
    const { sdk, writeCalls } = createMockSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: CONFIG_PAGE_UUID,
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
    });

    const { port } = createMemoryStoragePort();
    const storage = createTestCacheWriter(port);
    const fp = await computeTokenFingerprint(TEST_TOKEN);

    const cachedDocs: CatalogDocsCacheV2 = {
      version: 2,
      sourceId: 'readwise-reader',
      tokenFingerprint: fp,
      includesPureFeed: false,
      completeness: 'complete',
      lastUpdatedAfter: '2026-12-07T09:00:00.000Z',
      lastVersion: null,
      lastSyncedAt: '2026-12-07T09:00:00.000Z',
      entries: [
        {
          remoteDocId: 'doc-deleted',
          title: 'Deleted Upstream',
          authors: [],
          publication: null,
          sourceUrl: null,
          readerUrl: null,
          tags: [],
          category: 'article',
          location: 'later',
          hasHighlight: true,
          hasDocumentNote: false,
          savedAt: '2026-12-07T08:00:00.000Z',
          updatedAt: '2026-12-07T09:00:00.000Z',
          sortTimestampMs: Date.parse('2026-12-07T09:00:00.000Z'),
        },
      ],
    };
    await storage.writeDocs(CONFIG_PAGE_UUID, cachedDocs);
    await storage.writeHighlights(CONFIG_PAGE_UUID, {
      version: 1,
      tokenFingerprint: fp,
      highlightsSyncedThrough: '2026-12-07T09:00:00.000Z',
      byDocId: {
        'doc-deleted': [
          {
            id: 'hl-del',
            parentDocId: 'doc-deleted',
            content: 'Gone',
            notes: '',
            tags: [],
            url: null,
            locationOffset: 1,
            createdAt: '2026-12-07T08:00:00.000Z',
            updatedAt: '2026-12-07T08:00:00.000Z',
          },
        ],
      },
    });

    const listPage = mockListPage(async (): Promise<ReaderListPageResponse> => ({
      count: 0,
      nextPageCursor: null,
      results: [],
    }));

    const stack = createTestImportStack({ listPage }, port);
    await stack.bindGraph({
      configPageUuid: CONFIG_PAGE_UUID,
      token: TEST_TOKEN,
      includePureFeed: false,
    });
    expect(stack.getView().entries).toHaveLength(1);

    const outcome = await executeImportRun({
      sdk,
      sourceAdapter: stack.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: 'doc-deleted',
    });

    expect(outcome).toEqual({ kind: 'not_found', remoteDocId: 'doc-deleted' });
    expect(stack.getView().entries).toHaveLength(0);
    const hlAfter = await stack.getHighlightsForImport(TEST_TOKEN);
    expect(hlAfter.byDocId['doc-deleted']).toBeUndefined();
    expect(writeCalls).toHaveLength(0);
  });

  it('performs idempotent No-op re-import with 0 DB writes and returns renamed local page identity', async () => {
    const config = buildProvisionedConfig();
    const docMeta: RemoteDocumentMeta = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-existing',
      title: 'Original Remote Title',
      authors: ['Ada Lovelace'],
      sourceUrl: 'https://example.com/doc-existing',
      publication: 'Example Press',
      summary: 'Article summary',
      publishedDate: null,
      savedAt: '2026-12-07T09:00:00.000Z',
      tags: [],
      sourceItemUrl: 'https://read.readwise.io/read/doc-existing',
      location: 'later',
      category: 'article',
      updatedAt: '2026-12-07T10:00:00.000Z',
    };

    const docFp = formatPageFingerprints(
      new Map([['readwise-reader', computeDocFingerprint(docMeta, extractPropEnablement(config))]]),
    );
    const docAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-existing');

    const { sdk, writeCalls } = createMockSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: CONFIG_PAGE_UUID,
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [
        {
          ':db/id': 777,
          ':block/uuid': 'existing-renamed-page-uuid',
          ':block/title': 'My Custom Local Page Title',
          ':block/tags': [
            { ':db/ident': BUILTIN_CLASS_IDENTS.page },
            { ':db/ident': TAG_SPECS.reference.defaultIdent },
          ],
          [INTERNAL_PROPS.sourceAnchors.ident]: [docAnchor],
          [INTERNAL_PROPS.syncFingerprint.ident]: docFp,
          [INTERNAL_PROPS.syncBaseline.ident]: JSON.stringify({
            v: 1,
            sources: {
              'readwise-reader': {
                [DEFAULT_PROP_TARGETS.author.ident]: ['author-ada-uuid'],
                [DEFAULT_PROP_TARGETS['folio-sources'].ident]: ['Readwise'],
              },
            },
          }),
          [DEFAULT_PROP_TARGETS.title.ident]: docMeta.title,
          [DEFAULT_PROP_TARGETS.author.ident]: [{ ':db/id': 888 }],
          [DEFAULT_PROP_TARGETS['source-url'].ident]: docMeta.sourceUrl,
          [DEFAULT_PROP_TARGETS.publication.ident]: docMeta.publication,
          [DEFAULT_PROP_TARGETS.summary.ident]: docMeta.summary,
          [DEFAULT_PROP_TARGETS['saved-at'].ident]: Date.parse(docMeta.savedAt!),
          [DEFAULT_PROP_TARGETS['folio-sources'].ident]: ['Readwise'],
          [DEFAULT_PROP_TARGETS['reader-url'].ident]: docMeta.sourceItemUrl,
        },
      ],
      allPages: [
        {
          ':db/id': 777,
          ':block/uuid': 'existing-renamed-page-uuid',
          ':block/title': 'My Custom Local Page Title',
        },
        {
          ':db/id': 888,
          ':block/uuid': 'author-ada-uuid',
          ':block/title': 'Ada Lovelace',
        },
      ],
      pageTagPairs: [
        [777, BUILTIN_CLASS_IDENTS.page],
        [777, TAG_SPECS.reference.defaultIdent],
        [888, BUILTIN_CLASS_IDENTS.page],
      ],
    });

    const { port } = createMemoryStoragePort();
    const listPage = mockListPage(
      async (_token: string, params: ReaderListParams = {}): Promise<ReaderListPageResponse> => {
        if (params.id === 'doc-existing') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [
              makeRawDoc({
                id: 'doc-existing',
                title: 'Original Remote Title',
              }),
            ],
          };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const stack = createTestImportStack({ listPage }, port);

    const outcome = await executeImportRun({
      sdk,
      sourceAdapter: stack.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: 'doc-existing',
    });

    expect(outcome.kind).toBe('imported');
    if (outcome.kind === 'imported') {
      expect(outcome.action).toBe('noop');
      expect(outcome.page).toEqual({
        entityId: 777,
        uuid: 'existing-renamed-page-uuid',
        title: 'My Custom Local Page Title',
      });
    }
    expect(writeCalls).toHaveLength(0);
  });

  it('prevents cleared highlight note resurrection when stale category=note overlaps newer cleared highlight', async () => {
    const config = buildProvisionedConfig();
    const docAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-hl-clear');
    const hlAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl-clear-1');
    const hlNoteAnchor = makeAnchorKey('readwise-reader', 'highlight-note', 'hl-clear-1');

    const docMeta: RemoteDocumentMeta = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-hl-clear',
      title: 'Highlight Note Clear Doc',
      authors: ['Ada Lovelace'],
      sourceUrl: 'https://example.com/doc-hl-clear',
      publication: 'Example Press',
      summary: 'Article summary',
      publishedDate: null,
      savedAt: '2026-12-07T09:00:00.000Z',
      tags: [],
      sourceItemUrl: 'https://read.readwise.io/read/doc-hl-clear',
      location: 'later',
      category: 'article',
      updatedAt: '2026-12-07T10:00:00.000Z',
    };
    const docFp = formatPageFingerprints(
      new Map([['readwise-reader', computeDocFingerprint(docMeta, extractPropEnablement(config))]]),
    );
    const hlFp = computeHighlightFingerprint(
      {
        sourceId: 'readwise-reader',
        remoteHighlightId: 'hl-clear-1',
        text: 'Quoted text',
        note: 'Old highlight note',
        tags: [],
        sourceItemUrl: 'https://read.readwise.io/read/hl-clear-1',
        sortOrder: {
          locationOffset: 5,
          createdAt: '2026-12-07T09:10:00.000Z',
          remoteHighlightId: 'hl-clear-1',
        },
        updatedAt: '2026-12-07T09:10:00.000Z',
      },
      extractPropEnablement(config),
    );

    const { sdk, writeCalls } = createMockSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: CONFIG_PAGE_UUID,
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [
        {
          ':db/id': 701,
          ':block/uuid': 'page-clear-uuid',
          ':block/title': 'Highlight Note Clear Doc',
          ':block/tags': [
            { ':db/ident': BUILTIN_CLASS_IDENTS.page },
            { ':db/ident': TAG_SPECS.reference.defaultIdent },
          ],
          [INTERNAL_PROPS.sourceAnchors.ident]: [docAnchor],
          [INTERNAL_PROPS.syncFingerprint.ident]: docFp,
          [INTERNAL_PROPS.syncBaseline.ident]: JSON.stringify({
            v: 1,
            sources: {
              'readwise-reader': {
                [DEFAULT_PROP_TARGETS.author.ident]: ['author-ada-uuid'],
                [DEFAULT_PROP_TARGETS['folio-sources'].ident]: ['Readwise'],
              },
            },
          }),
          [DEFAULT_PROP_TARGETS.title.ident]: docMeta.title,
          [DEFAULT_PROP_TARGETS.author.ident]: [{ ':db/id': 888 }],
          [DEFAULT_PROP_TARGETS['source-url'].ident]: docMeta.sourceUrl,
          [DEFAULT_PROP_TARGETS.publication.ident]: docMeta.publication,
          [DEFAULT_PROP_TARGETS.summary.ident]: docMeta.summary,
          [DEFAULT_PROP_TARGETS['saved-at'].ident]: Date.parse(docMeta.savedAt!),
          [DEFAULT_PROP_TARGETS['folio-sources'].ident]: ['Readwise'],
          [DEFAULT_PROP_TARGETS['reader-url'].ident]: docMeta.sourceItemUrl,
        },
        {
          ':db/id': 702,
          ':block/uuid': 'hl-clear-uuid',
          ':block/title': 'Quoted text',
          ':block/page': { ':db/id': 701 },
          ':block/parent': { ':db/id': 701 },
          ':block/tags': [{ ':db/ident': TAG_SPECS.highlight.defaultIdent }],
          [INTERNAL_PROPS.sourceAnchors.ident]: [hlAnchor],
          [INTERNAL_PROPS.syncFingerprint.ident]: hlFp,
          [DEFAULT_PROP_TARGETS['reader-url'].ident]: 'https://read.readwise.io/read/hl-clear-1',
        },
        {
          ':db/id': 703,
          ':block/uuid': 'hl-note-clear-uuid',
          ':block/title': 'Old highlight note',
          ':block/page': { ':db/id': 701 },
          ':block/parent': { ':db/id': 702 },
          [INTERNAL_PROPS.sourceAnchors.ident]: [hlNoteAnchor],
          [INTERNAL_PROPS.syncFingerprint.ident]: computeTextBlockFingerprint('Old highlight note'),
        },
      ],
      allPages: [
        { ':db/id': 701, ':block/uuid': 'page-clear-uuid', ':block/title': 'Highlight Note Clear Doc' },
        { ':db/id': 888, ':block/uuid': 'author-ada-uuid', ':block/title': 'Ada Lovelace' },
      ],
      pageTagPairs: [
        [701, BUILTIN_CLASS_IDENTS.page],
        [701, TAG_SPECS.reference.defaultIdent],
        [888, BUILTIN_CLASS_IDENTS.page],
      ],
    });

    const { port } = createMemoryStoragePort();
    const storage = createTestCacheWriter(port);
    const fp = await computeTokenFingerprint(TEST_TOKEN);
    await storage.writeHighlights(CONFIG_PAGE_UUID, {
      version: 1,
      tokenFingerprint: fp,
      highlightsSyncedThrough: '2026-12-07T09:15:00.000Z',
      byDocId: {
        'doc-hl-clear': [
          {
            id: 'hl-clear-1',
            parentDocId: 'doc-hl-clear',
            content: 'Quoted text',
            notes: 'Old highlight note',
            tags: [],
            url: 'https://read.readwise.io/read/hl-clear-1',
            locationOffset: 5,
            createdAt: '2026-12-07T09:10:00.000Z',
            updatedAt: '2026-12-07T09:10:00.000Z',
          },
        ],
      },
    });

    const listPage = mockListPage(
      async (_token: string, params: ReaderListParams = {}): Promise<ReaderListPageResponse> => {
        if (params.id === 'doc-hl-clear') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [makeRawDoc({ id: 'doc-hl-clear', title: 'Highlight Note Clear Doc' })],
          };
        }
        if (params.category === 'highlight') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [
              {
                id: 'hl-clear-1',
                category: 'highlight',
                parent_id: 'doc-hl-clear',
                content: 'Quoted text',
                notes: '',
                tags: {},
                url: 'https://read.readwise.io/read/hl-clear-1',
                location_offset: 5,
                created_at: '2026-12-07T09:10:00.000Z',
                updated_at: '2026-12-07T09:20:00.000Z',
              },
            ],
          };
        }
        if (params.category === 'note') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [
              {
                id: 'note-stale-1',
                category: 'note',
                parent_id: 'hl-clear-1',
                content: 'Old highlight note',
                created_at: '2026-12-07T09:10:00.000Z',
                updated_at: '2026-12-07T09:10:00.000Z',
              },
            ],
          };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const stack = createTestImportStack({ listPage }, port);
    await stack.bindGraph({
      configPageUuid: CONFIG_PAGE_UUID,
      token: TEST_TOKEN,
      includePureFeed: false,
    });

    const outcome = await executeImportRun({
      sdk,
      sourceAdapter: stack.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: 'doc-hl-clear',
      now: () => Date.parse('2026-12-07T09:25:00.000Z'),
    });

    expect(outcome.kind).toBe('imported');
    if (outcome.kind === 'imported') {
      expect(outcome.action).toBe('updated');
    }

    const hlCacheAfter = await stack.getHighlightsForImport(TEST_TOKEN);
    expect(hlCacheAfter.byDocId['doc-hl-clear']?.[0]?.notes).toBe('');

    const noteBlockUpdate = writeCalls.find(
      (c) => c.method === 'updateBlock' && c.args[0] === 'hl-note-clear-uuid',
    );
    expect(noteBlockUpdate).toBeDefined();
    expect(noteBlockUpdate?.args[1]).toBe('');
  });

  it('resolves disambiguated ReferencePageIdentity when a non-anchored duplicate title already exists', async () => {
    const config = buildProvisionedConfig();
    const { sdk } = createMockSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: CONFIG_PAGE_UUID,
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [
        {
          ':db/id': 501,
          ':block/uuid': 'user-notes-dup-uuid',
          ':block/title': 'Design Systems',
        },
      ],
      pageTagPairs: [[501, BUILTIN_CLASS_IDENTS.page]],
    });

    const { port } = createMemoryStoragePort();
    const listPage = mockListPage(
      async (_token: string, params: ReaderListParams = {}): Promise<ReaderListPageResponse> => {
        if (params.id === 'doc-dup-xyz123') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [makeRawDoc({ id: 'doc-dup-xyz123', title: 'Design Systems' })],
          };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const stack = createTestImportStack({ listPage }, port);

    const outcome = await executeImportRun({
      sdk,
      sourceAdapter: stack.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: 'doc-dup-xyz123',
    });

    expect(outcome.kind).toBe('imported');
    if (outcome.kind === 'imported') {
      expect(outcome.action).toBe('created');
      expect(outcome.page.title).not.toBe('Design Systems');
      expect(outcome.page.title).toContain('Design Systems');
      expect(outcome.page.uuid).not.toBe('user-notes-dup-uuid');
      expect(outcome.page.entityId).not.toBe(501);
    }
  });

  it('returns redacted token_invalidated on 401 and redacted transient_error on 503', async () => {
    const config = buildProvisionedConfig();
    const { sdk } = createMockSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: CONFIG_PAGE_UUID,
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
    });

    const { port } = createMemoryStoragePort();
    const client401 = {
      listPage: mockListPage(async () => {
        throw makeReadwiseAuthError(`Rejected Token ${TEST_TOKEN}`);
      }),
    };
    const stack401 = createTestImportStack(client401, port);

    const res401 = await executeImportRun({
      sdk,
      sourceAdapter: stack401.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: 'doc-any',
    });
    expect(res401.kind).toBe('token_invalidated');
    if (res401.kind === 'token_invalidated') {
      expect(res401.sourceId).toBe('readwise-reader');
      expect(res401.error.descriptor).toEqual({ kind: 'token_invalid' });
      expect(res401.error.rawDetail).not.toContain(TEST_TOKEN);
      expect(res401.error.rawDetail).toContain('[REDACTED]');
    }

    const client503 = {
      listPage: mockListPage(async () => {
        throw makeReadwiseTransientError(`Upstream 503 with ${TEST_TOKEN}`, {
          status: 503,
          code: 'READER_HTTP_503',
        });
      }),
    };
    const stack503 = createTestImportStack(client503, port);

    const res503 = await executeImportRun({
      sdk,
      sourceAdapter: stack503.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: 'doc-any',
    });
    expect(res503.kind).toBe('transient_error');
    if (res503.kind === 'transient_error') {
      expect(res503.error.code).toBe('READER_HTTP_503');
      expect(res503.error.rawDetail).not.toContain(TEST_TOKEN);
      if (res503.error.descriptor.kind === 'raw') {
        expect(res503.error.descriptor.detail).not.toContain(TEST_TOKEN);
      }
    }
  });

  it('runs prepareGraphWriteSession and Readwise fetch concurrently, streams wait-hook details, and returns session failure immediately without mutating cache', async () => {
    const config = buildProvisionedConfig();
    const { sdk } = createMockSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: CONFIG_PAGE_UUID,
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
    });

    let releaseDb!: () => void;
    const dbGate = new Promise<void>((resolve) => {
      releaseDb = resolve;
    });
    const origCheckDb = sdk.App.checkCurrentIsDbGraph as ReturnType<typeof vi.fn>;
    sdk.App.checkCurrentIsDbGraph = vi.fn(async () => {
      await dbGate;
      return origCheckDb();
    });

    let fetchStarted = false;
    const details: ProgressDescriptor[] = [];
    const listPage = mockListPage(
      async (
        _token: string,
        params: ReaderListParams = {},
        _signal?: AbortSignal,
        hooks?: ReaderListHooks,
      ): Promise<ReaderListPageResponse> => {
        fetchStarted = true;
        if (params.id === 'doc-parallel') {
          hooks?.onWait?.({ reason: 'rate_limit', waitMs: 4200 });
          return {
            count: 1,
            nextPageCursor: null,
            results: [makeRawDoc({ id: 'doc-parallel', title: 'Parallel Doc' })],
          };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const { port } = createMemoryStoragePort();
    const stack = createTestImportStack({ listPage }, port);

    const runPromise = executeImportRun({
      sdk,
      sourceAdapter: stack.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: 'doc-parallel',
      onPhase: (_phase, detail) => {
        if (detail) {
          details.push(detail);
        }
      },
    });

    await new Promise((r) => setTimeout(r, 0));
    expect(fetchStarted).toBe(true);
    releaseDb();

    const outcome = await runPromise;
    expect(outcome.kind).toBe('imported');
    expect(
      details.some((d) => d.kind === 'wait_rate_limit' && d.waitSeconds === 5),
    ).toBe(true);
    expect(
      details.some((d) => {
        const msg = formatProgress('zh-CN', d);
        return msg.includes('429 限流') && msg.includes('5 秒');
      }),
    ).toBe(true);

    const { sdk: missingConfigSdk } = createMockSdk({
      isDbGraph: true,
      configPage: null,
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
    });

    let capturedSignal: AbortSignal | undefined;
    const slowRejectingClient = {
      listPage: mockListPage(
        async (
          _token: string,
          _params?: ReaderListParams,
          signal?: AbortSignal,
        ): Promise<ReaderListPageResponse> => {
          capturedSignal = signal;
          return new Promise<ReaderListPageResponse>((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => reject(new Error('Aborted after session failure')),
              { once: true },
            );
          });
        },
      ),
    };

    const failStack = createTestImportStack(slowRejectingClient, port);
    const mergeSpy = vi.spyOn(failStack.driver, 'mergeImportDelta');

    const failOutcome = await executeImportRun({
      sdk: missingConfigSdk,
      sourceAdapter: failStack.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: 'doc-fail',
    });

    expect(failOutcome.kind).toBe('config_missing');
    expect(capturedSignal?.aborted).toBe(true);
    expect(mergeSpy).not.toHaveBeenCalled();
  });

  it('skips disabled tags and properties during manual Import while still writing enabled properties', async () => {
    const base = buildProvisionedConfig();
    const config: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        tags: {
          ...base.bindings.tags,
          reference: { enabled: false, target: { mode: 'default' } },
          documentNote: { enabled: false, target: { mode: 'default' } },
        },
        sourceTags: {
          ...base.bindings.sourceTags,
          'readwise-reader': {
            ...base.bindings.sourceTags['readwise-reader'],
            reference: { enabled: false, target: { mode: 'shared' } },
            documentNote: { enabled: false, target: { mode: 'shared' } },
          },
        },
        props: {
          ...base.bindings.props,
          publication: { enabled: false, target: { mode: 'default', defaultKey: 'publication' } },
          summary: { enabled: false, target: { mode: 'default', defaultKey: 'summary' } },
        },
      },
    };

    const { sdk, writeCalls } = createMockSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: CONFIG_PAGE_UUID,
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
    });

    const { port } = createMemoryStoragePort();
    const listPage = mockListPage(
      async (_token: string, params: ReaderListParams = {}): Promise<ReaderListPageResponse> => {
        if (params.id === 'doc-import-disabled') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [
              makeRawDoc({
                id: 'doc-import-disabled',
                title: 'Import Disabled Props',
                notes: 'Doc note body',
              }),
            ],
          };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const stack = createTestImportStack({ listPage }, port);
    const outcome = await executeImportRun({
      sdk,
      sourceAdapter: stack.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: 'doc-import-disabled',
    });

    expect(outcome.kind).toBe('imported');
    expect(writeCalls.filter((c) => c.method === 'addBlockTag')).toHaveLength(0);
    const upsertedPropKeys = writeCalls
      .filter((c) => c.method === 'upsertBlockProperty')
      .map((c) => c.args[1]);
    expect(upsertedPropKeys).toContain(DEFAULT_PROP_TARGETS.title.ident);
    expect(upsertedPropKeys).not.toContain(DEFAULT_PROP_TARGETS.publication.ident);
    expect(upsertedPropKeys).not.toContain(DEFAULT_PROP_TARGETS.summary.ident);
  });

  it('rejects duplicate page during import with 0 DB writes and returns redacted duplicate_page outcome', async () => {
    const config = buildProvisionedConfig();
    const dupDocAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-dup-import');

    const { sdk, writeCalls } = createMockSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: CONFIG_PAGE_UUID,
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [
        {
          ':db/id': 801,
          ':block/uuid': 'dup-import-page-1',
          ':block/title': `Dup Import Page A ${TEST_TOKEN}`,
          ':block/created-at': 1000,
          ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.page }],
          [INTERNAL_PROPS.sourceAnchors.ident]: [dupDocAnchor],
        },
        {
          ':db/id': 802,
          ':block/uuid': 'dup-import-page-2',
          ':block/title': 'Dup Import Page B',
          ':block/created-at': 2000,
          ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.page }],
          [INTERNAL_PROPS.sourceAnchors.ident]: [dupDocAnchor],
        },
      ],
      allPages: [
        { ':db/id': 801, ':block/uuid': 'dup-import-page-1', ':block/title': `Dup Import Page A ${TEST_TOKEN}` },
        { ':db/id': 802, ':block/uuid': 'dup-import-page-2', ':block/title': 'Dup Import Page B' },
      ],
      pageTagPairs: [
        [801, BUILTIN_CLASS_IDENTS.page],
        [802, BUILTIN_CLASS_IDENTS.page],
      ],
    });

    const { port } = createMemoryStoragePort();
    const listPage = mockListPage(
      async (_token: string, params: ReaderListParams = {}): Promise<ReaderListPageResponse> => {
        if (params.id === 'doc-dup-import') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [
              makeRawDoc({
                id: 'doc-dup-import',
                title: `Dup Import Title ${TEST_TOKEN}`,
                notes: 'Should never be written',
              }),
            ],
          };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const stack = createTestImportStack({ listPage }, port);
    const outcome = await executeImportRun({
      sdk,
      sourceAdapter: stack.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: 'doc-dup-import',
    });

    expect(outcome.kind).toBe('duplicate_page');
    if (outcome.kind === 'duplicate_page') {
      expect(outcome.remoteDocId).toBe('doc-dup-import');
      expect(outcome.conflict.kind).toBe('page');
      expect(outcome.conflict.key).toBe(dupDocAnchor);
      expect(outcome.conflict.copies.map((c) => c.uuid)).toEqual([
        'dup-import-page-1',
        'dup-import-page-2',
      ]);
      expect(outcome.conflict.docTitle).not.toContain(TEST_TOKEN);
      expect(outcome.conflict.docTitle).toContain('[REDACTED]');
      expect(outcome.conflict.copies[0]?.title).not.toContain(TEST_TOKEN);
    }
    expect(writeCalls).toHaveLength(0);
  });

  it('imports page with duplicate block and container by updating rest of page and returning redacted duplicateConflicts', async () => {
    const config = buildProvisionedConfig();
    const docAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-block-dup');
    const dupHlAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl-dup-imp');
    const okHlAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl-ok-imp');

    const { sdk, writeCalls } = createMockSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: CONFIG_PAGE_UUID,
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [
        {
          ':db/id': 900,
          ':block/uuid': 'imp-page-uuid',
          ':block/title': 'Import Block Dup Page',
          ':block/created-at': 1000,
          ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.page }],
          [INTERNAL_PROPS.sourceAnchors.ident]: [docAnchor],
        },
        {
          ':db/id': 901,
          ':block/uuid': 'imp-container-1',
          ':block/title': 'Highlights',
          ':block/created-at': 1010,
          ':block/page': { ':db/id': 900 },
          ':block/parent': { ':db/id': 900 },
          [INTERNAL_PROPS.containerRole.ident]: CONTAINER_ROLES.highlights,
        },
        {
          ':db/id': 902,
          ':block/uuid': 'imp-container-2',
          ':block/title': 'Highlights Dup',
          ':block/created-at': 1020,
          ':block/page': { ':db/id': 900 },
          ':block/parent': { ':db/id': 900 },
          [INTERNAL_PROPS.containerRole.ident]: CONTAINER_ROLES.highlights,
        },
        {
          ':db/id': 910,
          ':block/uuid': 'imp-hl-dup-1',
          ':block/title': 'Dup HL 1',
          ':block/created-at': 1030,
          ':block/page': { ':db/id': 900 },
          ':block/parent': { ':db/id': 901 },
          [INTERNAL_PROPS.sourceAnchors.ident]: [dupHlAnchor],
        },
        {
          ':db/id': 911,
          ':block/uuid': 'imp-hl-dup-2',
          ':block/title': 'Dup HL 2',
          ':block/created-at': 1040,
          ':block/page': { ':db/id': 900 },
          ':block/parent': { ':db/id': 902 },
          [INTERNAL_PROPS.sourceAnchors.ident]: [dupHlAnchor],
        },
        {
          ':db/id': 912,
          ':block/uuid': 'imp-hl-ok',
          ':block/title': 'Old OK HL',
          ':block/created-at': 1050,
          ':block/page': { ':db/id': 900 },
          ':block/parent': { ':db/id': 901 },
          [INTERNAL_PROPS.sourceAnchors.ident]: [okHlAnchor],
        },
      ],
      allPages: [
        { ':db/id': 900, ':block/uuid': 'imp-page-uuid', ':block/title': 'Import Block Dup Page' },
      ],
      pageTagPairs: [[900, BUILTIN_CLASS_IDENTS.page]],
    });

    const { port } = createMemoryStoragePort();
    const listPage = mockListPage(
      async (_token: string, params: ReaderListParams = {}): Promise<ReaderListPageResponse> => {
        if (params.id === 'doc-block-dup') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [
              makeRawDoc({
                id: 'doc-block-dup',
                title: 'Import Block Dup Page',
                summary: 'Fresh summary',
              }),
            ],
          };
        }
        if (params.category === 'highlight') {
          return {
            count: 3,
            nextPageCursor: null,
            results: [
              {
                id: 'hl-dup-imp',
                category: 'highlight',
                parent_id: 'doc-block-dup',
                content: `Dup highlight text ${TEST_TOKEN}`,
                notes: '',
                tags: {},
                url: 'https://read.readwise.io/read/hl-dup-imp',
                location_offset: 10,
                created_at: '2026-12-07T09:00:00.000Z',
                updated_at: '2026-12-07T10:00:00.000Z',
              },
              {
                id: 'hl-ok-imp',
                category: 'highlight',
                parent_id: 'doc-block-dup',
                content: 'Updated OK HL',
                notes: '',
                tags: {},
                url: 'https://read.readwise.io/read/hl-ok-imp',
                location_offset: 20,
                created_at: '2026-12-07T09:01:00.000Z',
                updated_at: '2026-12-07T10:00:00.000Z',
              },
              {
                id: 'hl-new-imp',
                category: 'highlight',
                parent_id: 'doc-block-dup',
                content: 'Blocked New HL',
                notes: '',
                tags: {},
                url: 'https://read.readwise.io/read/hl-new-imp',
                location_offset: 30,
                created_at: '2026-12-07T09:02:00.000Z',
                updated_at: '2026-12-07T10:00:00.000Z',
              },
            ],
          };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const stack = createTestImportStack({ listPage }, port);
    const outcome = await executeImportRun({
      sdk,
      sourceAdapter: stack.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: 'doc-block-dup',
    });

    expect(outcome.kind).toBe('imported');
    if (outcome.kind !== 'imported') {
      return;
    }

    expect(outcome.action).toBe('updated');
    expect(outcome.page.uuid).toBe('imp-page-uuid');
    expect(outcome.duplicateConflicts).toHaveLength(2);
    expect(outcome.duplicateConflicts?.map((c) => c.kind)).toEqual(['block', 'container']);
    expect(outcome.duplicateConflicts?.[0]?.snippet).not.toContain(TEST_TOKEN);
    expect(outcome.duplicateConflicts?.[0]?.snippet).toContain('[REDACTED]');

    expect(
      writeCalls.some(
        (c) => c.method === 'updateBlock' && c.args[0] === 'imp-hl-ok' && c.args[1] === 'Updated OK HL',
      ),
    ).toBe(true);
    expect(
      writeCalls.some((c) => c.args[0] === 'imp-hl-dup-1' || c.args[0] === 'imp-hl-dup-2'),
    ).toBe(false);
    expect(
      writeCalls.some((c) => c.method === 'insertBlock' && c.args[1] === 'Blocked New HL'),
    ).toBe(false);
  });

  it('isolates source schema failures during import: ignores other source missing props, returns source_schema_invalid for own missing prop', async () => {
    const config = buildProvisionedConfig();
    const docId = 'doc-source-iso';
    const { port } = createMemoryStoragePort();

    const { sdk: zoteroMissingSdk } = createMockSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: CONFIG_PAGE_UUID,
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
      omitProps: [DEFAULT_PROP_TARGETS.collections.ident, DEFAULT_PROP_TARGETS['zotero-url'].ident],
    });
    const listPage = mockListPage(async () => ({
      count: 1,
      nextPageCursor: null,
      results: [
        {
          id: docId,
          parent_id: null,
          category: 'article',
          location: 'later',
          title: 'Source Isolated Import',
          author: 'Ada',
          source_url: 'https://example.com/iso',
          site_name: 'Example',
          summary: '',
          published_date: null,
          saved_at: '2026-12-07T09:00:00.000Z',
          created_at: '2026-12-07T09:00:00.000Z',
          updated_at: '2026-12-07T09:00:00.000Z',
          url: `https://read.readwise.io/read/${docId}`,
          notes: '',
          tags: {},
        },
      ],
    }));

    const okStack = createTestImportStack({ listPage }, port);
    const okOutcome = await executeImportRun({
      sdk: zoteroMissingSdk,
      sourceAdapter: okStack.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: docId,
    });
    expect(okOutcome.kind).toBe('imported');

    const { sdk: rwMissingSdk } = createMockSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: CONFIG_PAGE_UUID,
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
      omitProps: [DEFAULT_PROP_TARGETS['reader-url'].ident],
    });
    const failStack = createTestImportStack({ listPage }, port);
    const failOutcome = await executeImportRun({
      sdk: rwMissingSdk,
      sourceAdapter: failStack.sourceAdapter,
      token: TEST_TOKEN,
      remoteDocId: docId,
    });
    expect(failOutcome.kind).toBe('source_schema_invalid');
    if (failOutcome.kind === 'source_schema_invalid') {
      expect(failOutcome.sourceId).toBe('readwise-reader');
      expect(failOutcome.error.descriptor.kind).toBe('source_schema_invalid');
    }
  });
});
