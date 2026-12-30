import { describe, expect, it } from 'vitest';
import type {
  GraphSnapshot,
  ResolvedNodeBinding,
  SnapshotPageCandidate,
} from '../../src/domain/types';
import {
  createNodePageBatchState,
  resolveNodeRefs,
} from '../../src/reconcile/node-ref-resolver';

function buildSnapshot(pages: readonly SnapshotPageCandidate[]): GraphSnapshot {
  const pagesByLowerTitle = new Map<string, SnapshotPageCandidate[]>();
  const pagesByLowerAlias = new Map<string, SnapshotPageCandidate[]>();

  for (const page of pages) {
    const lowerTitle = page.title.toLowerCase();
    const titleBucket = pagesByLowerTitle.get(lowerTitle) ?? [];
    titleBucket.push(page);
    pagesByLowerTitle.set(lowerTitle, titleBucket);

    for (const alias of page.aliases) {
      const lowerAlias = alias.toLowerCase();
      const aliasBucket = pagesByLowerAlias.get(lowerAlias) ?? [];
      aliasBucket.push(page);
      pagesByLowerAlias.set(lowerAlias, aliasBucket);
    }
  }

  return {
    schema: {
      propertiesByIdent: new Map(),
      tagsByIdent: new Map(),
    },
    configPage: null,
    pagesBySourceAnchor: new Map(),
    managedBlocksBySourceAnchor: new Map(),
    containersByPageAndRole: new Map(),
    allPages: pages,
    pagesByLowerTitle,
    pagesByLowerAlias,
  };
}

function makePage(
  entityId: number,
  title: string,
  opts: { aliases?: readonly string[]; tags?: readonly string[]; effectiveTags?: readonly string[] } = {},
): SnapshotPageCandidate {
  const tags = opts.tags ?? [];
  const effectiveTags = opts.effectiveTags ?? tags;
  return {
    entityId,
    uuid: `page-uuid-${entityId}`,
    title,
    aliases: opts.aliases ?? [],
    tagIdents: tags,
    effectiveTagIdents: new Set<string>(effectiveTags),
  };
}

