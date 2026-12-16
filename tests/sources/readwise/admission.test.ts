import { describe, expect, it } from 'vitest';
import type { ReadwiseAdmissionRules } from '../../../src/config/graph-config';
import type { RemoteDocBundle } from '../../../src/domain/types';
import {
  evaluateSyncScope,
  hasCaseInsensitiveTagMatch,
} from '../../../src/sources/readwise/admission';

function makeBundle(overrides: {
  location?: string | null;
  tags?: readonly string[];
  hasHighlight?: boolean;
  documentNoteText?: string | null;
  isCompleteChildrenSnapshot?: boolean;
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
    isCompleteChildrenSnapshot: overrides.isCompleteChildrenSnapshot ?? true,
  };
}

const DEFAULT_RULES: ReadwiseAdmissionRules = {
  excludePureFeed: true,
  includeWithHighlights: true,
  includeWithDocumentNote: true,
  syncTags: ['Logseq', 'Evergreen'],
};

describe('evaluateSyncScope', () => {
  it('skips manually imported out-of-scope documents with no highlights, no document note, and no sync tag', () => {
    const manuallyImportedDoc = makeBundle({
      location: 'later',
      tags: ['ordinary-tag'],
      hasHighlight: false,
      documentNoteText: null,
      isCompleteChildrenSnapshot: false,
    });
    expect(
      evaluateSyncScope(manuallyImportedDoc, DEFAULT_RULES, { localHasHighlights: false }),
    ).toBe(false);
    expect(evaluateSyncScope(manuallyImportedDoc, DEFAULT_RULES)).toBe(false);
  });

  it('admits a previously out-of-scope document once it gains a highlight under includeWithHighlights', () => {
    const docWithNewHighlight = makeBundle({
      location: 'later',
      tags: ['ordinary-tag'],
      hasHighlight: true,
      documentNoteText: null,
      isCompleteChildrenSnapshot: false,
    });
    expect(
      evaluateSyncScope(docWithNewHighlight, DEFAULT_RULES, { localHasHighlights: false }),
    ).toBe(true);
  });

  it('skips a document whose sole Document Note was cleared when it has no highlights or sync tags', () => {
    const clearedDocNote = makeBundle({
      location: 'later',
      tags: [],
      hasHighlight: false,
      documentNoteText: '',
      isCompleteChildrenSnapshot: false,
    });
    expect(
      evaluateSyncScope(clearedDocNote, DEFAULT_RULES, { localHasHighlights: false }),
    ).toBe(false);

    const noDocNote = makeBundle({
      location: 'later',
      tags: [],
      hasHighlight: false,
      documentNoteText: null,
      isCompleteChildrenSnapshot: false,
    });
    expect(
      evaluateSyncScope(noDocNote, DEFAULT_RULES, { localHasHighlights: false }),
    ).toBe(false);
  });

  it('admits incremental title-only updates for locally highlighted docs via localHasHighlights, but trusts full snapshots when remote highlights are empty', () => {
    const incrementalTitleUpdate = makeBundle({
      location: 'later',
      tags: [],
      hasHighlight: false,
      documentNoteText: null,
      isCompleteChildrenSnapshot: false,
    });
    expect(
      evaluateSyncScope(incrementalTitleUpdate, DEFAULT_RULES, { localHasHighlights: true }),
    ).toBe(true);
    expect(
      evaluateSyncScope(
        incrementalTitleUpdate,
        { ...DEFAULT_RULES, includeWithHighlights: false },
        { localHasHighlights: true },
      ),
    ).toBe(false);

    const fullSnapshotNoHighlights = makeBundle({
      location: 'later',
      tags: [],
      hasHighlight: false,
      documentNoteText: null,
      isCompleteChildrenSnapshot: true,
    });
    expect(
      evaluateSyncScope(fullSnapshotNoHighlights, DEFAULT_RULES, { localHasHighlights: true }),
    ).toBe(false);
  });

  it('excludePureFeed: true blocks pure feed items even when anchored or tagged, while admitting feed items with highlights (remote or local incremental) or non-empty document notes', () => {
    const pureFeedBundle = makeBundle({
      location: 'feed',
      tags: [],
      hasHighlight: false,
      documentNoteText: null,
      isCompleteChildrenSnapshot: false,
    });
    expect(
      evaluateSyncScope(pureFeedBundle, DEFAULT_RULES, { localHasHighlights: false }),
    ).toBe(false);

    const taggedPureFeedBundle = makeBundle({
      location: 'feed',
      tags: ['logseq'],
      hasHighlight: false,
      documentNoteText: null,
    });
    expect(evaluateSyncScope(taggedPureFeedBundle, DEFAULT_RULES)).toBe(false);

    const whitespaceNoteTaggedFeedBundle = makeBundle({
      location: 'feed',
      tags: ['logseq'],
      hasHighlight: false,
      documentNoteText: '   \n\t  ',
    });
    expect(evaluateSyncScope(whitespaceNoteTaggedFeedBundle, DEFAULT_RULES)).toBe(false);

    const incrementalLocallyHighlightedFeed = makeBundle({
      location: 'feed',
      tags: [],
      hasHighlight: false,
      documentNoteText: null,
      isCompleteChildrenSnapshot: false,
    });
    expect(
      evaluateSyncScope(incrementalLocallyHighlightedFeed, DEFAULT_RULES, {
        localHasHighlights: true,
      }),
    ).toBe(true);

    const highlightedFeedBundle = makeBundle({
      location: 'feed',
      tags: [],
      hasHighlight: true,
      documentNoteText: null,
    });
    expect(evaluateSyncScope(highlightedFeedBundle, DEFAULT_RULES)).toBe(true);

    const highlightedTaggedFeedBundle = makeBundle({
      location: 'feed',
      tags: ['logseq'],
      hasHighlight: true,
      documentNoteText: null,
    });
    expect(
      evaluateSyncScope(highlightedTaggedFeedBundle, {
        excludePureFeed: true,
        includeWithHighlights: false,
        includeWithDocumentNote: false,
        syncTags: ['Logseq'],
      }),
    ).toBe(true);

    const notedFeedBundle = makeBundle({
      location: 'feed',
      tags: [],
      hasHighlight: false,
      documentNoteText: 'Important note',
    });
    expect(evaluateSyncScope(notedFeedBundle, DEFAULT_RULES)).toBe(true);

    const notedTaggedFeedBundle = makeBundle({
      location: 'feed',
      tags: ['logseq'],
      hasHighlight: false,
      documentNoteText: 'Important note',
    });
    expect(
      evaluateSyncScope(notedTaggedFeedBundle, {
        excludePureFeed: true,
        includeWithHighlights: false,
        includeWithDocumentNote: false,
        syncTags: ['Logseq'],
      }),
    ).toBe(true);
  });

  it('excludePureFeed: false admits tagged pure feed items while still rejecting untagged pure feed items', () => {
    const rules: ReadwiseAdmissionRules = {
      ...DEFAULT_RULES,
      excludePureFeed: false,
    };

    const taggedPureFeedBundle = makeBundle({
      location: 'feed',
      tags: ['logseq'],
      hasHighlight: false,
      documentNoteText: null,
    });
    expect(evaluateSyncScope(taggedPureFeedBundle, rules)).toBe(true);

    const untaggedPureFeedBundle = makeBundle({
      location: 'feed',
      tags: [],
      hasHighlight: false,
      documentNoteText: null,
    });
    expect(evaluateSyncScope(untaggedPureFeedBundle, rules)).toBe(false);
  });

  it('admits when any of the 3 OR rules match', () => {
    expect(
      evaluateSyncScope(makeBundle({ hasHighlight: true }), {
        excludePureFeed: true,
        includeWithHighlights: true,
        includeWithDocumentNote: false,
        syncTags: [],
      }),
    ).toBe(true);

    expect(
      evaluateSyncScope(makeBundle({ documentNoteText: 'A doc note' }), {
        excludePureFeed: true,
        includeWithHighlights: false,
        includeWithDocumentNote: true,
        syncTags: [],
      }),
    ).toBe(true);

    expect(
      evaluateSyncScope(makeBundle({ documentNoteText: '   ' }), {
        excludePureFeed: true,
        includeWithHighlights: false,
        includeWithDocumentNote: true,
        syncTags: [],
      }),
    ).toBe(false);

    expect(
      evaluateSyncScope(makeBundle({ tags: ['EVERGREEN'] }), {
        excludePureFeed: true,
        includeWithHighlights: false,
        includeWithDocumentNote: false,
        syncTags: ['evergreen'],
      }),
    ).toBe(true);

    expect(evaluateSyncScope(makeBundle({ tags: ['unrelated'] }), DEFAULT_RULES)).toBe(false);
  });

  it('matches syncTags case-insensitively with trimming', () => {
    expect(hasCaseInsensitiveTagMatch(['  LoGsEq  '], ['logseq'])).toBe(true);
    expect(hasCaseInsensitiveTagMatch(['music'], [''])).toBe(false);
    expect(hasCaseInsensitiveTagMatch([], ['logseq'])).toBe(false);
  });
});
