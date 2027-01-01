import type { ILSPluginUser, PageEntity } from '@logseq/libs/dist/LSPlugin';
import { describe, expect, it, vi } from 'vitest';
import { makeContainerMapKey } from '../../src/domain/anchors';
import { BUILTIN_CLASS_IDENTS, DEFAULT_PROP_TARGETS, INTERNAL_PROPS, TAG_SPECS } from '../../src/domain/schema-specs';
import { LogseqSdk } from '../../src/logseq/logseq-sdk';
import {
  loadAnchoredReferenceIndex,
  loadGraphSnapshot,
  loadSchemaCatalog,
} from '../../src/logseq/snapshot-loader';
import { runEffect } from '../helpers/effect-test';

describe('snapshot-loader', () => {
  it('loads schema catalog and graph snapshot in <= 4 Datalog queries without :block/type or wildcard pull', async () => {
    const queries: string[] = [];

    const allProperties = [
      {
        id: 101,
        uuid: 'prop-author-uuid',
        ident: DEFAULT_PROP_TARGETS.author.ident,
        title: 'Author',
        ':logseq.property/type': ':node',
        cardinality: ':db.cardinality/many',
        ':logseq.property/hide?': false,
      },
      {
        id: 102,
        uuid: 'prop-pubdate-uuid',
        ident: DEFAULT_PROP_TARGETS['published-date'].ident,
        title: 'Published Date',
        ':logseq.property/type': ':date',
        cardinality: ':db.cardinality/one',
      },
      {
        id: 103,
        uuid: 'prop-savedat-uuid',
        ident: DEFAULT_PROP_TARGETS['saved-at'].ident,
        title: 'Saved At',
        ':logseq.property/type': ':datetime',
        cardinality: ':db.cardinality/one',
      },
    ] as unknown as PageEntity[];

    const allTags = [
      {
        id: 200,
        uuid: 'tag-person-uuid',
        ident: ':user.class/Person',
        title: 'Person',
      },
      {
        id: 201,
        uuid: 'tag-author-uuid',
        ident: ':user.class/Author',
        title: 'Author',
      },
      {
        id: 202,
        uuid: 'tag-ref-uuid',
        ident: TAG_SPECS.reference.defaultIdent,
        title: 'Reference',
      },
    ] as unknown as PageEntity[];

    const q1Rows = [
      [
        {
          ':db/id': 101,
          ':db/ident': DEFAULT_PROP_TARGETS.author.ident,
          ':logseq.property/hide-empty-value': true,
          ':logseq.property/classes': [{ ':db/id': 200, ':db/ident': ':user.class/Person' }],
        },
      ],
      [
        {
          ':db/id': 102,
          ':db/ident': DEFAULT_PROP_TARGETS['published-date'].ident,
          ':logseq.property/hide-empty-value': true,
        },
      ],
      [
        {
          ':db/id': 201,
          ':db/ident': ':user.class/Author',
          ':logseq.property.class/extends': [{ ':db/id': 200 }],
        },
      ],
      [
        {
          ':db/id': 202,
          ':db/ident': TAG_SPECS.reference.defaultIdent,
          ':logseq.property.class/properties': [{ ':db/id': 101 }, { ':db/id': 102 }],
        },
      ],
    ];

    const q2Rows = [
      [
        {
          ':db/id': 300,
          ':block/uuid': 'cfg-uuid',
          ':block/title': 'My Renamed Config',
          ':block/created-at': 1000,
          [INTERNAL_PROPS.config.ident]: '{"schemaVersion":1}',
        },
      ],
      [
        {
          ':db/id': 402,
          ':block/uuid': 'ref-page-later-uuid',
          ':block/title': 'Article Duplicate',
          ':block/created-at': 2000,
          ':block/tags': [{ id: 202 }],
          [INTERNAL_PROPS.sourceAnchors.ident]: ['readwise-reader:doc:doc-1'],
          [INTERNAL_PROPS.syncFingerprint.ident]: 'readwise-reader=v1:bbbb:1',
        },
      ],
      [
        {
          ':db/id': 401,
          ':block/uuid': 'ref-page-earlier-uuid',
          ':block/title': 'Article Winner',
          ':block/created-at': 1500,
          ':block/tags': [{ id: 202 }],
          [INTERNAL_PROPS.sourceAnchors.ident]: ['readwise-reader:doc:doc-1'],
          [INTERNAL_PROPS.syncFingerprint.ident]: 'readwise-reader=v1:aaaa:7',
          [DEFAULT_PROP_TARGETS.author.ident]: [{ id: 501 }],
          [DEFAULT_PROP_TARGETS['published-date'].ident]: { id: 601 },
          [DEFAULT_PROP_TARGETS['saved-at'].ident]: 1796466030000,
        },
      ],
      [
        {
          ':db/id': 702,
          ':block/uuid': 'container-later-uuid',
          ':block/title': 'Highlights',
          ':block/created-at': 3000,
          ':block/page': { id: 401 },
          ':block/parent': { id: 401 },
          [INTERNAL_PROPS.containerRole.ident]: 'highlights',
        },
      ],
      [
        {
          ':db/id': 701,
          ':block/uuid': 'container-earlier-uuid',
          ':block/title': 'Highlights',
          ':block/created-at': 2500,
          ':block/page': { id: 401 },
          ':block/parent': { id: 401 },
          [INTERNAL_PROPS.containerRole.ident]: 'highlights',
        },
      ],
      [
        {
          ':db/id': 802,
          ':block/uuid': 'hl-tie-higher-id',
          ':block/title': 'Highlight Copy',
          ':block/page': { id: 401 },
          ':block/parent': { id: 701 },
          [INTERNAL_PROPS.sourceAnchors.ident]: ['readwise-reader:highlight:hl-1'],
        },
      ],
      [
        {
          ':db/id': 801,
          ':block/uuid': 'hl-tie-lower-id',
          ':block/title': 'Highlight Winner',
          ':block/page': { id: 401 },
          ':block/parent': { id: 701 },
          [INTERNAL_PROPS.sourceAnchors.ident]: ['readwise-reader:highlight:hl-1'],
        },
      ],
    ];

    const q3Rows = [
      [
        {
          ':db/id': 401,
          ':block/uuid': 'ref-page-earlier-uuid',
          ':block/title': 'Article Winner',
        },
      ],
      [
        {
          ':db/id': 501,
          ':block/uuid': 'alice-uuid',
          ':block/title': 'Alice Smith',
          ':logseq.property/alias': ['A. Smith', 'Alice S.'],
        },
      ],
      [
        {
          ':db/id': 601,
          ':block/uuid': 'journal-20261205-uuid',
          ':block/title': 'Dec 5th, 2026',
          ':block/journal-day': 20261205,
        },
      ],
    ];

    const q4Rows = [
      [401, BUILTIN_CLASS_IDENTS.page],
      [401, TAG_SPECS.reference.defaultIdent],
      [501, BUILTIN_CLASS_IDENTS.page],
      [501, ':user.class/Author'],
      [601, BUILTIN_CLASS_IDENTS.page],
    ];

    const datascriptQuery = vi.fn(async (query: string) => {
      queries.push(query);
      if (query.includes(BUILTIN_CLASS_IDENTS.property)) {
        return q1Rows;
      }
      if (query.includes(INTERNAL_PROPS.sourceAnchors.ident)) {
        return q2Rows;
      }
      if (query.includes(':block/journal-day')) {
        return q3Rows;
      }
      if (query.includes('?tagIdent')) {
        return q4Rows;
      }
      return [];
    });

    const sdk = {
      Editor: {
        getAllProperties: vi.fn(async () => allProperties),
        getAllTags: vi.fn(async () => allTags),
      },
      DB: {
        datascriptQuery,
      },
    } as unknown as ILSPluginUser;

    const snapshot = await runEffect(
      loadGraphSnapshot([
        DEFAULT_PROP_TARGETS.author.ident,
        DEFAULT_PROP_TARGETS['published-date'].ident,
        DEFAULT_PROP_TARGETS['saved-at'].ident,
      ]),
      LogseqSdk.layer(sdk),
    );

    expect(queries.length).toBeLessThanOrEqual(4);
    expect(queries.length).toBe(4);
    for (const q of queries) {
      expect(q).not.toContain(':block/type');
      expect(q).not.toContain('[*]');
      expect(q).not.toContain(':*');
    }
    expect(queries[0]).toContain(':db/ident');
    expect(queries[2]).toContain(BUILTIN_CLASS_IDENTS.page);
    expect(queries[3]).toContain(BUILTIN_CLASS_IDENTS.page);

    const authorProp = snapshot.schema.propertiesByIdent.get(DEFAULT_PROP_TARGETS.author.ident);
    expect(authorProp?.cardinality).toBe('many');
    expect(authorProp?.classes).toEqual([':user.class/Person']);
    expect(authorProp?.hideEmptyValue).toBe(true);

    const pubDateProp = snapshot.schema.propertiesByIdent.get(DEFAULT_PROP_TARGETS['published-date'].ident);
    expect(pubDateProp?.cardinality).toBe('one');

    const authorTag = snapshot.schema.tagsByIdent.get(':user.class/Author');
    expect(authorTag?.extendsIdents).toEqual([':user.class/Person']);
    const refTag = snapshot.schema.tagsByIdent.get(TAG_SPECS.reference.defaultIdent);
    expect(refTag?.propertyIdents).toEqual([
      DEFAULT_PROP_TARGETS.author.ident,
      DEFAULT_PROP_TARGETS['published-date'].ident,
    ]);

    expect(snapshot.configPage?.uuid).toBe('cfg-uuid');
    expect(snapshot.configPage?.rawConfig).toEqual({ schemaVersion: 1 });

    const winningPage = snapshot.pagesBySourceAnchor.get('readwise-reader:doc:doc-1');
    expect(winningPage?.entityId).toBe(401);
    expect(winningPage?.uuid).toBe('ref-page-earlier-uuid');
    expect(winningPage?.publicProps.get(DEFAULT_PROP_TARGETS['published-date'].ident)).toBe('2026-12-05');
    expect(winningPage?.publicProps.get(DEFAULT_PROP_TARGETS['saved-at'].ident)).toBe(1796466030000);
    expect(winningPage?.publicProps.get(DEFAULT_PROP_TARGETS.author.ident)).toEqual([501]);

    const duplicatePages = snapshot.duplicatePagesByAnchor?.get('readwise-reader:doc:doc-1');
    expect(duplicatePages?.map((p) => p.entityId)).toEqual([401, 402]);

    const winningContainer = snapshot.containersByPageAndRole.get(
      makeContainerMapKey(401, 'highlights'),
    );
    expect(winningContainer?.entityId).toBe(701);
    const duplicateContainers = snapshot.duplicateContainersByPageAndRole?.get(
      makeContainerMapKey(401, 'highlights'),
    );
    expect(duplicateContainers?.map((c) => c.entityId)).toEqual([701, 702]);

    const winningHighlight = snapshot.managedBlocksBySourceAnchor.get(
      'readwise-reader:highlight:hl-1',
    );
    expect(winningHighlight?.entityId).toBe(801);
    const duplicateBlocks = snapshot.duplicateBlocksByAnchor?.get(
      'readwise-reader:highlight:hl-1',
    );
    expect(duplicateBlocks?.map((b) => b.entityId)).toEqual([801, 802]);

    const aliceCandidates = snapshot.pagesByLowerAlias.get('a. smith');
    expect(aliceCandidates).toHaveLength(1);
    expect(aliceCandidates?.[0]?.entityId).toBe(501);
    expect(aliceCandidates?.[0]?.effectiveTagIdents.has(':user.class/Author')).toBe(true);
    expect(aliceCandidates?.[0]?.effectiveTagIdents.has(':user.class/Person')).toBe(true);
  });

  it('handles cyclic tag extends safely without infinite loops', async () => {
    const sdk = {
      Editor: {
        getAllProperties: vi.fn(async () => []),
        getAllTags: vi.fn(async () => [
          { id: 1, uuid: 't1', ident: ':user.class/A', title: 'A' },
          { id: 2, uuid: 't2', ident: ':user.class/B', title: 'B' },
        ]),
      },
      DB: {
        datascriptQuery: vi.fn(async (query: string) => {
          if (query.includes(BUILTIN_CLASS_IDENTS.property)) {
            return [
              [{ ':db/id': 1, ':db/ident': ':user.class/A', ':logseq.property.class/extends': [{ ':db/id': 2 }] }],
              [{ ':db/id': 2, ':db/ident': ':user.class/B', ':logseq.property.class/extends': [{ ':db/id': 1 }] }],
            ];
          }
          if (query.includes(':block/journal-day')) {
            return [[{ ':db/id': 10, ':block/uuid': 'p10', ':block/title': 'Cyclic Page' }]];
          }
          if (query.includes('?tagIdent')) {
            return [
              [10, BUILTIN_CLASS_IDENTS.page],
              [10, ':user.class/A'],
            ];
          }
          return [];
        }),
      },
    } as unknown as ILSPluginUser;

    const catalog = await runEffect(loadSchemaCatalog(), LogseqSdk.layer(sdk));
    expect(catalog.tagsByIdent.get(':user.class/A')?.extendsIdents).toEqual([':user.class/B']);

    const snapshot = await runEffect(loadGraphSnapshot([]), LogseqSdk.layer(sdk));
    const page = snapshot.pagesByLowerTitle.get('cyclic page')?.[0];
    expect(page?.effectiveTagIdents.has(':user.class/A')).toBe(true);
    expect(page?.effectiveTagIdents.has(':user.class/B')).toBe(true);
  });

  it('uses identical bound variables across DataScript or branches in Q1 schema query', async () => {
    const capturedQueries: string[] = [];
    const sdk = {
      Editor: {
        getAllProperties: vi.fn(async () => []),
        getAllTags: vi.fn(async () => []),
      },
      DB: {
        datascriptQuery: vi.fn(async (query: string) => {
          capturedQueries.push(query);
          return [];
        }),
      },
    } as unknown as ILSPluginUser;

    await runEffect(loadSchemaCatalog(), LogseqSdk.layer(sdk));

    expect(capturedQueries).toHaveLength(1);
    const q1 = capturedQueries[0] ?? '';
    expect(q1).toContain(`[?t :db/ident ${BUILTIN_CLASS_IDENTS.property}]`);
    expect(q1).toContain(`[?t :db/ident ${BUILTIN_CLASS_IDENTS.tag}]`);
    expect(q1).not.toContain('?pt');
    expect(q1).not.toContain('?tt');
  });

  it('pulls and decodes :db.type/ref default and url properties for anchors, containers, fingerprints, and metadata', async () => {
    const capturedQueries: string[] = [];
    const sdk = {
      Editor: {
        getAllProperties: vi.fn(async () => [
          {
            id: 319,
            uuid: 'p-anchors',
            ident: INTERNAL_PROPS.sourceAnchors.ident,
            title: 'source-anchors',
            ':logseq.property/type': 'default',
            cardinality: ':db.cardinality/many',
            valueType: ':db.type/ref',
          },
          {
            id: 320,
            uuid: 'p-role',
            ident: INTERNAL_PROPS.containerRole.ident,
            title: 'container-role',
            ':logseq.property/type': 'default',
            cardinality: ':db.cardinality/one',
            valueType: ':db.type/ref',
          },
          {
            id: 321,
            uuid: 'p-fp',
            ident: INTERNAL_PROPS.syncFingerprint.ident,
            title: 'sync-fingerprint',
            ':logseq.property/type': 'default',
            cardinality: ':db.cardinality/one',
            valueType: ':db.type/ref',
          },
          {
            id: 322,
            uuid: 'p-title',
            ident: DEFAULT_PROP_TARGETS.title.ident,
            title: 'Title',
            ':logseq.property/type': 'default',
            cardinality: ':db.cardinality/one',
            valueType: ':db.type/ref',
          },
          {
            id: 328,
            uuid: 'p-reader-url',
            ident: DEFAULT_PROP_TARGETS['reader-url'].ident,
            title: 'Reader URL',
            ':logseq.property/type': 'url',
            cardinality: ':db.cardinality/one',
            valueType: ':db.type/ref',
          },
        ]),
        getAllTags: vi.fn(async () => []),
      },
      DB: {
        datascriptQuery: vi.fn(async (query: string) => {
          capturedQueries.push(query);
          if (query.includes(BUILTIN_CLASS_IDENTS.property)) {
            return [];
          }
          if (query.includes(INTERNAL_PROPS.sourceAnchors.ident)) {
            const usesNestedAnchors = query.includes(
              `{${INTERNAL_PROPS.sourceAnchors.ident} [:db/id :block/title :block/content]}`,
            );
            const usesNestedRole = query.includes(
              `{${INTERNAL_PROPS.containerRole.ident} [:db/id :block/title :block/content]}`,
            );
            const usesNestedFp = query.includes(
              `{${INTERNAL_PROPS.syncFingerprint.ident} [:db/id :block/title :block/content]}`,
            );
            const usesNestedTitle = query.includes(
              `{${DEFAULT_PROP_TARGETS.title.ident} [:db/id :block/title :block/content]}`,
            );
            const usesNestedUrl = query.includes(
              `{${DEFAULT_PROP_TARGETS['reader-url'].ident} [:db/id :block/title :block/content]}`,
            );
            return [
              [
                {
                  'db/id': 335,
                  'block/uuid': '4a7e93c2-e93f-5fd5-8350-813dd486a4fa',
                  'block/title': 'The 4 Levels of Personal Knowledge Management',
                  'plugin.property.logseq-folio/source-anchors': usesNestedAnchors
                    ? [
                        { 'db/id': 336, 'block/title': 'readwise-reader:doc:01h5v2jjz2v106yfyy3t3wg2hv' },
                        { 'db/id': 1703, 'block/title': 'readwise-reader:doc:01h5v2jjz2v106yfyy3t3wg2hv' },
                      ]
                    : [{ 'db/id': 336 }, { 'db/id': 1703 }],
                  'plugin.property.logseq-folio/sync-fingerprint': usesNestedFp
                    ? { 'db/id': 1709, 'block/title': 'readwise-reader=v1:efbdf49ed7c91d93:17f' }
                    : { 'db/id': 1709 },
                  'plugin.property.logseq-folio/title': usesNestedTitle
                    ? { 'db/id': 1704, 'block/title': 'The 4 Levels of Personal Knowledge Management' }
                    : { 'db/id': 1704 },
                  'plugin.property.logseq-folio/reader-url': usesNestedUrl
                    ? { 'db/id': 1708, 'block/title': 'https://read.readwise.io/read/01h5v2jjz2v106yfyy3t3wg2hv' }
                    : { 'db/id': 1708 },
                },
              ],
              [
                {
                  'db/id': 344,
                  'block/uuid': '20a0b1e7-1366-5df9-98a6-05e2bb60104a',
                  'block/title': 'Highlights',
                  'block/page': { 'db/id': 335 },
                  'block/parent': { 'db/id': 335 },
                  'plugin.property.logseq-folio/container-role': usesNestedRole
                    ? { 'db/id': 345, 'block/title': 'highlights' }
                    : { 'db/id': 345 },
                },
              ],
            ];
          }
          return [];
        }),
      },
    } as unknown as ILSPluginUser;

    const snapshot = await runEffect(
      loadGraphSnapshot([
        DEFAULT_PROP_TARGETS.title.ident,
        DEFAULT_PROP_TARGETS['reader-url'].ident,
      ]),
      LogseqSdk.layer(sdk),
    );

    const page = snapshot.pagesBySourceAnchor.get('readwise-reader:doc:01h5v2jjz2v106yfyy3t3wg2hv');
    expect(page?.entityId).toBe(335);
    expect(page?.sourceAnchors).toEqual(['readwise-reader:doc:01h5v2jjz2v106yfyy3t3wg2hv']);
    expect(page?.syncFingerprint).toBe('readwise-reader=v1:efbdf49ed7c91d93:17f');
    expect(page?.publicProps.get(DEFAULT_PROP_TARGETS.title.ident)).toBe(
      'The 4 Levels of Personal Knowledge Management',
    );
    expect(page?.publicProps.get(DEFAULT_PROP_TARGETS['reader-url'].ident)).toBe(
      'https://read.readwise.io/read/01h5v2jjz2v106yfyy3t3wg2hv',
    );

    const container = snapshot.containersByPageAndRole.get(makeContainerMapKey(335, 'highlights'));
    expect(container?.entityId).toBe(344);
    expect(snapshot.duplicatePagesByAnchor?.size).toBe(0);
    expect(snapshot.duplicateBlocksByAnchor?.size).toBe(0);
    expect(snapshot.duplicateContainersByPageAndRole?.size).toBe(0);
  });

  it('loads lightweight anchored reference index in 1 Datalog query supporting :db.type/ref anchors, duplicate priority, and non-doc filtering', async () => {
    const capturedQueries: string[] = [];
    const sdk = {
      DB: {
        datascriptQuery: vi.fn(async (query: string) => {
          capturedQueries.push(query);
          return [
            [
              {
                'db/id': 402,
                'block/uuid': 'ref-later-uuid',
                'block/title': 'Duplicate Later Page',
                'block/created-at': 2000,
                'plugin.property.logseq-folio/source-anchors': [
                  { 'db/id': 901, 'block/title': 'readwise-reader:doc:doc-1' },
                ],
              },
            ],
            [
              {
                'db/id': 401,
                'block/uuid': 'ref-winner-uuid',
                'block/title': 'Renamed Local Title',
                'block/created-at': 1000,
                'plugin.property.logseq-folio/source-anchors': [
                  { 'db/id': 902, 'block/title': 'readwise-reader:doc:doc-1' },
                  { 'db/id': 903, 'block/content': 'readwise-reader:highlight:hl-ignored' },
                ],
              },
            ],
            [
              {
                ':db/id': 403,
                ':block/uuid': 'ref-plain-uuid',
                ':block/title': 'Plain Anchor Page',
                [INTERNAL_PROPS.sourceAnchors.ident]: ['readwise-reader:doc:doc-2'],
              },
            ],
          ];
        }),
      },
    } as unknown as ILSPluginUser;

    const index = await runEffect(loadAnchoredReferenceIndex(), LogseqSdk.layer(sdk));

    expect(capturedQueries).toHaveLength(1);
    expect(capturedQueries[0]).toContain(BUILTIN_CLASS_IDENTS.page);
    expect(capturedQueries[0]).toContain(
      `{${INTERNAL_PROPS.sourceAnchors.ident} [:db/id :block/title :block/content]}`,
    );
    expect(index.size).toBe(2);
    expect(index.get('doc-1')).toEqual({
      entityId: 401,
      uuid: 'ref-winner-uuid',
      title: 'Renamed Local Title',
    });
    expect(index.get('doc-2')).toEqual({
      entityId: 403,
      uuid: 'ref-plain-uuid',
      title: 'Plain Anchor Page',
    });
  });

  it('reconstructs canonical namespace paths from :block/parent chain stopping at built-in roots, guarding cycles, and avoiding bare leaf collisions', async () => {
    const sdk = {
      Editor: {
        getAllProperties: vi.fn(async () => []),
        getAllTags: vi.fn(async () => []),
      },
      DB: {
        datascriptQuery: vi.fn(async (query: string) => {
          if (query.includes(':block/journal-day')) {
            expect(query).toContain(':block/parent');
            expect(query).toContain(':logseq.property/built-in?');
            return [
              [{ ':db/id': 186, ':block/uuid': 'u-lib', ':block/title': 'Library', ':logseq.property/built-in?': true }],
              [{ ':db/id': 194, ':block/uuid': 'u-res', ':block/title': 'Research', ':block/parent': { id: 186 } }],
              [{ ':db/id': 195, ':block/uuid': 'u-ai', ':block/title': 'AI', ':block/parent': { id: 194 } }],
              [{ ':db/id': 196, ':block/uuid': 'u-agents', ':block/title': 'Agents', ':block/parent': { id: 195 } }],
              [{ ':db/id': 197, ':block/uuid': 'u-design', ':block/title': 'Design', ':block/parent': { id: 186 } }],
              [{ ':db/id': 198, ':block/uuid': 'u-uiux', ':block/title': 'UI／UX', ':block/parent': { id: 197 } }],
              [{ ':db/id': 200, ':block/uuid': 'u-top-agents', ':block/title': 'Agents' }],
              [{ ':db/id': 201, ':block/uuid': 'u-cyc-a', ':block/title': 'CycleA', ':block/parent': { id: 202 } }],
              [{ ':db/id': 202, ':block/uuid': 'u-cyc-b', ':block/title': 'CycleB', ':block/parent': { id: 201 } }],
            ];
          }
          return [];
        }),
      },
    } as unknown as ILSPluginUser;

    const snapshot = await runEffect(loadGraphSnapshot([]), LogseqSdk.layer(sdk));

    expect(snapshot.pagesByLowerTitle.get('research')?.map((p) => p.entityId)).toEqual([194]);
    expect(snapshot.pagesByLowerTitle.get('research/ai')?.map((p) => p.entityId)).toEqual([195]);
    expect(snapshot.pagesByLowerTitle.get('research/ai/agents')?.map((p) => p.entityId)).toEqual([196]);
    expect(snapshot.pagesByLowerTitle.get('design/ui／ux')?.map((p) => p.entityId)).toEqual([198]);
    expect(snapshot.pagesByLowerTitle.get('agents')?.map((p) => p.entityId)).toEqual([200]);
    expect(snapshot.pagesByLowerTitle.get('library/research')).toBeUndefined();
    expect(snapshot.pagesByLowerTitle.get('cycleb/cyclea')?.map((p) => p.entityId)).toEqual([201]);
  });

  it('ignores soft-deleted recycled pages, blocks, and child blocks inside recycled pages', async () => {
    const sdk = {
      Editor: {
        getAllProperties: vi.fn(async () => []),
        getAllTags: vi.fn(async () => []),
      },
      DB: {
        datascriptQuery: vi.fn(async (query: string) => {
          if (query.includes(':block/journal-day')) {
            expect(query).toContain('(not [?p :logseq.property/deleted-at _])');
            return [
              [{ ':db/id': 10, ':block/uuid': 'u-live', ':block/title': 'Paper' }],
              [
                {
                  ':db/id': 11,
                  ':block/uuid': 'u-recycled',
                  ':block/title': 'Paper (Copy)',
                  ':logseq.property/deleted-at': 1798784992558,
                },
              ],
            ];
          }
          if (query.includes(INTERNAL_PROPS.sourceAnchors.ident)) {
            expect(query).toContain('(not [?e :logseq.property/deleted-at _])');
            expect(query).toContain(
              '(not-join [?e] [?e :block/page ?recycledParentPage] [?recycledParentPage :logseq.property/deleted-at _])',
            );
            expect(query).toContain('{:block/page [:db/id :logseq.property/deleted-at]}');
            return [
              [
                {
                  ':db/id': 10,
                  ':block/uuid': 'u-live',
                  ':block/title': 'Paper',
                  [INTERNAL_PROPS.sourceAnchors.ident]: [{ ':block/title': 'zotero:doc:D1' }],
                },
              ],
              [
                {
                  ':db/id': 11,
                  ':block/uuid': 'u-recycled',
                  ':block/title': 'Paper (Copy)',
                  ':logseq.property/deleted-at': 1798784992558,
                  [INTERNAL_PROPS.sourceAnchors.ident]: [{ ':block/title': 'zotero:doc:D1' }],
                },
              ],
              [
                {
                  ':db/id': 20,
                  ':block/uuid': 'u-hl-live',
                  ':block/title': 'Live highlight',
                  ':block/page': { ':db/id': 10 },
                  [INTERNAL_PROPS.sourceAnchors.ident]: [{ ':block/title': 'zotero:highlight:H1' }],
                },
              ],
              [
                {
                  ':db/id': 21,
                  ':block/uuid': 'u-hl-in-recycled-page',
                  ':block/title': 'Highlight in recycled page',
                  ':block/page': { ':db/id': 11, ':logseq.property/deleted-at': 1798784992558 },
                  [INTERNAL_PROPS.sourceAnchors.ident]: [{ ':block/title': 'zotero:highlight:H1' }],
                },
              ],
              [
                {
                  ':db/id': 22,
                  ':block/uuid': 'u-hl-recycled',
                  ':block/title': 'Deleted highlight',
                  ':block/page': { ':db/id': 10 },
                  ':logseq.property/deleted-at': 1798784992559,
                  [INTERNAL_PROPS.sourceAnchors.ident]: [{ ':block/title': 'zotero:highlight:H1' }],
                },
              ],
            ];
          }
          return [];
        }),
      },
    } as unknown as ILSPluginUser;

    const snapshot = await runEffect(loadGraphSnapshot([]), LogseqSdk.layer(sdk));
    expect(snapshot.pagesByLowerTitle.get('paper (copy)')).toBeUndefined();
    expect(snapshot.pagesBySourceAnchor.get('zotero:doc:D1')?.entityId).toBe(10);
    expect(snapshot.duplicatePagesByAnchor?.size).toBe(0);
    expect(snapshot.managedBlocksBySourceAnchor.get('zotero:highlight:H1')?.entityId).toBe(20);
    expect(snapshot.duplicateBlocksByAnchor?.size).toBe(0);
  });

  it('excludes recycled properties and tags from schema catalog and adds recycle-bin guards to Q1, Q4, and anchored index', async () => {
    const queries: string[] = [];
    const sdk = {
      Editor: {
        getAllProperties: vi.fn(async () => [
          {
            id: 1,
            uuid: 'p-live',
            ident: ':user.property/live',
            title: 'Live Prop',
          },
          {
            id: 2,
            uuid: 'p-recycled-in-q1',
            ident: ':user.property/recycled-q1',
            title: 'Recycled In Q1',
          },
          {
            id: 3,
            uuid: 'p-recycled-sdk',
            ident: ':user.property/recycled-sdk',
            title: 'Recycled SDK',
            ':logseq.property/deleted-at': 1798784992558,
          },
        ]),
        getAllTags: vi.fn(async () => [
          {
            id: 10,
            uuid: 't-live',
            ident: ':user.class/Live',
            title: 'Live Tag',
          },
          {
            id: 11,
            uuid: 't-recycled-in-q1',
            ident: ':user.class/RecycledQ1',
            title: 'Recycled Q1 Tag',
          },
        ]),
      },
      DB: {
        datascriptQuery: vi.fn(async (query: string) => {
          queries.push(query);
          if (query.includes(BUILTIN_CLASS_IDENTS.property)) {
            expect(query).toContain(':logseq.property/deleted-at');
            return [
              [
                {
                  ':db/id': 2,
                  ':db/ident': ':user.property/recycled-q1',
                  ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.property }],
                  ':logseq.property/deleted-at': 1798784992558,
                },
              ],
              [
                {
                  ':db/id': 11,
                  ':db/ident': ':user.class/RecycledQ1',
                  ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.tag }],
                  ':logseq.property/deleted-at': 1798784992558,
                },
              ],
            ];
          }
          if (query.includes('?tagIdent')) {
            expect(query).toContain('(not [?p :logseq.property/deleted-at _])');
          }
          return [];
        }),
      },
    } as unknown as ILSPluginUser;

    const snapshot = await runEffect(loadGraphSnapshot([]), LogseqSdk.layer(sdk));
    expect(snapshot.schema.propertiesByIdent.has(':user.property/live')).toBe(true);
    expect(snapshot.schema.propertiesByIdent.has(':user.property/recycled-q1')).toBe(false);
    expect(snapshot.schema.propertiesByIdent.has(':user.property/recycled-sdk')).toBe(false);
    expect(snapshot.schema.tagsByIdent.has(':user.class/Live')).toBe(true);
    expect(snapshot.schema.tagsByIdent.has(':user.class/RecycledQ1')).toBe(false);

    const indexQueries: string[] = [];
    const indexSdk = {
      DB: {
        datascriptQuery: vi.fn(async (query: string) => {
          indexQueries.push(query);
          return [];
        }),
      },
    } as unknown as ILSPluginUser;
    await runEffect(loadAnchoredReferenceIndex(), LogseqSdk.layer(indexSdk));
    expect(indexQueries[0]).toContain('(not [?p :logseq.property/deleted-at _])');
  });
});
