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
  TAG_SPECS,
} from '../../src/domain/schema-specs';
import type { GraphSchemaCatalog } from '../../src/domain/types';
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
  it('creates missing internal props, deduplicated default public props (with A1 rename + hide-empty-value), 3 flat default tags, 0 extends, and mounts', async () => {
    let nextId = 100;
    const propIdentById = new Map<number, string>();
    const upsertProperty = vi.fn(async (key: string) => {
      nextId += 1;
      const ident = `:plugin.property.logseq-folio/${key}`;
      propIdentById.set(nextId, ident);
      return { id: nextId, ident, uuid: `uuid-${key}` };
    });
    const updateBlock = vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);
    const upsertBlockProperty = vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);
    const createTag = vi.fn(async (name: string) => {
      nextId += 1;
      return { id: nextId, uuid: `tag-uuid-${name}`, ident: `:plugin.class.logseq-folio/${name}`, title: name };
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

    const result = await runEffect(
      provisionSchemaAndMounts(config, emptyCatalog()),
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
    expect(upsertedKeys).toHaveLength(5 + 14);

    expect(updateBlock).toHaveBeenCalledTimes(14);
    const hideEmptyCalls = upsertBlockProperty.mock.calls.filter(
      (c) => c[1] === ':logseq.property/hide-empty-value',
    );
    expect(hideEmptyCalls).toHaveLength(14);
    for (const call of hideEmptyCalls) {
      expect(call[2]).toBe(true);
    }

    expect(createTag).toHaveBeenCalledTimes(3);
    expect(addTagExtends).not.toHaveBeenCalled();
    expect(addTagProperty).not.toHaveBeenCalled();

    const classPropCalls = upsertBlockProperty.mock.calls.filter(
      (c) => c[1] === ':logseq.property.class/properties',
    );
    expect(classPropCalls).toHaveLength(3);
    const createdTagIds = createTag.mock.results.map(async (r) => (await r.value).id);
    const resolvedTagIds = await Promise.all(createdTagIds);
    expect(classPropCalls.map((c) => c[0])).toEqual(resolvedTagIds);
    for (const call of classPropCalls) {
      expect(call[3]).toEqual({ entityId: true, reset: true });
    }

    const mountedIdents = classPropCalls.flatMap((c) =>
      (c[2] as number[]).map((id) => propIdentById.get(id)),
    );
    for (const internalSpec of Object.values(INTERNAL_PROPS)) {
      expect(mountedIdents).not.toContain(internalSpec.ident);
    }
    expect(
      mountedIdents.filter((ident) => ident === DEFAULT_PROP_TARGETS['zotero-url'].ident),
    ).toHaveLength(3);
    expect(
      mountedIdents.filter((ident) => ident === DEFAULT_PROP_TARGETS['reader-url'].ident),
    ).toHaveLength(2);
    expect(
      mountedIdents.filter((ident) => ident === DEFAULT_PROP_TARGETS.tags.ident),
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
    expect(result.createdCount).toBe(5 + 14 + 3);
    expect(result.writeCalls).toBe(5 + 14 * 3 + 3 + 3);
  });

  it('deduplicates by target.defaultKey so unused collections is not created when zoteroCollections targets tags', async () => {
    let nextId = 300;
    const propIdentById = new Map<number, string>();
    const upsertProperty = vi.fn(async (key: string) => {
      nextId += 1;
      const ident = `:plugin.property.logseq-folio/${key}`;
      propIdentById.set(nextId, ident);
      return { id: nextId, ident, uuid: `uuid-${key}` };
    });
    const updateBlock = vi.fn(async () => undefined);
    const upsertBlockProperty = vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);
    const createTag = vi.fn(async (name: string) => {
      nextId += 1;
      return { id: nextId, uuid: `tag-uuid-${name}`, ident: `:plugin.class.logseq-folio/${name}`, title: name };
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

    const result = await runEffect(
      provisionSchemaAndMounts(config, emptyCatalog()),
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
    const classPropCalls = upsertBlockProperty.mock.calls.filter(
      (c) => c[1] === ':logseq.property.class/properties',
    );
    expect(classPropCalls).toHaveLength(3);
    const mountedIdents = classPropCalls.flatMap((c) =>
      (c[2] as number[]).map((id) => propIdentById.get(id)),
    );
    expect(
      mountedIdents.filter((ident) => ident === DEFAULT_PROP_TARGETS.tags.ident),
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
      provisionSchemaAndMounts(config, {
        propertiesByIdent,
        tagsByIdent,
      }),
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
    const zeroEnabledProps = { ...base.bindings.props };
    for (const slot of PUBLIC_PROP_SLOTS) {
      zeroEnabledProps[slot] = {
        enabled: false,
        target: { mode: 'default', defaultKey: PROP_SPECS[slot].defaultKey },
      };
    }

    const zeroConfig: GraphSharedConfigV3 = {
      ...base,
      bindings: { ...base.bindings, tags: zeroEnabledTags, props: zeroEnabledProps },
    };

    const zeroResult = await runEffect(
      provisionSchemaAndMounts(zeroConfig, emptyCatalog()),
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
        props: {
          ...zeroConfig.bindings.props,
          title: { enabled: true, target: { mode: 'default', defaultKey: 'title' } },
          readwiseTags: { enabled: true, target: { mode: 'default', defaultKey: 'tags' } },
        },
      },
    };

    const partialResult = await runEffect(
      provisionSchemaAndMounts(partialConfig, emptyCatalog()),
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
        props: {
          ...partialResult.updatedConfig.bindings.props,
          zoteroTags: { enabled: true, target: { mode: 'default', defaultKey: 'tags' } },
        },
      },
    };

    const reenabledResult = await runEffect(
      provisionSchemaAndMounts(reenabledConfig, emptyCatalog()),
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
      [
        highlightTagId,
        ':logseq.property.class/properties',
        [tagsPropId],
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
      provisionSchemaAndMounts({ ...base, bindings: { ...base.bindings, tags, props } }, emptyCatalog()),
      LogseqSdk.layer(sdk),
    );
    expect(upsertProperty.mock.calls.map((c) => c[0])).toContain('title');
    expect(createTag).toHaveBeenCalledWith('Reference');
    expect(result.createdCount).toBe(5 + 1 + 1);
  });
});
