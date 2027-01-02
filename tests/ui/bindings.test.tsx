// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { h, render } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  CatalogEntry,
  CatalogFreshnessState,
  CatalogSnapshotView,
} from '../../src/catalog/types';
import {
  createDefaultGraphConfig,
  type GraphSharedConfigV3,
} from '../../src/config/graph-config';
import {
  createDefaultGraphLocalState,
  type PerGraphLocalState,
} from '../../src/config/local-config';
import {
  BUILTIN_CLASS_IDENTS,
  DEFAULT_PROP_TARGETS,
  PROP_SPECS,
  PUBLIC_TAG_SLOTS,
  SHARED_PROP_SLOTS,
  SOURCE_TAG_SPECS,
  TAG_SPECS,
} from '../../src/domain/schema-specs';
import type {
  DuplicateAnchorConflict,
  GraphLifecycleState,
  GraphSchemaCatalog,
  SnapshotPropertySchema,
  SnapshotTagSchema,
  SourceId,
  SourceLifecycleState,
  SyncReport,
} from '../../src/domain/types';
import { SOURCE_ERROR_CODES } from '../../src/i18n/descriptors';
import type {
  ControllerListener,
  ControllerSnapshot,
  FolioController,
  SettingsTabId,
} from '../../src/runtime/folio-controller';
import type { SourceCollectionOption } from '../../src/sources/types';
import { AlertNotice } from '../../src/ui/AlertNotice';
import { App } from '../../src/ui/App';
import {
  getToolbarBadgeState,
  mountPluginUI,
  registerLocalizedCommandPalette,
} from '../../src/ui/bridge';
import { DuplicateConflictList } from '../../src/ui/DuplicateConflictList';
import { I18nProvider } from '../../src/ui/i18n';
import { openLogseqNodeRef } from '../../src/ui/node-navigation';

function flushUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeSharedTags(): SnapshotTagSchema[] {
  return Object.values(TAG_SPECS).map((spec, idx) => ({
    entityId: 10 + idx,
    uuid: `t-${spec.slot}`,
    ident: spec.defaultIdent,
    title: spec.defaultName,
    extendsIdents: [],
    propertyIdents: [],
  }));
}

function makeCatalog(options?: {
  tags?: SnapshotTagSchema[];
  props?: SnapshotPropertySchema[];
}): GraphSchemaCatalog {
  const tagsByIdent = new Map<string, SnapshotTagSchema>();
  for (const tag of options?.tags ?? []) {
    tagsByIdent.set(tag.ident, tag);
  }
  const propertiesByIdent = new Map<string, SnapshotPropertySchema>();
  for (const prop of options?.props ?? []) {
    propertiesByIdent.set(prop.ident, prop);
  }
  return { propertiesByIdent, tagsByIdent };
}

function makeCatalogEntry(id: string, sourceId: SourceId = 'readwise-reader'): CatalogEntry {
  return {
    sourceId,
    remoteDocId: id,
    title: `Doc ${id}`,
    authors: [],
    publication: null,
    sourceUrl: null,
    readerUrl: null,
    tags: [],
    category: 'article',
    location: 'archive',
    hasHighlight: false,
    hasDocumentNote: false,
    savedAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    sortTimestampMs: Date.parse('2026-12-06T00:00:00.000Z'),
  };
}

function makeEmptyCatalog(): CatalogSnapshotView {
  return {
    freshness: { kind: 'empty' },
    entries: [],
    includesPureFeed: false,
    lastSyncedAt: null,
  };
}

function makeDefaultSources(
  overrides?: Partial<Record<SourceId, SourceLifecycleState>>,
): Readonly<Record<SourceId, SourceLifecycleState>> {
  return {
    'readwise-reader': overrides?.['readwise-reader'] ?? {
      status: 'disconnected',
      reason: 'disabled',
      lastError: null,
    },
    zotero: overrides?.zotero ?? {
      status: 'disconnected',
      reason: 'disabled',
      lastError: null,
    },
  };
}

function makeReadyLocalState(options?: {
  readwiseToken?: string;
  readwiseConnected?: boolean;
  readwiseAutoSync?: boolean;
  zoteroKey?: string;
  zoteroConnected?: boolean;
  zoteroAutoSync?: boolean;
  zoteroNotesRead?: boolean;
  zoteroUsername?: string | null;
  zoteroUserId?: string;
}): PerGraphLocalState {
  const base = createDefaultGraphLocalState();
  return {
    sources: {
      'readwise-reader': {
        ...base.sources['readwise-reader'],
        accessToken: options?.readwiseToken ?? 'rw_tok',
        enabled: options?.readwiseConnected ?? true,
        autoSyncEnabled: options?.readwiseAutoSync ?? false,
      },
      zotero: {
        ...base.sources.zotero,
        apiKey: options?.zoteroKey ?? '',
        enabled: options?.zoteroConnected ?? false,
        autoSyncEnabled: options?.zoteroAutoSync ?? false,
        keyInfo: options?.zoteroUserId
          ? {
              userId: options.zoteroUserId,
              username: options.zoteroUsername ?? null,
              libraryRead: true,
              notesRead: options.zoteroNotesRead ?? true,
            }
          : null,
      },
    },
  };
}

type PartialControllerSnapshot = {
  readonly graph: GraphLifecycleState;
  readonly sources?: Readonly<Record<SourceId, SourceLifecycleState>>;
  readonly locale?: ControllerSnapshot['locale'];
  readonly graphConfig: GraphSharedConfigV3 | null;
  readonly configPageUuid: string | null;
  readonly localState: PerGraphLocalState | null;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly sourceSchemaReadiness?: ControllerSnapshot['sourceSchemaReadiness'];
  readonly catalogs?: Partial<Record<SourceId, CatalogSnapshotView>>;
  readonly uiSurface?: ControllerSnapshot['uiSurface'];
  readonly activeMainOp?: ControllerSnapshot['activeMainOp'];
  readonly zoteroMigration?: ControllerSnapshot['zoteroMigration'];
  readonly legacySchemaCleanup?: ControllerSnapshot['legacySchemaCleanup'];
};

function completeSnapshot(partial: PartialControllerSnapshot): ControllerSnapshot {
  return {
    graph: partial.graph,
    sources: partial.sources ?? makeDefaultSources(),
    locale: partial.locale ?? 'zh-CN',
    graphConfig: partial.graphConfig,
    configPageUuid: partial.configPageUuid,
    localState: partial.localState,
    schemaCatalog: partial.schemaCatalog,
    sourceSchemaReadiness: partial.sourceSchemaReadiness ?? {
      'readwise-reader': { status: 'ready', warnings: [] },
      zotero: { status: 'ready', warnings: [] },
    },
    catalogs: {
      'readwise-reader': partial.catalogs?.['readwise-reader'] ?? makeEmptyCatalog(),
      zotero: partial.catalogs?.zotero ?? makeEmptyCatalog(),
    },
    uiSurface: partial.uiSurface ?? { kind: 'closed' },
    activeMainOp: partial.activeMainOp ?? null,
    zoteroMigration: partial.zoteroMigration ?? {
      status: 'idle',
      progress: null,
      lastReport: null,
    },
    legacySchemaCleanup: partial.legacySchemaCleanup ?? {
      status: 'idle',
      lastReport: null,
    },
  };
}

