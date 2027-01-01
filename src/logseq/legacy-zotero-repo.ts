import * as Effect from 'effect/Effect';
import { redactError } from '../dev/redact';
import { parseAnchorKey } from '../domain/anchors';
import { BUILTIN_CLASS_IDENTS, INTERNAL_PROPS } from '../domain/schema-specs';
import type { AnchorKey, GraphSchemaCatalog } from '../domain/types';
import type {
  LegacyRawReferenceEdge,
  LegacySchemaAuditResult,
  LegacySchemaCleanupFailure,
  LegacySchemaCleanupMode,
  LegacySchemaEntityInfo,
} from '../migration/legacy-schema-audit';
import type {
  LegacyChildBlockResidue,
  LegacyLocatorRawValues,
  LegacyZoteroCandidatePage,
} from '../migration/legacy-zotero-domain';
import {
  LEGACY_LOCATOR_PROP_IDENTS,
  LEGACY_LOCATOR_PROP_IDENT_LIST,
  LEGACY_LOCATOR_PROP_IDENT_SET,
  isLegacyZoteroPropIdent,
  isLegacyZoteroTagIdent,
  isProtectedLegacyProp,
  isProtectedLegacyTag,
  normalizeLegacySchemaIdent,
  type ProtectedLegacySchemaSet,
} from '../migration/protected-legacy-schema';
import { parseSyncBaseline } from '../reconcile/multi-value-merge';
import {
  buildActiveEntityQuery,
  buildActivePageQuery,
  isActivePulledEntity,
  markSchemaCatalogQuery,
  runActiveDatascriptQuery,
} from './active-graph';
import { extractEntityIds, extractStringArray, extractStringValue } from './codecs';
import { LogseqSdk, type LogseqSdkError, trySdkPromise } from './logseq-sdk';
import { extractPublicProps, formatPullAttr } from './snapshot-parser';

type RawRecord = Record<string, unknown>;

const SAFE_DATALOG_ATTR_PATTERN = /^:[A-Za-z0-9._/+*-]+$/;

