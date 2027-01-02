import { describe, expect, it } from 'vitest';
import {
  BUILTIN_CLASS_IDENTS,
  DEFAULT_PROP_KEYS,
  DEFAULT_PROP_SLOT_OPTIONS,
  DEFAULT_PROP_TARGETS,
  INTERNAL_PROPS,
  NODE_PROP_SLOTS,
  PLUGIN_ID,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  SCHEMA_SPECS,
  SHARED_NODE_PROP_SLOTS,
  SHARED_PROP_SLOTS,
  SOURCE_DISPLAY_NAMES,
  SOURCE_NODE_PROP_SLOTS,
  SOURCE_PROP_SLOTS,
  SOURCE_TAG_SPECS,
  TAG_SPECS,
  TAXONOMY_PROP_SLOTS,
  createAllEnabledPropsMap,
  createAllEnabledTagsMap,
  getApplicablePropSpecs,
  getMountedPropSlotsForTag,
  getSourceNodePropSlots,
  getSourcePropSlots,
  getUniqueDefaultPropTargets,
  splitTagIntoTaxonomyTerm,
} from '../../src/domain/schema-specs';
import type {
  PropEnablementMap,
  RemoteDocumentMeta,
  RemoteDocumentNote,
  RemoteHighlight,
} from '../../src/domain/types';

