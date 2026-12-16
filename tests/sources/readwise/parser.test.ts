import { describe, expect, it } from 'vitest';
import sampleFixture from './fixtures/reader-v3-sample.json';
import { evaluateSyncScope } from '../../../src/sources/readwise/admission';
import {
  assembleDocumentBundles,
  classifyRawItem,
  computeSortTimestampMs,
  extractTagNames,
  normalizeAuthors,
  normalizeIsoTimestamp,
  normalizeMultilineText,
  normalizePublishedDate,
  normalizeTags,
  normalizeTimestamp,
  parseCachedHighlightRecord,
  parseRemoteDocumentMeta,
  readNonEmptyString,
  readString,
} from '../../../src/sources/readwise/parser';
import type { RawReaderItem } from '../../../src/sources/readwise/http-client';

describe('Reader v3 parser', () => {
  describe('normalizeTags', () => {
    it('normalizes object map, array, null, and undefined into deduplicated case-preserved sorted list', () => {
      expect(
        normalizeTags({
          'music-theory': { name: 'Music Theory' },
          learning: { name: ' Learning ' },
          dup: { name: 'Learning' },
          'slug-only': {},
        }),
      ).toEqual(['Learning', 'Music Theory', 'slug-only']);

      expect(normalizeTags(['Zeta', 'Alpha', 'Alpha', '  ', 'beta'])).toEqual([
        'Alpha',
        'Zeta',
        'beta',
      ]);
      expect(normalizeTags({})).toEqual([]);
      expect(normalizeTags(null)).toEqual([]);
      expect(normalizeTags(undefined)).toEqual([]);
    });
  });

  describe('normalizeAuthors', () => {
    it('preserves single string intact without splitting on commas', () => {
      expect(normalizeAuthors('Smith, John')).toEqual(['Smith, John']);
      expect(normalizeAuthors('  yuta  ')).toEqual(['yuta']);
      expect(normalizeAuthors('   ')).toEqual([]);
    });

    it('normalizes arrays and ignores null/undefined', () => {
      expect(normalizeAuthors(['Alice', 'Bob, Jr.', 'Alice', ''])).toEqual(['Alice', 'Bob, Jr.']);
      expect(normalizeAuthors(null)).toEqual([]);
      expect(normalizeAuthors(undefined)).toEqual([]);
    });
  });

  describe('normalizePublishedDate', () => {
    it('accepts YYYY-MM-DD, ISO timestamps, Unix seconds, and Unix milliseconds', () => {
      expect(normalizePublishedDate('2024-05-12')).toBe('2024-05-12');
      expect(normalizePublishedDate('2024-05-12T10:30:00Z')).toBe('2024-05-12');
      expect(normalizePublishedDate('2024-05-12T10:30:00+00:00')).toBe('2024-05-12');
      expect(normalizePublishedDate(1715472000)).toBe('2024-05-12');
      expect(normalizePublishedDate(1715472000000)).toBe('2024-05-12');
      expect(normalizePublishedDate('1715472000')).toBe('2024-05-12');
    });

    it('returns null for invalid dates and null/undefined', () => {
      expect(normalizePublishedDate('2024-02-30')).toBeNull();
      expect(normalizePublishedDate('not-a-date')).toBeNull();
      expect(normalizePublishedDate('')).toBeNull();
      expect(normalizePublishedDate(null)).toBeNull();
      expect(normalizePublishedDate(undefined)).toBeNull();
    });
  });

  describe('normalizeIsoTimestamp & normalizeMultilineText', () => {
    it('normalizes ISO timestamps with +00:00 offset and microseconds to UTC ISO Z', () => {
      expect(normalizeIsoTimestamp('2026-12-05T05:46:58.907000+00:00')).toBe(
        '2026-12-05T05:46:58.907Z',
      );
      expect(normalizeIsoTimestamp('2026-12-05T05:46:58Z')).toBe('2026-12-05T05:46:58.000Z');
      expect(normalizeIsoTimestamp('invalid')).toBeNull();
      expect(normalizeIsoTimestamp(null)).toBeNull();
    });

    it('normalizes CRLF and CR to LF, preserves internal newlines, and trims whitespace-only strings', () => {
      expect(normalizeMultilineText('line1\r\nline2\rline3')).toBe('line1\nline2\nline3');
      expect(normalizeMultilineText('   \r\n\t  ')).toBe('');
      expect(normalizeMultilineText(null)).toBe('');
    });
  });

  describe('classifyRawItem & assembleDocumentBundles (A8 verified shapes)', () => {
    it('classifies docs, highlights, standalone notes, and unknown records', () => {
      const items = sampleFixture.results as readonly RawReaderItem[];
      expect(items.map((item) => classifyRawItem(item))).toEqual([
        'doc',
        'doc',
        'highlight',
        'note',
      ]);
      expect(classifyRawItem({})).toBe('unknown');
    });

    it('assembles sanitized Reader v3 fixture and deduplicates identical highlight.notes + category note (A8)', () => {
      const bundles = assembleDocumentBundles({
        items: sampleFixture.results as readonly RawReaderItem[],
        isCompleteChildrenSnapshot: true,
      });

      expect(bundles).toHaveLength(2);
      const musicBundle = bundles.find((b) => b.doc.remoteDocId === 'doc_music_01');
      expect(musicBundle).toBeDefined();
      expect(musicBundle?.doc.tags).toEqual(['Learning', 'Music Theory']);
      expect(musicBundle?.doc.publishedDate).toBe('2024-05-12');
      expect(musicBundle?.doc.savedAt).toBe('2026-12-05T05:46:58.907Z');
      expect(musicBundle?.documentNotes).toEqual([]);
      expect(musicBundle?.highlights).toHaveLength(1);
      expect(musicBundle?.highlights[0]).toMatchObject({
        remoteHighlightId: 'hl_01',
        text: 'Build a small prototype and show concrete results.',
        note: 'Prototypes make direction concrete for the team.',
        tags: ['Practice'],
      });

      const rssBundle = bundles.find((b) => b.doc.remoteDocId === 'doc_rss_feed_02');
      expect(rssBundle?.doc.authors).toEqual(['Smith, John']);
      expect(rssBundle?.doc.location).toBe('feed');
    });

    it('falls back savedAt from saved_at to created_at and populates note from child category:note when inline notes empty', () => {
      const bundles = assembleDocumentBundles({
        items: [
          {
            id: 'doc_1',
            parent_id: null,
            category: 'article',
            location: 'later',
            title: 'Fallback Test',
            author: 'Author A',
            saved_at: null,
            created_at: '2026-12-01T08:00:00+00:00',
            updated_at: '2026-12-01T09:00:00+00:00',
            notes: '',
            tags: null,
          },
          {
            id: 'doc_note_1',
            parent_id: 'doc_1',
            category: 'note',
            content: 'Standalone doc note\r\nLine 2',
            notes: '',
            created_at: '2026-12-01T08:30:00+00:00',
            updated_at: '2026-12-01T09:30:00+00:00',
          },
          {
            id: 'hl_1',
            parent_id: 'doc_1',
            category: 'highlight',
            content: 'Highlight quote',
            notes: '',
            created_at: '2026-12-01T08:10:00+00:00',
            updated_at: '2026-12-01T08:10:00+00:00',
          },
          {
            id: 'hl_note_1',
            parent_id: 'hl_1',
            category: 'note',
            content: 'Child note only',
            notes: '',
            created_at: '2026-12-01T08:15:00+00:00',
            updated_at: '2026-12-01T08:20:00+00:00',
          },
        ],
      });

      expect(bundles).toHaveLength(1);
      const bundle = bundles[0]!;
      expect(bundle.doc.savedAt).toBe('2026-12-01T08:00:00.000Z');
      expect(bundle.documentNotes).toEqual([
        {
          sourceId: 'readwise-reader',
          remoteNoteId: 'doc_1',
          text: 'Standalone doc note\nLine 2',
          updatedAt: '2026-12-01T09:30:00.000Z',
        },
      ]);
      expect(bundle.highlights[0]?.note).toBe('Child note only');
      expect(bundle.highlights[0]?.updatedAt).toBe('2026-12-01T08:20:00.000Z');
    });

    it('sorts highlights deterministically by (locationOffset ?? Infinity, createdAt, remoteHighlightId)', () => {
      const bundles = assembleDocumentBundles({
        items: [
          {
            id: 'doc_sort',
            parent_id: null,
            category: 'article',
            location: 'archive',
            title: 'Sorting Test',
            updated_at: '2026-12-05T00:00:00Z',
          },
          {
            id: 'hl_no_offset_b',
            parent_id: 'doc_sort',
            category: 'highlight',
            content: 'No offset B',
            created_at: '2026-12-01T00:00:00Z',
            updated_at: '2026-12-01T00:00:00Z',
          },
          {
            id: 'hl_no_offset_a',
            parent_id: 'doc_sort',
            category: 'highlight',
            content: 'No offset A',
            created_at: '2026-12-01T00:00:00Z',
            updated_at: '2026-12-01T00:00:00Z',
          },
          {
            id: 'hl_offset_200',
            parent_id: 'doc_sort',
            category: 'highlight',
            content: 'Offset 200',
            location_offset: 200,
            created_at: '2026-12-03T00:00:00Z',
            updated_at: '2026-12-03T00:00:00Z',
          },
          {
            id: 'hl_offset_50',
            parent_id: 'doc_sort',
            category: 'highlight',
            content: 'Offset 50',
            location: 50,
            created_at: '2026-12-04T00:00:00Z',
            updated_at: '2026-12-04T00:00:00Z',
          },
          {
            id: 'hl_no_offset_earlier',
            parent_id: 'doc_sort',
            category: 'highlight',
            content: 'No offset earlier',
            created_at: '2026-11-30T00:00:00Z',
            updated_at: '2026-11-30T00:00:00Z',
          },
        ],
      });

      expect(bundles[0]?.highlights.map((h) => h.remoteHighlightId)).toEqual([
        'hl_offset_50',
        'hl_offset_200',
        'hl_no_offset_earlier',
        'hl_no_offset_a',
        'hl_no_offset_b',
      ]);
    });

    it('drops empty ghost highlights so they do not trigger highlight admission while keeping highlights with text or note', () => {
      const bundles = assembleDocumentBundles({
        items: [
          {
            id: 'doc_feed_ghost',
            parent_id: null,
            category: 'email',
            location: 'feed',
            title: 'Pure Feed Email With Ghost Highlight',
            updated_at: '2026-12-06T00:00:00Z',
          },
          {
            id: 'hl_ghost_empty',
            parent_id: 'doc_feed_ghost',
            category: 'highlight',
            content: '',
            notes: '',
            updated_at: '2026-12-06T00:01:00Z',
          },
          {
            id: 'hl_ghost_whitespace',
            parent_id: 'doc_feed_ghost',
            category: 'highlight',
            content: '   \r\n\t  ',
            notes: '   ',
            updated_at: '2026-12-06T00:02:00Z',
          },
          {
            id: 'doc_kept',
            parent_id: null,
            category: 'article',
            location: 'later',
            title: 'Doc With Text-Only And Note-Only Highlights',
            updated_at: '2026-12-06T01:00:00Z',
          },
          {
            id: 'hl_text_only',
            parent_id: 'doc_kept',
            category: 'highlight',
            content: 'Non-empty highlight text',
            notes: '',
            updated_at: '2026-12-06T01:01:00Z',
          },
          {
            id: 'hl_note_only',
            parent_id: 'doc_kept',
            category: 'highlight',
            content: '',
            notes: 'Non-empty inline note',
            updated_at: '2026-12-06T01:02:00Z',
          },
          {
            id: 'hl_child_note_only',
            parent_id: 'doc_kept',
            category: 'highlight',
            content: '   ',
            notes: '',
            updated_at: '2026-12-06T01:03:00Z',
          },
          {
            id: 'note_for_child_only',
            parent_id: 'hl_child_note_only',
            category: 'note',
            content: 'Non-empty child note',
            updated_at: '2026-12-06T01:04:00Z',
          },
          {
            id: 'hl_kept_ghost',
            parent_id: 'doc_kept',
            category: 'highlight',
            content: '',
            notes: '',
            updated_at: '2026-12-06T01:05:00Z',
          },
        ],
      });

      const ghostDoc = bundles.find((b) => b.doc.remoteDocId === 'doc_feed_ghost')!;
      expect(ghostDoc.highlights).toEqual([]);
      expect(
        evaluateSyncScope(ghostDoc, {
          includeWithHighlights: true,
          includeWithDocumentNote: true,
          syncTags: [],
          excludePureFeed: true,
        }),
      ).toBe(false);

      const keptDoc = bundles.find((b) => b.doc.remoteDocId === 'doc_kept')!;
      expect(keptDoc.highlights.map((h) => h.remoteHighlightId)).toEqual([
        'hl_text_only',
        'hl_note_only',
        'hl_child_note_only',
      ]);
    });
  });

  describe('exported catalog & parser helpers', () => {
    it('exports string, tag, timestamp, and sortTimestampMs helpers', () => {
      expect(readString('  hi  ')).toBe('  hi  ');
      expect(readString(123)).toBeNull();
      expect(readNonEmptyString('  hi  ')).toBe('hi');
      expect(readNonEmptyString('   ')).toBeNull();
      expect(extractTagNames({ a: { name: 'Beta' }, b: { name: 'Alpha' } })).toEqual([
        'Alpha',
        'Beta',
      ]);
      expect(normalizeTimestamp('2026-12-05T10:00:00Z')).toBe('2026-12-05T10:00:00.000Z');
      expect(
        computeSortTimestampMs('2026-12-06T00:00:00.000Z', '2026-12-01T00:00:00.000Z'),
      ).toBe(Date.parse('2026-12-06T00:00:00.000Z'));
      expect(
        computeSortTimestampMs('1970-01-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'),
      ).toBe(Date.parse('2026-12-01T00:00:00.000Z'));
      expect(computeSortTimestampMs('invalid', null)).toBe(0);
    });

    it('parses remote document meta and cached highlight records directly', () => {
      expect(parseRemoteDocumentMeta({})).toBeNull();
      const meta = parseRemoteDocumentMeta({
        id: 'doc_x',
        title: 'Direct Meta',
        author: 'Ada',
        site_name: 'Blog',
        location: 'Archive',
        category: 'Article',
        tags: { k: { name: 'Tech' } },
        saved_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-05T00:00:00Z',
      });
      expect(meta?.remoteDocId).toBe('doc_x');
      expect(meta?.location).toBe('archive');
      expect(meta?.tags).toEqual(['Tech']);

      expect(parseCachedHighlightRecord({ id: 'doc_x', category: 'article' })).toBeNull();
      const hl = parseCachedHighlightRecord(
        {
          id: 'hl_x',
          parent_id: 'doc_x',
          category: 'highlight',
          content: 'Quote\r\nLine 2',
          notes: 'Inline note',
          location_offset: 42,
          url: 'https://read.readwise.io/read/hl_x',
          tags: ['Tag1'],
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-02T00:00:00Z',
        },
        [
          {
            id: 'note_x',
            parent_id: 'hl_x',
            category: 'note',
            content: 'Extra child note',
            created_at: '2026-12-03T00:00:00Z',
            updated_at: '2026-12-04T00:00:00Z',
          },
        ],
      );
      expect(hl).toEqual({
        id: 'hl_x',
        parentDocId: 'doc_x',
        content: 'Quote\nLine 2',
        notes: 'Inline note\n\nExtra child note',
        tags: ['Tag1'],
        url: 'https://read.readwise.io/read/hl_x',
        locationOffset: 42,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-04T00:00:00.000Z',
      });
    });
  });
});
