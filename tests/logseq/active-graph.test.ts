import type { BlockEntity, ILSPluginUser, PageEntity } from '@logseq/libs/dist/LSPlugin';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_PROP_TARGETS, INTERNAL_PROPS, TAG_SPECS } from '../../src/domain/schema-specs';
import type { DocumentMutationPlan } from '../../src/domain/types';
import {
  RECYCLE_DELETED_AT_ATTR,
  buildActiveEntityQuery,
  buildActivePageQuery,
  findExistingUuids,
  findRecycledPageLowerTitles,
  getActiveAllProperties,
  getActiveAllTags,
  getActivePage,
  getActiveProperty,
  getActiveTag,
  hasAnyPageTitleIncludingRecycled,
  isActivePulledEntity,
  isRecycledRecord,
  markSchemaCatalogQuery,
  runActiveDatascriptQuery,
} from '../../src/logseq/active-graph';
import { JournalDateResolver } from '../../src/logseq/codecs';
import { LogseqSdk } from '../../src/logseq/logseq-sdk';
import {
  executeDocumentMutationPlan,
  type MutationExecutionContext,
} from '../../src/logseq/mutation-executor';
import { runEffect } from '../helpers/effect-test';

function createMutationCtx(): MutationExecutionContext {
  return {
    propTypesByIdent: new Map([[DEFAULT_PROP_TARGETS.title.ident, 'default']]),
    tagUuidByIdent: new Map([[TAG_SPECS.reference.defaultIdent, 'tag-ref-uuid']]),
    journalDates: new JournalDateResolver(),
  };
}

