import type { LifecycleStatusName } from './descriptors';
import type { I18nDictionary } from './dictionary';

const enLifecycleStatuses: Readonly<Record<LifecycleStatusName, string>> = {
  booting: 'Booting',
  unsupported_graph: 'Unsupported graph',
  uninitialized: 'Uninitialized',
  initializing: 'Initializing',
  invalid_config: 'Invalid config',
  ready: 'Ready',
  disconnected: 'Disconnected',
  idle: 'Idle',
  queued: 'Queued',
  syncing: 'Syncing',
  importing: 'Importing',
  disabled: 'Disabled',
  enabled: 'Enabled',
};

export const enMessages = {
  commands: {
    syncNow: 'Logseq Folio: Sync Now',
    openPanel: 'Logseq Folio: Open Panel',
    importFromZotero: 'import from zotero',
  },
  toolbar: {
    unsupportedGraph: 'Logseq Folio: Unsupported graph (Logseq DB only)',
    syncing: (processedDocs, totalDocs) =>
      `Logseq Folio: Syncing (${processedDocs}/${totalDocs})`,
    syncingSource: (sourceLabel, processedDocs, totalDocs) =>
      `Logseq Folio: Syncing ${sourceLabel} (${processedDocs}/${totalDocs})`,
    importing: (title) => `Logseq Folio: Importing "${title}"...`,
    importingSource: (sourceLabel, title) =>
      `Logseq Folio: Importing "${title}" from ${sourceLabel}...`,
    initializing: 'Logseq Folio: Initializing configuration...',
    savingSchema: 'Logseq Folio: Saving schema configuration...',
    migratingZotero: 'Logseq Folio: Migrating from Logseq Zotero Local...',
    cleaningLegacySchema: 'Logseq Folio: Cleaning up legacy schema...',
    booting: 'Logseq Folio: Loading...',
    uninitialized: 'Logseq Folio: Graph not initialized (click to open settings)',
    pendingSchemaInit: 'Logseq Folio: Graph schema has pending items (click to open settings)',
    invalidConfig: 'Logseq Folio: Invalid graph config (click to open settings)',
    disabledError: 'Logseq Folio: Sync paused; check configuration or token',
    disabledIdle: 'Logseq Folio: Not enabled (click to open settings)',
    lastSyncFailed: 'Logseq Folio: Last sync failed (click for details)',
    partialFailure: 'Logseq Folio: Last sync had failures (click to inspect)',
    warning: 'Logseq Folio: Duplicate items or warnings found (click to inspect)',
    enabled: 'Logseq Folio: Sync enabled (click to open panel)',
  },
  alerts: {
    expand: 'Details ▾',
    collapse: 'Hide ▴',
    dismiss: 'Dismiss',
  },
  duplicateConflicts: {
    kinds: {
      page: 'Page',
      document_note: 'Note block',
      highlight: 'Highlight',
      highlight_note: 'Note',
      container: 'Container',
    },
    containerRoles: {
      documentNotes: 'Document Notes',
      highlights: 'Highlights',
    },
    headerTitle: ({ page, block, container }) => {
      const total = page + block + container;
      if (page > 0 && block === 0 && container === 0) {
        return `${page} duplicate ${page === 1 ? 'page' : 'pages'} found; sync skipped`;
      }
      if (block > 0 && page === 0 && container === 0) {
        return `${block} duplicate ${block === 1 ? 'block' : 'blocks'} found; sync skipped`;
      }
      if (container > 0 && page === 0 && block === 0) {
        return `${container} duplicate ${container === 1 ? 'container' : 'containers'} found; sync skipped`;
      }
      return `${total} duplicate ${total === 1 ? 'item' : 'items'} found; sync skipped`;
    },
    headerSubtitle:
      'Click a copy to inspect it (Shift + Click opens in right sidebar). Keep 1 copy, delete the duplicates, and sync again to resume.',
    pageReason: (count) => `${count} pages in the graph match this item; full page sync skipped`,
    blockReason: (count) =>
      `${count} duplicate copies found in the graph; this block was skipped (the rest of the page synced normally)`,
    containerReason: (count, roleLabel) =>
      `${count} duplicate ${roleLabel} containers found on this page; new child blocks were skipped (existing blocks still updated)`,
    moreCopies: (rest) => `+${rest} more ▾`,
    collapseCopies: 'Show less ▴',
    copyLinkTitle: 'Click to open · Shift + Click for right sidebar',
    untitledCopy: 'Untitled',
    inPagePrefix: (pageTitle) => `In "${pageTitle}"`,
    importPageTitle: (count) => `Cannot import: ${count} duplicate pages found in graph`,
    importPageSubtitle:
      'Unable to tell which page to update. Click a page below to inspect (Shift + Click opens in right sidebar), keep 1 copy, and retry.',
    syncSummaryOnlyDuplicates: (sourceLabel, count) =>
      `Logseq Folio (${sourceLabel}): Skipped ${count} duplicate ${count === 1 ? 'page or block' : 'pages or blocks'}. Open Sync Status to inspect and delete extra copies.`,
    syncSummaryOnlyFailures: (sourceLabel, failedCount) =>
      `Logseq Folio (${sourceLabel}): Sync finished with ${failedCount} failed ${failedCount === 1 ? 'item' : 'items'}. Open Sync Status for details.`,
    syncSummaryFatal: (sourceLabel) =>
      `Logseq Folio (${sourceLabel}): Sync failed. Open Sync Status for details.`,
    syncSummaryMixed: (sourceLabel, failedCount, dupCount) =>
      `Logseq Folio (${sourceLabel}): Sync had ${failedCount} failed and ${dupCount} duplicate ${dupCount === 1 ? 'item' : 'items'} skipped. Open Sync Status for details.`,
    importBlockSkipToast: (docTitle, count) =>
      `Imported "${docTitle}", but skipped ${count} duplicate ${count === 1 ? 'block' : 'blocks'}. Open Logseq Folio Sync Status to inspect and delete extra copies.`,
    docDuplicateErrorSummary: (count) =>
      `${count} duplicate pages found in graph; sync skipped. Delete extra copies and retry.`,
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
      zotero: 'Zotero',
      schema: 'Schema',
    },
    sources: {
      'readwise-reader': 'Readwise',
      zotero: 'Zotero',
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
      initSchema: 'Initialize Schema',
      saveSchema: 'Save Schema',
      saveSourceSettings: 'Save Settings',
      enableSource: 'Enable',
      disableSource: 'Disable',
      enabling: 'Enabling...',
      disabling: 'Disabling...',
      saving: 'Saving...',
    },
    settingsSaved: 'Settings saved.',
    schemaInitialized: 'Graph schema initialized',
    sourceSchemaInitialized: 'Source schema initialized',
    sourceEnabled: 'Source enabled',
    sourceDisabled: 'Source disabled',
    sourceSavedAndDisabledEmptyCredentials: 'Settings saved; credentials are empty, source disabled',
    sourceSavedAndDisabledInvalidCredentials: (detail) =>
      detail.trim().length > 0
        ? `Settings saved; credentials are invalid, source disabled: ${detail}`
        : 'Settings saved; credentials are invalid, source disabled',
    pendingDefaultTags: (count) =>
      `${count} default new-node tag${count === 1 ? '' : 's'} pending`,
    dialogAriaLabel: 'Logseq Folio Settings and Sync',
    navAriaLabel: 'Logseq Folio Navigation',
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
    initializingSchemaDesc:
      'Creating default tags/properties if needed and writing the graph config page.',
    uninitializedTitle: 'Graph schema not initialized',
    uninitializedDesc:
      'No writes have been made to this graph yet. Initialize the schema in the Schema tab before connecting sources.',
    pendingSchemaInitTitle: 'Graph schema has pending items',
    pendingSchemaInitDesc:
      'Unconfigured schema items detected. Sync is paused with no writes made yet. Review and initialize them in the Schema tab.',
    invalidConfigTitle: 'Invalid shared graph configuration',
    invalidConfigDesc:
      'Shared configuration failed validation or could not be parsed. Review Schema mappings and rules, then re-initialize.',
    goToSchema: 'Go to Schema',
    sources: {
      'readwise-reader': 'Readwise',
      zotero: 'Zotero',
    },
    queued: 'Queued',
    queuedDesc:
      'Waiting for another source to finish writing to the graph; sync will start automatically.',
    disconnected: 'Disconnected',
    disconnectedNotConfiguredDesc: (sourceLabel) =>
      `${sourceLabel} credentials are not configured. Configure them in the source tab.`,
    disconnectedDisabledDesc: (sourceLabel) =>
      `${sourceLabel} sync is disabled. Re-enable it in the source tab.`,
    disconnectedSchemaUninitializedDesc: (sourceLabel) =>
      `${sourceLabel} is not configured yet. Configure credentials and initialize schema in the source tab.`,
    disconnectedSchemaPendingDesc: (sourceLabel) =>
      `${sourceLabel} schema has pending items. Review and initialize it in the source tab.`,
    disconnectedSchemaInvalidDesc: (sourceLabel) =>
      `${sourceLabel} schema validation failed. Review and re-initialize it in the source tab.`,
    disconnectedSharedSchemaPausedDesc: (sourceLabel) =>
      `${sourceLabel} sync is paused until the shared graph schema is ready.`,
    disconnectedTokenInvalidatedDesc: (sourceLabel) =>
      `${sourceLabel} credentials are invalid and background polling has stopped. Update your credentials in the source tab.`,
    configureSource: 'Configure',
    autoSync: 'Auto sync',
    cancelSync: 'Cancel',
    syncingSourceTitle: (sourceLabel) => `Syncing ${sourceLabel}`,
    importingSourceTitle: (sourceLabel) => `Importing from ${sourceLabel}`,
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
    lastSyncTitle: 'Last sync',
    lastSyncSummaryLine: (time, statusLabel, summary) => `${time} ${statusLabel} · ${summary}`,
    lastSyncStatusOnly: (time, statusLabel) => `${time} ${statusLabel}`,
    lastSyncCompletedAt: (time) => `Completed at ${time}`,
    neverSynced: 'Not synced yet',
    syncErrorsTitle: (count) => `${count} ${count === 1 ? 'item' : 'items'} failed to sync`,
    syncErrorsSubtitle: 'Kept in the retry queue and will be retried on the next sync',
    syncFatalTitle: 'Sync interrupted',
    syncFatalWithErrorsTitle: (count) =>
      `Sync interrupted (${count} ${count === 1 ? 'item' : 'items'} also failed)`,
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
    syncPhasesBySource: {
      'readwise-reader': {
        checking_auth: 'Verifying Readwise token',
        fetching_remote: 'Fetching Readwise Reader documents and highlights',
        hydrating_remote: 'Hydrating parent documents and historical highlights',
        loading_snapshot: 'Loading Logseq DB graph snapshot',
        reconciling: 'Computing diff and mutation plan',
        applying_mutations: 'Writing to Logseq DB',
        finalizing: 'Saving local sync cursor',
      },
      zotero: {
        checking_auth: 'Verifying Zotero API Key',
        fetching_remote: 'Fetching Zotero items and annotations',
        hydrating_remote: 'Hydrating parent items and child annotations',
        loading_snapshot: 'Loading Logseq DB graph snapshot',
        reconciling: 'Computing diff and mutation plan',
        applying_mutations: 'Writing to Logseq DB',
        finalizing: 'Saving local sync cursor',
      },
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
    reportStatusPartiallySkipped: 'Partially skipped',
    reportSummary: {
      created: (count) => `${count} created`,
      updated: (count) => `${count} updated`,
      failed: (count) => `${count} failed`,
      skippedDuplicate: (count) => `${count} ${count === 1 ? 'duplicate' : 'duplicates'} skipped`,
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
  zotero: {
    cacheFreshness: {
      empty: 'Not built',
      fetching: 'Fetching...',
      refreshing: 'Refreshing...',
      rebuilding: 'Rebuilding...',
      readyComplete: 'Ready',
      readyPartial: 'Partially ready',
      readyPartialDetail:
        'Library index fetched. Annotation details will be hydrated automatically the next time you open the picker.',
    },
    connection: {
      sectionTitle: 'Connection',
      apiKeyLabel: 'API Key',
      apiKeyDesc: 'Stored locally per graph only; never written to graph pages or logs.',
      apiKeyPlaceholder: 'Paste Zotero read-only API Key',
      createKeyLink: 'Create Zotero API Key',
      show: 'Show',
      hide: 'Hide',
      testing: 'Testing...',
      testConnection: 'Test connection',
      testOk: 'Connection verified (Zotero API Key is valid)',
      testError: (message) => `Connection failed: ${message}`,
      connectedAs: (username, userId) =>
        username ? `Connected as ${username} (userID: ${userId})` : `Connected (userID: ${userId})`,
      notesPermissionWarning: 'Notes read permission is not granted; HTML child notes will not be synced',
      saveSettings: 'Save settings',
      notConnected: 'Not connected',
    },
    syncSettings: {
      sectionTitle: 'Sync Settings',
      pollIntervalLabel: 'Auto-sync interval (minutes)',
      pollIntervalDesc: (minMinutes) => `Minimum ${minMinutes} min, default 30 min.`,
      includeWithHighlights: 'Items with highlights or annotations',
      includeWithHighlightsDesc:
        'Sync items with at least one highlight, underline, or commented non-text annotation.',
      includeWithDocumentNote: 'Items with non-empty document notes',
      includeWithDocumentNoteDesc:
        'Sync items with at least one non-empty HTML child note, sticky note, or free-text annotation.',
      syncTags: 'Sync tags (applied only when set, exact match)',
      syncTagsDesc:
        'Also sync items carrying any of these Zotero tags (case-sensitive; includes both manual and automatic tags).',
      syncTagsPlaceholder: 'Enter a tag name, e.g. to-read',
      addButton: 'Add',
      removeTagAriaLabel: (tag) => `Remove sync tag ${tag}`,
      syncCollections: 'Sync collections (applied only when selected, includes subcollections)',
      syncCollectionsDesc:
        'Also sync items in any selected collection or its subcollections.',
      syncCollectionsPlaceholder: 'Select collections to sync...',
      searchCollectionsPlaceholder: 'Search collections...',
      selectedCollectionsCount: (count) => `${count} selected`,
      includedByParent: 'Included by parent',
      includedByParentTitle: (parentPath) => `Already included via "${parentPath}"`,
      refreshCollections: 'Refresh',
      loadingCollections: 'Loading collections...',
      noCollections: 'No collections found in your Zotero library',
      removeCollectionAriaLabel: (name) => `Remove sync collection ${name}`,
      unknownCollectionLabel: (key) => `Unknown collection (${key})`,
    },
    importSettings: {
      sectionTitle: 'Import Settings',
      catalogCache: 'Local Catalog Cache',
      rebuildCache: 'Rebuild local cache',
      buildCache: 'Build local cache',
      rebuildingButton: 'Rebuilding...',
      docCount: (count) => `${count} ${count === 1 ? 'item' : 'items'}`,
      updatedAt: (time) => `Updated ${time}`,
      rebuildingFallback: 'Fetching full Zotero catalog cache...',
      rebuildError: (message) => `Failed to rebuild local cache: ${message}`,
      cacheError: (message) => `Cache update error: ${message}`,
    },
  },
  zoteroMigration: {
    sectionTitle: 'Migrate from Logseq Zotero Local',
    migrateRow: {
      title: 'Migrate legacy Zotero pages',
      desc: 'Adopt legacy Logseq Zotero Local pages in place, keeping UUIDs, backlinks, and body blocks, refreshing fields from Zotero cloud, and clearing unprotected legacy fields.',
      button: 'Migrate legacy Zotero pages',
      scanningButton: 'Scanning...',
      runningTitle: 'Migrating legacy Zotero pages',
      progressCount: (processed, total) => `${processed} / ${total}`,
      progressCurrent: (title) => `Processing: ${title}`,
      cancelButton: 'Cancel migration',
      hintNeedSchema: 'Initialize the graph schema in the Schema tab first.',
      hintNeedSourceSchema: 'Initialize Zotero schema first.',
      hintNeedZoteroEnabled: 'Enable Zotero first.',
      hintBusy: 'Another main operation is currently running; please wait until it finishes.',
    },
    cleanupRow: {
      title: 'Clean up legacy schema',
      desc: 'Audit active references to legacy logseq-zoterolocal-plugin properties and tags while preserving items directly bound by enabled Folio slots.',
      button: 'Clean up legacy schema',
      auditingButton: 'Auditing...',
      runningTitle: 'Cleaning up legacy schema',
      hintNeedSchema: 'Initialize the graph schema in the Schema tab first.',
      hintBusy: 'Another main operation is currently running; please wait until it finishes.',
    },
    migrationReport: {
      countsLine: (succeeded, failed, unprocessed) =>
        `Migrated ${succeeded} · Failed ${failed} · Unprocessed ${unprocessed}`,
      skippedCompletedSuffix: (count) => ` · ${count} already completed`,
      subtitleOk: 'All candidate pages migrated and will join future Sync runs.',
      subtitleWithFailures: 'Failed pages were left unchanged; resolve the issues and rerun.',
      subtitleCancelled:
        'Migration was cancelled at a page boundary; unprocessed pages remain unchanged and can be resumed.',
      subtitleAuthAborted:
        'Migration aborted due to invalid Zotero credentials or insufficient permission. Update your API Key and rerun.',
      subtitleRateLimitAborted:
        'Migration aborted due to Zotero rate limiting (items were not marked missing). Please rerun later.',
      subtitleAccountMismatch:
        'An unusually high share of items were not found remotely. Please verify the connected Zotero account.',
      subtitleAccountMismatchWithFailures:
        'An unusually high share of items were not found remotely. Please verify the connected Zotero account.',
      untitledPage: 'Untitled page',
      moreRelated: (rest) => `+${rest} more ▾`,
      collapseRelated: 'Show less ▴',
      linkTitle: 'Click to open · Shift + Click for right sidebar',
      relatedFormat: {
        duplicateFolioPrefix: 'Duplicate of existing Folio page',
        duplicateFolioAdvice: 'merge or remove extra pages and rerun',
        duplicateLegacyPrefix: 'Shares item with other legacy pages',
        duplicateLegacyAdvice: 'keep one page and rerun',
      },
      reasonText: (reason, subReason) => {
        switch (reason) {
          case 'duplicate_folio_page':
            return 'Another Folio page already points to this item; merge or remove the extra page and rerun';
          case 'duplicate_legacy_pages':
            return 'Multiple legacy pages resolve to this item; keep one page and rerun';
          case 'same_page_key_conflict':
            return 'Locator properties on this page contain multiple conflicting keys; clean up and rerun';
          case 'same_page_anchor_conflict':
            return 'This page is already linked to a different Zotero item; resolve the conflict and rerun';
          case 'invalid_or_unsupported':
            if (subReason === 'group_library') {
              return 'Locator link points to a Zotero group library, which is not supported';
            }
            if (subReason === 'child_item') {
              return 'Locator points to a child attachment, note, or annotation rather than a top-level item';
            }
            return 'Invalid locator format; cannot resolve a personal library item';
          case 'not_found_remote':
            if (subReason === 'trashed') {
              return 'Item is in the Zotero Trash; original page left unchanged';
            }
            if (subReason === 'unsupported_item_type') {
              return 'Unsupported Zotero item type; original page left unchanged';
            }
            return 'Item not found in the connected Zotero personal library; check the item or account';
          case 'resumed_duplicate_conflict':
            return 'Duplicate managed blocks or containers found during resume; legacy fields kept for inspection';
          case 'fetch_or_write_error':
            return 'Fetch or write error; legacy fields kept, resolve and rerun to resume';
        }
      },
    },
    cleanupReport: {
      countsLine: (deleted, skippedInUse, preservedProtected) =>
        `Deleted ${deleted} · Skipped in-use ${skippedInUse} · Preserved protected ${preservedProtected}`,
      subtitlePartial:
        'Some items failed to delete (not counted as succeeded). Expand to inspect reasons and rerun if needed.',
      subtitleFailed: 'Legacy schema cleanup failed. Expand to view failure details.',
      kindLabels: {
        tag: 'Tag',
        property: 'Prop',
      },
    },
    migrationModal: {
      ariaLabel: 'Confirm Logseq Zotero Local migration',
      title: 'Migrate from Logseq Zotero Local',
      emptySummary: 'No legacy Logseq Zotero Local pages were found to migrate in the active graph.',
      allBlockedSummary: (total) =>
        `Found ${total} legacy Zotero pages. None can be migrated yet; resolve the issues below and retry.`,
      mixedSummary: (total, runnable, blocked) =>
        `Found ${total} legacy Zotero pages: ${runnable} ready to migrate, ${blocked} cannot be migrated yet.`,
      allRunnableSummary: (total) =>
        `Found ${total} legacy Zotero pages to migrate in place and clear unprotected legacy fields.`,
      blockedCardTitle: (count) => `${count} pages cannot be migrated yet`,
      backupCheckboxLabel: 'I have manually backed up my graph',
      cancel: 'Cancel',
      confirm: (runnable) => `Start migration (${runnable})`,
      close: 'Close',
    },
    cleanupModal: {
      ariaLabel: 'Confirm legacy Logseq Zotero Local schema cleanup',
      title: 'Clean up legacy Logseq Zotero Local schema',
      emptySummary: 'No cleanable legacy Logseq Zotero Local properties or tags were found.',
      allSafeSummary: (totalCleanable) =>
        `Found ${totalCleanable} legacy properties and tags. All can be safely cleaned up.`,
      hasInUseSummary: (totalCleanable) => `Found ${totalCleanable} cleanable items.`,
      inUseCardTitle: (count) => `${count} legacy schema items still in use`,
      protectedCardTitle: (count) => `${count} legacy schema items used by Folio will be kept`,
      itemLinkTitle: (ident) => `${ident} (click to open · Shift + Click for right sidebar)`,
      refCount: (count) => `${count} ${count === 1 ? 'use' : 'uses'}`,
      protectedSlotMeta: (slotLabel) => `Used by ${slotLabel}`,
      confirmCheckboxLabel: (hasInUse) =>
        hasInUse
          ? 'I have manually backed up my graph and understand deletion cannot be undone (force delete will also clear data on in-use items)'
          : 'I have manually backed up my graph and understand deletion cannot be undone',
      cancel: 'Cancel',
      close: 'Close',
      confirmCleanup: (count) => `Confirm cleanup (${count})`,
      cleanUnusedOnly: (count) => `Clean unused only (${count})`,
      forceDeleteAll: (count) => `Force delete all (${count})`,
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
    preserveTaxonomyHierarchy: 'Preserve / hierarchy for tags & collections',
    preserveTaxonomyHierarchyDesc:
      'When enabled, preserves / in tags and collections as Logseq DB namespaces; when off, replaces all / with the replacement above.',
    publicTagsTitle: 'Public Tags',
    tags: {
      reference: '#Reference',
      documentNote: '#DocumentNote',
      highlight: '#Highlight',
    },
    sourceTagLabels: {
      reference: 'Reference Page Tag',
      documentNote: 'Document Note Block Tag',
      highlight: 'Highlight Block Tag',
    },
    followShared: 'Follow Shared',
    followSharedDisabledWarning: 'Shared tag is disabled; uncheck this slot or select a specific tag',
    sourceDefaultTagTrigger: (tagName) => `Default · #${tagName}`,
    enableSourceTagAriaLabel: (label) => `Enable ${label}`,
    sourceTagSlotAriaLabel: (label) => `Tag slot ${label}`,
    sections: {
      common: 'Common properties',
      readwise: 'Readwise',
      'readwise-reader': 'Readwise',
      zotero: 'Zotero',
    },
    sourceSectionTitle: 'Schema',
    props: {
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
    },
    authorIncludeAllRoles: 'Include all creator roles',
    zoteroTagsExcludeAuto: 'Exclude automatic tags',
    defaultSharedTags: '→ Default Tags',
    defaultSharedCollections: '→ Default Collections',
    defaultTagsOption: 'Default Tags',
    defaultCollectionsOption: 'Default Collections',
    defaultOption: 'Default',
    initSchema: 'Initialize Schema',
    saveSchema: 'Save Schema',
    schemaNotInitializedHint: 'Initialize the graph schema in the Schema tab first',
    goToSchema: 'Go to Schema',
    referencePageTitle: 'Reference Page',
    documentNoteBlockTitle: 'Document Note Block',
    highlightBlockTitle: 'Highlight Block',
    conflictBindExisting: 'Bind existing',
    conflictPropCompatible: (title) =>
      `Graph already has property "${title}"; bind it or rename it in Logseq first`,
    conflictPropIncompatible: (title, actualType, actualCardinality) =>
      `Graph already has "${title}" (${actualType} · ${actualCardinality}); rename it in Logseq or uncheck this slot`,
    conflictTagCompatible: (title) =>
      `Graph already has tag "#${title}"; bind it or rename it in Logseq first`,
  },
  searchSelect: {
    defaultLabel: 'Default',
    notFoundInGraph: 'Not found in graph',
    incompatibleFallback: 'Incompatible',
    optionsAriaLabel: (ariaLabel) => `${ariaLabel} options`,
    searchAriaLabel: (ariaLabel) => `Search ${ariaLabel}`,
    searchPlaceholder: 'Search name or ident...',
    defaultOptionTitle: (label) => `Default · ${label}`,
    followSharedOptionTitle: (sharedLabel) => `Follow Shared · #${sharedLabel}`,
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
      bySource: {
        'readwise-reader': {
          fetchingLibrary: 'Fetching Readwise library',
          fetchingAll: 'Fetching full Readwise catalog',
        },
        zotero: {
          fetchingLibrary: 'Fetching Zotero library',
          fetchingAll: 'Fetching full Zotero catalog',
        },
      },
    },
    empty: {
      noMatches: 'No matching Readwise documents found',
      fetching: (loadedCount) => `Fetching Readwise catalog (${loadedCount} loaded)…`,
      preparing: 'Preparing Readwise catalog…',
      noneAvailable: 'No Readwise documents available to import',
      bySource: {
        'readwise-reader': {
          noMatches: 'No matching Readwise documents found',
          fetching: (loadedCount) => `Fetching Readwise catalog (${loadedCount} loaded)…`,
          preparing: 'Preparing Readwise catalog…',
          noneAvailable: 'No Readwise documents available to import',
        },
        zotero: {
          noMatches: 'No matching Zotero items found',
          fetching: (loadedCount) => `Fetching Zotero catalog (${loadedCount} loaded)…`,
          preparing: 'Preparing Zotero catalog…',
          noneAvailable: 'No Zotero items available to import',
        },
      },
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
    goToZotero: 'Open Zotero settings',
    openSettings: 'Open Settings',
    listAriaLabel: 'Readwise document list',
    importedPill: '● Imported',
    localTitlePrefix: 'Local: ',
    actionUpdateAndRef: '↵ Update & Ref',
    actionImport: '↵ Import',
    hintSelect: 'Select',
    hintImport: 'Import',
    hintClose: 'Close',
    bySource: {
      'readwise-reader': {
        dialogAriaLabel: 'Import from Readwise Reader',
        searchAriaLabel: 'Search Readwise Reader documents',
        searchPlaceholder: 'Search title, local page, author, source, tag, or URL...',
        listAriaLabel: 'Readwise document list',
        openSourceSettings: 'Open Readwise Settings',
      },
      zotero: {
        dialogAriaLabel: 'Import from Zotero',
        searchAriaLabel: 'Search Zotero items',
        searchPlaceholder:
          'Search Zotero items (title, author, DOI, ISBN, citation key, collection, tags)...',
        listAriaLabel: 'Zotero item list',
        openSourceSettings: 'Open Zotero settings',
      },
    },
  },
  descriptors: {
    issueSeparator: '; ',
    unsupportedGraphReasons: {
      not_db_graph:
        'The current graph is a Markdown (file-based) graph. Switch to a Logseq DB graph to use Logseq Folio.',
      no_active_graph: 'No active Logseq graph was detected. Open a Logseq DB graph to continue.',
    },
    lifecycleStatuses: enLifecycleStatuses,
    listScopes: {
      location: (location) => `location=${location}`,
      category: (category) => `category=${category}`,
      incremental: 'incremental list',
      full: 'full list',
      fetchDoc: 'document fetch',
      collections: 'collections list',
      deleted: 'deleted items',
      hydrateParents: 'parent hydration',
      hydrateChildren: 'child items hydration',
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
      catalogFetchingAll: 'Fetching all documents...',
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
      sharedTagDisabled: (ident, slot) =>
        `Shared tag "${ident}" referenced by slot "${slot}" is disabled; uncheck this slot or select a specific tag`,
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
      defaultPropertyNameConflict: (
        slot,
        displayName,
        conflictingTitle,
        compatible,
        actualType,
        actualCardinality,
        expectedType,
        expectedCardinality,
      ) =>
        compatible
          ? `Default property "${displayName}" for slot "${slot}" conflicts with existing property "${conflictingTitle}"; bind the existing property or rename it in Logseq`
          : `Default property "${displayName}" for slot "${slot}" conflicts with existing property "${conflictingTitle}" (${actualType} · ${actualCardinality}; expected ${expectedType} · ${expectedCardinality}); rename it in Logseq or uncheck this slot`,
      defaultTagNameConflict: (slot, displayName, conflictingTitle) =>
        `Default tag "#${displayName}" for slot "${slot}" conflicts with existing tag "#${conflictingTitle}"; bind the existing tag or rename it in Logseq`,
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
      tokenMissing: (sourceId) =>
        sourceId === 'zotero' ? 'Zotero API Key is missing' : 'Readwise Access Token is missing',
      tokenInvalid: (sourceId) =>
        sourceId === 'zotero'
          ? 'Zotero API Key is invalid or expired'
          : 'Readwise Access Token is invalid or expired',
      rateLimited: 'API rate limit reached; retrying automatically later',
      catalogRefreshFailed: 'Failed to refresh catalog',
      catalogError: 'Catalog operation failed',
      invalidLifecycleState: (operation, status) => {
        const statusLabel = enLifecycleStatuses[status];
        return operation === 'initialize'
          ? `Cannot initialize plugin while in "${statusLabel}" state`
          : `Cannot save config while in "${statusLabel}" state`;
      },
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
      pickerTokenInvalidated: (sourceId) =>
        sourceId === 'zotero'
          ? 'Zotero API Key is invalid; open settings to verify your key'
          : 'Readwise Access Token is invalid; open settings to verify your token',
      pickerInvalidConfig:
        'Graph shared configuration is invalid; open settings to fix it',
      pickerNotInitialized:
        'Open Logseq Folio settings to initialize the graph schema first',
      pickerGraphStateChanged: 'Graph state changed; please run the command again',
      importUnavailableBusy:
        'Another document is currently importing; please wait until it finishes',
      importUnavailableNotReady:
        'Plugin is not ready; initialize it in settings first',
      importUnavailableStateChanged: 'Plugin state changed; unable to continue import',
      importCancelledGraphChanged: 'Active graph switched; import cancelled',
      importCancelled: 'Import cancelled',
      importNotFound: (sourceId) =>
        sourceId === 'zotero'
          ? 'This item no longer exists in Zotero and was removed from the local catalog cache'
          : 'This document no longer exists in Readwise Reader and was removed from the local catalog cache',
      importDuplicatePage: (count) =>
        `Cannot import: ${count} duplicate pages found in graph. Keep 1 copy, delete the duplicates, and retry.`,
      tokenRequiredBeforeInit: 'Enter your Readwise Access Token before initializing.',
      schemaNotInitialized:
        'Graph schema is not initialized yet; initialize it in the Schema tab first.',
      sourceSchemaInvalid: (sourceId, formattedIssues) => {
        const sourceLabel = sourceId === 'zotero' ? 'Zotero' : 'Readwise';
        return formattedIssues.length > 0
          ? `${sourceLabel} schema invalid: ${formattedIssues}`
          : `${sourceLabel} schema is invalid`;
      },
      sourceSchemaNotInitialized: (sourceId) =>
        sourceId === 'zotero'
          ? 'Zotero schema is not initialized yet; initialize it in the Zotero tab first.'
          : 'Readwise schema is not initialized yet; initialize it in the Readwise tab first.',
      sourceNotConfigured: (sourceId) => {
        if (sourceId === 'zotero') {
          return 'Zotero API Key is not configured; configure it in the Zotero tab first.';
        }
        if (sourceId === 'readwise-reader') {
          return 'Readwise Access Token is not configured; configure it in the Readwise tab first.';
        }
        return 'Credentials for this source are not configured.';
      },
      zoteroKeyInvalid: 'Zotero API Key is invalid or expired',
      zoteroPermissionLibraryDenied:
        'This Zotero API Key does not grant library read permission ("Allow library access")',
      mainOperationBusy: (activeOpKind, sourceId) => {
        const sourceLabel =
          sourceId === 'zotero' ? 'Zotero' : sourceId === 'readwise-reader' ? 'Readwise' : null;
        switch (activeOpKind) {
          case 'sync':
            return sourceLabel
              ? `${sourceLabel} sync is currently in progress; please wait until it finishes`
              : 'A sync operation is currently in progress; please wait until it finishes';
          case 'import':
            return sourceLabel
              ? `Importing a document from ${sourceLabel}; please wait until it finishes`
              : 'Another document is currently importing; please wait until it finishes';
          case 'schema_init':
            return 'Schema initialization is currently in progress; please wait until it finishes';
          case 'schema_save':
            return 'Saving schema configuration; please wait until it finishes';
          case 'migration':
            return 'Logseq Zotero Local migration is currently in progress; please wait until it finishes';
          case 'legacy_schema_cleanup':
            return 'Legacy schema cleanup is currently in progress; please wait until it finishes';
        }
      },
    },
  },
} satisfies I18nDictionary;
