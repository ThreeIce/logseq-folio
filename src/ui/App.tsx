import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { CatalogFreshnessState } from '../catalog/types';
import {
  createDefaultGraphConfig,
  type GraphSharedConfigV3,
  type PropBindingTarget,
  type PropSlotBindingConfig,
  type ReadwiseAdmissionRules,
  type ReadwiseImportRules,
  type SourceTagBindingTarget,
  type SourceTagSlotBindingConfig,
  type TagBindingTarget,
  type TagSlotBindingConfig,
  type TitleSanitizationConfig,
  type ZoteroAdmissionRules,
} from '../config/graph-config';
import {
  createDefaultGraphLocalState,
  MIN_POLL_INTERVAL_MINUTES,
  type PerGraphLocalState,
} from '../config/local-config';
import {
  deriveSourceStage,
  validateAndResolveConfig,
  type ValidationIssue,
} from '../config/validator';
import {
  BUILTIN_CLASS_IDENTS,
  DEFAULT_PROP_TARGETS,
  NODE_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  SHARED_NODE_PROP_SLOTS,
  SHARED_PROP_SLOTS,
  SOURCE_NODE_PROP_SLOTS,
  SOURCE_PROP_SLOTS,
  getSourceNodePropSlots,
  getSourcePropSlots,
} from '../domain/schema-specs';
import {
  SOURCE_IDS,
  type NodePropSlot,
  type PropSlotOptions,
  type PublicPropSlot,
  type PublicTagSlot,
  type SourceId,
  type SourceLifecycleState,
  type UserFacingError,
} from '../domain/types';
import type { ErrorDescriptor } from '../i18n/descriptors';
import {
  formatErrorDescriptor,
  formatUnsupportedGraphReason,
  formatUserError,
  formatValidationIssue,
  getMessages,
} from '../i18n/dictionary';
import type { SupportedLocale } from '../i18n/locale';
import type {
  ControllerSnapshot,
  FolioController,
  SettingsTabId,
  SourceSchemaBindingsInput,
} from '../runtime/folio-controller';
import { AlertNotice } from './AlertNotice';
import { mergeDuplicateConflicts } from './DuplicateConflictList';
import { I18nProvider, useI18n } from './i18n';
import type { OpenNodeRefHandler } from './node-navigation';
import { ReadwiseTab } from './ReadwiseTab';
import { countPendingMultiClassSlots, hasScopedBindingChanges } from './schema-markers';
import { SchemaTab } from './SchemaTab';
import { SyncStatusTab } from './SyncStatusTab';
import type { ZoteroLocalMigrationBindings } from './ZoteroLocalMigrationSection';
import { ZoteroTab } from './ZoteroTab';
import './styles.css';

export type AppTab = SettingsTabId;

export interface AppProps {
  readonly controller: FolioController;
  readonly onClose?: () => void;
  readonly initialTab?: AppTab;
  readonly onOpenExternalLink?: (url: string) => void;
  readonly onOpenNodeRef?: OpenNodeRefHandler;
}

interface SharedSchemaDraft {
  readonly titleSanitization: TitleSanitizationConfig;
  readonly tags: Readonly<Record<PublicTagSlot, TagSlotBindingConfig>>;
  readonly props: Readonly<Partial<Record<PublicPropSlot, PropSlotBindingConfig>>>;
  readonly multiClassDefaultTagIdents: Readonly<Partial<Record<NodePropSlot, string>>>;
  readonly authorOptions: PropSlotOptions['author'];
}

interface ReadwiseDraft {
  readonly token: string;
  readonly pollIntervalMinutes: number;
  readonly admission: ReadwiseAdmissionRules;
  readonly importRules: ReadwiseImportRules;
  readonly tags: Readonly<Record<PublicTagSlot, SourceTagSlotBindingConfig>>;
  readonly props: Readonly<Partial<Record<PublicPropSlot, PropSlotBindingConfig>>>;
  readonly multiClassDefaultTagIdents: Readonly<Partial<Record<NodePropSlot, string>>>;
}

interface ZoteroDraft {
  readonly apiKey: string;
  readonly pollIntervalMinutes: number;
  readonly admission: ZoteroAdmissionRules;
  readonly tags: Readonly<Record<PublicTagSlot, SourceTagSlotBindingConfig>>;
  readonly props: Readonly<Partial<Record<PublicPropSlot, PropSlotBindingConfig>>>;
  readonly multiClassDefaultTagIdents: Readonly<Partial<Record<NodePropSlot, string>>>;
  readonly zoteroTagsOptions: PropSlotOptions['zoteroTags'];
}

type PendingConfirmAction =
  | { readonly kind: 'save_schema' }
  | { readonly kind: 'save_source'; readonly sourceId: SourceId }
  | { readonly kind: 'enable_source'; readonly sourceId: SourceId };

type SubmittingAction =
  | null
  | 'init_schema'
  | 'save_schema'
  | 'init_source'
  | 'save_source'
  | 'enable_source'
  | 'disable_source'
  | 'auto_sync';

type ActionFeedback =
  | { readonly tone: 'success'; readonly kind: 'settings_saved' }
  | { readonly tone: 'success'; readonly kind: 'schema_initialized' }
  | { readonly tone: 'success'; readonly kind: 'source_schema_initialized' }
  | { readonly tone: 'success'; readonly kind: 'source_enabled' }
  | { readonly tone: 'success'; readonly kind: 'source_disabled' }
  | { readonly tone: 'warn'; readonly kind: 'source_saved_disabled_empty_credentials' }
  | {
      readonly tone: 'warn';
      readonly kind: 'source_saved_disabled_invalid_credentials';
      readonly credentialError?: UserFacingError;
    }
  | { readonly tone: 'error'; readonly error: UserFacingError }
  | { readonly tone: 'error'; readonly descriptor: ErrorDescriptor };

type ScopedAlertModel =
  | { readonly kind: 'issues'; readonly key: string; readonly issues: readonly ValidationIssue[] }
  | { readonly kind: 'message'; readonly key: string; readonly message: string };

function formatActionFeedback(locale: SupportedLocale, feedback: ActionFeedback): string {
  const appCopy = getMessages(locale).app;
  if (feedback.tone === 'success') {
    switch (feedback.kind) {
      case 'settings_saved':
        return appCopy.settingsSaved;
      case 'schema_initialized':
        return appCopy.schemaInitialized;
      case 'source_schema_initialized':
        return appCopy.sourceSchemaInitialized;
      case 'source_enabled':
        return appCopy.sourceEnabled;
      case 'source_disabled':
        return appCopy.sourceDisabled;
    }
  }
  if (feedback.tone === 'warn') {
    if (feedback.kind === 'source_saved_disabled_empty_credentials') {
      return appCopy.sourceSavedAndDisabledEmptyCredentials;
    }
    const detail = feedback.credentialError
      ? formatUserError(locale, feedback.credentialError)
      : '';
    return appCopy.sourceSavedAndDisabledInvalidCredentials(detail);
  }
  if ('error' in feedback) {
    return formatUserError(locale, feedback.error);
  }
  return formatErrorDescriptor(locale, feedback.descriptor);
}

function isNodePropSlot(slot: PublicPropSlot): slot is NodePropSlot {
  return (NODE_PROP_SLOTS as readonly string[]).includes(slot);
}

function isCatalogActiveScan(kind: CatalogFreshnessState['kind']): boolean {
  return (
    kind === 'rebuilding' ||
    kind === 'cold_phase1_library' ||
    kind === 'cold_phase2_annotations' ||
    kind === 'cold_full_all' ||
    kind === 'expanding_feed'
  );
}

function isSourceBusy(source: SourceLifecycleState): boolean {
  return source.status === 'syncing' || source.status === 'importing';
}

function clampPollMinutes(value: number): number {
  return Math.max(MIN_POLL_INTERVAL_MINUTES, Math.floor(value || MIN_POLL_INTERVAL_MINUTES));
}

function pickSourceTagSlots(
  sourceTags: Readonly<Record<PublicTagSlot, SourceTagSlotBindingConfig>>,
): Readonly<Record<PublicTagSlot, SourceTagSlotBindingConfig>> {
  const picked = {} as Record<PublicTagSlot, SourceTagSlotBindingConfig>;
  for (const slot of PUBLIC_TAG_SLOTS) {
    picked[slot] = sourceTags[slot];
  }
  return picked;
}

function pickPropSlots(
  sourceProps: Readonly<Record<PublicPropSlot, PropSlotBindingConfig>>,
  slots: readonly PublicPropSlot[],
): Readonly<Partial<Record<PublicPropSlot, PropSlotBindingConfig>>> {
  const picked: Partial<Record<PublicPropSlot, PropSlotBindingConfig>> = {};
  for (const slot of slots) {
    picked[slot] = sourceProps[slot];
  }
  return picked;
}

