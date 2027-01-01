import type { PageEntity } from '@logseq/libs/dist/LSPlugin';
import {
  CONTAINER_ROLES,
  makeContainerMapKey,
  parseAnchorKey,
} from '../domain/anchors';
import { BUILTIN_CLASS_IDENTS, INTERNAL_PROPS } from '../domain/schema-specs';
import type {
  AnchorKey,
  Cardinality,
  ContainerRole,
  GraphSchemaCatalog,
  GraphSnapshot,
  ReferencePageIdentity,
  SnapshotAnchoredPage,
  SnapshotConfigPage,
  SnapshotContainerBlock,
  SnapshotManagedBlock,
  SnapshotNodeRef,
  SnapshotPageCandidate,
  SnapshotPropertySchema,
  SnapshotTagSchema,
  SourceId,
} from '../domain/types';
import { parseSyncBaseline } from '../reconcile/multi-value-merge';
import {
  type ActiveDatalogQuery,
  buildActiveEntityQuery,
  buildActivePageQuery,
  isActivePulledEntity,
  isRecycledRecord,
  markSchemaCatalogQuery,
} from './active-graph';
import {
  decodeDateTimeValue,
  decodeJsonPropertyValue,
  extractEntityIds,
  extractStringArray,
  extractStringValue,
  formatJournalDayToIsoDate,
} from './codecs';

type RawRecord = Record<string, unknown>;

export const Q1_SCHEMA_ACTIVE_QUERY: ActiveDatalogQuery = markSchemaCatalogQuery(`[:find (pull ?e [
  :db/id
  :db/ident
  :block/uuid
  :block/title
  :block/tags
  :db/cardinality
  :db/valueType
  :logseq.property/type
  :logseq.property/built-in?
  :logseq.property/hide?
  :logseq.property/hide-empty-value
  :logseq.property/deleted-at
  {:logseq.property/classes [:db/id :db/ident]}
  {:logseq.property.class/extends [:db/id :db/ident]}
  {:logseq.property.class/properties [:db/id :db/ident]}
])
:where
(or
  [?t :db/ident ${BUILTIN_CLASS_IDENTS.property}]
  [?t :db/ident ${BUILTIN_CLASS_IDENTS.tag}])
[?e :block/tags ?t]]`);

export const Q1_SCHEMA_QUERY = Q1_SCHEMA_ACTIVE_QUERY.query;

export const Q3_ALL_PAGES_ACTIVE_QUERY: ActiveDatalogQuery = buildActivePageQuery({
  findClause:
    '(pull ?p [:db/id :block/uuid :block/title :block/journal-day :logseq.property/alias :block/parent :logseq.property/built-in? :logseq.property/deleted-at])',
  pageVar: '?p',
  whereBody: `[?t :db/ident ${BUILTIN_CLASS_IDENTS.page}]\n[?p :block/tags ?t]`,
});

export const Q3_ALL_PAGES_QUERY = Q3_ALL_PAGES_ACTIVE_QUERY.query;

export const Q4_PAGE_TAGS_ACTIVE_QUERY: ActiveDatalogQuery = buildActivePageQuery({
  findClause: '?p ?tagIdent',
  pageVar: '?p',
  whereBody: `[?t :db/ident ${BUILTIN_CLASS_IDENTS.page}]\n[?p :block/tags ?t]\n[?p :block/tags ?tag]\n[?tag :db/ident ?tagIdent]`,
});

export const Q4_PAGE_TAGS_QUERY = Q4_PAGE_TAGS_ACTIVE_QUERY.query;

export const ANCHORED_REFERENCE_INDEX_ACTIVE_QUERY: ActiveDatalogQuery = buildActivePageQuery({
  findClause: `(pull ?p [
  :db/id
  :block/uuid
  :block/title
  :block/created-at
  :logseq.property/created-at
  :logseq.property/deleted-at
  {${INTERNAL_PROPS.sourceAnchors.ident} [:db/id :block/title :block/content]}
])`,
  pageVar: '?p',
  whereBody: `[?t :db/ident ${BUILTIN_CLASS_IDENTS.page}]\n[?p :block/tags ?t]\n[?p ${INTERNAL_PROPS.sourceAnchors.ident} _]`,
});

export const ANCHORED_REFERENCE_INDEX_QUERY = ANCHORED_REFERENCE_INDEX_ACTIVE_QUERY.query;

const SAFE_DATALOG_ATTR_PATTERN = /^:[A-Za-z0-9._/+*-]+$/;

function isPlainRecord(value: unknown): value is RawRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stripLeadingColon(key: string): string {
  return key.startsWith(':') ? key.slice(1) : key;
}

function normalizeKeywordIdent(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed.startsWith(':') ? trimmed : `:${trimmed}`;
}

function readAttr(record: RawRecord | undefined, ...keys: readonly string[]): unknown {
  if (!record) {
    return undefined;
  }
  for (const key of keys) {
    if (key in record && record[key] !== undefined) {
      return record[key];
    }
    const bare = stripLeadingColon(key);
    if (bare !== key && bare in record && record[bare] !== undefined) {
      return record[bare];
    }
    const prefixed = key.startsWith(':') ? key : `:${key}`;
    if (prefixed !== key && prefixed in record && record[prefixed] !== undefined) {
      return record[prefixed];
    }
  }
  return undefined;
}

