import { describe, expect, it } from 'vitest';
import {
  createDefaultGraphConfig,
  type GraphSharedConfigV3,
} from '../../src/config/graph-config';
import {
  BUILTIN_CLASS_IDENTS,
  DEFAULT_PROP_TARGETS,
  SHARED_NODE_PROP_SLOTS,
  SOURCE_NODE_PROP_SLOTS,
  SOURCE_TAG_SPECS,
  TAG_SPECS,
} from '../../src/domain/schema-specs';
import type {
  GraphSchemaCatalog,
  SnapshotPropertySchema,
  SnapshotTagSchema,
} from '../../src/domain/types';
import {
  canonicalSourceTagKey,
  countPendingMultiClassSlots,
  hasScopedBindingChanges,
  isPropSlotMarked,
  isSourceTagSlotMarked,
  isTagSlotMarked,
  isTitleSanitizationFieldMarked,
} from '../../src/ui/schema-markers';

function makeCatalog(options?: {
  readonly tags?: readonly SnapshotTagSchema[];
  readonly props?: readonly SnapshotPropertySchema[];
}): GraphSchemaCatalog {
  const tagsByIdent = new Map<string, SnapshotTagSchema>();
  for (const tag of options?.tags ?? []) {
    tagsByIdent.set(tag.ident, tag);
  }
  const propertiesByIdent = new Map<string, SnapshotPropertySchema>();
  for (const prop of options?.props ?? []) {
    propertiesByIdent.set(prop.ident, prop);
  }
  return { propertiesByIdent, tagsByIdent };
}

function makeDefaultReadyCatalog(): GraphSchemaCatalog {
  const tags: SnapshotTagSchema[] = Object.values(TAG_SPECS).map((spec, index) => ({
    entityId: 10 + index,
    uuid: `tag-${spec.slot}`,
    ident: spec.defaultIdent,
    title: spec.defaultName,
    extendsIdents: [],
    propertyIdents: [],
  }));
  const props: SnapshotPropertySchema[] = Object.values(DEFAULT_PROP_TARGETS).map(
    (target, index) => ({
      entityId: 100 + index,
      uuid: `prop-${target.key}`,
      ident: target.ident,
      title: target.displayName,
      type: target.type,
      cardinality: target.cardinality,
      classes: [],
    }),
  );
  return makeCatalog({ tags, props });
}

