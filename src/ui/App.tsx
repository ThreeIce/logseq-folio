import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { CatalogFreshnessState } from '../catalog/types';
import {
  createDefaultGraphConfig,
  type GraphSharedConfigV3,
  type PropBindingTarget,
  type ReadwiseAdmissionRules,
  type ReadwiseImportRules,
  type TagBindingTarget,
  type TitleSanitizationConfig,
  type ZoteroAdmissionRules,
} from '../config/graph-config';
import {
  createDefaultGraphLocalState,
  MIN_POLL_INTERVAL_MINUTES,
  type PerGraphLocalState,
} from '../config/local-config';
import { validateAndResolveConfig } from '../config/validator';
import {
  BUILTIN_CLASS_IDENTS,
  DEFAULT_PROP_TARGETS,
  NODE_PROP_SLOTS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  TAG_SPECS,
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
} from '../runtime/folio-controller';
import { AlertNotice } from './AlertNotice';
import { mergeDuplicateConflicts } from './DuplicateConflictList';
import { I18nProvider, useI18n } from './i18n';
import type { OpenNodeRefHandler } from './node-navigation';
import { ReadwiseTab } from './ReadwiseTab';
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

interface SchemaDraft {
  readonly titleSanitization: TitleSanitizationConfig;
  readonly bindings: GraphSharedConfigV3['bindings'];
}

interface ReadwiseDraft {
  readonly token: string;
  readonly pollIntervalMinutes: number;
  readonly admission: ReadwiseAdmissionRules;
  readonly importRules: ReadwiseImportRules;
}

interface ZoteroDraft {
  readonly apiKey: string;
  readonly pollIntervalMinutes: number;
  readonly admission: ZoteroAdmissionRules;
}

type ActionFeedback =
  | { readonly tone: 'success'; readonly kind: 'settings_saved' }
  | { readonly tone: 'error'; readonly error: UserFacingError }
  | { readonly tone: 'error'; readonly descriptor: ErrorDescriptor };

