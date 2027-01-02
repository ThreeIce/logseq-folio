import type { BlockEntity, ILSPluginUser, PageEntity } from '@logseq/libs/dist/LSPlugin';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Option from 'effect/Option';
import { describe, expect, it, vi } from 'vitest';
import { LogseqSdk } from '../../src/logseq/logseq-sdk';
import { createReadwiseSourceAdapter } from '../../src/sources/readwise/adapter';
import { runEffectScoped } from '../helpers/effect-test';
import {
  computeAdmissionRuleHash,
  createDefaultGraphConfig,
  extractPropEnablement,
  serializeGraphSharedConfig,
  type GraphSharedConfigV3,
} from '../../src/config/graph-config';
import {
  createDefaultGraphLocalState,
  type PerGraphLocalState,
  type ReadwiseLocalState,
} from '../../src/config/local-config';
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
import type { GraphSnapshot, RemoteDocumentMeta } from '../../src/domain/types';
import { SOURCE_ERROR_CODES } from '../../src/i18n/descriptors';
import type { SupportedLocale } from '../../src/i18n/locale';
import type { ReadwiseSyncCatalogPayload } from '../../src/sources/readwise/catalog-driver';
import {
  makeReadwiseAuthError,
  makeReadwiseTransientError,
  type SourceError,
} from '../../src/sources/readwise/errors';
import type {
  RawReaderItem,
  ReaderHttpClient,
  ReaderListPageResponse,
  ReaderListParams,
} from '../../src/sources/readwise/http-client';

function mockListPage(
  fn: (
    token: string,
    params?: ReaderListParams,
    signal?: AbortSignal,
  ) => Promise<ReaderListPageResponse> | ReaderListPageResponse,
) {
  return vi.fn((token: string, params?: ReaderListParams) =>
    Effect.tryPromise({
      try: (signal) => Promise.resolve(fn(token, params, signal)),
      catch: (error): SourceError =>
        error && typeof error === 'object' && '_tag' in error
          ? (error as SourceError)
          : makeReadwiseTransientError(error instanceof Error ? error.message : String(error)),
    }),
  );
}
import {
  computeDocFingerprint,
  formatPageFingerprints,
} from '../../src/reconcile/fingerprint';
import {
  executeSyncRun as executeSyncRunEffect,
  type ExecuteSyncRunParams,
  type SyncExecutionOutcome,
} from '../../src/runtime/sync-runner';
import { makeWriteLane, type SyncControl } from '../../src/runtime/write-lane';
import {
  collectActiveBoundPropIdents,
  extractLocalSyncEvidence,
} from '../../src/runtime/write-session';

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

function executeSyncRun(params: {
  readonly sdk: ILSPluginUser;
  readonly readerClient: Pick<ReaderHttpClient, 'listPage'>;
  readonly localState: PerGraphLocalState;
  readonly trigger: ExecuteSyncRunParams['trigger'];
  readonly locale?: SupportedLocale;
  readonly runId?: string;
  readonly control?: SyncControl;
  readonly now?: () => number;
  readonly onProgress?: ExecuteSyncRunParams['onProgress'];
}): Promise<SyncExecutionOutcome> {
  const sourceAdapter = createReadwiseSourceAdapter({
    verifyAuth: () => Effect.succeed(true),
    listPage: params.readerClient.listPage,
  });
  const baseEffect = executeSyncRunEffect({
    sourceAdapter,
    localState: params.localState,
    trigger: params.trigger,
    ...(params.locale !== undefined ? { locale: params.locale } : {}),
    runId: params.runId,
    control: params.control,
    onProgress: params.onProgress,
  }).pipe(Effect.provide(LogseqSdk.layer(params.sdk)));
  const provided = params.now
    ? Effect.provideService(baseEffect, Clock.Clock, makeClockFromNow(params.now))
    : baseEffect;
  return Effect.runPromise(provided);
}

interface MockGraphState {
  isDbGraph: boolean;
  configPage: { id: number; uuid: string; title: string; rawConfig: unknown } | null;
  anchoredEntities: Array<Record<string, unknown>>;
  allPages: Array<Record<string, unknown>>;
  pageTagPairs: Array<[number, string]>;
  failOnPageTitle?: string;
  failOnInsertBatchBlock?: boolean;
  omitProps?: readonly string[];
}

function buildDefaultProvisionedConfig(): GraphSharedConfigV3 {
  const base = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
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
    bindings: {
      ...base.bindings,
      tags,
      props,
    },
  };
}

