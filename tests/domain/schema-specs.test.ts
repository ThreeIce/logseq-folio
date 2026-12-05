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
  getActivePropSpecs,
  getMountedPropSlotsForTag,
  getUniqueDefaultPropSpecs,
} from '../../src/domain/schema-specs';
import type { RemoteDocumentMeta, RemoteHighlight } from '../../src/domain/types';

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

  it('defines all 5 public tag slots with expected inheritance hierarchy', () => {
    expect(PUBLIC_TAG_SLOTS).toHaveLength(5);
    expect(Object.keys(TAG_SPECS)).toEqual(PUBLIC_TAG_SLOTS);
    expect(SCHEMA_SPECS.tags).toBe(TAG_SPECS);

    expect(TAG_SPECS.reference.extendsSlot).toBeNull();
    expect(TAG_SPECS.documentNote.extendsSlot).toBeNull();
    expect(TAG_SPECS.readwiseNote.extendsSlot).toBe('documentNote');
    expect(TAG_SPECS.highlight.extendsSlot).toBeNull();
    expect(TAG_SPECS.readwiseHighlight.extendsSlot).toBe('highlight');

    for (const slot of PUBLIC_TAG_SLOTS) {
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
  });

  it('filters active prop specs by featureGate and entityKind, and deduplicates shared default keys', () => {
    const offAll = getActivePropSpecs({ importReaderTags: false });
    expect(offAll.map((s) => s.slot)).not.toContain('docTags');
    expect(offAll.map((s) => s.slot)).not.toContain('highlightTags');
    expect(offAll).toHaveLength(9);

    const onAll = getActivePropSpecs({ importReaderTags: true });
    expect(onAll).toHaveLength(11);
    expect(onAll.map((s) => s.slot)).toContain('docTags');
    expect(onAll.map((s) => s.slot)).toContain('highlightTags');

    const docOnly = getActivePropSpecs({ importReaderTags: true }, 'doc');
    expect(docOnly).toHaveLength(9);
    expect(docOnly.every((s) => s.entityKind === 'doc')).toBe(true);

    const hlOnly = getActivePropSpecs({ importReaderTags: true }, 'highlight');
    expect(hlOnly).toHaveLength(2);
    expect(hlOnly.every((s) => s.entityKind === 'highlight')).toBe(true);

    const dedupedOn = getUniqueDefaultPropSpecs(onAll);
    expect(dedupedOn).toHaveLength(9);
    expect(dedupedOn.filter((s) => s.defaultKey === 'tags')).toHaveLength(1);
    expect(dedupedOn.filter((s) => s.defaultKey === 'reader-url')).toHaveLength(1);

    const dedupedOff = getUniqueDefaultPropSpecs(offAll);
    expect(dedupedOff).toHaveLength(8);
    expect(dedupedOff.filter((s) => s.defaultKey === 'tags')).toHaveLength(0);
    expect(dedupedOff.filter((s) => s.defaultKey === 'reader-url')).toHaveLength(1);
  });

  it('computes mounted prop slots per tag respecting feature gates', () => {
    expect(getMountedPropSlotsForTag('reference', { importReaderTags: false })).toEqual([
      'title',
      'author',
      'sourceUrl',
      'publication',
      'summary',
      'publishedDate',
      'savedAt',
      'docReaderUrl',
    ]);
    expect(getMountedPropSlotsForTag('reference', { importReaderTags: true })).toEqual([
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
    expect(getMountedPropSlotsForTag('documentNote', { importReaderTags: true })).toEqual([]);
    expect(getMountedPropSlotsForTag('readwiseNote', { importReaderTags: true })).toEqual([]);
    expect(getMountedPropSlotsForTag('highlight', { importReaderTags: false })).toEqual([]);
    expect(getMountedPropSlotsForTag('highlight', { importReaderTags: true })).toEqual([
      'highlightTags',
    ]);
    expect(getMountedPropSlotsForTag('readwiseHighlight', { importReaderTags: false })).toEqual([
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
