import type {
  DisabledReason,
  ImportRunPhase,
  SyncReport,
  SyncRunPhase,
} from '../domain/types';
import type {
  ErrorDescriptor,
  LifecycleStatusName,
  ProgressDescriptor,
  ReaderListScope,
  SyncWarning,
  UnsupportedGraphReason,
  UserErrorPayload,
  ValidationIssue,
} from './descriptors';
import { enMessages } from './en';
import type { SupportedLocale } from './locale';
import { zhCNMessages } from './zh-CN';

export type SyncReportStatus = SyncReport['status'];

export interface I18nDictionary {
  readonly commands: {
    readonly syncNow: string;
    readonly openPanel: string;
  };
  readonly toolbar: {
    readonly unsupportedGraph: string;
    readonly syncing: (processedDocs: number, totalDocs: number) => string;
    readonly importing: (title: string) => string;
    readonly initializing: string;
    readonly booting: string;
    readonly disabledError: string;
    readonly disabledIdle: string;
    readonly lastSyncFailed: string;
    readonly enabled: string;
  };
  readonly configPage: {
    readonly noticeText: string;
  };
  readonly relativeTime: {
    readonly justNow: string;
    readonly minutesAgo: (minutes: number) => string;
    readonly hoursAgo: (hours: number) => string;
    readonly daysAgo: (days: number) => string;
  };
  readonly app: {
    readonly tabs: {
      readonly sync: string;
      readonly readwise: string;
      readonly schema: string;
    };
    readonly noGraphDetected: string;
    readonly actions: {
      readonly freshInstall: string;
      readonly invalidConfig: string;
      readonly verifyTokenAndInit: string;
      readonly booting: string;
      readonly unsupportedGraph: string;
      readonly initializing: string;
      readonly syncing: string;
      readonly importing: string;
      readonly saveSettings: string;
    };
    readonly settingsSaved: string;
    readonly pendingDefaultTags: (count: number) => string;
    readonly unsavedChanges: string;
    readonly footerMetaSeparator: string;
    readonly dialogAriaLabel: string;
    readonly navAriaLabel: string;
    readonly refreshingSchema: string;
    readonly refreshSchema: string;
    readonly closePanel: string;
    readonly unsupportedGraphTitle: string;
    readonly validationFailedTitle: string;
    readonly saveConfirm: {
      readonly ariaLabel: string;
      readonly title: string;
      readonly body: string;
      readonly cancel: string;
      readonly confirm: string;
    };
  };
  readonly syncStatus: {
    readonly booting: string;
    readonly initializingTitle: string;
    readonly initializingDesc: string;
    readonly configureButton: string;
    readonly syncingTitle: string;
    readonly cancelButton: string;
    readonly syncingProgressWithCount: (
      phaseLabel: string,
      processedDocs: number,
      totalDocs: number,
    ) => string;
    readonly importingTitle: string;
    readonly importingBadge: string;
    readonly importingDetail: (title: string, phaseLabel: string) => string;
    readonly autoSyncActiveTitle: string;
    readonly autoSyncActiveDesc: (minutes: number) => string;
    readonly nextSyncSuffix: (time: string) => string;
    readonly pauseAutoSync: string;
    readonly syncNow: string;
    readonly autoSyncPausedTitle: string;
    readonly autoSyncPausedDesc: (minutes: number) => string;
    readonly enableAutoSync: string;
    readonly lastSyncErrorPrefix: (time: string) => string;
    readonly lastSyncTitle: string;
    readonly lastSyncSummaryLine: (time: string, statusLabel: string, summary: string) => string;
    readonly lastSyncCompletedAt: (time: string) => string;
    readonly neverSynced: string;
    readonly warningsTitle: (count: number) => string;
    readonly codeMessageSeparator: string;
    readonly disabledReasons: Readonly<
      Record<DisabledReason, { readonly title: string; readonly detail: string }>
    >;
    readonly syncPhases: Readonly<Record<SyncRunPhase, string>>;
    readonly importPhases: Readonly<Record<ImportRunPhase, string>>;
    readonly reportStatuses: Readonly<Record<SyncReportStatus, string>>;
    readonly reportSummary: {
      readonly created: (count: number) => string;
      readonly updated: (count: number) => string;
      readonly failed: (count: number) => string;
      readonly separator: string;
      readonly cancelledEmpty: string;
      readonly empty: string;
    };
  };
  readonly readwise: {
    readonly cacheFreshness: {
      readonly empty: string;
      readonly fetching: string;
      readonly refreshing: string;
      readonly rebuilding: string;
      readonly readyComplete: string;
      readonly readyPartial: string;
      readonly readyPartialDetail: string;
    };
    readonly connection: {
      readonly sectionTitle: string;
      readonly tokenLabel: string;
      readonly tokenDesc: string;
      readonly getTokenLink: string;
      readonly tokenPlaceholder: string;
      readonly show: string;
      readonly hide: string;
      readonly testing: string;
      readonly testConnection: string;
      readonly testOk: string;
      readonly testError: (message: string) => string;
    };
    readonly syncSettings: {
      readonly sectionTitle: string;
      readonly pollIntervalLabel: string;
      readonly pollIntervalDesc: (minMinutes: number) => string;
      readonly excludePureFeedTitle: string;
      readonly excludePureFeedDesc: string;
      readonly includeHighlightsTitle: string;
      readonly includeHighlightsDesc: string;
      readonly includeDocNoteTitle: string;
      readonly includeDocNoteDesc: string;
      readonly syncTagsTitle: string;
      readonly syncTagsDesc: string;
      readonly syncTagsPlaceholder: string;
      readonly addButton: string;
      readonly removeTagAriaLabel: (tag: string) => string;
    };
    readonly importSettings: {
      readonly sectionTitle: string;
      readonly includePureFeedTitle: string;
      readonly includePureFeedDesc: string;
      readonly catalogCacheTitle: string;
      readonly scopeIncludesPureFeed: string;
      readonly scopeExcludesPureFeed: string;
      readonly docCount: (count: number) => string;
      readonly updatedAt: (time: string) => string;
      readonly rebuildingButton: string;
      readonly buildCacheButton: string;
      readonly rebuildCacheButton: string;
      readonly rebuildingFallback: string;
      readonly rebuildError: (message: string) => string;
      readonly cacheError: (message: string) => string;
    };
  };
  readonly schema: {
    readonly typeMismatch: (expectedType: string, actualType: string) => string;
    readonly cardinalityMismatch: (
      expectedCardinality: string,
      actualCardinality: string,
    ) => string;
    readonly enableTagAriaLabel: (tagName: string) => string;
    readonly tagSlotAriaLabel: (tagName: string) => string;
    readonly cardinalityMany: string;
    readonly cardinalityOne: string;
    readonly enablePropAriaLabel: (displayName: string, slot: string) => string;
    readonly propSlotAriaLabel: (displayName: string, slot: string) => string;
    readonly defaultNewNodeTag: string;
    readonly multiClassTagPickerAriaLabel: (displayName: string, slot: string) => string;
    readonly titleSanitizationTitle: string;
    readonly slashReplacementLabel: string;
    readonly hashReplacementLabel: string;
    readonly replacementDesc: string;
    readonly replacementPlaceholder: string;
    readonly referencePageTitle: string;
    readonly documentNoteBlockTitle: string;
    readonly highlightBlockTitle: string;
  };
  readonly searchSelect: {
    readonly defaultLabel: string;
    readonly notFoundInGraph: string;
    readonly incompatibleFallback: string;
    readonly optionsAriaLabel: (ariaLabel: string) => string;
    readonly searchAriaLabel: (ariaLabel: string) => string;
    readonly searchPlaceholder: string;
    readonly defaultOptionTitle: (label: string) => string;
    readonly noMatchingItems: string;
    readonly truncatedNotice: (matched: number, max: number) => string;
    readonly tagPickerNotAllowed: string;
    readonly tagPickerEmpty: string;
    readonly tagPickerPlaceholder: string;
    readonly tagPickerSectionLabel: string;
  };
  readonly importPicker: {
    readonly importPhases: Readonly<Record<ImportRunPhase, string>>;
    readonly freshness: {
      readonly fetchingLibrary: string;
      readonly fetchingAll: string;
      readonly fetchingWithCount: (detail: string, loadedCount: number) => string;
      readonly hydratingAnnotations: string;
      readonly expandingFeed: string;
      readonly rebuilding: (loadedCount: number) => string;
      readonly refreshing: string;
    };
    readonly empty: {
      readonly noMatches: string;
      readonly fetching: (loadedCount: number) => string;
      readonly preparing: string;
      readonly noneAvailable: string;
    };
    readonly count: {
      readonly showingOf: (max: number, total: number) => string;
      readonly matched: (total: number) => string;
      readonly total: (total: number) => string;
    };
    readonly dialogAriaLabel: string;
    readonly searchAriaLabel: string;
    readonly searchPlaceholder: string;
    readonly clearSearchAriaLabel: string;
    readonly importingBanner: (title: string, detail: string) => string;
    readonly importErrorPrefix: (title: string) => string;
    readonly openReadwiseSettings: string;
    readonly openSettings: string;
    readonly listAriaLabel: string;
    readonly importedPill: string;
    readonly localTitlePrefix: string;
    readonly actionUpdateAndRef: string;
    readonly actionImport: string;
    readonly hintSelect: string;
    readonly hintImport: string;
    readonly hintClose: string;
  };
  readonly descriptors: {
    readonly issueSeparator: string;
    readonly unsupportedGraphReasons: Readonly<Record<UnsupportedGraphReason, string>>;
    readonly listScopes: {
      readonly location: (location: string) => string;
      readonly category: (category: string) => string;
      readonly incremental: string;
      readonly full: string;
      readonly fetchDoc: string;
      readonly hydrateParents: string;
      readonly hydrateAnnotationParents: string;
      readonly hydrateIncrementalParents: string;
    };
    readonly progress: {
      readonly waitRateLimit: (scopeLabel: string, waitSeconds: number) => string;
      readonly waitRetry: (scopeLabel: string, waitSeconds: number, detail?: string) => string;
      readonly waitThrottle: (scopeLabel: string, waitSeconds: number) => string;
      readonly fetchingPage: (scopeLabel: string, pageCount: number, totalFetched: number) => string;
      readonly fetchedPage: (
        scopeLabel: string,
        pageCount: number,
        pageSize: number,
        totalFetched: number,
      ) => string;
      readonly retryingDoc: (remoteDocId: string) => string;
      readonly hydratingAnnotationParents: (current: number, total: number) => string;
      readonly hydratingHighlightParents: (current: number, total: number) => string;
      readonly hydratingAnnotatedDocs: (current: number, total: number) => string;
      readonly catalogFetchingAll: string;
      readonly catalogFetchingLibrary: string;
      readonly catalogFetchingLocation: (location: string) => string;
      readonly catalogHydratingAnnotations: string;
      readonly catalogExpandingFeed: string;
      readonly catalogRebuildingAll: string;
      readonly catalogRebuildingLibrary: string;
      readonly catalogRebuildingAnnotations: string;
      readonly reconcilingDocs: (admittedDocCount: number) => string;
      readonly applyingMutations: (totalPlans: number) => string;
    };
    readonly validationIssues: {
      readonly invalidTitleSanitization: string;
      readonly missingTag: (ident: string, slot: string) => string;
      readonly missingProperty: (ident: string, slot: string) => string;
      readonly incompatiblePropertyType: (
        ident: string,
        slot: string,
        actualType: string,
        expectedType: string,
      ) => string;
      readonly incompatiblePropertyCardinality: (
        ident: string,
        slot: string,
        actualCardinality: string,
        expectedCardinality: string,
      ) => string;
      readonly missingMultiClassDefault: (ident: string, slot: string) => string;
      readonly invalidMultiClassDefault: (
        configuredDefault: string,
        slot: string,
        allowedClasses: readonly string[],
      ) => string;
    };
    readonly syncWarnings: {
      readonly multiClassDefaultFallback: (
        propIdent: string,
        slot: string,
        fallbackTagIdent: string,
      ) => string;
      readonly invalidMultiClassDefaultFallback: (
        configuredDefault: string,
        slot: string,
        fallbackTagIdent: string,
      ) => string;
      readonly invalidDatetimeValue: (value: string, slot: string) => string;
    };
    readonly errors: {
      readonly configMissing: string;
      readonly configMalformed: (detail?: string) => string;
      readonly configMalformedJsonDecode: (detail?: string) => string;
      readonly configMalformedSchemaParse: (detail?: string) => string;
      readonly configBindingsInvalid: (formattedIssues: string) => string;
      readonly tokenMissing: string;
      readonly tokenInvalid: string;
      readonly rateLimited: string;
      readonly catalogRefreshFailed: string;
      readonly catalogError: string;
      readonly invalidLifecycleState: (
        operation: 'initialize' | 'save_config',
        status: LifecycleStatusName,
      ) => string;
      readonly graphChangedDuringOperation: (operation: 'initialize' | 'save_config') => string;
      readonly importPageUnresolved: (tempId: string) => string;
      readonly insertContextMissing: string;
      readonly insertBlockMissing: string;
      readonly insertUnsupportedFallback: string;
      readonly insertFailed: string;
      readonly pickerUnsupportedGraph: string;
      readonly pickerBooting: string;
      readonly pickerBusyImporting: string;
      readonly pickerTokenInvalidated: string;
      readonly pickerInvalidConfig: string;
      readonly pickerNotInitialized: string;
      readonly pickerGraphStateChanged: string;
      readonly importUnavailableBusy: string;
      readonly importUnavailableNotReady: string;
      readonly importUnavailableStateChanged: string;
      readonly importCancelledGraphChanged: string;
      readonly importCancelled: string;
      readonly importNotFound: string;
      readonly tokenRequiredBeforeInit: string;
    };
  };
}

