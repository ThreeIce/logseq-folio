import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Ref from 'effect/Ref';
import * as Schema from 'effect/Schema';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ScenarioNameSchema = Schema.Literals([
  'default',
  'updated',
  'slow_paginated',
  'auth_401',
  'rate_limit_429',
  'server_500',
]);

type ScenarioName = typeof ScenarioNameSchema.Type;

const ScenarioBodySchema = Schema.Struct({
  scenario: ScenarioNameSchema,
  delayMs: Schema.optional(Schema.Finite),
});

const ZoteroScenarioNameSchema = Schema.Literals([
  'default',
  'updated',
  'trashed_and_deleted',
  'mid_scan_drift',
  'account_switched',
  'auth_403',
  'notes_denied',
  'rate_limit_429',
  'backoff',
  'migration',
]);

type ZoteroScenarioName = typeof ZoteroScenarioNameSchema.Type;

const ZoteroScenarioBodySchema = Schema.Struct({
  scenario: ZoteroScenarioNameSchema,
});

const decodeScenarioBody = Schema.decodeUnknownOption(Schema.fromJsonString(ScenarioBodySchema));
const decodeZoteroScenarioBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(ZoteroScenarioBodySchema),
);

interface MockReaderItem {
  readonly id: string;
  readonly parent_id: string | null;
  readonly category: string;
  readonly location: string | null;
  readonly location_offset?: number;
  readonly title: string | null;
  readonly author: string | null;
  readonly source_url: string | null;
  readonly site_name: string | null;
  readonly summary: string | null;
  readonly published_date: string | null;
  readonly saved_at: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly url: string;
  readonly notes: string;
  readonly tags: Record<string, { readonly name: string; readonly type?: string }> | null;
  readonly content?: string;
}

interface MockZoteroCollection {
  readonly key: string;
  readonly version: number;
  readonly library: { readonly type: 'user'; readonly id: number; readonly name: string };
  readonly meta: { readonly numCollections: number; readonly numItems: number };
  readonly data: {
    readonly key: string;
    readonly version: number;
    readonly name: string;
    readonly parentCollection: string | false;
    readonly relations: Readonly<Record<string, never>>;
  };
}

interface MockZoteroItemData {
  readonly key: string;
  readonly version: number;
  readonly itemType: string;
  readonly parentItem?: string;
  readonly title?: string;
  readonly filename?: string;
  readonly contentType?: string;
  readonly creators?: readonly Readonly<Record<string, string>>[];
  readonly abstractNote?: string;
  readonly date?: string;
  readonly url?: string;
  readonly DOI?: string;
  readonly ISBN?: string;
  readonly citationKey?: string;
  readonly publicationTitle?: string;
  readonly publisher?: string;
  readonly dateAdded: string;
  readonly dateModified: string;
  readonly tags?: readonly { readonly tag: string; readonly type?: number }[];
  readonly collections?: readonly string[];
  readonly note?: string;
  readonly annotationType?: string;
  readonly annotationText?: string;
  readonly annotationComment?: string;
  readonly annotationPosition?: string;
  readonly annotationSortIndex?: string;
  readonly annotationColor?: string;
  readonly deleted?: 1;
}

interface MockZoteroItem {
  readonly key: string;
  readonly version: number;
  readonly library: { readonly type: 'user'; readonly id: number; readonly name: string };
  readonly meta: { readonly numChildren: number; readonly parsedDate?: string };
  readonly data: MockZoteroItemData;
}

interface RecordedRequest {
  readonly timestamp: string;
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly status: number;
  readonly scenario: string;
  readonly source?: 'readwise' | 'zotero';
}

interface MockServerState {
  readonly scenario: ScenarioName;
  readonly delayMs: number;
  readonly rateLimitHitsRemaining: number;
  readonly zoteroScenario: ZoteroScenarioName;
  readonly zoteroRateLimitHitsRemaining: number;
  readonly zoteroMidScanDriftRemaining: number;
  readonly requests: readonly RecordedRequest[];
}

