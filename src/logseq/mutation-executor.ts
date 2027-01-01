import type { IBatchBlock } from '@logseq/libs/dist/LSPlugin';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { redactError } from '../dev/redact';
import { INTERNAL_PROPS } from '../domain/schema-specs';
import type {
  DocumentMutationPlan,
  EntityRef,
  PlannedBlockNode,
  PlannedPropertyWrite,
  PlannedSourceBaselineUpdate,
  PropValueType,
  SourceId,
} from '../domain/types';
import { resolveAndSerializeSyncBaseline } from '../reconcile/multi-value-merge';
import {
  findExistingUuids,
  findRecycledPageLowerTitles,
  hasAnyPageTitleIncludingRecycled,
  isRecycledRecord,
} from './active-graph';
import {
  encodeDateTimeValue,
  extractEntityIds,
  type JournalDateResolver,
} from './codecs';
import { LogseqSdk } from './logseq-sdk';

export const DEFAULT_BATCH_THRESHOLD = 10;

const PREVIEW_MAX_CHARS = 160;

function truncatePreview(text: string): string {
  if (text.length <= PREVIEW_MAX_CHARS) {
    return text;
  }
  return `${text.slice(0, PREVIEW_MAX_CHARS - 1)}…`;
}

function previewValue(value: unknown): string {
  if (typeof value === 'string') {
    return truncatePreview(value);
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return String(value);
  }
  try {
    const serialized = JSON.stringify(value);
    return truncatePreview(serialized ?? String(value));
  } catch {
    return truncatePreview(String(value));
  }
}

