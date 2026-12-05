import { describe, expect, it } from 'vitest';
import sampleFixture from './fixtures/reader-v3-sample.json';
import {
  assembleDocumentBundles,
  classifyRawItem,
  normalizeAuthors,
  normalizeIsoTimestamp,
  normalizeMultilineText,
  normalizePublishedDate,
  normalizeTags,
} from '../../src/reader/parser';
import type { RawReaderItem } from '../../src/reader/http-client';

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
  });
});
