import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import {
  extractPropEnablement,
  type GraphSharedConfigV3,
  type PropSlotBindingConfig,
  type TagSlotBindingConfig,
} from '../config/graph-config';
import {
  evaluateSourceSchemaReadiness,
  resolveDefaultPropTargetIdent,
} from '../config/validator';
import {
  DEFAULT_PROP_TARGETS,
  INTERNAL_PROPS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  SHARED_PROP_SLOTS,
  TAG_SPECS,
  getMountedPropSlotsForTag,
  getSourcePropSlots,
  type InternalPropSpec,
} from '../domain/schema-specs';
import {
  SOURCE_IDS,
  type DefaultPropKey,
  type GraphSchemaCatalog,
  type PublicPropSlot,
  type PublicTagSlot,
  type SnapshotPropertySchema,
  type SourceId,
} from '../domain/types';
import { getActiveProperty, getActiveTag } from './active-graph';
import { LogseqSdk, type LogseqSdkError, trySdkPromise } from './logseq-sdk';

export class SchemaManagerError extends Schema.TaggedError<SchemaManagerError>()(
  'SchemaManagerError',
  {
    operation: Schema.String,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface TagAttachTarget {
  readonly id: number;
  readonly ident: string;
  readonly existingPropIds: readonly number[];
}

export interface PropAttachTarget {
  readonly id: number;
  readonly ident: string;
}

export type SchemaProvisionScope =
  | { readonly kind: 'shared' }
  | { readonly kind: 'source'; readonly sourceId: SourceId }
  | { readonly kind: 'all' };

export interface ProvisionSchemaResult {
  readonly updatedConfig: GraphSharedConfigV3;
  readonly createdCount: number;
  readonly writeCalls: number;
}

interface MutableTagEntry {
  readonly entityId: number;
  readonly uuid: string;
  readonly ident: string;
  readonly title: string;
  readonly propertyIdents: string[];
}

function readIdentFromEntity(entity: unknown): string | null {
  if (entity === null || typeof entity !== 'object') {
    return null;
  }
  const record = entity as Record<string, unknown>;
  const raw = record['ident'] ?? record[':db/ident'] ?? record[':block/ident'];
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.startsWith(':') ? raw : `:${raw}`;
  }
  return null;
}

function readUuidFromEntity(entity: unknown): string {
  if (entity === null || typeof entity !== 'object') {
    return '';
  }
  const record = entity as Record<string, unknown>;
  const raw = record['uuid'] ?? record[':block/uuid'];
  return typeof raw === 'string' ? raw : '';
}

export function ensureInternalProperty(
  spec: InternalPropSpec,
  catalog?: GraphSchemaCatalog,
): Effect.Effect<
  { readonly created: boolean; readonly writeCalls: number; readonly ident: string },
  LogseqSdkError,
  LogseqSdk
> {
  return Effect.gen(function* () {
    const inCatalog = catalog?.propertiesByIdent.get(spec.ident);
    if (inCatalog) {
      return { created: false, writeCalls: 0, ident: inCatalog.ident };
    }

    const sdk = yield* LogseqSdk;
    const existing = yield* getActiveProperty(spec.key);
    if (existing) {
      return {
        created: false,
        writeCalls: 0,
        ident: readIdentFromEntity(existing) ?? spec.ident,
      };
    }

    const created = yield* trySdkPromise('Editor.upsertProperty', () =>
      sdk.Editor.upsertProperty(spec.key, {
        type: spec.type,
        cardinality: spec.cardinality,
        hide: spec.hide,
        public: spec.public,
      }),
    );

    let ident = readIdentFromEntity(created);
    if (ident === null) {
      const refetched = yield* getActiveProperty(spec.key);
      ident = readIdentFromEntity(refetched);
    }

    return { created: true, writeCalls: 1, ident: ident ?? spec.ident };
  });
}

export function attachPropertiesToTag(
  tag: TagAttachTarget,
  props: readonly PropAttachTarget[],
): Effect.Effect<{ readonly writeCalls: number }, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const mergedPropIds: number[] = [];
    const seen = new Set<number>();
    for (const id of tag.existingPropIds) {
      if (Number.isInteger(id) && id > 0 && !seen.has(id)) {
        seen.add(id);
        mergedPropIds.push(id);
      }
    }
    const existingCount = mergedPropIds.length;
    for (const prop of props) {
      if (Number.isInteger(prop.id) && prop.id > 0 && !seen.has(prop.id)) {
        seen.add(prop.id);
        mergedPropIds.push(prop.id);
      }
    }
    if (mergedPropIds.length === existingCount) {
      return { writeCalls: 0 } as const;
    }

    const sdk = yield* LogseqSdk;
    return yield* trySdkPromise('Editor.upsertBlockProperty', () =>
      sdk.Editor.upsertBlockProperty(
        tag.id,
        ':logseq.property.class/properties',
        mergedPropIds,
        { entityId: true, reset: true },
      ),
    ).pipe(Effect.as({ writeCalls: 1 } as const));
  });
}

