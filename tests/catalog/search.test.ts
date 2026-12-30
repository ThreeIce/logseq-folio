import { describe, expect, it } from 'vitest';
import {
  computeHighlightSpans,
  extractSourceDomain,
  filterAndRankCatalog,
  formatRelativeTime,
} from '../../src/catalog/search';
import type { CatalogEntry } from '../../src/catalog/types';
import type { ReferencePageIdentity } from '../../src/domain/types';

function makeEntry(overrides: Partial<CatalogEntry> & { remoteDocId: string }): CatalogEntry {
  return {
    title: `Doc ${overrides.remoteDocId}`,
    authors: [],
    publication: null,
    sourceUrl: null,
    readerUrl: null,
    tags: [],
    category: 'article',
    location: 'later',
    hasHighlight: false,
    hasDocumentNote: false,
    savedAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    sortTimestampMs: Date.parse('2026-12-01T00:00:00.000Z'),
    ...overrides,
  };
}

describe('extractSourceDomain', () => {
  it('extracts lowercase hostname without leading www.', () => {
    expect(extractSourceDomain('https://WWW.Substack.com/p/hello?ref=1')).toBe('substack.com');
    expect(extractSourceDomain('https://blog.rust-lang.org/2026/release')).toBe('blog.rust-lang.org');
    expect(extractSourceDomain('http://localhost:8080/page')).toBe('localhost');
  });

  it('returns null for empty or invalid URLs', () => {
    expect(extractSourceDomain(null)).toBeNull();
    expect(extractSourceDomain('   ')).toBeNull();
    expect(extractSourceDomain('not-a-url')).toBeNull();
  });
});

describe('formatRelativeTime', () => {
  const nowMs = Date.parse('2026-12-08T12:00:00.000Z');

  it('formats relative Chinese and English buckets and falls back to YYYY-MM-DD after 30 days', () => {
    expect(formatRelativeTime(nowMs - 10_000, nowMs, 'zh-CN')).toBe('刚刚');
    expect(formatRelativeTime(nowMs + 30_000, nowMs, 'zh-CN')).toBe('刚刚');
    expect(formatRelativeTime(nowMs - 5 * 60_000, nowMs, 'zh-CN')).toBe('5 分钟前');
    expect(formatRelativeTime(nowMs - 3 * 3_600_000, nowMs, 'zh-CN')).toBe('3 小时前');
    expect(formatRelativeTime(nowMs - 6 * 86_400_000, nowMs, 'zh-CN')).toBe('6 天前');
    expect(formatRelativeTime('2026-10-15T08:00:00.000Z', nowMs, 'zh-CN')).toBe('2026-10-15');

    expect(formatRelativeTime(nowMs - 10_000, nowMs, 'en')).toBe('just now');
    expect(formatRelativeTime(nowMs - 5 * 60_000, nowMs, 'en')).toBe('5m ago');
    expect(formatRelativeTime(nowMs - 3 * 3_600_000, nowMs, 'en')).toBe('3h ago');
    expect(formatRelativeTime(nowMs - 6 * 86_400_000, nowMs, 'en')).toBe('6d ago');
    expect(formatRelativeTime('2026-10-15T08:00:00.000Z', nowMs, 'en')).toBe('2026-10-15');
  });

  it('returns empty string for invalid timestamps', () => {
    expect(formatRelativeTime('invalid', nowMs, 'zh-CN')).toBe('');
    expect(formatRelativeTime(Number.NaN, nowMs, 'en')).toBe('');
  });
});

