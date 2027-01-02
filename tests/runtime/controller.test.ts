import type { BlockEntity, ILSPluginUser, PageEntity } from '@logseq/libs/dist/LSPlugin';
import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import { describe, expect, it, vi } from 'vitest';
import {
  catalogDocsFileKey,
  computeTokenFingerprint,
  makeCatalogStorageFromPort,
} from '../../src/catalog/storage';
import type { CatalogDocsCacheV2, CatalogStoragePort } from '../../src/catalog/types';
import {
  computeAdmissionRuleHash,
  createDefaultGraphConfig,
  serializeGraphSharedConfig,
  type GraphSharedConfigV3,
} from '../../src/config/graph-config';
import {
  createDefaultGraphLocalState,
  createDefaultZoteroCursor,
  type LocalPluginSettingsV2,
  type PerGraphLocalState,
  type ReadwiseLocalState,
  type ZoteroLocalState,
} from '../../src/config/local-config';
import { makeAnchorKey } from '../../src/domain/anchors';
import {
  BUILTIN_CLASS_IDENTS,
  DEFAULT_PROP_TARGETS,
  INTERNAL_PROPS,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  SOURCE_TAG_SPECS,
  TAG_SPECS,
} from '../../src/domain/schema-specs';
import type { DuplicateAnchorConflict } from '../../src/domain/types';
import { SOURCE_ERROR_CODES } from '../../src/i18n/descriptors';
import { formatUserError, getMessages } from '../../src/i18n/dictionary';
import {
  createInitialSourceLifecycleState,
  reduceSourceLifecycle,
} from '../../src/runtime/fsm';
import {
  createLogseqSettingsAdapter,
  createPluginController,
  isSourceImportAvailable,
  type FolioController,
  type LocalSettingsAdapter,
  type PluginControllerOptions,
} from '../../src/runtime/folio-controller';
import { createReadwiseSourceAdapter } from '../../src/sources/readwise/adapter';
import {
  catalogHighlightsFileKey,
  createReadwiseCatalogDriver,
  type CatalogHighlightsCacheV1,
} from '../../src/sources/readwise/catalog-driver';
import {
  makeReadwiseAuthError,
  makeReadwiseTransientError,
  type SourceError,
} from '../../src/sources/readwise/errors';
import {
  ReaderHttpClient,
  type RawReaderItem,
  type ReaderListPageResponse,
  type ReaderListParams,
} from '../../src/sources/readwise/http-client';
import { createSourceRegistry } from '../../src/sources/registry';
import {
  SourceAuthError,
  type SourceAdapter,
  type SourceCatalogDriver,
  type SourceSyncBatch,
  type VerifyCredentialsResult,
} from '../../src/sources/types';

function mockVerifyAuth(fn: (token: string) => Promise<boolean> | boolean) {
  return vi.fn((token: string) =>
    Effect.tryPromise({
      try: () => Promise.resolve(fn(token)),
      catch: (error): SourceError =>
        error && typeof error === 'object' && '_tag' in error
          ? (error as SourceError)
          : makeReadwiseTransientError(error instanceof Error ? error.message : String(error)),
    }),
  );
}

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

function createMemoryCatalogStorage(): CatalogStoragePort {
  const map = new Map<string, string>();
  return {
    async readText(key: string): Promise<string | null> {
      return map.get(key) ?? null;
    },
    async writeText(key: string, content: string): Promise<void> {
      map.set(key, content);
    },
    async remove(key: string): Promise<void> {
      map.delete(key);
    },
  };
}

function createTestCatalogCacheWriter(port: CatalogStoragePort) {
  return {
    writeDocs: (
      configPageUuid: string,
      data: CatalogDocsCacheV2,
      sourceId: 'readwise-reader' | 'zotero' = 'readwise-reader',
    ) => port.writeText(catalogDocsFileKey(configPageUuid, sourceId), JSON.stringify(data)),
    writeHighlights: (configPageUuid: string, data: CatalogHighlightsCacheV1) =>
      port.writeText(catalogHighlightsFileKey(configPageUuid), JSON.stringify(data)),
  };
}

function makeMockZoteroAdapter(overrides?: {
  readonly verify?: (token: string) => Promise<VerifyCredentialsResult> | VerifyCredentialsResult;
  readonly fetchSyncBatch?: () => Promise<SourceSyncBatch> | SourceSyncBatch;
  readonly onCacheReset?: () => void;
}): SourceAdapter {
  const noop = () => Effect.void;
  const catalog: SourceCatalogDriver = {
    sourceId: 'zotero',
    runColdStart: noop,
    runResumePhase2: noop,
    runIncrementalRefresh: noop,
    pruneForOptions: noop,
    expandForOptions: noop,
    runRebuildFull: noop,
    ingestFromSync: noop,
    onCacheReset: () =>
      Effect.sync(() => {
        overrides?.onCacheReset?.();
      }),
  };

  return {
    sourceId: 'zotero',
    catalog,
    verifyCredentials: ({ token }) =>
      Effect.tryPromise({
        try: () =>
          Promise.resolve(
            overrides?.verify
              ? overrides.verify(token)
              : {
                  ok: true as const,
                  userId: '1001',
                  username: 'alice',
                  permissions: { library: true, notes: true },
                },
          ),
        catch: (error): SourceError =>
          error && typeof error === 'object' && '_tag' in error
            ? (error as SourceError)
            : new SourceAuthError({
                sourceId: 'zotero',
                code: 'ZOTERO_KEY_INVALID',
                status: 403,
                message: String(error),
              }),
      }),
    fetchSyncBatch: () =>
      Effect.tryPromise({
        try: () =>
          Promise.resolve(
            overrides?.fetchSyncBatch
              ? overrides.fetchSyncBatch()
              : {
                  bundles: [],
                  scanStartedAt: '2026-12-07T10:00:00.000Z',
                  watermark: { kind: 'zotero' as const, libraryVersion: 5, userId: '1001' },
                  fetchedItemCount: 0,
                  hydratedParentCount: 0,
                  skippedByAdmissionCount: 0,
                  clearedRetryDocIds: [],
                  isFullScan: false,
                },
          ),
        catch: (error): SourceError =>
          error && typeof error === 'object' && '_tag' in error
            ? (error as SourceError)
            : makeReadwiseTransientError(String(error)),
      }),
    fetchSingleDoc: () => Effect.die(new Error('not implemented')),
    advanceCursor: ({ prev, batch, admissionRuleHash, finishedAt, pendingRetryDocIds }) => ({
      kind: 'zotero',
      userId:
        batch.watermark.kind === 'zotero'
          ? batch.watermark.userId
          : prev.kind === 'zotero'
            ? prev.userId
            : null,
      lastLibraryVersion:
        batch.watermark.kind === 'zotero'
          ? batch.watermark.libraryVersion
          : prev.kind === 'zotero'
            ? prev.lastLibraryVersion
            : null,
      lastAdmissionRuleHash: admissionRuleHash,
      pendingRetryDocIds,
      lastSuccessAt: finishedAt,
    }),
  };
}

function createTestController(
  options: Omit<PluginControllerOptions, 'sourceAdapter' | 'sourceRegistry'> & {
    readonly readerClient?: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'>;
    readonly extraAdapters?: readonly SourceAdapter[];
  },
): FolioController {
  const catalogStorage = makeCatalogStorageFromPort(
    options.catalogStorage ?? createMemoryCatalogStorage(),
  );
  const readerClient = options.readerClient ?? new ReaderHttpClient();
  const catalogDriver = createReadwiseCatalogDriver(readerClient, catalogStorage);
  const readwiseAdapter = createReadwiseSourceAdapter(readerClient, {
    catalog: catalogDriver,
  });
  const sourceRegistry = createSourceRegistry([
    readwiseAdapter,
    ...(options.extraAdapters ?? []),
  ]);
  return createPluginController({
    ...options,
    sourceRegistry,
    catalogStorageShape: catalogStorage,
  });
}

function makeLocalGraphState(overrides?: {
  readonly readwise?: Partial<ReadwiseLocalState>;
  readonly zotero?: Partial<ZoteroLocalState>;
}): PerGraphLocalState {
  const base = createDefaultGraphLocalState();
  return {
    sources: {
      'readwise-reader': {
        ...base.sources['readwise-reader'],
        ...overrides?.readwise,
      },
      zotero: {
        ...base.sources.zotero,
        ...overrides?.zotero,
      },
    },
  };
}

function makeSettingsV2(
  byConfigPageUuid: Record<string, PerGraphLocalState> = {},
): LocalPluginSettingsV2 {
  return { version: 2, byConfigPageUuid };
}

interface FakeTimer {
  id: number;
  fireAt: number;
  cb: () => void;
  cleared: boolean;
}

class DeterministicClock {
  currentMs: number;
  private nextId = 1;
  readonly timers: FakeTimer[] = [];

  constructor(startIso: string) {
    this.currentMs = Date.parse(startIso);
  }

  readonly api = {
    now: () => this.currentMs,
  };

  readonly clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => this.currentMs,
    currentTimeMillis: Effect.sync(() => this.currentMs),
    monotonicTimeNanosUnsafe: () => BigInt(Math.floor(this.currentMs)) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(Math.floor(this.currentMs)) * 1_000_000n),
    currentTimeNanosUnsafe: () => BigInt(Math.floor(this.currentMs)) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(Math.floor(this.currentMs)) * 1_000_000n),
    sleep: (duration) =>
      Effect.callback<void>((resume) => {
        const ms = Math.max(0, Duration.toMillis(duration));
        const entry: FakeTimer = {
          id: this.nextId++,
          fireAt: this.currentMs + ms,
          cb: () => resume(Effect.void),
          cleared: false,
        };
        this.timers.push(entry);
        return Effect.sync(() => {
          entry.cleared = true;
        });
      }),
  };

  getNextFireAtIso(): string | null {
    const active = this.timers
      .filter((t) => !t.cleared)
      .sort((a, b) => a.fireAt - b.fireAt)[0];
    return active ? new Date(active.fireAt).toISOString() : null;
  }

  async advanceBy(ms: number): Promise<void> {
    const target = this.currentMs + ms;
    while (true) {
      const next = this.timers
        .filter((t) => !t.cleared && t.fireAt <= target)
        .sort((a, b) => a.fireAt - b.fireAt)[0];
      if (!next) {
        break;
      }
      next.cleared = true;
      this.currentMs = next.fireAt;
      next.cb();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    this.currentMs = target;
  }
}

interface GraphFixture {
  readonly graphKey: string;
  readonly isDbGraph: boolean;
  configPage: { id: number; uuid: string; title: string; rawConfig: unknown } | null;
  props: Map<string, { id: number; uuid: string; ident: string; key: string; title: string; type: string; cardinality: string }>;
  tags: Map<string, { id: number; uuid: string; ident: string; title: string; extendsIdents: string[]; propertyIdents: string[] }>;
  anchoredEntities?: Array<Record<string, unknown>>;
}

function createEmptyGraphFixture(graphKey: string, isDbGraph = true): GraphFixture {
  return {
    graphKey,
    isDbGraph,
    configPage: null,
    props: new Map(),
    tags: new Map(),
  };
}

function createProvisionedGraphFixture(graphKey: string): {
  fixture: GraphFixture;
  config: GraphSharedConfigV3;
} {
  const fixture = createEmptyGraphFixture(graphKey, true);
  const base = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
  const tags = { ...base.bindings.tags };
  const props = { ...base.bindings.props };

  let nextId = 100;
  for (const spec of Object.values(INTERNAL_PROPS)) {
    const id = nextId++;
    fixture.props.set(spec.ident, {
      id,
      uuid: `prop-uuid-${spec.key}`,
      ident: spec.ident,
      key: spec.key,
      title: spec.key,
      type: spec.type,
      cardinality: spec.cardinality,
    });
  }

  for (const spec of Object.values(DEFAULT_PROP_TARGETS)) {
    const id = nextId++;
    fixture.props.set(spec.ident, {
      id,
      uuid: `prop-uuid-${spec.key}`,
      ident: spec.ident,
      key: spec.key,
      title: spec.displayName,
      type: spec.type,
      cardinality: spec.cardinality,
    });
  }

  for (const slot of PUBLIC_PROP_SLOTS) {
    const defaultKey = PROP_SPECS[slot].defaultKey;
    props[slot] = {
      enabled: true,
      target: { mode: 'default', defaultKey, resolvedIdent: DEFAULT_PROP_TARGETS[defaultKey].ident },
    };
  }

  for (const slot of PUBLIC_TAG_SLOTS) {
    const spec = TAG_SPECS[slot];
    const id = nextId++;
    fixture.tags.set(spec.defaultIdent, {
      id,
      uuid: `tag-uuid-${slot}`,
      ident: spec.defaultIdent,
      title: spec.defaultName,
      extendsIdents: [],
      propertyIdents: [],
    });
    tags[slot] = { enabled: true, target: { mode: 'default', resolvedIdent: spec.defaultIdent } };
  }

  const config: GraphSharedConfigV3 = {
    ...base,
    bindings: { ...base.bindings, tags, props },
  };

  fixture.configPage = {
    id: 50,
    uuid: `cfg-uuid-${graphKey}`,
    title: 'Logseq Folio Config',
    rawConfig: serializeGraphSharedConfig(config),
  };

  return { fixture, config };
}

