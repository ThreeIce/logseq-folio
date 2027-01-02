import { describe, expect, it } from 'vitest';
import { createDefaultGraphConfig, type GraphSharedConfigV3 } from '../../src/config/graph-config';
import type {
  GraphSchemaCatalog,
  SnapshotPropertySchema,
  SnapshotTagSchema,
} from '../../src/domain/types';
import {
  auditLegacySchemaReferences,
  collectLegacySchemaEntities,
  extractLegacyShortSuffix,
  type LegacyRawReferenceEdge,
} from '../../src/migration/legacy-schema-audit';
import {
  LEGACY_ZOTERO_PROP_PREFIX,
  LEGACY_ZOTERO_TAG_PREFIX,
} from '../../src/migration/protected-legacy-schema';

function makeProp(
  entityId: number,
  suffix: string,
  title = suffix,
  options?: { readonly classes?: readonly string[]; readonly prefix?: string },
): SnapshotPropertySchema {
  const prefix = options?.prefix ?? LEGACY_ZOTERO_PROP_PREFIX;
  const ident = `${prefix}${suffix}`;
  return {
    entityId,
    uuid: `prop-uuid-${entityId}`,
    ident,
    title,
    type: 'default',
    cardinality: 'one',
    valueType: ':db.type/ref',
    hide: false,
    classes: options?.classes ?? [],
  };
}

function makeTag(
  entityId: number,
  suffix: string,
  title = suffix,
  options?: {
    readonly propertyIdents?: readonly string[];
    readonly extendsIdents?: readonly string[];
    readonly prefix?: string;
  },
): SnapshotTagSchema {
  const prefix = options?.prefix ?? LEGACY_ZOTERO_TAG_PREFIX;
  const ident = `${prefix}${suffix}`;
  return {
    entityId,
    uuid: `tag-uuid-${entityId}`,
    ident,
    title,
    extendsIdents: options?.extendsIdents ?? [],
    propertyIdents: options?.propertyIdents ?? [],
  };
}

function makeSchema(
  props: readonly SnapshotPropertySchema[],
  tags: readonly SnapshotTagSchema[],
): GraphSchemaCatalog {
  return {
    propertiesByIdent: new Map(props.map((p) => [p.ident, p])),
    tagsByIdent: new Map(tags.map((t) => [t.ident, t])),
  };
}

function makeEdge(
  targetEntityId: number,
  sourceEntityId: number,
  attrIdent: string,
  options?: {
    readonly sourcePageTitle?: string | null;
    readonly originKind?: 'ref_attr' | 'prop_usage';
    readonly sourceTitle?: string;
  },
): LegacyRawReferenceEdge {
  return {
    targetEntityId,
    sourceEntityId,
    sourceUuid: `src-uuid-${sourceEntityId}`,
    sourceTitle: options?.sourceTitle ?? `Entity ${sourceEntityId}`,
    sourcePageTitle: options?.sourcePageTitle ?? null,
    attrIdent,
    originKind: options?.originKind ?? 'ref_attr',
  };
}