describe('computeHighlightSpans', () => {
  it('merges overlapping and adjacent case-insensitive matches across multiple tokens', () => {
    expect(computeHighlightSpans('React Hooks in Practice', 'hooks react')).toEqual([
      { text: 'React', matched: true },
      { text: ' ', matched: false },
      { text: 'Hooks', matched: true },
      { text: ' in Practice', matched: false },
    ]);

    expect(computeHighlightSpans('TypeScript', 'type scrip')).toEqual([
      { text: 'TypeScrip', matched: true },
      { text: 't', matched: false },
    ]);

    expect(computeHighlightSpans('AlphaBeta', 'alphab beta')).toEqual([
      { text: 'AlphaBeta', matched: true },
    ]);
  });

  it('handles empty text, empty query, and non-matching query', () => {
    expect(computeHighlightSpans('', 'abc')).toEqual([]);
    expect(computeHighlightSpans('Hello', '   ')).toEqual([{ text: 'Hello', matched: false }]);
    expect(computeHighlightSpans('Hello', 'xyz')).toEqual([{ text: 'Hello', matched: false }]);
  });
});

describe('filterAndRankCatalog', () => {
  it('sorts by sortTimestampMs descending with remoteDocId tie-breaker when query is empty', () => {
    const entries: CatalogEntry[] = [
      makeEntry({ remoteDocId: 'doc-b', sortTimestampMs: 2000 }),
      makeEntry({ remoteDocId: 'doc-a', sortTimestampMs: 2000 }),
      makeEntry({ remoteDocId: 'doc-c', sortTimestampMs: 3000 }),
      makeEntry({ remoteDocId: 'doc-d', sortTimestampMs: 1000 }),
    ];

    const all = filterAndRankCatalog(entries, new Map(), '   ');
    expect(all.map((item) => item.entry.remoteDocId)).toEqual([
      'doc-c',
      'doc-a',
      'doc-b',
      'doc-d',
    ]);

    const limited = filterAndRankCatalog(entries, new Map(), '', 2);
    expect(limited.map((item) => item.entry.remoteDocId)).toEqual(['doc-c', 'doc-a']);
  });

  it('matches multi-term AND queries across all metadata fields including local renamed Logseq page title', () => {
    const localPages = new Map<string, ReferencePageIdentity>([
      ['doc-local', { entityId: 10, uuid: 'uuid-10', title: '我的数据库架构笔记' }],
    ]);

    const entries: CatalogEntry[] = [
      makeEntry({
        remoteDocId: 'doc-local',
        title: 'Designing Data-Intensive Applications',
        authors: ['Martin Kleppmann'],
        publication: 'OReilly',
        sourceUrl: 'https://www.dataintensive.net/book',
        readerUrl: 'https://read.readwise.io/read/doc-local',
        tags: ['distributed-systems', 'storage'],
      }),
      makeEntry({
        remoteDocId: 'doc-other',
        title: 'Distributed Systems Primer',
        authors: ['Jane Doe'],
        sourceUrl: 'https://example.org/primer',
      }),
    ];

    expect(
      filterAndRankCatalog(entries, localPages, '数据库 kleppmann storage').map(
        (r) => r.entry.remoteDocId,
      ),
    ).toEqual(['doc-local']);

    expect(
      filterAndRankCatalog(entries, localPages, 'oreilly dataintensive.net readwise.io/read/doc-local').map(
        (r) => r.entry.remoteDocId,
      ),
    ).toEqual(['doc-local']);

    expect(filterAndRankCatalog(entries, localPages, 'kleppmann nonexistent')).toEqual([]);
  });

  it('ranks exact/prefix title > substring title > metadata > URL and tie-breaks by sortTimestampMs desc', () => {
    const localPages = new Map<string, ReferencePageIdentity>([
      ['doc-local-prefix', { entityId: 1, uuid: 'u1', title: 'GraphQL Deep Dive' }],
    ]);

    const entries: CatalogEntry[] = [
      makeEntry({
        remoteDocId: 'doc-url',
        title: 'API Notes',
        sourceUrl: 'https://example.com/graphql-spec',
        sortTimestampMs: 9000,
      }),
      makeEntry({
        remoteDocId: 'doc-meta',
        title: 'API Design',
        tags: ['graphql'],
        sortTimestampMs: 8000,
      }),
      makeEntry({
        remoteDocId: 'doc-sub-old',
        title: 'Intro to GraphQL',
        sortTimestampMs: 1000,
      }),
      makeEntry({
        remoteDocId: 'doc-sub-new',
        title: 'Learning GraphQL Today',
        sortTimestampMs: 5000,
      }),
      makeEntry({
        remoteDocId: 'doc-local-prefix',
        title: 'Unrelated Remote Title',
        sortTimestampMs: 2000,
      }),
      makeEntry({
        remoteDocId: 'doc-exact',
        title: 'GraphQL',
        sortTimestampMs: 100,
      }),
    ];

    const ranked = filterAndRankCatalog(entries, localPages, 'graphql');
    expect(ranked.map((r) => r.entry.remoteDocId)).toEqual([
      'doc-exact',
      'doc-local-prefix',
      'doc-sub-new',
      'doc-sub-old',
      'doc-meta',
      'doc-url',
    ]);
  });

  it('never searches non-metadata fields even if extra properties exist at runtime', () => {
    const entryWithExtra = {
      ...makeEntry({ remoteDocId: 'doc-1', title: 'Clean Title' }),
      summary: 'secret summary keyword',
      notes: 'secret document note keyword',
      highlights: 'secret highlight body keyword',
    } as CatalogEntry;

    expect(filterAndRankCatalog([entryWithExtra], new Map(), 'secret')).toEqual([]);
    expect(filterAndRankCatalog([entryWithExtra], new Map(), 'clean')).toHaveLength(1);
  });

  it('indexes Zotero collections, DOI, ISBN (with and without hyphens), citationKey, and sourceItemUrl with exact identifier tier >= 2', () => {
    const entries: CatalogEntry[] = [
      makeEntry({
        remoteDocId: 'z-1',
        title: 'Effective Java',
        sourceItemUrl: 'zotero://select/library/items/Z1ITEM',
        collections: ['Programming/Java', 'Favorites'],
        doi: '10.1000/ABC-123',
        isbn: '978-0-13-468599-1',
        citationKey: 'Bloch2018',
        sortTimestampMs: 100,
      }),
      makeEntry({
        remoteDocId: 'z-sub',
        title: 'Citation Index Notes',
        doi: '10.1000/abc-123-extended',
        tags: ['bloch2018-ref', '9780134685991-copy'],
        sortTimestampMs: 9000,
      }),
      makeEntry({
        remoteDocId: 'z-title-prefix',
        title: 'Bloch2018 Summary',
        sortTimestampMs: 50,
      }),
    ];

    expect(
      filterAndRankCatalog(entries, new Map(), 'programming/java').map((r) => r.entry.remoteDocId),
    ).toEqual(['z-1']);
    expect(
      filterAndRankCatalog(entries, new Map(), 'z1item').map((r) => r.entry.remoteDocId),
    ).toEqual(['z-1']);

    expect(
      filterAndRankCatalog(entries, new Map(), '10.1000/abc-123').map((r) => r.entry.remoteDocId),
    ).toEqual(['z-1', 'z-sub']);

    expect(
      filterAndRankCatalog(entries, new Map(), '9780134685991').map((r) => r.entry.remoteDocId),
    ).toEqual(['z-1', 'z-sub']);
    expect(
      filterAndRankCatalog(entries, new Map(), '978-0-13-468599-1').map((r) => r.entry.remoteDocId),
    ).toEqual(['z-1']);
    const hyphenlessEntry = makeEntry({
      remoteDocId: 'z-plain-isbn',
      title: 'Clean Code',
      isbn: '9780132350884',
      sortTimestampMs: 100,
    });
    expect(
      filterAndRankCatalog([hyphenlessEntry], new Map(), '978-0-13-235088-4').map(
        (r) => r.entry.remoteDocId,
      ),
    ).toEqual(['z-plain-isbn']);

    expect(
      filterAndRankCatalog(entries, new Map(), 'bloch2018').map((r) => r.entry.remoteDocId),
    ).toEqual(['z-title-prefix', 'z-1', 'z-sub']);
  });
});