function pickMultiClassSlots(
  sourceMultiClass: Readonly<Partial<Record<NodePropSlot, string>>>,
  slots: readonly NodePropSlot[],
): Readonly<Partial<Record<NodePropSlot, string>>> {
  const picked: Partial<Record<NodePropSlot, string>> = {};
  for (const slot of slots) {
    const value = sourceMultiClass[slot];
    if (value !== undefined) {
      picked[slot] = value;
    }
  }
  return picked;
}

function extractSharedSchemaDraft(
  config: GraphSharedConfigV3 | null,
  fallback: GraphSharedConfigV3,
): SharedSchemaDraft {
  const base = config ?? fallback;
  const tags = {} as Record<PublicTagSlot, TagSlotBindingConfig>;
  for (const slot of PUBLIC_TAG_SLOTS) {
    tags[slot] = base.bindings.tags[slot];
  }
  return {
    titleSanitization: base.titleSanitization,
    tags,
    props: pickPropSlots(base.bindings.props, SHARED_PROP_SLOTS),
    multiClassDefaultTagIdents: pickMultiClassSlots(
      base.bindings.multiClassDefaultTagIdents,
      SHARED_NODE_PROP_SLOTS,
    ),
    authorOptions: base.bindings.propOptions.author,
  };
}

function extractReadwiseDraft(
  config: GraphSharedConfigV3 | null,
  localState: PerGraphLocalState | null,
  fallbackConfig: GraphSharedConfigV3,
  fallbackLocal: PerGraphLocalState,
): ReadwiseDraft {
  const baseConfig = config ?? fallbackConfig;
  const rwCfg = baseConfig.sources['readwise-reader'];
  const rwLocal = (localState ?? fallbackLocal).sources['readwise-reader'];
  return {
    token: rwLocal.accessToken,
    pollIntervalMinutes: rwLocal.pollIntervalMinutes,
    admission: rwCfg.admission,
    importRules: rwCfg.importRules,
    tags: pickSourceTagSlots(baseConfig.bindings.sourceTags['readwise-reader']),
    props: pickPropSlots(baseConfig.bindings.props, SOURCE_PROP_SLOTS['readwise-reader']),
    multiClassDefaultTagIdents: pickMultiClassSlots(
      baseConfig.bindings.multiClassDefaultTagIdents,
      SOURCE_NODE_PROP_SLOTS['readwise-reader'],
    ),
  };
}

function extractZoteroDraft(
  config: GraphSharedConfigV3 | null,
  localState: PerGraphLocalState | null,
  fallbackConfig: GraphSharedConfigV3,
  fallbackLocal: PerGraphLocalState,
): ZoteroDraft {
  const baseConfig = config ?? fallbackConfig;
  const zCfg = baseConfig.sources.zotero;
  const zLocal = (localState ?? fallbackLocal).sources.zotero;
  return {
    apiKey: zLocal.apiKey,
    pollIntervalMinutes: zLocal.pollIntervalMinutes,
    admission: zCfg.admission,
    tags: pickSourceTagSlots(baseConfig.bindings.sourceTags.zotero),
    props: pickPropSlots(baseConfig.bindings.props, SOURCE_PROP_SLOTS.zotero),
    multiClassDefaultTagIdents: pickMultiClassSlots(
      baseConfig.bindings.multiClassDefaultTagIdents,
      SOURCE_NODE_PROP_SLOTS.zotero,
    ),
    zoteroTagsOptions: baseConfig.bindings.propOptions.zoteroTags,
  };
}

function composeSharedSchemaConfig(
  base: GraphSharedConfigV3,
  draft: SharedSchemaDraft,
): GraphSharedConfigV3 {
  const props: Record<PublicPropSlot, PropSlotBindingConfig> = { ...base.bindings.props };
  for (const slot of SHARED_PROP_SLOTS) {
    const nextSlot = draft.props[slot];
    if (nextSlot !== undefined) {
      props[slot] = nextSlot;
    }
  }
  const multiClassDefaultTagIdents: Partial<Record<NodePropSlot, string>> = {
    ...base.bindings.multiClassDefaultTagIdents,
  };
  for (const slot of SHARED_NODE_PROP_SLOTS) {
    const nextTag = draft.multiClassDefaultTagIdents[slot];
    if (nextTag !== undefined) {
      multiClassDefaultTagIdents[slot] = nextTag;
    } else {
      delete multiClassDefaultTagIdents[slot];
    }
  }
  return {
    ...base,
    titleSanitization: draft.titleSanitization,
    bindings: {
      tags: draft.tags,
      sourceTags: base.bindings.sourceTags,
      props,
      multiClassDefaultTagIdents,
      propOptions: {
        ...base.bindings.propOptions,
        author: draft.authorOptions,
      },
    },
  };
}

function composeSourceSchemaConfig(
  base: GraphSharedConfigV3,
  sourceId: SourceId,
  draftTags: Readonly<Record<PublicTagSlot, SourceTagSlotBindingConfig>>,
  draftProps: Readonly<Partial<Record<PublicPropSlot, PropSlotBindingConfig>>>,
  draftMultiClass: Readonly<Partial<Record<NodePropSlot, string>>>,
  zoteroTagsOptions?: PropSlotOptions['zoteroTags'],
): GraphSharedConfigV3 {
  const sourceTags: Record<
    SourceId,
    Readonly<Record<PublicTagSlot, SourceTagSlotBindingConfig>>
  > = {
    ...base.bindings.sourceTags,
    [sourceId]: pickSourceTagSlots(draftTags),
  };
  const props: Record<PublicPropSlot, PropSlotBindingConfig> = { ...base.bindings.props };
  for (const slot of getSourcePropSlots(sourceId)) {
    const nextSlot = draftProps[slot];
    if (nextSlot !== undefined) {
      props[slot] = nextSlot;
    }
  }
  const multiClassDefaultTagIdents: Partial<Record<NodePropSlot, string>> = {
    ...base.bindings.multiClassDefaultTagIdents,
  };
  for (const slot of getSourceNodePropSlots(sourceId)) {
    const nextTag = draftMultiClass[slot];
    if (nextTag !== undefined) {
      multiClassDefaultTagIdents[slot] = nextTag;
    } else {
      delete multiClassDefaultTagIdents[slot];
    }
  }
  return {
    ...base,
    bindings: {
      ...base.bindings,
      sourceTags,
      props,
      multiClassDefaultTagIdents,
      propOptions:
        zoteroTagsOptions !== undefined
          ? {
              ...base.bindings.propOptions,
              zoteroTags: zoteroTagsOptions,
            }
          : base.bindings.propOptions,
    },
  };
}

function buildSourceSchemaInput(
  sourceId: SourceId,
  draftTags: Readonly<Record<PublicTagSlot, SourceTagSlotBindingConfig>>,
  draftProps: Readonly<Partial<Record<PublicPropSlot, PropSlotBindingConfig>>>,
  draftMultiClass: Readonly<Partial<Record<NodePropSlot, string>>>,
  zoteroTagsOptions?: PropSlotOptions['zoteroTags'],
): SourceSchemaBindingsInput {
  const tags: Partial<Record<PublicTagSlot, SourceTagSlotBindingConfig>> = {};
  for (const slot of PUBLIC_TAG_SLOTS) {
    tags[slot] = draftTags[slot];
  }
  const props: Partial<Record<PublicPropSlot, PropSlotBindingConfig>> = {};
  for (const slot of getSourcePropSlots(sourceId)) {
    const nextSlot = draftProps[slot];
    if (nextSlot !== undefined) {
      props[slot] = nextSlot;
    }
  }
  const multiClassDefaultTagIdents: Partial<Record<NodePropSlot, string | undefined>> = {};
  for (const slot of getSourceNodePropSlots(sourceId)) {
    multiClassDefaultTagIdents[slot] = draftMultiClass[slot];
  }
  return {
    tags,
    props,
    multiClassDefaultTagIdents,
    ...(zoteroTagsOptions !== undefined ? { propOptions: { zoteroTags: zoteroTagsOptions } } : {}),
  };
}

function formatShortGraphName(graphKey: string | null, noGraphDetected: string): string {
  if (!graphKey) {
    return noGraphDetected;
  }
  const trimmed = graphKey.trim();
  const withoutPrefix = trimmed.replace(/^logseq_(?:db|local)_/i, '');
  const segments = withoutPrefix.split(/[\\/]/).filter((part) => part.length > 0);
  return segments[segments.length - 1] ?? withoutPrefix;
}

