// @vitest-environment happy-dom
import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { h, render } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultGraphConfig,
  type GraphSharedConfigV1,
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
  PluginController,
} from '../../src/runtime/controller';
import { App } from '../../src/ui/App';
import { mountPluginUI } from '../../src/ui/bridge';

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

function createFakeController(initial: ControllerSnapshot) {
  let snapshot = initial;
  const listeners = new Set<ControllerListener>();

  const emit = (next: ControllerSnapshot) => {
    snapshot = next;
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
    initializeAndEnable: vi.fn<PluginController['initializeAndEnable']>(
      async (draftConfig: GraphSharedConfigV1) => ({
        ok: true as const,
        config: draftConfig,
        configPageUuid: 'cfg-page-uuid',
      }),
    ),
    saveConfig: vi.fn(async (nextConfig: GraphSharedConfigV1) => ({
      ok: true as const,
      config: nextConfig,
      configPageUuid: 'cfg-page-uuid',
    })),
    disableForCurrentGraph: vi.fn(async () => undefined),
    triggerSync: vi.fn(async () => null),
    cancelSync: vi.fn(() => true),
  };

  return {
    controller: controller as unknown as PluginController,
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

function selectValue(select: HTMLSelectElement, value: string): void {
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('Preact Main UI & BindingsTab', () => {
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
    vi.restoreAllMocks();
  });

  it('renders all 5 Tag slots and 11 Property slots driven from TAG_SPECS / PROP_SPECS', async () => {
    const container = createContainer();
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
      schemaCatalog: makeCatalog(),
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'bindings' }), container);
    await flushUi();

    const tagRows = container.querySelectorAll('[data-slot-kind="tag"]');
    const propRows = container.querySelectorAll('[data-slot-kind="prop"]');

    expect(tagRows.length).toBe(PUBLIC_TAG_SLOTS.length);
    expect(tagRows.length).toBe(5);
    expect(propRows.length).toBe(PUBLIC_PROP_SLOTS.length);
    expect(propRows.length).toBe(11);

    for (const slot of PUBLIC_TAG_SLOTS) {
      expect(container.querySelector(`[data-slot-kind="tag"][data-slot="${slot}"]`)).not.toBeNull();
    }
    for (const slot of PUBLIC_PROP_SLOTS) {
      expect(container.querySelector(`[data-slot-kind="prop"][data-slot="${slot}"]`)).not.toBeNull();
    }
  });

  it('SearchSelect filters by display name and ident, displays live metadata, and disables incompatible properties', async () => {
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

    render(h(App, { controller, initialTab: 'bindings' }), container);
    await flushUi();

    const authorTrigger = container.querySelector('#folio-prop-select-author') as HTMLButtonElement;
    expect(authorTrigger).not.toBeNull();
    clickElement(authorTrigger);
    await flushUi();

    const searchInput = container.querySelector('input[aria-label="搜索 属性槽位 Author (author)"]') as HTMLInputElement;
    expect(searchInput).not.toBeNull();

    const incompatibleSingle = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes(':user.property/single-author'),
    ) as HTMLButtonElement;
    expect(incompatibleSingle).toBeDefined();
    expect(incompatibleSingle.disabled).toBe(true);
    expect(incompatibleSingle.getAttribute('aria-disabled')).toBe('true');
    expect(incompatibleSingle.textContent).toContain('node · one');
    expect(incompatibleSingle.textContent).toContain('基数不兼容');

    clickElement(incompatibleSingle);
    await flushUi();
    expect(authorTrigger.textContent).toContain('保持默认');

    inputText(searchInput, 'writer');
    await flushUi();
    const visibleOptions = container.querySelectorAll('[role="option"]');
    expect(visibleOptions.length).toBe(1);
    expect(visibleOptions[0]?.textContent).toContain('论文作者');
    expect(visibleOptions[0]?.textContent).toContain(':user.property/writer');
    expect(visibleOptions[0]?.textContent).toContain('node · many');

    clickElement(visibleOptions[0]!);
    await flushUi();
    expect(authorTrigger.textContent).toContain('论文作者');
    expect(authorTrigger.textContent).toContain(':user.property/writer');

    clickElement(authorTrigger);
    await flushUi();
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
    expect(authorTrigger.textContent).toContain(':user.property/writer');
  });

  it('locks bindings after enable and requires explicit no-migration confirmation to unlock', async () => {
    const container = createContainer();
    const savedConfig = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
    const catalog = makeCatalog({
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

    const { controller } = createFakeController({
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

    render(h(App, { controller, initialTab: 'bindings' }), container);
    await flushUi();

    const titleTrigger = container.querySelector('#folio-prop-select-title') as HTMLButtonElement;
    expect(titleTrigger.disabled).toBe(true);

    const unlockBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('解锁修改绑定'),
    );
    expect(unlockBtn).toBeDefined();
    clickElement(unlockBtn!);
    await flushUi();

    const dialog = container.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('不会自动迁移历史数据');
    expect(dialog?.textContent).toContain('不会删除');

    const cancelBtn = Array.from(dialog!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('取消'),
    );
    clickElement(cancelBtn!);
    await flushUi();
    expect(titleTrigger.disabled).toBe(true);

    const unlockBtnAgain = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('解锁修改绑定'),
    );
    clickElement(unlockBtnAgain!);
    await flushUi();

    const confirmBtn = Array.from(
      container.querySelectorAll('[role="alertdialog"] button'),
    ).find((b) => b.textContent?.includes('确认解锁'));
    clickElement(confirmBtn!);
    await flushUi();

    expect(titleTrigger.disabled).toBe(false);
  });

  it('keeps multi-class default tag selector editable when schema bindings are locked after enable', async () => {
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
          entityId: 304,
          uuid: 'p-304',
          ident: ':plugin.property.logseq-folio/author',
          title: '作者',
          type: 'node',
          cardinality: 'many',
          classes: [BUILTIN_CLASS_IDENTS.page, ':user.class/Person', ':user.class/Org'],
        },
      ],
    });

    const { controller } = createFakeController({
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

    render(h(App, { controller, initialTab: 'bindings' }), container);
    await flushUi();

    const authorTrigger = container.querySelector('#folio-prop-select-author') as HTMLButtonElement;
    expect(authorTrigger.disabled).toBe(true);

    const multiSelect = container.querySelector(
      '#folio-multiclass-select-author',
    ) as HTMLSelectElement;
    expect(multiSelect).not.toBeNull();
    expect(multiSelect.disabled).toBe(false);
  });

  it('dynamically shows 新建节点默认 Tag select only when bound node property has >= 2 business tags', async () => {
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

    render(h(App, { controller, initialTab: 'bindings' }), container);
    await flushUi();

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

    await chooseProp(':user.property/author-one');
    expect(container.querySelector('#folio-multiclass-select-author')).toBeNull();
    expect(container.textContent).toContain('自动附加唯一限定 Tag');
    expect(container.textContent).toContain('Person');

    await chooseProp(':user.property/author-multi');
    const multiSelect = container.querySelector('#folio-multiclass-select-author') as HTMLSelectElement;
    expect(multiSelect).not.toBeNull();
    const optionValues = Array.from(multiSelect.options).map((o) => o.value);
    expect(optionValues).toEqual(['', ':user.class/Person', ':user.class/Org']);

    selectValue(multiSelect, ':user.class/Person');
    await flushUi();
    expect(multiSelect.value).toBe(':user.class/Person');
  });

  it('shows missing config warning and 确认并重新保存配置 recovery CTA in config_page_missing state', async () => {
    const container = createContainer();
    const { controller, spies } = createFakeController({
      lifecycle: {
        status: 'disabled',
        graphKey: 'test-db',
        reason: 'config_page_missing',
        lastError: {
          code: 'CONFIG_PAGE_MISSING',
          message: 'Shared plugin configuration page is missing from this graph',
          recoverable: true,
          occurredAt: '2026-12-05T00:00:00.000Z',
        },
      },
      graphKey: 'test-db',
      graphConfig: null,
      configPageUuid: null,
      localState: {
        ...createDefaultGraphLocalState('fresh_init'),
        readwiseAccessToken: 'rw_saved_token',
        knownConfigPageUuid: 'old-uuid',
      },
      schemaCatalog: makeCatalog(),
      lastReport: null,
    });

    render(h(App, { controller, initialTab: 'sync' }), container);
    await flushUi();

    expect(container.textContent).toContain('图谱专属配置页缺失');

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

  it('renders 500 properties + 200 tags and filters within performance budget (<150ms render, <30ms filter)', async () => {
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
    render(h(App, { controller, initialTab: 'bindings' }), container);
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

  it('mounts host bridge integrations, syncs theme/toolbar/refresh, and cleans up on dispose', async () => {
    const appRoot = document.createElement('div');
    appRoot.id = 'app';
    document.body.appendChild(appRoot);

    const visibleHandlers = new Set<(payload: { visible: boolean }) => void>();
    let themeChangeHandler: ((payload: { mode: 'dark' | 'light' }) => void) | undefined;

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
      App: {
        registerCommandPalette: vi.fn(),
        registerUIItem: vi.fn(),
        getUserConfigs: vi.fn(async () => ({ preferredThemeMode: 'dark' })),
        onThemeModeChanged: vi.fn((cb: (payload: { mode: 'dark' | 'light' }) => void) => {
          themeChangeHandler = cb;
          return vi.fn();
        }),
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
      { key: 'logseq-folio-open-panel', label: 'Logseq Folio: Open Panel' },
      expect.any(Function),
    );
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

    themeChangeHandler?.({ mode: 'light' });
    expect(document.documentElement.dataset.theme).toBe('light');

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

    for (const cb of visibleHandlers) {
      cb({ visible: true });
    }
    await flushUi();
    expect(spies.refreshSchemaCatalog).toHaveBeenCalledTimes(1);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(mockSdk.hideMainUI).toHaveBeenCalledWith({ restoreEditingCursor: true });

    dispose();
    expect(appRoot.innerHTML).toBe('');
  });
});
