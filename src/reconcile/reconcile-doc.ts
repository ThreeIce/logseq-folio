import {
  DEFAULT_TITLE_SANITIZATION,
  type TitleSanitizationConfig,
} from '../config/graph-config';
import {
  CONTAINER_ROLES,
  generateDeterministicUuidV5,
  makeAnchorKey,
  makeContainerMapKey,
  makeContainerUuidSeed,
} from '../domain/anchors';
import {
  DEFAULT_PROP_SLOT_OPTIONS,
  PUBLIC_PROP_SLOTS,
  getApplicablePropSpecs,
} from '../domain/schema-specs';
import type { ExtractedPropValue, PropSpec } from '../domain/schema-specs';
import type { SyncWarning } from '../i18n/descriptors';
import type {
  AnchorKey,
  Cardinality,
  ContainerRole,
  DocumentMutationPlan,
  DuplicateAnchorConflict,
  EntityRef,
  GraphSnapshot,
  MutationOp,
  NodePropSlot,
  PlannedBlockNode,
  PlannedPropertyWrite,
  PlannedTargetPage,
  PropEnablementMap,
  PropSlotOptions,
  PropValueType,
  PublicPropSlot,
  RemoteDocBundle,
  RemoteDocumentNote,
  ResolvedBindings,
  ResolvedNodeBinding,
  SnapshotManagedBlock,
  TaxonomyTerm,
} from '../domain/types';
import { escapeBlockContent } from './block-content';
import {
  buildBlockDuplicateConflict,
  buildContainerDuplicateConflict,
  buildPageDuplicateConflict,
} from './duplicate-conflicts';
import {
  computeDocFingerprint,
  computeDocumentNoteFingerprint,
  computeHighlightFingerprint,
  computeTextBlockFingerprint,
  formatPageFingerprints,
  isExtractedValueNonEmpty,
  parsePageFingerprints,
  parseSingleFingerprint,
  upsertPageFingerprintSegment,
} from './fingerprint';
import {
  createNodePageBatchState,
  resolveNodeRefs,
} from './node-ref-resolver';
import type { AddTagsOp, CreateNodePageOp, NodePageBatchState } from './node-ref-resolver';
import { resolveNewReferencePageTitle } from './title-resolver';

export interface ReconcileContext {
  readonly snapshot: GraphSnapshot;
  readonly bindings: ResolvedBindings;
  readonly titleSanitization?: TitleSanitizationConfig;
  readonly propOptions?: PropSlotOptions;
}

function getPropEnablementFromBindings(bindings: ResolvedBindings): PropEnablementMap {
  const enabled = {} as Record<PublicPropSlot, boolean>;
  for (const slot of PUBLIC_PROP_SLOTS) {
    enabled[slot] = bindings.props[slot].enabled;
  }
  return enabled;
}

export interface ReconcileSharedState {
  readonly batchReservedLowerTitles: Set<string>;
  readonly nodePageState: NodePageBatchState;
}

export function createReconcileSharedState(): ReconcileSharedState {
  return {
    batchReservedLowerTitles: new Set<string>(),
    nodePageState: createNodePageBatchState(),
  };
}

function getNodeBindingOrDefault(
  slot: NodePropSlot,
  propIdent: string,
  bindings: ResolvedBindings,
): ResolvedNodeBinding {
  const existing = bindings.nodeBindings[slot];
  if (existing) {
    return existing;
  }
  return {
    slot,
    propIdent,
    allowedBusinessTagIdents: [],
    effectiveAllowedTagIdents: new Set<string>(),
    defaultNewTagIdent: null,
  };
}

function normalizeCurrentDateValue(raw: unknown): string | null {
  if (typeof raw === 'string') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      return raw;
    }
    if (/^\d{8}$/.test(raw)) {
      return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
    }
    return raw.length > 0 ? raw : null;
  }
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 10000101 && raw <= 99991231) {
    const s = String(raw);
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  }
  if (typeof raw === 'object' && raw !== null) {
    const record = raw as Record<string, unknown>;
    if ('journalDay' in record) {
      return normalizeCurrentDateValue(record['journalDay']);
    }
    if ('journal-day' in record) {
      return normalizeCurrentDateValue(record['journal-day']);
    }
    if (':block/journal-day' in record) {
      return normalizeCurrentDateValue(record[':block/journal-day']);
    }
  }
  return null;
}

function normalizeCurrentDateTimeValue(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === 'string' && raw.length > 0) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function extractSingleEntityId(item: unknown): number | null {
  if (typeof item === 'number' && Number.isFinite(item)) {
    return item;
  }
  if (typeof item === 'object' && item !== null && 'id' in item) {
    const id = (item as Record<string, unknown>)['id'];
    if (typeof id === 'number' && Number.isFinite(id)) {
      return id;
    }
  }
  return null;
}

function extractCurrentNodeEntityIds(raw: unknown): number[] | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const items = Array.isArray(raw) ? raw : [raw];
  const seen = new Set<number>();
  const ids: number[] = [];
  for (const item of items) {
    const id = extractSingleEntityId(item);
    if (id !== null && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  ids.sort((a, b) => a - b);
  return ids;
}

function reserveNodePageTitles(
  reserved: Set<string>,
  title: string,
  preserveHierarchy: boolean,
): void {
  const lower = title.toLowerCase();
  reserved.add(lower);
  if (!preserveHierarchy || !lower.includes('/')) {
    return;
  }
  const parts = lower.split('/');
  let prefix = '';
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i] ?? '';
    if (part.length === 0) {
      continue;
    }
    prefix = prefix.length === 0 ? part : `${prefix}/${part}`;
    reserved.add(prefix);
  }
}