export function getMessages(locale: SupportedLocale): I18nDictionary {
  switch (locale) {
    case 'zh-CN':
      return zhCNMessages;
    case 'en':
      return enMessages;
  }
}

export function formatUnsupportedGraphReason(
  locale: SupportedLocale,
  reason: UnsupportedGraphReason,
): string {
  return getMessages(locale).descriptors.unsupportedGraphReasons[reason];
}

export function formatReaderListScope(locale: SupportedLocale, scope: ReaderListScope): string {
  const scopes = getMessages(locale).descriptors.listScopes;
  switch (scope.kind) {
    case 'location':
      return scopes.location(scope.location);
    case 'category':
      return scopes.category(scope.category);
    case 'incremental':
      return scopes.incremental;
    case 'full':
      return scopes.full;
    case 'fetch_doc':
      return scopes.fetchDoc;
    case 'hydrate_parents':
      return scopes.hydrateParents;
    case 'hydrate_annotation_parents':
      return scopes.hydrateAnnotationParents;
    case 'hydrate_incremental_parents':
      return scopes.hydrateIncrementalParents;
  }
}

function resolveWaitSeconds(
  progress: { readonly waitSeconds: number; readonly resumeAtMs?: number },
  nowMs?: number,
): number {
  if (nowMs === undefined || progress.resumeAtMs === undefined) {
    return progress.waitSeconds;
  }
  return Math.min(
    progress.waitSeconds,
    Math.max(1, Math.ceil((progress.resumeAtMs - nowMs) / 1000)),
  );
}