function isPlainRecord(value: unknown): value is RawRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stripLeadingColon(key: string): string {
  return key.startsWith(':') ? key.slice(1) : key;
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

function hasAttrValue(record: RawRecord, ident: string): boolean {
  const raw = readAttr(record, ident);
  if (raw === undefined || raw === null) {
    return false;
  }
  if (Array.isArray(raw)) {
    return raw.length > 0;
  }
  return true;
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

function resolveTagIdents(
  raw: unknown,
  tagIdentByEntityId: ReadonlyMap<number, string>,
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
      const normalized = normalizeLegacySchemaIdent(item);
      ident = normalized.length > 0 ? normalized : null;
    } else if (typeof item === 'number' && Number.isInteger(item)) {
      ident = tagIdentByEntityId.get(item) ?? null;
    } else if (isPlainRecord(item)) {
      const directIdent = readAttr(item, ':db/ident', ':block/ident', 'ident');
      if (typeof directIdent === 'string') {
        const normalized = normalizeLegacySchemaIdent(directIdent);
        ident = normalized.length > 0 ? normalized : null;
      } else {
        const id = readEntityId(item);
        if (id !== null) {
          ident = tagIdentByEntityId.get(id) ?? null;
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

function formatOrClauses(clauses: readonly string[]): string {
  if (clauses.length === 1) {
    return clauses[0]!;
  }
  return `(or\n  ${clauses.join('\n  ')})`;
}

export function loadLegacyMigrationCandidates(
  schema: GraphSchemaCatalog,
  activeBoundPropIdents: readonly string[],
  protectedSet: ProtectedLegacySchemaSet,
  journalIsoDateByEntityId: ReadonlyMap<number, string> = new Map(),
): Effect.Effect<readonly LegacyZoteroCandidatePage[], LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const activeLocatorPropIdents = LEGACY_LOCATOR_PROP_IDENT_LIST.filter(
      (ident) => schema.propertiesByIdent.has(ident) && !protectedSet.propIdents.has(ident),
    );
    if (activeLocatorPropIdents.length === 0) {
      return [];
    }

    const existingLegacyPropIdents: string[] = [];
    for (const rawIdent of schema.propertiesByIdent.keys()) {
      const normalized = normalizeLegacySchemaIdent(rawIdent);
      if (
        isLegacyZoteroPropIdent(normalized) &&
        SAFE_DATALOG_ATTR_PATTERN.test(normalized) &&
        !existingLegacyPropIdents.includes(normalized)
      ) {
        existingLegacyPropIdents.push(normalized);
      }
    }

    const unprotectedLegacyPropIdents = existingLegacyPropIdents.filter(
      (ident) => !protectedSet.propIdents.has(ident),
    );

    const basePullAttrs: string[] = [
      ':db/id',
      ':block/uuid',
      ':block/title',
      ':block/created-at',
      ':logseq.property/created-at',
      ':logseq.property/deleted-at',
      '{:block/tags [:db/id :db/ident]}',
    ];
    const propIdentsToPull: string[] = [
      INTERNAL_PROPS.sourceAnchors.ident,
      INTERNAL_PROPS.syncFingerprint.ident,
      INTERNAL_PROPS.syncBaseline.ident,
    ];
    const seenPropIdents = new Set<string>(propIdentsToPull);

    for (const ident of existingLegacyPropIdents) {
      if (!seenPropIdents.has(ident)) {
        seenPropIdents.add(ident);
        propIdentsToPull.push(ident);
      }
    }
    for (const rawIdent of activeBoundPropIdents) {
      const normalized = normalizeLegacySchemaIdent(rawIdent);
      if (
        normalized.length > 0 &&
        SAFE_DATALOG_ATTR_PATTERN.test(normalized) &&
        !seenPropIdents.has(normalized)
      ) {
        seenPropIdents.add(normalized);
        propIdentsToPull.push(normalized);
      }
    }

    const pagePullSpec = [
      ...basePullAttrs,
      ...propIdentsToPull.map((ident) => formatPullAttr(ident, schema)),
    ];

    const locatorClauses = activeLocatorPropIdents.map((ident) => `[?p ${ident} _]`);
    const pageQuery = buildActivePageQuery({
      findClause: `(pull ?p [${pagePullSpec.join(' ')}])`,
      pageVar: '?p',
      whereBody: `[?pageTag :db/ident ${BUILTIN_CLASS_IDENTS.page}]\n[?p :block/tags ?pageTag]\n${formatOrClauses(locatorClauses)}`,
    });

    const rawPageRows = yield* runActiveDatascriptQuery<unknown>(
      'DB.datascriptQuery(legacyMigrationCandidatePages)',
      pageQuery,
    );

    const tagIdentByEntityId = new Map<number, string>();
    for (const tag of schema.tagsByIdent.values()) {
      if (tag.entityId > 0) {
        tagIdentByEntityId.set(tag.entityId, tag.ident);
      }
    }

    interface ParsedCandidatePageBase {
      readonly entityId: number;
      readonly uuid: string;
      readonly title: string;
      readonly createdAt?: number;
      readonly tagIdents: readonly string[];
      readonly legacyTagIdents: readonly string[];
      readonly legacyPropIdents: readonly string[];
      readonly locatorRawValues: LegacyLocatorRawValues;
      readonly sourceAnchors: readonly AnchorKey[];
      readonly syncFingerprint: string | null;
      readonly syncBaseline: ReturnType<typeof parseSyncBaseline>;
      readonly publicProps: ReadonlyMap<string, unknown>;
    }

    const pageRows = extractPulledRows(rawPageRows);
    const candidatesById = new Map<number, ParsedCandidatePageBase>();

    for (const row of pageRows) {
      if (!isActivePulledEntity(row)) {
        continue;
      }
      const entityId = readEntityId(row);
      const uuid = readUuid(row);
      if (entityId === null || uuid.length === 0 || candidatesById.has(entityId)) {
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
      const tagIdents = resolveTagIdents(readAttr(row, ':block/tags', 'tags'), tagIdentByEntityId);
      const legacyTagIdents = tagIdents.filter(isLegacyZoteroTagIdent);
      const legacyPropIdents = existingLegacyPropIdents.filter((ident) => hasAttrValue(row, ident));

      const hasUnprotectedLocator = activeLocatorPropIdents.some((ident) =>
        hasAttrValue(row, ident),
      );
      if (!hasUnprotectedLocator) {
        continue;
      }

      const zoteroCodeRaw = !isProtectedLegacyProp(
        LEGACY_LOCATOR_PROP_IDENTS.zoteroCode,
        protectedSet,
      )
        ? extractStringArray(readAttr(row, LEGACY_LOCATOR_PROP_IDENTS.zoteroCode))
        : [];
      const keyRaw = !isProtectedLegacyProp(LEGACY_LOCATOR_PROP_IDENTS.key, protectedSet)
        ? extractStringArray(readAttr(row, LEGACY_LOCATOR_PROP_IDENTS.key))
        : [];
      const libraryLinkRaw = !isProtectedLegacyProp(
        LEGACY_LOCATOR_PROP_IDENTS.libraryLink,
        protectedSet,
      )
        ? extractStringArray(readAttr(row, LEGACY_LOCATOR_PROP_IDENTS.libraryLink))
        : [];

      const locatorRawValues: LegacyLocatorRawValues = {
        ...(zoteroCodeRaw.length > 0 ? { zoteroCode: zoteroCodeRaw } : {}),
        ...(keyRaw.length > 0 ? { key: keyRaw } : {}),
        ...(libraryLinkRaw.length > 0 ? { libraryLink: libraryLinkRaw } : {}),
      };

      const sourceAnchors = parseValidAnchors(readAttr(row, INTERNAL_PROPS.sourceAnchors.ident));
      const syncFingerprint = extractStringValue(
        readAttr(row, INTERNAL_PROPS.syncFingerprint.ident),
      );
      const syncBaseline = parseSyncBaseline(readAttr(row, INTERNAL_PROPS.syncBaseline.ident));
      const publicProps = extractPublicProps(
        row,
        activeBoundPropIdents,
        schema,
        journalIsoDateByEntityId,
      );

      candidatesById.set(entityId, {
        entityId,
        uuid,
        title,
        ...(createdAt !== undefined ? { createdAt } : {}),
        tagIdents,
        legacyTagIdents,
        legacyPropIdents,
        locatorRawValues,
        sourceAnchors,
        syncFingerprint,
        syncBaseline,
        publicProps,
      });
    }

    if (candidatesById.size === 0) {
      return [];
    }

    const childResiduesByPageId = new Map<number, LegacyChildBlockResidue[]>();

    if (unprotectedLegacyPropIdents.length > 0) {
      const childPropClauses = unprotectedLegacyPropIdents.map((ident) => `[?b ${ident} _]`);
      const childPullSpec = [
        ':db/id',
        ':block/uuid',
        ':logseq.property/deleted-at',
        '{:block/page [:db/id :logseq.property/deleted-at]}',
        ...unprotectedLegacyPropIdents,
      ];
      const childQuery = buildActiveEntityQuery({
        findClause: `(pull ?b [${childPullSpec.join(' ')}])`,
        entityVar: '?b',
        whereBody: `[?b :block/page ?p]\n${formatOrClauses(childPropClauses)}`,
      });

      const rawChildRows = yield* runActiveDatascriptQuery<unknown>(
        'DB.datascriptQuery(legacyMigrationCandidateChildBlocks)',
        childQuery,
      );

      const seenChildBlockIds = new Set<number>();
      for (const row of extractPulledRows(rawChildRows)) {
        if (!isActivePulledEntity(row)) {
          continue;
        }
        const blockEntityId = readEntityId(row);
        const blockUuid = readUuid(row);
        const pageEntityId = extractEntityIds(readAttr(row, ':block/page', 'page'))[0];
        if (
          blockEntityId === null ||
          blockUuid.length === 0 ||
          pageEntityId === undefined ||
          pageEntityId === blockEntityId ||
          !candidatesById.has(pageEntityId) ||
          seenChildBlockIds.has(blockEntityId)
        ) {
          continue;
        }
        const presentProps = unprotectedLegacyPropIdents.filter((ident) =>
          hasAttrValue(row, ident),
        );
        if (presentProps.length === 0) {
          continue;
        }
        seenChildBlockIds.add(blockEntityId);
        const residue: LegacyChildBlockResidue = {
          blockEntityId,
          blockUuid,
          pageEntityId,
          legacyPropIdents: presentProps,
        };
        const list = childResiduesByPageId.get(pageEntityId);
        if (list) {
          list.push(residue);
        } else {
          childResiduesByPageId.set(pageEntityId, [residue]);
        }
      }
    }

    const sortedCandidates = Array.from(candidatesById.values()).sort((a, b) => {
      const aCreated = a.createdAt ?? Number.POSITIVE_INFINITY;
      const bCreated = b.createdAt ?? Number.POSITIVE_INFINITY;
      if (aCreated !== bCreated) {
        return aCreated - bCreated;
      }
      return a.entityId - b.entityId;
    });

    return sortedCandidates.map((candidate) => ({
      ...candidate,
      childBlockResidues: childResiduesByPageId.get(candidate.entityId) ?? [],
    }));
  });
}

export interface EnsurePageSourceAnchorResult {
  readonly written: boolean;
  readonly anchors: readonly AnchorKey[];
}

export function ensurePageSourceAnchor(
  pageUuid: string,
  existingAnchors: readonly AnchorKey[],
  newAnchor: AnchorKey,
): Effect.Effect<EnsurePageSourceAnchorResult, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    if (existingAnchors.includes(newAnchor)) {
      return {
        written: false,
        anchors: existingAnchors,
      };
    }
    const merged = Array.from(new Set<AnchorKey>([...existingAnchors, newAnchor]));
    const sdk = yield* LogseqSdk;
    yield* trySdkPromise('Editor.upsertBlockProperty(sourceAnchors)', () =>
      sdk.Editor.upsertBlockProperty(pageUuid, INTERNAL_PROPS.sourceAnchors.ident, merged, {
        reset: true,
      }),
    );
    return {
      written: true,
      anchors: merged,
    };
  });
}