function hasExistingPropValue(raw: unknown, type: PropValueType): boolean {
  if (raw === null || raw === undefined) {
    return false;
  }
  if (type === 'node') {
    const ids = extractCurrentNodeEntityIds(raw);
    return ids !== null && ids.length > 0;
  }
  if (type === 'datetime') {
    return normalizeCurrentDateTimeValue(raw) !== null;
  }
  if (type === 'date') {
    if (normalizeCurrentDateValue(raw) !== null) {
      return true;
    }
    return extractSingleEntityId(raw) !== null;
  }
  return typeof raw === 'string' && raw.length > 0;
}

function areNodeRefsEqualToCurrent(refs: readonly EntityRef[], rawCurrent: unknown): boolean {
  const currentIds = extractCurrentNodeEntityIds(rawCurrent);
  if (currentIds === null) {
    return false;
  }
  const targetSeen = new Set<number>();
  const targetIds: number[] = [];
  for (const ref of refs) {
    if (ref.kind !== 'existing') {
      return false;
    }
    if (!targetSeen.has(ref.entityId)) {
      targetSeen.add(ref.entityId);
      targetIds.push(ref.entityId);
    }
  }
  if (targetIds.length !== currentIds.length) {
    return false;
  }
  targetIds.sort((a, b) => a - b);
  for (let i = 0; i < targetIds.length; i += 1) {
    if (targetIds[i] !== currentIds[i]) {
      return false;
    }
  }
  return true;
}

interface TargetPropGroup {
  readonly propIdent: string;
  readonly type: PropValueType;
  readonly cardinality: Cardinality;
  readonly specs: PropSpec[];
}

function refKey(ref: EntityRef): string {
  return ref.kind === 'existing' ? `e:${ref.entityId}` : `t:${ref.tempId}`;
}

function groupSpecsByTargetProp(
  specs: readonly PropSpec[],
  bindings: ResolvedBindings,
): TargetPropGroup[] {
  const byIdent = new Map<string, TargetPropGroup>();
  const groups: TargetPropGroup[] = [];
  for (const spec of specs) {
    const boundProp = bindings.props[spec.slot];
    if (!boundProp.enabled) {
      continue;
    }
    let group = byIdent.get(boundProp.ident);
    if (!group) {
      group = {
        propIdent: boundProp.ident,
        type: spec.type,
        cardinality: spec.cardinality,
        specs: [],
      };
      byIdent.set(boundProp.ident, group);
      groups.push(group);
    }
    group.specs.push(spec);
  }
  return groups;
}

function buildScalarPropertyWrite(
  spec: PropSpec,
  propIdent: string,
  scalarStr: string,
  warnings: SyncWarning[],
): PlannedPropertyWrite | null {
  if (spec.type === 'datetime') {
    const ms = Date.parse(scalarStr);
    if (!Number.isFinite(ms)) {
      warnings.push({
        code: 'INVALID_DATETIME_VALUE',
        slot: spec.slot,
        value: scalarStr,
      });
      return null;
    }
    return {
      propIdent,
      value: ms,
      mode: 'scalar',
    };
  }
  return {
    propIdent,
    value: scalarStr,
    mode: 'scalar',
  };
}

function buildGroupPropertyWrite(params: {
  readonly group: TargetPropGroup;
  readonly extractValue: (spec: PropSpec) => ExtractedPropValue;
  readonly ctx: ReconcileContext;
  readonly sanitization: TitleSanitizationConfig;
  readonly nodePageState: NodePageBatchState;
  readonly nodePageCreateOps: CreateNodePageOp[];
  readonly nodePageAddTagOps: AddTagsOp[];
  readonly warnings: SyncWarning[];
}): PlannedPropertyWrite | null {
  const { group } = params;

  if (group.type === 'node' && group.cardinality === 'many') {
    const mergedRefs: EntityRef[] = [];
    const seenRefKeys = new Set<string>();
    for (const spec of group.specs) {
      const extracted = params.extractValue(spec);
      if (!isExtractedValueNonEmpty(extracted)) {
        continue;
      }
      const items: readonly (string | TaxonomyTerm)[] = Array.isArray(extracted)
        ? extracted
        : [extracted as string];
      const nodeBinding = getNodeBindingOrDefault(
        spec.slot as NodePropSlot,
        group.propIdent,
        params.ctx.bindings,
      );
      const resolved = resolveNodeRefs(
        items,
        nodeBinding,
        params.ctx.snapshot,
        params.nodePageState,
        params.sanitization,
      );
      if (resolved.createOps.length > 0) {
        params.nodePageCreateOps.push(...resolved.createOps);
      }
      if (resolved.addTagOps.length > 0) {
        params.nodePageAddTagOps.push(...resolved.addTagOps);
      }
      for (const ref of resolved.refs) {
        const key = refKey(ref);
        if (!seenRefKeys.has(key)) {
          seenRefKeys.add(key);
          mergedRefs.push(ref);
        }
      }
    }
    if (mergedRefs.length === 0) {
      return null;
    }
    return {
      propIdent: group.propIdent,
      value: mergedRefs,
      mode: 'node-entity-ids',
      nodeRefs: mergedRefs,
      reset: true,
    };
  }

  for (const spec of group.specs) {
    const extracted = params.extractValue(spec);
    if (!isExtractedValueNonEmpty(extracted)) {
      continue;
    }
    const write = buildScalarPropertyWrite(spec, group.propIdent, extracted as string, params.warnings);
    if (write !== null) {
      return write;
    }
  }
  return null;
}