describe('schema-markers', () => {
  describe('isTagSlotMarked', () => {
    it('marks enabled tags when graphUninitialized is true and leaves disabled tags unmarked', () => {
      const base = createDefaultGraphConfig('2026-12-01T00:00:00.000Z');
      const draft: GraphSharedConfigV3 = {
        ...base,
        bindings: {
          ...base.bindings,
          tags: {
            ...base.bindings.tags,
            highlight: { enabled: false, target: { mode: 'default' } },
          },
        },
      };

      expect(
        isTagSlotMarked({
          slot: 'reference',
          draftConfig: draft,
          persistedConfig: null,
          schemaCatalog: makeCatalog(),
          graphUninitialized: true,
        }),
      ).toBe(true);
      expect(
        isTagSlotMarked({
          slot: 'highlight',
          draftConfig: draft,
          persistedConfig: null,
          schemaCatalog: makeCatalog(),
          graphUninitialized: true,
        }),
      ).toBe(false);
    });

    it('marks tags missing in catalog, with default name conflict, or modified relative to persistedConfig', () => {
      const persisted = createDefaultGraphConfig('2026-12-01T00:00:00.000Z');
      const readyCatalog = makeDefaultReadyCatalog();

      expect(
        isTagSlotMarked({
          slot: 'reference',
          draftConfig: persisted,
          persistedConfig: persisted,
          schemaCatalog: readyCatalog,
          graphUninitialized: false,
        }),
      ).toBe(false);

      const missingCatalog = makeCatalog({
        tags: [...readyCatalog.tagsByIdent.values()].filter(
          (t) => t.ident !== TAG_SPECS.reference.defaultIdent,
        ),
        props: [...readyCatalog.propertiesByIdent.values()],
      });
      expect(
        isTagSlotMarked({
          slot: 'reference',
          draftConfig: persisted,
          persistedConfig: persisted,
          schemaCatalog: missingCatalog,
          graphUninitialized: false,
        }),
      ).toBe(true);

      const conflictCatalog = makeCatalog({
        tags: [
          {
            entityId: 99,
            uuid: 'u-conflict',
            ident: ':user.class/Reference',
            title: 'Reference',
            extendsIdents: [],
            propertyIdents: [],
          },
        ],
      });
      expect(
        isTagSlotMarked({
          slot: 'reference',
          draftConfig: persisted,
          persistedConfig: persisted,
          schemaCatalog: conflictCatalog,
          graphUninitialized: false,
        }),
      ).toBe(true);

      const disabledDraft: GraphSharedConfigV3 = {
        ...persisted,
        bindings: {
          ...persisted.bindings,
          tags: {
            ...persisted.bindings.tags,
            reference: { ...persisted.bindings.tags.reference, enabled: false },
          },
        },
      };
      expect(
        isTagSlotMarked({
          slot: 'reference',
          draftConfig: disabledDraft,
          persistedConfig: persisted,
          schemaCatalog: readyCatalog,
          graphUninitialized: false,
        }),
      ).toBe(true);

      const reboundCatalog = makeCatalog({
        tags: [
          ...readyCatalog.tagsByIdent.values(),
          {
            entityId: 77,
            uuid: 'u-custom',
            ident: ':user.class/MyRef',
            title: 'MyRef',
            extendsIdents: [],
            propertyIdents: [],
          },
        ],
        props: [...readyCatalog.propertiesByIdent.values()],
      });
      const reboundDraft: GraphSharedConfigV3 = {
        ...persisted,
        bindings: {
          ...persisted.bindings,
          tags: {
            ...persisted.bindings.tags,
            reference: { enabled: true, target: { mode: 'existing', ident: ':user.class/MyRef' } },
          },
        },
      };
      expect(
        isTagSlotMarked({
          slot: 'reference',
          draftConfig: reboundDraft,
          persistedConfig: persisted,
          schemaCatalog: reboundCatalog,
          graphUninitialized: false,
        }),
      ).toBe(true);
    });
  });

  describe('isSourceTagSlotMarked & canonicalSourceTagKey', () => {
    it('builds canonical keys for shared, default, and existing source tag targets', () => {
      const defaultIdent = SOURCE_TAG_SPECS['readwise-reader'].reference.defaultIdent;
      expect(canonicalSourceTagKey({ mode: 'shared' }, defaultIdent)).toBe('shared');
      expect(canonicalSourceTagKey({ mode: 'default' }, defaultIdent)).toBe(
        `default:${defaultIdent}`,
      );
      expect(
        canonicalSourceTagKey(
          { mode: 'default', resolvedIdent: ':plugin.class.logseq-folio/ReadwiseReference-2' },
          defaultIdent,
        ),
      ).toBe('default::plugin.class.logseq-folio/ReadwiseReference-2');
      expect(canonicalSourceTagKey({ mode: 'existing', ident: ':user.class/Paper' }, defaultIdent)).toBe(
        'existing::user.class/Paper',
      );
    });

    it('marks enabled source tags on graphUninitialized and leaves disabled ones unmarked', () => {
      const base = createDefaultGraphConfig('2026-12-01T00:00:00.000Z');
      const draft: GraphSharedConfigV3 = {
        ...base,
        bindings: {
          ...base.bindings,
          sourceTags: {
            ...base.bindings.sourceTags,
            'readwise-reader': {
              ...base.bindings.sourceTags['readwise-reader'],
              highlight: { enabled: false, target: { mode: 'shared' } },
            },
          },
        },
      };

      expect(
        isSourceTagSlotMarked({
          sourceId: 'readwise-reader',
          slot: 'reference',
          draftConfig: draft,
          persistedConfig: null,
          schemaCatalog: makeCatalog(),
          graphUninitialized: true,
        }),
      ).toBe(true);
      expect(
        isSourceTagSlotMarked({
          sourceId: 'readwise-reader',
          slot: 'highlight',
          draftConfig: draft,
          persistedConfig: null,
          schemaCatalog: makeCatalog(),
          graphUninitialized: true,
        }),
      ).toBe(false);
    });

    it('handles follow-shared healthy, shared disabled invalidation, missing shared tag, pending default, conflict, existing missing, and unsaved diffs', () => {
      const persisted = createDefaultGraphConfig('2026-12-01T00:00:00.000Z');
      const readyCatalog = makeDefaultReadyCatalog();

      expect(
        isSourceTagSlotMarked({
          sourceId: 'readwise-reader',
          slot: 'reference',
          draftConfig: persisted,
          persistedConfig: persisted,
          schemaCatalog: readyCatalog,
          graphUninitialized: false,
        }),
      ).toBe(false);

      const sharedDisabledConfig: GraphSharedConfigV3 = {
        ...persisted,
        bindings: {
          ...persisted.bindings,
          tags: {
            ...persisted.bindings.tags,
            reference: { ...persisted.bindings.tags.reference, enabled: false },
          },
        },
      };
      expect(
        isSourceTagSlotMarked({
          sourceId: 'readwise-reader',
          slot: 'reference',
          draftConfig: sharedDisabledConfig,
          persistedConfig: sharedDisabledConfig,
          schemaCatalog: readyCatalog,
          graphUninitialized: false,
        }),
      ).toBe(true);

      const missingSharedCatalog = makeCatalog({
        tags: [...readyCatalog.tagsByIdent.values()].filter(
          (tag) => tag.ident !== TAG_SPECS.reference.defaultIdent,
        ),
      });
      expect(
        isSourceTagSlotMarked({
          sourceId: 'readwise-reader',
          slot: 'reference',
          draftConfig: persisted,
          persistedConfig: persisted,
          schemaCatalog: missingSharedCatalog,
          graphUninitialized: false,
        }),
      ).toBe(true);

      const defaultSourceDraft: GraphSharedConfigV3 = {
        ...persisted,
        bindings: {
          ...persisted.bindings,
          sourceTags: {
            ...persisted.bindings.sourceTags,
            'readwise-reader': {
              ...persisted.bindings.sourceTags['readwise-reader'],
              reference: { enabled: true, target: { mode: 'default' } },
            },
          },
        },
      };
      expect(
        isSourceTagSlotMarked({
          sourceId: 'readwise-reader',
          slot: 'reference',
          draftConfig: defaultSourceDraft,
          persistedConfig: defaultSourceDraft,
          schemaCatalog: readyCatalog,
          graphUninitialized: false,
        }),
      ).toBe(true);

      const catalogWithSourceDefault = makeCatalog({
        tags: [
          ...readyCatalog.tagsByIdent.values(),
          {
            entityId: 50,
            uuid: 'u-rw-ref',
            ident: SOURCE_TAG_SPECS['readwise-reader'].reference.defaultIdent,
            title: SOURCE_TAG_SPECS['readwise-reader'].reference.defaultName,
            extendsIdents: [],
            propertyIdents: [],
          },
        ],
      });
      expect(
        isSourceTagSlotMarked({
          sourceId: 'readwise-reader',
          slot: 'reference',
          draftConfig: defaultSourceDraft,
          persistedConfig: defaultSourceDraft,
          schemaCatalog: catalogWithSourceDefault,
          graphUninitialized: false,
        }),
      ).toBe(false);

      const conflictSourceCatalog = makeCatalog({
        tags: [
          ...readyCatalog.tagsByIdent.values(),
          {
            entityId: 51,
            uuid: 'u-rw-conflict',
            ident: ':user.class/ReadwiseReference',
            title: 'ReadwiseReference',
            extendsIdents: [],
            propertyIdents: [],
          },
        ],
      });
      expect(
        isSourceTagSlotMarked({
          sourceId: 'readwise-reader',
          slot: 'reference',
          draftConfig: defaultSourceDraft,
          persistedConfig: defaultSourceDraft,
          schemaCatalog: conflictSourceCatalog,
          graphUninitialized: false,
        }),
      ).toBe(true);

      const existingSourceDraft: GraphSharedConfigV3 = {
        ...persisted,
        bindings: {
          ...persisted.bindings,
          sourceTags: {
            ...persisted.bindings.sourceTags,
            zotero: {
              ...persisted.bindings.sourceTags.zotero,
              reference: { enabled: true, target: { mode: 'existing', ident: ':user.class/Paper' } },
            },
          },
        },
      };
      expect(
        isSourceTagSlotMarked({
          sourceId: 'zotero',
          slot: 'reference',
          draftConfig: existingSourceDraft,
          persistedConfig: existingSourceDraft,
          schemaCatalog: readyCatalog,
          graphUninitialized: false,
        }),
      ).toBe(true);

      const catalogWithPaper = makeCatalog({
        tags: [
          ...readyCatalog.tagsByIdent.values(),
          {
            entityId: 60,
            uuid: 'u-paper',
            ident: ':user.class/Paper',
            title: 'Paper',
            extendsIdents: [],
            propertyIdents: [],
          },
        ],
      });
      expect(
        isSourceTagSlotMarked({
          sourceId: 'zotero',
          slot: 'reference',
          draftConfig: existingSourceDraft,
          persistedConfig: existingSourceDraft,
          schemaCatalog: catalogWithPaper,
          graphUninitialized: false,
        }),
      ).toBe(false);
      expect(
        isSourceTagSlotMarked({
          sourceId: 'zotero',
          slot: 'reference',
          draftConfig: existingSourceDraft,
          persistedConfig: persisted,
          schemaCatalog: catalogWithPaper,
          graphUninitialized: false,
        }),
      ).toBe(true);

      const disabledSourceDraft: GraphSharedConfigV3 = {
        ...persisted,
        bindings: {
          ...persisted.bindings,
          sourceTags: {
            ...persisted.bindings.sourceTags,
            zotero: {
              ...persisted.bindings.sourceTags.zotero,
              reference: { enabled: false, target: { mode: 'shared' } },
            },
          },
        },
      };
      expect(
        isSourceTagSlotMarked({
          sourceId: 'zotero',
          slot: 'reference',
          draftConfig: disabledSourceDraft,
          persistedConfig: persisted,
          schemaCatalog: readyCatalog,
          graphUninitialized: false,
        }),
      ).toBe(true);
    });
  });

  describe('isPropSlotMarked', () => {
    it('marks enabled props on graphUninitialized, missing, incompatible type/cardinality, and default name conflict', () => {
      const persisted = createDefaultGraphConfig('2026-12-01T00:00:00.000Z');
      const readyCatalog = makeDefaultReadyCatalog();

      expect(
        isPropSlotMarked({
          slot: 'title',
          draftConfig: persisted,
          persistedConfig: null,
          schemaCatalog: makeCatalog(),
          graphUninitialized: true,
        }),
      ).toBe(true);

      expect(
        isPropSlotMarked({
          slot: 'title',
          draftConfig: persisted,
          persistedConfig: persisted,
          schemaCatalog: readyCatalog,
          graphUninitialized: false,
        }),
      ).toBe(false);

      const missingSourceCatalog = makeCatalog({
        tags: [...readyCatalog.tagsByIdent.values()],
        props: [...readyCatalog.propertiesByIdent.values()].filter(
          (p) => p.ident !== DEFAULT_PROP_TARGETS['reader-url'].ident,
        ),
      });
      expect(
        isPropSlotMarked({
          slot: 'readerUrl',
          draftConfig: persisted,
          persistedConfig: persisted,
          schemaCatalog: missingSourceCatalog,
          graphUninitialized: false,
        }),
      ).toBe(true);

      const badTypeCatalog = makeCatalog({
        props: [
          {
            entityId: 101,
            uuid: 'p-url',
            ident: DEFAULT_PROP_TARGETS['source-url'].ident,
            title: 'Source URL',
            type: 'default',
            cardinality: 'one',
            classes: [],
          },
        ],
      });
      expect(
        isPropSlotMarked({
          slot: 'sourceUrl',
          draftConfig: persisted,
          persistedConfig: persisted,
          schemaCatalog: badTypeCatalog,
          graphUninitialized: false,
        }),
      ).toBe(true);

      const badCardCatalog = makeCatalog({
        props: [
          {
            entityId: 102,
            uuid: 'p-tags',
            ident: DEFAULT_PROP_TARGETS.tags.ident,
            title: 'Tags',
            type: 'node',
            cardinality: 'one',
            classes: [],
          },
        ],
      });
      expect(
        isPropSlotMarked({
          slot: 'readwiseTags',
          draftConfig: persisted,
          persistedConfig: persisted,
          schemaCatalog: badCardCatalog,
          graphUninitialized: false,
        }),
      ).toBe(true);

      const conflictCatalog = makeCatalog({
        props: [
          {
            entityId: 103,
            uuid: 'p-conflict',
            ident: ':user.property/Title',
            title: 'Title',
            type: 'default',
            cardinality: 'one',
            classes: [],
          },
        ],
      });
      expect(
        isPropSlotMarked({
          slot: 'title',
          draftConfig: persisted,
          persistedConfig: persisted,
          schemaCatalog: conflictCatalog,
          graphUninitialized: false,
        }),
      ).toBe(true);
    });

    it('resolves sibling default resolvedIdent for cross-source shared Tags', () => {
      const base = createDefaultGraphConfig('2026-12-01T00:00:00.000Z');
      const configWithResolvedSibling: GraphSharedConfigV3 = {
        ...base,
        bindings: {
          ...base.bindings,
          props: {
            ...base.bindings.props,
            readwiseTags: {
              enabled: true,
              target: {
                mode: 'default',
                defaultKey: 'tags',
                resolvedIdent: ':plugin.property.logseq-folio/tags-2',
              },
            },
          },
        },
      };
      const catalog = makeCatalog({
        props: [
          {
            entityId: 500,
            uuid: 'p-tags-2',
            ident: ':plugin.property.logseq-folio/tags-2',
            title: 'Tags',
            type: 'node',
            cardinality: 'many',
            classes: [],
          },
        ],
      });

      expect(
        isPropSlotMarked({
          slot: 'zoteroTags',
          draftConfig: configWithResolvedSibling,
          persistedConfig: configWithResolvedSibling,
          schemaCatalog: catalog,
          graphUninitialized: false,
        }),
      ).toBe(false);
    });

    it('marks multi-class node props with missing, invalid, or edited default tag, and marks edited sub-options', () => {
      const base = createDefaultGraphConfig('2026-12-01T00:00:00.000Z');
      const catalog = makeCatalog({
        props: [
          ...makeDefaultReadyCatalog().propertiesByIdent.values(),
          {
            entityId: 201,
            uuid: 'p-author',
            ident: ':user.property/creator',
            title: 'Creator',
            type: 'node',
            cardinality: 'many',
            classes: [BUILTIN_CLASS_IDENTS.page, ':user.class/Person', ':user.class/Org'],
          },
        ],
      });

      const persisted: GraphSharedConfigV3 = {
        ...base,
        bindings: {
          ...base.bindings,
          props: {
            ...base.bindings.props,
            author: { enabled: true, target: { mode: 'existing', ident: ':user.property/creator' } },
          },
          multiClassDefaultTagIdents: { author: ':user.class/Person' },
        },
      };

      expect(
        isPropSlotMarked({
          slot: 'author',
          draftConfig: persisted,
          persistedConfig: persisted,
          schemaCatalog: catalog,
          graphUninitialized: false,
        }),
      ).toBe(false);

      const missingDefault: GraphSharedConfigV3 = {
        ...persisted,
        bindings: {
          ...persisted.bindings,
          multiClassDefaultTagIdents: {},
        },
      };
      expect(
        isPropSlotMarked({
          slot: 'author',
          draftConfig: missingDefault,
          persistedConfig: missingDefault,
          schemaCatalog: catalog,
          graphUninitialized: false,
        }),
      ).toBe(true);

      const invalidDefault: GraphSharedConfigV3 = {
        ...persisted,
        bindings: {
          ...persisted.bindings,
          multiClassDefaultTagIdents: { author: ':user.class/Removed' },
        },
      };
      expect(
        isPropSlotMarked({
          slot: 'author',
          draftConfig: invalidDefault,
          persistedConfig: invalidDefault,
          schemaCatalog: catalog,
          graphUninitialized: false,
        }),
      ).toBe(true);

      const editedDefault: GraphSharedConfigV3 = {
        ...persisted,
        bindings: {
          ...persisted.bindings,
          multiClassDefaultTagIdents: { author: ':user.class/Org' },
        },
      };
      expect(
        isPropSlotMarked({
          slot: 'author',
          draftConfig: editedDefault,
          persistedConfig: persisted,
          schemaCatalog: catalog,
          graphUninitialized: false,
        }),
      ).toBe(true);

      const editedAuthorOption: GraphSharedConfigV3 = {
        ...persisted,
        bindings: {
          ...persisted.bindings,
          propOptions: {
            ...persisted.bindings.propOptions,
            author: { includeAllCreatorRoles: true },
          },
        },
      };
      expect(
        isPropSlotMarked({
          slot: 'author',
          draftConfig: editedAuthorOption,
          persistedConfig: persisted,
          schemaCatalog: catalog,
          graphUninitialized: false,
        }),
      ).toBe(true);

      const editedZoteroOption: GraphSharedConfigV3 = {
        ...persisted,
        bindings: {
          ...persisted.bindings,
          propOptions: {
            ...persisted.bindings.propOptions,
            zoteroTags: { excludeAutoTags: false },
          },
        },
      };
      expect(
        isPropSlotMarked({
          slot: 'zoteroTags',
          draftConfig: editedZoteroOption,
          persistedConfig: persisted,
          schemaCatalog: catalog,
          graphUninitialized: false,
        }),
      ).toBe(true);
    });
  });

  describe('isTitleSanitizationFieldMarked', () => {
    it('marks all fields when graphUninitialized and only modified fields otherwise', () => {
      const persisted = createDefaultGraphConfig('2026-12-01T00:00:00.000Z').titleSanitization;

      expect(
        isTitleSanitizationFieldMarked({
          field: 'slashReplacement',
          draft: persisted,
          persisted: null,
          graphUninitialized: true,
        }),
      ).toBe(true);
      expect(
        isTitleSanitizationFieldMarked({
          field: 'hashReplacement',
          draft: persisted,
          persisted: null,
          graphUninitialized: true,
        }),
      ).toBe(true);
      expect(
        isTitleSanitizationFieldMarked({
          field: 'preserveTaxonomyHierarchy',
          draft: persisted,
          persisted: null,
          graphUninitialized: true,
        }),
      ).toBe(true);

      expect(
        isTitleSanitizationFieldMarked({
          field: 'slashReplacement',
          draft: persisted,
          persisted: null,
          graphUninitialized: false,
        }),
      ).toBe(false);

      const edited = { ...persisted, hashReplacement: '-', preserveTaxonomyHierarchy: false };
      expect(
        isTitleSanitizationFieldMarked({
          field: 'slashReplacement',
          draft: edited,
          persisted,
          graphUninitialized: false,
        }),
      ).toBe(false);
      expect(
        isTitleSanitizationFieldMarked({
          field: 'hashReplacement',
          draft: edited,
          persisted,
          graphUninitialized: false,
        }),
      ).toBe(true);
      expect(
        isTitleSanitizationFieldMarked({
          field: 'preserveTaxonomyHierarchy',
          draft: edited,
          persisted,
          graphUninitialized: false,
        }),
      ).toBe(true);
    });
  });

  describe('hasScopedBindingChanges & countPendingMultiClassSlots', () => {
    it('isolates binding changes strictly by shared vs source scope', () => {
      const base = createDefaultGraphConfig('2026-12-01T00:00:00.000Z');
      expect(hasScopedBindingChanges(null, base, { kind: 'shared' })).toBe(false);

      const rwChanged: GraphSharedConfigV3 = {
        ...base,
        bindings: {
          ...base.bindings,
          props: {
            ...base.bindings.props,
            readerUrl: { enabled: false, target: { mode: 'default', defaultKey: 'reader-url' } },
          },
        },
      };
      expect(hasScopedBindingChanges(base, rwChanged, { kind: 'shared' })).toBe(false);
      expect(
        hasScopedBindingChanges(base, rwChanged, { kind: 'source', sourceId: 'readwise-reader' }),
      ).toBe(true);
      expect(hasScopedBindingChanges(base, rwChanged, { kind: 'source', sourceId: 'zotero' })).toBe(
        false,
      );

      const sharedTagChanged: GraphSharedConfigV3 = {
        ...base,
        bindings: {
          ...base.bindings,
          tags: {
            ...base.bindings.tags,
            highlight: { enabled: false, target: { mode: 'default' } },
          },
        },
      };
      expect(hasScopedBindingChanges(base, sharedTagChanged, { kind: 'shared' })).toBe(true);
      expect(
        hasScopedBindingChanges(base, sharedTagChanged, {
          kind: 'source',
          sourceId: 'readwise-reader',
        }),
      ).toBe(false);

      const rwSourceTagChanged: GraphSharedConfigV3 = {
        ...base,
        bindings: {
          ...base.bindings,
          sourceTags: {
            ...base.bindings.sourceTags,
            'readwise-reader': {
              ...base.bindings.sourceTags['readwise-reader'],
              reference: { enabled: true, target: { mode: 'default' } },
            },
          },
        },
      };
      expect(hasScopedBindingChanges(base, rwSourceTagChanged, { kind: 'shared' })).toBe(false);
      expect(
        hasScopedBindingChanges(base, rwSourceTagChanged, {
          kind: 'source',
          sourceId: 'readwise-reader',
        }),
      ).toBe(true);
      expect(
        hasScopedBindingChanges(base, rwSourceTagChanged, {
          kind: 'source',
          sourceId: 'zotero',
        }),
      ).toBe(false);

      const zoteroSourceTagDisabled: GraphSharedConfigV3 = {
        ...base,
        bindings: {
          ...base.bindings,
          sourceTags: {
            ...base.bindings.sourceTags,
            zotero: {
              ...base.bindings.sourceTags.zotero,
              highlight: { enabled: false, target: { mode: 'shared' } },
            },
          },
        },
      };
      expect(
        hasScopedBindingChanges(base, zoteroSourceTagDisabled, {
          kind: 'source',
          sourceId: 'zotero',
        }),
      ).toBe(true);
      expect(
        hasScopedBindingChanges(base, zoteroSourceTagDisabled, {
          kind: 'source',
          sourceId: 'readwise-reader',
        }),
      ).toBe(false);

      const optionsOnlyChanged: GraphSharedConfigV3 = {
        ...base,
        titleSanitization: { ...base.titleSanitization, slashReplacement: '-' },
        bindings: {
          ...base.bindings,
          propOptions: {
            author: { includeAllCreatorRoles: true },
            zoteroTags: { excludeAutoTags: false },
          },
        },
      };
      expect(hasScopedBindingChanges(base, optionsOnlyChanged, { kind: 'shared' })).toBe(false);
      expect(
        hasScopedBindingChanges(base, optionsOnlyChanged, { kind: 'source', sourceId: 'zotero' }),
      ).toBe(false);
    });

    it('counts pending multi-class node slots strictly within the requested slot list', () => {
      const base = createDefaultGraphConfig('2026-12-01T00:00:00.000Z');
      const catalog = makeCatalog({
        props: [
          {
            entityId: 1,
            uuid: 'p-author',
            ident: DEFAULT_PROP_TARGETS.author.ident,
            title: 'Author',
            type: 'node',
            cardinality: 'many',
            classes: [BUILTIN_CLASS_IDENTS.page, ':user.class/Person', ':user.class/Org'],
          },
          {
            entityId: 2,
            uuid: 'p-tags',
            ident: DEFAULT_PROP_TARGETS.tags.ident,
            title: 'Tags',
            type: 'node',
            cardinality: 'many',
            classes: [':user.class/Topic', ':user.class/Area'],
          },
          {
            entityId: 3,
            uuid: 'p-cols',
            ident: DEFAULT_PROP_TARGETS.collections.ident,
            title: 'Collections',
            type: 'node',
            cardinality: 'many',
            classes: [':user.class/Folder', ':user.class/Project'],
          },
        ],
      });

      expect(countPendingMultiClassSlots(base, catalog, SHARED_NODE_PROP_SLOTS)).toBe(1);
      expect(
        countPendingMultiClassSlots(base, catalog, SOURCE_NODE_PROP_SLOTS['readwise-reader']),
      ).toBe(1);
      expect(countPendingMultiClassSlots(base, catalog, SOURCE_NODE_PROP_SLOTS.zotero)).toBe(2);

      const resolvedAuthor: GraphSharedConfigV3 = {
        ...base,
        bindings: {
          ...base.bindings,
          multiClassDefaultTagIdents: {
            author: ':user.class/Person',
            zoteroCollections: ':user.class/Folder',
          },
        },
      };
      expect(countPendingMultiClassSlots(resolvedAuthor, catalog, SHARED_NODE_PROP_SLOTS)).toBe(0);
      expect(
        countPendingMultiClassSlots(
          resolvedAuthor,
          catalog,
          SOURCE_NODE_PROP_SLOTS['readwise-reader'],
        ),
      ).toBe(1);
      expect(
        countPendingMultiClassSlots(resolvedAuthor, catalog, SOURCE_NODE_PROP_SLOTS.zotero),
      ).toBe(1);
    });
  });
});
