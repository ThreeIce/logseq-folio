import { redactText } from '../dev/redact';
import type {
  Cardinality,
  DuplicateAnchorConflict,
  NodePropSlot,
  PropValueType,
  PublicPropSlot,
  PublicTagSlot,
  SourceId,
} from '../domain/types';
import { redactDuplicateConflict } from '../reconcile/duplicate-conflicts';

type GraphLifecycleStatusName =
  | 'booting'
  | 'unsupported_graph'
  | 'uninitialized'
  | 'initializing'
  | 'invalid_config'
  | 'ready';

export type SourceLifecycleStatusName =
  | 'disconnected'
  | 'idle'
  | 'queued'
  | 'syncing'
  | 'importing';

export type MainOperationKind =
  | 'sync'
  | 'import'
  | 'schema_init'
  | 'schema_save'
  | 'migration'
  | 'legacy_schema_cleanup';

export type LifecycleStatusName =
  | GraphLifecycleStatusName
  | SourceLifecycleStatusName
  | 'disabled'
  | 'enabled';

export const SOURCE_ERROR_CODES = {
  zoteroKeyInvalid: 'ZOTERO_KEY_INVALID',
  zoteroPermissionLibraryDenied: 'ZOTERO_PERMISSION_LIBRARY_DENIED',
  schemaNotInitialized: 'SCHEMA_NOT_INITIALIZED',
  sourceSchemaInvalid: 'SOURCE_SCHEMA_INVALID',
  sourceSchemaNotInitialized: 'SOURCE_SCHEMA_NOT_INITIALIZED',
  sourceNotConfigured: 'SOURCE_NOT_CONFIGURED',
  duplicateSourceAnchor: 'DUPLICATE_SOURCE_ANCHOR',
  migrationFailed: 'MIGRATION_FAILED',
  migrationRateLimited: 'MIGRATION_RATE_LIMITED',
  legacySchemaAuditFailed: 'LEGACY_SCHEMA_AUDIT_FAILED',
  legacySchemaCleanupFailed: 'LEGACY_SCHEMA_CLEANUP_FAILED',
} as const;

export type UnsupportedGraphReason = 'not_db_graph' | 'no_active_graph';

export type SourceFetchScope =
  | { readonly kind: 'location'; readonly location: string }
  | { readonly kind: 'category'; readonly category: string }
  | { readonly kind: 'incremental' }
  | { readonly kind: 'full' }
  | { readonly kind: 'fetch_doc' }
  | { readonly kind: 'collections' }
  | { readonly kind: 'deleted' }
  | { readonly kind: 'hydrate_parents' }
  | { readonly kind: 'hydrate_children' }
  | { readonly kind: 'hydrate_annotation_parents' }
  | { readonly kind: 'hydrate_incremental_parents' };

export type ReaderListScope = SourceFetchScope;

export type ProgressDescriptor =
  | {
      readonly kind: 'wait_rate_limit';
      readonly scope: SourceFetchScope;
      readonly waitSeconds: number;
      readonly resumeAtMs?: number;
    }
  | {
      readonly kind: 'wait_retry';
      readonly scope: SourceFetchScope;
      readonly waitSeconds: number;
      readonly resumeAtMs?: number;
      readonly detail?: string;
    }
  | {
      readonly kind: 'wait_throttle';
      readonly scope: SourceFetchScope;
      readonly waitSeconds: number;
      readonly resumeAtMs?: number;
    }
  | {
      readonly kind: 'fetching_page';
      readonly scope: SourceFetchScope;
      readonly pageCount: number;
      readonly totalFetched: number;
    }
  | {
      readonly kind: 'fetched_page';
      readonly scope: SourceFetchScope;
      readonly pageCount: number;
      readonly pageSize: number;
      readonly totalFetched: number;
    }
  | { readonly kind: 'retrying_doc'; readonly remoteDocId: string }
  | {
      readonly kind: 'hydrating_annotation_parents';
      readonly current: number;
      readonly total: number;
    }
  | {
      readonly kind: 'hydrating_highlight_parents';
      readonly current: number;
      readonly total: number;
    }
  | {
      readonly kind: 'hydrating_annotated_docs';
      readonly current: number;
      readonly total: number;
    }
  | { readonly kind: 'catalog_fetching_all' }
  | { readonly kind: 'catalog_fetching_library' }
  | { readonly kind: 'catalog_fetching_location'; readonly location: string }
  | { readonly kind: 'catalog_hydrating_annotations' }
  | { readonly kind: 'catalog_expanding_feed' }
  | { readonly kind: 'catalog_rebuilding_all' }
  | { readonly kind: 'catalog_rebuilding_library' }
  | { readonly kind: 'catalog_rebuilding_annotations' }
  | { readonly kind: 'reconciling_docs'; readonly admittedDocCount: number }
  | { readonly kind: 'applying_mutations'; readonly totalPlans: number };