interface CliConfig {
  readonly command: 'serve' | 'doctor';
  readonly port: number;
  readonly upstream: string;
  readonly token: string;
  readonly zoteroKey: string;
  readonly zoteroKeyB: string;
  readonly scenario: ScenarioName;
  readonly pluginRoot: string;
  readonly cacheDir: string | null;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

const BASE_READER_ITEMS: readonly MockReaderItem[] = [
  {
    id: 'doc_folio_01',
    parent_id: null,
    category: 'article',
    location: 'later',
    title: 'Designing Deep Modules',
    author: 'John Ousterhout',
    source_url: 'https://example.com/designing-deep-modules',
    site_name: 'Philosophy Press',
    summary: 'Deep modules hide complexity behind simple interfaces.',
    published_date: '2024-06-01',
    saved_at: '2026-12-10T08:00:00.000Z',
    created_at: '2026-12-10T08:00:01.000Z',
    updated_at: '2026-12-10T08:05:00.000Z',
    url: 'https://read.readwise.io/read/doc_folio_01',
    notes: 'Core reference for interface depth.',
    tags: {
      architecture: { name: 'Architecture', type: 'manual' },
      software: { name: 'Software', type: 'manual' },
    },
  },
  {
    id: 'hl_folio_01',
    parent_id: 'doc_folio_01',
    category: 'highlight',
    location: null,
    location_offset: 100,
    title: null,
    author: null,
    source_url: null,
    site_name: null,
    summary: null,
    published_date: null,
    saved_at: '2026-12-10T08:02:00.000Z',
    created_at: '2026-12-10T08:02:01.000Z',
    updated_at: '2026-12-10T08:03:00.000Z',
    url: 'https://read.readwise.io/read/hl_folio_01',
    notes: 'Keep the verification seam narrow.',
    tags: {
      design: { name: 'Design', type: 'manual' },
    },
    content: 'A deep module provides powerful functionality behind a simple interface.',
  },
  {
    id: 'note_folio_01',
    parent_id: 'hl_folio_01',
    category: 'note',
    location: null,
    title: null,
    author: null,
    source_url: null,
    site_name: null,
    summary: null,
    published_date: null,
    saved_at: '2026-12-10T08:03:00.000Z',
    created_at: '2026-12-10T08:03:00.000Z',
    updated_at: '2026-12-10T08:03:00.000Z',
    url: 'https://read.readwise.io/read/note_folio_01',
    notes: '',
    tags: null,
    content: 'Keep the verification seam narrow.',
  },
  {
    id: 'doc_folio_02',
    parent_id: null,
    category: 'article',
    location: 'archive',
    title: 'Effect Runtime Notes',
    author: 'Alice Chen',
    source_url: 'https://example.com/effect-runtime-notes',
    site_name: 'Functional Weekly',
    summary: 'Structured concurrency patterns for TypeScript plugins.',
    published_date: '2026-11-20',
    saved_at: '2026-12-11T09:00:00.000Z',
    created_at: '2026-12-11T09:00:01.000Z',
    updated_at: '2026-12-11T09:00:02.000Z',
    url: 'https://read.readwise.io/read/doc_folio_02',
    notes: '',
    tags: {
      logseq: { name: 'logseq', type: 'manual' },
      typescript: { name: 'TypeScript', type: 'manual' },
    },
  },
  {
    id: 'doc_folio_03',
    parent_id: null,
    category: 'rss',
    location: 'feed',
    title: 'Daily RSS Digest',
    author: 'Feed Bot',
    source_url: 'https://example.com/daily-rss-digest',
    site_name: 'Tech Feed',
    summary: 'Pure RSS feed item without highlights or notes.',
    published_date: '2026-12-12',
    saved_at: '2026-12-12T07:00:00.000Z',
    created_at: '2026-12-12T07:00:01.000Z',
    updated_at: '2026-12-12T07:00:02.000Z',
    url: 'https://read.readwise.io/read/doc_folio_03',
    notes: '',
    tags: {
      news: { name: 'News', type: 'manual' },
    },
  },
  {
    id: 'doc_folio_04',
    parent_id: null,
    category: 'pdf',
    location: 'later',
    title: 'Duplicate Collision Study',
    author: 'Ada Lovelace',
    source_url: 'https://example.com/duplicate-collision-study.pdf',
    site_name: 'Research Archive',
    summary: 'Examining UUID-anchored references under title collisions.',
    published_date: '2026-10-01',
    saved_at: '2026-12-13T10:00:00.000Z',
    created_at: '2026-12-13T10:00:01.000Z',
    updated_at: '2026-12-13T10:05:00.000Z',
    url: 'https://read.readwise.io/read/doc_folio_04',
    notes: 'Verify UUID-anchored updates.',
    tags: {
      research: { name: 'Research', type: 'manual' },
    },
  },
];

function getScenarioItems(scenario: ScenarioName): readonly MockReaderItem[] {
  if (scenario === 'slow_paginated') {
    return BASE_READER_ITEMS.map((item) => ({
      ...item,
      updated_at: '2026-12-17T11:00:00.000Z',
    }));
  }
  if (scenario !== 'updated') {
    return BASE_READER_ITEMS;
  }
  const updated = BASE_READER_ITEMS.map((item) => {
    if (item.id === 'doc_folio_01') {
      return {
        ...item,
        updated_at: '2026-12-17T10:00:00.000Z',
        notes: 'Core reference for interface depth (revised).',
      };
    }
    if (item.id === 'hl_folio_01') {
      return {
        ...item,
        updated_at: '2026-12-17T10:00:00.000Z',
        content: 'A deep module hides complexity behind a simple interface.',
      };
    }
    return item;
  });
  return [
    ...updated,
    {
      id: 'hl_folio_02',
      parent_id: 'doc_folio_01',
      category: 'highlight',
      location: null,
      location_offset: 240,
      title: null,
      author: null,
      source_url: null,
      site_name: null,
      summary: null,
      published_date: null,
      saved_at: '2026-12-17T09:59:00.000Z',
      created_at: '2026-12-17T09:59:01.000Z',
      updated_at: '2026-12-17T10:00:00.000Z',
      url: 'https://read.readwise.io/read/hl_folio_02',
      notes: '',
      tags: {},
      content: 'Incremental sync must preserve local user blocks.',
    },
    {
      id: 'doc_folio_05',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'API/Edge: [[Notes]] #1',
      author: 'Grace Hopper',
      source_url: 'https://example.com/api-edge-notes',
      site_name: 'Systems Journal',
      summary: 'Testing title sanitization with slash, colon, brackets, and hash.',
      published_date: '2026-12-15',
      saved_at: '2026-12-17T09:55:00.000Z',
      created_at: '2026-12-17T09:55:01.000Z',
      updated_at: '2026-12-17T10:00:00.000Z',
      url: 'https://read.readwise.io/read/doc_folio_05',
      notes: 'Verify sanitized title creation.',
      tags: {
        systems: { name: 'Systems', type: 'manual' },
      },
    },
    {
      id: 'hl_folio_05',
      parent_id: 'doc_folio_05',
      category: 'highlight',
      location: null,
      location_offset: 50,
      title: null,
      author: null,
      source_url: null,
      site_name: null,
      summary: null,
      published_date: null,
      saved_at: '2026-12-17T09:56:00.000Z',
      created_at: '2026-12-17T09:56:01.000Z',
      updated_at: '2026-12-17T10:00:00.000Z',
      url: 'https://read.readwise.io/read/hl_folio_05',
      notes: '',
      tags: null,
      content: 'Special characters in titles must stay linkable by UUID.',
    },
  ];
}

interface ZoteroAuthAccount {
  readonly userId: string;
  readonly userIdNum: number;
  readonly username: string;
  readonly key: string;
}

interface ZoteroDataset {
  readonly version: number;
  readonly collections: readonly MockZoteroCollection[];
  readonly items: readonly MockZoteroItem[];
  readonly deletedItems: readonly string[];
  readonly deletedCollections: readonly string[];
}

function getZoteroCurrentVersion(userId: string, state: MockServerState): number {
  if (userId === '67890') {
    return 5;
  }
  if (state.zoteroScenario === 'updated') {
    return 11;
  }
  if (state.zoteroScenario === 'trashed_and_deleted') {
    return 12;
  }
  if (state.zoteroScenario === 'mid_scan_drift') {
    return state.zoteroMidScanDriftRemaining > 0 ? 20 : 21;
  }
  return 10;
}

function makeZoteroLibrary(userId: string): {
  readonly type: 'user';
  readonly id: number;
  readonly name: string;
} {
  return userId === '67890'
    ? { type: 'user', id: 67890, name: 'folio-other' }
    : { type: 'user', id: 12345, name: 'folio-tester' };
}

function buildZoteroCollections(userId: string, version: number): readonly MockZoteroCollection[] {
  if (userId === '67890') {
    return [];
  }
  const library = makeZoteroLibrary(userId);
  const colVersion = 10;
  const specs: readonly { key: string; name: string; parentCollection: string | false; numCollections: number }[] = [
    { key: 'COL_DESIGN', name: 'Design', parentCollection: false, numCollections: 1 },
    { key: 'COL_UIUX', name: 'UI/UX', parentCollection: 'COL_DESIGN', numCollections: 0 },
    { key: 'COL_RESEARCH', name: 'Research', parentCollection: false, numCollections: 1 },
    { key: 'COL_AI', name: 'AI', parentCollection: 'COL_RESEARCH', numCollections: 0 },
  ];
  return specs.map((spec) => ({
    key: spec.key,
    version: Math.min(colVersion, version),
    library,
    meta: { numCollections: spec.numCollections, numItems: spec.key === 'COL_UIUX' ? 1 : 0 },
    data: {
      key: spec.key,
      version: Math.min(colVersion, version),
      name: spec.name,
      parentCollection: spec.parentCollection,
      relations: {},
    },
  }));
}

function buildZoteroRawItems(userId: string, scenario: ZoteroScenarioName, currentVersion: number): {
  readonly items: readonly Omit<MockZoteroItem, 'meta'>[];
  readonly parsedDates: Readonly<Record<string, string>>;
  readonly deletedItems: readonly string[];
} {
  const library = makeZoteroLibrary(userId);
  if (userId === '67890') {
    const items: Omit<MockZoteroItem, 'meta'>[] = [
      {
        key: 'DOC_OTHER_1',
        version: 5,
        library,
        data: {
          key: 'DOC_OTHER_1',
          version: 5,
          itemType: 'journalArticle',
          title: 'Other Account Paper',
          creators: [{ creatorType: 'author', firstName: 'Jane', lastName: 'Doe' }],
          abstractNote: 'Secondary Zotero account fixture for account switching verification.',
          date: '2025-05-01',
          url: '',
          DOI: '10.1000/other-paper',
          ISBN: '',
          citationKey: 'doe2025other',
          publicationTitle: 'Switch Journal',
          dateAdded: '2026-12-01T00:00:00Z',
          dateModified: '2026-12-05T00:00:00Z',
          tags: [{ tag: 'OtherAccount', type: 0 }],
          collections: [],
        },
      },
      {
        key: 'ATT_OTHER_1',
        version: 5,
        library,
        data: {
          key: 'ATT_OTHER_1',
          version: 5,
          itemType: 'attachment',
          parentItem: 'DOC_OTHER_1',
          contentType: 'application/pdf',
          filename: 'other-paper.pdf',
          title: 'other-paper.pdf',
          dateAdded: '2026-12-01T00:01:00Z',
          dateModified: '2026-12-05T00:01:00Z',
          tags: [],
          collections: [],
        },
      },
      {
        key: 'HL_OTHER_1',
        version: 5,
        library,
        data: {
          key: 'HL_OTHER_1',
          version: 5,
          itemType: 'annotation',
          parentItem: 'ATT_OTHER_1',
          annotationType: 'highlight',
          annotationText: 'Switching Zotero accounts must reset cursor state.',
          annotationComment: 'D2 verification highlight',
          annotationPosition: JSON.stringify({ pageIndex: 0 }),
          annotationSortIndex: '00000|000000|00001',
          annotationColor: '#ffd400',
          dateAdded: '2026-12-01T00:02:00Z',
          dateModified: '2026-12-05T00:02:00Z',
          tags: [],
        },
      },
    ];
    return {
      items,
      parsedDates: { DOC_OTHER_1: '2025-05-01' },
      deletedItems: [],
    };
  }

  const isUpdated = scenario === 'updated';
  const isTrashedAndDeleted = scenario === 'trashed_and_deleted';
  const baseItemVersion = scenario === 'mid_scan_drift' ? currentVersion : 10;
  const docPaperVersion = isTrashedAndDeleted ? 12 : isUpdated ? 11 : baseItemVersion;
  const hl1Version = isUpdated ? 11 : baseItemVersion;

  const baseItems: Omit<MockZoteroItem, 'meta'>[] = [
    {
      key: 'DOC_PAPER_1',
      version: docPaperVersion,
      library,
      data: {
        key: 'DOC_PAPER_1',
        version: docPaperVersion,
        itemType: 'journalArticle',
        title: isUpdated ? 'Attention Is All You Need (Revised)' : 'Attention Is All You Need',
        creators: [
          { creatorType: 'author', firstName: 'Ashish', lastName: 'Vaswani' },
          { creatorType: 'editor', firstName: 'Sam', lastName: 'Editor' },
        ],
        abstractNote:
          'The dominant sequence transduction models are based on complex recurrent or convolutional neural networks.',
        date: '2017-06-12',
        url: '',
        DOI: '10.48550/arXiv.1706.03762',
        ISBN: '',
        citationKey: 'vaswani2017attention',
        publicationTitle: 'NeurIPS',
        dateAdded: '2026-12-01T08:00:00Z',
        dateModified: isTrashedAndDeleted
          ? '2026-12-18T08:00:00Z'
          : isUpdated
            ? '2026-12-17T10:00:00Z'
            : '2026-12-10T08:00:00Z',
        tags: [
          { tag: 'ML/Transformers', type: 0 },
          { tag: 'auto-noise', type: 1 },
        ],
        collections: ['COL_UIUX'],
        ...(isTrashedAndDeleted ? { deleted: 1 as const } : {}),
      },
    },
    {
      key: 'NOTE_1',
      version: baseItemVersion,
      library,
      data: {
        key: 'NOTE_1',
        version: baseItemVersion,
        itemType: 'note',
        parentItem: 'DOC_PAPER_1',
        note: '<h2>Summary</h2><p>Self-attention replaces <strong>recurrence</strong>.</p><ul><li>Parallelizable</li><li>Constant path length</li></ul><img src="data:image/png;base64,AAA" alt="diagram">',
        dateAdded: '2026-12-01T08:05:00Z',
        dateModified: '2026-12-10T08:05:00Z',
        tags: [],
      },
    },
    {
      key: 'ATT_1',
      version: baseItemVersion,
      library,
      data: {
        key: 'ATT_1',
        version: baseItemVersion,
        itemType: 'attachment',
        parentItem: 'DOC_PAPER_1',
        contentType: 'application/pdf',
        filename: 'attention.pdf',
        title: 'attention.pdf',
        dateAdded: '2026-12-01T08:01:00Z',
        dateModified: '2026-12-10T08:01:00Z',
        tags: [],
        collections: [],
      },
    },
    {
      key: 'HL_1',
      version: hl1Version,
      library,
      data: {
        key: 'HL_1',
        version: hl1Version,
        itemType: 'annotation',
        parentItem: 'ATT_1',
        annotationType: 'highlight',
        annotationText: 'Self-attention is an attention mechanism',
        annotationComment: isUpdated ? 'Key insight (revised)' : 'Key insight',
        annotationPosition: JSON.stringify({ pageIndex: 2 }),
        annotationSortIndex: '00002|000000|00010',
        annotationColor: '#ffd400',
        dateAdded: '2026-12-01T08:10:00Z',
        dateModified: isUpdated ? '2026-12-17T10:00:00Z' : '2026-12-10T08:10:00Z',
        tags: [],
      },
    },
    {
      key: 'STICKY_1',
      version: baseItemVersion,
      library,
      data: {
        key: 'STICKY_1',
        version: baseItemVersion,
        itemType: 'annotation',
        parentItem: 'ATT_1',
        annotationType: 'note',
        annotationText: '',
        annotationComment: 'Check appendix B',
        annotationPosition: JSON.stringify({ pageIndex: 5 }),
        annotationSortIndex: '00005|000000|00020',
        dateAdded: '2026-12-01T08:11:00Z',
        dateModified: '2026-12-10T08:11:00Z',
        tags: [],
      },
    },
    {
      key: 'IMG_COMMENT',
      version: baseItemVersion,
      library,
      data: {
        key: 'IMG_COMMENT',
        version: baseItemVersion,
        itemType: 'annotation',
        parentItem: 'ATT_1',
        annotationType: 'image',
        annotationComment: 'Figure 1 architecture',
        annotationPosition: JSON.stringify({ pageIndex: 1 }),
        annotationSortIndex: '00001|000000|00005',
        dateAdded: '2026-12-01T08:09:00Z',
        dateModified: '2026-12-10T08:09:00Z',
        tags: [],
      },
    },
    {
      key: 'INK_EMPTY',
      version: baseItemVersion,
      library,
      data: {
        key: 'INK_EMPTY',
        version: baseItemVersion,
        itemType: 'annotation',
        parentItem: 'ATT_1',
        annotationType: 'ink',
        annotationComment: '',
        annotationPosition: JSON.stringify({ pageIndex: 3 }),
        annotationSortIndex: '00003|000000|00015',
        dateAdded: '2026-12-01T08:12:00Z',
        dateModified: '2026-12-10T08:12:00Z',
        tags: [],
      },
    },
    {
      key: 'DOC_BOOK_1',
      version: baseItemVersion,
      library,
      data: {
        key: 'DOC_BOOK_1',
        version: baseItemVersion,
        itemType: 'book',
        title: 'Effective Java',
        creators: [{ creatorType: 'author', firstName: 'Joshua', lastName: 'Bloch' }],
        date: '2018',
        ISBN: '978-0-13-468599-1',
        publisher: 'Addison-Wesley',
        dateAdded: '2026-12-02T09:00:00Z',
        dateModified: '2026-12-10T09:00:00Z',
        tags: [],
        collections: [],
      },
    },
    {
      key: 'NOTE_STANDALONE',
      version: baseItemVersion,
      library,
      data: {
        key: 'NOTE_STANDALONE',
        version: baseItemVersion,
        itemType: 'note',
        note: '<p>Orphan note</p>',
        dateAdded: '2026-12-04T11:00:00Z',
        dateModified: '2026-12-10T11:00:00Z',
        tags: [],
        collections: [],
      },
    },
  ];

  if (!isTrashedAndDeleted) {
    baseItems.push(
      {
        key: 'ATT_STANDALONE',
        version: baseItemVersion,
        library,
        data: {
          key: 'ATT_STANDALONE',
          version: baseItemVersion,
          itemType: 'attachment',
          contentType: 'application/pdf',
          filename: 'slides-draft.pdf',
          title: 'slides-draft.pdf',
          dateAdded: '2026-12-03T10:00:00Z',
          dateModified: '2026-12-10T10:00:00Z',
          tags: [],
          collections: [],
        },
      },
      {
        key: 'HL_STANDALONE',
        version: baseItemVersion,
        library,
        data: {
          key: 'HL_STANDALONE',
          version: baseItemVersion,
          itemType: 'annotation',
          parentItem: 'ATT_STANDALONE',
          annotationType: 'highlight',
          annotationText: 'Draft architecture overview',
          annotationComment: 'Review slide 4',
          annotationPosition: JSON.stringify({ pageIndex: 3 }),
          annotationSortIndex: '00003|000000|00001',
          annotationColor: '#ffd400',
          dateAdded: '2026-12-03T10:05:00Z',
          dateModified: '2026-12-10T10:05:00Z',
          tags: [],
        },
      },
    );
  }

  if (scenario === 'migration') {
    baseItems.push(
      {
        key: 'MIGDOC01',
        version: baseItemVersion,
        library,
        data: {
          key: 'MIGDOC01',
          version: baseItemVersion,
          itemType: 'journalArticle',
          title: 'Migration Target Paper One',
          creators: [
            { creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' },
            { creatorType: 'author', firstName: 'Alan', lastName: 'Turing' },
          ],
          abstractNote: 'Primary fixture for Zotero Local in-place migration.',
          date: '2024-03-15',
          url: 'https://example.org/migdoc01',
          DOI: '10.1000/migdoc01',
          ISBN: '',
          citationKey: 'lovelace2024migration',
          publicationTitle: 'Journal of Computing',
          dateAdded: '2026-12-01T10:00:00Z',
          dateModified: '2026-12-15T10:00:00Z',
          tags: [
            { tag: 'ZoteroTagA', type: 0 },
            { tag: 'SharedTopic', type: 0 },
            { tag: 'auto-generated-tag', type: 1 },
          ],
          collections: ['COL_AI'],
        },
      },
      {
        key: 'MIGNOT01',
        version: baseItemVersion,
        library,
        data: {
          key: 'MIGNOT01',
          version: baseItemVersion,
          itemType: 'note',
          parentItem: 'MIGDOC01',
          note: '<p>Migrated child note for MIGDOC01.</p>',
          dateAdded: '2026-12-01T10:05:00Z',
          dateModified: '2026-12-15T10:05:00Z',
          tags: [],
        },
      },
      {
        key: 'MIGATT01',
        version: baseItemVersion,
        library,
        data: {
          key: 'MIGATT01',
          version: baseItemVersion,
          itemType: 'attachment',
          parentItem: 'MIGDOC01',
          contentType: 'application/pdf',
          filename: 'migdoc01.pdf',
          title: 'migdoc01.pdf',
          dateAdded: '2026-12-01T10:01:00Z',
          dateModified: '2026-12-15T10:01:00Z',
          tags: [],
          collections: [],
        },
      },
      {
        key: 'MIGHLT01',
        version: baseItemVersion,
        library,
        data: {
          key: 'MIGHLT01',
          version: baseItemVersion,
          itemType: 'annotation',
          parentItem: 'MIGATT01',
          annotationType: 'highlight',
          annotationText: 'In-place migration preserves original page UUID and local blocks.',
          annotationComment: 'Migration highlight note',
          annotationPosition: JSON.stringify({ pageIndex: 1 }),
          annotationSortIndex: '00001|000000|00001',
          annotationColor: '#ffd400',
          dateAdded: '2026-12-01T10:10:00Z',
          dateModified: '2026-12-15T10:10:00Z',
          tags: [{ tag: 'HighlightTag', type: 0 }],
        },
      },
      {
        key: 'MIGDOC02',
        version: baseItemVersion,
        library,
        data: {
          key: 'MIGDOC02',
          version: baseItemVersion,
          itemType: 'book',
          title: 'Migration Target Book Two',
          creators: [{ creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' }],
          abstractNote: 'Second migration fixture sharing author and collection.',
          date: '2025-07-01',
          url: 'https://example.org/migdoc02',
          DOI: '',
          ISBN: '978-0-12-345678-9',
          citationKey: 'lovelace2025book',
          publisher: 'Analytical Press',
          dateAdded: '2026-12-02T10:00:00Z',
          dateModified: '2026-12-15T11:00:00Z',
          tags: [
            { tag: 'ZoteroTagB', type: 0 },
            { tag: 'SharedTopic', type: 0 },
          ],
          collections: ['COL_UIUX'],
        },
      },
      {
        key: 'MIGNOT02',
        version: baseItemVersion,
        library,
        data: {
          key: 'MIGNOT02',
          version: baseItemVersion,
          itemType: 'note',
          parentItem: 'MIGDOC02',
          note: '<p>Migrated child note for MIGDOC02.</p>',
          dateAdded: '2026-12-02T10:05:00Z',
          dateModified: '2026-12-15T11:05:00Z',
          tags: [],
        },
      },
      {
        key: 'MIGTRASH',
        version: baseItemVersion,
        library,
        data: {
          key: 'MIGTRASH',
          version: baseItemVersion,
          itemType: 'journalArticle',
          title: 'Trashed Migration Item',
          creators: [{ creatorType: 'author', firstName: 'Grace', lastName: 'Hopper' }],
          date: '2020-01-01',
          dateAdded: '2026-12-03T10:00:00Z',
          dateModified: '2026-12-15T12:00:00Z',
          tags: [],
          collections: [],
          deleted: 1,
        },
      },
      {
        key: 'MIGNOTE1',
        version: baseItemVersion,
        library,
        data: {
          key: 'MIGNOTE1',
          version: baseItemVersion,
          itemType: 'note',
          note: '<p>Standalone note unsupported for migration.</p>',
          dateAdded: '2026-12-04T10:00:00Z',
          dateModified: '2026-12-15T12:30:00Z',
          tags: [],
          collections: [],
        },
      },
    );
  }

  return {
    items: baseItems,
    parsedDates: {
      DOC_PAPER_1: '2017-06-12',
      ...(scenario === 'migration'
        ? { MIGDOC01: '2024-03-15', MIGDOC02: '2025-07-01' }
        : {}),
    },
    deletedItems: isTrashedAndDeleted ? ['ATT_STANDALONE'] : [],
  };
}

function buildZoteroDataset(userId: string, state: MockServerState): ZoteroDataset {
  const version = getZoteroCurrentVersion(userId, state);
  const raw = buildZoteroRawItems(userId, state.zoteroScenario, version);
  const childCounts = new Map<string, number>();

  for (const item of raw.items) {
    if (item.data.deleted === 1) {
      continue;
    }
    const parent = item.data.parentItem;
    if (parent) {
      childCounts.set(parent, (childCounts.get(parent) ?? 0) + 1);
    }
  }

  const items: MockZoteroItem[] = raw.items.map((item) => {
    const parsedDate = raw.parsedDates[item.key];
    return {
      ...item,
      meta: {
        numChildren: childCounts.get(item.key) ?? 0,
        ...(parsedDate !== undefined ? { parsedDate } : {}),
      },
    };
  });

  return {
    version,
    collections: buildZoteroCollections(userId, version),
    items,
    deletedItems: raw.deletedItems,
    deletedCollections: [],
  };
}

function defaultRepoRoot(): string {
  const thisFile = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(thisFile), '..', '..', '..', '..');
}

function parseCliArgs(argv: readonly string[]): CliConfig {
  let command: 'serve' | 'doctor' = 'serve';
  let port = 41732;
  let upstream = 'https://app.logseq.com';
  let token = 'folio-verify-token';
  let zoteroKey = 'folio-zotero-verify-key';
  let zoteroKeyB = 'folio-zotero-verify-key-b';
  let scenario: ScenarioName = 'default';
  let pluginRoot = defaultRepoRoot();
  let cacheDir: string | null = null;

  const args = [...argv];
  if (args[0] === 'doctor' || args[0] === 'serve') {
    command = args.shift() as 'serve' | 'doctor';
  }

  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const next = args[i + 1];
    if (flag === '--port' && next) {
      port = Number(next);
      i += 1;
    } else if (flag === '--upstream' && next) {
      upstream = next;
      i += 1;
    } else if (flag === '--token' && next) {
      token = next;
      i += 1;
    } else if (flag === '--zotero-key' && next) {
      zoteroKey = next;
      i += 1;
    } else if (flag === '--zotero-key-b' && next) {
      zoteroKeyB = next;
      i += 1;
    } else if (flag === '--scenario' && next) {
      const parsed = Schema.decodeUnknownOption(ScenarioNameSchema)(next);
      if (Option.isSome(parsed)) {
        scenario = parsed.value;
      }
      i += 1;
    } else if (flag === '--plugin-root' && next) {
      pluginRoot = path.resolve(next);
      i += 1;
    } else if (flag === '--cache-dir' && next) {
      cacheDir = path.resolve(next);
      i += 1;
    }
  }

  return {
    command,
    port,
    upstream,
    token,
    zoteroKey,
    zoteroKeyB,
    scenario,
    pluginRoot,
    cacheDir,
  };
}

function readJsonBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function writeJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers':
      'Last-Modified-Version, Total-Results, Backoff, Retry-After',
    ...extraHeaders,
  });
  res.end(payload);
}

