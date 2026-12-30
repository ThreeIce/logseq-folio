import type { SourceCollectionOption } from '../types';
import type { RawZoteroCollection } from './http-client';

export interface ZoteroCollectionNode {
  readonly key: string;
  readonly name: string;
  readonly parentKey: string | null;
  readonly pathSegments: readonly string[];
  readonly displayPath: string;
}

export interface ZoteroCollectionTree {
  readonly byKey: ReadonlyMap<string, ZoteroCollectionNode>;
  readonly childrenByParent: ReadonlyMap<string, readonly string[]>;
  expandCollectionKeys(selectedKeys: readonly string[]): ReadonlySet<string>;
  toCollectionOptions(): readonly SourceCollectionOption[];
}

interface ParsedCollectionEntry {
  readonly key: string;
  readonly name: string;
  readonly rawParentKey: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function readParentCollectionKey(value: unknown): string | null {
  if (value === false || value === null || value === undefined) {
    return null;
  }
  return readNonEmptyString(value);
}

export function buildCollectionTree(
  rawCollections: readonly RawZoteroCollection[],
): ZoteroCollectionTree {
  const entriesByKey = new Map<string, ParsedCollectionEntry>();

  for (const raw of rawCollections) {
    const data = isPlainObject(raw.data) ? raw.data : (raw as Record<string, unknown>);
    if (data.deleted === 1 || data.deleted === true) {
      continue;
    }
    const key = readNonEmptyString(data.key) ?? readNonEmptyString(raw.key);
    if (key === null) {
      continue;
    }
    const name = readNonEmptyString(data.name) ?? key;
    const rawParentKey = readParentCollectionKey(data.parentCollection);
    entriesByKey.set(key, { key, name, rawParentKey });
  }

  const byKey = new Map<string, ZoteroCollectionNode>();
  const childrenMutable = new Map<string, string[]>();

  for (const entry of entriesByKey.values()) {
    const segments: string[] = [];
    const visited = new Set<string>();
    let current: ParsedCollectionEntry | undefined = entry;

    while (current && !visited.has(current.key)) {
      visited.add(current.key);
      segments.push(current.name);
      if (current.rawParentKey === null || !entriesByKey.has(current.rawParentKey)) {
        break;
      }
      current = entriesByKey.get(current.rawParentKey);
    }

    segments.reverse();
    const parentKey =
      entry.rawParentKey !== null &&
      entry.rawParentKey !== entry.key &&
      entriesByKey.has(entry.rawParentKey)
        ? entry.rawParentKey
        : null;

    byKey.set(entry.key, {
      key: entry.key,
      name: entry.name,
      parentKey,
      pathSegments: segments,
      displayPath: segments.join(' / '),
    });

    if (parentKey !== null) {
      const list = childrenMutable.get(parentKey);
      if (list) {
        list.push(entry.key);
      } else {
        childrenMutable.set(parentKey, [entry.key]);
      }
    }
  }

  const childrenByParent: ReadonlyMap<string, readonly string[]> = childrenMutable;

  return {
    byKey,
    childrenByParent,
    expandCollectionKeys(selectedKeys: readonly string[]): ReadonlySet<string> {
      const expanded = new Set<string>();
      const queue: string[] = [];
      for (const rawKey of selectedKeys) {
        const key = rawKey.trim();
        if (key.length > 0 && !expanded.has(key)) {
          expanded.add(key);
          queue.push(key);
        }
      }
      for (let idx = 0; idx < queue.length; idx += 1) {
        const currentKey = queue[idx]!;
        const children = childrenByParent.get(currentKey);
        if (!children) {
          continue;
        }
        for (const childKey of children) {
          if (!expanded.has(childKey)) {
            expanded.add(childKey);
            queue.push(childKey);
          }
        }
      }
      return expanded;
    },
    toCollectionOptions(): readonly SourceCollectionOption[] {
      return Array.from(byKey.values())
        .map((node) => ({
          key: node.key,
          name: node.name,
          parentKey: node.parentKey,
          pathSegments: node.pathSegments,
          displayPath: node.displayPath,
        }))
        .sort((a, b) => compareLex(a.displayPath, b.displayPath) || compareLex(a.key, b.key));
    },
  };
}
