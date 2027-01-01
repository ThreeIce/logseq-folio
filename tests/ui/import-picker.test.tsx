// @vitest-environment happy-dom
import { h, render } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  CatalogEntry,
  CatalogFreshnessState,
  CatalogSnapshotView,
} from '../../src/catalog/types';
import { createDefaultGraphConfig } from '../../src/config/graph-config';
import { createDefaultGraphLocalState } from '../../src/config/local-config';
import type {
  DuplicateAnchorConflict,
  GraphLifecycleState,
  ReferencePageIdentity,
  SourceId,
  SourceLifecycleState,
} from '../../src/domain/types';
import type { SupportedLocale } from '../../src/i18n/locale';
import type {
  ConfirmImportResult,
  ControllerListener,
  ControllerSnapshot,
  FolioController,
} from '../../src/runtime/folio-controller';
import { ImportPicker } from '../../src/ui/ImportPicker';

function flushUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeEntry(
  overrides: Partial<CatalogEntry> & { readonly remoteDocId: string },
): CatalogEntry {
  const updatedAt = overrides.updatedAt ?? '2026-12-07T09:00:00.000Z';
  return {
    title: `Title ${overrides.remoteDocId}`,
    authors: [],
    publication: null,
    sourceUrl: null,
    readerUrl: null,
    tags: [],
    category: 'article',
    location: 'later',
    hasHighlight: false,
    hasDocumentNote: false,
    savedAt: updatedAt,
    updatedAt,
    sortTimestampMs: Date.parse(updatedAt),
    ...overrides,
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

function createFakePickerController(options: {
  readonly sourceId?: SourceId;
  readonly locale?: SupportedLocale;
  readonly entries?: readonly CatalogEntry[];
  readonly freshness?: CatalogFreshnessState;
  readonly graph?: GraphLifecycleState;
  readonly sources?: Partial<Record<SourceId, SourceLifecycleState>>;
  readonly localPages?: ReadonlyMap<string, ReferencePageIdentity>;
  readonly loadLocalAnchoredReferences?: (
    sourceId: SourceId,
  ) => Promise<ReadonlyMap<string, ReferencePageIdentity>>;
  readonly confirmImport?: (
    sourceId: SourceId,
    remoteDocId: string,
    titleHint?: string,
  ) => Promise<ConfirmImportResult>;
}) {
  const activeSourceId: SourceId = options.sourceId ?? 'readwise-reader';
  const listeners = new Set<ControllerListener>();
  const defaultLocal = createDefaultGraphLocalState();
  const activeCatalog: CatalogSnapshotView = {
    freshness: options.freshness ?? {
      kind: 'ready',
      completeness: 'complete',
      loadedCount: (options.entries ?? []).length,
      lastSyncedAt: '2026-12-07T10:00:00.000Z',
      lastError: null,
    },
    entries: options.entries ?? [],
    includesPureFeed: false,
    lastSyncedAt: '2026-12-07T10:00:00.000Z',
  };

  let snapshot: ControllerSnapshot = {
    graph: options.graph ?? {
      status: 'ready',
      graphKey: 'logseq_db_picker_test',
      configPageUuid: 'cfg-picker-1',
    },
    sources: {
      'readwise-reader': options.sources?.['readwise-reader'] ?? {
        status: 'idle',
        nextPollAt: null,
        lastReport: null,
      },
      zotero: options.sources?.zotero ?? {
        status: 'idle',
        nextPollAt: null,
        lastReport: null,
      },
    },
    locale: options.locale ?? 'zh-CN',
    graphConfig: createDefaultGraphConfig('2026-12-07T00:00:00.000Z'),
    configPageUuid: 'cfg-picker-1',
    localState: {
      sources: {
        'readwise-reader': {
          ...defaultLocal.sources['readwise-reader'],
          enabled: true,
          accessToken: 'rw_tok',
        },
        zotero: {
          ...defaultLocal.sources.zotero,
          enabled: true,
          apiKey: 'zt_key',
        },
      },
    },
    schemaCatalog: { propertiesByIdent: new Map(), tagsByIdent: new Map() },
    sourceSchemaReadiness: {
      'readwise-reader': { status: 'ready', warnings: [] },
      zotero: { status: 'ready', warnings: [] },
    },
    catalogs: {
      'readwise-reader': activeSourceId === 'readwise-reader' ? activeCatalog : makeEmptyCatalog(),
      zotero: activeSourceId === 'zotero' ? activeCatalog : makeEmptyCatalog(),
    },
    uiSurface: { kind: 'import_picker', sourceId: activeSourceId, editorContext: null },
    activeMainOp: null,
    zoteroMigration: { status: 'idle', progress: null, lastReport: null },
    legacySchemaCleanup: { status: 'idle', lastReport: null },
  };

  const emit = (patch: Partial<ControllerSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) {
      listener(snapshot);
    }
  };

  const spies = {
    getSnapshot: vi.fn(() => snapshot),
    subscribe: vi.fn((listener: ControllerListener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    loadLocalAnchoredReferences: vi.fn(
      options.loadLocalAnchoredReferences ??
        (async () => options.localPages ?? new Map<string, ReferencePageIdentity>()),
    ),
    confirmImport: vi.fn(
      options.confirmImport ??
        (async (_sourceId: SourceId, remoteDocId: string) => ({
          ok: true as const,
          remoteDocId,
          page: { entityId: 10, uuid: `uuid-${remoteDocId}`, title: `Page ${remoteDocId}` },
          action: 'created' as const,
          insertOutcome: {
            ok: true as const,
            insertedText: `[[uuid-${remoteDocId}]]`,
            method: 'cursor' as const,
          },
          warnings: [],
        })),
    ),
    closeUiSurface: vi.fn(() => {
      emit({ uiSurface: { kind: 'closed' } });
    }),
    openSettingsPanel: vi.fn(),
    refreshLocale: vi.fn(async () => snapshot.locale),
  };

  return {
    controller: spies as unknown as FolioController,
    spies,
    emit,
    getSnapshot: () => snapshot,
  };
}

function inputText(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function assertNoRefreshOrRetryButtons(container: HTMLElement): void {
  const buttons = Array.from(container.querySelectorAll('button'));
  for (const btn of buttons) {
    const label = `${btn.textContent ?? ''} ${btn.getAttribute('aria-label') ?? ''}`;
    expect(label).not.toMatch(/刷新|重试|refresh|retry/i);
  }
}

describe('ImportPicker (Variant A compact command palette)', () => {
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

  it('renders cached entries immediately at 0ms sorted by sortTimestampMs desc before local index resolves', async () => {
    let resolveLocalIndex!: (value: ReadonlyMap<string, ReferencePageIdentity>) => void;
    const localPromise = new Promise<ReadonlyMap<string, ReferencePageIdentity>>((resolve) => {
      resolveLocalIndex = resolve;
    });

    const entries = [
      makeEntry({
        remoteDocId: 'doc_old',
        title: 'Older Article',
        updatedAt: '2026-12-06T08:00:00.000Z',
      }),
      makeEntry({
        remoteDocId: 'doc_newest',
        title: 'Newest Article',
        updatedAt: '2026-12-07T09:50:00.000Z',
      }),
      makeEntry({
        remoteDocId: 'doc_mid',
        title: 'Middle Article',
        updatedAt: '2026-12-07T06:00:00.000Z',
      }),
    ];

    const { controller, spies } = createFakePickerController({
      entries,
      loadLocalAnchoredReferences: () => localPromise,
    });

    const container = createContainer();
    const nowMs = Date.parse('2026-12-07T10:00:00.000Z');
    render(
      h(ImportPicker, {
        controller,
        sourceId: 'readwise-reader',
        onOpenSettings: vi.fn(),
        now: () => nowMs,
      }),
      container,
    );

    expect(spies.loadLocalAnchoredReferences).toHaveBeenCalledWith('readwise-reader');
    const rowsBeforeLocal = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.folio-picker-row'),
    );
    expect(rowsBeforeLocal.map((r) => r.dataset.docId)).toEqual([
      'doc_newest',
      'doc_mid',
      'doc_old',
    ]);
    expect(container.querySelectorAll('.folio-picker-pill')).toHaveLength(0);

    await flushUi();
    expect(container.querySelectorAll('.folio-picker-pill')).toHaveLength(0);

    resolveLocalIndex(
      new Map([['doc_mid', { entityId: 42, uuid: 'u-mid', title: 'Middle Article' }]]),
    );
    await flushUi();
    await flushUi();

    const pillsAfterLocal = container.querySelectorAll('.folio-picker-pill');
    expect(pillsAfterLocal).toHaveLength(1);
    expect(pillsAfterLocal[0]?.textContent?.trim()).toBe('● 已导入');
  });

  it('filters by metadata (title, local renamed title, author, domain, tags, URL) with <mark> highlights and Variant A 2-line rows without highlight/note counts', async () => {
    const entries = [
      makeEntry({
        remoteDocId: 'doc_renamed',
        title: 'Designing Data-Intensive / Applications #1',
        authors: ['Martin Kleppmann'],
        publication: "O'Reilly",
        sourceUrl: 'https://dataintensive.net/book',
        readerUrl: 'https://read.readwise.io/read/ddia-99',
        tags: ['distributed-systems', 'databases'],
        hasHighlight: true,
        hasDocumentNote: true,
        updatedAt: '2026-12-07T09:55:00.000Z',
      }),
      makeEntry({
        remoteDocId: 'doc_same_name',
        title: 'Clean Code / Guide #2',
        authors: ['Robert C. Martin'],
        publication: null,
        sourceUrl: 'https://www.cleancoder.com/article',
        readerUrl: 'https://read.readwise.io/read/clean-2',
        tags: ['craft'],
        hasHighlight: true,
        hasDocumentNote: false,
        updatedAt: '2026-12-07T08:00:00.000Z',
      }),
      makeEntry({
        remoteDocId: 'doc_unimported',
        title: 'Rust Async Internals',
        authors: ['Jane Doe'],
        publication: null,
        sourceUrl: 'https://blog.rust-lang.org/async',
        readerUrl: 'https://read.readwise.io/read/rust-async',
        tags: ['rust'],
        category: 'rss',
        updatedAt: '2026-12-07T07:00:00.000Z',
      }),
    ];

    const localPages = new Map<string, ReferencePageIdentity>([
      ['doc_renamed', { entityId: 1, uuid: 'u-1', title: 'DDIA 我的读书笔记' }],
      ['doc_same_name', { entityId: 2, uuid: 'u-2', title: 'Clean Code ／ Guide ＃2' }],
    ]);

    const { controller } = createFakePickerController({ entries, localPages });
    const container = createContainer();
    const nowMs = Date.parse('2026-12-07T10:00:00.000Z');
    render(
      h(ImportPicker, {
        controller,
        sourceId: 'readwise-reader',
        onOpenSettings: vi.fn(),
        now: () => nowMs,
      }),
      container,
    );
    await flushUi();

    const rows = Array.from(container.querySelectorAll<HTMLButtonElement>('.folio-picker-row'));
    expect(rows).toHaveLength(3);

    const renamedRow = rows[0]!;
    expect(
      renamedRow.querySelector('.folio-picker-row-top .folio-picker-pill')?.textContent?.trim(),
    ).toBe('● 已导入');
    expect(
      renamedRow
        .querySelector('.folio-picker-row-bottom .folio-picker-action-hint')
        ?.textContent?.trim(),
    ).toBe('↵ 更新并引用');
    expect(renamedRow.querySelector('.folio-picker-meta')?.textContent).toContain(
      "Martin Kleppmann · O'Reilly · 5 分钟前",
    );
    expect(renamedRow.querySelector('.folio-picker-local-title')?.textContent).toContain(
      '本地: DDIA 我的读书笔记',
    );

    const sameNameRow = rows[1]!;
    expect(sameNameRow.querySelector('.folio-picker-pill')?.textContent?.trim()).toBe('● 已导入');
    expect(sameNameRow.querySelector('.folio-picker-local-title')).toBeNull();

    const unimportedRow = rows[2]!;
    expect(unimportedRow.querySelector('.folio-picker-pill')).toBeNull();
    expect(
      unimportedRow
        .querySelector('.folio-picker-row-bottom .folio-picker-action-hint')
        ?.textContent?.trim(),
    ).toBe('↵ 导入');

    const fullText = container.textContent ?? '';
    expect(fullText).not.toMatch(/高亮数|条高亮|笔记数|条笔记|\bhighlights?\b|\bnotes?\b/i);
    assertNoRefreshOrRetryButtons(container);

    const input = container.querySelector<HTMLInputElement>('.folio-picker-input')!;
    inputText(input, 'Intensive');
    await flushUi();
    expect(
      Array.from(container.querySelectorAll('mark.folio-picker-mark')).map((m) => m.textContent),
    ).toContain('Intensive');
    expect(container.querySelectorAll('.folio-picker-row')).toHaveLength(1);

    inputText(input, '读书笔记');
    await flushUi();
    expect(container.querySelector<HTMLButtonElement>('.folio-picker-row')?.dataset.docId).toBe(
      'doc_renamed',
    );
  });

  it('supports Phase 1 streaming immediate search, preserves query/focus/selection on Phase 2 update, and caps large catalogs at 100 DOM rows', async () => {
    const initialEntries = [
      makeEntry({
        remoteDocId: 'doc_a',
        title: 'Systems Architecture Alpha',
        updatedAt: '2026-12-07T09:50:00.000Z',
      }),
      makeEntry({
        remoteDocId: 'doc_b',
        title: 'Systems Architecture Beta',
        updatedAt: '2026-12-07T09:40:00.000Z',
      }),
    ];

    const { controller, emit, getSnapshot } = createFakePickerController({
      entries: initialEntries,
      freshness: {
        kind: 'cold_phase1_library',
        loadedCount: 2,
        currentLocation: 'later',
        detail: { kind: 'catalog_fetching_location', location: 'later' },
      },
    });

    const container = createContainer();
    render(
      h(ImportPicker, { controller, sourceId: 'readwise-reader', onOpenSettings: vi.fn() }),
      container,
    );
    await flushUi();

    expect(container.querySelector('.folio-picker-footer')?.textContent).toContain('已加载 2 篇');
    assertNoRefreshOrRetryButtons(container);

    const input = container.querySelector<HTMLInputElement>('.folio-picker-input')!;
    expect(document.activeElement).toBe(input);

    inputText(input, 'Systems');
    await flushUi();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await flushUi();
    expect(
      container.querySelector<HTMLButtonElement>('.folio-picker-row--active')?.dataset.docId,
    ).toBe('doc_b');

    emit({
      catalogs: {
        ...getSnapshot().catalogs,
        'readwise-reader': {
          ...getSnapshot().catalogs['readwise-reader'],
          freshness: {
            kind: 'cold_phase2_annotations',
            loadedCount: 3,
            detail: { kind: 'catalog_hydrating_annotations' },
          },
          entries: [
            makeEntry({
              remoteDocId: 'doc_feed_new',
              title: 'Systems Architecture Feed Annotated',
              updatedAt: '2026-12-07T09:59:00.000Z',
            }),
            ...initialEntries,
          ],
        },
      },
    });
    await flushUi();

    expect(input.value).toBe('Systems');
    expect(document.activeElement).toBe(input);
    expect(
      container.querySelector<HTMLButtonElement>('.folio-picker-row--active')?.dataset.docId,
    ).toBe('doc_b');
    expect(container.querySelector('.folio-picker-footer')?.textContent).toContain(
      '正在后台补全带批注的 Feed 文档',
    );

    emit({
      catalogs: {
        ...getSnapshot().catalogs,
        'readwise-reader': {
          ...getSnapshot().catalogs['readwise-reader'],
          freshness: { kind: 'refreshing_incremental', loadedCount: 140 },
          entries: Array.from({ length: 140 }, (_, i) =>
            makeEntry({
              remoteDocId: `bulk_${i}`,
              title: `Bulk Entry ${i}`,
              updatedAt: new Date(Date.parse('2026-12-07T00:00:00.000Z') + i * 1000).toISOString(),
            }),
          ),
        },
      },
    });
    inputText(input, '');
    await flushUi();

    expect(container.querySelectorAll('.folio-picker-row')).toHaveLength(100);
    expect(
      container.querySelector<HTMLButtonElement>('.folio-picker-row--active')?.dataset.docId,
    ).toBe('bulk_139');
    expect(container.querySelector('.folio-picker-footer')?.textContent).toContain(
      '正在后台增量更新目录',
    );
  });

  it('handles immediate Escape on mount, ArrowDown/ArrowUp/Enter navigation, preemption message when other source is syncing, and ignores Escape during active import', async () => {
    const entries = [
      makeEntry({ remoteDocId: 'doc_1', title: 'First Doc', updatedAt: '2026-12-07T09:50:00.000Z' }),
      makeEntry({ remoteDocId: 'doc_2', title: 'Second Doc', updatedAt: '2026-12-07T09:40:00.000Z' }),
    ];

    const quick = createFakePickerController({ entries });
    const c1 = createContainer();
    render(
      h(ImportPicker, {
        controller: quick.controller,
        sourceId: 'readwise-reader',
        onOpenSettings: vi.fn(),
      }),
      c1,
    );

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(quick.spies.closeUiSurface).toHaveBeenCalledTimes(1);
    render(null, c1);

    let resolveImport!: (res: ConfirmImportResult) => void;
    const importPromise = new Promise<ConfirmImportResult>((resolve) => {
      resolveImport = resolve;
    });

    const live = createFakePickerController({
      entries,
      sources: {
        zotero: {
          status: 'syncing',
          run: {
            runId: 'z-sync-1',
            trigger: 'poll',
            phase: 'fetching_remote',
            startedAt: '2026-12-07T10:00:00.000Z',
            processedDocs: 0,
            totalDocs: 2,
            cancellable: true,
          },
          lastReport: null,
        },
      },
      confirmImport: () => importPromise,
    });
    const c2 = createContainer();
    render(
      h(ImportPicker, {
        controller: live.controller,
        sourceId: 'readwise-reader',
        onOpenSettings: vi.fn(),
      }),
      c2,
    );
    await flushUi();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await flushUi();
    expect(
      c2.querySelector<HTMLButtonElement>('.folio-picker-row--active')?.dataset.docId,
    ).toBe('doc_2');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();

    expect(live.spies.confirmImport).toHaveBeenCalledWith('readwise-reader', 'doc_2', 'Second Doc');
    expect(c2.querySelector('.folio-picker-importing')?.textContent).toContain(
      '正在安全暂停后台同步...',
    );

    live.emit({
      sources: {
        ...live.getSnapshot().sources,
        'readwise-reader': {
          status: 'importing',
          activeImport: {
            importId: 'imp-1',
            remoteDocId: 'doc_2',
            title: 'Second Doc',
            phase: 'writing_graph',
            startedAt: '2026-12-07T10:00:00.000Z',
          },
          lastReport: null,
        },
      },
    });
    await flushUi();
    expect(c2.querySelector('.folio-picker-importing')?.textContent).toContain('正在写入图谱...');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(live.spies.closeUiSurface).not.toHaveBeenCalled();

    resolveImport({
      ok: true,
      remoteDocId: 'doc_2',
      page: { entityId: 99, uuid: 'u-2', title: 'Second Doc' },
      action: 'created',
      insertOutcome: { ok: true, insertedText: '[[u-2]]', method: 'cursor' },
      warnings: [],
    });
    await flushUi();
  });

  it('works with sourceId="zotero", uses Zotero copy/icons, searches DOI/ISBN/citationKey/collections, and routes errors to zotero/schema', async () => {
    const entries = [
      makeEntry({
        sourceId: 'zotero',
        remoteDocId: 'ZKEY1',
        title: 'Attention Is All You Need',
        authors: ['Ashish Vaswani'],
        publication: 'NeurIPS',
        category: 'journalArticle',
        doi: '10.48550/arXiv.1706.03762',
        citationKey: 'vaswani2017attention',
        collections: ['AI/Transformers'],
        updatedAt: '2026-12-07T09:50:00.000Z',
      }),
      makeEntry({
        sourceId: 'zotero',
        remoteDocId: 'ZKEY2',
        title: 'Deep Learning Book',
        authors: ['Ian Goodfellow'],
        category: 'book',
        isbn: '978-0262035613',
        updatedAt: '2026-12-07T09:40:00.000Z',
      }),
      makeEntry({
        sourceId: 'zotero',
        remoteDocId: 'ZKEY3',
        title: 'PhD Thesis on Compilers',
        category: 'thesis',
        updatedAt: '2026-12-07T09:30:00.000Z',
      }),
    ];

    const onOpenSettings = vi.fn();
    let mode: 'token_invalidated' | 'source_schema_invalid' | 'invalid_config' =
      'token_invalidated';
    const { controller, spies } = createFakePickerController({
      sourceId: 'zotero',
      entries,
      confirmImport: async () =>
        mode === 'token_invalidated'
          ? {
              ok: false,
              kind: 'token_invalidated',
              descriptor: { kind: 'zotero_key_invalid' },
              message: 'invalid',
            }
          : mode === 'source_schema_invalid'
            ? {
                ok: false,
                kind: 'source_schema_invalid',
                descriptor: {
                  kind: 'source_schema_invalid',
                  sourceId: 'zotero',
                  issues: [
                    {
                      code: 'MISSING_PROPERTY',
                      slot: 'zoteroUrl',
                      ident: ':plugin.property.logseq-folio/zotero-url',
                    },
                  ],
                },
                message: 'source schema invalid',
              }
            : {
                ok: false,
                kind: 'invalid_config',
                descriptor: { kind: 'config_malformed' },
                message: 'bad config',
              },
    });

    const container = createContainer();
    render(
      h(ImportPicker, { controller, sourceId: 'zotero', onOpenSettings }),
      container,
    );
    await flushUi();

    expect(spies.loadLocalAnchoredReferences).toHaveBeenCalledWith('zotero');
    expect(container.querySelector('.folio-picker')?.getAttribute('aria-label')).toBe(
      '从 Zotero 导入',
    );
    const input = container.querySelector<HTMLInputElement>('.folio-picker-input')!;
    expect(input.placeholder).toContain('DOI');
    expect(container.querySelectorAll('.folio-picker-row')).toHaveLength(3);
    expect(container.querySelectorAll('.folio-picker-icon')).toHaveLength(3);

    inputText(input, 'vaswani2017attention');
    await flushUi();
    expect(container.querySelectorAll('.folio-picker-row')).toHaveLength(1);
    expect(container.querySelector<HTMLButtonElement>('.folio-picker-row')?.dataset.docId).toBe(
      'ZKEY1',
    );

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();
    expect(spies.confirmImport).toHaveBeenCalledWith(
      'zotero',
      'ZKEY1',
      'Attention Is All You Need',
    );
    const zoteroSettingsBtn = Array.from(
      container.querySelectorAll('.folio-picker-alert-slot .folio-alert button'),
    ).find((b) => b.textContent?.includes('前往 Zotero 设置'));
    expect(zoteroSettingsBtn).toBeDefined();
    zoteroSettingsBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onOpenSettings).toHaveBeenCalledWith('zotero');

    mode = 'source_schema_invalid';
    inputText(input, 'PhD Thesis');
    await flushUi();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();
    const zoteroSchemaSettingsBtn = Array.from(
      container.querySelectorAll('.folio-picker-alert-slot .folio-alert button'),
    ).find((b) => b.textContent?.includes('前往 Zotero 设置'));
    expect(zoteroSchemaSettingsBtn).toBeDefined();
    zoteroSchemaSettingsBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onOpenSettings).toHaveBeenCalledWith('zotero');

    mode = 'invalid_config';
    inputText(input, 'Deep Learning');
    await flushUi();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();
    const schemaBtn = Array.from(
      container.querySelectorAll('.folio-picker-alert-slot .folio-alert button'),
    ).find((b) => b.textContent?.includes('前往 Schema'));
    expect(schemaBtn).toBeDefined();
    schemaBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onOpenSettings).toHaveBeenCalledWith('schema');
  });

  it('displays import_error for not_found and token_invalidated with settings shortcut and zero retry/refresh buttons', async () => {
    const entries = [
      makeEntry({
        remoteDocId: 'doc_gone',
        title: 'Deleted Article',
        updatedAt: '2026-12-07T09:50:00.000Z',
      }),
      makeEntry({
        remoteDocId: 'doc_auth',
        title: 'Auth Fail Article',
        updatedAt: '2026-12-07T09:40:00.000Z',
      }),
    ];

    const onOpenSettings = vi.fn();
    let mode: 'not_found' | 'token_invalidated' | 'source_schema_invalid' = 'not_found';
    const { controller } = createFakePickerController({
      entries,
      confirmImport: async () =>
        mode === 'not_found'
          ? {
              ok: false,
              kind: 'not_found',
              descriptor: { kind: 'import_not_found' },
              message: 'not found',
            }
          : mode === 'token_invalidated'
            ? {
                ok: false,
                kind: 'token_invalidated',
                descriptor: { kind: 'token_invalid' },
                message: 'invalid',
              }
            : {
                ok: false,
                kind: 'source_schema_invalid',
                descriptor: {
                  kind: 'source_schema_invalid',
                  sourceId: 'readwise-reader',
                  issues: [
                    {
                      code: 'MISSING_PROPERTY',
                      slot: 'readerUrl',
                      ident: ':plugin.property.logseq-folio/reader-url',
                    },
                  ],
                },
                message: 'source schema invalid',
              },
    });

    const container = createContainer();
    render(
      h(ImportPicker, { controller, sourceId: 'readwise-reader', onOpenSettings }),
      container,
    );
    await flushUi();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();

    const notFoundBanner = container.querySelector('.folio-picker-alert-slot .folio-alert');
    expect(notFoundBanner?.getAttribute('data-tone')).toBe('error');
    expect(notFoundBanner?.textContent).toContain('Deleted Article');
    expect(notFoundBanner?.textContent).toContain('已从本地目录缓存移除');
    assertNoRefreshOrRetryButtons(container);

    const input = container.querySelector<HTMLInputElement>('.folio-picker-input')!;
    inputText(input, 'Auth');
    await flushUi();
    expect(container.querySelector('.folio-picker-alert-slot')).toBeNull();

    mode = 'token_invalidated';
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();

    const authBanner = container.querySelector('.folio-picker-alert-slot .folio-alert');
    expect(authBanner?.getAttribute('data-tone')).toBe('error');
    expect(authBanner?.textContent).toContain('Readwise Access Token 无效或已过期');
    assertNoRefreshOrRetryButtons(container);

    const settingsBtn = Array.from(authBanner?.querySelectorAll('button') ?? []).find((b) =>
      b.textContent?.includes('前往 Readwise 设置'),
    );
    expect(settingsBtn).toBeDefined();
    settingsBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onOpenSettings).toHaveBeenCalledWith('readwise');

    mode = 'source_schema_invalid';
    inputText(input, 'Deleted');
    await flushUi();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();

    const schemaBanner = container.querySelector('.folio-picker-alert-slot .folio-alert');
    expect(schemaBanner?.getAttribute('data-tone')).toBe('error');
    const rwSchemaBtn = Array.from(schemaBanner?.querySelectorAll('button') ?? []).find((b) =>
      b.textContent?.includes('前往 Readwise 设置'),
    );
    expect(rwSchemaBtn).toBeDefined();
    rwSchemaBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onOpenSettings).toHaveBeenLastCalledWith('readwise');
  });

  it('re-focuses search input on focusToken increments and window focus, renders Variant A persistent footer and live import detail', async () => {
    const entries = [
      makeEntry({ remoteDocId: 'doc_1', title: 'Alpha Guide', updatedAt: '2026-12-07T09:50:00.000Z' }),
      makeEntry({ remoteDocId: 'doc_2', title: 'Beta Manual', updatedAt: '2026-12-07T09:40:00.000Z' }),
    ];

    let resolveImport!: (res: ConfirmImportResult) => void;
    const importPromise = new Promise<ConfirmImportResult>((resolve) => {
      resolveImport = resolve;
    });

    const { controller, emit, getSnapshot } = createFakePickerController({
      entries,
      confirmImport: () => importPromise,
    });

    const container = createContainer();
    render(
      h(ImportPicker, {
        controller,
        sourceId: 'readwise-reader',
        onOpenSettings: vi.fn(),
        focusToken: 1,
      }),
      container,
    );
    await flushUi();

    expect(container.querySelector('.folio-picker-header .folio-picker-kbd')).toBeNull();
    expect(container.querySelector('.folio-picker-clear')).toBeNull();

    const input = container.querySelector<HTMLInputElement>('.folio-picker-input')!;
    expect(document.activeElement).toBe(input);

    input.blur();
    render(
      h(ImportPicker, {
        controller,
        sourceId: 'readwise-reader',
        onOpenSettings: vi.fn(),
        focusToken: 2,
      }),
      container,
    );
    await flushUi();
    expect(document.activeElement).toBe(input);

    input.blur();
    window.dispatchEvent(new Event('focus'));
    expect(document.activeElement).toBe(input);

    inputText(input, 'Alpha');
    await flushUi();
    expect(container.querySelector('.folio-picker-footer')?.textContent).toContain('匹配 1 篇');
    container
      .querySelector<HTMLButtonElement>('.folio-picker-clear')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flushUi();
    expect(input.value).toBe('');
    expect(container.querySelector('.folio-picker-footer')?.textContent).toContain('共 2 篇');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();

    emit({
      sources: {
        ...getSnapshot().sources,
        'readwise-reader': {
          status: 'importing',
          activeImport: {
            importId: 'imp-detail-1',
            remoteDocId: 'doc_1',
            title: 'Alpha Guide',
            phase: 'fetching_doc',
            detail: {
              kind: 'wait_rate_limit',
              scope: { kind: 'category', category: 'highlight' },
              waitSeconds: 5,
            },
            startedAt: '2026-12-07T10:00:00.000Z',
          },
          lastReport: null,
        },
      },
    });
    await flushUi();
    expect(container.querySelector('.folio-picker-importing')?.textContent).toContain(
      'category=highlight 触发 429 限流，等待 5 秒后重试...',
    );

    resolveImport({
      ok: true,
      remoteDocId: 'doc_1',
      page: { entityId: 99, uuid: 'u-1', title: 'Alpha Guide' },
      action: 'created',
      insertOutcome: { ok: true, insertedText: '[[u-1]]', method: 'cursor' },
      warnings: [],
    });
    await flushUi();
  });

  it('renders English UI copy and reactively switches import_error and metadata on live locale change', async () => {
    const entries = [
      makeEntry({
        remoteDocId: 'doc_renamed',
        title: 'Designing Data-Intensive / Applications #1',
        authors: ['Martin Kleppmann'],
        publication: "O'Reilly",
        updatedAt: '2026-12-07T09:55:00.000Z',
      }),
    ];
    const localPages = new Map<string, ReferencePageIdentity>([
      ['doc_renamed', { entityId: 1, uuid: 'u-1', title: 'DDIA Notes' }],
    ]);

    const { controller, emit } = createFakePickerController({
      locale: 'en',
      entries,
      localPages,
      confirmImport: async () => ({
        ok: false,
        kind: 'token_invalidated',
        descriptor: { kind: 'token_invalid' },
        message: 'unused',
      }),
    });

    const container = createContainer();
    const nowMs = Date.parse('2026-12-07T10:00:00.000Z');
    render(
      h(ImportPicker, {
        controller,
        sourceId: 'readwise-reader',
        onOpenSettings: vi.fn(),
        now: () => nowMs,
      }),
      container,
    );
    await flushUi();

    expect(container.querySelector('.folio-picker')?.getAttribute('aria-label')).toBe(
      'Import from Readwise Reader',
    );
    const row = container.querySelector<HTMLButtonElement>('.folio-picker-row')!;
    expect(row.querySelector('.folio-picker-pill')?.textContent?.trim()).toBe('● Imported');
    expect(row.querySelector('.folio-picker-meta')?.textContent).toContain('5m ago');
    expect(row.querySelector('.folio-picker-local-title')?.textContent).toContain(
      'Local: DDIA Notes',
    );

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();
    expect(container.querySelector('.folio-picker-alert-slot .folio-alert')?.textContent).toContain(
      'Open Readwise Settings',
    );

    emit({ locale: 'zh-CN' });
    await flushUi();
    expect(container.querySelector('.folio-picker-alert-slot .folio-alert')?.textContent).toContain(
      'Readwise Access Token 无效或已过期',
    );
  });

  it('renders import_duplicate_page AlertNotice with C2 copy links, Click/Shift+Click forwarding, and dismiss action', async () => {
    const conflict: DuplicateAnchorConflict = {
      kind: 'page',
      sourceId: 'readwise-reader',
      key: 'readwise-reader:doc:dup-1',
      remoteDocId: 'dup-1',
      docTitle: 'Duplicate Notes',
      copies: [
        { entityId: 1, uuid: 'uuid-dup-1', title: 'Duplicate Notes', isPage: true },
        { entityId: 2, uuid: 'uuid-dup-2', title: 'Duplicate Notes', isPage: true },
        { entityId: 3, uuid: 'uuid-dup-3', title: 'Duplicate Notes (Copy)', isPage: true },
        { entityId: 4, uuid: 'uuid-dup-4', title: 'Duplicate Notes (Extra)', isPage: true },
      ],
    };

    const onOpenNodeRef = vi.fn();
    const { controller } = createFakePickerController({
      entries: [makeEntry({ remoteDocId: 'dup-1', title: 'Duplicate Notes' })],
      confirmImport: async () => ({
        ok: false,
        kind: 'duplicate_page',
        descriptor: { kind: 'import_duplicate_page', conflict },
        message: 'duplicate page',
      }),
    });

    const container = createContainer();
    render(
      h(ImportPicker, {
        controller,
        sourceId: 'readwise-reader',
        onOpenSettings: vi.fn(),
        onOpenNodeRef,
      }),
      container,
    );
    await flushUi();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();

    const alert = container.querySelector('.folio-picker-alert-slot .folio-alert');
    expect(alert?.getAttribute('data-tone')).toBe('error');
    expect(alert?.textContent).toContain('无法导入：图谱中存在 4 个重复页面');
    expect(container.querySelectorAll('.folio-node-link')).toHaveLength(3);

    const moreBtn = container.querySelector<HTMLButtonElement>('.folio-dup-more')!;
    expect(moreBtn.textContent).toContain('+1');
    moreBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flushUi();
    expect(container.querySelectorAll('.folio-node-link')).toHaveLength(4);

    const links = Array.from(container.querySelectorAll<HTMLButtonElement>('.folio-node-link'));
    links[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: false }));
    links[1]?.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    expect(onOpenNodeRef).toHaveBeenNthCalledWith(
      1,
      { uuid: 'uuid-dup-1', isPage: true, title: 'Duplicate Notes' },
      { shiftKey: false },
    );
    expect(onOpenNodeRef).toHaveBeenNthCalledWith(
      2,
      { uuid: 'uuid-dup-2', isPage: true, title: 'Duplicate Notes' },
      { shiftKey: true },
    );

    const dismissBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.folio-alert-right button'),
    ).find((btn) => btn.textContent?.includes('忽略'));
    expect(dismissBtn).toBeDefined();
    dismissBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flushUi();
    expect(container.querySelector('.folio-picker-alert-slot')).toBeNull();
  });
});
