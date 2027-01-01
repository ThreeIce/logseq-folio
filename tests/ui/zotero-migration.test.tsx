// @vitest-environment happy-dom
import { h, render } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatalogSnapshotView } from '../../src/catalog/types';
import { createDefaultGraphConfig } from '../../src/config/graph-config';
import { createDefaultGraphLocalState } from '../../src/config/local-config';
import type {
  DuplicateAnchorConflict,
  GraphSchemaCatalog,
  SourceId,
  SourceLifecycleState,
} from '../../src/domain/types';
import type {
  LegacySchemaAuditResult,
  LegacySchemaCleanupReport,
} from '../../src/migration/legacy-schema-audit';
import type {
  MigrationPageFailure,
  MigrationPrescanResult,
  MigrationReport,
} from '../../src/migration/legacy-zotero-domain';
import type {
  ControllerListener,
  ControllerSnapshot,
  FolioController,
} from '../../src/runtime/folio-controller';
import { App } from '../../src/ui/App';
import { getToolbarBadgeState } from '../../src/ui/bridge';

function flushUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeEmptyCatalog(): CatalogSnapshotView {
  return {
    freshness: { kind: 'empty' },
    entries: [],
    includesPureFeed: false,
    lastSyncedAt: null,
  };
}

function makeEmptySchema(): GraphSchemaCatalog {
  return {
    propertiesByIdent: new Map(),
    tagsByIdent: new Map(),
  };
}

function makeSources(
  overrides?: Partial<Record<SourceId, SourceLifecycleState>>,
): Readonly<Record<SourceId, SourceLifecycleState>> {
  return {
    'readwise-reader': overrides?.['readwise-reader'] ?? {
      status: 'disconnected',
      reason: 'not_configured',
      lastError: null,
    },
    zotero: overrides?.zotero ?? {
      status: 'idle',
      nextPollAt: null,
      lastReport: null,
    },
  };
}

