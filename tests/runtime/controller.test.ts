import type { BlockEntity, ILSPluginUser, PageEntity } from '@logseq/libs/dist/LSPlugin';
import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import { describe, expect, it, vi } from 'vitest';
import { formatUserError } from '../../src/i18n/dictionary';
import { catalogDocsFileKey, computeTokenFingerprint } from '../../src/catalog/storage';
import type { CatalogDocsCacheV1, CatalogStoragePort } from '../../src/catalog/types';
import {
  catalogHighlightsFileKey,
  type CatalogHighlightsCacheV1,
} from '../../src/sources/readwise/catalog-driver';
import {
  computeAdmissionRuleHash,
  createDefaultGraphConfig,
  serializeGraphSharedConfig,
  type GraphSharedConfigV2,
} from '../../src/config/graph-config';
import {
  createDefaultGraphLocalState,
  type LocalPluginSettings,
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
import { makeCatalogStorageFromPort } from '../../src/catalog/storage';
import {
  createPluginController,
  type FolioController,
  type LocalSettingsAdapter,
  type PluginControllerOptions,
} from '../../src/runtime/folio-controller';
import { createReadwiseSourceAdapter } from '../../src/sources/readwise/adapter';
import { createReadwiseCatalogDriver } from '../../src/sources/readwise/catalog-driver';

function createTestController(
  options: Omit<PluginControllerOptions, 'sourceAdapter' | 'sourceRegistry'> & {
    readonly readerClient?: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'>;
  },
): FolioController {
  const catalogStorage = makeCatalogStorageFromPort(
    options.catalogStorage ?? createMemoryCatalogStorage(),
  );
  const readerClient = options.readerClient ?? new ReaderHttpClient();
  const catalogDriver = createReadwiseCatalogDriver(readerClient, catalogStorage);
  const sourceAdapter = createReadwiseSourceAdapter(readerClient, {
    catalog: catalogDriver,
  });
  return createPluginController({
    ...options,
    sourceAdapter,
    catalogStorageShape: catalogStorage,
  });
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

function createTestCatalogCacheWriter(port: CatalogStoragePort) {
  return {
    writeDocs: (configPageUuid: string, data: CatalogDocsCacheV1) =>
      port.writeText(catalogDocsFileKey(configPageUuid), JSON.stringify(data)),
    writeHighlights: (configPageUuid: string, data: CatalogHighlightsCacheV1) =>
      port.writeText(catalogHighlightsFileKey(configPageUuid), JSON.stringify(data)),
  };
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
  config: GraphSharedConfigV2;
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

  for (const spec of getUniqueDefaultPropSpecs(Object.values(PROP_SPECS))) {
    const id = nextId++;
    fixture.props.set(spec.defaultIdent, {
      id,
      uuid: `prop-uuid-${spec.defaultKey}`,
      ident: spec.defaultIdent,
      key: spec.defaultKey,
      title: spec.defaultDisplayName,
      type: spec.type,
      cardinality: spec.cardinality,
    });
  }

  for (const slot of PUBLIC_PROP_SLOTS) {
    props[slot] = { enabled: true, target: { mode: 'default', resolvedIdent: PROP_SPECS[slot].defaultIdent } };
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

  const config: GraphSharedConfigV2 = {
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

function createMockControllerEnv(initialGraph: GraphFixture, initialSettings: LocalPluginSettings = { byGraphKey: {} }) {
  let activeGraph = initialGraph;
  let storedSettings: LocalPluginSettings = initialSettings;
  let nextId = 500;
  const graphWriteCalls: string[] = [];
  const settingsWriteCalls: LocalPluginSettings[] = [];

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
        if (query.includes(INTERNAL_PROPS.config.ident) && !query.includes(INTERNAL_PROPS.sourceAnchors.ident)) {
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
      addTagExtends: vi.fn(async (childUuid: string, parentUuid: string) => {
        graphWriteCalls.push(`addTagExtends:${childUuid}->${parentUuid}`);
        const child = Array.from(activeGraph.tags.values()).find((t) => t.uuid === childUuid);
        const parent = Array.from(activeGraph.tags.values()).find((t) => t.uuid === parentUuid);
        if (child && parent && !child.extendsIdents.includes(parent.ident)) {
          child.extendsIdents.push(parent.ident);
        }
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
  it('fresh install boot performs 0 graph writes and 0 settings writes', async () => {
    const graph = createEmptyGraphFixture('graph-fresh');
    const env = createMockControllerEnv(graph);
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const controller = createTestController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    const snap = await controller.boot();
    expect(snap.lifecycle).toEqual({
      status: 'disabled',
      graphKey: 'graph-fresh',
      reason: 'fresh_install',
      lastError: null,
    });
    expect(env.graphWriteCalls).toHaveLength(0);
    expect(env.settingsWriteCalls).toHaveLength(0);
  });

  it('rejects bad token during initializeAndEnable with 0 graph writes and redacted error', async () => {
    const graph = createEmptyGraphFixture('graph-bad-token');
    const env = createMockControllerEnv(graph);
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const badToken = 'rw_invalid_secret_999999';

    const readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> = {
      verifyAuth: mockVerifyAuth(async () => {
        throw makeReadwiseAuthError(`Invalid token ${badToken}`);
      }),
      listPage: vi.fn(),
    };

    const controller = createTestController({
      sdk: env.sdk,
      readerClient,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();
    const res = await controller.initializeAndEnable(createDefaultGraphConfig(), {
      readwiseAccessToken: badToken,
      autoSyncEnabled: true,
      pollIntervalMinutes: 30,
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.descriptor).toEqual({ kind: 'token_invalid' });
      expect(res.error.rawDetail).not.toContain(badToken);
      expect(formatUserError('en', res.error)).not.toContain(badToken);
    }
    expect(controller.getSnapshot().lifecycle).toMatchObject({
      status: 'disabled',
      reason: 'token_invalidated',
    });
    expect(env.graphWriteCalls).toHaveLength(0);
    expect(env.settingsWriteCalls).toHaveLength(0);
  });

  it('initializeAndEnable defaults to manual mode (autoSyncEnabled: false, nextPollAt: null, 0 syncs)', async () => {
    const graph = createEmptyGraphFixture('graph-init-manual');
    const env = createMockControllerEnv(graph);
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const listPage = mockListPage(async (): Promise<ReaderListPageResponse> => ({
      count: 0,
      nextPageCursor: null,
      results: [],
    }));
    const readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> = {
      verifyAuth: mockVerifyAuth(async () => true),
      listPage,
    };

    const controller = createTestController({
      sdk: env.sdk,
      readerClient,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();
    const res = await controller.initializeAndEnable(createDefaultGraphConfig(), {
      readwiseAccessToken: 'rw_valid_token_12345',
      pollIntervalMinutes: 30,
      startupDelaySeconds: 60,
    });

    expect(res.ok).toBe(true);
    const snap = controller.getSnapshot();
    expect(snap.lifecycle).toEqual({
      status: 'enabled',
      graphKey: 'graph-init-manual',
      nextPollAt: null,
      lastReport: null,
    });
    expect(snap.localState?.autoSyncEnabled).toBe(false);
    expect(snap.configPageUuid).not.toBeNull();
    expect(env.getStoredSettings().byGraphKey[snap.configPageUuid!]?.autoSyncEnabled).toBe(false);
    expect(env.getStoredSettings().byGraphKey['graph-init-manual']).toBeUndefined();
    expect(clock.getNextFireAtIso()).toBeNull();
    expect(listPage).not.toHaveBeenCalled();

    await clock.advanceBy(60 * 60_000);
    expect(listPage).not.toHaveBeenCalled();
  });

  it('enableAutoSync persists autoSyncEnabled: true, triggers immediate sync, schedules next poll; disableAutoSync clears schedule and keeps manual sync working', async () => {
    const graph = createEmptyGraphFixture('graph-auto-toggle');
    const env = createMockControllerEnv(graph);
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const listPage = mockListPage(async (): Promise<ReaderListPageResponse> => ({
      count: 0,
      nextPageCursor: null,
      results: [],
    }));
    const readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> = {
      verifyAuth: mockVerifyAuth(async () => true),
      listPage,
    };

    const controller = createTestController({
      sdk: env.sdk,
      readerClient,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();
    const initRes = await controller.initializeAndEnable(createDefaultGraphConfig(), {
      readwiseAccessToken: 'rw_valid_token_12345',
      pollIntervalMinutes: 30,
    });
    expect(initRes.ok).toBe(true);
    expect(listPage).not.toHaveBeenCalled();

    const enableOutcome = await controller.enableAutoSync();
    expect(enableOutcome?.kind).toBe('completed');
    expect(listPage).toHaveBeenCalled();
    const callsAfterEnable = listPage.mock.calls.length;

    const snapAfterEnable = controller.getSnapshot();
    const configPageUuid = snapAfterEnable.configPageUuid!;
    expect(snapAfterEnable.localState?.autoSyncEnabled).toBe(true);
    expect(env.getStoredSettings().byGraphKey[configPageUuid]?.autoSyncEnabled).toBe(true);
    expect(env.getStoredSettings().byGraphKey['graph-auto-toggle']).toBeUndefined();
    expect(snapAfterEnable.lifecycle).toMatchObject({
      status: 'enabled',
      graphKey: 'graph-auto-toggle',
      nextPollAt: '2026-12-05T10:30:00.000Z',
    });
    expect(clock.getNextFireAtIso()).toBe('2026-12-05T10:30:00.000Z');

    await controller.disableAutoSync();
    const snapAfterDisable = controller.getSnapshot();
    expect(snapAfterDisable.localState?.autoSyncEnabled).toBe(false);
    expect(env.getStoredSettings().byGraphKey[configPageUuid]?.autoSyncEnabled).toBe(false);
    expect(snapAfterDisable.lifecycle).toMatchObject({
      status: 'enabled',
      graphKey: 'graph-auto-toggle',
      nextPollAt: null,
    });
    expect(clock.getNextFireAtIso()).toBeNull();

    await clock.advanceBy(60 * 60_000);
    expect(listPage.mock.calls.length).toBe(callsAfterEnable);

    const manualOutcome = await controller.triggerSync('manual');
    expect(manualOutcome?.kind).toBe('completed');
    expect(listPage.mock.calls.length).toBeGreaterThan(callsAfterEnable);
    expect(controller.getSnapshot().lifecycle).toMatchObject({
      status: 'enabled',
      nextPollAt: null,
    });
    expect(clock.getNextFireAtIso()).toBeNull();
  });

  it('enableAutoSync returns activeSyncPromise when syncing and disableAutoSync during syncing suppresses next poll', async () => {
    const { fixture, config } = createProvisionedGraphFixture('graph-syncing-toggle');
    const local = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: 'rw_token_syncing_12345',
      enabled: true,
      autoSyncEnabled: true,
      pollIntervalMinutes: 30,
      readwiseCursor: {
        lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
        lastAdmissionRuleHash: computeAdmissionRuleHash(config),
        pendingRetryDocIds: [],
        lastSuccessAt: '2026-12-05T09:00:00.000Z',
      },
    };
    const configPageUuid = fixture.configPage!.uuid;
    const env = createMockControllerEnv(fixture, { byGraphKey: { [configPageUuid]: local } });
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');

    let releaseList!: () => void;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    let markStarted!: () => void;
    const listStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const listPage = mockListPage(async (): Promise<ReaderListPageResponse> => {
      markStarted();
      await listGate;
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const controller = createTestController({
      sdk: env.sdk,
      readerClient: { verifyAuth: mockVerifyAuth(async () => true), listPage },
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();
    const activePromise = controller.triggerSync('manual');
    await listStarted;

    const joinedPromise = controller.enableAutoSync();
    await controller.disableAutoSync();
    expect(controller.getSnapshot().localState?.autoSyncEnabled).toBe(false);
    expect(env.getStoredSettings().byGraphKey[configPageUuid]?.autoSyncEnabled).toBe(false);

    releaseList();
    const [activeOutcome, joinedOutcome] = await Promise.all([activePromise, joinedPromise]);
    expect(joinedOutcome).toEqual(activeOutcome);
    expect(listPage).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().lifecycle).toMatchObject({
      status: 'enabled',
      nextPollAt: null,
    });
    expect(clock.getNextFireAtIso()).toBeNull();
  });

  it('initializeAndEnable provisions defaults and schedules pollIntervalMinutes when autoSyncEnabled: true is passed', async () => {
    const graph = createEmptyGraphFixture('graph-init');
    const env = createMockControllerEnv(graph);
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const listPage = mockListPage(async (): Promise<ReaderListPageResponse> => ({
      count: 0,
      nextPageCursor: null,
      results: [],
    }));
    const readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> = {
      verifyAuth: mockVerifyAuth(async () => true),
      listPage,
    };

    const controller = createTestController({
      sdk: env.sdk,
      readerClient,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();
    const res = await controller.initializeAndEnable(createDefaultGraphConfig(), {
      readwiseAccessToken: 'rw_valid_token_12345',
      autoSyncEnabled: true,
      pollIntervalMinutes: 30,
      startupDelaySeconds: 60,
    });

    expect(res.ok).toBe(true);
    const snap = controller.getSnapshot();
    expect(snap.lifecycle).toEqual({
      status: 'enabled',
      graphKey: 'graph-init',
      nextPollAt: '2026-12-05T10:30:00.000Z',
      lastReport: null,
    });
    expect(listPage).not.toHaveBeenCalled();

    await clock.advanceBy(60_000);
    expect(listPage).not.toHaveBeenCalled();

    await clock.advanceBy(28 * 60_000);
    expect(listPage).not.toHaveBeenCalled();

    await clock.advanceBy(60_000);
    expect(listPage).toHaveBeenCalled();
  });

  it('device_join restores shared config with autoSyncEnabled: false and 0 writes', async () => {
    const { fixture, config } = createProvisionedGraphFixture('graph-shared');
    const env = createMockControllerEnv(fixture, { byGraphKey: {} });
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const controller = createTestController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    const snap = await controller.boot();
    expect(snap.lifecycle).toEqual({
      status: 'disabled',
      graphKey: 'graph-shared',
      reason: 'device_join',
      lastError: null,
    });
    expect(snap.graphConfig).toEqual(config);
    expect(snap.localState?.autoSyncEnabled).toBe(false);
    expect(env.graphWriteCalls).toHaveLength(0);
    expect(env.settingsWriteCalls).toHaveLength(0);
  });

  it('treats missing config page on boot as fresh_install without inheriting prior state and allows direct initializeAndEnable', async () => {
    const graph = createEmptyGraphFixture('graph-deleted-cfg');
    const priorLocal = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: 'rw_valid_token_12345',
      enabled: true,
      autoSyncEnabled: true,
      readwiseCursor: {
        lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
        lastAdmissionRuleHash: 'old-hash',
        pendingRetryDocIds: ['doc-1'],
        lastSuccessAt: '2026-12-05T09:00:00.000Z',
      },
    };
    const env = createMockControllerEnv(graph, {
      byGraphKey: {
        'old-deleted-cfg-uuid': priorLocal,
        'graph-deleted-cfg': priorLocal,
      },
    });
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const controller = createTestController({
      sdk: env.sdk,
      readerClient: { verifyAuth: mockVerifyAuth(async () => true), listPage: vi.fn() },
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    const snap = await controller.boot();
    expect(snap.lifecycle).toEqual({
      status: 'disabled',
      graphKey: 'graph-deleted-cfg',
      reason: 'fresh_install',
      lastError: null,
    });
    expect(snap.graphConfig).toBeNull();
    expect(snap.configPageUuid).toBeNull();
    expect(snap.localState).toEqual(createDefaultGraphLocalState('fresh_init'));
    expect(env.graphWriteCalls).toHaveLength(0);
    expect(env.settingsWriteCalls).toHaveLength(0);

    const initRes = await controller.initializeAndEnable(createDefaultGraphConfig(), {
      readwiseAccessToken: 'rw_fresh_token_67890',
      pollIntervalMinutes: 30,
    });
    expect(initRes.ok).toBe(true);
    if (initRes.ok) {
      expect(initRes.configPageUuid).not.toBe('old-deleted-cfg-uuid');
      expect(env.getStoredSettings().byGraphKey[initRes.configPageUuid]).toMatchObject({
        readwiseAccessToken: 'rw_fresh_token_67890',
        enabled: true,
      });
    }
  });

  it('boots cleanly as fresh_install when a same-named graph is deleted and recreated', async () => {
    const originalGraph = createEmptyGraphFixture('folio test');
    const env = createMockControllerEnv(originalGraph);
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
    const firstInit = await controller.initializeAndEnable(createDefaultGraphConfig(), {
      readwiseAccessToken: 'rw_old_graph_token',
      autoSyncEnabled: true,
      pollIntervalMinutes: 15,
    });
    expect(firstInit.ok).toBe(true);
    const oldUuid = firstInit.ok ? firstInit.configPageUuid : '';
    expect(env.getStoredSettings().byGraphKey[oldUuid]?.readwiseAccessToken).toBe('rw_old_graph_token');
    expect(env.getStoredSettings().byGraphKey['folio test']).toBeUndefined();

    const recreatedGraph = createEmptyGraphFixture('folio test');
    env.switchGraph(recreatedGraph);
    const writesBeforeBoot = env.graphWriteCalls.length;
    const settingsWritesBeforeBoot = env.settingsWriteCalls.length;

    const recreatedSnap = await controller.handleGraphChanged();
    expect(recreatedSnap.lifecycle).toEqual({
      status: 'disabled',
      graphKey: 'folio test',
      reason: 'fresh_install',
      lastError: null,
    });
    expect(recreatedSnap.configPageUuid).toBeNull();
    expect(recreatedSnap.graphConfig).toBeNull();
    expect(recreatedSnap.localState).toEqual(createDefaultGraphLocalState('fresh_init'));
    expect(env.graphWriteCalls.length).toBe(writesBeforeBoot);
    expect(env.settingsWriteCalls.length).toBe(settingsWritesBeforeBoot);

    const secondInit = await controller.initializeAndEnable(createDefaultGraphConfig(), {
      readwiseAccessToken: 'rw_new_graph_token',
      pollIntervalMinutes: 30,
    });
    expect(secondInit.ok).toBe(true);
    if (secondInit.ok) {
      expect(secondInit.configPageUuid).not.toBe(oldUuid);
      expect(env.getStoredSettings().byGraphKey[secondInit.configPageUuid]).toMatchObject({
        readwiseAccessToken: 'rw_new_graph_token',
        enabled: true,
        autoSyncEnabled: false,
      });
      expect(env.getStoredSettings().byGraphKey['folio test']).toBeUndefined();
    }
  });

  it('preserves local state seamlessly when graph is renamed with the same configPageUuid', async () => {
    const { fixture: oldGraph, config } = createProvisionedGraphFixture('logseq_db_old');
    const sharedConfigPageUuid = 'cfg-uuid-stable-rename';
    oldGraph.configPage!.uuid = sharedConfigPageUuid;

    const savedCursor = {
      lastUpdatedAfter: '2026-12-05T09:15:00.000Z',
      lastAdmissionRuleHash: computeAdmissionRuleHash(config),
      pendingRetryDocIds: ['doc-pending'],
      lastSuccessAt: '2026-12-05T09:15:00.000Z',
    };
    const local = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: 'rw_rename_token',
      enabled: true,
      autoSyncEnabled: true,
      pollIntervalMinutes: 15,
      readwiseCursor: savedCursor,
    };

    const env = createMockControllerEnv(oldGraph, {
      byGraphKey: { [sharedConfigPageUuid]: local },
    });
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const controller = createTestController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    const snapOld = await controller.boot();
    expect(snapOld.lifecycle).toMatchObject({
      status: 'enabled',
      graphKey: 'logseq_db_old',
    });

    const { fixture: renamedGraph } = createProvisionedGraphFixture('logseq_db_new');
    renamedGraph.configPage = { ...oldGraph.configPage! };
    env.switchGraph(renamedGraph);

    const snapRenamed = await controller.handleGraphChanged();
    expect(snapRenamed.lifecycle).toMatchObject({
      status: 'enabled',
      graphKey: 'logseq_db_new',
      nextPollAt: '2026-12-05T10:01:00.000Z',
    });
    expect(snapRenamed.graphKey).toBe('logseq_db_new');
    expect(snapRenamed.configPageUuid).toBe(sharedConfigPageUuid);
    expect(snapRenamed.localState).toEqual(local);
    expect(env.settingsWriteCalls).toHaveLength(0);
  });

  it('ignores unrecognized bare graphKey entries and boots as device_join without writing settings', async () => {
    const { fixture } = createProvisionedGraphFixture('logseq_db_same_name');
    fixture.configPage!.uuid = 'cfg-uuid-brand-new';
    const env = createMockControllerEnv(fixture, {
      byGraphKey: {
        logseq_db_same_name: {
          ...createDefaultGraphLocalState('fresh_init'),
          readwiseAccessToken: 'rw_wrong_graph_token',
          enabled: true,
        },
        'cfg-uuid-other': {
          ...createDefaultGraphLocalState('fresh_init'),
          readwiseAccessToken: 'rw_other_token',
          enabled: true,
        },
      },
    });
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const controller = createTestController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    const snap = await controller.boot();
    expect(snap.lifecycle).toEqual({
      status: 'disabled',
      graphKey: 'logseq_db_same_name',
      reason: 'device_join',
      lastError: null,
    });
    expect(snap.configPageUuid).toBe('cfg-uuid-brand-new');
    expect(snap.localState).toEqual(createDefaultGraphLocalState('device_join'));
    expect(env.settingsWriteCalls).toHaveLength(0);
  });

  it('transitions to disabled(token_invalidated) on 401 and stays enabled on 403 during sync', async () => {
    const { fixture, config } = createProvisionedGraphFixture('graph-auth-test');
    const local = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: 'rw_token_live_12345',
      enabled: true,
      autoSyncEnabled: true,
      pollIntervalMinutes: 30,
      readwiseCursor: {
        lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
        lastAdmissionRuleHash: computeAdmissionRuleHash(config),
        pendingRetryDocIds: [],
        lastSuccessAt: '2026-12-05T09:00:00.000Z',
      },
    };
    const configPageUuid = fixture.configPage!.uuid;
    const env = createMockControllerEnv(fixture, {
      byGraphKey: { [configPageUuid]: local },
    });
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');

    let mode: '403' | '401' = '403';
    const readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> = {
      verifyAuth: mockVerifyAuth(async () => true),
      listPage: mockListPage(async () => {
        if (mode === '403') {
          throw makeReadwiseTransientError('Forbidden (HTTP 403)', { status: 403, code: 'READER_HTTP_403' });
        }
        throw makeReadwiseAuthError('Unauthorized (HTTP 401)');
      }),
    };

    const controller = createTestController({
      sdk: env.sdk,
      readerClient,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();
    expect(controller.getSnapshot().lifecycle).toMatchObject({
      status: 'enabled',
      nextPollAt: '2026-12-05T10:01:00.000Z',
    });

    await controller.triggerSync('manual');
    expect(controller.getSnapshot().lifecycle).toMatchObject({
      status: 'enabled',
      nextPollAt: '2026-12-05T10:30:00.000Z',
    });
    expect(controller.getSnapshot().lastReport?.status).toBe('failed');

    mode = '401';
    await controller.triggerSync('manual');
    expect(controller.getSnapshot().lifecycle).toMatchObject({
      status: 'disabled',
      reason: 'token_invalidated',
    });
    expect(clock.getNextFireAtIso()).toBeNull();
    expect(env.getStoredSettings().byGraphKey[configPageUuid]?.enabled).toBe(false);
  });

  it('isolates per-graph state and aborts active sync on handleGraphChanged()', async () => {
    const { fixture: graphA, config: configA } = createProvisionedGraphFixture('graph-a');
    const graphB = createEmptyGraphFixture('graph-b', false);

    const localA = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: 'rw_token_a_12345',
      enabled: true,
      autoSyncEnabled: true,
      readwiseCursor: {
        lastUpdatedAfter: '2026-12-05T09:00:00.000Z',
        lastAdmissionRuleHash: computeAdmissionRuleHash(configA),
        pendingRetryDocIds: [],
        lastSuccessAt: '2026-12-05T09:00:00.000Z',
      },
    };

    const graphAUuid = graphA.configPage!.uuid;
    const env = createMockControllerEnv(graphA, { byGraphKey: { [graphAUuid]: localA } });
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');

    let capturedSignal: AbortSignal | undefined;
    let releaseList!: () => void;
    const listStarted = new Promise<void>((resolve) => {
      releaseList = resolve;
    });

    const readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> = {
      verifyAuth: mockVerifyAuth(async () => true),
      listPage: mockListPage(
        async (_token, _params, signal): Promise<ReaderListPageResponse> => {
          capturedSignal = signal;
          releaseList();
          return await new Promise<ReaderListPageResponse>((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        },
      ),
    };

    const controller = createTestController({
      sdk: env.sdk,
      readerClient,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();
    const syncPromise = controller.triggerSync('manual');
    await listStarted;

    expect(controller.getSnapshot().lifecycle.status).toBe('syncing');

    env.switchGraph(graphB);
    const snapAfterSwitch = await controller.handleGraphChanged();
    await syncPromise;

    expect(capturedSignal?.aborted).toBe(true);
    expect(clock.getNextFireAtIso()).toBeNull();
    expect(snapAfterSwitch.lifecycle).toMatchObject({
      status: 'unsupported_graph',
    });
    expect(env.getStoredSettings().byGraphKey[graphAUuid]?.enabled).toBe(true);
    expect(env.getStoredSettings().byGraphKey['graph-b']).toBeUndefined();
    expect(Object.keys(env.getStoredSettings().byGraphKey)).toEqual([graphAUuid]);
  });

  it('saveConfig provisions newly enabled defaults and disableForCurrentGraph stops scheduler & marks user_disabled', async () => {
    const { fixture, config } = createProvisionedGraphFixture('graph-save');
    fixture.props.delete(PROP_SPECS.docTags.defaultIdent);

    const local = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: 'rw_token_save_12345',
      enabled: true,
      autoSyncEnabled: true,
      pollIntervalMinutes: 30,
    };
    const configPageUuid = fixture.configPage!.uuid;
    const env = createMockControllerEnv(fixture, { byGraphKey: { [configPageUuid]: local } });
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> = {
      verifyAuth: mockVerifyAuth(async () => true),
      listPage: mockListPage(async (): Promise<ReaderListPageResponse> => ({
        count: 0,
        nextPageCursor: null,
        results: [],
      })),
    };

    const controller = createTestController({
      sdk: env.sdk,
      readerClient,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();

    const saveRes = await controller.saveConfig(
      {
        ...config,
        bindings: {
          ...config.bindings,
          props: {
            ...config.bindings.props,
            docTags: { enabled: true, target: { mode: 'default' } },
          },
        },
      },
      { pollIntervalMinutes: 15 },
    );
    expect(saveRes.ok).toBe(true);
    expect(fixture.props.has(PROP_SPECS.docTags.defaultIdent)).toBe(true);
    expect(controller.getSnapshot().lifecycle).toMatchObject({
      status: 'enabled',
      nextPollAt: '2026-12-05T10:15:00.000Z',
    });

    await controller.disableForCurrentGraph();
    expect(clock.getNextFireAtIso()).toBeNull();
    expect(controller.getSnapshot().lifecycle).toEqual({
      status: 'disabled',
      graphKey: 'graph-save',
      reason: 'user_disabled',
      lastError: null,
    });
    expect(env.getStoredSettings().byGraphKey[configPageUuid]?.enabled).toBe(false);
  });

  it('resets cleanly to disabled(fresh_install) when config page is deleted mid-session before sync and allows direct re-initialization', async () => {
    const { fixture } = createProvisionedGraphFixture('graph-mid-delete');
    const oldConfigUuid = fixture.configPage!.uuid;
    const local = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: 'rw_token_mid_12345',
      enabled: true,
      autoSyncEnabled: true,
    };
    const env = createMockControllerEnv(fixture, { byGraphKey: { [oldConfigUuid]: local } });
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

    await controller.triggerSync('manual');
    expect(listPage).not.toHaveBeenCalled();
    expect(clock.getNextFireAtIso()).toBeNull();
    const snap = controller.getSnapshot();
    expect(snap.lifecycle).toEqual({
      status: 'disabled',
      graphKey: 'graph-mid-delete',
      reason: 'fresh_install',
      lastError: null,
    });
    expect(snap.graphConfig).toBeNull();
    expect(snap.configPageUuid).toBeNull();
    expect(snap.localState).toEqual(createDefaultGraphLocalState('fresh_init'));
    expect(env.getStoredSettings().byGraphKey[oldConfigUuid]).toBeUndefined();
    expect(env.graphWriteCalls).toHaveLength(0);

    const reinitRes = await controller.initializeAndEnable(createDefaultGraphConfig(), {
      readwiseAccessToken: 'rw_token_reinit_999',
      pollIntervalMinutes: 30,
    });
    expect(reinitRes.ok).toBe(true);
    if (reinitRes.ok) {
      expect(reinitRes.configPageUuid).not.toBe(oldConfigUuid);
      expect(env.getStoredSettings().byGraphKey[reinitRes.configPageUuid]).toMatchObject({
        readwiseAccessToken: 'rw_token_reinit_999',
        enabled: true,
      });
    }
  });

  it('does not hang in booting when datascriptQuery fails during boot', async () => {
    const fixture = createEmptyGraphFixture('graph-boot-fail', true);
    const env = createMockControllerEnv(fixture);
    (env.sdk.DB.datascriptQuery as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('DataScript query error'),
    );
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const controller = createTestController({
        sdk: env.sdk,
        readerClient: { verifyAuth: mockVerifyAuth(async () => true), listPage: vi.fn() },
        settingsAdapter: env.settingsAdapter,
      });

      const snap = await controller.boot();
      expect(snap.lifecycle.status).toBe('disabled');
      if (snap.lifecycle.status === 'disabled') {
        expect(snap.lifecycle.lastError?.code).toBe('BOOT_FAILED');
        expect(snap.lifecycle.lastError?.descriptor.kind).toBe('raw');
        if (snap.lifecycle.lastError) {
          expect(formatUserError('en', snap.lifecycle.lastError)).toContain('DataScript query error');
        }
      }
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('does not leak Graph A cursor into Graph B when switching graphs mid-sync and immediately syncing Graph B', async () => {
    const { fixture: graphA } = createProvisionedGraphFixture('graph-a');
    const { fixture: graphB } = createProvisionedGraphFixture('graph-b');
    const cfgUuidA = graphA.configPage!.uuid;
    const cfgUuidB = graphB.configPage!.uuid;

    const localA = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: 'rw_token_a_12345',
      enabled: true,
      autoSyncEnabled: false,
      readwiseCursor: {
        lastUpdatedAfter: '2026-12-06T12:00:00.000Z',
        lastAdmissionRuleHash: computeAdmissionRuleHash(createDefaultGraphConfig()),
        pendingRetryDocIds: ['doc-only-in-a'],
        lastSuccessAt: '2026-12-06T12:00:00.000Z',
      },
    };
    const localB = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: 'rw_token_b_12345',
      enabled: true,
      autoSyncEnabled: false,
    };

    const env = createMockControllerEnv(graphA, {
      byGraphKey: {
        [cfgUuidA]: localA,
        [cfgUuidB]: localB,
      },
    });
    const clock = new DeterministicClock('2026-12-07T10:00:00.000Z');

    let releaseGraphAList!: () => void;
    const graphAListGate = new Promise<void>((resolve) => {
      releaseGraphAList = resolve;
    });
    let markGraphAStarted!: () => void;
    const graphAStarted = new Promise<void>((resolve) => {
      markGraphAStarted = resolve;
    });

    const listPage = mockListPage(
      async (token: string): Promise<ReaderListPageResponse> => {
        if (token === 'rw_token_a_12345') {
          markGraphAStarted();
          await graphAListGate;
          return { count: 0, nextPageCursor: null, results: [] };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const controller = createTestController({
      sdk: env.sdk,
      readerClient: { verifyAuth: mockVerifyAuth(async () => true), listPage },
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();
    const syncAPromise = controller.triggerSync('manual');
    await graphAStarted;

    env.switchGraph(graphB);
    await controller.handleGraphChanged();
    const syncBPromise = controller.triggerSync('manual');

    releaseGraphAList();
    const [outcomeA, outcomeB] = await Promise.all([syncAPromise, syncBPromise]);

    expect(outcomeA?.kind).toBe('completed');
    expect(outcomeB?.kind).toBe('completed');
    if (outcomeB?.kind === 'completed') {
      expect(outcomeB.report.status).toBe('success');
      expect(outcomeB.report.fullRescan).toBe(true);
      expect(outcomeB.nextCursor.pendingRetryDocIds).toEqual([]);
    }

    const storedB = env.getStoredSettings().byGraphKey[cfgUuidB];
    expect(storedB?.readwiseCursor.pendingRetryDocIds).toEqual([]);
    expect(storedB?.readwiseCursor.lastUpdatedAfter).toBe('2026-12-07T10:00:00.000Z');
    expect(listPage.mock.calls.some((call) => call[0] === 'rw_token_b_12345')).toBe(true);
  });

  it('does not wedge FSM in syncing when persisting local graph state rejects after sync completion', async () => {
    const { fixture } = createProvisionedGraphFixture('graph-persist-fail');
    const cfgUuid = fixture.configPage!.uuid;
    const local = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: 'rw_token_persist_12345',
      enabled: true,
      autoSyncEnabled: false,
    };
    const env = createMockControllerEnv(fixture, { byGraphKey: { [cfgUuid]: local } });
    const failingAdapter = {
      read: env.settingsAdapter.read,
      write: vi.fn(async () => {
        throw new Error('IPC settings write failed for rw_token_persist_12345');
      }),
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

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
      const outcome = await controller.triggerSync('manual');

      expect(outcome?.kind).toBe('completed');
      expect(controller.getSnapshot().lifecycle.status).toBe('enabled');
      expect(errorSpy).toHaveBeenCalled();
      const logged = JSON.stringify(errorSpy.mock.calls);
      expect(logged).not.toContain('rw_token_persist_12345');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('does not schedule a leaked poll timer when saveConfig finishes after controller leaves enabled state', async () => {
    const { fixture, config } = createProvisionedGraphFixture('graph-save-race');
    const cfgUuid = fixture.configPage!.uuid;
    const local = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: 'rw_token_race_12345',
      enabled: true,
      autoSyncEnabled: true,
      pollIntervalMinutes: 10,
    };
    const env = createMockControllerEnv(fixture, { byGraphKey: { [cfgUuid]: local } });
    const clock = new DeterministicClock('2026-12-07T10:00:00.000Z');

    let releaseVerify!: () => void;
    const verifyGate = new Promise<void>((resolve) => {
      releaseVerify = resolve;
    });

    const controller = createTestController({
      sdk: env.sdk,
      readerClient: {
        verifyAuth: mockVerifyAuth(async () => {
          await verifyGate;
          return true;
        }),
        listPage: mockListPage(async () => ({ count: 0, nextPageCursor: null, results: [] })),
      },
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();
    const savePromise = controller.saveConfig(config, {
      readwiseAccessToken: 'rw_token_race_new_999',
      autoSyncEnabled: true,
      pollIntervalMinutes: 10,
    });

    await controller.disableForCurrentGraph();
    releaseVerify();
    await savePromise;

    expect(controller.getSnapshot().lifecycle.status).toBe('disabled');
    expect(clock.getNextFireAtIso()).toBeNull();
  });

  it('enforces openImportPicker availability guards and opens warm cached picker in 0ms without blocking on background refresh', async () => {
    const mdGraph = createEmptyGraphFixture('graph-md', false);
    const mdEnv = createMockControllerEnv(mdGraph);
    const mdController = createTestController({
      sdk: mdEnv.sdk,
      settingsAdapter: mdEnv.settingsAdapter,
      catalogStorage: createMemoryCatalogStorage(),
    });
    expect(await mdController.openImportPicker()).toMatchObject({
      ok: false,
      reason: 'booting',
    });
    await mdController.boot();
    expect(await mdController.openImportPicker()).toMatchObject({
      ok: false,
      reason: 'unsupported_graph',
    });

    const freshGraph = createEmptyGraphFixture('graph-fresh-picker', true);
    const freshEnv = createMockControllerEnv(freshGraph);
    const freshController = createTestController({
      sdk: freshEnv.sdk,
      settingsAdapter: freshEnv.settingsAdapter,
      catalogStorage: createMemoryCatalogStorage(),
    });
    await freshController.boot();
    expect(await freshController.openImportPicker()).toMatchObject({
      ok: false,
      reason: 'not_initialized',
    });

    const { fixture, config } = createProvisionedGraphFixture('graph-warm-picker');
    const cfgUuid = fixture.configPage!.uuid;
    const token = 'rw_warm_picker_token_12345';
    const local = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: token,
      enabled: true,
      autoSyncEnabled: false,
      readwiseCursor: {
        lastUpdatedAfter: '2026-12-07T09:00:00.000Z',
        lastAdmissionRuleHash: computeAdmissionRuleHash(config),
        pendingRetryDocIds: [],
        lastSuccessAt: '2026-12-07T09:00:00.000Z',
      },
    };
    const env = createMockControllerEnv(fixture, { byGraphKey: { [cfgUuid]: local } });
    const catalogStorage = createMemoryCatalogStorage();
    const cache = createTestCatalogCacheWriter(catalogStorage);
    const fp = await computeTokenFingerprint(token);
    await cache.writeDocs(cfgUuid, {
      version: 1,
      tokenFingerprint: fp,
      includesPureFeed: false,
      completeness: 'complete',
      lastUpdatedAfter: '2026-12-07T09:00:00.000Z',
      lastSyncedAt: '2026-12-07T09:00:00.000Z',
      entries: [
        {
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

    let releaseBgRefresh!: () => void;
    const bgRefreshGate = new Promise<void>((resolve) => {
      releaseBgRefresh = resolve;
    });
    const listPage = mockListPage(async (): Promise<ReaderListPageResponse> => {
      await bgRefreshGate;
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const controller = createTestController({
      sdk: env.sdk,
      readerClient: { verifyAuth: mockVerifyAuth(async () => true), listPage },
      settingsAdapter: env.settingsAdapter,
      catalogStorage,
      settleInsert: async () => undefined,
    });

    await controller.boot();
    expect(controller.getSnapshot().catalog.entries.map((e) => e.remoteDocId)).toEqual([
      'doc-warm-1',
    ]);

    const openResult = await controller.openImportPicker('slash-block-uuid');
    expect(openResult).toEqual({ ok: true });

    const snap = controller.getSnapshot();
    expect(snap.uiSurface).toEqual({
      kind: 'import_picker',
      editorContext: {
        blockUuid: 'slash-block-uuid',
        cursorPos: 5,
        blockContentBefore: 'Notes ',
      },
    });
    expect(snap.catalog.entries.map((e) => e.remoteDocId)).toEqual(['doc-warm-1']);

    releaseBgRefresh();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await controller.dispose();
  });

  it('preempts live Sync on confirmImport, inserts [[uuid]] strictly before Sync auto-resumes, and preserves Sync cursor until resumed Sync completes', async () => {
    const { fixture, config } = createProvisionedGraphFixture('graph-preempt-order');
    const cfgUuid = fixture.configPage!.uuid;
    const token = 'rw_preempt_token_12345';
    const ruleHash = computeAdmissionRuleHash(config);
    const local = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: token,
      enabled: true,
      autoSyncEnabled: false,
      readwiseCursor: {
        lastUpdatedAfter: '2026-12-07T09:00:00.000Z',
        lastAdmissionRuleHash: ruleHash,
        pendingRetryDocIds: [],
        lastSuccessAt: '2026-12-07T09:00:00.000Z',
      },
    };
    const env = createMockControllerEnv(fixture, { byGraphKey: { [cfgUuid]: local } });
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
    const doc1Writing = new Promise<void>((resolve) => {
      markDoc1Writing = resolve;
    });
    let releaseDoc1Write!: () => void;
    const doc1WriteGate = new Promise<void>((resolve) => {
      releaseDoc1Write = resolve;
    });

    let syncFetchCount = 0;
    let markResumedSyncStarted!: () => void;
    const resumedSyncStarted = new Promise<void>((resolve) => {
      markResumedSyncStarted = resolve;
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
          timeline.push('import:fetch_doc');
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
    const firstSyncPromise = controller.triggerSync('manual');
    await doc1Writing;

    const openRes = await controller.openImportPicker('editor-block-uuid');
    expect(openRes).toEqual({ ok: true });

    const importPromise = controller.confirmImport('import-doc-99', 'Manual Import Target');
    releaseDoc1Write();

    const firstSyncOutcome = await firstSyncPromise;
    expect(firstSyncOutcome?.kind).toBe('completed');
    if (firstSyncOutcome?.kind === 'completed') {
      expect(firstSyncOutcome.preempted).toBe(true);
      expect(firstSyncOutcome.nextCursor.lastUpdatedAfter).toBe('2026-12-07T09:00:00.000Z');
    }

    const importRes = await importPromise;
    expect(importRes.ok).toBe(true);
    if (importRes.ok) {
      expect(importRes.insertOutcome.ok).toBe(true);
      expect(timeline.some((e) => e === `insertRef:[[${importRes.page.uuid}]]`)).toBe(true);
    }

    await resumedSyncStarted;
    await new Promise((resolve) => setTimeout(resolve, 20));

    const insertIdx = timeline.findIndex((e) => e.startsWith('insertRef:[['));
    const resumeFetchIdx = timeline.indexOf('sync:fetch:2');
    expect(insertIdx).toBeGreaterThan(-1);
    expect(resumeFetchIdx).toBeGreaterThan(insertIdx);
    expect(controller.getSnapshot().uiSurface).toEqual({ kind: 'closed' });
    expect(env.getStoredSettings().byGraphKey[cfgUuid]?.readwiseCursor.lastUpdatedAfter).toBe(
      '2026-12-07T09:06:00.000Z',
    );
    await controller.dispose();
  });

  it('does NOT auto-resume Sync when Sync finishes its final doc before preemption takes effect', async () => {
    const { fixture, config } = createProvisionedGraphFixture('graph-no-spurious-resume');
    const cfgUuid = fixture.configPage!.uuid;
    const token = 'rw_no_resume_token_12345';
    const local = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: token,
      enabled: true,
      autoSyncEnabled: false,
      readwiseCursor: {
        lastUpdatedAfter: '2026-12-07T09:00:00.000Z',
        lastAdmissionRuleHash: computeAdmissionRuleHash(config),
        pendingRetryDocIds: [],
        lastSuccessAt: '2026-12-07T09:00:00.000Z',
      },
    };
    const env = createMockControllerEnv(fixture, { byGraphKey: { [cfgUuid]: local } });
    const catalogStorage = createMemoryCatalogStorage();
    const cache = createTestCatalogCacheWriter(catalogStorage);
    const fp = await computeTokenFingerprint(token);
    await cache.writeHighlights(cfgUuid, {
      version: 1,
      tokenFingerprint: fp,
      highlightsSyncedThrough: '2026-12-07T09:00:00.000Z',
      byDocId: {},
    });

    let markOnlyDocWriting!: () => void;
    const onlyDocWriting = new Promise<void>((resolve) => {
      markOnlyDocWriting = resolve;
    });
    let releaseOnlyDocWrite!: () => void;
    const onlyDocGate = new Promise<void>((resolve) => {
      releaseOnlyDocWrite = resolve;
    });

    const origCreatePage = env.sdk.Editor.createPage;
    env.sdk.Editor.createPage = vi.fn(async (title: string, props?: unknown, opts?: unknown) => {
      if (title === 'Final Sync Doc') {
        markOnlyDocWriting();
        await onlyDocGate;
      }
      return await origCreatePage(title, props as never, opts as never);
    }) as typeof env.sdk.Editor.createPage;

    let syncFetchCount = 0;
    const listPage = mockListPage(
      async (_tok: string, params: ReaderListParams = {}): Promise<ReaderListPageResponse> => {
        if (params.id === 'import-doc-after-final') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [
              {
                id: 'import-doc-after-final',
                category: 'article',
                location: 'later',
                parent_id: null,
                title: 'Imported After Sync Done',
                notes: '',
                tags: {},
                saved_at: '2026-12-07T09:10:00.000Z',
                updated_at: '2026-12-07T09:10:00.000Z',
              },
            ],
          };
        }
        if (params.category === 'highlight' || params.category === 'note') {
          return { count: 0, nextPageCursor: null, results: [] };
        }
        syncFetchCount += 1;
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'final-sync-doc',
              category: 'article',
              location: 'later',
              parent_id: null,
              title: 'Final Sync Doc',
              notes: 'Note',
              tags: {},
              saved_at: '2026-12-07T09:05:00.000Z',
              updated_at: '2026-12-07T09:05:00.000Z',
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
      settleInsert: async () => undefined,
    });

    await controller.boot();
    const syncPromise = controller.triggerSync('manual');
    await onlyDocWriting;

    const importPromise = controller.confirmImport('import-doc-after-final');
    releaseOnlyDocWrite();

    const syncOutcome = await syncPromise;
    expect(syncOutcome?.kind).toBe('completed');
    if (syncOutcome?.kind === 'completed') {
      expect(syncOutcome.preempted).toBe(false);
    }

    const importRes = await importPromise;
    expect(importRes.ok).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(syncFetchCount).toBe(1);
    await controller.dispose();
  });

  it('coalesces scheduled poll fired during Import and executes it after Import inserts reference', async () => {
    const { fixture, config } = createProvisionedGraphFixture('graph-poll-coalesce');
    const cfgUuid = fixture.configPage!.uuid;
    const token = 'rw_poll_coalesce_12345';
    const local = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: token,
      enabled: true,
      autoSyncEnabled: true,
      startupDelaySeconds: 60,
      pollIntervalMinutes: 30,
      readwiseCursor: {
        lastUpdatedAfter: '2026-12-07T09:00:00.000Z',
        lastAdmissionRuleHash: computeAdmissionRuleHash(config),
        pendingRetryDocIds: [],
        lastSuccessAt: '2026-12-07T09:00:00.000Z',
      },
    };
    const env = createMockControllerEnv(fixture, { byGraphKey: { [cfgUuid]: local } });
    const clock = new DeterministicClock('2026-12-07T10:00:00.000Z');
    const catalogStorage = createMemoryCatalogStorage();
    const cache = createTestCatalogCacheWriter(catalogStorage);
    const fp = await computeTokenFingerprint(token);
    await cache.writeHighlights(cfgUuid, {
      version: 1,
      tokenFingerprint: fp,
      highlightsSyncedThrough: '2026-12-07T09:00:00.000Z',
      byDocId: {},
    });

    const events: string[] = [];
    let markImportInFlight!: () => void;
    const importInFlight = new Promise<void>((resolve) => {
      markImportInFlight = resolve;
    });
    let releaseImportFetch!: () => void;
    const importFetchGate = new Promise<void>((resolve) => {
      releaseImportFetch = resolve;
    });
    let markDeferredSyncStarted!: () => void;
    const deferredSyncStarted = new Promise<void>((resolve) => {
      markDeferredSyncStarted = resolve;
    });

    env.sdk.Editor.insertAtEditingCursor = vi.fn(async (text: string) => {
      events.push(`insert:${text}`);
    });

    const listPage = mockListPage(
      async (_tok: string, params: ReaderListParams = {}): Promise<ReaderListPageResponse> => {
        if (params.id === 'doc-during-poll') {
          markImportInFlight();
          await importFetchGate;
          return {
            count: 1,
            nextPageCursor: null,
            results: [
              {
                id: 'doc-during-poll',
                category: 'article',
                location: 'later',
                parent_id: null,
                title: 'Import During Poll',
                notes: '',
                tags: {},
                saved_at: '2026-12-07T09:50:00.000Z',
                updated_at: '2026-12-07T09:50:00.000Z',
              },
            ],
          };
        }
        if (params.category === 'highlight' || params.category === 'note') {
          return { count: 0, nextPageCursor: null, results: [] };
        }
        events.push('sync:deferred_poll');
        markDeferredSyncStarted();
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const controller = createTestController({
      sdk: env.sdk,
      readerClient: { verifyAuth: mockVerifyAuth(async () => true), listPage },
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      catalogStorage,
      settleInsert: async () => undefined,
      now: clock.api.now,
    });

    await controller.boot();
    const importPromise = controller.confirmImport('doc-during-poll');
    await importInFlight;
    expect(controller.getSnapshot().lifecycle.status).toBe('importing');

    await clock.advanceBy(60_000);
    expect(events).toEqual([]);

    releaseImportFetch();
    const importRes = await importPromise;
    expect(importRes.ok).toBe(true);

    await deferredSyncStarted;
    expect(events[0]).toMatch(/^insert:\[\[/);
    expect(events[1]).toBe('sync:deferred_poll');
    await controller.dispose();
  });

  it('saveConfig aligns includePureFeed (0-API prune on true->false and location=feed widen on false->true) and supports rebuildCatalogCache & loadLocalAnchoredReferences', async () => {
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
    const configWithFeed: GraphSharedConfigV2 = {
      ...config,
      sources: {
        readwiseReader: {
          ...config.sources.readwiseReader,
          importRules: { includePureFeed: true },
        },
      },
    };
    fixture.configPage!.rawConfig = serializeGraphSharedConfig(configWithFeed);

    const local = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: token,
      enabled: true,
      autoSyncEnabled: false,
    };
    const env = createMockControllerEnv(fixture, { byGraphKey: { [cfgUuid]: local } });
    const catalogStorage = createMemoryCatalogStorage();
    const cache = createTestCatalogCacheWriter(catalogStorage);
    const fp = await computeTokenFingerprint(token);

    await cache.writeDocs(cfgUuid, {
      version: 1,
      tokenFingerprint: fp,
      includesPureFeed: true,
      completeness: 'complete',
      lastUpdatedAfter: '2026-12-07T09:00:00.000Z',
      lastSyncedAt: '2026-12-07T09:00:00.000Z',
      entries: [
        {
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
        if (params.location === 'feed') {
          return {
            count: 1,
            nextPageCursor: null,
            results: [
              {
                id: 'doc-pure-feed-2',
                category: 'rss',
                location: 'feed',
                parent_id: null,
                title: 'Widened Feed Post',
                notes: '',
                tags: {},
                saved_at: '2026-12-07T09:30:00.000Z',
                updated_at: '2026-12-07T09:30:00.000Z',
              },
            ],
          };
        }
        return {
          count: 1,
          nextPageCursor: null,
          results: [
            {
              id: 'doc-rebuilt',
              category: 'article',
              location: 'later',
              parent_id: null,
              title: 'Rebuilt Article',
              notes: '',
              tags: {},
              saved_at: '2026-12-07T10:00:00.000Z',
              updated_at: '2026-12-07T10:00:00.000Z',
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
    expect(controller.getSnapshot().catalog.entries.map((e) => e.remoteDocId)).toEqual([
      'doc-lib-1',
      'doc-pure-feed-1',
    ]);

    const anchored = await controller.loadLocalAnchoredReferences();
    expect(anchored.get('doc-lib-1')).toEqual({
      entityId: 901,
      uuid: 'anchored-ref-uuid-901',
      title: 'Local Renamed Reference',
    });

    const pruneRes = await controller.saveConfig({
      ...configWithFeed,
      sources: {
        readwiseReader: {
          ...configWithFeed.sources.readwiseReader,
          importRules: { includePureFeed: false },
        },
      },
    });
    expect(pruneRes.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(listPage).not.toHaveBeenCalled();
    expect(controller.getSnapshot().catalog.entries.map((e) => e.remoteDocId)).toEqual([
      'doc-lib-1',
    ]);

    const widenRes = await controller.saveConfig({
      ...configWithFeed,
      sources: {
        readwiseReader: {
          ...configWithFeed.sources.readwiseReader,
          importRules: { includePureFeed: true },
        },
      },
    });
    expect(widenRes.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(requestedParams).toEqual([{ location: 'feed' }]);
    expect(controller.getSnapshot().catalog.entries.map((e) => e.remoteDocId)).toEqual([
      'doc-pure-feed-2',
      'doc-lib-1',
    ]);

    requestedParams.length = 0;
    await controller.rebuildCatalogCache();
    expect(requestedParams).toEqual([{}]);
    expect(controller.getSnapshot().catalog.entries.map((e) => e.remoteDocId)).toEqual([
      'doc-rebuilt',
    ]);
    await controller.dispose();
  });

  it('disables graph with token_invalidated on 401 during confirmImport and fences active import on handleGraphChanged', async () => {
    const { fixture } = createProvisionedGraphFixture('graph-import-401');
    const cfgUuid = fixture.configPage!.uuid;
    const token = 'rw_import_401_secret_999';
    const local = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: token,
      enabled: true,
      autoSyncEnabled: true,
    };
    const env = createMockControllerEnv(fixture, { byGraphKey: { [cfgUuid]: local } });
    const clock = new DeterministicClock('2026-12-07T10:00:00.000Z');

    const controller = createTestController({
      sdk: env.sdk,
      readerClient: {
        verifyAuth: mockVerifyAuth(async () => true),
        listPage: mockListPage(async () => {
          throw makeReadwiseAuthError(`Expired token ${token}`);
        }),
      },
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      catalogStorage: createMemoryCatalogStorage(),
      now: clock.api.now,
    });

    await controller.boot();
    const res401 = await controller.confirmImport('doc-any');
    expect(res401.ok).toBe(false);
    if (!res401.ok) {
      expect(res401.kind).toBe('token_invalidated');
      expect(res401.message).not.toContain(token);
    }
    expect(controller.getSnapshot().lifecycle).toMatchObject({
      status: 'disabled',
      reason: 'token_invalidated',
    });
    expect(clock.getNextFireAtIso()).toBeNull();
    expect(env.getStoredSettings().byGraphKey[cfgUuid]?.enabled).toBe(false);
    await controller.dispose();

    const { fixture: graphA } = createProvisionedGraphFixture('graph-import-a');
    const graphB = createEmptyGraphFixture('graph-import-b', true);
    const cfgUuidA = graphA.configPage!.uuid;
    const envSwitch = createMockControllerEnv(graphA, {
      byGraphKey: {
        [cfgUuidA]: {
          ...createDefaultGraphLocalState('fresh_init'),
          readwiseAccessToken: 'rw_switch_token_a',
          enabled: true,
          autoSyncEnabled: false,
        },
      },
    });

    let markImportStarted!: () => void;
    const importStarted = new Promise<void>((resolve) => {
      markImportStarted = resolve;
    });
    let capturedAbortSignal: AbortSignal | undefined;

    const controllerSwitch = createTestController({
      sdk: envSwitch.sdk,
      readerClient: {
        verifyAuth: mockVerifyAuth(async () => true),
        listPage: mockListPage(async (_tok, _params, signal): Promise<ReaderListPageResponse> => {
          capturedAbortSignal = signal;
          markImportStarted();
          return await new Promise<ReaderListPageResponse>((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        }),
      },
      settingsAdapter: envSwitch.settingsAdapter,
      catalogStorage: createMemoryCatalogStorage(),
    });

    await controllerSwitch.boot();
    const importPromise = controllerSwitch.confirmImport('doc-fence');
    await importStarted;

    envSwitch.switchGraph(graphB);
    const snapAfterSwitch = await controllerSwitch.handleGraphChanged();
    const fencedResult = await importPromise;

    expect(capturedAbortSignal?.aborted).toBe(true);
    expect(fencedResult).toMatchObject({ ok: false, kind: 'cancelled' });
    expect(snapAfterSwitch.lifecycle).toMatchObject({
      status: 'disabled',
      graphKey: 'graph-import-b',
      reason: 'fresh_install',
    });
    expect(snapAfterSwitch.uiSurface).toEqual({ kind: 'closed' });
    expect(snapAfterSwitch.catalog.freshness).toEqual({ kind: 'empty' });
    await controllerSwitch.dispose();
  });

  it('guards openImportPicker on busy_importing, token_invalidated, invalid_config, and disables graph on catalog refresh 401', async () => {
    const { fixture } = createProvisionedGraphFixture('graph-picker-guards');
    const cfgUuid = fixture.configPage!.uuid;
    const token = 'rw_guard_token_12345';
    const env = createMockControllerEnv(fixture, {
      byGraphKey: {
        [cfgUuid]: {
          ...createDefaultGraphLocalState('fresh_init'),
          readwiseAccessToken: token,
          enabled: true,
          autoSyncEnabled: true,
        },
      },
    });
    const clock = new DeterministicClock('2026-12-07T10:00:00.000Z');

    let markImportRunning!: () => void;
    const importRunning = new Promise<void>((resolve) => {
      markImportRunning = resolve;
    });
    let releaseImport!: () => void;
    const importGate = new Promise<void>((resolve) => {
      releaseImport = resolve;
    });
    let authFailOnCatalog = false;

    const controller = createTestController({
      sdk: env.sdk,
      readerClient: {
        verifyAuth: mockVerifyAuth(async () => true),
        listPage: mockListPage(async (_tok, params: ReaderListParams = {}): Promise<ReaderListPageResponse> => {
          if (params.id === 'doc-busy') {
            markImportRunning();
            await importGate;
            return { count: 0, nextPageCursor: null, results: [] };
          }
          if (authFailOnCatalog) {
            throw makeReadwiseAuthError(`Catalog 401 for ${token}`);
          }
          return { count: 0, nextPageCursor: null, results: [] };
        }),
      },
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      catalogStorage: createMemoryCatalogStorage(),
      now: clock.api.now,
    });

    await controller.boot();
    const importPromise = controller.confirmImport('doc-busy');
    await importRunning;

    expect(await controller.openImportPicker()).toMatchObject({
      ok: false,
      reason: 'busy_importing',
    });

    releaseImport();
    await importPromise;

    authFailOnCatalog = true;
    await controller.openImportPicker();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(controller.getSnapshot().lifecycle).toMatchObject({
      status: 'disabled',
      reason: 'token_invalidated',
    });
    expect(clock.getNextFireAtIso()).toBeNull();
    expect(await controller.openImportPicker()).toMatchObject({
      ok: false,
      reason: 'token_invalidated',
    });
    await controller.dispose();

    const invalidGraph = createEmptyGraphFixture('graph-invalid-cfg', true);
    invalidGraph.configPage = {
      id: 99,
      uuid: 'cfg-bad-json',
      title: 'Logseq Folio Config',
      rawConfig: '{not-valid-json',
    };
    const invalidEnv = createMockControllerEnv(invalidGraph);
    const invalidController = createTestController({
      sdk: invalidEnv.sdk,
      settingsAdapter: invalidEnv.settingsAdapter,
      catalogStorage: createMemoryCatalogStorage(),
    });
    await invalidController.boot();
    expect(await invalidController.openImportPicker()).toMatchObject({
      ok: false,
      reason: 'invalid_config',
    });
    await invalidController.dispose();
  });

  it('tracks ControllerSnapshot.locale via refreshLocale() across boot, openSettingsPanel, and openImportPicker', async () => {
    const { fixture } = createProvisionedGraphFixture('graph-locale');
    const cfgUuid = fixture.configPage!.uuid;
    const env = createMockControllerEnv(fixture, {
      byGraphKey: {
        [cfgUuid]: {
          ...createDefaultGraphLocalState('fresh_init'),
          readwiseAccessToken: 'rw_locale_token',
          enabled: true,
        },
      },
    });

    let preferredLanguage: string | undefined = 'zh-CN';
    env.sdk.App.getUserConfigs = vi.fn(async () => ({ preferredLanguage }) as never);

    const controller = createTestController({
      sdk: env.sdk,
      readerClient: {
        verifyAuth: mockVerifyAuth(async () => true),
        listPage: mockListPage(async () => ({ count: 0, nextPageCursor: null, results: [] })),
      },
      settingsAdapter: env.settingsAdapter,
      catalogStorage: createMemoryCatalogStorage(),
    });

    expect(controller.getSnapshot().locale).toBe('en');

    const bootSnap = await controller.boot();
    expect(bootSnap.locale).toBe('zh-CN');

    preferredLanguage = 'zh-TW';
    controller.openSettingsPanel('sync');
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getSnapshot().locale).toBe('en');

    preferredLanguage = 'zh-Hans';
    const pickerRes = await controller.openImportPicker();
    expect(pickerRes.ok).toBe(true);
    expect(controller.getSnapshot().locale).toBe('zh-CN');

    await controller.dispose();

    const blockedGraph = createEmptyGraphFixture('graph-locale-blocked', true);
    const blockedEnv = createMockControllerEnv(blockedGraph);
    let blockedLang = 'en';
    blockedEnv.sdk.App.getUserConfigs = vi.fn(async () => ({ preferredLanguage: blockedLang }) as never);
    const blockedController = createTestController({
      sdk: blockedEnv.sdk,
      settingsAdapter: blockedEnv.settingsAdapter,
      catalogStorage: createMemoryCatalogStorage(),
    });
    await blockedController.boot();
    expect(blockedController.getSnapshot().locale).toBe('en');

    blockedLang = 'zh-CN';
    const blockedPickerRes = await blockedController.openImportPicker();
    expect(blockedPickerRes.ok).toBe(false);
    if (!blockedPickerRes.ok) {
      expect(blockedPickerRes.reason).toBe('not_initialized');
      expect(blockedPickerRes.message).toContain('初始化');
    }
    expect(blockedController.getSnapshot().locale).toBe('zh-CN');
    await blockedController.dispose();
  });

  it('serializes concurrent boot() and handleGraphChanged() without rejecting superseded callers', async () => {
    const graphA = createEmptyGraphFixture('graph-race-A');
    const graphB = createEmptyGraphFixture('graph-race-B');
    const env = createMockControllerEnv(graphA);
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');

    const releaseFirstCheckRef: { current: (() => void) | null } = { current: null };
    let checkCalls = 0;
    env.sdk.App.checkCurrentIsDbGraph = vi.fn(async () => {
      checkCalls += 1;
      if (checkCalls === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstCheckRef.current = resolve;
        });
      }
      return true;
    });

    const controller = createTestController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    const firstBootPromise = controller.boot();
    await Promise.resolve();

    env.switchGraph(graphB);
    const secondBootPromise = controller.handleGraphChanged();
    releaseFirstCheckRef.current?.();

    const [firstSnap, secondSnap] = await Promise.all([firstBootPromise, secondBootPromise]);
    expect(firstSnap).toBeDefined();
    expect(secondSnap.graphKey).toBe('graph-race-B');
    expect(secondSnap.lifecycle).toEqual({
      status: 'disabled',
      graphKey: 'graph-race-B',
      reason: 'fresh_install',
      lastError: null,
    });
    expect(controller.getSnapshot().graphKey).toBe('graph-race-B');

    await controller.dispose();
  });

  it('maps interrupted initializeAndEnable, saveConfig, and confirmImport to structured { ok: false } results', async () => {
    const graphA = createEmptyGraphFixture('graph-int-A');
    const graphB = createEmptyGraphFixture('graph-int-B');
    const env = createMockControllerEnv(graphA);
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');

    let holdVerify = false;
    const releaseVerifyRef: { current: (() => void) | null } = { current: null };
    let holdListPage = false;
    const releaseListPageRef: { current: (() => void) | null } = { current: null };

    const readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> = {
      verifyAuth: mockVerifyAuth(async () => {
        if (holdVerify) {
          await new Promise<void>((resolve) => {
            releaseVerifyRef.current = resolve;
          });
        }
        return true;
      }),
      listPage: mockListPage(async () => {
        if (holdListPage) {
          await new Promise<void>((resolve) => {
            releaseListPageRef.current = resolve;
          });
        }
        return { count: 0, nextPageCursor: null, results: [] };
      }),
    };

    const controller = createTestController({
      sdk: env.sdk,
      readerClient,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();

    holdVerify = true;
    const initPromise = controller.initializeAndEnable(createDefaultGraphConfig(), {
      readwiseAccessToken: 'rw_token_int_1',
      autoSyncEnabled: false,
      pollIntervalMinutes: 30,
    });
    await Promise.resolve();
    env.switchGraph(graphB);
    const switchAfterInit = controller.handleGraphChanged();
    releaseVerifyRef.current?.();
    const [initRes] = await Promise.all([initPromise, switchAfterInit]);
    expect(initRes.ok).toBe(false);
    if (!initRes.ok) {
      expect(initRes.error.code).toBe('GRAPH_CHANGED');
    }

    holdVerify = false;
    const initOk = await controller.initializeAndEnable(createDefaultGraphConfig(), {
      readwiseAccessToken: 'rw_token_int_2',
      autoSyncEnabled: false,
      pollIntervalMinutes: 30,
    });
    expect(initOk.ok).toBe(true);

    holdVerify = true;
    const savePromise = controller.saveConfig(createDefaultGraphConfig(), {
      readwiseAccessToken: 'rw_token_int_3',
    });
    await Promise.resolve();
    env.switchGraph(graphA);
    const switchAfterSave = controller.handleGraphChanged();
    releaseVerifyRef.current?.();
    const [saveRes] = await Promise.all([savePromise, switchAfterSave]);
    expect(saveRes.ok).toBe(false);
    if (!saveRes.ok) {
      expect(saveRes.error.code).toBe('GRAPH_CHANGED');
    }

    holdVerify = false;
    const initOkA = await controller.initializeAndEnable(createDefaultGraphConfig(), {
      readwiseAccessToken: 'rw_token_int_4',
      autoSyncEnabled: false,
      pollIntervalMinutes: 30,
    });
    expect(initOkA.ok).toBe(true);

    holdListPage = true;
    const importPromise = controller.confirmImport('doc-interrupted', 'Interrupted Doc');
    await Promise.resolve();
    env.switchGraph(graphB);
    const switchAfterImport = controller.handleGraphChanged();
    releaseListPageRef.current?.();
    const [importRes] = await Promise.all([importPromise, switchAfterImport]);
    expect(importRes.ok).toBe(false);
    if (!importRes.ok) {
      expect(importRes.kind).toBe('cancelled');
    }

    await controller.dispose();
  });

  it('makes dispose() idempotent and guards post-dispose calls safely', async () => {
    const graph = createEmptyGraphFixture('graph-dispose-idempotent');
    const env = createMockControllerEnv(graph);
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const controller = createTestController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();

    const p1 = controller.dispose();
    const p2 = controller.dispose();
    await Promise.all([p1, p2]);
    await controller.dispose();

    const listener = vi.fn();
    const unsub = controller.subscribe(listener);
    controller.openSettingsPanel('sync');
    controller.closeUiSurface();
    expect(listener).not.toHaveBeenCalled();
    unsub();

    expect(controller.cancelSync()).toBe(false);
    expect((await controller.boot()).graphKey).toBe('graph-dispose-idempotent');
    expect((await controller.handleGraphChanged()).graphKey).toBe('graph-dispose-idempotent');
    expect(await controller.triggerSync('manual')).toBeNull();
    expect(await controller.enableAutoSync()).toBeNull();
    expect((await controller.testToken('rw_any')).ok).toBe(false);
    expect((await controller.openImportPicker()).ok).toBe(false);
    expect((await controller.confirmImport('doc-1')).ok).toBe(false);
    expect((await controller.initializeAndEnable(createDefaultGraphConfig(), {
      readwiseAccessToken: 'rw_any',
      pollIntervalMinutes: 30,
    })).ok).toBe(false);
    expect((await controller.saveConfig(createDefaultGraphConfig())).ok).toBe(false);
  });

  it('closes uiSurface quietly on dispose() without firing listeners and blocks late schema refresh writes', async () => {
    const graph = createEmptyGraphFixture('graph-dispose-quiet');
    const env = createMockControllerEnv(graph);
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const releasePropsRef: { current: (() => void) | null } = { current: null };
    const origGetAllProps = env.sdk.Editor.getAllProperties;
    env.sdk.Editor.getAllProperties = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        releasePropsRef.current = resolve;
      });
      return await origGetAllProps();
    });

    const controller = createTestController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    controller.openSettingsPanel('sync');
    expect(controller.getSnapshot().uiSurface.kind).toBe('panel');

    const listener = vi.fn();
    controller.subscribe(listener);

    const refreshPromise = controller.refreshSchemaCatalog();
    await Promise.resolve();

    const disposePromise = controller.dispose();
    releasePropsRef.current?.();
    await Promise.all([disposePromise, refreshPromise]);

    expect(listener).not.toHaveBeenCalled();
    expect(controller.getSnapshot().uiSurface).toEqual({ kind: 'closed' });
    expect(controller.getSnapshot().schemaCatalog).toBeNull();
  });

  it('aborts in-flight openImportPicker cleanly during handleGraphChanged without mutating uiSurface', async () => {
    const { fixture: graphA } = createProvisionedGraphFixture('graph-picker-A');
    const graphB = createEmptyGraphFixture('graph-picker-B');
    const cfgUuidA = graphA.configPage!.uuid;
    const localA = {
      ...createDefaultGraphLocalState('fresh_init'),
      readwiseAccessToken: 'rw_token_picker_12345',
      enabled: true,
      autoSyncEnabled: false,
    };
    const env = createMockControllerEnv(graphA, { byGraphKey: { [cfgUuidA]: localA } });
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');

    const releaseCaptureRef: { current: (() => void) | null } = { current: null };
    const captureEnteredRef: { current: (() => void) | null } = { current: null };
    const captureEntered = new Promise<void>((resolve) => {
      captureEnteredRef.current = resolve;
    });
    env.sdk.Editor.getCurrentBlock = vi.fn(async () => {
      captureEnteredRef.current?.();
      await new Promise<void>((resolve) => {
        releaseCaptureRef.current = resolve;
      });
      return null;
    });

    const controller = createTestController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
      clock: clock.clock,
      now: clock.api.now,
    });

    await controller.boot();

    const pickerPromise = controller.openImportPicker();
    await captureEntered;

    env.switchGraph(graphB);
    const switchPromise = controller.handleGraphChanged();
    releaseCaptureRef.current?.();

    const [pickerRes] = await Promise.all([pickerPromise, switchPromise]);
    expect(pickerRes.ok).toBe(false);
    expect(controller.getSnapshot().uiSurface).toEqual({ kind: 'closed' });
    expect(controller.getSnapshot().graphKey).toBe('graph-picker-B');

    await controller.dispose();
  });
});