describe('SCHEMA_SPECS registry', () => {
  it('defines plugin constants and all 5 hidden internal properties', () => {
    expect(PLUGIN_ID).toBe('logseq-folio');
    expect(BUILTIN_CLASS_IDENTS).toEqual({
      page: ':logseq.class/Page',
      tag: ':logseq.class/Tag',
      property: ':logseq.class/Property',
    });

    const internalList = Object.values(INTERNAL_PROPS);
    expect(internalList).toHaveLength(5);
    for (const prop of internalList) {
      expect(prop.hide).toBe(true);
      expect(prop.public).toBe(false);
      expect(prop.ident).toBe(`:plugin.property.${PLUGIN_ID}/${prop.key}`);
    }

    expect(INTERNAL_PROPS.config.type).toBe('json');
    expect(INTERNAL_PROPS.config.cardinality).toBe('one');
    expect(INTERNAL_PROPS.sourceAnchors.type).toBe('default');
    expect(INTERNAL_PROPS.sourceAnchors.cardinality).toBe('many');
    expect(INTERNAL_PROPS.containerRole.type).toBe('default');
    expect(INTERNAL_PROPS.containerRole.cardinality).toBe('one');
    expect(INTERNAL_PROPS.syncFingerprint.type).toBe('default');
    expect(INTERNAL_PROPS.syncFingerprint.cardinality).toBe('one');
    expect(INTERNAL_PROPS.syncBaseline.type).toBe('json');
    expect(INTERNAL_PROPS.syncBaseline.cardinality).toBe('one');
  });

  it('defines all 3 flat public tag slots without inheritance', () => {
    expect(PUBLIC_TAG_SLOTS).toEqual(['reference', 'documentNote', 'highlight']);
    expect(Object.keys(TAG_SPECS)).toEqual(PUBLIC_TAG_SLOTS);
    expect(SCHEMA_SPECS.tags).toBe(TAG_SPECS);
    expect(createAllEnabledTagsMap()).toEqual({
      reference: true,
      documentNote: true,
      highlight: true,
    });

    for (const slot of PUBLIC_TAG_SLOTS) {
      expect('extendsSlot' in TAG_SPECS[slot]).toBe(false);
      expect(TAG_SPECS[slot].defaultIdent).toBe(
        `:plugin.class.${PLUGIN_ID}/${TAG_SPECS[slot].defaultName}`,
      );
    }

    expect(SOURCE_DISPLAY_NAMES).toEqual({
      'readwise-reader': 'Readwise',
      zotero: 'Zotero',
    });
    expect(SCHEMA_SPECS.sourceTags).toBe(SOURCE_TAG_SPECS);
    expect(SOURCE_TAG_SPECS['readwise-reader']).toEqual({
      reference: {
        slot: 'reference',
        defaultName: 'ReadwiseReference',
        defaultIdent: `:plugin.class.${PLUGIN_ID}/ReadwiseReference`,
      },
      documentNote: {
        slot: 'documentNote',
        defaultName: 'ReadwiseDocumentNote',
        defaultIdent: `:plugin.class.${PLUGIN_ID}/ReadwiseDocumentNote`,
      },
      highlight: {
        slot: 'highlight',
        defaultName: 'ReadwiseHighlight',
        defaultIdent: `:plugin.class.${PLUGIN_ID}/ReadwiseHighlight`,
      },
    });
    expect(SOURCE_TAG_SPECS.zotero).toEqual({
      reference: {
        slot: 'reference',
        defaultName: 'ZoteroReference',
        defaultIdent: `:plugin.class.${PLUGIN_ID}/ZoteroReference`,
      },
      documentNote: {
        slot: 'documentNote',
        defaultName: 'ZoteroDocumentNote',
        defaultIdent: `:plugin.class.${PLUGIN_ID}/ZoteroDocumentNote`,
      },
      highlight: {
        slot: 'highlight',
        defaultName: 'ZoteroHighlight',
        defaultIdent: `:plugin.class.${PLUGIN_ID}/ZoteroHighlight`,
      },
    });
    for (const sourceSpecs of Object.values(SOURCE_TAG_SPECS)) {
      for (const slot of PUBLIC_TAG_SLOTS) {
        expect('extendsSlot' in sourceSpecs[slot]).toBe(false);
      }
    }
  });

  it('defines 15 physical default prop targets and marks tags/collections shareable', () => {
    expect(DEFAULT_PROP_KEYS).toHaveLength(15);
    expect(Object.keys(DEFAULT_PROP_TARGETS)).toEqual(DEFAULT_PROP_KEYS);
    expect(SCHEMA_SPECS.defaultPropTargets).toBe(DEFAULT_PROP_TARGETS);

    for (const key of DEFAULT_PROP_KEYS) {
      const target = DEFAULT_PROP_TARGETS[key];
      expect(target.key).toBe(key);
      expect(target.ident).toBe(`:plugin.property.${PLUGIN_ID}/${key}`);
      const expectedShareable = key === 'tags' || key === 'collections';
      expect(Boolean(target.shareableInTaxonomyPicker)).toBe(expectedShareable);
    }

    expect(DEFAULT_PROP_TARGETS['folio-sources']).toEqual({
      key: 'folio-sources',
      ident: `:plugin.property.${PLUGIN_ID}/folio-sources`,
      displayName: 'Folio Sources',
      type: 'default',
      cardinality: 'many',
    });
  });

  it('defines all 16 public prop slots with unique global bitIndex 0..15 preserving existing indices', () => {
    expect(PUBLIC_PROP_SLOTS).toHaveLength(16);
    expect(Object.keys(PROP_SPECS)).toEqual(PUBLIC_PROP_SLOTS);
    expect(TAXONOMY_PROP_SLOTS).toEqual(['readwiseTags', 'zoteroTags', 'zoteroCollections']);
    expect(NODE_PROP_SLOTS).toEqual([
      'author',
      'readwiseTags',
      'zoteroTags',
      'zoteroCollections',
    ]);
    expect(DEFAULT_PROP_SLOT_OPTIONS).toEqual({
      author: { includeAllCreatorRoles: false },
      zoteroTags: { excludeAutoTags: true },
    });

    const expectedBitIndices: Readonly<Record<(typeof PUBLIC_PROP_SLOTS)[number], number>> = {
      title: 0,
      author: 1,
      sourceUrl: 2,
      publication: 3,
      summary: 4,
      publishedDate: 5,
      savedAt: 6,
      doi: 7,
      isbn: 8,
      citationKey: 9,
      readwiseTags: 10,
      readerUrl: 11,
      zoteroTags: 12,
      zoteroCollections: 13,
      zoteroUrl: 14,
      folioSources: 15,
    };

    const bits = new Set<number>();
    PUBLIC_PROP_SLOTS.forEach((slot) => {
      const spec = PROP_SPECS[slot];
      const defaultTarget = DEFAULT_PROP_TARGETS[spec.defaultKey];
      expect(spec.slot).toBe(slot);
      expect(spec.bitIndex).toBe(expectedBitIndices[slot]);
      expect(bits.has(spec.bitIndex)).toBe(false);
      bits.add(spec.bitIndex);
      expect(spec.type).toBe(defaultTarget.type);
      expect(spec.cardinality).toBe(defaultTarget.cardinality);
      expect(spec.isTaxonomy).toBe(TAXONOMY_PROP_SLOTS.includes(slot as (typeof TAXONOMY_PROP_SLOTS)[number]));
    });

    expect(bits.size).toBe(16);
    expect(PROP_SPECS.folioSources.section).toBe('common');
    expect(PROP_SPECS.folioSources.ownerSource).toBeNull();
    expect(PROP_SPECS.folioSources.mountOn).toEqual(['reference']);
    expect(PROP_SPECS.readwiseTags.defaultKey).toBe('tags');
    expect(PROP_SPECS.zoteroTags.defaultKey).toBe('tags');
    expect(PROP_SPECS.zoteroCollections.defaultKey).toBe('collections');
    expect(PROP_SPECS.zoteroUrl.mountOn).toEqual(['reference', 'documentNote', 'highlight']);
    expect(PROP_SPECS.readerUrl.mountOn).toEqual(['reference', 'highlight']);
  });

  it('filters applicable prop specs by sourceId, nodeKind, and enablement, and deduplicates default targets', () => {
    const allEnabled = createAllEnabledPropsMap();
    expect(Object.keys(allEnabled)).toHaveLength(16);

    const rwRef = getApplicablePropSpecs('readwise-reader', 'reference', allEnabled);
    expect(rwRef.map((s) => s.slot)).toEqual([
      'title',
      'author',
      'sourceUrl',
      'publication',
      'summary',
      'publishedDate',
      'savedAt',
      'doi',
      'isbn',
      'citationKey',
      'folioSources',
      'readwiseTags',
      'readerUrl',
    ]);
    expect(getApplicablePropSpecs('readwise-reader', 'documentNote', allEnabled)).toEqual([]);
    expect(
      getApplicablePropSpecs('readwise-reader', 'highlight', allEnabled).map((s) => s.slot),
    ).toEqual(['readwiseTags', 'readerUrl']);

    const zoteroRef = getApplicablePropSpecs('zotero', 'reference', allEnabled);
    expect(zoteroRef.map((s) => s.slot)).toEqual([
      'title',
      'author',
      'sourceUrl',
      'publication',
      'summary',
      'publishedDate',
      'savedAt',
      'doi',
      'isbn',
      'citationKey',
      'folioSources',
      'zoteroTags',
      'zoteroCollections',
      'zoteroUrl',
    ]);
    expect(getApplicablePropSpecs('zotero', 'documentNote', allEnabled).map((s) => s.slot)).toEqual([
      'zoteroUrl',
    ]);
    expect(getApplicablePropSpecs('zotero', 'highlight', allEnabled).map((s) => s.slot)).toEqual([
      'zoteroTags',
      'zoteroUrl',
    ]);

    const partialDisabled: PropEnablementMap = {
      ...allEnabled,
      readwiseTags: false,
      zoteroTags: false,
      summary: false,
    };
    const enabledSpecs = PUBLIC_PROP_SLOTS.filter((s) => partialDisabled[s]).map(
      (s) => PROP_SPECS[s],
    );
    expect(enabledSpecs).toHaveLength(13);

    const allUniqueTargets = getUniqueDefaultPropTargets(PUBLIC_PROP_SLOTS.map((s) => PROP_SPECS[s]));
    expect(allUniqueTargets).toHaveLength(15);
    expect(allUniqueTargets.filter((t) => t.key === 'tags')).toHaveLength(1);

    const partialUniqueTargets = getUniqueDefaultPropTargets(enabledSpecs);
    expect(partialUniqueTargets).toHaveLength(13);
    expect(partialUniqueTargets.some((t) => t.key === 'tags')).toBe(false);
  });

  it('computes mounted prop slots per tag across all sources respecting PropEnablementMap', () => {
    const allEnabled = createAllEnabledPropsMap();
    expect(getMountedPropSlotsForTag('reference', allEnabled)).toEqual(PUBLIC_PROP_SLOTS);
    expect(getMountedPropSlotsForTag('documentNote', allEnabled)).toEqual(['zoteroUrl']);
    expect(getMountedPropSlotsForTag('highlight', allEnabled)).toEqual([
      'readwiseTags',
      'readerUrl',
      'zoteroTags',
      'zoteroUrl',
    ]);

    const someDisabled: PropEnablementMap = {
      ...allEnabled,
      summary: false,
      readwiseTags: false,
      zoteroUrl: false,
    };
    expect(getMountedPropSlotsForTag('documentNote', someDisabled)).toEqual([]);
    expect(getMountedPropSlotsForTag('highlight', someDisabled)).toEqual([
      'readerUrl',
      'zoteroTags',
    ]);
  });

  it('splits tag strings into normalized TaxonomyTerm segments', () => {
    expect(splitTagIntoTaxonomyTerm('Research/AI/Agents')).toEqual({
      segments: ['Research', 'AI', 'Agents'],
    });
    expect(splitTagIntoTaxonomyTerm('  Research /  AI // Agents / ')).toEqual({
      segments: ['Research', 'AI', 'Agents'],
    });
    expect(splitTagIntoTaxonomyTerm('simple')).toEqual({ segments: ['simple'] });
    expect(splitTagIntoTaxonomyTerm('')).toBeNull();
    expect(splitTagIntoTaxonomyTerm('   ///  ')).toBeNull();
  });

  it('extracts field values with PropSlotOptions from doc, doc note, and highlight', () => {
    const doc: RemoteDocumentMeta = {
      sourceId: 'zotero',
      remoteDocId: 'ITEM1',
      title: 'Deep Modules',
      authors: ['John Ousterhout'],
      allAuthors: ['John Ousterhout', 'Jane Editor'],
      sourceUrl: 'https://example.com/deep',
      publication: 'ACM',
      summary: 'A summary',
      publishedDate: '2026-01-10',
      savedAt: '2026-12-05T10:00:00.000Z',
      doi: '10.1000/xyz',
      isbn: '978-0-123456-47-2',
      citationKey: 'ousterhout2026',
      tags: ['architecture / design', 'auto-tag', '///'],
      manualTags: ['architecture / design'],
      collections: [{ segments: ['Design', 'UI/UX'] }],
      sourceItemUrl: 'zotero://select/library/items/ITEM1',
      location: null,
      category: 'journalArticle',
      updatedAt: '2026-12-05T10:00:00.000Z',
    };

    const note: RemoteDocumentNote = {
      sourceId: 'zotero',
      remoteNoteId: 'NOTE1',
      text: 'Note text',
      sourceItemUrl: 'zotero://select/library/items/NOTE1',
      updatedAt: '2026-12-05T10:00:00.000Z',
    };

    const highlight: RemoteHighlight = {
      sourceId: 'zotero',
      remoteHighlightId: 'HL1',
      text: 'Important excerpt',
      note: 'My note',
      tags: ['key/point', ''],
      sourceItemUrl: 'zotero://open-pdf/library/items/ATT1?page=2&annotation=HL1',
      sortOrder: {
        locationOffset: 100,
        createdAt: '2026-12-05T10:00:00.000Z',
        remoteHighlightId: 'HL1',
      },
      updatedAt: '2026-12-05T10:00:00.000Z',
    };

    const defaultOpts = DEFAULT_PROP_SLOT_OPTIONS;
    const allOpts = {
      author: { includeAllCreatorRoles: true },
      zoteroTags: { excludeAutoTags: false },
    };

    expect(PROP_SPECS.title.extractFromDoc?.(doc, defaultOpts)).toBe('Deep Modules');
    expect(PROP_SPECS.author.extractFromDoc?.(doc, defaultOpts)).toEqual(['John Ousterhout']);
    expect(PROP_SPECS.author.extractFromDoc?.(doc, allOpts)).toEqual([
      'John Ousterhout',
      'Jane Editor',
    ]);
    expect(PROP_SPECS.doi.extractFromDoc?.(doc, defaultOpts)).toBe('10.1000/xyz');
    expect(PROP_SPECS.isbn.extractFromDoc?.(doc, defaultOpts)).toBe('978-0-123456-47-2');
    expect(PROP_SPECS.citationKey.extractFromDoc?.(doc, defaultOpts)).toBe('ousterhout2026');
    expect(PROP_SPECS.folioSources.extractFromDoc?.(doc, defaultOpts)).toEqual(['Zotero']);
    expect(
      PROP_SPECS.folioSources.extractFromDoc?.({ ...doc, sourceId: 'readwise-reader' }, defaultOpts),
    ).toEqual(['Readwise']);

    expect(PROP_SPECS.zoteroTags.extractFromDoc?.(doc, defaultOpts)).toEqual([
      { segments: ['architecture', 'design'] },
    ]);
    expect(PROP_SPECS.zoteroTags.extractFromDoc?.(doc, allOpts)).toEqual([
      { segments: ['architecture', 'design'] },
      { segments: ['auto-tag'] },
    ]);
    expect(PROP_SPECS.zoteroTags.extractFromHighlight?.(highlight, defaultOpts)).toEqual([
      { segments: ['key', 'point'] },
    ]);
    expect(PROP_SPECS.readwiseTags.extractFromDoc?.(doc, defaultOpts)).toEqual([
      { segments: ['architecture', 'design'] },
      { segments: ['auto-tag'] },
    ]);
    expect(PROP_SPECS.readwiseTags.extractFromHighlight?.(highlight, defaultOpts)).toEqual([
      { segments: ['key', 'point'] },
    ]);
    expect(PROP_SPECS.zoteroCollections.extractFromDoc?.(doc, defaultOpts)).toEqual([
      { segments: ['Design', 'UI/UX'] },
    ]);
    expect(PROP_SPECS.zoteroUrl.extractFromDoc?.(doc, defaultOpts)).toBe(
      'zotero://select/library/items/ITEM1',
    );
    expect(PROP_SPECS.zoteroUrl.extractFromDocNote?.(note, defaultOpts)).toBe(
      'zotero://select/library/items/NOTE1',
    );
    expect(PROP_SPECS.zoteroUrl.extractFromHighlight?.(highlight, defaultOpts)).toBe(
      'zotero://open-pdf/library/items/ATT1?page=2&annotation=HL1',
    );
  });

  it('partitions shared and per-source prop and node prop slots from ownerSource', () => {
    expect(SHARED_PROP_SLOTS).toEqual([
      'title',
      'author',
      'sourceUrl',
      'publication',
      'summary',
      'publishedDate',
      'savedAt',
      'doi',
      'isbn',
      'citationKey',
      'folioSources',
    ]);
    expect(SHARED_NODE_PROP_SLOTS).toEqual(['author']);
    expect(SOURCE_PROP_SLOTS['readwise-reader']).toEqual(['readwiseTags', 'readerUrl']);
    expect(SOURCE_PROP_SLOTS.zotero).toEqual([
      'zoteroTags',
      'zoteroCollections',
      'zoteroUrl',
    ]);
    expect(SOURCE_NODE_PROP_SLOTS['readwise-reader']).toEqual(['readwiseTags']);
    expect(SOURCE_NODE_PROP_SLOTS.zotero).toEqual(['zoteroTags', 'zoteroCollections']);

    expect(getSourcePropSlots('readwise-reader')).toBe(SOURCE_PROP_SLOTS['readwise-reader']);
    expect(getSourcePropSlots('zotero')).toBe(SOURCE_PROP_SLOTS.zotero);
    expect(getSourceNodePropSlots('readwise-reader')).toBe(
      SOURCE_NODE_PROP_SLOTS['readwise-reader'],
    );
    expect(getSourceNodePropSlots('zotero')).toBe(SOURCE_NODE_PROP_SLOTS.zotero);

    const partitionedProps = [
      ...SHARED_PROP_SLOTS,
      ...SOURCE_PROP_SLOTS['readwise-reader'],
      ...SOURCE_PROP_SLOTS.zotero,
    ];
    expect(partitionedProps).toEqual(PUBLIC_PROP_SLOTS);
    expect(new Set(partitionedProps).size).toBe(PUBLIC_PROP_SLOTS.length);

    const partitionedNodeProps = [
      ...SHARED_NODE_PROP_SLOTS,
      ...SOURCE_NODE_PROP_SLOTS['readwise-reader'],
      ...SOURCE_NODE_PROP_SLOTS.zotero,
    ];
    expect(partitionedNodeProps).toEqual(NODE_PROP_SLOTS);
    expect(new Set(partitionedNodeProps).size).toBe(NODE_PROP_SLOTS.length);
  });
});
