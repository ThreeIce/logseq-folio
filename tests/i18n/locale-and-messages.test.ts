import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCALE,
  resolveLocale,
  type SupportedLocale,
} from '../../src/i18n/locale';
import {
  SOURCE_ERROR_CODES,
  redactDescriptor,
  redactWarning,
  type ErrorDescriptor,
  type LifecycleStatusName,
  type ProgressDescriptor,
  type SourceFetchScope,
  type SourceLifecycleStatusName,
  type SyncWarning,
  type UnsupportedGraphReason,
  type ValidationIssue,
  type ValidationWarning,
} from '../../src/i18n/descriptors';
import {
  formatErrorDescriptor,
  formatLifecycleStatus,
  formatProgress,
  formatProgressDescriptor,
  formatReaderListScope,
  formatRelativeTimeText,
  formatSourceFetchScope,
  formatSourceStatus,
  formatSyncWarning,
  formatUnsupportedGraphReason,
  formatValidationIssue,
  getMessages,
} from '../../src/i18n/dictionary';

const LOCALES: readonly SupportedLocale[] = ['en', 'zh-CN'];

describe('resolveLocale', () => {
  it('defaults to en', () => {
    expect(DEFAULT_LOCALE).toBe('en');
  });

  it.each([
    'zh',
    'zh-CN',
    'zh_CN',
    'zh-cn',
    'ZH_cn',
    '  zh-CN  ',
    'zh-Hans',
    'zh-Hans-CN',
    'zh-hans-sg',
    'zh-SG',
  ])('maps %s to zh-CN', (input) => {
    expect(resolveLocale(input)).toBe('zh-CN');
  });

  it.each([
    'zh-TW',
    'zh_TW',
    'zh-Hant',
    'zh-Hant-TW',
    'zh-HK',
    'zh-MO',
    'zh-Hant-HK',
    'zh-yue',
    'en',
    'en-US',
    'ja',
    '',
    '   ',
    null,
    undefined,
    0,
    42,
    Number.NaN,
    {},
    [],
  ])('falls back to en for %s', (input) => {
    expect(resolveLocale(input)).toBe('en');
  });
});

