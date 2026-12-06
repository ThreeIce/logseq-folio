import type { IBatchBlock, ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { INTERNAL_PROPS } from '../domain/schema-specs';
import type {
  DocumentMutationPlan,
  EntityRef,
  PlannedBlockNode,
  PlannedPropertyWrite,
  PropValueType,
  SourceId,
} from '../domain/types';
import {
  encodeDateTimeValue,
  extractEntityIds,
  type JournalDateResolver,
} from './codecs';

export const DEFAULT_BATCH_THRESHOLD = 10;

export interface ResolvedTempRef {
  readonly entityId: number;
  readonly uuid: string;
}

export interface MutationExecutionContext {
  readonly propTypesByIdent: ReadonlyMap<string, PropValueType | (string & {})>;
  readonly tagUuidByIdent: ReadonlyMap<string, string>;
  readonly journalDates: JournalDateResolver;
  readonly batchThreshold?: number;
  readonly existingPageUuids?: ReadonlySet<string>;
  readonly sharedTempRefs?: Map<string, ResolvedTempRef>;
}

export interface MutationExecutionResult {
  readonly sourceId: SourceId;
  readonly remoteDocId: string;
  readonly isNoOp: boolean;
  readonly writeCalls: number;
  readonly createdPages: number;
  readonly updatedPages: number;
  readonly createdBlocks: number;
  readonly updatedBlocks: number;
  readonly resolvedTempRefs: ReadonlyMap<string, ResolvedTempRef>;
}

interface MutableExecutionCounters {
  writeCalls: number;
  createdPages: number;
  createdBlocks: number;
  readonly updatedPageUuids: Set<string>;
  readonly updatedBlockUuids: Set<string>;
}

function resolveEntityRef(
  ref: EntityRef,
  tempRefs: ReadonlyMap<string, ResolvedTempRef>,
): ResolvedTempRef {
  if (ref.kind === 'existing') {
    return { entityId: ref.entityId, uuid: ref.uuid };
  }
  const resolved = tempRefs.get(ref.tempId);
  if (!resolved) {
    throw new Error(`Unresolved temporary entity reference: "${ref.tempId}"`);
  }
  return resolved;
}

function toBatchBlocks(nodes: readonly PlannedBlockNode[]): IBatchBlock[] {
  return nodes.map((node) => {
    const batch: IBatchBlock = { content: node.title };
    if (node.children.length > 0) {
      batch.children = toBatchBlocks(node.children);
    }
    return batch;
  });
}

function flattenPreorder(nodes: readonly PlannedBlockNode[]): PlannedBlockNode[] {
  const flat: PlannedBlockNode[] = [];
  const visit = (list: readonly PlannedBlockNode[]): void => {
    for (const node of list) {
      flat.push(node);
      if (node.children.length > 0) {
        visit(node.children);
      }
    }
  };
  visit(nodes);
  return flat;
}

async function applyAddTags(
  sdk: ILSPluginUser,
  targetUuid: string,
  tagIdents: readonly string[],
  ctx: MutationExecutionContext,
  counters: MutableExecutionCounters,
): Promise<void> {
  for (const tagIdent of tagIdents) {
    const tagId = ctx.tagUuidByIdent.get(tagIdent) ?? tagIdent;
    await sdk.Editor.addBlockTag(targetUuid, tagId);
    counters.writeCalls += 1;
  }
}

async function applyPropertyWrite(
  sdk: ILSPluginUser,
  targetUuid: string,
  write: PlannedPropertyWrite,
  ctx: MutationExecutionContext,
  tempRefs: ReadonlyMap<string, ResolvedTempRef>,
  counters: MutableExecutionCounters,
): Promise<void> {
  if (write.mode === 'node-entity-ids') {
    const entityIds = write.nodeRefs
      ? write.nodeRefs.map((ref) => resolveEntityRef(ref, tempRefs).entityId)
      : [...extractEntityIds(write.value)];
    await sdk.Editor.upsertBlockProperty(targetUuid, write.propIdent, entityIds, {
      entityId: true,
      reset: write.reset ?? true,
    });
    counters.writeCalls += 1;
    return;
  }

  const propType = ctx.propTypesByIdent.get(write.propIdent);

  if (propType === 'date') {
    if (typeof write.value === 'string') {
      const callsBefore = ctx.journalDates.sdkCalls;
      const resolved = await ctx.journalDates.resolve(write.value);
      counters.writeCalls += ctx.journalDates.sdkCalls - callsBefore;
      if (!resolved) {
        throw new Error(
          `Failed to resolve journal page for date "${write.value}" on property "${write.propIdent}"`,
        );
      }
      await sdk.Editor.upsertBlockProperty(targetUuid, write.propIdent, resolved.entityId, {
        entityId: true,
      });
      counters.writeCalls += 1;
      return;
    }
    if (typeof write.value === 'number' && Number.isInteger(write.value)) {
      await sdk.Editor.upsertBlockProperty(targetUuid, write.propIdent, write.value, {
        entityId: true,
      });
      counters.writeCalls += 1;
      return;
    }
    throw new Error(`Invalid date property value for "${write.propIdent}"`);
  }

  if (propType === 'datetime') {
    const epochMs =
      typeof write.value === 'number' && Number.isFinite(write.value)
        ? write.value
        : typeof write.value === 'string'
          ? encodeDateTimeValue(write.value)
          : null;
    if (epochMs === null) {
      throw new Error(`Invalid datetime property value for "${write.propIdent}"`);
    }
    await sdk.Editor.upsertBlockProperty(targetUuid, write.propIdent, epochMs);
    counters.writeCalls += 1;
    return;
  }

  await sdk.Editor.upsertBlockProperty(targetUuid, write.propIdent, write.value);
  counters.writeCalls += 1;
}

async function applyBlockIdentityProperties(
  sdk: ILSPluginUser,
  uuid: string,
  node: PlannedBlockNode,
  counters: MutableExecutionCounters,
): Promise<void> {
  if (node.sourceAnchor !== null) {
    await sdk.Editor.upsertBlockProperty(uuid, INTERNAL_PROPS.sourceAnchors.ident, [
      node.sourceAnchor,
    ]);
    counters.writeCalls += 1;
  }
  if (node.containerRole !== null) {
    await sdk.Editor.upsertBlockProperty(
      uuid,
      INTERNAL_PROPS.containerRole.ident,
      node.containerRole,
    );
    counters.writeCalls += 1;
  }
}

async function applyBlockContentMetadata(
  sdk: ILSPluginUser,
  uuid: string,
  node: PlannedBlockNode,
  ctx: MutationExecutionContext,
  tempRefs: ReadonlyMap<string, ResolvedTempRef>,
  counters: MutableExecutionCounters,
): Promise<void> {
  await applyAddTags(sdk, uuid, node.tagIdents, ctx, counters);
  for (const write of node.propertyWrites) {
    await applyPropertyWrite(sdk, uuid, write, ctx, tempRefs, counters);
  }
  if (node.syncFingerprint !== null) {
    await sdk.Editor.upsertBlockProperty(
      uuid,
      INTERNAL_PROPS.syncFingerprint.ident,
      node.syncFingerprint,
    );
    counters.writeCalls += 1;
  }
}

async function insertBlockNodes(
  sdk: ILSPluginUser,
  parentUuid: string,
  position: 'first' | 'last',
  nodes: readonly PlannedBlockNode[],
  ctx: MutationExecutionContext,
  tempRefs: Map<string, ResolvedTempRef>,
  counters: MutableExecutionCounters,
  batchThreshold: number,
): Promise<void> {
  if (nodes.length === 0) {
    return;
  }

  if (position === 'last' && nodes.length >= batchThreshold) {
    const batch = toBatchBlocks(nodes);
    const flatNodes = flattenPreorder(nodes);
    const createdEntities = await sdk.Editor.insertBatchBlock(parentUuid, batch, {
      sibling: false,
    });
    counters.writeCalls += 1;

    if (!createdEntities || createdEntities.length !== flatNodes.length) {
      throw new Error(
        `insertBatchBlock returned ${createdEntities?.length ?? 0} blocks, expected ${flatNodes.length}`,
      );
    }

    const pairs: Array<{ readonly planned: PlannedBlockNode; readonly uuid: string }> = [];
    for (let i = 0; i < flatNodes.length; i += 1) {
      const planned = flatNodes[i];
      const created = createdEntities[i];
      if (!planned || !created) {
        continue;
      }
      tempRefs.set(planned.tempId, { entityId: created.id, uuid: created.uuid });
      counters.createdBlocks += 1;
      pairs.push({ planned, uuid: created.uuid });
    }

    for (const { planned, uuid } of pairs) {
      await applyBlockIdentityProperties(sdk, uuid, planned, counters);
    }
    for (const { planned, uuid } of pairs) {
      await applyBlockContentMetadata(sdk, uuid, planned, ctx, tempRefs, counters);
    }
    return;
  }

  const orderedNodes = position === 'first' ? [...nodes].reverse() : nodes;
  for (const node of orderedNodes) {
    const created = await sdk.Editor.insertBlock(parentUuid, node.title, {
      customUUID: node.customUuid,
      sibling: false,
      before: position === 'first',
    });
    if (!created) {
      throw new Error(`insertBlock returned null for tempId "${node.tempId}"`);
    }
    counters.writeCalls += 1;
    counters.createdBlocks += 1;
    tempRefs.set(node.tempId, { entityId: created.id, uuid: created.uuid });

    await applyBlockIdentityProperties(sdk, created.uuid, node, counters);
    await applyBlockContentMetadata(sdk, created.uuid, node, ctx, tempRefs, counters);

    if (node.children.length > 0) {
      await insertBlockNodes(
        sdk,
        created.uuid,
        'last',
        node.children,
        ctx,
        tempRefs,
        counters,
        batchThreshold,
      );
    }
  }
}

function isKnownPageUuid(
  uuid: string,
  ctx: MutationExecutionContext,
  tempRefs: ReadonlyMap<string, ResolvedTempRef>,
): boolean {
  if (ctx.existingPageUuids?.has(uuid)) {
    return true;
  }
  for (const ref of tempRefs.values()) {
    if (ref.uuid === uuid) {
      return true;
    }
  }
  return false;
}

function recordExistingMutation(
  ref: EntityRef,
  kind: 'page' | 'block' | 'auto',
  ctx: MutationExecutionContext,
  counters: MutableExecutionCounters,
): void {
  if (ref.kind !== 'existing') {
    return;
  }
  if (kind === 'block') {
    counters.updatedBlockUuids.add(ref.uuid);
    return;
  }
  if (kind === 'page' || ctx.existingPageUuids?.has(ref.uuid)) {
    counters.updatedPageUuids.add(ref.uuid);
    return;
  }
  counters.updatedBlockUuids.add(ref.uuid);
}

export async function executeDocumentMutationPlan(
  sdk: ILSPluginUser,
  plan: DocumentMutationPlan,
  ctx: MutationExecutionContext,
): Promise<MutationExecutionResult> {
  const tempRefs = ctx.sharedTempRefs ?? new Map<string, ResolvedTempRef>();
  if (plan.isNoOp || plan.ops.length === 0) {
    return {
      sourceId: plan.sourceId,
      remoteDocId: plan.remoteDocId,
      isNoOp: true,
      writeCalls: 0,
      createdPages: 0,
      updatedPages: 0,
      createdBlocks: 0,
      updatedBlocks: 0,
      resolvedTempRefs: tempRefs,
    };
  }

  const batchThreshold = ctx.batchThreshold ?? DEFAULT_BATCH_THRESHOLD;
  const counters: MutableExecutionCounters = {
    writeCalls: 0,
    createdPages: 0,
    createdBlocks: 0,
    updatedPageUuids: new Set<string>(),
    updatedBlockUuids: new Set<string>(),
  };

  for (const op of plan.ops) {
    switch (op.kind) {
      case 'create-node-page': {
        if (tempRefs.has(op.tempId)) {
          break;
        }
        const page = await sdk.Editor.createPage(op.title, undefined, { redirect: false });
        if (!page) {
          throw new Error(`createPage returned null for node page "${op.title}"`);
        }
        counters.writeCalls += 1;
        counters.createdPages += 1;
        tempRefs.set(op.tempId, { entityId: page.id, uuid: page.uuid });
        if (op.tagIdent !== null) {
          await applyAddTags(sdk, page.uuid, [op.tagIdent], ctx, counters);
        }
        break;
      }

      case 'create-reference-page': {
        const page = await sdk.Editor.createPage(op.title, undefined, {
          customUUID: op.customUuid,
          redirect: false,
        });
        if (!page) {
          throw new Error(`createPage returned null for reference page "${op.title}"`);
        }
        counters.writeCalls += 1;
        if (isKnownPageUuid(page.uuid, ctx, tempRefs)) {
          throw new Error(
            `createPage for reference page "${op.title}" collided with existing page UUID "${page.uuid}"`,
          );
        }
        counters.createdPages += 1;
        tempRefs.set(op.tempId, { entityId: page.id, uuid: page.uuid });

        await sdk.Editor.upsertBlockProperty(page.uuid, INTERNAL_PROPS.sourceAnchors.ident, [
          op.sourceAnchor,
        ]);
        counters.writeCalls += 1;

        await applyAddTags(sdk, page.uuid, op.tagIdents, ctx, counters);

        for (const write of op.propertyWrites) {
          await applyPropertyWrite(sdk, page.uuid, write, ctx, tempRefs, counters);
        }

        await sdk.Editor.upsertBlockProperty(
          page.uuid,
          INTERNAL_PROPS.syncFingerprint.ident,
          op.syncFingerprint,
        );
        counters.writeCalls += 1;
        break;
      }

      case 'insert-block-tree': {
        const parent = resolveEntityRef(op.parent, tempRefs);
        await insertBlockNodes(
          sdk,
          parent.uuid,
          op.position,
          op.nodes,
          ctx,
          tempRefs,
          counters,
          batchThreshold,
        );
        break;
      }

      case 'add-tags': {
        const target = resolveEntityRef(op.target, tempRefs);
        await applyAddTags(sdk, target.uuid, op.tagIdents, ctx, counters);
        recordExistingMutation(op.target, 'auto', ctx, counters);
        break;
      }

      case 'upsert-properties': {
        const target = resolveEntityRef(op.target, tempRefs);
        for (const write of op.writes) {
          await applyPropertyWrite(sdk, target.uuid, write, ctx, tempRefs, counters);
        }
        recordExistingMutation(op.target, 'auto', ctx, counters);
        break;
      }

      case 'remove-properties': {
        const target = resolveEntityRef(op.target, tempRefs);
        for (const propIdent of op.propIdents) {
          await sdk.Editor.removeBlockProperty(target.uuid, propIdent);
          counters.writeCalls += 1;
        }
        recordExistingMutation(op.target, 'auto', ctx, counters);
        break;
      }

      case 'update-block-title': {
        const target = resolveEntityRef(op.target, tempRefs);
        await sdk.Editor.updateBlock(target.uuid, op.title);
        counters.writeCalls += 1;
        recordExistingMutation(op.target, 'block', ctx, counters);
        break;
      }

      case 'commit-fingerprint': {
        const target = resolveEntityRef(op.target, tempRefs);
        await sdk.Editor.upsertBlockProperty(
          target.uuid,
          INTERNAL_PROPS.syncFingerprint.ident,
          op.fingerprint,
        );
        counters.writeCalls += 1;
        recordExistingMutation(op.target, 'auto', ctx, counters);
        break;
      }
    }
  }

  return {
    sourceId: plan.sourceId,
    remoteDocId: plan.remoteDocId,
    isNoOp: false,
    writeCalls: counters.writeCalls,
    createdPages: counters.createdPages,
    updatedPages: counters.updatedPageUuids.size,
    createdBlocks: counters.createdBlocks,
    updatedBlocks: counters.updatedBlockUuids.size,
    resolvedTempRefs: tempRefs,
  };
}