function createFakeController(
  initial: PartialControllerSnapshot,
  options?: {
    readonly collections?: readonly SourceCollectionOption[];
  },
) {
  let snapshot = completeSnapshot(initial);
  const listeners = new Set<ControllerListener>();

  const emit = (next: PartialControllerSnapshot) => {
    snapshot = completeSnapshot(next);
    for (const listener of listeners) {
      listener(snapshot);
    }
  };

  const controller = {
    getSnapshot: vi.fn(() => snapshot),
    subscribe: vi.fn((listener: ControllerListener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    refreshSchemaCatalog: vi.fn(async () => {
      const cat = snapshot.schemaCatalog ?? makeCatalog();
      emit({ ...snapshot, schemaCatalog: cat });
      return cat;
    }),
    testSourceCredentials: vi.fn<FolioController['testSourceCredentials']>(async () => ({
      ok: true as const,
    })),
    initializeSchema: vi.fn<FolioController['initializeSchema']>(async (draftConfig) => ({
      ok: true as const,
      config: draftConfig,
      configPageUuid: 'cfg-page-uuid',
    })),
    saveSchemaConfig: vi.fn<FolioController['saveSchemaConfig']>(async (nextConfig) => ({
      ok: true as const,
      config: nextConfig,
      configPageUuid: 'cfg-page-uuid',
    })),
    initializeSourceSchema: vi.fn<FolioController['initializeSourceSchema']>(
      async (sourceId, input = {}) => {
        const prevConfig = snapshot.graphConfig ?? createDefaultGraphConfig();
        const prevLocal = snapshot.localState ?? createDefaultGraphLocalState();
        const nextConfig: GraphSharedConfigV3 = {
          ...prevConfig,
          bindings: {
            ...prevConfig.bindings,
            sourceTags: {
              ...prevConfig.bindings.sourceTags,
              [sourceId]: {
                ...prevConfig.bindings.sourceTags[sourceId],
                ...(input.schema?.tags ?? {}),
              },
            },
            props: {
              ...prevConfig.bindings.props,
              ...(input.schema?.props ?? {}),
            },
          },
        };
        return {
          ok: true as const,
          sourceId,
          config: nextConfig,
          localState: prevLocal,
        };
      },
    ),
    enableSource: vi.fn<FolioController['enableSource']>(async (sourceId) => {
      const prevConfig = snapshot.graphConfig ?? createDefaultGraphConfig();
      const prevLocal = snapshot.localState ?? createDefaultGraphLocalState();
      return {
        ok: true as const,
        sourceId,
        config: prevConfig,
        localState: prevLocal,
        verified: { ok: true as const },
      };
    }),
    disableSource: vi.fn<FolioController['disableSource']>(async (sourceId) => {
      const prevLocal = snapshot.localState ?? createDefaultGraphLocalState();
      return {
        ok: true as const,
        sourceId,
        localState: prevLocal,
      };
    }),
    saveSourceSettings: vi.fn<FolioController['saveSourceSettings']>(async (sourceId, input) => {
      const prevConfig = snapshot.graphConfig ?? createDefaultGraphConfig();
      const prevLocal = snapshot.localState ?? createDefaultGraphLocalState();
      let nextConfig = prevConfig;
      let nextLocal = prevLocal;
      if (sourceId === 'readwise-reader') {
        const rw = input as {
          token?: string;
          pollIntervalMinutes?: number;
          admission?: GraphSharedConfigV3['sources']['readwise-reader']['admission'];
          importRules?: GraphSharedConfigV3['sources']['readwise-reader']['importRules'];
        };
        nextConfig = {
          ...prevConfig,
          sources: {
            ...prevConfig.sources,
            'readwise-reader': {
              admission: rw.admission ?? prevConfig.sources['readwise-reader'].admission,
              importRules: rw.importRules ?? prevConfig.sources['readwise-reader'].importRules,
            },
          },
        };
        nextLocal = {
          sources: {
            ...prevLocal.sources,
            'readwise-reader': {
              ...prevLocal.sources['readwise-reader'],
              accessToken: rw.token ?? prevLocal.sources['readwise-reader'].accessToken,
              pollIntervalMinutes:
                rw.pollIntervalMinutes ?? prevLocal.sources['readwise-reader'].pollIntervalMinutes,
              enabled: true,
            },
          },
        };
      } else {
        const z = input as {
          token?: string;
          pollIntervalMinutes?: number;
          admission?: GraphSharedConfigV3['sources']['zotero']['admission'];
        };
        nextConfig = {
          ...prevConfig,
          sources: {
            ...prevConfig.sources,
            zotero: {
              admission: z.admission ?? prevConfig.sources.zotero.admission,
            },
          },
        };
        nextLocal = {
          sources: {
            ...prevLocal.sources,
            zotero: {
              ...prevLocal.sources.zotero,
              apiKey: z.token ?? prevLocal.sources.zotero.apiKey,
              pollIntervalMinutes:
                z.pollIntervalMinutes ?? prevLocal.sources.zotero.pollIntervalMinutes,
              enabled: true,
            },
          },
        };
      }
      return {
        ok: true as const,
        sourceId,
        config: nextConfig,
        localState: nextLocal,
        verified: null,
      };
    }),
    rebuildCatalogCache: vi.fn(async () => undefined),
    loadSourceCollections: vi.fn(async () => options?.collections ?? []),
    enableAutoSync: vi.fn(async () => null),
    disableAutoSync: vi.fn(async () => undefined),
    triggerSync: vi.fn(async () => null),
    cancelSync: vi.fn(() => true),
    openSettingsPanel: vi.fn((initialTab: SettingsTabId = 'sync') => {
      emit({ ...snapshot, uiSurface: { kind: 'panel', initialTab } });
    }),
    closeUiSurface: vi.fn(() => {
      if (snapshot.uiSurface.kind === 'closed') {
        return;
      }
      emit({ ...snapshot, uiSurface: { kind: 'closed' } });
    }),
    openImportPicker: vi.fn(async (sourceId: SourceId = 'readwise-reader') => {
      emit({
        ...snapshot,
        uiSurface: { kind: 'import_picker', sourceId, editorContext: null },
      });
      return { ok: true as const };
    }),
    confirmImport: vi.fn(),
    loadLocalAnchoredReferences: vi.fn(async () => new Map()),
    prescanZoteroLocalMigration: vi.fn<FolioController['prescanZoteroLocalMigration']>(
      async () => ({
        ok: true as const,
        result: {
          totalCandidatePages: 0,
          runnableCount: 0,
          preflightFailureCount: 0,
          preflightFailures: [],
          skippedCompletedCount: 0,
          resumedCount: 0,
          protectedPropCount: 0,
          protectedTagCount: 0,
        },
      }),
    ),
    startZoteroLocalMigration: vi.fn<FolioController['startZoteroLocalMigration']>(async () => ({
      ok: true as const,
      report: {
        runId: 'mig-1',
        startedAt: '2026-12-31T00:00:00.000Z',
        finishedAt: '2026-12-31T00:00:01.000Z',
        status: 'success',
        totalCandidates: 0,
        succeededCount: 0,
        failedCount: 0,
        unprocessedCount: 0,
        skippedCompletedCount: 0,
        suspectedAccountMismatch: false,
        failures: [],
        fatalError: null,
      },
    })),
    cancelZoteroLocalMigration: vi.fn(() => true),
    auditLegacyZoteroSchema: vi.fn<FolioController['auditLegacyZoteroSchema']>(async () => ({
      ok: true as const,
      result: {
        scannedAt: '2026-12-31T00:00:00.000Z',
        safeToDelete: [],
        inUse: [],
        protectedItems: [],
      },
    })),
    runLegacyZoteroSchemaCleanup: vi.fn<FolioController['runLegacyZoteroSchemaCleanup']>(
      async (mode) => ({
        ok: true as const,
        report: {
          runId: 'clean-1',
          mode,
          status: 'success',
          finishedAt: '2026-12-31T00:00:01.000Z',
          deletedCount: 0,
          skippedInUseCount: 0,
          preservedProtectedCount: 0,
          failures: [],
        },
      }),
    ),
    refreshLocale: vi.fn(async () => snapshot.locale),
  };

  return {
    controller: controller as unknown as FolioController,
    spies: controller,
    emit,
  };
}

function clickElement(el: Element): void {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

function inputText(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('Preact Main UI (4-Tab Multi-Source Settings: 同步状态, Readwise, Zotero, Schema)', () => {
  const containers: HTMLElement[] = [];

  function createContainer(): HTMLElement {
    const div = document.createElement('div');
    document.body.appendChild(div);
    containers.push(div);
    return div;
  }

  afterEach(() => {
    for (const el of containers.splice(0)) {
      render(null, el);
      el.remove();
    }
    document.body.innerHTML = '';
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.removeAttribute('lang');
    document.documentElement.removeAttribute('style');
    vi.restoreAllMocks();
  });

  it('renders 4 sidebar tabs and navigates across 同步状态, Readwise, Zotero, and 3-section shared Schema with no Refresh Schema button or header badges', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
    const { controller } = createFakeController({
      graph: { status: 'ready', graphKey: 'logseq_db_folio-test', configPageUuid: 'cfg-1' },
      sources: makeDefaultSources({
        'readwise-reader': { status: 'idle', nextPollAt: null, lastReport: null },
      }),
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState(),
      schemaCatalog: makeCatalog(),
    });

    render(h(App, { controller, initialTab: 'sync' }), container);
    await flushUi();

    const navButtons = Array.from(container.querySelectorAll('.folio-nav-item'));
    expect(navButtons.map((btn) => btn.textContent?.trim())).toEqual([
      '同步状态',
      'Readwise',
      'Zotero',
      'Schema',
    ]);
    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('同步状态');

    clickElement(navButtons[1]!);
    await flushUi();
    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('Readwise');
    expect(
      Array.from(container.querySelectorAll('.folio-group-title')).map((el) =>
        el.textContent?.trim(),
      ),
    ).toEqual(['连接', 'Schema', '同步设置', '导入设置']);
    expect(
      Array.from(container.querySelectorAll('[data-slot-kind="prop"]')).map((el) =>
        el.getAttribute('data-slot'),
      ),
    ).toEqual(['readwiseTags', 'readerUrl']);
    expect(container.querySelectorAll('.folio-pane-header button')).toHaveLength(1);
    expect(container.querySelector('.folio-pane-header .folio-badge')).toBeNull();

    clickElement(navButtons[2]!);
    await flushUi();
    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('Zotero');
    expect(
      Array.from(container.querySelectorAll('.folio-group-title')).map((el) =>
        el.textContent?.trim(),
      ),
    ).toEqual(['连接', 'Schema', '同步设置', '导入设置', '从 Logseq Zotero Local 迁移']);
    expect(
      Array.from(container.querySelectorAll('[data-slot-kind="prop"]')).map((el) =>
        el.getAttribute('data-slot'),
      ),
    ).toEqual(['zoteroTags', 'zoteroCollections', 'zoteroUrl']);

    clickElement(navButtons[3]!);
    await flushUi();
    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('Schema');
    expect(
      Array.from(container.querySelectorAll('.folio-group-title')).map((el) =>
        el.textContent?.trim(),
      ),
    ).toEqual(['标题字符转义', '公开 Tag', '通用属性']);
    expect(container.querySelectorAll('[data-slot-kind="tag"]').length).toBe(3);
    expect(container.querySelectorAll('[data-slot-kind="prop"]').length).toBe(11);
    expect(container.querySelector('[data-slot="readwiseTags"]')).toBeNull();
    expect(container.querySelector('[data-slot="readerUrl"]')).toBeNull();
    expect(container.querySelector('[data-slot="zoteroTags"]')).toBeNull();
    expect(container.querySelector('[data-slot="zoteroCollections"]')).toBeNull();
    expect(container.querySelector('[data-slot="zoteroUrl"]')).toBeNull();
    expect(container.querySelectorAll('.folio-pane-header button')).toHaveLength(1);
    expect(container.querySelector('.folio-pane-header')?.textContent).not.toContain('刷新 Schema');
    expect(container.querySelector('.folio-pane-header .folio-badge')).toBeNull();
  });

  it('defaults to schema tab when graph is uninitialized and initialTab is omitted, and syncs on initialTab prop change', async () => {
    const container = createContainer();
    const { controller } = createFakeController({
      graph: { status: 'uninitialized', graphKey: 'test-db', lastError: null },
      graphConfig: null,
      configPageUuid: null,
      localState: null,
      schemaCatalog: makeCatalog(),
    });

    render(h(App, { controller }), container);
    await flushUi();
    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('Schema');
    expect(container.querySelector('.folio-footer .folio-btn--primary')?.textContent).toBe(
      '初始化 Schema',
    );
    expect(container.querySelectorAll('[data-slot-kind="prop"]').length).toBe(11);

    render(h(App, { controller, initialTab: 'readwise' }), container);
    await flushUi();
    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('Readwise');
    expect(container.textContent).toContain('请先在 Schema 页签初始化图谱');
  });

  it('collapses Author sub-row in Schema tab and Zotero Tags sub-row + Zotero Collections -> 默认 Tags in Zotero tab', async () => {
    const container = createContainer();
    const { controller, spies } = createFakeController({
      graph: { status: 'uninitialized', graphKey: 'test-db', lastError: null },
      graphConfig: null,
      configPageUuid: null,
      localState: null,
      schemaCatalog: makeCatalog(),
      sourceSchemaReadiness: {
        'readwise-reader': { status: 'unknown' },
        zotero: { status: 'unknown' },
      },
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    expect(container.querySelector('#folio-preserve-taxonomy-hierarchy')).not.toBeNull();
    expect(
      container.querySelector('#folio-preserve-taxonomy-hierarchy')?.getAttribute('aria-checked'),
    ).toBe('true');

    const authorRow = container.querySelector('[data-slot="author"]') as HTMLElement;
    expect(authorRow.textContent).toContain('包含所有创作者角色');
    const authorCb = authorRow.querySelector('.folio-cb') as HTMLButtonElement;
    clickElement(authorCb);
    await flushUi();
    expect(authorRow.textContent).not.toContain('包含所有创作者角色');
    expect(authorRow.querySelector('.folio-sub-row')).toBeNull();

    const initBtn = container.querySelector('.folio-footer .folio-btn--primary') as HTMLButtonElement;
    expect(initBtn.disabled).toBe(false);
    clickElement(initBtn);
    await flushUi();

    expect(spies.initializeSchema).toHaveBeenCalledTimes(1);
    const initialized = spies.initializeSchema.mock.calls[0]?.[0] as GraphSharedConfigV3;
    expect(initialized.bindings.props.author.enabled).toBe(false);

    const zoteroContainer = createContainer();
    const zoteroFake = createFakeController({
      graph: { status: 'ready', graphKey: 'test-db', configPageUuid: 'cfg-1' },
      graphConfig: createDefaultGraphConfig('2026-12-06T00:00:00.000Z'),
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState(),
      schemaCatalog: makeCatalog({ tags: makeSharedTags() }),
      sourceSchemaReadiness: {
        'readwise-reader': { status: 'ready', warnings: [] },
        zotero: {
          status: 'unready',
          hasUnconfigured: false,
          issues: [
            {
              code: 'MISSING_PROPERTY',
              slot: 'zoteroUrl',
              ident: DEFAULT_PROP_TARGETS['zotero-url'].ident,
            },
          ],
        },
      },
    });
    render(h(App, { controller: zoteroFake.controller, initialTab: 'zotero' }), zoteroContainer);
    await flushUi();

    const zoteroTagsRow = zoteroContainer.querySelector('[data-slot="zoteroTags"]') as HTMLElement;
    expect(zoteroTagsRow.textContent).toContain('排除自动标签');
    const zoteroTagsCb = zoteroTagsRow.querySelector('.folio-cb') as HTMLButtonElement;
    clickElement(zoteroTagsCb);
    await flushUi();
    expect(zoteroTagsRow.textContent).not.toContain('排除自动标签');
    expect(zoteroTagsRow.querySelector('.folio-sub-row')).toBeNull();

    const collectionsTrigger = zoteroContainer.querySelector(
      '#folio-prop-select-zoteroCollections',
    ) as HTMLButtonElement;
    expect(collectionsTrigger.textContent).toContain('默认 Collections');
    clickElement(collectionsTrigger);
    await flushUi();

    const defaultTagsOpt = Array.from(zoteroContainer.querySelectorAll('[role="option"]')).find(
      (el) => el.textContent?.includes('默认 Tags'),
    ) as HTMLButtonElement;
    expect(defaultTagsOpt).toBeDefined();
    clickElement(defaultTagsOpt);
    await flushUi();
    expect(collectionsTrigger.textContent).toContain('默认 Tags');

    const zoteroInitBtn = zoteroContainer.querySelector(
      '.folio-footer .folio-btn--primary',
    ) as HTMLButtonElement;
    expect(zoteroInitBtn.textContent).toBe('初始化 Schema');
    expect(zoteroInitBtn.disabled).toBe(false);
    clickElement(zoteroInitBtn);
    await flushUi();

    expect(zoteroContainer.querySelector('[role="alertdialog"]')).toBeNull();
    expect(zoteroFake.spies.initializeSourceSchema).toHaveBeenCalledWith(
      'zotero',
      expect.objectContaining({
        schema: expect.objectContaining({
          props: expect.objectContaining({
            zoteroTags: expect.objectContaining({ enabled: false }),
            zoteroCollections: expect.objectContaining({
              target: { mode: 'default', defaultKey: 'tags' },
            }),
          }),
        }),
      }),
    );
  });

  it('shows save-time confirmation modal on Schema binding change, while Readwise/Zotero saves never trigger it', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
    const catalog = makeCatalog({
      tags: makeSharedTags(),
      props: [
        {
          entityId: 201,
          uuid: 'p-201',
          ident: ':user.property/custom-title',
          title: '自定义标题',
          type: 'default',
          cardinality: 'one',
          classes: [],
        },
      ],
    });

    const { controller, spies } = createFakeController({
      graph: { status: 'ready', graphKey: 'test-db', configPageUuid: 'cfg-1' },
      sources: makeDefaultSources({
        'readwise-reader': { status: 'idle', nextPollAt: null, lastReport: null },
      }),
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState(),
      schemaCatalog: catalog,
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    const titleTrigger = container.querySelector('#folio-prop-select-title') as HTMLButtonElement;
    clickElement(titleTrigger);
    await flushUi();
    const customTitleOpt = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes(':user.property/custom-title'),
    ) as HTMLButtonElement;
    clickElement(customTitleOpt);
    await flushUi();

    const saveBtn = container.querySelector('.folio-footer .folio-btn--primary') as HTMLButtonElement;
    expect(saveBtn.textContent).toBe('保存 Schema');
    clickElement(saveBtn);
    await flushUi();

    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(spies.saveSchemaConfig).not.toHaveBeenCalled();

    const confirmBtn = Array.from(
      container.querySelectorAll('[role="alertdialog"] button'),
    ).find((b) => b.textContent === '确认保存') as HTMLButtonElement;
    clickElement(confirmBtn);
    await flushUi();

    expect(spies.saveSchemaConfig).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();

    const rwNav = Array.from(container.querySelectorAll('.folio-nav-item')).find(
      (b) => b.textContent?.trim() === 'Readwise',
    ) as HTMLButtonElement;
    clickElement(rwNav);
    await flushUi();

    const feedToggle = container.querySelector(
      'button[role="switch"][aria-label="排除纯 Feed 信息流"]',
    ) as HTMLButtonElement;
    clickElement(feedToggle);
    await flushUi();

    const rwSaveBtn = container.querySelector(
      '.folio-footer .folio-btn--primary',
    ) as HTMLButtonElement;
    expect(rwSaveBtn.textContent).toBe('保存设置');
    clickElement(rwSaveBtn);
    await flushUi();

    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(spies.saveSourceSettings).toHaveBeenCalledWith(
      'readwise-reader',
      expect.objectContaining({
        token: 'rw_tok',
        admission: expect.objectContaining({ excludePureFeed: false }),
      }),
    );
  });

  it('keeps Test Connection functional and disables all footer actions on Zotero/Readwise when graph is uninitialized', async () => {
    const container = createContainer();
    const { controller, spies } = createFakeController({
      graph: { status: 'uninitialized', graphKey: 'test-db', lastError: null },
      graphConfig: null,
      configPageUuid: null,
      localState: null,
      schemaCatalog: makeCatalog(),
      sourceSchemaReadiness: {
        'readwise-reader': { status: 'unknown' },
        zotero: { status: 'unknown' },
      },
    });

    spies.testSourceCredentials.mockResolvedValue({
      ok: true,
      userId: '12345',
      username: 'alice',
      permissions: { library: true, notes: false },
    });

    render(h(App, { controller, initialTab: 'zotero' }), container);
    await flushUi();

    expect(container.textContent).toContain('请先在 Schema 页签初始化图谱');
    const saveBtn = container.querySelector('.folio-footer .folio-btn--primary') as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    expect(saveBtn.textContent).toBe('初始化 Schema');

    const keyInput = container.querySelector('#folio-zotero-api-key') as HTMLInputElement;
    expect(keyInput.disabled).toBe(false);
    inputText(keyInput, 'zot_secret_key');
    await flushUi();

    const testBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '测试连接',
    ) as HTMLButtonElement;
    expect(testBtn.disabled).toBe(false);
    clickElement(testBtn);
    await flushUi();

    expect(spies.testSourceCredentials).toHaveBeenCalledWith('zotero', 'zot_secret_key');
    expect(container.textContent).toContain('alice');
    expect(container.textContent).toContain('12345');
    expect(container.textContent).toContain('未授予笔记读取权限');

    const goToSchemaBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '前往 Schema',
    ) as HTMLButtonElement;
    clickElement(goToSchemaBtn);
    await flushUi();
    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('Schema');
  });

  it('ZoteroTab preserves case on sync tags, shows notesRead:false warning, and manages collection picker with unknown keys', async () => {
    const container = createContainer();
    const baseConfig = createDefaultGraphConfig('2026-12-06T00:00:00.000Z');
    const savedConfig: GraphSharedConfigV3 = {
      ...baseConfig,
      sources: {
        ...baseConfig.sources,
        zotero: {
          admission: {
            includeWithHighlights: true,
            includeWithDocumentNote: true,
            syncTags: ['ML'],
            syncCollectionKeys: ['MISSING_KEY'],
          },
        },
      },
    };

    const collections: SourceCollectionOption[] = [
      { key: 'COL1', name: 'Research', parentKey: null, pathSegments: ['Research'], displayPath: 'Research' },
      {
        key: 'COL2',
        name: 'AI',
        parentKey: 'COL1',
        pathSegments: ['Research', 'AI'],
        displayPath: 'Research / AI',
      },
    ];

    const { controller, spies } = createFakeController(
      {
        graph: { status: 'ready', graphKey: 'test-db', configPageUuid: 'cfg-1' },
        sources: makeDefaultSources({
          zotero: { status: 'idle', nextPollAt: null, lastReport: null },
        }),
        graphConfig: savedConfig,
        configPageUuid: 'cfg-1',
        localState: makeReadyLocalState({
          zoteroKey: 'zt_tok',
          zoteroConnected: true,
          zoteroUserId: '9988',
          zoteroUsername: 'bob',
          zoteroNotesRead: false,
        }),
        schemaCatalog: makeCatalog({ tags: makeSharedTags() }),
      },
      { collections },
    );

    render(h(App, { controller, initialTab: 'zotero' }), container);
    await flushUi();
    await flushUi();

    expect(spies.loadSourceCollections).toHaveBeenCalledWith('zotero');
    expect(container.textContent).toContain('bob');
    expect(container.textContent).toContain('9988');
    expect(container.textContent).toContain('未授予笔记读取权限');
    expect(container.textContent).toContain('未知目录 (MISSING_KEY)');

    const tagInput = container.querySelector('#folio-zotero-sync-tag-input') as HTMLInputElement;
    const addBtn = tagInput.parentElement?.querySelector('button') as HTMLButtonElement;

    inputText(tagInput, 'ml');
    clickElement(addBtn);
    await flushUi();

    inputText(tagInput, 'ML');
    clickElement(addBtn);
    await flushUi();

    const chips = Array.from(container.querySelectorAll('.folio-chip span:first-child')).map((s) =>
      s.textContent?.trim(),
    );
    expect(chips).toContain('ML');
    expect(chips).toContain('ml');
    expect(chips.filter((c) => c === 'ML')).toHaveLength(1);

    const collectionTrigger = container.querySelector(
      '#folio-zotero-collection-select',
    ) as HTMLButtonElement;
    expect(collectionTrigger.textContent).toContain('已选 1');
    clickElement(collectionTrigger);
    await flushUi();

    const searchInput = container.querySelector('.folio-ss-dropdown .folio-ss-search') as HTMLInputElement;
    inputText(searchInput, 'AI');
    await flushUi();

    const colOption = container.querySelector(
      '.folio-ss-dropdown [role="option"][data-collection-key="COL2"]',
    ) as HTMLButtonElement;
    expect(colOption).not.toBeNull();
    clickElement(colOption);
    await flushUi();

    expect(colOption.getAttribute('aria-selected')).toBe('true');
    expect(collectionTrigger.textContent).toContain('已选 2');
    expect(container.querySelector('.folio-chip[data-collection-key="COL2"]')?.textContent).toContain(
      'Research / AI',
    );

    const saveBtn = container.querySelector('.folio-footer .folio-btn--primary') as HTMLButtonElement;
    clickElement(saveBtn);
    await flushUi();

    expect(spies.saveSourceSettings).toHaveBeenCalledWith(
      'zotero',
      expect.objectContaining({
        token: 'zt_tok',
        admission: expect.objectContaining({
          syncTags: ['ML', 'ml'],
          syncCollectionKeys: ['MISSING_KEY', 'COL2'],
        }),
      }),
    );
  });

  it('CollectionPicker enforces ancestor-covered descendant states and shared keyboard navigation', async () => {
    const container = createContainer();
    const baseConfig = createDefaultGraphConfig('2026-12-06T00:00:00.000Z');
    const collections: SourceCollectionOption[] = [
      { key: 'ROOT_B', name: 'Reading List', parentKey: null, pathSegments: ['Reading List'], displayPath: 'Reading List' },
      { key: 'ROOT_A', name: 'Research', parentKey: null, pathSegments: ['Research'], displayPath: 'Research' },
      {
        key: 'CHILD_A1',
        name: 'AI',
        parentKey: 'ROOT_A',
        pathSegments: ['Research', 'AI'],
        displayPath: 'Research / AI',
      },
      {
        key: 'GRAND_A1',
        name: 'Agents',
        parentKey: 'CHILD_A1',
        pathSegments: ['Research', 'AI', 'Agents'],
        displayPath: 'Research / AI / Agents',
      },
    ];

    const { controller } = createFakeController(
      {
        graph: { status: 'ready', graphKey: 'test-db', configPageUuid: 'cfg-1' },
        sources: makeDefaultSources({
          zotero: { status: 'idle', nextPollAt: null, lastReport: null },
        }),
        graphConfig: baseConfig,
        configPageUuid: 'cfg-1',
        localState: makeReadyLocalState({
          zoteroKey: 'zt_tok',
          zoteroConnected: true,
          zoteroUserId: '9988',
        }),
        schemaCatalog: makeCatalog(),
      },
      { collections },
    );

    render(h(App, { controller, initialTab: 'zotero' }), container);
    await flushUi();
    await flushUi();

    const trigger = container.querySelector('#folio-zotero-collection-select') as HTMLButtonElement;
    clickElement(trigger);
    await flushUi();

    const orderedKeys = Array.from(
      container.querySelectorAll('.folio-ss-dropdown [role="option"]'),
    ).map((el) => el.getAttribute('data-collection-key'));
    expect(orderedKeys).toEqual(['ROOT_B', 'ROOT_A', 'CHILD_A1', 'GRAND_A1']);

    const rootA = container.querySelector('[role="option"][data-collection-key="ROOT_A"]') as HTMLButtonElement;
    clickElement(rootA);
    await flushUi();

    const childA1 = container.querySelector('[role="option"][data-collection-key="CHILD_A1"]') as HTMLButtonElement;
    const grandA1 = container.querySelector('[role="option"][data-collection-key="GRAND_A1"]') as HTMLButtonElement;
    expect(childA1.disabled).toBe(true);
    expect(childA1.textContent).toContain('已包含于上级');
    expect(grandA1.disabled).toBe(true);
    expect(grandA1.textContent).toContain('已包含于上级');

    const searchInput = container.querySelector('.folio-ss-dropdown .folio-ss-search') as HTMLInputElement;
    searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await flushUi();
    searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();

    expect(container.querySelector('.folio-chip[data-collection-key="ROOT_B"]')).not.toBeNull();
    expect(trigger.textContent).toContain('已选 2');

    clickElement(rootA);
    await flushUi();
    expect(childA1.disabled).toBe(false);
    expect(grandA1.disabled).toBe(false);

    clickElement(childA1);
    await flushUi();
    clickElement(rootA);
    await flushUi();
    expect(childA1.disabled).toBe(false);
    expect(childA1.getAttribute('aria-selected')).toBe('true');
    expect(childA1.textContent).toContain('已包含于上级');

    searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushUi();
    expect(container.querySelector('.folio-ss-dropdown')).toBeNull();
  });

  it('SyncStatusTab renders Readwise and Zotero sections independently with auto-sync switch and actions', async () => {
    const container = createContainer();
    const { controller, spies } = createFakeController({
      graph: { status: 'ready', graphKey: 'test-db', configPageUuid: 'cfg-1' },
      sources: makeDefaultSources({
        'readwise-reader': {
          status: 'idle',
          nextPollAt: '2026-12-06T12:30:00.000Z',
          lastReport: null,
        },
        zotero: {
          status: 'disconnected',
          reason: 'token_invalidated',
          lastError: {
            code: 'ZOTERO_KEY_INVALID',
            descriptor: { kind: 'zotero_key_invalid' },
            recoverable: true,
            occurredAt: '2026-12-06T12:00:00.000Z',
          },
        },
      }),
      graphConfig: createDefaultGraphConfig('2026-12-06T00:00:00.000Z'),
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState({ readwiseAutoSync: false }),
      schemaCatalog: makeCatalog(),
    });

    render(h(App, { controller, initialTab: 'sync' }), container);
    await flushUi();

    expect(container.querySelector('.folio-footer')).toBeNull();
    const rwSection = container.querySelector('[data-source-id="readwise-reader"]') as HTMLElement;
    const ztSection = container.querySelector('[data-source-id="zotero"]') as HTMLElement;
    expect(rwSection).not.toBeNull();
    expect(ztSection).not.toBeNull();

    const rwAutoSwitch = rwSection.querySelector(
      'button[role="switch"][aria-label="Readwise 自动同步"]',
    ) as HTMLButtonElement;
    expect(rwAutoSwitch).not.toBeNull();
    expect(rwAutoSwitch.getAttribute('aria-checked')).toBe('false');
    clickElement(rwAutoSwitch);
    await flushUi();
    expect(spies.enableAutoSync).toHaveBeenCalledWith('readwise-reader');

    const rwSyncNow = Array.from(rwSection.querySelectorAll('button')).find(
      (b) => b.textContent === '立即同步',
    ) as HTMLButtonElement;
    clickElement(rwSyncNow);
    await flushUi();
    expect(spies.triggerSync).toHaveBeenCalledWith('readwise-reader', 'manual');

    expect(ztSection.textContent).toContain('Zotero API Key 无效或已过期');
    const ztConfigBtn = Array.from(ztSection.querySelectorAll('button')).find(
      (b) => b.textContent === '前往配置',
    ) as HTMLButtonElement;
    clickElement(ztConfigBtn);
    await flushUi();
    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('Zotero');
  });

  it('dynamically shows 5B 新建节点默认 Tag sub-row for 0 / 1 / >=2 business tags', async () => {
    const container = createContainer();
    const catalog = makeCatalog({
      tags: [
        {
          entityId: 10,
          uuid: 't-10',
          ident: ':user.class/Person',
          title: 'Person',
          extendsIdents: [],
          propertyIdents: [],
        },
        {
          entityId: 11,
          uuid: 't-11',
          ident: ':user.class/Org',
          title: 'Organization',
          extendsIdents: [],
          propertyIdents: [],
        },
      ],
      props: [
        {
          entityId: 301,
          uuid: 'p-301',
          ident: ':user.property/author-zero',
          title: 'Author Zero',
          type: 'node',
          cardinality: 'many',
          classes: [BUILTIN_CLASS_IDENTS.page],
        },
        {
          entityId: 302,
          uuid: 'p-302',
          ident: ':user.property/author-one',
          title: 'Author One',
          type: 'node',
          cardinality: 'many',
          classes: [BUILTIN_CLASS_IDENTS.page, ':user.class/Person'],
        },
        {
          entityId: 303,
          uuid: 'p-303',
          ident: ':user.property/author-multi',
          title: 'Author Multi',
          type: 'node',
          cardinality: 'many',
          classes: [BUILTIN_CLASS_IDENTS.page, ':user.class/Person', ':user.class/Org'],
        },
      ],
    });

    const { controller } = createFakeController({
      graph: { status: 'uninitialized', graphKey: 'test-db', lastError: null },
      graphConfig: null,
      configPageUuid: null,
      localState: null,
      schemaCatalog: catalog,
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    const authorTrigger = container.querySelector('#folio-prop-select-author') as HTMLButtonElement;
    const chooseProp = async (ident: string) => {
      clickElement(authorTrigger);
      await flushUi();
      const opt = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
        el.textContent?.includes(ident),
      ) as HTMLButtonElement;
      clickElement(opt);
      await flushUi();
    };

    await chooseProp(':user.property/author-zero');
    expect(container.querySelector('#folio-multiclass-select-author')).toBeNull();

    await chooseProp(':user.property/author-one');
    expect(container.querySelector('#folio-multiclass-select-author')).toBeNull();
    expect(container.querySelector('[data-slot="author"] .folio-map-static-tag')?.textContent).toBe(
      '#Person',
    );

    await chooseProp(':user.property/author-multi');
    const multiTrigger = container.querySelector(
      '#folio-multiclass-select-author',
    ) as HTMLButtonElement;
    expect(multiTrigger).not.toBeNull();
    expect(container.querySelector('.folio-footer-meta')?.textContent).toContain(
      '1 项待选新建节点默认 Tag',
    );

    clickElement(multiTrigger);
    await flushUi();
    const personOpt = Array.from(
      container.querySelectorAll('.folio-ss-dropdown--narrow [role="option"]'),
    ).find((el) => el.textContent?.includes(':user.class/Person')) as HTMLButtonElement;
    clickElement(personOpt);
    await flushUi();
    expect(multiTrigger.textContent).toContain('#Person');
    expect(container.querySelector('.folio-footer-meta')?.textContent).toBe('');
  });

  it('allows saving when all 3 Tags and all 11 shared Properties are disabled', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
    const { controller, spies } = createFakeController({
      graph: { status: 'ready', graphKey: 'test-db', configPageUuid: 'cfg-1' },
      sources: makeDefaultSources(),
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState(),
      schemaCatalog: makeCatalog(),
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    const checkboxes = Array.from(
      container.querySelectorAll('.folio-cb[role="checkbox"]'),
    ) as HTMLButtonElement[];
    expect(checkboxes.length).toBe(14);
    for (const cb of checkboxes) {
      clickElement(cb);
    }
    await flushUi();

    const saveBtn = container.querySelector('.folio-footer .folio-btn--primary') as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    clickElement(saveBtn);
    await flushUi();

    const confirmBtn = Array.from(
      container.querySelectorAll('[role="alertdialog"] button'),
    ).find((b) => b.textContent === '确认保存') as HTMLButtonElement;
    clickElement(confirmBtn);
    await flushUi();

    expect(spies.saveSchemaConfig).toHaveBeenCalledTimes(1);
    const savedNext = spies.saveSchemaConfig.mock.calls[0]?.[0] as GraphSharedConfigV3;
    for (const slot of PUBLIC_TAG_SLOTS) {
      expect(savedNext.bindings.tags[slot].enabled).toBe(false);
    }
    for (const slot of SHARED_PROP_SLOTS) {
      expect(savedNext.bindings.props[slot].enabled).toBe(false);
    }
  });

  it('displays local Catalog Cache status across empty/ready/rebuilding/scanning and gates 重建本地缓存 button', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-06T00:00:00.000Z');
    const baseReady: PartialControllerSnapshot = {
      graph: { status: 'ready', graphKey: 'test-db', configPageUuid: 'cfg-1' },
      sources: makeDefaultSources({
        'readwise-reader': { status: 'idle', nextPollAt: null, lastReport: null },
      }),
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState(),
      schemaCatalog: makeCatalog(),
    };

    const { controller, spies, emit } = createFakeController(baseReady);
    render(h(App, { controller, initialTab: 'readwise' }), container);
    await flushUi();

    expect(container.textContent).toContain('未建立');
    const findRebuildBtn = () =>
      Array.from(container.querySelectorAll('button')).find(
        (b) =>
          b.textContent === '建立本地缓存' ||
          b.textContent === '重建本地缓存' ||
          b.textContent === '重建中...',
      ) as HTMLButtonElement;

    const rebuildBtn = findRebuildBtn();
    expect(rebuildBtn.disabled).toBe(false);
    clickElement(rebuildBtn);
    await flushUi();
    expect(spies.rebuildCatalogCache).toHaveBeenCalledWith('readwise-reader');

    const readyFreshness: CatalogFreshnessState = {
      kind: 'ready',
      completeness: 'complete',
      loadedCount: 2,
      lastSyncedAt: '2026-12-06T09:15:00.000Z',
      lastError: null,
    };
    emit({
      ...baseReady,
      catalogs: {
        'readwise-reader': {
          freshness: readyFreshness,
          entries: [makeCatalogEntry('d1'), makeCatalogEntry('d2')],
          includesPureFeed: true,
          lastSyncedAt: '2026-12-06T09:15:00.000Z',
        },
      },
    });
    await flushUi();
    expect(container.textContent).toContain('已就绪');
    expect(container.textContent).toContain('2 篇');
    expect(findRebuildBtn().textContent).toBe('重建本地缓存');

    emit({
      ...baseReady,
      catalogs: {
        'readwise-reader': {
          freshness: {
            kind: 'rebuilding',
            phase: 'library',
            loadedCount: 42,
            detail: { kind: 'catalog_rebuilding_library' },
          },
          entries: [],
          includesPureFeed: false,
          lastSyncedAt: null,
        },
      },
    });
    await flushUi();
    expect(findRebuildBtn().disabled).toBe(true);
  });

  it('renders 500 properties + 200 tags under Schema tab and filters within performance budget (<150ms render, <30ms filter)', async () => {
    const tags: SnapshotTagSchema[] = [];
    for (let i = 0; i < 200; i += 1) {
      tags.push({
        entityId: 1000 + i,
        uuid: `t-${i}`,
        ident: `:user.class/tag-${i}`,
        title: `Tag ${i}`,
        extendsIdents: [],
        propertyIdents: [],
      });
    }
    const props: SnapshotPropertySchema[] = [];
    for (let i = 0; i < 500; i += 1) {
      props.push({
        entityId: 2000 + i,
        uuid: `p-${i}`,
        ident: `:user.property/prop-${i}`,
        title: i === 487 ? 'Target Needle Property' : `Property ${i}`,
        type: i % 3 === 0 ? 'node' : i % 2 === 0 ? 'url' : 'default',
        cardinality: i % 3 === 0 ? 'many' : 'one',
        classes: [],
      });
    }

    const container = createContainer();
    const { controller } = createFakeController({
      graph: { status: 'uninitialized', graphKey: 'perf-db', lastError: null },
      graphConfig: null,
      configPageUuid: null,
      localState: null,
      schemaCatalog: makeCatalog({ tags, props }),
    });

    const renderStart = performance.now();
    render(h(App, { controller, initialTab: 'schema' }), container);
    const renderElapsedMs = performance.now() - renderStart;
    await flushUi();

    expect(renderElapsedMs).toBeLessThan(150);

    const titleTrigger = container.querySelector('#folio-prop-select-title') as HTMLButtonElement;
    clickElement(titleTrigger);
    await flushUi();

    const searchInput = container.querySelector(
      'input[aria-label="搜索 属性槽位 Title (title)"]',
    ) as HTMLInputElement;

    const filterStart = performance.now();
    inputText(searchInput, 'Needle');
    await flushUi();
    const filterElapsedMs = performance.now() - filterStart;

    expect(filterElapsedMs).toBeLessThan(30);
    expect(container.textContent).toContain('Target Needle Property');
    expect(container.textContent).toContain(':user.property/prop-487');
    console.info(
      `[ui-perf] 500 props + 200 tags: initialRender=${renderElapsedMs.toFixed(2)}ms, searchFilter=${filterElapsedMs.toFixed(2)}ms`,
    );
  });

  it('mounts host bridge integrations, syncs theme tokens/toolbar/refresh, opens zotero import picker, and cleans up on dispose', async () => {
    const appRoot = document.createElement('div');
    appRoot.id = 'app';
    document.body.appendChild(appRoot);

    const visibleHandlers = new Set<(payload: { visible: boolean }) => void>();
    const offThemeModeSpy = vi.fn();
    const offThemeChangedSpy = vi.fn();

    const mockSdk = {
      provideStyle: vi.fn(),
      provideModel: vi.fn(),
      setMainUIInlineStyle: vi.fn(),
      showMainUI: vi.fn(),
      hideMainUI: vi.fn(),
      on: vi.fn((event: string, cb: (payload: { visible: boolean }) => void) => {
        if (event === 'ui:visible:changed') {
          visibleHandlers.add(cb);
        }
      }),
      off: vi.fn((event: string, cb: (payload: { visible: boolean }) => void) => {
        if (event === 'ui:visible:changed') {
          visibleHandlers.delete(cb);
        }
      }),
      UI: {
        resolveThemeCssPropsVals: vi.fn(async () => ({
          '--ls-primary-background-color': '#141416',
          '--ls-font-family': '"LXGW WenKai"',
          '--ct-code-font-family': '"JetBrains Mono"',
        })),
      },
      App: {
        registerCommandPalette: vi.fn(() => vi.fn()),
        registerUIItem: vi.fn(),
        getUserConfigs: vi.fn(async () => ({ preferredThemeMode: 'dark' })),
        onThemeModeChanged: vi.fn(() => offThemeModeSpy),
        onThemeChanged: vi.fn(() => offThemeChangedSpy),
      },
    } as unknown as ILSPluginUser;

    const { controller, spies, emit } = createFakeController({
      graph: { status: 'uninitialized', graphKey: 'bridge-db', lastError: null },
      graphConfig: null,
      configPageUuid: null,
      localState: null,
      schemaCatalog: makeCatalog(),
    });

    const dispose = mountPluginUI(mockSdk, controller);
    await flushUi();

    expect(mockSdk.provideModel).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.theme).toBe('dark');

    const modelArg = (mockSdk.provideModel as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      openFolioPanel: () => void;
    };
    modelArg.openFolioPanel();
    await flushUi();
    expect(spies.openSettingsPanel).toHaveBeenCalledWith('schema');
    expect(appRoot.querySelector('.folio-shell')).not.toBeNull();

    emit({
      ...spies.getSnapshot(),
      graph: { status: 'ready', graphKey: 'bridge-db', configPageUuid: 'cfg-1' },
      sources: makeDefaultSources({
        zotero: {
          status: 'importing',
          activeImport: {
            importId: 'imp-z-1',
            remoteDocId: 'Z1',
            title: 'Zotero Paper',
            phase: 'writing_graph',
            startedAt: '2026-12-07T00:00:00.000Z',
          },
          lastReport: null,
        },
      }),
    });
    expect(
      getToolbarBadgeState(spies.getSnapshot().graph, spies.getSnapshot().sources, 'en').status,
    ).toBe('syncing');

    await spies.openImportPicker('zotero');
    await flushUi();
    expect(appRoot.querySelector('.folio-picker')?.getAttribute('aria-label')).toBe(
      '从 Zotero 导入',
    );

    const disposeCmd = registerLocalizedCommandPalette(
      mockSdk,
      controller,
      'test-cmd',
      (loc) => (loc === 'en' ? 'EN Cmd' : 'ZH Cmd'),
      vi.fn(),
    );
    disposeCmd();

    dispose();
    expect(offThemeModeSpy).toHaveBeenCalledTimes(1);
    expect(offThemeChangedSpy).toHaveBeenCalledTimes(1);
    expect(appRoot.innerHTML).toBe('');
  });

  it('applies host font variables onto rendered elements', async () => {
    const cssPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/ui/styles.css');
    const styleEl = document.createElement('style');
    styleEl.textContent = readFileSync(cssPath, 'utf8');
    document.head.appendChild(styleEl);

    expect(styleEl.textContent).toContain('.folio-sanitization-toggle');
    expect(styleEl.textContent).not.toContain('.folio-modal-summary');
    expect(styleEl.textContent).not.toContain('.folio-modal-text--strong');

    const appRoot = document.createElement('div');
    appRoot.id = 'app';
    document.body.appendChild(appRoot);

    const mockSdk = {
      UI: {
        resolveThemeCssPropsVals: vi.fn(async () => ({
          '--ls-font-family': '"LXGW WenKai"',
          '--ct-code-font-family': '"JetBrains Mono"',
        })),
      },
      App: {
        getUserConfigs: vi.fn(async () => ({ preferredThemeMode: 'light' })),
      },
    } as unknown as ILSPluginUser;

    const { controller, spies } = createFakeController({
      graph: { status: 'ready', graphKey: 'font-test-db', configPageUuid: 'cfg-font' },
      graphConfig: createDefaultGraphConfig('2026-12-06T00:00:00.000Z'),
      configPageUuid: 'cfg-font',
      localState: makeReadyLocalState(),
      schemaCatalog: makeCatalog(),
    });

    const dispose = mountPluginUI(mockSdk, controller);
    try {
      await flushUi();
      spies.openSettingsPanel('readwise');
      await flushUi();
      expect(getComputedStyle(appRoot).fontFamily).toContain('LXGW WenKai');
    } finally {
      dispose();
      styleEl.remove();
    }
  });

  it('syncs drafts when graphConfig and localState populate on the same graphKey without user edits', async () => {
    const container = createContainer();
    const { controller, emit } = createFakeController({
      graph: { status: 'booting', graphKey: 'same-db' },
      graphConfig: null,
      configPageUuid: null,
      localState: null,
      schemaCatalog: makeCatalog(),
    });

    render(h(App, { controller, initialTab: 'readwise' }), container);
    await flushUi();
    const tokenInput = () => container.querySelector('#folio-readwise-token') as HTMLInputElement;
    expect(tokenInput().value).toBe('');

    const loadedLocal = makeReadyLocalState();
    emit({
      ...controller.getSnapshot(),
      graph: { status: 'ready', graphKey: 'same-db', configPageUuid: 'cfg-same' },
      graphConfig: createDefaultGraphConfig('2026-12-06T00:00:00.000Z'),
      configPageUuid: 'cfg-same',
      localState: loadedLocal,
    });
    await flushUi();
    expect(tokenInput().value).toBe(loadedLocal.sources['readwise-reader'].accessToken);
  });

  it('shows inline default-name conflict hints in SchemaTab and binds compatible conflicts in one click', async () => {
    const container = createContainer();
    const { controller } = createFakeController({
      graph: { status: 'uninitialized', graphKey: 'conflict-db', lastError: null },
      graphConfig: null,
      configPageUuid: null,
      localState: null,
      schemaCatalog: makeCatalog({
        tags: [
          {
            entityId: 10,
            uuid: 'tag-ref',
            ident: ':user.class/custom-ref',
            title: 'Reference',
            extendsIdents: [],
            propertyIdents: [],
          },
        ],
        props: [
          {
            entityId: 20,
            uuid: 'prop-title',
            ident: ':user.property/custom-title',
            title: 'Title',
            type: 'default',
            cardinality: 'one',
            classes: [],
          },
          {
            entityId: 21,
            uuid: 'prop-author',
            ident: ':user.property/text-author',
            title: 'Author',
            type: 'default',
            cardinality: 'one',
            classes: [],
          },
        ],
      }),
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    const refRow = container.querySelector('[data-slot-kind="tag"][data-slot="reference"]')!;
    const titleRow = container.querySelector('[data-slot-kind="prop"][data-slot="title"]')!;
    const authorRow = container.querySelector('[data-slot-kind="prop"][data-slot="author"]')!;

    expect(refRow.querySelector('.folio-sub-row--warn')?.textContent).toContain('#Reference');
    expect(refRow.querySelector('.folio-conflict-bind-btn')).not.toBeNull();
    expect(titleRow.querySelector('.folio-sub-row--warn')?.textContent).toContain('Title');
    expect(authorRow.querySelector('.folio-sub-row--warn')?.textContent).toContain('Author');
    expect(authorRow.querySelector('.folio-conflict-bind-btn')).toBeNull();

    const bindTitleBtn = titleRow.querySelector('.folio-conflict-bind-btn') as HTMLButtonElement;
    clickElement(bindTitleBtn);
    await flushUi();

    expect(titleRow.querySelector('.folio-sub-row--warn')).toBeNull();
    expect(titleRow.querySelector('#folio-prop-select-title')?.textContent).toContain('Title');
  });

  it('ignores built-in Tags, enforces TagPicker after binding a multi-class node conflict, and enables submit once all conflicts resolve', async () => {
    const container = createContainer();
    const { controller } = createFakeController({
      graph: { status: 'uninitialized', graphKey: 'conflict-multi-db', lastError: null },
      graphConfig: null,
      configPageUuid: null,
      localState: null,
      schemaCatalog: makeCatalog({
        tags: [
          {
            entityId: 11,
            uuid: 'tag-person',
            ident: ':user.class/Person',
            title: 'Person',
            extendsIdents: [],
            propertyIdents: [],
          },
          {
            entityId: 12,
            uuid: 'tag-org',
            ident: ':user.class/Org',
            title: 'Org',
            extendsIdents: [],
            propertyIdents: [],
          },
        ],
        props: [
          {
            entityId: 23,
            uuid: 'builtin-tags',
            ident: ':tags',
            title: 'Tags',
            type: 'class',
            cardinality: 'many',
            builtIn: true,
            classes: [],
          },
          {
            entityId: 30,
            uuid: 'prop-author',
            ident: ':user.property/custom-author',
            title: 'Author',
            type: 'node',
            cardinality: 'many',
            classes: [':user.class/Person', ':user.class/Org'],
          },
        ],
      }),
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    const submitBtn = () => container.querySelector('.folio-btn--primary') as HTMLButtonElement;
    const authorRow = container.querySelector('[data-slot-kind="prop"][data-slot="author"]')!;

    expect(container.querySelector('[data-slot-kind="prop"][data-slot="readwiseTags"]')).toBeNull();
    expect(submitBtn().disabled).toBe(true);

    const bindAuthorBtn = authorRow.querySelector('.folio-conflict-bind-btn') as HTMLButtonElement;
    expect(bindAuthorBtn).not.toBeNull();
    clickElement(bindAuthorBtn);
    await flushUi();

    expect(authorRow.querySelector('.folio-sub-row--warn')).toBeNull();
    const defaultTagTrigger = authorRow.querySelector('#folio-multiclass-select-author') as HTMLButtonElement;
    expect(defaultTagTrigger).not.toBeNull();
    expect(submitBtn().disabled).toBe(true);

    clickElement(defaultTagTrigger);
    await flushUi();
    const personOption = Array.from(authorRow.querySelectorAll('.folio-ss-opt')).find((el) =>
      el.textContent?.includes('Person'),
    ) as HTMLButtonElement;
    clickElement(personOption);
    await flushUi();

    expect(submitBtn().disabled).toBe(false);
  });

  it('renders AlertNotice Language 1 + H1 tones and collapsible toggle', async () => {
    const container = createContainer();
    const tones = ['error', 'warn', 'ok', 'muted'] as const;
    const onToggle = vi.fn();

    render(
      <I18nProvider locale="zh-CN">
        <div>
          {tones.map((tone) => (
            <AlertNotice
              key={tone}
              tone={tone}
              title={`Title ${tone}`}
              subtitle={`Sub ${tone}`}
              meta="12:00"
              collapsible
              defaultOpen={false}
              onToggle={onToggle}
            >
              <div class={`body-${tone}`}>{`Body ${tone}`}</div>
            </AlertNotice>
          ))}
        </div>
      </I18nProvider>,
      container,
    );
    await flushUi();

    expect(container.querySelectorAll('.folio-alert')).toHaveLength(4);
    for (const tone of tones) {
      const card = container.querySelector(`.folio-alert[data-tone="${tone}"]`)!;
      expect(card.querySelector(`.folio-alert-dot--${tone}`)).not.toBeNull();
      expect(card.querySelector(`.folio-alert-title--${tone}`)?.textContent).toBe(`Title ${tone}`);
      expect(card.querySelector('.folio-alert-sub')?.textContent).toBe(`Sub ${tone}`);
      expect(card.querySelector(`.body-${tone}`)).toBeNull();
    }

    const toggleBtn = container.querySelector(
      '.folio-alert[data-tone="warn"] .folio-alert-toggle',
    ) as HTMLButtonElement;
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    clickElement(toggleBtn);
    await flushUi();
    expect(onToggle).toHaveBeenCalledWith(true);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('.body-warn')?.textContent).toBe('Body warn');

    clickElement(toggleBtn);
    await flushUi();
    expect(onToggle).toHaveBeenCalledWith(false);
    expect(container.querySelector('.body-warn')).toBeNull();
  });

  it('renders DuplicateConflictList C2 links, folds more than 3 copies, disambiguates labels, and forwards Click/Shift+Click', async () => {
    const container = createContainer();
    const onOpenNodeRef = vi.fn();
    const conflicts: DuplicateAnchorConflict[] = [
      {
        kind: 'block',
        sourceId: 'readwise-reader',
        key: 'readwise-reader:highlight:h1',
        docTitle: 'Smart Notes',
        blockRole: 'highlight',
        snippet: 'Slip-box note',
        copies: [
          {
            entityId: 1,
            uuid: 'blk-1',
            title: 'Slip-box note',
            isPage: false,
            pageTitle: 'Smart Notes',
          },
          {
            entityId: 2,
            uuid: 'blk-2',
            title: 'Slip-box note',
            isPage: false,
            pageTitle: 'Smart Notes',
          },
          {
            entityId: 3,
            uuid: 'blk-3',
            title: 'Slip-box note',
            isPage: false,
            pageTitle: 'Smart Notes',
          },
          {
            entityId: 4,
            uuid: 'blk-4',
            title: 'Slip-box note',
            isPage: false,
            pageTitle: 'Smart Notes',
          },
          {
            entityId: 5,
            uuid: 'blk-5',
            title: 'Slip-box note',
            isPage: false,
            pageTitle: 'Smart Notes',
          },
        ],
      },
    ];

    render(
      <I18nProvider locale="zh-CN">
        <DuplicateConflictList conflicts={conflicts} onOpenNodeRef={onOpenNodeRef} />
      </I18nProvider>,
      container,
    );
    await flushUi();

    expect(container.querySelector('.folio-kind-pill')?.textContent).toBe('高亮块');
    const initialLinks = Array.from(container.querySelectorAll<HTMLButtonElement>('.folio-node-link'));
    expect(initialLinks).toHaveLength(3);
    expect(initialLinks[0]?.textContent).toContain('#1');
    expect(initialLinks[1]?.textContent).toContain('#2');

    const moreBtn = container.querySelector('.folio-dup-more') as HTMLButtonElement;
    expect(moreBtn.textContent).toContain('+2');
    clickElement(moreBtn);
    await flushUi();

    const expandedLinks = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.folio-node-link'),
    );
    expect(expandedLinks).toHaveLength(5);
    expect(moreBtn.textContent).toContain('收起');

    expandedLinks[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: false }));
    expandedLinks[2]?.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    expect(onOpenNodeRef).toHaveBeenNthCalledWith(
      1,
      { uuid: 'blk-1', isPage: false, title: 'Slip-box note', pageTitle: 'Smart Notes' },
      { shiftKey: false },
    );
    expect(onOpenNodeRef).toHaveBeenNthCalledWith(
      2,
      { uuid: 'blk-3', isPage: false, title: 'Slip-box note', pageTitle: 'Smart Notes' },
      { shiftKey: true },
    );
  });

  it('handles openLogseqNodeRef normal Click vs Shift+Click and block scroll fallback', async () => {
    const calls: string[] = [];
    const onCloseUi = vi.fn(() => calls.push('close'));
    const pushState = vi.fn(async (name: string, payload: unknown) => {
      calls.push(`push:${name}:${(payload as { name: string }).name}`);
    });
    const scrollToBlockInPage = vi.fn(async (page: string, uuid: string) => {
      calls.push(`scroll:${page}:${uuid}`);
      if (uuid === 'blk-fail') {
        throw new Error('scroll failed');
      }
    });
    const openInRightSidebar = vi.fn(async (uuid: string) => {
      calls.push(`sidebar:${uuid}`);
    });

    const sdk = {
      App: { pushState },
      Editor: { scrollToBlockInPage, openInRightSidebar },
    } as unknown as Pick<ILSPluginUser, 'App' | 'Editor'>;

    await openLogseqNodeRef(
      sdk,
      { uuid: 'page-uuid-1', isPage: true, title: 'My Page' },
      { shiftKey: true, onCloseUi },
    );
    expect(calls).toEqual(['sidebar:page-uuid-1']);
    expect(onCloseUi).not.toHaveBeenCalled();

    calls.length = 0;
    await openLogseqNodeRef(
      sdk,
      { uuid: 'page-uuid-2', isPage: true, title: 'My Page' },
      { shiftKey: false, onCloseUi },
    );
    expect(calls).toEqual(['close', 'push:page:page-uuid-2']);

    calls.length = 0;
    await openLogseqNodeRef(
      sdk,
      { uuid: 'blk-ok', isPage: false, pageTitle: 'Smart Notes' },
      { shiftKey: false, onCloseUi },
    );
    expect(calls).toEqual(['close', 'scroll:Smart Notes:blk-ok']);

    calls.length = 0;
    await openLogseqNodeRef(
      sdk,
      { uuid: 'blk-fail', isPage: false, pageTitle: 'Smart Notes' },
      { shiftKey: false, onCloseUi },
    );
    expect(calls).toEqual(['close', 'scroll:Smart Notes:blk-fail', 'push:page:blk-fail']);
  });

  it('merges duplicate conflicts in SyncStatusTab without redundant duplicate docError cards and computes toolbar badge warning/error states', async () => {
    const pageConflict: DuplicateAnchorConflict = {
      kind: 'page',
      sourceId: 'readwise-reader',
      key: 'readwise-reader:doc:doc-dup',
      remoteDocId: 'doc-dup',
      docTitle: 'Dup Page Title',
      copies: [
        { entityId: 1, uuid: 'p-1', title: 'Dup Page Title', isPage: true },
        { entityId: 2, uuid: 'p-2', title: 'Dup Page Title', isPage: true },
      ],
    };
    const blockConflict: DuplicateAnchorConflict = {
      kind: 'block',
      sourceId: 'readwise-reader',
      key: 'readwise-reader:highlight:h-1',
      docTitle: 'Healthy Page',
      blockRole: 'highlight',
      snippet: 'Dup highlight text',
      copies: [
        { entityId: 10, uuid: 'b-1', title: 'Dup highlight text', isPage: false, pageTitle: 'Healthy Page' },
        { entityId: 11, uuid: 'b-2', title: 'Dup highlight text', isPage: false, pageTitle: 'Healthy Page' },
      ],
    };
    const reportWithPageDup: SyncReport = {
      runId: 'run-1',
      trigger: 'manual',
      startedAt: '2026-12-07T09:59:00.000Z',
      finishedAt: '2026-12-07T10:00:00.000Z',
      status: 'partial_failure',
      fullRescan: false,
      fetchedDocCount: 2,
      admittedDocCount: 2,
      createdPages: 0,
      updatedPages: 1,
      noOpDocs: 0,
      createdBlocks: 0,
      updatedBlocks: 0,
      totalWriteCalls: 1,
      warnings: [],
      docErrors: [
        {
          sourceId: 'readwise-reader',
          remoteDocId: 'doc-dup',
          title: 'Dup Page Title',
          code: SOURCE_ERROR_CODES.duplicateSourceAnchor,
          rawMessage: 'duplicate anchor',
          occurredAt: '2026-12-07T10:00:00.000Z',
        },
        {
          sourceId: 'readwise-reader',
          remoteDocId: 'doc-other',
          title: 'Other Broken Doc',
          code: 'HTTP_500',
          rawMessage: 'server exploded',
          occurredAt: '2026-12-07T10:00:00.000Z',
        },
      ],
      fatalError: null,
      duplicateConflicts: [pageConflict],
    };

    const container = createContainer();
    const { controller } = createFakeController({
      graph: { status: 'ready', graphKey: 'dup-db', configPageUuid: 'cfg-dup' },
      graphConfig: createDefaultGraphConfig('2026-12-07T00:00:00.000Z'),
      configPageUuid: 'cfg-dup',
      localState: makeReadyLocalState(),
      schemaCatalog: makeCatalog(),
      sources: makeDefaultSources({
        'readwise-reader': {
          status: 'idle',
          nextPollAt: null,
          lastReport: reportWithPageDup,
          importDuplicateConflicts: [pageConflict, blockConflict],
        },
      }),
    });

    const onOpenNodeRef = vi.fn();
    render(h(App, { controller, initialTab: 'sync', onOpenNodeRef }), container);
    await flushUi();

    const rwSection = container.querySelector('[data-source-id="readwise-reader"]')!;
    const lastSyncRow = rwSection.querySelector('.folio-item--stack')!;
    expect(lastSyncRow).not.toBeNull();
    expect(lastSyncRow.querySelector('.folio-row-title')?.textContent).toBe('上次同步');
    expect(lastSyncRow.querySelector('.folio-row-desc')?.textContent).toContain(
      '部分失败 · 更新 1 篇，1 篇失败，跳过 2 处重复',
    );
    const alerts = lastSyncRow.querySelectorAll('.folio-alert');
    expect(alerts).toHaveLength(2);
    expect(alerts[0]?.querySelector('.folio-alert-title')?.textContent).toBe('1 篇同步失败');
    expect(alerts[0]?.textContent).toContain('Other Broken Doc');
    expect(alerts[0]?.textContent).not.toContain('Dup Page Title');
    expect(alerts[1]?.getAttribute('data-tone')).toBe('error');
    expect(rwSection.querySelectorAll('.folio-dup-item')).toHaveLength(2);

    const dupOnlyContainer = createContainer();
    const { controller: dupOnlyController } = createFakeController({
      graph: { status: 'ready', graphKey: 'dup-db', configPageUuid: 'cfg-dup' },
      graphConfig: createDefaultGraphConfig('2026-12-07T00:00:00.000Z'),
      configPageUuid: 'cfg-dup',
      localState: makeReadyLocalState(),
      schemaCatalog: makeCatalog(),
      sources: makeDefaultSources({
        'readwise-reader': {
          status: 'idle',
          nextPollAt: null,
          lastReport: {
            ...reportWithPageDup,
            status: 'failed',
            updatedPages: 0,
            docErrors: [reportWithPageDup.docErrors[0]!],
            duplicateConflicts: [pageConflict, blockConflict],
          },
        },
        zotero: {
          status: 'idle',
          nextPollAt: null,
          lastReport: {
            ...reportWithPageDup,
            status: 'failed',
            updatedPages: 0,
            docErrors: [],
            duplicateConflicts: [],
            fatalError: {
              code: 'NETWORK_ERROR',
              descriptor: { kind: 'zotero_key_invalid' },
              recoverable: true,
              occurredAt: '2026-12-07T10:00:00.000Z',
            },
          },
        },
      }),
    });

    render(h(App, { controller: dupOnlyController, initialTab: 'sync', onOpenNodeRef }), dupOnlyContainer);
    await flushUi();

    const dupOnlyRw = dupOnlyContainer.querySelector('[data-source-id="readwise-reader"]')!;
    expect(dupOnlyRw.querySelector('.folio-item--stack .folio-row-desc')?.textContent).toContain(
      '部分跳过 · 跳过 2 处重复',
    );
    expect(dupOnlyRw.querySelectorAll('.folio-item--stack .folio-alert')).toHaveLength(1);

    const fatalZt = dupOnlyContainer.querySelector('[data-source-id="zotero"]')!;
    const fatalDesc = fatalZt.querySelector('.folio-item--stack .folio-row-desc')?.textContent ?? '';
    expect(fatalDesc).toContain('失败');
    expect(fatalDesc).not.toContain('无新增或变更');
    expect(fatalZt.querySelector('.folio-alert-title')?.textContent).toBe('同步中断');

    const graphReady: GraphLifecycleState = {
      status: 'ready',
      graphKey: 'dup-db',
      configPageUuid: 'cfg-dup',
    };
    expect(
      getToolbarBadgeState(
        graphReady,
        makeDefaultSources({
          'readwise-reader': {
            status: 'idle',
            nextPollAt: null,
            lastReport: reportWithPageDup,
          },
        }),
        'zh-CN',
      ).status,
    ).toBe('error');

    expect(
      getToolbarBadgeState(
        graphReady,
        makeDefaultSources({
          'readwise-reader': {
            status: 'idle',
            nextPollAt: null,
            lastReport: null,
            importDuplicateConflicts: [pageConflict],
          },
        }),
        'zh-CN',
      ).status,
    ).toBe('error');

    expect(
      getToolbarBadgeState(
        graphReady,
        makeDefaultSources({
          'readwise-reader': {
            status: 'idle',
            nextPollAt: null,
            lastReport: null,
            importDuplicateConflicts: [blockConflict],
          },
        }),
        'zh-CN',
      ).status,
    ).toBe('warning');

    expect(
      getToolbarBadgeState(
        graphReady,
        makeDefaultSources({
          'readwise-reader': {
            status: 'idle',
            nextPollAt: null,
            lastReport: {
              ...reportWithPageDup,
              status: 'success',
              docErrors: [],
              duplicateConflicts: [],
              warnings: [
                {
                  code: 'INVALID_DATETIME_VALUE',
                  slot: 'publishedDate',
                  value: 'not-a-date',
                },
              ],
            },
          },
        }),
        'zh-CN',
      ).status,
    ).toBe('warning');
  });

  it('renders plain monochrome * markers without unsavedChanges footer text or yellow/row tint styling', async () => {
    const cssPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/ui/styles.css');
    const cssText = readFileSync(cssPath, 'utf8');
    const markRule = cssText.match(/\.folio-schema-mark\s*\{[^}]*\}/)?.[0] ?? '';
    expect(markRule).toContain('var(--folio-fg-muted)');
    expect(markRule).not.toMatch(/warn|yellow|amber|background|border-left/i);
    expect(cssText).toContain('.folio-footer-actions');

    const readyCatalog = makeCatalog({
      tags: Object.values(TAG_SPECS).map((spec, idx) => ({
        entityId: 10 + idx,
        uuid: `t-${spec.slot}`,
        ident: spec.defaultIdent,
        title: spec.defaultName,
        extendsIdents: [],
        propertyIdents: [],
      })),
      props: Object.values(DEFAULT_PROP_TARGETS).map((target, idx) => ({
        entityId: 100 + idx,
        uuid: `p-${target.key}`,
        ident: target.ident,
        title: target.displayName,
        type: target.type,
        cardinality: target.cardinality,
        classes: [],
      })),
    });

    const container = createContainer();
    const { controller } = createFakeController({
      graph: { status: 'ready', graphKey: 'mark-db', configPageUuid: 'cfg-1' },
      graphConfig: createDefaultGraphConfig('2026-12-07T00:00:00.000Z'),
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState(),
      schemaCatalog: readyCatalog,
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    expect(container.querySelectorAll('.folio-schema-mark')).toHaveLength(0);
    expect(container.querySelector('[data-slot="title"]')?.getAttribute('data-marked')).toBe(
      'false',
    );
    expect(container.querySelector('.folio-footer-meta')?.textContent).toBe('');

    const titleCb = container.querySelector('[data-slot="title"] .folio-cb') as HTMLButtonElement;
    clickElement(titleCb);
    await flushUi();

    const titleRow = container.querySelector('[data-slot="title"]')!;
    expect(titleRow.getAttribute('data-marked')).toBe('true');
    expect(titleRow.querySelector('.folio-flat-name .folio-schema-mark')?.textContent).toBe('*');
    expect(container.querySelector('.folio-footer-meta')?.textContent).toBe('');
    expect(container.querySelector('.folio-footer')?.textContent).not.toContain('有未保存更改');

    const slashInput = container.querySelector('#folio-slash-replacement') as HTMLInputElement;
    inputText(slashInput, '-');
    await flushUi();
    expect(
      slashInput.closest('.folio-inline-field')?.getAttribute('data-marked'),
    ).toBe('true');
    expect(
      slashInput.closest('.folio-inline-field')?.querySelector('.folio-schema-mark')?.textContent,
    ).toBe('*');
  });

  it('renders 3-state source footer buttons and feedback across uninitialized, disabled, and active stages', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-07T00:00:00.000Z');
    const readyCatalog = makeCatalog({
      tags: Object.values(TAG_SPECS).map((spec, idx) => ({
        entityId: 10 + idx,
        uuid: `t-${spec.slot}`,
        ident: spec.defaultIdent,
        title: spec.defaultName,
        extendsIdents: [],
        propertyIdents: [],
      })),
      props: Object.values(DEFAULT_PROP_TARGETS).map((target, idx) => ({
        entityId: 100 + idx,
        uuid: `p-${target.key}`,
        ident: target.ident,
        title: target.displayName,
        type: target.type,
        cardinality: target.cardinality,
        classes: [],
      })),
    });

    const baseSnapshot: PartialControllerSnapshot = {
      graph: { status: 'ready', graphKey: 'stage-db', configPageUuid: 'cfg-1' },
      sources: makeDefaultSources({
        'readwise-reader': { status: 'disconnected', reason: 'schema_uninitialized', lastError: null },
      }),
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState({ readwiseConnected: false }),
      schemaCatalog: readyCatalog,
      sourceSchemaReadiness: {
        'readwise-reader': {
          status: 'unready',
          hasUnconfigured: false,
          issues: [
            {
              code: 'MISSING_PROPERTY',
              slot: 'readerUrl',
              ident: DEFAULT_PROP_TARGETS['reader-url'].ident,
            },
          ],
        },
        zotero: { status: 'ready', warnings: [] },
      },
    };

    const { controller, spies, emit } = createFakeController(baseSnapshot);
    render(h(App, { controller, initialTab: 'readwise' }), container);
    await flushUi();

    const footerButtons = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('.folio-footer .folio-footer-actions button'),
      );

    expect(footerButtons().map((b) => b.textContent?.trim())).toEqual(['初始化 Schema']);
    expect(footerButtons()[0]?.classList.contains('folio-btn--primary')).toBe(true);
    clickElement(footerButtons()[0]!);
    await flushUi();
    expect(spies.initializeSourceSchema).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.folio-alerts')?.textContent).toContain('来源 Schema 已初始化');

    emit({
      ...baseSnapshot,
      sources: makeDefaultSources({
        'readwise-reader': { status: 'disconnected', reason: 'disabled', lastError: null },
      }),
      sourceSchemaReadiness: {
        'readwise-reader': { status: 'ready', warnings: [] },
        zotero: { status: 'ready', warnings: [] },
      },
    });
    await flushUi();

    expect(footerButtons().map((b) => b.textContent?.trim())).toEqual(['保存设置', '启用']);
    expect(footerButtons()[0]?.classList.contains('folio-btn--primary')).toBe(false);
    expect(footerButtons()[1]?.classList.contains('folio-btn--primary')).toBe(true);
    clickElement(footerButtons()[1]!);
    await flushUi();
    expect(spies.enableSource).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.folio-alerts')?.textContent).toContain('来源已启用');

    emit({
      ...baseSnapshot,
      sources: makeDefaultSources({
        'readwise-reader': { status: 'idle', nextPollAt: null, lastReport: null },
      }),
      sourceSchemaReadiness: {
        'readwise-reader': { status: 'ready', warnings: [] },
        zotero: { status: 'ready', warnings: [] },
      },
    });
    await flushUi();

    expect(footerButtons().map((b) => b.textContent?.trim())).toEqual(['禁用', '保存设置']);
    expect(footerButtons()[0]?.classList.contains('folio-btn--danger')).toBe(true);
    expect(footerButtons()[1]?.classList.contains('folio-btn--primary')).toBe(true);

    clickElement(footerButtons()[0]!);
    await flushUi();
    expect(spies.disableSource).toHaveBeenCalledWith('readwise-reader');
    expect(container.querySelector('.folio-alerts')?.textContent).toContain('来源已禁用');

    spies.saveSourceSettings.mockResolvedValueOnce({
      ok: true,
      sourceId: 'readwise-reader',
      config: savedConfig,
      localState: makeReadyLocalState({ readwiseToken: '', readwiseConnected: false }),
      verified: null,
      downgradedToDisabled: 'empty_credentials',
    });
    clickElement(footerButtons()[1]!);
    await flushUi();
    expect(container.querySelector('.folio-alerts')?.textContent).toContain(
      '设置已保存；凭据为空，来源已禁用',
    );

    spies.saveSourceSettings.mockResolvedValueOnce({
      ok: true,
      sourceId: 'readwise-reader',
      config: savedConfig,
      localState: makeReadyLocalState({ readwiseToken: 'bad', readwiseConnected: false }),
      verified: null,
      downgradedToDisabled: 'invalid_credentials',
      credentialError: {
        code: 'READER_AUTH_INVALID',
        descriptor: { kind: 'token_invalid', sourceId: 'readwise-reader' },
        recoverable: true,
        occurredAt: '2026-12-07T00:00:00.000Z',
      },
    });
    clickElement(footerButtons()[1]!);
    await flushUi();
    expect(container.querySelector('.folio-alerts')?.textContent).toContain(
      '设置已保存；凭据无效，来源已禁用',
    );
  });

  it('enforces the binding-change confirmation dialog matrix across Disabled/Active save, enable, and disable', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-07T00:00:00.000Z');
    const readyCatalog = makeCatalog({
      tags: Object.values(TAG_SPECS).map((spec, idx) => ({
        entityId: 10 + idx,
        uuid: `t-${spec.slot}`,
        ident: spec.defaultIdent,
        title: spec.defaultName,
        extendsIdents: [],
        propertyIdents: [],
      })),
      props: Object.values(DEFAULT_PROP_TARGETS).map((target, idx) => ({
        entityId: 100 + idx,
        uuid: `p-${target.key}`,
        ident: target.ident,
        title: target.displayName,
        type: target.type,
        cardinality: target.cardinality,
        classes: [],
      })),
    });

    const baseSnapshot: PartialControllerSnapshot = {
      graph: { status: 'ready', graphKey: 'confirm-db', configPageUuid: 'cfg-1' },
      sources: makeDefaultSources({
        'readwise-reader': { status: 'disconnected', reason: 'disabled', lastError: null },
      }),
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState({ readwiseConnected: false }),
      schemaCatalog: readyCatalog,
      sourceSchemaReadiness: {
        'readwise-reader': { status: 'ready', warnings: [] },
        zotero: { status: 'ready', warnings: [] },
      },
    };

    const { controller, spies, emit } = createFakeController(baseSnapshot);
    render(h(App, { controller, initialTab: 'readwise' }), container);
    await flushUi();

    const getBtn = (label: string) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('.folio-footer button')).find(
        (b) => b.textContent?.trim() === label,
      )!;

    const readerUrlCb = container.querySelector(
      '[data-slot="readerUrl"] .folio-cb',
    ) as HTMLButtonElement;
    clickElement(readerUrlCb);
    await flushUi();

    clickElement(getBtn('保存设置'));
    await flushUi();
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(spies.saveSourceSettings).not.toHaveBeenCalled();

    const cancelBtn = Array.from(container.querySelectorAll('[role="alertdialog"] button')).find(
      (b) => b.textContent === '取消',
    ) as HTMLButtonElement;
    clickElement(cancelBtn);
    await flushUi();
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();

    clickElement(getBtn('启用'));
    await flushUi();
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(spies.enableSource).not.toHaveBeenCalled();

    const confirmEnableBtn = Array.from(
      container.querySelectorAll('[role="alertdialog"] button'),
    ).find((b) => b.textContent === '确认保存') as HTMLButtonElement;
    clickElement(confirmEnableBtn);
    await flushUi();
    expect(spies.enableSource).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();

    emit({
      ...baseSnapshot,
      sources: makeDefaultSources({
        'readwise-reader': { status: 'idle', nextPollAt: null, lastReport: null },
      }),
    });
    await flushUi();

    clickElement(readerUrlCb);
    await flushUi();

    clickElement(getBtn('禁用'));
    await flushUi();
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(spies.disableSource).toHaveBeenCalledTimes(1);

    clickElement(getBtn('保存设置'));
    await flushUi();
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    const confirmSaveBtn = Array.from(
      container.querySelectorAll('[role="alertdialog"] button'),
    ).find((b) => b.textContent === '确认保存') as HTMLButtonElement;
    clickElement(confirmSaveBtn);
    await flushUi();
    expect(spies.saveSourceSettings).toHaveBeenCalledTimes(1);
  });

  it('isolates scoped collapsible AlertNotice errors per tab, stays silent when lastError is null, and aligns sidebar error dot', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-07T00:00:00.000Z');
    const readyCatalog = makeCatalog({
      tags: Object.values(TAG_SPECS).map((spec, idx) => ({
        entityId: 10 + idx,
        uuid: `t-${spec.slot}`,
        ident: spec.defaultIdent,
        title: spec.defaultName,
        extendsIdents: [],
        propertyIdents: [],
      })),
      props: Object.values(DEFAULT_PROP_TARGETS).map((target, idx) => ({
        entityId: 100 + idx,
        uuid: `p-${target.key}`,
        ident: target.ident,
        title: target.displayName,
        type: target.type,
        cardinality: target.cardinality,
        classes: [],
      })),
    });

    const rwRuntimeIssues = [
      {
        code: 'MISSING_PROPERTY' as const,
        slot: 'readerUrl' as const,
        ident: DEFAULT_PROP_TARGETS['reader-url'].ident,
      },
    ];

    const { controller, emit } = createFakeController({
      graph: { status: 'ready', graphKey: 'iso-db', configPageUuid: 'cfg-1' },
      sources: makeDefaultSources({
        'readwise-reader': {
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: {
            code: SOURCE_ERROR_CODES.sourceSchemaInvalid,
            descriptor: {
              kind: 'source_schema_invalid',
              sourceId: 'readwise-reader',
              issues: rwRuntimeIssues,
            },
            recoverable: true,
            occurredAt: '2026-12-07T00:00:00.000Z',
          },
        },
        zotero: {
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: null,
        },
      }),
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState({ readwiseConnected: false, zoteroConnected: false }),
      schemaCatalog: readyCatalog,
      sourceSchemaReadiness: {
        'readwise-reader': { status: 'unready', hasUnconfigured: false, issues: rwRuntimeIssues },
        zotero: {
          status: 'unready',
          hasUnconfigured: false,
          issues: [
            {
              code: 'MISSING_PROPERTY',
              slot: 'zoteroUrl',
              ident: DEFAULT_PROP_TARGETS['zotero-url'].ident,
            },
          ],
        },
      },
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    expect(container.querySelector('.folio-sidebar .folio-dot--err')).not.toBeNull();
    expect(container.querySelector('.folio-alerts')).toBeNull();

    const navButtons = Array.from(container.querySelectorAll('.folio-nav-item'));
    clickElement(navButtons[1]!);
    await flushUi();
    const rwAlert = container.querySelector('.folio-alerts .folio-alert')!;
    expect(rwAlert).not.toBeNull();
    expect(rwAlert.querySelector('.folio-alert-toggle')?.getAttribute('aria-expanded')).toBe(
      'true',
    );
    expect(rwAlert.textContent).toContain('readerUrl');
    expect(rwAlert.textContent).not.toContain('zoteroUrl');

    clickElement(navButtons[2]!);
    await flushUi();
    expect(container.querySelector('.folio-alerts')).toBeNull();

    emit({
      graph: {
        status: 'invalid_config',
        graphKey: 'iso-db',
        configPageUuid: 'cfg-1',
        error: {
          code: 'CONFIG_BINDINGS_INVALID',
          descriptor: {
            kind: 'config_bindings_invalid',
            issues: [
              { code: 'MISSING_TAG', slot: 'reference', ident: TAG_SPECS.reference.defaultIdent },
              {
                code: 'MISSING_TAG',
                slot: 'documentNote',
                ident: TAG_SPECS.documentNote.defaultIdent,
              },
              { code: 'MISSING_TAG', slot: 'highlight', ident: TAG_SPECS.highlight.defaultIdent },
              {
                code: 'MISSING_PROPERTY',
                slot: 'title',
                ident: DEFAULT_PROP_TARGETS.title.ident,
              },
            ],
          },
          recoverable: true,
          occurredAt: '2026-12-07T00:00:00.000Z',
        },
      },
      sources: makeDefaultSources({
        'readwise-reader': {
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: null,
        },
        zotero: {
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: null,
        },
      }),
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState({ readwiseConnected: false, zoteroConnected: false }),
      schemaCatalog: readyCatalog,
    });
    await flushUi();

    expect(container.querySelector('.folio-alerts')).toBeNull();

    clickElement(navButtons[3]!);
    await flushUi();
    const schemaAlert = container.querySelector('.folio-alerts .folio-alert')!;
    expect(schemaAlert).not.toBeNull();
    expect(schemaAlert.querySelector('.folio-alert-toggle')?.getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(schemaAlert.querySelector('.folio-alert-body')).toBeNull();
    clickElement(schemaAlert.querySelector('.folio-alert-toggle')!);
    await flushUi();
    expect(schemaAlert.querySelectorAll('.folio-err-list li')).toHaveLength(4);

    emit({
      graph: { status: 'ready', graphKey: 'iso-db', configPageUuid: 'cfg-1' },
      sources: makeDefaultSources({
        'readwise-reader': {
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: null,
        },
        zotero: {
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: null,
        },
      }),
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState({ readwiseConnected: false, zoteroConnected: false }),
      schemaCatalog: readyCatalog,
    });
    await flushUi();
    expect(container.querySelector('.folio-sidebar .folio-dot--err')).toBeNull();
    expect(container.querySelector('.folio-sidebar .folio-dot--idle')).not.toBeNull();
  });

  it('keeps cross-tab drafts independent and scopes pendingMultiClassCount strictly to the active tab', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-07T00:00:00.000Z');
    const catalog = makeCatalog({
      tags: [
        ...Object.values(TAG_SPECS).map((spec, idx) => ({
          entityId: 10 + idx,
          uuid: `t-${spec.slot}`,
          ident: spec.defaultIdent,
          title: spec.defaultName,
          extendsIdents: [],
          propertyIdents: [],
        })),
        {
          entityId: 50,
          uuid: 't-topic',
          ident: ':user.class/Topic',
          title: 'Topic',
          extendsIdents: [],
          propertyIdents: [],
        },
        {
          entityId: 51,
          uuid: 't-area',
          ident: ':user.class/Area',
          title: 'Area',
          extendsIdents: [],
          propertyIdents: [],
        },
      ],
      props: Object.values(DEFAULT_PROP_TARGETS).map((target, idx) => ({
        entityId: 100 + idx,
        uuid: `p-${target.key}`,
        ident: target.ident,
        title: target.displayName,
        type: target.type,
        cardinality: target.cardinality,
        classes: target.key === 'collections' ? [':user.class/Topic', ':user.class/Area'] : [],
      })),
    });

    const { controller, spies, emit } = createFakeController({
      graph: { status: 'ready', graphKey: 'draft-db', configPageUuid: 'cfg-1' },
      sources: makeDefaultSources({
        'readwise-reader': { status: 'idle', nextPollAt: null, lastReport: null },
        zotero: { status: 'idle', nextPollAt: null, lastReport: null },
      }),
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState({ zoteroKey: 'zt_old', zoteroConnected: true }),
      schemaCatalog: catalog,
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    expect(container.querySelector('.folio-footer-meta')?.textContent).toBe('');

    const slashInput = container.querySelector('#folio-slash-replacement') as HTMLInputElement;
    inputText(slashInput, '_');
    await flushUi();

    const navButtons = Array.from(container.querySelectorAll('.folio-nav-item'));
    clickElement(navButtons[2]!);
    await flushUi();
    expect(container.querySelector('.folio-footer-meta')?.textContent).toContain(
      '1 项待选新建节点默认 Tag',
    );
    const zKeyInput = container.querySelector('#folio-zotero-api-key') as HTMLInputElement;
    inputText(zKeyInput, 'zt_unsaved_edit');
    await flushUi();

    clickElement(navButtons[1]!);
    await flushUi();
    expect(container.querySelector('.folio-footer-meta')?.textContent).toBe('');
    const rwTokenInput = container.querySelector('#folio-readwise-token') as HTMLInputElement;
    inputText(rwTokenInput, 'rw_new_tok');
    await flushUi();

    const rwSaveBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.folio-footer button')).find(
      (b) => b.textContent?.trim() === '保存设置',
    )!;
    spies.saveSourceSettings.mockImplementationOnce(async (sourceId, input) => {
      const nextLocal = makeReadyLocalState({
        readwiseToken: input.token ?? 'rw_new_tok',
        zoteroKey: 'zt_old',
        zoteroConnected: true,
      });
      const nextConfig: GraphSharedConfigV3 = {
        ...savedConfig,
        updatedAt: '2026-12-07T01:00:00.000Z',
      };
      emit({
        ...controller.getSnapshot(),
        graphConfig: nextConfig,
        localState: nextLocal,
      });
      return {
        ok: true,
        sourceId,
        config: nextConfig,
        localState: nextLocal,
        verified: null,
      };
    });
    clickElement(rwSaveBtn);
    await flushUi();

    expect(spies.saveSourceSettings).toHaveBeenCalledTimes(1);
    const sentSchema = spies.saveSourceSettings.mock.calls[0]?.[1]?.schema;
    expect(Object.keys(sentSchema?.props ?? {}).sort()).toEqual(['readerUrl', 'readwiseTags']);

    clickElement(navButtons[3]!);
    await flushUi();
    expect((container.querySelector('#folio-slash-replacement') as HTMLInputElement).value).toBe(
      '_',
    );

    clickElement(navButtons[2]!);
    await flushUi();
    expect((container.querySelector('#folio-zotero-api-key') as HTMLInputElement).value).toBe(
      'zt_unsaved_edit',
    );
  });

  it('shows Folio Sources (default · 多值 / default · many) in shared Schema tab', async () => {
    const zhContainer = createContainer();
    const { controller: zhController } = createFakeController({
      graph: { status: 'ready', graphKey: 'folio-src-db', configPageUuid: 'cfg-1' },
      locale: 'zh-CN',
      graphConfig: createDefaultGraphConfig('2026-12-07T00:00:00.000Z'),
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState(),
      schemaCatalog: makeCatalog({ tags: makeSharedTags() }),
    });

    render(h(App, { controller: zhController, initialTab: 'schema' }), zhContainer);
    await flushUi();

    const zhRow = zhContainer.querySelector('[data-slot-kind="prop"][data-slot="folioSources"]')!;
    expect(zhRow).not.toBeNull();
    expect(zhRow.querySelector('.folio-flat-name')?.textContent).toContain('Folio Sources');
    expect(zhRow.querySelector('.folio-flat-meta')?.textContent).toBe('default · 多值');

    const enContainer = createContainer();
    const { controller: enController } = createFakeController({
      graph: { status: 'ready', graphKey: 'folio-src-db', configPageUuid: 'cfg-1' },
      locale: 'en',
      graphConfig: createDefaultGraphConfig('2026-12-07T00:00:00.000Z'),
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState(),
      schemaCatalog: makeCatalog({ tags: makeSharedTags() }),
    });

    render(h(App, { controller: enController, initialTab: 'schema' }), enContainer);
    await flushUi();

    const enRow = enContainer.querySelector('[data-slot-kind="prop"][data-slot="folioSources"]')!;
    expect(enRow).not.toBeNull();
    expect(enRow.querySelector('.folio-flat-name')?.textContent).toContain('Folio Sources');
    expect(enRow.querySelector('.folio-flat-meta')?.textContent).toBe('default · many');
  });

  it('renders 3 flat source Tag rows above properties in Readwise and Zotero Schema sections, supports preset/existing override, conflict bind, and unchecking', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-07T00:00:00.000Z');
    const catalog = makeCatalog({
      tags: [
        ...makeSharedTags(),
        {
          entityId: 50,
          uuid: 't-paper',
          ident: ':user.class/Paper',
          title: 'Paper',
          extendsIdents: [],
          propertyIdents: [],
        },
        {
          entityId: 51,
          uuid: 't-zot-conflict',
          ident: ':user.class/ZoteroReference',
          title: 'ZoteroReference',
          extendsIdents: [],
          propertyIdents: [],
        },
      ],
      props: Object.values(DEFAULT_PROP_TARGETS).map((target, idx) => ({
        entityId: 100 + idx,
        uuid: `p-${target.key}`,
        ident: target.ident,
        title: target.displayName,
        type: target.type,
        cardinality: target.cardinality,
        classes: [],
      })),
    });

    const { controller, spies } = createFakeController({
      graph: { status: 'ready', graphKey: 'src-tags-db', configPageUuid: 'cfg-1' },
      sources: makeDefaultSources({
        'readwise-reader': { status: 'idle', nextPollAt: null, lastReport: null },
        zotero: { status: 'idle', nextPollAt: null, lastReport: null },
      }),
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState({ zoteroKey: 'zt_tok', zoteroConnected: true }),
      schemaCatalog: catalog,
    });

    render(h(App, { controller, initialTab: 'readwise' }), container);
    await flushUi();

    const rwSchemaSection = container.querySelector('section[aria-label="Schema"]')!;
    const rwChildren = Array.from(rwSchemaSection.children);
    const firstSourceTagIdx = rwChildren.findIndex(
      (el) => el.getAttribute('data-slot-kind') === 'source-tag',
    );
    const subgapIdx = rwChildren.findIndex((el) => el.classList.contains('folio-schema-subgap'));
    const firstPropIdx = rwChildren.findIndex((el) => el.getAttribute('data-slot-kind') === 'prop');
    expect(firstSourceTagIdx).toBeGreaterThan(0);
    expect(subgapIdx).toBeGreaterThan(firstSourceTagIdx);
    expect(firstPropIdx).toBeGreaterThan(subgapIdx);

    const rwTagRows = Array.from(
      rwSchemaSection.querySelectorAll('[data-slot-kind="source-tag"]'),
    );
    expect(rwTagRows.map((row) => row.getAttribute('data-slot'))).toEqual([
      'reference',
      'documentNote',
      'highlight',
    ]);
    expect(
      rwTagRows.map((row) => row.querySelector('.folio-flat-name')?.textContent?.trim()),
    ).toEqual(['文献页面 Tag', '文档笔记块 Tag', '高亮摘录块 Tag']);

    const rwRefTrigger = container.querySelector(
      '#folio-source-tag-select-readwise-reader-reference',
    ) as HTMLButtonElement;
    expect(rwRefTrigger.textContent).toContain('跟随共享');
    expect(rwRefTrigger.classList.contains('folio-map-btn--custom')).toBe(false);

    clickElement(rwRefTrigger);
    await flushUi();

    const rwOptions = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(rwOptions[0]?.textContent).toContain('跟随共享 · #Reference');
    expect(rwOptions[0]?.textContent).toContain(TAG_SPECS.reference.defaultIdent);
    expect(rwOptions[1]?.textContent).toContain('默认 · #ReadwiseReference');
    expect(rwOptions[1]?.textContent).toContain(
      SOURCE_TAG_SPECS['readwise-reader'].reference.defaultIdent,
    );
    expect(rwOptions.some((opt) => opt.textContent?.includes(':user.class/Paper'))).toBe(true);

    clickElement(rwOptions[1]!);
    await flushUi();

    expect(rwRefTrigger.textContent).toContain('默认 · #ReadwiseReference');
    expect(rwRefTrigger.classList.contains('folio-map-btn--custom')).toBe(true);
    expect(
      container
        .querySelector('[data-slot-kind="source-tag"][data-slot="reference"]')
        ?.getAttribute('data-marked'),
    ).toBe('true');

    const rwHighlightRow = container.querySelector(
      '[data-slot-kind="source-tag"][data-slot="highlight"]',
    )!;
    const rwHighlightCb = rwHighlightRow.querySelector('.folio-cb') as HTMLButtonElement;
    clickElement(rwHighlightCb);
    await flushUi();
    expect(rwHighlightRow.querySelector('.folio-flat-right button')).toBeNull();
    expect(rwHighlightRow.querySelector('.folio-flat-right')?.textContent?.trim()).toBe('');

    const rwSaveBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.folio-footer button'),
    ).find((b) => b.textContent?.trim() === '保存设置')!;
    clickElement(rwSaveBtn);
    await flushUi();
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(spies.saveSourceSettings).not.toHaveBeenCalled();

    const confirmBtn = Array.from(container.querySelectorAll('[role="alertdialog"] button')).find(
      (b) => b.textContent === '确认保存',
    ) as HTMLButtonElement;
    clickElement(confirmBtn);
    await flushUi();

    expect(spies.saveSourceSettings).toHaveBeenCalledWith(
      'readwise-reader',
      expect.objectContaining({
        schema: expect.objectContaining({
          tags: {
            reference: { enabled: true, target: { mode: 'default' } },
            documentNote: { enabled: true, target: { mode: 'shared' } },
            highlight: { enabled: false, target: { mode: 'shared' } },
          },
        }),
      }),
    );

    const zoteroNav = Array.from(container.querySelectorAll('.folio-nav-item')).find(
      (b) => b.textContent?.trim() === 'Zotero',
    ) as HTMLButtonElement;
    clickElement(zoteroNav);
    await flushUi();

    const ztRefTrigger = container.querySelector(
      '#folio-source-tag-select-zotero-reference',
    ) as HTMLButtonElement;
    expect(ztRefTrigger.textContent).toContain('跟随共享');
    clickElement(ztRefTrigger);
    await flushUi();

    const ztOptions = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(ztOptions[0]?.textContent).toContain('跟随共享 · #Reference');
    expect(ztOptions[1]?.textContent).toContain('默认 · #ZoteroReference');
    clickElement(ztOptions[1]!);
    await flushUi();

    const ztRefRow = container.querySelector(
      '[data-slot-kind="source-tag"][data-source="zotero"][data-slot="reference"]',
    )!;
    expect(ztRefRow.querySelector('.folio-sub-row--warn')?.textContent).toContain(
      '#ZoteroReference',
    );
    const bindExistingBtn = ztRefRow.querySelector('.folio-conflict-bind-btn') as HTMLButtonElement;
    expect(bindExistingBtn).not.toBeNull();
    clickElement(bindExistingBtn);
    await flushUi();

    expect(ztRefRow.querySelector('.folio-sub-row--warn')).toBeNull();
    expect(ztRefTrigger.textContent).toContain('→ #ZoteroReference');
  });

  it('invalidates follow-shared source tags when shared #Reference is disabled, removes Follow Shared from dropdown, blocks submit, and recovers via uncheck or concrete tag', async () => {
    const base = createDefaultGraphConfig('2026-12-07T00:00:00.000Z');
    const sharedDisabledConfig: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        tags: {
          ...base.bindings.tags,
          reference: { enabled: false, target: { mode: 'default' } },
        },
      },
    };
    const catalog = makeCatalog({
      tags: [
        ...makeSharedTags(),
        {
          entityId: 70,
          uuid: 't-paper',
          ident: ':user.class/Paper',
          title: 'Paper',
          extendsIdents: [],
          propertyIdents: [],
        },
      ],
      props: Object.values(DEFAULT_PROP_TARGETS).map((target, idx) => ({
        entityId: 100 + idx,
        uuid: `p-${target.key}`,
        ident: target.ident,
        title: target.displayName,
        type: target.type,
        cardinality: target.cardinality,
        classes: [],
      })),
    });

    const container = createContainer();
    const { controller } = createFakeController({
      graph: { status: 'ready', graphKey: 'shared-off-db', configPageUuid: 'cfg-1' },
      sources: makeDefaultSources({
        'readwise-reader': {
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: null,
        },
      }),
      graphConfig: sharedDisabledConfig,
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState({ readwiseConnected: false }),
      schemaCatalog: catalog,
      sourceSchemaReadiness: {
        'readwise-reader': {
          status: 'unready',
          hasUnconfigured: false,
          issues: [
            {
              code: 'SHARED_TAG_DISABLED',
              slot: 'reference',
              ident: TAG_SPECS.reference.defaultIdent,
            },
          ],
        },
        zotero: { status: 'ready', warnings: [] },
      },
    });

    render(h(App, { controller, initialTab: 'readwise' }), container);
    await flushUi();

    const refRow = container.querySelector(
      '[data-slot-kind="source-tag"][data-source="readwise-reader"][data-slot="reference"]',
    )!;
    expect(refRow.getAttribute('data-marked')).toBe('true');
    expect(refRow.querySelector('.folio-flat-name .folio-schema-mark')?.textContent).toBe('*');

    const refTrigger = container.querySelector(
      '#folio-source-tag-select-readwise-reader-reference',
    ) as HTMLButtonElement;
    expect(refTrigger.textContent).toContain('跟随共享');
    expect(refTrigger.classList.contains('folio-map-btn--warn')).toBe(true);

    const submitBtn = () =>
      container.querySelector('.folio-footer .folio-btn--primary') as HTMLButtonElement;
    expect(submitBtn().disabled).toBe(true);
    expect(container.querySelector('.folio-alerts .folio-alert')?.textContent).toContain(
      '配置校验未通过',
    );

    clickElement(refTrigger);
    await flushUi();
    const dropdownOptions = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    );
    expect(dropdownOptions.some((opt) => opt.textContent?.includes('跟随共享'))).toBe(false);
    expect(dropdownOptions[0]?.textContent).toContain('默认 · #ReadwiseReference');

    const paperOpt = dropdownOptions.find((opt) => opt.textContent?.includes(':user.class/Paper'))!;
    clickElement(paperOpt);
    await flushUi();
    expect(refTrigger.textContent).toContain('→ #Paper');
    expect(refTrigger.classList.contains('folio-map-btn--warn')).toBe(false);
    expect(submitBtn().disabled).toBe(false);
    expect(container.querySelector('.folio-alerts')).toBeNull();

    const container2 = createContainer();
    const fake2 = createFakeController({
      graph: { status: 'ready', graphKey: 'shared-off-db-2', configPageUuid: 'cfg-1' },
      sources: makeDefaultSources({
        'readwise-reader': {
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: null,
        },
      }),
      graphConfig: sharedDisabledConfig,
      configPageUuid: 'cfg-1',
      localState: makeReadyLocalState({ readwiseConnected: false }),
      schemaCatalog: catalog,
      sourceSchemaReadiness: {
        'readwise-reader': {
          status: 'unready',
          hasUnconfigured: false,
          issues: [
            {
              code: 'SHARED_TAG_DISABLED',
              slot: 'reference',
              ident: TAG_SPECS.reference.defaultIdent,
            },
          ],
        },
        zotero: { status: 'ready', warnings: [] },
      },
    });

    render(h(App, { controller: fake2.controller, initialTab: 'readwise' }), container2);
    await flushUi();

    const submitBtn2 = container2.querySelector(
      '.folio-footer .folio-btn--primary',
    ) as HTMLButtonElement;
    expect(submitBtn2.disabled).toBe(true);

    const refCb2 = container2.querySelector(
      '[data-slot-kind="source-tag"][data-slot="reference"] .folio-cb',
    ) as HTMLButtonElement;
    clickElement(refCb2);
    await flushUi();

    expect(submitBtn2.disabled).toBe(false);
    expect(container2.querySelector('.folio-alerts')).toBeNull();
  });

  it('distinguishes unconfigured upgrade slots from configured invalid slots and unifies non-ready Schema button as Initialize Schema', async () => {
    const baseConfig = createDefaultGraphConfig('2027-01-02T00:00:00.000Z');
    const upgradedConfig: GraphSharedConfigV3 = {
      ...baseConfig,
      unconfiguredSlots: {
        tags: [],
        props: ['folioSources'],
        sourceTags: {
          'readwise-reader': ['reference', 'documentNote', 'highlight'],
          zotero: ['reference', 'documentNote', 'highlight'],
        },
      },
    };
    const sharedPropsWithoutFolioSources: SnapshotPropertySchema[] = SHARED_PROP_SLOTS.filter(
      (slot) => slot !== 'folioSources',
    ).map((slot, idx) => {
      const target = DEFAULT_PROP_TARGETS[PROP_SPECS[slot].defaultKey];
      return {
        entityId: 100 + idx,
        uuid: `p-${slot}`,
        ident: target.ident,
        title: target.displayName,
        type: target.type,
        cardinality: target.cardinality,
        classes: [],
      };
    });
    const upgradedCatalog = makeCatalog({
      tags: makeSharedTags(),
      props: sharedPropsWithoutFolioSources,
    });

    const container = createContainer();
    const { controller, spies } = createFakeController({
      graph: { status: 'uninitialized', graphKey: 'upgrade-db', lastError: null },
      graphConfig: upgradedConfig,
      configPageUuid: 'cfg-upgrade',
      localState: makeReadyLocalState(),
      schemaCatalog: upgradedCatalog,
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    expect(container.querySelector('.folio-alerts')).toBeNull();
    expect(container.querySelector('[data-slot="folioSources"]')?.getAttribute('data-marked')).toBe(
      'true',
    );
    expect(container.querySelector('[data-slot="title"]')?.getAttribute('data-marked')).toBe(
      'false',
    );
    const initBtn = container.querySelector(
      '.folio-footer .folio-btn--primary',
    ) as HTMLButtonElement;
    expect(initBtn.textContent?.trim()).toBe('初始化 Schema');
    expect(initBtn.disabled).toBe(false);

    const coexistingCatalog = makeCatalog({
      tags: makeSharedTags().filter((t) => t.ident !== TAG_SPECS.reference.defaultIdent),
      props: sharedPropsWithoutFolioSources,
    });
    const container2 = createContainer();
    const fake2 = createFakeController({
      graph: {
        status: 'invalid_config',
        graphKey: 'coexisting-db',
        configPageUuid: 'cfg-co',
        error: {
          code: 'INVALID_CONFIG_BINDINGS',
          descriptor: {
            kind: 'config_bindings_invalid',
            issues: [
              {
                code: 'MISSING_TAG',
                slot: 'reference',
                ident: TAG_SPECS.reference.defaultIdent,
              },
            ],
          },
          recoverable: true,
          occurredAt: '2027-01-02T00:00:00.000Z',
        },
      },
      graphConfig: upgradedConfig,
      configPageUuid: 'cfg-co',
      localState: makeReadyLocalState(),
      schemaCatalog: coexistingCatalog,
    });

    render(h(App, { controller: fake2.controller, initialTab: 'schema' }), container2);
    await flushUi();

    expect(
      container2.querySelector('[data-slot="folioSources"]')?.getAttribute('data-marked'),
    ).toBe('true');
    expect(container2.querySelector('[data-slot="reference"]')?.getAttribute('data-marked')).toBe(
      'true',
    );
    const alertText = container2.querySelector('.folio-alerts')?.textContent ?? '';
    expect(alertText).toContain(TAG_SPECS.reference.defaultIdent);
    expect(alertText).not.toContain(DEFAULT_PROP_TARGETS['folio-sources'].ident);

    const initBtn2 = container2.querySelector(
      '.folio-footer .folio-btn--primary',
    ) as HTMLButtonElement;
    expect(initBtn2.textContent?.trim()).toBe('初始化 Schema');
    expect(initBtn2.disabled).toBe(false);

    clickElement(initBtn2);
    await flushUi();
    expect(fake2.spies.initializeSchema).toHaveBeenCalledTimes(1);
    expect(fake2.spies.saveSchemaConfig).not.toHaveBeenCalled();
    expect(spies.saveSchemaConfig).not.toHaveBeenCalled();
  });

  it('distinguishes fresh vs existing-config SyncStatus copy, source disconnected reasons, and keeps healthy source props unmarked on upgraded uninitialized graph', async () => {
    const baseConfig = createDefaultGraphConfig('2027-01-02T00:00:00.000Z');
    const upgradedConfig: GraphSharedConfigV3 = {
      ...baseConfig,
      unconfiguredSlots: {
        tags: [],
        props: ['folioSources'],
        sourceTags: {
          'readwise-reader': ['reference', 'documentNote', 'highlight'],
          zotero: ['reference', 'documentNote', 'highlight'],
        },
      },
    };
    const rwProps: SnapshotPropertySchema[] = ['readwiseTags', 'readerUrl'].map((slot, idx) => {
      const target = DEFAULT_PROP_TARGETS[PROP_SPECS[slot as 'readwiseTags' | 'readerUrl'].defaultKey];
      return {
        entityId: 200 + idx,
        uuid: `p-${slot}`,
        ident: target.ident,
        title: target.displayName,
        type: target.type,
        cardinality: target.cardinality,
        classes: [],
      };
    });
    const catalog = makeCatalog({ tags: makeSharedTags(), props: rwProps });

    const freshSyncContainer = createContainer();
    const freshFake = createFakeController({
      graph: { status: 'uninitialized', graphKey: 'fresh-db', configPageUuid: null, lastError: null },
      graphConfig: null,
      configPageUuid: null,
      localState: null,
      schemaCatalog: makeCatalog(),
    });
    render(h(App, { controller: freshFake.controller, initialTab: 'sync' }), freshSyncContainer);
    await flushUi();
    expect(freshSyncContainer.textContent).toContain('图谱 Schema 尚未初始化');
    expect(freshSyncContainer.textContent).toContain(
      '请先前往 Schema 页签完成初始化，再连接各同步来源。',
    );
    expect(freshSyncContainer.textContent).not.toContain('零写入');

    const pendingSyncContainer = createContainer();
    const pendingFake = createFakeController({
      graph: {
        status: 'uninitialized',
        graphKey: 'upgrade-db',
        configPageUuid: 'cfg-existing',
        lastError: null,
      },
      graphConfig: upgradedConfig,
      configPageUuid: 'cfg-existing',
      localState: makeReadyLocalState(),
      schemaCatalog: catalog,
    });
    render(h(App, { controller: pendingFake.controller, initialTab: 'sync' }), pendingSyncContainer);
    await flushUi();
    expect(pendingSyncContainer.textContent).toContain('图谱 Schema 有待初始化项');
    expect(pendingSyncContainer.textContent).toContain(
      '检测到未配置的 Schema 项，同步已暂停。请前往 Schema 页签确认并初始化。',
    );

    const rwTabContainer = createContainer();
    render(h(App, { controller: pendingFake.controller, initialTab: 'readwise' }), rwTabContainer);
    await flushUi();
    expect(
      rwTabContainer
        .querySelector('[data-slot-kind="source-tag"][data-slot="reference"]')
        ?.getAttribute('data-marked'),
    ).toBe('true');
    expect(rwTabContainer.querySelector('[data-slot="readerUrl"]')?.getAttribute('data-marked')).toBe(
      'false',
    );
    expect(
      rwTabContainer.querySelector('[data-slot="readwiseTags"]')?.getAttribute('data-marked'),
    ).toBe('false');

    const readyDisconnectedContainer = createContainer();
    const readyDisconnectedFake = createFakeController({
      graph: { status: 'ready', graphKey: 'ready-db', configPageUuid: 'cfg-ready' },
      graphConfig: upgradedConfig,
      configPageUuid: 'cfg-ready',
      localState: makeReadyLocalState({ readwiseConnected: true, zoteroConnected: false }),
      schemaCatalog: catalog,
      sources: makeDefaultSources({
        'readwise-reader': {
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: null,
        },
        zotero: {
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: null,
        },
      }),
    });
    render(
      h(App, { controller: readyDisconnectedFake.controller, initialTab: 'sync' }),
      readyDisconnectedContainer,
    );
    await flushUi();
    const rwSection = readyDisconnectedContainer.querySelector('[data-source-id="readwise-reader"]')!;
    const zoteroSection = readyDisconnectedContainer.querySelector('[data-source-id="zotero"]')!;
    expect(rwSection.textContent).toContain('Readwise Schema 有待初始化项');
    expect(rwSection.textContent).not.toContain('尚未配置 Readwise 连接凭证');
    expect(zoteroSection.textContent).toContain('Zotero 尚未配置');

    const disabledBrokenContainer = createContainer();
    const disabledBrokenFake = createFakeController({
      graph: { status: 'ready', graphKey: 'broken-disabled-db', configPageUuid: 'cfg-bd' },
      graphConfig: baseConfig,
      configPageUuid: 'cfg-bd',
      localState: makeReadyLocalState({ readwiseConnected: true, zoteroConnected: false }),
      schemaCatalog: makeCatalog({ tags: makeSharedTags(), props: [] }),
      sources: makeDefaultSources({
        'readwise-reader': {
          status: 'disconnected',
          reason: 'schema_uninitialized',
          lastError: null,
        },
      }),
      sourceSchemaReadiness: {
        'readwise-reader': {
          status: 'unready',
          hasUnconfigured: false,
          issues: [
            {
              code: 'MISSING_PROPERTY',
              slot: 'readerUrl',
              ident: DEFAULT_PROP_TARGETS['reader-url'].ident,
            },
          ],
        },
        zotero: { status: 'ready', warnings: [] },
      },
    });
    render(
      h(App, { controller: disabledBrokenFake.controller, initialTab: 'sync' }),
      disabledBrokenContainer,
    );
    await flushUi();
    expect(
      disabledBrokenContainer.querySelector('[data-source-id="readwise-reader"]')?.textContent,
    ).toContain('Readwise Schema 校验未通过');
  });
});