function buildNewEntityPropertyWrites(params: {
  readonly specs: readonly PropSpec[];
  readonly extractValue: (spec: PropSpec) => ExtractedPropValue;
  readonly ctx: ReconcileContext;
  readonly sanitization: TitleSanitizationConfig;
  readonly nodePageState: NodePageBatchState;
  readonly nodePageCreateOps: CreateNodePageOp[];
  readonly nodePageAddTagOps: AddTagsOp[];
  readonly warnings: SyncWarning[];
}): PlannedPropertyWrite[] {
  const writes: PlannedPropertyWrite[] = [];
  for (const group of groupSpecsByTargetProp(params.specs, params.ctx.bindings)) {
    const write = buildGroupPropertyWrite({
      group,
      extractValue: params.extractValue,
      ctx: params.ctx,
      sanitization: params.sanitization,
      nodePageState: params.nodePageState,
      nodePageCreateOps: params.nodePageCreateOps,
      nodePageAddTagOps: params.nodePageAddTagOps,
      warnings: params.warnings,
    });
    if (write !== null) {
      writes.push(write);
    }
  }
  return writes;
}

function isPropertyWriteEqualToCurrent(
  type: PropValueType,
  write: PlannedPropertyWrite,
  rawCurrent: unknown,
): boolean {
  if (type === 'node') {
    return areNodeRefsEqualToCurrent(write.nodeRefs ?? [], rawCurrent);
  }
  if (type === 'datetime') {
    const currentMs = normalizeCurrentDateTimeValue(rawCurrent);
    return currentMs !== null && currentMs === write.value;
  }
  if (type === 'date') {
    const currentDate = normalizeCurrentDateValue(rawCurrent);
    return currentDate !== null && currentDate === write.value;
  }
  return typeof rawCurrent === 'string' && rawCurrent === write.value;
}

function reconcileExistingProps(params: {
  readonly specs: readonly PropSpec[];
  readonly extractValue: (spec: PropSpec) => ExtractedPropValue;
  readonly existingPublicProps: ReadonlyMap<string, unknown>;
  readonly existingSourceAnchors: readonly AnchorKey[];
  readonly prevMask: number;
  readonly isRebindOnly: boolean;
  readonly ctx: ReconcileContext;
  readonly sanitization: TitleSanitizationConfig;
  readonly nodePageState: NodePageBatchState;
  readonly nodePageCreateOps: CreateNodePageOp[];
  readonly nodePageAddTagOps: AddTagsOp[];
  readonly warnings: SyncWarning[];
}): { readonly writes: PlannedPropertyWrite[]; readonly removals: string[] } {
  const writes: PlannedPropertyWrite[] = [];
  const removals: string[] = [];

  for (const group of groupSpecsByTargetProp(params.specs, params.ctx.bindings)) {
    const currentVal = params.existingPublicProps.get(group.propIdent);
    const anyNonEmpty = group.specs.some((spec) =>
      isExtractedValueNonEmpty(params.extractValue(spec)),
    );

    if (anyNonEmpty) {
      if (params.isRebindOnly) {
        if (hasExistingPropValue(currentVal, group.type)) {
          continue;
        }
        const write = buildGroupPropertyWrite({
          group,
          extractValue: params.extractValue,
          ctx: params.ctx,
          sanitization: params.sanitization,
          nodePageState: params.nodePageState,
          nodePageCreateOps: params.nodePageCreateOps,
          nodePageAddTagOps: params.nodePageAddTagOps,
          warnings: params.warnings,
        });
        if (write !== null) {
          writes.push(write);
        }
      } else {
        const write = buildGroupPropertyWrite({
          group,
          extractValue: params.extractValue,
          ctx: params.ctx,
          sanitization: params.sanitization,
          nodePageState: params.nodePageState,
          nodePageCreateOps: params.nodePageCreateOps,
          nodePageAddTagOps: params.nodePageAddTagOps,
          warnings: params.warnings,
        });
        if (write !== null && !isPropertyWriteEqualToCurrent(group.type, write, currentVal)) {
          writes.push(write);
        }
      }
    } else if (!params.isRebindOnly) {
      const wasAnyNonEmpty = group.specs.some(
        (spec) => (params.prevMask & (1 << spec.bitIndex)) !== 0,
      );
      if (
        wasAnyNonEmpty &&
        params.existingSourceAnchors.length === 1 &&
        params.existingPublicProps.has(group.propIdent)
      ) {
        removals.push(group.propIdent);
      }
    }
  }

  return { writes, removals };
}

function hasAnyMissingBoundProp(
  specs: readonly PropSpec[],
  extractValue: (spec: PropSpec) => ExtractedPropValue,
  bindings: ResolvedBindings,
  existingPublicProps: ReadonlyMap<string, unknown>,
): boolean {
  for (const spec of specs) {
    if (!isExtractedValueNonEmpty(extractValue(spec))) {
      continue;
    }
    const boundProp = bindings.props[spec.slot];
    if (!boundProp.enabled) {
      continue;
    }
    if (!hasExistingPropValue(existingPublicProps.get(boundProp.ident), spec.type)) {
      return true;
    }
  }
  return false;
}

function reconcileExistingTextBlock(
  block: SnapshotManagedBlock,
  targetText: string,
  requiredTagIdent: string | null,
  ops: MutationOp[],
): void {
  const desiredFp = computeTextBlockFingerprint(targetText);
  const targetRef: EntityRef = {
    kind: 'existing',
    entityId: block.entityId,
    uuid: block.uuid,
  };
  const needsTag =
    requiredTagIdent !== null && !block.tagIdents.includes(requiredTagIdent);
  const fpMatches = block.syncFingerprint === desiredFp;

  if (fpMatches) {
    if (needsTag && requiredTagIdent !== null) {
      ops.push({
        kind: 'add-tags',
        target: targetRef,
        tagIdents: [requiredTagIdent],
      });
    }
    return;
  }

  if (needsTag && requiredTagIdent !== null) {
    ops.push({
      kind: 'add-tags',
      target: targetRef,
      tagIdents: [requiredTagIdent],
    });
  }
  const escapedTitle = escapeBlockContent(targetText);
  if (block.title !== escapedTitle) {
    ops.push({
      kind: 'update-block-title',
      target: targetRef,
      title: escapedTitle,
    });
  }
  ops.push({
    kind: 'commit-fingerprint',
    target: targetRef,
    fingerprint: desiredFp,
  });
}

