import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultGraphConfig, type GraphSharedConfigV1 } from '../../src/config/graph-config';
import { INTERNAL_PROPS, PROP_SPECS, TAG_SPECS } from '../../src/domain/schema-specs';
import type { GraphSchemaCatalog } from '../../src/domain/types';
import { attachPropertyToTag, provisionSchemaAndMounts } from '../../src/logseq/schema-manager';

function emptyCatalog(): GraphSchemaCatalog {
  return {
    propertiesByIdent: new Map(),
    tagsByIdent: new Map(),
  };
}

describe('schema-manager', () => {
  it('creates missing internal props, deduplicated default public props (with A1 rename + hide-empty-value), default tags, extends, and mounts', async () => {
    let nextId = 100;
    const upsertProperty = vi.fn(async (key: string) => {
      nextId += 1;
      return { id: nextId, ident: `:plugin.property.logseq-folio/${key}`, uuid: `uuid-${key}` };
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

    const config: GraphSharedConfigV1 = {
      ...createDefaultGraphConfig('2026-12-05T00:00:00.000Z'),
      features: { importReaderTags: true },
    };

    const result = await provisionSchemaAndMounts(sdk, config, emptyCatalog());

    const upsertedKeys = upsertProperty.mock.calls.map((c) => c[0]);
    expect(upsertedKeys).toContain('config');
    expect(upsertedKeys).toContain('source-anchors');
    expect(upsertedKeys).toContain('container-role');
    expect(upsertedKeys).toContain('sync-fingerprint');

    expect(upsertedKeys.filter((k) => k === 'tags')).toHaveLength(1);
    expect(upsertedKeys.filter((k) => k === 'reader-url')).toHaveLength(1);
    expect(upsertedKeys).toHaveLength(4 + 9);

    expect(updateBlock).toHaveBeenCalledTimes(9);
    expect(upsertBlockProperty).toHaveBeenCalledTimes(9);
    for (const call of upsertBlockProperty.mock.calls) {
      expect(call[1]).toBe(':logseq.property/hide-empty-value');
      expect(call[2]).toBe(true);
    }

    expect(createTag).toHaveBeenCalledTimes(5);
    expect(addTagExtends).toHaveBeenCalledTimes(2);
    expect(addTagExtends).toHaveBeenCalledWith('tag-uuid-ReadwiseNote', 'tag-uuid-DocumentNote');
    expect(addTagExtends).toHaveBeenCalledWith(
      'tag-uuid-ReadwiseHighlight',
      'tag-uuid-Highlight',
    );

    const mountedIdents = addTagProperty.mock.calls.map((c) => c[1]);
    for (const internalSpec of Object.values(INTERNAL_PROPS)) {
      expect(mountedIdents).not.toContain(internalSpec.ident);
    }
    expect(result.updatedConfig.bindings.props.docTags).toEqual({
      mode: 'default',
      resolvedIdent: PROP_SPECS.docTags.defaultIdent,
    });
    expect(result.updatedConfig.bindings.props.highlightTags).toEqual({
      mode: 'default',
      resolvedIdent: PROP_SPECS.highlightTags.defaultIdent,
    });
    expect(result.createdCount).toBe(4 + 9 + 5);
    expect(result.writeCalls).toBeGreaterThan(0);
  });

  it('A1: never calls upsertProperty, updateBlock, or hide-empty-value on existing or user-bound properties, and never removes existing tag properties', async () => {
    const upsertProperty = vi.fn(async () => ({ id: 999 }));
    const updateBlock = vi.fn(async () => undefined);
    const upsertBlockProperty = vi.fn(async () => undefined);
    const createTag = vi.fn(async () => null);
    const addTagExtends = vi.fn(async () => undefined);
    const addTagProperty = vi.fn(async () => undefined);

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
    for (const spec of Object.values(PROP_SPECS)) {
      if (propertiesByIdent.has(spec.defaultIdent)) {
        continue;
      }
      id += 1;
      propertiesByIdent.set(spec.defaultIdent, {
        entityId: id,
        uuid: `u-${spec.defaultKey}`,
        ident: spec.defaultIdent,
        title: `User Renamed ${spec.defaultDisplayName}`,
        type: spec.type,
        cardinality: spec.cardinality,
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
            PROP_SPECS.title.defaultIdent,
            ':user.property/custom-author',
            PROP_SPECS.sourceUrl.defaultIdent,
            PROP_SPECS.publication.defaultIdent,
            PROP_SPECS.summary.defaultIdent,
            PROP_SPECS.publishedDate.defaultIdent,
            PROP_SPECS.savedAt.defaultIdent,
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
          propertyIdents: [],
        },
      ],
      [
        TAG_SPECS.readwiseNote.defaultIdent,
        {
          entityId: 603,
          uuid: 'tag-rn',
          ident: TAG_SPECS.readwiseNote.defaultIdent,
          title: 'ReadwiseNote',
          extendsIdents: [TAG_SPECS.documentNote.defaultIdent],
          propertyIdents: [],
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
          propertyIdents: [],
        },
      ],
      [
        TAG_SPECS.readwiseHighlight.defaultIdent,
        {
          entityId: 605,
          uuid: 'tag-rhl',
          ident: TAG_SPECS.readwiseHighlight.defaultIdent,
          title: 'ReadwiseHighlight',
          extendsIdents: [TAG_SPECS.highlight.defaultIdent],
          propertyIdents: [PROP_SPECS.highlightReaderUrl.defaultIdent],
        },
      ],
    ]);

    const baseConfig = createDefaultGraphConfig('2026-12-05T00:00:00.000Z');
    const config: GraphSharedConfigV1 = {
      ...baseConfig,
      bindings: {
        ...baseConfig.bindings,
        props: {
          ...baseConfig.bindings.props,
          author: { mode: 'existing', ident: ':user.property/custom-author' },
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

    const result = await provisionSchemaAndMounts(sdk, config, {
      propertiesByIdent,
      tagsByIdent,
    });

    expect(upsertProperty).not.toHaveBeenCalled();
    expect(updateBlock).not.toHaveBeenCalled();
    expect(upsertBlockProperty).not.toHaveBeenCalled();
    expect(createTag).not.toHaveBeenCalled();
    expect(addTagExtends).not.toHaveBeenCalled();

    expect(addTagProperty).toHaveBeenCalledTimes(1);
    expect(addTagProperty).toHaveBeenCalledWith(601, PROP_SPECS.docReaderUrl.defaultIdent);
    expect(result.createdCount).toBe(0);
    expect(result.writeCalls).toBe(1);
  });

  it('A2: falls back to upsertBlockProperty(:logseq.property.class/properties) preserving existing user props when addTagProperty throws', async () => {
    const addTagProperty = vi.fn(async () => {
      throw new Error('Not a valid tag');
    });
    const upsertBlockProperty = vi.fn(async () => undefined);
    const sdk = {
      Editor: {
        addTagProperty,
        upsertBlockProperty,
      },
    } as unknown as ILSPluginUser;

    const res = await attachPropertyToTag(
      sdk,
      { id: 601, ident: TAG_SPECS.reference.defaultIdent, existingPropIds: [11, 22] },
      { id: 33, ident: PROP_SPECS.title.defaultIdent },
    );

    expect(res.usedFallback).toBe(true);
    expect(res.writeCalls).toBe(1);
    expect(addTagProperty).toHaveBeenCalledWith(601, PROP_SPECS.title.defaultIdent);
    expect(upsertBlockProperty).toHaveBeenCalledWith(
      601,
      ':logseq.property.class/properties',
      [11, 22, 33],
      { entityId: true, reset: true },
    );
  });
});