function makeSnapshot(overrides?: Partial<ControllerSnapshot>): ControllerSnapshot {
  const local = createDefaultGraphLocalState();
  return {
    graph: overrides?.graph ?? {
      status: 'ready',
      graphKey: 'logseq_db_mig-test',
      configPageUuid: 'cfg-1',
    },
    sources: overrides?.sources ?? makeSources(),
    locale: overrides?.locale ?? 'zh-CN',
    graphConfig: overrides?.graphConfig ?? createDefaultGraphConfig('2026-12-31T00:00:00.000Z'),
    configPageUuid: overrides?.configPageUuid ?? 'cfg-1',
    localState: overrides?.localState ?? {
      sources: {
        ...local.sources,
        zotero: {
          ...local.sources.zotero,
          apiKey: 'zt_test',
          connected: true,
        },
      },
    },
    schemaCatalog: overrides?.schemaCatalog ?? makeEmptySchema(),
    catalogs: overrides?.catalogs ?? {
      'readwise-reader': makeEmptyCatalog(),
      zotero: makeEmptyCatalog(),
    },
    uiSurface: overrides?.uiSurface ?? { kind: 'panel', initialTab: 'zotero' },
    activeMainOp: overrides?.activeMainOp ?? null,
    zoteroMigration: overrides?.zoteroMigration ?? {
      status: 'idle',
      progress: null,
      lastReport: null,
    },
    legacySchemaCleanup: overrides?.legacySchemaCleanup ?? {
      status: 'idle',
      lastReport: null,
    },
  };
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

  const spies = {
    getSnapshot: vi.fn(() => snapshot),
    subscribe: vi.fn((listener: ControllerListener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    refreshSchemaCatalog: vi.fn(async () => snapshot.schemaCatalog ?? makeEmptySchema()),
    testSourceCredentials: vi.fn(async () => ({ ok: true as const })),
    initializeSchema: vi.fn(),
    saveSchemaConfig: vi.fn(),
    saveSourceSettings: vi.fn(),
    rebuildCatalogCache: vi.fn(async () => undefined),
    loadSourceCollections: vi.fn(async () => []),
    enableAutoSync: vi.fn(async () => null),
    disableAutoSync: vi.fn(async () => undefined),
    triggerSync: vi.fn(async () => null),
    cancelSync: vi.fn(() => true),
    openSettingsPanel: vi.fn(),
    closeUiSurface: vi.fn(),
    openImportPicker: vi.fn(),
    confirmImport: vi.fn(),
    loadLocalAnchoredReferences: vi.fn(async () => new Map()),
    prescanZoteroLocalMigration: vi.fn<FolioController['prescanZoteroLocalMigration']>(
      async () => ({
        ok: true as const,
        result: {
          totalCandidatePages: 3,
          runnableCount: 2,
          preflightFailureCount: 1,
          skippedCompletedCount: 1,
          resumedCount: 1,
          protectedPropCount: 1,
          protectedTagCount: 0,
        },
      }),
    ),
    startZoteroLocalMigration: vi.fn<FolioController['startZoteroLocalMigration']>(async () => ({
      ok: true as const,
      report: {
        runId: 'mig-1',
        startedAt: '2026-12-31T10:00:00.000Z',
        finishedAt: '2026-12-31T10:01:00.000Z',
        status: 'success',
        totalCandidates: 2,
        succeededCount: 2,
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
        scannedAt: '2026-12-31T10:00:00.000Z',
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
          finishedAt: '2026-12-31T10:02:00.000Z',
          deletedCount: 1,
          skippedInUseCount: 0,
          preservedProtectedCount: 0,
          failures: [],
        },
      }),
    ),
    refreshLocale: vi.fn(async () => snapshot.locale),
  };

  return {
    controller: spies as unknown as FolioController,
    spies,
    emit,
  };
}

function click(el: Element): void {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

function clickWithShift(el: Element): void {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

describe('ZoteroLocalMigrationSection & modals', () => {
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

  it('enforces button preconditions across uninitialized, disconnected, busy, and ready states', async () => {
    const container = createContainer();
    const { controller, emit } = createFakeController(
      makeSnapshot({
        graph: { status: 'uninitialized', graphKey: 'db-1', lastError: null },
        sources: makeSources({
          zotero: { status: 'disconnected', reason: 'not_configured', lastError: null },
        }),
      }),
    );

    render(h(App, { controller, initialTab: 'zotero' }), container);
    await flushUi();

    const getBtn = (label: string) =>
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === label,
      ) as HTMLButtonElement;

    expect(getBtn('迁移旧 Zotero 页面').disabled).toBe(true);
    expect(getBtn('清理旧 Schema').disabled).toBe(true);

    emit(
      makeSnapshot({
        graph: { status: 'ready', graphKey: 'db-1', configPageUuid: 'cfg-1' },
        sources: makeSources({
          zotero: { status: 'disconnected', reason: 'not_configured', lastError: null },
        }),
      }),
    );
    await flushUi();
    expect(getBtn('迁移旧 Zotero 页面').disabled).toBe(true);
    expect(getBtn('清理旧 Schema').disabled).toBe(false);

    emit(
      makeSnapshot({
        graph: { status: 'ready', graphKey: 'db-1', configPageUuid: 'cfg-1' },
        activeMainOp: {
          kind: 'sync',
          sourceId: 'readwise-reader',
          runId: 'sync-1',
          trigger: 'manual',
        },
      }),
    );
    await flushUi();
    expect(getBtn('迁移旧 Zotero 页面').disabled).toBe(true);
    expect(getBtn('清理旧 Schema').disabled).toBe(true);
    expect(container.querySelector('.folio-sidebar .folio-dot--run')).not.toBeNull();
  });

  it('runs prescan, opens MigrationConfirmModal, disables confirm when 0 candidates, and starts migration on confirm', async () => {
    const container = createContainer();
    const { controller, spies } = createFakeController(makeSnapshot());
    const prescanEmpty: MigrationPrescanResult = {
      totalCandidatePages: 0,
      runnableCount: 0,
      preflightFailureCount: 0,
      skippedCompletedCount: 2,
      resumedCount: 0,
      protectedPropCount: 0,
      protectedTagCount: 0,
    };
    spies.prescanZoteroLocalMigration.mockResolvedValueOnce({ ok: true, result: prescanEmpty });

    render(h(App, { controller, initialTab: 'zotero' }), container);
    await flushUi();

    const migrateBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '迁移旧 Zotero 页面',
    ) as HTMLButtonElement;
    click(migrateBtn);
    await flushUi();

    const emptyDialog = container.querySelector('[role="dialog"][aria-label="确认从 Zotero Local 迁移"]')!;
    expect(emptyDialog).not.toBeNull();
    expect(emptyDialog.getAttribute('aria-modal')).toBe('true');
    expect(emptyDialog.querySelectorAll('.folio-confirm-title')).toHaveLength(1);
    expect(emptyDialog.querySelector('.folio-modal-text--strong')).toBeNull();
    expect(emptyDialog.querySelector('.folio-modal-summary')).toBeNull();
    expect(emptyDialog.querySelector('.folio-alert')).toBeNull();
    expect(emptyDialog.querySelector('.folio-modal-sub')?.textContent).toBe(
      '未在活跃图谱中检测到待迁移的旧 Zotero Local 页面。',
    );
    expect(emptyDialog.querySelector('.folio-modal-warn-line .folio-alert-dot--warn')).not.toBeNull();
    expect(emptyDialog.querySelector('.folio-modal-foot')).not.toBeNull();
    expect(emptyDialog.textContent).toContain('logseq-zoterolocal-plugin');
    const confirmEmptyBtn = Array.from(emptyDialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '开始迁移',
    ) as HTMLButtonElement;
    expect(confirmEmptyBtn.disabled).toBe(true);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushUi();
    expect(container.querySelector('[role="dialog"][aria-label="确认从 Zotero Local 迁移"]')).toBeNull();

    click(migrateBtn);
    await flushUi();
    const dialog = container.querySelector('[role="dialog"][aria-label="确认从 Zotero Local 迁移"]')!;
    expect(dialog.querySelectorAll('.folio-confirm-title')).toHaveLength(1);
    expect(dialog.querySelector('.folio-modal-text--strong')).toBeNull();
    expect(dialog.querySelector('.folio-alert')).toBeNull();
    expect(dialog.querySelector('.folio-modal-sub')?.textContent).toBe(
      '预计待迁移 3 篇（可执行 2 篇，续跑 1 篇，预检失败 1 篇）。已有页面 UUID、反向链接与全部正文块将完整保留，迁移成功的页面将纳入后续 Sync。',
    );
    const confirmBtn = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '开始迁移',
    ) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);
    click(confirmBtn);
    await flushUi();

    expect(spies.startZoteroLocalMigration).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="dialog"][aria-label="确认从 Zotero Local 迁移"]')).toBeNull();
  });

  it('shows live progress with cancel button and does not cancel on panel close/reopen', async () => {
    const container = createContainer();
    const base = makeSnapshot({
      activeMainOp: { kind: 'migration', opId: 'mig-1' },
      zoteroMigration: {
        status: 'running',
        progress: {
          totalPages: 10,
          processedPages: 4,
          succeededCount: 3,
          failedCount: 1,
          currentPageTitle: 'Designing Data-Intensive Applications',
          currentZoteroKey: 'ABCD1234',
        },
        lastReport: null,
      },
    });
    const { controller, spies } = createFakeController(base);

    render(h(App, { controller, initialTab: 'zotero' }), container);
    await flushUi();

    expect(container.textContent).toContain('4 / 10');
    expect(container.textContent).toContain('Designing Data-Intensive Applications');

    render(null, container);
    expect(spies.cancelZoteroLocalMigration).not.toHaveBeenCalled();

    render(h(App, { controller, initialTab: 'zotero' }), container);
    await flushUi();
    expect(container.textContent).toContain('4 / 10');

    const cancelBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '取消迁移',
    ) as HTMLButtonElement;
    expect(cancelBtn.disabled).toBe(false);
    click(cancelBtn);
    expect(spies.cancelZoteroLocalMigration).toHaveBeenCalledTimes(1);
  });

  it('renders migration report with single Zotero key, >3 related folding, Shift+Click links, DuplicateConflictList, and account mismatch hint', async () => {
    const container = createContainer();
    const onOpenNodeRef = vi.fn();
    const dupConflict: DuplicateAnchorConflict = {
      kind: 'block',
      sourceId: 'zotero',
      key: 'zotero:highlight:h1',
      docTitle: 'Resumed Paper',
      blockRole: 'highlight',
      snippet: 'Dup highlight',
      copies: [
        { entityId: 10, uuid: 'h-u1', title: 'Dup highlight', isPage: false, pageTitle: 'Resumed Paper' },
        { entityId: 11, uuid: 'h-u2', title: 'Dup highlight', isPage: false, pageTitle: 'Resumed Paper' },
      ],
    };
    const failures: MigrationPageFailure[] = [
      {
        pageEntityId: 1,
        pageUuid: 'p-dup',
        pageTitle: 'Legacy Paper A',
        zoteroKey: 'KEYA1234',
        reason: 'duplicate_folio_page',
        relatedNodes: [
          { entityId: 2, uuid: 'r-1', title: 'Rel 1', isPage: true },
          { entityId: 3, uuid: 'r-2', title: 'Rel 2', isPage: true },
          { entityId: 4, uuid: 'r-3', title: 'Rel 3', isPage: true },
          { entityId: 5, uuid: 'r-4', title: 'Rel 4', isPage: true },
          { entityId: 6, uuid: 'r-5', title: 'Rel 5', isPage: true },
        ],
      },
      {
        pageEntityId: 7,
        pageUuid: 'p-resume',
        pageTitle: 'Resumed Paper',
        zoteroKey: 'KEYB5678',
        reason: 'resumed_duplicate_conflict',
        relatedNodes: [],
        duplicateConflicts: [dupConflict],
      },
    ];
    const report: MigrationReport = {
      runId: 'mig-2',
      startedAt: '2026-12-31T10:00:00.000Z',
      finishedAt: '2026-12-31T10:05:00.000Z',
      status: 'partial_failure',
      totalCandidates: 5,
      succeededCount: 2,
      failedCount: 2,
      unprocessedCount: 1,
      skippedCompletedCount: 0,
      suspectedAccountMismatch: true,
      failures,
      fatalError: null,
    };

    const { controller } = createFakeController(
      makeSnapshot({
        zoteroMigration: {
          status: 'idle',
          progress: null,
          lastReport: report,
        },
      }),
    );

    render(h(App, { controller, initialTab: 'zotero', onOpenNodeRef }), container);
    await flushUi();

    const section = container.querySelector('[data-section="zotero-local-migration"]')!;
    const migrateGroup = section.querySelector('[data-migration-group="migrate"]')!;
    const cleanupGroup = section.querySelector('[data-migration-group="cleanup"]')!;
    expect(migrateGroup.querySelector('.folio-alert')?.getAttribute('data-tone')).toBe('warn');
    expect(migrateGroup.querySelector('.folio-alert-meta')).toBeNull();
    expect(cleanupGroup.querySelector('.folio-alert')).toBeNull();
    expect(migrateGroup.textContent).toContain('已迁移 2 篇 · 失败 2 篇 · 未处理 1 篇');
    const migrationSub = migrateGroup.querySelector('.folio-alert-sub')?.textContent ?? '';
    expect(migrationSub).toContain('核对 Zotero 账户');
    expect(migrationSub).toContain('Shift + 点击');

    const firstFailure = migrateGroup.querySelector('[data-failure-reason="duplicate_folio_page"]')!;
    expect(firstFailure.querySelector('.folio-dup-title-line .folio-kind-pill')?.textContent).toBe(
      '重复页',
    );
    expect(firstFailure.querySelector('.folio-dup-title-line .folio-migration-key')?.textContent).toBe(
      'KEYA1234',
    );
    expect(countOccurrences(firstFailure.textContent ?? '', 'KEYA1234')).toBe(1);

    const reasonLines = firstFailure.querySelectorAll('.folio-dup-reason');
    expect(reasonLines).toHaveLength(1);
    expect(reasonLines[0]?.textContent).toContain('：Rel 1 · Rel 2 · Rel 3');

    const relLinksBefore = Array.from(firstFailure.querySelectorAll('.folio-dup-reason .folio-node-link'));
    expect(relLinksBefore).toHaveLength(3);
    const moreBtn = firstFailure.querySelector('.folio-dup-more') as HTMLButtonElement;
    expect(moreBtn.textContent).toContain('+2');
    click(moreBtn);
    await flushUi();
    expect(firstFailure.querySelectorAll('.folio-dup-reason .folio-node-link')).toHaveLength(5);

    const pageLink = firstFailure.querySelector('.folio-dup-title-line .folio-node-link')!;
    click(pageLink);
    clickWithShift(pageLink);
    expect(onOpenNodeRef).toHaveBeenNthCalledWith(
      1,
      { uuid: 'p-dup', isPage: true, title: 'Legacy Paper A' },
      { shiftKey: false },
    );
    expect(onOpenNodeRef).toHaveBeenNthCalledWith(
      2,
      { uuid: 'p-dup', isPage: true, title: 'Legacy Paper A' },
      { shiftKey: true },
    );

    const resumedFailure = migrateGroup.querySelector(
      '[data-failure-reason="resumed_duplicate_conflict"]',
    )!;
    expect(resumedFailure.querySelector('.folio-dup-title-line .folio-kind-pill')?.textContent).toBe(
      '块冲突',
    );
    expect(resumedFailure.querySelector('.folio-dup-list')).not.toBeNull();
  });

  it('handles dual-mode LegacySchemaCleanupModal with aligned cards, shortSuffix tooltips, single checkbox, and direct force delete', async () => {
    const container = createContainer();
    const onOpenNodeRef = vi.fn();
    const { controller, spies } = createFakeController(makeSnapshot());

    const allSafeAudit: LegacySchemaAuditResult = {
      scannedAt: '2026-12-31T10:00:00.000Z',
      safeToDelete: [
        {
          entityId: 10,
          uuid: 'prop-1',
          ident: ':plugin.property.logseq-zoterolocal-plugin/zotero-code',
          shortSuffix: '/zotero-code',
          title: 'zotero-code',
          kind: 'property',
        },
      ],
      inUse: [],
      protectedItems: [],
    };
    spies.auditLegacyZoteroSchema.mockResolvedValueOnce({ ok: true, result: allSafeAudit });

    render(h(App, { controller, initialTab: 'zotero', onOpenNodeRef }), container);
    await flushUi();

    const cleanupBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '清理旧 Schema',
    ) as HTMLButtonElement;
    click(cleanupBtn);
    await flushUi();

    let dialog = container.querySelector('[role="dialog"][aria-label="确认清理旧 Zotero Local Schema"]')!;
    expect(dialog.textContent).toContain('共发现 1 个旧插件属性与标签，当前均可安全清理。');
    expect(dialog.querySelectorAll('.folio-modal-cards .folio-alert')).toHaveLength(0);
    expect(dialog.querySelector('.folio-modal-foot')).not.toBeNull();

    const safeFootBtns = Array.from(dialog.querySelectorAll('.folio-modal-foot button')) as HTMLButtonElement[];
    expect(safeFootBtns.map((b) => b.textContent?.trim())).toEqual(['取消', '确认清理 (1)']);
    expect(safeFootBtns[1]!.classList.contains('folio-btn--primary')).toBe(true);
    expect(safeFootBtns[1]!.disabled).toBe(true);
    const safeCb = dialog.querySelector('input[type="checkbox"]') as HTMLInputElement;
    click(safeCb);
    await flushUi();
    expect(safeFootBtns[1]!.disabled).toBe(false);
    click(safeFootBtns[1]!);
    await flushUi();
    expect(spies.runLegacyZoteroSchemaCleanup).toHaveBeenCalledWith('unused_only');

    const mixedAudit: LegacySchemaAuditResult = {
      scannedAt: '2026-12-31T10:01:00.000Z',
      safeToDelete: [
        {
          entityId: 10,
          uuid: 'prop-1',
          ident: ':plugin.property.logseq-zoterolocal-plugin/abstract',
          shortSuffix: '/abstract',
          title: 'abstract',
          kind: 'property',
        },
      ],
      inUse: [
        {
          entityId: 20,
          uuid: 'tag-1',
          ident: ':plugin.class.logseq-zoterolocal-plugin/zotero-item',
          shortSuffix: '/zotero-item',
          title: 'zotero-item',
          kind: 'tag',
          refCount: 3,
        },
      ],
      protectedItems: [
        {
          entityId: 30,
          uuid: 'prop-2',
          ident: ':plugin.property.logseq-zoterolocal-plugin/title',
          shortSuffix: '/title',
          title: 'title',
          kind: 'property',
          boundSlots: ['title'],
        },
      ],
    };
    spies.auditLegacyZoteroSchema.mockResolvedValueOnce({ ok: true, result: mixedAudit });
    click(cleanupBtn);
    await flushUi();

    dialog = container.querySelector('[role="dialog"][aria-label="确认清理旧 Zotero Local Schema"]')!;
    expect(dialog.textContent).toContain(
      '共发现 2 个可清理项（点击名称跳转查看，Shift + 点击在右侧栏打开）。',
    );
    const cards = dialog.querySelectorAll('.folio-modal-cards .folio-alert');
    expect(cards).toHaveLength(2);
    expect(dialog.querySelectorAll('.folio-modal-cards .folio-alert-sub')).toHaveLength(0);
    expect(cards[0]?.querySelector('.folio-alert-head--compact')).not.toBeNull();
    expect(cards[1]?.querySelector('.folio-alert-head--compact')).not.toBeNull();

    expect(cards[0]?.getAttribute('data-tone')).toBe('warn');
    expect(cards[0]?.textContent).toContain('1 个旧 Schema 仍在图谱中被使用');
    expect(cards[0]?.querySelector('.folio-alert-body')).not.toBeNull();
    expect(cards[0]?.querySelector('.folio-kind-pill')?.textContent).toBe('标签');
    expect(cards[0]?.querySelector('.folio-legacy-link')?.getAttribute('title')).toContain(
      ':plugin.class.logseq-zoterolocal-plugin/zotero-item',
    );
    expect(cards[0]?.querySelector('.folio-legacy-suffix')?.getAttribute('title')).toBe(
      ':plugin.class.logseq-zoterolocal-plugin/zotero-item',
    );
    expect(cards[0]?.querySelector('.folio-legacy-count--warn')?.textContent).toBe('3 处使用');

    expect(cards[1]?.getAttribute('data-tone')).toBe('muted');
    expect(cards[1]?.textContent).toContain('1 个旧 Schema 正被 Folio 使用，本次将保留');
    expect(cards[1]?.querySelector('.folio-alert-body')).toBeNull();
    click(cards[1]!.querySelector('.folio-alert-toggle')!);
    await flushUi();
    expect(cards[1]?.querySelector('.folio-kind-pill')?.textContent).toBe('属性');
    expect(cards[1]?.querySelector('.folio-legacy-meta')?.textContent).toBe('用于 Title');
    expect(cards[1]?.querySelector('.folio-legacy-count--warn')).toBeNull();

    const inUseLink = cards[0]!.querySelector('.folio-node-link')!;
    clickWithShift(inUseLink);
    expect(onOpenNodeRef).toHaveBeenCalledWith(
      { uuid: 'tag-1', isPage: true, title: 'zotero-item' },
      { shiftKey: true },
    );

    const mixedFootBtns = Array.from(dialog.querySelectorAll('.folio-modal-foot button')) as HTMLButtonElement[];
    expect(mixedFootBtns.map((b) => b.textContent?.trim())).toEqual([
      '取消',
      '强制删除全部 (2)',
      '仅清理未使用 (1)',
    ]);
    const forceBtn = mixedFootBtns[1]!;
    const unusedBtn = mixedFootBtns[2]!;
    expect(forceBtn.classList.contains('folio-btn--danger')).toBe(true);
    expect(unusedBtn.classList.contains('folio-btn--primary')).toBe(true);
    expect(unusedBtn.disabled).toBe(true);
    expect(forceBtn.disabled).toBe(true);

    click(dialog.querySelector('input[type="checkbox"]')!);
    await flushUi();
    expect(unusedBtn.disabled).toBe(false);
    expect(forceBtn.disabled).toBe(false);

    click(forceBtn);
    await flushUi();
    expect(spies.runLegacyZoteroSchemaCleanup).toHaveBeenLastCalledWith('force_all_unprotected');
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(container.querySelector('[role="dialog"][aria-label="确认清理旧 Zotero Local Schema"]')).toBeNull();
  });

  it('displays cleanup failures and inline busy errors, and reflects activeMainOp in toolbar badge', async () => {
    const container = createContainer();
    const cleanupReport: LegacySchemaCleanupReport = {
      runId: 'clean-err',
      mode: 'unused_only',
      status: 'partial_failure',
      finishedAt: '2026-12-31T10:10:00.000Z',
      deletedCount: 2,
      skippedInUseCount: 1,
      preservedProtectedCount: 1,
      failures: [
        {
          entityId: 99,
          ident: ':plugin.property.logseq-zoterolocal-plugin/stuck',
          shortSuffix: '/stuck',
          title: 'stuck',
          kind: 'property',
          reason: 'Delete rejected',
        },
      ],
    };
    const { controller, spies } = createFakeController(
      makeSnapshot({
        legacySchemaCleanup: {
          status: 'idle',
          lastReport: cleanupReport,
        },
      }),
    );
    spies.prescanZoteroLocalMigration.mockResolvedValueOnce({
      ok: false,
      error: {
        code: 'MAIN_OPERATION_BUSY',
        descriptor: { kind: 'main_operation_busy', activeOpKind: 'schema_save' },
        recoverable: true,
        occurredAt: '2026-12-31T10:11:00.000Z',
      },
    });

    render(h(App, { controller, initialTab: 'zotero' }), container);
    await flushUi();

    const section = container.querySelector('[data-section="zotero-local-migration"]')!;
    const migrateGroup = section.querySelector('[data-migration-group="migrate"]')!;
    const cleanupGroup = section.querySelector('[data-migration-group="cleanup"]')!;
    expect(migrateGroup.querySelector('.folio-alert')).toBeNull();
    expect(cleanupGroup.querySelector('.folio-alert-meta')).toBeNull();
    expect(cleanupGroup.querySelector('.folio-alert-head--compact')).toBeNull();
    expect(cleanupGroup.textContent).toContain('已删除 2 项 · 跳过在用 1 项 · 保留受保护 1 项');
    expect(cleanupGroup.textContent).toContain('Delete rejected');
    expect(cleanupGroup.querySelector('.folio-legacy-suffix')?.getAttribute('title')).toBe(
      ':plugin.property.logseq-zoterolocal-plugin/stuck',
    );

    const migrateBtn = Array.from(migrateGroup.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '迁移旧 Zotero 页面',
    ) as HTMLButtonElement;
    click(migrateBtn);
    await flushUi();
    expect(migrateGroup.textContent).toContain('正在保存 Schema 配置');
    expect(cleanupGroup.textContent).not.toContain('正在保存 Schema 配置');

    const readyGraph = { status: 'ready' as const, graphKey: 'db-1', configPageUuid: 'cfg-1' };
    expect(
      getToolbarBadgeState(readyGraph, makeSources(), 'zh-CN', {
        kind: 'migration',
        opId: 'm1',
      }),
    ).toEqual({
      status: 'syncing',
      tooltip: 'Logseq Folio: 正在从 Zotero Local 迁移...',
    });
    expect(
      getToolbarBadgeState(readyGraph, makeSources(), 'en', {
        kind: 'legacy_schema_cleanup',
        opId: 'c1',
      }),
    ).toEqual({
      status: 'syncing',
      tooltip: 'Logseq Folio: Cleaning up legacy schema...',
    });
    expect(
      getToolbarBadgeState(readyGraph, makeSources(), 'en', {
        kind: 'schema_save',
        opId: 's1',
      }).status,
    ).toBe('syncing');
  });

  it('renders a compact single-line ok AlertNotice without timestamp or subtitle for 0-failure cleanup reports', async () => {
    const container = createContainer();
    const cleanSuccess: LegacySchemaCleanupReport = {
      runId: 'clean-ok',
      mode: 'unused_only',
      status: 'success',
      finishedAt: '2026-12-31T10:15:00.000Z',
      deletedCount: 5,
      skippedInUseCount: 0,
      preservedProtectedCount: 2,
      failures: [],
    };
    const { controller } = createFakeController(
      makeSnapshot({
        legacySchemaCleanup: {
          status: 'idle',
          lastReport: cleanSuccess,
        },
      }),
    );

    render(h(App, { controller, initialTab: 'zotero' }), container);
    await flushUi();

    const cleanupGroup = container.querySelector('[data-migration-group="cleanup"]')!;
    const alert = cleanupGroup.querySelector('.folio-alert')!;
    expect(alert.getAttribute('data-tone')).toBe('ok');
    expect(alert.querySelector('.folio-alert-head--compact')).not.toBeNull();
    expect(alert.querySelector('.folio-alert-title')?.textContent).toBe(
      '已删除 5 项 · 跳过在用 0 项 · 保留受保护 2 项',
    );
    expect(alert.querySelector('.folio-alert-sub')).toBeNull();
    expect(alert.querySelector('.folio-alert-meta')).toBeNull();
    expect(alert.querySelector('.folio-alert-toggle')).toBeNull();
  });

  it('ignores stale prescan and audit responses after graphKey switches', async () => {
    const container = createContainer();
    let resolvePrescan!: (
      value: Awaited<ReturnType<FolioController['prescanZoteroLocalMigration']>>,
    ) => void;
    let resolveAudit!: (
      value: Awaited<ReturnType<FolioController['auditLegacyZoteroSchema']>>,
    ) => void;

    const { controller, spies, emit } = createFakeController(
      makeSnapshot({
        graph: { status: 'ready', graphKey: 'logseq_db_graph-a', configPageUuid: 'cfg-a' },
      }),
    );
    spies.prescanZoteroLocalMigration.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePrescan = resolve;
        }),
    );
    spies.auditLegacyZoteroSchema.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAudit = resolve;
        }),
    );

    render(h(App, { controller, initialTab: 'zotero' }), container);
    await flushUi();

    const migrateBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '迁移旧 Zotero 页面',
    ) as HTMLButtonElement;
    click(migrateBtn);
    await flushUi();

    emit(
      makeSnapshot({
        graph: { status: 'ready', graphKey: 'logseq_db_graph-b', configPageUuid: 'cfg-b' },
      }),
    );
    await flushUi();

    resolvePrescan({
      ok: true,
      result: {
        totalCandidatePages: 4,
        runnableCount: 4,
        preflightFailureCount: 0,
        skippedCompletedCount: 0,
        resumedCount: 0,
        protectedPropCount: 0,
        protectedTagCount: 0,
      },
    });
    await flushUi();
    expect(
      container.querySelector('[role="dialog"][aria-label="确认从 Zotero Local 迁移"]'),
    ).toBeNull();

    const cleanupBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '清理旧 Schema',
    ) as HTMLButtonElement;
    click(cleanupBtn);
    await flushUi();

    emit(
      makeSnapshot({
        graph: { status: 'ready', graphKey: 'logseq_db_graph-c', configPageUuid: 'cfg-c' },
      }),
    );
    await flushUi();

    resolveAudit({
      ok: true,
      result: {
        scannedAt: '2026-12-31T12:00:00.000Z',
        safeToDelete: [],
        inUse: [],
        protectedItems: [],
      },
    });
    await flushUi();
    expect(
      container.querySelector('[role="dialog"][aria-label="确认清理旧 Zotero Local Schema"]'),
    ).toBeNull();
  });
});
