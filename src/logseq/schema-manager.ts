import type { BlockIdentity } from '@logseq/libs/dist/LSPlugin';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import {
  extractPropEnablement,
  type GraphSharedConfigV3,
  type PropSlotBindingConfig,
  type TagSlotBindingConfig,
} from '../config/graph-config';
import {
  DEFAULT_PROP_TARGETS,
  INTERNAL_PROPS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  TAG_SPECS,
  getMountedPropSlotsForTag,
  type InternalPropSpec,
} from '../domain/schema-specs';
import type {
  DefaultPropKey,
  GraphSchemaCatalog,
  PublicPropSlot,
  PublicTagSlot,
  SnapshotPropertySchema,
} from '../domain/types';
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
    const existing = yield* trySdkPromise('Editor.getProperty', () =>
      sdk.Editor.getProperty(spec.key),
    );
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
      const refetched = yield* trySdkPromise('Editor.getProperty', () =>
        sdk.Editor.getProperty(spec.key),
      );
      ident = readIdentFromEntity(refetched);
    }

    return { created: true, writeCalls: 1, ident: ident ?? spec.ident };
  });
}

export function attachPropertyToTag(
  tag: TagAttachTarget,
  prop: PropAttachTarget,
): Effect.Effect<
  { readonly usedFallback: boolean; readonly writeCalls: number },
  LogseqSdkError,
  LogseqSdk
> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;

    const primary = trySdkPromise('Editor.addTagProperty', () =>
      sdk.Editor.addTagProperty(
        tag.id as unknown as BlockIdentity,
        prop.ident as unknown as BlockIdentity,
      ),
    ).pipe(Effect.as({ usedFallback: false, writeCalls: 1 } as const));

    const fallback = Effect.suspend(() => {
      const mergedPropIds: number[] = [];
      const seen = new Set<number>();
      for (const id of tag.existingPropIds) {
        if (Number.isInteger(id) && id > 0 && !seen.has(id)) {
          seen.add(id);
          mergedPropIds.push(id);
        }
      }
      if (Number.isInteger(prop.id) && prop.id > 0 && !seen.has(prop.id)) {
        mergedPropIds.push(prop.id);
      }
      return trySdkPromise('Editor.upsertBlockProperty', () =>
        sdk.Editor.upsertBlockProperty(
          tag.id,
          ':logseq.property.class/properties',
          mergedPropIds,
          { entityId: true, reset: true },
        ),
      ).pipe(Effect.as({ usedFallback: true, writeCalls: 1 } as const));
    });

    return yield* primary.pipe(Effect.catch(() => fallback));
  });
}

export function provisionSchemaAndMounts(
  config: GraphSharedConfigV3,
  catalog: GraphSchemaCatalog,
): Effect.Effect<ProvisionSchemaResult, LogseqSdkError | SchemaManagerError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    let createdCount = 0;
    let writeCalls = 0;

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

    for (const internalSpec of Object.values(INTERNAL_PROPS)) {
      const result = yield* ensureInternalProperty(internalSpec, catalog);
      writeCalls += result.writeCalls;
      if (result.created) {
        createdCount += 1;
      }
    }

    const enabledProps = extractPropEnablement(config);
    const nextPropBindings: Record<PublicPropSlot, PropSlotBindingConfig> = {
      ...config.bindings.props,
    };

    const sharingSlotsByDefaultKey = new Map<DefaultPropKey, PublicPropSlot[]>();
    for (const slot of PUBLIC_PROP_SLOTS) {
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

      let existingProp: SnapshotPropertySchema | undefined;
      for (const slot of sharingSlots) {
        const slotCfg = config.bindings.props[slot];
        if (slotCfg.target.mode === 'default' && slotCfg.target.resolvedIdent) {
          existingProp = propsByIdent.get(slotCfg.target.resolvedIdent);
          if (existingProp) {
            break;
          }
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

      const fromSdk = yield* trySdkPromise('Editor.getProperty', () =>
        sdk.Editor.getProperty(targetSpec.key),
      );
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
        const fetched = yield* trySdkPromise('Editor.getProperty', () =>
          sdk.Editor.getProperty(targetSpec.key),
        );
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

      const fetchedTag = yield* trySdkPromise('Editor.getTag', () =>
        sdk.Editor.getTag(candidateIdent),
      );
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

    const resolveTagIdentForSlot = (slot: PublicTagSlot): string => {
      const target = nextTagBindings[slot].target;
      return target.mode === 'existing'
        ? target.ident
        : (target.resolvedIdent ?? TAG_SPECS[slot].defaultIdent);
    };

    const resolvePropIdentForSlot = (slot: PublicPropSlot): string => {
      const target = nextPropBindings[slot].target;
      return target.mode === 'existing'
        ? target.ident
        : (target.resolvedIdent ?? DEFAULT_PROP_TARGETS[target.defaultKey].ident);
    };

    for (const tagSlot of PUBLIC_TAG_SLOTS) {
      if (!nextTagBindings[tagSlot].enabled) {
        continue;
      }
      const tag = tagsByIdent.get(resolveTagIdentForSlot(tagSlot));
      if (!tag) {
        continue;
      }
      const mountedPropSlots = getMountedPropSlotsForTag(tagSlot, enabledProps);
      for (const propSlot of mountedPropSlots) {
        const propIdent = resolvePropIdentForSlot(propSlot);
        const prop = propsByIdent.get(propIdent);
        if (!prop) {
          continue;
        }
        if (tag.propertyIdents.includes(prop.ident)) {
          continue;
        }

        const existingPropIds: number[] = [];
        for (const existingIdent of tag.propertyIdents) {
          const existingProp = propsByIdent.get(existingIdent);
          if (existingProp && existingProp.entityId > 0) {
            existingPropIds.push(existingProp.entityId);
          }
        }

        const attachResult = yield* attachPropertyToTag(
          {
            id: tag.entityId,
            ident: tag.ident,
            existingPropIds,
          },
          {
            id: prop.entityId,
            ident: prop.ident,
          },
        );
        writeCalls += attachResult.writeCalls;
        tag.propertyIdents.push(prop.ident);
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

    return {
      updatedConfig,
      createdCount,
      writeCalls,
    };
  });
}
