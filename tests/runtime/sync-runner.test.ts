import type { BlockEntity, ILSPluginUser, PageEntity } from '@logseq/libs/dist/LSPlugin';
import { describe, expect, it, vi } from 'vitest';
import {
  computeAdmissionRuleHash,
  createDefaultGraphConfig,
  serializeGraphSharedConfig,
  type GraphSharedConfigV1,
} from '../../src/config/graph-config';
import {
  createDefaultGraphLocalState,
  type PerGraphLocalState,
} from '../../src/config/local-config';
import { makeAnchorKey } from '../../src/domain/anchors';
import {
  BUILTIN_CLASS_IDENTS,
  INTERNAL_PROPS,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  TAG_SPECS,
  getUniqueDefaultPropSpecs,
} from '../../src/domain/schema-specs';
import type { RemoteDocumentMeta } from '../../src/domain/types';
import {
  ReaderAuthError,
  ReaderTransientError,
  type RawReaderItem,
  type ReaderHttpClient,
  type ReaderListPageResponse,
  type ReaderListParams,
} from '../../src/reader/http-client';
import {
  computeDocFingerprint,
  formatPageFingerprints,
} from '../../src/reconcile/fingerprint';
import { SyncRunner, executeSyncRun } from '../../src/runtime/sync-runner';

interface MockGraphState {
  isDbGraph: boolean;
  configPage: { id: number; uuid: string; title: string; rawConfig: unknown } | null;
  anchoredEntities: Array<Record<string, unknown>>;
  allPages: Array<Record<string, unknown>>;
  pageTagPairs: Array<[number, string]>;
  failOnPageTitle?: string;
  failOnInsertBatchBlock?: boolean;
}

function buildDefaultProvisionedConfig(): GraphSharedConfigV1 {
  const base = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
  const tags = { ...base.bindings.tags };
  for (const slot of PUBLIC_TAG_SLOTS) {
    tags[slot] = { mode: 'default', resolvedIdent: TAG_SPECS[slot].defaultIdent };
  }
  const props = { ...base.bindings.props };
  for (const slot of PUBLIC_PROP_SLOTS) {
    props[slot] = { mode: 'default', resolvedIdent: PROP_SPECS[slot].defaultIdent };
  }
  return {
    ...base,
    bindings: {
      ...base.bindings,
      tags,
      props,
    },
  };
}