function getSidebarDotClass(snapshot: ControllerSnapshot): string {
  const { graph, sources, localState } = snapshot;
  if (graph.status === 'unsupported_graph' || graph.status === 'invalid_config') {
    return 'folio-dot--err';
  }
  if (graph.status === 'initializing' || snapshot.activeMainOp !== null) {
    return 'folio-dot--run';
  }
  for (const sourceId of SOURCE_IDS) {
    const source = sources[sourceId];
    if (source.status === 'syncing' || source.status === 'importing' || source.status === 'queued') {
      return 'folio-dot--run';
    }
  }
  for (const sourceId of SOURCE_IDS) {
    const source = sources[sourceId];
    if (
      source.status === 'disconnected' &&
      (source.reason === 'token_invalidated' ||
        (source.reason === 'schema_uninitialized' && source.lastError !== null))
    ) {
      return 'folio-dot--err';
    }
    if (source.status !== 'disconnected') {
      const report = source.lastReport;
      const mergedDuplicates = mergeDuplicateConflicts(
        report?.duplicateConflicts,
        source.importDuplicateConflicts,
      );
      if (
        (report !== null &&
          (report.status === 'failed' ||
            report.status === 'partial_failure' ||
            report.docErrors.length > 0 ||
            report.fatalError !== null)) ||
        mergedDuplicates.some((conflict) => conflict.kind === 'page')
      ) {
        return 'folio-dot--err';
      }
    }
  }
  for (const sourceId of SOURCE_IDS) {
    const source = sources[sourceId];
    if (source.status === 'disconnected') {
      continue;
    }
    const mergedDuplicates = mergeDuplicateConflicts(
      source.lastReport?.duplicateConflicts,
      source.importDuplicateConflicts,
    );
    if (mergedDuplicates.length > 0 || (source.lastReport?.warnings.length ?? 0) > 0) {
      return 'folio-dot--warn';
    }
  }
  if (graph.status === 'ready') {
    for (const sourceId of SOURCE_IDS) {
      if (
        sources[sourceId].status !== 'disconnected' &&
        localState?.sources[sourceId].autoSyncEnabled === true
      ) {
        return 'folio-dot--ok';
      }
    }
  }
  return 'folio-dot--idle';
}

function resolvePropTargetIdent(target: PropBindingTarget): string {
  if (target.mode === 'existing') {
    return target.ident;
  }
  return target.resolvedIdent ?? DEFAULT_PROP_TARGETS[target.defaultKey].ident;
}

function updateMultiClassOnTargetChange(
  prevMultiClass: Readonly<Partial<Record<NodePropSlot, string>>>,
  slot: PublicPropSlot,
  target: PropBindingTarget,
  schemaCatalog: ControllerSnapshot['schemaCatalog'],
): Readonly<Partial<Record<NodePropSlot, string>>> {
  if (!isNodePropSlot(slot)) {
    return prevMultiClass;
  }
  const currentDefault = prevMultiClass[slot];
  if (currentDefault === undefined) {
    return prevMultiClass;
  }
  const targetIdent = resolvePropTargetIdent(target);
  const allowed =
    schemaCatalog?.propertiesByIdent
      .get(targetIdent)
      ?.classes.filter((c) => c !== BUILTIN_CLASS_IDENTS.page) ?? [];
  if (allowed.includes(currentDefault)) {
    return prevMultiClass;
  }
  const copy = { ...prevMultiClass };
  delete copy[slot];
  return copy;
}

export function App(props: AppProps) {
  const { controller, onClose, initialTab, onOpenExternalLink, onOpenNodeRef } = props;
  const [snapshot, setSnapshot] = useState<ControllerSnapshot>(() => controller.getSnapshot());

  useEffect(() => {
    setSnapshot(controller.getSnapshot());
    return controller.subscribe(setSnapshot);
  }, [controller]);

  return (
    <I18nProvider locale={snapshot.locale}>
      <AppContent
        controller={controller}
        snapshot={snapshot}
        onClose={onClose}
        initialTab={initialTab}
        onOpenExternalLink={onOpenExternalLink}
        onOpenNodeRef={onOpenNodeRef}
      />
    </I18nProvider>
  );
}