function writeEmpty(
  res: http.ServerResponse,
  status: number,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers':
      'Last-Modified-Version, Total-Results, Backoff, Retry-After',
    ...extraHeaders,
  });
  res.end();
}

function resolveZoteroAuth(
  req: http.IncomingMessage,
  config: CliConfig,
): ZoteroAuthAccount | null {
  const raw = req.headers['zotero-api-key'];
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (key.length === 0) {
    return null;
  }
  if (key === config.zoteroKey) {
    return {
      userId: '12345',
      userIdNum: 12345,
      username: 'folio-tester',
      key,
    };
  }
  if (key === config.zoteroKeyB) {
    return {
      userId: '67890',
      userIdNum: 67890,
      username: 'folio-other',
      key,
    };
  }
  return null;
}

function parseZoteroVersionHeader(value: string | string[] | undefined): number | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseZoteroNonNegativeInt(value: string | null): number | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseZoteroPagination(searchParams: URLSearchParams): {
  readonly start: number;
  readonly limit: number;
} {
  const startRaw = parseZoteroNonNegativeInt(searchParams.get('start'));
  const limitRaw = parseZoteroNonNegativeInt(searchParams.get('limit'));
  return {
    start: startRaw ?? 0,
    limit: limitRaw !== null && limitRaw > 0 ? limitRaw : 100,
  };
}