export function formatProgress(
  locale: SupportedLocale,
  progress: ProgressDescriptor,
  nowMs?: number,
): string {
  const dict = getMessages(locale).descriptors.progress;
  switch (progress.kind) {
    case 'wait_rate_limit':
      return dict.waitRateLimit(
        formatReaderListScope(locale, progress.scope),
        resolveWaitSeconds(progress, nowMs),
      );
    case 'wait_retry':
      return dict.waitRetry(
        formatReaderListScope(locale, progress.scope),
        resolveWaitSeconds(progress, nowMs),
        progress.detail,
      );
    case 'wait_throttle':
      return dict.waitThrottle(
        formatReaderListScope(locale, progress.scope),
        resolveWaitSeconds(progress, nowMs),
      );
    case 'fetching_page':
      return dict.fetchingPage(
        formatReaderListScope(locale, progress.scope),
        progress.pageCount,
        progress.totalFetched,
      );
    case 'fetched_page':
      return dict.fetchedPage(
        formatReaderListScope(locale, progress.scope),
        progress.pageCount,
        progress.pageSize,
        progress.totalFetched,
      );
    case 'retrying_doc':
      return dict.retryingDoc(progress.remoteDocId);
    case 'hydrating_annotation_parents':
      return dict.hydratingAnnotationParents(progress.current, progress.total);
    case 'hydrating_highlight_parents':
      return dict.hydratingHighlightParents(progress.current, progress.total);
    case 'hydrating_annotated_docs':
      return dict.hydratingAnnotatedDocs(progress.current, progress.total);
    case 'catalog_fetching_all':
      return dict.catalogFetchingAll;
    case 'catalog_fetching_library':
      return dict.catalogFetchingLibrary;
    case 'catalog_fetching_location':
      return dict.catalogFetchingLocation(progress.location);
    case 'catalog_hydrating_annotations':
      return dict.catalogHydratingAnnotations;
    case 'catalog_expanding_feed':
      return dict.catalogExpandingFeed;
    case 'catalog_rebuilding_all':
      return dict.catalogRebuildingAll;
    case 'catalog_rebuilding_library':
      return dict.catalogRebuildingLibrary;
    case 'catalog_rebuilding_annotations':
      return dict.catalogRebuildingAnnotations;
    case 'reconciling_docs':
      return dict.reconcilingDocs(progress.admittedDocCount);
    case 'applying_mutations':
      return dict.applyingMutations(progress.totalPlans);
  }
}

