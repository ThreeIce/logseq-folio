import { describe, expect, it } from 'vitest';
import { buildCollectionTree } from '../../../src/sources/zotero/collections';
import {
  ZOTERO_PRIMARY_CREATOR_ROLES,
  formatCreatorName,
  resolveZoteroAuthors,
} from '../../../src/sources/zotero/creator-roles';
import {
  buildZoteroAnnotationUrl,
  buildZoteroItemUrl,
  canZoteroAttachmentHaveChildren,
  isZoteroTrashed,
  normalizeAnnotationSortIndex,
  parseAnnotationPage,
  parseStrictPublishedDate,
  parseZoteroAnnotation,
  parseZoteroChildNote,
  parseZoteroDocument,
  sortZoteroAnnotations,
} from '../../../src/sources/zotero/parser';

describe('creator-roles', () => {
  it('contains all 38 item types with expected primary roles', () => {
    expect(Object.keys(ZOTERO_PRIMARY_CREATOR_ROLES)).toHaveLength(38);
    expect(ZOTERO_PRIMARY_CREATOR_ROLES.film).toBe('director');
    expect(ZOTERO_PRIMARY_CREATOR_ROLES.artwork).toBe('artist');
    expect(ZOTERO_PRIMARY_CREATOR_ROLES.patent).toBe('inventor');
    expect(ZOTERO_PRIMARY_CREATOR_ROLES.podcast).toBe('podcaster');
    expect(ZOTERO_PRIMARY_CREATOR_ROLES.interview).toBe('interviewee');
    expect(ZOTERO_PRIMARY_CREATOR_ROLES.map).toBe('cartographer');
    expect(ZOTERO_PRIMARY_CREATOR_ROLES.computerProgram).toBe('programmer');
    expect(ZOTERO_PRIMARY_CREATOR_ROLES.bill).toBe('sponsor');
    expect(ZOTERO_PRIMARY_CREATOR_ROLES.hearing).toBe('contributor');
    expect(ZOTERO_PRIMARY_CREATOR_ROLES.presentation).toBe('presenter');
    expect(ZOTERO_PRIMARY_CREATOR_ROLES.audioRecording).toBe('performer');
  });

  it('formats creator names preferring trimmed name over firstName + lastName', () => {
    expect(formatCreatorName({ name: '  World Health Org  ', firstName: 'A', lastName: 'B' })).toBe(
      'World Health Org',
    );
    expect(formatCreatorName({ firstName: 'Ada', lastName: 'Lovelace' })).toBe('Ada Lovelace');
    expect(formatCreatorName({ lastName: 'Plato' })).toBe('Plato');
    expect(formatCreatorName({})).toBe('');
  });

  it('resolves primary role, falls back to editor, and deduplicates preserving order', () => {
    expect(
      resolveZoteroAuthors('film', [
        { creatorType: 'castMember', firstName: 'Cillian', lastName: 'Murphy' },
        { creatorType: 'director', firstName: 'Christopher', lastName: 'Nolan' },
        { creatorType: 'director', name: 'Christopher Nolan' },
      ]),
    ).toEqual({
      authors: ['Christopher Nolan'],
      allAuthors: ['Cillian Murphy', 'Christopher Nolan'],
    });

    expect(
      resolveZoteroAuthors('book', [
        { creatorType: 'translator', name: 'Trans' },
        { creatorType: 'editor', name: 'Ed One' },
        { creatorType: 'Editor', name: 'Ed Two' },
      ]),
    ).toEqual({
      authors: ['Ed One', 'Ed Two'],
      allAuthors: ['Trans', 'Ed One', 'Ed Two'],
    });

    expect(
      resolveZoteroAuthors('book', [{ creatorType: 'translator', name: 'Only Trans' }]),
    ).toEqual({
      authors: [],
      allAuthors: ['Only Trans'],
    });
  });
});

