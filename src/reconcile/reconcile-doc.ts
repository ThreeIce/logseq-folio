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
import { PUBLIC_PROP_SLOTS, getEnabledPropSpecs } from '../domain/schema-specs';
import type { ExtractedPropValue, PropSpec } from '../domain/schema-specs';
import type { SyncWarning } from '../i18n/descriptors';
import type {
  AnchorKey,
  ContainerRole,
  DocumentMutationPlan,
  EntityRef,
  GraphSnapshot,
  MutationOp,
  NodePropSlot,
  PlannedBlockNode,
  PlannedPropertyWrite,
  PlannedTargetPage,
  PropEnablementMap,
  PropValueType,
  PublicPropSlot,
  RemoteDocBundle,
  ResolvedBindings,
  ResolvedNodeBinding,
  SnapshotManagedBlock,
} from '../domain/types';
import { escapeBlockContent } from './block-content';
import {
  computeDocFingerprint,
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
import type { CreateNodePageOp, NodePageBatchState } from './node-ref-resolver';
import { resolveNewReferencePageTitle } from './title-resolver';

export interface ReconcileContext {
  readonly snapshot: GraphSnapshot;
  readonly bindings: ResolvedBindings;
  readonly titleSanitization?: TitleSanitizationConfig;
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

function buildPropertyWrite(
  spec: PropSpec,
  extracted: ExtractedPropValue,
  ctx: ReconcileContext,
  nodePageState: NodePageBatchState,
  nodePageCreateOps: CreateNodePageOp[],
  warnings: SyncWarning[],
): PlannedPropertyWrite | null {
  if (!isExtractedValueNonEmpty(extracted)) {
    return null;
  }
  const boundProp = ctx.bindings.props[spec.slot];
  if (!boundProp.enabled) {
    return null;
  }

  if (spec.type === 'node') {
    const names = Array.isArray(extracted) ? extracted : [extracted as string];
    const nodeBinding = getNodeBindingOrDefault(
      spec.slot as NodePropSlot,
      boundProp.ident,
      ctx.bindings,
    );
    const resolved = resolveNodeRefs(
      names,
      nodeBinding,
      ctx.snapshot,
      nodePageState,
      ctx.titleSanitization ?? DEFAULT_TITLE_SANITIZATION,
    );
    if (resolved.refs.length === 0) {
      return null;
    }
    if (resolved.createOps.length > 0) {
      nodePageCreateOps.push(...resolved.createOps);
    }
    return {
      propIdent: boundProp.ident,
      value: resolved.refs,
      mode: 'node-entity-ids',
      nodeRefs: resolved.refs,
      reset: true,
    };
  }

  const scalarStr = extracted as string;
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
      propIdent: boundProp.ident,
      value: ms,
      mode: 'scalar',
    };
  }

  return {
    propIdent: boundProp.ident,
    value: scalarStr,
    mode: 'scalar',
  };
}

