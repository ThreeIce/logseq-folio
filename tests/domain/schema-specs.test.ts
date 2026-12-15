import { describe, expect, it } from 'vitest';
import {
  BUILTIN_CLASS_IDENTS,
  INTERNAL_PROPS,
  NODE_PROP_SLOTS,
  PLUGIN_ID,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  SCHEMA_SPECS,
  TAG_SPECS,
  createAllEnabledPropsMap,
  getEnabledPropSpecs,
  getMountedPropSlotsForTag,
  getUniqueDefaultPropSpecs,
} from '../../src/domain/schema-specs';
import type {
  PropEnablementMap,
  RemoteDocumentMeta,
  RemoteHighlight,
} from '../../src/domain/types';

describe('SCHEMA_SPECS registry', () => {
  it('defines plugin constants and all 4 hidden internal properties', () => {
    expect(PLUGIN_ID).toBe('logseq-folio');
    expect(BUILTIN_CLASS_IDENTS).toEqual({
      page: ':logseq.class/Page',
      tag: ':logseq.class/Tag',
      property: ':logseq.class/Property',
    });

    const internalList = Object.values(INTERNAL_PROPS);
    expect(internalList).toHaveLength(4);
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
  });

  it('defines all 3 flat public tag slots without inheritance', () => {
    expect(PUBLIC_TAG_SLOTS).toEqual(['reference', 'documentNote', 'highlight']);
    expect(Object.keys(TAG_SPECS)).toEqual(PUBLIC_TAG_SLOTS);
    expect(SCHEMA_SPECS.tags).toBe(TAG_SPECS);

    for (const slot of PUBLIC_TAG_SLOTS) {
      expect('extendsSlot' in TAG_SPECS[slot]).toBe(false);
      expect(TAG_SPECS[slot].defaultIdent).toBe(
        `:plugin.class.${PLUGIN_ID}/${TAG_SPECS[slot].defaultName}`,
      );
    }
  });

  it('defines all 11 public prop slots with unique bitIndex per entityKind', () => {
    expect(PUBLIC_PROP_SLOTS).toHaveLength(11);
    expect(Object.keys(PROP_SPECS)).toEqual(PUBLIC_PROP_SLOTS);
    expect(NODE_PROP_SLOTS).toEqual(['author', 'docTags', 'highlightTags']);

    const docBits = new Set<number>();
    const highlightBits = new Set<number>();

    for (const slot of PUBLIC_PROP_SLOTS) {
      const spec = PROP_SPECS[slot];
      expect(spec.slot).toBe(slot);
      expect(spec.defaultIdent).toBe(`:plugin.property.${PLUGIN_ID}/${spec.defaultKey}`);
      if (spec.entityKind === 'doc') {
        expect(docBits.has(spec.bitIndex)).toBe(false);
        docBits.add(spec.bitIndex);
      } else {
        expect(highlightBits.has(spec.bitIndex)).toBe(false);
        highlightBits.add(spec.bitIndex);
      }
    }

    expect(docBits.size).toBe(9);
    expect(highlightBits.size).toBe(2);
    expect(PROP_SPECS.docTags.defaultKey).toBe('tags');
    expect(PROP_SPECS.highlightTags.defaultKey).toBe('tags');
    expect(PROP_SPECS.docReaderUrl.defaultKey).toBe('reader-url');
    expect(PROP_SPECS.highlightReaderUrl.defaultKey).toBe('reader-url');
    expect(PROP_SPECS.highlightReaderUrl.mountOn).toBe('highlight');
  });

  it('filters enabled prop specs by PropEnablementMap and entityKind, and deduplicates shared default keys', () => {
    const allEnabled = createAllEnabledPropsMap();
    const onAll = getEnabledPropSpecs(allEnabled);
    expect(onAll).toHaveLength(11);
    expect(onAll.map((s) => s.slot)).toContain('docTags');
    expect(onAll.map((s) => s.slot)).toContain('highlightTags');

    const partialDisabled: PropEnablementMap = {
      ...allEnabled,
      docTags: false,
      highlightTags: false,
      summary: false,
    };
    const filtered = getEnabledPropSpecs(partialDisabled);
    expect(filtered.map((s) => s.slot)).not.toContain('docTags');
    expect(filtered.map((s) => s.slot)).not.toContain('highlightTags');
    expect(filtered.map((s) => s.slot)).not.toContain('summary');
    expect(filtered).toHaveLength(8);

    const docOnly = getEnabledPropSpecs(allEnabled, 'doc');
    expect(docOnly).toHaveLength(9);
    expect(docOnly.every((s) => s.entityKind === 'doc')).toBe(true);

    const hlOnly = getEnabledPropSpecs(allEnabled, 'highlight');
    expect(hlOnly).toHaveLength(2);
    expect(hlOnly.every((s) => s.entityKind === 'highlight')).toBe(true);

    const dedupedOn = getUniqueDefaultPropSpecs(onAll);
    expect(dedupedOn).toHaveLength(9);
    expect(dedupedOn.filter((s) => s.defaultKey === 'tags')).toHaveLength(1);
    expect(dedupedOn.filter((s) => s.defaultKey === 'reader-url')).toHaveLength(1);

    const dedupedPartial = getUniqueDefaultPropSpecs(filtered);
    expect(dedupedPartial).toHaveLength(7);
    expect(dedupedPartial.filter((s) => s.defaultKey === 'tags')).toHaveLength(0);
    expect(dedupedPartial.filter((s) => s.defaultKey === 'reader-url')).toHaveLength(1);
  });

  it('computes mounted prop slots per tag respecting PropEnablementMap', () => {
    const allEnabled = createAllEnabledPropsMap();
    const tagsAndSummaryOff: PropEnablementMap = {
      ...allEnabled,
      summary: false,
      docTags: false,
      highlightTags: false,
    };

    expect(getMountedPropSlotsForTag('reference', tagsAndSummaryOff)).toEqual([
      'title',
      'author',
      'sourceUrl',
      'publication',
      'publishedDate',
      'savedAt',
      'docReaderUrl',
    ]);
    expect(getMountedPropSlotsForTag('reference', allEnabled)).toEqual([
      'title',
      'author',
      'sourceUrl',
      'publication',
      'summary',
      'publishedDate',
      'savedAt',
      'docTags',
      'docReaderUrl',
    ]);
    expect(getMountedPropSlotsForTag('documentNote', allEnabled)).toEqual([]);
    expect(getMountedPropSlotsForTag('highlight', tagsAndSummaryOff)).toEqual([
      'highlightReaderUrl',
    ]);
    expect(getMountedPropSlotsForTag('highlight', allEnabled)).toEqual([
      'highlightTags',
      'highlightReaderUrl',
    ]);
  });

  it('extracts field values from remote document and highlight records', () => {
    const doc: RemoteDocumentMeta = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc_1',
      title: 'Deep Modules',
      authors: ['John Ousterhout'],
      sourceUrl: 'https://example.com/deep',
      publication: 'ACM',
      summary: 'A summary',
      publishedDate: '2026-01-10',
      savedAt: '2026-12-05T10:00:00.000Z',
      tags: ['architecture', 'design'],
      sourceItemUrl: 'https://read.readwise.io/read/doc_1',
      location: 'later',
      category: 'article',
      updatedAt: '2026-12-05T10:00:00.000Z',
    };

    const highlight: RemoteHighlight = {
      sourceId: 'readwise-reader',
      remoteHighlightId: 'hl_1',
      text: 'Important excerpt',
      note: 'My note',
      tags: ['key-point'],
      sourceItemUrl: 'https://read.readwise.io/read/hl_1',
      sortOrder: {
        locationOffset: 100,
        createdAt: '2026-12-05T10:00:00.000Z',
        remoteHighlightId: 'hl_1',
      },
      updatedAt: '2026-12-05T10:00:00.000Z',
    };

    expect(PROP_SPECS.title.entityKind === 'doc' && PROP_SPECS.title.extract(doc)).toBe(
      'Deep Modules',
    );
    expect(PROP_SPECS.author.entityKind === 'doc' && PROP_SPECS.author.extract(doc)).toEqual([
      'John Ousterhout',
    ]);
    expect(PROP_SPECS.sourceUrl.entityKind === 'doc' && PROP_SPECS.sourceUrl.extract(doc)).toBe(
      'https://example.com/deep',
    );
    expect(
      PROP_SPECS.publication.entityKind === 'doc' && PROP_SPECS.publication.extract(doc),
    ).toBe('ACM');
    expect(PROP_SPECS.summary.entityKind === 'doc' && PROP_SPECS.summary.extract(doc)).toBe(
      'A summary',
    );
    expect(
      PROP_SPECS.publishedDate.entityKind === 'doc' && PROP_SPECS.publishedDate.extract(doc),
    ).toBe('2026-01-10');
    expect(PROP_SPECS.savedAt.entityKind === 'doc' && PROP_SPECS.savedAt.extract(doc)).toBe(
      '2026-12-05T10:00:00.000Z',
    );
    expect(PROP_SPECS.docTags.entityKind === 'doc' && PROP_SPECS.docTags.extract(doc)).toEqual([
      'architecture',
      'design',
    ]);
    expect(
      PROP_SPECS.docReaderUrl.entityKind === 'doc' && PROP_SPECS.docReaderUrl.extract(doc),
    ).toBe('https://read.readwise.io/read/doc_1');

    expect(
      PROP_SPECS.highlightTags.entityKind === 'highlight' &&
        PROP_SPECS.highlightTags.extract(highlight),
    ).toEqual(['key-point']);
    expect(
      PROP_SPECS.highlightReaderUrl.entityKind === 'highlight' &&
        PROP_SPECS.highlightReaderUrl.extract(highlight),
    ).toBe('https://read.readwise.io/read/hl_1');
  });
});