describe('parser helpers', () => {
  it('builds desktop-only Zotero deep links', () => {
    expect(buildZoteroItemUrl('ABCD1234')).toBe('zotero://select/library/items/ABCD1234');
    expect(buildZoteroAnnotationUrl('ATT1', 'ANN1', 5)).toBe(
      'zotero://open-pdf/library/items/ATT1?page=5&annotation=ANN1',
    );
    expect(buildZoteroAnnotationUrl('ATT1', 'ANN1', null)).toBe(
      'zotero://open-pdf/library/items/ATT1?annotation=ANN1',
    );
  });

  it('parses D6 annotationPosition JSON string and object safely', () => {
    expect(parseAnnotationPage('{"pageIndex":0,"rects":[[1,2,3,4]]}')).toBe(1);
    expect(parseAnnotationPage('{"pageIndex":11}')).toBe(12);
    expect(parseAnnotationPage({ pageIndex: 3 })).toBe(4);
    expect(parseAnnotationPage('{}')).toBeNull();
    expect(parseAnnotationPage('{"pageIndex":-1}')).toBeNull();
    expect(parseAnnotationPage('{"pageIndex":1.5}')).toBeNull();
    expect(parseAnnotationPage('not-json')).toBeNull();
    expect(parseAnnotationPage(null)).toBeNull();
  });

  it('parses strict YYYY-MM-DD published dates and rejects partial or invalid dates', () => {
    expect(parseStrictPublishedDate('2024-02-29', '2024')).toBe('2024-02-29');
    expect(parseStrictPublishedDate('2024-05', '2024-05-15T10:20:00Z')).toBe('2024-05-15');
    expect(parseStrictPublishedDate('2024', undefined)).toBeNull();
    expect(parseStrictPublishedDate('2024-05', undefined)).toBeNull();
    expect(parseStrictPublishedDate('2024-02-30', undefined)).toBeNull();
    expect(parseStrictPublishedDate('2023-02-29', undefined)).toBeNull();
    expect(parseStrictPublishedDate('2024-13-01', undefined)).toBeNull();
  });

  it('detects trashed items', () => {
    expect(isZoteroTrashed({ data: { deleted: 1 } })).toBe(true);
    expect(isZoteroTrashed({ data: { deleted: true } })).toBe(true);
    expect(isZoteroTrashed({ data: { deleted: 0 } })).toBe(false);
    expect(isZoteroTrashed({ data: {} })).toBe(false);
  });
});