describe('legacy-schema-audit', () => {
  it('extracts shortSuffix starting at the last slash and collects only legacy zotero entities', () => {
    expect(extractLegacyShortSuffix(`${LEGACY_ZOTERO_PROP_PREFIX}Title-old`)).toBe('/Title-old');
    expect(extractLegacyShortSuffix(`plugin.class.logseq-zoterolocal-plugin/Zotero`)).toBe(
      '/Zotero',
    );

    const schema = makeSchema(
      [
        makeProp(101, 'Title-old', 'Title-old'),
        makeProp(102, 'folio-title', 'Title', { prefix: ':plugin.property.logseq-folio/' }),
      ],
      [
        makeTag(201, 'Zotero', 'Zotero'),
        makeTag(202, 'Reference', 'Reference', { prefix: ':plugin.class.logseq-folio/' }),
      ],
    );

    const entities = collectLegacySchemaEntities(schema);
    expect(entities.map((e) => ({ ident: e.ident, shortSuffix: e.shortSuffix, kind: e.kind }))).toEqual(
      [
        {
          ident: `${LEGACY_ZOTERO_TAG_PREFIX}Zotero`,
          shortSuffix: '/Zotero',
          kind: 'tag',
        },
        {
          ident: `${LEGACY_ZOTERO_PROP_PREFIX}Title-old`,
          shortSuffix: '/Title-old',
          kind: 'property',
        },
      ],
    );
  });

  it('classifies clean legacy tag/prop mutual links, self-edges, and $$$views view-for as safeToDelete', () => {
    const legacyTag = makeTag(201, 'Zotero', 'Zotero');
    const legacyPropA = makeProp(101, 'zotero-code', 'zotero-code');
    const legacyPropB = makeProp(102, 'cite-key', 'cite-key');
    const schema = makeSchema([legacyPropA, legacyPropB], [legacyTag]);
    const config = createDefaultGraphConfig();

    const rawEdges: LegacyRawReferenceEdge[] = [
      makeEdge(101, 201, ':logseq.property.class/properties'),
      makeEdge(101, 201, ':block/refs'),
      makeEdge(102, 201, ':logseq.property.class/properties'),
      makeEdge(102, 201, ':block/refs'),
      makeEdge(201, 102, ':logseq.property/classes'),
      makeEdge(201, 201, ':block/refs'),
      makeEdge(201, 500, ':logseq.property/view-for', {
        sourcePageTitle: '$$$views',
        sourceTitle: 'All',
      }),
    ];

    const result = auditLegacySchemaReferences({
      schema,
      config,
      rawEdges,
      scannedAt: '2027-01-01T00:00:00.000Z',
    });

    expect(result.scannedAt).toBe('2027-01-01T00:00:00.000Z');
    expect(result.inUse).toEqual([]);
    expect(result.protectedItems).toEqual([]);
    expect(result.safeToDelete.map((e) => e.entityId)).toEqual([201, 102, 101]);
  });

  it('propagates liveness across candidate fixpoint and deduplicates multi-datom single sources', () => {
    const legacyTag = makeTag(201, 'Zotero', 'Zotero');
    const legacySubTag = makeTag(202, 'ZoteroSub', 'ZoteroSub');
    const legacyUnusedTag = makeTag(203, 'UnusedTag', 'UnusedTag');
    const legacyPropMounted = makeProp(101, 'cite-key', 'cite-key');
    const legacyPropSub = makeProp(102, 'doi', 'doi');
    const legacyPropUnused = makeProp(103, 'unused-prop', 'unused-prop');

    const schema = makeSchema(
      [legacyPropMounted, legacyPropSub, legacyPropUnused],
      [legacyTag, legacySubTag, legacyUnusedTag],
    );
    const config = createDefaultGraphConfig();

    const rawEdges: LegacyRawReferenceEdge[] = [
      makeEdge(201, 900, ':block/page', { sourceTitle: 'User note on Zotero tag' }),
      makeEdge(201, 900, ':block/parent', { sourceTitle: 'User note on Zotero tag' }),
      makeEdge(101, 201, ':logseq.property.class/properties'),
      makeEdge(101, 201, ':block/refs'),
      makeEdge(202, 101, ':logseq.property/classes'),
      makeEdge(102, 202, ':logseq.property.class/properties'),
      makeEdge(103, 203, ':logseq.property.class/properties'),
      makeEdge(103, 203, ':block/refs'),
    ];

    const result = auditLegacySchemaReferences({
      schema,
      config,
      rawEdges,
      scannedAt: '2027-01-01T00:00:00.000Z',
    });

    expect(result.inUse.map((item) => ({ id: item.entityId, refCount: item.refCount }))).toEqual([
      { id: 201, refCount: 1 },
      { id: 202, refCount: 1 },
      { id: 101, refCount: 1 },
      { id: 102, refCount: 1 },
    ]);
    expect(result.safeToDelete.map((item) => item.entityId)).toEqual([203, 103]);
  });

  it('protects only enabled direct bindings and treats protected items as external sources for candidates', () => {
    const protectedTag = makeTag(201, 'Zotero', 'Zotero');
    const disabledBoundTag = makeTag(202, 'OldNote', 'OldNote');
    const protectedProp = makeProp(101, 'doi', 'DOI');
    const mountedOnProtectedProp = makeProp(102, 'extra-field', 'extra-field');
    const disabledBoundProp = makeProp(103, 'isbn', 'ISBN');

    const schema = makeSchema(
      [protectedProp, mountedOnProtectedProp, disabledBoundProp],
      [protectedTag, disabledBoundTag],
    );

    const base = createDefaultGraphConfig();
    const config: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        tags: {
          ...base.bindings.tags,
          reference: {
            enabled: true,
            target: { mode: 'existing', ident: protectedTag.ident },
          },
          documentNote: {
            enabled: false,
            target: { mode: 'existing', ident: disabledBoundTag.ident },
          },
        },
        props: {
          ...base.bindings.props,
          doi: {
            enabled: true,
            target: { mode: 'existing', ident: protectedProp.ident },
          },
          isbn: {
            enabled: false,
            target: { mode: 'existing', ident: disabledBoundProp.ident },
          },
        },
      },
    };

    const rawEdges: LegacyRawReferenceEdge[] = [
      makeEdge(102, 201, ':logseq.property.class/properties'),
      makeEdge(102, 201, ':block/refs'),
    ];

    const result = auditLegacySchemaReferences({
      schema,
      config,
      rawEdges,
      scannedAt: '2027-01-01T00:00:00.000Z',
    });

    expect(
      result.protectedItems.map((item) => ({
        id: item.entityId,
        boundSlots: item.boundSlots,
      })),
    ).toEqual([
      { id: 201, boundSlots: ['reference'] },
      { id: 101, boundSlots: ['doi'] },
    ]);
    expect(result.inUse.map((item) => ({ id: item.entityId, refCount: item.refCount }))).toEqual([
      { id: 102, refCount: 1 },
    ]);
    expect(result.safeToDelete.map((item) => item.entityId)).toEqual([202, 103]);
  });

  it('treats multiClassDefaultTagIdents, surviving property.classes, and surviving extends as external non-protected refs', () => {
    const defaultTag = makeTag(201, 'AuthorLegacy', 'AuthorLegacy');
    const mountedOnDefaultProp = makeProp(101, 'author-note', 'author-note');
    const classTargetTag = makeTag(202, 'ClassTarget', 'ClassTarget');
    const extendTargetTag = makeTag(203, 'ExtendTarget', 'ExtendTarget');

    const schema = makeSchema(
      [mountedOnDefaultProp],
      [defaultTag, classTargetTag, extendTargetTag],
    );

    const base = createDefaultGraphConfig();
    const config: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        multiClassDefaultTagIdents: {
          author: defaultTag.ident,
          zoteroTags: defaultTag.ident,
        },
      },
    };

    const rawEdges: LegacyRawReferenceEdge[] = [
      makeEdge(101, 201, ':logseq.property.class/properties'),
      makeEdge(202, 701, ':logseq.property/classes'),
      makeEdge(203, 702, ':logseq.property.class/extends'),
    ];

    const result = auditLegacySchemaReferences({
      schema,
      config,
      rawEdges,
      scannedAt: '2027-01-01T00:00:00.000Z',
    });

    expect(result.protectedItems).toEqual([]);
    expect(result.safeToDelete).toEqual([]);
    expect(result.inUse.map((item) => ({ id: item.entityId, refCount: item.refCount }))).toEqual([
      { id: 201, refCount: 2 },
      { id: 202, refCount: 1 },
      { id: 203, refCount: 1 },
      { id: 101, refCount: 1 },
    ]);
  });

  it('deduplicates ref_attr and prop_usage coming from the same active source entity', () => {
    const legacyProp = makeProp(101, 'cite-key', 'cite-key');
    const schema = makeSchema([legacyProp], []);
    const config = createDefaultGraphConfig();

    const rawEdges: LegacyRawReferenceEdge[] = [
      makeEdge(101, 801, legacyProp.ident, { originKind: 'prop_usage' }),
      makeEdge(101, 801, ':block/refs', { originKind: 'ref_attr' }),
      makeEdge(101, 802, legacyProp.ident, { originKind: 'prop_usage' }),
    ];

    const result = auditLegacySchemaReferences({
      schema,
      config,
      rawEdges,
      scannedAt: '2027-01-01T00:00:00.000Z',
    });

    expect(result.inUse).toHaveLength(1);
    expect(result.inUse[0]?.refCount).toBe(2);
  });

  it('ignores non-view-for reference edges originating from the $$$views system page', () => {
    const legacyTag = makeTag(201, 'ZoteroRef', 'ZoteroRef');
    const legacyProp = makeProp(101, 'cite-key', 'cite-key');
    const schema = makeSchema([legacyProp], [legacyTag]);
    const config = createDefaultGraphConfig();

    const rawEdges: LegacyRawReferenceEdge[] = [
      makeEdge(201, 901, ':block/refs', {
        sourceTitle: 'Table view block',
        sourcePageTitle: '$$$views',
      }),
      makeEdge(101, 902, ':logseq.property.table/columns', {
        sourceTitle: '$$$views',
      }),
    ];

    const result = auditLegacySchemaReferences({
      schema,
      config,
      rawEdges,
      scannedAt: '2027-01-01T00:00:00.000Z',
    });

    expect(result.inUse).toEqual([]);
    expect(result.safeToDelete.map((item) => item.entityId)).toEqual([201, 101]);
  });

  it('ignores Logseq DB internal created-from-property edges on property-value entities', () => {
    const migratedProp = makeProp(101, 'zotero-code', 'zotero-code');
    const stillUsedProp = makeProp(102, 'key', 'key');
    const schema = makeSchema([migratedProp, stillUsedProp], []);
    const config = createDefaultGraphConfig();

    const rawEdges: LegacyRawReferenceEdge[] = [
      makeEdge(101, 810, ':logseq.property/created-from-property', {
        sourceTitle: 'MIGDOC01',
        sourcePageTitle: 'Legacy Happy Paper',
      }),
      makeEdge(102, 820, stillUsedProp.ident, {
        originKind: 'prop_usage',
        sourceTitle: 'Unmigrated Paper',
      }),
      makeEdge(102, 820, ':block/refs', {
        originKind: 'ref_attr',
        sourceTitle: 'Unmigrated Paper',
      }),
      makeEdge(102, 821, ':logseq.property/created-from-property', {
        sourceTitle: 'MIGDOC02',
        sourcePageTitle: 'Unmigrated Paper',
      }),
    ];

    const result = auditLegacySchemaReferences({
      schema,
      config,
      rawEdges,
      scannedAt: '2027-01-01T00:00:00.000Z',
    });

    expect(result.safeToDelete.map((item) => item.entityId)).toEqual([101]);
    expect(result.inUse.map((item) => ({ id: item.entityId, refCount: item.refCount }))).toEqual([
      { id: 102, refCount: 1 },
    ]);
  });

  it('protects legacy tags bound only by an enabled per-source tag slot and deduplicates shared/source slots', () => {
    const sourceOnlyTag = makeTag(201, 'ZoteroPaper', 'ZoteroPaper');
    const disabledSourceTag = makeTag(202, 'UnusedSourceTag', 'UnusedSourceTag');
    const sharedAndSourceTag = makeTag(203, 'SharedLegacy', 'SharedLegacy');

    const schema = makeSchema([], [sourceOnlyTag, disabledSourceTag, sharedAndSourceTag]);
    const base = createDefaultGraphConfig();
    const config: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        tags: {
          ...base.bindings.tags,
          highlight: {
            enabled: true,
            target: { mode: 'existing', ident: sharedAndSourceTag.ident },
          },
        },
        sourceTags: {
          ...base.bindings.sourceTags,
          zotero: {
            ...base.bindings.sourceTags.zotero,
            reference: {
              enabled: true,
              target: { mode: 'existing', ident: sourceOnlyTag.ident },
            },
            documentNote: {
              enabled: false,
              target: { mode: 'existing', ident: disabledSourceTag.ident },
            },
            highlight: {
              enabled: true,
              target: { mode: 'shared' },
            },
          },
        },
      },
    };

    const result = auditLegacySchemaReferences({
      schema,
      config,
      rawEdges: [],
      scannedAt: '2027-01-02T00:00:00.000Z',
    });

    expect(
      result.protectedItems.map((item) => ({
        id: item.entityId,
        boundSlots: item.boundSlots,
      })),
    ).toEqual([
      { id: 203, boundSlots: ['highlight'] },
      { id: 201, boundSlots: ['reference'] },
    ]);
    expect(result.safeToDelete.map((item) => item.entityId)).toEqual([202]);
  });
});
