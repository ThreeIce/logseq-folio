import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEFAULT_TITLE_SANITIZATION } from '../../src/config/graph-config';
import {
  DEFAULT_PROP_SLOT_OPTIONS,
  PROP_SPECS,
  createAllEnabledPropsMap,
} from '../../src/domain/schema-specs';
import type {
  PropEnablementMap,
  RemoteDocumentMeta,
  RemoteDocumentNote,
  RemoteHighlight,
} from '../../src/domain/types';
import {
  computeDocFingerprint,
  computeDocumentNoteFingerprint,
  computeHighlightFingerprint,
  computeTextBlockFingerprint,
  formatPageFingerprints,
  parsePageFingerprints,
  parseSingleFingerprint,
  sha256Hex,
  upsertPageFingerprintSegment,
} from '../../src/reconcile/fingerprint';

function makeDoc(overrides: Partial<RemoteDocumentMeta> = {}): RemoteDocumentMeta {
  return {
    sourceId: 'readwise-reader',
    remoteDocId: 'doc-1',
    title: 'Sample Article',
    authors: ['Alice Smith'],
    sourceUrl: 'https://example.com/article',
    publication: 'Example Blog',
    summary: 'Short summary',
    publishedDate: '2026-12-01',
    savedAt: '2026-12-05T10:00:00Z',
    tags: [],
    sourceItemUrl: 'https://read.readwise.io/read/doc-1',
    location: 'later',
    category: 'article',
    updatedAt: '2026-12-05T10:05:00Z',
    ...overrides,
  };
}

function makeHighlight(overrides: Partial<RemoteHighlight> = {}): RemoteHighlight {
  return {
    sourceId: 'readwise-reader',
    remoteHighlightId: 'hl-1',
    text: 'Key insight line 1\nline 2',
    note: '',
    tags: [],
    sourceItemUrl: 'https://read.readwise.io/read/hl-1',
    sortOrder: {
      locationOffset: 100,
      createdAt: '2026-12-05T10:01:00Z',
      remoteHighlightId: 'hl-1',
    },
    updatedAt: '2026-12-05T10:01:00Z',
    ...overrides,
  };
}

describe('sha256Hex', () => {
  it('matches Node crypto SHA-256 across empty, ASCII, UTF-8, and multi-block inputs', () => {
    const samples = [
      '',
      'abc',
      'The quick brown fox jumps over the lazy dog',
      '中文测试 🚀 line1\nline2',
      'a'.repeat(55),
      'a'.repeat(56),
      'a'.repeat(64),
      'x'.repeat(2000),
    ];
    for (const sample of samples) {
      const expected = createHash('sha256').update(sample, 'utf8').digest('hex');
      expect(sha256Hex(sample)).toBe(expected);
    }
  });
});

describe('fingerprint formatting and parsing', () => {
  it('parses valid single fingerprints and rejects malformed ones', () => {
    const fp = computeTextBlockFingerprint('hello');
    const parsed = parseSingleFingerprint(fp);
    expect(parsed).not.toBeNull();
    expect(parsed?.version).toBe('v2');
    expect(parsed?.hash16).toMatch(/^[0-9a-f]{16}$/);
    expect(parsed?.nonEmptyMask).toBe(0);

    expect(parseSingleFingerprint(null)).toBeNull();
    expect(parseSingleFingerprint(undefined)).toBeNull();
    expect(parseSingleFingerprint('')).toBeNull();
    expect(parseSingleFingerprint('v1:0123456789abcdef:0')).toBeNull();
    expect(parseSingleFingerprint('v2:short:0')).toBeNull();
    expect(parseSingleFingerprint('v2:0123456789abcdef:zzzz')).toBeNull();
  });

  it('preserves other source segments and sorts lexicographically in multi-source page fingerprints', () => {
    const rwFp = computeDocFingerprint(makeDoc(), createAllEnabledPropsMap());
    const existing = `zotero=v1:aaaaaaaaaaaaaaaa:1f;readwise-reader=v1:bbbbbbbbbbbbbbbb:7`;

    const parsed = parsePageFingerprints(existing);
    expect(parsed.get('zotero')).toBe('v1:aaaaaaaaaaaaaaaa:1f');
    expect(parsed.get('readwise-reader')).toBe('v1:bbbbbbbbbbbbbbbb:7');

    const updated = upsertPageFingerprintSegment(existing, 'readwise-reader', rwFp);
    expect(updated).toBe(`readwise-reader=${rwFp};zotero=v1:aaaaaaaaaaaaaaaa:1f`);

    const formatted = formatPageFingerprints(
      new Map([
        ['zotero', 'v1:aaaaaaaaaaaaaaaa:1f'],
        ['alpha', 'v1:1111111111111111:1'],
      ]),
    );
    expect(formatted).toBe('alpha=v1:1111111111111111:1;zotero=v1:aaaaaaaaaaaaaaaa:1f');
  });
});