function isPropertyWriteEqualToCurrent(
  spec: PropSpec,
  write: PlannedPropertyWrite,
  rawCurrent: unknown,
): boolean {
  if (spec.type === 'node') {
    return areNodeRefsEqualToCurrent(write.nodeRefs ?? [], rawCurrent);
  }
  if (spec.type === 'datetime') {
    const currentMs = normalizeCurrentDateTimeValue(rawCurrent);
    return currentMs !== null && currentMs === write.value;
  }
  if (spec.type === 'date') {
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
  readonly nodePageState: NodePageBatchState;
  readonly nodePageCreateOps: CreateNodePageOp[];
  readonly warnings: SyncWarning[];
}): { readonly writes: PlannedPropertyWrite[]; readonly removals: string[] } {
  const writes: PlannedPropertyWrite[] = [];
  const writtenIdents = new Set<string>();
  const removalCandidates: string[] = [];

  for (const spec of params.specs) {
    const boundProp = params.ctx.bindings.props[spec.slot];
    if (!boundProp.enabled) {
      continue;
    }
    const extracted = params.extractValue(spec);
    const currentVal = params.existingPublicProps.get(boundProp.ident);

    if (isExtractedValueNonEmpty(extracted)) {
      if (params.isRebindOnly) {
        if (hasExistingPropValue(currentVal, spec.type)) {
          continue;
        }
        const write = buildPropertyWrite(
          spec,
          extracted,
          params.ctx,
          params.nodePageState,
          params.nodePageCreateOps,
          params.warnings,
        );
        if (write !== null) {
          writes.push(write);
          writtenIdents.add(write.propIdent);
        }
      } else {
        const write = buildPropertyWrite(
          spec,
          extracted,
          params.ctx,
          params.nodePageState,
          params.nodePageCreateOps,
          params.warnings,
        );
        if (write !== null && !isPropertyWriteEqualToCurrent(spec, write, currentVal)) {
          writes.push(write);
          writtenIdents.add(write.propIdent);
        }
      }
    } else if (!params.isRebindOnly) {
      const wasNonEmpty = (params.prevMask & (1 << spec.bitIndex)) !== 0;
      if (
        wasNonEmpty &&
        params.existingSourceAnchors.length === 1 &&
        params.existingPublicProps.has(boundProp.ident)
      ) {
        removalCandidates.push(boundProp.ident);
      }
    }
  }

  const removals: string[] = [];
  const seenRemovals = new Set<string>();
  for (const ident of removalCandidates) {
    if (!writtenIdents.has(ident) && !seenRemovals.has(ident)) {
      seenRemovals.add(ident);
      removals.push(ident);
    }
  }

  return { writes, removals };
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

export async function reconcileDocument(
  bundle: RemoteDocBundle,
  ctx: ReconcileContext,
  sharedState?: ReconcileSharedState,
): Promise<DocumentMutationPlan> {
  const state = sharedState ?? createReconcileSharedState();
  const { doc } = bundle;
  const { sourceId } = doc;
  const docAnchor = makeAnchorKey(sourceId, 'doc', doc.remoteDocId);

  const nodePageCreateOps: CreateNodePageOp[] = [];
  const docOps: MutationOp[] = [];
  const warnings: SyncWarning[] = [];

  const existingPage = ctx.snapshot.pagesBySourceAnchor.get(docAnchor);
  const enabledProps = getPropEnablementFromBindings(ctx.bindings);
  const activeDocSpecs = getEnabledPropSpecs(enabledProps, 'doc');
  const desiredDocFp = computeDocFingerprint(doc, enabledProps);
  const refTagIdent = ctx.bindings.tags.reference.enabled ? ctx.bindings.tags.reference.ident : null;

  let refPageRef: EntityRef;
  let targetPage: PlannedTargetPage;

  if (!existingPage) {
    const customUuid = await generateDeterministicUuidV5(docAnchor);
    const propertyWrites: PlannedPropertyWrite[] = [];
    for (const spec of activeDocSpecs) {
      const write = buildPropertyWrite(
        spec,
        spec.extract(doc),
        ctx,
        state.nodePageState,
        nodePageCreateOps,
        warnings,
      );
      if (write !== null) {
        propertyWrites.push(write);
      }
    }
    for (const nodeOp of nodePageCreateOps) {
      state.batchReservedLowerTitles.add(nodeOp.title.toLowerCase());
    }
    const resolvedTitle = resolveNewReferencePageTitle(
      doc.title,
      doc.remoteDocId,
      ctx.snapshot.pagesByLowerTitle,
      state.batchReservedLowerTitles,
      ctx.titleSanitization ?? DEFAULT_TITLE_SANITIZATION,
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
      let hasMissingProp = false;
      for (const spec of activeDocSpecs) {
        if (!isExtractedValueNonEmpty(spec.extract(doc))) {
          continue;
        }
        const boundProp = ctx.bindings.props[spec.slot];
        if (!boundProp.enabled) {
          continue;
        }
        if (!hasExistingPropValue(existingPage.publicProps.get(boundProp.ident), spec.type)) {
          hasMissingProp = true;
          break;
        }
      }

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
            extractValue: (spec) => (spec.entityKind === 'doc' ? spec.extract(doc) : null),
            existingPublicProps: existingPage.publicProps,
            existingSourceAnchors: existingPage.sourceAnchors,
            prevMask: 0,
            isRebindOnly: true,
            ctx,
            nodePageState: state.nodePageState,
            nodePageCreateOps,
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
        extractValue: (spec) => (spec.entityKind === 'doc' ? spec.extract(doc) : null),
        existingPublicProps: existingPage.publicProps,
        existingSourceAnchors: existingPage.sourceAnchors,
        prevMask,
        isRebindOnly: false,
        ctx,
        nodePageState: state.nodePageState,
        nodePageCreateOps,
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

  const pendingNewDocNotes: PlannedBlockNode[] = [];
  const docNoteTagIdent = ctx.bindings.tags.documentNote.enabled
    ? ctx.bindings.tags.documentNote.ident
    : null;
  const processedDocNoteIds = new Set<string>();

  for (const note of bundle.documentNotes) {
    processedDocNoteIds.add(note.remoteNoteId);
    const noteAnchor = makeAnchorKey(note.sourceId, 'doc-note', note.remoteNoteId);
    const existingNote = ctx.snapshot.managedBlocksBySourceAnchor.get(noteAnchor);
    if (existingNote) {
      reconcileExistingTextBlock(existingNote, note.text, docNoteTagIdent, docOps);
    } else if (note.text.trim().length > 0) {
      pendingNewDocNotes.push({
        tempId: `block:${noteAnchor}`,
        customUuid: await generateDeterministicUuidV5(noteAnchor),
        title: escapeBlockContent(note.text),
        sourceAnchor: noteAnchor,
        containerRole: null,
        tagIdents: docNoteTagIdent !== null ? [docNoteTagIdent] : [],
        propertyWrites: [],
        syncFingerprint: computeTextBlockFingerprint(note.text),
        children: [],
      });
    }
  }

  if (!processedDocNoteIds.has(doc.remoteDocId)) {
    const fallbackNoteAnchor = makeAnchorKey(sourceId, 'doc-note', doc.remoteDocId);
    const existingFallbackNote = ctx.snapshot.managedBlocksBySourceAnchor.get(fallbackNoteAnchor);
    if (existingFallbackNote) {
      reconcileExistingTextBlock(existingFallbackNote, '', docNoteTagIdent, docOps);
    }
  }

  const pendingNewHighlights: PlannedBlockNode[] = [];
  const activeHlSpecs = getEnabledPropSpecs(enabledProps, 'highlight');
  const hlTagIdent = ctx.bindings.tags.highlight.enabled ? ctx.bindings.tags.highlight.ident : null;

  for (const hl of bundle.highlights) {
    const hlAnchor = makeAnchorKey(hl.sourceId, 'highlight', hl.remoteHighlightId);
    const hlNoteAnchor = makeAnchorKey(hl.sourceId, 'highlight-note', hl.remoteHighlightId);
    const existingHl = ctx.snapshot.managedBlocksBySourceAnchor.get(hlAnchor);
    const existingHlNote = ctx.snapshot.managedBlocksBySourceAnchor.get(hlNoteAnchor);
    const desiredHlFp = computeHighlightFingerprint(hl, enabledProps);

    if (existingHl) {
      const hlRef: EntityRef = {
        kind: 'existing',
        entityId: existingHl.entityId,
        uuid: existingHl.uuid,
      };
      const needsHlTag = hlTagIdent !== null && !existingHl.tagIdents.includes(hlTagIdent);
      const fpMatches = existingHl.syncFingerprint === desiredHlFp;

      if (fpMatches) {
        let hasMissingProp = false;
        for (const spec of activeHlSpecs) {
          if (!isExtractedValueNonEmpty(spec.extract(hl))) {
            continue;
          }
          const boundProp = ctx.bindings.props[spec.slot];
          if (!boundProp.enabled) {
            continue;
          }
          if (!hasExistingPropValue(existingHl.publicProps.get(boundProp.ident), spec.type)) {
            hasMissingProp = true;
            break;
          }
        }

        if (needsHlTag || hasMissingProp) {
          if (needsHlTag && hlTagIdent !== null) {
            docOps.push({
              kind: 'add-tags',
              target: hlRef,
              tagIdents: [hlTagIdent],
            });
          }
          if (hasMissingProp) {
            const { writes } = reconcileExistingProps({
              specs: activeHlSpecs,
              extractValue: (spec) => (spec.entityKind === 'highlight' ? spec.extract(hl) : null),
              existingPublicProps: existingHl.publicProps,
              existingSourceAnchors: existingHl.sourceAnchors,
              prevMask: 0,
              isRebindOnly: true,
              ctx,
              nodePageState: state.nodePageState,
              nodePageCreateOps,
              warnings,
            });
            if (writes.length > 0) {
              docOps.push({
                kind: 'upsert-properties',
                target: hlRef,
                writes,
              });
            }
          }
        }
      } else {
        const prevMask = parseSingleFingerprint(existingHl.syncFingerprint)?.nonEmptyMask ?? 0;
        if (needsHlTag && hlTagIdent !== null) {
          docOps.push({
            kind: 'add-tags',
            target: hlRef,
            tagIdents: [hlTagIdent],
          });
        }
        const escapedHlTitle = escapeBlockContent(hl.text);
        if (existingHl.title !== escapedHlTitle) {
          docOps.push({
            kind: 'update-block-title',
            target: hlRef,
            title: escapedHlTitle,
          });
        }
        const { writes, removals } = reconcileExistingProps({
          specs: activeHlSpecs,
          extractValue: (spec) => (spec.entityKind === 'highlight' ? spec.extract(hl) : null),
          existingPublicProps: existingHl.publicProps,
          existingSourceAnchors: existingHl.sourceAnchors,
          prevMask,
          isRebindOnly: false,
          ctx,
          nodePageState: state.nodePageState,
          nodePageCreateOps,
          warnings,
        });
        if (writes.length > 0) {
          docOps.push({
            kind: 'upsert-properties',
            target: hlRef,
            writes,
          });
        }
        if (removals.length > 0) {
          docOps.push({
            kind: 'remove-properties',
            target: hlRef,
            propIdents: removals,
          });
        }
        docOps.push({
          kind: 'commit-fingerprint',
          target: hlRef,
          fingerprint: desiredHlFp,
        });
      }

      if (existingHlNote) {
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
      const hlPropWrites: PlannedPropertyWrite[] = [];
      for (const spec of activeHlSpecs) {
        const write = buildPropertyWrite(
          spec,
          spec.extract(hl),
          ctx,
          state.nodePageState,
          nodePageCreateOps,
          warnings,
        );
        if (write !== null) {
          hlPropWrites.push(write);
        }
      }

      const children: PlannedBlockNode[] = [];
      if (existingHlNote) {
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
  for (const nodeOp of nodePageCreateOps) {
    state.batchReservedLowerTitles.add(nodeOp.title.toLowerCase());
    if (!seenNodeCreateTempIds.has(nodeOp.tempId)) {
      seenNodeCreateTempIds.add(nodeOp.tempId);
      dedupedNodePageCreateOps.push(nodeOp);
    }
  }

  const ops: MutationOp[] =
    dedupedNodePageCreateOps.length > 0 ? [...dedupedNodePageCreateOps, ...docOps] : docOps;

  return {
    sourceId,
    remoteDocId: doc.remoteDocId,
    docAnchor,
    targetPage,
    isNoOp: ops.length === 0,
    ops,
    warnings,
  };
}