function createMockRuntimeSdk(state: MockGraphState) {
  let nextEntityId = 1000;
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

function makeLocalState(overrides: Partial<ReadwiseLocalState> = {}): PerGraphLocalState {
  const base = createDefaultGraphLocalState();
  return {
    sources: {
      ...base.sources,
      'readwise-reader': {
        ...base.sources['readwise-reader'],
        accessToken: 'rw_secret_abc123456789',
        enabled: true,
        ...overrides,
      },
    },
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

  it('aborts network fetch immediately when cancelled via WriteLane', async () => {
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

    const listPage = mockListPage(
      async (
        _token: string,
        _params?: ReaderListParams,
        signal?: AbortSignal,
      ): Promise<ReaderListPageResponse> => {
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

    const sourceAdapter = createReadwiseSourceAdapter({
      verifyAuth: () => Effect.succeed(true),
      listPage,
    });

    await runEffectScoped(
      Effect.gen(function* () {
        const lane = yield* makeWriteLane();
        let capturedOutcome: SyncExecutionOutcome | null = null;
        const syncFiber = yield* Effect.forkChild(
          lane
            .runSync('readwise-reader', 'sync-cancel', 'manual', (control) =>
              Effect.gen(function* () {
                capturedOutcome = yield* executeSyncRunEffect({
                  sourceAdapter,
                  localState: makeLocalState({
                    cursor: {
          kind: 'readwise-reader',
                      lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
                      lastAdmissionRuleHash: computeAdmissionRuleHash('readwise-reader', config),
                      pendingRetryDocIds: [],
                      lastSuccessAt: '2026-12-05T09:00:00.000Z',
                    },
                  }),
                  trigger: 'manual',
                  control,
                });
                return capturedOutcome.kind === 'completed' && capturedOutcome.preempted
                  ? ('preempted' as const)
                  : ('cancelled' as const);
              }),
            )
            .pipe(Effect.provide(LogseqSdk.layer(sdk))),
        );

        yield* Effect.yieldNow;
        const coalesced = yield* lane.runSync('readwise-reader', 'sync-dup', 'poll', () =>
          Effect.succeed('completed' as const),
        );
        expect(coalesced).toBe('coalesced');

        yield* Effect.promise(() => fetchStarted);
        expect(yield* lane.cancelActiveSync('readwise-reader', 'user')).toBe(true);
        releaseFetch();

        const settlement = yield* Fiber.join(syncFiber);
        expect(settlement).toBe('cancelled');
        expect(listPage).toHaveBeenCalledTimes(1);
        expect(capturedOutcome).not.toBeNull();
        const outcome = capturedOutcome!;
        expect(outcome.kind).toBe('completed');
        if (outcome.kind === 'completed' && outcome.nextCursor.kind === 'readwise-reader') {
          expect(outcome.report.status).toBe('cancelled');
          expect(outcome.preempted).toBe(false);
          expect(outcome.catalogIngest).toBeUndefined();
          expect(outcome.nextCursor.lastUpdatedAfter).toBe('2026-12-05T09:00:00.000Z');
        }
      }),
    );
  });

  it('preempts at document boundary: finishes active doc atomically through commit-fingerprint, skips next doc, preserves cursor, and returns catalogIngest', async () => {
    const config = buildDefaultProvisionedConfig();
    const ruleHash = computeAdmissionRuleHash('readwise-reader', config);
    const { sdk, writeCalls } = createMockRuntimeSdk({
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

    const docs: RawReaderItem[] = [
      makeRawDoc({
        id: 'doc-1',
        title: 'Doc One',
        notes: 'Note 1',
        updated_at: '2026-12-05T10:01:00.000Z',
      }),
      makeRawDoc({
        id: 'doc-2',
        title: 'Doc Two',
        notes: 'Note 2',
        updated_at: '2026-12-05T10:02:00.000Z',
      }),
    ];

    const listPage = mockListPage(
      async (_token: string, params?: ReaderListParams): Promise<ReaderListPageResponse> => {
        if (params?.updatedAfter) {
          return { count: docs.length, nextPageCursor: null, results: docs };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    let abortReason: 'preempted_by_import' | null = null;
    const control: SyncControl = {
      runInterruptiblePhase: (effect) => Effect.map(effect, Option.some),
      shouldStopBeforeNextDoc: Effect.sync(() => abortReason !== null),
      getAbortReason: Effect.sync(() => abortReason),
    };

    const origCreatePage = sdk.Editor.createPage;
    sdk.Editor.createPage = vi.fn(async (title: string, props?: unknown, opts?: unknown) => {
      const created = await origCreatePage(title, props as never, opts as never);
      if (title === 'Doc One') {
        abortReason = 'preempted_by_import';
      }
      return created;
    }) as typeof sdk.Editor.createPage;

    const outcome = await executeSyncRun({
      sdk,
      readerClient: { listPage },
      localState: makeLocalState({
        cursor: {
          kind: 'readwise-reader',
          lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
          lastAdmissionRuleHash: ruleHash,
          pendingRetryDocIds: ['doc-1', 'doc-keep'],
          lastSuccessAt: '2026-12-05T09:00:00.000Z',
        },
      }),
      trigger: 'poll',
      control,
      now: () => Date.parse('2026-12-05T10:15:00.000Z'),
    });

    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed' || outcome.nextCursor.kind !== 'readwise-reader') {
      return;
    }

    expect(outcome.preempted).toBe(true);
    expect(outcome.report.status).toBe('cancelled');
    expect(outcome.nextCursor.lastUpdatedAfter).toBe('2026-12-05T09:00:00.000Z');
    expect(outcome.nextCursor.lastAdmissionRuleHash).toBe(ruleHash);
    expect(outcome.nextCursor.pendingRetryDocIds).toEqual(['doc-keep']);

    const createdTitles = writeCalls
      .filter((c) => c.method === 'createPage')
      .map((c) => c.args[0]);
    expect(createdTitles).toContain('Doc One');
    expect(createdTitles).not.toContain('Doc Two');

    const fingerprintCommits = writeCalls.filter(
      (c) => c.method === 'upsertBlockProperty' && c.args[1] === INTERNAL_PROPS.syncFingerprint.ident,
    );
    expect(fingerprintCommits.length).toBeGreaterThanOrEqual(1);

    expect(outcome.catalogIngest).toBeDefined();
    const catalogPayload = outcome.catalogIngest?.payload as ReadwiseSyncCatalogPayload | undefined;
    expect(catalogPayload?.catalogCoverage).toBe('incremental');
    expect(catalogPayload?.rawItems.map((i) => i.id)).toEqual(
      expect.arrayContaining(['doc-1', 'doc-2']),
    );
    expect(outcome.catalogIngest?.updatedAfterUsed).toBe('2026-12-05T08:59:00.000Z');
    expect(outcome.catalogIngest?.includePureFeed).toBe(false);
  });

  it('completes normally with preempted=false when preemption arrives during the final document', async () => {
    const config = buildDefaultProvisionedConfig();
    const ruleHash = computeAdmissionRuleHash('readwise-reader', config);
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

    const docs: RawReaderItem[] = [
      makeRawDoc({
        id: 'doc-only',
        title: 'Only Doc',
        notes: 'Note',
        updated_at: '2026-12-05T10:05:00.000Z',
      }),
    ];

    const listPage = mockListPage(
      async (_token: string, params?: ReaderListParams): Promise<ReaderListPageResponse> => {
        if (params?.updatedAfter) {
          return { count: 1, nextPageCursor: null, results: docs };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    let abortReason: 'preempted_by_import' | null = null;
    const control: SyncControl = {
      runInterruptiblePhase: (effect) => Effect.map(effect, Option.some),
      shouldStopBeforeNextDoc: Effect.sync(() => abortReason !== null),
      getAbortReason: Effect.sync(() => abortReason),
    };

    const origCreatePage = sdk.Editor.createPage;
    sdk.Editor.createPage = vi.fn(async (title: string, props?: unknown, opts?: unknown) => {
      const created = await origCreatePage(title, props as never, opts as never);
      if (title === 'Only Doc') {
        abortReason = 'preempted_by_import';
      }
      return created;
    }) as typeof sdk.Editor.createPage;

    const outcome = await executeSyncRun({
      sdk,
      readerClient: { listPage },
      localState: makeLocalState({
        cursor: {
          kind: 'readwise-reader',
          lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
          lastAdmissionRuleHash: ruleHash,
          pendingRetryDocIds: [],
          lastSuccessAt: '2026-12-05T09:00:00.000Z',
        },
      }),
      trigger: 'poll',
      control,
    });

    expect(outcome.kind).toBe('completed');
    if (outcome.kind === 'completed' && outcome.nextCursor.kind === 'readwise-reader') {
      expect(outcome.preempted).toBe(false);
      expect(outcome.report.status).toBe('success');
      expect(outcome.nextCursor.lastUpdatedAfter).toBe('2026-12-05T10:05:00.000Z');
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

    const listPage = mockListPage(async (_token: string, params?: ReaderListParams): Promise<ReaderListPageResponse> => {
      if (params?.updatedAfter) {
        return { count: docs.length, nextPageCursor: null, results: docs };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const ruleHash = computeAdmissionRuleHash('readwise-reader', config);
    const outcome = await executeSyncRun({
      sdk,
      readerClient: { listPage },
      localState: makeLocalState({
        cursor: {
          kind: 'readwise-reader',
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
    if (outcome.kind !== 'completed' || outcome.nextCursor.kind !== 'readwise-reader') {
      return;
    }

    expect(outcome.report.status).toBe('partial_failure');
    expect(outcome.report.docErrors).toHaveLength(1);
    expect(outcome.report.docErrors[0]?.remoteDocId).toBe('doc-2');
    expect(outcome.report.docErrors[0]?.rawMessage).not.toContain('rw_secret_abc123456789');
    expect(outcome.report.docErrors[0]?.rawMessage).toContain('[REDACTED]');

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
    const listPage = mockListPage(async (_token: string, params: ReaderListParams = {}): Promise<ReaderListPageResponse> => {
      receivedParams.push(params);
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const outcome = await executeSyncRun({
      sdk,
      readerClient: { listPage },
      localState: makeLocalState({
        cursor: {
          kind: 'readwise-reader',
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
      expect(outcome.nextCursor.lastAdmissionRuleHash).toBe(computeAdmissionRuleHash('readwise-reader', config));
    }
    expect(receivedParams.every((p) => p.updatedAfter === undefined)).toBe(true);
    expect(receivedParams.some((p) => p.location === 'later')).toBe(true);
  });

  it('returns token_invalidated on HTTP 401 and keeps plugin enabled (failed report) on HTTP 403', async () => {
    const config = buildDefaultProvisionedConfig();
    const ruleHash = computeAdmissionRuleHash('readwise-reader', config);
    const localState = makeLocalState({
      cursor: {
          kind: 'readwise-reader',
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
      listPage: mockListPage(async () => {
        throw makeReadwiseAuthError('Rejected Token rw_secret_abc123456789 (HTTP 401)');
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
      expect(outcome401.sourceId).toBe('readwise-reader');
      expect(outcome401.error.descriptor).toEqual({ kind: 'token_invalid' });
      expect(outcome401.error.rawDetail).not.toContain('rw_secret_abc123456789');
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
      listPage: mockListPage(async () => {
        throw makeReadwiseTransientError('Forbidden (HTTP 403)', { status: 403, code: 'READER_HTTP_403' });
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
      expect(outcome403.nextCursor).toEqual(localState.sources['readwise-reader'].cursor);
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
      new Map([['readwise-reader', computeDocFingerprint(docMeta, extractPropEnablement(config))]]),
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
          [INTERNAL_PROPS.syncBaseline.ident]: JSON.stringify({
            v: 1,
            sources: {
              'readwise-reader': {
                [DEFAULT_PROP_TARGETS.author.ident]: ['author-jane-uuid'],
                [DEFAULT_PROP_TARGETS['folio-sources'].ident]: ['Readwise'],
              },
            },
          }),
          [DEFAULT_PROP_TARGETS.title.ident]: docMeta.title,
          [DEFAULT_PROP_TARGETS.author.ident]: [{ ':db/id': 601 }],
          [DEFAULT_PROP_TARGETS['source-url'].ident]: docMeta.sourceUrl,
          [DEFAULT_PROP_TARGETS.publication.ident]: docMeta.publication,
          [DEFAULT_PROP_TARGETS.summary.ident]: docMeta.summary,
          [DEFAULT_PROP_TARGETS['saved-at'].ident]: Date.parse(docMeta.savedAt!),
          [DEFAULT_PROP_TARGETS['folio-sources'].ident]: ['Readwise'],
          [DEFAULT_PROP_TARGETS['reader-url'].ident]: docMeta.sourceItemUrl,
        },
        {
          ':db/id': 502,
          ':block/uuid': 'hl-uuid-noop',
          ':block/title': 'Existing highlight',
          ':block/page': { ':db/id': 501 },
          ':block/parent': { ':db/id': 501 },
          [INTERNAL_PROPS.sourceAnchors.ident]: [
            makeAnchorKey('readwise-reader', 'highlight', 'hl-noop-1'),
          ],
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

    const listPage = mockListPage(async (): Promise<ReaderListPageResponse> => ({
      count: 1,
      nextPageCursor: null,
      results: [rawNoopDoc],
    }));

    const outcome = await executeSyncRun({
      sdk,
      readerClient: { listPage },
      localState: makeLocalState({
        cursor: {
          kind: 'readwise-reader',
          lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
          lastAdmissionRuleHash: computeAdmissionRuleHash('readwise-reader', config),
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

    const listPage = mockListPage(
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
          cursor: {
          kind: 'readwise-reader',
            lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
            lastAdmissionRuleHash: computeAdmissionRuleHash('readwise-reader', config),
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

    const listPage = mockListPage(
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
        cursor: {
          kind: 'readwise-reader',
          lastUpdatedAfter: '2026-12-06T12:00:00.000Z',
          lastAdmissionRuleHash: computeAdmissionRuleHash('readwise-reader', config),
          pendingRetryDocIds: ['doc-old-retry', 'doc-deleted-retry'],
          lastSuccessAt: '2026-12-06T12:00:00.000Z',
        },
      }),
      trigger: 'poll',
    });

    expect(outcome.kind).toBe('completed');
    if (outcome.kind === 'completed' && outcome.nextCursor.kind === 'readwise-reader') {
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

    const listPage = mockListPage(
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
          cursor: {
          kind: 'readwise-reader',
            lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
            lastAdmissionRuleHash: computeAdmissionRuleHash('readwise-reader', config),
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

  it('extractLocalSyncEvidence derives anchoredDocIds and anchoredHighlightDocIds from snapshot pages and highlight blocks', () => {
    const docWithHlAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-with-hl');
    const docNoteOnlyAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-note-only');
    const docManualAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-manual');
    const hlAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl-1');
    const docNoteBlockAnchor = makeAnchorKey('readwise-reader', 'doc-note', 'doc-note-only');
    const hlNoteAnchor = makeAnchorKey('readwise-reader', 'highlight-note', 'hl-1');

    const snapshot: GraphSnapshot = {
      schema: { propertiesByIdent: new Map(), tagsByIdent: new Map() },
      configPage: null,
      pagesBySourceAnchor: new Map([
        [
          docWithHlAnchor,
          {
            entityId: 101,
            uuid: 'p-101',
            title: 'Highlighted Page',
            sourceAnchors: [docWithHlAnchor],
            tagIdents: [],
            syncFingerprint: null,
            publicProps: new Map(),
          },
        ],
        [
          docNoteOnlyAnchor,
          {
            entityId: 102,
            uuid: 'p-102',
            title: 'Note Only Page',
            sourceAnchors: [docNoteOnlyAnchor],
            tagIdents: [],
            syncFingerprint: null,
            publicProps: new Map(),
          },
        ],
        [
          docManualAnchor,
          {
            entityId: 103,
            uuid: 'p-103',
            title: 'Manually Imported Page',
            sourceAnchors: [docManualAnchor],
            tagIdents: [],
            syncFingerprint: null,
            publicProps: new Map(),
          },
        ],
      ]),
      managedBlocksBySourceAnchor: new Map([
        [
          hlAnchor,
          {
            entityId: 201,
            uuid: 'b-201',
            pageEntityId: 101,
            parentEntityId: 101,
            title: 'Quote',
            sourceAnchors: [hlAnchor],
            tagIdents: [],
            syncFingerprint: null,
            publicProps: new Map(),
          },
        ],
        [
          docNoteBlockAnchor,
          {
            entityId: 202,
            uuid: 'b-202',
            pageEntityId: 102,
            parentEntityId: 102,
            title: 'Document Note',
            sourceAnchors: [docNoteBlockAnchor],
            tagIdents: [],
            syncFingerprint: null,
            publicProps: new Map(),
          },
        ],
        [
          hlNoteAnchor,
          {
            entityId: 203,
            uuid: 'b-203',
            pageEntityId: 103,
            parentEntityId: 103,
            title: 'Orphan Highlight Note',
            sourceAnchors: [hlNoteAnchor],
            tagIdents: [],
            syncFingerprint: null,
            publicProps: new Map(),
          },
        ],
      ]),
      containersByPageAndRole: new Map(),
      allPages: [],
      pagesByLowerTitle: new Map(),
      pagesByLowerAlias: new Map(),
    };

    const evidence = extractLocalSyncEvidence(snapshot, 'readwise-reader');
    expect(Array.from(evidence.anchoredDocIds).sort()).toEqual([
      'doc-manual',
      'doc-note-only',
      'doc-with-hl',
    ]);
    expect(Array.from(evidence.anchoredHighlightDocIds)).toEqual(['doc-with-hl']);
  });

  it('skips disabled tags and properties during batch Sync while still writing enabled properties', async () => {
    const base = buildDefaultProvisionedConfig();
    const config: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        tags: {
          ...base.bindings.tags,
          reference: { enabled: false, target: { mode: 'default' } },
          highlight: { enabled: false, target: { mode: 'default' } },
        },
        sourceTags: {
          ...base.bindings.sourceTags,
          'readwise-reader': {
            ...base.bindings.sourceTags['readwise-reader'],
            reference: { enabled: false, target: { mode: 'shared' } },
            highlight: { enabled: false, target: { mode: 'shared' } },
          },
        },
        props: {
          ...base.bindings.props,
          summary: { enabled: false, target: { mode: 'default', defaultKey: 'summary' } },
          readerUrl: { enabled: false, target: { mode: 'default', defaultKey: 'reader-url' } },
        },
      },
    };

    const { sdk, writeCalls } = createMockRuntimeSdk({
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

    const listPage = mockListPage(async (_token: string, params?: ReaderListParams): Promise<ReaderListPageResponse> => {
      if (params?.location === 'later') {
        return {
          count: 2,
          nextPageCursor: null,
          results: [
            makeRawDoc({ id: 'doc-disabled-test', title: 'Disabled Tag & Prop Sync', summary: 'Should skip' }),
            {
              id: 'hl-disabled-test',
              category: 'highlight',
              parent_id: 'doc-disabled-test',
              content: 'Highlight quote',
              notes: '',
              tags: {},
              url: 'https://read.readwise.io/read/hl-disabled-test',
              location_offset: 10,
              created_at: '2026-12-05T10:00:00.000Z',
              updated_at: '2026-12-05T10:05:00.000Z',
            },
          ],
        };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const outcome = await executeSyncRun({
      sdk,
      readerClient: { listPage },
      localState: makeLocalState(),
      trigger: 'manual',
    });

    expect(outcome.kind).toBe('completed');
    if (outcome.kind === 'completed') {
      expect(outcome.report.status).toBe('success');
      expect(outcome.report.createdPages).toBe(2);
    }

    const addTagCalls = writeCalls.filter((c) => c.method === 'addBlockTag');
    expect(addTagCalls.map((c) => c.args[1])).toEqual(['tag-uuid-documentNote']);

    const upsertedPropWrites = writeCalls.filter((c) => c.method === 'upsertBlockProperty');
    const upsertedPropKeys = upsertedPropWrites.map((c) => c.args[1]);
    expect(upsertedPropKeys).toContain(DEFAULT_PROP_TARGETS.title.ident);
    expect(upsertedPropKeys).not.toContain(DEFAULT_PROP_TARGETS.summary.ident);
    const readerUrlWrites = upsertedPropWrites.filter(
      (c) => c.args[1] === DEFAULT_PROP_TARGETS['reader-url'].ident,
    );
    expect(readerUrlWrites).toHaveLength(0);
  });

  it('rejects duplicate page with 0 writes, records DUPLICATE_SOURCE_ANCHOR and pendingRetryDocIds, and isolates healthy docs', async () => {
    const config = buildDefaultProvisionedConfig();
    const ruleHash = computeAdmissionRuleHash('readwise-reader', config);
    const dupDocAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-dup');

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
          ':block/uuid': 'dup-page-uuid-1',
          ':block/title': 'Duplicate Page Copy A rw_secret_abc123456789',
          ':block/created-at': 1000,
          ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.page }],
          [INTERNAL_PROPS.sourceAnchors.ident]: [dupDocAnchor],
        },
        {
          ':db/id': 502,
          ':block/uuid': 'dup-page-uuid-2',
          ':block/title': 'Duplicate Page Copy B',
          ':block/created-at': 2000,
          ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.page }],
          [INTERNAL_PROPS.sourceAnchors.ident]: [dupDocAnchor],
        },
      ],
      allPages: [
        { ':db/id': 501, ':block/uuid': 'dup-page-uuid-1', ':block/title': 'Duplicate Page Copy A rw_secret_abc123456789' },
        { ':db/id': 502, ':block/uuid': 'dup-page-uuid-2', ':block/title': 'Duplicate Page Copy B' },
      ],
      pageTagPairs: [
        [501, BUILTIN_CLASS_IDENTS.page],
        [502, BUILTIN_CLASS_IDENTS.page],
      ],
    });

    const docs: RawReaderItem[] = [
      makeRawDoc({
        id: 'doc-dup',
        title: 'Duplicate Doc rw_secret_abc123456789',
        notes: 'Should not write',
        updated_at: '2026-12-05T10:01:00.000Z',
      }),
      makeRawDoc({
        id: 'doc-healthy',
        title: 'Healthy Doc',
        notes: 'Healthy note',
        updated_at: '2026-12-05T10:02:00.000Z',
      }),
    ];

    const listPage = mockListPage(async (_token: string, params?: ReaderListParams): Promise<ReaderListPageResponse> => {
      if (params?.updatedAfter) {
        return { count: docs.length, nextPageCursor: null, results: docs };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const outcome = await executeSyncRun({
      sdk,
      readerClient: { listPage },
      localState: makeLocalState({
        cursor: {
          kind: 'readwise-reader',
          lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
          lastAdmissionRuleHash: ruleHash,
          pendingRetryDocIds: [],
          lastSuccessAt: '2026-12-05T09:00:00.000Z',
        },
      }),
      trigger: 'manual',
      locale: 'en',
      now: () => Date.parse('2026-12-05T10:10:00.000Z'),
    });

    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed' || outcome.nextCursor.kind !== 'readwise-reader') {
      return;
    }

    expect(outcome.report.status).toBe('partial_failure');
    expect(outcome.report.docErrors).toHaveLength(1);
    expect(outcome.report.docErrors[0]?.code).toBe(SOURCE_ERROR_CODES.duplicateSourceAnchor);
    expect(outcome.report.docErrors[0]?.remoteDocId).toBe('doc-dup');
    expect(outcome.report.docErrors[0]?.title).toContain('[REDACTED]');
    expect(outcome.report.docErrors[0]?.title).not.toContain('rw_secret_abc123456789');
    expect(outcome.report.docErrors[0]?.rawMessage).toContain('2 duplicate pages');
    expect(outcome.nextCursor.pendingRetryDocIds).toEqual(['doc-dup']);
    expect(outcome.nextCursor.lastUpdatedAfter).toBe('2026-12-05T10:02:00.000Z');

    expect(outcome.report.duplicateConflicts).toHaveLength(1);
    const conflict = outcome.report.duplicateConflicts?.[0];
    expect(conflict?.kind).toBe('page');
    expect(conflict?.key).toBe(dupDocAnchor);
    expect(conflict?.touchedInRun).toBe(true);
    expect(conflict?.docTitle).not.toContain('rw_secret_abc123456789');
    expect(conflict?.copies.map((c) => c.uuid)).toEqual(['dup-page-uuid-1', 'dup-page-uuid-2']);
    expect(conflict?.copies[0]?.title).toContain('[REDACTED]');

    const touchedDupTargets = writeCalls.filter((call) =>
      call.args.some(
        (arg) => arg === 'dup-page-uuid-1' || arg === 'dup-page-uuid-2' || arg === 501 || arg === 502,
      ),
    );
    expect(touchedDupTargets).toHaveLength(0);
    expect(writeCalls.some((c) => c.method === 'createPage' && c.args[0] === 'Healthy Doc')).toBe(
      true,
    );
  });

  it('skips duplicate block and container while updating rest of page and surfaces untouched full-graph duplicates', async () => {
    const config = buildDefaultProvisionedConfig();
    const ruleHash = computeAdmissionRuleHash('readwise-reader', config);
    const activeDocAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-active');
    const dupHlAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl-dup');
    const healthyHlAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl-ok');
    const untouchedPageAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-untouched');
    const untouchedBlockAnchor = makeAnchorKey('readwise-reader', 'doc-note', 'note-untouched');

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
          ':db/id': 600,
          ':block/uuid': 'active-page-uuid',
          ':block/title': 'Active Page',
          ':block/created-at': 1000,
          ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.page }],
          [INTERNAL_PROPS.sourceAnchors.ident]: [activeDocAnchor],
        },
        {
          ':db/id': 601,
          ':block/uuid': 'container-hl-1',
          ':block/title': 'Highlights',
          ':block/created-at': 1010,
          ':block/page': { ':db/id': 600 },
          ':block/parent': { ':db/id': 600 },
          [INTERNAL_PROPS.containerRole.ident]: CONTAINER_ROLES.highlights,
        },
        {
          ':db/id': 602,
          ':block/uuid': 'container-hl-2',
          ':block/title': 'Highlights Copy',
          ':block/created-at': 1020,
          ':block/page': { ':db/id': 600 },
          ':block/parent': { ':db/id': 600 },
          [INTERNAL_PROPS.containerRole.ident]: CONTAINER_ROLES.highlights,
        },
        {
          ':db/id': 610,
          ':block/uuid': 'hl-dup-uuid-1',
          ':block/title': 'Old Dup Highlight A',
          ':block/created-at': 1030,
          ':block/page': { ':db/id': 600 },
          ':block/parent': { ':db/id': 601 },
          [INTERNAL_PROPS.sourceAnchors.ident]: [dupHlAnchor],
        },
        {
          ':db/id': 611,
          ':block/uuid': 'hl-dup-uuid-2',
          ':block/title': 'Old Dup Highlight B',
          ':block/created-at': 1040,
          ':block/page': { ':db/id': 600 },
          ':block/parent': { ':db/id': 602 },
          [INTERNAL_PROPS.sourceAnchors.ident]: [dupHlAnchor],
        },
        {
          ':db/id': 612,
          ':block/uuid': 'hl-ok-uuid',
          ':block/title': 'Old Healthy Highlight',
          ':block/created-at': 1050,
          ':block/page': { ':db/id': 600 },
          ':block/parent': { ':db/id': 601 },
          [INTERNAL_PROPS.sourceAnchors.ident]: [healthyHlAnchor],
        },
        {
          ':db/id': 701,
          ':block/uuid': 'untouched-page-1',
          ':block/title': 'Untouched Page A',
          ':block/created-at': 1000,
          ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.page }],
          [INTERNAL_PROPS.sourceAnchors.ident]: [untouchedPageAnchor],
        },
        {
          ':db/id': 702,
          ':block/uuid': 'untouched-page-2',
          ':block/title': 'Untouched Page B',
          ':block/created-at': 2000,
          ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.page }],
          [INTERNAL_PROPS.sourceAnchors.ident]: [untouchedPageAnchor],
        },
        {
          ':db/id': 710,
          ':block/uuid': 'untouched-block-1',
          ':block/title': 'Untouched Note Copy A',
          ':block/created-at': 1000,
          ':block/page': { ':db/id': 701 },
          ':block/parent': { ':db/id': 701 },
          [INTERNAL_PROPS.sourceAnchors.ident]: [untouchedBlockAnchor],
        },
        {
          ':db/id': 711,
          ':block/uuid': 'untouched-block-2',
          ':block/title': 'Untouched Note Copy B',
          ':block/created-at': 2000,
          ':block/page': { ':db/id': 701 },
          ':block/parent': { ':db/id': 701 },
          [INTERNAL_PROPS.sourceAnchors.ident]: [untouchedBlockAnchor],
        },
      ],
      allPages: [
        { ':db/id': 600, ':block/uuid': 'active-page-uuid', ':block/title': 'Active Page' },
        { ':db/id': 701, ':block/uuid': 'untouched-page-1', ':block/title': 'Untouched Page A' },
        { ':db/id': 702, ':block/uuid': 'untouched-page-2', ':block/title': 'Untouched Page B' },
      ],
      pageTagPairs: [
        [600, BUILTIN_CLASS_IDENTS.page],
        [701, BUILTIN_CLASS_IDENTS.page],
        [702, BUILTIN_CLASS_IDENTS.page],
      ],
    });

    const listPage = mockListPage(async (_token: string, params?: ReaderListParams): Promise<ReaderListPageResponse> => {
      if (params?.updatedAfter) {
        return {
          count: 4,
          nextPageCursor: null,
          results: [
            makeRawDoc({
              id: 'doc-active',
              title: 'Active Page Updated',
              summary: 'Updated summary',
              notes: '',
              updated_at: '2026-12-05T10:05:00.000Z',
            }),
            {
              id: 'hl-dup',
              category: 'highlight',
              parent_id: 'doc-active',
              content: 'Updated Dup Highlight',
              notes: '',
              tags: {},
              url: 'https://read.readwise.io/read/hl-dup',
              location_offset: 10,
              created_at: '2026-12-05T10:00:00.000Z',
              updated_at: '2026-12-05T10:05:00.000Z',
            },
            {
              id: 'hl-ok',
              category: 'highlight',
              parent_id: 'doc-active',
              content: 'Updated Healthy Highlight',
              notes: '',
              tags: {},
              url: 'https://read.readwise.io/read/hl-ok',
              location_offset: 20,
              created_at: '2026-12-05T10:01:00.000Z',
              updated_at: '2026-12-05T10:05:00.000Z',
            },
            {
              id: 'hl-new',
              category: 'highlight',
              parent_id: 'doc-active',
              content: 'New Highlight Blocked By Dup Container',
              notes: '',
              tags: {},
              url: 'https://read.readwise.io/read/hl-new',
              location_offset: 30,
              created_at: '2026-12-05T10:02:00.000Z',
              updated_at: '2026-12-05T10:05:00.000Z',
            },
          ],
        };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const outcome = await executeSyncRun({
      sdk,
      readerClient: { listPage },
      localState: makeLocalState({
        cursor: {
          kind: 'readwise-reader',
          lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
          lastAdmissionRuleHash: ruleHash,
          pendingRetryDocIds: [],
          lastSuccessAt: '2026-12-05T09:00:00.000Z',
        },
      }),
      trigger: 'manual',
    });

    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed') {
      return;
    }

    expect(outcome.report.status).toBe('success');
    expect(outcome.report.docErrors).toHaveLength(0);

    const conflicts = outcome.report.duplicateConflicts ?? [];
    expect(conflicts.map((c) => c.key)).toEqual([
      untouchedPageAnchor,
      'readwise-reader:container:600:highlights',
      untouchedBlockAnchor,
      dupHlAnchor,
    ]);
    expect(conflicts.find((c) => c.key === dupHlAnchor)?.touchedInRun).toBe(true);
    expect(
      conflicts.find((c) => c.key === 'readwise-reader:container:600:highlights')?.touchedInRun,
    ).toBe(true);
    expect(conflicts.find((c) => c.key === untouchedPageAnchor)?.touchedInRun).toBeUndefined();
    expect(conflicts.find((c) => c.key === untouchedBlockAnchor)?.touchedInRun).toBeUndefined();

    expect(
      writeCalls.some(
        (c) => c.method === 'updateBlock' && c.args[0] === 'hl-ok-uuid' && c.args[1] === 'Updated Healthy Highlight',
      ),
    ).toBe(true);
    expect(
      writeCalls.some(
        (c) => c.args[0] === 'hl-dup-uuid-1' || c.args[0] === 'hl-dup-uuid-2',
      ),
    ).toBe(false);
    expect(
      writeCalls.some(
        (c) => c.method === 'insertBlock' && c.args[1] === 'New Highlight Blocked By Dup Container',
      ),
    ).toBe(false);
  });

  it('scopes collectActiveBoundPropIdents and prepareGraphWriteSession validation to shared + active source', async () => {
    const config = buildDefaultProvisionedConfig();
    const rwBoundIdents = collectActiveBoundPropIdents(config, 'readwise-reader');
    expect(rwBoundIdents).toContain(DEFAULT_PROP_TARGETS.title.ident);
    expect(rwBoundIdents).toContain(DEFAULT_PROP_TARGETS['reader-url'].ident);
    expect(rwBoundIdents).toContain(DEFAULT_PROP_TARGETS.tags.ident);
    expect(rwBoundIdents).not.toContain(DEFAULT_PROP_TARGETS.collections.ident);
    expect(rwBoundIdents).not.toContain(DEFAULT_PROP_TARGETS['zotero-url'].ident);

    const { sdk: zoteroMissingSdk } = createMockRuntimeSdk({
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
      omitProps: [DEFAULT_PROP_TARGETS.collections.ident, DEFAULT_PROP_TARGETS['zotero-url'].ident],
    });
    const okOutcome = await executeSyncRun({
      sdk: zoteroMissingSdk,
      readerClient: {
        listPage: mockListPage(async () => ({ count: 0, nextPageCursor: null, results: [] })),
      },
      localState: makeLocalState(),
      trigger: 'manual',
    });
    expect(okOutcome.kind).toBe('completed');

    const { sdk: rwMissingSdk } = createMockRuntimeSdk({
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
      omitProps: [DEFAULT_PROP_TARGETS['reader-url'].ident],
    });
    const rwMissingListPage = vi.fn();
    const invalidSourceOutcome = await executeSyncRun({
      sdk: rwMissingSdk,
      readerClient: { listPage: rwMissingListPage },
      localState: makeLocalState(),
      trigger: 'manual',
    });
    expect(invalidSourceOutcome.kind).toBe('source_schema_invalid');
    if (invalidSourceOutcome.kind === 'source_schema_invalid') {
      expect(invalidSourceOutcome.sourceId).toBe('readwise-reader');
      expect(invalidSourceOutcome.error.code).toBe(SOURCE_ERROR_CODES.sourceSchemaInvalid);
      expect(invalidSourceOutcome.error.descriptor.kind).toBe('source_schema_invalid');
    }
    expect(rwMissingListPage).not.toHaveBeenCalled();
  });
});
