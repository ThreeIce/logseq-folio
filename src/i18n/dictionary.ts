import type {
  ImportRunPhase,
  PublicPropSlot,
  PublicTagSlot,
  SourceId,
  SyncReport,
  SyncRunPhase,
} from '../domain/types';
import type {
  LegacySchemaItemKind,
} from '../migration/legacy-schema-audit';
import type {
  MigrationFailureReason,
  MigrationFailureSubReason,
} from '../migration/legacy-zotero-domain';
import type {
  ErrorDescriptor,
  LifecycleStatusName,
  MainOperationKind,
  ProgressDescriptor,
  ReaderListScope,
  SourceFetchScope,
  SourceLifecycleStatusName,
  SyncWarning,
  UnsupportedGraphReason,
  UserErrorPayload,
  ValidationIssue,
} from './descriptors';
import { enMessages } from './en';
import type { SupportedLocale } from './locale';
import { zhCNMessages } from './zh-CN';

export type SyncReportStatus = SyncReport['status'];

export type DisabledReasonKey =
  | 'fresh_install'
  | 'device_join'
  | 'token_missing'
  | 'token_invalidated'
  | 'user_disabled'
  | 'invalid_config';

export interface I18nDictionary {
  readonly commands: {
    readonly syncNow: string;
    readonly openPanel: string;
    readonly importFromZotero: string;
  };
  readonly toolbar: {
    readonly unsupportedGraph: string;
    readonly syncing: (processedDocs: number, totalDocs: number) => string;
    readonly syncingSource: (
      sourceLabel: string,
      processedDocs: number,
      totalDocs: number,
    ) => string;
    readonly importing: (title: string) => string;
    readonly importingSource: (sourceLabel: string, title: string) => string;
    readonly initializing: string;
    readonly savingSchema: string;
    readonly migratingZotero: string;
    readonly cleaningLegacySchema: string;
    readonly booting: string;
    readonly uninitialized: string;
    readonly pendingSchemaInit: string;
    readonly invalidConfig: string;
    readonly disabledError: string;
    readonly disabledIdle: string;
    readonly lastSyncFailed: string;
    readonly partialFailure: string;
    readonly warning: string;
    readonly enabled: string;
  };
  readonly alerts: {
    readonly expand: string;
    readonly collapse: string;
    readonly dismiss: string;
  };
  readonly duplicateConflicts: {
    readonly kinds: {
      readonly page: string;
      readonly document_note: string;
      readonly highlight: string;
      readonly highlight_note: string;
      readonly container: string;
    };
    readonly containerRoles: {
      readonly documentNotes: string;
      readonly highlights: string;
    };
    readonly headerTitle: (counts: {
      readonly page: number;
      readonly block: number;
      readonly container: number;
    }) => string;
    readonly headerSubtitle: string;
    readonly pageReason: (count: number) => string;
    readonly blockReason: (count: number) => string;
    readonly containerReason: (count: number, roleLabel: string) => string;
    readonly moreCopies: (rest: number) => string;
    readonly collapseCopies: string;
    readonly copyLinkTitle: string;
    readonly untitledCopy: string;
    readonly inPagePrefix: (pageTitle: string) => string;
    readonly importPageTitle: (count: number) => string;
    readonly importPageSubtitle: string;
    readonly syncSummaryOnlyDuplicates: (sourceLabel: string, count: number) => string;
    readonly syncSummaryOnlyFailures: (sourceLabel: string, failedCount: number) => string;
    readonly syncSummaryFatal: (sourceLabel: string) => string;
    readonly syncSummaryMixed: (
      sourceLabel: string,
      failedCount: number,
      dupCount: number,
    ) => string;
    readonly importBlockSkipToast: (docTitle: string, count: number) => string;
    readonly docDuplicateErrorSummary: (count: number) => string;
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
      readonly zotero: string;
      readonly schema: string;
    };
    readonly sources: Readonly<Record<SourceId, string>>;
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
      readonly initSchema: string;
      readonly saveSchema: string;
      readonly saveSourceSettings: string;
      readonly enableSource: string;
      readonly disableSource: string;
      readonly enabling: string;
      readonly disabling: string;
      readonly saving: string;
    };
    readonly settingsSaved: string;
    readonly schemaInitialized: string;
    readonly sourceSchemaInitialized: string;
    readonly sourceEnabled: string;
    readonly sourceDisabled: string;
    readonly sourceSavedAndDisabledEmptyCredentials: string;
    readonly sourceSavedAndDisabledInvalidCredentials: (detail: string) => string;
    readonly pendingDefaultTags: (count: number) => string;
    readonly dialogAriaLabel: string;
    readonly navAriaLabel: string;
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
    readonly initializingSchemaDesc: string;
    readonly uninitializedTitle: string;
    readonly uninitializedDesc: string;
    readonly pendingSchemaInitTitle: string;
    readonly pendingSchemaInitDesc: string;
    readonly invalidConfigTitle: string;
    readonly invalidConfigDesc: string;
    readonly goToSchema: string;
    readonly sources: Readonly<Record<SourceId, string>>;
    readonly queued: string;
    readonly queuedDesc: string;
    readonly disconnected: string;
    readonly disconnectedNotConfiguredDesc: (sourceLabel: string) => string;
    readonly disconnectedDisabledDesc: (sourceLabel: string) => string;
    readonly disconnectedSchemaUninitializedDesc: (sourceLabel: string) => string;
    readonly disconnectedSchemaPendingDesc: (sourceLabel: string) => string;
    readonly disconnectedSchemaInvalidDesc: (sourceLabel: string) => string;
    readonly disconnectedSharedSchemaPausedDesc: (sourceLabel: string) => string;
    readonly disconnectedTokenInvalidatedDesc: (sourceLabel: string) => string;
    readonly configureSource: string;
    readonly autoSync: string;
    readonly cancelSync: string;
    readonly syncingSourceTitle: (sourceLabel: string) => string;
    readonly importingSourceTitle: (sourceLabel: string) => string;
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
    readonly lastSyncTitle: string;
    readonly lastSyncSummaryLine: (time: string, statusLabel: string, summary: string) => string;
    readonly lastSyncStatusOnly: (time: string, statusLabel: string) => string;
    readonly lastSyncCompletedAt: (time: string) => string;
    readonly neverSynced: string;
    readonly syncErrorsTitle: (count: number) => string;
    readonly syncErrorsSubtitle: string;
    readonly syncFatalTitle: string;
    readonly syncFatalWithErrorsTitle: (count: number) => string;
    readonly warningsTitle: (count: number) => string;
    readonly codeMessageSeparator: string;
    readonly disabledReasons: Readonly<
      Record<DisabledReasonKey, { readonly title: string; readonly detail: string }>
    >;
    readonly syncPhases: Readonly<Record<SyncRunPhase, string>>;
    readonly syncPhasesBySource: Readonly<Record<SourceId, Readonly<Record<SyncRunPhase, string>>>>;
    readonly importPhases: Readonly<Record<ImportRunPhase, string>>;
    readonly reportStatuses: Readonly<Record<SyncReportStatus, string>>;
    readonly reportStatusPartiallySkipped: string;
    readonly reportSummary: {
      readonly created: (count: number) => string;
      readonly updated: (count: number) => string;
      readonly failed: (count: number) => string;
      readonly skippedDuplicate: (count: number) => string;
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
  readonly zotero: {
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
      readonly apiKeyLabel: string;
      readonly apiKeyDesc: string;
      readonly apiKeyPlaceholder: string;
      readonly createKeyLink: string;
      readonly show: string;
      readonly hide: string;
      readonly testing: string;
      readonly testConnection: string;
      readonly testOk: string;
      readonly testError: (message: string) => string;
      readonly connectedAs: (username: string | null, userId: string) => string;
      readonly notesPermissionWarning: string;
      readonly saveSettings: string;
      readonly notConnected: string;
    };
    readonly syncSettings: {
      readonly sectionTitle: string;
      readonly pollIntervalLabel: string;
      readonly pollIntervalDesc: (minMinutes: number) => string;
      readonly includeWithHighlights: string;
      readonly includeWithHighlightsDesc: string;
      readonly includeWithDocumentNote: string;
      readonly includeWithDocumentNoteDesc: string;
      readonly syncTags: string;
      readonly syncTagsDesc: string;
      readonly syncTagsPlaceholder: string;
      readonly addButton: string;
      readonly removeTagAriaLabel: (tag: string) => string;
      readonly syncCollections: string;
      readonly syncCollectionsDesc: string;
      readonly syncCollectionsPlaceholder: string;
      readonly searchCollectionsPlaceholder: string;
      readonly selectedCollectionsCount: (count: number) => string;
      readonly includedByParent: string;
      readonly includedByParentTitle: (parentPath: string) => string;
      readonly refreshCollections: string;
      readonly loadingCollections: string;
      readonly noCollections: string;
      readonly removeCollectionAriaLabel: (name: string) => string;
      readonly unknownCollectionLabel: (key: string) => string;
    };
    readonly importSettings: {
      readonly sectionTitle: string;
      readonly catalogCache: string;
      readonly rebuildCache: string;
      readonly buildCache: string;
      readonly rebuildingButton: string;
      readonly docCount: (count: number) => string;
      readonly updatedAt: (time: string) => string;
      readonly rebuildingFallback: string;
      readonly rebuildError: (message: string) => string;
      readonly cacheError: (message: string) => string;
    };
  };
  readonly zoteroMigration: {
    readonly sectionTitle: string;
    readonly migrateRow: {
      readonly title: string;
      readonly desc: string;
      readonly button: string;
      readonly scanningButton: string;
      readonly runningTitle: string;
      readonly progressCount: (processed: number, total: number) => string;
      readonly progressCurrent: (title: string) => string;
      readonly cancelButton: string;
      readonly hintNeedSchema: string;
      readonly hintNeedSourceSchema: string;
      readonly hintNeedZoteroEnabled: string;
      readonly hintBusy: string;
    };
    readonly cleanupRow: {
      readonly title: string;
      readonly desc: string;
      readonly button: string;
      readonly auditingButton: string;
      readonly runningTitle: string;
      readonly hintNeedSchema: string;
      readonly hintBusy: string;
    };
    readonly migrationReport: {
      readonly countsLine: (succeeded: number, failed: number, unprocessed: number) => string;
      readonly skippedCompletedSuffix: (count: number) => string;
      readonly subtitleOk: string;
      readonly subtitleWithFailures: string;
      readonly subtitleCancelled: string;
      readonly subtitleAuthAborted: string;
      readonly subtitleRateLimitAborted: string;
      readonly subtitleAccountMismatch: string;
      readonly subtitleAccountMismatchWithFailures: string;
      readonly untitledPage: string;
      readonly moreRelated: (rest: number) => string;
      readonly collapseRelated: string;
      readonly linkTitle: string;
      readonly relatedFormat: {
        readonly duplicateFolioPrefix: string;
        readonly duplicateFolioAdvice: string;
        readonly duplicateLegacyPrefix: string;
        readonly duplicateLegacyAdvice: string;
      };
      readonly reasonText: (
        reason: MigrationFailureReason,
        subReason?: MigrationFailureSubReason,
      ) => string;
    };
    readonly cleanupReport: {
      readonly countsLine: (
        deleted: number,
        skippedInUse: number,
        preservedProtected: number,
      ) => string;
      readonly subtitlePartial: string;
      readonly subtitleFailed: string;
      readonly kindLabels: Readonly<Record<LegacySchemaItemKind, string>>;
    };
    readonly migrationModal: {
      readonly ariaLabel: string;
      readonly title: string;
      readonly emptySummary: string;
      readonly allBlockedSummary: (total: number) => string;
      readonly mixedSummary: (total: number, runnable: number, blocked: number) => string;
      readonly allRunnableSummary: (total: number) => string;
      readonly blockedCardTitle: (count: number) => string;
      readonly backupCheckboxLabel: string;
      readonly cancel: string;
      readonly confirm: (runnable: number) => string;
      readonly close: string;
    };
    readonly cleanupModal: {
      readonly ariaLabel: string;
      readonly title: string;
      readonly emptySummary: string;
      readonly allSafeSummary: (totalCleanable: number) => string;
      readonly hasInUseSummary: (totalCleanable: number) => string;
      readonly inUseCardTitle: (count: number) => string;
      readonly protectedCardTitle: (count: number) => string;
      readonly itemLinkTitle: (ident: string) => string;
      readonly refCount: (count: number) => string;
      readonly protectedSlotMeta: (slotLabel: string) => string;
      readonly confirmCheckboxLabel: (hasInUse: boolean) => string;
      readonly cancel: string;
      readonly close: string;
      readonly confirmCleanup: (count: number) => string;
      readonly cleanUnusedOnly: (count: number) => string;
      readonly forceDeleteAll: (count: number) => string;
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
    readonly preserveTaxonomyHierarchy: string;
    readonly preserveTaxonomyHierarchyDesc: string;
    readonly publicTagsTitle: string;
    readonly tags: Readonly<Record<PublicTagSlot, string>>;
    readonly sourceTagLabels: Readonly<Record<PublicTagSlot, string>>;
    readonly followShared: string;
    readonly followSharedDisabledWarning: string;
    readonly sourceDefaultTagTrigger: (tagName: string) => string;
    readonly enableSourceTagAriaLabel: (label: string) => string;
    readonly sourceTagSlotAriaLabel: (label: string) => string;
    readonly sections: {
      readonly common: string;
      readonly readwise: string;
      readonly 'readwise-reader': string;
      readonly zotero: string;
    };
    readonly sourceSectionTitle: string;
    readonly props: Readonly<Record<PublicPropSlot, string>>;
    readonly authorIncludeAllRoles: string;
    readonly zoteroTagsExcludeAuto: string;
    readonly defaultSharedTags: string;
    readonly defaultSharedCollections: string;
    readonly defaultTagsOption: string;
    readonly defaultCollectionsOption: string;
    readonly defaultOption: string;
    readonly initSchema: string;
    readonly saveSchema: string;
    readonly schemaNotInitializedHint: string;
    readonly goToSchema: string;
    readonly referencePageTitle: string;
    readonly documentNoteBlockTitle: string;
    readonly highlightBlockTitle: string;
    readonly conflictBindExisting: string;
    readonly conflictPropCompatible: (title: string) => string;
    readonly conflictPropIncompatible: (
      title: string,
      actualType: string,
      actualCardinality: string,
    ) => string;
    readonly conflictTagCompatible: (title: string) => string;
  };
  readonly searchSelect: {
    readonly defaultLabel: string;
    readonly notFoundInGraph: string;
    readonly incompatibleFallback: string;
    readonly optionsAriaLabel: (ariaLabel: string) => string;
    readonly searchAriaLabel: (ariaLabel: string) => string;
    readonly searchPlaceholder: string;
    readonly defaultOptionTitle: (label: string) => string;
    readonly followSharedOptionTitle: (sharedLabel: string) => string;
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
      readonly bySource: Readonly<
        Record<
          SourceId,
          {
            readonly fetchingLibrary: string;
            readonly fetchingAll: string;
          }
        >
      >;
    };
    readonly empty: {
      readonly noMatches: string;
      readonly fetching: (loadedCount: number) => string;
      readonly preparing: string;
      readonly noneAvailable: string;
      readonly bySource: Readonly<
        Record<
          SourceId,
          {
            readonly noMatches: string;
            readonly fetching: (loadedCount: number) => string;
            readonly preparing: string;
            readonly noneAvailable: string;
          }
        >
      >;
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
    readonly goToZotero: string;
    readonly openSettings: string;
    readonly listAriaLabel: string;
    readonly importedPill: string;
    readonly localTitlePrefix: string;
    readonly actionUpdateAndRef: string;
    readonly actionImport: string;
    readonly hintSelect: string;
    readonly hintImport: string;
    readonly hintClose: string;
    readonly bySource: Readonly<
      Record<
        SourceId,
        {
          readonly dialogAriaLabel: string;
          readonly searchAriaLabel: string;
          readonly searchPlaceholder: string;
          readonly listAriaLabel: string;
          readonly openSourceSettings: string;
        }
      >
    >;
  };
  readonly descriptors: {
    readonly issueSeparator: string;
    readonly unsupportedGraphReasons: Readonly<Record<UnsupportedGraphReason, string>>;
    readonly lifecycleStatuses: Readonly<Record<LifecycleStatusName, string>>;
    readonly listScopes: {
      readonly location: (location: string) => string;
      readonly category: (category: string) => string;
      readonly incremental: string;
      readonly full: string;
      readonly fetchDoc: string;
      readonly collections: string;
      readonly deleted: string;
      readonly hydrateParents: string;
      readonly hydrateChildren: string;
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
      readonly sharedTagDisabled: (ident: string, slot: string) => string;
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
      readonly defaultPropertyNameConflict: (
        slot: string,
        displayName: string,
        conflictingTitle: string,
        compatible: boolean,
        actualType: string,
        actualCardinality: string,
        expectedType: string,
        expectedCardinality: string,
      ) => string;
      readonly defaultTagNameConflict: (
        slot: string,
        displayName: string,
        conflictingTitle: string,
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
      readonly tokenMissing: (sourceId?: SourceId) => string;
      readonly tokenInvalid: (sourceId?: SourceId) => string;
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
      readonly pickerTokenInvalidated: (sourceId?: SourceId) => string;
      readonly pickerInvalidConfig: string;
      readonly pickerNotInitialized: string;
      readonly pickerGraphStateChanged: string;
      readonly importUnavailableBusy: string;
      readonly importUnavailableNotReady: string;
      readonly importUnavailableStateChanged: string;
      readonly importCancelledGraphChanged: string;
      readonly importCancelled: string;
      readonly importNotFound: (sourceId?: SourceId) => string;
      readonly importDuplicatePage: (count: number) => string;
      readonly tokenRequiredBeforeInit: string;
      readonly schemaNotInitialized: string;
      readonly sourceSchemaInvalid: (sourceId: SourceId, formattedIssues: string) => string;
      readonly sourceSchemaNotInitialized: (sourceId: SourceId) => string;
      readonly sourceNotConfigured: (sourceId?: SourceId) => string;
      readonly zoteroKeyInvalid: string;
      readonly zoteroPermissionLibraryDenied: string;
      readonly mainOperationBusy: (
        activeOpKind: MainOperationKind,
        sourceId?: SourceId,
      ) => string;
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

export function formatLifecycleStatus(
  locale: SupportedLocale,
  status: LifecycleStatusName,
): string {
  return getMessages(locale).descriptors.lifecycleStatuses[status];
}

export function formatSourceStatus(
  locale: SupportedLocale,
  status: SourceLifecycleStatusName,
): string {
  return getMessages(locale).descriptors.lifecycleStatuses[status];
}

export function formatSourceFetchScope(locale: SupportedLocale, scope: SourceFetchScope): string {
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
    case 'collections':
      return scopes.collections;
    case 'deleted':
      return scopes.deleted;
    case 'hydrate_parents':
      return scopes.hydrateParents;
    case 'hydrate_children':
      return scopes.hydrateChildren;
    case 'hydrate_annotation_parents':
      return scopes.hydrateAnnotationParents;
    case 'hydrate_incremental_parents':
      return scopes.hydrateIncrementalParents;
  }
}

export function formatReaderListScope(locale: SupportedLocale, scope: ReaderListScope): string {
  return formatSourceFetchScope(locale, scope);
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

export function formatProgressDescriptor(
  locale: SupportedLocale,
  progress: ProgressDescriptor,
  nowMs?: number,
): string {
  return formatProgress(locale, progress, nowMs);
}

export function formatValidationIssue(locale: SupportedLocale, issue: ValidationIssue): string {
  const issues = getMessages(locale).descriptors.validationIssues;
  switch (issue.code) {
    case 'INVALID_TITLE_SANITIZATION':
      return issues.invalidTitleSanitization;
    case 'MISSING_TAG':
      return issues.missingTag(issue.ident, issue.slot);
    case 'SHARED_TAG_DISABLED':
      return issues.sharedTagDisabled(issue.ident, issue.slot);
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
    case 'DEFAULT_PROPERTY_NAME_CONFLICT':
      return issues.defaultPropertyNameConflict(
        issue.slot,
        issue.displayName,
        issue.conflictingTitle,
        issue.compatible,
        issue.actualType,
        issue.actualCardinality,
        issue.expectedType,
        issue.expectedCardinality,
      );
    case 'DEFAULT_TAG_NAME_CONFLICT':
      return issues.defaultTagNameConflict(
        issue.slot,
        issue.displayName,
        issue.conflictingTitle,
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
      return errors.tokenMissing(descriptor.sourceId);
    case 'token_invalid':
      return errors.tokenInvalid(descriptor.sourceId);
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
      return errors.pickerTokenInvalidated(descriptor.sourceId);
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
      return errors.importNotFound(descriptor.sourceId);
    case 'import_duplicate_page':
      return errors.importDuplicatePage(descriptor.conflict.copies.length);
    case 'token_required_before_init':
      return errors.tokenRequiredBeforeInit;
    case 'schema_not_initialized':
      return errors.schemaNotInitialized;
    case 'source_schema_invalid':
      return errors.sourceSchemaInvalid(
        descriptor.sourceId,
        descriptor.issues.map((issue) => formatValidationIssue(locale, issue)).join(issueSeparator),
      );
    case 'source_schema_not_initialized':
      return errors.sourceSchemaNotInitialized(descriptor.sourceId);
    case 'source_not_configured':
      return errors.sourceNotConfigured(descriptor.sourceId);
    case 'zotero_key_invalid':
      return errors.zoteroKeyInvalid;
    case 'zotero_permission_library_denied':
      return errors.zoteroPermissionLibraryDenied;
    case 'main_operation_busy':
      return errors.mainOperationBusy(descriptor.activeOpKind, descriptor.sourceId);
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
