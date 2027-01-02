import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { describe, expect, it, vi } from 'vitest';
import {
  createDefaultGraphConfig,
  type GraphSharedConfigV3,
} from '../../src/config/graph-config';
import {
  DEFAULT_PROP_TARGETS,
  INTERNAL_PROPS,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  SHARED_PROP_SLOTS,
  SOURCE_PROP_SLOTS,
  SOURCE_TAG_SPECS,
  TAG_SPECS,
} from '../../src/domain/schema-specs';
import {
  SOURCE_IDS,
  type GraphSchemaCatalog,
  type SnapshotPropertySchema,
  type SnapshotTagSchema,
} from '../../src/domain/types';
import { LogseqSdk } from '../../src/logseq/logseq-sdk';
import {
  attachPropertiesToTag,
  attachPropertyToTag,
  provisionSchemaAndMounts,
} from '../../src/logseq/schema-manager';
import { runEffect } from '../helpers/effect-test';

function emptyCatalog(): GraphSchemaCatalog {
  return {
    propertiesByIdent: new Map(),
    tagsByIdent: new Map(),
  };
}

describe('schema-manager', () => {
  it('creates missing internal props, deduplicated default public props (with A1 rename + hide-empty-value), 3 flat default tags, 0 extends, and mounts across shared and source scopes', async () => {
    let nextId = 100;
    const propIdentById = new Map<number, string>();
    const createdProps = new Map<string, SnapshotPropertySchema>();
    const createdTags = new Map<string, SnapshotTagSchema>();
    const upsertProperty = vi.fn(async (key: string, opts?: { type?: string; cardinality?: 'one' | 'many'; hide?: boolean }) => {
      nextId += 1;
      const ident = `:plugin.property.logseq-folio/${key}`;
      propIdentById.set(nextId, ident);
      createdProps.set(ident, {
        entityId: nextId,
        uuid: `uuid-${key}`,
        ident,
        title: key,
        type: opts?.type ?? 'default',
        cardinality: opts?.cardinality ?? 'one',
        hide: opts?.hide ?? false,
        classes: [],
      });
      return { id: nextId, ident, uuid: `uuid-${key}` };
    });
    const updateBlock = vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);
    const upsertBlockProperty = vi.fn<(...args: unknown[]) => Promise<void>>(async (id, prop, val) => {
      if (prop === ':logseq.property.class/properties' && Array.isArray(val)) {
        for (const tag of createdTags.values()) {
          if (tag.entityId === id) {
            createdTags.set(tag.ident, {
              ...tag,
              propertyIdents: (val as number[])
                .map((pid) => propIdentById.get(pid))
                .filter((ident): ident is string => ident !== undefined),
            });
          }
        }
      }
    });
    const createTag = vi.fn(async (name: string) => {
      nextId += 1;
      const ident = `:plugin.class.logseq-folio/${name}`;
      createdTags.set(ident, {
        entityId: nextId,
        uuid: `tag-uuid-${name}`,
        ident,
        title: name,
        extendsIdents: [],
        propertyIdents: [],
      });
      return { id: nextId, uuid: `tag-uuid-${name}`, ident, title: name };
    });
    const addTagExtends = vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);
    const addTagProperty = vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);

    const sdk = {
      Editor: {
        getProperty: vi.fn(async () => null),
        upsertProperty,
        updateBlock,
        upsertBlockProperty,
        getTag: vi.fn(async () => null),
        createTag,
        addTagExtends,
        addTagProperty,
      },
    } as unknown as ILSPluginUser;

    const config: GraphSharedConfigV3 = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
    const liveCatalog = (): GraphSchemaCatalog => ({
      propertiesByIdent: new Map(createdProps),
      tagsByIdent: new Map(createdTags),
    });

    const sharedResult = await runEffect(
      provisionSchemaAndMounts(config, liveCatalog(), { kind: 'shared' }),
      LogseqSdk.layer(sdk),
    );
    const rwResult = await runEffect(
      provisionSchemaAndMounts(sharedResult.updatedConfig, liveCatalog(), {
        kind: 'source',
        sourceId: 'readwise-reader',
      }),
      LogseqSdk.layer(sdk),
    );
    const result = await runEffect(
      provisionSchemaAndMounts(rwResult.updatedConfig, liveCatalog(), {
        kind: 'source',
        sourceId: 'zotero',
      }),
      LogseqSdk.layer(sdk),
    );

    const upsertedKeys = upsertProperty.mock.calls.map((c) => c[0]);
    expect(upsertedKeys).toContain('config');
    expect(upsertedKeys).toContain('source-anchors');
    expect(upsertedKeys).toContain('container-role');
    expect(upsertedKeys).toContain('sync-fingerprint');
    expect(upsertedKeys).toContain('sync-baseline');

    expect(upsertedKeys.filter((k) => k === 'tags')).toHaveLength(1);
    expect(upsertedKeys.filter((k) => k === 'collections')).toHaveLength(1);
    expect(upsertedKeys.filter((k) => k === 'reader-url')).toHaveLength(1);
    expect(upsertedKeys.filter((k) => k === 'zotero-url')).toHaveLength(1);
    expect(upsertedKeys.filter((k) => k === 'folio-sources')).toHaveLength(1);
    expect(upsertedKeys).toHaveLength(5 + 15);

    expect(updateBlock).toHaveBeenCalledTimes(15);
    const hideEmptyCalls = upsertBlockProperty.mock.calls.filter(
      (c) => c[1] === ':logseq.property/hide-empty-value',
    );
    expect(hideEmptyCalls).toHaveLength(15);
    for (const call of hideEmptyCalls) {
      expect(call[2]).toBe(true);
    }

    expect(createTag).toHaveBeenCalledTimes(3);
    expect(addTagExtends).not.toHaveBeenCalled();
    expect(addTagProperty).not.toHaveBeenCalled();

    const refMounted = createdTags.get(TAG_SPECS.reference.defaultIdent)!.propertyIdents;
    const dnMounted = createdTags.get(TAG_SPECS.documentNote.defaultIdent)!.propertyIdents;
    const hlMounted = createdTags.get(TAG_SPECS.highlight.defaultIdent)!.propertyIdents;
    const allMounted = [...refMounted, ...dnMounted, ...hlMounted];
    for (const internalSpec of Object.values(INTERNAL_PROPS)) {
      expect(allMounted).not.toContain(internalSpec.ident);
    }
    expect(
      allMounted.filter((ident) => ident === DEFAULT_PROP_TARGETS['zotero-url'].ident),
    ).toHaveLength(3);
    expect(
      allMounted.filter((ident) => ident === DEFAULT_PROP_TARGETS['reader-url'].ident),
    ).toHaveLength(2);
    expect(
      allMounted.filter((ident) => ident === DEFAULT_PROP_TARGETS.tags.ident),
    ).toHaveLength(2);
    expect(result.updatedConfig.bindings.props.readwiseTags).toEqual({
      enabled: true,
      target: {
        mode: 'default',
        defaultKey: 'tags',
        resolvedIdent: DEFAULT_PROP_TARGETS.tags.ident,
      },
    });
    expect(result.updatedConfig.bindings.props.zoteroTags).toEqual({
      enabled: true,
      target: {
        mode: 'default',
        defaultKey: 'tags',
        resolvedIdent: DEFAULT_PROP_TARGETS.tags.ident,
      },
    });
    expect(sharedResult.createdCount + rwResult.createdCount + result.createdCount).toBe(5 + 15 + 3);
  });

  it('deduplicates by target.defaultKey so unused collections is not created when zoteroCollections targets tags', async () => {
    let nextId = 300;
    const propIdentById = new Map<number, string>();
    const createdProps = new Map<string, SnapshotPropertySchema>();
    const createdTags = new Map<string, SnapshotTagSchema>();
    const upsertProperty = vi.fn(async (key: string, opts?: { type?: string; cardinality?: 'one' | 'many'; hide?: boolean }) => {
      nextId += 1;
      const ident = `:plugin.property.logseq-folio/${key}`;
      propIdentById.set(nextId, ident);
      createdProps.set(ident, {
        entityId: nextId,
        uuid: `uuid-${key}`,
        ident,
        title: key,
        type: opts?.type ?? 'default',
        cardinality: opts?.cardinality ?? 'one',
        hide: opts?.hide ?? false,
        classes: [],
      });
      return { id: nextId, ident, uuid: `uuid-${key}` };
    });
    const updateBlock = vi.fn(async () => undefined);
    const upsertBlockProperty = vi.fn<(...args: unknown[]) => Promise<void>>(async (id, prop, val) => {
      if (prop === ':logseq.property.class/properties' && Array.isArray(val)) {
        for (const tag of createdTags.values()) {
          if (tag.entityId === id) {
            createdTags.set(tag.ident, {
              ...tag,
              propertyIdents: (val as number[])
                .map((pid) => propIdentById.get(pid))
                .filter((ident): ident is string => ident !== undefined),
            });
          }
        }
      }
    });
    const createTag = vi.fn(async (name: string) => {
      nextId += 1;
      const ident = `:plugin.class.logseq-folio/${name}`;
      createdTags.set(ident, {
        entityId: nextId,
        uuid: `tag-uuid-${name}`,
        ident,
        title: name,
        extendsIdents: [],
        propertyIdents: [],
      });
      return { id: nextId, uuid: `tag-uuid-${name}`, ident, title: name };
    });
    const addTagProperty = vi.fn<(tag: string | number, prop: string | number) => Promise<void>>(
      async () => undefined,
    );
    const sdk = {
      Editor: {
        getProperty: vi.fn(async () => null),
        upsertProperty,
        updateBlock,
        upsertBlockProperty,
        getTag: vi.fn(async () => null),
        createTag,
        addTagProperty,
      },
    } as unknown as ILSPluginUser;

    const base = createDefaultGraphConfig('2026-12-18T00:00:00.000Z');
    const config: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        props: {
          ...base.bindings.props,
          zoteroCollections: {
            enabled: true,
            target: { mode: 'default', defaultKey: 'tags' },
          },
        },
      },
    };
    const liveCatalog = (): GraphSchemaCatalog => ({
      propertiesByIdent: new Map(createdProps),
      tagsByIdent: new Map(createdTags),
    });

    const sharedRes = await runEffect(
      provisionSchemaAndMounts(config, liveCatalog(), { kind: 'shared' }),
      LogseqSdk.layer(sdk),
    );
    const result = await runEffect(
      provisionSchemaAndMounts(sharedRes.updatedConfig, liveCatalog(), {
        kind: 'source',
        sourceId: 'zotero',
      }),
      LogseqSdk.layer(sdk),
    );
    const upsertedKeys = upsertProperty.mock.calls.map((c) => c[0]);
    expect(upsertedKeys).not.toContain('collections');
    expect(upsertedKeys.filter((k) => k === 'tags')).toHaveLength(1);
    expect(result.updatedConfig.bindings.props.zoteroCollections).toEqual({
      enabled: true,
      target: {
        mode: 'default',
        defaultKey: 'tags',
        resolvedIdent: DEFAULT_PROP_TARGETS.tags.ident,
      },
    });
    expect(addTagProperty).not.toHaveBeenCalled();
    const allMounted = [
      ...createdTags.get(TAG_SPECS.reference.defaultIdent)!.propertyIdents,
      ...createdTags.get(TAG_SPECS.documentNote.defaultIdent)!.propertyIdents,
      ...createdTags.get(TAG_SPECS.highlight.defaultIdent)!.propertyIdents,
    ];
    expect(
      allMounted.filter((ident) => ident === DEFAULT_PROP_TARGETS.tags.ident),
    ).toHaveLength(2);
  });

  it('A1: never calls upsertProperty, updateBlock, or hide-empty-value on existing or user-bound properties, and never removes existing tag properties', async () => {
    const upsertProperty = vi.fn(async () => ({ id: 999 }));
    const updateBlock = vi.fn(async () => undefined);
    const upsertBlockProperty = vi.fn(async () => undefined);
    const createTag = vi.fn(async () => null);
    const addTagExtends = vi.fn(async () => undefined);
    const addTagProperty = vi.fn<(tag: string | number, prop: string | number) => Promise<void>>(
      async () => undefined,
    );

    const propertiesByIdent = new Map();
    let id = 1;
    for (const spec of Object.values(INTERNAL_PROPS)) {
      id += 1;
      propertiesByIdent.set(spec.ident, {
        entityId: id,
        uuid: `u-${spec.key}`,
        ident: spec.ident,
        title: spec.key,
        type: spec.type,
        cardinality: spec.cardinality,
        hide: true,
        classes: [],
      });
    }
    for (const target of Object.values(DEFAULT_PROP_TARGETS)) {
      id += 1;
      propertiesByIdent.set(target.ident, {
        entityId: id,
        uuid: `u-${target.key}`,
        ident: target.ident,
        title: `User Renamed ${target.displayName}`,
        type: target.type,
        cardinality: target.cardinality,
        hide: false,
        classes: [],
      });
    }
    propertiesByIdent.set(':user.property/custom-author', {
      entityId: 500,
      uuid: 'u-custom-author',
      ident: ':user.property/custom-author',
      title: 'My Custom Author',
      type: 'node',
      cardinality: 'many',
      hide: false,
      hideEmptyValue: false,
      classes: [],
    });
    propertiesByIdent.set(':user.property/user-extra', {
      entityId: 501,
      uuid: 'u-user-extra',
      ident: ':user.property/user-extra',
      title: 'User Extra',
      type: 'default',
      cardinality: 'one',
      hide: false,
      classes: [],
    });

    const tagsByIdent = new Map([
      [
        TAG_SPECS.reference.defaultIdent,
        {
          entityId: 601,
          uuid: 'tag-ref',
          ident: TAG_SPECS.reference.defaultIdent,
          title: 'Reference',
          extendsIdents: [],
          propertyIdents: [
            ':user.property/user-extra',
            DEFAULT_PROP_TARGETS.title.ident,
            ':user.property/custom-author',
            DEFAULT_PROP_TARGETS['source-url'].ident,
            DEFAULT_PROP_TARGETS.publication.ident,
            DEFAULT_PROP_TARGETS.summary.ident,
            DEFAULT_PROP_TARGETS['published-date'].ident,
            DEFAULT_PROP_TARGETS['saved-at'].ident,
            DEFAULT_PROP_TARGETS.doi.ident,
            DEFAULT_PROP_TARGETS.isbn.ident,
            DEFAULT_PROP_TARGETS['citation-key'].ident,
            DEFAULT_PROP_TARGETS['folio-sources'].ident,
            DEFAULT_PROP_TARGETS.tags.ident,
            DEFAULT_PROP_TARGETS.collections.ident,
            DEFAULT_PROP_TARGETS['zotero-url'].ident,
          ],
        },
      ],
      [
        TAG_SPECS.documentNote.defaultIdent,
        {
          entityId: 602,
          uuid: 'tag-dn',
          ident: TAG_SPECS.documentNote.defaultIdent,
          title: 'DocumentNote',
          extendsIdents: [],
          propertyIdents: [DEFAULT_PROP_TARGETS['zotero-url'].ident],
        },
      ],
      [
        TAG_SPECS.highlight.defaultIdent,
        {
          entityId: 604,
          uuid: 'tag-hl',
          ident: TAG_SPECS.highlight.defaultIdent,
          title: 'Highlight',
          extendsIdents: [],
          propertyIdents: [
            DEFAULT_PROP_TARGETS.tags.ident,
            DEFAULT_PROP_TARGETS['reader-url'].ident,
            DEFAULT_PROP_TARGETS['zotero-url'].ident,
          ],
        },
      ],
    ]);

    const baseConfig = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
    const config: GraphSharedConfigV3 = {
      ...baseConfig,
      bindings: {
        ...baseConfig.bindings,
        props: {
          ...baseConfig.bindings.props,
          author: { enabled: true, target: { mode: 'existing', ident: ':user.property/custom-author' } },
        },
      },
    };

    const sdk = {
      Editor: {
        getProperty: vi.fn(async () => null),
        upsertProperty,
        updateBlock,
        upsertBlockProperty,
        getTag: vi.fn(async () => null),
        createTag,
        addTagExtends,
        addTagProperty,
      },
    } as unknown as ILSPluginUser;

    const result = await runEffect(
      provisionSchemaAndMounts(
        config,
        {
          propertiesByIdent,
          tagsByIdent,
        },
        { kind: 'shared' },
      ),
      LogseqSdk.layer(sdk),
    );

    expect(upsertProperty).not.toHaveBeenCalled();
    expect(updateBlock).not.toHaveBeenCalled();
    expect(createTag).not.toHaveBeenCalled();
    expect(addTagExtends).not.toHaveBeenCalled();
    expect(addTagProperty).not.toHaveBeenCalled();

    const refExistingIds = tagsByIdent
      .get(TAG_SPECS.reference.defaultIdent)!
      .propertyIdents.map((ident) => propertiesByIdent.get(ident)!.entityId);
    const readerUrlId = propertiesByIdent.get(DEFAULT_PROP_TARGETS['reader-url'].ident)!.entityId;
    expect(upsertBlockProperty).toHaveBeenCalledTimes(1);
    expect(upsertBlockProperty).toHaveBeenCalledWith(
      601,
      ':logseq.property.class/properties',
      [...refExistingIds, readerUrlId],
      { entityId: true, reset: true },
    );
    expect(result.createdCount).toBe(0);
    expect(result.writeCalls).toBe(1);
  });

  it('attachPropertiesToTag deduplicates IDs, preserves order, skips non-positive IDs, and no-ops when nothing new is added', async () => {
    const addTagProperty = vi.fn(async () => undefined);
    const upsertBlockProperty = vi.fn(async () => undefined);
    const sdk = {
      Editor: {
        addTagProperty,
        upsertBlockProperty,
      },
    } as unknown as ILSPluginUser;

    const addRes = await runEffect(
      attachPropertiesToTag(
        { id: 601, ident: TAG_SPECS.reference.defaultIdent, existingPropIds: [11, 22, 11, 0, -5] },
        [
          { id: 22, ident: DEFAULT_PROP_TARGETS.summary.ident },
          { id: 33, ident: DEFAULT_PROP_TARGETS.title.ident },
          { id: 33, ident: DEFAULT_PROP_TARGETS.title.ident },
          { id: 0, ident: ':invalid/zero' },
          { id: 1.5, ident: ':invalid/float' },
          { id: 44, ident: DEFAULT_PROP_TARGETS.author.ident },
        ],
      ),
      LogseqSdk.layer(sdk),
    );

    expect(addRes).toEqual({ writeCalls: 1 });
    expect(addTagProperty).not.toHaveBeenCalled();
    expect(upsertBlockProperty).toHaveBeenCalledTimes(1);
    expect(upsertBlockProperty).toHaveBeenCalledWith(
      601,
      ':logseq.property.class/properties',
      [11, 22, 33, 44],
      { entityId: true, reset: true },
    );

    upsertBlockProperty.mockClear();

    const noopRes = await runEffect(
      attachPropertiesToTag(
        { id: 601, ident: TAG_SPECS.reference.defaultIdent, existingPropIds: [11, 22] },
        [
          { id: 11, ident: DEFAULT_PROP_TARGETS.title.ident },
          { id: 22, ident: DEFAULT_PROP_TARGETS.author.ident },
          { id: -1, ident: ':invalid/neg' },
        ],
      ),
      LogseqSdk.layer(sdk),
    );

    expect(noopRes).toEqual({ writeCalls: 0 });
    expect(addTagProperty).not.toHaveBeenCalled();
    expect(upsertBlockProperty).not.toHaveBeenCalled();
  });

  it('attachPropertyToTag writes via upsertBlockProperty without calling addTagProperty and no-ops when already present', async () => {
    const addTagProperty = vi.fn(async () => undefined);
    const upsertBlockProperty = vi.fn(async () => undefined);
    const sdk = {
      Editor: {
        addTagProperty,
        upsertBlockProperty,
      },
    } as unknown as ILSPluginUser;

    const addRes = await runEffect(
      attachPropertyToTag(
        { id: 601, ident: TAG_SPECS.reference.defaultIdent, existingPropIds: [11, 22] },
        { id: 33, ident: DEFAULT_PROP_TARGETS.title.ident },
      ),
      LogseqSdk.layer(sdk),
    );

    expect(addRes).toEqual({ writeCalls: 1 });
    expect(addTagProperty).not.toHaveBeenCalled();
    expect(upsertBlockProperty).toHaveBeenCalledWith(
      601,
      ':logseq.property.class/properties',
      [11, 22, 33],
      { entityId: true, reset: true },
    );

    upsertBlockProperty.mockClear();

    const noopRes = await runEffect(
      attachPropertyToTag(
        { id: 601, ident: TAG_SPECS.reference.defaultIdent, existingPropIds: [11, 22, 33] },
        { id: 33, ident: DEFAULT_PROP_TARGETS.title.ident },
      ),
      LogseqSdk.layer(sdk),
    );

    expect(noopRes).toEqual({ writeCalls: 0 });
    expect(addTagProperty).not.toHaveBeenCalled();
    expect(upsertBlockProperty).not.toHaveBeenCalled();
  });

  it('skips creating and mounting disabled tags/properties, keeps shared defaultKey untouched for disabled sibling, and supports zero-enabled config', async () => {
    let nextId = 200;
    const createdProps = new Map<string, { id: number; uuid: string; ident: string }>();
    const createdTags = new Map<string, { id: number; uuid: string; ident: string }>();

    const upsertProperty = vi.fn(async (key: string) => {
      nextId += 1;
      const ident = `:plugin.property.logseq-folio/${key}`;
      const record = { id: nextId, ident, uuid: `uuid-${key}` };
      createdProps.set(ident, record);
      return record;
    });
    const getProperty = vi.fn(async (key: string) => {
      return createdProps.get(`:plugin.property.logseq-folio/${key}`) ?? null;
    });
    const updateBlock = vi.fn(async () => undefined);
    const upsertBlockProperty = vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);
    const createTag = vi.fn(async (name: string) => {
      nextId += 1;
      const ident = `:plugin.class.logseq-folio/${name}`;
      const record = { id: nextId, uuid: `tag-uuid-${name}`, ident, title: name };
      createdTags.set(ident, record);
      return record;
    });
    const getTag = vi.fn(async (ident: string) => createdTags.get(ident) ?? null);
    const addTagProperty = vi.fn<(tag: string | number, prop: string | number) => Promise<void>>(
      async () => undefined,
    );

    const sdk = {
      Editor: {
        getProperty,
        upsertProperty,
        updateBlock,
        upsertBlockProperty,
        getTag,
        createTag,
        addTagProperty,
      },
    } as unknown as ILSPluginUser;

    const base = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
    const zeroEnabledTags = { ...base.bindings.tags };
    for (const slot of PUBLIC_TAG_SLOTS) {
      zeroEnabledTags[slot] = { enabled: false, target: { mode: 'default' } };
    }
    const zeroEnabledSourceTags = {
      'readwise-reader': { ...base.bindings.sourceTags['readwise-reader'] },
      zotero: { ...base.bindings.sourceTags.zotero },
    };
    for (const sourceId of SOURCE_IDS) {
      for (const slot of PUBLIC_TAG_SLOTS) {
        zeroEnabledSourceTags[sourceId][slot] = { enabled: false, target: { mode: 'shared' } };
      }
    }
    const zeroEnabledProps = { ...base.bindings.props };
    for (const slot of PUBLIC_PROP_SLOTS) {
      zeroEnabledProps[slot] = {
        enabled: false,
        target: { mode: 'default', defaultKey: PROP_SPECS[slot].defaultKey },
      };
    }

    const zeroConfig: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        tags: zeroEnabledTags,
        sourceTags: zeroEnabledSourceTags,
        props: zeroEnabledProps,
      },
    };

    const zeroResult = await runEffect(
      provisionSchemaAndMounts(zeroConfig, emptyCatalog(), { kind: 'shared' }),
      LogseqSdk.layer(sdk),
    );
    expect(upsertProperty.mock.calls.map((c) => c[0])).toEqual([
      'config',
      'source-anchors',
      'container-role',
      'sync-fingerprint',
      'sync-baseline',
    ]);
    expect(createTag).not.toHaveBeenCalled();
    expect(addTagProperty).not.toHaveBeenCalled();
    expect(
      upsertBlockProperty.mock.calls.filter((c) => c[1] === ':logseq.property.class/properties'),
    ).toHaveLength(0);
    expect(zeroResult.createdCount).toBe(5);

    upsertProperty.mockClear();
    upsertBlockProperty.mockClear();
    createTag.mockClear();
    addTagProperty.mockClear();

    const partialConfig: GraphSharedConfigV3 = {
      ...zeroConfig,
      bindings: {
        ...zeroConfig.bindings,
        tags: {
          ...zeroConfig.bindings.tags,
          highlight: { enabled: true, target: { mode: 'default' } },
        },
        sourceTags: {
          ...zeroConfig.bindings.sourceTags,
          'readwise-reader': {
            ...zeroConfig.bindings.sourceTags['readwise-reader'],
            highlight: { enabled: true, target: { mode: 'shared' } },
          },
        },
        props: {
          ...zeroConfig.bindings.props,
          title: { enabled: true, target: { mode: 'default', defaultKey: 'title' } },
          readwiseTags: { enabled: true, target: { mode: 'default', defaultKey: 'tags' } },
        },
      },
    };

    const partialSharedResult = await runEffect(
      provisionSchemaAndMounts(partialConfig, emptyCatalog(), { kind: 'shared' }),
      LogseqSdk.layer(sdk),
    );
    const partialCatalog: GraphSchemaCatalog = {
      propertiesByIdent: new Map(
        Array.from(createdProps.values()).map((p) => [
          p.ident,
          {
            entityId: p.id,
            uuid: p.uuid,
            ident: p.ident,
            title: p.ident,
            type: p.ident.endsWith('/tags') ? 'node' : 'default',
            cardinality: p.ident.endsWith('/tags') ? 'many' : 'one',
            hide: false,
            classes: [],
          },
        ]),
      ),
      tagsByIdent: new Map(
        Array.from(createdTags.values()).map((t) => [
          t.ident,
          {
            entityId: t.id,
            uuid: t.uuid,
            ident: t.ident,
            title: t.ident,
            extendsIdents: [],
            propertyIdents: [],
          },
        ]),
      ),
    };
    const partialResult = await runEffect(
      provisionSchemaAndMounts(partialSharedResult.updatedConfig, partialCatalog, {
        kind: 'source',
        sourceId: 'readwise-reader',
      }),
      LogseqSdk.layer(sdk),
    );
    const partialPropKeys = upsertProperty.mock.calls.map((c) => c[0]);
    expect(partialPropKeys).toEqual(['title', 'tags']);
    expect(createTag.mock.calls.map((c) => c[0])).toEqual(['Highlight']);
    expect(addTagProperty).not.toHaveBeenCalled();
    const partialClassPropCalls = upsertBlockProperty.mock.calls.filter(
      (c) => c[1] === ':logseq.property.class/properties',
    );
    const titlePropId = createdProps.get(DEFAULT_PROP_TARGETS.title.ident)!.id;
    const tagsPropId = createdProps.get(DEFAULT_PROP_TARGETS.tags.ident)!.id;
    const highlightTagId = createdTags.get(TAG_SPECS.highlight.defaultIdent)!.id;
    expect(partialClassPropCalls).toEqual([
      [highlightTagId, ':logseq.property.class/properties', [tagsPropId], { entityId: true, reset: true }],
    ]);
    expect(partialResult.updatedConfig.bindings.props.zoteroTags).toEqual({
      enabled: false,
      target: { mode: 'default', defaultKey: 'tags' },
    });
    expect(partialResult.updatedConfig.bindings.props.readwiseTags).toEqual({
      enabled: true,
      target: { mode: 'default', defaultKey: 'tags', resolvedIdent: DEFAULT_PROP_TARGETS.tags.ident },
    });

    upsertProperty.mockClear();
    upsertBlockProperty.mockClear();
    createTag.mockClear();
    addTagProperty.mockClear();

    const reenabledConfig: GraphSharedConfigV3 = {
      ...partialResult.updatedConfig,
      bindings: {
        ...partialResult.updatedConfig.bindings,
        tags: {
          ...partialResult.updatedConfig.bindings.tags,
          reference: { enabled: true, target: { mode: 'default' } },
        },
        sourceTags: {
          ...partialResult.updatedConfig.bindings.sourceTags,
          'readwise-reader': {
            ...partialResult.updatedConfig.bindings.sourceTags['readwise-reader'],
            reference: { enabled: true, target: { mode: 'shared' } },
          },
          zotero: {
            ...partialResult.updatedConfig.bindings.sourceTags.zotero,
            reference: { enabled: true, target: { mode: 'shared' } },
          },
        },
        props: {
          ...partialResult.updatedConfig.bindings.props,
          zoteroTags: { enabled: true, target: { mode: 'default', defaultKey: 'tags' } },
        },
      },
    };

    const reenabledCatalog: GraphSchemaCatalog = {
      propertiesByIdent: new Map(
        Array.from(createdProps.values()).map((p) => [
          p.ident,
          {
            entityId: p.id,
            uuid: p.uuid,
            ident: p.ident,
            title: p.ident,
            type: p.ident.endsWith('/tags') ? 'node' : 'default',
            cardinality: p.ident.endsWith('/tags') ? 'many' : 'one',
            hide: false,
            classes: [],
          },
        ]),
      ),
      tagsByIdent: new Map(
        Array.from(createdTags.values()).map((t) => [
          t.ident,
          {
            entityId: t.id,
            uuid: t.uuid,
            ident: t.ident,
            title: t.ident,
            extendsIdents: [],
            propertyIdents: t.ident === TAG_SPECS.highlight.defaultIdent ? [DEFAULT_PROP_TARGETS.tags.ident] : [],
          },
        ]),
      ),
    };
    const reenabledShared = await runEffect(
      provisionSchemaAndMounts(reenabledConfig, reenabledCatalog, { kind: 'shared' }),
      LogseqSdk.layer(sdk),
    );
    const postSharedCatalog: GraphSchemaCatalog = {
      ...reenabledCatalog,
      tagsByIdent: new Map(
        Array.from(createdTags.values()).map((t) => [
          t.ident,
          {
            entityId: t.id,
            uuid: t.uuid,
            ident: t.ident,
            title: t.ident,
            extendsIdents: [],
            propertyIdents:
              t.ident === TAG_SPECS.highlight.defaultIdent
                ? [DEFAULT_PROP_TARGETS.tags.ident]
                : [DEFAULT_PROP_TARGETS.title.ident, DEFAULT_PROP_TARGETS.tags.ident],
          },
        ]),
      ),
    };
    const reenabledResult = await runEffect(
      provisionSchemaAndMounts(reenabledShared.updatedConfig, postSharedCatalog, {
        kind: 'source',
        sourceId: 'zotero',
      }),
      LogseqSdk.layer(sdk),
    );
    expect(upsertProperty).not.toHaveBeenCalled();
    expect(createTag.mock.calls.map((c) => c[0])).toEqual(['Reference']);
    expect(addTagProperty).not.toHaveBeenCalled();
    const reenabledClassPropCalls = upsertBlockProperty.mock.calls.filter(
      (c) => c[1] === ':logseq.property.class/properties',
    );
    const refTagId = createdTags.get(TAG_SPECS.reference.defaultIdent)!.id;
    expect(reenabledClassPropCalls).toEqual([
      [
        refTagId,
        ':logseq.property.class/properties',
        [titlePropId, tagsPropId],
        { entityId: true, reset: true },
      ],
    ]);
    expect(reenabledResult.updatedConfig.bindings.props.zoteroTags).toEqual({
      enabled: true,
      target: { mode: 'default', defaultKey: 'tags', resolvedIdent: DEFAULT_PROP_TARGETS.tags.ident },
    });
  });

  it('ignores recycled properties and tags when checking existing schema via SDK', async () => {
    const upsertProperty = vi.fn(async (key: string) => ({
      id: 901,
      ident: `:plugin.property.logseq-folio/${key}`,
      uuid: `fresh-prop-${key}`,
    }));
    const createTag = vi.fn(async (name: string) => ({
      id: 902,
      uuid: `fresh-tag-${name}`,
      ident: `:plugin.class.logseq-folio/${name}`,
      title: name,
    }));
    const sdk = {
      Editor: {
        getProperty: vi.fn(async (key: string) =>
          key === 'title'
            ? {
                id: 10,
                uuid: 'recycled-title-prop',
                ident: DEFAULT_PROP_TARGETS.title.ident,
                title: 'Title',
                ':logseq.property/deleted-at': 1798784992558,
              }
            : null,
        ),
        upsertProperty,
        updateBlock: vi.fn(async () => undefined),
        upsertBlockProperty: vi.fn(async () => undefined),
        getTag: vi.fn(async (ident: string) =>
          ident === TAG_SPECS.reference.defaultIdent
            ? {
                id: 20,
                uuid: 'recycled-ref-tag',
                ident: TAG_SPECS.reference.defaultIdent,
                title: 'Reference',
                properties: { ':logseq.property/deleted-at': 1798784992558 },
              }
            : null,
        ),
        createTag,
      },
    } as unknown as ILSPluginUser;

    const base = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
    const tags = { ...base.bindings.tags };
    for (const slot of PUBLIC_TAG_SLOTS) {
      tags[slot] = { enabled: slot === 'reference', target: { mode: 'default' } };
    }
    const props = { ...base.bindings.props };
    for (const slot of PUBLIC_PROP_SLOTS) {
      props[slot] = {
        enabled: slot === 'title',
        target: { mode: 'default', defaultKey: PROP_SPECS[slot].defaultKey },
      };
    }

    const result = await runEffect(
      provisionSchemaAndMounts(
        { ...base, bindings: { ...base.bindings, tags, props } },
        emptyCatalog(),
        { kind: 'shared' },
      ),
      LogseqSdk.layer(sdk),
    );
    expect(upsertProperty.mock.calls.map((c) => c[0])).toContain('title');
    expect(createTag).toHaveBeenCalledWith('Reference');
    expect(result.createdCount).toBe(5 + 1 + 1);
  });

  describe('scoped provisioning', () => {
    function createInMemorySchemaHarness(opts?: {
      readonly identForPropKey?: (key: string) => string;
    }) {
      let nextId = 1000;
      const propsByIdent = new Map<string, SnapshotPropertySchema>();
      const propIdentById = new Map<number, string>();
      const propByKey = new Map<string, SnapshotPropertySchema>();
      const tagsByIdent = new Map<string, SnapshotTagSchema>();
      const tagIdentById = new Map<number, string>();

      const getProperty = vi.fn(async (key: string) => {
        const found = propByKey.get(key);
        if (!found) {
          return null;
        }
        return {
          id: found.entityId,
          uuid: found.uuid,
          ident: found.ident,
          title: found.title,
        };
      });

      const upsertProperty = vi.fn(
        async (
          key: string,
          schema?: {
            type?: string;
            cardinality?: 'one' | 'many';
            hide?: boolean;
            public?: boolean;
          },
        ) => {
          nextId += 1;
          const ident = opts?.identForPropKey
            ? opts.identForPropKey(key)
            : `:plugin.property.logseq-folio/${key}`;
          const entry: SnapshotPropertySchema = {
            entityId: nextId,
            uuid: `uuid-${key}-${nextId}`,
            ident,
            title: key,
            type: schema?.type ?? 'default',
            cardinality: schema?.cardinality ?? 'one',
            hide: schema?.hide ?? false,
            classes: [],
          };
          propsByIdent.set(ident, entry);
          propIdentById.set(nextId, ident);
          propByKey.set(key, entry);
          return { id: entry.entityId, ident: entry.ident, uuid: entry.uuid };
        },
      );

      const updateBlock = vi.fn(async (id: number, title: string) => {
        const ident = propIdentById.get(id);
        if (!ident) {
          return;
        }
        const existing = propsByIdent.get(ident);
        if (existing) {
          propsByIdent.set(ident, { ...existing, title });
        }
      });

      const upsertBlockProperty = vi.fn(
        async (id: number, key: string, value: unknown) => {
          if (key === ':logseq.property.class/properties' && Array.isArray(value)) {
            const tagIdent = tagIdentById.get(id);
            if (!tagIdent) {
              return;
            }
            const existingTag = tagsByIdent.get(tagIdent);
            if (!existingTag) {
              return;
            }
            const propertyIdents = (value as number[])
              .map((propId) => propIdentById.get(propId))
              .filter((ident): ident is string => ident !== undefined);
            tagsByIdent.set(tagIdent, {
              ...existingTag,
              propertyIdents,
            });
          } else if (key === ':logseq.property/hide-empty-value') {
            const ident = propIdentById.get(id);
            if (!ident) {
              return;
            }
            const existing = propsByIdent.get(ident);
            if (existing) {
              propsByIdent.set(ident, { ...existing, hideEmptyValue: Boolean(value) });
            }
          }
        },
      );

      const getTag = vi.fn(async (ident: string) => {
        const existing = tagsByIdent.get(ident);
        if (!existing) {
          return null;
        }
        return {
          id: existing.entityId,
          uuid: existing.uuid,
          ident: existing.ident,
          title: existing.title,
        };
      });

      const createTag = vi.fn(async (name: string) => {
        nextId += 1;
        const ident = `:plugin.class.logseq-folio/${name}`;
        const entry: SnapshotTagSchema = {
          entityId: nextId,
          uuid: `tag-uuid-${name}-${nextId}`,
          ident,
          title: name,
          extendsIdents: [],
          propertyIdents: [],
        };
        tagsByIdent.set(ident, entry);
        tagIdentById.set(nextId, ident);
        return { id: entry.entityId, uuid: entry.uuid, ident: entry.ident, title: entry.title };
      });

      const addTagProperty = vi.fn(async () => undefined);

      const sdk = {
        Editor: {
          getProperty,
          upsertProperty,
          updateBlock,
          upsertBlockProperty,
          getTag,
          createTag,
          addTagProperty,
        },
      } as unknown as ILSPluginUser;

      const snapshotCatalog = (): GraphSchemaCatalog => ({
        propertiesByIdent: new Map(propsByIdent),
        tagsByIdent: new Map(
          Array.from(tagsByIdent.entries()).map(([ident, tag]) => [
            ident,
            { ...tag, propertyIdents: [...tag.propertyIdents] },
          ]),
        ),
      });

      const seedProp = (prop: SnapshotPropertySchema, key?: string) => {
        propsByIdent.set(prop.ident, prop);
        propIdentById.set(prop.entityId, prop.ident);
        if (key !== undefined) {
          propByKey.set(key, prop);
        }
      };

      const seedTag = (tag: SnapshotTagSchema) => {
        tagsByIdent.set(tag.ident, tag);
        tagIdentById.set(tag.entityId, tag.ident);
      };

      const clearMocks = () => {
        getProperty.mockClear();
        upsertProperty.mockClear();
        updateBlock.mockClear();
        upsertBlockProperty.mockClear();
        getTag.mockClear();
        createTag.mockClear();
        addTagProperty.mockClear();
      };

      return {
        sdk,
        spies: {
          getProperty,
          upsertProperty,
          updateBlock,
          upsertBlockProperty,
          getTag,
          createTag,
          addTagProperty,
        },
        propsByIdent,
        propIdentById,
        tagsByIdent,
        snapshotCatalog,
        seedProp,
        seedTag,
        clearMocks,
      };
    }

    it('shared scope creates internal props, public tags, and shared common props only with 0 source prop creations', async () => {
      const harness = createInMemorySchemaHarness();
      const config = createDefaultGraphConfig('2027-01-01T00:00:00.000Z');

      const result = await runEffect(
        provisionSchemaAndMounts(config, emptyCatalog(), { kind: 'shared' }),
        LogseqSdk.layer(harness.sdk),
      );

      const upsertedKeys = harness.spies.upsertProperty.mock.calls.map((c) => c[0]);
      for (const spec of Object.values(INTERNAL_PROPS)) {
        expect(upsertedKeys).toContain(spec.key);
      }
      for (const slot of SHARED_PROP_SLOTS) {
        expect(upsertedKeys).toContain(PROP_SPECS[slot].defaultKey);
      }
      expect(upsertedKeys).not.toContain('tags');
      expect(upsertedKeys).not.toContain('collections');
      expect(upsertedKeys).not.toContain('reader-url');
      expect(upsertedKeys).not.toContain('zotero-url');
      expect(upsertedKeys).toHaveLength(
        Object.values(INTERNAL_PROPS).length + SHARED_PROP_SLOTS.length,
      );

      expect(harness.spies.createTag.mock.calls.map((c) => c[0])).toEqual([
        'Reference',
        'DocumentNote',
        'Highlight',
      ]);

      const classPropCalls = harness.spies.upsertBlockProperty.mock.calls.filter(
        (c) => c[1] === ':logseq.property.class/properties',
      );
      expect(classPropCalls).toHaveLength(1);
      const refTag = harness.tagsByIdent.get(TAG_SPECS.reference.defaultIdent)!;
      expect(classPropCalls[0]?.[0]).toBe(refTag.entityId);
      expect(refTag.propertyIdents).toEqual(
        SHARED_PROP_SLOTS.map((slot) => DEFAULT_PROP_TARGETS[PROP_SPECS[slot].defaultKey].ident),
      );
      expect(harness.tagsByIdent.get(TAG_SPECS.documentNote.defaultIdent)!.propertyIdents).toEqual(
        [],
      );
      expect(harness.tagsByIdent.get(TAG_SPECS.highlight.defaultIdent)!.propertyIdents).toEqual([]);

      for (const tagSlot of PUBLIC_TAG_SLOTS) {
        const target = result.updatedConfig.bindings.tags[tagSlot].target;
        expect(target.mode === 'default' ? target.resolvedIdent : undefined).toBe(
          TAG_SPECS[tagSlot].defaultIdent,
        );
      }
      for (const slot of SHARED_PROP_SLOTS) {
        const target = result.updatedConfig.bindings.props[slot].target;
        expect(target.mode === 'default' ? target.resolvedIdent : undefined).toBe(
          DEFAULT_PROP_TARGETS[PROP_SPECS[slot].defaultKey].ident,
        );
      }
      for (const slot of [
        ...SOURCE_PROP_SLOTS['readwise-reader'],
        ...SOURCE_PROP_SLOTS.zotero,
      ]) {
        expect(result.updatedConfig.bindings.props[slot]).toEqual(config.bindings.props[slot]);
      }
      expect(result.createdCount).toBe(
        Object.values(INTERNAL_PROPS).length + SHARED_PROP_SLOTS.length + PUBLIC_TAG_SLOTS.length,
      );
    });

    it('readwise-reader source scope lazily creates Tags & Reader URL, mounts onto enabled Reference/Highlight, and creates 0 Zotero/shared items', async () => {
      const harness = createInMemorySchemaHarness();
      const baseConfig = createDefaultGraphConfig('2027-01-01T00:00:00.000Z');
      const sharedRes = await runEffect(
        provisionSchemaAndMounts(baseConfig, emptyCatalog(), { kind: 'shared' }),
        LogseqSdk.layer(harness.sdk),
      );
      harness.clearMocks();

      const rwRes = await runEffect(
        provisionSchemaAndMounts(sharedRes.updatedConfig, harness.snapshotCatalog(), {
          kind: 'source',
          sourceId: 'readwise-reader',
        }),
        LogseqSdk.layer(harness.sdk),
      );

      expect(harness.spies.upsertProperty.mock.calls.map((c) => c[0])).toEqual([
        'tags',
        'reader-url',
      ]);
      expect(harness.spies.createTag).not.toHaveBeenCalled();
      expect(harness.spies.getTag).not.toHaveBeenCalled();

      const classPropCalls = harness.spies.upsertBlockProperty.mock.calls.filter(
        (c) => c[1] === ':logseq.property.class/properties',
      );
      const refTag = harness.tagsByIdent.get(TAG_SPECS.reference.defaultIdent)!;
      const docNoteTag = harness.tagsByIdent.get(TAG_SPECS.documentNote.defaultIdent)!;
      const highlightTag = harness.tagsByIdent.get(TAG_SPECS.highlight.defaultIdent)!;

      expect(classPropCalls.map((c) => c[0])).toEqual([refTag.entityId, highlightTag.entityId]);
      expect(refTag.propertyIdents).toEqual([
        ...SHARED_PROP_SLOTS.map((slot) => DEFAULT_PROP_TARGETS[PROP_SPECS[slot].defaultKey].ident),
        DEFAULT_PROP_TARGETS.tags.ident,
        DEFAULT_PROP_TARGETS['reader-url'].ident,
      ]);
      expect(highlightTag.propertyIdents).toEqual([
        DEFAULT_PROP_TARGETS.tags.ident,
        DEFAULT_PROP_TARGETS['reader-url'].ident,
      ]);
      expect(docNoteTag.propertyIdents).toEqual([]);

      expect(rwRes.updatedConfig.bindings.props.readwiseTags).toEqual({
        enabled: true,
        target: {
          mode: 'default',
          defaultKey: 'tags',
          resolvedIdent: DEFAULT_PROP_TARGETS.tags.ident,
        },
      });
      expect(rwRes.updatedConfig.bindings.props.readerUrl).toEqual({
        enabled: true,
        target: {
          mode: 'default',
          defaultKey: 'reader-url',
          resolvedIdent: DEFAULT_PROP_TARGETS['reader-url'].ident,
        },
      });
      for (const slot of SOURCE_PROP_SLOTS.zotero) {
        expect(rwRes.updatedConfig.bindings.props[slot]).toEqual(
          sharedRes.updatedConfig.bindings.props[slot],
        );
      }
      expect(rwRes.updatedConfig.bindings.tags).toEqual(sharedRes.updatedConfig.bindings.tags);
      expect(rwRes.createdCount).toBe(2);
    });

    it('subsequent zotero source scope reuses existing Tags with 0 duplicate creations or mounts and creates only Collections & Zotero URL', async () => {
      const harness = createInMemorySchemaHarness();
      const baseConfig = createDefaultGraphConfig('2027-01-01T00:00:00.000Z');
      const sharedRes = await runEffect(
        provisionSchemaAndMounts(baseConfig, emptyCatalog(), { kind: 'shared' }),
        LogseqSdk.layer(harness.sdk),
      );
      const rwRes = await runEffect(
        provisionSchemaAndMounts(sharedRes.updatedConfig, harness.snapshotCatalog(), {
          kind: 'source',
          sourceId: 'readwise-reader',
        }),
        LogseqSdk.layer(harness.sdk),
      );
      harness.clearMocks();

      const onlyZoteroTagsConfig: GraphSharedConfigV3 = {
        ...rwRes.updatedConfig,
        bindings: {
          ...rwRes.updatedConfig.bindings,
          props: {
            ...rwRes.updatedConfig.bindings.props,
            zoteroCollections: {
              ...rwRes.updatedConfig.bindings.props.zoteroCollections,
              enabled: false,
            },
            zoteroUrl: {
              ...rwRes.updatedConfig.bindings.props.zoteroUrl,
              enabled: false,
            },
          },
        },
      };

      const tagsOnlyRes = await runEffect(
        provisionSchemaAndMounts(onlyZoteroTagsConfig, harness.snapshotCatalog(), {
          kind: 'source',
          sourceId: 'zotero',
        }),
        LogseqSdk.layer(harness.sdk),
      );
      expect(harness.spies.upsertProperty).not.toHaveBeenCalled();
      expect(harness.spies.upsertBlockProperty).not.toHaveBeenCalled();
      expect(tagsOnlyRes.createdCount).toBe(0);
      expect(tagsOnlyRes.writeCalls).toBe(0);
      expect(tagsOnlyRes.updatedConfig.bindings.props.zoteroTags).toEqual({
        enabled: true,
        target: {
          mode: 'default',
          defaultKey: 'tags',
          resolvedIdent: DEFAULT_PROP_TARGETS.tags.ident,
        },
      });

      harness.clearMocks();

      const zoteroRes = await runEffect(
        provisionSchemaAndMounts(rwRes.updatedConfig, harness.snapshotCatalog(), {
          kind: 'source',
          sourceId: 'zotero',
        }),
        LogseqSdk.layer(harness.sdk),
      );

      expect(harness.spies.upsertProperty.mock.calls.map((c) => c[0])).toEqual([
        'collections',
        'zotero-url',
      ]);
      expect(harness.spies.createTag).not.toHaveBeenCalled();

      const refTag = harness.tagsByIdent.get(TAG_SPECS.reference.defaultIdent)!;
      const docNoteTag = harness.tagsByIdent.get(TAG_SPECS.documentNote.defaultIdent)!;
      const highlightTag = harness.tagsByIdent.get(TAG_SPECS.highlight.defaultIdent)!;

      expect(
        refTag.propertyIdents.filter((ident) => ident === DEFAULT_PROP_TARGETS.tags.ident),
      ).toHaveLength(1);
      expect(refTag.propertyIdents).toContain(DEFAULT_PROP_TARGETS.collections.ident);
      expect(refTag.propertyIdents).toContain(DEFAULT_PROP_TARGETS['zotero-url'].ident);
      expect(refTag.propertyIdents).toContain(DEFAULT_PROP_TARGETS['reader-url'].ident);
      expect(docNoteTag.propertyIdents).toEqual([DEFAULT_PROP_TARGETS['zotero-url'].ident]);
      expect(highlightTag.propertyIdents).toEqual([
        DEFAULT_PROP_TARGETS.tags.ident,
        DEFAULT_PROP_TARGETS['reader-url'].ident,
        DEFAULT_PROP_TARGETS['zotero-url'].ident,
      ]);

      expect(zoteroRes.updatedConfig.bindings.props.zoteroTags).toEqual({
        enabled: true,
        target: {
          mode: 'default',
          defaultKey: 'tags',
          resolvedIdent: DEFAULT_PROP_TARGETS.tags.ident,
        },
      });
      expect(zoteroRes.updatedConfig.bindings.props.zoteroCollections).toEqual({
        enabled: true,
        target: {
          mode: 'default',
          defaultKey: 'collections',
          resolvedIdent: DEFAULT_PROP_TARGETS.collections.ident,
        },
      });
      expect(zoteroRes.updatedConfig.bindings.props.zoteroUrl).toEqual({
        enabled: true,
        target: {
          mode: 'default',
          defaultKey: 'zotero-url',
          resolvedIdent: DEFAULT_PROP_TARGETS['zotero-url'].ident,
        },
      });
      expect(zoteroRes.createdCount).toBe(2);
    });

    it('reverse order (zotero first, then readwise-reader) reuses Tags via sibling resolvedIdent even after zotero disables zoteroTags', async () => {
      const customTagsIdent = ':plugin.property.logseq-folio/tags-existing';
      const harness = createInMemorySchemaHarness({
        identForPropKey: (key) =>
          key === 'tags' ? customTagsIdent : `:plugin.property.logseq-folio/${key}`,
      });
      const baseConfig = createDefaultGraphConfig('2027-01-01T00:00:00.000Z');
      const sharedRes = await runEffect(
        provisionSchemaAndMounts(baseConfig, emptyCatalog(), { kind: 'shared' }),
        LogseqSdk.layer(harness.sdk),
      );
      const zoteroRes = await runEffect(
        provisionSchemaAndMounts(sharedRes.updatedConfig, harness.snapshotCatalog(), {
          kind: 'source',
          sourceId: 'zotero',
        }),
        LogseqSdk.layer(harness.sdk),
      );
      expect(zoteroRes.updatedConfig.bindings.props.zoteroTags).toEqual({
        enabled: true,
        target: {
          mode: 'default',
          defaultKey: 'tags',
          resolvedIdent: customTagsIdent,
        },
      });

      const zoteroDisabledTagsConfig: GraphSharedConfigV3 = {
        ...zoteroRes.updatedConfig,
        bindings: {
          ...zoteroRes.updatedConfig.bindings,
          props: {
            ...zoteroRes.updatedConfig.bindings.props,
            zoteroTags: {
              ...zoteroRes.updatedConfig.bindings.props.zoteroTags,
              enabled: false,
            },
          },
        },
      };
      harness.clearMocks();

      const rwRes = await runEffect(
        provisionSchemaAndMounts(zoteroDisabledTagsConfig, harness.snapshotCatalog(), {
          kind: 'source',
          sourceId: 'readwise-reader',
        }),
        LogseqSdk.layer(harness.sdk),
      );

      expect(harness.spies.upsertProperty.mock.calls.map((c) => c[0])).toEqual(['reader-url']);
      expect(rwRes.updatedConfig.bindings.props.readwiseTags).toEqual({
        enabled: true,
        target: {
          mode: 'default',
          defaultKey: 'tags',
          resolvedIdent: customTagsIdent,
        },
      });
      expect(rwRes.updatedConfig.bindings.props.zoteroTags).toEqual({
        enabled: false,
        target: {
          mode: 'default',
          defaultKey: 'tags',
          resolvedIdent: customTagsIdent,
        },
      });
      const highlightTag = harness.tagsByIdent.get(TAG_SPECS.highlight.defaultIdent)!;
      expect(highlightTag.propertyIdents.filter((ident) => ident === customTagsIdent)).toHaveLength(
        1,
      );
      expect(highlightTag.propertyIdents).toContain(DEFAULT_PROP_TARGETS['reader-url'].ident);
      expect(rwRes.createdCount).toBe(1);
    });

    it('shared scope on newly enabled Highlight or rebound Reference->Paper mounts ready sources only and never creates or mounts unready sources', async () => {
      const harness = createInMemorySchemaHarness();
      const initialConfig = createDefaultGraphConfig('2027-01-01T00:00:00.000Z');
      const withoutHighlightConfig: GraphSharedConfigV3 = {
        ...initialConfig,
        bindings: {
          ...initialConfig.bindings,
          tags: {
            ...initialConfig.bindings.tags,
            highlight: { enabled: false, target: { mode: 'default' } },
          },
        },
      };

      const sharedRes = await runEffect(
        provisionSchemaAndMounts(withoutHighlightConfig, emptyCatalog(), { kind: 'shared' }),
        LogseqSdk.layer(harness.sdk),
      );
      const rwRes = await runEffect(
        provisionSchemaAndMounts(sharedRes.updatedConfig, harness.snapshotCatalog(), {
          kind: 'source',
          sourceId: 'readwise-reader',
        }),
        LogseqSdk.layer(harness.sdk),
      );

      harness.seedProp({
        entityId: 5001,
        uuid: 'u-user-note',
        ident: ':user.property/user-note',
        title: 'User Note',
        type: 'default',
        cardinality: 'one',
        hide: false,
        classes: [],
      });
      harness.seedTag({
        entityId: 5002,
        uuid: 'tag-paper',
        ident: ':user.class/Paper',
        title: 'Paper',
        extendsIdents: [],
        propertyIdents: [':user.property/user-note'],
      });
      harness.clearMocks();

      const updatedTagConfig: GraphSharedConfigV3 = {
        ...rwRes.updatedConfig,
        bindings: {
          ...rwRes.updatedConfig.bindings,
          tags: {
            ...rwRes.updatedConfig.bindings.tags,
            reference: { enabled: true, target: { mode: 'existing', ident: ':user.class/Paper' } },
            highlight: { enabled: true, target: { mode: 'default' } },
          },
        },
      };

      const res = await runEffect(
        provisionSchemaAndMounts(updatedTagConfig, harness.snapshotCatalog(), { kind: 'shared' }),
        LogseqSdk.layer(harness.sdk),
      );

      expect(harness.spies.upsertProperty).not.toHaveBeenCalled();
      expect(harness.spies.createTag.mock.calls.map((c) => c[0])).toEqual(['Highlight']);

      const paperTag = harness.tagsByIdent.get(':user.class/Paper')!;
      expect(paperTag.propertyIdents).toEqual([
        ':user.property/user-note',
        ...SHARED_PROP_SLOTS.map((slot) => DEFAULT_PROP_TARGETS[PROP_SPECS[slot].defaultKey].ident),
        DEFAULT_PROP_TARGETS.tags.ident,
        DEFAULT_PROP_TARGETS['reader-url'].ident,
      ]);
      expect(paperTag.propertyIdents).not.toContain(DEFAULT_PROP_TARGETS.collections.ident);
      expect(paperTag.propertyIdents).not.toContain(DEFAULT_PROP_TARGETS['zotero-url'].ident);

      const highlightTag = harness.tagsByIdent.get(TAG_SPECS.highlight.defaultIdent)!;
      expect(highlightTag.propertyIdents).toEqual([
        DEFAULT_PROP_TARGETS.tags.ident,
        DEFAULT_PROP_TARGETS['reader-url'].ident,
      ]);
      expect(highlightTag.propertyIdents).not.toContain(DEFAULT_PROP_TARGETS['zotero-url'].ident);

      expect(harness.tagsByIdent.get(TAG_SPECS.documentNote.defaultIdent)!.propertyIdents).toEqual(
        [],
      );
      expect(res.createdCount).toBe(1);

      harness.seedTag({
        entityId: 5003,
        uuid: 'tag-book',
        ident: ':user.class/Book',
        title: 'Book',
        extendsIdents: [],
        propertyIdents: [],
      });
      harness.clearMocks();

      const onlyZoteroTagsEnabledConfig: GraphSharedConfigV3 = {
        ...res.updatedConfig,
        bindings: {
          ...res.updatedConfig.bindings,
          tags: {
            ...res.updatedConfig.bindings.tags,
            reference: { enabled: true, target: { mode: 'existing', ident: ':user.class/Book' } },
          },
          props: {
            ...res.updatedConfig.bindings.props,
            readwiseTags: { ...res.updatedConfig.bindings.props.readwiseTags, enabled: false },
          },
        },
      };

      await runEffect(
        provisionSchemaAndMounts(onlyZoteroTagsEnabledConfig, harness.snapshotCatalog(), {
          kind: 'shared',
        }),
        LogseqSdk.layer(harness.sdk),
      );

      const bookTag = harness.tagsByIdent.get(':user.class/Book')!;
      expect(bookTag.propertyIdents).not.toContain(DEFAULT_PROP_TARGETS.tags.ident);
      expect(bookTag.propertyIdents).toContain(DEFAULT_PROP_TARGETS['reader-url'].ident);
    });

    it('is idempotent on crash retry when properties already exist in catalog or SDK without saved resolvedIdent', async () => {
      const harness = createInMemorySchemaHarness();
      const baseConfig = createDefaultGraphConfig('2027-01-01T00:00:00.000Z');
      const sharedRes = await runEffect(
        provisionSchemaAndMounts(baseConfig, emptyCatalog(), { kind: 'shared' }),
        LogseqSdk.layer(harness.sdk),
      );

      harness.seedProp(
        {
          entityId: 7001,
          uuid: 'crashed-tags-uuid',
          ident: DEFAULT_PROP_TARGETS.tags.ident,
          title: 'Tags',
          type: 'node',
          cardinality: 'many',
          hide: false,
          classes: [],
        },
        'tags',
      );
      const refBefore = harness.tagsByIdent.get(TAG_SPECS.reference.defaultIdent)!;
      harness.seedTag({
        ...refBefore,
        propertyIdents: [...refBefore.propertyIdents, DEFAULT_PROP_TARGETS.tags.ident],
      });
      harness.clearMocks();

      const retryFromCatalog = await runEffect(
        provisionSchemaAndMounts(sharedRes.updatedConfig, harness.snapshotCatalog(), {
          kind: 'source',
          sourceId: 'readwise-reader',
        }),
        LogseqSdk.layer(harness.sdk),
      );

      expect(harness.spies.upsertProperty.mock.calls.map((c) => c[0])).toEqual(['reader-url']);
      expect(retryFromCatalog.updatedConfig.bindings.props.readwiseTags).toEqual({
        enabled: true,
        target: {
          mode: 'default',
          defaultKey: 'tags',
          resolvedIdent: DEFAULT_PROP_TARGETS.tags.ident,
        },
      });
      expect(retryFromCatalog.updatedConfig.bindings.props.readerUrl).toEqual({
        enabled: true,
        target: {
          mode: 'default',
          defaultKey: 'reader-url',
          resolvedIdent: DEFAULT_PROP_TARGETS['reader-url'].ident,
        },
      });
      expect(retryFromCatalog.createdCount).toBe(1);
      expect(
        harness.tagsByIdent
          .get(TAG_SPECS.reference.defaultIdent)!
          .propertyIdents.filter((ident) => ident === DEFAULT_PROP_TARGETS.tags.ident),
      ).toHaveLength(1);
      expect(harness.tagsByIdent.get(TAG_SPECS.highlight.defaultIdent)!.propertyIdents).toEqual([
        DEFAULT_PROP_TARGETS.tags.ident,
        DEFAULT_PROP_TARGETS['reader-url'].ident,
      ]);

      harness.clearMocks();
      const noopRetry = await runEffect(
        provisionSchemaAndMounts(retryFromCatalog.updatedConfig, harness.snapshotCatalog(), {
          kind: 'source',
          sourceId: 'readwise-reader',
        }),
        LogseqSdk.layer(harness.sdk),
      );
      expect(harness.spies.upsertProperty).not.toHaveBeenCalled();
      expect(harness.spies.upsertBlockProperty).not.toHaveBeenCalled();
      expect(noopRetry.createdCount).toBe(0);
      expect(noopRetry.writeCalls).toBe(0);

      const staleCatalogWithoutCollections: GraphSchemaCatalog = {
        propertiesByIdent: new Map(harness.snapshotCatalog().propertiesByIdent),
        tagsByIdent: new Map(harness.snapshotCatalog().tagsByIdent),
      };
      harness.seedProp(
        {
          entityId: 7002,
          uuid: 'sdk-only-collections-uuid',
          ident: DEFAULT_PROP_TARGETS.collections.ident,
          title: 'Collections',
          type: 'node',
          cardinality: 'many',
          hide: false,
          classes: [],
        },
        'collections',
      );
      harness.clearMocks();

      const retryFromSdk = await runEffect(
        provisionSchemaAndMounts(
          retryFromCatalog.updatedConfig,
          staleCatalogWithoutCollections,
          { kind: 'source', sourceId: 'zotero' },
        ),
        LogseqSdk.layer(harness.sdk),
      );
      expect(harness.spies.upsertProperty.mock.calls.map((c) => c[0])).toEqual(['zotero-url']);
      expect(retryFromSdk.updatedConfig.bindings.props.zoteroCollections).toEqual({
        enabled: true,
        target: {
          mode: 'default',
          defaultKey: 'collections',
          resolvedIdent: DEFAULT_PROP_TARGETS.collections.ident,
        },
      });
      expect(retryFromSdk.createdCount).toBe(1);
    });

    it('provisions source default flat tags without extends, isolates source prop mounts, and mounts common props on both shared and overridden ready tags', async () => {
      const harness = createInMemorySchemaHarness();
      const addTagExtends = vi.fn(async () => undefined);
      (harness.sdk.Editor as unknown as Record<string, unknown>).addTagExtends = addTagExtends;

      const base = createDefaultGraphConfig('2027-01-02T00:00:00.000Z');
      const sharedRes = await runEffect(
        provisionSchemaAndMounts(base, emptyCatalog(), { kind: 'shared' }),
        LogseqSdk.layer(harness.sdk),
      );

      harness.seedTag({
        entityId: 8001,
        uuid: 'tag-paper',
        ident: ':user.class/Paper',
        title: 'Paper',
        extendsIdents: [],
        propertyIdents: [],
      });

      const rwWithDefaultTagsConfig: GraphSharedConfigV3 = {
        ...sharedRes.updatedConfig,
        bindings: {
          ...sharedRes.updatedConfig.bindings,
          sourceTags: {
            ...sharedRes.updatedConfig.bindings.sourceTags,
            'readwise-reader': {
              reference: { enabled: true, target: { mode: 'default' } },
              documentNote: { enabled: true, target: { mode: 'default' } },
              highlight: { enabled: true, target: { mode: 'default' } },
            },
            zotero: {
              reference: { enabled: true, target: { mode: 'existing', ident: ':user.class/Paper' } },
              documentNote: { enabled: false, target: { mode: 'shared' } },
              highlight: { enabled: true, target: { mode: 'shared' } },
            },
          },
        },
      };

      harness.clearMocks();
      const rwRes = await runEffect(
        provisionSchemaAndMounts(rwWithDefaultTagsConfig, harness.snapshotCatalog(), {
          kind: 'source',
          sourceId: 'readwise-reader',
        }),
        LogseqSdk.layer(harness.sdk),
      );

      expect(harness.spies.createTag.mock.calls.map((c) => c[0])).toEqual([
        'ReadwiseReference',
        'ReadwiseDocumentNote',
        'ReadwiseHighlight',
      ]);
      expect(addTagExtends).not.toHaveBeenCalled();
      expect(rwRes.updatedConfig.bindings.sourceTags['readwise-reader']).toEqual({
        reference: {
          enabled: true,
          target: {
            mode: 'default',
            resolvedIdent: SOURCE_TAG_SPECS['readwise-reader'].reference.defaultIdent,
          },
        },
        documentNote: {
          enabled: true,
          target: {
            mode: 'default',
            resolvedIdent: SOURCE_TAG_SPECS['readwise-reader'].documentNote.defaultIdent,
          },
        },
        highlight: {
          enabled: true,
          target: {
            mode: 'default',
            resolvedIdent: SOURCE_TAG_SPECS['readwise-reader'].highlight.defaultIdent,
          },
        },
      });

      const rwRefTag = harness.tagsByIdent.get(
        SOURCE_TAG_SPECS['readwise-reader'].reference.defaultIdent,
      )!;
      expect(rwRefTag.extendsIdents).toEqual([]);
      expect(rwRefTag.propertyIdents).toEqual([
        ...SHARED_PROP_SLOTS.map((slot) => DEFAULT_PROP_TARGETS[PROP_SPECS[slot].defaultKey].ident),
        DEFAULT_PROP_TARGETS.tags.ident,
        DEFAULT_PROP_TARGETS['reader-url'].ident,
      ]);
      const rwHlTag = harness.tagsByIdent.get(
        SOURCE_TAG_SPECS['readwise-reader'].highlight.defaultIdent,
      )!;
      expect(rwHlTag.propertyIdents).toEqual([
        DEFAULT_PROP_TARGETS.tags.ident,
        DEFAULT_PROP_TARGETS['reader-url'].ident,
      ]);
      const sharedRefTag = harness.tagsByIdent.get(TAG_SPECS.reference.defaultIdent)!;
      expect(sharedRefTag.propertyIdents).not.toContain(DEFAULT_PROP_TARGETS['reader-url'].ident);
      expect(sharedRefTag.propertyIdents).not.toContain(DEFAULT_PROP_TARGETS.tags.ident);
      expect(harness.tagsByIdent.get(':user.class/Paper')!.propertyIdents).toEqual([]);

      harness.clearMocks();
      const zoteroRes = await runEffect(
        provisionSchemaAndMounts(rwRes.updatedConfig, harness.snapshotCatalog(), {
          kind: 'source',
          sourceId: 'zotero',
        }),
        LogseqSdk.layer(harness.sdk),
      );
      expect(harness.spies.createTag).not.toHaveBeenCalled();

      const paperTag = harness.tagsByIdent.get(':user.class/Paper')!;
      expect(paperTag.propertyIdents).toEqual([
        ...SHARED_PROP_SLOTS.map((slot) => DEFAULT_PROP_TARGETS[PROP_SPECS[slot].defaultKey].ident),
        DEFAULT_PROP_TARGETS.tags.ident,
        DEFAULT_PROP_TARGETS.collections.ident,
        DEFAULT_PROP_TARGETS['zotero-url'].ident,
      ]);
      expect(paperTag.propertyIdents).not.toContain(DEFAULT_PROP_TARGETS['reader-url'].ident);
      expect(harness.tagsByIdent.get(TAG_SPECS.documentNote.defaultIdent)!.propertyIdents).toEqual(
        [],
      );
      expect(harness.tagsByIdent.get(TAG_SPECS.highlight.defaultIdent)!.propertyIdents).toEqual([
        DEFAULT_PROP_TARGETS.tags.ident,
        DEFAULT_PROP_TARGETS['zotero-url'].ident,
      ]);
      expect(sharedRefTag.propertyIdents).not.toContain(DEFAULT_PROP_TARGETS.collections.ident);
      expect(sharedRefTag.propertyIdents).not.toContain(DEFAULT_PROP_TARGETS['zotero-url'].ident);

      harness.seedTag({
        entityId: 8002,
        uuid: 'tag-shared-article',
        ident: ':user.class/Article',
        title: 'Article',
        extendsIdents: [],
        propertyIdents: [],
      });
      harness.seedProp({
        entityId: 8003,
        uuid: 'prop-custom-folio-sources',
        ident: ':user.property/custom-sources',
        title: 'Custom Sources',
        type: 'default',
        cardinality: 'many',
        hide: false,
        classes: [],
      });

      const sharedRebindConfig: GraphSharedConfigV3 = {
        ...zoteroRes.updatedConfig,
        bindings: {
          ...zoteroRes.updatedConfig.bindings,
          tags: {
            ...zoteroRes.updatedConfig.bindings.tags,
            reference: { enabled: true, target: { mode: 'existing', ident: ':user.class/Article' } },
          },
          sourceTags: {
            ...zoteroRes.updatedConfig.bindings.sourceTags,
            'readwise-reader': {
              ...zoteroRes.updatedConfig.bindings.sourceTags['readwise-reader'],
              reference: { enabled: true, target: { mode: 'shared' } },
            },
          },
          props: {
            ...zoteroRes.updatedConfig.bindings.props,
            folioSources: {
              enabled: true,
              target: { mode: 'existing', ident: ':user.property/custom-sources' },
            },
          },
        },
      };

      harness.clearMocks();
      await runEffect(
        provisionSchemaAndMounts(sharedRebindConfig, harness.snapshotCatalog(), { kind: 'shared' }),
        LogseqSdk.layer(harness.sdk),
      );

      const articleTag = harness.tagsByIdent.get(':user.class/Article')!;
      expect(articleTag.propertyIdents).toContain(':user.property/custom-sources');
      expect(articleTag.propertyIdents).toContain(DEFAULT_PROP_TARGETS['reader-url'].ident);
      expect(articleTag.propertyIdents).toContain(DEFAULT_PROP_TARGETS.tags.ident);
      expect(articleTag.propertyIdents).not.toContain(DEFAULT_PROP_TARGETS.collections.ident);
      expect(articleTag.propertyIdents).not.toContain(DEFAULT_PROP_TARGETS['zotero-url'].ident);

      const updatedPaperTag = harness.tagsByIdent.get(':user.class/Paper')!;
      expect(updatedPaperTag.propertyIdents).toContain(':user.property/custom-sources');
      expect(updatedPaperTag.propertyIdents).not.toContain(DEFAULT_PROP_TARGETS['reader-url'].ident);
    });
  });
});
