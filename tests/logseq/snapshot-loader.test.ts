import type { ILSPluginUser, PageEntity } from '@logseq/libs/dist/LSPlugin';
import { describe, expect, it, vi } from 'vitest';
import { makeContainerMapKey } from '../../src/domain/anchors';
import { BUILTIN_CLASS_IDENTS, INTERNAL_PROPS, PROP_SPECS, TAG_SPECS } from '../../src/domain/schema-specs';
import { loadGraphSnapshot, loadSchemaCatalog } from '../../src/logseq/snapshot-loader';

describe('snapshot-loader', () => {
  it('loads schema catalog and graph snapshot in <= 4 Datalog queries without :block/type or wildcard pull', async () => {
    const queries: string[] = [];

    const allProperties = [
      {
        id: 101,
        uuid: 'prop-author-uuid',
        ident: PROP_SPECS.author.defaultIdent,
        title: 'Author',
        ':logseq.property/type': ':node',
        cardinality: ':db.cardinality/many',
        ':logseq.property/hide?': false,
      },
      {
        id: 102,
        uuid: 'prop-pubdate-uuid',
        ident: PROP_SPECS.publishedDate.defaultIdent,
        title: 'Published Date',
        ':logseq.property/type': ':date',
        cardinality: ':db.cardinality/one',
      },
      {
        id: 103,
        uuid: 'prop-savedat-uuid',
        ident: PROP_SPECS.savedAt.defaultIdent,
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
          ':db/ident': PROP_SPECS.author.defaultIdent,
          ':logseq.property/hide-empty-value': true,
          ':logseq.property/classes': [{ ':db/id': 200, ':db/ident': ':user.class/Person' }],
        },
      ],
      [
        {
          ':db/id': 102,
          ':db/ident': PROP_SPECS.publishedDate.defaultIdent,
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
          [PROP_SPECS.author.defaultIdent]: [{ id: 501 }],
          [PROP_SPECS.publishedDate.defaultIdent]: { id: 601 },
          [PROP_SPECS.savedAt.defaultIdent]: 1796466030000,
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

    const snapshot = await loadGraphSnapshot(sdk, [
      PROP_SPECS.author.defaultIdent,
      PROP_SPECS.publishedDate.defaultIdent,
      PROP_SPECS.savedAt.defaultIdent,
    ]);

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

    const authorProp = snapshot.schema.propertiesByIdent.get(PROP_SPECS.author.defaultIdent);
    expect(authorProp?.cardinality).toBe('many');
    expect(authorProp?.classes).toEqual([':user.class/Person']);
    expect(authorProp?.hideEmptyValue).toBe(true);

    const pubDateProp = snapshot.schema.propertiesByIdent.get(PROP_SPECS.publishedDate.defaultIdent);
    expect(pubDateProp?.cardinality).toBe('one');

    const authorTag = snapshot.schema.tagsByIdent.get(':user.class/Author');
    expect(authorTag?.extendsIdents).toEqual([':user.class/Person']);
    const refTag = snapshot.schema.tagsByIdent.get(TAG_SPECS.reference.defaultIdent);
    expect(refTag?.propertyIdents).toEqual([
      PROP_SPECS.author.defaultIdent,
      PROP_SPECS.publishedDate.defaultIdent,
    ]);

    expect(snapshot.configPage?.uuid).toBe('cfg-uuid');
    expect(snapshot.configPage?.rawConfig).toEqual({ schemaVersion: 1 });

    const winningPage = snapshot.pagesBySourceAnchor.get('readwise-reader:doc:doc-1');
    expect(winningPage?.entityId).toBe(401);
    expect(winningPage?.uuid).toBe('ref-page-earlier-uuid');
    expect(winningPage?.publicProps.get(PROP_SPECS.publishedDate.defaultIdent)).toBe('2026-12-05');
    expect(winningPage?.publicProps.get(PROP_SPECS.savedAt.defaultIdent)).toBe(1796466030000);
    expect(winningPage?.publicProps.get(PROP_SPECS.author.defaultIdent)).toEqual([501]);

    const winningContainer = snapshot.containersByPageAndRole.get(
      makeContainerMapKey(401, 'highlights'),
    );
    expect(winningContainer?.entityId).toBe(701);

    const winningHighlight = snapshot.managedBlocksBySourceAnchor.get(
      'readwise-reader:highlight:hl-1',
    );
    expect(winningHighlight?.entityId).toBe(801);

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

    const catalog = await loadSchemaCatalog(sdk);
    expect(catalog.tagsByIdent.get(':user.class/A')?.extendsIdents).toEqual([':user.class/B']);

    const snapshot = await loadGraphSnapshot(sdk, []);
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

    await loadSchemaCatalog(sdk);

    expect(capturedQueries).toHaveLength(1);
    const q1 = capturedQueries[0] ?? '';
    expect(q1).toContain(`[?t :db/ident ${BUILTIN_CLASS_IDENTS.property}]`);
    expect(q1).toContain(`[?t :db/ident ${BUILTIN_CLASS_IDENTS.tag}]`);
    expect(q1).not.toContain('?pt');
    expect(q1).not.toContain('?tt');
  });
});