function reconcileExistingTextWithPropsBlock(params: {
  readonly block: SnapshotManagedBlock;
  readonly targetText: string;
  readonly requiredTagIdent: string | null;
  readonly desiredFp: string;
  readonly specs: readonly PropSpec[];
  readonly extractValue: (spec: PropSpec) => ExtractedPropValue;
  readonly ctx: ReconcileContext;
  readonly sanitization: TitleSanitizationConfig;
  readonly nodePageState: NodePageBatchState;
  readonly nodePageCreateOps: CreateNodePageOp[];
  readonly nodePageAddTagOps: AddTagsOp[];
  readonly warnings: SyncWarning[];
  readonly ops: MutationOp[];
}): void {
  const { block, requiredTagIdent, desiredFp, specs, extractValue, ops } = params;
  const blockRef: EntityRef = {
    kind: 'existing',
    entityId: block.entityId,
    uuid: block.uuid,
  };
  const needsTag = requiredTagIdent !== null && !block.tagIdents.includes(requiredTagIdent);
  const fpMatches = block.syncFingerprint === desiredFp;

  if (fpMatches) {
    const hasMissingProp = hasAnyMissingBoundProp(
      specs,
      extractValue,
      params.ctx.bindings,
      block.publicProps,
    );
    if (needsTag && requiredTagIdent !== null) {
      ops.push({
        kind: 'add-tags',
        target: blockRef,
        tagIdents: [requiredTagIdent],
      });
    }
    if (hasMissingProp) {
      const { writes } = reconcileExistingProps({
        specs,
        extractValue,
        existingPublicProps: block.publicProps,
        existingSourceAnchors: block.sourceAnchors,
        prevMask: 0,
        isRebindOnly: true,
        ctx: params.ctx,
        sanitization: params.sanitization,
        nodePageState: params.nodePageState,
        nodePageCreateOps: params.nodePageCreateOps,
        nodePageAddTagOps: params.nodePageAddTagOps,
        warnings: params.warnings,
      });
      if (writes.length > 0) {
        ops.push({
          kind: 'upsert-properties',
          target: blockRef,
          writes,
        });
      }
    }
    return;
  }

  const prevMask = parseSingleFingerprint(block.syncFingerprint)?.nonEmptyMask ?? 0;
  if (needsTag && requiredTagIdent !== null) {
    ops.push({
      kind: 'add-tags',
      target: blockRef,
      tagIdents: [requiredTagIdent],
    });
  }
  const escapedTitle = escapeBlockContent(params.targetText);
  if (block.title !== escapedTitle) {
    ops.push({
      kind: 'update-block-title',
      target: blockRef,
      title: escapedTitle,
    });
  }
  if (specs.length > 0) {
    const { writes, removals } = reconcileExistingProps({
      specs,
      extractValue,
      existingPublicProps: block.publicProps,
      existingSourceAnchors: block.sourceAnchors,
      prevMask,
      isRebindOnly: false,
      ctx: params.ctx,
      sanitization: params.sanitization,
      nodePageState: params.nodePageState,
      nodePageCreateOps: params.nodePageCreateOps,
      nodePageAddTagOps: params.nodePageAddTagOps,
      warnings: params.warnings,
    });
    if (writes.length > 0) {
      ops.push({
        kind: 'upsert-properties',
        target: blockRef,
        writes,
      });
    }
    if (removals.length > 0) {
      ops.push({
        kind: 'remove-properties',
        target: blockRef,
        propIdents: removals,
      });
    }
  }
  ops.push({
    kind: 'commit-fingerprint',
    target: blockRef,
    fingerprint: desiredFp,
  });
}

