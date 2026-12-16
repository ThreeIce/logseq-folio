import { describe, expect, it } from 'vitest';
import {
  applyDeltaRawItemsToDocsMap,
  assembleSingleImportBundle,
  buildFullSnapshotFromRawItems,
  isContiguousWindow,
  isPureFeedCatalogEntry,
  maxIsoTimestamp,
  mergeHighlightsAndNotes,
  minIsoTimestamp,
  rawDocToCatalogEntry,
} from '../../../src/sources/readwise/catalog-mapper';
import type { RawReaderItem } from '../../../src/sources/readwise/http-client';

describe('readwise/catalog-mapper (pure sync)', () => {
  it('maps raw docs to CatalogEntry, ignores non-docs, and identifies pure-feed entries', () => {
    expect(
      rawDocToCatalogEntry({
        id: 'hl-1',
        category: 'highlight',
        parent_id: 'doc-1',
        content: 'Quote',
      }),
    ).toBeNull();

    const feedEntry = rawDocToCatalogEntry({
      id: 'doc-feed',
      category: 'rss',
      location: 'feed',
      title: 'Feed Post',
      author: 'Author X',
      notes: '',
      saved_at: '2026-12-07T08:00:00.000Z',
      updated_at: '2026-12-07T09:00:00.000Z',
    });
    expect(feedEntry).not.toBeNull();
    expect(isPureFeedCatalogEntry(feedEntry!)).toBe(true);

    const notedFeedEntry = rawDocToCatalogEntry({
      id: 'doc-feed-noted',
      category: 'rss',
      location: 'feed',
      title: 'Noted Feed Post',
      notes: 'Important note',
      updated_at: '2026-12-07T09:00:00.000Z',
    });
    expect(notedFeedEntry?.hasDocumentNote).toBe(true);
    expect(isPureFeedCatalogEntry(notedFeedEntry!)).toBe(false);
  });

  it('prevents ghost-note resurrection in mergeHighlightsAndNotes for stale or equal-timestamp notes, and accepts strictly newer notes', () => {
    const existing = {
      'doc-1': [
        {
          id: 'hl-1',
          parentDocId: 'doc-1',
          content: 'Quote text',
          notes: 'Old note that will be cleared',
          tags: [],
          url: null,
          locationOffset: 10,
          createdAt: '2026-12-07T09:00:00.000Z',
          updatedAt: '2026-12-07T09:00:00.000Z',
        },
      ],
    };

    const clearedHighlight: RawReaderItem = {
      id: 'hl-1',
      category: 'highlight',
      parent_id: 'doc-1',
      content: 'Quote text',
      notes: '',
      location_offset: 10,
      created_at: '2026-12-07T09:00:00.000Z',
      updated_at: '2026-12-07T10:00:00.000Z',
    };
    const equalTsNote: RawReaderItem = {
      id: 'note-equal',
      category: 'note',
      parent_id: 'hl-1',
      content: 'Stale ghost note',
      created_at: '2026-12-07T09:00:00.000Z',
      updated_at: '2026-12-07T10:00:00.000Z',
    };

    const afterClear = mergeHighlightsAndNotes(existing, [clearedHighlight, equalTsNote]);
    expect(afterClear['doc-1']?.[0]?.notes).toBe('');

    const newerNote: RawReaderItem = {
      id: 'note-newer',
      category: 'note',
      parent_id: 'hl-1',
      content: 'Brand new note',
      created_at: '2026-12-07T10:05:00.000Z',
      updated_at: '2026-12-07T10:05:00.000Z',
    };
    const afterNewNote = mergeHighlightsAndNotes(afterClear, [newerNote]);
    expect(afterNewNote['doc-1']?.[0]?.notes).toBe('Brand new note');
    expect(afterNewNote['doc-1']?.[0]?.updatedAt).toBe('2026-12-07T10:05:00.000Z');
  });

  it('builds full snapshots, applies incremental deltas with pure-feed filtering, and checks timestamp/window helpers', () => {
    const rawItems: RawReaderItem[] = [
      {
        id: 'doc-lib',
        category: 'article',
        location: 'later',
        title: 'Library Doc',
        updated_at: '2026-12-07T10:00:00.000Z',
      },
      {
        id: 'doc-feed-pure',
        category: 'rss',
        location: 'feed',
        title: 'Pure Feed',
        updated_at: '2026-12-07T10:00:00.000Z',
      },
      {
        id: 'doc-feed-hl',
        category: 'rss',
        location: 'feed',
        title: 'Annotated Feed',
        updated_at: '2026-12-07T10:00:00.000Z',
      },
      {
        id: 'hl-feed',
        category: 'highlight',
        parent_id: 'doc-feed-hl',
        content: 'Annotated feed quote',
        created_at: '2026-12-07T10:01:00.000Z',
        updated_at: '2026-12-07T10:01:00.000Z',
      },
    ];

    const filtered = buildFullSnapshotFromRawItems(rawItems, false);
    expect(Array.from(filtered.docsMap.keys()).sort()).toEqual(['doc-feed-hl', 'doc-lib']);
    expect(filtered.docsMap.get('doc-feed-hl')?.hasHighlight).toBe(true);

    const unfiltered = buildFullSnapshotFromRawItems(rawItems, true);
    expect(Array.from(unfiltered.docsMap.keys()).sort()).toEqual([
      'doc-feed-hl',
      'doc-feed-pure',
      'doc-lib',
    ]);

    const deltaApplied = applyDeltaRawItemsToDocsMap(
      filtered.docsMap,
      [
        {
          id: 'doc-feed-pure-2',
          category: 'rss',
          location: 'feed',
          title: 'Another Pure Feed',
          updated_at: '2026-12-07T11:00:00.000Z',
        },
      ],
      filtered.highlightsByDocId,
      false,
    );
    expect(deltaApplied.nextDocs.has('doc-feed-pure-2')).toBe(false);

    expect(maxIsoTimestamp('2026-12-07T09:00:00.000Z', '2026-12-07T10:00:00.000Z')).toBe(
      '2026-12-07T10:00:00.000Z',
    );
    expect(minIsoTimestamp('2026-12-07T09:00:00.000Z', '2026-12-07T10:00:00.000Z')).toBe(
      '2026-12-07T09:00:00.000Z',
    );
    expect(isContiguousWindow('2026-12-07T09:59:00.000Z', '2026-12-07T10:00:00.000Z')).toBe(true);
    expect(isContiguousWindow('2026-12-07T10:01:00.000Z', '2026-12-07T10:00:00.000Z')).toBe(false);

    const bundle = assembleSingleImportBundle(
      {
        id: 'doc-lib',
        category: 'article',
        location: 'later',
        title: 'Library Doc',
        notes: 'Doc note',
        updated_at: '2026-12-07T10:00:00.000Z',
      },
      'doc-lib',
      [
        {
          id: 'hl-b',
          parentDocId: 'doc-lib',
          content: 'Second',
          notes: '',
          tags: [],
          url: null,
          locationOffset: 20,
          createdAt: '2026-12-07T10:00:00.000Z',
          updatedAt: '2026-12-07T10:00:00.000Z',
        },
        {
          id: 'hl-a',
          parentDocId: 'doc-lib',
          content: 'First',
          notes: 'Note A',
          tags: ['t1'],
          url: null,
          locationOffset: 5,
          createdAt: '2026-12-07T09:00:00.000Z',
          updatedAt: '2026-12-07T09:00:00.000Z',
        },
      ],
    );
    expect(bundle.documentNotes).toHaveLength(1);
    expect(bundle.highlights.map((h) => h.remoteHighlightId)).toEqual(['hl-a', 'hl-b']);
    expect(bundle.isCompleteChildrenSnapshot).toBe(true);
  });
});