export function formatValidationIssue(locale: SupportedLocale, issue: ValidationIssue): string {
  const issues = getMessages(locale).descriptors.validationIssues;
  switch (issue.code) {
    case 'INVALID_TITLE_SANITIZATION':
      return issues.invalidTitleSanitization;
    case 'MISSING_TAG':
      return issues.missingTag(issue.ident, issue.slot);
    case 'MISSING_PROPERTY':
      return issues.missingProperty(issue.ident, issue.slot);
    case 'INCOMPATIBLE_PROPERTY_TYPE':
      return issues.incompatiblePropertyType(
        issue.ident,
        issue.slot,
        issue.actualType,
        issue.expectedType,
      );
    case 'INCOMPATIBLE_PROPERTY_CARDINALITY':
      return issues.incompatiblePropertyCardinality(
        issue.ident,
        issue.slot,
        issue.actualCardinality,
        issue.expectedCardinality,
      );
    case 'MISSING_MULTI_CLASS_DEFAULT':
      return issues.missingMultiClassDefault(issue.ident, issue.slot);
    case 'INVALID_MULTI_CLASS_DEFAULT':
      return issues.invalidMultiClassDefault(
        issue.configuredDefault,
        issue.slot,
        issue.allowedClasses,
      );
  }
}

export function formatSyncWarning(locale: SupportedLocale, warning: SyncWarning): string {
  const warnings = getMessages(locale).descriptors.syncWarnings;
  switch (warning.code) {
    case 'MULTI_CLASS_DEFAULT_FALLBACK':
      return warnings.multiClassDefaultFallback(
        warning.propIdent,
        warning.slot,
        warning.fallbackTagIdent,
      );
    case 'INVALID_MULTI_CLASS_DEFAULT_FALLBACK':
      return warnings.invalidMultiClassDefaultFallback(
        warning.configuredDefault,
        warning.slot,
        warning.fallbackTagIdent,
      );
    case 'INVALID_DATETIME_VALUE':
      return warnings.invalidDatetimeValue(warning.value, warning.slot);
  }
}