export async function reconcileDocument(
  bundle: RemoteDocBundle,
  ctx: ReconcileContext,
  sharedState?: ReconcileSharedState,
): Promise<DocumentMutationPlan> {
  const { doc } = bundle;
  const { sourceId } = doc;
  const docAnchor = makeAnchorKey(sourceId, 'doc', doc.remoteDocId);

  const dupPages = ctx.snapshot.duplicatePagesByAnchor?.get(docAnchor);
  if (dupPages && dupPages.length >= 2) {
    const firstDupPage = dupPages[0]!;
    const conflict = buildPageDuplicateConflict(docAnchor, dupPages, {
      docTitle: doc.title,
      touchedInRun: true,
    });
    return {
      sourceId,
      remoteDocId: doc.remoteDocId,
      docAnchor,
      targetPage: {
        kind: 'existing',
        entityId: firstDupPage.entityId,
        uuid: firstDupPage.uuid,
        title: firstDupPage.title,
      },
      isNoOp: true,
      ops: [],
      warnings: [],
      ...(conflict !== null
        ? {
            rejectedByDuplicatePage: conflict,
            duplicateConflicts: [conflict],
          }
        : {}),
    };
  }

  const pageTitleByEntityId = new Map<number, string>();
  for (const page of ctx.snapshot.allPages) {
    pageTitleByEntityId.set(page.entityId, page.title);
  }
  for (const page of ctx.snapshot.pagesBySourceAnchor.values()) {
    if (!pageTitleByEntityId.has(page.entityId)) {
      pageTitleByEntityId.set(page.entityId, page.title);
    }
  }
  if (ctx.snapshot.duplicatePagesByAnchor) {
    for (const pages of ctx.snapshot.duplicatePagesByAnchor.values()) {
      for (const page of pages) {
        if (!pageTitleByEntityId.has(page.entityId)) {
          pageTitleByEntityId.set(page.entityId, page.title);
        }
      }
    }
  }

  const duplicateConflictsByKey = new Map<string, DuplicateAnchorConflict>();
  const recordDuplicateConflict = (conflict: DuplicateAnchorConflict | null): void => {
    if (conflict !== null && !duplicateConflictsByKey.has(conflict.key)) {
      duplicateConflictsByKey.set(conflict.key, conflict);
    }
  };

  const state = sharedState ?? createReconcileSharedState();
  const sanitization = ctx.titleSanitization ?? DEFAULT_TITLE_SANITIZATION;
  const propOptions = ctx.propOptions ?? DEFAULT_PROP_SLOT_OPTIONS;
  const preExistingNodeTempIds = new Set<string>(
    Array.from(state.nodePageState.plannedByKey.values(), (entry) => entry.tempId),
  );

  const nodePageCreateOps: CreateNodePageOp[] = [];
  const nodePageAddTagOps: AddTagsOp[] = [];
  const docOps: MutationOp[] = [];
  const warnings: SyncWarning[] = [];

  const existingPage = ctx.snapshot.pagesBySourceAnchor.get(docAnchor);
  const enabledProps = getPropEnablementFromBindings(ctx.bindings);
  const activeDocSpecs = getApplicablePropSpecs(sourceId, 'reference', enabledProps);
  const extractDocProp = (spec: PropSpec): ExtractedPropValue =>
    spec.extractFromDoc?.(doc, propOptions) ?? null;
  const desiredDocFp = computeDocFingerprint(doc, enabledProps, propOptions, sanitization);
  const refTagIdent = ctx.bindings.tags.reference.enabled ? ctx.bindings.tags.reference.ident : null;

  let refPageRef: EntityRef;
  let targetPage: PlannedTargetPage;

  if (!existingPage) {
    const customUuid = await generateDeterministicUuidV5(docAnchor);
    const propertyWrites = buildNewEntityPropertyWrites({
      specs: activeDocSpecs,
      extractValue: extractDocProp,
      ctx,
      sanitization,
      nodePageState: state.nodePageState,
      nodePageCreateOps,
      nodePageAddTagOps,
      warnings,
    });
    for (const nodeOp of nodePageCreateOps) {
      reserveNodePageTitles(
        state.batchReservedLowerTitles,
        nodeOp.title,
        sanitization.preserveTaxonomyHierarchy,
      );
    }
    const resolvedTitle = resolveNewReferencePageTitle(
      doc.title,
      doc.remoteDocId,
      ctx.snapshot.pagesByLowerTitle,
      state.batchReservedLowerTitles,
      sanitization,
    );
    const pageTempId = `ref-page:${docAnchor}`;
    const pageFingerprint = formatPageFingerprints(new Map([[sourceId, desiredDocFp]]));
    docOps.push({
      kind: 'create-reference-page',
      tempId: pageTempId,
      customUuid,
      title: resolvedTitle,
      sourceAnchor: docAnchor,
      tagIdents: refTagIdent !== null ? [refTagIdent] : [],
      propertyWrites,
      syncFingerprint: pageFingerprint,
    });
    refPageRef = { kind: 'temp', tempId: pageTempId };
    targetPage = {
      kind: 'created',
      tempId: pageTempId,
      title: resolvedTitle,
    };
  } else {
    refPageRef = {
      kind: 'existing',
      entityId: existingPage.entityId,
      uuid: existingPage.uuid,
    };
    targetPage = {
      kind: 'existing',
      entityId: existingPage.entityId,
      uuid: existingPage.uuid,
      title: existingPage.title,
    };
    const existingFpMap = parsePageFingerprints(existingPage.syncFingerprint);
    const storedSourceFp = existingFpMap.get(sourceId);
    const fpMatches = storedSourceFp === desiredDocFp;
    const needsRefTag =
      refTagIdent !== null && !existingPage.tagIdents.includes(refTagIdent);

    if (fpMatches) {
      const hasMissingProp = hasAnyMissingBoundProp(
        activeDocSpecs,
        extractDocProp,
        ctx.bindings,
        existingPage.publicProps,
      );

      if (needsRefTag || hasMissingProp) {
        if (needsRefTag && refTagIdent !== null) {
          docOps.push({
            kind: 'add-tags',
            target: refPageRef,
            tagIdents: [refTagIdent],
          });
        }
        if (hasMissingProp) {
          const { writes } = reconcileExistingProps({
            specs: activeDocSpecs,
            extractValue: extractDocProp,
            existingPublicProps: existingPage.publicProps,
            existingSourceAnchors: existingPage.sourceAnchors,
            prevMask: 0,
            isRebindOnly: true,
            ctx,
            sanitization,
            nodePageState: state.nodePageState,
            nodePageCreateOps,
            nodePageAddTagOps,
            warnings,
          });
          if (writes.length > 0) {
            docOps.push({
              kind: 'upsert-properties',
              target: refPageRef,
              writes,
            });
          }
        }
      }
    } else {
      const prevMask = parseSingleFingerprint(storedSourceFp)?.nonEmptyMask ?? 0;
      if (needsRefTag && refTagIdent !== null) {
        docOps.push({
          kind: 'add-tags',
          target: refPageRef,
          tagIdents: [refTagIdent],
        });
      }
      const { writes, removals } = reconcileExistingProps({
        specs: activeDocSpecs,
        extractValue: extractDocProp,
        existingPublicProps: existingPage.publicProps,
        existingSourceAnchors: existingPage.sourceAnchors,
        prevMask,
        isRebindOnly: false,
        ctx,
        sanitization,
        nodePageState: state.nodePageState,
        nodePageCreateOps,
        nodePageAddTagOps,
        warnings,
      });
      if (writes.length > 0) {
        docOps.push({
          kind: 'upsert-properties',
          target: refPageRef,
          writes,
        });
      }
      if (removals.length > 0) {
        docOps.push({
          kind: 'remove-properties',
          target: refPageRef,
          propIdents: removals,
        });
      }
      docOps.push({
        kind: 'commit-fingerprint',
        target: refPageRef,
        fingerprint: upsertPageFingerprintSegment(
          existingPage.syncFingerprint,
          sourceId,
          desiredDocFp,
        ),
      });
    }
  }

  const dupDocNotesContainers =
    existingPage !== undefined
      ? ctx.snapshot.duplicateContainersByPageAndRole?.get(
          makeContainerMapKey(existingPage.entityId, CONTAINER_ROLES.documentNotes),
        )
      : undefined;
  const isDocNotesContainerDuplicated =
    existingPage !== undefined &&
    dupDocNotesContainers !== undefined &&
    dupDocNotesContainers.length >= 2;

  const dupHighlightsContainers =
    existingPage !== undefined
      ? ctx.snapshot.duplicateContainersByPageAndRole?.get(
          makeContainerMapKey(existingPage.entityId, CONTAINER_ROLES.highlights),
        )
      : undefined;
  const isHighlightsContainerDuplicated =
    existingPage !== undefined &&
    dupHighlightsContainers !== undefined &&
    dupHighlightsContainers.length >= 2;

  const pendingNewDocNotes: PlannedBlockNode[] = [];
  const activeDocNoteSpecs = getApplicablePropSpecs(sourceId, 'documentNote', enabledProps);
  const docNoteTagIdent = ctx.bindings.tags.documentNote.enabled
    ? ctx.bindings.tags.documentNote.ident
    : null;
  const processedDocNoteIds = new Set<string>();

  for (const note of bundle.documentNotes) {
    processedDocNoteIds.add(note.remoteNoteId);
    const noteAnchor = makeAnchorKey(note.sourceId, 'doc-note', note.remoteNoteId);
    const dupNotes = ctx.snapshot.duplicateBlocksByAnchor?.get(noteAnchor);
    if (dupNotes && dupNotes.length >= 2) {
      recordDuplicateConflict(
        buildBlockDuplicateConflict(noteAnchor, dupNotes, pageTitleByEntityId, {
          remoteDocId: doc.remoteDocId,
          docTitle: doc.title,
          snippet: note.text.trim().slice(0, 80),
          touchedInRun: true,
        }),
      );
      continue;
    }

    const existingNote = ctx.snapshot.managedBlocksBySourceAnchor.get(noteAnchor);
    const extractDocNoteProp = (spec: PropSpec): ExtractedPropValue =>
      spec.extractFromDocNote?.(note, propOptions) ?? null;
    const desiredNoteFp = computeDocumentNoteFingerprint(
      note,
      enabledProps,
      propOptions,
      sanitization,
    );
    if (existingNote) {
      reconcileExistingTextWithPropsBlock({
        block: existingNote,
        targetText: note.text,
        requiredTagIdent: docNoteTagIdent,
        desiredFp: desiredNoteFp,
        specs: activeDocNoteSpecs,
        extractValue: extractDocNoteProp,
        ctx,
        sanitization,
        nodePageState: state.nodePageState,
        nodePageCreateOps,
        nodePageAddTagOps,
        warnings,
        ops: docOps,
      });
    } else if (note.text.trim().length > 0) {
      if (isDocNotesContainerDuplicated) {
        recordDuplicateConflict(
          buildContainerDuplicateConflict(
            sourceId,
            CONTAINER_ROLES.documentNotes,
            existingPage,
            dupDocNotesContainers,
            { docTitle: doc.title, touchedInRun: true },
          ),
        );
        continue;
      }
      const notePropWrites = buildNewEntityPropertyWrites({
        specs: activeDocNoteSpecs,
        extractValue: extractDocNoteProp,
        ctx,
        sanitization,
        nodePageState: state.nodePageState,
        nodePageCreateOps,
        nodePageAddTagOps,
        warnings,
      });
      pendingNewDocNotes.push({
        tempId: `block:${noteAnchor}`,
        customUuid: await generateDeterministicUuidV5(noteAnchor),
        title: escapeBlockContent(note.text),
        sourceAnchor: noteAnchor,
        containerRole: null,
        tagIdents: docNoteTagIdent !== null ? [docNoteTagIdent] : [],
        propertyWrites: notePropWrites,
        syncFingerprint: desiredNoteFp,
        children: [],
      });
    }
  }

  if (sourceId === 'readwise-reader' && !processedDocNoteIds.has(doc.remoteDocId)) {
    const fallbackNoteAnchor = makeAnchorKey(sourceId, 'doc-note', doc.remoteDocId);
    const dupFallbackNotes = ctx.snapshot.duplicateBlocksByAnchor?.get(fallbackNoteAnchor);
    if (dupFallbackNotes && dupFallbackNotes.length >= 2) {
      recordDuplicateConflict(
        buildBlockDuplicateConflict(fallbackNoteAnchor, dupFallbackNotes, pageTitleByEntityId, {
          remoteDocId: doc.remoteDocId,
          docTitle: doc.title,
          touchedInRun: true,
        }),
      );
    } else {
      const existingFallbackNote = ctx.snapshot.managedBlocksBySourceAnchor.get(fallbackNoteAnchor);
      if (existingFallbackNote) {
        const emptyNote: RemoteDocumentNote = {
          sourceId,
          remoteNoteId: doc.remoteDocId,
          text: '',
          sourceItemUrl: null,
          updatedAt: '',
        };
        reconcileExistingTextWithPropsBlock({
          block: existingFallbackNote,
          targetText: '',
          requiredTagIdent: docNoteTagIdent,
          desiredFp: computeDocumentNoteFingerprint(
            emptyNote,
            enabledProps,
            propOptions,
            sanitization,
          ),
          specs: activeDocNoteSpecs,
          extractValue: (spec) => spec.extractFromDocNote?.(emptyNote, propOptions) ?? null,
          ctx,
          sanitization,
          nodePageState: state.nodePageState,
          nodePageCreateOps,
          nodePageAddTagOps,
          warnings,
          ops: docOps,
        });
      }
    }
  }

  const pendingNewHighlights: PlannedBlockNode[] = [];
  const activeHlSpecs = getApplicablePropSpecs(sourceId, 'highlight', enabledProps);
  const hlTagIdent = ctx.bindings.tags.highlight.enabled ? ctx.bindings.tags.highlight.ident : null;

  for (const hl of bundle.highlights) {
    const hlAnchor = makeAnchorKey(hl.sourceId, 'highlight', hl.remoteHighlightId);
    const hlNoteAnchor = makeAnchorKey(hl.sourceId, 'highlight-note', hl.remoteHighlightId);
    const hlDup = ctx.snapshot.duplicateBlocksByAnchor?.get(hlAnchor);
    const hlNoteDup = ctx.snapshot.duplicateBlocksByAnchor?.get(hlNoteAnchor);
    const isHlDuplicated = hlDup !== undefined && hlDup.length >= 2;
    const isHlNoteDuplicated = hlNoteDup !== undefined && hlNoteDup.length >= 2;
    const existingHl = ctx.snapshot.managedBlocksBySourceAnchor.get(hlAnchor);
    const existingHlNote = ctx.snapshot.managedBlocksBySourceAnchor.get(hlNoteAnchor);
    const extractHlProp = (spec: PropSpec): ExtractedPropValue =>
      spec.extractFromHighlight?.(hl, propOptions) ?? null;
    const desiredHlFp = computeHighlightFingerprint(hl, enabledProps, propOptions, sanitization);

    if (isHlDuplicated) {
      recordDuplicateConflict(
        buildBlockDuplicateConflict(hlAnchor, hlDup, pageTitleByEntityId, {
          remoteDocId: doc.remoteDocId,
          docTitle: doc.title,
          snippet: hl.text.trim().slice(0, 80),
          touchedInRun: true,
        }),
      );
      if (isHlNoteDuplicated) {
        recordDuplicateConflict(
          buildBlockDuplicateConflict(hlNoteAnchor, hlNoteDup, pageTitleByEntityId, {
            remoteDocId: doc.remoteDocId,
            docTitle: doc.title,
            snippet: hl.note.trim().slice(0, 80),
            touchedInRun: true,
          }),
        );
      } else if (existingHlNote) {
        reconcileExistingTextBlock(existingHlNote, hl.note, null, docOps);
      }
      continue;
    }

    if (existingHl) {
      const hlRef: EntityRef = {
        kind: 'existing',
        entityId: existingHl.entityId,
        uuid: existingHl.uuid,
      };
      reconcileExistingTextWithPropsBlock({
        block: existingHl,
        targetText: hl.text,
        requiredTagIdent: hlTagIdent,
        desiredFp: desiredHlFp,
        specs: activeHlSpecs,
        extractValue: extractHlProp,
        ctx,
        sanitization,
        nodePageState: state.nodePageState,
        nodePageCreateOps,
        nodePageAddTagOps,
        warnings,
        ops: docOps,
      });

      if (isHlNoteDuplicated) {
        recordDuplicateConflict(
          buildBlockDuplicateConflict(hlNoteAnchor, hlNoteDup, pageTitleByEntityId, {
            remoteDocId: doc.remoteDocId,
            docTitle: doc.title,
            snippet: hl.note.trim().slice(0, 80),
            touchedInRun: true,
          }),
        );
      } else if (existingHlNote) {
        reconcileExistingTextBlock(existingHlNote, hl.note, null, docOps);
      } else if (hl.note.trim().length > 0) {
        const noteNode: PlannedBlockNode = {
          tempId: `block:${hlNoteAnchor}`,
          customUuid: await generateDeterministicUuidV5(hlNoteAnchor),
          title: escapeBlockContent(hl.note),
          sourceAnchor: hlNoteAnchor,
          containerRole: null,
          tagIdents: [],
          propertyWrites: [],
          syncFingerprint: computeTextBlockFingerprint(hl.note),
          children: [],
        };
        docOps.push({
          kind: 'insert-block-tree',
          parent: hlRef,
          position: 'first',
          nodes: [noteNode],
        });
      }
    } else {
      if (isHighlightsContainerDuplicated) {
        recordDuplicateConflict(
          buildContainerDuplicateConflict(
            sourceId,
            CONTAINER_ROLES.highlights,
            existingPage,
            dupHighlightsContainers,
            { docTitle: doc.title, touchedInRun: true },
          ),
        );
        if (isHlNoteDuplicated) {
          recordDuplicateConflict(
            buildBlockDuplicateConflict(hlNoteAnchor, hlNoteDup, pageTitleByEntityId, {
              remoteDocId: doc.remoteDocId,
              docTitle: doc.title,
              snippet: hl.note.trim().slice(0, 80),
              touchedInRun: true,
            }),
          );
        } else if (existingHlNote) {
          reconcileExistingTextBlock(existingHlNote, hl.note, null, docOps);
        }
        continue;
      }

      const hlPropWrites = buildNewEntityPropertyWrites({
        specs: activeHlSpecs,
        extractValue: extractHlProp,
        ctx,
        sanitization,
        nodePageState: state.nodePageState,
        nodePageCreateOps,
        nodePageAddTagOps,
        warnings,
      });

      const children: PlannedBlockNode[] = [];
      if (isHlNoteDuplicated) {
        recordDuplicateConflict(
          buildBlockDuplicateConflict(hlNoteAnchor, hlNoteDup, pageTitleByEntityId, {
            remoteDocId: doc.remoteDocId,
            docTitle: doc.title,
            snippet: hl.note.trim().slice(0, 80),
            touchedInRun: true,
          }),
        );
      } else if (existingHlNote) {
        reconcileExistingTextBlock(existingHlNote, hl.note, null, docOps);
      } else if (hl.note.trim().length > 0) {
        children.push({
          tempId: `block:${hlNoteAnchor}`,
          customUuid: await generateDeterministicUuidV5(hlNoteAnchor),
          title: escapeBlockContent(hl.note),
          sourceAnchor: hlNoteAnchor,
          containerRole: null,
          tagIdents: [],
          propertyWrites: [],
          syncFingerprint: computeTextBlockFingerprint(hl.note),
          children: [],
        });
      }

      pendingNewHighlights.push({
        tempId: `block:${hlAnchor}`,
        customUuid: await generateDeterministicUuidV5(hlAnchor),
        title: escapeBlockContent(hl.text),
        sourceAnchor: hlAnchor,
        containerRole: null,
        tagIdents: hlTagIdent !== null ? [hlTagIdent] : [],
        propertyWrites: hlPropWrites,
        syncFingerprint: desiredHlFp,
        children,
      });
    }
  }

  const emitContainerInsert = async (
    role: ContainerRole,
    defaultTitle: string,
    pendingNodes: readonly PlannedBlockNode[],
  ): Promise<void> => {
    if (pendingNodes.length === 0) {
      return;
    }
    const existingContainer =
      existingPage !== undefined
        ? ctx.snapshot.containersByPageAndRole.get(
            makeContainerMapKey(existingPage.entityId, role),
          )
        : undefined;

    if (existingContainer) {
      docOps.push({
        kind: 'insert-block-tree',
        parent: {
          kind: 'existing',
          entityId: existingContainer.entityId,
          uuid: existingContainer.uuid,
        },
        position: 'last',
        nodes: pendingNodes,
      });
      return;
    }

    const containerNode: PlannedBlockNode = {
      tempId: `container:${docAnchor}:${role}`,
      customUuid: await generateDeterministicUuidV5(makeContainerUuidSeed(docAnchor, role)),
      title: defaultTitle,
      sourceAnchor: null,
      containerRole: role,
      tagIdents: [],
      propertyWrites: [],
      syncFingerprint: null,
      children: pendingNodes,
    };
    docOps.push({
      kind: 'insert-block-tree',
      parent: refPageRef,
      position: 'last',
      nodes: [containerNode],
    });
  };

  await emitContainerInsert(CONTAINER_ROLES.documentNotes, 'Document Notes', pendingNewDocNotes);
  await emitContainerInsert(CONTAINER_ROLES.highlights, 'Highlights', pendingNewHighlights);

  const dedupedNodePageCreateOps: CreateNodePageOp[] = [];
  const seenNodeCreateTempIds = new Set<string>();
  const plannedTagsByTempId = new Map<string, readonly string[]>();
  for (const entry of state.nodePageState.plannedByKey.values()) {
    plannedTagsByTempId.set(entry.tempId, entry.tagIdents);
  }
  for (const nodeOp of nodePageCreateOps) {
    reserveNodePageTitles(
      state.batchReservedLowerTitles,
      nodeOp.title,
      sanitization.preserveTaxonomyHierarchy,
    );
    if (!seenNodeCreateTempIds.has(nodeOp.tempId)) {
      seenNodeCreateTempIds.add(nodeOp.tempId);
      const mergedTagIdents = plannedTagsByTempId.get(nodeOp.tempId) ?? nodeOp.tagIdents;
      dedupedNodePageCreateOps.push({
        kind: 'create-node-page',
        tempId: nodeOp.tempId,
        title: nodeOp.title,
        tagIdents: [...mergedTagIdents],
      });
    }
  }

  const dedupedNodePageAddTagOps: AddTagsOp[] = [];
  const addedTagsByTempId = new Map<string, Set<string>>();
  for (const addOp of nodePageAddTagOps) {
    if (addOp.target.kind !== 'temp' || !preExistingNodeTempIds.has(addOp.target.tempId)) {
      continue;
    }
    let seen = addedTagsByTempId.get(addOp.target.tempId);
    if (!seen) {
      seen = new Set<string>();
      addedTagsByTempId.set(addOp.target.tempId, seen);
    }
    const freshTags: string[] = [];
    for (const tagIdent of addOp.tagIdents) {
      if (!seen.has(tagIdent)) {
        seen.add(tagIdent);
        freshTags.push(tagIdent);
      }
    }
    if (freshTags.length > 0) {
      dedupedNodePageAddTagOps.push({
        kind: 'add-tags',
        target: addOp.target,
        tagIdents: freshTags,
      });
    }
  }

  const prefixOps: MutationOp[] = [...dedupedNodePageCreateOps, ...dedupedNodePageAddTagOps];
  const ops: MutationOp[] = prefixOps.length > 0 ? [...prefixOps, ...docOps] : docOps;

  const duplicateConflicts = Array.from(duplicateConflictsByKey.values());

  return {
    sourceId,
    remoteDocId: doc.remoteDocId,
    docAnchor,
    targetPage,
    isNoOp: ops.length === 0,
    ops,
    warnings,
    ...(duplicateConflicts.length > 0 ? { duplicateConflicts } : {}),
  };
}
