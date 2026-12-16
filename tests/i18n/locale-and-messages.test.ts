import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCALE,
  resolveLocale,
  type SupportedLocale,
} from '../../src/i18n/locale';
import {
  redactDescriptor,
  redactWarning,
  type ErrorDescriptor,
  type ProgressDescriptor,
  type ReaderListScope,
  type SyncWarning,
  type UnsupportedGraphReason,
  type ValidationIssue,
  type ValidationWarning,
} from '../../src/i18n/descriptors';
import {
  formatErrorDescriptor,
  formatProgress,
  formatReaderListScope,
  formatRelativeTimeText,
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
  const scopes: readonly ReaderListScope[] = [
    { kind: 'location', location: 'new' },
    { kind: 'category', category: 'highlight' },
    { kind: 'incremental' },
    { kind: 'full' },
    { kind: 'fetch_doc' },
    { kind: 'hydrate_parents' },
    { kind: 'hydrate_annotation_parents' },
    { kind: 'hydrate_incremental_parents' },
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
      slot: 'docTags',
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
      slot: 'docTags',
      ident: ':user.property/tags',
      configuredDefault: ':user.class/OldTag',
      allowedClasses: [':user.class/Topic', ':user.class/Area'],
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
      slot: 'docTags',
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
    { kind: 'token_required_before_init' },
    { kind: 'raw', detail: 'Network timeout' },
  ];

  const unsupportedReasons: readonly UnsupportedGraphReason[] = [
    'not_db_graph',
    'no_active_graph',
  ];

  it.each(LOCALES)('formats all descriptors cleanly in %s', (locale) => {
    const messages = getMessages(locale);

    for (const scope of scopes) {
      expect(formatReaderListScope(locale, scope).trim().length).toBeGreaterThan(0);
    }
    for (const progress of progressSamples) {
      expect(formatProgress(locale, progress).trim().length).toBeGreaterThan(0);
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
    }
  });
});