function isTruthyQueryFlag(value: string | null): boolean {
  if (!value) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

function matchesZoteroItemType(itemType: string, rawFilter: string | null): boolean {
  if (!rawFilter || rawFilter.trim().length === 0) {
    return true;
  }
  const excluded: string[] = [];
  const included: string[] = [];
  for (const part of rawFilter.split('||')) {
    const token = part.trim();
    if (token.length === 0) {
      continue;
    }
    if (token.startsWith('-')) {
      const target = token.slice(1).trim();
      if (target.length > 0) {
        excluded.push(target);
      }
    } else {
      included.push(token);
    }
  }
  if (excluded.includes(itemType)) {
    return false;
  }
  if (included.length > 0) {
    return included.includes(itemType);
  }
  return true;
}

function filterZoteroItems(
  items: readonly MockZoteroItem[],
  searchParams: URLSearchParams,
  topOnly: boolean,
): readonly MockZoteroItem[] {
  const since = parseZoteroNonNegativeInt(searchParams.get('since'));
  const includeTrashed = isTruthyQueryFlag(searchParams.get('includeTrashed'));
  const itemTypeFilter = searchParams.get('itemType');
  const itemKeyRaw = searchParams.get('itemKey')?.trim() ?? '';
  const itemKeys =
    itemKeyRaw.length > 0
      ? new Set(
          itemKeyRaw
            .split(',')
            .map((k) => k.trim())
            .filter((k) => k.length > 0),
        )
      : null;

  return items.filter((item) => {
    if (topOnly && item.data.parentItem) {
      return false;
    }
    if (!includeTrashed && item.data.deleted === 1) {
      return false;
    }
    if (since !== null && item.version <= since) {
      return false;
    }
    if (itemKeys !== null && !itemKeys.has(item.key)) {
      return false;
    }
    if (!matchesZoteroItemType(item.data.itemType, itemTypeFilter)) {
      return false;
    }
    return true;
  });
}

function buildZoteroCommonHeaders(
  state: MockServerState,
  version: number,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    'Last-Modified-Version': String(version),
    ...extra,
  };
  if (state.zoteroScenario === 'backoff') {
    headers.Backoff = '1';
  }
  return headers;
}

