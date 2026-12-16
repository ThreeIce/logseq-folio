import type {
  ProgressDescriptor,
  SyncWarning,
  UnsupportedGraphReason,
  UserErrorPayload,
} from '../i18n/descriptors';

export type SourceId = 'readwise-reader';

export type AnchorEntityKind = 'doc' | 'doc-note' | 'highlight' | 'highlight-note';

export type AnchorKey = `${SourceId}:${AnchorEntityKind}:${string}`;

export type ContainerRole = 'document-notes' | 'highlights';

export type PublicTagSlot = 'reference' | 'documentNote' | 'highlight';

export type PublicPropSlot =
  | 'title'
  | 'author'
  | 'sourceUrl'
  | 'publication'
  | 'summary'
  | 'publishedDate'
  | 'savedAt'
  | 'docTags'
  | 'docReaderUrl'
  | 'highlightTags'
  | 'highlightReaderUrl';

export type NodePropSlot = 'author' | 'docTags' | 'highlightTags';

export type PropValueType = 'default' | 'node' | 'url' | 'date' | 'datetime' | 'json';

export type Cardinality = 'one' | 'many';

export type PropEnablementMap = Readonly<Record<PublicPropSlot, boolean>>;

export type TagEnablementMap = Readonly<Record<PublicTagSlot, boolean>>;

export interface RemoteDocumentMeta {
  readonly sourceId: SourceId;
  readonly remoteDocId: string;
  readonly title: string;
  readonly authors: readonly string[];
  readonly sourceUrl: string | null;
  readonly publication: string | null;
  readonly summary: string | null;
  readonly publishedDate: string | null;
  readonly savedAt: string | null;
  readonly tags: readonly string[];
  readonly sourceItemUrl: string | null;
  readonly location: string | null;
  readonly category: string | null;
  readonly updatedAt: string;
}

export interface RemoteDocumentNote {
  readonly sourceId: SourceId;
  readonly remoteNoteId: string;
  readonly text: string;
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
  readonly hide?: boolean;
  readonly hideEmptyValue?: boolean;
  readonly classes: readonly string[];
}

export interface SnapshotTagSchema {
  readonly entityId: number;
  readonly uuid: string;
  readonly ident: string;
  readonly title: string;
  readonly extendsIdents: readonly string[];
  readonly propertyIdents: readonly string[];
}

export interface GraphSchemaCatalog {
  readonly propertiesByIdent: ReadonlyMap<string, SnapshotPropertySchema>;
  readonly tagsByIdent: ReadonlyMap<string, SnapshotTagSchema>;
}

export interface SnapshotAnchoredPage {
  readonly entityId: number;
  readonly uuid: string;
  readonly title: string;
  readonly createdAt?: number;
  readonly sourceAnchors: readonly AnchorKey[];
  readonly tagIdents: readonly string[];
  readonly syncFingerprint: string | null;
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
      readonly mode: 'default' | 'existing';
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
      readonly mode: 'default' | 'existing';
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
  readonly syncFingerprint: string | null;
  readonly children: readonly PlannedBlockNode[];
}

export type MutationOp =
  | {
      readonly kind: 'create-node-page';
      readonly tempId: string;
      readonly title: string;
      readonly tagIdent: string | null;
    }
  | {
      readonly kind: 'create-reference-page';
      readonly tempId: string;
      readonly customUuid: string;
      readonly title: string;
      readonly sourceAnchor: AnchorKey;
      readonly tagIdents: readonly string[];
      readonly propertyWrites: readonly PlannedPropertyWrite[];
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
}

export type DisabledReason =
  | 'fresh_install'
  | 'device_join'
  | 'token_missing'
  | 'token_invalidated'
  | 'user_disabled'
  | 'invalid_config';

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

export type PluginLifecycleState =
  | { readonly status: 'booting'; readonly graphKey: string | null }
  | {
      readonly status: 'unsupported_graph';
      readonly graphKey: string | null;
      readonly reason: UnsupportedGraphReason;
    }
  | {
      readonly status: 'disabled';
      readonly graphKey: string;
      readonly reason: DisabledReason;
      readonly lastError: UserFacingError | null;
    }
  | { readonly status: 'initializing'; readonly graphKey: string }
  | {
      readonly status: 'enabled';
      readonly graphKey: string;
      readonly nextPollAt: string | null;
      readonly lastReport: SyncReport | null;
    }
  | {
      readonly status: 'syncing';
      readonly graphKey: string;
      readonly run: ActiveSyncRunState;
      readonly lastReport: SyncReport | null;
    }
  | {
      readonly status: 'importing';
      readonly graphKey: string;
      readonly activeImport: ActiveImportState;
      readonly lastReport: SyncReport | null;
    };
