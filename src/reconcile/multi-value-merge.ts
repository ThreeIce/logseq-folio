import {
  SOURCE_IDS,
  type EntityRef,
  type PlannedSourceBaselineUpdate,
  type SourceId,
  type SyncBaselineV1,
} from '../domain/types';

export interface MultiValueMergeInput<T> {
  readonly current: readonly T[];
  readonly remoteNow: readonly T[];
  readonly prevBaselineForSource: ReadonlySet<string>;
  readonly otherSourcesHeldKeys: ReadonlySet<string>;
  readonly getKey: (item: T) => string;
}

export interface MultiValueMergeResult<T> {
  readonly merged: readonly T[];
  readonly nextBaselineItems: readonly T[];
  readonly nextBaselineKeys: readonly string[];
  readonly changed: boolean;
}

export interface SerializedBaselineResult {
  readonly serialized: string | null;
  readonly nextBaseline: SyncBaselineV1 | null;
  readonly changed: boolean;
}

const VALID_SOURCE_ID_SET = new Set<string>(SOURCE_IDS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedUniqueStrings(values: Iterable<string>): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (value.length === 0 || seen.has(value)) {
      continue;
    }
    seen.add(value);
    result.push(value);
  }
  result.sort(compareStrings);
  return result;
}

export function normalizeNodeBaselineKey(
  uuid: string | null | undefined,
  entityId?: number,
): string | null {
  if (typeof uuid === 'string') {
    const trimmed = uuid.trim().toLowerCase();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  if (typeof entityId === 'number' && Number.isInteger(entityId)) {
    return `eid:${entityId}`;
  }
  return null;
}

function canonicalizeSources(
  rawSources: Readonly<Partial<Record<SourceId, Readonly<Record<string, readonly string[]>>>>>,
): Partial<Record<SourceId, Readonly<Record<string, readonly string[]>>>> {
  const sourceKeys = (Object.keys(rawSources) as SourceId[])
    .filter((key) => VALID_SOURCE_ID_SET.has(key))
    .sort(compareStrings);
  const canonicalSources: Partial<Record<SourceId, Readonly<Record<string, readonly string[]>>>> =
    {};

  for (const sourceId of sourceKeys) {
    const rawProps = rawSources[sourceId];
    if (!rawProps) {
      continue;
    }
    const propKeys = Object.keys(rawProps).sort(compareStrings);
    const canonicalProps: Record<string, readonly string[]> = {};
    let propCount = 0;

    for (const propIdent of propKeys) {
      if (propIdent.length === 0) {
        continue;
      }
      const list = rawProps[propIdent];
      if (!list) {
        continue;
      }
      const normalized = sortedUniqueStrings(list);
      if (normalized.length > 0) {
        canonicalProps[propIdent] = normalized;
        propCount += 1;
      }
    }

    if (propCount > 0) {
      canonicalSources[sourceId] = canonicalProps;
    }
  }

  return canonicalSources;
}

export function parseSyncBaseline(raw: unknown): SyncBaselineV1 | null {
  if (raw === null || raw === undefined) {
    return null;
  }

  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return null;
    }
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      return null;
    }
  }

  if (!isPlainRecord(parsed) || parsed['v'] !== 1) {
    return null;
  }

  const rawSources = parsed['sources'];
  if (!isPlainRecord(rawSources)) {
    return null;
  }

  const sources: Partial<Record<SourceId, Readonly<Record<string, readonly string[]>>>> = {};
  const sourceKeys = Object.keys(rawSources).sort(compareStrings);

  for (const sourceKey of sourceKeys) {
    if (!VALID_SOURCE_ID_SET.has(sourceKey)) {
      continue;
    }
    const rawPropMap = rawSources[sourceKey];
    if (!isPlainRecord(rawPropMap)) {
      continue;
    }
    const propEntries: Record<string, readonly string[]> = {};
    let propCount = 0;
    const propKeys = Object.keys(rawPropMap).sort(compareStrings);

    for (const propIdent of propKeys) {
      if (propIdent.length === 0) {
        continue;
      }
      const rawList = rawPropMap[propIdent];
      if (!Array.isArray(rawList)) {
        continue;
      }
      const strings: string[] = [];
      for (const item of rawList) {
        if (typeof item === 'string' && item.length > 0) {
          strings.push(item);
        }
      }
      const normalized = sortedUniqueStrings(strings);
      if (normalized.length > 0) {
        propEntries[propIdent] = normalized;
        propCount += 1;
      }
    }

    if (propCount > 0) {
      sources[sourceKey as SourceId] = propEntries;
    }
  }

  return {
    v: 1,
    sources,
  };
}