function AppContent(props: {
  readonly controller: FolioController;
  readonly snapshot: ControllerSnapshot;
  readonly onClose?: () => void;
  readonly initialTab?: AppTab;
  readonly onOpenExternalLink?: (url: string) => void;
  readonly onOpenNodeRef?: OpenNodeRefHandler;
}) {
  const { controller, snapshot, onClose, initialTab, onOpenExternalLink, onOpenNodeRef } = props;
  const { locale, t } = useI18n();

  const defaultConfigRef = useRef<GraphSharedConfigV3 | null>(null);
  if (defaultConfigRef.current === null) {
    defaultConfigRef.current = createDefaultGraphConfig();
  }
  const defaultLocalRef = useRef<PerGraphLocalState | null>(null);
  if (defaultLocalRef.current === null) {
    defaultLocalRef.current = createDefaultGraphLocalState();
  }
  const fallbackConfig = defaultConfigRef.current;
  const fallbackLocal = defaultLocalRef.current;

  const resolvedInitialTab: AppTab =
    initialTab ?? (snapshot.graph.status === 'uninitialized' ? 'schema' : 'sync');

  const [activeTab, setActiveTab] = useState<AppTab>(resolvedInitialTab);
  const [sharedSchemaDraft, setSharedSchemaDraft] = useState<SharedSchemaDraft>(() =>
    extractSharedSchemaDraft(snapshot.graphConfig, fallbackConfig),
  );
  const [readwiseDraft, setReadwiseDraft] = useState<ReadwiseDraft>(() =>
    extractReadwiseDraft(snapshot.graphConfig, snapshot.localState, fallbackConfig, fallbackLocal),
  );
  const [zoteroDraft, setZoteroDraft] = useState<ZoteroDraft>(() =>
    extractZoteroDraft(snapshot.graphConfig, snapshot.localState, fallbackConfig, fallbackLocal),
  );
  const [isSharedSchemaEdited, setIsSharedSchemaEdited] = useState(false);
  const [isReadwiseEdited, setIsReadwiseEdited] = useState(false);
  const [isZoteroEdited, setIsZoteroEdited] = useState(false);
  const [submittingAction, setSubmittingAction] = useState<SubmittingAction>(null);
  const [pendingConfirmAction, setPendingConfirmAction] = useState<PendingConfirmAction | null>(
    null,
  );
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  const isSubmitting = submittingAction !== null;

  const prevInitialTabRef = useRef<AppTab | undefined>(initialTab);
  const currentGraphKeyRef = useRef<string | null>(snapshot.graph.graphKey);
  currentGraphKeyRef.current = snapshot.graph.graphKey;
  const prevGraphKeyRef = useRef<string | null>(snapshot.graph.graphKey);
  const prevGraphConfigRef = useRef<GraphSharedConfigV3 | null>(snapshot.graphConfig);
  const prevLocalStateRef = useRef<PerGraphLocalState | null>(snapshot.localState);

  useLayoutEffect(() => {
    if (prevInitialTabRef.current !== initialTab) {
      prevInitialTabRef.current = initialTab;
      if (initialTab !== undefined) {
        setActiveTab(initialTab);
        setPendingConfirmAction(null);
        setFeedback(null);
      }
    }
  }, [initialTab]);

  const hasSharedSchemaChanges = useMemo(() => {
    if (snapshot.graphConfig === null) {
      return isSharedSchemaEdited;
    }
    const base = extractSharedSchemaDraft(snapshot.graphConfig, fallbackConfig);
    return JSON.stringify(base) !== JSON.stringify(sharedSchemaDraft);
  }, [snapshot.graphConfig, sharedSchemaDraft, isSharedSchemaEdited, fallbackConfig]);

  const hasReadwiseChanges = useMemo(() => {
    if (snapshot.graphConfig === null && snapshot.localState === null) {
      return isReadwiseEdited;
    }
    const base = extractReadwiseDraft(
      snapshot.graphConfig,
      snapshot.localState,
      fallbackConfig,
      fallbackLocal,
    );
    return JSON.stringify(base) !== JSON.stringify(readwiseDraft);
  }, [
    snapshot.graphConfig,
    snapshot.localState,
    readwiseDraft,
    isReadwiseEdited,
    fallbackConfig,
    fallbackLocal,
  ]);

  const hasZoteroChanges = useMemo(() => {
    if (snapshot.graphConfig === null && snapshot.localState === null) {
      return isZoteroEdited;
    }
    const base = extractZoteroDraft(
      snapshot.graphConfig,
      snapshot.localState,
      fallbackConfig,
      fallbackLocal,
    );
    return JSON.stringify(base) !== JSON.stringify(zoteroDraft);
  }, [
    snapshot.graphConfig,
    snapshot.localState,
    zoteroDraft,
    isZoteroEdited,
    fallbackConfig,
    fallbackLocal,
  ]);

  useLayoutEffect(() => {
    const graphKey = snapshot.graph.graphKey;
    if (prevGraphKeyRef.current !== graphKey) {
      prevGraphKeyRef.current = graphKey;
      prevGraphConfigRef.current = snapshot.graphConfig;
      prevLocalStateRef.current = snapshot.localState;
      setSharedSchemaDraft(extractSharedSchemaDraft(snapshot.graphConfig, fallbackConfig));
      setReadwiseDraft(
        extractReadwiseDraft(
          snapshot.graphConfig,
          snapshot.localState,
          fallbackConfig,
          fallbackLocal,
        ),
      );
      setZoteroDraft(
        extractZoteroDraft(snapshot.graphConfig, snapshot.localState, fallbackConfig, fallbackLocal),
      );
      setIsSharedSchemaEdited(false);
      setIsReadwiseEdited(false);
      setIsZoteroEdited(false);
      setPendingConfirmAction(null);
      setFeedback(null);
      return;
    }

    const configChanged = prevGraphConfigRef.current !== snapshot.graphConfig;
    const localChanged = prevLocalStateRef.current !== snapshot.localState;
    if (!configChanged && !localChanged) {
      return;
    }
    prevGraphConfigRef.current = snapshot.graphConfig;
    prevLocalStateRef.current = snapshot.localState;

    if (configChanged) {
      if (snapshot.graphConfig === null) {
        setSharedSchemaDraft(extractSharedSchemaDraft(null, fallbackConfig));
        setIsSharedSchemaEdited(false);
      } else if (!isSharedSchemaEdited) {
        setSharedSchemaDraft(extractSharedSchemaDraft(snapshot.graphConfig, fallbackConfig));
      }
    }
    if (snapshot.graphConfig === null && snapshot.localState === null) {
      setReadwiseDraft(extractReadwiseDraft(null, null, fallbackConfig, fallbackLocal));
      setIsReadwiseEdited(false);
      setZoteroDraft(extractZoteroDraft(null, null, fallbackConfig, fallbackLocal));
      setIsZoteroEdited(false);
    } else {
      if (!isReadwiseEdited) {
        setReadwiseDraft(
          extractReadwiseDraft(
            snapshot.graphConfig,
            snapshot.localState,
            fallbackConfig,
            fallbackLocal,
          ),
        );
      }
      if (!isZoteroEdited) {
        setZoteroDraft(
          extractZoteroDraft(
            snapshot.graphConfig,
            snapshot.localState,
            fallbackConfig,
            fallbackLocal,
          ),
        );
      }
    }
  }, [
    snapshot.graph.graphKey,
    snapshot.graphConfig,
    snapshot.localState,
    isSharedSchemaEdited,
    isReadwiseEdited,
    isZoteroEdited,
    fallbackConfig,
    fallbackLocal,
  ]);

  useEffect(() => {
    if (pendingConfirmAction !== null || !onClose) {
      return;
    }
    const handlePanelEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handlePanelEscape);
    return () => {
      document.removeEventListener('keydown', handlePanelEscape);
    };
  }, [pendingConfirmAction, onClose]);

  useEffect(() => {
    if (pendingConfirmAction === null) {
      return;
    }
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setPendingConfirmAction(null);
      }
    };
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, [pendingConfirmAction]);

  const baseConfig = snapshot.graphConfig ?? fallbackConfig;

  const schemaTabConfig = useMemo<GraphSharedConfigV3>(
    () => composeSharedSchemaConfig(baseConfig, sharedSchemaDraft),
    [baseConfig, sharedSchemaDraft],
  );

  const readwiseSchemaConfig = useMemo<GraphSharedConfigV3>(
    () =>
      composeSourceSchemaConfig(
        baseConfig,
        'readwise-reader',
        readwiseDraft.tags,
        readwiseDraft.props,
        readwiseDraft.multiClassDefaultTagIdents,
      ),
    [baseConfig, readwiseDraft.tags, readwiseDraft.props, readwiseDraft.multiClassDefaultTagIdents],
  );

  const zoteroSchemaConfig = useMemo<GraphSharedConfigV3>(
    () =>
      composeSourceSchemaConfig(
        baseConfig,
        'zotero',
        zoteroDraft.tags,
        zoteroDraft.props,
        zoteroDraft.multiClassDefaultTagIdents,
        zoteroDraft.zoteroTagsOptions,
      ),
    [
      baseConfig,
      zoteroDraft.tags,
      zoteroDraft.props,
      zoteroDraft.multiClassDefaultTagIdents,
      zoteroDraft.zoteroTagsOptions,
    ],
  );

  const sharedValidation = useMemo(() => {
    if (!snapshot.schemaCatalog) {
      return null;
    }
    return validateAndResolveConfig(schemaTabConfig, snapshot.schemaCatalog, {
      scope: { kind: 'shared' },
      allowPendingDefaults: true,
      allowMultiClassFallback: false,
    });
  }, [schemaTabConfig, snapshot.schemaCatalog]);

  const readwiseValidation = useMemo(() => {
    if (!snapshot.schemaCatalog) {
      return null;
    }
    return validateAndResolveConfig(readwiseSchemaConfig, snapshot.schemaCatalog, {
      scope: { kind: 'source_only', sourceId: 'readwise-reader' },
      allowPendingDefaults: true,
      allowMultiClassFallback: false,
    });
  }, [readwiseSchemaConfig, snapshot.schemaCatalog]);

  const zoteroValidation = useMemo(() => {
    if (!snapshot.schemaCatalog) {
      return null;
    }
    return validateAndResolveConfig(zoteroSchemaConfig, snapshot.schemaCatalog, {
      scope: { kind: 'source_only', sourceId: 'zotero' },
      allowPendingDefaults: true,
      allowMultiClassFallback: false,
    });
  }, [zoteroSchemaConfig, snapshot.schemaCatalog]);

  const pendingMultiClassCount = useMemo(() => {
    if (activeTab === 'schema') {
      return countPendingMultiClassSlots(
        schemaTabConfig,
        snapshot.schemaCatalog,
        SHARED_NODE_PROP_SLOTS,
      );
    }
    if (activeTab === 'readwise') {
      return countPendingMultiClassSlots(
        readwiseSchemaConfig,
        snapshot.schemaCatalog,
        SOURCE_NODE_PROP_SLOTS['readwise-reader'],
      );
    }
    if (activeTab === 'zotero') {
      return countPendingMultiClassSlots(
        zoteroSchemaConfig,
        snapshot.schemaCatalog,
        SOURCE_NODE_PROP_SLOTS.zotero,
      );
    }
    return 0;
  }, [
    activeTab,
    schemaTabConfig,
    readwiseSchemaConfig,
    zoteroSchemaConfig,
    snapshot.schemaCatalog,
  ]);

  const { graph, sources } = snapshot;
  const readwiseState = sources['readwise-reader'];
  const zoteroState = sources.zotero;
  const readwiseStage = deriveSourceStage(snapshot, 'readwise-reader');
  const zoteroStage = deriveSourceStage(snapshot, 'zotero');
  const isUnsupported = graph.status === 'unsupported_graph';
  const isGraphReady = graph.status === 'ready';
  const isGraphBusy = graph.status === 'initializing';
  const readwiseBusy = isSourceBusy(readwiseState);
  const zoteroBusy = isSourceBusy(zoteroState);
  const anySourceBusy = readwiseBusy || zoteroBusy;
  const anySourceSyncing = readwiseState.status === 'syncing' || zoteroState.status === 'syncing';
  const anySourceImporting =
    readwiseState.status === 'importing' || zoteroState.status === 'importing';

  const activeTabDirty =
    activeTab === 'schema'
      ? hasSharedSchemaChanges
      : activeTab === 'readwise'
        ? hasReadwiseChanges
        : activeTab === 'zotero'
          ? hasZoteroChanges
          : false;

  const canSubmitSchema =
    !isUnsupported &&
    !isSubmitting &&
    !isGraphBusy &&
    graph.status !== 'booting' &&
    !anySourceBusy &&
    (sharedValidation === null || sharedValidation.ok);

  const canSubmitReadwise =
    isGraphReady &&
    !isSubmitting &&
    !isGraphBusy &&
    !readwiseBusy &&
    (readwiseValidation === null || readwiseValidation.ok);

  const canSubmitZotero =
    isGraphReady &&
    !isSubmitting &&
    !isGraphBusy &&
    !zoteroBusy &&
    (zoteroValidation === null || zoteroValidation.ok);

  const canRebuildReadwiseCatalog =
    isGraphReady &&
    !isSubmitting &&
    !readwiseBusy &&
    readwiseState.status !== 'disconnected' &&
    readwiseDraft.token.trim().length > 0 &&
    (snapshot.localState?.sources['readwise-reader'].accessToken.trim().length ?? 0) > 0 &&
    !isCatalogActiveScan(snapshot.catalogs['readwise-reader'].freshness.kind);

  const canRebuildZoteroCatalog =
    isGraphReady &&
    !isSubmitting &&
    !zoteroBusy &&
    zoteroState.status !== 'disconnected' &&
    zoteroDraft.apiKey.trim().length > 0 &&
    (snapshot.localState?.sources.zotero.apiKey.trim().length ?? 0) > 0 &&
    !isCatalogActiveScan(snapshot.catalogs.zotero.freshness.kind);

  const handleSelectTab = (nextTab: AppTab) => {
    setActiveTab(nextTab);
    setPendingConfirmAction(null);
    setFeedback(null);
  };

  const handleTitleSanitizationChange = (titleSanitization: TitleSanitizationConfig) => {
    setIsSharedSchemaEdited(true);
    setSharedSchemaDraft((prev) => ({ ...prev, titleSanitization }));
  };

  const handleTagEnabledChange = (slot: PublicTagSlot, enabled: boolean) => {
    setIsSharedSchemaEdited(true);
    setSharedSchemaDraft((prev) => ({
      ...prev,
      tags: {
        ...prev.tags,
        [slot]: { ...prev.tags[slot], enabled },
      },
    }));
  };

  const handleTagBindingChange = (slot: PublicTagSlot, target: TagBindingTarget) => {
    setIsSharedSchemaEdited(true);
    setSharedSchemaDraft((prev) => ({
      ...prev,
      tags: {
        ...prev.tags,
        [slot]: { ...prev.tags[slot], target },
      },
    }));
  };

  const handleSharedPropEnabledChange = (slot: PublicPropSlot, enabled: boolean) => {
    setIsSharedSchemaEdited(true);
    setSharedSchemaDraft((prev) => {
      const current = prev.props[slot] ?? baseConfig.bindings.props[slot];
      return {
        ...prev,
        props: {
          ...prev.props,
          [slot]: { ...current, enabled },
        },
      };
    });
  };

  const handleSharedPropBindingChange = (slot: PublicPropSlot, target: PropBindingTarget) => {
    setIsSharedSchemaEdited(true);
    setSharedSchemaDraft((prev) => {
      const current = prev.props[slot] ?? baseConfig.bindings.props[slot];
      return {
        ...prev,
        props: {
          ...prev.props,
          [slot]: { ...current, target },
        },
        multiClassDefaultTagIdents: updateMultiClassOnTargetChange(
          prev.multiClassDefaultTagIdents,
          slot,
          target,
          snapshot.schemaCatalog,
        ),
      };
    });
  };

  const handleSharedMultiClassDefaultChange = (slot: NodePropSlot, tagIdent: string | null) => {
    setIsSharedSchemaEdited(true);
    setSharedSchemaDraft((prev) => {
      const next = { ...prev.multiClassDefaultTagIdents };
      if (tagIdent === null) {
        delete next[slot];
      } else {
        next[slot] = tagIdent;
      }
      return {
        ...prev,
        multiClassDefaultTagIdents: next,
      };
    });
  };

  const handleSharedPropOptionsChange = (propOptions: PropSlotOptions) => {
    setIsSharedSchemaEdited(true);
    setSharedSchemaDraft((prev) => ({
      ...prev,
      authorOptions: propOptions.author,
    }));
  };

  const handleReadwiseSourceTagEnabledChange = (slot: PublicTagSlot, enabled: boolean) => {
    setIsReadwiseEdited(true);
    setReadwiseDraft((prev) => ({
      ...prev,
      tags: {
        ...prev.tags,
        [slot]: { ...prev.tags[slot], enabled },
      },
    }));
  };

  const handleReadwiseSourceTagBindingChange = (
    slot: PublicTagSlot,
    target: SourceTagBindingTarget,
  ) => {
    setIsReadwiseEdited(true);
    setReadwiseDraft((prev) => ({
      ...prev,
      tags: {
        ...prev.tags,
        [slot]: { ...prev.tags[slot], target },
      },
    }));
  };

  const handleReadwisePropEnabledChange = (slot: PublicPropSlot, enabled: boolean) => {
    setIsReadwiseEdited(true);
    setReadwiseDraft((prev) => {
      const current = prev.props[slot] ?? baseConfig.bindings.props[slot];
      return {
        ...prev,
        props: {
          ...prev.props,
          [slot]: { ...current, enabled },
        },
      };
    });
  };

  const handleReadwisePropBindingChange = (slot: PublicPropSlot, target: PropBindingTarget) => {
    setIsReadwiseEdited(true);
    setReadwiseDraft((prev) => {
      const current = prev.props[slot] ?? baseConfig.bindings.props[slot];
      return {
        ...prev,
        props: {
          ...prev.props,
          [slot]: { ...current, target },
        },
        multiClassDefaultTagIdents: updateMultiClassOnTargetChange(
          prev.multiClassDefaultTagIdents,
          slot,
          target,
          snapshot.schemaCatalog,
        ),
      };
    });
  };

  const handleReadwiseMultiClassDefaultChange = (slot: NodePropSlot, tagIdent: string | null) => {
    setIsReadwiseEdited(true);
    setReadwiseDraft((prev) => {
      const next = { ...prev.multiClassDefaultTagIdents };
      if (tagIdent === null) {
        delete next[slot];
      } else {
        next[slot] = tagIdent;
      }
      return {
        ...prev,
        multiClassDefaultTagIdents: next,
      };
    });
  };

  const handleZoteroSourceTagEnabledChange = (slot: PublicTagSlot, enabled: boolean) => {
    setIsZoteroEdited(true);
    setZoteroDraft((prev) => ({
      ...prev,
      tags: {
        ...prev.tags,
        [slot]: { ...prev.tags[slot], enabled },
      },
    }));
  };

  const handleZoteroSourceTagBindingChange = (
    slot: PublicTagSlot,
    target: SourceTagBindingTarget,
  ) => {
    setIsZoteroEdited(true);
    setZoteroDraft((prev) => ({
      ...prev,
      tags: {
        ...prev.tags,
        [slot]: { ...prev.tags[slot], target },
      },
    }));
  };

  const handleZoteroPropEnabledChange = (slot: PublicPropSlot, enabled: boolean) => {
    setIsZoteroEdited(true);
    setZoteroDraft((prev) => {
      const current = prev.props[slot] ?? baseConfig.bindings.props[slot];
      return {
        ...prev,
        props: {
          ...prev.props,
          [slot]: { ...current, enabled },
        },
      };
    });
  };

  const handleZoteroPropBindingChange = (slot: PublicPropSlot, target: PropBindingTarget) => {
    setIsZoteroEdited(true);
    setZoteroDraft((prev) => {
      const current = prev.props[slot] ?? baseConfig.bindings.props[slot];
      return {
        ...prev,
        props: {
          ...prev.props,
          [slot]: { ...current, target },
        },
        multiClassDefaultTagIdents: updateMultiClassOnTargetChange(
          prev.multiClassDefaultTagIdents,
          slot,
          target,
          snapshot.schemaCatalog,
        ),
      };
    });
  };

  const handleZoteroMultiClassDefaultChange = (slot: NodePropSlot, tagIdent: string | null) => {
    setIsZoteroEdited(true);
    setZoteroDraft((prev) => {
      const next = { ...prev.multiClassDefaultTagIdents };
      if (tagIdent === null) {
        delete next[slot];
      } else {
        next[slot] = tagIdent;
      }
      return {
        ...prev,
        multiClassDefaultTagIdents: next,
      };
    });
  };

  const handleZoteroPropOptionsChange = (propOptions: PropSlotOptions) => {
    setIsZoteroEdited(true);
    setZoteroDraft((prev) => ({
      ...prev,
      zoteroTagsOptions: propOptions.zoteroTags,
    }));
  };

  const buildSourceActionInput = (sourceId: SourceId) => {
    if (sourceId === 'readwise-reader') {
      return {
        token: readwiseDraft.token,
        pollIntervalMinutes: clampPollMinutes(readwiseDraft.pollIntervalMinutes),
        admission: readwiseDraft.admission,
        importRules: readwiseDraft.importRules,
        schema: buildSourceSchemaInput(
          'readwise-reader',
          readwiseDraft.tags,
          readwiseDraft.props,
          readwiseDraft.multiClassDefaultTagIdents,
        ),
      };
    }
    return {
      token: zoteroDraft.apiKey,
      pollIntervalMinutes: clampPollMinutes(zoteroDraft.pollIntervalMinutes),
      admission: zoteroDraft.admission,
      schema: buildSourceSchemaInput(
        'zotero',
        zoteroDraft.tags,
        zoteroDraft.props,
        zoteroDraft.multiClassDefaultTagIdents,
        zoteroDraft.zoteroTagsOptions,
      ),
    };
  };

  const syncSourceDraftFromResult = (
    sourceId: SourceId,
    config: GraphSharedConfigV3,
    localState: PerGraphLocalState,
  ) => {
    if (sourceId === 'readwise-reader') {
      setReadwiseDraft(extractReadwiseDraft(config, localState, fallbackConfig, fallbackLocal));
      setIsReadwiseEdited(false);
    } else {
      setZoteroDraft(extractZoteroDraft(config, localState, fallbackConfig, fallbackLocal));
      setIsZoteroEdited(false);
    }
  };

  const executeInitializeSchema = async () => {
    if (
      !canSubmitSchema ||
      (graph.status !== 'uninitialized' && graph.status !== 'invalid_config')
    ) {
      return;
    }
    const submittedGraphKey = currentGraphKeyRef.current;
    setSubmittingAction('init_schema');
    setFeedback(null);
    try {
      const result = await controller.initializeSchema(schemaTabConfig);
      if (currentGraphKeyRef.current !== submittedGraphKey) {
        return;
      }
      if (result.ok) {
        setSharedSchemaDraft(extractSharedSchemaDraft(result.config, fallbackConfig));
        setIsSharedSchemaEdited(false);
        setFeedback({ tone: 'success', kind: 'schema_initialized' });
      } else {
        setFeedback({ tone: 'error', error: result.error });
      }
    } finally {
      setSubmittingAction(null);
    }
  };

  const executeSaveSchema = async () => {
    if (!canSubmitSchema || graph.status !== 'ready') {
      return;
    }
    const submittedGraphKey = currentGraphKeyRef.current;
    setSubmittingAction('save_schema');
    setPendingConfirmAction(null);
    setFeedback(null);
    try {
      const result = await controller.saveSchemaConfig(schemaTabConfig);
      if (currentGraphKeyRef.current !== submittedGraphKey) {
        return;
      }
      if (result.ok) {
        setSharedSchemaDraft(extractSharedSchemaDraft(result.config, fallbackConfig));
        setIsSharedSchemaEdited(false);
        setFeedback({ tone: 'success', kind: 'settings_saved' });
      } else {
        setFeedback({ tone: 'error', error: result.error });
      }
    } finally {
      setSubmittingAction(null);
    }
  };

  const executeInitializeSourceSchema = async (sourceId: SourceId) => {
    const canSubmit = sourceId === 'zotero' ? canSubmitZotero : canSubmitReadwise;
    if (!canSubmit) {
      return;
    }
    const submittedGraphKey = currentGraphKeyRef.current;
    setSubmittingAction('init_source');
    setFeedback(null);
    try {
      const result = await controller.initializeSourceSchema(
        sourceId,
        buildSourceActionInput(sourceId),
      );
      if (currentGraphKeyRef.current !== submittedGraphKey) {
        return;
      }
      if (result.ok) {
        syncSourceDraftFromResult(sourceId, result.config, result.localState);
        setFeedback({ tone: 'success', kind: 'source_schema_initialized' });
      } else {
        setFeedback({ tone: 'error', error: result.error });
      }
    } finally {
      setSubmittingAction(null);
    }
  };

  const executeSaveSourceSettings = async (sourceId: SourceId) => {
    const canSubmit = sourceId === 'zotero' ? canSubmitZotero : canSubmitReadwise;
    if (!canSubmit) {
      return;
    }
    const submittedGraphKey = currentGraphKeyRef.current;
    setSubmittingAction('save_source');
    setPendingConfirmAction(null);
    setFeedback(null);
    try {
      const result = await controller.saveSourceSettings(
        sourceId,
        buildSourceActionInput(sourceId),
      );
      if (currentGraphKeyRef.current !== submittedGraphKey) {
        return;
      }
      if (result.ok) {
        syncSourceDraftFromResult(sourceId, result.config, result.localState);
        if (result.downgradedToDisabled === 'empty_credentials') {
          setFeedback({ tone: 'warn', kind: 'source_saved_disabled_empty_credentials' });
        } else if (result.downgradedToDisabled === 'invalid_credentials') {
          setFeedback({
            tone: 'warn',
            kind: 'source_saved_disabled_invalid_credentials',
            ...(result.credentialError !== undefined
              ? { credentialError: result.credentialError }
              : {}),
          });
        } else {
          setFeedback({ tone: 'success', kind: 'settings_saved' });
        }
      } else {
        setFeedback({ tone: 'error', error: result.error });
      }
    } finally {
      setSubmittingAction(null);
    }
  };

  const executeEnableSource = async (sourceId: SourceId) => {
    const canSubmit = sourceId === 'zotero' ? canSubmitZotero : canSubmitReadwise;
    if (!canSubmit) {
      return;
    }
    const submittedGraphKey = currentGraphKeyRef.current;
    setSubmittingAction('enable_source');
    setPendingConfirmAction(null);
    setFeedback(null);
    try {
      const result = await controller.enableSource(sourceId, buildSourceActionInput(sourceId));
      if (currentGraphKeyRef.current !== submittedGraphKey) {
        return;
      }
      if (result.ok) {
        syncSourceDraftFromResult(sourceId, result.config, result.localState);
        setFeedback({ tone: 'success', kind: 'source_enabled' });
      } else {
        setFeedback({ tone: 'error', error: result.error });
      }
    } finally {
      setSubmittingAction(null);
    }
  };

  const executeDisableSource = async (sourceId: SourceId) => {
    const srcState = sources[sourceId];
    if (!isGraphReady || isSubmitting || isGraphBusy || srcState.status === 'importing') {
      return;
    }
    const submittedGraphKey = currentGraphKeyRef.current;
    setSubmittingAction('disable_source');
    setFeedback(null);
    try {
      const result = await controller.disableSource(sourceId);
      if (currentGraphKeyRef.current !== submittedGraphKey) {
        return;
      }
      if (result.ok) {
        setFeedback({ tone: 'success', kind: 'source_disabled' });
      } else {
        setFeedback({ tone: 'error', error: result.error });
      }
    } finally {
      setSubmittingAction(null);
    }
  };

  const handleSchemaPrimaryClick = async () => {
    if (!canSubmitSchema) {
      return;
    }
    if (graph.status === 'uninitialized' || graph.status === 'invalid_config') {
      await executeInitializeSchema();
      return;
    }
    if (hasScopedBindingChanges(snapshot.graphConfig, schemaTabConfig, { kind: 'shared' })) {
      setPendingConfirmAction({ kind: 'save_schema' });
      return;
    }
    await executeSaveSchema();
  };

  const handleRequestSaveSource = async (sourceId: SourceId) => {
    const canSubmit = sourceId === 'zotero' ? canSubmitZotero : canSubmitReadwise;
    if (!canSubmit) {
      return;
    }
    const draftConfig = sourceId === 'zotero' ? zoteroSchemaConfig : readwiseSchemaConfig;
    if (hasScopedBindingChanges(snapshot.graphConfig, draftConfig, { kind: 'source', sourceId })) {
      setPendingConfirmAction({ kind: 'save_source', sourceId });
      return;
    }
    await executeSaveSourceSettings(sourceId);
  };

  const handleRequestEnableSource = async (sourceId: SourceId) => {
    const canSubmit = sourceId === 'zotero' ? canSubmitZotero : canSubmitReadwise;
    if (!canSubmit) {
      return;
    }
    const draftConfig = sourceId === 'zotero' ? zoteroSchemaConfig : readwiseSchemaConfig;
    if (hasScopedBindingChanges(snapshot.graphConfig, draftConfig, { kind: 'source', sourceId })) {
      setPendingConfirmAction({ kind: 'enable_source', sourceId });
      return;
    }
    await executeEnableSource(sourceId);
  };

  const handleConfirmPendingAction = async () => {
    if (pendingConfirmAction === null) {
      return;
    }
    const action = pendingConfirmAction;
    if (action.kind === 'save_schema') {
      await executeSaveSchema();
      return;
    }
    if (action.kind === 'save_source') {
      await executeSaveSourceSettings(action.sourceId);
      return;
    }
    await executeEnableSource(action.sourceId);
  };

  const handleEnableAutoSync = async (sourceId: SourceId) => {
    setSubmittingAction('auto_sync');
    setFeedback(null);
    try {
      await controller.enableAutoSync(sourceId);
    } catch (error) {
      setFeedback({
        tone: 'error',
        descriptor: {
          kind: 'raw',
          detail: error instanceof Error ? error.message : String(error),
        },
      });
    } finally {
      setSubmittingAction(null);
    }
  };

  const handleDisableAutoSync = async (sourceId: SourceId) => {
    setSubmittingAction('auto_sync');
    setFeedback(null);
    try {
      await controller.disableAutoSync(sourceId);
    } catch (error) {
      setFeedback({
        tone: 'error',
        descriptor: {
          kind: 'raw',
          detail: error instanceof Error ? error.message : String(error),
        },
      });
    } finally {
      setSubmittingAction(null);
    }
  };

  const handleTriggerSync = async (sourceId: SourceId) => {
    setFeedback(null);
    await controller.triggerSync(sourceId, 'manual');
  };

  const handleLoadZoteroCollections = useCallback(
    () => controller.loadSourceCollections('zotero'),
    [controller],
  );

  const zoteroMigrationBindings = useMemo<ZoteroLocalMigrationBindings>(
    () => ({
      activeMainOp: snapshot.activeMainOp,
      zoteroMigration: snapshot.zoteroMigration,
      legacySchemaCleanup: snapshot.legacySchemaCleanup,
      onPrescanMigration: () => controller.prescanZoteroLocalMigration(),
      onStartMigration: () => controller.startZoteroLocalMigration(),
      onCancelMigration: () => controller.cancelZoteroLocalMigration(),
      onAuditLegacySchema: () => controller.auditLegacyZoteroSchema(),
      onRunLegacySchemaCleanup: (mode) => controller.runLegacyZoteroSchemaCleanup(mode),
      onOpenNodeRef,
    }),
    [
      snapshot.activeMainOp,
      snapshot.zoteroMigration,
      snapshot.legacySchemaCleanup,
      controller,
      onOpenNodeRef,
    ],
  );

  const scopedAlert = useMemo<ScopedAlertModel | null>(() => {
    if (isUnsupported) {
      return null;
    }
    if (activeTab === 'schema') {
      if (sharedValidation !== null && !sharedValidation.ok) {
        return {
          kind: 'issues',
          key: `schema-draft-${sharedValidation.issues.length <= 3 ? 'open' : 'closed'}`,
          issues: sharedValidation.issues,
        };
      }
      if (graph.status === 'invalid_config') {
        if (
          graph.error.descriptor.kind === 'config_bindings_invalid' &&
          graph.error.descriptor.issues.length > 0
        ) {
          const issues = graph.error.descriptor.issues;
          return {
            kind: 'issues',
            key: `schema-invalid-${issues.length <= 3 ? 'open' : 'closed'}`,
            issues,
          };
        }
        return {
          kind: 'message',
          key: 'schema-invalid-msg',
          message: formatUserError(locale, graph.error),
        };
      }
      return null;
    }

    if ((activeTab === 'readwise' || activeTab === 'zotero') && isGraphReady) {
      const sourceId: SourceId = activeTab === 'zotero' ? 'zotero' : 'readwise-reader';
      const srcValidation = activeTab === 'zotero' ? zoteroValidation : readwiseValidation;
      if (srcValidation !== null && !srcValidation.ok) {
        return {
          kind: 'issues',
          key: `${activeTab}-draft-${srcValidation.issues.length <= 3 ? 'open' : 'closed'}`,
          issues: srcValidation.issues,
        };
      }
      const srcState = sources[sourceId];
      if (
        srcState.status === 'disconnected' &&
        srcState.reason === 'schema_uninitialized' &&
        srcState.lastError !== null
      ) {
        if (
          srcState.lastError.descriptor.kind === 'source_schema_invalid' &&
          srcState.lastError.descriptor.issues.length > 0
        ) {
          const issues = srcState.lastError.descriptor.issues;
          return {
            kind: 'issues',
            key: `${activeTab}-runtime-${issues.length <= 3 ? 'open' : 'closed'}`,
            issues,
          };
        }
        return {
          kind: 'message',
          key: `${activeTab}-runtime-msg`,
          message: formatUserError(locale, srcState.lastError),
        };
      }
    }

    return null;
  }, [
    isUnsupported,
    activeTab,
    isGraphReady,
    sharedValidation,
    readwiseValidation,
    zoteroValidation,
    graph,
    sources,
    locale,
  ]);

  const getSchemaFooterLabel = (): string => {
    if (graph.status === 'initializing' || submittingAction === 'init_schema') {
      return t.app.actions.initializing;
    }
    if (submittingAction === 'save_schema') {
      return t.app.actions.saving;
    }
    if (graph.status === 'booting') {
      return t.app.actions.booting;
    }
    if (anySourceSyncing) {
      return t.app.actions.syncing;
    }
    if (anySourceImporting) {
      return t.app.actions.importing;
    }
    return graph.status === 'uninitialized' || graph.status === 'invalid_config'
      ? t.app.actions.initSchema
      : t.app.actions.saveSchema;
  };

  const renderFooterActions = () => {
    if (activeTab === 'schema') {
      return (
        <div class="folio-footer-actions">
          <button
            type="button"
            class="folio-btn folio-btn--primary"
            disabled={!canSubmitSchema}
            onClick={() => void handleSchemaPrimaryClick()}
          >
            {getSchemaFooterLabel()}
          </button>
        </div>
      );
    }

    const sourceId: SourceId = activeTab === 'zotero' ? 'zotero' : 'readwise-reader';
    const stage = sourceId === 'zotero' ? zoteroStage : readwiseStage;
    const srcState = sources[sourceId];
    const canSubmit = sourceId === 'zotero' ? canSubmitZotero : canSubmitReadwise;

    if (stage === 'uninitialized') {
      const label =
        submittingAction === 'init_source'
          ? t.app.actions.initializing
          : srcState.status === 'syncing'
            ? t.app.actions.syncing
            : srcState.status === 'importing'
              ? t.app.actions.importing
              : t.app.actions.initSchema;
      return (
        <div class="folio-footer-actions">
          <button
            type="button"
            class="folio-btn folio-btn--primary"
            disabled={!canSubmit}
            onClick={() => void executeInitializeSourceSchema(sourceId)}
          >
            {label}
          </button>
        </div>
      );
    }

    if (stage === 'disabled') {
      return (
        <div class="folio-footer-actions">
          <button
            type="button"
            class="folio-btn"
            disabled={!canSubmit}
            onClick={() => void handleRequestSaveSource(sourceId)}
          >
            {submittingAction === 'save_source'
              ? t.app.actions.saving
              : t.app.actions.saveSourceSettings}
          </button>
          <button
            type="button"
            class="folio-btn folio-btn--primary"
            disabled={!canSubmit}
            onClick={() => void handleRequestEnableSource(sourceId)}
          >
            {submittingAction === 'enable_source'
              ? t.app.actions.enabling
              : t.app.actions.enableSource}
          </button>
        </div>
      );
    }

    const saveLabel =
      submittingAction === 'save_source'
        ? t.app.actions.saving
        : srcState.status === 'syncing'
          ? t.app.actions.syncing
          : srcState.status === 'importing'
            ? t.app.actions.importing
            : t.app.actions.saveSourceSettings;

    return (
      <div class="folio-footer-actions">
        <button
          type="button"
          class="folio-btn folio-btn--danger"
          disabled={!isGraphReady || isSubmitting || isGraphBusy || srcState.status === 'importing'}
          onClick={() => void executeDisableSource(sourceId)}
        >
          {submittingAction === 'disable_source'
            ? t.app.actions.disabling
            : t.app.actions.disableSource}
        </button>
        <button
          type="button"
          class="folio-btn folio-btn--primary"
          disabled={!canSubmit}
          onClick={() => void handleRequestSaveSource(sourceId)}
        >
          {saveLabel}
        </button>
      </div>
    );
  };

  const showFooter = activeTab !== 'sync' && !isUnsupported;
  const shortGraphName = formatShortGraphName(graph.graphKey, t.app.noGraphDetected);
  const sidebarDotClass = getSidebarDotClass(snapshot);
  const footerMetaText =
    pendingMultiClassCount > 0 ? t.app.pendingDefaultTags(pendingMultiClassCount) : '';

  const zoteroLocalState = (snapshot.localState ?? fallbackLocal).sources.zotero;

  return (
    <div
      class="folio-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose?.();
        }
      }}
    >
      <div class="folio-shell" role="dialog" aria-modal="true" aria-label={t.app.dialogAriaLabel}>
        <aside class="folio-sidebar">
          <div>
            <div class="folio-sidebar-brand">Logseq Folio</div>
            <nav class="folio-sidebar-nav" aria-label={t.app.navAriaLabel}>
              <button
                type="button"
                class="folio-nav-item"
                aria-current={activeTab === 'sync' ? 'page' : undefined}
                onClick={() => handleSelectTab('sync')}
              >
                {t.app.tabs.sync}
              </button>
              <button
                type="button"
                class="folio-nav-item"
                aria-current={activeTab === 'readwise' ? 'page' : undefined}
                onClick={() => handleSelectTab('readwise')}
              >
                {t.app.tabs.readwise}
              </button>
              <button
                type="button"
                class="folio-nav-item"
                aria-current={activeTab === 'zotero' ? 'page' : undefined}
                onClick={() => handleSelectTab('zotero')}
              >
                {t.app.tabs.zotero}
              </button>
              <button
                type="button"
                class="folio-nav-item"
                aria-current={activeTab === 'schema' ? 'page' : undefined}
                onClick={() => handleSelectTab('schema')}
              >
                {t.app.tabs.schema}
              </button>
            </nav>
          </div>
          <div class="folio-sidebar-graph" title={graph.graphKey ?? shortGraphName}>
            <span class={`folio-dot ${sidebarDotClass}`} />
            <span class="folio-sidebar-graph-name">{shortGraphName}</span>
          </div>
        </aside>

        <div class="folio-main-col">
          <header class="folio-pane-header">
            <div class="folio-pane-title">{t.app.tabs[activeTab]}</div>
            <div class="folio-pane-header-right">
              <button
                type="button"
                class="folio-close-btn"
                aria-label={t.app.closePanel}
                onClick={() => onClose?.()}
              >
                ×
              </button>
            </div>
          </header>

          <main class="folio-content">
            {isUnsupported && activeTab !== 'sync' && (
              <AlertNotice
                tone="warn"
                role="alert"
                title={t.app.unsupportedGraphTitle}
                subtitle={formatUnsupportedGraphReason(locale, graph.reason)}
              />
            )}

            {activeTab === 'sync' && (
              <SyncStatusTab
                graph={graph}
                sources={sources}
                sourceSchemaReadiness={snapshot.sourceSchemaReadiness}
                localState={snapshot.localState}
                isBusy={isSubmitting || isGraphBusy}
                onGoToSource={(sourceId) =>
                  handleSelectTab(sourceId === 'zotero' ? 'zotero' : 'readwise')
                }
                onGoToSchema={() => handleSelectTab('schema')}
                onTriggerSync={handleTriggerSync}
                onEnableAutoSync={handleEnableAutoSync}
                onDisableAutoSync={handleDisableAutoSync}
                onCancelSync={(sourceId) => {
                  controller.cancelSync(sourceId);
                }}
                onOpenNodeRef={onOpenNodeRef}
              />
            )}

            {activeTab === 'readwise' && (
              <ReadwiseTab
                graphKey={graph.graphKey}
                graphStatus={graph.status}
                token={readwiseDraft.token}
                pollIntervalMinutes={readwiseDraft.pollIntervalMinutes}
                admission={readwiseDraft.admission}
                importRules={readwiseDraft.importRules}
                schemaDraftConfig={readwiseSchemaConfig}
                persistedConfig={snapshot.graphConfig}
                schemaCatalog={snapshot.schemaCatalog}
                sourceState={readwiseState}
                catalog={snapshot.catalogs['readwise-reader']}
                disabled={isUnsupported || isSubmitting || isGraphBusy || readwiseBusy}
                canRebuildCatalog={canRebuildReadwiseCatalog}
                onTokenChange={(next) => {
                  setIsReadwiseEdited(true);
                  setReadwiseDraft((prev) => ({ ...prev, token: next }));
                }}
                onPollIntervalChange={(next) => {
                  setIsReadwiseEdited(true);
                  setReadwiseDraft((prev) => ({ ...prev, pollIntervalMinutes: next }));
                }}
                onTestToken={(token) => controller.testSourceCredentials('readwise-reader', token)}
                onAdmissionChange={(admission) => {
                  setIsReadwiseEdited(true);
                  setReadwiseDraft((prev) => ({ ...prev, admission }));
                }}
                onImportRulesChange={(importRules) => {
                  setIsReadwiseEdited(true);
                  setReadwiseDraft((prev) => ({ ...prev, importRules }));
                }}
                onSourceTagEnabledChange={handleReadwiseSourceTagEnabledChange}
                onSourceTagBindingChange={handleReadwiseSourceTagBindingChange}
                onPropEnabledChange={handleReadwisePropEnabledChange}
                onPropBindingChange={handleReadwisePropBindingChange}
                onMultiClassDefaultChange={handleReadwiseMultiClassDefaultChange}
                onRebuildCatalogCache={() => controller.rebuildCatalogCache('readwise-reader')}
                onGoToSchema={() => handleSelectTab('schema')}
                onOpenExternalLink={onOpenExternalLink}
              />
            )}

            {activeTab === 'zotero' && (
              <ZoteroTab
                graphKey={graph.graphKey}
                graphStatus={graph.status}
                zoteroStage={zoteroStage}
                apiKey={zoteroDraft.apiKey}
                localState={zoteroLocalState}
                pollIntervalMinutes={zoteroDraft.pollIntervalMinutes}
                admission={zoteroDraft.admission}
                schemaDraftConfig={zoteroSchemaConfig}
                persistedConfig={snapshot.graphConfig}
                schemaCatalog={snapshot.schemaCatalog}
                sourceState={zoteroState}
                catalog={snapshot.catalogs.zotero}
                disabled={isUnsupported || isSubmitting || isGraphBusy || zoteroBusy}
                canRebuildCatalog={canRebuildZoteroCatalog}
                onApiKeyChange={(next) => {
                  setIsZoteroEdited(true);
                  setZoteroDraft((prev) => ({ ...prev, apiKey: next }));
                }}
                onPollIntervalChange={(next) => {
                  setIsZoteroEdited(true);
                  setZoteroDraft((prev) => ({ ...prev, pollIntervalMinutes: next }));
                }}
                onTestCredentials={(apiKey) => controller.testSourceCredentials('zotero', apiKey)}
                onAdmissionChange={(admission) => {
                  setIsZoteroEdited(true);
                  setZoteroDraft((prev) => ({ ...prev, admission }));
                }}
                onSourceTagEnabledChange={handleZoteroSourceTagEnabledChange}
                onSourceTagBindingChange={handleZoteroSourceTagBindingChange}
                onPropEnabledChange={handleZoteroPropEnabledChange}
                onPropBindingChange={handleZoteroPropBindingChange}
                onMultiClassDefaultChange={handleZoteroMultiClassDefaultChange}
                onPropOptionsChange={handleZoteroPropOptionsChange}
                onLoadCollections={handleLoadZoteroCollections}
                onRebuildCatalogCache={() => controller.rebuildCatalogCache('zotero')}
                onGoToSchema={() => handleSelectTab('schema')}
                onOpenExternalLink={onOpenExternalLink}
                migration={zoteroMigrationBindings}
              />
            )}

            {activeTab === 'schema' && (
              <SchemaTab
                draftConfig={schemaTabConfig}
                persistedConfig={snapshot.graphConfig}
                schemaCatalog={snapshot.schemaCatalog}
                graphUninitialized={
                  graph.status === 'uninitialized' && snapshot.graphConfig === null
                }
                disabled={isUnsupported || isSubmitting || isGraphBusy || anySourceBusy}
                onTitleSanitizationChange={handleTitleSanitizationChange}
                onTagEnabledChange={handleTagEnabledChange}
                onPropEnabledChange={handleSharedPropEnabledChange}
                onTagBindingChange={handleTagBindingChange}
                onPropBindingChange={handleSharedPropBindingChange}
                onMultiClassDefaultChange={handleSharedMultiClassDefaultChange}
                onPropOptionsChange={handleSharedPropOptionsChange}
              />
            )}
          </main>

          {(scopedAlert !== null || feedback !== null) && (
            <div class="folio-alerts">
              {scopedAlert !== null &&
                (scopedAlert.kind === 'issues' ? (
                  <AlertNotice
                    key={scopedAlert.key}
                    tone="error"
                    role="alert"
                    title={t.app.validationFailedTitle}
                    collapsible
                    defaultOpen={scopedAlert.issues.length <= 3}
                    bodyMaxHeight={120}
                  >
                    <ul class="folio-err-list">
                      {scopedAlert.issues.map((issue, idx) => (
                        <li key={`${issue.code}-${issue.slot}-${idx}`}>
                          {formatValidationIssue(locale, issue)}
                        </li>
                      ))}
                    </ul>
                  </AlertNotice>
                ) : (
                  <AlertNotice
                    key={scopedAlert.key}
                    tone="error"
                    role="alert"
                    compact
                    title={scopedAlert.message}
                  />
                ))}

              {feedback && (
                <AlertNotice
                  tone={
                    feedback.tone === 'success'
                      ? 'ok'
                      : feedback.tone === 'warn'
                        ? 'warn'
                        : 'error'
                  }
                  role={feedback.tone === 'error' ? 'alert' : 'status'}
                  compact
                  title={formatActionFeedback(locale, feedback)}
                />
              )}
            </div>
          )}

          {showFooter && (
            <footer class="folio-footer" data-dirty={activeTabDirty ? 'true' : 'false'}>
              <span class="folio-footer-meta" role="status">
                {footerMetaText}
              </span>
              {renderFooterActions()}
            </footer>
          )}

          {pendingConfirmAction !== null && (
            <div
              class="folio-confirm-overlay"
              role="alertdialog"
              aria-modal="true"
              aria-label={t.app.saveConfirm.ariaLabel}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setPendingConfirmAction(null);
                }
              }}
            >
              <div class="folio-confirm-dialog">
                <div class="folio-confirm-title">{t.app.saveConfirm.title}</div>
                <div class="folio-confirm-body">{t.app.saveConfirm.body}</div>
                <div class="folio-confirm-actions">
                  <button
                    type="button"
                    class="folio-btn"
                    onClick={() => setPendingConfirmAction(null)}
                  >
                    {t.app.saveConfirm.cancel}
                  </button>
                  <button
                    type="button"
                    class="folio-btn folio-btn--primary"
                    disabled={isSubmitting}
                    onClick={() => void handleConfirmPendingAction()}
                  >
                    {t.app.saveConfirm.confirm}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