export class MutationStepError extends Schema.TaggedError<MutationStepError>()(
  'MutationStepError',
  {
    step: Schema.String,
    detail: Schema.Record(Schema.String, Schema.Unknown),
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

function makeMutationStepError(
  step: string,
  detail: Record<string, unknown>,
  cause: unknown,
): MutationStepError {
  return new MutationStepError({
    step,
    detail,
    message: `[${step}] ${redactError(cause)}`,
    cause,
  });
}

function runWriteStep<T>(
  step: string,
  getDetail: () => Record<string, unknown>,
  fn: () => Promise<T>,
): Effect.Effect<T, MutationStepError> {
  return Effect.tryPromise({
    try: fn,
    catch: (error) =>
      error instanceof MutationStepError
        ? error
        : makeMutationStepError(step, getDetail(), error),
  });
}

export interface ResolvedTempRef {
  readonly entityId: number;
  readonly uuid: string;
  readonly title?: string;
  readonly alreadyKnown?: boolean;
  readonly appliedTagIdents?: ReadonlySet<string>;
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

function resolveEntityRefEffect(
  step: string,
  ref: EntityRef,
  tempRefs: ReadonlyMap<string, ResolvedTempRef>,
): Effect.Effect<ResolvedTempRef, MutationStepError> {
  if (ref.kind === 'existing') {
    return Effect.succeed({ entityId: ref.entityId, uuid: ref.uuid });
  }
  const resolved = tempRefs.get(ref.tempId);
  if (!resolved) {
    return Effect.fail(
      makeMutationStepError(
        step,
        { tempId: ref.tempId },
        new Error(`Unresolved temporary entity reference: "${ref.tempId}"`),
      ),
    );
  }
  return Effect.succeed(resolved);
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

function applyAddTags(
  targetUuid: string,
  tagIdents: readonly string[],
  ctx: MutationExecutionContext,
  counters: MutableExecutionCounters,
): Effect.Effect<void, MutationStepError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const seen = new Set<string>();
    for (const tagIdent of tagIdents) {
      if (tagIdent.length === 0 || seen.has(tagIdent)) {
        continue;
      }
      seen.add(tagIdent);
      const tagId = ctx.tagUuidByIdent.get(tagIdent) ?? tagIdent;
      yield* runWriteStep(
        `add-tag(${tagIdent})`,
        () => ({ targetUuid, tagIdent, tagId }),
        () => sdk.Editor.addBlockTag(targetUuid, tagId),
      );
      counters.writeCalls += 1;
    }
  });
}

function applyPropertyWrite(
  targetUuid: string,
  write: PlannedPropertyWrite,
  ctx: MutationExecutionContext,
  tempRefs: ReadonlyMap<string, ResolvedTempRef>,
  counters: MutableExecutionCounters,
): Effect.Effect<void, MutationStepError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;

    if (write.mode === 'node-entity-ids') {
      let previewTarget: unknown = write.nodeRefs ?? write.value;
      yield* runWriteStep(
        `upsert-property(${write.propIdent})`,
        () => ({
          targetUuid,
          propIdent: write.propIdent,
          mode: write.mode,
          valuePreview: previewValue(previewTarget),
        }),
        async () => {
          const rawEntityIds = write.nodeRefs
            ? write.nodeRefs.map((ref) => resolveEntityRef(ref, tempRefs).entityId)
            : [...extractEntityIds(write.value)];
          const seenIds = new Set<number>();
          const entityIds: number[] = [];
          for (const id of rawEntityIds) {
            if (!seenIds.has(id)) {
              seenIds.add(id);
              entityIds.push(id);
            }
          }
          previewTarget = entityIds;
          await sdk.Editor.upsertBlockProperty(targetUuid, write.propIdent, entityIds, {
            entityId: true,
            reset: write.reset ?? true,
          });
        },
      );
      counters.writeCalls += 1;
      return;
    }

    const propType = ctx.propTypesByIdent.get(write.propIdent);
    const propDetail = (effectiveValue: unknown = write.value) => () => ({
      targetUuid,
      propIdent: write.propIdent,
      ...(propType !== undefined ? { propType } : {}),
      valuePreview: previewValue(effectiveValue),
    });

    if (propType === 'date') {
      if (typeof write.value === 'string') {
        const dateStr = write.value;
        const callsBefore = ctx.journalDates.sdkCalls;
        const page = yield* ctx.journalDates
          .resolve(dateStr)
          .pipe(
            Effect.mapError((err) =>
              makeMutationStepError(
                `upsert-property(${write.propIdent})`,
                propDetail(dateStr)(),
                err.cause,
              ),
            ),
          );
        counters.writeCalls += ctx.journalDates.sdkCalls - callsBefore;
        if (!page) {
          return yield* Effect.fail(
            makeMutationStepError(
              `upsert-property(${write.propIdent})`,
              propDetail(dateStr)(),
              new Error(
                `Failed to resolve journal page for date "${dateStr}" on property "${write.propIdent}"`,
              ),
            ),
          );
        }
        yield* runWriteStep(
          `upsert-property(${write.propIdent})`,
          propDetail(page.entityId),
          () =>
            sdk.Editor.upsertBlockProperty(targetUuid, write.propIdent, page.entityId, {
              entityId: true,
            }),
        );
        counters.writeCalls += 1;
        return;
      }
      if (typeof write.value === 'number' && Number.isInteger(write.value)) {
        yield* runWriteStep(
          `upsert-property(${write.propIdent})`,
          propDetail(),
          () =>
            sdk.Editor.upsertBlockProperty(targetUuid, write.propIdent, write.value, {
              entityId: true,
            }),
        );
        counters.writeCalls += 1;
        return;
      }
      return yield* Effect.fail(
        makeMutationStepError(
          `upsert-property(${write.propIdent})`,
          propDetail()(),
          new Error(`Invalid date property value for "${write.propIdent}"`),
        ),
      );
    }

    if (propType === 'datetime') {
      const epochMs =
        typeof write.value === 'number' && Number.isFinite(write.value)
          ? write.value
          : typeof write.value === 'string'
            ? encodeDateTimeValue(write.value)
            : null;
      if (epochMs === null) {
        return yield* Effect.fail(
          makeMutationStepError(
            `upsert-property(${write.propIdent})`,
            propDetail()(),
            new Error(`Invalid datetime property value for "${write.propIdent}"`),
          ),
        );
      }
      yield* runWriteStep(
        `upsert-property(${write.propIdent})`,
        propDetail(epochMs),
        () => sdk.Editor.upsertBlockProperty(targetUuid, write.propIdent, epochMs),
      );
      counters.writeCalls += 1;
      return;
    }

    yield* runWriteStep(
      `upsert-property(${write.propIdent})`,
      propDetail(),
      () =>
        write.reset === true
          ? sdk.Editor.upsertBlockProperty(targetUuid, write.propIdent, write.value, {
              reset: true,
            })
          : sdk.Editor.upsertBlockProperty(targetUuid, write.propIdent, write.value),
    );
    counters.writeCalls += 1;
  });
}