function readEntityId(record: RawRecord | undefined): number | null {
  const raw = readAttr(record, ':db/id', 'id');
  return typeof raw === 'number' && Number.isInteger(raw) ? raw : null;
}

function readUuid(record: RawRecord | undefined): string {
  const raw = readAttr(record, ':block/uuid', 'uuid');
  if (typeof raw === 'string') {
    return raw;
  }
  if (isPlainRecord(raw)) {
    const nested = raw['$uuid$'] ?? raw['uuid'];
    if (typeof nested === 'string') {
      return nested;
    }
  }
  return '';
}

function readString(record: RawRecord | undefined, ...keys: readonly string[]): string | null {
  const raw = readAttr(record, ...keys);
  return typeof raw === 'string' ? raw : null;
}

function readOptionalNumber(
  record: RawRecord | undefined,
  ...keys: readonly string[]
): number | undefined {
  const raw = readAttr(record, ...keys);
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

function readOptionalBoolean(
  record: RawRecord | undefined,
  ...keys: readonly string[]
): boolean | undefined {
  const raw = readAttr(record, ...keys);
  return typeof raw === 'boolean' ? raw : undefined;
}

function normalizePropType(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return 'default';
  }
  const trimmed = raw.trim();
  return trimmed.startsWith(':') ? trimmed.slice(1) : trimmed;
}

function normalizeCardinality(raw: unknown): Cardinality {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (
      trimmed === ':db.cardinality/many' ||
      trimmed === 'db.cardinality/many' ||
      trimmed === 'many'
    ) {
      return 'many';
    }
  }
  return 'one';
}

function resolveRefIdents(
  raw: unknown,
  identByEntityId: ReadonlyMap<number, string>,
): readonly string[] {
  if (raw === null || raw === undefined) {
    return [];
  }
  const items = Array.isArray(raw) ? raw : [raw];
  const seen = new Set<string>();
  const result: string[] = [];

  for (const item of items) {
    let ident: string | null = null;
    if (typeof item === 'string') {
      ident = normalizeKeywordIdent(item);
    } else if (typeof item === 'number' && Number.isInteger(item)) {
      ident = identByEntityId.get(item) ?? null;
    } else if (isPlainRecord(item)) {
      const directIdent = readAttr(item, ':db/ident', ':block/ident', 'ident');
      if (typeof directIdent === 'string') {
        ident = normalizeKeywordIdent(directIdent);
      } else {
        const id = readEntityId(item);
        if (id !== null) {
          ident = identByEntityId.get(id) ?? null;
        }
      }
    }
    if (ident !== null && !seen.has(ident)) {
      seen.add(ident);
      result.push(ident);
    }
  }

  return result;
}

function extractPulledRows(rows: unknown): RawRecord[] {
  if (!Array.isArray(rows)) {
    return [];
  }
  const result: RawRecord[] = [];
  for (const row of rows) {
    if (Array.isArray(row) && isPlainRecord(row[0])) {
      result.push(row[0]);
    } else if (isPlainRecord(row)) {
      result.push(row);
    }
  }
  return result;
}

function compareEntityPriority(
  a: { readonly createdAt?: number; readonly entityId: number },
  b: { readonly createdAt?: number; readonly entityId: number },
): number {
  const aCreated = a.createdAt ?? Number.POSITIVE_INFINITY;
  const bCreated = b.createdAt ?? Number.POSITIVE_INFINITY;
  if (aCreated !== bCreated) {
    return aCreated - bCreated;
  }
  return a.entityId - b.entityId;
}

function collectEntitiesByKey<K, T extends { readonly entityId: number }>(
  sortedEntities: readonly T[],
  getKeys: (entity: T) => readonly K[],
): {
  readonly firstByKey: Map<K, T>;
  readonly duplicatesByKey: Map<K, readonly T[]>;
} {
  const firstByKey = new Map<K, T>();
  const allByKey = new Map<K, T[]>();
  const seenEntityIdsByKey = new Map<K, Set<number>>();

  for (const entity of sortedEntities) {
    for (const key of getKeys(entity)) {
      if (!firstByKey.has(key)) {
        firstByKey.set(key, entity);
      }
      let seen = seenEntityIdsByKey.get(key);
      if (!seen) {
        seen = new Set<number>();
        seenEntityIdsByKey.set(key, seen);
      }
      if (seen.has(entity.entityId)) {
        continue;
      }
      seen.add(entity.entityId);
      let list = allByKey.get(key);
      if (!list) {
        list = [];
        allByKey.set(key, list);
      }
      list.push(entity);
    }
  }

  const duplicatesByKey = new Map<K, readonly T[]>();
  for (const [key, list] of allByKey.entries()) {
    if (list.length >= 2) {
      duplicatesByKey.set(key, list);
    }
  }

  return {
    firstByKey,
    duplicatesByKey,
  };
}