function createMockControllerEnv(
  initialGraph: GraphFixture,
  initialSettings: LocalPluginSettingsV2 = makeSettingsV2(),
) {
  let activeGraph = initialGraph;
  let storedSettings: LocalPluginSettingsV2 = initialSettings;
  let nextId = 500;
  const graphWriteCalls: string[] = [];
  const settingsWriteCalls: LocalPluginSettingsV2[] = [];

  const settingsAdapter: LocalSettingsAdapter = {
    read: () => storedSettings,
    write: async (next) => {
      storedSettings = next;
      settingsWriteCalls.push(next);
    },
  };

  const sdk = {
    App: {
      checkCurrentIsDbGraph: vi.fn(async () => activeGraph.isDbGraph),
      getCurrentGraph: vi.fn(async () => ({
        url: activeGraph.graphKey,
        name: activeGraph.graphKey,
        path: `/graphs/${activeGraph.graphKey}`,
      })),
    },
    DB: {
      datascriptQuery: vi.fn(async (query: string) => {
        if (
          query.includes(INTERNAL_PROPS.config.ident) &&
          !query.includes(INTERNAL_PROPS.sourceAnchors.ident)
        ) {
          if (!activeGraph.configPage) {
            return [];
          }
          return [
            [
              {
                ':db/id': activeGraph.configPage.id,
                ':block/uuid': activeGraph.configPage.uuid,
                ':block/title': activeGraph.configPage.title,
                [INTERNAL_PROPS.config.ident]: activeGraph.configPage.rawConfig,
              },
            ],
          ];
        }
        if (query.includes(BUILTIN_CLASS_IDENTS.property) && query.includes(BUILTIN_CLASS_IDENTS.tag)) {
          return [
            ...Array.from(activeGraph.props.values()).map((p) => [
              {
                ':db/id': p.id,
                ':db/ident': p.ident,
                ':block/uuid': p.uuid,
                ':block/title': p.title,
                ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.property }],
                ':db/cardinality':
                  p.cardinality === 'many' ? ':db.cardinality/many' : ':db.cardinality/one',
                ':logseq.property/type': p.type,
                ':logseq.property/classes': [],
              },
            ]),
            ...Array.from(activeGraph.tags.values()).map((t) => [
              {
                ':db/id': t.id,
                ':db/ident': t.ident,
                ':block/uuid': t.uuid,
                ':block/title': t.title,
                ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.tag }],
                ':logseq.property.class/extends': t.extendsIdents.map((ident) => ({ ':db/ident': ident })),
                ':logseq.property.class/properties': t.propertyIdents.map((ident) => ({ ':db/ident': ident })),
              },
            ]),
          ];
        }
        if (query.includes(INTERNAL_PROPS.sourceAnchors.ident)) {
          const rows = [...(activeGraph.anchoredEntities ?? []).map((e) => [e])];
          if (activeGraph.configPage && !query.includes(':block/tags ?t')) {
            rows.push([
              {
                ':db/id': activeGraph.configPage.id,
                ':block/uuid': activeGraph.configPage.uuid,
                ':block/title': activeGraph.configPage.title,
                [INTERNAL_PROPS.config.ident]: activeGraph.configPage.rawConfig,
              },
            ]);
          }
          return rows;
        }
        return [];
      }),
    },
    hideMainUI: vi.fn(),
    UI: {
      showMsg: vi.fn(async () => ''),
    },
    Editor: {
      getCurrentBlock: vi.fn(async () => ({ uuid: 'active-editor-blk-1' })),
      getEditingCursorPosition: vi.fn(async () => ({ pos: 5 })),
      getEditingBlockContent: vi.fn(async () => 'Notes '),
      insertAtEditingCursor: vi.fn(async (text: string) => {
        graphWriteCalls.push(`insertAtEditingCursor:${text}`);
      }),
      editBlock: vi.fn(async () => undefined),
      getBlock: vi.fn(async (uuid: string) => ({ uuid, content: 'Notes ' }) as unknown as BlockEntity),
      addBlockTag: vi.fn(async (target: unknown, tag: unknown) => {
        graphWriteCalls.push(`addBlockTag:${String(target)}:${String(tag)}`);
      }),
      removeBlockProperty: vi.fn(async (target: unknown, key: string) => {
        graphWriteCalls.push(`removeBlockProperty:${String(target)}:${key}`);
      }),
      insertBatchBlock: vi.fn(async (_parent: unknown, batch: unknown[]) => {
        graphWriteCalls.push(`insertBatchBlock:${batch.length}`);
        return batch.map((b) => {
          const id = nextId++;
          const node = b as { content: string };
          return { id, uuid: `batch-${id}`, title: node.content, content: node.content } as unknown as BlockEntity;
        });
      }),
      createJournalPage: vi.fn(async (date: string) => {
        const id = nextId++;
        return { id, uuid: `journal-${date}`, title: date } as unknown as PageEntity;
      }),
      getAllProperties: vi.fn(async () =>
        Array.from(activeGraph.props.values()).map((p) => ({
          id: p.id,
          uuid: p.uuid,
          ident: p.ident,
          title: p.title,
          name: p.key,
          ':logseq.property/type': p.type,
          cardinality: p.cardinality === 'many' ? ':db.cardinality/many' : ':db.cardinality/one',
        })) as unknown as PageEntity[],
      ),
      getAllTags: vi.fn(async () =>
        Array.from(activeGraph.tags.values()).map((t) => ({
          id: t.id,
          uuid: t.uuid,
          ident: t.ident,
          title: t.title,
          name: t.title,
        })) as unknown as PageEntity[],
      ),
      getProperty: vi.fn(async (key: string) => {
        for (const p of activeGraph.props.values()) {
          if (p.key === key || p.ident === key) {
            return { id: p.id, uuid: p.uuid, ident: p.ident, title: p.title } as unknown as PageEntity;
          }
        }
        return null;
      }),
      upsertProperty: vi.fn(async (key: string, schema: { type?: string; cardinality?: string }) => {
        graphWriteCalls.push(`upsertProperty:${key}`);
        const id = nextId++;
        const ident = `:plugin.property.logseq-folio/${key}`;
        const entry = {
          id,
          uuid: `prop-uuid-${key}-${id}`,
          ident,
          key,
          title: key,
          type: schema.type ?? 'default',
          cardinality: schema.cardinality ?? 'one',
        };
        activeGraph.props.set(ident, entry);
        return { id, uuid: entry.uuid, ident, title: key } as unknown as PageEntity;
      }),
      getTag: vi.fn(async (ident: string) => {
        const tag = activeGraph.tags.get(ident);
        return tag ? ({ id: tag.id, uuid: tag.uuid, ident: tag.ident, title: tag.title } as unknown as PageEntity) : null;
      }),
      createTag: vi.fn(async (name: string) => {
        graphWriteCalls.push(`createTag:${name}`);
        const id = nextId++;
        const ident = `:plugin.class.logseq-folio/${name}`;
        const entry = {
          id,
          uuid: `tag-uuid-${name}-${id}`,
          ident,
          title: name,
          extendsIdents: [],
          propertyIdents: [],
        };
        activeGraph.tags.set(ident, entry);
        return { id, uuid: entry.uuid, ident, title: name } as unknown as PageEntity;
      }),
      addTagProperty: vi.fn(async (tagId: number, propIdent: string) => {
        graphWriteCalls.push(`addTagProperty:${tagId}:${propIdent}`);
        const tag = Array.from(activeGraph.tags.values()).find((t) => t.id === tagId);
        if (tag && !tag.propertyIdents.includes(propIdent)) {
          tag.propertyIdents.push(propIdent);
        }
      }),
      getPage: vi.fn(async (nameOrUuid: string) => {
        if (
          activeGraph.configPage &&
          (activeGraph.configPage.uuid === nameOrUuid ||
            activeGraph.configPage.title === nameOrUuid)
        ) {
          return {
            id: activeGraph.configPage.id,
            uuid: activeGraph.configPage.uuid,
            title: activeGraph.configPage.title,
          } as unknown as PageEntity;
        }
        return null;
      }),
      createPage: vi.fn(async (title: string, _props?: unknown, opts?: { customUUID?: string }) => {
        graphWriteCalls.push(`createPage:${title}`);
        const id = nextId++;
        const uuid = opts?.customUUID ?? `cfg-created-${id}`;
        if (title === 'Logseq Folio Config' || title.startsWith('Logseq Folio Config ')) {
          activeGraph.configPage = { id, uuid, title, rawConfig: null };
        }
        return { id, uuid, title } as unknown as PageEntity;
      }),
      insertBlock: vi.fn(async (_parent: unknown, content: string) => {
        graphWriteCalls.push(`insertBlock:${content.slice(0, 20)}`);
        const id = nextId++;
        return { id, uuid: `blk-${id}`, title: content };
      }),
      updateBlock: vi.fn(async (id: number, title: string) => {
        graphWriteCalls.push(`updateBlock:${id}:${title}`);
        for (const p of activeGraph.props.values()) {
          if (p.id === id) {
            p.title = title;
          }
        }
      }),
      upsertBlockProperty: vi.fn(async (target: unknown, key: string, value: unknown) => {
        graphWriteCalls.push(`upsertBlockProperty:${String(target)}:${key}`);
        if (typeof target === 'number' && key === ':logseq.property.class/properties') {
          const tag = Array.from(activeGraph.tags.values()).find((t) => t.id === target);
          if (tag && Array.isArray(value)) {
            const idents: string[] = [];
            for (const propId of value) {
              const prop =
                typeof propId === 'number'
                  ? Array.from(activeGraph.props.values()).find((p) => p.id === propId)
                  : undefined;
              if (prop) {
                idents.push(prop.ident);
              }
            }
            tag.propertyIdents = idents;
          }
          return;
        }
        if (
          key === INTERNAL_PROPS.config.ident &&
          activeGraph.configPage &&
          (target === activeGraph.configPage.uuid || target === activeGraph.configPage.id)
        ) {
          activeGraph.configPage.rawConfig = value;
        }
      }),
    },
  } as unknown as ILSPluginUser;

  return {
    sdk,
    settingsAdapter,
    graphWriteCalls,
    settingsWriteCalls,
    getStoredSettings: () => storedSettings,
    switchGraph: (nextGraph: GraphFixture) => {
      activeGraph = nextGraph;
    },
  };
}

