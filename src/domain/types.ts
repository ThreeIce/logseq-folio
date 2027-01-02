import type {
  ProgressDescriptor,
  SyncWarning,
  UnsupportedGraphReason,
  UserErrorPayload,
} from '../i18n/descriptors';

export const SOURCE_IDS = ['readwise-reader', 'zotero'] as const;

export type SourceId = (typeof SOURCE_IDS)[number];

export type AnchorEntityKind = 'doc' | 'doc-note' | 'highlight' | 'highlight-note';

export type AnchorKey = `${SourceId}:${AnchorEntityKind}:${string}`;

export type ContainerRole = 'document-notes' | 'highlights';

export type DuplicateAnchorKind = 'page' | 'block' | 'container';

export type DuplicateBlockRole = 'document_note' | 'highlight' | 'highlight_note';

export interface DuplicateCopyRef {
  readonly entityId: number;
  readonly uuid: string;
  readonly title: string;
  readonly isPage: boolean;
  readonly pageTitle?: string;
  readonly createdAt?: number;
}

export interface DuplicateAnchorConflict {
  readonly kind: DuplicateAnchorKind;
  readonly sourceId: SourceId;
  readonly key: string;
  readonly remoteDocId?: string;
  readonly docTitle?: string;
  readonly blockRole?: DuplicateBlockRole;
  readonly containerRole?: ContainerRole;
  readonly snippet?: string;
  readonly copies: readonly DuplicateCopyRef[];
  readonly touchedInRun?: boolean;
}

export type PublicTagSlot = 'reference' | 'documentNote' | 'highlight';

export type PublicPropSlot =
  | 'title'
  | 'author'
  | 'sourceUrl'
  | 'publication'
  | 'summary'
  | 'publishedDate'
  | 'savedAt'
  | 'doi'
  | 'isbn'
  | 'citationKey'
  | 'folioSources'
  | 'readwiseTags'
  | 'readerUrl'
  | 'zoteroTags'
  | 'zoteroCollections'
  | 'zoteroUrl';

export type TaxonomyPropSlot = 'readwiseTags' | 'zoteroTags' | 'zoteroCollections';

export type NodePropSlot = 'author' | TaxonomyPropSlot;

export type DefaultPropKey =
  | 'title'
  | 'author'
  | 'source-url'
  | 'publication'
  | 'summary'
  | 'published-date'
  | 'saved-at'
  | 'doi'
  | 'isbn'
  | 'citation-key'
  | 'folio-sources'
  | 'tags'
  | 'reader-url'
  | 'collections'
  | 'zotero-url';

export interface TaxonomyTerm {
  readonly segments: readonly string[];
}

export interface PropSlotOptions {
  readonly author: { readonly includeAllCreatorRoles: boolean };
  readonly zoteroTags: { readonly excludeAutoTags: boolean };
}

export type PropValueType = 'default' | 'node' | 'url' | 'date' | 'datetime' | 'json';

export type Cardinality = 'one' | 'many';

export type PropEnablementMap = Readonly<Record<PublicPropSlot, boolean>>;

export type TagEnablementMap = Readonly<Record<PublicTagSlot, boolean>>;

export interface RemoteDocumentMeta {
  readonly sourceId: SourceId;
  readonly remoteDocId: string;
  readonly title: string;
  readonly authors: readonly string[];
  readonly allAuthors?: readonly string[];
  readonly sourceUrl: string | null;
  readonly publication: string | null;
  readonly summary: string | null;
  readonly publishedDate: string | null;
  readonly savedAt: string | null;
  readonly doi?: string | null;
  readonly isbn?: string | null;
  readonly citationKey?: string | null;
  readonly tags: readonly string[];
  readonly manualTags?: readonly string[];
  readonly collections?: readonly TaxonomyTerm[];
  readonly sourceItemUrl: string | null;
  readonly location: string | null;
  readonly category: string | null;
  readonly updatedAt: string;
}

export interface RemoteDocumentNote {
  readonly sourceId: SourceId;
  readonly remoteNoteId: string;
  readonly text: string;
  readonly sourceItemUrl?: string | null;
  readonly updatedAt: string;
}

export interface RemoteHighlightSortOrder {
  readonly locationOffset: number | null;
  readonly createdAt: string;
  readonly remoteHighlightId: string;
}

export interface RemoteHighlight {
  readonly sourceId: SourceId;
  readonly remoteHighlightId: string;
  readonly text: string;
  readonly note: string;
  readonly tags: readonly string[];
  readonly sourceItemUrl: string | null;
  readonly sortOrder: RemoteHighlightSortOrder;
  readonly updatedAt: string;
}