function isTextRefProperty(ident: string, schema: GraphSchemaCatalog): boolean {
  const prop = schema.propertiesByIdent.get(ident);
  if (!prop) {
    return false;
  }
  if (
    prop.type === 'node' ||
    prop.type === 'date' ||
    prop.type === 'datetime' ||
    prop.type === 'json'
  ) {
    return false;
  }
  return prop.valueType === ':db.type/ref';
}

export function formatPullAttr(ident: string, schema: GraphSchemaCatalog): string {
  const prop = schema.propertiesByIdent.get(ident);
  if (prop?.type === 'node') {
    return `{${ident} [:db/id :block/uuid :logseq.property/deleted-at]}`;
  }
  if (isTextRefProperty(ident, schema)) {
    return `{${ident} [:db/id :block/title :block/content]}`;
  }
  return ident;
}

export function buildManagedEntitiesActiveQuery(
  activePropIdents: readonly string[],
  schema: GraphSchemaCatalog,
): ActiveDatalogQuery {
  const baseAttrs: string[] = [
    ':db/id',
    ':block/uuid',
    ':block/title',
    ':block/created-at',
    ':logseq.property/created-at',
    ':logseq.property/deleted-at',
    '{:block/page [:db/id :logseq.property/deleted-at]}',
    ':block/parent',
    ':block/tags',
  ];
  const propIdents: string[] = [
    INTERNAL_PROPS.config.ident,
    INTERNAL_PROPS.sourceAnchors.ident,
    INTERNAL_PROPS.containerRole.ident,
    INTERNAL_PROPS.syncFingerprint.ident,
    INTERNAL_PROPS.syncBaseline.ident,
  ];
  const seen = new Set<string>([...baseAttrs, ':block/page', ...propIdents]);
  for (const rawIdent of activePropIdents) {
    const normalized = normalizeKeywordIdent(rawIdent);
    if (
      normalized !== null &&
      SAFE_DATALOG_ATTR_PATTERN.test(normalized) &&
      !seen.has(normalized)
    ) {
      seen.add(normalized);
      propIdents.push(normalized);
    }
  }

  const pullSpec = [
    ...baseAttrs,
    ...propIdents.map((ident) => formatPullAttr(ident, schema)),
  ];

  return buildActiveEntityQuery({
    findClause: `(pull ?e [${pullSpec.join(' ')}])`,
    entityVar: '?e',
    whereBody: `(or
  [?e ${INTERNAL_PROPS.config.ident} _]
  [?e ${INTERNAL_PROPS.sourceAnchors.ident} _]
  [?e ${INTERNAL_PROPS.containerRole.ident} _])`,
  });
}

export function buildManagedEntitiesQuery(
  activePropIdents: readonly string[],
  schema: GraphSchemaCatalog,
): string {
  return buildManagedEntitiesActiveQuery(activePropIdents, schema).query;
}