describe('resolveNodeRefs', () => {
  it('handles 0-class unconstrained binding: title before alias, tie-break by entityId asc, new untagged page', () => {
    const snapshot = buildSnapshot([
      makePage(30, 'Other', { aliases: ['Alice'] }),
      makePage(20, 'Alice'),
      makePage(10, 'Alice'),
      makePage(40, 'Robert', { aliases: ['Bob'] }),
      makePage(35, 'Bobby', { aliases: ['Bob'] }),
    ]);

    const binding: ResolvedNodeBinding = {
      slot: 'author',
      propIdent: ':plugin.property.logseq-folio/author',
      allowedBusinessTagIdents: [],
      effectiveAllowedTagIdents: new Set<string>(),
      defaultNewTagIdent: null,
    };

    const batchState = createNodePageBatchState();
    const res = resolveNodeRefs(['Alice', 'Bob', 'Charlie'], binding, snapshot, batchState);

    expect(res.refs).toEqual([
      { kind: 'existing', entityId: 10, uuid: 'page-uuid-10' },
      { kind: 'existing', entityId: 35, uuid: 'page-uuid-35' },
      { kind: 'temp', tempId: 'node-page:1' },
    ]);
    expect(res.createOps).toEqual([
      {
        kind: 'create-node-page',
        tempId: 'node-page:1',
        title: 'Charlie',
        tagIdents: [],
      },
    ]);
  });

  it('handles 1-class and Tag subclass matching via effectiveTagIdents', () => {
    const snapshot = buildSnapshot([
      makePage(10, 'Ada', { tags: [':user.class/Writer'], effectiveTags: [':user.class/Writer', ':user.class/Person'] }),
      makePage(20, 'Grace', { aliases: ['Admiral Hopper'], tags: [':user.class/Scientist'], effectiveTags: [':user.class/Scientist'] }),
    ]);

    const binding: ResolvedNodeBinding = {
      slot: 'author',
      propIdent: ':user.property/author',
      allowedBusinessTagIdents: [':user.class/Person'],
      effectiveAllowedTagIdents: new Set<string>([':user.class/Person', ':user.class/Writer', ':user.class/Scientist']),
      defaultNewTagIdent: ':user.class/Person',
    };

    const batchState = createNodePageBatchState();
    const res = resolveNodeRefs(['Ada', 'Admiral Hopper', 'Alan Turing'], binding, snapshot, batchState);

    expect(res.refs).toEqual([
      { kind: 'existing', entityId: 10, uuid: 'page-uuid-10' },
      { kind: 'existing', entityId: 20, uuid: 'page-uuid-20' },
      { kind: 'temp', tempId: 'node-page:1' },
    ]);
    expect(res.createOps).toEqual([
      {
        kind: 'create-node-page',
        tempId: 'node-page:1',
        title: 'Alan Turing',
        tagIdents: [':user.class/Person'],
      },
    ]);
  });

  it('handles multi-class binding using defaultNewTagIdent when creating new page', () => {
    const snapshot = buildSnapshot([
      makePage(15, 'OpenAI', { tags: [':user.class/Org'] }),
    ]);

    const binding: ResolvedNodeBinding = {
      slot: 'author',
      propIdent: ':user.property/author',
      allowedBusinessTagIdents: [':user.class/Person', ':user.class/Org'],
      effectiveAllowedTagIdents: new Set<string>([':user.class/Person', ':user.class/Org']),
      defaultNewTagIdent: ':user.class/Org',
    };

    const batchState = createNodePageBatchState();
    const res = resolveNodeRefs(['OpenAI', 'DeepMind'], binding, snapshot, batchState);

    expect(res.refs).toEqual([
      { kind: 'existing', entityId: 15, uuid: 'page-uuid-15' },
      { kind: 'temp', tempId: 'node-page:1' },
    ]);
    expect(res.createOps).toEqual([
      {
        kind: 'create-node-page',
        tempId: 'node-page:1',
        title: 'DeepMind',
        tagIdents: [':user.class/Org'],
      },
    ]);
  });

  it('follows A6: reuses existing untagged exact-title page without mutating tags, but creates new page when only an untagged alias exists', () => {
    const snapshot = buildSnapshot([
      makePage(50, 'Alice', { tags: [] }),
      makePage(60, 'Something Else', { aliases: ['Unconstrained Alias'], tags: [] }),
    ]);

    const binding: ResolvedNodeBinding = {
      slot: 'author',
      propIdent: ':user.property/author',
      allowedBusinessTagIdents: [':user.class/Person'],
      effectiveAllowedTagIdents: new Set<string>([':user.class/Person']),
      defaultNewTagIdent: ':user.class/Person',
    };

    const batchState = createNodePageBatchState();
    const res = resolveNodeRefs(['Alice', 'Unconstrained Alias'], binding, snapshot, batchState);

    expect(res.refs).toEqual([
      { kind: 'existing', entityId: 50, uuid: 'page-uuid-50' },
      { kind: 'temp', tempId: 'node-page:1' },
    ]);
    expect(res.createOps).toEqual([
      {
        kind: 'create-node-page',
        tempId: 'node-page:1',
        title: 'Unconstrained Alias',
        tagIdents: [':user.class/Person'],
      },
    ]);
  });

  it('prefers constrained alias match over untagged exact-title page', () => {
    const snapshot = buildSnapshot([
      makePage(50, 'Alice', { tags: [] }),
      makePage(60, 'Alice Smith', { aliases: ['Alice'], tags: [':user.class/Person'] }),
    ]);

    const binding: ResolvedNodeBinding = {
      slot: 'author',
      propIdent: ':user.property/author',
      allowedBusinessTagIdents: [':user.class/Person'],
      effectiveAllowedTagIdents: new Set<string>([':user.class/Person']),
      defaultNewTagIdent: ':user.class/Person',
    };

    const batchState = createNodePageBatchState();
    const res = resolveNodeRefs(['Alice'], binding, snapshot, batchState);

    expect(res.refs).toEqual([{ kind: 'existing', entityId: 60, uuid: 'page-uuid-60' }]);
    expect(res.createOps).toEqual([]);
  });

  it('deduplicates newly planned node pages across calls sharing batchState and escapes slashes', () => {
    const snapshot = buildSnapshot([]);
    const binding: ResolvedNodeBinding = {
      slot: 'readwiseTags',
      propIdent: ':plugin.property.logseq-folio/tags',
      allowedBusinessTagIdents: [':user.class/Topic'],
      effectiveAllowedTagIdents: new Set<string>([':user.class/Topic']),
      defaultNewTagIdent: ':user.class/Topic',
    };

    const batchState = createNodePageBatchState();
    const first = resolveNodeRefs(['AI/ML', 'ai/ml', 'Systems'], binding, snapshot, batchState);
    const second = resolveNodeRefs(['AI/ML', 'Distributed'], binding, snapshot, batchState);

    expect(first.createOps).toEqual([
      { kind: 'create-node-page', tempId: 'node-page:1', title: 'AI／ML', tagIdents: [':user.class/Topic'] },
      { kind: 'create-node-page', tempId: 'node-page:2', title: 'Systems', tagIdents: [':user.class/Topic'] },
    ]);
    expect(second.createOps).toEqual([
      { kind: 'create-node-page', tempId: 'node-page:1', title: 'AI／ML', tagIdents: [':user.class/Topic'] },
      { kind: 'create-node-page', tempId: 'node-page:3', title: 'Distributed', tagIdents: [':user.class/Topic'] },
    ]);
    expect(second.addTagOps).toEqual([]);
    expect(second.refs).toEqual([
      { kind: 'temp', tempId: 'node-page:1' },
      { kind: 'temp', tempId: 'node-page:3' },
    ]);
  });

  it('merges tagIdents when two slots in the same batch reference the same uncreated page title', () => {
    const snapshot = buildSnapshot([]);
    const tagsBinding: ResolvedNodeBinding = {
      slot: 'zoteroTags',
      propIdent: ':plugin.property.logseq-folio/tags',
      allowedBusinessTagIdents: [':user.class/Topic', ':user.class/Folder'],
      effectiveAllowedTagIdents: new Set<string>([':user.class/Topic', ':user.class/Folder']),
      defaultNewTagIdent: ':user.class/Topic',
    };
    const collectionsBinding: ResolvedNodeBinding = {
      slot: 'zoteroCollections',
      propIdent: ':plugin.property.logseq-folio/tags',
      allowedBusinessTagIdents: [':user.class/Topic', ':user.class/Folder'],
      effectiveAllowedTagIdents: new Set<string>([':user.class/Topic', ':user.class/Folder']),
      defaultNewTagIdent: ':user.class/Folder',
    };

    const batchState = createNodePageBatchState();
    const first = resolveNodeRefs([{ segments: ['AI'] }], tagsBinding, snapshot, batchState);
    const second = resolveNodeRefs([{ segments: ['ai'] }], collectionsBinding, snapshot, batchState);

    expect(first.refs).toEqual([{ kind: 'temp', tempId: 'node-page:1' }]);
    expect(second.refs).toEqual([{ kind: 'temp', tempId: 'node-page:1' }]);
    expect(batchState.plannedByKey.size).toBe(1);
    expect(batchState.plannedByKey.get('ai')?.tagIdents).toEqual([
      ':user.class/Topic',
      ':user.class/Folder',
    ]);
    expect(first.createOps).toEqual([
      {
        kind: 'create-node-page',
        tempId: 'node-page:1',
        title: 'AI',
        tagIdents: [':user.class/Topic', ':user.class/Folder'],
      },
    ]);
    expect(second.addTagOps).toEqual([
      {
        kind: 'add-tags',
        target: { kind: 'temp', tempId: 'node-page:1' },
        tagIdents: [':user.class/Folder'],
      },
    ]);
  });

  it('does not match existing slash namespace page via rawCollapsedLower when preserveTaxonomyHierarchy is false', () => {
    const snapshot = buildSnapshot([makePage(77, 'Research/AI')]);
    const binding: ResolvedNodeBinding = {
      slot: 'zoteroTags',
      propIdent: ':plugin.property.logseq-folio/tags',
      allowedBusinessTagIdents: [],
      effectiveAllowedTagIdents: new Set<string>(),
      defaultNewTagIdent: null,
    };

    const batchOff = createNodePageBatchState();
    const resOff = resolveNodeRefs(
      [{ segments: ['Research', 'AI'] }],
      binding,
      snapshot,
      batchOff,
      { slashReplacement: '／', hashReplacement: '＃', preserveTaxonomyHierarchy: false },
    );
    expect(resOff.refs).toEqual([{ kind: 'temp', tempId: 'node-page:1' }]);
    expect(resOff.createOps).toEqual([
      {
        kind: 'create-node-page',
        tempId: 'node-page:1',
        title: 'Research／AI',
        tagIdents: [],
      },
    ]);

    const batchOn = createNodePageBatchState();
    const resOn = resolveNodeRefs(
      [{ segments: ['Research', 'AI'] }],
      binding,
      snapshot,
      batchOn,
      { slashReplacement: '／', hashReplacement: '＃', preserveTaxonomyHierarchy: true },
    );
    expect(resOn.refs).toEqual([{ kind: 'existing', entityId: 77, uuid: 'page-uuid-77' }]);
    expect(resOn.createOps).toEqual([]);
  });

  it('applies custom and empty titleSanitization when creating node pages and skips blank results', () => {
    const snapshot = buildSnapshot([]);
    const binding: ResolvedNodeBinding = {
      slot: 'readwiseTags',
      propIdent: ':plugin.property.logseq-folio/tags',
      allowedBusinessTagIdents: [':user.class/Topic'],
      effectiveAllowedTagIdents: new Set<string>([':user.class/Topic']),
      defaultNewTagIdent: ':user.class/Topic',
    };

    const customBatch = createNodePageBatchState();
    const customRes = resolveNodeRefs(
      ['AI/ML #1'],
      binding,
      snapshot,
      customBatch,
      { slashReplacement: '-', hashReplacement: '_', preserveTaxonomyHierarchy: true },
    );
    expect(customRes.createOps).toEqual([
      {
        kind: 'create-node-page',
        tempId: 'node-page:1',
        title: 'AI-ML _1',
        tagIdents: [':user.class/Topic'],
      },
    ]);

    const strippedBatch = createNodePageBatchState();
    const strippedRes = resolveNodeRefs(
      ['AI/ML #2', '/// ###'],
      binding,
      snapshot,
      strippedBatch,
      { slashReplacement: '', hashReplacement: '', preserveTaxonomyHierarchy: true },
    );
    expect(strippedRes.createOps).toEqual([
      {
        kind: 'create-node-page',
        tempId: 'node-page:1',
        title: 'AIML 2',
        tagIdents: [':user.class/Topic'],
      },
    ]);
    expect(strippedRes.refs).toEqual([{ kind: 'temp', tempId: 'node-page:1' }]);
  });

  it('does not confuse literal slash inside TaxonomyTerm segment with hierarchy separator', () => {
    const snapshot = buildSnapshot([makePage(100, 'Design/UI/UX')]);
    const binding: ResolvedNodeBinding = {
      slot: 'zoteroCollections',
      propIdent: ':user.property/folio-tags',
      allowedBusinessTagIdents: [],
      effectiveAllowedTagIdents: new Set(),
      defaultNewTagIdent: null,
    };
    const batch = createNodePageBatchState();
    const res = resolveNodeRefs(
      [{ segments: ['Design', 'UI/UX'] }],
      binding,
      snapshot,
      batch,
      { slashReplacement: '／', hashReplacement: '＃', preserveTaxonomyHierarchy: true },
    );
    expect(res.createOps).toEqual([
      {
        kind: 'create-node-page',
        tempId: 'node-page:1',
        title: 'Design/UI／UX',
        tagIdents: [],
      },
    ]);
    expect(res.refs).toEqual([{ kind: 'temp', tempId: 'node-page:1' }]);
  });
});