function applySyncBaseline(
  targetUuid: string,
  update: PlannedSourceBaselineUpdate,
  tempRefs: ReadonlyMap<string, ResolvedTempRef>,
  counters: MutableExecutionCounters,
): Effect.Effect<void, MutationStepError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const resolved = yield* Effect.try({
      try: () =>
        resolveAndSerializeSyncBaseline(update, (ref) => resolveEntityRef(ref, tempRefs).uuid),
      catch: (error) =>
        makeMutationStepError(
          'commit-sync-baseline',
          { targetUuid, sourceId: update.sourceId },
          error,
        ),
    });

    if (!resolved.changed) {
      return;
    }

    if (resolved.serialized === null) {
      yield* runWriteStep(
        'commit-sync-baseline',
        () => ({
          targetUuid,
          propIdent: INTERNAL_PROPS.syncBaseline.ident,
          action: 'remove',
        }),
        () => sdk.Editor.removeBlockProperty(targetUuid, INTERNAL_PROPS.syncBaseline.ident),
      );
      counters.writeCalls += 1;
      return;
    }

    yield* runWriteStep(
      'commit-sync-baseline',
      () => ({
        targetUuid,
        propIdent: INTERNAL_PROPS.syncBaseline.ident,
        valuePreview: previewValue(resolved.serialized),
      }),
      () =>
        sdk.Editor.upsertBlockProperty(
          targetUuid,
          INTERNAL_PROPS.syncBaseline.ident,
          resolved.serialized,
        ),
    );
    counters.writeCalls += 1;
  });
}

function applyBlockIdentityProperties(
  uuid: string,
  node: PlannedBlockNode,
  counters: MutableExecutionCounters,
): Effect.Effect<void, MutationStepError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    if (node.sourceAnchor !== null) {
      yield* runWriteStep(
        `upsert-property(${INTERNAL_PROPS.sourceAnchors.ident})`,
        () => ({
          targetUuid: uuid,
          propIdent: INTERNAL_PROPS.sourceAnchors.ident,
          anchor: node.sourceAnchor,
          valuePreview: previewValue([node.sourceAnchor]),
        }),
        () =>
          sdk.Editor.upsertBlockProperty(uuid, INTERNAL_PROPS.sourceAnchors.ident, [
            node.sourceAnchor,
          ]),
      );
      counters.writeCalls += 1;
    }
    if (node.containerRole !== null) {
      yield* runWriteStep(
        `upsert-property(${INTERNAL_PROPS.containerRole.ident})`,
        () => ({
          targetUuid: uuid,
          propIdent: INTERNAL_PROPS.containerRole.ident,
          anchor: node.sourceAnchor ?? node.tempId,
          valuePreview: previewValue(node.containerRole),
        }),
        () =>
          sdk.Editor.upsertBlockProperty(
            uuid,
            INTERNAL_PROPS.containerRole.ident,
            node.containerRole,
          ),
      );
      counters.writeCalls += 1;
    }
  });
}

function applyBlockContentMetadata(
  uuid: string,
  node: PlannedBlockNode,
  ctx: MutationExecutionContext,
  tempRefs: ReadonlyMap<string, ResolvedTempRef>,
  counters: MutableExecutionCounters,
): Effect.Effect<void, MutationStepError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    yield* applyAddTags(uuid, node.tagIdents, ctx, counters);
    for (const write of node.propertyWrites) {
      yield* applyPropertyWrite(uuid, write, ctx, tempRefs, counters);
    }
    if (node.syncBaseline) {
      yield* applySyncBaseline(uuid, node.syncBaseline, tempRefs, counters);
    }
    if (node.syncFingerprint !== null) {
      yield* runWriteStep(
        'commit-fingerprint',
        () => ({
          targetUuid: uuid,
          propIdent: INTERNAL_PROPS.syncFingerprint.ident,
          anchor: node.sourceAnchor ?? node.tempId,
          valuePreview: previewValue(node.syncFingerprint),
        }),
        () =>
          sdk.Editor.upsertBlockProperty(
            uuid,
            INTERNAL_PROPS.syncFingerprint.ident,
            node.syncFingerprint,
          ),
      );
      counters.writeCalls += 1;
    }
  });
}

