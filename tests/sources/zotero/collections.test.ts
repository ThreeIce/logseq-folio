import { describe, expect, it } from 'vitest';
import { buildCollectionTree } from '../../../src/sources/zotero/collections';

describe('buildCollectionTree', () => {
  it('handles parentCollection: false, null, and empty string as root collections', () => {
    const tree = buildCollectionTree([
      { key: 'R1', data: { key: 'R1', name: 'Beta', parentCollection: false } },
      { key: 'R2', data: { key: 'R2', name: 'Alpha', parentCollection: null } },
      { key: 'R3', data: { key: 'R3', name: 'Gamma', parentCollection: '' } },
    ]);

    expect(tree.byKey.get('R1')?.parentKey).toBeNull();
    expect(tree.byKey.get('R2')?.parentKey).toBeNull();
    expect(tree.byKey.get('R3')?.parentKey).toBeNull();
    expect(tree.toCollectionOptions().map((o) => o.displayPath)).toEqual([
      'Alpha',
      'Beta',
      'Gamma',
    ]);
  });

  it('builds nested paths and preserves literal slashes inside collection names', () => {
    const tree = buildCollectionTree([
      { key: 'DESIGN', data: { key: 'DESIGN', name: 'Design', parentCollection: false } },
      { key: 'UIUX', data: { key: 'UIUX', name: 'UI/UX', parentCollection: 'DESIGN' } },
      { key: 'DEEP', data: { key: 'DEEP', name: 'Systems', parentCollection: 'UIUX' } },
    ]);

    const node = tree.byKey.get('DEEP');
    expect(node).toEqual({
      key: 'DEEP',
      name: 'Systems',
      parentKey: 'UIUX',
      pathSegments: ['Design', 'UI/UX', 'Systems'],
      displayPath: 'Design / UI/UX / Systems',
    });
  });

  it('expands selected collection keys to include all recursive descendants', () => {
    const tree = buildCollectionTree([
      { key: 'A', data: { key: 'A', name: 'A', parentCollection: false } },
      { key: 'B', data: { key: 'B', name: 'B', parentCollection: 'A' } },
      { key: 'C', data: { key: 'C', name: 'C', parentCollection: 'B' } },
      { key: 'D', data: { key: 'D', name: 'D', parentCollection: false } },
    ]);

    expect(Array.from(tree.expandCollectionKeys(['A'])).sort()).toEqual(['A', 'B', 'C']);
    expect(Array.from(tree.expandCollectionKeys(['B'])).sort()).toEqual(['B', 'C']);
    expect(Array.from(tree.expandCollectionKeys([])).sort()).toEqual([]);
  });

  it('guards against cycles without infinite recursion', () => {
    const tree = buildCollectionTree([
      { key: 'A', data: { key: 'A', name: 'A', parentCollection: 'B' } },
      { key: 'B', data: { key: 'B', name: 'B', parentCollection: 'A' } },
      { key: 'SELF', data: { key: 'SELF', name: 'Self', parentCollection: 'SELF' } },
    ]);

    expect(tree.byKey.get('A')?.pathSegments).toEqual(['B', 'A']);
    expect(tree.byKey.get('B')?.pathSegments).toEqual(['A', 'B']);
    expect(tree.byKey.get('SELF')?.parentKey).toBeNull();
    expect(tree.byKey.get('SELF')?.pathSegments).toEqual(['Self']);
    expect(Array.from(tree.expandCollectionKeys(['A'])).sort()).toEqual(['A', 'B']);
  });

  it('skips deleted collections and treats orphan parents as root', () => {
    const tree = buildCollectionTree([
      { key: 'DEL', data: { key: 'DEL', name: 'Gone', parentCollection: false, deleted: 1 } },
      { key: 'ORPHAN', data: { key: 'ORPHAN', name: 'Orphan', parentCollection: 'MISSING' } },
    ]);

    expect(tree.byKey.has('DEL')).toBe(false);
    expect(tree.byKey.get('ORPHAN')).toEqual({
      key: 'ORPHAN',
      name: 'Orphan',
      parentKey: null,
      pathSegments: ['Orphan'],
      displayPath: 'Orphan',
    });
  });
});