describe('runtime/controller', () => {
  it('D7: createLogseqSettingsAdapter writes version 2 with byGraphKey: null to clear legacy keys', async () => {
    const updateSettings = vi.fn(async () => undefined);
    const fakeSdk = {
      settings: { byGraphKey: { old: { readwiseAccessToken: 'secret' } } },
      updateSettings,
    } as unknown as ILSPluginUser;
    const adapter = createLogseqSettingsAdapter(fakeSdk);
    expect(adapter.read()).toEqual({ version: 2, byConfigPageUuid: {} });

    const next = makeSettingsV2({ 'cfg-1': createDefaultGraphLocalState() });
    await adapter.write(next);
    expect(updateSettings).toHaveBeenCalledWith({
      version: 2,
      byConfigPageUuid: next.byConfigPageUuid,
      byGraphKey: null,
    });
  });

  it('fresh install boot performs 0 graph writes and 0 settings writes and enters uninitialized', async () => {
    const graph = createEmptyGraphFixture('graph-fresh');
    const env = createMockControllerEnv(graph);
    const controller = createTestController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
    });

    const snap = await controller.boot();
    expect(snap.graph).toEqual({
      status: 'uninitialized',
      graphKey: 'graph-fresh',
      lastError: null,
    });
    expect(snap.configPageUuid).toBeNull();
    expect(snap.sources['readwise-reader']).toEqual({
      status: 'disconnected',
      reason: 'schema_uninitialized',
      lastError: null,
    });
    expect(snap.sources.zotero).toEqual({
      status: 'disconnected',
      reason: 'schema_uninitialized',
      lastError: null,
    });
    expect(env.graphWriteCalls).toHaveLength(0);
    expect(env.settingsWriteCalls).toHaveLength(0);
    await controller.dispose();
  });

  it('supports decoupled initializeSchema without credentials, rejects saveSourceSettings before init, and allows stateless testSourceCredentials', async () => {
    const graph = createEmptyGraphFixture('graph-decoupled');
    const env = createMockControllerEnv(graph);
    const verifyAuth = mockVerifyAuth(async (token) => token === 'rw_valid');
    const controller = createTestController({
      sdk: env.sdk,
      readerClient: { verifyAuth, listPage: vi.fn() },
      settingsAdapter: env.settingsAdapter,
    });

    await controller.boot();

    const saveBeforeInit = await controller.saveSourceSettings('readwise-reader', {
      token: 'rw_valid',
    });
    expect(saveBeforeInit.ok).toBe(false);
    if (!saveBeforeInit.ok) {
      expect(saveBeforeInit.error.descriptor).toEqual({ kind: 'schema_not_initialized' });
    }
    expect(env.settingsWriteCalls).toHaveLength(0);

    const testOk = await controller.testSourceCredentials('readwise-reader', 'rw_valid');
    expect(testOk).toEqual({ ok: true });
    expect(env.settingsWriteCalls).toHaveLength(0);
    verifyAuth.mockClear();

    const initRes = await controller.initializeSchema(createDefaultGraphConfig());
    expect(initRes.ok).toBe(true);
    expect(verifyAuth).not.toHaveBeenCalled();

    const snap = controller.getSnapshot();
    expect(snap.graph.status).toBe('ready');
    expect(snap.configPageUuid).not.toBeNull();
    expect(snap.sources['readwise-reader'].status).toBe('disconnected');
    expect(snap.sources.zotero.status).toBe('disconnected');
    expect(env.settingsWriteCalls).toHaveLength(0);
    await controller.dispose();
  });

  it('new device join boots into ready with both sources disconnected(disabled) and 0 writes', async () => {
    const { fixture, config } = createProvisionedGraphFixture('graph-shared');
    const env = createMockControllerEnv(fixture, makeSettingsV2());
    const controller = createTestController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
    });

    const snap = await controller.boot();
    expect(snap.graph).toEqual({
      status: 'ready',
      graphKey: 'graph-shared',
      configPageUuid: fixture.configPage!.uuid,
    });
    expect(snap.graphConfig).toEqual(config);
    expect(snap.sources['readwise-reader']).toEqual({
      status: 'disconnected',
      reason: 'disabled',
      lastError: null,
    });
    expect(snap.sources.zotero).toEqual({
      status: 'disconnected',
      reason: 'disabled',
      lastError: null,
    });
    expect(snap.localState?.sources['readwise-reader'].autoSyncEnabled).toBe(false);
    expect(snap.localState?.sources.zotero.autoSyncEnabled).toBe(false);
    expect(env.graphWriteCalls).toHaveLength(0);
    expect(env.settingsWriteCalls).toHaveLength(0);
    await controller.dispose();
  });

  it('enableSource rejects bad token with 0 graph/settings writes and redacted error, then enables valid token without re-provisioning schema', async () => {
    const { fixture } = createProvisionedGraphFixture('graph-src-save');
    const env = createMockControllerEnv(fixture);
    const badToken = 'rw_invalid_secret_999999';
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const listPage = mockListPage(async (): Promise<ReaderListPageResponse> => ({
      count: 0,
      nextPageCursor: null,
      results: [],
    }));
    const controller = createTestController({
      sdk: env.sdk,
      readerClient: {
        verifyAuth: mockVerifyAuth(async (t) => {
          if (t === badToken) {
            throw makeReadwiseAuthError(`Invalid token ${badToken}`);
          }
          return true;
        }),
        listPage,
      },
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();
    const badRes = await controller.enableSource('readwise-reader', {
      token: badToken,
      autoSyncEnabled: true,
      pollIntervalMinutes: 30,
    });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.error.descriptor).toEqual({ kind: 'token_invalid' });
      expect(badRes.error.rawDetail).not.toContain(badToken);
      expect(formatUserError('en', badRes.error)).not.toContain(badToken);
    }
    expect(env.graphWriteCalls).toHaveLength(0);
    expect(env.settingsWriteCalls).toHaveLength(0);

    const okRes = await controller.enableSource('readwise-reader', {
      token: 'rw_valid_token_12345',
      pollIntervalMinutes: 30,
    });
    expect(okRes.ok).toBe(true);
    expect(env.graphWriteCalls).toHaveLength(0);
    const snap = controller.getSnapshot();
    expect(snap.sources['readwise-reader']).toEqual({
      status: 'idle',
      nextPollAt: null,
      lastReport: null,
    });
    expect(
      env.getStoredSettings().byConfigPageUuid[snap.configPageUuid!]?.sources['readwise-reader']
        .autoSyncEnabled,
    ).toBe(false);
    expect(clock.getNextFireAtIso()).toBeNull();
    expect(listPage).not.toHaveBeenCalled();
    await controller.dispose();
  });

  it('enableAutoSync triggers immediate sync & schedules poll; disableAutoSync clears schedule and keeps manual sync working', async () => {
    const { fixture } = createProvisionedGraphFixture('graph-auto-toggle');
    const env = createMockControllerEnv(fixture);
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const listPage = mockListPage(async (): Promise<ReaderListPageResponse> => ({
      count: 0,
      nextPageCursor: null,
      results: [],
    }));
    const controller = createTestController({
      sdk: env.sdk,
      readerClient: { verifyAuth: mockVerifyAuth(async () => true), listPage },
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();
    await controller.enableSource('readwise-reader', {
      token: 'rw_valid_token_12345',
      pollIntervalMinutes: 30,
    });

    const enableOutcome = await controller.enableAutoSync('readwise-reader');
    expect(enableOutcome?.kind).toBe('completed');
    const callsAfterEnable = listPage.mock.calls.length;
    expect(controller.getSnapshot().sources['readwise-reader']).toMatchObject({
      status: 'idle',
      nextPollAt: '2026-12-05T10:30:00.000Z',
    });
    expect(clock.getNextFireAtIso()).toBe('2026-12-05T10:30:00.000Z');

    await controller.disableAutoSync('readwise-reader');
    expect(controller.getSnapshot().sources['readwise-reader']).toMatchObject({
      status: 'idle',
      nextPollAt: null,
    });
    expect(clock.getNextFireAtIso()).toBeNull();

    await clock.advanceBy(60 * 60_000);
    expect(listPage.mock.calls.length).toBe(callsAfterEnable);

    const manualOutcome = await controller.triggerSync('readwise-reader', 'manual');
    expect(manualOutcome?.kind).toBe('completed');
    expect(listPage.mock.calls.length).toBeGreaterThan(callsAfterEnable);
    await controller.dispose();
  });

  it('preserves local state seamlessly when graph is renamed with the same configPageUuid and ignores bare graphKey', async () => {
    const { fixture: oldGraph, config } = createProvisionedGraphFixture('logseq_db_old');
    const sharedUuid = 'cfg-uuid-stable-rename';
    oldGraph.configPage!.uuid = sharedUuid;

    const local = makeLocalGraphState({
      readwise: {
        accessToken: 'rw_rename_token',
        enabled: true,
        autoSyncEnabled: true,
        pollIntervalMinutes: 15,
        cursor: {
          kind: 'readwise-reader',
          lastUpdatedAfter: '2026-12-05T09:15:00.000Z',
          lastAdmissionRuleHash: computeAdmissionRuleHash('readwise-reader', config),
          pendingRetryDocIds: ['doc-pending'],
          lastSuccessAt: '2026-12-05T09:15:00.000Z',
        },
      },
    });
    const env = createMockControllerEnv(
      oldGraph,
      makeSettingsV2({ [sharedUuid]: local, logseq_db_new: createDefaultGraphLocalState() }),
    );
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const controller = createTestController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();
    const { fixture: renamedGraph } = createProvisionedGraphFixture('logseq_db_new');
    renamedGraph.configPage = { ...oldGraph.configPage! };
    env.switchGraph(renamedGraph);

    const snapRenamed = await controller.handleGraphChanged();
    expect(snapRenamed.graph).toEqual({
      status: 'ready',
      graphKey: 'logseq_db_new',
      configPageUuid: sharedUuid,
    });
    expect(snapRenamed.sources['readwise-reader']).toMatchObject({
      status: 'idle',
      nextPollAt: '2026-12-05T10:01:00.000Z',
    });
    expect(snapRenamed.localState).toEqual(local);
    expect(env.settingsWriteCalls).toHaveLength(0);
    await controller.dispose();
  });

  it('D2: changing Zotero userId resets Zotero cursor and clears Zotero catalog cache', async () => {
    const { fixture } = createProvisionedGraphFixture('graph-zotero-d2');
    const cfgUuid = fixture.configPage!.uuid;
    const oldToken = 'z_key_user_1';
    const newToken = 'z_key_user_2';
    const local = makeLocalGraphState({
      zotero: {
        apiKey: oldToken,
        enabled: true,
        keyInfo: { userId: '111', username: 'alice', libraryRead: true, notesRead: true },
        cursor: {
          ...createDefaultZoteroCursor(),
          userId: '111',
          lastLibraryVersion: 42,
          lastAdmissionRuleHash: 'v1:abc',
          pendingRetryDocIds: ['Z1'],
          lastSuccessAt: '2026-12-05T09:00:00.000Z',
        },
      },
    });
    const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
    const catalogStorage = createMemoryCatalogStorage();
    const cache = createTestCatalogCacheWriter(catalogStorage);
    const oldFp = await computeTokenFingerprint(oldToken);
    await cache.writeDocs(
      cfgUuid,
      {
        version: 2,
        sourceId: 'zotero',
        tokenFingerprint: oldFp,
        includesPureFeed: false,
        completeness: 'complete',
        lastUpdatedAfter: null,
        lastVersion: 42,
        lastSyncedAt: '2026-12-05T09:00:00.000Z',
        entries: [],
      },
      'zotero',
    );
    expect(await catalogStorage.readText(catalogDocsFileKey(cfgUuid, 'zotero'))).not.toBeNull();

    const onCacheReset = vi.fn();
    const zoteroAdapter = makeMockZoteroAdapter({
      verify: async () => ({
        ok: true,
        userId: '222',
        username: 'bob',
        permissions: { library: true, notes: false },
      }),
      onCacheReset,
    });

    const controller = createTestController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
      catalogStorage,
      extraAdapters: [zoteroAdapter],
    });

    await controller.boot();
    onCacheReset.mockClear();

    const res = await controller.saveSourceSettings('zotero', { token: newToken });
    expect(res.ok).toBe(true);

    const savedZ = env.getStoredSettings().byConfigPageUuid[cfgUuid]?.sources.zotero;
    expect(savedZ?.keyInfo).toEqual({
      userId: '222',
      username: 'bob',
      libraryRead: true,
      notesRead: false,
    });
    expect(savedZ?.cursor).toEqual({
      kind: 'zotero',
      userId: '222',
      lastLibraryVersion: null,
      lastAdmissionRuleHash: null,
      pendingRetryDocIds: [],
      lastSuccessAt: null,
    });
    expect(await catalogStorage.readText(catalogDocsFileKey(cfgUuid, 'zotero'))).toBeNull();
    expect(onCacheReset).toHaveBeenCalled();
    await controller.dispose();
  });

  it('D3 & D8: cross-source queueing, separate activeSyncDeferreds, scoped cancelSync, and isolated token_invalidated', async () => {
    const { fixture, config } = createProvisionedGraphFixture('graph-multi-d3-d8');
    const cfgUuid = fixture.configPage!.uuid;
    const local = makeLocalGraphState({
      readwise: {
        accessToken: 'rw_token_live',
        enabled: true,
        autoSyncEnabled: true,
        cursor: {
          kind: 'readwise-reader',
          lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
          lastAdmissionRuleHash: computeAdmissionRuleHash('readwise-reader', config),
          pendingRetryDocIds: [],
          lastSuccessAt: '2026-12-05T09:00:00.000Z',
        },
      },
      zotero: {
        apiKey: 'z_token_live',
        enabled: true,
        autoSyncEnabled: true,
        keyInfo: { userId: '1001', username: 'alice', libraryRead: true, notesRead: true },
        cursor: {
          ...createDefaultZoteroCursor(),
          userId: '1001',
          lastLibraryVersion: 10,
          lastAdmissionRuleHash: computeAdmissionRuleHash('zotero', config),
        },
      },
    });
    const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');

    let markRwStarted!: () => void;
    const rwStarted = new Promise<void>((r) => {
      markRwStarted = r;
    });
    let releaseRw!: () => void;
    const rwGate = new Promise<void>((r) => {
      releaseRw = r;
    });
    let zoteroFetches = 0;
    let markZoteroStarted!: () => void;
    const zoteroStarted = new Promise<void>((r) => {
      markZoteroStarted = r;
    });
    let zoteroShouldFailAuth = false;

    const listPage = mockListPage(async (): Promise<ReaderListPageResponse> => {
      markRwStarted();
      await rwGate;
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const zoteroAdapter = makeMockZoteroAdapter({
      fetchSyncBatch: async () => {
        zoteroFetches += 1;
        markZoteroStarted();
        if (zoteroShouldFailAuth) {
          throw new SourceAuthError({
            sourceId: 'zotero',
            code: 'ZOTERO_KEY_INVALID',
            status: 403,
            message: 'Invalid Zotero key z_token_live',
          });
        }
        return {
          bundles: [],
          scanStartedAt: '2026-12-05T10:00:00.000Z',
          watermark: { kind: 'zotero', libraryVersion: 11, userId: '1001' },
          fetchedItemCount: 0,
          hydratedParentCount: 0,
          skippedByAdmissionCount: 0,
          clearedRetryDocIds: [],
          isFullScan: false,
        };
      },
    });

    const controller = createTestController({
      sdk: env.sdk,
      readerClient: { verifyAuth: mockVerifyAuth(async () => true), listPage },
      extraAdapters: [zoteroAdapter],
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();

    const rwPromise = controller.triggerSync('readwise-reader', 'manual');
    await rwStarted;
    expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('syncing');

    const rwJoinedPromise = controller.triggerSync('readwise-reader', 'poll');

    const zDeferredOutcome = await controller.triggerSync('zotero', 'manual');
    expect(zDeferredOutcome).toBeNull();
    expect(controller.getSnapshot().sources.zotero).toMatchObject({
      status: 'queued',
      trigger: 'manual',
    });

    expect(controller.cancelSync('zotero')).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('syncing');
    expect(controller.getSnapshot().sources.zotero.status).toBe('idle');

    expect(await controller.triggerSync('zotero', 'manual')).toBeNull();
    expect(controller.getSnapshot().sources.zotero.status).toBe('queued');
    zoteroShouldFailAuth = true;

    releaseRw();
    const [rwOutcome, rwJoinedOutcome] = await Promise.all([rwPromise, rwJoinedPromise]);
    expect(rwOutcome?.kind).toBe('completed');
    expect(rwJoinedOutcome).toEqual(rwOutcome);
    expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('idle');

    await zoteroStarted;
    await new Promise((r) => setTimeout(r, 20));

    const finalSnap = controller.getSnapshot();
    expect(zoteroFetches).toBe(1);
    expect(finalSnap.graph.status).toBe('ready');
    expect(finalSnap.sources['readwise-reader'].status).toBe('idle');
    expect(finalSnap.sources.zotero).toMatchObject({
      status: 'disconnected',
      reason: 'token_invalidated',
    });
    expect(
      env.getStoredSettings().byConfigPageUuid[cfgUuid]?.sources.zotero.enabled,
    ).toBe(false);
    expect(
      env.getStoredSettings().byConfigPageUuid[cfgUuid]?.sources['readwise-reader'].enabled,
    ).toBe(true);
    await controller.dispose();
  });

  it('saveSchemaConfig provisions newly enabled shared defaults without disconnecting sources', async () => {
    const { fixture, config } = createProvisionedGraphFixture('graph-save-schema');
    fixture.props.delete(DEFAULT_PROP_TARGETS.doi.ident);
    const configWithDoiDisabled: GraphSharedConfigV3 = {
      ...config,
      bindings: {
        ...config.bindings,
        props: {
          ...config.bindings.props,
          doi: { enabled: false, target: { mode: 'default', defaultKey: 'doi' } },
        },
      },
    };
    fixture.configPage!.rawConfig = serializeGraphSharedConfig(configWithDoiDisabled);

    const cfgUuid = fixture.configPage!.uuid;
    const local = makeLocalGraphState({
      readwise: { accessToken: 'rw_token_save', enabled: true },
    });
    const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
    const controller = createTestController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
    });

    await controller.boot();
    const res = await controller.saveSchemaConfig({
      ...configWithDoiDisabled,
      bindings: {
        ...configWithDoiDisabled.bindings,
        props: {
          ...configWithDoiDisabled.bindings.props,
          doi: { enabled: true, target: { mode: 'default', defaultKey: 'doi' } },
        },
      },
    });
    expect(res.ok).toBe(true);
    expect(fixture.props.has(DEFAULT_PROP_TARGETS.doi.ident)).toBe(true);
    expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('idle');
    await controller.dispose();
  });

  it('resets cleanly to uninitialized when config page is deleted mid-session before sync', async () => {
    const { fixture } = createProvisionedGraphFixture('graph-mid-delete');
    const oldUuid = fixture.configPage!.uuid;
    const local = makeLocalGraphState({
      readwise: { accessToken: 'rw_token_mid', enabled: true, autoSyncEnabled: true },
    });
    const env = createMockControllerEnv(fixture, makeSettingsV2({ [oldUuid]: local }));
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const listPage = vi.fn();
    const controller = createTestController({
      sdk: env.sdk,
      readerClient: { verifyAuth: mockVerifyAuth(async () => true), listPage },
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();
    fixture.configPage = null;

    await controller.triggerSync('readwise-reader', 'manual');
    expect(listPage).not.toHaveBeenCalled();
    expect(clock.getNextFireAtIso()).toBeNull();
    const snap = controller.getSnapshot();
    expect(snap.graph).toEqual({
      status: 'uninitialized',
      graphKey: 'graph-mid-delete',
      lastError: null,
    });
    expect(snap.configPageUuid).toBeNull();
    expect(snap.sources['readwise-reader'].status).toBe('disconnected');
    expect(env.getStoredSettings().byConfigPageUuid[oldUuid]).toBeUndefined();
    await controller.dispose();
  });

  it('does not hang in booting when datascriptQuery fails during boot', async () => {
    const fixture = createEmptyGraphFixture('graph-boot-fail', true);
    const env = createMockControllerEnv(fixture);
    (env.sdk.DB.datascriptQuery as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('DataScript query error'),
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const controller = createTestController({
        sdk: env.sdk,
        settingsAdapter: env.settingsAdapter,
      });
      const snap = await controller.boot();
      expect(snap.graph.status).toBe('uninitialized');
      if (snap.graph.status === 'uninitialized') {
        expect(snap.graph.lastError?.code).toBe('BOOT_FAILED');
      }
      await controller.dispose();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('does not wedge FSM in syncing when persisting local graph state rejects after sync completion', async () => {
    const { fixture } = createProvisionedGraphFixture('graph-persist-fail');
    const cfgUuid = fixture.configPage!.uuid;
    const local = makeLocalGraphState({
      readwise: { accessToken: 'rw_token_persist_12345', enabled: true },
    });
    const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
    const failingAdapter: LocalSettingsAdapter = {
      read: env.settingsAdapter.read,
      write: vi.fn(async () => {
        throw new Error('IPC settings write failed for rw_token_persist_12345');
      }),
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const controller = createTestController({
        sdk: env.sdk,
        readerClient: {
          verifyAuth: mockVerifyAuth(async () => true),
          listPage: mockListPage(async () => ({ count: 0, nextPageCursor: null, results: [] })),
        },
        settingsAdapter: failingAdapter,
      });
      await controller.boot();
      const outcome = await controller.triggerSync('readwise-reader', 'manual');
      expect(outcome?.kind).toBe('completed');
      expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('idle');
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('rw_token_persist_12345');
      await controller.dispose();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('enforces openImportPicker guards and opens warm cached picker (CatalogDocsCacheV2) instantly', async () => {
    const mdEnv = createMockControllerEnv(createEmptyGraphFixture('graph-md', false));
    const mdController = createTestController({
      sdk: mdEnv.sdk,
      settingsAdapter: mdEnv.settingsAdapter,
    });
    expect(await mdController.openImportPicker('readwise-reader')).toMatchObject({
      ok: false,
      reason: 'booting',
    });
    await mdController.boot();
    expect(await mdController.openImportPicker('readwise-reader')).toMatchObject({
      ok: false,
      reason: 'unsupported_graph',
    });
    await mdController.dispose();

    const freshEnv = createMockControllerEnv(createEmptyGraphFixture('graph-fresh-picker', true));
    const freshController = createTestController({
      sdk: freshEnv.sdk,
      settingsAdapter: freshEnv.settingsAdapter,
    });
    await freshController.boot();
    expect(await freshController.openImportPicker('readwise-reader')).toMatchObject({
      ok: false,
      reason: 'not_initialized',
    });
    await freshController.dispose();

    const { fixture, config } = createProvisionedGraphFixture('graph-warm-picker');
    const cfgUuid = fixture.configPage!.uuid;
    const token = 'rw_warm_picker_token_12345';
    const local = makeLocalGraphState({
      readwise: {
        accessToken: token,
        enabled: true,
        cursor: {
          kind: 'readwise-reader',
          lastUpdatedAfter: '2026-12-07T09:00:00.000Z',
          lastAdmissionRuleHash: computeAdmissionRuleHash('readwise-reader', config),
          pendingRetryDocIds: [],
          lastSuccessAt: '2026-12-07T09:00:00.000Z',
        },
      },
    });
    const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
    const catalogStorage = createMemoryCatalogStorage();
    const cache = createTestCatalogCacheWriter(catalogStorage);
    const fp = await computeTokenFingerprint(token);
    await cache.writeDocs(cfgUuid, {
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
          sourceId: 'readwise-reader',
          remoteDocId: 'doc-warm-1',
          title: 'Cached Article Ready Instantly',
          authors: ['Ada'],
          publication: 'Journal',
          sourceUrl: 'https://example.com/1',
          readerUrl: 'https://read.readwise.io/read/doc-warm-1',
          tags: [],
          category: 'article',
          location: 'later',
          hasHighlight: false,
          hasDocumentNote: false,
          savedAt: '2026-12-07T08:00:00.000Z',
          updatedAt: '2026-12-07T09:00:00.000Z',
          sortTimestampMs: Date.parse('2026-12-07T09:00:00.000Z'),
        },
      ],
    });

    let releaseBg!: () => void;
    const bgGate = new Promise<void>((r) => {
      releaseBg = r;
    });
    const controller = createTestController({
      sdk: env.sdk,
      readerClient: {
        verifyAuth: mockVerifyAuth(async () => true),
        listPage: mockListPage(async () => {
          await bgGate;
          return { count: 0, nextPageCursor: null, results: [] };
        }),
      },
      settingsAdapter: env.settingsAdapter,
      catalogStorage,
    });

    await controller.boot();
    expect(
      controller.getSnapshot().catalogs['readwise-reader'].entries.map((e) => e.remoteDocId),
    ).toEqual(['doc-warm-1']);

    expect(await controller.openImportPicker('zotero')).toMatchObject({
      ok: false,
      reason: 'disabled',
    });

    const openResult = await controller.openImportPicker('readwise-reader', 'slash-block-uuid');
    expect(openResult).toEqual({ ok: true });
    expect(controller.getSnapshot().uiSurface).toEqual({
      kind: 'import_picker',
      sourceId: 'readwise-reader',
      editorContext: {
        blockUuid: 'slash-block-uuid',
        cursorPos: 5,
        blockContentBefore: 'Notes ',
      },
    });

    releaseBg();
    await new Promise((r) => setTimeout(r, 0));
    await controller.dispose();
  });

  it('preempts live Sync on confirmImport, inserts [[uuid]] strictly before Sync auto-resumes, and preserves Sync cursor until resumed Sync completes', async () => {
    const { fixture, config } = createProvisionedGraphFixture('graph-preempt-order');
    const cfgUuid = fixture.configPage!.uuid;
    const token = 'rw_preempt_token_12345';
    const ruleHash = computeAdmissionRuleHash('readwise-reader', config);
    const local = makeLocalGraphState({
      readwise: {
        accessToken: token,
        enabled: true,
        cursor: {
          kind: 'readwise-reader',
          lastUpdatedAfter: '2026-12-07T09:00:00.000Z',
          lastAdmissionRuleHash: ruleHash,
          pendingRetryDocIds: [],
          lastSuccessAt: '2026-12-07T09:00:00.000Z',
        },
      },
    });
    const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
    const catalogStorage = createMemoryCatalogStorage();
    const cache = createTestCatalogCacheWriter(catalogStorage);
    const fp = await computeTokenFingerprint(token);
    await cache.writeHighlights(cfgUuid, {
      version: 1,
      tokenFingerprint: fp,
      highlightsSyncedThrough: '2026-12-07T09:00:00.000Z',
      byDocId: {},
    });

    const timeline: string[] = [];
    let markDoc1Writing!: () => void;
    const doc1Writing = new Promise<void>((r) => {
      markDoc1Writing = r;
    });
    let releaseDoc1Write!: () => void;
    const doc1WriteGate = new Promise<void>((r) => {
      releaseDoc1Write = r;
    });
    let syncFetchCount = 0;
    let markResumedSyncStarted!: () => void;
    const resumedSyncStarted = new Promise<void>((r) => {
      markResumedSyncStarted = r;
    });

    const origCreatePage = env.sdk.Editor.createPage;
    env.sdk.Editor.createPage = vi.fn(async (title: string, props?: unknown, opts?: unknown) => {
      timeline.push(`createPage:${title}`);
      if (title === 'Sync Doc 1') {
        markDoc1Writing();
        await doc1WriteGate;
      }
      return await origCreatePage(title, props as never, opts as never);
    }) as typeof env.sdk.Editor.createPage;

    env.sdk.Editor.insertAtEditingCursor = vi.fn(async (text: string) => {
      timeline.push(`insertRef:${text}`);
    });

    const syncDocs: RawReaderItem[] = [
      {
        id: 'sync-doc-1',
        category: 'article',
        location: 'later',
        parent_id: null,
        title: 'Sync Doc 1',
        notes: 'Sync note 1',
        tags: {},
        saved_at: '2026-12-07T09:05:00.000Z',
        updated_at: '2026-12-07T09:05:00.000Z',
      },
      {
        id: 'sync-doc-2',
        category: 'article',
        location: 'later',
        parent_id: null,
        title: 'Sync Doc 2',
        notes: 'Sync note 2',
        tags: {},
        saved_at: '2026-12-07T09:06:00.000Z',
        updated_at: '2026-12-07T09:06:00.000Z',
      },
    ];

    const listPage = mockListPage(
      async (_tok: string, params: ReaderListParams = {}): Promise<ReaderListPageResponse> => {
        if (params.id === 'import-doc-99') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [
              {
                id: 'import-doc-99',
                category: 'article',
                location: 'later',
                parent_id: null,
                title: 'Manual Import Target',
                notes: '',
                tags: {},
                saved_at: '2026-12-07T09:10:00.000Z',
                updated_at: '2026-12-07T09:10:00.000Z',
              },
            ],
          };
        }
        if (params.category === 'highlight' || params.category === 'note' || params.location) {
          return { count: 0, nextPageCursor: null, results: [] };
        }
        if (params.updatedAfter) {
          syncFetchCount += 1;
          timeline.push(`sync:fetch:${syncFetchCount}`);
          if (syncFetchCount === 2) {
            markResumedSyncStarted();
          }
          return { count: syncDocs.length, nextPageCursor: null, results: syncDocs };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const controller = createTestController({
      sdk: env.sdk,
      readerClient: { verifyAuth: mockVerifyAuth(async () => true), listPage },
      settingsAdapter: env.settingsAdapter,
      catalogStorage,
      settleInsert: async () => undefined,
      now: () => Date.parse('2026-12-07T10:00:00.000Z'),
    });

    await controller.boot();
    const firstSyncPromise = controller.triggerSync('readwise-reader', 'manual');
    await doc1Writing;

    expect(await controller.openImportPicker('readwise-reader', 'editor-block-uuid')).toEqual({
      ok: true,
    });
    const importPromise = controller.confirmImport(
      'readwise-reader',
      'import-doc-99',
      'Manual Import Target',
    );
    releaseDoc1Write();

    const firstSyncOutcome = await firstSyncPromise;
    expect(firstSyncOutcome?.kind).toBe('completed');
    if (
      firstSyncOutcome?.kind === 'completed' &&
      firstSyncOutcome.nextCursor.kind === 'readwise-reader'
    ) {
      expect(firstSyncOutcome.preempted).toBe(true);
      expect(firstSyncOutcome.nextCursor.lastUpdatedAfter).toBe('2026-12-07T09:00:00.000Z');
    }

    const importRes = await importPromise;
    expect(importRes.ok).toBe(true);

    await resumedSyncStarted;
    await new Promise((r) => setTimeout(r, 20));

    const insertIdx = timeline.findIndex((e) => e.startsWith('insertRef:[['));
    const resumeFetchIdx = timeline.indexOf('sync:fetch:2');
    expect(insertIdx).toBeGreaterThan(-1);
    expect(resumeFetchIdx).toBeGreaterThan(insertIdx);
    expect(
      env.getStoredSettings().byConfigPageUuid[cfgUuid]?.sources['readwise-reader'].cursor
        .lastUpdatedAfter,
    ).toBe('2026-12-07T09:06:00.000Z');
    await controller.dispose();
  });

  it('saveSourceSettings aligns includePureFeed and supports rebuildCatalogCache & loadLocalAnchoredReferences', async () => {
    const { fixture, config } = createProvisionedGraphFixture('graph-feed-align');
    const cfgUuid = fixture.configPage!.uuid;
    const token = 'rw_feed_align_12345';
    fixture.anchoredEntities = [
      {
        ':db/id': 901,
        ':block/uuid': 'anchored-ref-uuid-901',
        ':block/title': 'Local Renamed Reference',
        [INTERNAL_PROPS.sourceAnchors.ident]: [
          makeAnchorKey('readwise-reader', 'doc', 'doc-lib-1'),
        ],
      },
    ];
    const configWithFeed: GraphSharedConfigV3 = {
      ...config,
      sources: {
        ...config.sources,
        'readwise-reader': {
          ...config.sources['readwise-reader'],
          importRules: { includePureFeed: true },
        },
      },
    };
    fixture.configPage!.rawConfig = serializeGraphSharedConfig(configWithFeed);

    const local = makeLocalGraphState({
      readwise: { accessToken: token, enabled: true },
    });
    const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
    const catalogStorage = createMemoryCatalogStorage();
    const cache = createTestCatalogCacheWriter(catalogStorage);
    const fp = await computeTokenFingerprint(token);

    await cache.writeDocs(cfgUuid, {
      version: 2,
      sourceId: 'readwise-reader',
      tokenFingerprint: fp,
      includesPureFeed: true,
      completeness: 'complete',
      lastUpdatedAfter: '2026-12-07T09:00:00.000Z',
      lastVersion: null,
      lastSyncedAt: '2026-12-07T09:00:00.000Z',
      entries: [
        {
          sourceId: 'readwise-reader',
          remoteDocId: 'doc-lib-1',
          title: 'Library Article',
          authors: [],
          publication: null,
          sourceUrl: null,
          readerUrl: null,
          tags: [],
          category: 'article',
          location: 'later',
          hasHighlight: false,
          hasDocumentNote: false,
          savedAt: '2026-12-07T08:00:00.000Z',
          updatedAt: '2026-12-07T09:00:00.000Z',
          sortTimestampMs: Date.parse('2026-12-07T09:00:00.000Z'),
        },
        {
          sourceId: 'readwise-reader',
          remoteDocId: 'doc-pure-feed-1',
          title: 'Pure Feed Post',
          authors: [],
          publication: null,
          sourceUrl: null,
          readerUrl: null,
          tags: [],
          category: 'rss',
          location: 'feed',
          hasHighlight: false,
          hasDocumentNote: false,
          savedAt: '2026-12-07T08:30:00.000Z',
          updatedAt: '2026-12-07T08:30:00.000Z',
          sortTimestampMs: Date.parse('2026-12-07T08:30:00.000Z'),
        },
      ],
    });

    const requestedParams: ReaderListParams[] = [];
    const listPage = mockListPage(
      async (_tok: string, params: ReaderListParams = {}): Promise<ReaderListPageResponse> => {
        requestedParams.push(params);
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: params.location === 'feed' ? 'doc-pure-feed-2' : 'doc-rebuilt',
              category: params.location === 'feed' ? 'rss' : 'article',
              location: params.location === 'feed' ? 'feed' : 'later',
              parent_id: null,
              title: params.location === 'feed' ? 'Widened Feed Post' : 'Rebuilt Article',
              notes: '',
              tags: {},
              saved_at: '2026-12-07T09:30:00.000Z',
              updated_at: '2026-12-07T09:30:00.000Z',
            },
          ],
        };
      },
    );

    const controller = createTestController({
      sdk: env.sdk,
      readerClient: { verifyAuth: mockVerifyAuth(async () => true), listPage },
      settingsAdapter: env.settingsAdapter,
      catalogStorage,
    });

    await controller.boot();
    const anchored = await controller.loadLocalAnchoredReferences('readwise-reader');
    expect(anchored.get('doc-lib-1')?.title).toBe('Local Renamed Reference');

    expect(
      (
        await controller.saveSourceSettings('readwise-reader', {
          importRules: { includePureFeed: false },
        })
      ).ok,
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(listPage).not.toHaveBeenCalled();
    expect(
      controller.getSnapshot().catalogs['readwise-reader'].entries.map((e) => e.remoteDocId),
    ).toEqual(['doc-lib-1']);

    expect(
      (
        await controller.saveSourceSettings('readwise-reader', {
          importRules: { includePureFeed: true },
        })
      ).ok,
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(requestedParams).toEqual([{ location: 'feed' }]);

    requestedParams.length = 0;
    await controller.rebuildCatalogCache('readwise-reader');
    expect(requestedParams).toEqual([{}]);
    expect(
      controller.getSnapshot().catalogs['readwise-reader'].entries.map((e) => e.remoteDocId),
    ).toEqual(['doc-rebuilt']);
    await controller.dispose();
  });

  it('tracks locale across boot, openSettingsPanel, and openImportPicker, and guards post-dispose calls', async () => {
    const { fixture } = createProvisionedGraphFixture('graph-locale');
    const cfgUuid = fixture.configPage!.uuid;
    const local = makeLocalGraphState({
      readwise: { accessToken: 'rw_locale_token', enabled: true },
    });
    const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
    let preferredLanguage: string | undefined = 'zh-CN';
    env.sdk.App.getUserConfigs = vi.fn(async () => ({ preferredLanguage }) as never);

    const controller = createTestController({
      sdk: env.sdk,
      readerClient: {
        verifyAuth: mockVerifyAuth(async () => true),
        listPage: mockListPage(async () => ({ count: 0, nextPageCursor: null, results: [] })),
      },
      settingsAdapter: env.settingsAdapter,
    });

    expect(controller.getSnapshot().locale).toBe('en');
    expect((await controller.boot()).locale).toBe('zh-CN');

    preferredLanguage = 'en';
    controller.openSettingsPanel('sync');
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getSnapshot().locale).toBe('en');

    preferredLanguage = 'zh-Hans';
    expect((await controller.openImportPicker('readwise-reader')).ok).toBe(true);
    expect(controller.getSnapshot().locale).toBe('zh-CN');

    const listener = vi.fn();
    controller.subscribe(listener);
    await Promise.all([controller.dispose(), controller.dispose()]);
    expect(listener).not.toHaveBeenCalled();
    expect(controller.getSnapshot().uiSurface).toEqual({ kind: 'closed' });
    expect(controller.cancelSync('readwise-reader')).toBe(false);
    expect(await controller.triggerSync('readwise-reader')).toBeNull();
    expect(await controller.enableAutoSync('readwise-reader')).toBeNull();
    expect((await controller.testSourceCredentials('readwise-reader', 'rw')).ok).toBe(false);
    expect((await controller.openImportPicker('readwise-reader')).ok).toBe(false);
    expect((await controller.confirmImport('readwise-reader', 'doc-1')).ok).toBe(false);
    expect((await controller.initializeSchema(createDefaultGraphConfig())).ok).toBe(false);
    expect((await controller.saveSchemaConfig(createDefaultGraphConfig())).ok).toBe(false);
    expect((await controller.saveSourceSettings('readwise-reader', {})).ok).toBe(false);
  });

  it('aborts active sync and fences active import on handleGraphChanged()', async () => {
    const { fixture: graphA } = createProvisionedGraphFixture('graph-a');
    const graphB = createEmptyGraphFixture('graph-b', false);
    const cfgUuidA = graphA.configPage!.uuid;
    const localA = makeLocalGraphState({
      readwise: { accessToken: 'rw_token_a', enabled: true, autoSyncEnabled: true },
    });
    const env = createMockControllerEnv(graphA, makeSettingsV2({ [cfgUuidA]: localA }));
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');

    let capturedSignal: AbortSignal | undefined;
    let markStarted!: () => void;
    const listStarted = new Promise<void>((r) => {
      markStarted = r;
    });

    const controller = createTestController({
      sdk: env.sdk,
      readerClient: {
        verifyAuth: mockVerifyAuth(async () => true),
        listPage: mockListPage(async (_t, _p, signal) => {
          capturedSignal = signal;
          markStarted();
          return await new Promise<ReaderListPageResponse>((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        }),
      },
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();
    const syncPromise = controller.triggerSync('readwise-reader', 'manual');
    await listStarted;

    env.switchGraph(graphB);
    const snapAfter = await controller.handleGraphChanged();
    await syncPromise;

    expect(capturedSignal?.aborted).toBe(true);
    expect(clock.getNextFireAtIso()).toBeNull();
    expect(snapAfter.graph.status).toBe('unsupported_graph');
    expect(snapAfter.sources['readwise-reader'].status).toBe('disconnected');
    await controller.dispose();
  });

  it('notifies closed-panel sync summaries with poll dedup, manual always-notify, severity distinction, and panel-open suppression', async () => {
    const { fixture } = createProvisionedGraphFixture('graph-sync-notify');
    const cfgUuid = fixture.configPage!.uuid;
    const dupPageAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-dup-page');
    const dupBlockAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl-dup-block');
    const okPageAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-ok-page');

    fixture.anchoredEntities = [
      {
        ':db/id': 700,
        ':block/uuid': 'ok-page-uuid',
        ':block/title': 'OK Page',
        ':block/created-at': 1000,
        ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.page }],
        [INTERNAL_PROPS.sourceAnchors.ident]: [okPageAnchor],
      },
      {
        ':db/id': 710,
        ':block/uuid': 'hl-dup-1',
        ':block/title': 'HL Copy 1',
        ':block/created-at': 1010,
        ':block/page': { ':db/id': 700 },
        ':block/parent': { ':db/id': 700 },
        [INTERNAL_PROPS.sourceAnchors.ident]: [dupBlockAnchor],
      },
      {
        ':db/id': 711,
        ':block/uuid': 'hl-dup-2',
        ':block/title': 'HL Copy 2',
        ':block/created-at': 1020,
        ':block/page': { ':db/id': 700 },
        ':block/parent': { ':db/id': 700 },
        [INTERNAL_PROPS.sourceAnchors.ident]: [dupBlockAnchor],
      },
    ];

    const local = makeLocalGraphState({
      readwise: { accessToken: 'rw_notify_token', enabled: true },
    });
    const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
    env.sdk.App.getUserConfigs = vi.fn(async () => ({ preferredLanguage: 'zh-CN' }) as never);
    const showMsgSpy = env.sdk.UI.showMsg as ReturnType<typeof vi.fn>;

    let mode: 'empty' | 'fatal' | 'auth' | 'doc_and_dup' = 'empty';
    const listPage = mockListPage(async (_token: string, params?: ReaderListParams): Promise<ReaderListPageResponse> => {
      if (mode === 'fatal') {
        throw makeReadwiseTransientError('Temporary 503', { status: 503 });
      }
      if (mode === 'auth') {
        throw makeReadwiseAuthError('Invalid token');
      }
      if (mode === 'doc_and_dup' && params?.updatedAfter) {
        return {
          count: 2,
          nextPageCursor: null,
          results: [
            {
              id: 'doc-dup-page',
              category: 'article',
              location: 'later',
              parent_id: null,
              title: 'Dup Page Doc',
              notes: 'Note',
              tags: {},
              saved_at: '2026-12-05T10:00:00.000Z',
              updated_at: '2026-12-05T10:01:00.000Z',
            },
            {
              id: 'doc-fail-write',
              category: 'article',
              location: 'later',
              parent_id: null,
              title: 'Write Fail Doc',
              notes: 'Note',
              tags: {},
              saved_at: '2026-12-05T10:00:00.000Z',
              updated_at: '2026-12-05T10:02:00.000Z',
            },
          ],
        };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const origCreatePage = env.sdk.Editor.createPage;
    env.sdk.Editor.createPage = vi.fn(async (title: string, props?: unknown, opts?: unknown) => {
      if (title === 'Write Fail Doc') {
        throw new Error('Write failure');
      }
      return origCreatePage(title, props as never, opts as never);
    }) as typeof env.sdk.Editor.createPage;

    const controller = createTestController({
      sdk: env.sdk,
      readerClient: { verifyAuth: mockVerifyAuth(async () => true), listPage },
      settingsAdapter: env.settingsAdapter,
    });

    await controller.boot();

    controller.openSettingsPanel('sync');
    await controller.triggerSync('readwise-reader', 'poll');
    expect(showMsgSpy).not.toHaveBeenCalled();

    controller.closeUiSurface();
    await controller.triggerSync('readwise-reader', 'poll');
    expect(showMsgSpy).toHaveBeenCalledTimes(1);
    expect(showMsgSpy).toHaveBeenLastCalledWith(
      getMessages('zh-CN').duplicateConflicts.syncSummaryOnlyDuplicates('Readwise', 1),
      'warning',
    );

    await controller.triggerSync('readwise-reader', 'poll');
    expect(showMsgSpy).toHaveBeenCalledTimes(1);

    await controller.triggerSync('readwise-reader', 'manual');
    expect(showMsgSpy).toHaveBeenCalledTimes(2);
    expect(showMsgSpy).toHaveBeenLastCalledWith(
      getMessages('zh-CN').duplicateConflicts.syncSummaryOnlyDuplicates('Readwise', 1),
      'warning',
    );

    fixture.anchoredEntities.push(
      {
        ':db/id': 720,
        ':block/uuid': 'dup-page-1',
        ':block/title': 'Dup Page A',
        ':block/created-at': 1000,
        ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.page }],
        [INTERNAL_PROPS.sourceAnchors.ident]: [dupPageAnchor],
      },
      {
        ':db/id': 721,
        ':block/uuid': 'dup-page-2',
        ':block/title': 'Dup Page B',
        ':block/created-at': 2000,
        ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.page }],
        [INTERNAL_PROPS.sourceAnchors.ident]: [dupPageAnchor],
      },
    );
    mode = 'doc_and_dup';
    await controller.triggerSync('readwise-reader', 'poll');
    expect(showMsgSpy).toHaveBeenCalledTimes(3);
    expect(showMsgSpy).toHaveBeenLastCalledWith(
      getMessages('zh-CN').duplicateConflicts.syncSummaryMixed('Readwise', 1, 2),
      'error',
    );

    mode = 'fatal';
    await controller.triggerSync('readwise-reader', 'poll');
    expect(showMsgSpy).toHaveBeenCalledTimes(4);
    expect(showMsgSpy).toHaveBeenLastCalledWith(
      getMessages('zh-CN').duplicateConflicts.syncSummaryFatal('Readwise'),
      'error',
    );

    mode = 'empty';
    fixture.anchoredEntities = [];
    await controller.triggerSync('readwise-reader', 'poll');
    expect(showMsgSpy).toHaveBeenCalledTimes(4);

    mode = 'auth';
    await controller.triggerSync('readwise-reader', 'poll');
    expect(showMsgSpy).toHaveBeenCalledTimes(5);
    expect(showMsgSpy).toHaveBeenLastCalledWith(
      getMessages('zh-CN').duplicateConflicts.syncSummaryFatal('Readwise'),
      'error',
    );
    expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('disconnected');

    await controller.dispose();
  });

  it('handles confirmImport duplicate_page (picker stays open, 0 writes, no extra toast) and block duplicate (closes picker, inserts ref, fires T1 toast, records importDuplicateConflicts)', async () => {
    const { fixture } = createProvisionedGraphFixture('graph-import-dups');
    const cfgUuid = fixture.configPage!.uuid;
    const dupPageAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-imp-dup-page');
    const okPageAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-imp-block-dup');
    const dupHlAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl-imp-dup-1');

    fixture.anchoredEntities = [
      {
        ':db/id': 801,
        ':block/uuid': 'imp-dup-page-1',
        ':block/title': 'Dup Page One',
        ':block/created-at': 1000,
        ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.page }],
        [INTERNAL_PROPS.sourceAnchors.ident]: [dupPageAnchor],
      },
      {
        ':db/id': 802,
        ':block/uuid': 'imp-dup-page-2',
        ':block/title': 'Dup Page Two',
        ':block/created-at': 2000,
        ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.page }],
        [INTERNAL_PROPS.sourceAnchors.ident]: [dupPageAnchor],
      },
      {
        ':db/id': 810,
        ':block/uuid': 'imp-ok-page-uuid',
        ':block/title': 'Page With Dup Block',
        ':block/created-at': 1000,
        ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.page }],
        [INTERNAL_PROPS.sourceAnchors.ident]: [okPageAnchor],
      },
      {
        ':db/id': 811,
        ':block/uuid': 'imp-hl-copy-1',
        ':block/title': 'HL Copy 1',
        ':block/created-at': 1010,
        ':block/page': { ':db/id': 810 },
        ':block/parent': { ':db/id': 810 },
        [INTERNAL_PROPS.sourceAnchors.ident]: [dupHlAnchor],
      },
      {
        ':db/id': 812,
        ':block/uuid': 'imp-hl-copy-2',
        ':block/title': 'HL Copy 2',
        ':block/created-at': 1020,
        ':block/page': { ':db/id': 810 },
        ':block/parent': { ':db/id': 810 },
        [INTERNAL_PROPS.sourceAnchors.ident]: [dupHlAnchor],
      },
    ];

    const local = makeLocalGraphState({
      readwise: { accessToken: 'rw_import_dups_token', enabled: true },
    });
    const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
    env.sdk.App.getUserConfigs = vi.fn(async () => ({ preferredLanguage: 'zh-CN' }) as never);
    const showMsgSpy = env.sdk.UI.showMsg as ReturnType<typeof vi.fn>;

    const listPage = mockListPage(async (_token: string, params?: ReaderListParams): Promise<ReaderListPageResponse> => {
      if (params?.id === 'doc-imp-dup-page') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'doc-imp-dup-page',
              category: 'article',
              location: 'later',
              parent_id: null,
              title: 'Dup Page Remote',
              notes: '',
              tags: {},
              saved_at: '2026-12-07T09:00:00.000Z',
              updated_at: '2026-12-07T10:00:00.000Z',
            },
          ],
        };
      }
      if (params?.id === 'doc-imp-block-dup') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'doc-imp-block-dup',
              category: 'article',
              location: 'later',
              parent_id: null,
              title: 'Page With Dup Block',
              summary: 'Fresh summary',
              notes: '',
              tags: {},
              saved_at: '2026-12-07T09:00:00.000Z',
              updated_at: '2026-12-07T10:00:00.000Z',
            },
          ],
        };
      }
      if (params?.category === 'highlight') {
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'hl-imp-dup-1',
              category: 'highlight',
              parent_id: 'doc-imp-block-dup',
              content: 'Updated duplicate highlight',
              notes: '',
              tags: {},
              url: 'https://read.readwise.io/read/hl-imp-dup-1',
              location_offset: 10,
              created_at: '2026-12-07T09:00:00.000Z',
              updated_at: '2026-12-07T10:00:00.000Z',
            },
          ],
        };
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const controller = createTestController({
      sdk: env.sdk,
      readerClient: { verifyAuth: mockVerifyAuth(async () => true), listPage },
      settingsAdapter: env.settingsAdapter,
    });

    await controller.boot();
    expect((await controller.openImportPicker('readwise-reader')).ok).toBe(true);
    expect(controller.getSnapshot().uiSurface.kind).toBe('import_picker');

    env.graphWriteCalls.length = 0;
    const dupPageRes = await controller.confirmImport('readwise-reader', 'doc-imp-dup-page');
    expect(dupPageRes.ok).toBe(false);
    if (!dupPageRes.ok) {
      expect(dupPageRes.kind).toBe('duplicate_page');
      expect(dupPageRes.descriptor.kind).toBe('import_duplicate_page');
    }
    expect(controller.getSnapshot().uiSurface.kind).toBe('import_picker');
    expect(env.graphWriteCalls).toHaveLength(0);
    expect(showMsgSpy).not.toHaveBeenCalled();

    const sourceAfterPageDup = controller.getSnapshot().sources['readwise-reader'];
    expect(sourceAfterPageDup.status).toBe('idle');
    if (sourceAfterPageDup.status === 'idle') {
      expect(sourceAfterPageDup.importDuplicateConflicts?.map((c) => c.key)).toEqual([
        dupPageAnchor,
      ]);
    }

    const blockDupRes = await controller.confirmImport('readwise-reader', 'doc-imp-block-dup');
    expect(blockDupRes.ok).toBe(true);
    if (blockDupRes.ok) {
      expect(blockDupRes.duplicateConflicts).toHaveLength(1);
      expect(blockDupRes.duplicateConflicts?.[0]?.key).toBe(dupHlAnchor);
    }
    expect(controller.getSnapshot().uiSurface).toEqual({ kind: 'closed' });
    expect(env.graphWriteCalls.some((c) => c.startsWith('insertAtEditingCursor:'))).toBe(true);
    expect(showMsgSpy).toHaveBeenCalledTimes(1);
    expect(showMsgSpy).toHaveBeenLastCalledWith(
      getMessages('zh-CN').duplicateConflicts.importBlockSkipToast('Page With Dup Block', 1),
      'warning',
    );

    const sourceAfterBlockDup = controller.getSnapshot().sources['readwise-reader'];
    if (sourceAfterBlockDup.status === 'idle') {
      expect(sourceAfterBlockDup.importDuplicateConflicts?.map((c) => c.key)).toEqual([
        dupPageAnchor,
        dupHlAnchor,
      ]);
    }

    fixture.anchoredEntities = fixture.anchoredEntities.filter((e) => e[':db/id'] !== 802);
    expect((await controller.openImportPicker('readwise-reader')).ok).toBe(true);
    const resolvedPageImport = await controller.confirmImport(
      'readwise-reader',
      'doc-imp-dup-page',
    );
    expect(resolvedPageImport.ok).toBe(true);
    const sourceAfterResolve = controller.getSnapshot().sources['readwise-reader'];
    if (sourceAfterResolve.status === 'idle') {
      expect(sourceAfterResolve.importDuplicateConflicts?.map((c) => c.key)).toEqual([dupHlAnchor]);
    }

    fixture.anchoredEntities = fixture.anchoredEntities.filter((e) => e[':db/id'] !== 812);
    await controller.triggerSync('readwise-reader', 'manual');
    const sourceAfterSync = controller.getSnapshot().sources['readwise-reader'];
    if (sourceAfterSync.status === 'idle') {
      expect(sourceAfterSync.importDuplicateConflicts).toBeUndefined();
      expect(sourceAfterSync.lastReport?.duplicateConflicts).toBeUndefined();
    }

    await controller.dispose();
  });

  it('preserves, merges, resolves, and clears importDuplicateConflicts across FSM source transitions', () => {
    const conflictA: DuplicateAnchorConflict = {
      kind: 'page',
      sourceId: 'readwise-reader',
      key: makeAnchorKey('readwise-reader', 'doc', 'doc-a'),
      remoteDocId: 'doc-a',
      docTitle: 'Doc A',
      copies: [
        { entityId: 1, uuid: 'u1', title: 'Doc A 1', isPage: true },
        { entityId: 2, uuid: 'u2', title: 'Doc A 2', isPage: true },
      ],
    };
    const conflictB: DuplicateAnchorConflict = {
      kind: 'block',
      sourceId: 'readwise-reader',
      key: makeAnchorKey('readwise-reader', 'highlight', 'hl-b'),
      blockRole: 'highlight',
      copies: [
        { entityId: 3, uuid: 'u3', title: 'HL 1', isPage: false },
        { entityId: 4, uuid: 'u4', title: 'HL 2', isPage: false },
      ],
    };

    let state = createInitialSourceLifecycleState();
    state = reduceSourceLifecycle(state, { type: 'SOURCE_CONNECTED', nextPollAt: null });
    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_IMPORT_STARTED',
      activeImport: {
        importId: 'imp-1',
        remoteDocId: 'doc-a',
        title: 'Doc A',
        phase: 'fetching_doc',
        startedAt: '2026-12-07T10:00:00.000Z',
      },
    });
    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_IMPORT_COMPLETED',
      nextPollAt: null,
      duplicateConflicts: [conflictA],
    });
    expect(state.status).toBe('idle');
    if (state.status !== 'idle') {
      return;
    }
    expect(state.importDuplicateConflicts).toEqual([conflictA]);

    state = reduceSourceLifecycle(state, { type: 'SOURCE_QUEUED', trigger: 'poll' });
    expect(state.status === 'queued' && state.importDuplicateConflicts).toEqual([conflictA]);
    state = reduceSourceLifecycle(state, { type: 'SOURCE_DEQUEUED', nextPollAt: null });
    expect(state.status === 'idle' && state.importDuplicateConflicts).toEqual([conflictA]);
    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_SCHEDULE_UPDATED',
      nextPollAt: '2026-12-07T10:30:00.000Z',
    });
    expect(state.status === 'idle' && state.importDuplicateConflicts).toEqual([conflictA]);
    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_SYNC_STARTED',
      run: {
        runId: 's1',
        trigger: 'poll',
        phase: 'loading_snapshot',
        startedAt: '2026-12-07T10:01:00.000Z',
        processedDocs: 0,
        totalDocs: 0,
        cancellable: true,
      },
    });
    expect(state.status === 'syncing' && state.importDuplicateConflicts).toEqual([conflictA]);
    state = reduceSourceLifecycle(state, { type: 'SOURCE_SYNC_PROGRESS', processedDocs: 1 });
    expect(state.status === 'syncing' && state.importDuplicateConflicts).toEqual([conflictA]);
    state = reduceSourceLifecycle(state, { type: 'SOURCE_SYNC_PREEMPTED' });
    expect(state.status === 'idle' && state.importDuplicateConflicts).toEqual([conflictA]);

    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_IMPORT_STARTED',
      activeImport: {
        importId: 'imp-2',
        remoteDocId: 'doc-b',
        title: 'Doc B',
        phase: 'fetching_doc',
        startedAt: '2026-12-07T10:02:00.000Z',
      },
    });
    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_IMPORT_PROGRESS',
      phase: 'writing_graph',
    });
    expect(state.status === 'importing' && state.importDuplicateConflicts).toEqual([conflictA]);
    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_IMPORT_COMPLETED',
      nextPollAt: null,
      duplicateConflicts: [conflictB],
      resolvedDocKey: makeAnchorKey('readwise-reader', 'doc', 'doc-a'),
    });
    expect(state.status === 'idle' && state.importDuplicateConflicts).toEqual([conflictB]);

    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_SYNC_STARTED',
      run: {
        runId: 's2',
        trigger: 'manual',
        phase: 'loading_snapshot',
        startedAt: '2026-12-07T10:03:00.000Z',
        processedDocs: 0,
        totalDocs: 0,
        cancellable: true,
      },
    });
    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_SYNC_COMPLETED',
      nextPollAt: null,
      report: {
        runId: 's2',
        trigger: 'manual',
        startedAt: '2026-12-07T10:03:00.000Z',
        finishedAt: '2026-12-07T10:03:01.000Z',
        status: 'success',
        fullRescan: false,
        fetchedDocCount: 0,
        admittedDocCount: 0,
        createdPages: 0,
        updatedPages: 0,
        noOpDocs: 0,
        createdBlocks: 0,
        updatedBlocks: 0,
        totalWriteCalls: 0,
        warnings: [],
        docErrors: [],
        fatalError: null,
      },
    });
    expect(state.status === 'idle' && state.importDuplicateConflicts).toBeUndefined();

    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_IMPORT_STARTED',
      activeImport: {
        importId: 'imp-3',
        remoteDocId: 'doc-a',
        title: 'Doc A',
        phase: 'fetching_doc',
        startedAt: '2026-12-07T10:04:00.000Z',
      },
    });
    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_IMPORT_COMPLETED',
      nextPollAt: null,
      duplicateConflicts: [conflictA],
    });
    expect(state.status === 'idle' && state.importDuplicateConflicts).toEqual([conflictA]);
    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_SYNC_STARTED',
      run: {
        runId: 's-cancel',
        trigger: 'manual',
        phase: 'checking_auth',
        startedAt: '2026-12-07T10:04:10.000Z',
        processedDocs: 0,
        totalDocs: 0,
        cancellable: true,
      },
    });
    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_SYNC_COMPLETED',
      nextPollAt: null,
      report: {
        runId: 's-cancel',
        trigger: 'manual',
        startedAt: '2026-12-07T10:04:10.000Z',
        finishedAt: '2026-12-07T10:04:11.000Z',
        status: 'cancelled',
        fullRescan: false,
        fetchedDocCount: 0,
        admittedDocCount: 0,
        createdPages: 0,
        updatedPages: 0,
        noOpDocs: 0,
        createdBlocks: 0,
        updatedBlocks: 0,
        totalWriteCalls: 0,
        warnings: [],
        docErrors: [],
        fatalError: null,
      },
    });
    expect(state.status === 'idle' && state.importDuplicateConflicts).toEqual([conflictA]);

    const blockConflictForDocA = {
      kind: 'block' as const,
      sourceId: 'readwise-reader' as const,
      key: makeAnchorKey('readwise-reader', 'highlight', 'hl-a1'),
      remoteDocId: 'doc-a',
      blockRole: 'highlight' as const,
      docTitle: 'Doc A',
      copies: [
        { entityId: 21, uuid: 'b1', title: 'H1', isPage: false, pageTitle: 'Doc A' },
        { entityId: 22, uuid: 'b2', title: 'H1', isPage: false, pageTitle: 'Other' },
      ],
    };
    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_IMPORT_STARTED',
      activeImport: {
        importId: 'imp-3b',
        remoteDocId: 'doc-a',
        title: 'Doc A',
        phase: 'fetching_doc',
        startedAt: '2026-12-07T10:04:20.000Z',
      },
    });
    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_IMPORT_COMPLETED',
      nextPollAt: null,
      duplicateConflicts: [blockConflictForDocA],
      resolvedDocKey: makeAnchorKey('readwise-reader', 'doc', 'doc-a'),
    });
    expect(state.status === 'idle' && state.importDuplicateConflicts).toEqual([blockConflictForDocA]);
    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_IMPORT_STARTED',
      activeImport: {
        importId: 'imp-3c',
        remoteDocId: 'doc-a',
        title: 'Doc A',
        phase: 'fetching_doc',
        startedAt: '2026-12-07T10:04:30.000Z',
      },
    });
    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_IMPORT_COMPLETED',
      nextPollAt: null,
      resolvedDocKey: makeAnchorKey('readwise-reader', 'doc', 'doc-a'),
    });
    expect(state.status === 'idle' && state.importDuplicateConflicts).toBeUndefined();

    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_IMPORT_STARTED',
      activeImport: {
        importId: 'imp-3d',
        remoteDocId: 'doc-a',
        title: 'Doc A',
        phase: 'fetching_doc',
        startedAt: '2026-12-07T10:04:40.000Z',
      },
    });
    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_IMPORT_COMPLETED',
      nextPollAt: null,
      duplicateConflicts: [conflictA],
    });
    expect(state.status === 'idle' && state.importDuplicateConflicts).toEqual([conflictA]);
    state = reduceSourceLifecycle(state, { type: 'SOURCE_CONNECTED', nextPollAt: null });
    expect(state.status === 'idle' && state.importDuplicateConflicts).toBeUndefined();

    state = reduceSourceLifecycle(state, {
      type: 'SOURCE_TOKEN_INVALIDATED',
      error: {
        code: SOURCE_ERROR_CODES.duplicateSourceAnchor,
        descriptor: { kind: 'token_invalid' },
        recoverable: true,
        occurredAt: '2026-12-07T10:05:00.000Z',
      },
    });
    expect(state.status).toBe('disconnected');
  });

  it('enforces global main-op exclusivity across Sync, Schema save/init, and Import while keeping saveSourceSettings on configWriteLock', async () => {
    const { fixture, config } = createProvisionedGraphFixture('graph-global-mutex');
    const cfgUuid = fixture.configPage!.uuid;
    const local = makeLocalGraphState({
      readwise: { accessToken: 'rw_mutex_token', enabled: true },
    });
    const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
    env.sdk.App.getUserConfigs = vi.fn(async () => ({ preferredLanguage: 'zh-CN' }) as never);

    let markSyncStarted!: () => void;
    const syncStarted = new Promise<void>((r) => {
      markSyncStarted = r;
    });
    let releaseSync!: () => void;
    const syncGate = new Promise<void>((r) => {
      releaseSync = r;
    });
    let markDeferredSyncRan!: () => void;
    const deferredSyncRan = new Promise<void>((r) => {
      markDeferredSyncRan = r;
    });
    let listCallCount = 0;

    const listPage = mockListPage(async () => {
      listCallCount += 1;
      if (listCallCount === 1) {
        markSyncStarted();
        await syncGate;
      } else {
        markDeferredSyncRan();
      }
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const controller = createTestController({
      sdk: env.sdk,
      readerClient: { verifyAuth: mockVerifyAuth(async () => true), listPage },
      settingsAdapter: env.settingsAdapter,
    });

    await controller.boot();
    expect(controller.getSnapshot().activeMainOp).toBeNull();

    const syncPromise = controller.triggerSync('readwise-reader', 'manual');
    await syncStarted;

    expect(controller.getSnapshot().activeMainOp).toMatchObject({
      kind: 'sync',
      sourceId: 'readwise-reader',
      trigger: 'manual',
    });

    const schemaDuringSync = await controller.saveSchemaConfig(config);
    expect(schemaDuringSync.ok).toBe(false);
    if (!schemaDuringSync.ok) {
      expect(schemaDuringSync.error.code).toBe('MAIN_OPERATION_BUSY');
      expect(schemaDuringSync.error.descriptor).toEqual({
        kind: 'main_operation_busy',
        activeOpKind: 'sync',
        sourceId: 'readwise-reader',
      });
      expect(formatUserError('zh-CN', schemaDuringSync.error)).toContain('Readwise');
      expect(formatUserError('en', schemaDuringSync.error)).toContain('Readwise');
    }
    expect(controller.getSnapshot().graph.status).toBe('ready');

    const sourceSettingsDuringSync = await controller.saveSourceSettings('readwise-reader', {
      pollIntervalMinutes: 45,
    });
    expect(sourceSettingsDuringSync.ok).toBe(true);

    const pickerDuringSync = await controller.openImportPicker('readwise-reader');
    expect(pickerDuringSync).toEqual({ ok: true });
    controller.closeUiSurface();

    releaseSync();
    await syncPromise;
    expect(controller.getSnapshot().activeMainOp).toBeNull();

    const origUpsert = env.sdk.Editor.upsertBlockProperty;
    let markSchemaWriteStarted!: () => void;
    const schemaWriteStarted = new Promise<void>((r) => {
      markSchemaWriteStarted = r;
    });
    let releaseSchemaWrite!: () => void;
    const schemaWriteGate = new Promise<void>((r) => {
      releaseSchemaWrite = r;
    });
    let gateNextConfigWrite = true;
    env.sdk.Editor.upsertBlockProperty = vi.fn(async (block, key, value, opts) => {
      if (gateNextConfigWrite && key === INTERNAL_PROPS.config.ident) {
        gateNextConfigWrite = false;
        markSchemaWriteStarted();
        await schemaWriteGate;
      }
      return origUpsert(block, key, value, opts);
    });

    const schemaSavePromise = controller.saveSchemaConfig(config);
    await schemaWriteStarted;

    expect(controller.getSnapshot().activeMainOp).toMatchObject({ kind: 'schema_save' });

    const concurrentSchemaSave = await controller.saveSchemaConfig(config);
    expect(concurrentSchemaSave.ok).toBe(false);
    if (!concurrentSchemaSave.ok) {
      expect(concurrentSchemaSave.error.code).toBe('MAIN_OPERATION_BUSY');
      expect(concurrentSchemaSave.error.descriptor).toEqual({
        kind: 'main_operation_busy',
        activeOpKind: 'schema_save',
      });
    }
    expect(controller.getSnapshot().graph.status).toBe('ready');

    const pickerDuringSchema = await controller.openImportPicker('readwise-reader');
    expect(pickerDuringSchema.ok).toBe(false);
    if (!pickerDuringSchema.ok) {
      expect(pickerDuringSchema.reason).toBe('busy_importing');
      expect(pickerDuringSchema.descriptor).toEqual({
        kind: 'main_operation_busy',
        activeOpKind: 'schema_save',
      });
      expect(pickerDuringSchema.message).toContain('Schema');
    }

    const importDuringSchema = await controller.confirmImport('readwise-reader', 'doc-blocked');
    expect(importDuringSchema.ok).toBe(false);
    if (!importDuringSchema.ok) {
      expect(importDuringSchema.kind).toBe('unavailable');
      expect(importDuringSchema.descriptor).toEqual({
        kind: 'main_operation_busy',
        activeOpKind: 'schema_save',
      });
      expect(importDuringSchema.message).toContain('Schema');
    }

    const deferredSyncOutcome = await controller.triggerSync('readwise-reader', 'manual');
    expect(deferredSyncOutcome).toBeNull();
    expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('queued');

    releaseSchemaWrite();
    const schemaSaveResult = await schemaSavePromise;
    expect(schemaSaveResult.ok).toBe(true);

    await deferredSyncRan;
    await new Promise((r) => setTimeout(r, 20));
    expect(controller.getSnapshot().activeMainOp).toBeNull();
    expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('idle');
    await controller.dispose();
  });

  it('rejects concurrent initializeSchema with MAIN_OPERATION_BUSY without breaking initializing state, and resets activeMainOp on graph switch', async () => {
    const freshFixture = createEmptyGraphFixture('graph-fresh-mutex', true);
    const nextGraph = createEmptyGraphFixture('graph-next-mutex', false);
    const env = createMockControllerEnv(freshFixture, makeSettingsV2());

    const origUpsert = env.sdk.Editor.upsertBlockProperty;
    let markInitStarted!: () => void;
    const initStarted = new Promise<void>((r) => {
      markInitStarted = r;
    });
    let releaseInit!: () => void;
    const initGate = new Promise<void>((r) => {
      releaseInit = r;
    });
    let gateInit = true;
    env.sdk.Editor.upsertBlockProperty = vi.fn(async (block, key, value, opts) => {
      if (gateInit && key === INTERNAL_PROPS.config.ident) {
        gateInit = false;
        markInitStarted();
        await initGate;
      }
      return origUpsert(block, key, value, opts);
    });

    const controller = createTestController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
    });

    await controller.boot();
    expect(controller.getSnapshot().graph.status).toBe('uninitialized');

    const draft = createDefaultGraphConfig('2026-12-07T10:00:00.000Z');
    const firstInitPromise = controller.initializeSchema(draft);
    await initStarted;

    expect(controller.getSnapshot().graph.status).toBe('initializing');
    expect(controller.getSnapshot().activeMainOp).toMatchObject({ kind: 'schema_init' });

    const secondInit = await controller.initializeSchema(draft);
    expect(secondInit.ok).toBe(false);
    if (!secondInit.ok) {
      expect(secondInit.error.code).toBe('MAIN_OPERATION_BUSY');
      expect(secondInit.error.descriptor).toEqual({
        kind: 'main_operation_busy',
        activeOpKind: 'schema_init',
      });
    }
    expect(controller.getSnapshot().graph.status).toBe('initializing');

    releaseInit();
    const firstInit = await firstInitPromise;
    expect(firstInit.ok).toBe(true);
    expect(controller.getSnapshot().graph.status).toBe('ready');
    expect(controller.getSnapshot().activeMainOp).toBeNull();

    let markSaveStarted!: () => void;
    const saveStarted = new Promise<void>((r) => {
      markSaveStarted = r;
    });
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((r) => {
      releaseSave = r;
    });
    let gateSave = true;
    env.sdk.Editor.upsertBlockProperty = vi.fn(async (block, key, value, opts) => {
      if (gateSave && key === INTERNAL_PROPS.config.ident) {
        gateSave = false;
        markSaveStarted();
        await saveGate;
      }
      return origUpsert(block, key, value, opts);
    });

    const savePromise = controller.saveSchemaConfig(firstInit.ok ? firstInit.config : draft);
    await saveStarted;
    expect(controller.getSnapshot().activeMainOp).toMatchObject({ kind: 'schema_save' });

    env.switchGraph(nextGraph);
    const afterSwitch = await controller.handleGraphChanged();
    releaseSave();
    const saveResult = await savePromise;

    expect(saveResult.ok).toBe(false);
    if (!saveResult.ok) {
      expect(saveResult.error.code).toBe('GRAPH_CHANGED');
    }
    expect(afterSwitch.graph.status).toBe('unsupported_graph');
    expect(afterSwitch.activeMainOp).toBeNull();
    await controller.dispose();
  });

  describe('per-source 3-state lifecycle, fault isolation, anti-silent-recreation, and shared recovery', () => {
    it('evaluates isSourceImportAvailable across all source and graph states including busy sync/import', async () => {
      const { fixture } = createProvisionedGraphFixture('graph-import-avail');
      const cfgUuid = fixture.configPage!.uuid;
      const local = makeLocalGraphState({
        readwise: { accessToken: 'rw_avail_tok', enabled: true },
        zotero: { apiKey: 'zt_avail_key', enabled: false },
      });
      const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
      const controller = createTestController({
        sdk: env.sdk,
        settingsAdapter: env.settingsAdapter,
      });

      const snap = await controller.boot();
      expect(isSourceImportAvailable(snap, 'readwise-reader', true)).toBe(true);
      expect(isSourceImportAvailable(snap, 'readwise-reader', false)).toBe(false);
      expect(isSourceImportAvailable(snap, 'zotero', true)).toBe(false);

      expect(
        isSourceImportAvailable(
          {
            ...snap,
            sources: {
              ...snap.sources,
              'readwise-reader': { status: 'queued', trigger: 'poll', lastReport: null },
            },
          },
          'readwise-reader',
        ),
      ).toBe(true);
      expect(
        isSourceImportAvailable(
          {
            ...snap,
            sources: {
              ...snap.sources,
              'readwise-reader': {
                status: 'syncing',
                run: {
                  runId: 'r1',
                  trigger: 'poll',
                  phase: 'fetching_remote',
                  startedAt: '2026-12-05T10:00:00.000Z',
                  processedDocs: 0,
                  totalDocs: 1,
                  cancellable: true,
                },
                lastReport: null,
              },
            },
          },
          'readwise-reader',
        ),
      ).toBe(true);
      expect(
        isSourceImportAvailable(
          {
            ...snap,
            sources: {
              ...snap.sources,
              'readwise-reader': {
                status: 'importing',
                activeImport: {
                  importId: 'i1',
                  remoteDocId: 'd1',
                  title: 'Doc',
                  phase: 'fetching_doc',
                  startedAt: '2026-12-05T10:00:00.000Z',
                },
                lastReport: null,
              },
            },
          },
          'readwise-reader',
        ),
      ).toBe(true);

      const readinessBeforePanel = snap.sourceSchemaReadiness;
      controller.openSettingsPanel('sync');
      expect(controller.getSnapshot().sourceSchemaReadiness).toBe(readinessBeforePanel);
      await controller.dispose();
    });

    it('isolates boot failures: shared invalid preserves local.enabled and auto-restores after saveSchemaConfig; single-source failure auto-disables enabled source while keeping unenabled silent', async () => {
      const { fixture, config } = createProvisionedGraphFixture('graph-boot-shared-recovery');
      fixture.props.delete(DEFAULT_PROP_TARGETS.title.ident);
      const cfgUuid = fixture.configPage!.uuid;
      const local = makeLocalGraphState({
        readwise: { accessToken: 'rw_recover_tok', enabled: true },
        zotero: { apiKey: 'zt_recover_key', enabled: false },
      });
      const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
      const showMsg = vi.fn(async () => undefined);
      env.sdk.UI = { showMsg } as never;

      const controller = createTestController({
        sdk: env.sdk,
        settingsAdapter: env.settingsAdapter,
      });

      const bootSnap = await controller.boot();
      expect(bootSnap.graph.status).toBe('invalid_config');
      expect(bootSnap.sources['readwise-reader']).toEqual({
        status: 'disconnected',
        reason: 'shared_schema_paused',
        lastError: null,
      });
      expect(bootSnap.sources.zotero).toEqual({
        status: 'disconnected',
        reason: 'disabled',
        lastError: null,
      });
      expect(bootSnap.localState?.sources['readwise-reader'].enabled).toBe(true);
      expect(showMsg).toHaveBeenCalledTimes(1);

      const refreshedBeforeFix = await controller.refreshSchemaCatalog();
      expect(refreshedBeforeFix.propertiesByIdent.has(DEFAULT_PROP_TARGETS.title.ident)).toBe(false);
      expect(controller.getSnapshot().graph.status).toBe('invalid_config');

      const saveRes = await controller.saveSchemaConfig(config);
      expect(saveRes.ok).toBe(true);
      const recoveredSnap = controller.getSnapshot();
      expect(recoveredSnap.graph.status).toBe('ready');
      expect(recoveredSnap.sources['readwise-reader'].status).toBe('idle');
      expect(recoveredSnap.sources.zotero).toEqual({
        status: 'disconnected',
        reason: 'disabled',
        lastError: null,
      });
      await controller.dispose();

      const { fixture: singleFix } = createProvisionedGraphFixture('graph-boot-single-iso');
      singleFix.props.delete(DEFAULT_PROP_TARGETS['reader-url'].ident);
      singleFix.props.delete(DEFAULT_PROP_TARGETS['zotero-url'].ident);
      const singleCfgUuid = singleFix.configPage!.uuid;
      const singleLocal = makeLocalGraphState({
        readwise: { accessToken: 'rw_iso_tok', enabled: true },
        zotero: { apiKey: '', enabled: false },
      });
      const singleEnv = createMockControllerEnv(
        singleFix,
        makeSettingsV2({ [singleCfgUuid]: singleLocal }),
      );
      const singleShowMsg = vi.fn(async () => undefined);
      singleEnv.sdk.UI = { showMsg: singleShowMsg } as never;

      const singleCtrl = createTestController({
        sdk: singleEnv.sdk,
        settingsAdapter: singleEnv.settingsAdapter,
      });
      const singleSnap = await singleCtrl.boot();
      expect(singleSnap.graph.status).toBe('ready');
      expect(singleSnap.sources['readwise-reader']).toMatchObject({
        status: 'disconnected',
        reason: 'schema_uninitialized',
      });
      expect(
        singleSnap.sources['readwise-reader'].status === 'disconnected' &&
          singleSnap.sources['readwise-reader'].lastError?.code,
      ).toBe(SOURCE_ERROR_CODES.sourceSchemaInvalid);
      expect(
        singleEnv.getStoredSettings().byConfigPageUuid[singleCfgUuid]?.sources['readwise-reader']
          .enabled,
      ).toBe(false);
      expect(singleSnap.sources.zotero).toEqual({
        status: 'disconnected',
        reason: 'schema_uninitialized',
        lastError: null,
      });
      expect(singleShowMsg).toHaveBeenCalledTimes(1);

      const pickerFail = await singleCtrl.openImportPicker('readwise-reader');
      expect(pickerFail).toMatchObject({
        ok: false,
        reason: 'source_schema_invalid',
      });
      await singleCtrl.dispose();
    });

    it('saveSchemaConfig merges only shared bindings and preserves persisted source bindings and rules', async () => {
      const { fixture, config } = createProvisionedGraphFixture('graph-shared-merge');
      const customZoteroConfig: GraphSharedConfigV3 = {
        ...config,
        sources: {
          ...config.sources,
          zotero: {
            admission: {
              ...config.sources.zotero.admission,
              syncTags: ['KeepMe'],
            },
          },
        },
        bindings: {
          ...config.bindings,
          props: {
            ...config.bindings.props,
            zoteroUrl: { enabled: false, target: { mode: 'default', defaultKey: 'zotero-url' } },
          },
          propOptions: {
            author: { includeAllCreatorRoles: false },
            zoteroTags: { excludeAutoTags: false },
          },
        },
      };
      fixture.configPage!.rawConfig = serializeGraphSharedConfig(customZoteroConfig);
      const env = createMockControllerEnv(fixture);
      const controller = createTestController({
        sdk: env.sdk,
        settingsAdapter: env.settingsAdapter,
      });
      await controller.boot();

      const staleSharedDraft: GraphSharedConfigV3 = {
        ...config,
        titleSanitization: {
          ...config.titleSanitization,
          slashReplacement: '_',
        },
        bindings: {
          ...config.bindings,
          props: {
            ...config.bindings.props,
            zoteroUrl: { enabled: true, target: { mode: 'default', defaultKey: 'zotero-url' } },
          },
          propOptions: {
            author: { includeAllCreatorRoles: true },
            zoteroTags: { excludeAutoTags: true },
          },
        },
      };

      const res = await controller.saveSchemaConfig(staleSharedDraft);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.config.titleSanitization.slashReplacement).toBe('_');
        expect(res.config.bindings.propOptions.author.includeAllCreatorRoles).toBe(true);
        expect(res.config.bindings.propOptions.zoteroTags.excludeAutoTags).toBe(false);
        expect(res.config.bindings.props.zoteroUrl.enabled).toBe(false);
        expect(res.config.sources.zotero.admission.syncTags).toEqual(['KeepMe']);
      }
      await controller.dispose();
    });

    it('initializeSourceSchema is pure local (0 network calls), clears stale Zotero keyInfo on key change, cleans cache/cursor on empty key, and moves to Disabled', async () => {
      const { fixture } = createProvisionedGraphFixture('graph-src-init-local');
      fixture.props.delete(DEFAULT_PROP_TARGETS['zotero-url'].ident);
      const cfgUuid = fixture.configPage!.uuid;
      const local = makeLocalGraphState({
        zotero: {
          apiKey: 'old_key',
          enabled: false,
          keyInfo: { userId: '999', username: 'stale', libraryRead: true, notesRead: true },
          cursor: {
            ...createDefaultZoteroCursor(),
            userId: '999',
            lastLibraryVersion: 12,
          },
        },
      });
      const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
      const verifyCredentials = vi.fn(() => Effect.fail(new Error('must not call network')));
      const onCacheReset = vi.fn(() => Effect.void);
      const memPort = createMemoryCatalogStorage();
      const catalogStorage = makeCatalogStorageFromPort(memPort);
      await memPort.writeText(catalogDocsFileKey(cfgUuid, 'zotero'), JSON.stringify({ version: 2, entries: [] }));

      const zoteroAdapter = {
        sourceId: 'zotero' as const,
        verifyCredentials,
        fetchSyncBatch: vi.fn(),
        fetchSingleDoc: vi.fn(),
        advanceCursor: ({ prev }: { prev: ZoteroLocalState['cursor'] }) => prev,
        catalog: {
          sourceId: 'zotero' as const,
          onCacheReset,
          loadCached: () => Effect.succeed({ entries: [], includesPureFeed: false, lastSyncedAt: null }),
          refreshForPicker: () => Effect.succeed({ entries: [], includesPureFeed: false, lastSyncedAt: null }),
          rebuildFull: () => Effect.succeed({ entries: [], includesPureFeed: false, lastSyncedAt: null }),
          ingestFromSync: () => Effect.succeed({ entries: [], includesPureFeed: false, lastSyncedAt: null }),
          evictDocs: () => Effect.succeed({ entries: [], includesPureFeed: false, lastSyncedAt: null }),
        },
      };

      const controller = createPluginController({
        sdk: env.sdk,
        sourceRegistry: createSourceRegistry([zoteroAdapter as never]),
        settingsAdapter: env.settingsAdapter,
        catalogStorageShape: catalogStorage,
      });

      await controller.boot();
      expect(controller.getSnapshot().sourceSchemaReadiness.zotero.status).toBe('unready');

      const initRes = await controller.initializeSourceSchema('zotero', { token: 'unverified_new_key' });
      expect(initRes.ok).toBe(true);
      expect(verifyCredentials).not.toHaveBeenCalled();
      expect(fixture.props.has(DEFAULT_PROP_TARGETS['zotero-url'].ident)).toBe(true);
      if (initRes.ok) {
        expect(initRes.localState.sources.zotero.enabled).toBe(false);
        expect(initRes.localState.sources.zotero.apiKey).toBe('unverified_new_key');
        expect(initRes.localState.sources.zotero.keyInfo).toBeNull();
      }
      expect(controller.getSnapshot().sources.zotero).toEqual({
        status: 'disconnected',
        reason: 'disabled',
        lastError: null,
      });

      const clearRes = await controller.saveSourceSettings('zotero', { token: '' });
      expect(clearRes.ok).toBe(true);
      expect(verifyCredentials).not.toHaveBeenCalled();
      expect(onCacheReset).toHaveBeenCalled();
      expect(await memPort.readText(catalogDocsFileKey(cfgUuid, 'zotero'))).toBeNull();
      if (clearRes.ok) {
        expect(clearRes.localState.sources.zotero.cursor.lastLibraryVersion).toBeNull();
        expect(clearRes.localState.sources.zotero.cursor.userId).toBeNull();
      }
      await controller.dispose();
    });

    it('enforces anti-silent-recreation guard on untouched deleted source prop while allowing explicitly newly enabled default prop', async () => {
      const { fixture } = createProvisionedGraphFixture('graph-anti-recreate');
      const cfgUuid = fixture.configPage!.uuid;
      const local = makeLocalGraphState({
        readwise: { accessToken: 'rw_guard_tok', enabled: true },
      });
      const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
      const controller = createTestController({
        sdk: env.sdk,
        settingsAdapter: env.settingsAdapter,
      });

      await controller.boot();
      expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('idle');

      fixture.props.delete(DEFAULT_PROP_TARGETS['reader-url'].ident);
      const blockedSave = await controller.saveSourceSettings('readwise-reader', {
        pollIntervalMinutes: 20,
      });
      expect(blockedSave.ok).toBe(false);
      expect(fixture.props.has(DEFAULT_PROP_TARGETS['reader-url'].ident)).toBe(false);
      expect(controller.getSnapshot().sourceSchemaReadiness['readwise-reader'].status).toBe(
        'unready',
      );
      expect(controller.getSnapshot().sources['readwise-reader']).toMatchObject({
        status: 'disconnected',
        reason: 'schema_uninitialized',
      });
      expect(
        env.getStoredSettings().byConfigPageUuid[cfgUuid]?.sources['readwise-reader'].enabled,
      ).toBe(false);

      const initRes = await controller.initializeSourceSchema('readwise-reader', {
        schema: {
          props: {
            readerUrl: { enabled: false, target: { mode: 'default', defaultKey: 'reader-url' } },
          },
        },
      });
      expect(initRes.ok).toBe(true);
      expect(fixture.props.has(DEFAULT_PROP_TARGETS['reader-url'].ident)).toBe(false);

      const reenablePropSave = await controller.saveSourceSettings('readwise-reader', {
        schema: {
          props: {
            readerUrl: { enabled: true, target: { mode: 'default', defaultKey: 'reader-url' } },
          },
        },
      });
      expect(reenablePropSave.ok).toBe(true);
      expect(fixture.props.has(DEFAULT_PROP_TARGETS['reader-url'].ident)).toBe(true);
      await controller.dispose();
    });

    it('enforces atomic order on Active + Schema change + empty/invalid credentials and downgrades cleanly', async () => {
      const { fixture, config } = createProvisionedGraphFixture('graph-active-downgrade');
      fixture.props.delete(DEFAULT_PROP_TARGETS['reader-url'].ident);
      const disabledReaderUrlCfg: GraphSharedConfigV3 = {
        ...config,
        bindings: {
          ...config.bindings,
          props: {
            ...config.bindings.props,
            readerUrl: { enabled: false, target: { mode: 'default', defaultKey: 'reader-url' } },
          },
        },
      };
      fixture.configPage!.rawConfig = serializeGraphSharedConfig(disabledReaderUrlCfg);

      const cfgUuid = fixture.configPage!.uuid;
      const local = makeLocalGraphState({
        readwise: {
          accessToken: 'rw_active_tok',
          enabled: true,
          cursor: {
            kind: 'readwise-reader',
            lastUpdatedAfter: '2026-12-01T00:00:00.000Z',
            lastAdmissionRuleHash: 'v1:keep',
            pendingRetryDocIds: [],
            lastSuccessAt: '2026-12-01T00:00:00.000Z',
          },
        },
      });
      const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
      const memPort = createMemoryCatalogStorage();
      await memPort.writeText(
        catalogDocsFileKey(cfgUuid, 'readwise-reader'),
        JSON.stringify({ version: 2, entries: [] }),
      );

      const controller = createTestController({
        sdk: env.sdk,
        readerClient: {
          verifyAuth: mockVerifyAuth(async (t) => {
            if (t === 'rw_bad_new') {
              throw makeReadwiseAuthError('Invalid new key');
            }
            return true;
          }),
          listPage: vi.fn(),
        },
        settingsAdapter: env.settingsAdapter,
        catalogStorage: memPort,
      });

      await controller.boot();
      expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('idle');

      const badSchemaWithEmptyKey = await controller.saveSourceSettings('readwise-reader', {
        token: '',
        schema: {
          props: {
            readerUrl: { enabled: true, target: { mode: 'existing', ident: ':missing/prop' } },
          },
        },
      });
      expect(badSchemaWithEmptyKey.ok).toBe(false);
      expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('idle');
      expect(
        env.getStoredSettings().byConfigPageUuid[cfgUuid]?.sources['readwise-reader'].enabled,
      ).toBe(true);
      expect(
        env.getStoredSettings().byConfigPageUuid[cfgUuid]?.sources['readwise-reader'].accessToken,
      ).toBe('rw_active_tok');

      const invalidKeyWithSchema = await controller.saveSourceSettings('readwise-reader', {
        token: 'rw_bad_new',
        schema: {
          props: {
            readerUrl: { enabled: true, target: { mode: 'default', defaultKey: 'reader-url' } },
          },
        },
      });
      expect(invalidKeyWithSchema.ok).toBe(true);
      if (invalidKeyWithSchema.ok) {
        expect(invalidKeyWithSchema.downgradedToDisabled).toBe('invalid_credentials');
        expect(invalidKeyWithSchema.credentialError?.descriptor.kind).toBe('token_invalid');
        expect(invalidKeyWithSchema.localState.sources['readwise-reader'].enabled).toBe(false);
        expect(invalidKeyWithSchema.localState.sources['readwise-reader'].accessToken).toBe(
          'rw_bad_new',
        );
        expect(
          invalidKeyWithSchema.localState.sources['readwise-reader'].cursor.lastUpdatedAfter,
        ).toBe('2026-12-01T00:00:00.000Z');
      }
      expect(fixture.props.has(DEFAULT_PROP_TARGETS['reader-url'].ident)).toBe(true);
      expect(controller.getSnapshot().sources['readwise-reader']).toEqual({
        status: 'disconnected',
        reason: 'disabled',
        lastError: null,
      });
      expect(await memPort.readText(catalogDocsFileKey(cfgUuid, 'readwise-reader'))).not.toBeNull();

      const reenableRes = await controller.enableSource('readwise-reader', {
        token: 'rw_active_tok',
      });
      expect(reenableRes.ok).toBe(true);
      const emptyKeyDowngrade = await controller.saveSourceSettings('readwise-reader', {
        token: '',
      });
      expect(emptyKeyDowngrade.ok).toBe(true);
      if (emptyKeyDowngrade.ok) {
        expect(emptyKeyDowngrade.downgradedToDisabled).toBe('empty_credentials');
        expect(emptyKeyDowngrade.localState.sources['readwise-reader'].enabled).toBe(false);
        expect(
          emptyKeyDowngrade.localState.sources['readwise-reader'].cursor.lastUpdatedAfter,
        ).toBeNull();
      }
      expect(await memPort.readText(catalogDocsFileKey(cfgUuid, 'readwise-reader'))).toBeNull();
      await controller.dispose();
    });

    it('enableSource runs Zotero account-switch cursor reset and 3-step cache cleanup; disableSource rejects importing and preserves all local data', async () => {
      const { fixture } = createProvisionedGraphFixture('graph-enable-disable');
      const cfgUuid = fixture.configPage!.uuid;
      const local = makeLocalGraphState({
        zotero: {
          apiKey: 'zt_old_key',
          enabled: false,
          autoSyncEnabled: true,
          pollIntervalMinutes: 25,
          keyInfo: { userId: '100', username: 'alice', libraryRead: true, notesRead: true },
          cursor: {
            kind: 'zotero',
            userId: '100',
            lastLibraryVersion: 88,
            lastAdmissionRuleHash: 'v1:old',
            pendingRetryDocIds: ['ITEM1'],
            lastSuccessAt: '2026-12-01T00:00:00.000Z',
          },
        },
      });
      const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
      const memPort = createMemoryCatalogStorage();
      const catalogStorage = makeCatalogStorageFromPort(memPort);
      await memPort.writeText(
        catalogDocsFileKey(cfgUuid, 'zotero'),
        JSON.stringify({ version: 2, entries: [] }),
      );
      const onCacheReset = vi.fn(() => Effect.void);
      let markImportStarted!: () => void;
      const importStarted = new Promise<void>((r) => {
        markImportStarted = r;
      });
      let releaseImport!: () => void;
      const importGate = new Promise<void>((r) => {
        releaseImport = r;
      });

      const zoteroAdapter = {
        sourceId: 'zotero' as const,
        verifyCredentials: vi.fn(() =>
          Effect.succeed({
            ok: true as const,
            userId: '200',
            username: 'bob',
            permissions: { library: true, notes: true },
          }),
        ),
        fetchSyncBatch: vi.fn(),
        fetchSingleDoc: vi.fn(() =>
          Effect.promise(async () => {
            markImportStarted();
            await importGate;
            throw new Error('abort');
          }),
        ),
        advanceCursor: ({ prev }: { prev: ZoteroLocalState['cursor'] }) => prev,
        catalog: {
          sourceId: 'zotero' as const,
          onCacheReset,
          loadCached: () => Effect.succeed({ entries: [], includesPureFeed: false, lastSyncedAt: null }),
          refreshForPicker: () => Effect.succeed({ entries: [], includesPureFeed: false, lastSyncedAt: null }),
          rebuildFull: () => Effect.succeed({ entries: [], includesPureFeed: false, lastSyncedAt: null }),
          ingestFromSync: () => Effect.succeed({ entries: [], includesPureFeed: false, lastSyncedAt: null }),
          evictDocs: () => Effect.succeed({ entries: [], includesPureFeed: false, lastSyncedAt: null }),
        },
      };

      const controller = createPluginController({
        sdk: env.sdk,
        sourceRegistry: createSourceRegistry([zoteroAdapter as never]),
        settingsAdapter: env.settingsAdapter,
        catalogStorageShape: catalogStorage,
      });

      await controller.boot();
      const enableRes = await controller.enableSource('zotero', { token: 'zt_bob_key' });
      expect(enableRes.ok).toBe(true);
      expect(onCacheReset).toHaveBeenCalled();
      expect(await memPort.readText(catalogDocsFileKey(cfgUuid, 'zotero'))).toBeNull();
      if (enableRes.ok) {
        expect(enableRes.localState.sources.zotero.enabled).toBe(true);
        expect(enableRes.localState.sources.zotero.keyInfo?.userId).toBe('200');
        expect(enableRes.localState.sources.zotero.cursor.userId).toBe('200');
        expect(enableRes.localState.sources.zotero.cursor.lastLibraryVersion).toBeNull();
      }

      const importPromise = controller.confirmImport('zotero', 'ITEM_IMPORT', 'Importing Paper');
      await importStarted;
      const busyDisable = await controller.disableSource('zotero');
      expect(busyDisable.ok).toBe(false);
      if (!busyDisable.ok) {
        expect(busyDisable.error.code).toBe('MAIN_OPERATION_BUSY');
      }
      releaseImport();
      await importPromise;

      const graphWritesBeforeDisable = env.graphWriteCalls.length;
      const disableRes = await controller.disableSource('zotero');
      expect(disableRes.ok).toBe(true);
      expect(env.graphWriteCalls.length).toBe(graphWritesBeforeDisable);
      if (disableRes.ok) {
        expect(disableRes.localState.sources.zotero.enabled).toBe(false);
        expect(disableRes.localState.sources.zotero.apiKey).toBe('zt_bob_key');
        expect(disableRes.localState.sources.zotero.keyInfo?.userId).toBe('200');
        expect(disableRes.localState.sources.zotero.autoSyncEnabled).toBe(true);
        expect(disableRes.localState.sources.zotero.pollIntervalMinutes).toBe(25);
        expect(disableRes.localState.sources.zotero.cursor.userId).toBe('200');
      }
      expect(controller.getSnapshot().sources.zotero).toEqual({
        status: 'disconnected',
        reason: 'disabled',
        lastError: null,
      });
      await controller.dispose();
    });

    it('refreshSchemaCatalog reconciles live drift only when WriteLane is idle and never self-heals invalid_config', async () => {
      const { fixture } = createProvisionedGraphFixture('graph-refresh-reconcile');
      const cfgUuid = fixture.configPage!.uuid;
      const local = makeLocalGraphState({
        readwise: { accessToken: 'rw_refresh_tok', enabled: true },
        zotero: { apiKey: 'zt_refresh_key', enabled: true },
      });
      const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
      let markSyncStarted!: () => void;
      const syncStarted = new Promise<void>((r) => {
        markSyncStarted = r;
      });
      let releaseSync!: () => void;
      const syncGate = new Promise<void>((r) => {
        releaseSync = r;
      });
      const controller = createTestController({
        sdk: env.sdk,
        readerClient: {
          verifyAuth: mockVerifyAuth(async () => true),
          listPage: mockListPage(async () => {
            markSyncStarted();
            await syncGate;
            return { count: 0, nextPageCursor: null, results: [] };
          }),
        },
        settingsAdapter: env.settingsAdapter,
      });

      await controller.boot();
      expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('idle');
      expect(controller.getSnapshot().sources.zotero.status).toBe('idle');

      const syncPromise = controller.triggerSync('readwise-reader', 'manual');
      await syncStarted;

      fixture.props.delete(DEFAULT_PROP_TARGETS['zotero-url'].ident);
      await controller.refreshSchemaCatalog();
      expect(controller.getSnapshot().sources.zotero.status).toBe('idle');

      releaseSync();
      await syncPromise;

      await controller.refreshSchemaCatalog();
      expect(controller.getSnapshot().graph.status).toBe('ready');
      expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('idle');
      expect(controller.getSnapshot().sources.zotero).toMatchObject({
        status: 'disconnected',
        reason: 'schema_uninitialized',
      });
      expect(controller.getSnapshot().localState?.sources.zotero.enabled).toBe(false);

      const savedTitleProp = fixture.props.get(DEFAULT_PROP_TARGETS.title.ident)!;
      fixture.props.delete(DEFAULT_PROP_TARGETS.title.ident);
      await controller.refreshSchemaCatalog();
      expect(controller.getSnapshot().graph.status).toBe('invalid_config');
      expect(controller.getSnapshot().sources['readwise-reader']).toEqual({
        status: 'disconnected',
        reason: 'shared_schema_paused',
        lastError: null,
      });

      fixture.props.set(DEFAULT_PROP_TARGETS.title.ident, savedTitleProp);
      await controller.refreshSchemaCatalog();
      expect(controller.getSnapshot().graph.status).toBe('invalid_config');
      await controller.dispose();
    });

    it('disabling shared Reference degrades active follow-shared source, leaves overridden/disabled source healthy, and re-enabling does not mutate overridden/disabled source', async () => {
      const { fixture, config } = createProvisionedGraphFixture('graph-shared-tag-invalidation');
      fixture.tags.set(':user.class/Paper', {
        id: 700,
        uuid: 'tag-uuid-paper',
        ident: ':user.class/Paper',
        title: 'Paper',
        extendsIdents: [],
        propertyIdents: [],
      });
      const initialConfig: GraphSharedConfigV3 = {
        ...config,
        bindings: {
          ...config.bindings,
          sourceTags: {
            'readwise-reader': {
              reference: { enabled: true, target: { mode: 'shared' } },
              documentNote: { enabled: true, target: { mode: 'shared' } },
              highlight: { enabled: true, target: { mode: 'shared' } },
            },
            zotero: {
              reference: { enabled: true, target: { mode: 'existing', ident: ':user.class/Paper' } },
              documentNote: { enabled: false, target: { mode: 'shared' } },
              highlight: { enabled: true, target: { mode: 'shared' } },
            },
          },
        },
      };
      fixture.configPage!.rawConfig = serializeGraphSharedConfig(initialConfig);

      const cfgUuid = fixture.configPage!.uuid;
      const local = makeLocalGraphState({
        readwise: { accessToken: 'rw_tag_tok', enabled: true },
        zotero: { apiKey: 'zt_tag_key', enabled: true },
      });
      const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
      const controller = createTestController({
        sdk: env.sdk,
        settingsAdapter: env.settingsAdapter,
        extraAdapters: [makeMockZoteroAdapter()],
      });

      await controller.boot();
      expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('idle');
      expect(controller.getSnapshot().sources.zotero.status).toBe('idle');

      const disableSharedRefRes = await controller.saveSchemaConfig({
        ...controller.getSnapshot().graphConfig!,
        bindings: {
          ...controller.getSnapshot().graphConfig!.bindings,
          tags: {
            ...controller.getSnapshot().graphConfig!.bindings.tags,
            reference: { enabled: false, target: { mode: 'default' } },
            documentNote: { enabled: false, target: { mode: 'default' } },
          },
        },
      });
      expect(disableSharedRefRes.ok).toBe(true);

      const snapAfterDisable = controller.getSnapshot();
      expect(snapAfterDisable.graph.status).toBe('ready');
      expect(snapAfterDisable.sources['readwise-reader']).toMatchObject({
        status: 'disconnected',
        reason: 'schema_uninitialized',
      });
      expect(snapAfterDisable.localState?.sources['readwise-reader'].enabled).toBe(false);
      expect(snapAfterDisable.sourceSchemaReadiness['readwise-reader'].status).toBe('unready');
      expect(snapAfterDisable.sources.zotero.status).toBe('idle');
      expect(snapAfterDisable.localState?.sources.zotero.enabled).toBe(true);
      expect(snapAfterDisable.sourceSchemaReadiness.zotero.status).toBe('ready');

      const reenableSharedRefRes = await controller.saveSchemaConfig({
        ...controller.getSnapshot().graphConfig!,
        bindings: {
          ...controller.getSnapshot().graphConfig!.bindings,
          tags: {
            ...controller.getSnapshot().graphConfig!.bindings.tags,
            reference: { enabled: true, target: { mode: 'default' } },
            documentNote: { enabled: true, target: { mode: 'default' } },
          },
        },
      });
      expect(reenableSharedRefRes.ok).toBe(true);
      const snapAfterReenable = controller.getSnapshot();
      expect(snapAfterReenable.graphConfig?.bindings.sourceTags.zotero.reference).toEqual({
        enabled: true,
        target: { mode: 'existing', ident: ':user.class/Paper' },
      });
      expect(snapAfterReenable.graphConfig?.bindings.sourceTags.zotero.documentNote).toEqual({
        enabled: false,
        target: { mode: 'shared' },
      });
      expect(snapAfterReenable.sources.zotero.status).toBe('idle');
      expect(snapAfterReenable.sources['readwise-reader']).toEqual({
        status: 'disconnected',
        reason: 'disabled',
        lastError: null,
      });
      await controller.dispose();
    });

    it('saveSourceSettings provisions preset ReadwiseReference flat tag on demand when switching a source tag slot to default', async () => {
      const { fixture } = createProvisionedGraphFixture('graph-source-default-tag-save');
      const cfgUuid = fixture.configPage!.uuid;
      const local = makeLocalGraphState({
        readwise: { accessToken: 'rw_preset_tok', enabled: true },
      });
      const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
      const controller = createTestController({
        sdk: env.sdk,
        settingsAdapter: env.settingsAdapter,
      });

      await controller.boot();
      expect(
        fixture.tags.has(SOURCE_TAG_SPECS['readwise-reader'].reference.defaultIdent),
      ).toBe(false);

      const saveRes = await controller.saveSourceSettings('readwise-reader', {
        schema: {
          tags: {
            reference: { enabled: true, target: { mode: 'default' } },
          },
        },
      });
      expect(saveRes.ok).toBe(true);
      expect(
        fixture.tags.has(SOURCE_TAG_SPECS['readwise-reader'].reference.defaultIdent),
      ).toBe(true);
      if (saveRes.ok) {
        expect(saveRes.config.bindings.sourceTags['readwise-reader'].reference).toEqual({
          enabled: true,
          target: {
            mode: 'default',
            resolvedIdent: SOURCE_TAG_SPECS['readwise-reader'].reference.defaultIdent,
          },
        });
      }
      expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('idle');
      expect(controller.getSnapshot().sourceSchemaReadiness['readwise-reader'].status).toBe(
        'ready',
      );
      await controller.dispose();
    });

    it('marks shared schema unready on boot when upgrade-added folioSources is missing and resumes active sources once confirmed', async () => {
      const { fixture, config } = createProvisionedGraphFixture('graph-upgrade-folio-sources');
      fixture.props.delete(DEFAULT_PROP_TARGETS['folio-sources'].ident);
      const cfgUuid = fixture.configPage!.uuid;
      const local = makeLocalGraphState({
        readwise: { accessToken: 'rw_upgrade_tok', enabled: true },
      });
      const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
      const controller = createTestController({
        sdk: env.sdk,
        settingsAdapter: env.settingsAdapter,
      });

      const bootSnap = await controller.boot();
      expect(bootSnap.graph.status).toBe('invalid_config');
      expect(bootSnap.sources['readwise-reader']).toEqual({
        status: 'disconnected',
        reason: 'shared_schema_paused',
        lastError: null,
      });
      expect(bootSnap.localState?.sources['readwise-reader'].enabled).toBe(true);

      const confirmRes = await controller.initializeSchema(config);
      expect(confirmRes.ok).toBe(true);
      expect(fixture.props.has(DEFAULT_PROP_TARGETS['folio-sources'].ident)).toBe(true);
      expect(controller.getSnapshot().graph.status).toBe('ready');
      expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('idle');
      await controller.dispose();
    });

    it('boots upgraded JSON missing folioSources and sourceTags as uninitialized without error alerts, writes scoped JSON on confirm, and keeps broken configured slots separated', async () => {
      const { fixture, config } = createProvisionedGraphFixture('graph-upgrade-unconfigured-json');
      fixture.props.delete(DEFAULT_PROP_TARGETS['folio-sources'].ident);
      const legacyJson = JSON.parse(serializeGraphSharedConfig(config)) as {
        bindings: {
          props: Record<string, unknown>;
          sourceTags?: Record<string, unknown>;
        };
      };
      delete legacyJson.bindings.props.folioSources;
      delete legacyJson.bindings.sourceTags;
      fixture.configPage!.rawConfig = JSON.stringify(legacyJson);

      const cfgUuid = fixture.configPage!.uuid;
      const local = makeLocalGraphState({
        readwise: { accessToken: 'rw_up_json_tok', enabled: true },
        zotero: { apiKey: 'zt_up_json_key', enabled: false },
      });
      const env = createMockControllerEnv(fixture, makeSettingsV2({ [cfgUuid]: local }));
      const controller = createTestController({
        sdk: env.sdk,
        settingsAdapter: env.settingsAdapter,
        extraAdapters: [makeMockZoteroAdapter()],
      });

      const bootSnap = await controller.boot();
      expect(bootSnap.graph.status).toBe('uninitialized');
      expect(bootSnap.graphConfig).not.toBeNull();
      expect(bootSnap.graphConfig?.unconfiguredSlots?.props).toEqual(['folioSources']);
      expect(bootSnap.sources['readwise-reader']).toEqual({
        status: 'disconnected',
        reason: 'shared_schema_paused',
        lastError: null,
      });

      const initSharedRes = await controller.initializeSchema(bootSnap.graphConfig!);
      expect(initSharedRes.ok).toBe(true);
      expect(fixture.props.has(DEFAULT_PROP_TARGETS['folio-sources'].ident)).toBe(true);
      const savedAfterShared = JSON.parse(String(fixture.configPage!.rawConfig)) as {
        bindings: { props: Record<string, unknown>; sourceTags?: Record<string, unknown> };
      };
      expect('folioSources' in savedAfterShared.bindings.props).toBe(true);
      expect('sourceTags' in savedAfterShared.bindings).toBe(false);

      const afterSharedSnap = controller.getSnapshot();
      expect(afterSharedSnap.graph.status).toBe('ready');
      expect(afterSharedSnap.sources['readwise-reader']).toEqual({
        status: 'disconnected',
        reason: 'schema_uninitialized',
        lastError: null,
      });
      expect(afterSharedSnap.localState?.sources['readwise-reader'].enabled).toBe(false);

      const blockedEnableRes = await controller.enableSource('readwise-reader', {});
      expect(blockedEnableRes.ok).toBe(false);
      const blockedSaveRes = await controller.saveSourceSettings('readwise-reader', {});
      expect(blockedSaveRes.ok).toBe(false);
      expect(controller.getSnapshot().sources['readwise-reader']).toEqual({
        status: 'disconnected',
        reason: 'schema_uninitialized',
        lastError: null,
      });

      const initRwRes = await controller.initializeSourceSchema('readwise-reader', {});
      expect(initRwRes.ok).toBe(true);
      const savedAfterRw = JSON.parse(String(fixture.configPage!.rawConfig)) as {
        bindings: { sourceTags?: Record<string, unknown> };
      };
      expect(savedAfterRw.bindings.sourceTags?.['readwise-reader']).toBeDefined();
      expect(savedAfterRw.bindings.sourceTags?.zotero).toBeUndefined();
      expect(controller.getSnapshot().sourceSchemaReadiness['readwise-reader'].status).toBe(
        'ready',
      );
      expect(controller.getSnapshot().sourceSchemaReadiness.zotero.status).toBe('unready');
      await controller.dispose();

      const { fixture: coFixture, config: coConfig } = createProvisionedGraphFixture(
        'graph-upgrade-coexisting',
      );
      coFixture.props.delete(DEFAULT_PROP_TARGETS['folio-sources'].ident);
      coFixture.tags.delete(TAG_SPECS.reference.defaultIdent);
      const coRaw = JSON.parse(serializeGraphSharedConfig(coConfig)) as {
        bindings: { props: Record<string, unknown>; sourceTags?: Record<string, unknown> };
      };
      delete coRaw.bindings.props.folioSources;
      delete coRaw.bindings.sourceTags;
      coFixture.configPage!.rawConfig = JSON.stringify(coRaw);

      const coEnv = createMockControllerEnv(
        coFixture,
        makeSettingsV2({
          [coFixture.configPage!.uuid]: makeLocalGraphState({
            readwise: { accessToken: 'rw_co_tok', enabled: true },
          }),
        }),
      );
      const coController = createTestController({
        sdk: coEnv.sdk,
        settingsAdapter: coEnv.settingsAdapter,
      });
      const coBootSnap = await coController.boot();
      expect(coBootSnap.graph.status).toBe('invalid_config');
      if (
        coBootSnap.graph.status === 'invalid_config' &&
        coBootSnap.graph.error.descriptor.kind === 'config_bindings_invalid'
      ) {
        expect(coBootSnap.graph.error.descriptor.issues).toEqual([
          {
            code: 'MISSING_TAG',
            slot: 'reference',
            ident: TAG_SPECS.reference.defaultIdent,
          },
        ]);
      }
      const coInitRes = await coController.initializeSchema(coBootSnap.graphConfig!);
      expect(coInitRes.ok).toBe(true);
      expect(coFixture.tags.has(TAG_SPECS.reference.defaultIdent)).toBe(true);
      expect(coFixture.props.has(DEFAULT_PROP_TARGETS['folio-sources'].ident)).toBe(true);
      expect(coController.getSnapshot().graph.status).toBe('ready');
      await coController.dispose();
    });
  });
});