export function getSourceBaselineKeys(
  existing: SyncBaselineV1 | null | undefined,
  sourceId: SourceId,
  propIdent: string,
): ReadonlySet<string> {
  const list = existing?.sources[sourceId]?.[propIdent];
  return list && list.length > 0 ? new Set(list) : new Set<string>();
}

export function collectOtherSourcesHeldKeys(
  existing: SyncBaselineV1 | null | undefined,
  sourceId: SourceId,
  propIdent: string,
): ReadonlySet<string> {
  const held = new Set<string>();
  if (!existing) {
    return held;
  }
  for (const otherSource of Object.keys(existing.sources) as SourceId[]) {
    if (otherSource === sourceId) {
      continue;
    }
    const list = existing.sources[otherSource]?.[propIdent];
    if (!list) {
      continue;
    }
    for (const key of list) {
      held.add(key);
    }
  }
  return held;
}

export function computeMultiValueMerge<T>(
  input: MultiValueMergeInput<T>,
): MultiValueMergeResult<T> {
  const remoteNowKeys = new Set<string>();
  const nextBaselineItems: T[] = [];

  for (const item of input.remoteNow) {
    const key = input.getKey(item);
    if (key.length === 0 || remoteNowKeys.has(key)) {
      continue;
    }
    remoteNowKeys.add(key);
    nextBaselineItems.push(item);
  }

  const toRemove = new Set<string>();
  for (const key of input.prevBaselineForSource) {
    if (!remoteNowKeys.has(key) && !input.otherSourcesHeldKeys.has(key)) {
      toRemove.add(key);
    }
  }

  const merged: T[] = [];
  const mergedKeys = new Set<string>();
  const seenCurrentKeys = new Set<string>();
  let removedAny = false;

  for (const item of input.current) {
    const key = input.getKey(item);
    if (key.length === 0 || seenCurrentKeys.has(key)) {
      continue;
    }
    seenCurrentKeys.add(key);
    if (toRemove.has(key)) {
      removedAny = true;
      continue;
    }
    mergedKeys.add(key);
    merged.push(item);
  }

  let addedAny = false;
  for (const item of nextBaselineItems) {
    const key = input.getKey(item);
    if (mergedKeys.has(key)) {
      continue;
    }
    mergedKeys.add(key);
    merged.push(item);
    addedAny = true;
  }

  return {
    merged,
    nextBaselineItems,
    nextBaselineKeys: sortedUniqueStrings(remoteNowKeys),
    changed: removedAny || addedAny,
  };
}