export interface CleanupMigratedLegacyPageResult {
  readonly removedChildPropCount: number;
  readonly removedPageTagCount: number;
  readonly removedPagePropCount: number;
}

export function cleanupMigratedLegacyPage(
  candidate: Pick<
    LegacyZoteroCandidatePage,
    'uuid' | 'legacyTagIdents' | 'legacyPropIdents' | 'childBlockResidues'
  >,
  protectedSet: ProtectedLegacySchemaSet,
  tagUuidByIdent?: ReadonlyMap<string, string>,
): Effect.Effect<CleanupMigratedLegacyPageResult, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    let removedChildPropCount = 0;
    let removedPageTagCount = 0;
    let removedPagePropCount = 0;

    for (const child of candidate.childBlockResidues) {
      for (const rawIdent of child.legacyPropIdents) {
        const propIdent = normalizeLegacySchemaIdent(rawIdent);
        if (!isLegacyZoteroPropIdent(propIdent) || isProtectedLegacyProp(propIdent, protectedSet)) {
          continue;
        }
        yield* trySdkPromise(`Editor.removeBlockProperty(child:${propIdent})`, () =>
          sdk.Editor.removeBlockProperty(child.blockUuid, propIdent),
        );
        removedChildPropCount += 1;
      }
    }

    const seenTags = new Set<string>();
    for (const rawTagIdent of candidate.legacyTagIdents) {
      const tagIdent = normalizeLegacySchemaIdent(rawTagIdent);
      if (
        seenTags.has(tagIdent) ||
        !isLegacyZoteroTagIdent(tagIdent) ||
        isProtectedLegacyTag(tagIdent, protectedSet)
      ) {
        continue;
      }
      seenTags.add(tagIdent);
      const tagId = tagUuidByIdent?.get(tagIdent) ?? tagIdent;
      yield* trySdkPromise(`Editor.removeBlockTag(${tagIdent})`, () =>
        sdk.Editor.removeBlockTag(candidate.uuid, tagId),
      );
      removedPageTagCount += 1;
    }

    const nonLocatorPageProps: string[] = [];
    const locatorPageProps: string[] = [];
    const seenProps = new Set<string>();

    for (const rawPropIdent of candidate.legacyPropIdents) {
      const propIdent = normalizeLegacySchemaIdent(rawPropIdent);
      if (
        seenProps.has(propIdent) ||
        !isLegacyZoteroPropIdent(propIdent) ||
        isProtectedLegacyProp(propIdent, protectedSet)
      ) {
        continue;
      }
      seenProps.add(propIdent);
      if (LEGACY_LOCATOR_PROP_IDENT_SET.has(propIdent)) {
        locatorPageProps.push(propIdent);
      } else {
        nonLocatorPageProps.push(propIdent);
      }
    }

    for (const propIdent of nonLocatorPageProps) {
      yield* trySdkPromise(`Editor.removeBlockProperty(page:${propIdent})`, () =>
        sdk.Editor.removeBlockProperty(candidate.uuid, propIdent),
      );
      removedPagePropCount += 1;
    }

    for (const propIdent of locatorPageProps) {
      yield* trySdkPromise(`Editor.removeBlockProperty(locator:${propIdent})`, () =>
        sdk.Editor.removeBlockProperty(candidate.uuid, propIdent),
      );
      removedPagePropCount += 1;
    }

    return {
      removedChildPropCount,
      removedPageTagCount,
      removedPagePropCount,
    };
  });
}

