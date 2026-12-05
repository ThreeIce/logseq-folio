import { describe, expect, it } from 'vitest';
import type { ReadwiseAdmissionRules } from '../../src/config/graph-config';
import type { RemoteDocBundle } from '../../src/domain/types';
import {
  evaluateDocumentAdmission,
  hasCaseInsensitiveTagMatch,
} from '../../src/reader/admission';

function makeBundle(overrides: {
  location?: string | null;
  tags?: readonly string[];
  hasHighlight?: boolean;
  documentNoteText?: string | null;
}): RemoteDocBundle {
  return {
    doc: {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc_1',
      title: 'Test Doc',
      authors: [],
      sourceUrl: null,
      publication: null,
      summary: null,
      publishedDate: null,
      savedAt: null,
      tags: overrides.tags ?? [],
      sourceItemUrl: null,
      location: overrides.location === undefined ? 'later' : overrides.location,
      category: 'article',
      updatedAt: '2026-12-05T00:00:00.000Z',
    },
    documentNotes:
      overrides.documentNoteText !== undefined && overrides.documentNoteText !== null
        ? [
            {
              sourceId: 'readwise-reader',
              remoteNoteId: 'doc_1',
              text: overrides.documentNoteText,
              updatedAt: '2026-12-05T00:00:00.000Z',
            },
          ]
        : [],
    highlights: overrides.hasHighlight
      ? [
          {
            sourceId: 'readwise-reader',
            remoteHighlightId: 'hl_1',
            text: 'Quoted text',
            note: '',
            tags: [],
            sourceItemUrl: null,
            sortOrder: {
              locationOffset: 10,
              createdAt: '2026-12-05T00:00:00.000Z',
              remoteHighlightId: 'hl_1',
            },
            updatedAt: '2026-12-05T00:00:00.000Z',
          },
        ]
      : [],
    isCompleteChildrenSnapshot: true,
  };
}

const DEFAULT_RULES: ReadwiseAdmissionRules = {
  excludeFeed: true,
  includeWithHighlights: true,
  includeWithDocumentNote: true,
  syncTags: ['Logseq', 'Evergreen'],
};

describe('evaluateDocumentAdmission', () => {
  it('unconditionally admits already-anchored documents even if feed or empty', () => {
    const emptyFeedBundle = makeBundle({
      location: 'feed',
      tags: [],
      hasHighlight: false,
      documentNoteText: null,
    });
    expect(evaluateDocumentAdmission(emptyFeedBundle, DEFAULT_RULES, true)).toBe(true);
    expect(evaluateDocumentAdmission(emptyFeedBundle, DEFAULT_RULES, false)).toBe(false);
  });

  it('excludes unanchored feed items when excludeFeed is true, even with highlights/notes/tags', () => {
    const richFeedBundle = makeBundle({
      location: 'feed',
      tags: ['logseq'],
      hasHighlight: true,
      documentNoteText: 'Important note',
    });
    expect(evaluateDocumentAdmission(richFeedBundle, DEFAULT_RULES, false)).toBe(false);
    expect(
      evaluateDocumentAdmission(richFeedBundle, { ...DEFAULT_RULES, excludeFeed: false }, false),
    ).toBe(true);
  });

  it('admits when any of the 3 OR rules match', () => {
    expect(
      evaluateDocumentAdmission(
        makeBundle({ hasHighlight: true }),
        {
          excludeFeed: true,
          includeWithHighlights: true,
          includeWithDocumentNote: false,
          syncTags: [],
        },
        false,
      ),
    ).toBe(true);

    expect(
      evaluateDocumentAdmission(
        makeBundle({ documentNoteText: 'A doc note' }),
        {
          excludeFeed: true,
          includeWithHighlights: false,
          includeWithDocumentNote: true,
          syncTags: [],
        },
        false,
      ),
    ).toBe(true);

    expect(
      evaluateDocumentAdmission(
        makeBundle({ documentNoteText: '   ' }),
        {
          excludeFeed: true,
          includeWithHighlights: false,
          includeWithDocumentNote: true,
          syncTags: [],
        },
        false,
      ),
    ).toBe(false);

    expect(
      evaluateDocumentAdmission(
        makeBundle({ tags: ['EVERGREEN'] }),
        {
          excludeFeed: true,
          includeWithHighlights: false,
          includeWithDocumentNote: false,
          syncTags: ['evergreen'],
        },
        false,
      ),
    ).toBe(true);

    expect(
      evaluateDocumentAdmission(makeBundle({ tags: ['unrelated'] }), DEFAULT_RULES, false),
    ).toBe(false);
  });

  it('matches syncTags case-insensitively with trimming', () => {
    expect(hasCaseInsensitiveTagMatch(['  LoGsEq  '], ['logseq'])).toBe(true);
    expect(hasCaseInsensitiveTagMatch(['music'], [''])).toBe(false);
    expect(hasCaseInsensitiveTagMatch([], ['logseq'])).toBe(false);
  });
});