describe('per-property enablement rules and bitmask', () => {
  it('produces identical fingerprints for tagless documents when toggling readwiseTags', () => {
    const taglessDoc = makeDoc({ tags: [] });
    const fpOff = computeDocFingerprint(taglessDoc, {
      ...createAllEnabledPropsMap(),
      readwiseTags: false,
    });
    const fpOn = computeDocFingerprint(taglessDoc, createAllEnabledPropsMap());
    expect(fpOn).toBe(fpOff);

    const parsed = parseSingleFingerprint(fpOn);
    expect(parsed).not.toBeNull();
    expect((parsed!.nonEmptyMask & (1 << PROP_SPECS.readwiseTags.bitIndex)) === 0).toBe(true);
  });

  it('changes document fingerprint and sets readwiseTags bit when tagged doc enables readwiseTags', () => {
    const taggedDoc = makeDoc({ tags: ['zeta', 'alpha', 'alpha'] });
    const fpOff = computeDocFingerprint(taggedDoc, {
      ...createAllEnabledPropsMap(),
      readwiseTags: false,
    });
    const fpOn = computeDocFingerprint(taggedDoc, createAllEnabledPropsMap());
    expect(fpOn).not.toBe(fpOff);

    const parsedOff = parseSingleFingerprint(fpOff)!;
    const parsedOn = parseSingleFingerprint(fpOn)!;
    expect((parsedOff.nonEmptyMask & (1 << PROP_SPECS.readwiseTags.bitIndex)) === 0).toBe(true);
    expect((parsedOn.nonEmptyMask & (1 << PROP_SPECS.readwiseTags.bitIndex)) !== 0).toBe(true);

    const reorderedDoc = makeDoc({ tags: ['alpha', 'zeta'] });
    expect(computeDocFingerprint(reorderedDoc, createAllEnabledPropsMap())).toBe(fpOn);
  });

  it('produces identical fingerprints for tagless highlights when toggling readwiseTags', () => {
    const taglessHl = makeHighlight({ tags: [] });
    const fpOff = computeHighlightFingerprint(taglessHl, {
      ...createAllEnabledPropsMap(),
      readwiseTags: false,
    });
    const fpOn = computeHighlightFingerprint(taglessHl, createAllEnabledPropsMap());
    expect(fpOn).toBe(fpOff);
  });

  it('does not include highlight note in highlight fingerprint', () => {
    const enabledProps = createAllEnabledPropsMap();
    const hlWithoutNote = makeHighlight({ note: '' });
    const hlWithNote = makeHighlight({ note: 'My annotation' });
    expect(computeHighlightFingerprint(hlWithNote, enabledProps)).toBe(
      computeHighlightFingerprint(hlWithoutNote, enabledProps),
    );
  });

  it('tracks non-empty bitmask transitions accurately for 0->0 vs 1->0 detection', () => {
    const enabledProps = createAllEnabledPropsMap();
    const withSummary = makeDoc({ summary: 'Has summary', publication: null });
    const withoutSummary = makeDoc({ summary: null, publication: null });

    const maskWith = parseSingleFingerprint(
      computeDocFingerprint(withSummary, enabledProps),
    )!.nonEmptyMask;
    const maskWithout = parseSingleFingerprint(
      computeDocFingerprint(withoutSummary, enabledProps),
    )!.nonEmptyMask;

    const summaryBit = 1 << PROP_SPECS.summary.bitIndex;
    const pubBit = 1 << PROP_SPECS.publication.bitIndex;

    expect((maskWith & summaryBit) !== 0).toBe(true);
    expect((maskWithout & summaryBit) === 0).toBe(true);
    expect((maskWith & pubBit) === 0).toBe(true);
    expect((maskWithout & pubBit) === 0).toBe(true);
  });

  it('normalizes equivalent ISO datetime strings to identical fingerprints', () => {
    const enabledProps = createAllEnabledPropsMap();
    const docA = makeDoc({ savedAt: '2026-12-05T10:00:00Z' });
    const docB = makeDoc({ savedAt: '2026-12-05T10:00:00.000Z' });
    expect(computeDocFingerprint(docA, enabledProps)).toBe(
      computeDocFingerprint(docB, enabledProps),
    );
  });

  it('excludes disabled doc and highlight properties from payload and mask so remote edits to disabled fields are No-op', () => {
    const baseEnabled = createAllEnabledPropsMap();
    const disabledDocProps: PropEnablementMap = {
      ...baseEnabled,
      title: false,
      author: false,
      sourceUrl: false,
      publication: false,
      summary: false,
      publishedDate: false,
      savedAt: false,
      folioSources: false,
      readwiseTags: false,
      readerUrl: false,
    };

    const docA = makeDoc();
    const docB = makeDoc({
      title: 'Completely Different Title',
      authors: ['Bob Jones', 'Carol'],
      sourceUrl: 'https://other.example.com',
      publication: 'Other Pub',
      summary: 'Other Summary',
      publishedDate: '2025-01-01',
      savedAt: '2025-01-02T00:00:00Z',
      tags: ['tag1', 'tag2'],
      sourceItemUrl: 'https://read.readwise.io/read/other',
    });

    const fpA = computeDocFingerprint(docA, disabledDocProps);
    const fpB = computeDocFingerprint(docB, disabledDocProps);
    expect(fpA).toBe(fpB);
    expect(parseSingleFingerprint(fpA)?.nonEmptyMask).toBe(0);

    const disabledHlProps: PropEnablementMap = {
      ...baseEnabled,
      readwiseTags: false,
      readerUrl: false,
    };
    const hlA = makeHighlight({ tags: ['t1'], sourceItemUrl: 'https://read.readwise.io/read/1' });
    const hlB = makeHighlight({ tags: ['t2', 't3'], sourceItemUrl: 'https://read.readwise.io/read/2' });
    expect(computeHighlightFingerprint(hlA, disabledHlProps)).toBe(
      computeHighlightFingerprint(hlB, disabledHlProps),
    );
    expect(parseSingleFingerprint(computeHighlightFingerprint(hlA, disabledHlProps))?.nonEmptyMask).toBe(0);

    const hlTextChanged = makeHighlight({ text: 'Edited highlight body' });
    expect(computeHighlightFingerprint(hlTextChanged, disabledHlProps)).not.toBe(
      computeHighlightFingerprint(hlA, disabledHlProps),
    );
  });

  it('incorporates preserveTaxonomyHierarchy, propOptions, and NUL-separated TaxonomyTerm segments in v2 fingerprints', () => {
    const enabled = createAllEnabledPropsMap();
    const docA = makeDoc({
      sourceId: 'zotero',
      collections: [{ segments: ['Design', 'UI/UX'] }],
    });
    const docB = makeDoc({
      sourceId: 'zotero',
      collections: [{ segments: ['Design/UI', 'UX'] }],
    });
    expect(computeDocFingerprint(docA, enabled)).not.toBe(computeDocFingerprint(docB, enabled));

    const fpHierarchyOn = computeDocFingerprint(docA, enabled, DEFAULT_PROP_SLOT_OPTIONS, {
      ...DEFAULT_TITLE_SANITIZATION,
      preserveTaxonomyHierarchy: true,
    });
    const fpHierarchyOff = computeDocFingerprint(docA, enabled, DEFAULT_PROP_SLOT_OPTIONS, {
      ...DEFAULT_TITLE_SANITIZATION,
      preserveTaxonomyHierarchy: false,
    });
    expect(fpHierarchyOn).not.toBe(fpHierarchyOff);

    const fpOptionsDefault = computeDocFingerprint(docA, enabled, DEFAULT_PROP_SLOT_OPTIONS);
    const fpOptionsAllCreators = computeDocFingerprint(docA, enabled, {
      ...DEFAULT_PROP_SLOT_OPTIONS,
      author: { includeAllCreatorRoles: true },
    });
    expect(fpOptionsDefault).not.toBe(fpOptionsAllCreators);
  });

  it('computes document note fingerprint with applicable public properties and global bitmask', () => {
    const enabled = createAllEnabledPropsMap();
    const noteWithUrl: RemoteDocumentNote = {
      sourceId: 'zotero',
      remoteNoteId: 'NOTE1',
      text: 'Summary note',
      sourceItemUrl: 'zotero://select/library/items/NOTE1',
      updatedAt: '2026-12-18T00:00:00Z',
    };
    const noteWithoutUrl: RemoteDocumentNote = {
      ...noteWithUrl,
      sourceItemUrl: null,
    };
    const fpWith = computeDocumentNoteFingerprint(noteWithUrl, enabled);
    const fpWithout = computeDocumentNoteFingerprint(noteWithoutUrl, enabled);
    expect(fpWith).not.toBe(fpWithout);

    const parsedWith = parseSingleFingerprint(fpWith)!;
    const parsedWithout = parseSingleFingerprint(fpWithout)!;
    expect(parsedWith.version).toBe('v2');
    expect((parsedWith.nonEmptyMask & (1 << PROP_SPECS.zoteroUrl.bitIndex)) !== 0).toBe(true);
    expect(parsedWithout.nonEmptyMask).toBe(0);
  });

  it('serializes folioSources as default·many array with stable bitIndex 15 and omits it from document note and highlight fingerprints', () => {
    expect(PROP_SPECS.folioSources.bitIndex).toBe(15);
    const enabled = createAllEnabledPropsMap();
    const disabled = { ...enabled, folioSources: false };

    const rwDoc = makeDoc({ sourceId: 'readwise-reader' });
    const zoteroDoc = makeDoc({ sourceId: 'zotero' });

    const rwFpOn = computeDocFingerprint(rwDoc, enabled);
    const rwFpOff = computeDocFingerprint(rwDoc, disabled);
    expect(rwFpOn).not.toBe(rwFpOff);

    const parsedOn = parseSingleFingerprint(rwFpOn)!;
    const parsedOff = parseSingleFingerprint(rwFpOff)!;
    expect((parsedOn.nonEmptyMask & (1 << 15)) !== 0).toBe(true);
    expect((parsedOff.nonEmptyMask & (1 << 15)) === 0).toBe(true);

    const zoteroFpOn = computeDocFingerprint(zoteroDoc, enabled);
    expect((parseSingleFingerprint(zoteroFpOn)!.nonEmptyMask & (1 << 15)) !== 0).toBe(true);
    expect(zoteroFpOn).not.toBe(rwFpOn);

    const hl = makeHighlight();
    expect(computeHighlightFingerprint(hl, enabled)).toBe(computeHighlightFingerprint(hl, disabled));

    const note: RemoteDocumentNote = {
      sourceId: 'zotero',
      remoteNoteId: 'NOTE-FS',
      text: 'Note text',
      sourceItemUrl: null,
      updatedAt: '2027-01-02T00:00:00Z',
    };
    expect(computeDocumentNoteFingerprint(note, enabled)).toBe(
      computeDocumentNoteFingerprint(note, disabled),
    );
  });
});
