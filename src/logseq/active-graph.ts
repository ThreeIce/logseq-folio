import type { BlockEntity, PageEntity } from '@logseq/libs/dist/LSPlugin';
import * as Effect from 'effect/Effect';
import { LogseqSdk, type LogseqSdkError, trySdkPromise } from './logseq-sdk';

export const RECYCLE_DELETED_AT_ATTR = ':logseq.property/deleted-at' as const;

export type ActiveQueryScope =
  | 'active_entities'
  | 'active_pages'
  | 'schema_catalog'
  | 'uuid_collision'
  | 'recycled_title_collision';

export interface ActiveDatalogQuery {
  readonly _brand: 'ActiveDatalogQuery';
  readonly scope: ActiveQueryScope;
  readonly query: string;
  readonly inputs?: readonly unknown[];
}

const DELETED_AT_KEYS = [
  RECYCLE_DELETED_AT_ATTR,
  'logseq.property/deleted-at',
  'deleted-at',
  'deletedAt',
] as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasDeletedAtField(record: Record<string, unknown>): boolean {
  for (const key of DELETED_AT_KEYS) {
    const value = record[key];
    if (value !== undefined && value !== null && value !== false) {
      return true;
    }
  }
  return false;
}

function extractUuidString(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (isPlainRecord(value)) {
    const tagged = value['$uuid$'];
    if (typeof tagged === 'string') {
      return tagged;
    }
    const direct = value['uuid'];
    if (typeof direct === 'string') {
      return direct;
    }
    if (value[':block/uuid'] !== undefined) {
      return extractUuidString(value[':block/uuid']);
    }
    if (value['block/uuid'] !== undefined) {
      return extractUuidString(value['block/uuid']);
    }
  }
  return '';
}

export function activePageWhereClause(pageVar: string): string {
  return `(not [${pageVar} ${RECYCLE_DELETED_AT_ATTR} _])`;
}

export function activeEntityWhereClauses(
  entityVar: string,
  pageVar = '?recycledParentPage',
): string {
  return [
    `(not [${entityVar} ${RECYCLE_DELETED_AT_ATTR} _])`,
    `(not-join [${entityVar}] [${entityVar} :block/page ${pageVar}] [${pageVar} ${RECYCLE_DELETED_AT_ATTR} _])`,
  ].join('\n');
}

export function buildActivePageQuery(params: {
  readonly findClause: string;
  readonly pageVar: string;
  readonly whereBody: string;
  readonly inClause?: string;
  readonly inputs?: readonly unknown[];
}): ActiveDatalogQuery {
  const parts = [`[:find ${params.findClause}`];
  if (params.inClause) {
    parts.push(`:in ${params.inClause}`);
  }
  parts.push(':where', params.whereBody, `${activePageWhereClause(params.pageVar)}]`);
  return {
    _brand: 'ActiveDatalogQuery',
    scope: 'active_pages',
    query: parts.join('\n'),
    ...(params.inputs !== undefined ? { inputs: params.inputs } : {}),
  };
}

export function buildActiveEntityQuery(params: {
  readonly findClause: string;
  readonly entityVar: string;
  readonly whereBody: string;
  readonly inClause?: string;
  readonly inputs?: readonly unknown[];
}): ActiveDatalogQuery {
  const parts = [`[:find ${params.findClause}`];
  if (params.inClause) {
    parts.push(`:in ${params.inClause}`);
  }
  parts.push(':where', params.whereBody, `${activeEntityWhereClauses(params.entityVar)}]`);
  return {
    _brand: 'ActiveDatalogQuery',
    scope: 'active_entities',
    query: parts.join('\n'),
    ...(params.inputs !== undefined ? { inputs: params.inputs } : {}),
  };
}

export function markSchemaCatalogQuery(query: string): ActiveDatalogQuery {
  return {
    _brand: 'ActiveDatalogQuery',
    scope: 'schema_catalog',
    query,
  };
}

export function isRecycledRecord(record: unknown): boolean {
  if (!isPlainRecord(record)) {
    return false;
  }
  if (hasDeletedAtField(record)) {
    return true;
  }
  const properties = record['properties'];
  if (isPlainRecord(properties) && hasDeletedAtField(properties)) {
    return true;
  }
  return false;
}

export function isActivePulledEntity(record: unknown): boolean {
  if (!isPlainRecord(record)) {
    return false;
  }
  if (isRecycledRecord(record)) {
    return false;
  }
  const blockPage = record[':block/page'] ?? record['block/page'] ?? record['page'];
  if (isPlainRecord(blockPage) && isRecycledRecord(blockPage)) {
    return false;
  }
  return true;
}

export function runActiveDatascriptQuery<T = unknown>(
  operation: string,
  query: ActiveDatalogQuery,
): Effect.Effect<T, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const inputs = query.inputs ?? [];
    return yield* trySdkPromise(operation, () =>
      inputs.length > 0
        ? sdk.DB.datascriptQuery<T>(query.query, ...inputs)
        : sdk.DB.datascriptQuery<T>(query.query),
    );
  });
}