function formatActionFeedback(locale: SupportedLocale, feedback: ActionFeedback): string {
  if (feedback.tone === 'success') {
    return getMessages(locale).app.settingsSaved;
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

function extractSchemaDraft(
  config: GraphSharedConfigV3 | null,
  fallback: GraphSharedConfigV3,
): SchemaDraft {
  const base = config ?? fallback;
  return {
    titleSanitization: base.titleSanitization,
    bindings: base.bindings,
  };
}

function extractReadwiseDraft(
  config: GraphSharedConfigV3 | null,
  localState: PerGraphLocalState | null,
  fallbackConfig: GraphSharedConfigV3,
  fallbackLocal: PerGraphLocalState,
): ReadwiseDraft {
  const rwCfg = (config ?? fallbackConfig).sources['readwise-reader'];
  const rwLocal = (localState ?? fallbackLocal).sources['readwise-reader'];
  return {
    token: rwLocal.accessToken,
    pollIntervalMinutes: rwLocal.pollIntervalMinutes,
    admission: rwCfg.admission,
    importRules: rwCfg.importRules,
  };
}

function extractZoteroDraft(
  config: GraphSharedConfigV3 | null,
  localState: PerGraphLocalState | null,
  fallbackConfig: GraphSharedConfigV3,
  fallbackLocal: PerGraphLocalState,
): ZoteroDraft {
  const zCfg = (config ?? fallbackConfig).sources.zotero;
  const zLocal = (localState ?? fallbackLocal).sources.zotero;
  return {
    apiKey: zLocal.apiKey,
    pollIntervalMinutes: zLocal.pollIntervalMinutes,
    admission: zCfg.admission,
  };
}

function canonicalTagKey(target: TagBindingTarget, defaultIdent: string): string {
  if (target.mode === 'existing') {
    return `existing:${target.ident}`;
  }
  return `default:${target.resolvedIdent ?? defaultIdent}`;
}

function canonicalPropKey(target: PropBindingTarget): string {
  if (target.mode === 'existing') {
    return `existing:${target.ident}`;
  }
  const defaultIdent = target.resolvedIdent ?? DEFAULT_PROP_TARGETS[target.defaultKey].ident;
  return `default:${target.defaultKey}:${defaultIdent}`;
}

function hasSchemaBindingChanges(
  baseline: GraphSharedConfigV3 | null,
  draft: SchemaDraft,
): boolean {
  if (!baseline) {
    return false;
  }
  for (const slot of PUBLIC_TAG_SLOTS) {
    const baseSlot = baseline.bindings.tags[slot];
    const draftSlot = draft.bindings.tags[slot];
    const defaultIdent = TAG_SPECS[slot].defaultIdent;
    if (
      baseSlot.enabled !== draftSlot.enabled ||
      canonicalTagKey(baseSlot.target, defaultIdent) !==
        canonicalTagKey(draftSlot.target, defaultIdent)
    ) {
      return true;
    }
  }
  for (const slot of PUBLIC_PROP_SLOTS) {
    const baseSlot = baseline.bindings.props[slot];
    const draftSlot = draft.bindings.props[slot];
    if (
      baseSlot.enabled !== draftSlot.enabled ||
      canonicalPropKey(baseSlot.target) !== canonicalPropKey(draftSlot.target)
    ) {
      return true;
    }
  }
  return false;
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
    if (source.status === 'disconnected' && source.reason === 'token_invalidated') {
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
  const [schemaDraft, setSchemaDraft] = useState<SchemaDraft>(() =>
    extractSchemaDraft(snapshot.graphConfig, fallbackConfig),
  );
  const [readwiseDraft, setReadwiseDraft] = useState<ReadwiseDraft>(() =>
    extractReadwiseDraft(snapshot.graphConfig, snapshot.localState, fallbackConfig, fallbackLocal),
  );
  const [zoteroDraft, setZoteroDraft] = useState<ZoteroDraft>(() =>
    extractZoteroDraft(snapshot.graphConfig, snapshot.localState, fallbackConfig, fallbackLocal),
  );
  const [isSchemaEdited, setIsSchemaEdited] = useState(false);
  const [isReadwiseEdited, setIsReadwiseEdited] = useState(false);
  const [isZoteroEdited, setIsZoteroEdited] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isRefreshingSchema, setIsRefreshingSchema] = useState(false);
  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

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
        setSaveConfirmOpen(false);
        setFeedback(null);
      }
    }
  }, [initialTab]);

  const hasSchemaChanges = useMemo(() => {
    if (snapshot.graphConfig === null) {
      return isSchemaEdited;
    }
    const base = extractSchemaDraft(snapshot.graphConfig, fallbackConfig);
    return JSON.stringify(base) !== JSON.stringify(schemaDraft);
  }, [snapshot.graphConfig, schemaDraft, isSchemaEdited, fallbackConfig]);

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
  }, [snapshot.graphConfig, snapshot.localState, readwiseDraft, isReadwiseEdited, fallbackConfig, fallbackLocal]);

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
  }, [snapshot.graphConfig, snapshot.localState, zoteroDraft, isZoteroEdited, fallbackConfig, fallbackLocal]);

  useLayoutEffect(() => {
    const graphKey = snapshot.graph.graphKey;
    if (prevGraphKeyRef.current !== graphKey) {
      prevGraphKeyRef.current = graphKey;
      prevGraphConfigRef.current = snapshot.graphConfig;
      prevLocalStateRef.current = snapshot.localState;
      setSchemaDraft(extractSchemaDraft(snapshot.graphConfig, fallbackConfig));
      setReadwiseDraft(
        extractReadwiseDraft(snapshot.graphConfig, snapshot.localState, fallbackConfig, fallbackLocal),
      );
      setZoteroDraft(
        extractZoteroDraft(snapshot.graphConfig, snapshot.localState, fallbackConfig, fallbackLocal),
      );
      setIsSchemaEdited(false);
      setIsReadwiseEdited(false);
      setIsZoteroEdited(false);
      setSaveConfirmOpen(false);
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
        setSchemaDraft(extractSchemaDraft(null, fallbackConfig));
        setIsSchemaEdited(false);
      } else if (!isSchemaEdited) {
        setSchemaDraft(extractSchemaDraft(snapshot.graphConfig, fallbackConfig));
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
    isSchemaEdited,
    isReadwiseEdited,
    isZoteroEdited,
    fallbackConfig,
    fallbackLocal,
  ]);

  useEffect(() => {
    if (saveConfirmOpen || !onClose) {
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
  }, [saveConfirmOpen, onClose]);

  useEffect(() => {
    if (!saveConfirmOpen) {
      return;
    }
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setSaveConfirmOpen(false);
      }
    };
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, [saveConfirmOpen]);

  const schemaTabConfig = useMemo<GraphSharedConfigV3>(
    () => ({
      ...(snapshot.graphConfig ?? fallbackConfig),
      titleSanitization: schemaDraft.titleSanitization,
      bindings: schemaDraft.bindings,
    }),
    [snapshot.graphConfig, fallbackConfig, schemaDraft],
  );

  const validation = useMemo(() => {
    if (!snapshot.schemaCatalog) {
      return null;
    }
    return validateAndResolveConfig(schemaTabConfig, snapshot.schemaCatalog, {
      allowPendingDefaults: true,
      allowMultiClassFallback: false,
    });
  }, [schemaTabConfig, snapshot.schemaCatalog]);

  const pendingMultiClassCount = useMemo(() => {
    if (!snapshot.schemaCatalog) {
      return 0;
    }
    let count = 0;
    for (const slot of NODE_PROP_SLOTS) {
      const slotCfg = schemaDraft.bindings.props[slot];
      if (!slotCfg.enabled) {
        continue;
      }
      const targetIdent = resolvePropTargetIdent(slotCfg.target);
      const schemaProp = snapshot.schemaCatalog.propertiesByIdent.get(targetIdent);
      if (!schemaProp) {
        continue;
      }
      const allowedBusinessTagIdents = Array.from(
        new Set(
          schemaProp.classes.filter((classIdent) => classIdent !== BUILTIN_CLASS_IDENTS.page),
        ),
      );
      if (allowedBusinessTagIdents.length < 2) {
        continue;
      }
      const selected = schemaDraft.bindings.multiClassDefaultTagIdents[slot];
      if (!selected || !allowedBusinessTagIdents.includes(selected)) {
        count += 1;
      }
    }
    return count;
  }, [schemaDraft, snapshot.schemaCatalog]);

  const { graph, sources } = snapshot;
  const readwiseState = sources['readwise-reader'];
  const zoteroState = sources.zotero;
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
      ? hasSchemaChanges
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
    (validation === null || validation.ok);

  const canSubmitReadwise = isGraphReady && !isSubmitting && !readwiseBusy;
  const canSubmitZotero = isGraphReady && !isSubmitting && !zoteroBusy;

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
    setSaveConfirmOpen(false);
    setFeedback(null);
  };

  const handleRefreshSchema = async () => {
    setIsRefreshingSchema(true);
    try {
      await controller.refreshSchemaCatalog();
    } catch (error) {
      setFeedback({
        tone: 'error',
        descriptor: {
          kind: 'raw',
          detail: error instanceof Error ? error.message : String(error),
        },
      });
    } finally {
      setIsRefreshingSchema(false);
    }
  };

  const handleTitleSanitizationChange = (titleSanitization: TitleSanitizationConfig) => {
    setIsSchemaEdited(true);
    setSchemaDraft((prev) => ({ ...prev, titleSanitization }));
  };

  const handleTagEnabledChange = (slot: PublicTagSlot, enabled: boolean) => {
    setIsSchemaEdited(true);
    setSchemaDraft((prev) => ({
      ...prev,
      bindings: {
        ...prev.bindings,
        tags: {
          ...prev.bindings.tags,
          [slot]: { ...prev.bindings.tags[slot], enabled },
        },
      },
    }));
  };

  const handlePropEnabledChange = (slot: PublicPropSlot, enabled: boolean) => {
    setIsSchemaEdited(true);
    setSchemaDraft((prev) => ({
      ...prev,
      bindings: {
        ...prev.bindings,
        props: {
          ...prev.bindings.props,
          [slot]: { ...prev.bindings.props[slot], enabled },
        },
      },
    }));
  };

  const handleTagBindingChange = (slot: PublicTagSlot, target: TagBindingTarget) => {
    setIsSchemaEdited(true);
    setSchemaDraft((prev) => ({
      ...prev,
      bindings: {
        ...prev.bindings,
        tags: {
          ...prev.bindings.tags,
          [slot]: { ...prev.bindings.tags[slot], target },
        },
      },
    }));
  };

  const handlePropBindingChange = (slot: PublicPropSlot, target: PropBindingTarget) => {
    setIsSchemaEdited(true);
    setSchemaDraft((prev) => {
      let nextMultiClass = prev.bindings.multiClassDefaultTagIdents;
      if (isNodePropSlot(slot)) {
        const currentDefault = prev.bindings.multiClassDefaultTagIdents[slot];
        if (currentDefault !== undefined) {
          const targetIdent = resolvePropTargetIdent(target);
          const allowed =
            snapshot.schemaCatalog?.propertiesByIdent
              .get(targetIdent)
              ?.classes.filter((c) => c !== BUILTIN_CLASS_IDENTS.page) ?? [];
          if (!allowed.includes(currentDefault)) {
            const copy = { ...prev.bindings.multiClassDefaultTagIdents };
            delete copy[slot];
            nextMultiClass = copy;
          }
        }
      }
      return {
        ...prev,
        bindings: {
          ...prev.bindings,
          props: {
            ...prev.bindings.props,
            [slot]: { ...prev.bindings.props[slot], target },
          },
          multiClassDefaultTagIdents: nextMultiClass,
        },
      };
    });
  };

  const handleMultiClassDefaultChange = (slot: NodePropSlot, tagIdent: string | null) => {
    setIsSchemaEdited(true);
    setSchemaDraft((prev) => {
      const next = { ...prev.bindings.multiClassDefaultTagIdents };
      if (tagIdent === null) {
        delete next[slot];
      } else {
        next[slot] = tagIdent;
      }
      return {
        ...prev,
        bindings: {
          ...prev.bindings,
          multiClassDefaultTagIdents: next,
        },
      };
    });
  };

  const handlePropOptionsChange = (propOptions: PropSlotOptions) => {
    setIsSchemaEdited(true);
    setSchemaDraft((prev) => ({
      ...prev,
      bindings: {
        ...prev.bindings,
        propOptions,
      },
    }));
  };

  const executeInitializeSchema = async () => {
    if (!canSubmitSchema || graph.status !== 'uninitialized') {
      return;
    }
    const submittedGraphKey = currentGraphKeyRef.current;
    setIsSubmitting(true);
    setFeedback(null);
    try {
      const result = await controller.initializeSchema(schemaTabConfig);
      if (currentGraphKeyRef.current !== submittedGraphKey) {
        return;
      }
      if (result.ok) {
        setSchemaDraft(extractSchemaDraft(result.config, fallbackConfig));
        setIsSchemaEdited(false);
        setFeedback({ tone: 'success', kind: 'settings_saved' });
      } else {
        setFeedback({ tone: 'error', error: result.error });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const executeSaveSchema = async () => {
    if (!canSubmitSchema || (graph.status !== 'ready' && graph.status !== 'invalid_config')) {
      return;
    }
    const submittedGraphKey = currentGraphKeyRef.current;
    setIsSubmitting(true);
    setSaveConfirmOpen(false);
    setFeedback(null);
    try {
      const result = await controller.saveSchemaConfig(schemaTabConfig);
      if (currentGraphKeyRef.current !== submittedGraphKey) {
        return;
      }
      if (result.ok) {
        setSchemaDraft(extractSchemaDraft(result.config, fallbackConfig));
        setIsSchemaEdited(false);
        setFeedback({ tone: 'success', kind: 'settings_saved' });
      } else {
        setFeedback({ tone: 'error', error: result.error });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const executeSaveReadwise = async () => {
    if (!canSubmitReadwise) {
      return;
    }
    const submittedGraphKey = currentGraphKeyRef.current;
    setIsSubmitting(true);
    setFeedback(null);
    try {
      const result = await controller.saveSourceSettings('readwise-reader', {
        token: readwiseDraft.token,
        pollIntervalMinutes: clampPollMinutes(readwiseDraft.pollIntervalMinutes),
        admission: readwiseDraft.admission,
        importRules: readwiseDraft.importRules,
      });
      if (currentGraphKeyRef.current !== submittedGraphKey) {
        return;
      }
      if (result.ok) {
        setReadwiseDraft(
          extractReadwiseDraft(result.config, result.localState, fallbackConfig, fallbackLocal),
        );
        setIsReadwiseEdited(false);
        setFeedback({ tone: 'success', kind: 'settings_saved' });
      } else {
        setFeedback({ tone: 'error', error: result.error });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const executeSaveZotero = async () => {
    if (!canSubmitZotero) {
      return;
    }
    const submittedGraphKey = currentGraphKeyRef.current;
    setIsSubmitting(true);
    setFeedback(null);
    try {
      const result = await controller.saveSourceSettings('zotero', {
        token: zoteroDraft.apiKey,
        pollIntervalMinutes: clampPollMinutes(zoteroDraft.pollIntervalMinutes),
        admission: zoteroDraft.admission,
      });
      if (currentGraphKeyRef.current !== submittedGraphKey) {
        return;
      }
      if (result.ok) {
        setZoteroDraft(
          extractZoteroDraft(result.config, result.localState, fallbackConfig, fallbackLocal),
        );
        setIsZoteroEdited(false);
        setFeedback({ tone: 'success', kind: 'settings_saved' });
      } else {
        setFeedback({ tone: 'error', error: result.error });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handlePrimarySubmit = async () => {
    if (activeTab === 'schema') {
      if (!canSubmitSchema) {
        return;
      }
      if (graph.status === 'uninitialized') {
        await executeInitializeSchema();
        return;
      }
      if (hasSchemaBindingChanges(snapshot.graphConfig, schemaDraft)) {
        setSaveConfirmOpen(true);
        return;
      }
      await executeSaveSchema();
      return;
    }
    if (activeTab === 'readwise') {
      await executeSaveReadwise();
      return;
    }
    if (activeTab === 'zotero') {
      await executeSaveZotero();
    }
  };

  const handleEnableAutoSync = async (sourceId: SourceId) => {
    setIsSubmitting(true);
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
      setIsSubmitting(false);
    }
  };

  const handleDisableAutoSync = async (sourceId: SourceId) => {
    setIsSubmitting(true);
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
      setIsSubmitting(false);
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

  const getFooterAction = (): { readonly label: string; readonly disabled: boolean } => {
    if (activeTab === 'schema') {
      if (graph.status === 'initializing' || (isSubmitting && graph.status === 'uninitialized')) {
        return { label: t.app.actions.initializing, disabled: true };
      }
      if (isSubmitting) {
        return { label: t.app.actions.saving, disabled: true };
      }
      if (graph.status === 'booting') {
        return { label: t.app.actions.booting, disabled: true };
      }
      if (anySourceSyncing) {
        return { label: t.app.actions.syncing, disabled: true };
      }
      if (anySourceImporting) {
        return { label: t.app.actions.importing, disabled: true };
      }
      return {
        label:
          graph.status === 'uninitialized'
            ? t.app.actions.initSchema
            : t.app.actions.saveSchema,
        disabled: !canSubmitSchema,
      };
    }

    if (activeTab === 'readwise') {
      if (isSubmitting) {
        return { label: t.app.actions.saving, disabled: true };
      }
      if (readwiseState.status === 'syncing') {
        return { label: t.app.actions.syncing, disabled: true };
      }
      if (readwiseState.status === 'importing') {
        return { label: t.app.actions.importing, disabled: true };
      }
      return {
        label:
          readwiseState.status === 'disconnected'
            ? t.zotero.connection.saveAndConnect
            : t.app.actions.saveSourceSettings,
        disabled: !canSubmitReadwise,
      };
    }

    if (isSubmitting) {
      return { label: t.app.actions.saving, disabled: true };
    }
    if (zoteroState.status === 'syncing') {
      return { label: t.app.actions.syncing, disabled: true };
    }
    if (zoteroState.status === 'importing') {
      return { label: t.app.actions.importing, disabled: true };
    }
    return {
      label:
        zoteroState.status === 'disconnected'
          ? t.zotero.connection.saveAndConnect
          : t.zotero.connection.saveSettings,
      disabled: !canSubmitZotero,
    };
  };

  const showFooter = activeTab !== 'sync' && !isUnsupported;
  const footerAction = getFooterAction();
  const hasValidationErrors =
    activeTab === 'schema' && !isUnsupported && validation !== null && !validation.ok;
  const shortGraphName = formatShortGraphName(graph.graphKey, t.app.noGraphDetected);
  const sidebarDotClass = getSidebarDotClass(snapshot);
  const footerMetaParts: string[] = [];
  if (activeTab === 'schema' && pendingMultiClassCount > 0) {
    footerMetaParts.push(t.app.pendingDefaultTags(pendingMultiClassCount));
  }
  if (isGraphReady && activeTabDirty) {
    footerMetaParts.push(t.app.unsavedChanges);
  }
  const footerMetaText = footerMetaParts.join(t.app.footerMetaSeparator);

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
              {activeTab === 'schema' && (
                <button
                  type="button"
                  class="folio-btn folio-btn--sm"
                  disabled={isUnsupported || isSubmitting || isGraphBusy || anySourceBusy || isRefreshingSchema}
                  onClick={() => void handleRefreshSchema()}
                >
                  {isRefreshingSchema ? t.app.refreshingSchema : t.app.refreshSchema}
                </button>
              )}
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
                onRebuildCatalogCache={() => controller.rebuildCatalogCache('readwise-reader')}
                onGoToSchema={() => handleSelectTab('schema')}
                onOpenExternalLink={onOpenExternalLink}
              />
            )}

            {activeTab === 'zotero' && (
              <ZoteroTab
                graphKey={graph.graphKey}
                graphStatus={graph.status}
                apiKey={zoteroDraft.apiKey}
                localState={zoteroLocalState}
                pollIntervalMinutes={zoteroDraft.pollIntervalMinutes}
                admission={zoteroDraft.admission}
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
                schemaCatalog={snapshot.schemaCatalog}
                disabled={isUnsupported || isSubmitting || isGraphBusy || anySourceBusy}
                onTitleSanitizationChange={handleTitleSanitizationChange}
                onTagEnabledChange={handleTagEnabledChange}
                onPropEnabledChange={handlePropEnabledChange}
                onTagBindingChange={handleTagBindingChange}
                onPropBindingChange={handlePropBindingChange}
                onMultiClassDefaultChange={handleMultiClassDefaultChange}
                onPropOptionsChange={handlePropOptionsChange}
              />
            )}
          </main>

          {(hasValidationErrors || feedback !== null) && (
            <div class="folio-alerts">
              {hasValidationErrors && validation && !validation.ok && (
                <AlertNotice tone="error" role="alert" title={t.app.validationFailedTitle}>
                  <ul class="folio-err-list">
                    {validation.issues.map((issue, idx) => (
                      <li key={`${issue.code}-${issue.slot}-${idx}`}>
                        {formatValidationIssue(locale, issue)}
                      </li>
                    ))}
                  </ul>
                </AlertNotice>
              )}

              {feedback && (
                <AlertNotice
                  tone={feedback.tone === 'success' ? 'ok' : 'error'}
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
              <button
                type="button"
                class="folio-btn folio-btn--primary"
                disabled={footerAction.disabled}
                onClick={() => void handlePrimarySubmit()}
              >
                {footerAction.label}
              </button>
            </footer>
          )}

          {saveConfirmOpen && (
            <div
              class="folio-confirm-overlay"
              role="alertdialog"
              aria-modal="true"
              aria-label={t.app.saveConfirm.ariaLabel}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setSaveConfirmOpen(false);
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
                    onClick={() => setSaveConfirmOpen(false)}
                  >
                    {t.app.saveConfirm.cancel}
                  </button>
                  <button
                    type="button"
                    class="folio-btn folio-btn--primary"
                    disabled={isSubmitting}
                    onClick={() => void executeSaveSchema()}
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
