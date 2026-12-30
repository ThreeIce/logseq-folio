import { describe, expect, it } from 'vitest';
import type { ZoteroAdmissionRules } from '../../../src/config/graph-config';
import type { RemoteDocBundle } from '../../../src/domain/types';
import { evaluateZoteroSyncScope } from '../../../src/sources/zotero/admission';

function makeBundle(overrides: Partial<RemoteDocBundle> = {}): RemoteDocBundle {
  return {
    doc: {
      sourceId: 'zotero',
      remoteDocId: 'DOC1',
      title: 'Title',
      authors: [],
      sourceUrl: null,
      publication: null,
      summary: null,
      publishedDate: null,
      savedAt: null,
      tags: [],
      sourceItemUrl: 'zotero://select/library/items/DOC1',
      location: null,
      category: 'journalArticle',
      updatedAt: '2024-01-01T00:00:00Z',
    },
    documentNotes: [],
    highlights: [],
    isCompleteChildrenSnapshot: true,
    ...overrides,
  };
}

const ALL_OFF: ZoteroAdmissionRules = {
  includeWithHighlights: false,
  includeWithDocumentNote: false,
  syncTags: [],
  syncCollectionKeys: [],
};

describe('evaluateZoteroSyncScope', () => {
  it('does not admit when all rules are unset/disabled and document is unanchored', () => {
    expect(evaluateZoteroSyncScope({ bundle: makeBundle(), rules: ALL_OFF })).toBe(false);
    expect(
      evaluateZoteroSyncScope({
        bundle: makeBundle(),
        rules: ALL_OFF,
        rawCollectionKeys: ['C1'],
        expandedSyncCollectionKeys: new Set(),
      }),
    ).toBe(false);
  });

  it('always admits anchored documents', () => {
    expect(
      evaluateZoteroSyncScope({ bundle: makeBundle(), rules: ALL_OFF, isAnchored: true }),
    ).toBe(true);
  });

  it('admits documents with highlights or localHasHighlights on partial snapshots', () => {
    const withHl = makeBundle({
      highlights: [
        {
          sourceId: 'zotero',
          remoteHighlightId: 'H1',
          text: 'q',
          note: '',
          tags: [],
          sourceItemUrl: null,
          sortOrder: { locationOffset: 0, createdAt: '2024-01-01', remoteHighlightId: 'H1' },
          updatedAt: '2024-01-01',
        },
      ],
    });
    expect(
      evaluateZoteroSyncScope({
        bundle: withHl,
        rules: { ...ALL_OFF, includeWithHighlights: true },
      }),
    ).toBe(true);

    const partial = makeBundle({ isCompleteChildrenSnapshot: false });
    expect(
      evaluateZoteroSyncScope({
        bundle: partial,
        rules: { ...ALL_OFF, includeWithHighlights: true },
        localHasHighlights: true,
      }),
    ).toBe(true);

    expect(
      evaluateZoteroSyncScope({
        bundle: makeBundle({ isCompleteChildrenSnapshot: true }),
        rules: { ...ALL_OFF, includeWithHighlights: true },
        localHasHighlights: true,
      }),
    ).toBe(false);
  });

  it('admits documents only when document note is non-empty after trim', () => {
    const blankNote = makeBundle({
      documentNotes: [
        { sourceId: 'zotero', remoteNoteId: 'N1', text: '   \n ', updatedAt: '2024-01-01' },
      ],
    });
    expect(
      evaluateZoteroSyncScope({
        bundle: blankNote,
        rules: { ...ALL_OFF, includeWithDocumentNote: true },
      }),
    ).toBe(false);

    const realNote = makeBundle({
      documentNotes: [
        { sourceId: 'zotero', remoteNoteId: 'N1', text: 'Note body', updatedAt: '2024-01-01' },
      ],
    });
    expect(
      evaluateZoteroSyncScope({
        bundle: realNote,
        rules: { ...ALL_OFF, includeWithDocumentNote: true },
      }),
    ).toBe(true);
  });

  it('matches syncTags literally (case-sensitive) and includes auto tags', () => {
    const bundle = makeBundle({
      doc: {
        ...makeBundle().doc,
        tags: ['ToRead', 'auto-ml'],
        manualTags: ['ToRead'],
      },
    });
    expect(
      evaluateZoteroSyncScope({
        bundle,
        rules: { ...ALL_OFF, syncTags: ['toread'] },
      }),
    ).toBe(false);
    expect(
      evaluateZoteroSyncScope({
        bundle,
        rules: { ...ALL_OFF, syncTags: ['ToRead'] },
      }),
    ).toBe(true);
    expect(
      evaluateZoteroSyncScope({
        bundle,
        rules: { ...ALL_OFF, syncTags: ['auto-ml'] },
      }),
    ).toBe(true);
  });

  it('admits when rawCollectionKeys intersects non-empty expandedSyncCollectionKeys', () => {
    expect(
      evaluateZoteroSyncScope({
        bundle: makeBundle(),
        rules: { ...ALL_OFF, syncCollectionKeys: ['ROOT'] },
        rawCollectionKeys: ['CHILD'],
        expandedSyncCollectionKeys: new Set(['ROOT', 'CHILD']),
      }),
    ).toBe(true);

    expect(
      evaluateZoteroSyncScope({
        bundle: makeBundle(),
        rules: { ...ALL_OFF, syncCollectionKeys: ['ROOT'] },
        rawCollectionKeys: ['OTHER'],
        expandedSyncCollectionKeys: new Set(['ROOT', 'CHILD']),
      }),
    ).toBe(false);
  });
});
