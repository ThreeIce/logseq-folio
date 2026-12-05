import type { BlockIdentity, ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import type { BindingTarget, GraphSharedConfigV1 } from '../config/graph-config';
import {
  INTERNAL_PROPS,
  PROP_SPECS,
  PUBLIC_TAG_SLOTS,
  TAG_SPECS,
  getActivePropSpecs,
  getMountedPropSlotsForTag,
  getUniqueDefaultPropSpecs,
  type InternalPropSpec,
} from '../domain/schema-specs';
import type {
  GraphSchemaCatalog,
  PublicPropSlot,
  PublicTagSlot,
  SnapshotPropertySchema,
} from '../domain/types';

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
  readonly updatedConfig: GraphSharedConfigV1;
  readonly createdCount: number;
  readonly writeCalls: number;
}

interface MutableTagEntry {
  readonly entityId: number;
  readonly uuid: string;
  readonly ident: string;
  readonly title: string;
  readonly extendsIdents: string[];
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

export async function ensureInternalProperty(
  sdk: ILSPluginUser,
  spec: InternalPropSpec,
  catalog?: GraphSchemaCatalog,
): Promise<{ readonly created: boolean; readonly writeCalls: number; readonly ident: string }> {
  const inCatalog = catalog?.propertiesByIdent.get(spec.ident);
  if (inCatalog) {
    return { created: false, writeCalls: 0, ident: inCatalog.ident };
  }

  const existing = await sdk.Editor.getProperty(spec.key);
  if (existing) {
    return {
      created: false,
      writeCalls: 0,
      ident: readIdentFromEntity(existing) ?? spec.ident,
    };
  }

  const created = await sdk.Editor.upsertProperty(spec.key, {
    type: spec.type,
    cardinality: spec.cardinality,
    hide: spec.hide,
    public: spec.public,
  });

  const ident =
    readIdentFromEntity(created) ??
    readIdentFromEntity(await sdk.Editor.getProperty(spec.key)) ??
    spec.ident;

  return { created: true, writeCalls: 1, ident };
}

export async function attachPropertyToTag(
  sdk: ILSPluginUser,
  tag: TagAttachTarget,
  prop: PropAttachTarget,
): Promise<{ readonly usedFallback: boolean; readonly writeCalls: number }> {
  try {
    await sdk.Editor.addTagProperty(
      tag.id as unknown as BlockIdentity,
      prop.ident as unknown as BlockIdentity,
    );
    return { usedFallback: false, writeCalls: 1 };
  } catch {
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
    await sdk.Editor.upsertBlockProperty(
      tag.id,
      ':logseq.property.class/properties',
      mergedPropIds,
      { entityId: true, reset: true },
    );
    return { usedFallback: true, writeCalls: 1 };
  }
}

export async function provisionSchemaAndMounts(
  sdk: ILSPluginUser,
  config: GraphSharedConfigV1,
  catalog: GraphSchemaCatalog,
): Promise<ProvisionSchemaResult> {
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
      extendsIdents: [...tag.extendsIdents],
      propertyIdents: [...tag.propertyIdents],
    });
  }

  for (const internalSpec of Object.values(INTERNAL_PROPS)) {
    const result = await ensureInternalProperty(sdk, internalSpec, catalog);
    writeCalls += result.writeCalls;
    if (result.created) {
      createdCount += 1;
    }
  }

  const nextPropBindings: Record<PublicPropSlot, BindingTarget> = {
    ...config.bindings.props,
  };

  const activePropSpecs = getActivePropSpecs(config.features);
  const defaultActivePropSpecs = activePropSpecs.filter(
    (spec) => config.bindings.props[spec.slot].mode === 'default',
  );
  const uniqueDefaultSpecs = getUniqueDefaultPropSpecs(defaultActivePropSpecs);

  for (const spec of uniqueDefaultSpecs) {
    const sharingSlots = defaultActivePropSpecs
      .filter((s) => s.defaultKey === spec.defaultKey)
      .map((s) => s.slot);

    let existingProp: SnapshotPropertySchema | undefined;
    for (const slot of sharingSlots) {
      const binding = config.bindings.props[slot];
      if (binding.mode === 'default' && binding.resolvedIdent) {
        existingProp = propsByIdent.get(binding.resolvedIdent);
        if (existingProp) {
          break;
        }
      }
    }
    if (!existingProp) {
      existingProp = propsByIdent.get(spec.defaultIdent);
    }

    if (existingProp) {
      for (const slot of sharingSlots) {
        nextPropBindings[slot] = { mode: 'default', resolvedIdent: existingProp.ident };
      }
      continue;
    }

    const fromSdk = await sdk.Editor.getProperty(spec.defaultKey);
    if (fromSdk) {
      const resolvedIdent = readIdentFromEntity(fromSdk) ?? spec.defaultIdent;
      const entry: SnapshotPropertySchema = {
        entityId: fromSdk.id,
        uuid: fromSdk.uuid,
        ident: resolvedIdent,
        title: fromSdk.title || spec.defaultDisplayName,
        type: spec.type,
        cardinality: spec.cardinality,
        hide: false,
        classes: [],
      };
      propsByIdent.set(resolvedIdent, entry);
      for (const slot of sharingSlots) {
        nextPropBindings[slot] = { mode: 'default', resolvedIdent };
      }
      continue;
    }

    const created = await sdk.Editor.upsertProperty(spec.defaultKey, {
      type: spec.type,
      cardinality: spec.cardinality,
      hide: false,
      public: true,
    });
    writeCalls += 1;
    createdCount += 1;

    let actualIdent = readIdentFromEntity(created);
    let actualUuid = readUuidFromEntity(created);
    if (actualIdent === null || actualUuid.length === 0) {
      const fetched = await sdk.Editor.getProperty(spec.defaultKey);
      if (fetched) {
        actualIdent = actualIdent ?? readIdentFromEntity(fetched);
        actualUuid = actualUuid || fetched.uuid;
      }
    }
    const resolvedIdent = actualIdent ?? spec.defaultIdent;

    if (spec.defaultDisplayName !== spec.defaultKey) {
      await sdk.Editor.updateBlock(created.id, spec.defaultDisplayName);
      writeCalls += 1;
    }

    await sdk.Editor.upsertBlockProperty(
      created.id,
      ':logseq.property/hide-empty-value',
      true,
    );
    writeCalls += 1;

    propsByIdent.set(resolvedIdent, {
      entityId: created.id,
      uuid: actualUuid,
      ident: resolvedIdent,
      title: spec.defaultDisplayName,
      type: spec.type,
      cardinality: spec.cardinality,
      hide: false,
      hideEmptyValue: true,
      classes: [],
    });

    for (const slot of sharingSlots) {
      nextPropBindings[slot] = { mode: 'default', resolvedIdent };
    }
  }

  const nextTagBindings: Record<PublicTagSlot, BindingTarget> = {
    ...config.bindings.tags,
  };

  for (const slot of PUBLIC_TAG_SLOTS) {
    const spec = TAG_SPECS[slot];
    const binding = config.bindings.tags[slot];
    if (binding.mode !== 'default') {
      continue;
    }

    const candidateIdent = binding.resolvedIdent ?? spec.defaultIdent;
    const existingTag = tagsByIdent.get(candidateIdent) ?? tagsByIdent.get(spec.defaultIdent);
    if (existingTag) {
      nextTagBindings[slot] = { mode: 'default', resolvedIdent: existingTag.ident };
      continue;
    }

    const fetchedTag = await sdk.Editor.getTag(candidateIdent);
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
      nextTagBindings[slot] = { mode: 'default', resolvedIdent };
      continue;
    }

    const createdTag = await sdk.Editor.createTag(spec.defaultName);
    if (!createdTag) {
      throw new Error(`Failed to create default tag "${spec.defaultName}" for slot "${slot}"`);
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
    nextTagBindings[slot] = { mode: 'default', resolvedIdent };
  }

  const resolveTagIdentForSlot = (slot: PublicTagSlot): string => {
    const binding = nextTagBindings[slot];
    return binding.mode === 'existing'
      ? binding.ident
      : (binding.resolvedIdent ?? TAG_SPECS[slot].defaultIdent);
  };

  const resolvePropIdentForSlot = (slot: PublicPropSlot): string => {
    const binding = nextPropBindings[slot];
    return binding.mode === 'existing'
      ? binding.ident
      : (binding.resolvedIdent ?? PROP_SPECS[slot].defaultIdent);
  };

  for (const slot of PUBLIC_TAG_SLOTS) {
    const spec = TAG_SPECS[slot];
    if (spec.extendsSlot === null) {
      continue;
    }
    const childTag = tagsByIdent.get(resolveTagIdentForSlot(slot));
    const parentTag = tagsByIdent.get(resolveTagIdentForSlot(spec.extendsSlot));
    if (!childTag || !parentTag || childTag.ident === parentTag.ident) {
      continue;
    }
    if (!childTag.extendsIdents.includes(parentTag.ident)) {
      await sdk.Editor.addTagExtends(childTag.uuid, parentTag.uuid);
      writeCalls += 1;
      childTag.extendsIdents.push(parentTag.ident);
    }
  }

  for (const tagSlot of PUBLIC_TAG_SLOTS) {
    const tag = tagsByIdent.get(resolveTagIdentForSlot(tagSlot));
    if (!tag) {
      continue;
    }
    const mountedPropSlots = getMountedPropSlotsForTag(tagSlot, config.features);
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

      const attachResult = await attachPropertyToTag(
        sdk,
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

  const updatedConfig: GraphSharedConfigV1 = {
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
}