function expandAncestorTags(
  directTagIdents: readonly string[],
  tagsByIdent: ReadonlyMap<string, SnapshotTagSchema>,
): ReadonlySet<string> {
  const effective = new Set<string>();
  const queue: string[] = [];

  for (const ident of directTagIdents) {
    if (!effective.has(ident)) {
      effective.add(ident);
      queue.push(ident);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (current === undefined) {
      continue;
    }
    const tagSchema = tagsByIdent.get(current);
    if (!tagSchema) {
      continue;
    }
    for (const parentIdent of tagSchema.extendsIdents) {
      if (!effective.has(parentIdent)) {
        effective.add(parentIdent);
        queue.push(parentIdent);
      }
    }
  }

  return effective;
}

function parseContainerRole(raw: unknown): ContainerRole | null {
  const extracted = extractStringValue(raw);
  if (extracted === CONTAINER_ROLES.documentNotes || extracted === CONTAINER_ROLES.highlights) {
    return extracted;
  }
  return null;
}

function parseValidAnchors(raw: unknown): readonly AnchorKey[] {
  const strings = extractStringArray(raw);
  const anchors: AnchorKey[] = [];
  for (const item of strings) {
    if (parseAnchorKey(item) !== null) {
      anchors.push(item as AnchorKey);
    }
  }
  return anchors;
}

function decodeNodePropRefs(raw: unknown): readonly number[] | readonly SnapshotNodeRef[] {
  if (raw === null || raw === undefined) {
    return [];
  }
  const items = Array.isArray(raw) ? raw : [raw];
  const seen = new Set<number>();
  const refs: SnapshotNodeRef[] = [];
  let hasAnyUuid = false;

  for (const item of items) {
    if (isPlainRecord(item) && isRecycledRecord(item)) {
      continue;
    }
    let entityId: number | null = null;
    let uuid: string | null = null;
    if (typeof item === 'number' && Number.isInteger(item)) {
      entityId = item;
    } else if (isPlainRecord(item)) {
      entityId = readEntityId(item);
      const rawUuid = readUuid(item);
      if (rawUuid.length > 0) {
        uuid = rawUuid;
        hasAnyUuid = true;
      }
    }
    if (entityId !== null && !seen.has(entityId)) {
      seen.add(entityId);
      refs.push({ entityId, uuid });
    }
  }

  if (!hasAnyUuid) {
    return refs.map((ref) => ref.entityId);
  }
  return refs;
}

function decodePublicPropValue(
  raw: unknown,
  propSchema: SnapshotPropertySchema | undefined,
  journalIsoDateByEntityId: ReadonlyMap<number, string>,
): unknown {
  const type = propSchema?.type ?? 'default';
  if (type === 'date') {
    const refIds = extractEntityIds(raw);
    const firstId = refIds[0];
    if (firstId !== undefined) {
      const isoDate = journalIsoDateByEntityId.get(firstId);
      if (isoDate !== undefined) {
        return isoDate;
      }
    }
    if (typeof raw === 'string') {
      return raw;
    }
    return raw;
  }
  if (type === 'datetime') {
    const decoded = decodeDateTimeValue(raw);
    return decoded !== null ? decoded : raw;
  }
  if (type === 'node') {
    return decodeNodePropRefs(raw);
  }
  if (type === 'json') {
    const decoded = decodeJsonPropertyValue(raw);
    return decoded !== null ? decoded : raw;
  }
  if (propSchema?.cardinality === 'many') {
    return extractStringArray(raw);
  }
  const textValue = extractStringValue(raw);
  return textValue !== null ? textValue : raw;
}

export function extractPublicProps(
  record: RawRecord,
  activePropIdents: readonly string[],
  schema: GraphSchemaCatalog,
  journalIsoDateByEntityId: ReadonlyMap<number, string>,
): ReadonlyMap<string, unknown> {
  const publicProps = new Map<string, unknown>();
  for (const rawIdent of activePropIdents) {
    const ident = normalizeKeywordIdent(rawIdent);
    if (ident === null) {
      continue;
    }
    const rawValue = readAttr(record, ident);
    if (rawValue === undefined || rawValue === null) {
      continue;
    }
    const propSchema = schema.propertiesByIdent.get(ident);
    publicProps.set(
      ident,
      decodePublicPropValue(rawValue, propSchema, journalIsoDateByEntityId),
    );
  }
  return publicProps;
}

function extractAliases(
  rawAlias: unknown,
  titleByPageId: ReadonlyMap<number, string>,
): readonly string[] {
  if (rawAlias === null || rawAlias === undefined) {
    return [];
  }
  const items = Array.isArray(rawAlias) ? rawAlias : [rawAlias];
  const seen = new Set<string>();
  const aliases: string[] = [];

  for (const item of items) {
    let resolved: string | null = null;
    if (typeof item === 'string') {
      const trimmed = item.trim();
      resolved = trimmed.length > 0 ? trimmed : null;
    } else if (typeof item === 'number' && Number.isInteger(item)) {
      resolved = titleByPageId.get(item) ?? null;
    } else if (isPlainRecord(item)) {
      const title = readString(item, ':block/title', 'title');
      if (title && title.trim().length > 0) {
        resolved = title.trim();
      } else {
        const id = readEntityId(item);
        if (id !== null) {
          resolved = titleByPageId.get(id) ?? null;
        }
      }
    }
    if (resolved !== null && !seen.has(resolved)) {
      seen.add(resolved);
      aliases.push(resolved);
    }
  }

  return aliases;
}

function collectEntityIdentHints(
  items: readonly PageEntity[] | null | undefined,
  identByEntityId: Map<number, string>,
): void {
  if (!items) {
    return;
  }
  for (const item of items) {
    const ident = normalizeKeywordIdent(item.ident);
    if (ident !== null && typeof item.id === 'number' && Number.isInteger(item.id)) {
      identByEntityId.set(item.id, ident);
    }
  }
}

export function parseSchemaCatalog(
  rawAllProps: readonly PageEntity[] | null | undefined,
  rawAllTags: readonly PageEntity[] | null | undefined,
  rawQ1: unknown,
): GraphSchemaCatalog {
  const allProps = rawAllProps ?? [];
  const allTags = rawAllTags ?? [];
  const pulledRows = extractPulledRows(rawQ1);

  const identByEntityId = new Map<number, string>();
  const pulledByEntityId = new Map<number, RawRecord>();
  const pulledByIdent = new Map<string, RawRecord>();
  const recycledEntityIds = new Set<number>();
  const recycledIdents = new Set<string>();

  collectEntityIdentHints(allProps, identByEntityId);
  collectEntityIdentHints(allTags, identByEntityId);

  for (const row of pulledRows) {
    const id = readEntityId(row);
    const ident = normalizeKeywordIdent(readAttr(row, ':db/ident', ':block/ident', 'ident'));
    if (isRecycledRecord(row)) {
      if (id !== null) {
        recycledEntityIds.add(id);
      }
      if (ident !== null) {
        recycledIdents.add(ident);
      }
      continue;
    }
    if (id !== null) {
      pulledByEntityId.set(id, row);
      if (ident !== null) {
        identByEntityId.set(id, ident);
      }
    }
    if (ident !== null) {
      pulledByIdent.set(ident, row);
    }
    for (const refKey of [
      ':logseq.property/classes',
      ':logseq.property.class/extends',
      ':logseq.property.class/properties',
    ]) {
      const refs = readAttr(row, refKey);
      const list = Array.isArray(refs) ? refs : refs !== undefined ? [refs] : [];
      for (const ref of list) {
        if (isPlainRecord(ref)) {
          const refId = readEntityId(ref);
          const refIdent = normalizeKeywordIdent(
            readAttr(ref, ':db/ident', ':block/ident', 'ident'),
          );
          if (refId !== null && refIdent !== null) {
            identByEntityId.set(refId, refIdent);
          }
        }
      }
    }
  }

  const propertiesByIdent = new Map<string, SnapshotPropertySchema>();
  const propEntityIdsSeen = new Set<number>();

  const registerProperty = (base: PageEntity | undefined, pulled: RawRecord | undefined): void => {
    const baseRecord = base as RawRecord | undefined;
    const ident = normalizeKeywordIdent(
      base?.ident ?? readAttr(pulled, ':db/ident', ':block/ident', 'ident'),
    );
    if (ident === null) {
      return;
    }
    const entityId =
      (typeof base?.id === 'number' ? base.id : null) ?? readEntityId(pulled) ?? 0;
    const uuid =
      (typeof base?.uuid === 'string' && base.uuid.length > 0 ? base.uuid : '') ||
      readUuid(pulled);
    const title =
      (typeof base?.title === 'string' && base.title.length > 0 ? base.title : null) ??
      readString(pulled, ':block/title', 'title') ??
      (typeof base?.name === 'string' && base.name.length > 0 ? base.name : null) ??
      ident;
    const type = normalizePropType(
      readAttr(baseRecord, ':logseq.property/type') ??
        readAttr(pulled, ':logseq.property/type', 'type'),
    );
    const cardinality = normalizeCardinality(
      readAttr(baseRecord, 'cardinality', ':db/cardinality') ??
        readAttr(pulled, ':db/cardinality', 'cardinality'),
    );
    const valueType = normalizeKeywordIdent(
      readAttr(baseRecord, 'valueType', ':db/valueType', 'value-type') ??
        readAttr(pulled, ':db/valueType', 'valueType', 'value-type'),
    );
    const builtIn =
      readOptionalBoolean(pulled, ':logseq.property/built-in?', 'built-in?') ??
      readOptionalBoolean(baseRecord, ':logseq.property/built-in?', 'built-in?');
    const hide =
      readOptionalBoolean(baseRecord, ':logseq.property/hide?') ??
      readOptionalBoolean(pulled, ':logseq.property/hide?', 'hide');
    const hideEmptyValue =
      readOptionalBoolean(pulled, ':logseq.property/hide-empty-value', 'hide-empty-value') ??
      readOptionalBoolean(baseRecord, ':logseq.property/hide-empty-value', 'hide-empty-value');
    const rawClasses =
      readAttr(pulled, ':logseq.property/classes', 'classes') ??
      readAttr(baseRecord, ':logseq.property/classes');
    const classes = resolveRefIdents(rawClasses, identByEntityId);

    propertiesByIdent.set(ident, {
      entityId,
      uuid,
      ident,
      title,
      type,
      cardinality,
      ...(valueType !== null ? { valueType } : {}),
      ...(builtIn !== undefined ? { builtIn } : {}),
      ...(hide !== undefined ? { hide } : {}),
      ...(hideEmptyValue !== undefined ? { hideEmptyValue } : {}),
      classes,
    });
    if (entityId > 0) {
      propEntityIdsSeen.add(entityId);
    }
  };

  for (const prop of allProps) {
    const ident = normalizeKeywordIdent(prop.ident);
    if (
      isRecycledRecord(prop) ||
      recycledEntityIds.has(prop.id) ||
      (ident !== null && recycledIdents.has(ident))
    ) {
      continue;
    }
    const pulled =
      pulledByEntityId.get(prop.id) ?? (ident !== null ? pulledByIdent.get(ident) : undefined);
    registerProperty(prop, pulled);
  }

  const tagsByIdent = new Map<string, SnapshotTagSchema>();
  const tagEntityIdsSeen = new Set<number>();

  const registerTag = (base: PageEntity | undefined, pulled: RawRecord | undefined): void => {
    const baseRecord = base as RawRecord | undefined;
    const ident = normalizeKeywordIdent(
      base?.ident ?? readAttr(pulled, ':db/ident', ':block/ident', 'ident'),
    );
    if (ident === null) {
      return;
    }
    const entityId =
      (typeof base?.id === 'number' ? base.id : null) ?? readEntityId(pulled) ?? 0;
    const uuid =
      (typeof base?.uuid === 'string' && base.uuid.length > 0 ? base.uuid : '') ||
      readUuid(pulled);
    const title =
      (typeof base?.title === 'string' && base.title.length > 0 ? base.title : null) ??
      readString(pulled, ':block/title', 'title') ??
      (typeof base?.name === 'string' && base.name.length > 0 ? base.name : null) ??
      ident;
    const builtIn =
      readOptionalBoolean(pulled, ':logseq.property/built-in?', 'built-in?') ??
      readOptionalBoolean(baseRecord, ':logseq.property/built-in?', 'built-in?');
    const rawExtends =
      readAttr(pulled, ':logseq.property.class/extends') ??
      readAttr(baseRecord, ':logseq.property.class/extends');
    const rawProps =
      readAttr(pulled, ':logseq.property.class/properties') ??
      readAttr(baseRecord, ':logseq.property.class/properties');

    tagsByIdent.set(ident, {
      entityId,
      uuid,
      ident,
      title,
      ...(builtIn !== undefined ? { builtIn } : {}),
      extendsIdents: resolveRefIdents(rawExtends, identByEntityId),
      propertyIdents: resolveRefIdents(rawProps, identByEntityId),
    });
    if (entityId > 0) {
      tagEntityIdsSeen.add(entityId);
    }
  };

  for (const tag of allTags) {
    const ident = normalizeKeywordIdent(tag.ident);
    if (
      isRecycledRecord(tag) ||
      recycledEntityIds.has(tag.id) ||
      (ident !== null && recycledIdents.has(ident))
    ) {
      continue;
    }
    const pulled =
      pulledByEntityId.get(tag.id) ?? (ident !== null ? pulledByIdent.get(ident) : undefined);
    registerTag(tag, pulled);
  }

  for (const row of pulledRows) {
    if (isRecycledRecord(row)) {
      continue;
    }
    const id = readEntityId(row);
    const ident = normalizeKeywordIdent(readAttr(row, ':db/ident', ':block/ident', 'ident'));
    if (ident === null) {
      continue;
    }
    const rowTagIdents = resolveRefIdents(readAttr(row, ':block/tags', 'tags'), identByEntityId);
    if (
      rowTagIdents.includes(BUILTIN_CLASS_IDENTS.property) &&
      !propertiesByIdent.has(ident) &&
      (id === null || !propEntityIdsSeen.has(id))
    ) {
      registerProperty(undefined, row);
    }
    if (
      rowTagIdents.includes(BUILTIN_CLASS_IDENTS.tag) &&
      !tagsByIdent.has(ident) &&
      (id === null || !tagEntityIdsSeen.has(id))
    ) {
      registerTag(undefined, row);
    }
  }

  return {
    propertiesByIdent,
    tagsByIdent,
  };
}

export function parseGraphSnapshot(
  schema: GraphSchemaCatalog,
  activePropIdents: readonly string[],
  rawQ2: unknown,
  rawQ3: unknown,
  rawQ4: unknown,
): GraphSnapshot {
  const tagIdentByEntityId = new Map<number, string>();
  for (const tag of schema.tagsByIdent.values()) {
    if (tag.entityId > 0) {
      tagIdentByEntityId.set(tag.entityId, tag.ident);
    }
  }

  const pageRows = extractPulledRows(rawQ3);
  const journalIsoDateByEntityId = new Map<number, string>();
  const titleByPageId = new Map<number, string>();
  const pageEntityIdSet = new Set<number>();

  interface RawPageInfo {
    readonly entityId: number;
    readonly uuid: string;
    readonly leafTitle: string;
    readonly parentId: number | undefined;
    readonly builtIn: boolean;
    readonly rawAlias: unknown;
  }

  const rawPages: RawPageInfo[] = [];
  const rawPageById = new Map<number, RawPageInfo>();
  for (const row of pageRows) {
    if (isRecycledRecord(row)) {
      continue;
    }
    const entityId = readEntityId(row);
    if (entityId === null) {
      continue;
    }
    const uuid = readUuid(row);
    const leafTitle = readString(row, ':block/title', 'title') ?? '';
    const parentId = extractEntityIds(readAttr(row, ':block/parent', 'parent'))[0];
    const builtIn =
      readOptionalBoolean(row, ':logseq.property/built-in?', 'built-in?', 'builtIn') === true;
    const journalDay = readOptionalNumber(row, ':block/journal-day', 'journal-day', 'journalDay');
    if (journalDay !== undefined) {
      const isoDate = formatJournalDayToIsoDate(journalDay);
      if (isoDate !== null) {
        journalIsoDateByEntityId.set(entityId, isoDate);
      }
    }
    pageEntityIdSet.add(entityId);
    const info: RawPageInfo = {
      entityId,
      uuid,
      leafTitle,
      parentId,
      builtIn,
      rawAlias: readAttr(row, ':logseq.property/alias', 'alias'),
    };
    rawPages.push(info);
    rawPageById.set(entityId, info);
  }

  const resolveCanonicalPageTitle = (page: RawPageInfo): string => {
    if (page.builtIn || page.parentId === undefined) {
      return page.leafTitle;
    }
    const segments: string[] = [page.leafTitle];
    const visited = new Set<number>([page.entityId]);
    let currentParentId: number | undefined = page.parentId;
    while (currentParentId !== undefined && !visited.has(currentParentId)) {
      visited.add(currentParentId);
      const parent = rawPageById.get(currentParentId);
      if (!parent || parent.builtIn) {
        break;
      }
      if (parent.leafTitle.length > 0) {
        segments.push(parent.leafTitle);
      }
      currentParentId = parent.parentId;
    }
    segments.reverse();
    return segments.join('/');
  };

  for (const rawPage of rawPages) {
    titleByPageId.set(rawPage.entityId, resolveCanonicalPageTitle(rawPage));
  }

  const pageTagsByEntityId = new Map<number, string[]>();
  if (Array.isArray(rawQ4)) {
    for (const row of rawQ4) {
      if (!Array.isArray(row) || row.length < 2) {
        continue;
      }
      const pageId = typeof row[0] === 'number' && Number.isInteger(row[0]) ? row[0] : null;
      const tagIdent = normalizeKeywordIdent(row[1]);
      if (pageId === null || tagIdent === null) {
        continue;
      }
      let list = pageTagsByEntityId.get(pageId);
      if (!list) {
        list = [];
        pageTagsByEntityId.set(pageId, list);
      }
      if (!list.includes(tagIdent)) {
        list.push(tagIdent);
      }
    }
  }

  rawPages.sort((a, b) => a.entityId - b.entityId);

  const allPages: SnapshotPageCandidate[] = [];
  const pagesByLowerTitle = new Map<string, SnapshotPageCandidate[]>();
  const pagesByLowerAlias = new Map<string, SnapshotPageCandidate[]>();

  for (const rawPage of rawPages) {
    const canonicalTitle = titleByPageId.get(rawPage.entityId) ?? rawPage.leafTitle;
    const aliases = extractAliases(rawPage.rawAlias, titleByPageId);
    const tagIdents = pageTagsByEntityId.get(rawPage.entityId) ?? [BUILTIN_CLASS_IDENTS.page];
    const effectiveTagIdents = expandAncestorTags(tagIdents, schema.tagsByIdent);
    const candidate: SnapshotPageCandidate = {
      entityId: rawPage.entityId,
      uuid: rawPage.uuid,
      title: canonicalTitle,
      aliases,
      tagIdents,
      effectiveTagIdents,
    };
    allPages.push(candidate);

    const lowerTitle = canonicalTitle.trim().toLowerCase();
    if (lowerTitle.length > 0) {
      let byTitle = pagesByLowerTitle.get(lowerTitle);
      if (!byTitle) {
        byTitle = [];
        pagesByLowerTitle.set(lowerTitle, byTitle);
      }
      byTitle.push(candidate);
    }

    const seenLowerAliases = new Set<string>();
    for (const alias of aliases) {
      const lowerAlias = alias.trim().toLowerCase();
      if (lowerAlias.length === 0 || seenLowerAliases.has(lowerAlias)) {
        continue;
      }
      seenLowerAliases.add(lowerAlias);
      let byAlias = pagesByLowerAlias.get(lowerAlias);
      if (!byAlias) {
        byAlias = [];
        pagesByLowerAlias.set(lowerAlias, byAlias);
      }
      byAlias.push(candidate);
    }
  }

  const managedRows = extractPulledRows(rawQ2);

  interface ConfigPageCandidate {
    readonly entityId: number;
    readonly uuid: string;
    readonly title: string;
    readonly createdAt?: number;
    readonly rawConfig: unknown;
  }

  const configCandidates: ConfigPageCandidate[] = [];
  const anchoredPageCandidates: SnapshotAnchoredPage[] = [];
  const managedBlockCandidates: SnapshotManagedBlock[] = [];
  const containerCandidates: SnapshotContainerBlock[] = [];

  for (const row of managedRows) {
    if (!isActivePulledEntity(row)) {
      continue;
    }
    const rawBlockPage = readAttr(row, ':block/page', 'page');
    const entityId = readEntityId(row);
    if (entityId === null) {
      continue;
    }
    const uuid = readUuid(row);
    const title = readString(row, ':block/title', 'title') ?? '';
    const createdAt = readOptionalNumber(
      row,
      ':logseq.property/created-at',
      ':block/created-at',
      'created-at',
      'createdAt',
    );
    const pageRefId = extractEntityIds(rawBlockPage)[0];
    const parentRefId = extractEntityIds(readAttr(row, ':block/parent', 'parent'))[0];
    const directRowTags = resolveRefIdents(readAttr(row, ':block/tags', 'tags'), tagIdentByEntityId);
    const q4PageTags = pageTagsByEntityId.get(entityId) ?? [];
    const tagIdents =
      q4PageTags.length === 0
        ? directRowTags
        : directRowTags.length === 0
          ? q4PageTags
          : Array.from(new Set([...directRowTags, ...q4PageTags]));

    const rawConfig = readAttr(row, INTERNAL_PROPS.config.ident);
    if (rawConfig !== undefined && rawConfig !== null) {
      configCandidates.push({
        entityId,
        uuid,
        title,
        ...(createdAt !== undefined ? { createdAt } : {}),
        rawConfig: decodeJsonPropertyValue(rawConfig) ?? rawConfig,
      });
    }

    const containerRole = parseContainerRole(readAttr(row, INTERNAL_PROPS.containerRole.ident));
    if (containerRole !== null && pageRefId !== undefined) {
      containerCandidates.push({
        entityId,
        uuid,
        pageEntityId: pageRefId,
        parentEntityId: parentRefId ?? pageRefId,
        role: containerRole,
        title,
        ...(createdAt !== undefined ? { createdAt } : {}),
      });
    }

    const sourceAnchors = parseValidAnchors(readAttr(row, INTERNAL_PROPS.sourceAnchors.ident));
    if (sourceAnchors.length > 0) {
      const syncFingerprint = extractStringValue(
        readAttr(row, INTERNAL_PROPS.syncFingerprint.ident),
      );
      const syncBaseline = parseSyncBaseline(readAttr(row, INTERNAL_PROPS.syncBaseline.ident));
      const publicProps = extractPublicProps(
        row,
        activePropIdents,
        schema,
        journalIsoDateByEntityId,
      );
      const isPage =
        pageEntityIdSet.has(entityId) ||
        tagIdents.includes(BUILTIN_CLASS_IDENTS.page) ||
        (pageRefId === undefined && parentRefId === undefined) ||
        pageRefId === entityId;

      if (isPage) {
        anchoredPageCandidates.push({
          entityId,
          uuid,
          title,
          ...(createdAt !== undefined ? { createdAt } : {}),
          sourceAnchors,
          tagIdents,
          syncFingerprint,
          syncBaseline,
          publicProps,
        });
      } else if (pageRefId !== undefined) {
        managedBlockCandidates.push({
          entityId,
          uuid,
          pageEntityId: pageRefId,
          parentEntityId: parentRefId ?? pageRefId,
          title,
          ...(createdAt !== undefined ? { createdAt } : {}),
          sourceAnchors,
          tagIdents,
          syncFingerprint,
          syncBaseline,
          publicProps,
        });
      }
    }
  }

  configCandidates.sort(compareEntityPriority);
  const firstConfig = configCandidates[0];
  const configPage: SnapshotConfigPage | null = firstConfig
    ? {
        entityId: firstConfig.entityId,
        uuid: firstConfig.uuid,
        title: firstConfig.title,
        rawConfig: firstConfig.rawConfig,
      }
    : null;

  anchoredPageCandidates.sort(compareEntityPriority);
  const {
    firstByKey: pagesBySourceAnchor,
    duplicatesByKey: duplicatePagesByAnchor,
  } = collectEntitiesByKey(anchoredPageCandidates, (page) => page.sourceAnchors);

  managedBlockCandidates.sort(compareEntityPriority);
  const {
    firstByKey: managedBlocksBySourceAnchor,
    duplicatesByKey: duplicateBlocksByAnchor,
  } = collectEntitiesByKey(managedBlockCandidates, (block) => block.sourceAnchors);

  containerCandidates.sort(compareEntityPriority);
  const {
    firstByKey: containersByPageAndRole,
    duplicatesByKey: duplicateContainersByPageAndRole,
  } = collectEntitiesByKey(containerCandidates, (container) => [
    makeContainerMapKey(container.pageEntityId, container.role),
  ]);

  return {
    schema,
    configPage,
    pagesBySourceAnchor,
    managedBlocksBySourceAnchor,
    containersByPageAndRole,
    duplicatePagesByAnchor,
    duplicateBlocksByAnchor,
    duplicateContainersByPageAndRole,
    allPages,
    pagesByLowerTitle,
    pagesByLowerAlias,
  };
}

export function parseAnchoredReferenceIndex(
  rawRows: unknown,
  sourceId: SourceId = 'readwise-reader',
): ReadonlyMap<string, ReferencePageIdentity> {
  const pulledRows = extractPulledRows(rawRows);

  interface AnchoredIndexCandidate {
    readonly entityId: number;
    readonly uuid: string;
    readonly title: string;
    readonly createdAt?: number;
    readonly remoteDocIds: readonly string[];
  }

  const candidates: AnchoredIndexCandidate[] = [];
  for (const row of pulledRows) {
    if (isRecycledRecord(row)) {
      continue;
    }
    const entityId = readEntityId(row);
    const uuid = readUuid(row);
    if (entityId === null || uuid.length === 0) {
      continue;
    }
    const anchors = parseValidAnchors(readAttr(row, INTERNAL_PROPS.sourceAnchors.ident));
    const remoteDocIds: string[] = [];
    for (const anchor of anchors) {
      const parsed = parseAnchorKey(anchor);
      if (parsed !== null && parsed.source === sourceId && parsed.kind === 'doc') {
        remoteDocIds.push(parsed.remoteId);
      }
    }
    if (remoteDocIds.length === 0) {
      continue;
    }
    const title = readString(row, ':block/title', 'title') ?? '';
    const createdAt = readOptionalNumber(
      row,
      ':logseq.property/created-at',
      ':block/created-at',
      'created-at',
      'createdAt',
    );
    candidates.push({
      entityId,
      uuid,
      title,
      ...(createdAt !== undefined ? { createdAt } : {}),
      remoteDocIds,
    });
  }

  candidates.sort(compareEntityPriority);
  const index = new Map<string, ReferencePageIdentity>();
  for (const candidate of candidates) {
    const identity: ReferencePageIdentity = {
      entityId: candidate.entityId,
      uuid: candidate.uuid,
      title: candidate.title,
    };
    for (const remoteDocId of candidate.remoteDocIds) {
      if (!index.has(remoteDocId)) {
        index.set(remoteDocId, identity);
      }
    }
  }

  return index;
}