const LEGACY_AUDIT_CHUNK_SIZE = 40;

const CLASS_PROPERTIES_ATTR = ':logseq.property.class/properties';
const CLASS_EXTENDS_ATTR = ':logseq.property.class/extends';
const PROPERTY_CLASSES_ATTR = ':logseq.property/classes';

const BARE_BLOCK_ATTR_TO_IDENT: Readonly<Record<string, string>> = {
  page: ':block/page',
  parent: ':block/parent',
  refs: ':block/refs',
  tags: ':block/tags',
  left: ':block/left',
  title: ':block/title',
  uuid: ':block/uuid',
  content: ':block/content',
  'created-at': ':block/created-at',
  'updated-at': ':block/updated-at',
  'journal-day': ':block/journal-day',
};

const KNOWN_BUILTIN_REF_ATTR_IDENTS: readonly string[] = [
  ':block/page',
  ':block/parent',
  ':block/refs',
  ':block/tags',
  ':block/left',
  CLASS_PROPERTIES_ATTR,
  CLASS_EXTENDS_ATTR,
  PROPERTY_CLASSES_ATTR,
  ':logseq.property/view-for',
  ':logseq.property/created-from-property',
];

const REF_ATTRS_ACTIVE_QUERY = markSchemaCatalogQuery(
  '[:find ?ident :where [?a :db/valueType :db.type/ref] [?a :db/ident ?ident]]',
);

function canonicalizeDatascriptAttrIdent(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const mapped = BARE_BLOCK_ATTR_TO_IDENT[trimmed];
  if (mapped !== undefined) {
    return mapped;
  }
  return normalizeLegacySchemaIdent(trimmed);
}