export function attachPropertyToTag(
  tag: TagAttachTarget,
  prop: PropAttachTarget,
): Effect.Effect<{ readonly writeCalls: number }, LogseqSdkError, LogseqSdk> {
  return attachPropertiesToTag(tag, [prop]);
}

function getPropSlotsForScope(scope: SchemaProvisionScope): readonly PublicPropSlot[] {
  switch (scope.kind) {
    case 'all':
      return PUBLIC_PROP_SLOTS;
    case 'shared':
      return SHARED_PROP_SLOTS;
    case 'source':
      return getSourcePropSlots(scope.sourceId);
  }
}

function getMountablePropSlotsForScope(
  scope: SchemaProvisionScope,
  config: GraphSharedConfigV3,
  catalog: GraphSchemaCatalog,
): ReadonlySet<PublicPropSlot> {
  switch (scope.kind) {
    case 'all':
      return new Set(PUBLIC_PROP_SLOTS);
    case 'shared': {
      const slots = new Set<PublicPropSlot>(SHARED_PROP_SLOTS);
      for (const sourceId of SOURCE_IDS) {
        if (evaluateSourceSchemaReadiness(sourceId, config, catalog).status === 'ready') {
          for (const slot of getSourcePropSlots(sourceId)) {
            slots.add(slot);
          }
        }
      }
      return slots;
    }
    case 'source':
      return new Set(getSourcePropSlots(scope.sourceId));
  }
}