export interface RemoteDocBundle {
  readonly doc: RemoteDocumentMeta;
  readonly documentNotes: readonly RemoteDocumentNote[];
  readonly highlights: readonly RemoteHighlight[];
  readonly isCompleteChildrenSnapshot: boolean;
}

export interface SnapshotPropertySchema {
  readonly entityId: number;
  readonly uuid: string;
  readonly ident: string;
  readonly title: string;
  readonly type: PropValueType | (string & {});
  readonly cardinality: Cardinality;
  readonly valueType?: string;
  readonly builtIn?: boolean;
  readonly hide?: boolean;
  readonly hideEmptyValue?: boolean;
  readonly classes: readonly string[];
}

export interface SnapshotTagSchema {
  readonly entityId: number;
  readonly uuid: string;
  readonly ident: string;
  readonly title: string;
  readonly builtIn?: boolean;
  readonly extendsIdents: readonly string[];
  readonly propertyIdents: readonly string[];
}

export interface GraphSchemaCatalog {
  readonly propertiesByIdent: ReadonlyMap<string, SnapshotPropertySchema>;
  readonly tagsByIdent: ReadonlyMap<string, SnapshotTagSchema>;
}

export interface SyncBaselineV1 {
  readonly v: 1;
  readonly sources: Readonly<
    Partial<Record<SourceId, Readonly<Record<string, readonly string[]>>>>
  >;
}

export type PlannedBaselineItem =
  | { readonly kind: 'literal'; readonly value: string }
  | { readonly kind: 'node-ref'; readonly ref: EntityRef };

export interface PlannedSourceBaselineUpdate {
  readonly sourceId: SourceId;
  readonly existingRaw: SyncBaselineV1 | null;
  readonly activeMultiValuePropIdents: ReadonlySet<string>;
  readonly entriesByPropIdent: ReadonlyMap<string, readonly PlannedBaselineItem[]>;
}

export interface SnapshotNodeRef {
  readonly entityId: number;
  readonly uuid: string | null;
}

export interface SnapshotAnchoredPage {
  readonly entityId: number;
  readonly uuid: string;
  readonly title: string;
  readonly createdAt?: number;
  readonly sourceAnchors: readonly AnchorKey[];
  readonly tagIdents: readonly string[];
  readonly syncFingerprint: string | null;
  readonly syncBaseline?: SyncBaselineV1 | null;
  readonly publicProps: ReadonlyMap<string, unknown>;
}

export interface SnapshotContainerBlock {
  readonly entityId: number;
  readonly uuid: string;
  readonly pageEntityId: number;
  readonly parentEntityId: number;
  readonly role: ContainerRole;
  readonly title: string;
  readonly createdAt?: number;
}

export interface SnapshotManagedBlock {
  readonly entityId: number;
  readonly uuid: string;
  readonly pageEntityId: number;
  readonly parentEntityId: number;
  readonly title: string;
  readonly createdAt?: number;
  readonly sourceAnchors: readonly AnchorKey[];
  readonly tagIdents: readonly string[];
  readonly syncFingerprint: string | null;
  readonly syncBaseline?: SyncBaselineV1 | null;
  readonly publicProps: ReadonlyMap<string, unknown>;
}

export interface SnapshotPageCandidate {
  readonly entityId: number;
  readonly uuid: string;
  readonly title: string;
  readonly aliases: readonly string[];
  readonly tagIdents: readonly string[];
  readonly effectiveTagIdents: ReadonlySet<string>;
}

export interface SnapshotConfigPage {
  readonly entityId: number;
  readonly uuid: string;
  readonly title: string;
  readonly rawConfig: unknown;
}

export interface GraphSnapshot {
  readonly schema: GraphSchemaCatalog;
  readonly configPage: SnapshotConfigPage | null;
  readonly pagesBySourceAnchor: ReadonlyMap<AnchorKey, SnapshotAnchoredPage>;
  readonly managedBlocksBySourceAnchor: ReadonlyMap<AnchorKey, SnapshotManagedBlock>;
  readonly containersByPageAndRole: ReadonlyMap<string, SnapshotContainerBlock>;
  readonly duplicatePagesByAnchor?: ReadonlyMap<AnchorKey, readonly SnapshotAnchoredPage[]>;
  readonly duplicateBlocksByAnchor?: ReadonlyMap<AnchorKey, readonly SnapshotManagedBlock[]>;
  readonly duplicateContainersByPageAndRole?: ReadonlyMap<
    string,
    readonly SnapshotContainerBlock[]
  >;
  readonly allPages: readonly SnapshotPageCandidate[];
  readonly pagesByLowerTitle: ReadonlyMap<string, readonly SnapshotPageCandidate[]>;
  readonly pagesByLowerAlias: ReadonlyMap<string, readonly SnapshotPageCandidate[]>;
}

