import type { ILSPluginUser, PageEntity } from '@logseq/libs/dist/LSPlugin';
import { describe, expect, it, vi } from 'vitest';
import {
  computeAdmissionRuleHash,
  createDefaultGraphConfig,
  serializeGraphSharedConfig,
  type GraphSharedConfigV1,
} from '../../src/config/graph-config';
import {
  createDefaultGraphLocalState,
  type LocalPluginSettings,
} from '../../src/config/local-config';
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
  ReaderAuthError,
  ReaderTransientError,
  type ReaderHttpClient,
  type ReaderListPageResponse,
} from '../../src/reader/http-client';
import { PluginController, type LocalSettingsAdapter } from '../../src/runtime/controller';
import { SyncScheduler, type SchedulerTimerApi } from '../../src/runtime/scheduler';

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

  readonly api: SchedulerTimerApi = {
    setTimeout: (cb, ms) => {
      const entry: FakeTimer = {
        id: this.nextId++,
        fireAt: this.currentMs + ms,
        cb,
        cleared: false,
      };
      this.timers.push(entry);
      return entry.id;
    },
    clearTimeout: (handle) => {
      const entry = this.timers.find((t) => t.id === handle);
      if (entry) {
        entry.cleared = true;
      }
    },
    now: () => this.currentMs,
  };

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
  config: GraphSharedConfigV1;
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
    props[slot] = { mode: 'default', resolvedIdent: PROP_SPECS[slot].defaultIdent };
  }

  for (const slot of PUBLIC_TAG_SLOTS) {
    const spec = TAG_SPECS[slot];
    const id = nextId++;
    fixture.tags.set(spec.defaultIdent, {
      id,
      uuid: `tag-uuid-${slot}`,
      ident: spec.defaultIdent,
      title: spec.defaultName,
      extendsIdents: spec.extendsSlot ? [TAG_SPECS[spec.extendsSlot].defaultIdent] : [],
      propertyIdents: [],
    });
    tags[slot] = { mode: 'default', resolvedIdent: spec.defaultIdent };
  }

  const config: GraphSharedConfigV1 = {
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
          return activeGraph.configPage
            ? [
                [
                  {
                    ':db/id': activeGraph.configPage.id,
                    ':block/uuid': activeGraph.configPage.uuid,
                    ':block/title': activeGraph.configPage.title,
                    [INTERNAL_PROPS.config.ident]: activeGraph.configPage.rawConfig,
                  },
                ],
              ]
            : [];
        }
        return [];
      }),
    },
    Editor: {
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
      createPage: vi.fn(async (title: string) => {
        graphWriteCalls.push(`createPage:${title}`);
        const id = nextId++;
        const uuid = `cfg-created-${id}`;
        activeGraph.configPage = { id, uuid, title, rawConfig: null };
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
    const controller = new PluginController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
      scheduler: new SyncScheduler(clock.api),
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
      verifyAuth: vi.fn(async () => {
        throw new ReaderAuthError(`Invalid token ${badToken}`);
      }),
      listPage: vi.fn(),
    };

    const controller = new PluginController({
      sdk: env.sdk,
      readerClient,
      settingsAdapter: env.settingsAdapter,
      scheduler: new SyncScheduler(clock.api),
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
      expect(res.error.message).not.toContain(badToken);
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
    const listPage = vi.fn(async (): Promise<ReaderListPageResponse> => ({
      count: 0,
      nextPageCursor: null,
      results: [],
    }));
    const readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> = {
      verifyAuth: vi.fn(async () => true),
      listPage,
    };
    const scheduler = new SyncScheduler(clock.api);

    const controller = new PluginController({
      sdk: env.sdk,
      readerClient,
      settingsAdapter: env.settingsAdapter,
      scheduler,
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
    expect(scheduler.getNextPollAt()).toBeNull();
    expect(listPage).not.toHaveBeenCalled();

    await clock.advanceBy(60 * 60_000);
    expect(listPage).not.toHaveBeenCalled();
  });

  it('enableAutoSync persists autoSyncEnabled: true, triggers immediate sync, schedules next poll; disableAutoSync clears schedule and keeps manual sync working', async () => {
    const graph = createEmptyGraphFixture('graph-auto-toggle');
    const env = createMockControllerEnv(graph);
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const listPage = vi.fn(async (): Promise<ReaderListPageResponse> => ({
      count: 0,
      nextPageCursor: null,
      results: [],
    }));
    const readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> = {
      verifyAuth: vi.fn(async () => true),
      listPage,
    };
    const scheduler = new SyncScheduler(clock.api);

    const controller = new PluginController({
      sdk: env.sdk,
      readerClient,
      settingsAdapter: env.settingsAdapter,
      scheduler,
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
    expect(scheduler.getNextPollAt()).toBe('2026-12-05T10:30:00.000Z');

    await controller.disableAutoSync();
    const snapAfterDisable = controller.getSnapshot();
    expect(snapAfterDisable.localState?.autoSyncEnabled).toBe(false);
    expect(env.getStoredSettings().byGraphKey[configPageUuid]?.autoSyncEnabled).toBe(false);
    expect(snapAfterDisable.lifecycle).toMatchObject({
      status: 'enabled',
      graphKey: 'graph-auto-toggle',
      nextPollAt: null,
    });
    expect(scheduler.getNextPollAt()).toBeNull();

    await clock.advanceBy(60 * 60_000);
    expect(listPage.mock.calls.length).toBe(callsAfterEnable);

    const manualOutcome = await controller.triggerSync('manual');
    expect(manualOutcome?.kind).toBe('completed');
    expect(listPage.mock.calls.length).toBeGreaterThan(callsAfterEnable);
    expect(controller.getSnapshot().lifecycle).toMatchObject({
      status: 'enabled',
      nextPollAt: null,
    });
    expect(scheduler.getNextPollAt()).toBeNull();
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
    const scheduler = new SyncScheduler(clock.api);

    let releaseList!: () => void;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    let markStarted!: () => void;
    const listStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const listPage = vi.fn(async (): Promise<ReaderListPageResponse> => {
      markStarted();
      await listGate;
      return { count: 0, nextPageCursor: null, results: [] };
    });

    const controller = new PluginController({
      sdk: env.sdk,
      readerClient: { verifyAuth: vi.fn(async () => true), listPage },
      settingsAdapter: env.settingsAdapter,
      scheduler,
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
    expect(scheduler.getNextPollAt()).toBeNull();
  });

  it('initializeAndEnable provisions defaults and schedules pollIntervalMinutes when autoSyncEnabled: true is passed', async () => {
    const graph = createEmptyGraphFixture('graph-init');
    const env = createMockControllerEnv(graph);
    const clock = new DeterministicClock('2026-12-05T10:00:00.000Z');
    const listPage = vi.fn(async (): Promise<ReaderListPageResponse> => ({
      count: 0,
      nextPageCursor: null,
      results: [],
    }));
    const readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> = {
      verifyAuth: vi.fn(async () => true),
      listPage,
    };

    const controller = new PluginController({
      sdk: env.sdk,
      readerClient,
      settingsAdapter: env.settingsAdapter,
      scheduler: new SyncScheduler(clock.api),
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
    const controller = new PluginController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
      scheduler: new SyncScheduler(clock.api),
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
    const controller = new PluginController({
      sdk: env.sdk,
      readerClient: { verifyAuth: vi.fn(async () => true), listPage: vi.fn() },
      settingsAdapter: env.settingsAdapter,
      scheduler: new SyncScheduler(clock.api),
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
    const listPage = vi.fn(async (): Promise<ReaderListPageResponse> => ({
      count: 0,
      nextPageCursor: null,
      results: [],
    }));
    const controller = new PluginController({
      sdk: env.sdk,
      readerClient: { verifyAuth: vi.fn(async () => true), listPage },
      settingsAdapter: env.settingsAdapter,
      scheduler: new SyncScheduler(clock.api),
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
    const controller = new PluginController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
      scheduler: new SyncScheduler(clock.api),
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
    const controller = new PluginController({
      sdk: env.sdk,
      settingsAdapter: env.settingsAdapter,
      scheduler: new SyncScheduler(clock.api),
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
    const scheduler = new SyncScheduler(clock.api);

    let mode: '403' | '401' = '403';
    const readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> = {
      verifyAuth: vi.fn(async () => true),
      listPage: vi.fn(async () => {
        if (mode === '403') {
          throw new ReaderTransientError('Forbidden (HTTP 403)', { status: 403, code: 'READER_HTTP_403' });
        }
        throw new ReaderAuthError('Unauthorized (HTTP 401)');
      }),
    };

    const controller = new PluginController({
      sdk: env.sdk,
      readerClient,
      settingsAdapter: env.settingsAdapter,
      scheduler,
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
    expect(scheduler.getNextPollAt()).toBeNull();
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
    const scheduler = new SyncScheduler(clock.api);

    let capturedSignal: AbortSignal | undefined;
    let releaseList!: () => void;
    const listStarted = new Promise<void>((resolve) => {
      releaseList = resolve;
    });

    const readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> = {
      verifyAuth: vi.fn(async () => true),
      listPage: vi.fn(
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

    const controller = new PluginController({
      sdk: env.sdk,
      readerClient,
      settingsAdapter: env.settingsAdapter,
      scheduler,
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
    expect(scheduler.getNextPollAt()).toBeNull();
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
    const scheduler = new SyncScheduler(clock.api);
    const readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> = {
      verifyAuth: vi.fn(async () => true),
      listPage: vi.fn(async (): Promise<ReaderListPageResponse> => ({
        count: 0,
        nextPageCursor: null,
        results: [],
      })),
    };

    const controller = new PluginController({
      sdk: env.sdk,
      readerClient,
      settingsAdapter: env.settingsAdapter,
      scheduler,
      now: clock.api.now,
    });

    await controller.boot();

    const saveRes = await controller.saveConfig(
      {
        ...config,
        features: { importReaderTags: true },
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
    expect(scheduler.getNextPollAt()).toBeNull();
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
    const scheduler = new SyncScheduler(clock.api);
    const listPage = vi.fn();

    const controller = new PluginController({
      sdk: env.sdk,
      readerClient: { verifyAuth: vi.fn(async () => true), listPage },
      settingsAdapter: env.settingsAdapter,
      scheduler,
      now: clock.api.now,
    });

    await controller.boot();
    fixture.configPage = null;

    await controller.triggerSync('manual');
    expect(listPage).not.toHaveBeenCalled();
    expect(scheduler.getNextPollAt()).toBeNull();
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
      const controller = new PluginController({
        sdk: env.sdk,
        readerClient: { verifyAuth: vi.fn(async () => true), listPage: vi.fn() },
        settingsAdapter: env.settingsAdapter,
      });

      const snap = await controller.boot();
      expect(snap.lifecycle.status).toBe('disabled');
      if (snap.lifecycle.status === 'disabled') {
        expect(snap.lifecycle.lastError?.code).toBe('BOOT_FAILED');
        expect(snap.lifecycle.lastError?.message).toContain('DataScript query error');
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
    const scheduler = new SyncScheduler(clock.api);

    let releaseGraphAList!: () => void;
    const graphAListGate = new Promise<void>((resolve) => {
      releaseGraphAList = resolve;
    });
    let markGraphAStarted!: () => void;
    const graphAStarted = new Promise<void>((resolve) => {
      markGraphAStarted = resolve;
    });

    const listPage = vi.fn(
      async (token: string): Promise<ReaderListPageResponse> => {
        if (token === 'rw_token_a_12345') {
          markGraphAStarted();
          await graphAListGate;
          return { count: 0, nextPageCursor: null, results: [] };
        }
        return { count: 0, nextPageCursor: null, results: [] };
      },
    );

    const controller = new PluginController({
      sdk: env.sdk,
      readerClient: { verifyAuth: vi.fn(async () => true), listPage },
      settingsAdapter: env.settingsAdapter,
      scheduler,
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
      const controller = new PluginController({
        sdk: env.sdk,
        readerClient: {
          verifyAuth: vi.fn(async () => true),
          listPage: vi.fn(async () => ({ count: 0, nextPageCursor: null, results: [] })),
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
    const scheduler = new SyncScheduler(clock.api);

    let releaseVerify!: () => void;
    const verifyGate = new Promise<void>((resolve) => {
      releaseVerify = resolve;
    });

    const controller = new PluginController({
      sdk: env.sdk,
      readerClient: {
        verifyAuth: vi.fn(async () => {
          await verifyGate;
          return true;
        }),
        listPage: vi.fn(async () => ({ count: 0, nextPageCursor: null, results: [] })),
      },
      settingsAdapter: env.settingsAdapter,
      scheduler,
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
    expect(scheduler.getNextPollAt()).toBeNull();
  });
});