function collectPlannedCustomUuids(plan: DocumentMutationPlan): readonly string[] {
  const uuids: string[] = [];
  const seen = new Set<string>();
  const record = (raw: string | undefined): void => {
    if (!raw) {
      return;
    }
    const key = raw.trim().toLowerCase();
    if (key.length > 0 && !seen.has(key)) {
      seen.add(key);
      uuids.push(raw);
    }
  };
  const visitNodes = (nodes: readonly PlannedBlockNode[]): void => {
    for (const node of nodes) {
      record(node.customUuid);
      if (node.children.length > 0) {
        visitNodes(node.children);
      }
    }
  };
  for (const op of plan.ops) {
    if (op.kind === 'create-reference-page') {
      record(op.customUuid);
    } else if (op.kind === 'insert-block-tree') {
      visitNodes(op.nodes);
    }
  }
  return uuids;
}

function insertBlockNodes(
  parentUuid: string,
  position: 'first' | 'last',
  nodes: readonly PlannedBlockNode[],
  ctx: MutationExecutionContext,
  tempRefs: Map<string, ResolvedTempRef>,
  counters: MutableExecutionCounters,
  batchThreshold: number,
  collidingUuids: ReadonlySet<string>,
): Effect.Effect<void, MutationStepError, LogseqSdk> {
  return Effect.gen(function* () {
    if (nodes.length === 0) {
      return;
    }

    const sdk = yield* LogseqSdk;

    if (position === 'last' && nodes.length >= batchThreshold) {
      const batch = toBatchBlocks(nodes);
      const flatNodes = flattenPreorder(nodes);
      const createdEntities = yield* runWriteStep(
        `insert-batch-block(${flatNodes.length} nodes)`,
        () => ({
          parentUuid,
          nodeCount: flatNodes.length,
          nodes: flatNodes.map((n) => ({
            anchor: n.sourceAnchor ?? n.tempId,
            titlePreview: truncatePreview(n.title),
          })),
        }),
        async () => {
          const entities = await sdk.Editor.insertBatchBlock(parentUuid, batch, {
            sibling: false,
          });
          if (!entities || entities.length !== flatNodes.length) {
            throw new Error(
              `insertBatchBlock returned ${entities?.length ?? 0} blocks, expected ${flatNodes.length}`,
            );
          }
          return entities;
        },
      );
      counters.writeCalls += 1;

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
        yield* applyBlockIdentityProperties(uuid, planned, counters);
      }
      for (const { planned, uuid } of pairs) {
        yield* applyBlockContentMetadata(uuid, planned, ctx, tempRefs, counters);
      }
      return;
    }

    const orderedNodes = position === 'first' ? [...nodes].reverse() : nodes;
    for (const node of orderedNodes) {
      const anchor = node.sourceAnchor ?? node.containerRole ?? node.tempId;
      const created = yield* runWriteStep(
        `insert-block(${anchor})`,
        () => ({
          parentUuid,
          anchor,
          tempId: node.tempId,
          position,
          titlePreview: truncatePreview(node.title),
        }),
        async () => {
          const omitCustomUuid =
            node.customUuid.length === 0 || collidingUuids.has(node.customUuid.toLowerCase());
          const entity = await sdk.Editor.insertBlock(
            parentUuid,
            node.title,
            omitCustomUuid
              ? { sibling: false, before: position === 'first' }
              : { customUUID: node.customUuid, sibling: false, before: position === 'first' },
          );
          if (!entity) {
            throw new Error(`insertBlock returned null for tempId "${node.tempId}"`);
          }
          return entity;
        },
      );
      counters.writeCalls += 1;
      counters.createdBlocks += 1;
      tempRefs.set(node.tempId, { entityId: created.id, uuid: created.uuid });

      yield* applyBlockIdentityProperties(created.uuid, node, counters);
      yield* applyBlockContentMetadata(created.uuid, node, ctx, tempRefs, counters);

      if (node.children.length > 0) {
        yield* insertBlockNodes(
          created.uuid,
          'last',
          node.children,
          ctx,
          tempRefs,
          counters,
          batchThreshold,
          collidingUuids,
        );
      }
    }
  });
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