export type ValidationIssueCode =
  | 'MISSING_TAG'
  | 'SHARED_TAG_DISABLED'
  | 'MISSING_PROPERTY'
  | 'INCOMPATIBLE_PROPERTY_TYPE'
  | 'INCOMPATIBLE_PROPERTY_CARDINALITY'
  | 'MISSING_MULTI_CLASS_DEFAULT'
  | 'INVALID_MULTI_CLASS_DEFAULT'
  | 'DEFAULT_PROPERTY_NAME_CONFLICT'
  | 'DEFAULT_TAG_NAME_CONFLICT'
  | 'INVALID_TITLE_SANITIZATION';

export type ValidationIssue =
  | {
      readonly code: 'INVALID_TITLE_SANITIZATION';
      readonly slot: 'titleSanitization';
      readonly ident: 'titleSanitization';
    }
  | {
      readonly code: 'MISSING_TAG';
      readonly slot: PublicTagSlot;
      readonly ident: string;
    }
  | {
      readonly code: 'SHARED_TAG_DISABLED';
      readonly slot: PublicTagSlot;
      readonly ident: string;
    }
  | {
      readonly code: 'MISSING_PROPERTY';
      readonly slot: PublicPropSlot;
      readonly ident: string;
    }
  | {
      readonly code: 'INCOMPATIBLE_PROPERTY_TYPE';
      readonly slot: PublicPropSlot;
      readonly ident: string;
      readonly actualType: string;
      readonly expectedType: PropValueType;
    }
  | {
      readonly code: 'INCOMPATIBLE_PROPERTY_CARDINALITY';
      readonly slot: PublicPropSlot;
      readonly ident: string;
      readonly actualCardinality: Cardinality;
      readonly expectedCardinality: Cardinality;
    }
  | {
      readonly code: 'MISSING_MULTI_CLASS_DEFAULT';
      readonly slot: NodePropSlot;
      readonly ident: string;
    }
  | {
      readonly code: 'INVALID_MULTI_CLASS_DEFAULT';
      readonly slot: NodePropSlot;
      readonly ident: string;
      readonly configuredDefault: string;
      readonly allowedClasses: readonly string[];
    }
  | {
      readonly code: 'DEFAULT_PROPERTY_NAME_CONFLICT';
      readonly slot: PublicPropSlot;
      readonly ident: string;
      readonly displayName: string;
      readonly conflictingIdent: string;
      readonly conflictingTitle: string;
      readonly compatible: boolean;
      readonly actualType: string;
      readonly actualCardinality: Cardinality;
      readonly expectedType: PropValueType;
      readonly expectedCardinality: Cardinality;
    }
  | {
      readonly code: 'DEFAULT_TAG_NAME_CONFLICT';
      readonly slot: PublicTagSlot;
      readonly ident: string;
      readonly displayName: string;
      readonly conflictingIdent: string;
      readonly conflictingTitle: string;
    };