export interface ResolvedNodeBinding {
  readonly slot: NodePropSlot;
  readonly propIdent: string;
  readonly allowedBusinessTagIdents: readonly string[];
  readonly effectiveAllowedTagIdents: ReadonlySet<string>;
  readonly defaultNewTagIdent: string | null;
}

export type ResolvedTagBinding =
  | {
      readonly slot: PublicTagSlot;
      readonly enabled: false;
    }
  | {
      readonly slot: PublicTagSlot;
      readonly enabled: true;
      readonly ident: string;
      readonly mode: 'shared' | 'default' | 'existing';
      readonly existsInGraph: boolean;
      readonly entityId: number | null;
      readonly uuid: string | null;
      readonly displayName: string;
    };

export type ResolvedPropBinding =
  | {
      readonly slot: PublicPropSlot;
      readonly enabled: false;
    }
  | {
      readonly slot: PublicPropSlot;
      readonly enabled: true;
      readonly ident: string;
      readonly mode: 'default';
      readonly defaultKey: DefaultPropKey;
      readonly existsInGraph: boolean;
      readonly entityId: number | null;
      readonly uuid: string | null;
      readonly displayName: string;
      readonly type: PropValueType;
      readonly cardinality: Cardinality;
    }
  | {
      readonly slot: PublicPropSlot;
      readonly enabled: true;
      readonly ident: string;
      readonly mode: 'existing';
      readonly existsInGraph: boolean;
      readonly entityId: number | null;
      readonly uuid: string | null;
      readonly displayName: string;
      readonly type: PropValueType;
      readonly cardinality: Cardinality;
    };

export interface ResolvedBindings {
  readonly tags: Readonly<Record<PublicTagSlot, ResolvedTagBinding>>;
  readonly props: Readonly<Record<PublicPropSlot, ResolvedPropBinding>>;
  readonly nodeBindings: Readonly<Partial<Record<NodePropSlot, ResolvedNodeBinding>>>;
}

export type EntityRef =
  | { readonly kind: 'existing'; readonly entityId: number; readonly uuid: string }
  | { readonly kind: 'temp'; readonly tempId: string };

export interface PlannedPropertyWrite {
  readonly propIdent: string;
  readonly value: unknown;
  readonly mode: 'scalar' | 'node-entity-ids';
  readonly nodeRefs?: readonly EntityRef[];
  readonly reset?: boolean;
}

export interface PlannedBlockNode {
  readonly tempId: string;
  readonly customUuid: string;
  readonly title: string;
  readonly sourceAnchor: AnchorKey | null;
  readonly containerRole: ContainerRole | null;
  readonly tagIdents: readonly string[];
  readonly propertyWrites: readonly PlannedPropertyWrite[];
  readonly syncBaseline?: PlannedSourceBaselineUpdate | null;
  readonly syncFingerprint: string | null;
  readonly children: readonly PlannedBlockNode[];
}

export type MutationOp =
  | {
      readonly kind: 'create-node-page';
      readonly tempId: string;
      readonly title: string;
      readonly tagIdents: readonly string[];
    }
  | {
      readonly kind: 'create-reference-page';
      readonly tempId: string;
      readonly customUuid: string;
      readonly title: string;
      readonly sourceAnchor: AnchorKey;
      readonly tagIdents: readonly string[];
      readonly propertyWrites: readonly PlannedPropertyWrite[];
      readonly syncBaseline?: PlannedSourceBaselineUpdate | null;
      readonly syncFingerprint: string;
    }
  | {
      readonly kind: 'add-tags';
      readonly target: EntityRef;
      readonly tagIdents: readonly string[];
    }
  | {
      readonly kind: 'upsert-properties';
      readonly target: EntityRef;
      readonly writes: readonly PlannedPropertyWrite[];
    }
  | {
      readonly kind: 'remove-properties';
      readonly target: EntityRef;
      readonly propIdents: readonly string[];
    }
  | {
      readonly kind: 'update-block-title';
      readonly target: EntityRef;
      readonly title: string;
    }
  | {
      readonly kind: 'insert-block-tree';
      readonly parent: EntityRef;
      readonly position: 'first' | 'last';
      readonly nodes: readonly PlannedBlockNode[];
    }
  | {
      readonly kind: 'commit-sync-baseline';
      readonly target: EntityRef;
      readonly update: PlannedSourceBaselineUpdate;
    }
  | {
      readonly kind: 'commit-fingerprint';
      readonly target: EntityRef;
      readonly fingerprint: string;
    };

export type PlannedTargetPage =
  | {
      readonly kind: 'existing';
      readonly entityId: number;
      readonly uuid: string;
      readonly title: string;
    }
  | {
      readonly kind: 'created';
      readonly tempId: string;
      readonly title: string;
    };