describe('active-graph', () => {
  it('brands queries with recycle-bin exclusion clauses and forwards inputs', async () => {
    const pageQuery = buildActivePageQuery({
      findClause: '?p',
      pageVar: '?p',
      inClause: '$ ?title',
      whereBody: '[?p :block/title ?title]',
      inputs: ['My Paper'],
    });
    expect(pageQuery._brand).toBe('ActiveDatalogQuery');
    expect(pageQuery.scope).toBe('active_pages');
    expect(pageQuery.query).toContain(`(not [?p ${RECYCLE_DELETED_AT_ATTR} _])`);
    expect(pageQuery.query).toContain(':in $ ?title');

    const entityQuery = buildActiveEntityQuery({
      findClause: '?e',
      entityVar: '?e',
      whereBody: '[?e :block/title _]',
    });
    expect(entityQuery.scope).toBe('active_entities');
    expect(entityQuery.query).toContain(`(not [?e ${RECYCLE_DELETED_AT_ATTR} _])`);
    expect(entityQuery.query).toContain(
      `(not-join [?e] [?e :block/page ?recycledParentPage] [?recycledParentPage ${RECYCLE_DELETED_AT_ATTR} _])`,
    );

    const schemaQuery = markSchemaCatalogQuery('[:find ?e :where [?e :db/ident _]]');
    expect(schemaQuery.scope).toBe('schema_catalog');

    const datascriptQuery = vi.fn(async () => []);
    const sdk = { DB: { datascriptQuery } } as unknown as ILSPluginUser;

    await runEffect(runActiveDatascriptQuery('test.page', pageQuery), LogseqSdk.layer(sdk));
    expect(datascriptQuery).toHaveBeenCalledWith(pageQuery.query, 'My Paper');

    await runEffect(runActiveDatascriptQuery('test.entity', entityQuery), LogseqSdk.layer(sdk));
    expect(datascriptQuery).toHaveBeenCalledWith(entityQuery.query);
  });

  it('detects recycled records across key formats and rejects children of recycled pages', () => {
    expect(isRecycledRecord({ ':logseq.property/deleted-at': 1700000000000 })).toBe(true);
    expect(isRecycledRecord({ 'logseq.property/deleted-at': 1700000000000 })).toBe(true);
    expect(isRecycledRecord({ 'deleted-at': 1700000000000 })).toBe(true);
    expect(isRecycledRecord({ deletedAt: 1700000000000 })).toBe(true);
    expect(
      isRecycledRecord({ properties: { ':logseq.property/deleted-at': 1700000000000 } }),
    ).toBe(true);
    expect(isRecycledRecord({ deletedAt: null })).toBe(false);
    expect(isRecycledRecord({ deletedAt: false })).toBe(false);
    expect(isRecycledRecord({ title: 'Active' })).toBe(false);

    expect(
      isActivePulledEntity({
        ':db/id': 20,
        ':block/title': 'Child inside deleted page',
        ':block/page': { ':db/id': 10, ':logseq.property/deleted-at': 1700000000000 },
      }),
    ).toBe(false);
    expect(
      isActivePulledEntity({
        ':db/id': 21,
        ':block/title': 'Deleted child',
        ':logseq.property/deleted-at': 1700000000000,
        ':block/page': { ':db/id': 11 },
      }),
    ).toBe(false);
    expect(
      isActivePulledEntity({
        ':db/id': 22,
        ':block/title': 'Active child',
        ':block/page': { ':db/id': 11 },
      }),
    ).toBe(true);
  });

  it('filters recycled entities in active SDK wrappers while allowing title collision checks to see recycled pages', async () => {
    const recycledPage = {
      id: 1,
      uuid: 'p-recycled',
      title: 'Old Config',
      properties: { ':logseq.property/deleted-at': 1700000000000 },
    } as unknown as PageEntity;
    const activePage = { id: 2, uuid: 'p-active', title: 'Live Config' } as unknown as PageEntity;
    const recycledProp = {
      id: 3,
      uuid: 'prop-recycled',
      ident: ':plugin.property.logseq-folio/deleted-prop',
      ':logseq.property/deleted-at': 1700000000000,
    } as unknown as BlockEntity;
    const activeProp = {
      id: 4,
      uuid: 'prop-active',
      ident: ':plugin.property.logseq-folio/live-prop',
    } as unknown as PageEntity;
    const recycledTag = {
      id: 5,
      uuid: 'tag-recycled',
      ident: ':plugin.class.logseq-folio/DeletedTag',
      deletedAt: 1700000000000,
    } as unknown as PageEntity;
    const activeTag = {
      id: 6,
      uuid: 'tag-active',
      ident: ':plugin.class.logseq-folio/LiveTag',
    } as unknown as PageEntity;

    const sdk = {
      Editor: {
        getPage: vi.fn(async (key: string) =>
          key === 'Old Config' || key === 'p-recycled'
            ? recycledPage
            : key === 'Live Config'
              ? activePage
              : null,
        ),
        getProperty: vi.fn(async (key: string) => (key === 'deleted-prop' ? recycledProp : activeProp)),
        getTag: vi.fn(async (key: string) => (key === 'DeletedTag' ? recycledTag : activeTag)),
        getAllProperties: vi.fn(async () => [recycledProp, activeProp]),
        getAllTags: vi.fn(async () => [recycledTag, activeTag]),
      },
    } as unknown as ILSPluginUser;

    expect(await runEffect(getActivePage('Old Config'), LogseqSdk.layer(sdk))).toBeNull();
    expect(await runEffect(getActivePage('Live Config'), LogseqSdk.layer(sdk))).toBe(activePage);
    expect(await runEffect(hasAnyPageTitleIncludingRecycled('Old Config'), LogseqSdk.layer(sdk))).toBe(
      true,
    );
    expect(await runEffect(hasAnyPageTitleIncludingRecycled('Missing'), LogseqSdk.layer(sdk))).toBe(
      false,
    );
    expect(await runEffect(getActiveProperty('deleted-prop'), LogseqSdk.layer(sdk))).toBeNull();
    expect(await runEffect(getActiveProperty('live-prop'), LogseqSdk.layer(sdk))).toBe(activeProp);
    expect(await runEffect(getActiveTag('DeletedTag'), LogseqSdk.layer(sdk))).toBeNull();
    expect(await runEffect(getActiveTag('LiveTag'), LogseqSdk.layer(sdk))).toBe(activeTag);
    expect(await runEffect(getActiveAllProperties(), LogseqSdk.layer(sdk))).toEqual([activeProp]);
    expect(await runEffect(getActiveAllTags(), LogseqSdk.layer(sdk))).toEqual([activeTag]);
  });

  it('finds existing UUIDs in a single batch query and skips querying when empty or missing DB API', async () => {
    const uuidA = '11111111-2222-4333-8444-555555555555';
    const uuidB = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';
    const datascriptQuery = vi.fn<(query: string) => Promise<unknown>>(async () => [
      [{ $uuid$: uuidA.toUpperCase() }],
      [uuidB.toLowerCase()],
    ]);
    const sdk = { DB: { datascriptQuery } } as unknown as ILSPluginUser;

    expect(await runEffect(findExistingUuids([]), LogseqSdk.layer(sdk))).toEqual(new Set());
    expect(await runEffect(findExistingUuids(['not-a-uuid']), LogseqSdk.layer(sdk))).toEqual(
      new Set(),
    );
    expect(datascriptQuery).not.toHaveBeenCalled();

    const found = await runEffect(
      findExistingUuids([uuidA, uuidB, uuidA.toUpperCase()]),
      LogseqSdk.layer(sdk),
    );
    expect(datascriptQuery).toHaveBeenCalledTimes(1);
    expect(datascriptQuery.mock.calls[0]?.[0]).toContain(`#uuid "${uuidA.toLowerCase()}"`);
    expect(datascriptQuery.mock.calls[0]?.[0]).toContain(`#uuid "${uuidB.toLowerCase()}"`);
    expect(found).toEqual(new Set([uuidA.toLowerCase(), uuidB.toLowerCase()]));

    const nonArraySdk = {
      DB: { datascriptQuery: vi.fn(async () => null) },
    } as unknown as ILSPluginUser;
    expect(await runEffect(findExistingUuids([uuidA]), LogseqSdk.layer(nonArraySdk))).toEqual(
      new Set(),
    );

    const noDbSdk = {} as unknown as ILSPluginUser;
    expect(await runEffect(findExistingUuids([uuidA]), LogseqSdk.layer(noDbSdk))).toEqual(
      new Set(),
    );
  });

  it('omits colliding customUUIDs during page creation and block insertion while issuing 0 checks on update-only plans', async () => {
    const recycledPageUuid = '11111111-1111-5111-8111-111111111111';
    const recycledBlockUuid = '22222222-2222-5222-8222-222222222222';
    const freshBlockUuid = '33333333-3333-5333-8333-333333333333';
    const datascriptQuery = vi.fn(async (query: string) =>
      query.includes(':block/name') ? [] : [[recycledPageUuid], [recycledBlockUuid]],
    );
    const createPage = vi.fn(async (title: string, _props: unknown, opts?: { customUUID?: string }) => ({
      id: 101,
      uuid: opts?.customUUID ?? 'fresh-page-uuid',
      title,
    }) as unknown as PageEntity);
    const insertBlock = vi.fn(
      async (_parent: string, content: string, opts?: { customUUID?: string }) => ({
        id: content === 'Colliding highlight' ? 102 : 103,
        uuid: opts?.customUUID ?? 'fresh-block-uuid',
        title: content,
      }) as unknown as BlockEntity,
    );
    const upsertBlockProperty = vi.fn(async () => undefined);
    const addBlockTag = vi.fn(async () => undefined);

    const sdk = {
      DB: { datascriptQuery },
      Editor: {
        createPage,
        insertBlock,
        upsertBlockProperty,
        addBlockTag,
      },
    } as unknown as ILSPluginUser;

    const createPlan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-collide',
      docAnchor: 'readwise-reader:doc:doc-collide',
      targetPage: { kind: 'created', tempId: 'ref-1', title: 'Colliding Paper' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'create-reference-page',
          tempId: 'ref-1',
          customUuid: recycledPageUuid,
          title: 'Colliding Paper',
          sourceAnchor: 'readwise-reader:doc:doc-collide',
          tagIdents: [TAG_SPECS.reference.defaultIdent],
          propertyWrites: [],
          syncFingerprint: 'readwise-reader=v1:aaaa:1',
        },
        {
          kind: 'insert-block-tree',
          parent: { kind: 'temp', tempId: 'ref-1' },
          position: 'last',
          nodes: [
            {
              tempId: 'hl-1',
              customUuid: recycledBlockUuid,
              title: 'Colliding highlight',
              sourceAnchor: 'readwise-reader:highlight:hl-1',
              containerRole: null,
              tagIdents: [],
              propertyWrites: [],
              syncFingerprint: null,
              children: [
                {
                  tempId: 'hl-child-1',
                  customUuid: freshBlockUuid,
                  title: 'Fresh child',
                  sourceAnchor: null,
                  containerRole: null,
                  tagIdents: [],
                  propertyWrites: [],
                  syncFingerprint: null,
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    };

    const result = await runEffect(
      executeDocumentMutationPlan(createPlan, createMutationCtx()),
      LogseqSdk.layer(sdk),
    );
    expect(result.createdPages).toBe(1);
    expect(result.createdBlocks).toBe(2);
    expect(datascriptQuery).toHaveBeenCalledTimes(2);
    expect(createPage).toHaveBeenCalledWith('Colliding Paper', undefined, { redirect: false });
    expect(insertBlock).toHaveBeenNthCalledWith(1, 'fresh-page-uuid', 'Colliding highlight', {
      sibling: false,
      before: false,
    });
    expect(insertBlock).toHaveBeenNthCalledWith(2, 'fresh-block-uuid', 'Fresh child', {
      customUUID: freshBlockUuid,
      sibling: false,
      before: false,
    });

    datascriptQuery.mockClear();
    const updateOnlyPlan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc-update',
      docAnchor: 'readwise-reader:doc:doc-update',
      targetPage: { kind: 'existing', entityId: 101, uuid: 'fresh-page-uuid', title: 'Paper' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'upsert-properties',
          target: { kind: 'existing', entityId: 101, uuid: 'fresh-page-uuid' },
          writes: [
            {
              propIdent: INTERNAL_PROPS.syncFingerprint.ident,
              value: 'readwise-reader=v1:bbbb:1',
              mode: 'scalar',
            },
          ],
        },
      ],
    };

    await runEffect(
      executeDocumentMutationPlan(updateOnlyPlan, createMutationCtx()),
      LogseqSdk.layer(sdk),
    );
    expect(datascriptQuery).not.toHaveBeenCalled();
  });

  it('disambiguates page titles when a recycled page occupies the same :block/name', async () => {
    const datascriptQuery = vi.fn(async (query: string) =>
      query.includes(':block/name') ? [['duplicate collision study']] : [],
    );
    const getPage = vi.fn(async (title: string) =>
      title.toLowerCase() === 'duplicate collision study'
        ? ({ id: 50, uuid: 'recycled-uuid', title } as unknown as PageEntity)
        : null,
    );
    const createPage = vi.fn(
      async (title: string, _props: unknown, opts?: { customUUID?: string }) =>
        ({
          id: 201,
          uuid: opts?.customUUID ?? 'new-active-uuid',
          title,
        }) as unknown as PageEntity,
    );
    const upsertBlockProperty = vi.fn(async () => undefined);
    const addBlockTag = vi.fn(async () => undefined);

    const sdk = {
      DB: { datascriptQuery },
      Editor: {
        getPage,
        createPage,
        upsertBlockProperty,
        addBlockTag,
      },
    } as unknown as ILSPluginUser;

    const recycledTitles = await runEffect(
      findRecycledPageLowerTitles(['Duplicate Collision Study']),
      LogseqSdk.layer(sdk),
    );
    expect(recycledTitles).toEqual(new Set(['duplicate collision study']));

    const plan: DocumentMutationPlan = {
      sourceId: 'readwise-reader',
      remoteDocId: 'doc_folio_04',
      docAnchor: 'readwise-reader:doc:doc_folio_04',
      targetPage: { kind: 'created', tempId: 'ref-dup', title: 'Duplicate Collision Study' },
      isNoOp: false,
      warnings: [],
      ops: [
        {
          kind: 'create-reference-page',
          tempId: 'ref-dup',
          customUuid: '44444444-4444-5444-8444-444444444444',
          title: 'Duplicate Collision Study',
          sourceAnchor: 'readwise-reader:doc:doc_folio_04',
          tagIdents: [TAG_SPECS.reference.defaultIdent],
          propertyWrites: [],
          syncFingerprint: 'readwise-reader=v1:cccc:1',
        },
      ],
    };

    const res = await runEffect(
      executeDocumentMutationPlan(plan, createMutationCtx()),
      LogseqSdk.layer(sdk),
    );
    expect(res.createdPages).toBe(1);
    expect(createPage).toHaveBeenCalledWith('Duplicate Collision Study (lio_04)', undefined, {
      customUUID: '44444444-4444-5444-8444-444444444444',
      redirect: false,
    });
  });
});