describe('i18n dictionaries and formatters', () => {
  const scopes: readonly SourceFetchScope[] = [
    { kind: 'location', location: 'new' },
    { kind: 'category', category: 'highlight' },
    { kind: 'incremental' },
    { kind: 'full' },
    { kind: 'fetch_doc' },
    { kind: 'collections' },
    { kind: 'deleted' },
    { kind: 'hydrate_parents' },
    { kind: 'hydrate_children' },
    { kind: 'hydrate_annotation_parents' },
    { kind: 'hydrate_incremental_parents' },
  ];

  const lifecycleStatuses: readonly LifecycleStatusName[] = [
    'booting',
    'unsupported_graph',
    'uninitialized',
    'initializing',
    'invalid_config',
    'ready',
    'disconnected',
    'idle',
    'queued',
    'syncing',
    'importing',
    'disabled',
    'enabled',
  ];

  const sourceStatuses: readonly SourceLifecycleStatusName[] = [
    'disconnected',
    'idle',
    'queued',
    'syncing',
    'importing',
  ];

  const progressSamples: readonly ProgressDescriptor[] = [
    { kind: 'wait_rate_limit', scope: { kind: 'full' }, waitSeconds: 5 },
    { kind: 'wait_retry', scope: { kind: 'incremental' }, waitSeconds: 3, detail: 'HTTP 502' },
    { kind: 'wait_retry', scope: { kind: 'fetch_doc' }, waitSeconds: 2 },
    { kind: 'wait_throttle', scope: { kind: 'location', location: 'later' }, waitSeconds: 1 },
    {
      kind: 'fetching_page',
      scope: { kind: 'category', category: 'highlight' },
      pageCount: 2,
      totalFetched: 100,
    },
    {
      kind: 'fetched_page',
      scope: { kind: 'hydrate_parents' },
      pageCount: 2,
      pageSize: 50,
      totalFetched: 150,
    },
    { kind: 'retrying_doc', remoteDocId: 'doc-1' },
    { kind: 'hydrating_annotation_parents', current: 1, total: 4 },
    { kind: 'hydrating_highlight_parents', current: 2, total: 5 },
    { kind: 'hydrating_annotated_docs', current: 3, total: 6 },
    { kind: 'catalog_fetching_all' },
    { kind: 'catalog_fetching_library' },
    { kind: 'catalog_fetching_location', location: 'archive' },
    { kind: 'catalog_hydrating_annotations' },
    { kind: 'catalog_expanding_feed' },
    { kind: 'catalog_rebuilding_all' },
    { kind: 'catalog_rebuilding_library' },
    { kind: 'catalog_rebuilding_annotations' },
    { kind: 'reconciling_docs', admittedDocCount: 12 },
    { kind: 'applying_mutations', totalPlans: 8 },
  ];

  const validationIssues: readonly ValidationIssue[] = [
    {
      code: 'INVALID_TITLE_SANITIZATION',
      slot: 'titleSanitization',
      ident: 'titleSanitization',
    },
    { code: 'MISSING_TAG', slot: 'reference', ident: ':plugin.class.logseq-folio/Reference' },
    {
      code: 'SHARED_TAG_DISABLED',
      slot: 'reference',
      ident: ':plugin.class.logseq-folio/Reference',
    },
    { code: 'MISSING_PROPERTY', slot: 'author', ident: ':plugin.property.logseq-folio/author' },
    {
      code: 'INCOMPATIBLE_PROPERTY_TYPE',
      slot: 'sourceUrl',
      ident: ':user.property/link',
      actualType: 'default',
      expectedType: 'url',
    },
    {
      code: 'INCOMPATIBLE_PROPERTY_CARDINALITY',
      slot: 'readwiseTags',
      ident: ':user.property/tag',
      actualCardinality: 'one',
      expectedCardinality: 'many',
    },
    {
      code: 'MISSING_MULTI_CLASS_DEFAULT',
      slot: 'author',
      ident: ':user.property/creator',
    },
    {
      code: 'INVALID_MULTI_CLASS_DEFAULT',
      slot: 'zoteroTags',
      ident: ':user.property/tags',
      configuredDefault: ':user.class/OldTag',
      allowedClasses: [':user.class/Topic', ':user.class/Area'],
    },
    {
      code: 'DEFAULT_PROPERTY_NAME_CONFLICT',
      slot: 'title',
      ident: ':plugin.property.logseq-folio/title',
      displayName: 'Title',
      conflictingIdent: ':user.property/title',
      conflictingTitle: 'Title',
      compatible: true,
      actualType: 'default',
      actualCardinality: 'one',
      expectedType: 'default',
      expectedCardinality: 'one',
    },
    {
      code: 'DEFAULT_PROPERTY_NAME_CONFLICT',
      slot: 'author',
      ident: ':plugin.property.logseq-folio/author',
      displayName: 'Author',
      conflictingIdent: ':user.property/author',
      conflictingTitle: 'Author',
      compatible: false,
      actualType: 'default',
      actualCardinality: 'one',
      expectedType: 'node',
      expectedCardinality: 'many',
    },
    {
      code: 'DEFAULT_TAG_NAME_CONFLICT',
      slot: 'reference',
      ident: ':plugin.class.logseq-folio/Reference',
      displayName: 'Reference',
      conflictingIdent: ':user.class/Reference',
      conflictingTitle: 'Reference',
    },
  ];

  const validationWarnings: readonly ValidationWarning[] = [
    {
      code: 'MULTI_CLASS_DEFAULT_FALLBACK',
      slot: 'author',
      propIdent: ':user.property/creator',
      fallbackTagIdent: ':user.class/Person',
    },
    {
      code: 'INVALID_MULTI_CLASS_DEFAULT_FALLBACK',
      slot: 'zoteroCollections',
      configuredDefault: ':user.class/OldTag',
      fallbackTagIdent: ':user.class/Topic',
    },
  ];

  const syncWarnings: readonly SyncWarning[] = [
    ...validationWarnings,
    {
      code: 'INVALID_DATETIME_VALUE',
      slot: 'savedAt',
      value: 'not-a-date',
    },
  ];

  const errorDescriptors: readonly ErrorDescriptor[] = [
    { kind: 'config_missing' },
    { kind: 'config_malformed' },
    { kind: 'config_malformed', errorKind: 'json_decode', detail: 'Unexpected token' },
    { kind: 'config_malformed', errorKind: 'schema_parse', detail: 'Missing schemaVersion' },
    { kind: 'config_bindings_invalid', issues: validationIssues },
    { kind: 'token_missing' },
    { kind: 'token_invalid' },
    { kind: 'rate_limited' },
    { kind: 'catalog_refresh_failed' },
    { kind: 'catalog_error' },
    { kind: 'invalid_lifecycle_state', operation: 'initialize', status: 'enabled' },
    { kind: 'invalid_lifecycle_state', operation: 'save_config', status: 'disabled' },
    { kind: 'invalid_lifecycle_state', operation: 'initialize', status: 'uninitialized' },
    { kind: 'invalid_lifecycle_state', operation: 'save_config', status: 'ready' },
    { kind: 'invalid_lifecycle_state', operation: 'save_config', status: 'disconnected' },
    { kind: 'invalid_lifecycle_state', operation: 'save_config', status: 'idle' },
    { kind: 'invalid_lifecycle_state', operation: 'save_config', status: 'queued' },
    { kind: 'invalid_lifecycle_state', operation: 'save_config', status: 'syncing' },
    { kind: 'invalid_lifecycle_state', operation: 'save_config', status: 'importing' },
    { kind: 'graph_changed_during_operation', operation: 'initialize' },
    { kind: 'graph_changed_during_operation', operation: 'save_config' },
    { kind: 'import_page_unresolved', tempId: 'temp-page-1' },
    { kind: 'insert_context_missing' },
    { kind: 'insert_block_missing' },
    { kind: 'insert_unsupported_fallback' },
    { kind: 'insert_failed' },
    { kind: 'picker_unsupported_graph' },
    { kind: 'picker_booting' },
    { kind: 'picker_busy_importing' },
    { kind: 'picker_token_invalidated' },
    { kind: 'picker_invalid_config' },
    { kind: 'picker_not_initialized' },
    { kind: 'picker_graph_state_changed' },
    { kind: 'import_unavailable_busy' },
    { kind: 'import_unavailable_not_ready' },
    { kind: 'import_unavailable_state_changed' },
    { kind: 'import_cancelled_graph_changed' },
    { kind: 'import_cancelled' },
    { kind: 'import_not_found' },
    {
      kind: 'import_duplicate_page',
      conflict: {
        kind: 'page',
        sourceId: 'readwise-reader',
        key: 'readwise-reader:doc:doc-1',
        remoteDocId: 'doc-1',
        docTitle: 'Duplicate Paper',
        copies: [
          { entityId: 1, uuid: 'u-1', title: 'Duplicate Paper', isPage: true },
          { entityId: 2, uuid: 'u-2', title: 'Duplicate Paper Copy', isPage: true },
        ],
      },
    },
    { kind: 'token_required_before_init' },
    { kind: 'schema_not_initialized' },
    { kind: 'source_schema_invalid', sourceId: 'readwise-reader', issues: validationIssues },
    { kind: 'source_schema_invalid', sourceId: 'zotero', issues: validationIssues },
    { kind: 'source_schema_invalid', sourceId: 'zotero', issues: [] },
    { kind: 'source_schema_not_initialized', sourceId: 'readwise-reader' },
    { kind: 'source_schema_not_initialized', sourceId: 'zotero' },
    { kind: 'source_not_configured' },
    { kind: 'source_not_configured', sourceId: 'readwise-reader' },
    { kind: 'source_not_configured', sourceId: 'zotero' },
    { kind: 'zotero_key_invalid' },
    { kind: 'zotero_permission_library_denied' },
    { kind: 'main_operation_busy', activeOpKind: 'sync' },
    { kind: 'main_operation_busy', activeOpKind: 'sync', sourceId: 'readwise-reader' },
    { kind: 'main_operation_busy', activeOpKind: 'sync', sourceId: 'zotero' },
    { kind: 'main_operation_busy', activeOpKind: 'import' },
    { kind: 'main_operation_busy', activeOpKind: 'import', sourceId: 'readwise-reader' },
    { kind: 'main_operation_busy', activeOpKind: 'import', sourceId: 'zotero' },
    { kind: 'main_operation_busy', activeOpKind: 'schema_init' },
    { kind: 'main_operation_busy', activeOpKind: 'schema_save' },
    { kind: 'main_operation_busy', activeOpKind: 'migration' },
    { kind: 'main_operation_busy', activeOpKind: 'legacy_schema_cleanup' },
    { kind: 'raw', detail: 'Network timeout' },
  ];

  const unsupportedReasons: readonly UnsupportedGraphReason[] = [
    'not_db_graph',
    'no_active_graph',
  ];

  it.each(LOCALES)('formats all descriptors cleanly in %s', (locale) => {
    const messages = getMessages(locale);

    for (const scope of scopes) {
      const formatted = formatSourceFetchScope(locale, scope);
      expect(formatted.trim().length).toBeGreaterThan(0);
      expect(formatReaderListScope(locale, scope)).toBe(formatted);
    }
    for (const status of lifecycleStatuses) {
      expect(formatLifecycleStatus(locale, status).trim().length).toBeGreaterThan(0);
    }
    for (const status of sourceStatuses) {
      expect(formatSourceStatus(locale, status)).toBe(formatLifecycleStatus(locale, status));
    }
    for (const progress of progressSamples) {
      const formatted = formatProgress(locale, progress);
      expect(formatted.trim().length).toBeGreaterThan(0);
      expect(formatProgressDescriptor(locale, progress)).toBe(formatted);
    }
    for (const issue of validationIssues) {
      expect(formatValidationIssue(locale, issue).trim().length).toBeGreaterThan(0);
    }
    for (const warning of syncWarnings) {
      expect(formatSyncWarning(locale, warning).trim().length).toBeGreaterThan(0);
    }
    for (const error of errorDescriptors) {
      expect(formatErrorDescriptor(locale, error).trim().length).toBeGreaterThan(0);
    }
    for (const reason of unsupportedReasons) {
      const body = formatUnsupportedGraphReason(locale, reason);
      expect(body.trim().length).toBeGreaterThan(0);
      expect(body).not.toBe(messages.app.unsupportedGraphTitle);
    }

    const zoteroDescriptors: readonly ErrorDescriptor[] = [
      { kind: 'token_missing', sourceId: 'zotero' },
      { kind: 'token_invalid', sourceId: 'zotero' },
      { kind: 'picker_token_invalidated', sourceId: 'zotero' },
      { kind: 'import_not_found', sourceId: 'zotero' },
      { kind: 'main_operation_busy', activeOpKind: 'sync', sourceId: 'zotero' },
      { kind: 'main_operation_busy', activeOpKind: 'import', sourceId: 'zotero' },
      { kind: 'main_operation_busy', activeOpKind: 'schema_init' },
      { kind: 'main_operation_busy', activeOpKind: 'schema_save' },
      { kind: 'main_operation_busy', activeOpKind: 'migration' },
      { kind: 'main_operation_busy', activeOpKind: 'legacy_schema_cleanup' },
      { kind: 'rate_limited' },
      { kind: 'picker_not_initialized' },
      {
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
      { kind: 'source_schema_not_initialized', sourceId: 'zotero' },
      { kind: 'catalog_refresh_failed' },
      { kind: 'catalog_error' },
    ];
    for (const descriptor of zoteroDescriptors) {
      expect(formatErrorDescriptor(locale, descriptor)).not.toMatch(/readwise/i);
    }
    expect(
      formatProgress(locale, {
        kind: 'wait_rate_limit',
        scope: { kind: 'incremental' },
        waitSeconds: 3,
      }),
    ).not.toMatch(/readwise/i);
    expect(formatProgress(locale, { kind: 'catalog_fetching_all' })).not.toMatch(/readwise/i);
  });

  it.each(LOCALES)('formats relativeTime units deterministically in %s', (locale) => {
    const nowMs = Date.UTC(2026, 5, 15, 12, 0, 0);

    const justNow = formatRelativeTimeText(locale, nowMs - 10_000, nowMs);
    const fiveMinutes = formatRelativeTimeText(locale, nowMs - 5 * 60_000, nowMs);
    const threeHours = formatRelativeTimeText(locale, nowMs - 3 * 3_600_000, nowMs);
    const fourDays = formatRelativeTimeText(locale, nowMs - 4 * 86_400_000, nowMs);
    const oldDate = formatRelativeTimeText(locale, nowMs - 40 * 86_400_000, nowMs);
    const invalidDate = formatRelativeTimeText(locale, 'invalid-date', nowMs);

    expect(justNow.trim().length).toBeGreaterThan(0);
    expect(fiveMinutes).toContain('5');
    expect(threeHours).toContain('3');
    expect(fourDays).toContain('4');
    expect(oldDate).toBe('2026-05-06');
    expect(invalidDate).toBe('');
  });

  it('keeps English schema mismatch strings, placeholders, and glossary terms aligned', () => {
    const en = getMessages('en');
    const zh = getMessages('zh-CN');

    expect(en.schema.typeMismatch('url', 'default')).toBe('Type: need url (got default)');
    expect(en.schema.cardinalityMismatch('many', 'one')).toBe('Card.: need many (got one)');
    expect(en.schema.replacementPlaceholder).toBe('Omit');
    expect(zh.schema.replacementPlaceholder).toBe('留空');

    expect(en.readwise.syncSettings.includeHighlightsTitle).toContain('Highlight');
    expect(en.readwise.syncSettings.includeDocNoteTitle).toContain('Document Note');
    expect(en.readwise.importSettings.includePureFeedDesc).toContain('Catalog Cache');
    expect(en.readwise.importSettings.includePureFeedDesc).toContain('Sync Scope');
  });

  it('maintains full key and type parity between en and zh-CN dictionaries', () => {
    const en = getMessages('en');
    const zh = getMessages('zh-CN');

    const checkParity = (a: unknown, b: unknown, path: string): void => {
      expect(typeof a, `type mismatch at ${path}`).toBe(typeof b);
      if (typeof a === 'string') {
        expect(a.trim().length, `empty en string at ${path}`).toBeGreaterThan(0);
        expect((b as string).trim().length, `empty zh string at ${path}`).toBeGreaterThan(0);
        return;
      }
      if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
        const aKeys = Object.keys(a).sort();
        const bKeys = Object.keys(b).sort();
        expect(aKeys, `key mismatch at ${path}`).toEqual(bKeys);
        for (const key of aKeys) {
          checkParity(
            (a as Record<string, unknown>)[key],
            (b as Record<string, unknown>)[key],
            path ? `${path}.${key}` : key,
          );
        }
      }
    };

    checkParity(en, zh, '');
  });

  it('exposes exact multi-source, Schema, Zotero, SyncStatus, and ImportPicker labels', () => {
    const en = getMessages('en');
    const zh = getMessages('zh-CN');

    expect(zh.app.tabs).toEqual({
      sync: '同步状态',
      readwise: 'Readwise',
      zotero: 'Zotero',
      schema: 'Schema',
    });
    expect(en.app.tabs).toEqual({
      sync: 'Sync Status',
      readwise: 'Readwise',
      zotero: 'Zotero',
      schema: 'Schema',
    });

    expect(zh.commands.importFromZotero).toBe('import from zotero');
    expect(en.commands.importFromZotero).toBe('import from zotero');

    expect(zh.schema.preserveTaxonomyHierarchy).toBe('标签与目录保留 / 层级');
    expect(en.schema.preserveTaxonomyHierarchy).toBe('Preserve / hierarchy for tags & collections');
    expect(zh.schema.sections.common).toBe('通用属性');
    expect(en.schema.sections.common).toBe('Common properties');
    expect(zh.schema.sections.readwise).toBe('Readwise');
    expect(zh.schema.sections.zotero).toBe('Zotero');
    expect(zh.schema.sourceTagLabels).toEqual({
      reference: '文献页面 Tag',
      documentNote: '文档笔记块 Tag',
      highlight: '高亮摘录块 Tag',
    });
    expect(en.schema.sourceTagLabels).toEqual({
      reference: 'Reference Page Tag',
      documentNote: 'Document Note Block Tag',
      highlight: 'Highlight Block Tag',
    });
    expect(zh.schema.followShared).toBe('跟随共享');
    expect(en.schema.followShared).toBe('Follow Shared');
    expect(zh.schema.followSharedDisabledWarning).toBe('共享 Tag 已禁用，请取消勾选或改选具体 Tag');
    expect(en.schema.followSharedDisabledWarning).toBe(
      'Shared tag is disabled; uncheck this slot or select a specific tag',
    );
    expect(zh.schema.sourceDefaultTagTrigger('ZoteroReference')).toBe('默认 · #ZoteroReference');
    expect(en.schema.sourceDefaultTagTrigger('ZoteroReference')).toBe('Default · #ZoteroReference');
    expect(zh.schema.enableSourceTagAriaLabel('文献页面 Tag')).toBe('启用 文献页面 Tag');
    expect(en.schema.enableSourceTagAriaLabel('Reference Page Tag')).toBe(
      'Enable Reference Page Tag',
    );
    expect(zh.schema.sourceTagSlotAriaLabel('文献页面 Tag')).toBe('Tag 槽位 文献页面 Tag');
    expect(en.schema.sourceTagSlotAriaLabel('Reference Page Tag')).toBe(
      'Tag slot Reference Page Tag',
    );
    expect(zh.searchSelect.followSharedOptionTitle('Reference')).toBe('跟随共享 · #Reference');
    expect(en.searchSelect.followSharedOptionTitle('Reference')).toBe('Follow Shared · #Reference');
    expect(Object.keys(zh.schema.props)).toHaveLength(16);
    expect(zh.schema.props).toEqual({
      title: 'Title',
      author: 'Author',
      sourceUrl: 'Source URL',
      publication: 'Publication',
      summary: 'Summary',
      publishedDate: 'Published Date',
      savedAt: 'Saved At',
      doi: 'DOI',
      isbn: 'ISBN',
      citationKey: 'Citation Key',
      folioSources: 'Folio Sources',
      readwiseTags: 'Readwise Tags',
      readerUrl: 'Reader URL',
      zoteroTags: 'Zotero Tags',
      zoteroCollections: 'Zotero Collections',
      zoteroUrl: 'Zotero URL',
    });
    expect(zh.schema.authorIncludeAllRoles).toBe('包含所有创作者角色');
    expect(en.schema.authorIncludeAllRoles).toBe('Include all creator roles');
    expect(zh.schema.zoteroTagsExcludeAuto).toBe('排除自动标签');
    expect(en.schema.zoteroTagsExcludeAuto).toBe('Exclude automatic tags');
    expect(zh.schema.defaultSharedTags).toBe('→ 默认 Tags');
    expect(en.schema.defaultSharedTags).toBe('→ Default Tags');
    expect(zh.schema.defaultSharedCollections).toBe('→ 默认 Collections');
    expect(en.schema.defaultSharedCollections).toBe('→ Default Collections');
    expect(zh.schema.initSchema).toBe('初始化 Schema');
    expect(zh.schema.saveSchema).toBe('保存 Schema');

    expect(zh.zotero.connection.notesPermissionWarning).toBe(
      '未授予笔记读取权限，HTML 子笔记将无法同步',
    );
    expect(zh.zotero.connection.connectedAs('alice', '12345')).toContain('alice');
    expect(zh.zotero.connection.connectedAs(null, '12345')).toContain('12345');
    expect(zh.zotero.syncSettings.syncTags).toBe('同步标签（仅填写后生效，字面匹配）');
    expect(zh.zotero.syncSettings.syncCollections).toBe(
      '同步 Collection（仅选择后生效，含子目录）',
    );
    expect(zh.zotero.importSettings.rebuildCache).toBe('重建本地缓存');

    expect(zh.syncStatus.queued).toBe('排队中');
    expect(zh.syncStatus.disconnected).toBe('未连接');
    expect(zh.syncStatus.configureSource).toBe('前往配置');
    expect(zh.syncStatus.autoSync).toBe('自动同步');
    expect(zh.syncStatus.cancelSync).toBe('取消');

    expect(zh.importPicker.bySource.zotero.searchPlaceholder).toBe(
      '搜索 Zotero 文献（标题、作者、DOI、ISBN、Citation Key、Collection、标签）...',
    );
    expect(en.importPicker.bySource.zotero.searchPlaceholder).toBe(
      'Search Zotero items (title, author, DOI, ISBN, citation key, collection, tags)...',
    );
    expect(zh.importPicker.goToZotero).toBe('前往 Zotero 设置');
    expect(en.importPicker.goToZotero).toBe('Open Zotero settings');

    expect(zh.zoteroMigration.sectionTitle).toBe('从 Logseq Zotero Local 迁移');
    expect(en.zoteroMigration.sectionTitle).toBe('Migrate from Logseq Zotero Local');
    expect(zh.zoteroMigration.migrateRow.cancelButton).toBe('取消迁移');
    expect(en.zoteroMigration.migrateRow.cancelButton).toBe('Cancel migration');
    expect(zh.zoteroMigration.migrationReport.subtitleWithFailures).toBe(
      '失败页面已保留原样，处理后可重跑迁移。',
    );
    expect(en.zoteroMigration.migrationReport.subtitleWithFailures).toBe(
      'Failed pages were left unchanged; resolve the issues and rerun.',
    );
    expect(zh.zoteroMigration.migrationReport.subtitleAccountMismatchWithFailures).toBe(
      '远端未找到比例异常偏高，请核对当前连接的 Zotero 账户。',
    );
    expect(en.zoteroMigration.migrationReport.subtitleAccountMismatchWithFailures).toBe(
      'An unusually high share of items were not found remotely. Please verify the connected Zotero account.',
    );
    expect(zh.zoteroMigration.migrationReport.subtitleWithFailures).not.toContain('Shift + 点击');
    expect(en.zoteroMigration.migrationReport.subtitleWithFailures).not.toContain('Shift + Click');
    expect(zh.zoteroMigration.migrationReport.subtitleAccountMismatchWithFailures).not.toContain(
      'Shift + 点击',
    );
    expect(en.zoteroMigration.migrationReport.subtitleAccountMismatchWithFailures).not.toContain(
      'Shift + Click',
    );
    expect(zh.zoteroMigration.migrationReport.linkTitle).toContain('Shift + 点击');
    expect(en.zoteroMigration.migrationReport.linkTitle).toContain('Shift + Click');
    expect(zh.zoteroMigration.migrationReport.relatedFormat).toEqual({
      duplicateFolioPrefix: '与已有 Folio 页面重复',
      duplicateFolioAdvice: '合并或移除多余页面后重跑',
      duplicateLegacyPrefix: '与其他旧页指向同一条目',
      duplicateLegacyAdvice: '保留一页后重跑',
    });
    expect(en.zoteroMigration.migrationReport.relatedFormat).toEqual({
      duplicateFolioPrefix: 'Duplicate of existing Folio page',
      duplicateFolioAdvice: 'merge or remove extra pages and rerun',
      duplicateLegacyPrefix: 'Shares item with other legacy pages',
      duplicateLegacyAdvice: 'keep one page and rerun',
    });
    expect(zh.zoteroMigration.migrationModal.emptySummary).toBe(
      '未在活跃图谱中检测到待迁移的旧 Logseq Zotero Local 页面。',
    );
    expect(en.zoteroMigration.migrationModal.emptySummary).toBe(
      'No legacy Logseq Zotero Local pages were found to migrate in the active graph.',
    );
    expect(zh.zoteroMigration.migrationModal.allBlockedSummary(4)).toBe(
      '共检测到 4 篇旧 Zotero 页面，当前均无法迁移，请先处理以下问题后重试。',
    );
    expect(en.zoteroMigration.migrationModal.allBlockedSummary(4)).toBe(
      'Found 4 legacy Zotero pages. None can be migrated yet; resolve the issues below and retry.',
    );
    expect(zh.zoteroMigration.migrationModal.mixedSummary(8, 4, 4)).toBe(
      '共检测到 8 篇旧 Zotero 页面，其中 4 篇可迁移，4 篇暂时无法迁移。',
    );
    expect(en.zoteroMigration.migrationModal.mixedSummary(8, 4, 4)).toBe(
      'Found 8 legacy Zotero pages: 4 ready to migrate, 4 cannot be migrated yet.',
    );
    expect(zh.zoteroMigration.migrationModal.allRunnableSummary(7)).toBe(
      '共检测到 7 篇旧 Zotero 页面，确认后将原地刷新数据并清理非受保护旧字段。',
    );
    expect(en.zoteroMigration.migrationModal.allRunnableSummary(7)).toBe(
      'Found 7 legacy Zotero pages to migrate in place and clear unprotected legacy fields.',
    );
    expect(zh.zoteroMigration.migrationModal.blockedCardTitle(4)).toBe('4 篇页面暂时无法迁移');
    expect(en.zoteroMigration.migrationModal.blockedCardTitle(4)).toBe(
      '4 pages cannot be migrated yet',
    );
    expect(zh.zoteroMigration.migrationModal.backupCheckboxLabel).toBe('我已手动备份图谱');
    expect(en.zoteroMigration.migrationModal.backupCheckboxLabel).toBe(
      'I have manually backed up my graph',
    );
    expect(zh.zoteroMigration.migrationModal.confirm(4)).toBe('开始迁移 (4)');
    expect(en.zoteroMigration.migrationModal.confirm(4)).toBe('Start migration (4)');
    expect(zh.zoteroMigration.cleanupReport.kindLabels).toEqual({ tag: '标签', property: '属性' });
    expect(en.zoteroMigration.cleanupReport.kindLabels).toEqual({ tag: 'Tag', property: 'Prop' });
    expect(zh.zoteroMigration.cleanupModal.allSafeSummary(3)).toBe(
      '共发现 3 个旧插件属性与标签，当前均可安全清理。',
    );
    expect(en.zoteroMigration.cleanupModal.allSafeSummary(3)).toBe(
      'Found 3 legacy properties and tags. All can be safely cleaned up.',
    );
    expect(zh.zoteroMigration.cleanupModal.hasInUseSummary(5)).toBe('共发现 5 个可清理项。');
    expect(en.zoteroMigration.cleanupModal.hasInUseSummary(5)).toBe('Found 5 cleanable items.');
    expect(zh.zoteroMigration.cleanupModal.itemLinkTitle(':p/a')).toContain('Shift + 点击');
    expect(en.zoteroMigration.cleanupModal.itemLinkTitle(':p/a')).toContain('Shift + Click');
    expect(zh.zoteroMigration.cleanupModal.inUseCardTitle(4)).toBe(
      '4 个旧 Schema 仍在图谱中被使用',
    );
    expect(en.zoteroMigration.cleanupModal.inUseCardTitle(4)).toBe(
      '4 legacy schema items still in use',
    );
    expect(zh.zoteroMigration.cleanupModal.protectedCardTitle(2)).toBe(
      '2 个旧 Schema 正被 Folio 使用，本次将保留',
    );
    expect(en.zoteroMigration.cleanupModal.protectedCardTitle(2)).toBe(
      '2 legacy schema items used by Folio will be kept',
    );
    expect(zh.zoteroMigration.cleanupModal.refCount(3)).toBe('3 处使用');
    expect(en.zoteroMigration.cleanupModal.refCount(1)).toBe('1 use');
    expect(en.zoteroMigration.cleanupModal.refCount(3)).toBe('3 uses');
    expect(zh.zoteroMigration.cleanupModal.protectedSlotMeta('Title')).toBe('用于 Title');
    expect(en.zoteroMigration.cleanupModal.protectedSlotMeta('Title')).toBe('Used by Title');
    expect(zh.zoteroMigration.cleanupModal.cleanUnusedOnly(19)).toBe('仅清理未使用 (19)');
    expect(en.zoteroMigration.cleanupModal.cleanUnusedOnly(19)).toBe('Clean unused only (19)');
    expect(zh.zoteroMigration.cleanupModal.forceDeleteAll(23)).toBe('强制删除全部 (23)');
    expect(en.zoteroMigration.cleanupModal.forceDeleteAll(23)).toBe('Force delete all (23)');
    expect(zh.zoteroMigration.cleanupModal.confirmCleanup(19)).toBe('确认清理 (19)');
    expect(en.zoteroMigration.cleanupModal.confirmCleanup(19)).toBe('Confirm cleanup (19)');

    expect(SOURCE_ERROR_CODES.sourceSchemaInvalid).toBe('SOURCE_SCHEMA_INVALID');
    expect(SOURCE_ERROR_CODES.sourceSchemaNotInitialized).toBe('SOURCE_SCHEMA_NOT_INITIALIZED');

    expect(zh.app.actions.enableSource).toBe('启用');
    expect(zh.app.actions.disableSource).toBe('禁用');
    expect(zh.app.actions.enabling).toBe('启用中...');
    expect(zh.app.actions.disabling).toBe('禁用中...');
    expect(en.app.actions.enableSource).toBe('Enable');
    expect(en.app.actions.disableSource).toBe('Disable');
    expect(en.app.actions.enabling).toBe('Enabling...');
    expect(en.app.actions.disabling).toBe('Disabling...');

    expect(zh.app.sourceSchemaInitialized).toBe('来源 Schema 已初始化');
    expect(en.app.sourceSchemaInitialized).toBe('Source schema initialized');
    expect(zh.app.sourceEnabled).toBe('来源已启用');
    expect(en.app.sourceEnabled).toBe('Source enabled');
    expect(zh.app.sourceDisabled).toBe('来源已禁用');
    expect(en.app.sourceDisabled).toBe('Source disabled');
    expect(zh.app.sourceSavedAndDisabledEmptyCredentials).toBe('设置已保存；凭据为空，来源已禁用');
    expect(en.app.sourceSavedAndDisabledEmptyCredentials).toBe(
      'Settings saved; credentials are empty, source disabled',
    );
    expect(zh.app.sourceSavedAndDisabledInvalidCredentials('HTTP 401')).toBe(
      '设置已保存；凭据无效，来源已禁用：HTTP 401',
    );
    expect(zh.app.sourceSavedAndDisabledInvalidCredentials('   ')).toBe(
      '设置已保存；凭据无效，来源已禁用',
    );
    expect(en.app.sourceSavedAndDisabledInvalidCredentials('HTTP 401')).toBe(
      'Settings saved; credentials are invalid, source disabled: HTTP 401',
    );
    expect(en.app.sourceSavedAndDisabledInvalidCredentials('   ')).toBe(
      'Settings saved; credentials are invalid, source disabled',
    );

    expect(zh.schema.sourceSectionTitle).toBe('Schema');
    expect(en.schema.sourceSectionTitle).toBe('Schema');
    expect(zh.zoteroMigration.migrateRow.hintNeedSourceSchema).toBe('请先初始化 Zotero Schema。');
    expect(en.zoteroMigration.migrateRow.hintNeedSourceSchema).toBe(
      'Initialize Zotero schema first.',
    );
    expect(zh.zoteroMigration.migrateRow.hintNeedZoteroEnabled).toBe('请先启用 Zotero。');
    expect(en.zoteroMigration.migrateRow.hintNeedZoteroEnabled).toBe('Enable Zotero first.');

    const sampleIssue: ValidationIssue = {
      code: 'MISSING_PROPERTY',
      slot: 'zoteroUrl',
      ident: ':plugin.property.logseq-folio/zotero-url',
    };
    const zhInvalid = formatErrorDescriptor('zh-CN', {
      kind: 'source_schema_invalid',
      sourceId: 'zotero',
      issues: [sampleIssue],
    });
    const enInvalid = formatErrorDescriptor('en', {
      kind: 'source_schema_invalid',
      sourceId: 'zotero',
      issues: [sampleIssue],
    });
    expect(zhInvalid).toContain('Zotero');
    expect(zhInvalid).toContain(formatValidationIssue('zh-CN', sampleIssue));
    expect(zhInvalid).not.toContain('已自动禁用');
    expect(enInvalid).toContain('Zotero');
    expect(enInvalid).toContain(formatValidationIssue('en', sampleIssue));
    expect(enInvalid).not.toMatch(/automatically disabled/i);

    const zhNotInit = formatErrorDescriptor('zh-CN', {
      kind: 'source_schema_not_initialized',
      sourceId: 'readwise-reader',
    });
    const enNotInit = formatErrorDescriptor('en', {
      kind: 'source_schema_not_initialized',
      sourceId: 'readwise-reader',
    });
    expect(zhNotInit).toContain('Readwise');
    expect(zhNotInit).not.toContain('已自动禁用');
    expect(enNotInit).toContain('Readwise');
    expect(enNotInit).not.toMatch(/automatically disabled/i);

    const reasons = [
      'duplicate_folio_page',
      'duplicate_legacy_pages',
      'same_page_key_conflict',
      'same_page_anchor_conflict',
      'invalid_or_unsupported',
      'not_found_remote',
      'resumed_duplicate_conflict',
      'fetch_or_write_error',
    ] as const;
    const subReasons = [
      undefined,
      'invalid_key_format',
      'group_library',
      'child_item',
      'not_found',
      'trashed',
      'unsupported_item_type',
    ] as const;
    for (const reason of reasons) {
      for (const subReason of subReasons) {
        expect(
          zh.zoteroMigration.migrationReport.reasonText(reason, subReason).trim().length,
        ).toBeGreaterThan(0);
        expect(
          en.zoteroMigration.migrationReport.reasonText(reason, subReason).trim().length,
        ).toBeGreaterThan(0);
      }
    }
  });

  it.each(LOCALES)(
    'provides plain-language duplicateConflicts and alert copy without Anchor jargon in %s',
    (locale) => {
      const m = getMessages(locale);
      const samples = [
        m.toolbar.warning,
        m.toolbar.partialFailure,
        m.alerts.expand,
        m.alerts.collapse,
        m.alerts.dismiss,
        m.duplicateConflicts.kinds.page,
        m.duplicateConflicts.kinds.document_note,
        m.duplicateConflicts.kinds.highlight,
        m.duplicateConflicts.kinds.highlight_note,
        m.duplicateConflicts.kinds.container,
        m.duplicateConflicts.containerRoles.documentNotes,
        m.duplicateConflicts.containerRoles.highlights,
        m.duplicateConflicts.headerTitle({ page: 2, block: 0, container: 0 }),
        m.duplicateConflicts.headerTitle({ page: 0, block: 3, container: 0 }),
        m.duplicateConflicts.headerTitle({ page: 0, block: 0, container: 1 }),
        m.duplicateConflicts.headerTitle({ page: 1, block: 2, container: 1 }),
        m.duplicateConflicts.headerSubtitle,
        m.duplicateConflicts.pageReason(2),
        m.duplicateConflicts.blockReason(2),
        m.duplicateConflicts.containerReason(2, m.duplicateConflicts.containerRoles.highlights),
        m.duplicateConflicts.moreCopies(2),
        m.duplicateConflicts.collapseCopies,
        m.duplicateConflicts.copyLinkTitle,
        m.duplicateConflicts.untitledCopy,
        m.duplicateConflicts.inPagePrefix('My Page'),
        m.duplicateConflicts.importPageTitle(2),
        m.duplicateConflicts.importPageSubtitle,
        m.duplicateConflicts.syncSummaryOnlyDuplicates('Zotero', 2),
        m.duplicateConflicts.syncSummaryOnlyFailures('Zotero', 1),
        m.duplicateConflicts.syncSummaryFatal('Zotero'),
        m.duplicateConflicts.syncSummaryMixed('Zotero', 1, 2),
        m.duplicateConflicts.importBlockSkipToast('My Paper', 2),
        m.duplicateConflicts.docDuplicateErrorSummary(2),
      ];

      for (const sample of samples) {
        expect(sample.trim().length).toBeGreaterThan(0);
        expect(sample).not.toMatch(/anchor/i);
      }
      expect(SOURCE_ERROR_CODES.duplicateSourceAnchor).toBe('DUPLICATE_SOURCE_ANCHOR');
    },
  );
});