export interface ReferencePageIdentity {
  readonly entityId: number;
  readonly uuid: string;
  readonly title: string;
}

export interface DocumentMutationPlan {
  readonly sourceId: SourceId;
  readonly remoteDocId: string;
  readonly docAnchor: AnchorKey;
  readonly targetPage: PlannedTargetPage;
  readonly isNoOp: boolean;
  readonly ops: readonly MutationOp[];
  readonly warnings: readonly SyncWarning[];
  readonly rejectedByDuplicatePage?: DuplicateAnchorConflict;
  readonly duplicateConflicts?: readonly DuplicateAnchorConflict[];
}

export type SyncRunPhase =
  | 'checking_auth'
  | 'fetching_remote'
  | 'hydrating_remote'
  | 'loading_snapshot'
  | 'reconciling'
  | 'applying_mutations'
  | 'finalizing';

export type SyncTrigger = 'manual' | 'startup_delay' | 'poll';

export interface ActiveSyncRunState {
  readonly runId: string;
  readonly trigger: SyncTrigger;
  readonly phase: SyncRunPhase;
  readonly detail?: ProgressDescriptor;
  readonly startedAt: string;
  readonly processedDocs: number;
  readonly totalDocs: number;
  readonly cancellable: boolean;
}

export interface DocumentSyncError {
  readonly sourceId: SourceId;
  readonly remoteDocId: string;
  readonly title: string | null;
  readonly code: string;
  readonly rawMessage: string;
  readonly occurredAt: string;
}

export type UserFacingError = UserErrorPayload;

export interface SyncReport {
  readonly runId: string;
  readonly trigger: SyncTrigger;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly status: 'success' | 'partial_failure' | 'failed' | 'cancelled';
  readonly fullRescan: boolean;
  readonly fetchedDocCount: number;
  readonly admittedDocCount: number;
  readonly createdPages: number;
  readonly updatedPages: number;
  readonly noOpDocs: number;
  readonly createdBlocks: number;
  readonly updatedBlocks: number;
  readonly totalWriteCalls: number;
  readonly warnings: readonly SyncWarning[];
  readonly docErrors: readonly DocumentSyncError[];
  readonly fatalError: UserFacingError | null;
  readonly duplicateConflicts?: readonly DuplicateAnchorConflict[];
}

export type ImportRunPhase =
  | 'preempting_sync'
  | 'fetching_doc'
  | 'writing_graph'
  | 'inserting_ref';

export interface ActiveImportState {
  readonly importId: string;
  readonly remoteDocId: string;
  readonly title: string;
  readonly phase: ImportRunPhase;
  readonly detail?: ProgressDescriptor;
  readonly startedAt: string;
}

export type GraphLifecycleState =
  | { readonly status: 'booting'; readonly graphKey: string | null }
  | {
      readonly status: 'unsupported_graph';
      readonly graphKey: string | null;
      readonly reason: UnsupportedGraphReason;
    }
  | {
      readonly status: 'uninitialized';
      readonly graphKey: string;
      readonly configPageUuid?: string | null;
      readonly lastError: UserFacingError | null;
    }
  | { readonly status: 'initializing'; readonly graphKey: string }
  | {
      readonly status: 'invalid_config';
      readonly graphKey: string;
      readonly configPageUuid: string;
      readonly error: UserFacingError;
    }
  | { readonly status: 'ready'; readonly graphKey: string; readonly configPageUuid: string };

export type SourceStage = 'uninitialized' | 'disabled' | 'active';

export type SourceDisconnectedReason =
  | 'schema_uninitialized'
  | 'disabled'
  | 'shared_schema_paused'
  | 'token_invalidated';

export type SourceLifecycleState =
  | {
      readonly status: 'disconnected';
      readonly reason: SourceDisconnectedReason;
      readonly lastError: UserFacingError | null;
    }
  | {
      readonly status: 'idle';
      readonly nextPollAt: string | null;
      readonly lastReport: SyncReport | null;
      readonly importDuplicateConflicts?: readonly DuplicateAnchorConflict[];
    }
  | {
      readonly status: 'queued';
      readonly trigger: SyncTrigger;
      readonly lastReport: SyncReport | null;
      readonly importDuplicateConflicts?: readonly DuplicateAnchorConflict[];
    }
  | {
      readonly status: 'syncing';
      readonly run: ActiveSyncRunState;
      readonly lastReport: SyncReport | null;
      readonly importDuplicateConflicts?: readonly DuplicateAnchorConflict[];
    }
  | {
      readonly status: 'importing';
      readonly activeImport: ActiveImportState;
      readonly lastReport: SyncReport | null;
      readonly importDuplicateConflicts?: readonly DuplicateAnchorConflict[];
    };
