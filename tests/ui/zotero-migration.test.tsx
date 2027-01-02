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
import { groupMigrationFailuresForDisplay } from '../../src/ui/MigrationFailureList';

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
      reason: 'disabled',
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
          enabled: true,
        },
      },
    },
    schemaCatalog: overrides?.schemaCatalog ?? makeEmptySchema(),
    sourceSchemaReadiness: overrides?.sourceSchemaReadiness ?? {
      'readwise-reader': { status: 'ready', warnings: [] },
      zotero: { status: 'ready', warnings: [] },
    },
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
          preflightFailures: [
            {
              pageEntityId: 90,
              pageUuid: 'pre-grp',
              pageTitle: '群组库文献示例',
              zoteroKey: null,
              reason: 'invalid_or_unsupported',
              subReason: 'group_library',
              relatedNodes: [],
            },
          ],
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

  it('enforces button preconditions and distinct hints across graph uninitialized, zoteroStage uninitialized/disabled/active, and busy states', async () => {
    const container = createContainer();
    const { controller, emit } = createFakeController(
      makeSnapshot({
        graph: { status: 'uninitialized', graphKey: 'db-1', lastError: null },
        sources: makeSources({
          zotero: { status: 'disconnected', reason: 'schema_uninitialized', lastError: null },
        }),
        sourceSchemaReadiness: {
          'readwise-reader': { status: 'unknown' },
          zotero: { status: 'unknown' },
        },
      }),
    );

    render(h(App, { controller, initialTab: 'zotero' }), container);
    await flushUi();

    const getBtn = (label: string) =>
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === label,
      ) as HTMLButtonElement;
    const getMigrateHint = () =>
      container
        .querySelector('[data-migration-group="migrate"] .folio-migration-hint')
        ?.textContent?.trim() ?? null;
    const getCleanupHint = () =>
      container
        .querySelector('[data-migration-group="cleanup"] .folio-migration-hint')
        ?.textContent?.trim() ?? null;

    expect(getBtn('迁移旧 Zotero 页面').disabled).toBe(true);
    expect(getBtn('清理旧 Schema').disabled).toBe(true);
    expect(getMigrateHint()).toBe('请先在 Schema 页签初始化图谱。');
    expect(getCleanupHint()).toBe('请先在 Schema 页签初始化图谱。');

    emit(
      makeSnapshot({
        graph: { status: 'ready', graphKey: 'db-1', configPageUuid: 'cfg-1' },
        sources: makeSources({
          zotero: { status: 'disconnected', reason: 'schema_uninitialized', lastError: null },
        }),
        sourceSchemaReadiness: {
          'readwise-reader': { status: 'ready', warnings: [] },
          zotero: {
            status: 'unready',
            hasUnconfigured: false,
            issues: [
              {
                code: 'MISSING_PROPERTY',
                slot: 'zoteroUrl',
                ident: ':plugin.property.logseq-folio/zotero-url',
              },
            ],
          },
        },
      }),
    );
    await flushUi();
    expect(getBtn('迁移旧 Zotero 页面').disabled).toBe(true);
    expect(getMigrateHint()).toBe('请先初始化 Zotero Schema。');
    expect(getBtn('清理旧 Schema').disabled).toBe(false);
    expect(getCleanupHint()).toBeNull();

    emit(
      makeSnapshot({
        graph: { status: 'ready', graphKey: 'db-1', configPageUuid: 'cfg-1' },
        sources: makeSources({
          zotero: { status: 'disconnected', reason: 'disabled', lastError: null },
        }),
        sourceSchemaReadiness: {
          'readwise-reader': { status: 'ready', warnings: [] },
          zotero: { status: 'ready', warnings: [] },
        },
      }),
    );
    await flushUi();
    expect(getBtn('迁移旧 Zotero 页面').disabled).toBe(true);
    expect(getMigrateHint()).toBe('请先启用 Zotero。');
    expect(getBtn('清理旧 Schema').disabled).toBe(false);

    emit(
      makeSnapshot({
        graph: { status: 'ready', graphKey: 'db-1', configPageUuid: 'cfg-1' },
        sources: makeSources({
          zotero: { status: 'idle', nextPollAt: null, lastReport: null },
        }),
        sourceSchemaReadiness: {
          'readwise-reader': { status: 'ready', warnings: [] },
          zotero: { status: 'ready', warnings: [] },
        },
      }),
    );
    await flushUi();
    expect(getBtn('迁移旧 Zotero 页面').disabled).toBe(false);
    expect(getMigrateHint()).toBeNull();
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

  it('handles all 4 MigrationConfirmModal states with S1 preflight card, backup checkbox gating, grouped duplicate_legacy_pages, and Shift+Click links', async () => {
    const container = createContainer();
    const onOpenNodeRef = vi.fn();
    const { controller, spies } = createFakeController(makeSnapshot());

    const prescanEmpty: MigrationPrescanResult = {
      totalCandidatePages: 0,
      runnableCount: 0,
      preflightFailureCount: 0,
      preflightFailures: [],
      skippedCompletedCount: 2,
      resumedCount: 0,
      protectedPropCount: 0,
      protectedTagCount: 0,
    };

    const groupedPreflightFailures: MigrationPageFailure[] = [
      {
        pageEntityId: 101,
        pageUuid: 'pre-folio',
        pageTitle: 'Zettelkasten 方法简介',
        zoteroKey: 'BBQZQ22I',
        reason: 'duplicate_folio_page',
        relatedNodes: [
          { entityId: 201, uuid: 'f-1', title: 'Folio Copy 1', isPage: true },
          { entityId: 202, uuid: 'f-2', title: 'Folio Copy 2', isPage: true },
          { entityId: 203, uuid: 'f-3', title: 'Folio Copy 3', isPage: true },
          { entityId: 204, uuid: 'f-4', title: 'Folio Copy 4', isPage: true },
        ],
      },
      {
        pageEntityId: 102,
        pageUuid: 'pre-leg-a',
        pageTitle: '重复文献 A',
        zoteroKey: 'MIGDOC02',
        reason: 'duplicate_legacy_pages',
        relatedNodes: [{ entityId: 103, uuid: 'pre-leg-b', title: '重复文献 B', isPage: true }],
      },
      {
        pageEntityId: 103,
        pageUuid: 'pre-leg-b',
        pageTitle: '重复文献 B',
        zoteroKey: 'MIGDOC02',
        reason: 'duplicate_legacy_pages',
        relatedNodes: [{ entityId: 102, uuid: 'pre-leg-a', title: '重复文献 A', isPage: true }],
      },
      {
        pageEntityId: 104,
        pageUuid: 'pre-grp',
        pageTitle: '群组库文献示例',
        zoteroKey: null,
        reason: 'invalid_or_unsupported',
        subReason: 'group_library',
        relatedNodes: [],
      },
    ];

    const prescanAllBlocked: MigrationPrescanResult = {
      totalCandidatePages: 4,
      runnableCount: 0,
      preflightFailureCount: 4,
      preflightFailures: groupedPreflightFailures,
      skippedCompletedCount: 0,
      resumedCount: 0,
      protectedPropCount: 0,
      protectedTagCount: 0,
    };

    const prescanMixed: MigrationPrescanResult = {
      totalCandidatePages: 8,
      runnableCount: 4,
      preflightFailureCount: 4,
      preflightFailures: groupedPreflightFailures,
      skippedCompletedCount: 0,
      resumedCount: 1,
      protectedPropCount: 1,
      protectedTagCount: 0,
    };

    const prescanAllOk: MigrationPrescanResult = {
      totalCandidatePages: 7,
      runnableCount: 7,
      preflightFailureCount: 0,
      preflightFailures: [],
      skippedCompletedCount: 0,
      resumedCount: 0,
      protectedPropCount: 0,
      protectedTagCount: 0,
    };

    spies.prescanZoteroLocalMigration
      .mockResolvedValueOnce({ ok: true, result: prescanEmpty })
      .mockResolvedValueOnce({ ok: true, result: prescanAllBlocked })
      .mockResolvedValueOnce({ ok: true, result: prescanMixed })
      .mockResolvedValueOnce({ ok: true, result: prescanAllOk });

    render(h(App, { controller, initialTab: 'zotero', onOpenNodeRef }), container);
    await flushUi();

    const migrateBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '迁移旧 Zotero 页面',
    ) as HTMLButtonElement;

    click(migrateBtn);
    await flushUi();
    const emptyDialog = container.querySelector(
      '[role="dialog"][aria-label="确认从 Logseq Zotero Local 迁移"]',
    )!;
    expect(emptyDialog.getAttribute('aria-modal')).toBe('true');
    expect(emptyDialog.querySelectorAll('.folio-confirm-title')).toHaveLength(1);
    expect(emptyDialog.querySelector('.folio-modal-sub')?.textContent).toBe(
      '未在活跃图谱中检测到待迁移的旧 Logseq Zotero Local 页面。',
    );
    expect(emptyDialog.querySelector('.folio-alert')).toBeNull();
    expect(emptyDialog.querySelector('.folio-modal-warn-line')).toBeNull();
    expect(emptyDialog.querySelector('.folio-modal-checkbox')).toBeNull();
    const emptyFootBtns = Array.from(emptyDialog.querySelectorAll('.folio-modal-foot button'));
    expect(emptyFootBtns.map((b) => b.textContent?.trim())).toEqual(['关闭']);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushUi();
    expect(
      container.querySelector('[role="dialog"][aria-label="确认从 Logseq Zotero Local 迁移"]'),
    ).toBeNull();

    click(migrateBtn);
    await flushUi();
    const blockedDialog = container.querySelector(
      '[role="dialog"][aria-label="确认从 Logseq Zotero Local 迁移"]',
    )!;
    expect(blockedDialog.querySelector('.folio-modal-sub')?.textContent).toBe(
      '共检测到 4 篇旧 Zotero 页面，当前均无法迁移，请先处理以下问题后重试。',
    );
    expect(blockedDialog.querySelector('.folio-modal-checkbox')).toBeNull();
    expect(
      Array.from(blockedDialog.querySelectorAll('.folio-modal-foot button')).map((b) =>
        b.textContent?.trim(),
      ),
    ).toEqual(['关闭']);
    const blockedCard = blockedDialog.querySelector('.folio-alert')!;
    expect(blockedCard.getAttribute('data-tone')).toBe('warn');
    expect(blockedCard.querySelector('.folio-alert-head--compact')).not.toBeNull();
    expect(blockedCard.querySelector('.folio-alert-sub')).toBeNull();
    expect(blockedCard.querySelector('.folio-alert-title')?.textContent).toBe(
      '4 篇页面暂时无法迁移',
    );
    expect(blockedCard.querySelector('.folio-kind-pill')).toBeNull();
    expect(blockedCard.querySelectorAll('.folio-dup-item')).toHaveLength(3);
    expect(blockedCard.querySelectorAll('[data-failure-reason="duplicate_legacy_pages"]')).toHaveLength(
      1,
    );
    const legacyRow = blockedCard.querySelector('[data-failure-reason="duplicate_legacy_pages"]')!;
    expect(legacyRow.querySelector('.folio-dup-title-line .folio-node-link')?.textContent).toBe(
      '重复文献 A',
    );
    expect(legacyRow.querySelector('.folio-migration-key')?.textContent).toBe('MIGDOC02');
    expect(legacyRow.querySelector('.folio-dup-reason')?.textContent).toBe(
      '与其他旧页指向同一条目：重复文献 B（保留一页后重跑）',
    );
    expect(countOccurrences(blockedCard.textContent ?? '', '重复文献 A')).toBe(1);
    expect(countOccurrences(blockedCard.textContent ?? '', '重复文献 B')).toBe(1);
    click(blockedDialog.querySelector('.folio-modal-foot button')!);
    await flushUi();

    click(migrateBtn);
    await flushUi();
    const mixedDialog = container.querySelector(
      '[role="dialog"][aria-label="确认从 Logseq Zotero Local 迁移"]',
    )!;
    expect(mixedDialog.querySelector('.folio-modal-sub')?.textContent).toBe(
      '共检测到 8 篇旧 Zotero 页面，其中 4 篇可迁移，4 篇暂时无法迁移。',
    );
    expect(mixedDialog.textContent).not.toContain('续跑');
    expect(mixedDialog.textContent).not.toContain('预检失败');
    expect(mixedDialog.textContent).not.toContain('Shift + 点击');
    expect(mixedDialog.querySelector('.folio-modal-warn-line')).toBeNull();

    const modalCard = mixedDialog.querySelector('.folio-alert')!;
    expect(modalCard.querySelector('.folio-alert-body')).not.toBeNull();
    const firstModalLink = modalCard.querySelector('.folio-dup-title-line .folio-node-link')!;
    expect(firstModalLink.getAttribute('title')).toContain('Shift + 点击');
    click(firstModalLink);
    clickWithShift(firstModalLink);
    expect(onOpenNodeRef).toHaveBeenNthCalledWith(
      1,
      { uuid: 'pre-folio', isPage: true, title: 'Zettelkasten 方法简介' },
      { shiftKey: false },
    );
    expect(onOpenNodeRef).toHaveBeenNthCalledWith(
      2,
      { uuid: 'pre-folio', isPage: true, title: 'Zettelkasten 方法简介' },
      { shiftKey: true },
    );
    const modalSubLink = modalCard.querySelector('.folio-dup-reason .folio-node-link')!;
    clickWithShift(modalSubLink);
    expect(onOpenNodeRef).toHaveBeenNthCalledWith(
      3,
      { uuid: 'f-1', isPage: true, title: 'Folio Copy 1' },
      { shiftKey: true },
    );

    const mixedFootBtns = Array.from(
      mixedDialog.querySelectorAll('.folio-modal-foot button'),
    ) as HTMLButtonElement[];
    expect(mixedFootBtns.map((b) => b.textContent?.trim())).toEqual(['取消', '开始迁移 (4)']);
    const startMixedBtn = mixedFootBtns[1]!;
    expect(startMixedBtn.disabled).toBe(true);
    const mixedCheckbox = mixedDialog.querySelector(
      '.folio-modal-checkbox input[type="checkbox"]',
    ) as HTMLInputElement;
    expect(mixedDialog.querySelector('.folio-modal-checkbox')?.textContent).toBe(
      '我已手动备份图谱',
    );
    expect(mixedCheckbox.checked).toBe(false);
    click(mixedCheckbox);
    await flushUi();
    expect(startMixedBtn.disabled).toBe(false);
    click(startMixedBtn);
    await flushUi();
    expect(spies.startZoteroLocalMigration).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[role="dialog"][aria-label="确认从 Logseq Zotero Local 迁移"]'),
    ).toBeNull();

    click(migrateBtn);
    await flushUi();
    const okDialog = container.querySelector(
      '[role="dialog"][aria-label="确认从 Logseq Zotero Local 迁移"]',
    )!;
    expect(okDialog.querySelector('.folio-modal-sub')?.textContent).toBe(
      '共检测到 7 篇旧 Zotero 页面，确认后将原地刷新数据并清理非受保护旧字段。',
    );
    expect(okDialog.querySelector('.folio-alert')).toBeNull();
    const okCheckbox = okDialog.querySelector(
      '.folio-modal-checkbox input[type="checkbox"]',
    ) as HTMLInputElement;
    expect(okCheckbox.checked).toBe(false);
    const okStartBtn = Array.from(okDialog.querySelectorAll('.folio-modal-foot button')).find(
      (b) => b.textContent?.trim() === '开始迁移 (7)',
    ) as HTMLButtonElement;
    expect(okStartBtn.disabled).toBe(true);
  });

  it('groups duplicate_legacy_pages by zoteroKey without duplicating any page entityId', () => {
    const raw: MigrationPageFailure[] = [
      {
        pageEntityId: 1,
        pageUuid: 'u-1',
        pageTitle: 'Non-duplicate failure',
        zoteroKey: 'KEY00001',
        reason: 'not_found_remote',
        relatedNodes: [],
      },
      {
        pageEntityId: 2,
        pageUuid: 'u-2',
        pageTitle: 'Legacy A',
        zoteroKey: 'DUPKEY01',
        reason: 'duplicate_legacy_pages',
        relatedNodes: [
          { entityId: 3, uuid: 'u-3', title: 'Legacy B', isPage: true },
          { entityId: 4, uuid: 'u-4', title: 'Legacy C', isPage: true },
        ],
      },
      {
        pageEntityId: 3,
        pageUuid: 'u-3',
        pageTitle: 'Legacy B',
        zoteroKey: 'DUPKEY01',
        reason: 'duplicate_legacy_pages',
        relatedNodes: [
          { entityId: 2, uuid: 'u-2', title: 'Legacy A', isPage: true },
          { entityId: 4, uuid: 'u-4', title: 'Legacy C', isPage: true },
        ],
      },
      {
        pageEntityId: 4,
        pageUuid: 'u-4',
        pageTitle: 'Legacy C',
        zoteroKey: 'DUPKEY01',
        reason: 'duplicate_legacy_pages',
        relatedNodes: [
          { entityId: 2, uuid: 'u-2', title: 'Legacy A', isPage: true },
          { entityId: 3, uuid: 'u-3', title: 'Legacy B', isPage: true },
        ],
      },
      {
        pageEntityId: 5,
        pageUuid: 'u-5',
        pageTitle: 'Group library',
        zoteroKey: null,
        reason: 'invalid_or_unsupported',
        subReason: 'group_library',
        relatedNodes: [],
      },
    ];

    const grouped = groupMigrationFailuresForDisplay(raw);
    expect(grouped).toHaveLength(3);
    expect(grouped[0]?.pageUuid).toBe('u-1');
    expect(grouped[1]?.pageUuid).toBe('u-2');
    expect(grouped[1]?.zoteroKey).toBe('DUPKEY01');
    expect(grouped[1]?.relatedNodes.map((n) => n.entityId)).toEqual([3, 4]);
    expect(grouped[2]?.pageUuid).toBe('u-5');
  });

  it('renders English MigrationConfirmModal and C2 related failure lines cleanly', async () => {
    const container = createContainer();
    const { controller, spies } = createFakeController(makeSnapshot({ locale: 'en' }));
    spies.prescanZoteroLocalMigration.mockResolvedValueOnce({
      ok: true,
      result: {
        totalCandidatePages: 6,
        runnableCount: 3,
        preflightFailureCount: 3,
        preflightFailures: [
          {
            pageEntityId: 11,
            pageUuid: 'en-folio',
            pageTitle: 'Smart Notes',
            zoteroKey: 'ENKEY001',
            reason: 'duplicate_folio_page',
            relatedNodes: [{ entityId: 12, uuid: 'en-rel', title: 'Smart Notes (Folio)', isPage: true }],
          },
          {
            pageEntityId: 13,
            pageUuid: 'en-leg-1',
            pageTitle: 'Legacy Paper 1',
            zoteroKey: 'ENKEY002',
            reason: 'duplicate_legacy_pages',
            relatedNodes: [{ entityId: 14, uuid: 'en-leg-2', title: 'Legacy Paper 2', isPage: true }],
          },
          {
            pageEntityId: 14,
            pageUuid: 'en-leg-2',
            pageTitle: 'Legacy Paper 2',
            zoteroKey: 'ENKEY002',
            reason: 'duplicate_legacy_pages',
            relatedNodes: [{ entityId: 13, uuid: 'en-leg-1', title: 'Legacy Paper 1', isPage: true }],
          },
        ],
        skippedCompletedCount: 0,
        resumedCount: 0,
        protectedPropCount: 0,
        protectedTagCount: 0,
      },
    });

    render(h(App, { controller, initialTab: 'zotero' }), container);
    await flushUi();

    const migrateBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Migrate legacy Zotero pages',
    ) as HTMLButtonElement;
    click(migrateBtn);
    await flushUi();

    const dialog = container.querySelector(
      '[role="dialog"][aria-label="Confirm Logseq Zotero Local migration"]',
    )!;
    expect(dialog.querySelector('.folio-modal-sub')?.textContent).toBe(
      'Found 6 legacy Zotero pages: 3 ready to migrate, 3 cannot be migrated yet.',
    );
    expect(dialog.querySelector('.folio-alert-title')?.textContent).toBe(
      '3 pages cannot be migrated yet',
    );
    expect(dialog.querySelector('.folio-kind-pill')).toBeNull();
    expect(
      dialog.querySelector('[data-failure-reason="duplicate_folio_page"] .folio-dup-reason')
        ?.textContent,
    ).toBe(
      'Duplicate of existing Folio page: Smart Notes (Folio) (merge or remove extra pages and rerun)',
    );
    expect(
      dialog.querySelector('[data-failure-reason="duplicate_legacy_pages"] .folio-dup-reason')
        ?.textContent,
    ).toBe('Shares item with other legacy pages: Legacy Paper 2 (keep one page and rerun)');
    expect(dialog.querySelector('.folio-modal-checkbox')?.textContent).toBe(
      'I have manually backed up my graph',
    );
    expect(
      Array.from(dialog.querySelectorAll('.folio-modal-foot button')).map((b) =>
        b.textContent?.trim(),
      ),
    ).toEqual(['Cancel', 'Start migration (3)']);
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
      {
        pageEntityId: 8,
        pageUuid: 'p-leg-1',
        pageTitle: 'Legacy Dup One',
        zoteroKey: 'DUPLEG99',
        reason: 'duplicate_legacy_pages',
        relatedNodes: [{ entityId: 9, uuid: 'p-leg-2', title: 'Legacy Dup Two', isPage: true }],
      },
      {
        pageEntityId: 9,
        pageUuid: 'p-leg-2',
        pageTitle: 'Legacy Dup Two',
        zoteroKey: 'DUPLEG99',
        reason: 'duplicate_legacy_pages',
        relatedNodes: [{ entityId: 8, uuid: 'p-leg-1', title: 'Legacy Dup One', isPage: true }],
      },
    ];
    const report: MigrationReport = {
      runId: 'mig-2',
      startedAt: '2026-12-31T10:00:00.000Z',
      finishedAt: '2026-12-31T10:05:00.000Z',
      status: 'partial_failure',
      totalCandidates: 7,
      succeededCount: 2,
      failedCount: 4,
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
    expect(migrateGroup.textContent).toContain('已迁移 2 篇 · 失败 4 篇 · 未处理 1 篇');
    const migrationSub = migrateGroup.querySelector('.folio-alert-sub')?.textContent ?? '';
    expect(migrationSub).toBe('远端未找到比例异常偏高，请核对当前连接的 Zotero 账户。');
    expect(migrationSub).not.toContain('Shift + 点击');

    const firstFailure = migrateGroup.querySelector('[data-failure-reason="duplicate_folio_page"]')!;
    expect(firstFailure.querySelector('.folio-dup-title-line .folio-kind-pill')).toBeNull();
    expect(firstFailure.querySelector('.folio-dup-title-line .folio-migration-key')?.textContent).toBe(
      'KEYA1234',
    );
    expect(countOccurrences(firstFailure.textContent ?? '', 'KEYA1234')).toBe(1);

    const reasonLines = firstFailure.querySelectorAll('.folio-dup-reason');
    expect(reasonLines).toHaveLength(1);
    expect(reasonLines[0]?.textContent).toBe(
      '与已有 Folio 页面重复：Rel 1 · Rel 2 · Rel 3 · +2 个页面 ▾（合并或移除多余页面后重跑）',
    );

    const relLinksBefore = Array.from(firstFailure.querySelectorAll('.folio-dup-reason .folio-node-link'));
    expect(relLinksBefore).toHaveLength(3);
    const moreBtn = firstFailure.querySelector('.folio-dup-more') as HTMLButtonElement;
    expect(moreBtn.textContent).toContain('+2');
    click(moreBtn);
    await flushUi();
    expect(firstFailure.querySelectorAll('.folio-dup-reason .folio-node-link')).toHaveLength(5);

    const pageLink = firstFailure.querySelector('.folio-dup-title-line .folio-node-link')!;
    expect(pageLink.getAttribute('title')).toContain('Shift + 点击');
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

    const dupLegacyRows = migrateGroup.querySelectorAll(
      '[data-failure-reason="duplicate_legacy_pages"]',
    );
    expect(dupLegacyRows).toHaveLength(1);
    expect(dupLegacyRows[0]?.querySelector('.folio-dup-title-line .folio-kind-pill')).toBeNull();
    expect(dupLegacyRows[0]?.querySelector('.folio-dup-title-line .folio-node-link')?.textContent).toBe(
      'Legacy Dup One',
    );
    expect(dupLegacyRows[0]?.querySelector('.folio-dup-reason')?.textContent).toBe(
      '与其他旧页指向同一条目：Legacy Dup Two（保留一页后重跑）',
    );
    expect(countOccurrences(migrateGroup.textContent ?? '', 'Legacy Dup One')).toBe(1);
    expect(countOccurrences(migrateGroup.textContent ?? '', 'Legacy Dup Two')).toBe(1);

    const resumedFailure = migrateGroup.querySelector(
      '[data-failure-reason="resumed_duplicate_conflict"]',
    )!;
    expect(resumedFailure.querySelector(':scope > .folio-dup-title-line .folio-kind-pill')).toBeNull();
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

    let dialog = container.querySelector('[role="dialog"][aria-label="确认清理旧 Logseq Zotero Local Schema"]')!;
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

    dialog = container.querySelector('[role="dialog"][aria-label="确认清理旧 Logseq Zotero Local Schema"]')!;
    expect(dialog.querySelector('.folio-modal-sub')?.textContent).toBe('共发现 2 个可清理项。');
    expect(dialog.textContent).not.toContain('Shift + 点击');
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
    expect(container.querySelector('[role="dialog"][aria-label="确认清理旧 Logseq Zotero Local Schema"]')).toBeNull();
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
      tooltip: 'Logseq Folio: 正在从 Logseq Zotero Local 迁移...',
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
        preflightFailures: [],
        skippedCompletedCount: 0,
        resumedCount: 0,
        protectedPropCount: 0,
        protectedTagCount: 0,
      },
    });
    await flushUi();
    expect(
      container.querySelector('[role="dialog"][aria-label="确认从 Logseq Zotero Local 迁移"]'),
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
      container.querySelector('[role="dialog"][aria-label="确认清理旧 Logseq Zotero Local Schema"]'),
    ).toBeNull();
  });
});