export function provisionSchemaAndMounts(
  config: GraphSharedConfigV3,
  catalog: GraphSchemaCatalog,
  scope: SchemaProvisionScope = { kind: 'all' },
): Effect.Effect<ProvisionSchemaResult, LogseqSdkError | SchemaManagerError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    let createdCount = 0;
    let writeCalls = 0;

    const includeShared = scope.kind !== 'source';
    const propSlotsToProvision = getPropSlotsForScope(scope);
    const mountablePropSlots = getMountablePropSlotsForScope(scope, config, catalog);

    const propsByIdent = new Map<string, SnapshotPropertySchema>(catalog.propertiesByIdent);
    const tagsByIdent = new Map<string, MutableTagEntry>();
    for (const [ident, tag] of catalog.tagsByIdent) {
      tagsByIdent.set(ident, {
        entityId: tag.entityId,
        uuid: tag.uuid,
        ident: tag.ident,
        title: tag.title,
        propertyIdents: [...tag.propertyIdents],
      });
    }

    if (includeShared) {
      for (const internalSpec of Object.values(INTERNAL_PROPS)) {
        const result = yield* ensureInternalProperty(internalSpec, catalog);
        writeCalls += result.writeCalls;
        if (result.created) {
          createdCount += 1;
        }
      }
    }

    const enabledProps = extractPropEnablement(config);
    const nextPropBindings: Record<PublicPropSlot, PropSlotBindingConfig> = {
      ...config.bindings.props,
    };

    const sharingSlotsByDefaultKey = new Map<DefaultPropKey, PublicPropSlot[]>();
    for (const slot of propSlotsToProvision) {
      const slotCfg = config.bindings.props[slot];
      if (!slotCfg.enabled || slotCfg.target.mode !== 'default') {
        continue;
      }
      const key = slotCfg.target.defaultKey;
      let list = sharingSlotsByDefaultKey.get(key);
      if (!list) {
        list = [];
        sharingSlotsByDefaultKey.set(key, list);
      }
      list.push(slot);
    }

    for (const [defaultKey, sharingSlots] of sharingSlotsByDefaultKey) {
      const targetSpec = DEFAULT_PROP_TARGETS[defaultKey];
      const liveCatalog: GraphSchemaCatalog = {
        propertiesByIdent: propsByIdent,
        tagsByIdent: catalog.tagsByIdent,
      };

      let existingProp: SnapshotPropertySchema | undefined;
      for (const slot of sharingSlots) {
        const candidateIdent = resolveDefaultPropTargetIdent(slot, config, liveCatalog);
        existingProp = propsByIdent.get(candidateIdent);
        if (existingProp) {
          break;
        }
      }
      if (!existingProp) {
        existingProp = propsByIdent.get(targetSpec.ident);
      }

      if (existingProp) {
        for (const slot of sharingSlots) {
          nextPropBindings[slot] = {
            ...config.bindings.props[slot],
            target: { mode: 'default', defaultKey, resolvedIdent: existingProp.ident },
          };
        }
        continue;
      }

      const fromSdk = yield* getActiveProperty(targetSpec.key);
      if (fromSdk) {
        const resolvedIdent = readIdentFromEntity(fromSdk) ?? targetSpec.ident;
        const entry: SnapshotPropertySchema = {
          entityId: fromSdk.id,
          uuid: fromSdk.uuid,
          ident: resolvedIdent,
          title: fromSdk.title || targetSpec.displayName,
          type: targetSpec.type,
          cardinality: targetSpec.cardinality,
          hide: false,
          classes: [],
        };
        propsByIdent.set(resolvedIdent, entry);
        for (const slot of sharingSlots) {
          nextPropBindings[slot] = {
            ...config.bindings.props[slot],
            target: { mode: 'default', defaultKey, resolvedIdent },
          };
        }
        continue;
      }

      const created = yield* trySdkPromise('Editor.upsertProperty', () =>
        sdk.Editor.upsertProperty(targetSpec.key, {
          type: targetSpec.type,
          cardinality: targetSpec.cardinality,
          hide: false,
          public: true,
        }),
      );
      writeCalls += 1;
      createdCount += 1;

      let actualIdent = readIdentFromEntity(created);
      let actualUuid = readUuidFromEntity(created);
      if (actualIdent === null || actualUuid.length === 0) {
        const fetched = yield* getActiveProperty(targetSpec.key);
        if (fetched) {
          actualIdent = actualIdent ?? readIdentFromEntity(fetched);
          actualUuid = actualUuid || fetched.uuid;
        }
      }
      const resolvedIdent = actualIdent ?? targetSpec.ident;

      if (targetSpec.displayName !== targetSpec.key) {
        yield* trySdkPromise('Editor.updateBlock', () =>
          sdk.Editor.updateBlock(created.id, targetSpec.displayName),
        );
        writeCalls += 1;
      }

      yield* trySdkPromise('Editor.upsertBlockProperty', () =>
        sdk.Editor.upsertBlockProperty(created.id, ':logseq.property/hide-empty-value', true),
      );
      writeCalls += 1;

      propsByIdent.set(resolvedIdent, {
        entityId: created.id,
        uuid: actualUuid,
        ident: resolvedIdent,
        title: targetSpec.displayName,
        type: targetSpec.type,
        cardinality: targetSpec.cardinality,
        hide: false,
        hideEmptyValue: true,
        classes: [],
      });

      for (const slot of sharingSlots) {
        nextPropBindings[slot] = {
          ...config.bindings.props[slot],
          target: { mode: 'default', defaultKey, resolvedIdent },
        };
      }
    }

    const nextTagBindings: Record<PublicTagSlot, TagSlotBindingConfig> = {
      ...config.bindings.tags,
    };

    if (includeShared) {
      for (const slot of PUBLIC_TAG_SLOTS) {
        const spec = TAG_SPECS[slot];
        const slotCfg = config.bindings.tags[slot];
        if (!slotCfg.enabled || slotCfg.target.mode !== 'default') {
          continue;
        }

        const candidateIdent = slotCfg.target.resolvedIdent ?? spec.defaultIdent;
        const existingTag = tagsByIdent.get(candidateIdent) ?? tagsByIdent.get(spec.defaultIdent);
        if (existingTag) {
          nextTagBindings[slot] = {
            ...slotCfg,
            target: { mode: 'default', resolvedIdent: existingTag.ident },
          };
          continue;
        }

        const fetchedTag = yield* getActiveTag(candidateIdent);
        if (fetchedTag) {
          const resolvedIdent = readIdentFromEntity(fetchedTag) ?? candidateIdent;
          tagsByIdent.set(resolvedIdent, {
            entityId: fetchedTag.id,
            uuid: fetchedTag.uuid,
            ident: resolvedIdent,
            title: fetchedTag.title ?? fetchedTag.name ?? spec.defaultName,
            propertyIdents: [],
          });
          nextTagBindings[slot] = {
            ...slotCfg,
            target: { mode: 'default', resolvedIdent },
          };
          continue;
        }

        const createdTag = yield* trySdkPromise('Editor.createTag', () =>
          sdk.Editor.createTag(spec.defaultName),
        );
        if (!createdTag) {
          return yield* Effect.fail(
            new SchemaManagerError({
              operation: 'Editor.createTag',
              message: `Failed to create default tag "${spec.defaultName}" for slot "${slot}"`,
            }),
          );
        }
        writeCalls += 1;
        createdCount += 1;

        const resolvedIdent = readIdentFromEntity(createdTag) ?? spec.defaultIdent;
        tagsByIdent.set(resolvedIdent, {
          entityId: createdTag.id,
          uuid: createdTag.uuid,
          ident: resolvedIdent,
          title: createdTag.title ?? createdTag.name ?? spec.defaultName,
          propertyIdents: [],
        });
        nextTagBindings[slot] = {
          ...slotCfg,
          target: { mode: 'default', resolvedIdent },
        };
      }
    }

    const updatedConfig: GraphSharedConfigV3 = {
      ...config,
      bindings: {
        ...config.bindings,
        tags: nextTagBindings,
        props: nextPropBindings,
      },
    };

    const resolveTagIdentForSlot = (slot: PublicTagSlot): string => {
      const target = nextTagBindings[slot].target;
      return target.mode === 'existing'
        ? target.ident
        : (target.resolvedIdent ?? TAG_SPECS[slot].defaultIdent);
    };

    const postProvisionCatalog: GraphSchemaCatalog = {
      propertiesByIdent: propsByIdent,
      tagsByIdent: catalog.tagsByIdent,
    };

    const resolvePropIdentForSlot = (slot: PublicPropSlot): string =>
      resolveDefaultPropTargetIdent(slot, updatedConfig, postProvisionCatalog);

    for (const tagSlot of PUBLIC_TAG_SLOTS) {
      if (!nextTagBindings[tagSlot].enabled) {
        continue;
      }
      const tag = tagsByIdent.get(resolveTagIdentForSlot(tagSlot));
      if (!tag) {
        continue;
      }
      const mountedPropSlots = getMountedPropSlotsForTag(tagSlot, enabledProps);
      const missingProps: PropAttachTarget[] = [];
      const seenMissingIdents = new Set<string>();
      for (const propSlot of mountedPropSlots) {
        if (!mountablePropSlots.has(propSlot)) {
          continue;
        }
        const propIdent = resolvePropIdentForSlot(propSlot);
        const prop = propsByIdent.get(propIdent);
        if (
          !prop ||
          tag.propertyIdents.includes(prop.ident) ||
          seenMissingIdents.has(prop.ident)
        ) {
          continue;
        }
        seenMissingIdents.add(prop.ident);
        missingProps.push({
          id: prop.entityId,
          ident: prop.ident,
        });
      }
      if (missingProps.length === 0) {
        continue;
      }

      const existingPropIds: number[] = [];
      for (const existingIdent of tag.propertyIdents) {
        const existingProp = propsByIdent.get(existingIdent);
        if (existingProp && existingProp.entityId > 0) {
          existingPropIds.push(existingProp.entityId);
        }
      }

      const attachResult = yield* attachPropertiesToTag(
        {
          id: tag.entityId,
          ident: tag.ident,
          existingPropIds,
        },
        missingProps,
      );
      writeCalls += attachResult.writeCalls;
      if (attachResult.writeCalls > 0) {
        for (const prop of missingProps) {
          if (Number.isInteger(prop.id) && prop.id > 0) {
            tag.propertyIdents.push(prop.ident);
          }
        }
      }
    }

    return {
      updatedConfig,
      createdCount,
      writeCalls,
    };
  });
}