function recordZoteroRequest(
  stateRef: Ref.Ref<MockServerState>,
  method: string,
  reqUrl: URL,
  status: number,
  scenario: ZoteroScenarioName,
): Effect.Effect<void> {
  return recordRequest(stateRef, {
    timestamp: new Date().toISOString(),
    method,
    path: reqUrl.pathname,
    query: reqUrl.search,
    status,
    scenario,
    source: 'zotero',
  });
}

function readPluginBuildInfo(pluginRoot: string): {
  readonly version: string | null;
  readonly distIndexExists: boolean;
  readonly bundlePointsToPort: number | null;
} {
  let version: string | null = null;
  try {
    const pkgRaw = fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw) as { version?: unknown };
    version = typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    version = null;
  }

  const distIndexPath = path.join(pluginRoot, 'dist', 'index.html');
  const distIndexExists = fs.existsSync(distIndexPath);
  let bundlePointsToPort: number | null = null;

  if (distIndexExists) {
    const assetsDir = path.join(pluginRoot, 'dist', 'assets');
    if (fs.existsSync(assetsDir)) {
      for (const file of fs.readdirSync(assetsDir)) {
        if (!file.endsWith('.js')) {
          continue;
        }
        const content = fs.readFileSync(path.join(assetsDir, file), 'utf8');
        const match = /http:\/\/(?:localhost|127\.0\.0\.1):(\d+)/.exec(content);
        if (match && match[1]) {
          bundlePointsToPort = Number(match[1]);
          break;
        }
      }
    }
  }

  return { version, distIndexExists, bundlePointsToPort };
}

function isCacheableStaticPath(pathname: string): boolean {
  return (
    pathname.startsWith('/js/') ||
    pathname.startsWith('/css/') ||
    pathname.startsWith('/img/') ||
    pathname.startsWith('/fonts/')
  );
}

function getCacheFilePath(cacheDir: string, upstreamHost: string, pathname: string): string | null {
  const safeRel = pathname.replace(/^\/+/, '');
  if (safeRel.length === 0 || safeRel.includes('..')) {
    return null;
  }
  return path.join(cacheDir, upstreamHost, safeRel);
}

function filterReaderItems(
  items: readonly MockReaderItem[],
  searchParams: URLSearchParams,
): readonly MockReaderItem[] {
  const id = searchParams.get('id')?.trim() ?? '';
  const updatedAfterRaw = searchParams.get('updatedAfter')?.trim() ?? '';
  const updatedAfterMs = updatedAfterRaw.length > 0 ? Date.parse(updatedAfterRaw) : Number.NaN;
  const location = searchParams.get('location')?.trim() ?? '';
  const category = searchParams.get('category')?.trim() ?? '';

  return items.filter((item) => {
    if (id.length > 0 && item.id !== id) {
      return false;
    }
    if (location.length > 0 && item.location !== location) {
      return false;
    }
    if (category.length > 0 && item.category !== category) {
      return false;
    }
    if (!Number.isNaN(updatedAfterMs)) {
      const itemMs = Date.parse(item.updated_at);
      if (!Number.isNaN(itemMs) && itemMs <= updatedAfterMs) {
        return false;
      }
    }
    return true;
  });
}

function recordRequest(
  stateRef: Ref.Ref<MockServerState>,
  entry: RecordedRequest,
): Effect.Effect<void> {
  return Ref.update(stateRef, (state) => ({
    ...state,
    requests: [...state.requests.slice(-199), entry],
  }));
}

function isAuthorized(req: http.IncomingMessage, validToken: string): boolean {
  const auth = req.headers.authorization;
  return typeof auth === 'string' && auth.trim() === `Token ${validToken}`;
}

function servePluginFile(
  pluginRoot: string,
  relPath: string,
  res: http.ServerResponse,
): void {
  const normalized = decodeURIComponent(relPath).replace(/^\/+/, '');
  const fullPath = path.resolve(pluginRoot, normalized);
  const rootResolved = path.resolve(pluginRoot);
  if (!fullPath.startsWith(rootResolved)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.stat(fullPath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    fs.createReadStream(fullPath).pipe(res);
  });
}