function chunkArray<T>(items: readonly T[], size: number): readonly (readonly T[])[] {
  if (items.length <= size) {
    return items.length === 0 ? [] : [items];
  }
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function readPageTitleFromPulled(record: RawRecord): string | null {
  const blockPage = readAttr(record, ':block/page', 'page');
  if (!isPlainRecord(blockPage)) {
    return null;
  }
  return readString(blockPage, ':block/title', 'title');
}

export interface LegacyActivePropUsage {
  readonly entityId: number;
  readonly uuid: string;
  readonly presentLegacyPropIdents: readonly string[];
}

export interface LegacyActiveTagUsage {
  readonly entityId: number;
  readonly uuid: string;
  readonly tagEntityIds: readonly number[];
}

export interface SurvivingSchemaMountRawIds {
  readonly entityId: number;
  readonly uuid: string;
  readonly ident: string | null;
  readonly propertyEntityIds?: readonly number[];
  readonly extendsEntityIds?: readonly number[];
  readonly classEntityIds?: readonly number[];
}

export interface LegacySchemaReferenceData {
  readonly rawEdges: readonly LegacyRawReferenceEdge[];
  readonly propUsages: readonly LegacyActivePropUsage[];
  readonly tagUsages: readonly LegacyActiveTagUsage[];
  readonly schemaMountsByEntityId: ReadonlyMap<number, SurvivingSchemaMountRawIds>;
}

interface MutableSchemaMount {
  readonly entityId: number;
  readonly uuid: string;
  readonly ident: string | null;
  propertyEntityIds?: readonly number[];
  extendsEntityIds?: readonly number[];
  classEntityIds?: readonly number[];
}

export function loadLegacySchemaReferenceData(
  schema: GraphSchemaCatalog,
  candidateItems: readonly LegacySchemaEntityInfo[],
): Effect.Effect<LegacySchemaReferenceData, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    if (candidateItems.length === 0) {
      return {
        rawEdges: [],
        propUsages: [],
        tagUsages: [],
        schemaMountsByEntityId: new Map<number, SurvivingSchemaMountRawIds>(),
      };
    }

    const candidateById = new Map<number, LegacySchemaEntityInfo>();
    const candidateTagIds = new Set<number>();
    const candidateProps: LegacySchemaEntityInfo[] = [];

    for (const item of candidateItems) {
      if (!Number.isInteger(item.entityId) || item.entityId <= 0) {
        continue;
      }
      candidateById.set(item.entityId, item);
      if (item.kind === 'tag') {
        candidateTagIds.add(item.entityId);
      } else if (SAFE_DATALOG_ATTR_PATTERN.test(item.ident)) {
        candidateProps.push(item);
      }
    }

    if (candidateById.size === 0) {
      return {
        rawEdges: [],
        propUsages: [],
        tagUsages: [],
        schemaMountsByEntityId: new Map<number, SurvivingSchemaMountRawIds>(),
      };
    }

    const incomingChunks = chunkArray(Array.from(candidateById.values()), LEGACY_AUDIT_CHUNK_SIZE);
    const propUsageChunks = chunkArray(candidateProps, LEGACY_AUDIT_CHUNK_SIZE);

    const refAttrsEffect = runActiveDatascriptQuery<unknown>(
      'DB.datascriptQuery(legacySchemaRefAttrs)',
      REF_ATTRS_ACTIVE_QUERY,
    );

    const incomingEffects = incomingChunks.map((chunk, chunkIndex) => {
      const targetClauses = chunk.map(
        (item) => `(and [?e ?a ${item.entityId}] [(ground ${item.entityId}) ?target])`,
      );
      const whereBody =
        chunk.length === 1
          ? `[?e ?a ${chunk[0]!.entityId}]\n[(ground ${chunk[0]!.entityId}) ?target]`
          : `(or\n  ${targetClauses.join('\n  ')})`;
      const query = buildActiveEntityQuery({
        findClause: `?target ?a (pull ?e [:db/id :db/ident :block/uuid :block/title :logseq.property/deleted-at {:block/page [:db/id :block/title :logseq.property/deleted-at]} {${CLASS_PROPERTIES_ATTR} [:db/id]} {${CLASS_EXTENDS_ATTR} [:db/id]} {${PROPERTY_CLASSES_ATTR} [:db/id]}])`,
        entityVar: '?e',
        whereBody,
      });
      return runActiveDatascriptQuery<unknown>(
        `DB.datascriptQuery(legacySchemaIncomingRefs:${chunkIndex})`,
        query,
      );
    });

    const propUsageEffects = propUsageChunks.map((chunk, chunkIndex) => {
      const propClauses = chunk.map((prop) => `[?e ${prop.ident} _]`);
      const pullSpec = [
        ':db/id',
        ':block/uuid',
        ':block/title',
        ':logseq.property/deleted-at',
        '{:block/page [:db/id :block/title :logseq.property/deleted-at]}',
        ...chunk.map((prop) => prop.ident),
      ];
      const query = buildActiveEntityQuery({
        findClause: `(pull ?e [${pullSpec.join(' ')}])`,
        entityVar: '?e',
        whereBody: formatOrClauses(propClauses),
      });
      return runActiveDatascriptQuery<unknown>(
        `DB.datascriptQuery(legacySchemaPropUsage:${chunkIndex})`,
        query,
      );
    });

    const [rawRefAttrRows, rawIncomingChunkResults, rawPropUsageChunkResults] = yield* Effect.all(
      [
        refAttrsEffect,
        Effect.all(incomingEffects, { concurrency: 'unbounded' }),
        Effect.all(propUsageEffects, { concurrency: 'unbounded' }),
      ],
      { concurrency: 'unbounded' },
    );

    const refAttrIdentSet = new Set<string>(KNOWN_BUILTIN_REF_ATTR_IDENTS);
    for (const prop of schema.propertiesByIdent.values()) {
      if (prop.valueType === ':db.type/ref' || prop.type === 'node' || prop.type === 'date') {
        const canonical = canonicalizeDatascriptAttrIdent(prop.ident);
        if (canonical !== null) {
          refAttrIdentSet.add(canonical);
        }
      }
    }
    if (Array.isArray(rawRefAttrRows)) {
      for (const row of rawRefAttrRows) {
        const rawIdent = Array.isArray(row) ? row[0] : row;
        const canonical = canonicalizeDatascriptAttrIdent(rawIdent);
        if (canonical !== null) {
          refAttrIdentSet.add(canonical);
        }
      }
    }

    const rawEdges: LegacyRawReferenceEdge[] = [];
    const tagUsageMap = new Map<
      number,
      { readonly entityId: number; readonly uuid: string; readonly tagEntityIds: Set<number> }
    >();
    const schemaMountMap = new Map<number, MutableSchemaMount>();

    const upsertSchemaMount = (sourceId: number, record: RawRecord): MutableSchemaMount => {
      const existing = schemaMountMap.get(sourceId);
      if (existing) {
        return existing;
      }
      const rawIdent = readAttr(record, ':db/ident', 'ident');
      const created: MutableSchemaMount = {
        entityId: sourceId,
        uuid: readUuid(record),
        ident: typeof rawIdent === 'string' ? normalizeLegacySchemaIdent(rawIdent) : null,
      };
      schemaMountMap.set(sourceId, created);
      return created;
    };

    for (const rawRows of rawIncomingChunkResults) {
      if (!Array.isArray(rawRows)) {
        continue;
      }
      for (const row of rawRows) {
        if (!Array.isArray(row) || row.length < 3) {
          continue;
        }
        const targetEntityId = row[0];
        const attrIdent = canonicalizeDatascriptAttrIdent(row[1]);
        const pulled = row[2];
        if (
          typeof targetEntityId !== 'number' ||
          !Number.isInteger(targetEntityId) ||
          !candidateById.has(targetEntityId) ||
          attrIdent === null ||
          !refAttrIdentSet.has(attrIdent) ||
          !isPlainRecord(pulled) ||
          !isActivePulledEntity(pulled)
        ) {
          continue;
        }
        const sourceEntityId = readEntityId(pulled);
        if (sourceEntityId === null) {
          continue;
        }
        const sourceUuid = readUuid(pulled);
        const sourceTitle = readString(pulled, ':block/title', 'title') ?? '';
        const sourcePageTitle = readPageTitleFromPulled(pulled);

        rawEdges.push({
          targetEntityId,
          sourceEntityId,
          sourceUuid,
          sourceTitle,
          sourcePageTitle,
          attrIdent,
          originKind: 'ref_attr',
        });

        if (attrIdent === ':block/tags' && candidateTagIds.has(targetEntityId)) {
          const existingUsage = tagUsageMap.get(sourceEntityId);
          if (existingUsage) {
            existingUsage.tagEntityIds.add(targetEntityId);
          } else {
            tagUsageMap.set(sourceEntityId, {
              entityId: sourceEntityId,
              uuid: sourceUuid,
              tagEntityIds: new Set<number>([targetEntityId]),
            });
          }
        }

        const rawClassProps = readAttr(pulled, CLASS_PROPERTIES_ATTR);
        const rawClassExtends = readAttr(pulled, CLASS_EXTENDS_ATTR);
        const rawPropClasses = readAttr(pulled, PROPERTY_CLASSES_ATTR);
        if (
          attrIdent === CLASS_PROPERTIES_ATTR ||
          attrIdent === CLASS_EXTENDS_ATTR ||
          attrIdent === PROPERTY_CLASSES_ATTR ||
          rawClassProps !== undefined ||
          rawClassExtends !== undefined ||
          rawPropClasses !== undefined
        ) {
          const mount = upsertSchemaMount(sourceEntityId, pulled);
          if (rawClassProps !== undefined) {
            mount.propertyEntityIds = extractEntityIds(rawClassProps);
          }
          if (rawClassExtends !== undefined) {
            mount.extendsEntityIds = extractEntityIds(rawClassExtends);
          }
          if (rawPropClasses !== undefined) {
            mount.classEntityIds = extractEntityIds(rawPropClasses);
          }
        }
      }
    }

    const propUsageMap = new Map<
      number,
      {
        readonly entityId: number;
        readonly uuid: string;
        readonly presentLegacyPropIdents: Set<string>;
      }
    >();

    for (let chunkIndex = 0; chunkIndex < rawPropUsageChunkResults.length; chunkIndex += 1) {
      const chunkProps = propUsageChunks[chunkIndex]!;
      const rows = extractPulledRows(rawPropUsageChunkResults[chunkIndex]);
      for (const row of rows) {
        if (!isActivePulledEntity(row)) {
          continue;
        }
        const sourceEntityId = readEntityId(row);
        if (sourceEntityId === null) {
          continue;
        }
        const sourceUuid = readUuid(row);
        const sourceTitle = readString(row, ':block/title', 'title') ?? '';
        const sourcePageTitle = readPageTitleFromPulled(row);

        for (const prop of chunkProps) {
          if (!hasAttrValue(row, prop.ident)) {
            continue;
          }
          rawEdges.push({
            targetEntityId: prop.entityId,
            sourceEntityId,
            sourceUuid,
            sourceTitle,
            sourcePageTitle,
            attrIdent: prop.ident,
            originKind: 'prop_usage',
          });
          const existingUsage = propUsageMap.get(sourceEntityId);
          if (existingUsage) {
            existingUsage.presentLegacyPropIdents.add(prop.ident);
          } else {
            propUsageMap.set(sourceEntityId, {
              entityId: sourceEntityId,
              uuid: sourceUuid,
              presentLegacyPropIdents: new Set<string>([prop.ident]),
            });
          }
        }
      }
    }

    const propUsages: LegacyActivePropUsage[] = Array.from(propUsageMap.values()).map((entry) => ({
      entityId: entry.entityId,
      uuid: entry.uuid,
      presentLegacyPropIdents: Array.from(entry.presentLegacyPropIdents),
    }));

    const tagUsages: LegacyActiveTagUsage[] = Array.from(tagUsageMap.values()).map((entry) => ({
      entityId: entry.entityId,
      uuid: entry.uuid,
      tagEntityIds: Array.from(entry.tagEntityIds),
    }));

    return {
      rawEdges,
      propUsages,
      tagUsages,
      schemaMountsByEntityId: schemaMountMap,
    };
  });
}

