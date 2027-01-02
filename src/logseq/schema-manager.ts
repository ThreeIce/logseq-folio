import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import {
  extractPropEnablement,
  type GraphSharedConfigV3,
  type PropSlotBindingConfig,
  type SourceTagSlotBindingConfig,
  type TagSlotBindingConfig,
} from '../config/graph-config';
import {
  evaluateSourceSchemaReadiness,
  resolveDefaultPropTargetIdent,
  resolveEffectiveSourceTagIdent,
  resolveSharedTagTargetIdent,
} from '../config/validator';
import {
  DEFAULT_PROP_TARGETS,
  INTERNAL_PROPS,
  PROP_SPECS,
  PUBLIC_TAG_SLOTS,
  SHARED_PROP_SLOTS,
  SOURCE_TAG_SPECS,
  TAG_SPECS,
  getSourcePropSlots,
  type InternalPropSpec,
  type TagSpec,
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
  | { readonly kind: 'source'; readonly sourceId: SourceId };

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
  readonly builtIn?: boolean;
  readonly extendsIdents: readonly string[];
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
    case 'shared':
      return SHARED_PROP_SLOTS;
    case 'source':
      return getSourcePropSlots(scope.sourceId);
  }
}

export function provisionSchemaAndMounts(
  config: GraphSharedConfigV3,
  catalog: GraphSchemaCatalog,
  scope: SchemaProvisionScope,
): Effect.Effect<ProvisionSchemaResult, LogseqSdkError | SchemaManagerError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    let createdCount = 0;
    let writeCalls = 0;

    const includeShared = scope.kind !== 'source';
    const propSlotsToProvision = getPropSlotsForScope(scope);

    const propsByIdent = new Map<string, SnapshotPropertySchema>(catalog.propertiesByIdent);
    const tagsByIdent = new Map<string, MutableTagEntry>();
    for (const [ident, tag] of catalog.tagsByIdent) {
      tagsByIdent.set(ident, {
        entityId: tag.entityId,
        uuid: tag.uuid,
        ident: tag.ident,
        title: tag.title,
        ...(tag.builtIn !== undefined ? { builtIn: tag.builtIn } : {}),
        extendsIdents: [...tag.extendsIdents],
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

    const ensureDefaultTag = (
      spec: TagSpec,
      candidateIdent: string,
      errorContext: string,
    ): Effect.Effect<string, LogseqSdkError | SchemaManagerError, LogseqSdk> =>
      Effect.gen(function* () {
        const existingTag = tagsByIdent.get(candidateIdent) ?? tagsByIdent.get(spec.defaultIdent);
        if (existingTag) {
          return existingTag.ident;
        }

        const fetchedTag = yield* getActiveTag(candidateIdent);
        if (fetchedTag) {
          const resolvedIdent = readIdentFromEntity(fetchedTag) ?? candidateIdent;
          tagsByIdent.set(resolvedIdent, {
            entityId: fetchedTag.id,
            uuid: fetchedTag.uuid,
            ident: resolvedIdent,
            title: fetchedTag.title ?? fetchedTag.name ?? spec.defaultName,
            extendsIdents: [],
            propertyIdents: [],
          });
          return resolvedIdent;
        }

        const createdTag = yield* trySdkPromise('Editor.createTag', () =>
          sdk.Editor.createTag(spec.defaultName),
        );
        if (!createdTag) {
          return yield* Effect.fail(
            new SchemaManagerError({
              operation: 'Editor.createTag',
              message: `Failed to create default tag "${spec.defaultName}" for ${errorContext}`,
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
          extendsIdents: [],
          propertyIdents: [],
        });
        return resolvedIdent;
      });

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
        const resolvedIdent = yield* ensureDefaultTag(
          spec,
          slotCfg.target.resolvedIdent ?? spec.defaultIdent,
          `slot "${slot}"`,
        );
        nextTagBindings[slot] = {
          ...slotCfg,
          target: { mode: 'default', resolvedIdent },
        };
      }
    }

    const nextSourceTagBindings = {} as Record<
      SourceId,
      Record<PublicTagSlot, SourceTagSlotBindingConfig>
    >;
    for (const sourceId of SOURCE_IDS) {
      nextSourceTagBindings[sourceId] = { ...config.bindings.sourceTags[sourceId] };
    }

    if (scope.kind === 'source') {
      const sourceSlots = nextSourceTagBindings[scope.sourceId];
      for (const slot of PUBLIC_TAG_SLOTS) {
        const spec = SOURCE_TAG_SPECS[scope.sourceId][slot];
        const slotCfg = config.bindings.sourceTags[scope.sourceId][slot];
        if (!slotCfg.enabled || slotCfg.target.mode !== 'default') {
          continue;
        }
        const resolvedIdent = yield* ensureDefaultTag(
          spec,
          slotCfg.target.resolvedIdent ?? spec.defaultIdent,
          `source "${scope.sourceId}" slot "${slot}"`,
        );
        sourceSlots[slot] = {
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
        sourceTags: nextSourceTagBindings,
        props: nextPropBindings,
      },
    };

    const postProvisionCatalog: GraphSchemaCatalog = {
      propertiesByIdent: propsByIdent,
      tagsByIdent,
    };

    const resolvePropIdentForSlot = (slot: PublicPropSlot): string =>
      resolveDefaultPropTargetIdent(slot, updatedConfig, postProvisionCatalog);

    const desiredMountsByTagIdent = new Map<string, Set<PublicPropSlot>>();
    const addDesiredMount = (tagIdent: string, propSlot: PublicPropSlot): void => {
      let slots = desiredMountsByTagIdent.get(tagIdent);
      if (!slots) {
        slots = new Set<PublicPropSlot>();
        desiredMountsByTagIdent.set(tagIdent, slots);
      }
      slots.add(propSlot);
    };

    if (scope.kind === 'shared') {
      const readySources = SOURCE_IDS.filter(
        (sourceId) =>
          evaluateSourceSchemaReadiness(sourceId, updatedConfig, postProvisionCatalog).status ===
          'ready',
      );

      for (const propSlot of SHARED_PROP_SLOTS) {
        if (!enabledProps[propSlot]) {
          continue;
        }
        for (const tagSlot of PROP_SPECS[propSlot].mountOn) {
          if (nextTagBindings[tagSlot].enabled) {
            addDesiredMount(resolveSharedTagTargetIdent(tagSlot, updatedConfig), propSlot);
          }
          for (const sourceId of readySources) {
            const effectiveTagIdent = resolveEffectiveSourceTagIdent(
              updatedConfig,
              sourceId,
              tagSlot,
            );
            if (effectiveTagIdent !== null) {
              addDesiredMount(effectiveTagIdent, propSlot);
            }
          }
        }
      }

      for (const sourceId of readySources) {
        for (const propSlot of getSourcePropSlots(sourceId)) {
          if (!enabledProps[propSlot]) {
            continue;
          }
          for (const tagSlot of PROP_SPECS[propSlot].mountOn) {
            if (updatedConfig.bindings.sourceTags[sourceId][tagSlot].target.mode !== 'shared') {
              continue;
            }
            const effectiveTagIdent = resolveEffectiveSourceTagIdent(
              updatedConfig,
              sourceId,
              tagSlot,
            );
            if (effectiveTagIdent !== null) {
              addDesiredMount(effectiveTagIdent, propSlot);
            }
          }
        }
      }
    } else {
      for (const tagSlot of PUBLIC_TAG_SLOTS) {
        const effectiveTagIdent = resolveEffectiveSourceTagIdent(
          updatedConfig,
          scope.sourceId,
          tagSlot,
        );
        if (effectiveTagIdent === null) {
          continue;
        }
        for (const propSlot of SHARED_PROP_SLOTS) {
          if (enabledProps[propSlot] && PROP_SPECS[propSlot].mountOn.includes(tagSlot)) {
            addDesiredMount(effectiveTagIdent, propSlot);
          }
        }
        for (const propSlot of getSourcePropSlots(scope.sourceId)) {
          if (enabledProps[propSlot] && PROP_SPECS[propSlot].mountOn.includes(tagSlot)) {
            addDesiredMount(effectiveTagIdent, propSlot);
          }
        }
      }
    }

    for (const [tagIdent, desiredPropSlots] of desiredMountsByTagIdent) {
      const tag = tagsByIdent.get(tagIdent);
      if (!tag) {
        continue;
      }
      const missingProps: PropAttachTarget[] = [];
      const seenMissingIdents = new Set<string>();
      for (const propSlot of desiredPropSlots) {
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