function proxyToUpstream(
  config: CliConfig,
  upstreamUrl: URL,
  req: http.IncomingMessage,
  reqUrl: URL,
  res: http.ServerResponse,
): void {
  const cachePath =
    config.cacheDir && req.method === 'GET' && isCacheableStaticPath(reqUrl.pathname)
      ? getCacheFilePath(config.cacheDir, upstreamUrl.host, reqUrl.pathname)
      : null;

  if (cachePath && fs.existsSync(cachePath)) {
    const ext = path.extname(cachePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
      'X-Verify-Cache': 'HIT',
    });
    fs.createReadStream(cachePath).pipe(res);
    return;
  }

  const headers: http.OutgoingHttpHeaders = { ...req.headers, host: upstreamUrl.host };
  delete headers['accept-encoding'];
  delete headers.origin;
  delete headers.referer;

  const proxyReq = https.request(
    {
      hostname: upstreamUrl.hostname,
      port: upstreamUrl.port || 443,
      path: reqUrl.pathname + reqUrl.search,
      method: req.method,
      headers,
    },
    (proxyRes) => {
      const status = proxyRes.statusCode ?? 502;
      const resHeaders = { ...proxyRes.headers };
      if (cachePath && status === 200) {
        const chunks: Buffer[] = [];
        proxyRes.on('data', (chunk: Buffer) => chunks.push(chunk));
        proxyRes.on('end', () => {
          const buf = Buffer.concat(chunks);
          try {
            fs.mkdirSync(path.dirname(cachePath), { recursive: true });
            fs.writeFileSync(cachePath, buf);
          } catch {
            void 0;
          }
          res.writeHead(status, resHeaders);
          res.end(buf);
        });
        return;
      }
      res.writeHead(status, resHeaders);
      proxyRes.pipe(res);
    },
  );

  proxyReq.on('error', (error) => {
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Upstream proxy error: ${error.message}`);
  });

  req.pipe(proxyReq);
}

function handleZoteroRequest(
  config: CliConfig,
  stateRef: Ref.Ref<MockServerState>,
  req: http.IncomingMessage,
  reqUrl: URL,
  method: string,
  res: http.ServerResponse,
): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    const pathname = reqUrl.pathname;
    const isKeysCurrent = pathname === '/keys/current';
    const collectionsMatch = /^\/users\/([^/]+)\/collections$/.exec(pathname);
    const collectionItemsTopMatch = /^\/users\/([^/]+)\/collections\/([^/]+)\/items\/top$/.exec(
      pathname,
    );
    const itemsTopMatch = /^\/users\/([^/]+)\/items\/top$/.exec(pathname);
    const itemsMatch = /^\/users\/([^/]+)\/items$/.exec(pathname);
    const itemChildrenMatch = /^\/users\/([^/]+)\/items\/([^/]+)\/children$/.exec(pathname);
    const itemSingleMatch = /^\/users\/([^/]+)\/items\/([^/]+)$/.exec(pathname);
    const deletedMatch = /^\/users\/([^/]+)\/deleted$/.exec(pathname);

    if (
      !isKeysCurrent &&
      !collectionsMatch &&
      !collectionItemsTopMatch &&
      !itemsTopMatch &&
      !itemsMatch &&
      !itemChildrenMatch &&
      !itemSingleMatch &&
      !deletedMatch
    ) {
      return false;
    }

    if (method !== 'GET') {
      return false;
    }

    const state = yield* Ref.get(stateRef);
    const auth = resolveZoteroAuth(req, config);
    if (state.zoteroScenario === 'auth_403' || auth === null) {
      yield* recordZoteroRequest(stateRef, method, reqUrl, 403, state.zoteroScenario);
      writeJson(res, 403, { error: 'Invalid key' });
      return true;
    }

    if (state.zoteroScenario === 'rate_limit_429' && state.zoteroRateLimitHitsRemaining > 0) {
      yield* Ref.update(stateRef, (s) => ({
        ...s,
        zoteroRateLimitHitsRemaining: Math.max(0, s.zoteroRateLimitHitsRemaining - 1),
      }));
      yield* recordZoteroRequest(stateRef, method, reqUrl, 429, state.zoteroScenario);
      writeJson(res, 429, { error: 'Rate limit exceeded' }, { 'Retry-After': '1' });
      return true;
    }

    if (isKeysCurrent) {
      const headers: Record<string, string> =
        state.zoteroScenario === 'backoff' ? { Backoff: '1' } : {};
      yield* recordZoteroRequest(stateRef, method, reqUrl, 200, state.zoteroScenario);
      writeJson(
        res,
        200,
        {
          key: auth.key,
          userID: auth.userIdNum,
          username: auth.username,
          access: {
            user: {
              library: true,
              notes: state.zoteroScenario !== 'notes_denied',
            },
          },
        },
        headers,
      );
      return true;
    }

    const rawUserId =
      collectionsMatch?.[1] ??
      itemsTopMatch?.[1] ??
      itemsMatch?.[1] ??
      itemChildrenMatch?.[1] ??
      itemSingleMatch?.[1] ??
      deletedMatch?.[1] ??
      '';
    const reqUserId = decodeURIComponent(rawUserId);
    if (reqUserId !== auth.userId) {
      yield* recordZoteroRequest(stateRef, method, reqUrl, 403, state.zoteroScenario);
      writeJson(res, 403, { error: 'User library access forbidden for key' });
      return true;
    }

    const dataset = buildZoteroDataset(reqUserId, state);
    const ifModifiedSince = parseZoteroVersionHeader(req.headers['if-modified-since-version']);
    const ifUnmodifiedSince = parseZoteroVersionHeader(req.headers['if-unmodified-since-version']);
    const { start, limit } = parseZoteroPagination(reqUrl.searchParams);

    if (collectionsMatch) {
      if (ifUnmodifiedSince !== null && ifUnmodifiedSince < dataset.version) {
        yield* recordZoteroRequest(stateRef, method, reqUrl, 412, state.zoteroScenario);
        writeEmpty(res, 412, buildZoteroCommonHeaders(state, dataset.version));
        return true;
      }
      if (ifModifiedSince !== null && ifModifiedSince >= dataset.version && start === 0) {
        yield* recordZoteroRequest(stateRef, method, reqUrl, 304, state.zoteroScenario);
        writeEmpty(res, 304, buildZoteroCommonHeaders(state, dataset.version));
        return true;
      }
      const since = parseZoteroNonNegativeInt(reqUrl.searchParams.get('since'));
      const matched =
        since !== null
          ? dataset.collections.filter((col) => col.version > since)
          : dataset.collections;
      const page = matched.slice(start, start + limit);
      yield* recordZoteroRequest(stateRef, method, reqUrl, 200, state.zoteroScenario);
      writeJson(
        res,
        200,
        page,
        buildZoteroCommonHeaders(state, dataset.version, {
          'Total-Results': String(matched.length),
        }),
      );
      return true;
    }

    if (collectionItemsTopMatch) {
      const colKey = decodeURIComponent(collectionItemsTopMatch[2] ?? '');
      const matched = filterZoteroItems(dataset.items, reqUrl.searchParams, true).filter((item) => {
        const cols = item.data.collections;
        return Array.isArray(cols) && cols.includes(colKey);
      });
      const page = matched.slice(start, start + limit);
      yield* recordZoteroRequest(stateRef, method, reqUrl, 200, state.zoteroScenario);
      writeJson(
        res,
        200,
        page,
        buildZoteroCommonHeaders(state, dataset.version, {
          'Total-Results': String(matched.length),
        }),
      );
      return true;
    }

    if (itemsTopMatch || itemsMatch) {
      const topOnly = Boolean(itemsTopMatch);
      if (
        state.zoteroScenario === 'mid_scan_drift' &&
        state.zoteroMidScanDriftRemaining > 0 &&
        reqUserId === '12345'
      ) {
        if (start > 0 || ifUnmodifiedSince !== null) {
          yield* Ref.update(stateRef, (s) => ({
            ...s,
            zoteroMidScanDriftRemaining: 0,
          }));
          yield* recordZoteroRequest(stateRef, method, reqUrl, 412, state.zoteroScenario);
          writeEmpty(res, 412, buildZoteroCommonHeaders(state, 21));
          return true;
        }
        const matched = filterZoteroItems(dataset.items, reqUrl.searchParams, topOnly);
        const page = matched.slice(0, limit);
        const forcedTotal = Math.max(limit + 1, 105);
        yield* recordZoteroRequest(stateRef, method, reqUrl, 200, state.zoteroScenario);
        writeJson(
          res,
          200,
          page,
          buildZoteroCommonHeaders(state, 20, {
            'Total-Results': String(forcedTotal),
          }),
        );
        return true;
      }

      if (ifUnmodifiedSince !== null && ifUnmodifiedSince < dataset.version) {
        yield* recordZoteroRequest(stateRef, method, reqUrl, 412, state.zoteroScenario);
        writeEmpty(res, 412, buildZoteroCommonHeaders(state, dataset.version));
        return true;
      }
      if (ifModifiedSince !== null && ifModifiedSince >= dataset.version && start === 0) {
        yield* recordZoteroRequest(stateRef, method, reqUrl, 304, state.zoteroScenario);
        writeEmpty(res, 304, buildZoteroCommonHeaders(state, dataset.version));
        return true;
      }

      const matched = filterZoteroItems(dataset.items, reqUrl.searchParams, topOnly);
      const page = matched.slice(start, start + limit);
      yield* recordZoteroRequest(stateRef, method, reqUrl, 200, state.zoteroScenario);
      writeJson(
        res,
        200,
        page,
        buildZoteroCommonHeaders(state, dataset.version, {
          'Total-Results': String(matched.length),
        }),
      );
      return true;
    }

    if (itemChildrenMatch) {
      const parentKey = decodeURIComponent(itemChildrenMatch[2] ?? '');
      const parentItem = dataset.items.find((item) => item.key === parentKey);
      if (!parentItem) {
        yield* recordZoteroRequest(stateRef, method, reqUrl, 404, state.zoteroScenario);
        writeJson(res, 404, { error: `Item ${parentKey} not found` });
        return true;
      }
      if (parentItem.data.itemType === 'attachment') {
        const linkMode =
          typeof parentItem.data.linkMode === 'string'
            ? parentItem.data.linkMode.toLowerCase()
            : null;
        const contentType =
          typeof parentItem.data.contentType === 'string'
            ? parentItem.data.contentType.toLowerCase()
            : '';
        const isAnnotatable =
          linkMode !== 'linked_url' &&
          (contentType === 'application/pdf' ||
            contentType === 'application/epub+zip' ||
            (contentType === 'text/html' &&
              (linkMode === null || linkMode === 'imported_url' || linkMode === 'imported_file')));
        if (!isAnnotatable) {
          yield* recordZoteroRequest(stateRef, method, reqUrl, 400, state.zoteroScenario);
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('/children can only be called on PDF, EPUB, and snapshot attachments');
          return true;
        }
      }
      if (ifUnmodifiedSince !== null && ifUnmodifiedSince < dataset.version) {
        yield* recordZoteroRequest(stateRef, method, reqUrl, 412, state.zoteroScenario);
        writeEmpty(res, 412, buildZoteroCommonHeaders(state, dataset.version));
        return true;
      }
      if (ifModifiedSince !== null && ifModifiedSince >= dataset.version && start === 0) {
        yield* recordZoteroRequest(stateRef, method, reqUrl, 304, state.zoteroScenario);
        writeEmpty(res, 304, buildZoteroCommonHeaders(state, dataset.version));
        return true;
      }
      const directChildren = dataset.items.filter((item) => item.data.parentItem === parentKey);
      const matched = filterZoteroItems(directChildren, reqUrl.searchParams, false);
      const page = matched.slice(start, start + limit);
      yield* recordZoteroRequest(stateRef, method, reqUrl, 200, state.zoteroScenario);
      writeJson(
        res,
        200,
        page,
        buildZoteroCommonHeaders(state, dataset.version, {
          'Total-Results': String(matched.length),
        }),
      );
      return true;
    }

    if (itemSingleMatch) {
      const itemKey = decodeURIComponent(itemSingleMatch[2] ?? '');
      const found = dataset.items.find((item) => item.key === itemKey);
      const includeTrashedParam = reqUrl.searchParams.get('includeTrashed');
      const excludeTrashed =
        includeTrashedParam !== null && !isTruthyQueryFlag(includeTrashedParam);
      if (!found || (excludeTrashed && found.data.deleted === 1)) {
        yield* recordZoteroRequest(stateRef, method, reqUrl, 404, state.zoteroScenario);
        writeJson(res, 404, { error: `Item ${itemKey} not found` });
        return true;
      }
      yield* recordZoteroRequest(stateRef, method, reqUrl, 200, state.zoteroScenario);
      writeJson(res, 200, found, buildZoteroCommonHeaders(state, dataset.version));
      return true;
    }

    if (deletedMatch) {
      const since = parseZoteroNonNegativeInt(reqUrl.searchParams.get('since'));
      if (ifModifiedSince !== null && ifModifiedSince >= dataset.version) {
        yield* recordZoteroRequest(stateRef, method, reqUrl, 304, state.zoteroScenario);
        writeEmpty(res, 304, buildZoteroCommonHeaders(state, dataset.version));
        return true;
      }
      const hasDeletions = since === null || since < dataset.version;
      yield* recordZoteroRequest(stateRef, method, reqUrl, 200, state.zoteroScenario);
      writeJson(
        res,
        200,
        {
          collections: hasDeletions ? dataset.deletedCollections : [],
          items: hasDeletions ? dataset.deletedItems : [],
          searches: [],
          tags: [],
          settings: [],
        },
        buildZoteroCommonHeaders(state, dataset.version),
      );
      return true;
    }

    return false;
  });
}

function handleRequest(
  config: CliConfig,
  upstreamUrl: URL,
  stateRef: Ref.Ref<MockServerState>,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const reqUrl = new URL(req.url ?? '/', `http://127.0.0.1:${config.port}`);
    const method = req.method ?? 'GET';

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': '*',
      });
      res.end();
      return;
    }

    if (reqUrl.pathname === '/__mock__/health' && method === 'GET') {
      const state = yield* Ref.get(stateRef);
      const buildInfo = readPluginBuildInfo(config.pluginRoot);
      writeJson(res, 200, {
        ok: true,
        pid: process.pid,
        port: config.port,
        url: `http://localhost:${config.port}`,
        pluginUrl: `http://localhost:${config.port}/__folio__/`,
        upstream: config.upstream,
        pluginRoot: config.pluginRoot,
        pluginVersion: buildInfo.version,
        distIndexExists: buildInfo.distIndexExists,
        bundlePointsToPort: buildInfo.bundlePointsToPort,
        scenario: state.scenario,
        zoteroScenario: state.zoteroScenario,
        zoteroMockReady: true,
        requestCount: state.requests.length,
      });
      return;
    }

    if (reqUrl.pathname === '/__mock__/requests' && method === 'GET') {
      const state = yield* Ref.get(stateRef);
      writeJson(res, 200, {
        scenario: state.scenario,
        zoteroScenario: state.zoteroScenario,
        requests: state.requests,
      });
      return;
    }

    if (reqUrl.pathname === '/__mock__/scenario' && method === 'POST') {
      const rawBody = yield* Effect.promise(() => readJsonBody(req));
      const parsed = decodeScenarioBody(rawBody);
      if (Option.isNone(parsed)) {
        writeJson(res, 400, {
          ok: false,
          error:
            'Expected JSON body {"scenario":"default|updated|slow_paginated|auth_401|rate_limit_429|server_500","delayMs"?:number}',
        });
        return;
      }
      const nextScenario = parsed.value.scenario;
      const nextDelayMs =
        typeof parsed.value.delayMs === 'number' && parsed.value.delayMs >= 0
          ? Math.floor(parsed.value.delayMs)
          : nextScenario === 'slow_paginated'
            ? 1200
            : 0;
      yield* Ref.update(stateRef, (state) => ({
        ...state,
        scenario: nextScenario,
        delayMs: nextDelayMs,
        rateLimitHitsRemaining: nextScenario === 'rate_limit_429' ? 1 : 0,
      }));
      writeJson(res, 200, { ok: true, scenario: nextScenario, delayMs: nextDelayMs });
      return;
    }

    if (reqUrl.pathname === '/__mock__/zotero/scenario' && method === 'POST') {
      const rawBody = yield* Effect.promise(() => readJsonBody(req));
      const parsed = decodeZoteroScenarioBody(rawBody);
      if (Option.isNone(parsed)) {
        writeJson(res, 400, {
          ok: false,
          error:
            'Expected JSON body {"scenario":"default|updated|trashed_and_deleted|mid_scan_drift|account_switched|auth_403|notes_denied|rate_limit_429|backoff|migration"}',
        });
        return;
      }
      const nextScenario = parsed.value.scenario;
      yield* Ref.update(stateRef, (state) => ({
        ...state,
        zoteroScenario: nextScenario,
        zoteroRateLimitHitsRemaining: nextScenario === 'rate_limit_429' ? 1 : 0,
        zoteroMidScanDriftRemaining: nextScenario === 'mid_scan_drift' ? 1 : 0,
      }));
      writeJson(res, 200, { ok: true, scenario: nextScenario });
      return;
    }

    if (reqUrl.pathname === '/__mock__/reset' && method === 'POST') {
      yield* Ref.set(stateRef, {
        scenario: 'default',
        delayMs: 0,
        rateLimitHitsRemaining: 0,
        zoteroScenario: 'default',
        zoteroRateLimitHitsRemaining: 0,
        zoteroMidScanDriftRemaining: 0,
        requests: [],
      });
      writeJson(res, 200, { ok: true, scenario: 'default', zoteroScenario: 'default' });
      return;
    }

    if (reqUrl.pathname === '/api/v2/auth/' && method === 'GET') {
      const state = yield* Ref.get(stateRef);
      const valid = state.scenario !== 'auth_401' && isAuthorized(req, config.token);
      const status = valid ? 204 : 401;
      yield* recordRequest(stateRef, {
        timestamp: new Date().toISOString(),
        method,
        path: reqUrl.pathname,
        query: reqUrl.search,
        status,
        scenario: state.scenario,
      });
      if (valid) {
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
        res.end();
      } else {
        writeJson(res, 401, { detail: 'Invalid token.' });
      }
      return;
    }

    if (reqUrl.pathname === '/api/v3/list/' && method === 'GET') {
      const state = yield* Ref.get(stateRef);
      if (state.scenario === 'auth_401' || !isAuthorized(req, config.token)) {
        yield* recordRequest(stateRef, {
          timestamp: new Date().toISOString(),
          method,
          path: reqUrl.pathname,
          query: reqUrl.search,
          status: 401,
          scenario: state.scenario,
        });
        writeJson(res, 401, { detail: 'Invalid token.' });
        return;
      }

      if (state.scenario === 'rate_limit_429' && state.rateLimitHitsRemaining > 0) {
        yield* Ref.update(stateRef, (s) => ({
          ...s,
          rateLimitHitsRemaining: Math.max(0, s.rateLimitHitsRemaining - 1),
        }));
        yield* recordRequest(stateRef, {
          timestamp: new Date().toISOString(),
          method,
          path: reqUrl.pathname,
          query: reqUrl.search,
          status: 429,
          scenario: state.scenario,
        });
        writeJson(res, 429, { detail: 'Rate limit exceeded' }, { 'Retry-After': '1' });
        return;
      }

      if (state.scenario === 'server_500') {
        yield* recordRequest(stateRef, {
          timestamp: new Date().toISOString(),
          method,
          path: reqUrl.pathname,
          query: reqUrl.search,
          status: 500,
          scenario: state.scenario,
        });
        writeJson(res, 500, { detail: 'Simulated Readwise upstream 500 error' });
        return;
      }

      if (state.delayMs > 0) {
        yield* Effect.promise(
          () => new Promise<void>((resolve) => setTimeout(resolve, state.delayMs)),
        );
      }

      const items = filterReaderItems(getScenarioItems(state.scenario), reqUrl.searchParams);
      let pageResults = items;
      let nextPageCursor: string | null = null;
      if (state.scenario === 'slow_paginated') {
        const pageSize = 2;
        const cursorRaw = reqUrl.searchParams.get('pageCursor')?.trim() ?? '';
        const match = /^page_(\d+)$/.exec(cursorRaw);
        const pageNumber = match && match[1] ? Math.max(1, Number(match[1])) : 1;
        const start = (pageNumber - 1) * pageSize;
        pageResults = items.slice(start, start + pageSize);
        if (start + pageSize < items.length) {
          nextPageCursor = `page_${pageNumber + 1}`;
        }
      }
      yield* recordRequest(stateRef, {
        timestamp: new Date().toISOString(),
        method,
        path: reqUrl.pathname,
        query: reqUrl.search,
        status: 200,
        scenario: state.scenario,
      });
      writeJson(res, 200, {
        count: items.length,
        nextPageCursor,
        results: pageResults,
      });
      return;
    }

    if (reqUrl.pathname.startsWith('/__folio__/')) {
      servePluginFile(config.pluginRoot, reqUrl.pathname.slice('/__folio__/'.length), res);
      return;
    }

    const handledZotero = yield* handleZoteroRequest(config, stateRef, req, reqUrl, method, res);
    if (handledZotero) {
      return;
    }

    proxyToUpstream(config, upstreamUrl, req, reqUrl, res);
  });
}