function createMockRuntimeSdk(state: MockGraphState) {
  let nextEntityId = 1000;
  const uniqueProps = getUniqueDefaultPropSpecs(Object.values(PROP_SPECS));

  const propEntities: PageEntity[] = uniqueProps.map((spec, idx) => ({
    id: 100 + idx,
    uuid: `prop-uuid-${spec.defaultKey}`,
    ident: spec.defaultIdent,
    title: spec.defaultDisplayName,
    name: spec.defaultKey,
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
    ...tagEntities.map((t, idx) => {
      const slot = PUBLIC_TAG_SLOTS[idx];
      const extendsSlot = slot ? TAG_SPECS[slot].extendsSlot : null;
      return [
        {
          ':db/id': t.id,
          ':db/ident': t.ident,
          ':block/uuid': t.uuid,
          ':block/title': t.title,
          ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.tag }],
          ':logseq.property.class/extends': extendsSlot
            ? [{ ':db/ident': TAG_SPECS[extendsSlot].defaultIdent }]
            : [],
          ':logseq.property.class/properties': [],
        },
      ];
    }),
  ];

  const writeCalls: Array<{ method: string; args: unknown[] }> = [];

  const createPage = vi.fn(
    async (title: string, _props?: unknown, opts?: { customUUID?: string }) => {
      writeCalls.push({ method: 'createPage', args: [title, opts] });
      if (state.failOnPageTitle && title === state.failOnPageTitle) {
        throw new Error(`Simulated DB write failure for ${title} with Token rw_secret_abc123456789`);
      }
      const id = nextEntityId++;
      const uuid = opts?.customUUID ?? `page-uuid-${id}`;
      return { id, uuid, title, name: title } as unknown as PageEntity;
    },
  );

  const insertBlock = vi.fn(
    async (parent: unknown, content: string, opts?: { customUUID?: string }) => {
      writeCalls.push({ method: 'insertBlock', args: [parent, content, opts] });
      const id = nextEntityId++;
      const uuid = opts?.customUUID ?? `block-uuid-${id}`;
      return { id, uuid, title: content, content } as unknown as BlockEntity;
    },
  );

  const insertBatchBlock = vi.fn(async (parent: unknown, batch: unknown[]) => {
    writeCalls.push({ method: 'insertBatchBlock', args: [parent, batch] });
    if (state.failOnInsertBatchBlock) {
      throw new Error('Simulated batch failure with Token rw_secret_abc123456789');
    }
    const created: BlockEntity[] = [];
    const visit = (nodes: unknown[]): void => {
      for (const n of nodes) {
        const node = n as { content: string; children?: unknown[] };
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
  });

  const addBlockTag = vi.fn(async (target: unknown, tag: unknown) => {
    writeCalls.push({ method: 'addBlockTag', args: [target, tag] });
  });

  const upsertBlockProperty = vi.fn(
    async (target: unknown, key: string, value: unknown, opts?: unknown) => {
      writeCalls.push({ method: 'upsertBlockProperty', args: [target, key, value, opts] });
    },
  );

  const removeBlockProperty = vi.fn(async (target: unknown, key: string) => {
    writeCalls.push({ method: 'removeBlockProperty', args: [target, key] });
  });

  const updateBlock = vi.fn(async (target: unknown, content: string) => {
    writeCalls.push({ method: 'updateBlock', args: [target, content] });
  });

  const createJournalPage = vi.fn(async (date: string) => {
    writeCalls.push({ method: 'createJournalPage', args: [date] });
    const id = nextEntityId++;
    return { id, uuid: `journal-${date}`, title: date } as unknown as PageEntity;
  });

  const datascriptQuery = vi.fn(async (query: string) => {
    if (query.includes(INTERNAL_PROPS.config.ident) && !query.includes(INTERNAL_PROPS.sourceAnchors.ident)) {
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
  });

  const sdk = {
    App: {
      checkCurrentIsDbGraph: vi.fn(async () => state.isDbGraph),
      getCurrentGraph: vi.fn(async () => ({
        url: 'logseq_db_test',
        name: 'test',
        path: '/graphs/test',
      })),
    },
    DB: {
      datascriptQuery,
    },
    Editor: {
      getAllProperties: vi.fn(async () => propEntities),
      getAllTags: vi.fn(async () => tagEntities),
      createPage,
      insertBlock,
      insertBatchBlock,
      addBlockTag,
      upsertBlockProperty,
      removeBlockProperty,
      updateBlock,
      createJournalPage,
    },
  } as unknown as ILSPluginUser;

  return {
    sdk,
    writeCalls,
    spies: {
      createPage,
      insertBlock,
      upsertBlockProperty,
      datascriptQuery,
    },
  };
}

function makeRawDoc(overrides: Partial<RawReaderItem> & { id: string; title: string }): RawReaderItem {
  return {
    category: 'article',
    location: 'later',
    parent_id: null,
    author: 'Jane Doe',
    source_url: `https://example.com/${overrides.id}`,
    site_name: 'Example',
    summary: 'Summary text',
    published_date: null,
    saved_at: '2026-12-05T10:00:00.000Z',
    created_at: '2026-12-05T10:00:00.000Z',
    updated_at: '2026-12-05T10:05:00.000Z',
    url: `https://read.readwise.io/read/${overrides.id}`,
    notes: 'Document note text',
    tags: {},
    ...overrides,
  };
}

function makeLocalState(overrides: Partial<PerGraphLocalState> = {}): PerGraphLocalState {
  const base = createDefaultGraphLocalState('fresh_init');
  return {
    ...base,
    readwiseAccessToken: 'rw_secret_abc123456789',
    enabled: true,
    ...overrides,
  };
}

describe('runtime/sync-runner', () => {
  it('returns config_missing immediately with 0 DB writes and 0 Reader requests when config page is missing', async () => {
    const { sdk, writeCalls } = createMockRuntimeSdk({
      isDbGraph: true,
      configPage: null,
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
    });
    const listPage = vi.fn();

    const outcome = await executeSyncRun({
      sdk,
      readerClient: { listPage },
      localState: makeLocalState(),
      trigger: 'manual',
    });

    expect(outcome.kind).toBe('config_missing');
    expect(writeCalls).toHaveLength(0);
    expect(listPage).not.toHaveBeenCalled();
  });

  it('enforces single-flight lock so concurrent SyncRunner.run calls share one execution and supports cancel()', async () => {
    const config = buildDefaultProvisionedConfig();
    const { sdk } = createMockRuntimeSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: 'cfg-page-uuid',
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
    });

    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });

    const listPage = vi.fn(
      async (_token: string, _params?: ReaderListParams, signal?: AbortSignal): Promise<ReaderListPageResponse> => {
        markFetchStarted();
        await fetchGate;
        if (signal?.aborted) {
          const abortErr = new Error('aborted');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const runner = new SyncRunner();
    const p1 = runner.run({
      sdk,
      readerClient: { listPage },
      localState: makeLocalState({
        readwiseCursor: {
          lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
          lastAdmissionRuleHash: computeAdmissionRuleHash(config),
          pendingRetryDocIds: [],
          lastSuccessAt: '2026-12-05T09:00:00.000Z',
        },
      }),
      trigger: 'manual',
    });

    const p2 = runner.run({
      sdk,
      readerClient: { listPage },
      localState: makeLocalState(),
      trigger: 'poll',
    });

    expect(p1).toBe(p2);
    expect(runner.isRunning()).toBe(true);

    await fetchStarted;
    expect(runner.cancel()).toBe(true);
    releaseFetch();

    const outcome = await p1;
    expect(runner.isRunning()).toBe(false);
    expect(listPage).toHaveBeenCalledTimes(1);
    expect(outcome.kind).toBe('completed');
    if (outcome.kind === 'completed') {
      expect(outcome.report.status).toBe('cancelled');
      expect(outcome.nextCursor.lastUpdatedAfter).toBe('2026-12-05T09:00:00.000Z');
    }
  });

  it('isolates per-document failure: doc #2 fails without blocking #1/#3, enters pendingRetryDocIds, redacts token, and shares tempRefs for new Author', async () => {
    const config = buildDefaultProvisionedConfig();
    const { sdk, spies } = createMockRuntimeSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: 'cfg-page-uuid',
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
      failOnPageTitle: 'Doc Two',
    });

    const docs: RawReaderItem[] = [
      makeRawDoc({ id: 'doc-1', title: 'Doc One', author: 'Shared Author', updated_at: '2026-12-05T10:01:00.000Z' }),
      makeRawDoc({ id: 'doc-2', title: 'Doc Two', author: 'Other Author', updated_at: '2026-12-05T10:02:00.000Z' }),
      makeRawDoc({ id: 'doc-3', title: 'Doc Three', author: 'Shared Author', updated_at: '2026-12-05T10:03:00.000Z' }),
    ];

    const listPage = vi.fn(async (_token: string, params?: ReaderListParams): Promise<ReaderListPageResponse> => {
      if (params?.updatedAfter) {
        return { count: docs.length, nextPageCursor: null, results: docs };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const ruleHash = computeAdmissionRuleHash(config);
    const outcome = await executeSyncRun({
      sdk,
      readerClient: { listPage },
      localState: makeLocalState({
        readwiseCursor: {
          lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
          lastAdmissionRuleHash: ruleHash,
          pendingRetryDocIds: ['doc-1'],
          lastSuccessAt: '2026-12-05T09:00:00.000Z',
        },
      }),
      trigger: 'manual',
      now: () => Date.parse('2026-12-05T10:10:00.000Z'),
    });

    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed') {
      return;
    }

    expect(outcome.report.status).toBe('partial_failure');
    expect(outcome.report.docErrors).toHaveLength(1);
    expect(outcome.report.docErrors[0]?.remoteDocId).toBe('doc-2');
    expect(outcome.report.docErrors[0]?.message).not.toContain('rw_secret_abc123456789');
    expect(outcome.report.docErrors[0]?.message).toContain('[REDACTED]');

    expect(outcome.nextCursor.pendingRetryDocIds).toEqual(['doc-2']);
    expect(outcome.nextCursor.lastUpdatedAfter).toBe('2026-12-05T10:03:00.000Z');
    expect(outcome.nextCursor.lastAdmissionRuleHash).toBe(ruleHash);
    expect(outcome.nextCursor.lastSuccessAt).toBe('2026-12-05T10:10:00.000Z');

    const sharedAuthorCreates = spies.createPage.mock.calls.filter(
      (call) => call[0] === 'Shared Author',
    );
    expect(sharedAuthorCreates).toHaveLength(1);

    const refPageCreates = spies.createPage.mock.calls.map((call) => call[0]);
    expect(refPageCreates).toContain('Doc One');
    expect(refPageCreates).toContain('Doc Three');
  });

  it('triggers full rescan when cross-device admissionRuleHash changed', async () => {
    const config = buildDefaultProvisionedConfig();
    const { sdk } = createMockRuntimeSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: 'cfg-page-uuid',
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
    });

    const receivedParams: ReaderListParams[] = [];
    const listPage = vi.fn(async (_token: string, params: ReaderListParams = {}): Promise<ReaderListPageResponse> => {
      receivedParams.push(params);
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const outcome = await executeSyncRun({
      sdk,
      readerClient: { listPage },
      localState: makeLocalState({
        readwiseCursor: {
          lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
          lastAdmissionRuleHash: 'v1:old_hash_from_other_device',
          pendingRetryDocIds: [],
          lastSuccessAt: '2026-12-05T09:00:00.000Z',
        },
      }),
      trigger: 'poll',
      now: () => Date.parse('2026-12-05T10:30:00.000Z'),
    });

    expect(outcome.kind).toBe('completed');
    if (outcome.kind === 'completed') {
      expect(outcome.report.fullRescan).toBe(true);
      expect(outcome.nextCursor.lastAdmissionRuleHash).toBe(computeAdmissionRuleHash(config));
    }
    expect(receivedParams.every((p) => p.updatedAfter === undefined)).toBe(true);
    expect(receivedParams.some((p) => p.location === 'later')).toBe(true);
  });

  it('returns token_invalidated on HTTP 401 and keeps plugin enabled (failed report) on HTTP 403', async () => {
    const config = buildDefaultProvisionedConfig();
    const ruleHash = computeAdmissionRuleHash(config);
    const localState = makeLocalState({
      readwiseCursor: {
        lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
        lastAdmissionRuleHash: ruleHash,
        pendingRetryDocIds: [],
        lastSuccessAt: '2026-12-05T09:00:00.000Z',
      },
    });

    const { sdk: sdk401, writeCalls: writes401 } = createMockRuntimeSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: 'cfg-page-uuid',
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
    });

    const client401: Pick<ReaderHttpClient, 'listPage'> = {
      listPage: vi.fn(async () => {
        throw new ReaderAuthError('Rejected Token rw_secret_abc123456789 (HTTP 401)');
      }),
    };

    const outcome401 = await executeSyncRun({
      sdk: sdk401,
      readerClient: client401,
      localState,
      trigger: 'poll',
    });

    expect(outcome401.kind).toBe('token_invalidated');
    if (outcome401.kind === 'token_invalidated') {
      expect(outcome401.error.message).not.toContain('rw_secret_abc123456789');
    }
    expect(writes401).toHaveLength(0);

    const { sdk: sdk403, writeCalls: writes403 } = createMockRuntimeSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: 'cfg-page-uuid',
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
    });

    const client403: Pick<ReaderHttpClient, 'listPage'> = {
      listPage: vi.fn(async () => {
        throw new ReaderTransientError('Forbidden (HTTP 403)', { status: 403, code: 'READER_HTTP_403' });
      }),
    };

    const outcome403 = await executeSyncRun({
      sdk: sdk403,
      readerClient: client403,
      localState,
      trigger: 'poll',
    });

    expect(outcome403.kind).toBe('completed');
    if (outcome403.kind === 'completed') {
      expect(outcome403.report.status).toBe('failed');
      expect(outcome403.report.fatalError?.code).toBe('READER_HTTP_403');
      expect(outcome403.nextCursor).toEqual(localState.readwiseCursor);
    }
    expect(writes403).toHaveLength(0);
  });

  it('performs strictly 0 DB writes on No-op sync of an unchanged anchored document', async () => {
    const config = buildDefaultProvisionedConfig();
    const docMeta: RemoteDocumentMeta = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-noop',
      title: 'Already Synced Article',
      authors: ['Jane Doe'],
      sourceUrl: 'https://example.com/doc-noop',
      publication: 'Example',
      summary: 'Summary text',
      publishedDate: null,
      savedAt: '2026-12-05T10:00:00.000Z',
      tags: [],
      sourceItemUrl: 'https://read.readwise.io/read/doc-noop',
      location: 'later',
      category: 'article',
      updatedAt: '2026-12-05T10:05:00.000Z',
    };

    const docFp = formatPageFingerprints(
      new Map([['readwise-reader', computeDocFingerprint(docMeta, config.features)]]),
    );
    const docAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-noop');

    const { sdk, writeCalls } = createMockRuntimeSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: 'cfg-page-uuid',
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [
        {
          ':db/id': 501,
          ':block/uuid': 'ref-uuid-noop',
          ':block/title': 'User Renamed Title',
          ':block/tags': [
            { ':db/ident': BUILTIN_CLASS_IDENTS.page },
            { ':db/ident': TAG_SPECS.reference.defaultIdent },
          ],
          [INTERNAL_PROPS.sourceAnchors.ident]: [docAnchor],
          [INTERNAL_PROPS.syncFingerprint.ident]: docFp,
          [PROP_SPECS.title.defaultIdent]: docMeta.title,
          [PROP_SPECS.author.defaultIdent]: [{ ':db/id': 601 }],
          [PROP_SPECS.sourceUrl.defaultIdent]: docMeta.sourceUrl,
          [PROP_SPECS.publication.defaultIdent]: docMeta.publication,
          [PROP_SPECS.summary.defaultIdent]: docMeta.summary,
          [PROP_SPECS.savedAt.defaultIdent]: Date.parse(docMeta.savedAt!),
          [PROP_SPECS.docReaderUrl.defaultIdent]: docMeta.sourceItemUrl,
        },
      ],
      allPages: [
        {
          ':db/id': 501,
          ':block/uuid': 'ref-uuid-noop',
          ':block/title': 'User Renamed Title',
        },
        {
          ':db/id': 601,
          ':block/uuid': 'author-jane-uuid',
          ':block/title': 'Jane Doe',
        },
      ],
      pageTagPairs: [
        [501, BUILTIN_CLASS_IDENTS.page],
        [501, TAG_SPECS.reference.defaultIdent],
        [601, BUILTIN_CLASS_IDENTS.page],
      ],
    });

    const rawNoopDoc = makeRawDoc({
      id: 'doc-noop',
      title: 'Already Synced Article',
      notes: '',
    });

    const listPage = vi.fn(async (): Promise<ReaderListPageResponse> => ({
      count: 1,
      nextPageCursor: null,
      results: [rawNoopDoc],
    }));

    const outcome = await executeSyncRun({
      sdk,
      readerClient: { listPage },
      localState: makeLocalState({
        readwiseCursor: {
          lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
          lastAdmissionRuleHash: computeAdmissionRuleHash(config),
          pendingRetryDocIds: [],
          lastSuccessAt: '2026-12-05T09:00:00.000Z',
        },
      }),
      trigger: 'poll',
    });

    expect(outcome.kind).toBe('completed');
    if (outcome.kind === 'completed') {
      expect(outcome.report.status).toBe('success');
      expect(outcome.report.noOpDocs).toBe(1);
      expect(outcome.report.totalWriteCalls).toBe(0);
    }
    expect(writeCalls).toHaveLength(0);
  });

  it('logs doc mutation failure as valid redacted JSON string with uncollapsed detail.nodes and no leaked token', async () => {
    const config = buildDefaultProvisionedConfig();
    const { sdk } = createMockRuntimeSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: 'cfg-page-uuid',
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
      failOnInsertBatchBlock: true,
    });

    const parentDoc = makeRawDoc({
      id: 'doc-batch-fail',
      title: 'How To Take Smart Notes',
      notes: '',
    });
    const rawHighlights: RawReaderItem[] = Array.from({ length: 10 }, (_, idx) => ({
      id: `hl-batch-${idx + 1}`,
      category: 'highlight',
      location: null,
      parent_id: 'doc-batch-fail',
      content: `Highlight item ${idx + 1}`,
      notes: '',
      tags: {},
      url: `https://read.readwise.io/read/hl-batch-${idx + 1}`,
      created_at: `2026-12-05T10:00:${String(idx).padStart(2, '0')}.000Z`,
      updated_at: `2026-12-05T10:00:${String(idx).padStart(2, '0')}.000Z`,
    }));

    const listPage = vi.fn(
      async (_token: string, params?: ReaderListParams): Promise<ReaderListPageResponse> => {
        if (params?.updatedAfter) {
          return {
            count: 1 + rawHighlights.length,
            nextPageCursor: null,
            results: [parentDoc, ...rawHighlights],
          };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const outcome = await executeSyncRun({
        sdk,
        readerClient: { listPage },
        localState: makeLocalState({
          readwiseCursor: {
            lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
            lastAdmissionRuleHash: computeAdmissionRuleHash(config),
            pendingRetryDocIds: [],
            lastSuccessAt: '2026-12-05T09:00:00.000Z',
          },
        }),
        trigger: 'manual',
      });

      expect(outcome.kind).toBe('completed');
      const mutationLogCall = errorSpy.mock.calls.find(
        (call) => call[0] === '[logseq-folio] doc mutation failed',
      );
      expect(mutationLogCall).toBeDefined();
      expect(typeof mutationLogCall?.[1]).toBe('string');

      const jsonString = mutationLogCall?.[1] as string;
      expect(jsonString).not.toContain('rw_secret_abc123456789');
      expect(jsonString).toContain('[REDACTED]');

      const parsed = JSON.parse(jsonString) as {
        remoteDocId: string;
        title: string;
        step: string;
        detail: {
          nodeCount: number;
          nodes: Array<{ anchor: string; titlePreview: string }>;
        };
        message: string;
      };
      expect(parsed.remoteDocId).toBe('doc-batch-fail');
      expect(parsed.title).toBe('How To Take Smart Notes');
      expect(parsed.step).toBe('insert-batch-block(10 nodes)');
      expect(parsed.detail.nodeCount).toBe(10);
      expect(parsed.detail.nodes).toHaveLength(10);
      expect(parsed.detail.nodes[0]).toEqual({
        anchor: 'readwise-reader:highlight:hl-batch-1',
        titlePreview: 'Highlight item 1',
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('clears unadmitted or deleted pendingRetryDocIds and never regresses lastUpdatedAfter backward', async () => {
    const config = buildDefaultProvisionedConfig();
    const { sdk } = createMockRuntimeSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: 'cfg-page-uuid',
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
    });

    const listPage = vi.fn(
      async (_token: string, params?: ReaderListParams): Promise<ReaderListPageResponse> => {
        if (params?.updatedAfter) {
          return { count: 0, nextPageCursor: null, results: [] };
        }
        if (params?.id === 'doc-old-retry') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [
              makeRawDoc({
                id: 'doc-old-retry',
                title: 'Old Retried Article',
                notes: 'Still admitted',
                updated_at: '2025-01-01T00:00:00.000Z',
              }),
            ],
          };
        }
        if (params?.id === 'doc-deleted-retry') {
          return { count: 0, nextPageCursor: null, results: [] };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const outcome = await executeSyncRun({
      sdk,
      readerClient: { listPage },
      localState: makeLocalState({
        readwiseCursor: {
          lastUpdatedAfter: '2026-12-06T12:00:00.000Z',
          lastAdmissionRuleHash: computeAdmissionRuleHash(config),
          pendingRetryDocIds: ['doc-old-retry', 'doc-deleted-retry'],
          lastSuccessAt: '2026-12-06T12:00:00.000Z',
        },
      }),
      trigger: 'poll',
    });

    expect(outcome.kind).toBe('completed');
    if (outcome.kind === 'completed') {
      expect(outcome.report.status).toBe('success');
      expect(outcome.nextCursor.lastUpdatedAfter).toBe('2026-12-06T12:00:00.000Z');
      expect(outcome.nextCursor.pendingRetryDocIds).toEqual([]);
    }
  });

  it('allows Doc B sharing a new Author to succeed when Doc A fails before creating that Author node page', async () => {
    const config = buildDefaultProvisionedConfig();
    const { sdk } = createMockRuntimeSdk({
      isDbGraph: true,
      configPage: {
        id: 10,
        uuid: 'cfg-page-uuid',
        title: 'Logseq Folio Config',
        rawConfig: serializeGraphSharedConfig(config),
      },
      anchoredEntities: [],
      allPages: [],
      pageTagPairs: [],
      failOnPageTitle: 'Author One',
    });

    const listPage = vi.fn(
      async (_token: string, params?: ReaderListParams): Promise<ReaderListPageResponse> => {
        if (params?.updatedAfter) {
          return {
            count: 2,
            nextPageCursor: null,
            results: [
              makeRawDoc({
                id: 'doc-a',
                title: 'Doc A',
                author: ['Author One', 'Shared Author'],
                notes: 'Note A',
                updated_at: '2026-12-05T10:01:00.000Z',
              }),
              makeRawDoc({
                id: 'doc-b',
                title: 'Doc B',
                author: ['Shared Author'],
                notes: 'Note B',
                updated_at: '2026-12-05T10:02:00.000Z',
              }),
            ],
          };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const outcome = await executeSyncRun({
        sdk,
        readerClient: { listPage },
        localState: makeLocalState({
          readwiseCursor: {
            lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
            lastAdmissionRuleHash: computeAdmissionRuleHash(config),
            pendingRetryDocIds: [],
            lastSuccessAt: '2026-12-05T09:00:00.000Z',
          },
        }),
        trigger: 'manual',
      });

      expect(outcome.kind).toBe('completed');
      if (outcome.kind === 'completed') {
        expect(outcome.report.status).toBe('partial_failure');
        expect(outcome.report.docErrors.map((e) => e.remoteDocId)).toEqual(['doc-a']);
        expect(outcome.nextCursor.pendingRetryDocIds).toEqual(['doc-a']);
      }
    } finally {
      errorSpy.mockRestore();
    }
  });
});