export type ValidationWarning =
  | {
      readonly code: 'MULTI_CLASS_DEFAULT_FALLBACK';
      readonly slot: NodePropSlot;
      readonly propIdent: string;
      readonly fallbackTagIdent: string;
    }
  | {
      readonly code: 'INVALID_MULTI_CLASS_DEFAULT_FALLBACK';
      readonly slot: NodePropSlot;
      readonly configuredDefault: string;
      readonly fallbackTagIdent: string;
    };

export type SyncWarning =
  | ValidationWarning
  | {
      readonly code: 'INVALID_DATETIME_VALUE';
      readonly slot: PublicPropSlot;
      readonly value: string;
    };

export type ErrorDescriptor =
  | { readonly kind: 'config_missing' }
  | {
      readonly kind: 'config_malformed';
      readonly errorKind?: 'json_decode' | 'schema_parse';
      readonly detail?: string;
    }
  | {
      readonly kind: 'config_bindings_invalid';
      readonly issues: readonly ValidationIssue[];
    }
  | { readonly kind: 'token_missing'; readonly sourceId?: SourceId }
  | { readonly kind: 'token_invalid'; readonly sourceId?: SourceId }
  | { readonly kind: 'rate_limited' }
  | { readonly kind: 'catalog_refresh_failed' }
  | { readonly kind: 'catalog_error' }
  | {
      readonly kind: 'invalid_lifecycle_state';
      readonly operation: 'initialize' | 'save_config';
      readonly status: LifecycleStatusName;
    }
  | {
      readonly kind: 'graph_changed_during_operation';
      readonly operation: 'initialize' | 'save_config';
    }
  | { readonly kind: 'import_page_unresolved'; readonly tempId: string }
  | { readonly kind: 'insert_context_missing' }
  | { readonly kind: 'insert_block_missing' }
  | { readonly kind: 'insert_unsupported_fallback' }
  | { readonly kind: 'insert_failed' }
  | { readonly kind: 'picker_unsupported_graph' }
  | { readonly kind: 'picker_booting' }
  | { readonly kind: 'picker_busy_importing' }
  | { readonly kind: 'picker_token_invalidated'; readonly sourceId?: SourceId }
  | { readonly kind: 'picker_invalid_config' }
  | { readonly kind: 'picker_not_initialized' }
  | { readonly kind: 'picker_graph_state_changed' }
  | { readonly kind: 'import_unavailable_busy' }
  | { readonly kind: 'import_unavailable_not_ready' }
  | { readonly kind: 'import_unavailable_state_changed' }
  | { readonly kind: 'import_cancelled_graph_changed' }
  | { readonly kind: 'import_cancelled' }
  | { readonly kind: 'import_not_found'; readonly sourceId?: SourceId }
  | { readonly kind: 'import_duplicate_page'; readonly conflict: DuplicateAnchorConflict }
  | { readonly kind: 'token_required_before_init' }
  | { readonly kind: 'zotero_key_invalid' }
  | { readonly kind: 'zotero_permission_library_denied' }
  | { readonly kind: 'schema_not_initialized' }
  | {
      readonly kind: 'source_schema_invalid';
      readonly sourceId: SourceId;
      readonly issues: readonly ValidationIssue[];
    }
  | { readonly kind: 'source_schema_not_initialized'; readonly sourceId: SourceId }
  | { readonly kind: 'source_not_configured'; readonly sourceId?: SourceId }
  | {
      readonly kind: 'main_operation_busy';
      readonly activeOpKind: MainOperationKind;
      readonly sourceId?: SourceId;
    }
  | { readonly kind: 'raw'; readonly detail: string };

export interface UserErrorPayload {
  readonly code: string;
  readonly descriptor: ErrorDescriptor;
  readonly rawDetail?: string;
  readonly recoverable: boolean;
  readonly occurredAt: string;
}