function runServe(config: CliConfig): Effect.Effect<void, Error> {
  return Effect.scoped(
    Effect.gen(function* () {
      const upstreamUrl = new URL(config.upstream);
      const stateRef = yield* Ref.make<MockServerState>({
        scenario: config.scenario,
        delayMs: config.scenario === 'slow_paginated' ? 1200 : 0,
        rateLimitHitsRemaining: config.scenario === 'rate_limit_429' ? 1 : 0,
        zoteroScenario: 'default',
        zoteroRateLimitHitsRemaining: 0,
        zoteroMidScanDriftRemaining: 0,
        requests: [],
      });

      const server = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            new Promise<http.Server>((resolve, reject) => {
              const srv = http.createServer((req, res) => {
                void Effect.runPromise(
                  handleRequest(config, upstreamUrl, stateRef, req, res).pipe(
                    Effect.catchCause(() =>
                      Effect.sync(() => {
                        if (!res.headersSent) {
                          writeJson(res, 500, { ok: false, error: 'Internal mock server error' });
                        }
                      }),
                    ),
                  ),
                );
              });
              srv.once('error', reject);
              srv.listen(config.port, '127.0.0.1', () => {
                srv.removeListener('error', reject);
                resolve(srv);
              });
            }),
          catch: (error) =>
            new Error(error instanceof Error ? error.message : String(error)),
        }),
        (srv) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                srv.close(() => resolve());
              }),
          ),
      );

      const address = server.address();
      const boundPort =
        typeof address === 'object' && address !== null ? address.port : config.port;

      console.log(
        `VERIFY_SERVER_READY ${JSON.stringify({
          url: `http://localhost:${boundPort}`,
          pluginUrl: `http://localhost:${boundPort}/__folio__/`,
          pid: process.pid,
          upstream: config.upstream,
          scenario: config.scenario,
        })}`,
      );

      yield* Effect.callback<void>((resume) => {
        const onStop = () => resume(Effect.void);
        process.once('SIGINT', onStop);
        process.once('SIGTERM', onStop);
        return Effect.sync(() => {
          process.off('SIGINT', onStop);
          process.off('SIGTERM', onStop);
        });
      });
    }),
  );
}

function runDoctor(config: CliConfig): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const url = `http://127.0.0.1:${config.port}/__mock__/health`;
    const health = yield* Effect.tryPromise({
      try: async () => {
        const res = await fetch(url);
        if (!res.ok) {
          throw new Error(`Doctor health request failed with HTTP ${res.status}`);
        }
        return (await res.json()) as Record<string, unknown>;
      },
      catch: (error) => new Error(error instanceof Error ? error.message : String(error)),
    });

    const expectedRoot = path.resolve(config.pluginRoot);
    const actualRoot = typeof health.pluginRoot === 'string' ? path.resolve(health.pluginRoot) : '';
    const rootMatches = actualRoot.toLowerCase() === expectedRoot.toLowerCase();
    const distReady = health.distIndexExists === true;
    const bundlePortOk = health.bundlePointsToPort === config.port;

    const report = {
      ok: rootMatches && distReady && bundlePortOk,
      checks: {
        serverReachable: true,
        pluginRootMatches: rootMatches,
        distBuilt: distReady,
        bundleTargetsMockPort: bundlePortOk,
        zoteroMockReady: health.zoteroMockReady === true,
      },
      health,
    };

    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) {
      return yield* Effect.fail(new Error('Verification harness doctor check failed'));
    }
  });
}

const config = parseCliArgs(process.argv.slice(2));
const program = config.command === 'doctor' ? runDoctor(config) : runServe(config);

void Effect.runPromise(program).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