function collectPlannedCreateTitles(
  plan: DocumentMutationPlan,
  tempRefs: ReadonlyMap<string, ResolvedTempRef>,
): readonly string[] {
  const titles: string[] = [];
  for (const op of plan.ops) {
    if (op.kind === 'create-reference-page') {
      titles.push(op.title);
    } else if (op.kind === 'create-node-page' && !tempRefs.has(op.tempId)) {
      titles.push(op.title);
    }
  }
  return titles;
}

function resolveNonRecycledPageTitle(
  baseTitle: string,
  suffixHint: string,
  recycledLowerTitles: ReadonlySet<string>,
): Effect.Effect<string, MutationStepError, LogseqSdk> {
  return Effect.gen(function* () {
    const baseLower = baseTitle.trim().toLowerCase();
    if (!recycledLowerTitles.has(baseLower)) {
      return baseTitle;
    }

    const sdk = yield* LogseqSdk;
    const canCheckTitle = typeof sdk.Editor?.getPage === 'function';
    const isOccupied = (candidate: string) =>
      Effect.gen(function* () {
        if (recycledLowerTitles.has(candidate.trim().toLowerCase())) {
          return true;
        }
        if (!canCheckTitle) {
          return false;
        }
        return yield* hasAnyPageTitleIncludingRecycled(candidate).pipe(
          Effect.mapError((err) =>
            makeMutationStepError(
              'check-recycled-page-title',
              { titlePreview: truncatePreview(candidate) },
              err.cause,
            ),
          ),
        );
      });

    const sanitizedHint = suffixHint.replace(/[\\/#[\]\r\n\t]+/g, '').trim();
    if (sanitizedHint.length > 0) {
      const primary = `${baseTitle} (${sanitizedHint})`;
      if (!(yield* isOccupied(primary))) {
        return primary;
      }
      for (let attempt = 2; attempt <= 200; attempt += 1) {
        const candidate = `${baseTitle} (${sanitizedHint}-${attempt})`;
        if (!(yield* isOccupied(candidate))) {
          return candidate;
        }
      }
    } else {
      for (let attempt = 2; attempt <= 200; attempt += 1) {
        const candidate = `${baseTitle} (${attempt})`;
        if (!(yield* isOccupied(candidate))) {
          return candidate;
        }
      }
    }

    return yield* Effect.fail(
      makeMutationStepError(
        'check-recycled-page-title',
        { titlePreview: truncatePreview(baseTitle) },
        new Error(`Unable to find a non-recycled page title for "${baseTitle}"`),
      ),
    );
  });
}

export function executeDocumentMutationPlan(
  plan: DocumentMutationPlan,
  ctx: MutationExecutionContext,
): Effect.Effect<MutationExecutionResult, MutationStepError, LogseqSdk> {
  return Effect.gen(function* () {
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

    const sdk = yield* LogseqSdk;
    const batchThreshold = ctx.batchThreshold ?? DEFAULT_BATCH_THRESHOLD;
    const plannedUuids = collectPlannedCustomUuids(plan);
    const collidingUuids =
      plannedUuids.length > 0
        ? yield* findExistingUuids(plannedUuids).pipe(
            Effect.mapError((err) =>
              makeMutationStepError(
                'check-existing-uuids',
                { count: plannedUuids.length },
                err.cause,
              ),
            ),
          )
        : new Set<string>();
    const plannedCreateTitles = collectPlannedCreateTitles(plan, tempRefs);
    const recycledLowerTitles =
      plannedCreateTitles.length > 0
        ? yield* findRecycledPageLowerTitles(plannedCreateTitles).pipe(
            Effect.mapError((err) =>
              makeMutationStepError(
                'check-recycled-page-titles',
                { count: plannedCreateTitles.length },
                err.cause,
              ),
            ),
          )
        : new Set<string>();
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
          const targetTitle = yield* resolveNonRecycledPageTitle(
            op.title,
            '',
            recycledLowerTitles,
          );
          const page = yield* runWriteStep(
            'create-node-page',
            () => ({
              tempId: op.tempId,
              titlePreview: truncatePreview(targetTitle),
              tagIdents: op.tagIdents,
            }),
            async () => {
              const created = await sdk.Editor.createPage(targetTitle, undefined, {
                redirect: false,
              });
              if (!created) {
                throw new Error(`createPage returned null for node page "${targetTitle}"`);
              }
              if (isRecycledRecord(created)) {
                throw new Error(
                  `createPage returned a recycled page for node page "${targetTitle}"`,
                );
              }
              return created;
            },
          );
          counters.writeCalls += 1;
          const alreadyKnown = isKnownPageUuid(page.uuid, ctx, tempRefs);
          const appliedTagIdents = new Set<string>();
          tempRefs.set(op.tempId, {
            entityId: page.id,
            uuid: page.uuid,
            alreadyKnown,
            ...(alreadyKnown ? {} : { appliedTagIdents }),
          });
          if (!alreadyKnown) {
            counters.createdPages += 1;
            if (op.tagIdents.length > 0) {
              yield* applyAddTags(page.uuid, op.tagIdents, ctx, counters);
              for (const tagIdent of op.tagIdents) {
                appliedTagIdents.add(tagIdent);
              }
            }
          }
          break;
        }

        case 'create-reference-page': {
          const targetTitle = yield* resolveNonRecycledPageTitle(
            op.title,
            plan.remoteDocId.slice(-6) || 'ref',
            recycledLowerTitles,
          );
          const page = yield* runWriteStep(
            'create-reference-page',
            () => ({
              tempId: op.tempId,
              anchor: op.sourceAnchor,
              titlePreview: truncatePreview(targetTitle),
            }),
            async () => {
              const omitCustomUuid =
                op.customUuid.length === 0 || collidingUuids.has(op.customUuid.toLowerCase());
              const created = await sdk.Editor.createPage(
                targetTitle,
                undefined,
                omitCustomUuid
                  ? { redirect: false }
                  : { customUUID: op.customUuid, redirect: false },
              );
              if (!created) {
                throw new Error(`createPage returned null for reference page "${targetTitle}"`);
              }
              if (isRecycledRecord(created)) {
                throw new Error(
                  `createPage returned a recycled page for reference page "${targetTitle}"`,
                );
              }
              return created;
            },
          );
          counters.writeCalls += 1;
          if (isKnownPageUuid(page.uuid, ctx, tempRefs)) {
            return yield* Effect.fail(
              makeMutationStepError(
                'create-reference-page',
                {
                  tempId: op.tempId,
                  anchor: op.sourceAnchor,
                  titlePreview: truncatePreview(targetTitle),
                  collidedUuid: page.uuid,
                },
                new Error(
                  `createPage for reference page "${targetTitle}" collided with existing page UUID "${page.uuid}"`,
                ),
              ),
            );
          }
          counters.createdPages += 1;
          tempRefs.set(op.tempId, { entityId: page.id, uuid: page.uuid, title: targetTitle });

          yield* runWriteStep(
            `upsert-property(${INTERNAL_PROPS.sourceAnchors.ident})`,
            () => ({
              targetUuid: page.uuid,
              propIdent: INTERNAL_PROPS.sourceAnchors.ident,
              anchor: op.sourceAnchor,
              valuePreview: previewValue([op.sourceAnchor]),
            }),
            () =>
              sdk.Editor.upsertBlockProperty(page.uuid, INTERNAL_PROPS.sourceAnchors.ident, [
                op.sourceAnchor,
              ]),
          );
          counters.writeCalls += 1;

          yield* applyAddTags(page.uuid, op.tagIdents, ctx, counters);

          for (const write of op.propertyWrites) {
            yield* applyPropertyWrite(page.uuid, write, ctx, tempRefs, counters);
          }

          if (op.syncBaseline) {
            yield* applySyncBaseline(page.uuid, op.syncBaseline, tempRefs, counters);
          }

          yield* runWriteStep(
            'commit-fingerprint',
            () => ({
              targetUuid: page.uuid,
              propIdent: INTERNAL_PROPS.syncFingerprint.ident,
              anchor: op.sourceAnchor,
              valuePreview: previewValue(op.syncFingerprint),
            }),
            () =>
              sdk.Editor.upsertBlockProperty(
                page.uuid,
                INTERNAL_PROPS.syncFingerprint.ident,
                op.syncFingerprint,
              ),
          );
          counters.writeCalls += 1;
          break;
        }

        case 'insert-block-tree': {
          const parent = yield* resolveEntityRefEffect('insert-block-tree', op.parent, tempRefs);
          yield* insertBlockNodes(
            parent.uuid,
            op.position,
            op.nodes,
            ctx,
            tempRefs,
            counters,
            batchThreshold,
            collidingUuids,
          );
          break;
        }

        case 'add-tags': {
          const target = yield* resolveEntityRefEffect('add-tags', op.target, tempRefs);
          if (op.target.kind === 'temp') {
            if (target.alreadyKnown) {
              break;
            }
            const remaining = target.appliedTagIdents
              ? op.tagIdents.filter((ident) => !target.appliedTagIdents!.has(ident))
              : op.tagIdents;
            if (remaining.length === 0) {
              break;
            }
            yield* applyAddTags(target.uuid, remaining, ctx, counters);
            if (target.appliedTagIdents instanceof Set) {
              for (const ident of remaining) {
                target.appliedTagIdents.add(ident);
              }
            }
            break;
          }
          yield* applyAddTags(target.uuid, op.tagIdents, ctx, counters);
          recordExistingMutation(op.target, 'auto', ctx, counters);
          break;
        }

        case 'upsert-properties': {
          const target = yield* resolveEntityRefEffect('upsert-properties', op.target, tempRefs);
          for (const write of op.writes) {
            yield* applyPropertyWrite(target.uuid, write, ctx, tempRefs, counters);
          }
          recordExistingMutation(op.target, 'auto', ctx, counters);
          break;
        }

        case 'remove-properties': {
          const target = yield* resolveEntityRefEffect('remove-properties', op.target, tempRefs);
          for (const propIdent of op.propIdents) {
            yield* runWriteStep(
              `remove-property(${propIdent})`,
              () => ({ targetUuid: target.uuid, propIdent }),
              () => sdk.Editor.removeBlockProperty(target.uuid, propIdent),
            );
            counters.writeCalls += 1;
          }
          recordExistingMutation(op.target, 'auto', ctx, counters);
          break;
        }

        case 'update-block-title': {
          const target = yield* resolveEntityRefEffect('update-block-title', op.target, tempRefs);
          yield* runWriteStep(
            'update-block-title',
            () => ({ targetUuid: target.uuid, titlePreview: truncatePreview(op.title) }),
            () => sdk.Editor.updateBlock(target.uuid, op.title),
          );
          counters.writeCalls += 1;
          recordExistingMutation(op.target, 'block', ctx, counters);
          break;
        }

        case 'commit-sync-baseline': {
          const target = yield* resolveEntityRefEffect('commit-sync-baseline', op.target, tempRefs);
          const beforeWrites = counters.writeCalls;
          yield* applySyncBaseline(target.uuid, op.update, tempRefs, counters);
          if (counters.writeCalls > beforeWrites) {
            recordExistingMutation(op.target, 'auto', ctx, counters);
          }
          break;
        }

        case 'commit-fingerprint': {
          const target = yield* resolveEntityRefEffect('commit-fingerprint', op.target, tempRefs);
          yield* runWriteStep(
            'commit-fingerprint',
            () => ({
              targetUuid: target.uuid,
              propIdent: INTERNAL_PROPS.syncFingerprint.ident,
              valuePreview: previewValue(op.fingerprint),
            }),
            () =>
              sdk.Editor.upsertBlockProperty(
                target.uuid,
                INTERNAL_PROPS.syncFingerprint.ident,
                op.fingerprint,
              ),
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
  });
}