export interface ExecuteLegacySchemaCleanupMutationsParams {
  readonly mode: LegacySchemaCleanupMode;
  readonly auditResult: LegacySchemaAuditResult;
  readonly referenceData: LegacySchemaReferenceData;
  readonly secrets?: readonly string[];
}

export interface ExecuteLegacySchemaCleanupMutationsResult {
  readonly deletedCount: number;
  readonly skippedInUseCount: number;
  readonly preservedProtectedCount: number;
  readonly failures: readonly LegacySchemaCleanupFailure[];
}

export function executeLegacySchemaCleanupMutations(
  params: ExecuteLegacySchemaCleanupMutationsParams,
): Effect.Effect<ExecuteLegacySchemaCleanupMutationsResult, never, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const secrets = params.secrets ?? [];
    const protectedEntityIds = new Set<number>(
      params.auditResult.protectedItems.map((item) => item.entityId),
    );
    const preservedProtectedCount = params.auditResult.protectedItems.length;
    const skippedInUseCount =
      params.mode === 'unused_only' ? params.auditResult.inUse.length : 0;

    const rawTargets: readonly LegacySchemaEntityInfo[] =
      params.mode === 'force_all_unprotected'
        ? [...params.auditResult.safeToDelete, ...params.auditResult.inUse]
        : [...params.auditResult.safeToDelete];

    const targetItems = rawTargets.filter((item) => !protectedEntityIds.has(item.entityId));
    if (targetItems.length === 0) {
      return {
        deletedCount: 0,
        skippedInUseCount,
        preservedProtectedCount,
        failures: [],
      };
    }

    const targetEntityIdSet = new Set<number>(targetItems.map((item) => item.entityId));
    const targetPropByIdent = new Map<string, LegacySchemaEntityInfo>();
    const targetPropEntityIdSet = new Set<number>();
    const targetTagByEntityId = new Map<number, LegacySchemaEntityInfo>();

    for (const item of targetItems) {
      if (item.kind === 'property') {
        targetPropByIdent.set(item.ident, item);
        targetPropEntityIdSet.add(item.entityId);
      } else {
        targetTagByEntityId.set(item.entityId, item);
      }
    }

    const preCleanupErrorByTargetId = new Map<number, string>();
    const recordPreCleanupError = (targetId: number, error: unknown): void => {
      if (!preCleanupErrorByTargetId.has(targetId)) {
        preCleanupErrorByTargetId.set(targetId, redactError(error, secrets));
      }
    };

    if (params.mode === 'force_all_unprotected') {
      for (const usage of params.referenceData.propUsages) {
        if (targetEntityIdSet.has(usage.entityId) || usage.uuid.length === 0) {
          continue;
        }
        for (const propIdent of usage.presentLegacyPropIdents) {
          const targetProp = targetPropByIdent.get(propIdent);
          if (!targetProp) {
            continue;
          }
          const stripResult = yield* Effect.result(
            trySdkPromise(`Editor.removeBlockProperty(cleanup:${propIdent})`, () =>
              sdk.Editor.removeBlockProperty(usage.uuid, propIdent),
            ),
          );
          if (stripResult._tag === 'Failure') {
            recordPreCleanupError(targetProp.entityId, stripResult.failure);
          }
        }
      }

      for (const usage of params.referenceData.tagUsages) {
        if (targetEntityIdSet.has(usage.entityId) || usage.uuid.length === 0) {
          continue;
        }
        for (const tagEntityId of usage.tagEntityIds) {
          const targetTag = targetTagByEntityId.get(tagEntityId);
          if (!targetTag) {
            continue;
          }
          const tagRef = targetTag.uuid.length > 0 ? targetTag.uuid : targetTag.ident;
          const stripResult = yield* Effect.result(
            trySdkPromise(`Editor.removeBlockTag(cleanup:${targetTag.ident})`, () =>
              sdk.Editor.removeBlockTag(usage.uuid, tagRef),
            ),
          );
          if (stripResult._tag === 'Failure') {
            recordPreCleanupError(targetTag.entityId, stripResult.failure);
          }
        }
      }

      for (const mount of params.referenceData.schemaMountsByEntityId.values()) {
        if (targetEntityIdSet.has(mount.entityId)) {
          continue;
        }
        if (mount.extendsEntityIds && mount.extendsEntityIds.length > 0) {
          const removedTagIds = mount.extendsEntityIds.filter((id) =>
            targetTagByEntityId.has(id),
          );
          if (removedTagIds.length > 0) {
            const remainingIds = mount.extendsEntityIds.filter(
              (id) => !targetTagByEntityId.has(id),
            );
            const unmountResult = yield* Effect.result(
              trySdkPromise(`Editor.upsertBlockProperty(${CLASS_EXTENDS_ATTR})`, () =>
                sdk.Editor.upsertBlockProperty(
                  mount.entityId,
                  CLASS_EXTENDS_ATTR,
                  remainingIds,
                  { entityId: true, reset: true },
                ),
              ),
            );
            if (unmountResult._tag === 'Failure') {
              for (const id of removedTagIds) {
                recordPreCleanupError(id, unmountResult.failure);
              }
            }
          }
        }

        if (mount.classEntityIds && mount.classEntityIds.length > 0) {
          const removedTagIds = mount.classEntityIds.filter((id) => targetTagByEntityId.has(id));
          if (removedTagIds.length > 0) {
            const remainingIds = mount.classEntityIds.filter(
              (id) => !targetTagByEntityId.has(id),
            );
            const unmountResult = yield* Effect.result(
              trySdkPromise(`Editor.upsertBlockProperty(${PROPERTY_CLASSES_ATTR})`, () =>
                sdk.Editor.upsertBlockProperty(
                  mount.entityId,
                  PROPERTY_CLASSES_ATTR,
                  remainingIds,
                  { entityId: true, reset: true },
                ),
              ),
            );
            if (unmountResult._tag === 'Failure') {
              for (const id of removedTagIds) {
                recordPreCleanupError(id, unmountResult.failure);
              }
            }
          }
        }
      }
    }

    for (const mount of params.referenceData.schemaMountsByEntityId.values()) {
      if (targetEntityIdSet.has(mount.entityId)) {
        continue;
      }
      if (!mount.propertyEntityIds || mount.propertyEntityIds.length === 0) {
        continue;
      }
      const removedPropIds = mount.propertyEntityIds.filter((id) =>
        targetPropEntityIdSet.has(id),
      );
      if (removedPropIds.length === 0) {
        continue;
      }
      const remainingIds = mount.propertyEntityIds.filter((id) => !targetPropEntityIdSet.has(id));
      const unmountResult = yield* Effect.result(
        trySdkPromise(`Editor.upsertBlockProperty(${CLASS_PROPERTIES_ATTR})`, () =>
          sdk.Editor.upsertBlockProperty(
            mount.entityId,
            CLASS_PROPERTIES_ATTR,
            remainingIds,
            { entityId: true, reset: true },
          ),
        ),
      );
      if (unmountResult._tag === 'Failure') {
        for (const id of removedPropIds) {
          recordPreCleanupError(id, unmountResult.failure);
        }
      }
    }

    const orderedDeleteTargets: LegacySchemaEntityInfo[] = [
      ...targetItems.filter((item) => item.kind === 'property'),
      ...targetItems.filter((item) => item.kind === 'tag'),
    ];

    let deletedCount = 0;
    const failures: LegacySchemaCleanupFailure[] = [];

    for (const item of orderedDeleteTargets) {
      const preError = preCleanupErrorByTargetId.get(item.entityId);
      if (preError !== undefined) {
        failures.push({
          entityId: item.entityId,
          ident: item.ident,
          shortSuffix: item.shortSuffix,
          title: item.title,
          kind: item.kind,
          reason: preError,
        });
        continue;
      }

      if (item.uuid.length === 0) {
        failures.push({
          entityId: item.entityId,
          ident: item.ident,
          shortSuffix: item.shortSuffix,
          title: item.title,
          kind: item.kind,
          reason: 'Missing entity UUID for deletePage',
        });
        continue;
      }

      const deleteResult = yield* Effect.result(
        trySdkPromise(`Editor.deletePage(${item.ident})`, () => sdk.Editor.deletePage(item.uuid)),
      );
      if (deleteResult._tag === 'Failure') {
        failures.push({
          entityId: item.entityId,
          ident: item.ident,
          shortSuffix: item.shortSuffix,
          title: item.title,
          kind: item.kind,
          reason: redactError(deleteResult.failure, secrets),
        });
      } else {
        deletedCount += 1;
      }
    }

    return {
      deletedCount,
      skippedInUseCount,
      preservedProtectedCount,
      failures,
    };
  });
}