export function resolveAndSerializeSyncBaseline(
  update: PlannedSourceBaselineUpdate,
  resolveEntityUuid: (ref: EntityRef) => string | null,
): SerializedBaselineResult {
  const nextSourcesMutable: Partial<Record<SourceId, Readonly<Record<string, readonly string[]>>>> =
    {};

  if (update.existingRaw) {
    for (const existingSource of Object.keys(update.existingRaw.sources) as SourceId[]) {
      if (existingSource === update.sourceId) {
        continue;
      }
      const existingProps = update.existingRaw.sources[existingSource];
      if (existingProps) {
        nextSourcesMutable[existingSource] = existingProps;
      }
    }
  }

  const nextSourceProps: Record<string, readonly string[]> = {};
  let nextSourcePropCount = 0;

  for (const propIdent of update.activeMultiValuePropIdents) {
    const items = update.entriesByPropIdent.get(propIdent);
    if (!items || items.length === 0) {
      continue;
    }
    const keys: string[] = [];
    for (const item of items) {
      if (item.kind === 'literal') {
        if (item.value.length > 0) {
          keys.push(item.value);
        }
      } else {
        const resolvedUuid = resolveEntityUuid(item.ref);
        const key = normalizeNodeBaselineKey(
          resolvedUuid,
          item.ref.kind === 'existing' ? item.ref.entityId : undefined,
        );
        if (key !== null) {
          keys.push(key);
        }
      }
    }
    const normalizedKeys = sortedUniqueStrings(keys);
    if (normalizedKeys.length > 0) {
      nextSourceProps[propIdent] = normalizedKeys;
      nextSourcePropCount += 1;
    }
  }

  if (nextSourcePropCount > 0) {
    nextSourcesMutable[update.sourceId] = nextSourceProps;
  }

  const canonicalNextSources = canonicalizeSources(nextSourcesMutable);
  const nextHasSources = Object.keys(canonicalNextSources).length > 0;
  const nextBaseline: SyncBaselineV1 | null = nextHasSources
    ? { v: 1, sources: canonicalNextSources }
    : null;
  const serialized = nextBaseline !== null ? JSON.stringify(nextBaseline) : null;

  const prevSerialized =
    update.existingRaw !== null
      ? JSON.stringify({
          v: 1,
          sources: canonicalizeSources(update.existingRaw.sources),
        })
      : null;

  return {
    serialized,
    nextBaseline,
    changed: serialized !== prevSerialized,
  };
}

export function needsSyncBaselineCommit(update: PlannedSourceBaselineUpdate): boolean {
  const existingSources = update.existingRaw?.sources;
  if (update.existingRaw !== null && (!existingSources || Object.keys(existingSources).length === 0)) {
    return true;
  }

  const prevSourceProps = existingSources?.[update.sourceId];
  if (prevSourceProps) {
    for (const prevPropIdent of Object.keys(prevSourceProps)) {
      if (!update.activeMultiValuePropIdents.has(prevPropIdent)) {
        const list = prevSourceProps[prevPropIdent];
        if (list && list.length > 0) {
          return true;
        }
      }
    }
  }

  for (const propIdent of update.activeMultiValuePropIdents) {
    const items = update.entriesByPropIdent.get(propIdent);
    const prevRaw = prevSourceProps?.[propIdent];
    if (!items || items.length === 0) {
      if (prevRaw && prevRaw.length > 0) {
        return true;
      }
      continue;
    }

    if (items.length === 1 && prevRaw && prevRaw.length === 1) {
      const only = items[0]!;
      let onlyKey: string | null = null;
      if (only.kind === 'literal') {
        onlyKey = only.value.length > 0 ? only.value : null;
      } else {
        if (only.ref.kind === 'temp') {
          return true;
        }
        onlyKey = normalizeNodeBaselineKey(only.ref.uuid, only.ref.entityId);
      }
      if (onlyKey === null) {
        return true;
      }
      if (onlyKey !== prevRaw[0]) {
        return true;
      }
      continue;
    }

    const keys: string[] = [];
    for (const item of items) {
      if (item.kind === 'literal') {
        if (item.value.length > 0) {
          keys.push(item.value);
        }
      } else {
        if (item.ref.kind === 'temp') {
          return true;
        }
        const key = normalizeNodeBaselineKey(item.ref.uuid, item.ref.entityId);
        if (key !== null) {
          keys.push(key);
        }
      }
    }
    const nextKeys = sortedUniqueStrings(keys);
    const prevKeys = prevRaw ? sortedUniqueStrings(prevRaw) : [];
    if (nextKeys.length !== prevKeys.length) {
      return true;
    }
    for (let i = 0; i < nextKeys.length; i += 1) {
      if (nextKeys[i] !== prevKeys[i]) {
        return true;
      }
    }
  }

  return false;
}
