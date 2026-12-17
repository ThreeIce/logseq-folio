// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { h, render } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatalogEntry, CatalogFreshnessState } from '../../src/catalog/types';
import {
  createDefaultGraphConfig,
  type GraphSharedConfigV2,
} from '../../src/config/graph-config';
import { createDefaultGraphLocalState } from '../../src/config/local-config';
import {
  BUILTIN_CLASS_IDENTS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
} from '../../src/domain/schema-specs';
import type {
  GraphSchemaCatalog,
  PluginLifecycleState,
  SnapshotPropertySchema,
  SnapshotTagSchema,
} from '../../src/domain/types';
import type {
  ControllerListener,
  ControllerSnapshot,
  FolioController,
} from '../../src/runtime/folio-controller';
import { App } from '../../src/ui/App';
import {
  getToolbarBadgeState,
  mountPluginUI,
  registerLocalizedCommandPalette,
} from '../../src/ui/bridge';

function flushUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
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

function makeCatalogEntry(id: string): CatalogEntry {
  return {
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

type PartialControllerSnapshot = Omit<ControllerSnapshot, 'catalog' | 'uiSurface' | 'locale'> &
  Partial<Pick<ControllerSnapshot, 'catalog' | 'uiSurface' | 'locale'>>;

function completeSnapshot(partial: PartialControllerSnapshot): ControllerSnapshot {
  return {
    ...partial,
    locale: partial.locale ?? 'zh-CN',
    catalog: partial.catalog ?? {
      freshness: { kind: 'empty' },
      entries: [],
      includesPureFeed: false,
      lastSyncedAt: null,
    },
    uiSurface: partial.uiSurface ?? { kind: 'closed' },
  };
}

function createFakeController(initial: PartialControllerSnapshot) {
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
    testToken: vi.fn(async () => ({ ok: true as const })),
    initializeAndEnable: vi.fn<FolioController['initializeAndEnable']>(
      async (draftConfig) => ({
        ok: true as const,
        config: draftConfig,
        configPageUuid: 'cfg-page-uuid',
      }),
    ),
    saveConfig: vi.fn<FolioController['saveConfig']>(
      async (nextConfig) => ({
        ok: true as const,
        config: nextConfig,
        configPageUuid: 'cfg-page-uuid',
      }),
    ),
    rebuildCatalogCache: vi.fn(async () => undefined),
    enableAutoSync: vi.fn(async () => null),
    disableAutoSync: vi.fn(async () => undefined),
    disableForCurrentGraph: vi.fn(async () => undefined),
    triggerSync: vi.fn(async () => null),
    cancelSync: vi.fn(() => true),
    openSettingsPanel: vi.fn((initialTab: 'sync' | 'readwise' | 'schema' = 'sync') => {
      emit({ ...snapshot, uiSurface: { kind: 'panel', initialTab } });
    }),
    closeUiSurface: vi.fn(() => {
      if (snapshot.uiSurface.kind === 'closed') {
        return;
      }
      emit({ ...snapshot, uiSurface: { kind: 'closed' } });
    }),
    openImportPicker: vi.fn(async () => {
      emit({ ...snapshot, uiSurface: { kind: 'import_picker', editorContext: null } });
      return { ok: true as const };
    }),
    confirmImport: vi.fn(),
    loadLocalAnchoredReferences: vi.fn(async () => new Map()),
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

describe('Preact Main UI (3-Tab Settings: 同步状态, Readwise, Schema)', () => {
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

  it('renders 3 sidebar tabs and navigates across 同步状态, Readwise sections, and Schema rules/bindings', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
    const { controller } = createFakeController({
      lifecycle: {
        status: 'enabled',
        graphKey: 'logseq_db_folio-test',
        nextPollAt: null,
        lastReport: null,
      },
      graphKey: 'logseq_db_folio-test',
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        enabled: true,
        readwiseAccessToken: 'rw_tok',
      },
      schemaCatalog: makeCatalog(),
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'sync' }), container);
    await flushUi();

    const navButtons = Array.from(container.querySelectorAll('.folio-nav-item'));
    expect(navButtons.map((btn) => btn.textContent?.trim())).toEqual([
      '同步状态',
      'Readwise',
      'Schema',
    ]);
    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('同步状态');

    clickElement(navButtons[1]!);
    await flushUi();

    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('Readwise');
    const rwGroupTitles = Array.from(container.querySelectorAll('.folio-group-title')).map((el) =>
      el.textContent?.trim(),
    );
    expect(rwGroupTitles).toEqual(['连接', '同步设置', '导入设置']);
    expect(container.querySelector('#folio-readwise-token')).not.toBeNull();
    expect(container.querySelector('#folio-poll-interval')).not.toBeNull();
    expect(
      container.querySelector('button[role="switch"][aria-label="排除纯 Feed 信息流"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[role="switch"][aria-label="包含纯 Feed 信息流"]'),
    ).not.toBeNull();

    clickElement(navButtons[2]!);
    await flushUi();

    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('Schema');
    const schemaGroupTitles = Array.from(container.querySelectorAll('.folio-group-title')).map(
      (el) => el.textContent?.trim(),
    );
    expect(schemaGroupTitles).toEqual([
      '标题字符转义',
      '文献页面',
      '文档笔记块',
      '高亮摘录块',
    ]);
    expect(container.textContent).not.toContain('写入 Reader 标签');
    expect(container.querySelector('[aria-label="写入 Reader 标签"]')).toBeNull();
    expect(container.querySelector('#folio-slash-replacement')).not.toBeNull();
    expect(container.querySelector('#folio-hash-replacement')).not.toBeNull();
    expect(container.querySelector('.folio-pane-header-right')?.textContent).toContain(
      '刷新 Schema',
    );
    expect(container.querySelectorAll('[data-slot-kind="tag"]').length).toBe(
      PUBLIC_TAG_SLOTS.length,
    );
    expect(container.querySelectorAll('[data-slot-kind="prop"]').length).toBe(
      PUBLIC_PROP_SLOTS.length,
    );
  });

  it('syncs activeTab when initialTab prop changes', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
    const { controller } = createFakeController({
      lifecycle: {
        status: 'enabled',
        graphKey: 'logseq_db_folio-test',
        nextPollAt: null,
        lastReport: null,
      },
      graphKey: 'logseq_db_folio-test',
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        enabled: true,
        readwiseAccessToken: 'rw_tok',
      },
      schemaCatalog: makeCatalog(),
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'sync' }), container);
    await flushUi();
    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('同步状态');

    render(h(App, { controller, initialTab: 'readwise' }), container);
    await flushUi();
    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('Readwise');
    expect(container.querySelector('#folio-readwise-token')).not.toBeNull();
  });

  it('renders all 3 Tag slots and 11 Property slots with default checked monochrome checkboxes under Schema tab', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
    const { controller } = createFakeController({
      lifecycle: {
        status: 'enabled',
        graphKey: 'logseq_db_folio-test',
        nextPollAt: null,
        lastReport: null,
      },
      graphKey: 'logseq_db_folio-test',
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        enabled: true,
        readwiseAccessToken: 'rw_tok',
      },
      schemaCatalog: makeCatalog(),
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    const tagRows = container.querySelectorAll('[data-slot-kind="tag"]');
    const propRows = container.querySelectorAll('[data-slot-kind="prop"]');

    expect(tagRows.length).toBe(PUBLIC_TAG_SLOTS.length);
    expect(tagRows.length).toBe(3);
    expect(propRows.length).toBe(PUBLIC_PROP_SLOTS.length);
    expect(propRows.length).toBe(11);

    const checkboxes = container.querySelectorAll('.folio-cb[role="checkbox"]');
    expect(checkboxes.length).toBe(14);
    for (const cb of checkboxes) {
      expect(cb.getAttribute('aria-checked')).toBe('true');
    }

    for (const slot of PUBLIC_TAG_SLOTS) {
      const trigger = container.querySelector(`#folio-tag-select-${slot}`) as HTMLButtonElement;
      expect(trigger).not.toBeNull();
      expect(trigger.disabled).toBe(false);
    }
    for (const slot of PUBLIC_PROP_SLOTS) {
      const trigger = container.querySelector(`#folio-prop-select-${slot}`) as HTMLButtonElement;
      expect(trigger).not.toBeNull();
      expect(trigger.disabled).toBe(false);
    }

    expect(container.textContent).not.toContain('解锁修改');
    expect(container.textContent).not.toContain('（已复用）');
    expect(container.textContent).not.toContain('[Tag]');
    expect(container.querySelector('.folio-sidebar-graph')?.textContent).toContain('folio-test');
    expect(container.querySelector('.folio-pane-header .folio-pane-title')?.textContent).toBe(
      'Schema',
    );
    expect(
      container.querySelector('.folio-pane-header-right .folio-btn--sm')?.textContent,
    ).toBe('刷新 Schema');
    expect(container.querySelector('.folio-pane-header-right .folio-close-btn')).not.toBeNull();
  });

  it('SearchSelect hides ident at rest, filters by display name and ident inside dropdown, disables incompatible properties, and never shows （已复用）', async () => {
    const container = createContainer();
    const catalog = makeCatalog({
      props: [
        {
          entityId: 101,
          uuid: 'p-101',
          ident: ':user.property/writer',
          title: '论文作者',
          type: 'node',
          cardinality: 'many',
          classes: [],
        },
        {
          entityId: 102,
          uuid: 'p-102',
          ident: ':user.property/single-author',
          title: '单值作者',
          type: 'node',
          cardinality: 'one',
          classes: [],
        },
        {
          entityId: 103,
          uuid: 'p-103',
          ident: ':user.property/author-url',
          title: '作者主页',
          type: 'url',
          cardinality: 'one',
          classes: [],
        },
      ],
    });

    const { controller } = createFakeController({
      lifecycle: {
        status: 'disabled',
        graphKey: 'test-db',
        reason: 'fresh_install',
        lastError: null,
      },
      graphKey: 'test-db',
      graphConfig: null,
      configPageUuid: null,
      localState: createDefaultGraphLocalState('fresh_init'),
      schemaCatalog: catalog,
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    const authorTrigger = container.querySelector('#folio-prop-select-author') as HTMLButtonElement;
    expect(authorTrigger).not.toBeNull();
    expect(authorTrigger.textContent).toContain('默认');
    expect(container.textContent).not.toContain(':plugin.property.logseq-folio/author');

    clickElement(authorTrigger);
    await flushUi();

    const searchInput = container.querySelector(
      'input[aria-label="搜索 属性槽位 Author (author)"]',
    ) as HTMLInputElement;
    expect(searchInput).not.toBeNull();
    expect(container.querySelector('.folio-ss-dropdown')?.textContent).toContain(
      ':plugin.property.logseq-folio/author',
    );

    const incompatibleSingle = Array.from(container.querySelectorAll('[role="option"]')).find(
      (el) => el.textContent?.includes(':user.property/single-author'),
    ) as HTMLButtonElement;
    expect(incompatibleSingle).toBeDefined();
    expect(incompatibleSingle.disabled).toBe(true);
    expect(incompatibleSingle.getAttribute('aria-disabled')).toBe('true');
    expect(incompatibleSingle.textContent).toContain('node · one');
    expect(incompatibleSingle.textContent).toContain('基数不兼容');

    clickElement(incompatibleSingle);
    await flushUi();
    expect(authorTrigger.textContent).toContain('默认');

    inputText(searchInput, 'writer');
    await flushUi();
    const visibleOptions = container.querySelectorAll('[role="option"]');
    expect(visibleOptions.length).toBe(1);
    expect(visibleOptions[0]?.textContent).toContain('论文作者');
    expect(visibleOptions[0]?.textContent).toContain(':user.property/writer');
    expect(visibleOptions[0]?.textContent).toContain('node · many');

    clickElement(visibleOptions[0]!);
    await flushUi();
    expect(authorTrigger.textContent).toContain('→ 论文作者');
    expect(authorTrigger.textContent).not.toContain(':user.property/writer');
    expect(container.textContent).not.toContain('（已复用）');

    clickElement(authorTrigger);
    await flushUi();
    expect(container.querySelector('.folio-ss-dropdown')?.textContent).toContain(
      ':user.property/writer',
    );
    const searchInputAgain = container.querySelector(
      'input[aria-label="搜索 属性槽位 Author (author)"]',
    ) as HTMLInputElement;
    inputText(searchInputAgain, '作者主页');
    await flushUi();
    const urlOption = container.querySelector('[role="option"]') as HTMLButtonElement;
    expect(urlOption.disabled).toBe(true);
    expect(urlOption.textContent).toContain('类型不兼容');
    clickElement(urlOption);
    await flushUi();
    expect(authorTrigger.textContent).toContain('→ 论文作者');
  });

  it('shows save-time confirmation modal when Tag/Property bindings or enablement change on an enabled graph', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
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
          entityId: 201,
          uuid: 'p-201',
          ident: ':user.property/custom-title',
          title: '自定义标题',
          type: 'default',
          cardinality: 'one',
          classes: [],
        },
        {
          entityId: 202,
          uuid: 'p-202',
          ident: ':plugin.property.logseq-folio/author',
          title: 'Author',
          type: 'node',
          cardinality: 'many',
          classes: [BUILTIN_CLASS_IDENTS.page, ':user.class/Person', ':user.class/Org'],
        },
      ],
    });

    const { controller, spies } = createFakeController({
      lifecycle: {
        status: 'enabled',
        graphKey: 'test-db',
        nextPollAt: null,
        lastReport: null,
      },
      graphKey: 'test-db',
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        enabled: true,
        autoSyncEnabled: true,
        readwiseAccessToken: 'rw_tok',
      },
      schemaCatalog: catalog,
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    expect(container.querySelector('.folio-footer-meta')?.textContent).toContain(
      '1 项待选新建节点默认 Tag',
    );

    const multiTrigger = container.querySelector('#folio-multiclass-select-author') as HTMLButtonElement;
    expect(multiTrigger).not.toBeNull();
    clickElement(multiTrigger);
    await flushUi();
    const personOpt = Array.from(container.querySelectorAll('.folio-ss-dropdown--narrow [role="option"]')).find(
      (el) => el.textContent?.includes(':user.class/Person'),
    ) as HTMLButtonElement;
    clickElement(personOpt);
    await flushUi();

    const saveBtn = container.querySelector('.folio-footer .folio-btn--primary') as HTMLButtonElement;
    expect(saveBtn.textContent).toBe('保存设置');
    clickElement(saveBtn);
    await flushUi();

    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(spies.saveConfig).toHaveBeenCalledTimes(1);
    expect(spies.saveConfig.mock.calls[0]?.[1]).toEqual({
      readwiseAccessToken: 'rw_tok',
      pollIntervalMinutes: 30,
    });
    expect(spies.saveConfig.mock.calls[0]?.[1]).not.toHaveProperty('autoSyncEnabled');

    const titleTrigger = container.querySelector('#folio-prop-select-title') as HTMLButtonElement;
    clickElement(titleTrigger);
    await flushUi();
    const customTitleOpt = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes(':user.property/custom-title'),
    ) as HTMLButtonElement;
    clickElement(customTitleOpt);
    await flushUi();

    clickElement(saveBtn);
    await flushUi();

    const dialog = container.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('确认修改 Schema 映射或启停状态？');
    expect(dialog?.textContent).toContain('本次变更仅影响后续同步与导入');
    expect(spies.saveConfig).toHaveBeenCalledTimes(1);

    const cancelBtn = Array.from(dialog!.querySelectorAll('button')).find(
      (b) => b.textContent === '取消',
    ) as HTMLButtonElement;
    clickElement(cancelBtn);
    await flushUi();
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(spies.saveConfig).toHaveBeenCalledTimes(1);

    clickElement(saveBtn);
    await flushUi();
    const confirmBtn = Array.from(
      container.querySelectorAll('[role="alertdialog"] button'),
    ).find((b) => b.textContent === '确认保存') as HTMLButtonElement;
    clickElement(confirmBtn);
    await flushUi();

    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(spies.saveConfig).toHaveBeenCalledTimes(2);
    expect(
      (spies.saveConfig.mock.calls[1]?.[0] as GraphSharedConfigV2).bindings.props.title,
    ).toEqual({
      enabled: true,
      target: { mode: 'existing', ident: ':user.property/custom-title' },
    });
  });

  it('dynamically shows 5B 新建节点默认 Tag sub-row with custom TagPicker (no native select) for 0 / 1 / >=2 business tags', async () => {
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
      lifecycle: {
        status: 'disabled',
        graphKey: 'test-db',
        reason: 'fresh_install',
        lastError: null,
      },
      graphKey: 'test-db',
      graphConfig: null,
      configPageUuid: null,
      localState: createDefaultGraphLocalState('fresh_init'),
      schemaCatalog: catalog,
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    expect(container.querySelectorAll('select').length).toBe(0);
    expect(container.querySelector('#folio-multiclass-select-author')).toBeNull();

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
    expect(container.querySelector('[data-slot="author"] .folio-sub-row')).toBeNull();

    await chooseProp(':user.property/author-one');
    expect(container.querySelector('#folio-multiclass-select-author')).toBeNull();
    const singleSubRow = container.querySelector('[data-slot="author"] .folio-sub-row');
    expect(singleSubRow).not.toBeNull();
    expect(singleSubRow?.textContent).toContain('新建节点默认 Tag');
    expect(singleSubRow?.querySelector('.folio-map-static-tag')?.textContent).toBe('#Person');

    await chooseProp(':user.property/author-multi');
    expect(container.querySelectorAll('select').length).toBe(0);
    const multiTrigger = container.querySelector(
      '#folio-multiclass-select-author',
    ) as HTMLButtonElement;
    expect(multiTrigger).not.toBeNull();
    expect(multiTrigger.textContent).toContain('选择默认 Tag');
    expect(container.querySelector('.folio-footer-meta')?.textContent).toContain(
      '1 项待选新建节点默认 Tag',
    );

    clickElement(multiTrigger);
    await flushUi();
    const narrowDropdown = container.querySelector('.folio-ss-dropdown--narrow');
    expect(narrowDropdown).not.toBeNull();
    expect(narrowDropdown?.textContent).toContain('#Person');
    expect(narrowDropdown?.textContent).toContain(':user.class/Person');
    expect(narrowDropdown?.textContent).toContain('#Organization');
    expect(narrowDropdown?.textContent).toContain(':user.class/Org');

    const personOpt = Array.from(narrowDropdown!.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes(':user.class/Person'),
    ) as HTMLButtonElement;
    clickElement(personOpt);
    await flushUi();
    expect(multiTrigger.textContent).toContain('#Person');
    expect(container.querySelector('.folio-footer-meta')?.textContent).toBe('');
  });

  it('toggles Tag/Property checkboxes, collapses right trigger and 5B sub-row while preserving target, and triggers confirm modal on enablement change', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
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

    const { controller, spies } = createFakeController({
      lifecycle: {
        status: 'enabled',
        graphKey: 'test-db',
        nextPollAt: null,
        lastReport: null,
      },
      graphKey: 'test-db',
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        enabled: true,
        readwiseAccessToken: 'rw_tok',
      },
      schemaCatalog: catalog,
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    const authorTrigger = container.querySelector('#folio-prop-select-author') as HTMLButtonElement;
    clickElement(authorTrigger);
    await flushUi();
    const multiOpt = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes(':user.property/author-multi'),
    ) as HTMLButtonElement;
    clickElement(multiOpt);
    await flushUi();

    const multiTrigger = container.querySelector('#folio-multiclass-select-author') as HTMLButtonElement;
    clickElement(multiTrigger);
    await flushUi();
    const personOpt = Array.from(container.querySelectorAll('.folio-ss-dropdown--narrow [role="option"]')).find(
      (el) => el.textContent?.includes(':user.class/Person'),
    ) as HTMLButtonElement;
    clickElement(personOpt);
    await flushUi();

    const authorRow = container.querySelector('[data-slot="author"]') as HTMLElement;
    const authorCb = authorRow.querySelector('.folio-cb') as HTMLButtonElement;
    clickElement(authorCb);
    await flushUi();

    expect(authorCb.getAttribute('aria-checked')).toBe('false');
    expect(authorRow.classList.contains('folio-flat-row--off')).toBe(true);
    expect(container.querySelector('#folio-prop-select-author')).toBeNull();
    expect(authorRow.querySelector('.folio-sub-row')).toBeNull();
    expect(authorRow.textContent).not.toContain('不同步');
    expect(authorRow.textContent).not.toContain('不附加');

    clickElement(authorCb);
    await flushUi();
    expect(authorCb.getAttribute('aria-checked')).toBe('true');
    expect(authorRow.classList.contains('folio-flat-row--off')).toBe(false);
    expect(container.querySelector('#folio-prop-select-author')?.textContent).toContain(
      '→ Author Multi',
    );
    expect(container.querySelector('#folio-multiclass-select-author')?.textContent).toContain(
      '#Person',
    );

    const highlightRow = container.querySelector('[data-slot="highlight"]') as HTMLElement;
    const highlightCb = highlightRow.querySelector('.folio-cb') as HTMLButtonElement;
    clickElement(highlightCb);
    await flushUi();
    expect(highlightCb.getAttribute('aria-checked')).toBe('false');
    expect(container.querySelector('#folio-tag-select-highlight')).toBeNull();

    const saveBtn = container.querySelector('.folio-footer .folio-btn--primary') as HTMLButtonElement;
    clickElement(saveBtn);
    await flushUi();

    const dialog = container.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    const confirmBtn = Array.from(dialog!.querySelectorAll('button')).find(
      (b) => b.textContent === '确认保存',
    ) as HTMLButtonElement;
    clickElement(confirmBtn);
    await flushUi();

    expect(spies.saveConfig).toHaveBeenCalledTimes(1);
    const savedNext = spies.saveConfig.mock.calls[0]?.[0] as GraphSharedConfigV2;
    expect(savedNext.bindings.tags.highlight).toEqual({
      enabled: false,
      target: { mode: 'default' },
    });
    expect(savedNext.bindings.props.author).toEqual({
      enabled: true,
      target: { mode: 'existing', ident: ':user.property/author-multi' },
    });
  });

  it('allows saving when all 3 Tags and all 11 Properties are disabled', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
    const { controller, spies } = createFakeController({
      lifecycle: {
        status: 'enabled',
        graphKey: 'test-db',
        nextPollAt: null,
        lastReport: null,
      },
      graphKey: 'test-db',
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        enabled: true,
        readwiseAccessToken: 'rw_tok',
      },
      schemaCatalog: makeCatalog(),
      lastReport: null,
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

    for (const cb of checkboxes) {
      expect(cb.getAttribute('aria-checked')).toBe('false');
    }

    const saveBtn = container.querySelector('.folio-footer .folio-btn--primary') as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    clickElement(saveBtn);
    await flushUi();

    const confirmBtn = Array.from(
      container.querySelectorAll('[role="alertdialog"] button'),
    ).find((b) => b.textContent === '确认保存') as HTMLButtonElement;
    expect(confirmBtn).toBeDefined();
    clickElement(confirmBtn);
    await flushUi();

    expect(spies.saveConfig).toHaveBeenCalledTimes(1);
    const savedNext = spies.saveConfig.mock.calls[0]?.[0] as GraphSharedConfigV2;
    for (const slot of PUBLIC_TAG_SLOTS) {
      expect(savedNext.bindings.tags[slot].enabled).toBe(false);
    }
    for (const slot of PUBLIC_PROP_SLOTS) {
      expect(savedNext.bindings.props[slot].enabled).toBe(false);
    }
  });

  it('supports decoupled lifecycle UI on 同步状态 with no footer and navigates to Readwise when token is missing', async () => {
    const container = createContainer();
    const { controller, spies, emit } = createFakeController({
      lifecycle: {
        status: 'disabled',
        graphKey: 'test-db',
        reason: 'fresh_install',
        lastError: null,
      },
      graphKey: 'test-db',
      graphConfig: null,
      configPageUuid: null,
      localState: createDefaultGraphLocalState('fresh_init'),
      schemaCatalog: makeCatalog(),
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'sync' }), container);
    await flushUi();

    expect(container.querySelector('.folio-footer')).toBeNull();
    expect(container.textContent).toContain('尚未初始化');

    const initBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '初始化',
    ) as HTMLButtonElement;
    expect(initBtn).toBeDefined();

    clickElement(initBtn);
    await flushUi();
    expect(spies.initializeAndEnable).not.toHaveBeenCalled();
    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('Readwise');
    expect(container.querySelector('#folio-readwise-token')).not.toBeNull();
    expect(container.querySelector('.folio-footer')).not.toBeNull();
    expect(container.textContent).toContain('Readwise Access Token');

    const tokenInput = container.querySelector('#folio-readwise-token') as HTMLInputElement;
    inputText(tokenInput, 'rw_new_token');
    await flushUi();

    const footerInitBtn = container.querySelector(
      '.folio-footer .folio-btn--primary',
    ) as HTMLButtonElement;
    expect(footerInitBtn.textContent).toBe('初始化');
    clickElement(footerInitBtn);
    await flushUi();

    expect(spies.initializeAndEnable).toHaveBeenCalledTimes(1);
    expect(spies.initializeAndEnable.mock.calls[0]?.[1]).toEqual({
      readwiseAccessToken: 'rw_new_token',
      pollIntervalMinutes: 30,
    });
    expect(spies.initializeAndEnable.mock.calls[0]?.[1]).not.toHaveProperty('autoSyncEnabled');
    expect(container.querySelector('.folio-footer')).toBeNull();

    const savedConfig = createDefaultGraphConfig('2026-12-06T00:00:00.000Z');
    emit({
      lifecycle: {
        status: 'enabled',
        graphKey: 'test-db',
        nextPollAt: null,
        lastReport: null,
      },
      graphKey: 'test-db',
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        enabled: true,
        autoSyncEnabled: false,
        readwiseAccessToken: 'rw_new_token',
      },
      schemaCatalog: makeCatalog(),
      lastReport: null,
    });
    await flushUi();

    expect(container.querySelector('.folio-footer')).toBeNull();
    expect(container.textContent).toContain('已初始化 · 自动同步未启用');
    const manualSyncBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '立即同步',
    ) as HTMLButtonElement;
    const enableAutoBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '启用自动同步',
    ) as HTMLButtonElement;
    expect(manualSyncBtn).toBeDefined();
    expect(enableAutoBtn).toBeDefined();

    clickElement(manualSyncBtn);
    await flushUi();
    expect(spies.triggerSync).toHaveBeenCalledWith('manual');

    clickElement(enableAutoBtn);
    await flushUi();
    expect(spies.enableAutoSync).toHaveBeenCalledTimes(1);

    emit({
      lifecycle: {
        status: 'enabled',
        graphKey: 'test-db',
        nextPollAt: '2026-12-06T12:30:00.000Z',
        lastReport: null,
      },
      graphKey: 'test-db',
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        enabled: true,
        autoSyncEnabled: true,
        readwiseAccessToken: 'rw_new_token',
      },
      schemaCatalog: makeCatalog(),
      lastReport: null,
    });
    await flushUi();

    expect(container.textContent).toContain('自动同步运行中');
    const disableAutoBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '停用自动同步',
    ) as HTMLButtonElement;
    expect(disableAutoBtn).toBeDefined();
    clickElement(disableAutoBtn);
    await flushUi();
    expect(spies.disableAutoSync).toHaveBeenCalledTimes(1);
  });

  it('renders active import banner and disables sync/auto-sync/save controls while lifecycle is importing', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-06T00:00:00.000Z');
    const { controller } = createFakeController({
      lifecycle: {
        status: 'importing',
        graphKey: 'test-db',
        activeImport: {
          importId: 'imp-1',
          remoteDocId: 'doc-1',
          title: 'Designing Data-Intensive Applications',
          phase: 'writing_graph',
          startedAt: '2026-12-06T10:00:00.000Z',
        },
        lastReport: null,
      },
      graphKey: 'test-db',
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        enabled: true,
        autoSyncEnabled: true,
        readwiseAccessToken: 'rw_tok',
      },
      schemaCatalog: makeCatalog(),
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'sync' }), container);
    await flushUi();

    expect(container.textContent).toContain('正在导入单篇文档');
    expect(container.textContent).toContain('Designing Data-Intensive Applications');
    expect(container.textContent).toContain('正在写入 Logseq DB 图谱');

    const manualSyncBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '立即同步',
    ) as HTMLButtonElement;
    const disableAutoBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '停用自动同步',
    ) as HTMLButtonElement;
    expect(manualSyncBtn.disabled).toBe(true);
    expect(disableAutoBtn.disabled).toBe(true);

    const readwiseNav = Array.from(container.querySelectorAll('.folio-nav-item')).find(
      (btn) => btn.textContent?.trim() === 'Readwise',
    ) as HTMLButtonElement;
    clickElement(readwiseNav);
    await flushUi();

    const saveBtn = container.querySelector('.folio-footer .folio-btn--primary') as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    expect(saveBtn.textContent).toBe('导入中...');

    const rebuildBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '建立本地缓存' || b.textContent === '重建本地缓存',
    ) as HTMLButtonElement;
    expect(rebuildBtn.disabled).toBe(true);
  });

  it('renders 排除纯 Feed 信息流 toggle on Readwise tab bound to admission.excludePureFeed and saves directly', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-06T00:00:00.000Z');
    const { controller, spies } = createFakeController({
      lifecycle: {
        status: 'enabled',
        graphKey: 'test-db',
        nextPollAt: null,
        lastReport: null,
      },
      graphKey: 'test-db',
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        enabled: true,
        readwiseAccessToken: 'rw_tok',
      },
      schemaCatalog: makeCatalog(),
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'readwise' }), container);
    await flushUi();

    const feedToggle = container.querySelector(
      'button[role="switch"][aria-label="排除纯 Feed 信息流"]',
    ) as HTMLButtonElement;
    expect(feedToggle).not.toBeNull();
    expect(feedToggle.getAttribute('aria-checked')).toBe('true');

    clickElement(feedToggle);
    await flushUi();
    expect(feedToggle.getAttribute('aria-checked')).toBe('false');

    const saveBtn = container.querySelector('.folio-footer .folio-btn--primary') as HTMLButtonElement;
    clickElement(saveBtn);
    await flushUi();

    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(spies.saveConfig).toHaveBeenCalledTimes(1);
    expect(spies.saveConfig.mock.calls[0]?.[0].sources.readwiseReader.admission.excludePureFeed).toBe(
      false,
    );
  });

  it('toggles includePureFeed, tracks dirty state, and persists sources.readwiseReader.importRules.includePureFeed on Save', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-06T00:00:00.000Z');
    const { controller, spies } = createFakeController({
      lifecycle: {
        status: 'enabled',
        graphKey: 'test-db',
        nextPollAt: null,
        lastReport: null,
      },
      graphKey: 'test-db',
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        enabled: true,
        readwiseAccessToken: 'rw_tok',
      },
      schemaCatalog: makeCatalog(),
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'readwise' }), container);
    await flushUi();

    const footer = container.querySelector('.folio-footer') as HTMLElement;
    expect(footer.getAttribute('data-dirty')).toBe('false');
    expect(container.textContent).not.toContain('有未保存更改');

    const importPureFeedToggle = container.querySelector(
      'button[role="switch"][aria-label="包含纯 Feed 信息流"]',
    ) as HTMLButtonElement;
    expect(importPureFeedToggle).not.toBeNull();
    expect(importPureFeedToggle.getAttribute('aria-checked')).toBe('false');

    clickElement(importPureFeedToggle);
    await flushUi();
    expect(importPureFeedToggle.getAttribute('aria-checked')).toBe('true');
    expect(footer.getAttribute('data-dirty')).toBe('true');
    expect(container.textContent).toContain('有未保存更改');

    clickElement(importPureFeedToggle);
    await flushUi();
    expect(footer.getAttribute('data-dirty')).toBe('false');
    expect(container.textContent).not.toContain('有未保存更改');

    clickElement(importPureFeedToggle);
    await flushUi();
    expect(footer.getAttribute('data-dirty')).toBe('true');

    const saveBtn = container.querySelector('.folio-footer .folio-btn--primary') as HTMLButtonElement;
    clickElement(saveBtn);
    await flushUi();

    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(spies.saveConfig).toHaveBeenCalledTimes(1);
    expect(
      spies.saveConfig.mock.calls[0]?.[0].sources.readwiseReader.importRules.includePureFeed,
    ).toBe(true);
  });

  it('displays local Catalog Cache status across empty/ready/rebuilding/scanning and gates 重建本地缓存 button', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-06T00:00:00.000Z');
    const baseEnabled = {
      lifecycle: {
        status: 'enabled' as const,
        graphKey: 'test-db',
        nextPollAt: null,
        lastReport: null,
      },
      graphKey: 'test-db',
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        enabled: true,
        readwiseAccessToken: 'rw_tok',
      },
      schemaCatalog: makeCatalog(),
      lastReport: null,
    };

    const { controller, spies, emit } = createFakeController({
      ...baseEnabled,
      catalog: {
        freshness: { kind: 'empty' },
        entries: [],
        includesPureFeed: false,
        lastSyncedAt: null,
      },
    });

    render(h(App, { controller, initialTab: 'readwise' }), container);
    await flushUi();

    expect(container.textContent).toContain('未建立');
    expect(container.textContent).not.toContain('已缓存 0 篇');
    expect(container.textContent).not.toContain('首次使用 /import from readwise');

    const findRebuildBtn = () =>
      Array.from(container.querySelectorAll('button')).find(
        (b) =>
          b.textContent === '建立本地缓存' ||
          b.textContent === '重建本地缓存' ||
          b.textContent === '重建中...',
      ) as HTMLButtonElement;

    const rebuildBtn = findRebuildBtn();
    expect(rebuildBtn).toBeDefined();
    expect(rebuildBtn.textContent).toBe('建立本地缓存');
    expect(rebuildBtn.disabled).toBe(false);

    clickElement(rebuildBtn);
    await flushUi();
    expect(spies.rebuildCatalogCache).toHaveBeenCalledTimes(1);

    emit({
      ...baseEnabled,
      catalog: {
        freshness: {
          kind: 'ready',
          completeness: 'complete',
          loadedCount: 3,
          lastSyncedAt: '2026-12-06T09:15:00.000Z',
          lastError: null,
        },
        entries: [makeCatalogEntry('d1'), makeCatalogEntry('d2'), makeCatalogEntry('d3')],
        includesPureFeed: true,
        lastSyncedAt: '2026-12-06T09:15:00.000Z',
      },
    });
    await flushUi();

    expect(container.textContent).toContain('已就绪');
    expect(container.textContent).toContain('3 篇');
    expect(container.textContent).toContain('包含纯 Feed');
    expect(findRebuildBtn().textContent).toBe('重建本地缓存');
    expect(findRebuildBtn().disabled).toBe(false);

    emit({
      ...baseEnabled,
      catalog: {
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
    });
    await flushUi();

    expect(container.textContent).toContain('正在重建...');
    expect(container.textContent).toContain('正在重建 Library 缓存...');
    expect(findRebuildBtn().disabled).toBe(true);
    expect(findRebuildBtn().textContent).toBe('重建中...');

    const activeScanStates: CatalogFreshnessState[] = [
      {
        kind: 'cold_phase1_library',
        loadedCount: 10,
        currentLocation: 'new',
        detail: { kind: 'catalog_fetching_location', location: 'new' },
      },
      {
        kind: 'cold_phase2_annotations',
        loadedCount: 15,
        detail: { kind: 'catalog_hydrating_annotations' },
      },
      {
        kind: 'cold_full_all',
        loadedCount: 25,
        detail: { kind: 'catalog_fetching_all' },
      },
      {
        kind: 'expanding_feed',
        loadedCount: 30,
        detail: { kind: 'catalog_expanding_feed' },
      },
    ];

    for (const freshness of activeScanStates) {
      emit({
        ...baseEnabled,
        catalog: {
          freshness,
          entries: [],
          includesPureFeed: false,
          lastSyncedAt: null,
        },
      });
      await flushUi();
      expect(container.textContent).toContain('正在拉取...');
      expect(findRebuildBtn().disabled).toBe(true);
    }

    emit({
      ...baseEnabled,
      lifecycle: {
        status: 'disabled',
        graphKey: 'test-db',
        reason: 'fresh_install',
        lastError: null,
      },
      catalog: {
        freshness: { kind: 'empty' },
        entries: [],
        includesPureFeed: false,
        lastSyncedAt: null,
      },
    });
    await flushUi();
    expect(findRebuildBtn().disabled).toBe(true);

    emit({
      ...baseEnabled,
      lifecycle: {
        status: 'syncing',
        graphKey: 'test-db',
        run: {
          runId: 'sync-1',
          trigger: 'manual',
          phase: 'fetching_remote',
          startedAt: '2026-12-06T09:00:00.000Z',
          processedDocs: 1,
          totalDocs: 5,
          cancellable: true,
        },
        lastReport: null,
      },
      catalog: {
        freshness: { kind: 'empty' },
        entries: [],
        includesPureFeed: false,
        lastSyncedAt: null,
      },
    });
    await flushUi();
    expect(findRebuildBtn().disabled).toBe(true);

    emit({
      ...baseEnabled,
      localState: {
        ...baseEnabled.localState,
        readwiseAccessToken: '',
      },
      catalog: {
        freshness: { kind: 'empty' },
        entries: [],
        includesPureFeed: false,
        lastSyncedAt: null,
      },
    });
    await flushUi();
    expect(findRebuildBtn().disabled).toBe(true);
  });

  it('renders titleSanitization inputs on Schema tab, allows empty string save without modal, and blocks raw / or #', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-06T00:00:00.000Z');
    const { controller, spies } = createFakeController({
      lifecycle: {
        status: 'enabled',
        graphKey: 'test-db',
        nextPollAt: null,
        lastReport: null,
      },
      graphKey: 'test-db',
      graphConfig: savedConfig,
      configPageUuid: 'cfg-1',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        enabled: true,
        readwiseAccessToken: 'rw_tok',
      },
      schemaCatalog: makeCatalog(),
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    const slashInput = container.querySelector('#folio-slash-replacement') as HTMLInputElement;
    const hashInput = container.querySelector('#folio-hash-replacement') as HTMLInputElement;
    const saveBtn = container.querySelector('.folio-footer .folio-btn--primary') as HTMLButtonElement;

    expect(slashInput).not.toBeNull();
    expect(hashInput).not.toBeNull();
    expect(slashInput.value).toBe('／');
    expect(hashInput.value).toBe('＃');

    inputText(slashInput, '/');
    await flushUi();
    expect(saveBtn.disabled).toBe(true);
    expect(container.textContent).toContain('页面标题替代符不能包含 /、#、[、] 或换行符');

    inputText(slashInput, '');
    await flushUi();
    expect(saveBtn.disabled).toBe(false);

    inputText(hashInput, '#');
    await flushUi();
    expect(saveBtn.disabled).toBe(true);
    expect(container.textContent).toContain('页面标题替代符不能包含 /、#、[、] 或换行符');

    inputText(hashInput, '');
    await flushUi();
    expect(saveBtn.disabled).toBe(false);
    expect(container.textContent).not.toContain('页面标题替代符不能包含 /、#、[、] 或换行符');

    clickElement(saveBtn);
    await flushUi();

    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(spies.saveConfig).toHaveBeenCalledTimes(1);
    expect(spies.saveConfig.mock.calls[0]?.[0].titleSanitization).toEqual({
      slashReplacement: '',
      hashReplacement: '',
    });
  });

  it('shows invalid config warning, routes 前往配置 to Schema, and supports 确认并重新保存配置 recovery CTA', async () => {
    const container = createContainer();
    const { controller, spies } = createFakeController({
      lifecycle: {
        status: 'disabled',
        graphKey: 'test-db',
        reason: 'invalid_config',
        lastError: {
          code: 'INVALID_GRAPH_CONFIG',
          descriptor: { kind: 'config_malformed' },
          recoverable: true,
          occurredAt: '2026-12-05T00:00:00.000Z',
        },
      },
      graphKey: 'test-db',
      graphConfig: null,
      configPageUuid: 'cfg-invalid-uuid',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        readwiseAccessToken: 'rw_saved_token',
      },
      schemaCatalog: makeCatalog(),
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'sync' }), container);
    await flushUi();

    expect(container.textContent).toContain('图谱共享配置异常');

    const goConfigBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '前往配置',
    ) as HTMLButtonElement;
    clickElement(goConfigBtn);
    await flushUi();
    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('Schema');

    const syncNav = Array.from(container.querySelectorAll('.folio-nav-item')).find(
      (b) => b.textContent?.trim() === '同步状态',
    ) as HTMLButtonElement;
    clickElement(syncNav);
    await flushUi();

    const cta = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('确认并重新保存配置'),
    ) as HTMLButtonElement;
    expect(cta).toBeDefined();
    expect(cta.disabled).toBe(false);

    clickElement(cta);
    await flushUi();

    expect(spies.initializeAndEnable).toHaveBeenCalledTimes(1);
    const callArgs = spies.initializeAndEnable.mock.calls[0];
    expect(callArgs?.[1]?.readwiseAccessToken).toBe('rw_saved_token');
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
      lifecycle: {
        status: 'disabled',
        graphKey: 'perf-db',
        reason: 'fresh_install',
        lastError: null,
      },
      graphKey: 'perf-db',
      graphConfig: null,
      configPageUuid: null,
      localState: createDefaultGraphLocalState('fresh_init'),
      schemaCatalog: makeCatalog({ tags, props }),
      lastReport: null,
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

  it('mounts host bridge integrations, syncs theme tokens/toolbar/refresh, and cleans up on dispose', async () => {
    const appRoot = document.createElement('div');
    appRoot.id = 'app';
    document.body.appendChild(appRoot);

    const visibleHandlers = new Set<(payload: { visible: boolean }) => void>();
    let themeModeHandler: ((payload: { mode: 'dark' | 'light' }) => void) | undefined;
    let themeChangedHandler: ((payload: Partial<{ name: string; mode: string }>) => void) | undefined;
    const offThemeModeSpy = vi.fn();
    const offThemeChangedSpy = vi.fn();

    let resolvedThemeVals: Record<string, string | undefined> = {
      '--ls-primary-background-color': '  #141416  ',
      '--ls-secondary-background-color': '#1c1c1f',
      '--ls-tertiary-background-color': '#27272a',
      '--ls-quaternary-background-color': '#323236',
      '--ls-border-color': '#2d2d31',
      '--ls-primary-text-color': '#f4f4f5',
      '--ls-secondary-text-color': '#a1a1aa',
      '--ls-link-text-color': '#60a5fa',
      '--ls-selection-background-color': 'rgba(96, 165, 250, 0.25)',
      '--ls-error-text-color': '#f87171',
      '--ls-font-family': '  "LXGW WenKai"  ',
      '--ct-code-font-family': '"JetBrains Mono"',
    };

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
        resolveThemeCssPropsVals: vi.fn(async () => resolvedThemeVals),
      },
      App: {
        registerCommandPalette: vi.fn(),
        registerUIItem: vi.fn(),
        getUserConfigs: vi.fn(async () => ({ preferredThemeMode: 'dark' })),
        onThemeModeChanged: vi.fn((cb: (payload: { mode: 'dark' | 'light' }) => void) => {
          themeModeHandler = cb;
          return offThemeModeSpy;
        }),
        onThemeChanged: vi.fn(
          (cb: (payload: Partial<{ name: string; mode: string }>) => void) => {
            themeChangedHandler = cb;
            return offThemeChangedSpy;
          },
        ),
      },
    } as unknown as ILSPluginUser;

    const initialLifecycle: PluginLifecycleState = {
      status: 'disabled',
      graphKey: 'bridge-db',
      reason: 'fresh_install',
      lastError: null,
    };

    const { controller, spies, emit } = createFakeController({
      lifecycle: initialLifecycle,
      graphKey: 'bridge-db',
      graphConfig: null,
      configPageUuid: null,
      localState: createDefaultGraphLocalState('fresh_init'),
      schemaCatalog: makeCatalog(),
      lastReport: null,
    });

    const dispose = mountPluginUI(mockSdk, controller);
    await flushUi();

    expect(mockSdk.provideModel).toHaveBeenCalledTimes(1);
    expect(mockSdk.App.registerUIItem).toHaveBeenCalledWith(
      'toolbar',
      expect.objectContaining({ key: 'logseq-folio-toolbar' }),
    );
    expect(mockSdk.App.registerCommandPalette).toHaveBeenCalledWith(
      { key: 'logseq-folio-open-panel', label: 'Logseq Folio: 打开面板' },
      expect.any(Function),
    );
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(mockSdk.setMainUIInlineStyle).toHaveBeenCalledWith({
      position: 'fixed',
      top: 0,
      left: 0,
      width: '100vw',
      height: '100vh',
      zIndex: 999,
      backgroundColor: 'transparent',
    });
    expect(mockSdk.showMainUI).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(mockSdk.UI.resolveThemeCssPropsVals).toHaveBeenCalledTimes(1);
    expect(document.documentElement.style.getPropertyValue('--folio-bg-page')).toBe('#141416');
    expect(document.documentElement.style.getPropertyValue('--folio-bg-input')).toBe('#141416');
    expect(document.documentElement.style.getPropertyValue('--folio-bg-sidebar')).toBe('#1c1c1f');
    expect(document.documentElement.style.getPropertyValue('--folio-bg-footer')).toBe('#1c1c1f');
    expect(document.documentElement.style.getPropertyValue('--folio-border')).toBe('#2d2d31');
    expect(document.documentElement.style.getPropertyValue('--folio-border-strong')).toBe('#2d2d31');
    expect(document.documentElement.style.getPropertyValue('--folio-fg')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--folio-fg-muted')).toBe('');
    expect(mockSdk.UI.resolveThemeCssPropsVals).toHaveBeenCalledWith(
      expect.arrayContaining([
        '--ls-font-family',
        '--ls-ui-font-family',
        '--font-sans',
        '--ls-code-font-family',
        '--ct-code-font-family',
        '--font-mono',
      ]),
    );
    expect(mockSdk.UI.resolveThemeCssPropsVals).toHaveBeenCalledWith(
      expect.not.arrayContaining(['--ls-primary-text-color', '--ls-secondary-text-color']),
    );
    expect(document.documentElement.style.getPropertyValue('--folio-font-sans')).toBe(
      '"LXGW WenKai", -apple-system, BlinkMacSystemFont, \'Segoe UI\', \'PingFang SC\', \'Microsoft YaHei\', sans-serif',
    );
    expect(document.documentElement.style.getPropertyValue('--folio-font-mono')).toBe(
      '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    );
    expect(document.documentElement.style.getPropertyValue('--folio-accent')).toBe('#60a5fa');
    expect(document.documentElement.style.getPropertyValue('--folio-mark-bg')).toBe(
      'rgba(96, 165, 250, 0.25)',
    );

    resolvedThemeVals = {
      '--ls-primary-background-color': '#ffffff',
      '--ls-secondary-background-color': '   ',
      '--ls-error-text-color': undefined,
      '--ls-font-family': 'inherit',
      '--ls-ui-font-family': '   ',
      '--font-sans': 'Inter',
      '--ls-code-font-family': 'unset',
      '--ct-code-font-family': 'none',
      '--font-mono': '; } body {}',
    };
    themeModeHandler?.({ mode: 'light' });
    await flushUi();
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(mockSdk.UI.resolveThemeCssPropsVals).toHaveBeenCalledTimes(2);
    expect(document.documentElement.style.getPropertyValue('--folio-bg-page')).toBe('#ffffff');
    expect(document.documentElement.style.getPropertyValue('--folio-bg-input')).toBe('#ffffff');
    expect(document.documentElement.style.getPropertyValue('--folio-bg-sidebar')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--folio-bg-footer')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--folio-danger-fg')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--folio-border-strong')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--folio-accent')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--folio-mark-bg')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--folio-font-sans')).toBe(
      "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif",
    );
    expect(document.documentElement.style.getPropertyValue('--folio-font-mono')).toBe('');

    resolvedThemeVals = {
      '--ls-primary-background-color': '#f5f2eb',
      '--ls-primary-text-color': '#2b2620',
      '--ls-font-family': 'Revert-Layer',
      '--ls-ui-font-family': 'NORMAL',
      '--font-sans': 'initial',
      '--ls-code-font-family': 'revert',
    };
    themeChangedHandler?.({ name: 'Sepia', mode: 'light' });
    await flushUi();
    expect(mockSdk.UI.resolveThemeCssPropsVals).toHaveBeenCalledTimes(3);
    expect(document.documentElement.style.getPropertyValue('--folio-bg-page')).toBe('#f5f2eb');
    expect(document.documentElement.style.getPropertyValue('--folio-fg')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--folio-font-sans')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--folio-font-mono')).toBe('');

    emit({
      ...spies.getSnapshot(),
      lifecycle: {
        status: 'enabled',
        graphKey: 'bridge-db',
        nextPollAt: null,
        lastReport: null,
      },
    });
    expect(mockSdk.App.registerUIItem).toHaveBeenLastCalledWith(
      'toolbar',
      expect.objectContaining({
        key: 'logseq-folio-toolbar',
        template: expect.stringContaining('logseq-folio-dot--enabled'),
      }),
    );

    expect(appRoot.innerHTML).toBe('');

    const modelArg = (mockSdk.provideModel as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      openFolioPanel: () => void;
    };
    modelArg.openFolioPanel();
    await flushUi();
    expect(spies.openSettingsPanel).toHaveBeenCalledWith('sync');
    expect(mockSdk.showMainUI).toHaveBeenCalledWith({ autoFocus: true });
    expect(spies.refreshSchemaCatalog).toHaveBeenCalledTimes(1);
    expect(appRoot.querySelector('.folio-shell')).not.toBeNull();

    for (const cb of visibleHandlers) {
      cb({ visible: true });
    }
    await flushUi();
    expect(mockSdk.UI.resolveThemeCssPropsVals).toHaveBeenCalledTimes(5);
    expect(spies.refreshLocale).toHaveBeenCalledTimes(1);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await flushUi();
    expect(spies.closeUiSurface).toHaveBeenCalledTimes(1);
    expect(mockSdk.hideMainUI).toHaveBeenLastCalledWith();
    expect(appRoot.innerHTML).toBe('');

    await spies.openImportPicker();
    await flushUi();
    expect(mockSdk.showMainUI).toHaveBeenCalledTimes(2);
    expect(spies.refreshSchemaCatalog).toHaveBeenCalledTimes(1);
    expect(appRoot.querySelector('.folio-picker')).not.toBeNull();
    const pickerInput = appRoot.querySelector<HTMLInputElement>('.folio-picker-input')!;
    expect(document.activeElement).toBe(pickerInput);
    pickerInput.blur();
    expect(document.activeElement).not.toBe(pickerInput);
    for (const cb of visibleHandlers) {
      cb({ visible: true });
    }
    await flushUi();
    expect(document.activeElement).toBe(pickerInput);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await flushUi();
    expect(mockSdk.hideMainUI).toHaveBeenLastCalledWith({ restoreEditingCursor: true });
    expect(appRoot.innerHTML).toBe('');

    await spies.openImportPicker();
    await flushUi();
    spies.openSettingsPanel('readwise');
    await flushUi();
    expect(spies.refreshSchemaCatalog).toHaveBeenCalledTimes(2);
    expect(appRoot.querySelector('.folio-pane-title')?.textContent).toBe('Readwise');

    for (const cb of visibleHandlers) {
      cb({ visible: false });
    }
    await flushUi();
    expect(spies.getSnapshot().uiSurface).toEqual({ kind: 'closed' });

    emit({
      ...spies.getSnapshot(),
      lifecycle: {
        status: 'importing',
        graphKey: 'bridge-db',
        activeImport: {
          importId: 'imp-badge-1',
          remoteDocId: 'doc-1',
          title: 'Badge Doc',
          phase: 'writing_graph',
          startedAt: '2026-12-07T00:00:00.000Z',
        },
        lastReport: null,
      },
    });
    expect(mockSdk.App.registerUIItem).toHaveBeenLastCalledWith(
      'toolbar',
      expect.objectContaining({
        key: 'logseq-folio-toolbar',
        template: expect.stringContaining('logseq-folio-dot--syncing'),
      }),
    );

    dispose();
    expect(offThemeModeSpy).toHaveBeenCalledTimes(1);
    expect(offThemeChangedSpy).toHaveBeenCalledTimes(1);
    expect(mockSdk.off).toHaveBeenCalledWith('ui:visible:changed', expect.any(Function));
    expect(appRoot.innerHTML).toBe('');
  });

  it('renders English UI copy across Sync Status, Readwise, and Schema tabs', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-06T00:00:00.000Z');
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
          entityId: 201,
          uuid: 'p-201',
          ident: ':user.property/wrong-type',
          title: 'Wrong Type Prop',
          type: 'url',
          cardinality: 'one',
          classes: [],
        },
        {
          entityId: 202,
          uuid: 'p-202',
          ident: ':user.property/wrong-card',
          title: 'Wrong Card Prop',
          type: 'node',
          cardinality: 'one',
          classes: [],
        },
        {
          entityId: 203,
          uuid: 'p-203',
          ident: ':plugin.property.logseq-folio/author',
          title: 'Author',
          type: 'node',
          cardinality: 'many',
          classes: [BUILTIN_CLASS_IDENTS.page, ':user.class/Person', ':user.class/Org'],
        },
      ],
    });

    const { controller, emit } = createFakeController({
      locale: 'en',
      lifecycle: {
        status: 'disabled',
        graphKey: 'logseq_db_en-test',
        reason: 'fresh_install',
        lastError: null,
      },
      graphKey: 'logseq_db_en-test',
      graphConfig: null,
      configPageUuid: null,
      localState: createDefaultGraphLocalState('fresh_init'),
      schemaCatalog: catalog,
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'sync' }), container);
    await flushUi();

    const navButtons = Array.from(container.querySelectorAll('.folio-nav-item'));
    expect(navButtons.map((btn) => btn.textContent?.trim())).toEqual([
      'Sync Status',
      'Readwise',
      'Schema',
    ]);
    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('Sync Status');
    expect(container.textContent).toContain('Not initialized');
    expect(container.textContent).toContain('Configure');
    expect(container.textContent).toContain('Initialize');

    emit({
      locale: 'en',
      lifecycle: {
        status: 'enabled',
        graphKey: 'logseq_db_en-test',
        nextPollAt: '2026-12-06T12:30:00.000Z',
        lastReport: {
          runId: 'sync-en-1',
          trigger: 'manual',
          status: 'success',
          startedAt: '2026-12-06T12:00:00.000Z',
          finishedAt: '2026-12-06T12:01:00.000Z',
          fullRescan: false,
          fetchedDocCount: 3,
          admittedDocCount: 2,
          createdPages: 1,
          updatedPages: 1,
          noOpDocs: 0,
          createdBlocks: 2,
          updatedBlocks: 0,
          totalWriteCalls: 5,
          warnings: [
            {
              code: 'INVALID_DATETIME_VALUE',
              slot: 'publishedDate',
              value: 'bad-date',
            },
          ],
          docErrors: [],
          fatalError: null,
        },
      },
      graphKey: 'logseq_db_en-test',
      graphConfig: savedConfig,
      configPageUuid: 'cfg-en',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        enabled: true,
        autoSyncEnabled: true,
        readwiseAccessToken: 'rw_en_tok',
      },
      schemaCatalog: catalog,
      lastReport: {
        runId: 'sync-en-1',
        trigger: 'manual',
        status: 'success',
        startedAt: '2026-12-06T12:00:00.000Z',
        finishedAt: '2026-12-06T12:01:00.000Z',
        fullRescan: false,
        fetchedDocCount: 3,
        admittedDocCount: 2,
        createdPages: 1,
        updatedPages: 1,
        noOpDocs: 0,
        createdBlocks: 2,
        updatedBlocks: 0,
        totalWriteCalls: 5,
        warnings: [
          {
            code: 'INVALID_DATETIME_VALUE',
            slot: 'publishedDate',
            value: 'bad-date',
          },
        ],
        docErrors: [],
        fatalError: null,
      },
    });
    await flushUi();

    expect(container.textContent).toContain('Auto-sync active');
    expect(container.textContent).toContain('Pause Auto-Sync');
    expect(container.textContent).toContain('Sync Now');
    expect(container.textContent).toContain('1 created, 1 updated');
    expect(container.textContent).toContain('Warnings (1)');
    expect(container.textContent).toContain('Invalid datetime value "bad-date" for slot "publishedDate"');

    clickElement(navButtons[1]!);
    await flushUi();

    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('Readwise');
    expect(
      Array.from(container.querySelectorAll('.folio-group-title')).map((el) =>
        el.textContent?.trim(),
      ),
    ).toEqual(['Connection', 'Sync Settings', 'Import Settings']);
    expect(
      container.querySelector('button[role="switch"][aria-label="Exclude pure Feed items"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[role="switch"][aria-label="Include pure Feed items"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Local Catalog Cache');
    expect(container.textContent).toContain('Not built');
    expect(container.textContent).toContain('Build Local Cache');

    clickElement(navButtons[2]!);
    await flushUi();

    expect(container.querySelector('.folio-pane-title')?.textContent).toBe('Schema');
    expect(
      Array.from(container.querySelectorAll('.folio-group-title')).map((el) =>
        el.textContent?.trim(),
      ),
    ).toEqual([
      'Title Sanitization',
      'Reference Page',
      'Document Note Block',
      'Highlight Block',
    ]);
    expect(container.querySelector('.folio-pane-header-right')?.textContent).toContain(
      'Refresh Schema',
    );
    expect(container.querySelector('#folio-slash-replacement')?.getAttribute('placeholder')).toBe(
      'Omit',
    );
    expect(container.textContent).toContain('#Reference');
    expect(container.textContent).toContain('#DocumentNote');
    expect(container.textContent).toContain('#Highlight');
    expect(container.textContent).toContain('Default tag for new nodes');
    expect(container.textContent).toContain('1 default new-node tag pending');

    const authorTrigger = container.querySelector('#folio-prop-select-author') as HTMLButtonElement;
    expect(authorTrigger.textContent).toContain('Default');
    clickElement(authorTrigger);
    await flushUi();

    const reasonEls = Array.from(container.querySelectorAll('.folio-ss-reason')).filter(
      (el) => el.getAttribute('title') !== null,
    );
    expect(reasonEls.length).toBe(2);
    expect(reasonEls.some((el) => el.textContent?.includes('Type: need node (got url)'))).toBe(true);
    expect(reasonEls.some((el) => el.textContent?.includes('Card.: need many (got one)'))).toBe(
      true,
    );
    expect(reasonEls[0]?.getAttribute('title')).toBe(reasonEls[0]?.textContent);
  });

  it('SearchSelect matches both default and 默认 queries in both en and zh-CN', async () => {
    const container = createContainer();
    const { controller, emit } = createFakeController({
      locale: 'en',
      lifecycle: {
        status: 'disabled',
        graphKey: 'ss-bilingual-db',
        reason: 'fresh_install',
        lastError: null,
      },
      graphKey: 'ss-bilingual-db',
      graphConfig: null,
      configPageUuid: null,
      localState: createDefaultGraphLocalState('fresh_init'),
      schemaCatalog: makeCatalog(),
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'schema' }), container);
    await flushUi();

    const trigger = container.querySelector('#folio-prop-select-author') as HTMLButtonElement;
    clickElement(trigger);
    await flushUi();

    const enInput = container.querySelector(
      'input[aria-label="Search Property slot Author (author)"]',
    ) as HTMLInputElement;
    expect(enInput).not.toBeNull();

    inputText(enInput, 'default');
    await flushUi();
    expect(container.querySelectorAll('[role="option"]').length).toBe(1);
    expect(container.querySelector('[role="option"]')?.textContent).toContain('Default · Author');

    inputText(enInput, '默认');
    await flushUi();
    expect(container.querySelectorAll('[role="option"]').length).toBe(1);
    expect(container.querySelector('[role="option"]')?.textContent).toContain('Default · Author');

    inputText(enInput, 'zzz-no-match');
    await flushUi();
    expect(container.querySelectorAll('[role="option"]').length).toBe(0);
    expect(container.querySelector('.folio-ss-empty')?.textContent).toBe('No matching items');

    emit({
      ...controller.getSnapshot(),
      locale: 'zh-CN',
    });
    await flushUi();

    const zhInput = container.querySelector(
      'input[aria-label="搜索 属性槽位 Author (author)"]',
    ) as HTMLInputElement;
    expect(zhInput).not.toBeNull();

    inputText(zhInput, 'default');
    await flushUi();
    expect(container.querySelectorAll('[role="option"]').length).toBe(1);
    expect(container.querySelector('[role="option"]')?.textContent).toContain('默认 · Author');

    inputText(zhInput, '默认');
    await flushUi();
    expect(container.querySelectorAll('[role="option"]').length).toBe(1);
    expect(container.querySelector('[role="option"]')?.textContent).toContain('默认 · Author');

    inputText(zhInput, 'zzz-no-match');
    await flushUi();
    expect(container.querySelector('.folio-ss-empty')?.textContent).toBe('未找到匹配项');
  });

  it('updates panel UI, lastReport/lastError, ActionFeedback, toolbar tooltip, document.lang, and command palette live on locale switch', async () => {
    const appRoot = document.createElement('div');
    appRoot.id = 'app';
    document.body.appendChild(appRoot);

    const visibleHandlers = new Set<(payload: { visible: boolean }) => void>();
    const unregisterOpenPanelInitial = vi.fn();
    const unregisterOpenPanelZh = vi.fn();
    const unregisterOpenPanelEn2 = vi.fn();
    const unregisterSyncNowInitial = vi.fn();
    const unregisterSyncNowZh = vi.fn();
    const unregisterSyncNowEn2 = vi.fn();

    let openPanelCalls = 0;
    let syncNowCalls = 0;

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
        resolveThemeCssPropsVals: vi.fn(async () => ({})),
      },
      App: {
        registerCommandPalette: vi.fn((opts: { key: string }) => {
          if (opts.key === 'logseq-folio-open-panel') {
            openPanelCalls += 1;
            if (openPanelCalls === 1) return unregisterOpenPanelInitial;
            if (openPanelCalls === 2) return unregisterOpenPanelZh;
            return unregisterOpenPanelEn2;
          }
          if (opts.key === 'logseq-folio-sync-now') {
            syncNowCalls += 1;
            if (syncNowCalls === 1) return unregisterSyncNowInitial;
            if (syncNowCalls === 2) return unregisterSyncNowZh;
            return unregisterSyncNowEn2;
          }
          return false;
        }),
        registerUIItem: vi.fn(),
        getUserConfigs: vi.fn(async () => ({ preferredThemeMode: 'light' })),
      },
    } as unknown as ILSPluginUser;

    const savedConfig = createDefaultGraphConfig('2026-12-06T00:00:00.000Z');
    const failedReport = {
      runId: 'sync-fail-1',
      trigger: 'manual' as const,
      status: 'failed' as const,
      startedAt: '2026-12-06T12:00:00.000Z',
      finishedAt: '2026-12-06T12:01:00.000Z',
      fullRescan: false,
      fetchedDocCount: 1,
      admittedDocCount: 1,
      createdPages: 0,
      updatedPages: 0,
      noOpDocs: 0,
      createdBlocks: 0,
      updatedBlocks: 0,
      totalWriteCalls: 0,
      warnings: [],
      docErrors: [],
      fatalError: {
        code: 'RATE_LIMITED',
        descriptor: { kind: 'rate_limited' as const },
        recoverable: true,
        occurredAt: '2026-12-06T12:01:00.000Z',
      },
    };

    const { controller, spies, emit } = createFakeController({
      locale: 'en',
      lifecycle: {
        status: 'enabled',
        graphKey: 'live-locale-db',
        nextPollAt: null,
        lastReport: failedReport,
      },
      graphKey: 'live-locale-db',
      graphConfig: savedConfig,
      configPageUuid: 'cfg-live',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        enabled: true,
        readwiseAccessToken: 'rw_live_tok',
      },
      schemaCatalog: makeCatalog(),
      lastReport: failedReport,
      uiSurface: { kind: 'panel', initialTab: 'sync' },
    });

    spies.refreshLocale.mockImplementation(async () => {
      emit({
        ...spies.getSnapshot(),
        locale: 'zh-CN',
      });
      return 'zh-CN';
    });

    const disposeUi = mountPluginUI(mockSdk, controller);
    const disposeSync = registerLocalizedCommandPalette(
      mockSdk,
      controller,
      'logseq-folio-sync-now',
      (loc) => (loc === 'zh-CN' ? 'Logseq Folio: 立即同步' : 'Logseq Folio: Sync Now'),
      vi.fn(),
    );
    await flushUi();

    expect(document.documentElement.lang).toBe('en');
    expect(mockSdk.App.registerCommandPalette).toHaveBeenCalledWith(
      { key: 'logseq-folio-open-panel', label: 'Logseq Folio: Open Panel' },
      expect.any(Function),
    );
    expect(mockSdk.App.registerCommandPalette).toHaveBeenCalledWith(
      { key: 'logseq-folio-sync-now', label: 'Logseq Folio: Sync Now' },
      expect.any(Function),
    );
    expect(getToolbarBadgeState(spies.getSnapshot().lifecycle, 'en').tooltip).toBe(
      'Logseq Folio: Last sync failed (click for details)',
    );
    expect(appRoot.textContent).toContain('Readwise API rate limit reached');

    const readwiseNav = Array.from(appRoot.querySelectorAll('.folio-nav-item')).find(
      (el) => el.textContent?.trim() === 'Readwise',
    ) as HTMLButtonElement;
    clickElement(readwiseNav);
    await flushUi();

    const saveBtn = appRoot.querySelector('.folio-footer .folio-btn--primary') as HTMLButtonElement;
    clickElement(saveBtn);
    await flushUi();
    expect(appRoot.textContent).toContain('Settings saved.');

    for (const cb of visibleHandlers) {
      cb({ visible: true });
    }
    await flushUi();

    expect(spies.refreshLocale).toHaveBeenCalledTimes(1);
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(appRoot.textContent).toContain('设置已保存。');
    expect(unregisterOpenPanelInitial).toHaveBeenCalledTimes(1);
    expect(unregisterSyncNowInitial).toHaveBeenCalledTimes(1);
    expect(mockSdk.App.registerCommandPalette).toHaveBeenCalledWith(
      { key: 'logseq-folio-open-panel', label: 'Logseq Folio: 打开面板' },
      expect.any(Function),
    );
    expect(mockSdk.App.registerCommandPalette).toHaveBeenCalledWith(
      { key: 'logseq-folio-sync-now', label: 'Logseq Folio: 立即同步' },
      expect.any(Function),
    );
    expect(mockSdk.App.registerUIItem).toHaveBeenLastCalledWith(
      'toolbar',
      expect.objectContaining({
        key: 'logseq-folio-toolbar',
        template: expect.stringContaining('上次同步失败'),
      }),
    );

    const syncNav = Array.from(appRoot.querySelectorAll('.folio-nav-item')).find(
      (el) => el.textContent?.trim() === '同步状态',
    ) as HTMLButtonElement;
    clickElement(syncNav);
    await flushUi();
    expect(appRoot.textContent).toContain('Readwise API 触发限流，稍后将自动重试');

    emit({
      ...spies.getSnapshot(),
      lifecycle: {
        status: 'disabled',
        graphKey: 'live-locale-db',
        reason: 'token_invalidated',
        lastError: {
          code: 'AUTH_401',
          descriptor: { kind: 'token_invalid' },
          recoverable: true,
          occurredAt: '2026-12-06T12:02:00.000Z',
        },
      },
      lastReport: null,
    });
    await flushUi();
    expect(appRoot.textContent).toContain('Readwise Access Token 无效或已过期');

    emit({
      ...spies.getSnapshot(),
      locale: 'en',
    });
    await flushUi();
    expect(appRoot.textContent).toContain('Readwise Access Token is invalid or expired');
    expect(unregisterOpenPanelZh).toHaveBeenCalledTimes(1);
    expect(unregisterSyncNowZh).toHaveBeenCalledTimes(1);

    disposeSync();
    disposeUi();
    expect(unregisterOpenPanelEn2).toHaveBeenCalledTimes(1);
    expect(unregisterSyncNowEn2).toHaveBeenCalledTimes(1);
  });

  it('applies host font variables and 13px root scale onto rendered buttons, inputs, and mono elements', async () => {
    const cssPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../src/ui/styles.css',
    );
    const cssText = readFileSync(cssPath, 'utf8');
    const styleEl = document.createElement('style');
    styleEl.textContent = cssText;
    document.head.appendChild(styleEl);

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
      lifecycle: {
        status: 'enabled',
        graphKey: 'font-test-db',
        nextPollAt: null,
        lastReport: null,
      },
      graphKey: 'font-test-db',
      graphConfig: createDefaultGraphConfig('2026-12-06T00:00:00.000Z'),
      configPageUuid: 'cfg-font',
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        enabled: true,
        readwiseAccessToken: 'rw_font_test',
      },
      schemaCatalog: makeCatalog({
        props: [
          {
            entityId: 1,
            uuid: 'p-1',
            ident: ':user.property/title',
            title: 'Title',
            type: 'default',
            cardinality: 'one',
            classes: [],
          },
        ],
      }),
      lastReport: null,
    });

    const dispose = mountPluginUI(mockSdk, controller);
    try {
      await flushUi();
      spies.openSettingsPanel('readwise');
      await flushUi();

      const button = appRoot.querySelector('button')!;
      const input = appRoot.querySelector('input')!;
      expect(button).not.toBeNull();
      expect(input).not.toBeNull();

      expect(getComputedStyle(appRoot).fontSize).toBe('14px');
      expect(getComputedStyle(appRoot).fontFamily).toContain('LXGW WenKai');
      expect(getComputedStyle(button).fontFamily).toContain('LXGW WenKai');
      expect(getComputedStyle(input).fontFamily).toContain('LXGW WenKai');

      const schemaTab = Array.from(appRoot.querySelectorAll('.folio-nav-item')).find((el) =>
        el.textContent?.includes('Schema'),
      ) as HTMLButtonElement;
      clickElement(schemaTab);
      await flushUi();

      const titleTrigger = appRoot.querySelector('#folio-prop-select-title') as HTMLButtonElement;
      clickElement(titleTrigger);
      await flushUi();

      const monoEl = appRoot.querySelector('.folio-mono');
      expect(monoEl).not.toBeNull();
      expect(getComputedStyle(monoEl!).fontFamily).toContain('JetBrains Mono');

      await spies.openImportPicker();
      await flushUi();
      const kbdEl = appRoot.querySelector('.folio-picker-kbd');
      expect(kbdEl).not.toBeNull();
      expect(getComputedStyle(kbdEl!).fontFamily).toContain('JetBrains Mono');
    } finally {
      dispose();
      styleEl.remove();
    }
  });
});
