import * as Effect from 'effect/Effect';
import { parseAnchorKey } from '../domain/anchors';
import { BUILTIN_CLASS_IDENTS, INTERNAL_PROPS } from '../domain/schema-specs';
import type { AnchorKey, GraphSchemaCatalog } from '../domain/types';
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