function redactSourceFetchScope(
  scope: SourceFetchScope,
  secrets: readonly string[],
): SourceFetchScope {
  switch (scope.kind) {
    case 'location':
      return {
        kind: 'location',
        location: redactText(scope.location, secrets),
      };
    case 'category':
      return {
        kind: 'category',
        category: redactText(scope.category, secrets),
      };
    case 'incremental':
    case 'full':
    case 'fetch_doc':
    case 'collections':
    case 'deleted':
    case 'hydrate_parents':
    case 'hydrate_children':
    case 'hydrate_annotation_parents':
    case 'hydrate_incremental_parents':
      return scope;
  }
}

function redactValidationIssue(
  issue: ValidationIssue,
  secrets: readonly string[],
): ValidationIssue {
  switch (issue.code) {
    case 'INVALID_TITLE_SANITIZATION':
      return issue;
    case 'MISSING_TAG':
    case 'SHARED_TAG_DISABLED':
    case 'MISSING_PROPERTY':
    case 'INCOMPATIBLE_PROPERTY_TYPE':
    case 'INCOMPATIBLE_PROPERTY_CARDINALITY':
    case 'MISSING_MULTI_CLASS_DEFAULT':
      return {
        ...issue,
        ident: redactText(issue.ident, secrets),
      };
    case 'INVALID_MULTI_CLASS_DEFAULT':
      return {
        ...issue,
        ident: redactText(issue.ident, secrets),
        configuredDefault: redactText(issue.configuredDefault, secrets),
        allowedClasses: issue.allowedClasses.map((cls) => redactText(cls, secrets)),
      };
    case 'DEFAULT_PROPERTY_NAME_CONFLICT':
    case 'DEFAULT_TAG_NAME_CONFLICT':
      return {
        ...issue,
        ident: redactText(issue.ident, secrets),
        displayName: redactText(issue.displayName, secrets),
        conflictingIdent: redactText(issue.conflictingIdent, secrets),
        conflictingTitle: redactText(issue.conflictingTitle, secrets),
      };
  }
}

function isProgressDescriptor(
  descriptor: ErrorDescriptor | ProgressDescriptor,
): descriptor is ProgressDescriptor {
  switch (descriptor.kind) {
    case 'wait_rate_limit':
    case 'wait_retry':
    case 'wait_throttle':
    case 'fetching_page':
    case 'fetched_page':
    case 'retrying_doc':
    case 'hydrating_annotation_parents':
    case 'hydrating_highlight_parents':
    case 'hydrating_annotated_docs':
    case 'catalog_fetching_all':
    case 'catalog_fetching_library':
    case 'catalog_fetching_location':
    case 'catalog_hydrating_annotations':
    case 'catalog_expanding_feed':
    case 'catalog_rebuilding_all':
    case 'catalog_rebuilding_library':
    case 'catalog_rebuilding_annotations':
    case 'reconciling_docs':
    case 'applying_mutations':
      return true;
    default:
      return false;
  }
}

function redactProgressDescriptor(
  descriptor: ProgressDescriptor,
  secrets: readonly string[],
): ProgressDescriptor {
  switch (descriptor.kind) {
    case 'wait_rate_limit':
    case 'wait_throttle':
    case 'fetching_page':
    case 'fetched_page':
      return {
        ...descriptor,
        scope: redactSourceFetchScope(descriptor.scope, secrets),
      };
    case 'wait_retry':
      return {
        ...descriptor,
        scope: redactSourceFetchScope(descriptor.scope, secrets),
        ...(descriptor.detail !== undefined
          ? { detail: redactText(descriptor.detail, secrets) }
          : {}),
      };
    case 'retrying_doc':
      return {
        ...descriptor,
        remoteDocId: redactText(descriptor.remoteDocId, secrets),
      };
    case 'catalog_fetching_location':
      return {
        ...descriptor,
        location: redactText(descriptor.location, secrets),
      };
    case 'hydrating_annotation_parents':
    case 'hydrating_highlight_parents':
    case 'hydrating_annotated_docs':
    case 'catalog_fetching_all':
    case 'catalog_fetching_library':
    case 'catalog_hydrating_annotations':
    case 'catalog_expanding_feed':
    case 'catalog_rebuilding_all':
    case 'catalog_rebuilding_library':
    case 'catalog_rebuilding_annotations':
    case 'reconciling_docs':
    case 'applying_mutations':
      return descriptor;
  }
}

