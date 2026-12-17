import type { I18nDictionary } from './dictionary';

export const enMessages = {
  commands: {
    syncNow: 'Logseq Folio: Sync Now',
    openPanel: 'Logseq Folio: Open Panel',
  },
  toolbar: {
    unsupportedGraph: 'Logseq Folio: Unsupported graph (Logseq DB only)',
    syncing: (processedDocs, totalDocs) =>
      `Logseq Folio: Syncing (${processedDocs}/${totalDocs})`,
    importing: (title) => `Logseq Folio: Importing "${title}"...`,
    initializing: 'Logseq Folio: Initializing configuration...',
    booting: 'Logseq Folio: Loading...',
    disabledError: 'Logseq Folio: Sync paused; check configuration or token',
    disabledIdle: 'Logseq Folio: Not enabled (click to open settings)',
    lastSyncFailed: 'Logseq Folio: Last sync failed (click for details)',
    enabled: 'Logseq Folio: Sync enabled (click to open panel)',
  },
  configPage: {
    noticeText:
      'This page is automatically maintained by the Logseq Folio plugin to sync shared graph configuration across devices. You may rename this page, but do not delete it or clear its hidden config property.',
  },
  relativeTime: {
    justNow: 'just now',
    minutesAgo: (minutes) => `${minutes}m ago`,
    hoursAgo: (hours) => `${hours}h ago`,
    daysAgo: (days) => `${days}d ago`,
  },
  app: {
    tabs: {
      sync: 'Sync Status',
      readwise: 'Readwise',
      schema: 'Schema',
    },
    noGraphDetected: 'No graph detected',
    actions: {
      freshInstall: 'Initialize',
      invalidConfig: 'Confirm & Resave Config',
      verifyTokenAndInit: 'Verify Token & Initialize',
      booting: 'Detecting graph...',
      unsupportedGraph: 'Unsupported Graph',
      initializing: 'Initializing...',
      syncing: 'Syncing...',
      importing: 'Importing...',
      saveSettings: 'Save Settings',
    },
    settingsSaved: 'Settings saved.',
    pendingDefaultTags: (count) =>
      `${count} default new-node tag${count === 1 ? '' : 's'} pending`,
    unsavedChanges: 'Unsaved changes',
    footerMetaSeparator: ' · ',
    dialogAriaLabel: 'Logseq Folio Settings and Sync',
    navAriaLabel: 'Logseq Folio Navigation',
    refreshingSchema: 'Refreshing...',
    refreshSchema: 'Refresh Schema',
    closePanel: 'Close panel',
    unsupportedGraphTitle: 'Only Logseq DB graphs are supported',
    validationFailedTitle: 'Configuration validation failed',
    saveConfirm: {
      ariaLabel: 'Confirm Schema mapping or enablement changes',
      title: 'Confirm Schema mapping or enablement changes?',
      body: 'This change only affects future sync and import operations. Existing tags and properties on previously synced pages will not be migrated or removed.',
      cancel: 'Cancel',
      confirm: 'Confirm & Save',
    },
  },
  syncStatus: {
    booting: 'Detecting current graph...',
    initializingTitle: 'Initializing...',
    initializingDesc:
      'Verifying token, creating default tags/properties if needed, and writing the graph config page.',
    configureButton: 'Configure',
    syncingTitle: 'Syncing Readwise Reader',
    cancelButton: 'Cancel',
    syncingProgressWithCount: (phaseLabel, processedDocs, totalDocs) =>
      `${phaseLabel} (${processedDocs} / ${totalDocs})`,
    importingTitle: 'Importing document',
    importingBadge: 'Import active',
    importingDetail: (title, phaseLabel) => `"${title}" · ${phaseLabel}`,
    autoSyncActiveTitle: 'Auto-sync active',
    autoSyncActiveDesc: (minutes) => `Incremental sync every ${minutes} min`,
    nextSyncSuffix: (time) => ` · Next sync ${time}`,
    pauseAutoSync: 'Pause Auto-Sync',
    syncNow: 'Sync Now',
    autoSyncPausedTitle: 'Initialized · Auto-sync paused',
    autoSyncPausedDesc: (minutes) =>
      `Enabling auto-sync triggers a sync immediately and polls incrementally every ${minutes} min.`,
    enableAutoSync: 'Enable Auto-Sync',
    lastSyncErrorPrefix: (time) => `Last sync (${time}): `,
    lastSyncTitle: 'Last sync',
    lastSyncSummaryLine: (time, statusLabel, summary) => `${time} ${statusLabel} · ${summary}`,
    lastSyncCompletedAt: (time) => `Completed at ${time}`,
    neverSynced: 'Not synced yet',
    warningsTitle: (count) => `Warnings (${count})`,
    codeMessageSeparator: ': ',
    disabledReasons: {
      fresh_install: {
        title: 'Not initialized',
        detail:
          'No writes have been made to this graph yet. Configure Readwise and Schema settings first, then initialize.',
      },
      device_join: {
        title: 'Shared graph config detected',
        detail:
          'Loaded shared rules and schema mappings. Enter your Readwise Access Token on the Readwise tab to initialize this device.',
      },
      token_missing: {
        title: 'Readwise Access Token missing',
        detail: 'Enter your local Access Token on the Readwise tab, then initialize.',
      },
      token_invalidated: {
        title: 'Readwise Access Token invalid',
        detail:
          'Background polling has stopped while keeping existing graph configuration. Update your token on the Readwise tab and re-initialize.',
      },
      user_disabled: {
        title: 'Sync disabled on this device',
        detail:
          'Shared graph configuration and sync cursor are preserved. Verify your token and initialize to resume.',
      },
      invalid_config: {
        title: 'Invalid shared graph configuration',
        detail:
          'Shared configuration failed validation or could not be parsed. Review Schema mappings and rules, then save again.',
      },
    },
    syncPhases: {
      checking_auth: 'Verifying Readwise token',
      fetching_remote: 'Fetching Readwise Reader documents and highlights',
      hydrating_remote: 'Hydrating parent documents and historical highlights',
      loading_snapshot: 'Loading Logseq DB graph snapshot',
      reconciling: 'Computing diff and mutation plan',
      applying_mutations: 'Writing to Logseq DB',
      finalizing: 'Saving local sync cursor',
    },
    importPhases: {
      preempting_sync: 'Pausing background sync safely',
      fetching_doc: 'Fetching latest document and highlights',
      writing_graph: 'Writing to Logseq DB graph',
      inserting_ref: 'Inserting page reference at cursor',
    },
    reportStatuses: {
      success: 'Completed',
      partial_failure: 'Partial failure',
      failed: 'Failed',
      cancelled: 'Cancelled',
    },
    reportSummary: {
      created: (count) => `${count} created`,
      updated: (count) => `${count} updated`,
      failed: (count) => `${count} failed`,
      separator: ', ',
      cancelledEmpty: 'No changes written',
      empty: 'No new or updated documents',
    },
  },
  readwise: {
    cacheFreshness: {
      empty: 'Not built',
      fetching: 'Fetching...',
      refreshing: 'Refreshing...',
      rebuilding: 'Rebuilding...',
      readyComplete: 'Ready',
      readyPartial: 'Partially ready',
      readyPartialDetail:
        'Library index fetched. Annotated items will be hydrated automatically the next time you open the picker.',
    },
    connection: {
      sectionTitle: 'Connection',
      tokenLabel: 'Readwise Access Token',
      tokenDesc: 'Stored locally per graph only; never written to graph pages or logs.',
      getTokenLink: 'Get token ↗',
      tokenPlaceholder: 'Paste Readwise Access Token',
      show: 'Show',
      hide: 'Hide',
      testing: 'Testing...',
      testConnection: 'Test Connection',
      testOk: 'Connection verified (Readwise token is valid)',
      testError: (message) => `Connection failed: ${message}`,
    },
    syncSettings: {
      sectionTitle: 'Sync Settings',
      pollIntervalLabel: 'Auto-sync interval (minutes)',
      pollIntervalDesc: (minMinutes) => `Minimum ${minMinutes} min, default 30 min.`,
      excludePureFeedTitle: 'Exclude pure Feed items',
      excludePureFeedDesc:
        'Skip Feed items with neither Highlights nor a Document Note (prevents RSS auto-tags from pulling them in and speeds up initial full scans). Feed items with Highlights or a Document Note still follow the Sync Scope rules below.',
      includeHighlightsTitle: 'Documents with Highlights',
      includeHighlightsDesc: 'Sync documents that have at least one Highlight.',
      includeDocNoteTitle: 'Documents with a Document Note',
      includeDocNoteDesc: 'Sync documents that have a non-empty Document Note.',
      syncTagsTitle: 'Sync tags',
      syncTagsDesc: 'Also sync documents carrying any of these Reader tags (case-insensitive).',
      syncTagsPlaceholder: 'Enter a tag name, e.g. logseq',
      addButton: 'Add',
      removeTagAriaLabel: (tag) => `Remove sync tag ${tag}`,
    },
    importSettings: {
      sectionTitle: 'Import Settings',
      includePureFeedTitle: 'Include pure Feed items',
      includePureFeedDesc:
        'When off, pure Feed items are excluded from the local Catalog Cache and /import from readwise search results (Feed items with Highlights or a non-empty Document Note remain searchable and importable). Does not affect Sync Scope above.',
      catalogCacheTitle: 'Local Catalog Cache',
      scopeIncludesPureFeed: 'Includes pure Feed',
      scopeExcludesPureFeed: 'Excludes pure Feed',
      docCount: (count) => `${count} ${count === 1 ? 'doc' : 'docs'}`,
      updatedAt: (time) => `Updated ${time}`,
      rebuildingButton: 'Rebuilding...',
      buildCacheButton: 'Build Local Cache',
      rebuildCacheButton: 'Rebuild Local Cache',
      rebuildingFallback: 'Fetching full Readwise catalog cache...',
      rebuildError: (message) => `Failed to rebuild local cache: ${message}`,
      cacheError: (message) => `Cache update error: ${message}`,
    },
  },
  schema: {
    typeMismatch: (expectedType, actualType) =>
      `Type: need ${expectedType} (got ${actualType})`,
    cardinalityMismatch: (expectedCardinality, actualCardinality) =>
      `Card.: need ${expectedCardinality} (got ${actualCardinality})`,
    enableTagAriaLabel: (tagName) => `Enable #${tagName}`,
    tagSlotAriaLabel: (tagName) => `Tag slot ${tagName}`,
    cardinalityMany: 'many',
    cardinalityOne: 'one',
    enablePropAriaLabel: (displayName, slot) => `Enable ${displayName} (${slot})`,
    propSlotAriaLabel: (displayName, slot) => `Property slot ${displayName} (${slot})`,
    defaultNewNodeTag: 'Default tag for new nodes',
    multiClassTagPickerAriaLabel: (displayName, slot) =>
      `Default tag for new nodes of ${displayName} (${slot})`,
    titleSanitizationTitle: 'Title Sanitization',
    slashReplacementLabel: '/ Replacement',
    hashReplacementLabel: '# Replacement',
    replacementDesc: 'Leave empty to remove',
    replacementPlaceholder: 'Omit',
    referencePageTitle: 'Reference Page',
    documentNoteBlockTitle: 'Document Note Block',
    highlightBlockTitle: 'Highlight Block',
  },
  searchSelect: {
    defaultLabel: 'Default',
    notFoundInGraph: 'Not found in graph',
    incompatibleFallback: 'Incompatible',
    optionsAriaLabel: (ariaLabel) => `${ariaLabel} options`,
    searchAriaLabel: (ariaLabel) => `Search ${ariaLabel}`,
    searchPlaceholder: 'Search name or ident...',
    defaultOptionTitle: (label) => `Default · ${label}`,
    noMatchingItems: 'No matching items',
    truncatedNotice: (matched, max) =>
      `Matched ${matched} items; showing first ${max}. Type more to narrow results.`,
    tagPickerNotAllowed: 'Default tag is not in the property allowed classes',
    tagPickerEmpty: 'Select a default tag for new nodes',
    tagPickerPlaceholder: 'Select default tag',
    tagPickerSectionLabel: 'Default tag for new nodes',
  },
  importPicker: {
    importPhases: {
      preempting_sync: 'Pausing background sync...',
      fetching_doc: 'Fetching latest metadata and highlights...',
      writing_graph: 'Writing to graph...',
      inserting_ref: 'Inserting page reference...',
    },
    freshness: {
      fetchingLibrary: 'Fetching Readwise library',
      fetchingAll: 'Fetching full Readwise catalog',
      fetchingWithCount: (detail, loadedCount) => `${detail} (${loadedCount} loaded)`,
      hydratingAnnotations: 'Hydrating annotated Feed documents in background…',
      expandingFeed: 'Fetching pure Feed documents in background…',
      rebuilding: (loadedCount) => `Rebuilding catalog cache (${loadedCount} loaded)…`,
      refreshing: 'Refreshing catalog in background…',
    },
    empty: {
      noMatches: 'No matching Readwise documents found',
      fetching: (loadedCount) => `Fetching Readwise catalog (${loadedCount} loaded)…`,
      preparing: 'Preparing Readwise catalog…',
      noneAvailable: 'No Readwise documents available to import',
    },
    count: {
      showingOf: (max, total) => `Showing ${max} of ${total}`,
      matched: (total) => `${total} matched`,
      total: (total) => `${total} total`,
    },
    dialogAriaLabel: 'Import from Readwise Reader',
    searchAriaLabel: 'Search Readwise Reader documents',
    searchPlaceholder: 'Search title, local page, author, source, tag, or URL...',
    clearSearchAriaLabel: 'Clear search',
    importingBanner: (title, detail) => `Importing "${title}" · ${detail}`,
    importErrorPrefix: (title) => `Failed to import "${title}": `,
    openReadwiseSettings: 'Open Readwise Settings',
    openSettings: 'Open Settings',
    listAriaLabel: 'Readwise document list',
    importedPill: '● Imported',
    localTitlePrefix: 'Local: ',
    actionUpdateAndRef: '↵ Update & Ref',
    actionImport: '↵ Import',
    hintSelect: 'Select',
    hintImport: 'Import',
    hintClose: 'Close',
  },
  descriptors: {
    issueSeparator: '; ',
    unsupportedGraphReasons: {
      not_db_graph:
        'The current graph is a Markdown (file-based) graph. Switch to a Logseq DB graph to use Logseq Folio.',
      no_active_graph: 'No active Logseq graph was detected. Open a Logseq DB graph to continue.',
    },
    listScopes: {
      location: (location) => `location=${location}`,
      category: (category) => `category=${category}`,
      incremental: 'incremental list',
      full: 'full list',
      fetchDoc: 'document fetch',
      hydrateParents: 'parent hydration',
      hydrateAnnotationParents: 'annotation parent hydration',
      hydrateIncrementalParents: 'incremental parent hydration',
    },
    progress: {
      waitRateLimit: (scopeLabel, waitSeconds) =>
        `Rate limited (429) on ${scopeLabel}; retrying in ${waitSeconds}s...`,
      waitRetry: (scopeLabel, waitSeconds, detail) => {
        const trimmed = detail?.trim();
        return trimmed
          ? `Request error on ${scopeLabel} (${trimmed.slice(0, 80)}); retrying in ${waitSeconds}s...`
          : `Request error on ${scopeLabel}; retrying in ${waitSeconds}s...`;
      },
      waitThrottle: (scopeLabel, waitSeconds) =>
        `Respecting rate limit on ${scopeLabel}; continuing in ${waitSeconds}s...`,
      fetchingPage: (scopeLabel, pageCount, totalFetched) =>
        `Fetching ${scopeLabel} page ${pageCount} (${totalFetched} total)...`,
      fetchedPage: (scopeLabel, pageCount, pageSize, totalFetched) =>
        `Fetched ${scopeLabel} page ${pageCount} (${pageSize} items, ${totalFetched} total)`,
      retryingDoc: (remoteDocId) => `Retrying document ${remoteDocId}...`,
      hydratingAnnotationParents: (current, total) =>
        `Hydrating orphan note parents (${current} / ${total})...`,
      hydratingHighlightParents: (current, total) =>
        `Hydrating orphan highlight parent docs (${current} / ${total})...`,
      hydratingAnnotatedDocs: (current, total) =>
        `Hydrating annotated documents (${current} / ${total})...`,
      catalogFetchingAll: 'Fetching all Readwise documents...',
      catalogFetchingLibrary: 'Fetching Library catalog...',
      catalogFetchingLocation: (location) => `Fetching location=${location}...`,
      catalogHydratingAnnotations: 'Hydrating highlighted and annotated documents...',
      catalogExpandingFeed: 'Fetching pure Feed documents...',
      catalogRebuildingAll: 'Rebuilding local catalog cache...',
      catalogRebuildingLibrary: 'Rebuilding Library cache...',
      catalogRebuildingAnnotations: 'Rebuilding highlight and note index...',
      reconcilingDocs: (admittedDocCount) =>
        `Planning minimal diff for ${admittedDocCount} admitted documents...`,
      applyingMutations: (totalPlans) => `Writing ${totalPlans} documents...`,
    },
    validationIssues: {
      invalidTitleSanitization:
        'Title replacement characters cannot contain /, #, [, ], or newlines',
      missingTag: (ident, slot) => `Bound tag "${ident}" for slot "${slot}" does not exist in graph`,
      missingProperty: (ident, slot) =>
        `Bound property "${ident}" for slot "${slot}" does not exist in graph`,
      incompatiblePropertyType: (ident, slot, actualType, expectedType) =>
        `Property "${ident}" for slot "${slot}" has type "${actualType}", expected "${expectedType}"`,
      incompatiblePropertyCardinality: (ident, slot, actualCardinality, expectedCardinality) =>
        `Property "${ident}" for slot "${slot}" has cardinality "${actualCardinality}", expected "${expectedCardinality}"`,
      missingMultiClassDefault: (ident, slot) =>
        `Node property "${ident}" for slot "${slot}" restricts multiple tags and requires a default tag selection`,
      invalidMultiClassDefault: (configuredDefault, slot, allowedClasses) =>
        `Configured default tag "${configuredDefault}" for slot "${slot}" is not in allowed classes [${allowedClasses.join(', ')}]`,
    },
    syncWarnings: {
      multiClassDefaultFallback: (propIdent, slot, fallbackTagIdent) =>
        `Node property "${propIdent}" for slot "${slot}" has multiple allowed classes; falling back to "${fallbackTagIdent}" until a default tag is selected in settings`,
      invalidMultiClassDefaultFallback: (configuredDefault, slot, fallbackTagIdent) =>
        `Configured default tag "${configuredDefault}" for slot "${slot}" is no longer allowed; falling back to "${fallbackTagIdent}"`,
      invalidDatetimeValue: (value, slot) =>
        `Invalid datetime value "${value}" for slot "${slot}"`,
    },
    errors: {
      configMissing: 'Shared plugin configuration page is missing from this graph',
      configMalformed: (detail) =>
        detail && detail.trim().length > 0
          ? detail
          : 'Graph shared configuration is malformed',
      configMalformedJsonDecode: (detail) =>
        detail && detail.trim().length > 0
          ? `Failed to decode graph shared config JSON: ${detail}`
          : 'Failed to decode graph shared config JSON value',
      configMalformedSchemaParse: (detail) =>
        detail && detail.trim().length > 0
          ? `Invalid graph shared config: ${detail}`
          : 'Graph shared configuration failed schema validation',
      configBindingsInvalid: (formattedIssues) => formattedIssues,
      tokenMissing: 'Readwise Access Token is missing',
      tokenInvalid: 'Readwise Access Token is invalid or expired',
      rateLimited: 'Readwise API rate limit reached; retrying automatically later',
      catalogRefreshFailed: 'Failed to refresh Readwise catalog',
      catalogError: 'Readwise catalog operation failed',
      invalidLifecycleState: (operation, status) =>
        operation === 'initialize'
          ? `Cannot initialize plugin while in "${status}" state`
          : `Cannot save config while in "${status}" state`,
      graphChangedDuringOperation: (operation) =>
        operation === 'initialize'
          ? 'Active graph changed during initialization'
          : 'Active graph changed while saving config',
      importPageUnresolved: (tempId) =>
        `Created page reference "${tempId}" could not be resolved`,
      insertContextMissing: 'Original editor block context was not found; page imported successfully',
      insertBlockMissing: 'Original editor block no longer exists; page imported successfully',
      insertUnsupportedFallback:
        'Host does not support fallback block update; page imported successfully',
      insertFailed: 'Failed to insert page reference; page imported successfully',
      pickerUnsupportedGraph:
        'Current graph is unsupported. Logseq Folio only supports Logseq DB graphs',
      pickerBooting: 'Logseq Folio is still initializing; please try again shortly',
      pickerBusyImporting: 'Another document is currently importing; please wait until it finishes',
      pickerTokenInvalidated:
        'Readwise Access Token is invalid; open settings to verify your token',
      pickerInvalidConfig:
        'Graph shared configuration is invalid; open settings to fix it',
      pickerNotInitialized:
        'Open Logseq Folio settings to initialize and configure your Readwise token first',
      pickerGraphStateChanged: 'Graph state changed; please run the command again',
      importUnavailableBusy:
        'Another document is currently importing; please wait until it finishes',
      importUnavailableNotReady:
        'Plugin is not ready; initialize it in settings first',
      importUnavailableStateChanged: 'Plugin state changed; unable to continue import',
      importCancelledGraphChanged: 'Active graph switched; import cancelled',
      importCancelled: 'Import cancelled',
      importNotFound:
        'This document no longer exists in Readwise Reader and was removed from the local catalog cache',
      tokenRequiredBeforeInit: 'Enter your Readwise Access Token before initializing.',
    },
  },
} satisfies I18nDictionary;