export function formatErrorDescriptor(
  locale: SupportedLocale,
  descriptor: ErrorDescriptor,
): string {
  const { issueSeparator, errors } = getMessages(locale).descriptors;
  switch (descriptor.kind) {
    case 'config_missing':
      return errors.configMissing;
    case 'config_malformed':
      if (descriptor.errorKind === 'json_decode') {
        return errors.configMalformedJsonDecode(descriptor.detail);
      }
      if (descriptor.errorKind === 'schema_parse') {
        return errors.configMalformedSchemaParse(descriptor.detail);
      }
      return errors.configMalformed(descriptor.detail);
    case 'config_bindings_invalid':
      return errors.configBindingsInvalid(
        descriptor.issues.map((issue) => formatValidationIssue(locale, issue)).join(issueSeparator),
      );
    case 'token_missing':
      return errors.tokenMissing;
    case 'token_invalid':
      return errors.tokenInvalid;
    case 'rate_limited':
      return errors.rateLimited;
    case 'catalog_refresh_failed':
      return errors.catalogRefreshFailed;
    case 'catalog_error':
      return errors.catalogError;
    case 'invalid_lifecycle_state':
      return errors.invalidLifecycleState(descriptor.operation, descriptor.status);
    case 'graph_changed_during_operation':
      return errors.graphChangedDuringOperation(descriptor.operation);
    case 'import_page_unresolved':
      return errors.importPageUnresolved(descriptor.tempId);
    case 'insert_context_missing':
      return errors.insertContextMissing;
    case 'insert_block_missing':
      return errors.insertBlockMissing;
    case 'insert_unsupported_fallback':
      return errors.insertUnsupportedFallback;
    case 'insert_failed':
      return errors.insertFailed;
    case 'picker_unsupported_graph':
      return errors.pickerUnsupportedGraph;
    case 'picker_booting':
      return errors.pickerBooting;
    case 'picker_busy_importing':
      return errors.pickerBusyImporting;
    case 'picker_token_invalidated':
      return errors.pickerTokenInvalidated;
    case 'picker_invalid_config':
      return errors.pickerInvalidConfig;
    case 'picker_not_initialized':
      return errors.pickerNotInitialized;
    case 'picker_graph_state_changed':
      return errors.pickerGraphStateChanged;
    case 'import_unavailable_busy':
      return errors.importUnavailableBusy;
    case 'import_unavailable_not_ready':
      return errors.importUnavailableNotReady;
    case 'import_unavailable_state_changed':
      return errors.importUnavailableStateChanged;
    case 'import_cancelled_graph_changed':
      return errors.importCancelledGraphChanged;
    case 'import_cancelled':
      return errors.importCancelled;
    case 'import_not_found':
      return errors.importNotFound;
    case 'token_required_before_init':
      return errors.tokenRequiredBeforeInit;
    case 'raw':
      return descriptor.detail;
  }
}

export function formatUserError(locale: SupportedLocale, error: UserErrorPayload): string {
  const message = formatErrorDescriptor(locale, error.descriptor);
  if (message.length > 0) {
    return message;
  }
  return error.rawDetail ?? error.code;
}

export function formatRelativeTimeText(
  locale: SupportedLocale,
  isoOrMs: string | number,
  nowMs: number,
): string {
  const targetMs = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(targetMs)) {
    return '';
  }
  const units = getMessages(locale).relativeTime;
  const diffMs = nowMs - targetMs;
  if (diffMs < 60_000) {
    return units.justNow;
  }
  if (diffMs < 3_600_000) {
    return units.minutesAgo(Math.floor(diffMs / 60_000));
  }
  if (diffMs < 86_400_000) {
    return units.hoursAgo(Math.floor(diffMs / 3_600_000));
  }
  if (diffMs < 30 * 86_400_000) {
    return units.daysAgo(Math.floor(diffMs / 86_400_000));
  }
  return new Date(targetMs).toISOString().slice(0, 10);
}