export function getActivePage(
  nameOrUuid: string,
): Effect.Effect<PageEntity | null, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const page = yield* trySdkPromise('Editor.getPage', () => sdk.Editor.getPage(nameOrUuid));
    if (!page || isRecycledRecord(page)) {
      return null;
    }
    return page;
  });
}

export function getActiveProperty(
  key: string,
): Effect.Effect<BlockEntity | null, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const prop = yield* trySdkPromise('Editor.getProperty', () => sdk.Editor.getProperty(key));
    if (!prop || isRecycledRecord(prop)) {
      return null;
    }
    return prop;
  });
}

export function getActiveTag(
  identOrName: string,
): Effect.Effect<PageEntity | null, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const tag = yield* trySdkPromise('Editor.getTag', () => sdk.Editor.getTag(identOrName));
    if (!tag || isRecycledRecord(tag)) {
      return null;
    }
    return tag;
  });
}

export function getActiveAllProperties(): Effect.Effect<
  readonly PageEntity[],
  LogseqSdkError,
  LogseqSdk
> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const props = yield* trySdkPromise('Editor.getAllProperties', () =>
      sdk.Editor.getAllProperties(),
    );
    if (!Array.isArray(props)) {
      return [];
    }
    return props.filter((prop) => !isRecycledRecord(prop));
  });
}

export function getActiveAllTags(): Effect.Effect<
  readonly PageEntity[],
  LogseqSdkError,
  LogseqSdk
> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const tags = yield* trySdkPromise('Editor.getAllTags', () => sdk.Editor.getAllTags());
    if (!Array.isArray(tags)) {
      return [];
    }
    return tags.filter((tag) => !isRecycledRecord(tag));
  });
}

export function hasAnyPageTitleIncludingRecycled(
  title: string,
): Effect.Effect<boolean, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const page = yield* trySdkPromise('Editor.getPage(includingRecycled)', () =>
      sdk.Editor.getPage(title),
    );
    return page !== null && page !== undefined;
  });
}

export function findExistingUuids(
  uuids: readonly string[],
): Effect.Effect<ReadonlySet<string>, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const raw of uuids) {
      const candidate = raw.trim().toLowerCase();
      if (UUID_PATTERN.test(candidate) && !seen.has(candidate)) {
        seen.add(candidate);
        normalized.push(candidate);
      }
    }
    if (normalized.length === 0) {
      return new Set<string>();
    }

    const sdk = yield* LogseqSdk;
    if (typeof sdk.DB?.datascriptQuery !== 'function') {
      return new Set<string>();
    }

    const whereClause =
      normalized.length === 1
        ? `[?e :block/uuid #uuid "${normalized[0]}"]`
        : `(or\n${normalized.map((uuid) => `[?e :block/uuid #uuid "${uuid}"]`).join('\n')})`;
    const query: ActiveDatalogQuery = {
      _brand: 'ActiveDatalogQuery',
      scope: 'uuid_collision',
      query: `[:find ?u\n:where\n${whereClause}\n[?e :block/uuid ?u]]`,
    };
    const rows = yield* runActiveDatascriptQuery<unknown>(
      'DB.datascriptQuery(findExistingUuids)',
      query,
    );
    if (!Array.isArray(rows) || rows.length === 0) {
      return new Set<string>();
    }

    const existing = new Set<string>();
    for (const row of rows) {
      const value = Array.isArray(row) ? row[0] : row;
      const uuid = extractUuidString(value);
      if (uuid.length > 0) {
        existing.add(uuid.toLowerCase());
      }
    }
    return existing;
  });
}

export function findRecycledPageLowerTitles(
  titles: readonly string[],
): Effect.Effect<ReadonlySet<string>, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const raw of titles) {
      const candidate = raw.trim().toLowerCase();
      if (candidate.length > 0 && !seen.has(candidate)) {
        seen.add(candidate);
        normalized.push(candidate);
      }
    }
    if (normalized.length === 0) {
      return new Set<string>();
    }

    const sdk = yield* LogseqSdk;
    if (typeof sdk.DB?.datascriptQuery !== 'function') {
      return new Set<string>();
    }

    const matchClause =
      normalized.length === 1
        ? `[(= ?name ${JSON.stringify(normalized[0])})]`
        : `(or\n${normalized.map((name) => `[(= ?name ${JSON.stringify(name)})]`).join('\n')})`;
    const query: ActiveDatalogQuery = {
      _brand: 'ActiveDatalogQuery',
      scope: 'recycled_title_collision',
      query: `[:find ?name\n:where\n[?p ${RECYCLE_DELETED_AT_ATTR} _]\n[?p :block/name ?name]\n${matchClause}]`,
    };
    const rows = yield* runActiveDatascriptQuery<unknown>(
      'DB.datascriptQuery(findRecycledPageLowerTitles)',
      query,
    );
    if (!Array.isArray(rows) || rows.length === 0) {
      return new Set<string>();
    }

    const existing = new Set<string>();
    for (const row of rows) {
      const value = Array.isArray(row) ? row[0] : row;
      if (typeof value === 'string' && value.trim().length > 0) {
        existing.add(value.trim().toLowerCase());
      }
    }
    return existing;
  });
}