function redactErrorDescriptor(
  descriptor: ErrorDescriptor,
  secrets: readonly string[],
): ErrorDescriptor {
  switch (descriptor.kind) {
    case 'config_malformed':
      return {
        ...descriptor,
        ...(descriptor.detail !== undefined
          ? { detail: redactText(descriptor.detail, secrets) }
          : {}),
      };
    case 'config_bindings_invalid':
    case 'source_schema_invalid':
      return {
        ...descriptor,
        issues: descriptor.issues.map((issue) => redactValidationIssue(issue, secrets)),
      };
    case 'import_page_unresolved':
      return {
        ...descriptor,
        tempId: redactText(descriptor.tempId, secrets),
      };
    case 'import_duplicate_page':
      return {
        ...descriptor,
        conflict: redactDuplicateConflict(descriptor.conflict, secrets),
      };
    case 'raw':
      return {
        kind: 'raw',
        detail: redactText(descriptor.detail, secrets),
      };
    case 'config_missing':
    case 'token_missing':
    case 'token_invalid':
    case 'rate_limited':
    case 'catalog_refresh_failed':
    case 'catalog_error':
    case 'invalid_lifecycle_state':
    case 'graph_changed_during_operation':
    case 'insert_context_missing':
    case 'insert_block_missing':
    case 'insert_unsupported_fallback':
    case 'insert_failed':
    case 'picker_unsupported_graph':
    case 'picker_booting':
    case 'picker_busy_importing':
    case 'picker_token_invalidated':
    case 'picker_invalid_config':
    case 'picker_not_initialized':
    case 'picker_graph_state_changed':
    case 'import_unavailable_busy':
    case 'import_unavailable_not_ready':
    case 'import_unavailable_state_changed':
    case 'import_cancelled_graph_changed':
    case 'import_cancelled':
    case 'import_not_found':
    case 'token_required_before_init':
    case 'zotero_key_invalid':
    case 'zotero_permission_library_denied':
    case 'schema_not_initialized':
    case 'source_schema_not_initialized':
    case 'source_not_configured':
    case 'main_operation_busy':
      return descriptor;
  }
}

export function redactDescriptor(
  descriptor: ErrorDescriptor,
  secrets?: readonly string[],
): ErrorDescriptor;
export function redactDescriptor(
  descriptor: ProgressDescriptor,
  secrets?: readonly string[],
): ProgressDescriptor;
export function redactDescriptor(
  descriptor: ErrorDescriptor | ProgressDescriptor,
  secrets?: readonly string[],
): ErrorDescriptor | ProgressDescriptor;
export function redactDescriptor(
  descriptor: ErrorDescriptor | ProgressDescriptor,
  secrets: readonly string[] = [],
): ErrorDescriptor | ProgressDescriptor {
  if (isProgressDescriptor(descriptor)) {
    return redactProgressDescriptor(descriptor, secrets);
  }
  return redactErrorDescriptor(descriptor, secrets);
}

export function redactWarning(
  warning: SyncWarning,
  secrets: readonly string[] = [],
): SyncWarning {
  switch (warning.code) {
    case 'INVALID_DATETIME_VALUE':
      return {
        ...warning,
        value: redactText(warning.value, secrets),
      };
    case 'MULTI_CLASS_DEFAULT_FALLBACK':
      return {
        ...warning,
        propIdent: redactText(warning.propIdent, secrets),
        fallbackTagIdent: redactText(warning.fallbackTagIdent, secrets),
      };
    case 'INVALID_MULTI_CLASS_DEFAULT_FALLBACK':
      return {
        ...warning,
        configuredDefault: redactText(warning.configuredDefault, secrets),
        fallbackTagIdent: redactText(warning.fallbackTagIdent, secrets),
      };
  }
}