describe('redactDescriptor and redactWarning', () => {
  const secretToken = 'secret-readwise-token-xyz123';
  const secrets = [secretToken];

  it('scrubs secrets from wait_retry.detail', () => {
    const descriptor: ProgressDescriptor = {
      kind: 'wait_retry',
      scope: { kind: 'incremental' },
      waitSeconds: 3,
      detail: `Failed request Authorization: Token ${secretToken} with ${secretToken}`,
    };

    const redacted = redactDescriptor(descriptor, secrets);
    expect(redacted.kind).toBe('wait_retry');
    if (redacted.kind === 'wait_retry') {
      expect(redacted.detail).not.toContain(secretToken);
      expect(redacted.detail).toContain('[REDACTED]');
    }
  });

  it('scrubs secrets from INVALID_DATETIME_VALUE.value and other SyncWarnings', () => {
    const datetimeWarning: SyncWarning = {
      code: 'INVALID_DATETIME_VALUE',
      slot: 'savedAt',
      value: `bad-date-${secretToken}`,
    };
    const redactedDatetime = redactWarning(datetimeWarning, secrets);
    expect(redactedDatetime.code).toBe('INVALID_DATETIME_VALUE');
    if (redactedDatetime.code === 'INVALID_DATETIME_VALUE') {
      expect(redactedDatetime.value).not.toContain(secretToken);
      expect(redactedDatetime.value).toContain('[REDACTED]');
    }

    const fallbackWarning: SyncWarning = {
      code: 'INVALID_MULTI_CLASS_DEFAULT_FALLBACK',
      slot: 'author',
      configuredDefault: `tag-${secretToken}`,
      fallbackTagIdent: `fallback-${secretToken}`,
    };
    const redactedFallback = redactWarning(fallbackWarning, secrets);
    if (redactedFallback.code === 'INVALID_MULTI_CLASS_DEFAULT_FALLBACK') {
      expect(redactedFallback.configuredDefault).not.toContain(secretToken);
      expect(redactedFallback.fallbackTagIdent).not.toContain(secretToken);
    }
  });

  it('scrubs secrets from config_malformed.detail, config_bindings_invalid, and raw error details', () => {
    const malformed: ErrorDescriptor = {
      kind: 'config_malformed',
      errorKind: 'schema_parse',
      detail: `Invalid token ${secretToken} in config`,
    };
    const redactedMalformed = redactDescriptor(malformed, secrets);
    expect(redactedMalformed.kind).toBe('config_malformed');
    if (redactedMalformed.kind === 'config_malformed') {
      expect(redactedMalformed.detail).not.toContain(secretToken);
      expect(redactedMalformed.detail).toContain('[REDACTED]');
    }

    const rawError: ErrorDescriptor = {
      kind: 'raw',
      detail: `Authorization: Bearer ${secretToken} rejected for ${secretToken}`,
    };
    const redactedRaw = redactDescriptor(rawError, secrets);
    expect(redactedRaw.kind).toBe('raw');
    if (redactedRaw.kind === 'raw') {
      expect(redactedRaw.detail).not.toContain(secretToken);
      expect(redactedRaw.detail).toContain('[REDACTED]');
    }

    const bindingsInvalid: ErrorDescriptor = {
      kind: 'config_bindings_invalid',
      issues: [
        {
          code: 'INVALID_MULTI_CLASS_DEFAULT',
          slot: 'author',
          ident: `prop-${secretToken}`,
          configuredDefault: `def-${secretToken}`,
          allowedClasses: [`cls-${secretToken}`],
        },
        {
          code: 'DEFAULT_PROPERTY_NAME_CONFLICT',
          slot: 'title',
          ident: `prop-${secretToken}`,
          displayName: `Title-${secretToken}`,
          conflictingIdent: `conflict-prop-${secretToken}`,
          conflictingTitle: `ConflictTitle-${secretToken}`,
          compatible: true,
          actualType: 'default',
          actualCardinality: 'one',
          expectedType: 'default',
          expectedCardinality: 'one',
        },
        {
          code: 'DEFAULT_TAG_NAME_CONFLICT',
          slot: 'reference',
          ident: `tag-${secretToken}`,
          displayName: `Ref-${secretToken}`,
          conflictingIdent: `conflict-tag-${secretToken}`,
          conflictingTitle: `ConflictRef-${secretToken}`,
        },
      ],
    };
    const redactedBindings = redactDescriptor(bindingsInvalid, secrets);
    if (redactedBindings.kind === 'config_bindings_invalid') {
      const issue = redactedBindings.issues[0];
      expect(issue).toBeDefined();
      if (issue?.code === 'INVALID_MULTI_CLASS_DEFAULT') {
        expect(issue.ident).not.toContain(secretToken);
        expect(issue.configuredDefault).not.toContain(secretToken);
        expect(issue.allowedClasses[0]).not.toContain(secretToken);
      }
      const propConflict = redactedBindings.issues[1];
      expect(propConflict?.code).toBe('DEFAULT_PROPERTY_NAME_CONFLICT');
      if (propConflict?.code === 'DEFAULT_PROPERTY_NAME_CONFLICT') {
        expect(propConflict.ident).not.toContain(secretToken);
        expect(propConflict.displayName).not.toContain(secretToken);
        expect(propConflict.conflictingIdent).not.toContain(secretToken);
        expect(propConflict.conflictingTitle).not.toContain(secretToken);
      }
      const tagConflict = redactedBindings.issues[2];
      expect(tagConflict?.code).toBe('DEFAULT_TAG_NAME_CONFLICT');
      if (tagConflict?.code === 'DEFAULT_TAG_NAME_CONFLICT') {
        expect(tagConflict.ident).not.toContain(secretToken);
        expect(tagConflict.displayName).not.toContain(secretToken);
        expect(tagConflict.conflictingIdent).not.toContain(secretToken);
        expect(tagConflict.conflictingTitle).not.toContain(secretToken);
      }
    }

    const dupPageError: ErrorDescriptor = {
      kind: 'import_duplicate_page',
      conflict: {
        kind: 'page',
        sourceId: 'readwise-reader',
        key: `readwise-reader:doc:${secretToken}`,
        remoteDocId: `doc-${secretToken}`,
        docTitle: `Secret Title ${secretToken}`,
        snippet: `Secret Snippet ${secretToken}`,
        copies: [
          {
            entityId: 1,
            uuid: 'u-1',
            title: `Copy ${secretToken}`,
            isPage: true,
            pageTitle: `Host ${secretToken}`,
          },
        ],
      },
    };
    const redactedDupPage = redactDescriptor(dupPageError, secrets);
    expect(redactedDupPage.kind).toBe('import_duplicate_page');
    if (redactedDupPage.kind === 'import_duplicate_page') {
      expect(redactedDupPage.conflict.key).not.toContain(secretToken);
      expect(redactedDupPage.conflict.remoteDocId).not.toContain(secretToken);
      expect(redactedDupPage.conflict.docTitle).not.toContain(secretToken);
      expect(redactedDupPage.conflict.snippet).not.toContain(secretToken);
      expect(redactedDupPage.conflict.copies[0]?.title).not.toContain(secretToken);
      expect(redactedDupPage.conflict.copies[0]?.pageTitle).not.toContain(secretToken);
    }

    const sourceSchemaInvalid: ErrorDescriptor = {
      kind: 'source_schema_invalid',
      sourceId: 'zotero',
      issues: [
        {
          code: 'MISSING_PROPERTY',
          slot: 'zoteroUrl',
          ident: `prop-${secretToken}`,
        },
        {
          code: 'SHARED_TAG_DISABLED',
          slot: 'reference',
          ident: `shared-tag-${secretToken}`,
        },
        {
          code: 'DEFAULT_PROPERTY_NAME_CONFLICT',
          slot: 'zoteroTags',
          ident: `prop-${secretToken}`,
          displayName: `Tags-${secretToken}`,
          conflictingIdent: `conflict-${secretToken}`,
          conflictingTitle: `Conflict-${secretToken}`,
          compatible: true,
          actualType: 'node',
          actualCardinality: 'many',
          expectedType: 'node',
          expectedCardinality: 'many',
        },
      ],
    };
    const redactedSourceSchemaInvalid = redactDescriptor(sourceSchemaInvalid, secrets);
    expect(redactedSourceSchemaInvalid.kind).toBe('source_schema_invalid');
    if (redactedSourceSchemaInvalid.kind === 'source_schema_invalid') {
      const missingIssue = redactedSourceSchemaInvalid.issues[0];
      expect(missingIssue?.code).toBe('MISSING_PROPERTY');
      if (missingIssue?.code === 'MISSING_PROPERTY') {
        expect(missingIssue.ident).not.toContain(secretToken);
        expect(missingIssue.ident).toContain('[REDACTED]');
      }
      const sharedDisabledIssue = redactedSourceSchemaInvalid.issues[1];
      expect(sharedDisabledIssue?.code).toBe('SHARED_TAG_DISABLED');
      if (sharedDisabledIssue?.code === 'SHARED_TAG_DISABLED') {
        expect(sharedDisabledIssue.ident).not.toContain(secretToken);
        expect(sharedDisabledIssue.ident).toContain('[REDACTED]');
      }
      const conflictIssue = redactedSourceSchemaInvalid.issues[2];
      expect(conflictIssue?.code).toBe('DEFAULT_PROPERTY_NAME_CONFLICT');
      if (conflictIssue?.code === 'DEFAULT_PROPERTY_NAME_CONFLICT') {
        expect(conflictIssue.ident).not.toContain(secretToken);
        expect(conflictIssue.displayName).not.toContain(secretToken);
        expect(conflictIssue.conflictingIdent).not.toContain(secretToken);
        expect(conflictIssue.conflictingTitle).not.toContain(secretToken);
      }
    }

    const sourceSchemaNotInit: ErrorDescriptor = {
      kind: 'source_schema_not_initialized',
      sourceId: 'readwise-reader',
    };
    expect(redactDescriptor(sourceSchemaNotInit, secrets)).toEqual(sourceSchemaNotInit);
  });
});