describe('entity parsing', () => {
  it('maps top-level item with publication fallback, DOI URL fallback, tags, manualTags, and collections', () => {
    const tree = buildCollectionTree([
      { key: 'D', data: { key: 'D', name: 'Design', parentCollection: false } },
      { key: 'U', data: { key: 'U', name: 'UI/UX', parentCollection: 'D' } },
    ]);

    const doc = parseZoteroDocument(
      {
        key: 'DOC1',
        meta: { parsedDate: '2024-06-01' },
        data: {
          key: 'DOC1',
          itemType: 'journalArticle',
          title: 'Attention',
          creators: [
            { creatorType: 'author', firstName: 'Ashish', lastName: 'Vaswani' },
            { creatorType: 'editor', name: 'Editor X' },
          ],
          url: '   ',
          DOI: ' 10.48550/arXiv.1706.03762 ',
          ISBN: ' 978-0-12-345678-9 ',
          citationKey: ' vaswani2017 ',
          bookTitle: 'NeurIPS',
          publisher: 'MIT Press',
          abstractNote: 'Summary text',
          dateAdded: '2024-07-01T00:00:00Z',
          dateModified: '2024-07-02T00:00:00Z',
          tags: [
            { tag: 'NLP', type: 0 },
            { tag: 'auto-tag', type: 1 },
            { tag: 'manual-default' },
          ],
          collections: ['U'],
        },
      },
      tree,
    );

    expect(doc).toEqual({
      sourceId: 'zotero',
      remoteDocId: 'DOC1',
      title: 'Attention',
      authors: ['Ashish Vaswani'],
      allAuthors: ['Ashish Vaswani', 'Editor X'],
      sourceUrl: 'https://doi.org/10.48550/arXiv.1706.03762',
      publication: 'NeurIPS',
      summary: 'Summary text',
      publishedDate: '2024-06-01',
      savedAt: '2024-07-01T00:00:00Z',
      doi: '10.48550/arXiv.1706.03762',
      isbn: '978-0-12-345678-9',
      citationKey: 'vaswani2017',
      tags: ['NLP', 'auto-tag', 'manual-default'],
      manualTags: ['NLP', 'manual-default'],
      collections: [{ segments: ['Design', 'UI/UX'] }],
      sourceItemUrl: 'zotero://select/library/items/DOC1',
      location: null,
      category: 'journalArticle',
      updatedAt: '2024-07-02T00:00:00Z',
    });
  });

  it('does not parse Extra for citationKey and follows full publication fallback chain', () => {
    const doc = parseZoteroDocument({
      key: 'DOC2',
      data: {
        key: 'DOC2',
        itemType: 'report',
        title: 'Report',
        institution: 'CERN',
        extra: 'Citation Key: ignored2024',
      },
    });
    expect(doc?.citationKey).toBeNull();
    expect(doc?.publication).toBe('CERN');
  });

  it('maps standalone attachment using filename -> title -> key and excludes standalone notes', () => {
    const att = parseZoteroDocument({
      key: 'ATT1',
      data: { key: 'ATT1', itemType: 'attachment', filename: 'paper.pdf', title: 'Ignored' },
    });
    expect(att?.title).toBe('paper.pdf');
    expect(att?.sourceItemUrl).toBe('zotero://select/library/items/ATT1');

    const attFallback = parseZoteroDocument({
      key: 'ATT2',
      data: { key: 'ATT2', itemType: 'attachment', title: 'Fallback Title' },
    });
    expect(attFallback?.title).toBe('Fallback Title');

    expect(
      parseZoteroDocument({
        key: 'NOTE1',
        data: { key: 'NOTE1', itemType: 'note', note: '<p>Standalone</p>' },
      }),
    ).toBeNull();
  });

  it('maps child HTML notes to RemoteDocumentNote', () => {
    const note = parseZoteroChildNote({
      key: 'N1',
      data: {
        key: 'N1',
        itemType: 'note',
        parentItem: 'DOC1',
        note: '<p>Hello <strong>Zotero</strong><img src="x.png"></p>',
        dateModified: '2024-08-01T00:00:00Z',
      },
    });
    expect(note).toEqual({
      sourceId: 'zotero',
      remoteNoteId: 'N1',
      text: 'Hello **Zotero**',
      sourceItemUrl: 'zotero://select/library/items/N1',
      updatedAt: '2024-08-01T00:00:00Z',
    });
  });

  it('maps highlight, underline, sticky/text note, and image/ink annotations', () => {
    const hl = parseZoteroAnnotation({
      key: 'A1',
      data: {
        key: 'A1',
        itemType: 'annotation',
        parentItem: 'ATT1',
        annotationType: 'highlight',
        annotationText: 'Quoted text',
        annotationComment: 'My note',
        annotationPosition: '{"pageIndex":2}',
        annotationSortIndex: '00002|00010|00001',
        tags: [{ tag: 'key' }],
        dateAdded: '2024-01-01T00:00:00Z',
      },
    });
    expect(hl?.kind).toBe('highlight');
    if (hl?.kind === 'highlight') {
      expect(hl.highlight.text).toBe('Quoted text');
      expect(hl.highlight.note).toBe('My note');
      expect(hl.highlight.tags).toEqual(['key']);
      expect(hl.highlight.sourceItemUrl).toBe(
        'zotero://open-pdf/library/items/ATT1?page=3&annotation=A1',
      );
    }

    const sticky = parseZoteroAnnotation({
      key: 'A2',
      data: {
        key: 'A2',
        itemType: 'annotation',
        parentItem: 'ATT1',
        annotationType: 'note',
        annotationComment: 'Sticky thought',
        annotationPosition: '{}',
      },
    });
    expect(sticky?.kind).toBe('note');
    if (sticky?.kind === 'note') {
      expect(sticky.note.text).toBe('Sticky thought');
      expect(sticky.note.sourceItemUrl).toBe('zotero://open-pdf/library/items/ATT1?annotation=A2');
    }

    const imgNoComment = parseZoteroAnnotation({
      key: 'A3',
      data: {
        key: 'A3',
        itemType: 'annotation',
        parentItem: 'ATT1',
        annotationType: 'image',
        annotationComment: '   ',
      },
    });
    expect(imgNoComment).toBeNull();

    const imgWithComment = parseZoteroAnnotation({
      key: 'A4',
      data: {
        key: 'A4',
        itemType: 'annotation',
        parentItem: 'ATT1',
        annotationType: 'image',
        annotationComment: 'Figure 1 shows trend',
        annotationPosition: '{"pageIndex":0}',
      },
    });
    expect(imgWithComment?.kind).toBe('highlight');
    if (imgWithComment?.kind === 'highlight') {
      expect(imgWithComment.highlight.text).toBe('[Image]');
      expect(imgWithComment.highlight.note).toBe('Figure 1 shows trend');
    }

    const inkNoComment = parseZoteroAnnotation({
      key: 'A5',
      data: {
        key: 'A5',
        itemType: 'annotation',
        parentItem: 'ATT1',
        annotationType: 'ink',
      },
    });
    expect(inkNoComment).toBeNull();

    const inkWithComment = parseZoteroAnnotation({
      key: 'A6',
      data: {
        key: 'A6',
        itemType: 'annotation',
        parentItem: 'ATT1',
        annotationType: 'ink',
        annotationComment: 'Circled formula',
      },
    });
    expect(inkWithComment?.kind).toBe('highlight');
    if (inkWithComment?.kind === 'highlight') {
      expect(inkWithComment.highlight.text).toBe('[Ink]');
      expect(inkWithComment.highlight.note).toBe('Circled formula');
    }
  });

  it('sorts annotations by zero-padded annotationSortIndex, then dateAdded, then key', () => {
    expect(normalizeAnnotationSortIndex('2|10|3')).toBe('00000002|00000010|00000003');
    const items = [
      { sortKey: { normalizedSortIndex: normalizeAnnotationSortIndex('10|1'), dateAdded: '2024-01-01', key: 'A' } },
      { sortKey: { normalizedSortIndex: normalizeAnnotationSortIndex('2|9'), dateAdded: '2024-01-02', key: 'B' } },
      { sortKey: { normalizedSortIndex: normalizeAnnotationSortIndex('2|9'), dateAdded: '2024-01-01', key: 'D' } },
      { sortKey: { normalizedSortIndex: normalizeAnnotationSortIndex('2|9'), dateAdded: '2024-01-01', key: 'C' } },
      { sortKey: { normalizedSortIndex: '', dateAdded: '2020-01-01', key: 'E' } },
    ];
    expect(sortZoteroAnnotations(items).map((item) => item.sortKey.key)).toEqual([
      'C',
      'D',
      'B',
      'A',
      'E',
    ]);
  });

  it('allows /children only on PDF, EPUB, and non-linked_url HTML snapshot attachments', () => {
    expect(
      canZoteroAttachmentHaveChildren({
        key: 'A1',
        data: { itemType: 'attachment', linkMode: 'imported_file', contentType: 'application/pdf' },
      }),
    ).toBe(true);
    expect(
      canZoteroAttachmentHaveChildren({
        key: 'A2',
        data: { itemType: 'attachment', linkMode: 'linked_file', contentType: 'application/epub+zip' },
      }),
    ).toBe(true);
    expect(
      canZoteroAttachmentHaveChildren({
        key: 'A3',
        data: { itemType: 'attachment', linkMode: 'imported_url', contentType: 'text/html' },
      }),
    ).toBe(true);
    expect(
      canZoteroAttachmentHaveChildren({
        key: 'A4',
        data: { itemType: 'attachment', linkMode: 'linked_url', contentType: 'text/html' },
      }),
    ).toBe(false);
    expect(
      canZoteroAttachmentHaveChildren({
        key: 'A5',
        data: { itemType: 'attachment', linkMode: 'linked_url', contentType: '' },
      }),
    ).toBe(false);
    expect(
      canZoteroAttachmentHaveChildren({
        key: 'A6',
        data: { itemType: 'attachment', linkMode: 'imported_file', contentType: 'image/png' },
      }),
    ).toBe(false);
    expect(
      canZoteroAttachmentHaveChildren({
        key: 'A7',
        data: { itemType: 'attachment', linkMode: 'linked_file', contentType: 'text/html' },
      }),
    ).toBe(false);
    expect(
      canZoteroAttachmentHaveChildren({
        key: 'D1',
        data: { itemType: 'journalArticle' },
      }),
    ).toBe(false);
  });
});
