import type { ILSPluginUser, PageEntity } from '@logseq/libs/dist/LSPlugin';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import { describe, expect, it } from 'vitest';
import {
  createDefaultGraphConfig,
  serializeGraphSharedConfig,
  type GraphSharedConfigV3,
} from '../../src/config/graph-config';
import {
  createDefaultGraphLocalState,
  type LocalPluginSettingsV2,
} from '../../src/config/local-config';
import {
  BUILTIN_CLASS_IDENTS,
  DEFAULT_PROP_TARGETS,
  INTERNAL_PROPS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  TAG_SPECS,
} from '../../src/domain/schema-specs';
import { SOURCE_ERROR_CODES } from '../../src/i18n/descriptors';
import { loadLegacySchemaReferenceData } from '../../src/logseq/legacy-zotero-repo';
import { LogseqSdk } from '../../src/logseq/logseq-sdk';
import { loadSchemaCatalog } from '../../src/logseq/snapshot-loader';
import { collectLegacySchemaEntities } from '../../src/migration/legacy-schema-audit';
import {
  LEGACY_ZOTERO_PROP_PREFIX,
  LEGACY_ZOTERO_TAG_PREFIX,
} from '../../src/migration/protected-legacy-schema';
import {
  createPluginController,
  type LocalSettingsAdapter,
} from '../../src/runtime/folio-controller';
import {
  auditLegacyZoteroSchema,
  executeLegacyZoteroSchemaCleanup,
} from '../../src/runtime/legacy-schema-cleanup-runner';
import { createSourceRegistry } from '../../src/sources/registry';
import type { SourceAdapter, SourceSyncContext } from '../../src/sources/types';
import { runEffect } from '../helpers/effect-test';

interface StoredProp {
  id: number;
  uuid: string;
  ident: string;
  title: string;
  type: string;
  cardinality: 'one' | 'many';
  valueType?: string;
  hide: boolean;
  classIds: number[];
}

interface StoredTag {
  id: number;
  uuid: string;
  ident: string;
  title: string;
  extendsIds: number[];
  propertyIds: number[];
}

interface StoredEntity {
  id: number;
  uuid: string;
  title: string;
  createdAt: number;
  isPage: boolean;
  pageId: number;
  parentId: number | null;
  deletedAt?: number;
  tagIds: Set<number>;
  refIds: Set<number>;
  viewForId?: number;
  props: Map<string, unknown>;
}

const BUILTIN_REF_ATTRS = new Set<string>([
  ':block/page',
  ':block/parent',
  ':block/refs',
  ':block/tags',
  ':logseq.property.class/properties',
  ':logseq.property.class/extends',
  ':logseq.property/classes',
  ':logseq.property/view-for',
]);

class InMemoryLegacySchemaDb {
  private nextId = 100;
  private nextCreatedAt = 1000;
  readonly propsById = new Map<number, StoredProp>();
  readonly propsByIdent = new Map<string, StoredProp>();
  readonly tagsById = new Map<number, StoredTag>();
  readonly tagsByIdent = new Map<string, StoredTag>();
  readonly entitiesById = new Map<number, StoredEntity>();
  readonly entitiesByUuid = new Map<string, StoredEntity>();
  readonly opLog: string[] = [];
  readonly upsertCalls: Array<{
    readonly target: string | number;
    readonly key: string;
    readonly value: unknown;
    readonly opts: unknown;
  }> = [];
  datascriptQueries = 0;
  failDeleteUuids = new Set<string>();
  failUnmountTargetIds = new Set<number>();

  constructor() {
    this.seedFolioBaseSchema();
  }

  resetCounters(): void {
    this.datascriptQueries = 0;
    this.opLog.length = 0;
    this.upsertCalls.length = 0;
  }

  private seedFolioBaseSchema(): void {
    for (const internal of Object.values(INTERNAL_PROPS)) {
      this.addProp({
        ident: internal.ident,
        title: internal.key,
        type: internal.type,
        cardinality: internal.cardinality,
        hide: true,
      });
    }
    for (const slot of PUBLIC_TAG_SLOTS) {
      const spec = TAG_SPECS[slot];
      this.addTag(spec.defaultIdent, spec.defaultName);
    }
    const defaultCfg = createDefaultGraphConfig();
    for (const slot of PUBLIC_PROP_SLOTS) {
      const slotTarget = defaultCfg.bindings.props[slot].target;
      if (slotTarget.mode === 'default') {
        const target = DEFAULT_PROP_TARGETS[slotTarget.defaultKey];
        if (!this.propsByIdent.has(target.ident)) {
          this.addProp({
            ident: target.ident,
            title: target.displayName,
            type: target.type,
            cardinality: target.cardinality,
            hide: false,
          });
        }
      }
    }
  }

  addProp(spec: {
    readonly ident: string;
    readonly title: string;
    readonly type?: string;
    readonly cardinality?: 'one' | 'many';
    readonly valueType?: string;
    readonly hide?: boolean;
    readonly classIds?: number[];
  }): StoredProp {
    const id = this.nextId++;
    const type = spec.type ?? 'default';
    const prop: StoredProp = {
      id,
      uuid: `prop-uuid-${id}`,
      ident: spec.ident,
      title: spec.title,
      type,
      cardinality: spec.cardinality ?? 'one',
      valueType:
        spec.valueType !== undefined
          ? spec.valueType
          : type === 'json' || type === 'datetime' || type === 'number'
            ? undefined
            : ':db.type/ref',
      hide: spec.hide ?? false,
      classIds: [...(spec.classIds ?? [])],
    };
    this.propsById.set(id, prop);
    this.propsByIdent.set(prop.ident, prop);
    return prop;
  }

  addTag(
    ident: string,
    title: string,
    options?: {
      readonly propertyIds?: number[];
      readonly extendsIds?: number[];
    },
  ): StoredTag {
    const id = this.nextId++;
    const tag: StoredTag = {
      id,
      uuid: `tag-uuid-${id}`,
      ident,
      title,
      extendsIds: [...(options?.extendsIds ?? [])],
      propertyIds: [...(options?.propertyIds ?? [])],
    };
    this.tagsById.set(id, tag);
    this.tagsByIdent.set(ident, tag);
    return tag;
  }

  addConfigPage(config: GraphSharedConfigV3, uuid = 'cfg-page-uuid'): StoredEntity {
    const page = this.addPage({ title: 'Logseq Folio Config', uuid });
    page.props.set(INTERNAL_PROPS.config.ident, serializeGraphSharedConfig(config));
    return page;
  }

  addPage(spec: {
    readonly title: string;
    readonly uuid?: string;
    readonly tagIds?: readonly number[];
    readonly refIds?: readonly number[];
    readonly props?: Readonly<Record<string, unknown>>;
    readonly deletedAt?: number;
    readonly createdAt?: number;
  }): StoredEntity {
    const id = this.nextId++;
    const uuid = spec.uuid ?? `page-uuid-${id}`;
    const entity: StoredEntity = {
      id,
      uuid,
      title: spec.title,
      createdAt: spec.createdAt ?? this.nextCreatedAt++,
      isPage: true,
      pageId: id,
      parentId: null,
      ...(spec.deletedAt !== undefined ? { deletedAt: spec.deletedAt } : {}),
      tagIds: new Set(spec.tagIds ?? []),
      refIds: new Set(spec.refIds ?? []),
      props: new Map(Object.entries(spec.props ?? {})),
    };
    this.entitiesById.set(id, entity);
    this.entitiesByUuid.set(uuid, entity);
    return entity;
  }

  addBlock(spec: {
    readonly pageId: number;
    readonly parentId?: number;
    readonly title: string;
    readonly uuid?: string;
    readonly tagIds?: readonly number[];
    readonly refIds?: readonly number[];
    readonly viewForId?: number;
    readonly props?: Readonly<Record<string, unknown>>;
    readonly deletedAt?: number;
  }): StoredEntity {
    const id = this.nextId++;
    const uuid = spec.uuid ?? `blk-uuid-${id}`;
    const entity: StoredEntity = {
      id,
      uuid,
      title: spec.title,
      createdAt: this.nextCreatedAt++,
      isPage: false,
      pageId: spec.pageId,
      parentId: spec.parentId ?? spec.pageId,
      ...(spec.deletedAt !== undefined ? { deletedAt: spec.deletedAt } : {}),
      tagIds: new Set(spec.tagIds ?? []),
      refIds: new Set(spec.refIds ?? []),
      ...(spec.viewForId !== undefined ? { viewForId: spec.viewForId } : {}),
      props: new Map(Object.entries(spec.props ?? {})),
    };
    this.entitiesById.set(id, entity);
    this.entitiesByUuid.set(uuid, entity);
    return entity;
  }

  private isEntityRecycled(entity: StoredEntity): boolean {
    if (entity.deletedAt !== undefined) {
      return true;
    }
    if (!entity.isPage) {
      const parentPage = this.entitiesById.get(entity.pageId);
      if (parentPage && parentPage.deletedAt !== undefined) {
        return true;
      }
    }
    return false;
  }

  private buildPulledEntity(entity: StoredEntity): Record<string, unknown> {
    const pageEntity = this.entitiesById.get(entity.pageId);
    const pageTag = this.tagsById.get(entity.pageId);
    const pageProp = this.propsById.get(entity.pageId);
    const pageObj = pageEntity
      ? {
          id: pageEntity.id,
          title: pageEntity.title,
          ...(pageEntity.deletedAt !== undefined
            ? { ':logseq.property/deleted-at': pageEntity.deletedAt }
            : {}),
        }
      : pageTag
        ? { id: pageTag.id, title: pageTag.title }
        : pageProp
          ? { id: pageProp.id, title: pageProp.title }
          : undefined;

    const record: Record<string, unknown> = {
      id: entity.id,
      uuid: entity.uuid,
      title: entity.title,
      ...(entity.deletedAt !== undefined ? { ':logseq.property/deleted-at': entity.deletedAt } : {}),
      ...(pageObj !== undefined ? { page: pageObj } : {}),
    };
    for (const [k, v] of entity.props.entries()) {
      record[k] = v;
    }
    return record;
  }

  private buildPulledSchemaTag(tag: StoredTag): Record<string, unknown> {
    return {
      ':db/id': tag.id,
      ':db/ident': tag.ident,
      ':block/uuid': tag.uuid,
      ':block/title': tag.title,
      ':logseq.property.class/properties': tag.propertyIds.map((id) => ({ ':db/id': id })),
      ':logseq.property.class/extends': tag.extendsIds.map((id) => ({ ':db/id': id })),
    };
  }

  private buildPulledSchemaProp(prop: StoredProp): Record<string, unknown> {
    return {
      ':db/id': prop.id,
      ':db/ident': prop.ident,
      ':block/uuid': prop.uuid,
      ':block/title': prop.title,
      ':logseq.property/classes': prop.classIds.map((id) => ({ ':db/id': id })),
    };
  }

  createSdk(): ILSPluginUser {
    return {
      App: {
        checkCurrentIsDbGraph: async () => true,
        getCurrentGraph: async () => ({
          url: 'legacy-cleanup-test-graph',
          name: 'legacy-cleanup-test-graph',
          path: '/graphs/legacy-cleanup-test-graph',
        }),
        getUserConfigs: async () => ({ preferredLanguage: 'zh-CN' }),
      },
      UI: {
        showMsg: async () => undefined,
      },
      DB: {
        datascriptQuery: async (query: string) => {
          this.datascriptQueries += 1;

          if (
            query.includes(INTERNAL_PROPS.config.ident) &&
            !query.includes(INTERNAL_PROPS.sourceAnchors.ident)
          ) {
            const rows: unknown[] = [];
            for (const entity of this.entitiesById.values()) {
              if (!this.isEntityRecycled(entity) && entity.props.has(INTERNAL_PROPS.config.ident)) {
                rows.push([
                  {
                    ':db/id': entity.id,
                    ':block/uuid': entity.uuid,
                    ':block/title': entity.title,
                    ':block/created-at': entity.createdAt,
                    [INTERNAL_PROPS.config.ident]: entity.props.get(INTERNAL_PROPS.config.ident),
                  },
                ]);
              }
            }
            return rows;
          }

          if (
            query.includes(BUILTIN_CLASS_IDENTS.property) &&
            query.includes(BUILTIN_CLASS_IDENTS.tag)
          ) {
            return [
              ...Array.from(this.propsById.values()).map((p) => [
                {
                  ':db/id': p.id,
                  ':db/ident': p.ident,
                  ':block/uuid': p.uuid,
                  ':block/title': p.title,
                  ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.property }],
                  ':db/cardinality':
                    p.cardinality === 'many' ? ':db.cardinality/many' : ':db.cardinality/one',
                  ...(p.valueType ? { ':db/valueType': p.valueType } : {}),
                  ':logseq.property/type': p.type,
                  ':logseq.property/hide?': p.hide,
                  ':logseq.property/classes': p.classIds
                    .map((id) => this.tagsById.get(id))
                    .filter((t): t is StoredTag => t !== undefined)
                    .map((t) => ({ ':db/id': t.id, ':db/ident': t.ident })),
                },
              ]),
              ...Array.from(this.tagsById.values()).map((t) => [
                {
                  ':db/id': t.id,
                  ':db/ident': t.ident,
                  ':block/uuid': t.uuid,
                  ':block/title': t.title,
                  ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.tag }],
                  ':logseq.property.class/extends': t.extendsIds
                    .map((id) => this.tagsById.get(id))
                    .filter((e): e is StoredTag => e !== undefined)
                    .map((e) => ({ ':db/id': e.id, ':db/ident': e.ident })),
                  ':logseq.property.class/properties': t.propertyIds
                    .map((id) => this.propsById.get(id))
                    .filter((p): p is StoredProp => p !== undefined)
                    .map((p) => ({ ':db/id': p.id, ':db/ident': p.ident })),
                },
              ]),
            ];
          }

          if (query.includes(':db/valueType :db.type/ref')) {
            const idents = new Set<string>(BUILTIN_REF_ATTRS);
            for (const prop of this.propsById.values()) {
              if (prop.valueType === ':db.type/ref') {
                idents.add(prop.ident);
              }
            }
            return Array.from(idents).map((ident) => [ident]);
          }

          if (query.includes('[?e ?a ')) {
            const targetIds = new Set<number>();
            const matches = query.matchAll(/\[\?e \?a (\d+)\]/g);
            for (const match of matches) {
              targetIds.add(Number(match[1]));
            }
            const filtersRecycled =
              query.includes('(not [?e :logseq.property/deleted-at _])') &&
              query.includes('(not-join [?e]');

            const rows: unknown[] = [];
            for (const tag of this.tagsById.values()) {
              const pulledTag = this.buildPulledSchemaTag(tag);
              for (const propId of tag.propertyIds) {
                if (targetIds.has(propId)) {
                  rows.push([propId, ':logseq.property.class/properties', pulledTag]);
                  rows.push([propId, 'refs', pulledTag]);
                }
              }
              for (const extId of tag.extendsIds) {
                if (targetIds.has(extId)) {
                  rows.push([extId, ':logseq.property.class/extends', pulledTag]);
                }
              }
            }

            for (const prop of this.propsById.values()) {
              const pulledProp = this.buildPulledSchemaProp(prop);
              for (const clsId of prop.classIds) {
                if (targetIds.has(clsId)) {
                  rows.push([clsId, ':logseq.property/classes', pulledProp]);
                }
              }
            }

            for (const entity of this.entitiesById.values()) {
              if (filtersRecycled && this.isEntityRecycled(entity)) {
                continue;
              }
              const pulled = this.buildPulledEntity(entity);
              if (targetIds.has(entity.createdAt)) {
                rows.push([entity.createdAt, 'created-at', pulled]);
              }
              if (!entity.isPage && targetIds.has(entity.pageId)) {
                rows.push([entity.pageId, 'page', pulled]);
              }
              if (entity.parentId !== null && targetIds.has(entity.parentId)) {
                rows.push([entity.parentId, 'parent', pulled]);
              }
              for (const tagId of entity.tagIds) {
                if (targetIds.has(tagId)) {
                  rows.push([tagId, 'tags', pulled]);
                }
              }
              for (const refId of entity.refIds) {
                if (targetIds.has(refId)) {
                  rows.push([refId, 'refs', pulled]);
                }
              }
              if (entity.viewForId !== undefined && targetIds.has(entity.viewForId)) {
                rows.push([entity.viewForId, ':logseq.property/view-for', pulled]);
              }
              for (const [propIdent, val] of entity.props.entries()) {
                const nums = Array.isArray(val) ? val : [val];
                for (const item of nums) {
                  if (typeof item === 'number' && targetIds.has(item)) {
                    rows.push([item, propIdent, pulled]);
                  }
                }
              }
            }

            return rows;
          }

          if (query.includes(LEGACY_ZOTERO_PROP_PREFIX)) {
            const propMatches = Array.from(
              query.matchAll(/\[\?e (:plugin\.property\.logseq-zoterolocal-plugin\/[^\s\]]+) _\]/g),
            ).map((m) => m[1]!);
            const filtersRecycled =
              query.includes('(not [?e :logseq.property/deleted-at _])') &&
              query.includes('(not-join [?e]');
            const rows: unknown[] = [];
            for (const entity of this.entitiesById.values()) {
              if (filtersRecycled && this.isEntityRecycled(entity)) {
                continue;
              }
              const matched = propMatches.some((ident) => entity.props.has(ident));
              if (!matched) {
                continue;
              }
              rows.push([this.buildPulledEntity(entity)]);
            }
            return rows;
          }

          return [];
        },
      },
      Editor: {
        getAllProperties: async () =>
          Array.from(this.propsById.values()).map((p) => ({
            id: p.id,
            uuid: p.uuid,
            ident: p.ident,
            title: p.title,
            ':logseq.property/type': p.type,
            cardinality: p.cardinality === 'many' ? ':db.cardinality/many' : ':db.cardinality/one',
            ...(p.valueType ? { valueType: p.valueType } : {}),
            ':logseq.property/hide?': p.hide,
          })) as unknown as PageEntity[],
        getAllTags: async () =>
          Array.from(this.tagsById.values()).map((t) => ({
            id: t.id,
            uuid: t.uuid,
            ident: t.ident,
            title: t.title,
            name: t.title,
          })) as unknown as PageEntity[],
        upsertBlockProperty: async (
          target: string | number,
          key: string,
          value: unknown,
          opts?: unknown,
        ) => {
          this.opLog.push(`upsertBlockProperty:${String(target)}:${key}`);
          this.upsertCalls.push({ target, key, value, opts });
          if (typeof target === 'number' && this.failUnmountTargetIds.has(target)) {
            throw new Error(`Simulated unmount failure on ${target}`);
          }
          if (typeof target === 'number') {
            const tag = this.tagsById.get(target);
            if (tag && key === ':logseq.property.class/properties' && Array.isArray(value)) {
              tag.propertyIds = value.filter((v): v is number => typeof v === 'number');
              return;
            }
            if (tag && key === ':logseq.property.class/extends' && Array.isArray(value)) {
              tag.extendsIds = value.filter((v): v is number => typeof v === 'number');
              return;
            }
            const prop = this.propsById.get(target);
            if (prop && key === ':logseq.property/classes' && Array.isArray(value)) {
              prop.classIds = value.filter((v): v is number => typeof v === 'number');
              return;
            }
          }
        },
        removeBlockProperty: async (target: string | number, key: string) => {
          this.opLog.push(`removeBlockProperty:${String(target)}:${key}`);
          const entity =
            typeof target === 'string'
              ? this.entitiesByUuid.get(target)
              : this.entitiesById.get(target);
          if (entity) {
            entity.props.delete(key);
          }
        },
        removeBlockTag: async (targetUuid: string, tagIdOrUuid: string | number) => {
          this.opLog.push(`removeBlockTag:${targetUuid}:${String(tagIdOrUuid)}`);
          const entity = this.entitiesByUuid.get(targetUuid);
          if (!entity) {
            return;
          }
          for (const tag of this.tagsById.values()) {
            if (tag.uuid === tagIdOrUuid || tag.ident === tagIdOrUuid || tag.id === tagIdOrUuid) {
              entity.tagIds.delete(tag.id);
              break;
            }
          }
        },
        deletePage: async (uuidOrName: string) => {
          this.opLog.push(`deletePage:${uuidOrName}`);
          if (this.failDeleteUuids.has(uuidOrName)) {
            throw new Error(`Simulated deletePage failure for ${uuidOrName}`);
          }
          for (const prop of this.propsById.values()) {
            if (prop.uuid === uuidOrName || prop.ident === uuidOrName) {
              this.propsById.delete(prop.id);
              this.propsByIdent.delete(prop.ident);
              for (const entity of this.entitiesById.values()) {
                entity.props.delete(prop.ident);
              }
              return;
            }
          }
          for (const tag of this.tagsById.values()) {
            if (tag.uuid === uuidOrName || tag.ident === uuidOrName) {
              this.tagsById.delete(tag.id);
              this.tagsByIdent.delete(tag.ident);
              for (const entity of this.entitiesById.values()) {
                entity.tagIds.delete(tag.id);
              }
              return;
            }
          }
        },
      },
    } as unknown as ILSPluginUser;
  }
}

function createNoopAdapter(
  sourceId: 'readwise-reader' | 'zotero',
  onSyncStart?: () => Effect.Effect<void>,
): SourceAdapter {
  return {
    sourceId,
    verifyCredentials: () => Effect.succeed({ ok: true as const }),
    listCollections: () => Effect.succeed([]),
    fetchSyncBatch: (ctx: SourceSyncContext) =>
      Effect.gen(function* () {
        if (onSyncStart) {
          yield* onSyncStart();
        }
        return {
          bundles: [],
          scanStartedAt: '2027-01-01T12:00:00.000Z',
          watermark:
            sourceId === 'zotero'
              ? { kind: 'zotero' as const, libraryVersion: 1, userId: null }
              : { kind: 'readwise-reader' as const, maxRemoteUpdatedAt: null },
          fetchedItemCount: 0,
          hydratedParentCount: 0,
          skippedByAdmissionCount: 0,
          clearedRetryDocIds: [],
          isFullScan: ctx.isFullRescan,
        };
      }),
    fetchSingleDoc: () => Effect.die('unused in legacy schema cleanup test'),
    advanceCursor: (params) => params.prev,
  };
}

function createControllerForDb(
  db: InMemoryLegacySchemaDb,
  options?: {
    readonly localStateConnected?: boolean;
    readonly onReadwiseSyncStart?: () => Effect.Effect<void>;
  },
) {
  const local = createDefaultGraphLocalState();
  const zoteroConnected = options?.localStateConnected ?? false;
  let settings: LocalPluginSettingsV2 = {
    version: 2,
    byConfigPageUuid: {
      'cfg-page-uuid': {
        sources: {
          'readwise-reader': {
            ...local.sources['readwise-reader'],
            enabled: true,
            accessToken: 'rw_test_token',
          },
          zotero: {
            ...local.sources.zotero,
            enabled: zoteroConnected,
            apiKey: zoteroConnected ? 'zt_test_key' : '',
          },
        },
      },
    },
  };
  const settingsAdapter: LocalSettingsAdapter = {
    read: () => settings,
    write: async (next) => {
      settings = next;
    },
  };
  return createPluginController({
    sdk: db.createSdk(),
    sourceRegistry: createSourceRegistry([
      createNoopAdapter('readwise-reader', options?.onReadwiseSyncStart),
      createNoopAdapter('zotero'),
    ]),
    settingsAdapter,
    now: () => Date.parse('2027-01-01T12:00:00.000Z'),
  });
}

describe('legacy-schema-cleanup-runner', () => {
  it('audits 20 legacy definitions in <= 3 DataScript queries regardless of graph page count', async () => {
    const db = new InMemoryLegacySchemaDb();
    const config = createDefaultGraphConfig();
    db.addConfigPage(config);

    for (let i = 0; i < 5; i += 1) {
      db.addTag(`${LEGACY_ZOTERO_TAG_PREFIX}Tag-${i}`, `Tag ${i}`);
    }
    for (let i = 0; i < 15; i += 1) {
      db.addProp({
        ident: `${LEGACY_ZOTERO_PROP_PREFIX}prop-${i}`,
        title: `Prop ${i}`,
      });
    }
    for (let p = 0; p < 150; p += 1) {
      db.addPage({ title: `Unrelated User Page ${p}` });
    }

    const sdk = db.createSdk();
    const schema = await runEffect(
      loadSchemaCatalog().pipe(Effect.provideService(LogseqSdk, sdk)),
    );
    const candidates = collectLegacySchemaEntities(schema);
    expect(candidates).toHaveLength(20);

    db.resetCounters();
    const refData = await runEffect(
      loadLegacySchemaReferenceData(schema, candidates).pipe(
        Effect.provideService(LogseqSdk, sdk),
      ),
    );
    expect(db.datascriptQueries).toBeLessThanOrEqual(3);
    expect(refData.rawEdges).toEqual([]);
  });

  it('ignores recycled entities, $$$views auto-views, and non-ref integer collisions while detecting real notes and usages', async () => {
    const db = new InMemoryLegacySchemaDb();
    const config = createDefaultGraphConfig();

    const cleanTag = db.addTag(`${LEGACY_ZOTERO_TAG_PREFIX}CleanTag`, 'CleanTag');
    const cleanProp = db.addProp({
      ident: `${LEGACY_ZOTERO_PROP_PREFIX}clean-prop`,
      title: 'clean-prop',
    });
    cleanTag.propertyIds.push(cleanProp.id);

    const recycledOnlyProp = db.addProp({
      ident: `${LEGACY_ZOTERO_PROP_PREFIX}recycled-only`,
      title: 'recycled-only',
    });
    const recycledOnlyTag = db.addTag(`${LEGACY_ZOTERO_TAG_PREFIX}RecycledTag`, 'RecycledTag');

    const notedTag = db.addTag(`${LEGACY_ZOTERO_TAG_PREFIX}NotedTag`, 'NotedTag');
    const propOnNotedTag = db.addProp({
      ident: `${LEGACY_ZOTERO_PROP_PREFIX}mounted-on-noted`,
      title: 'mounted-on-noted',
    });
    notedTag.propertyIds.push(propOnNotedTag.id);

    const protectedProp = db.addProp({
      ident: `${LEGACY_ZOTERO_PROP_PREFIX}protected-doi`,
      title: 'DOI',
    });

    const viewsPage = db.addPage({ title: '$$$views' });
    db.addBlock({
      pageId: viewsPage.id,
      title: 'All',
      viewForId: cleanTag.id,
    });

    const recycledPage = db.addPage({
      title: 'Soft Deleted Paper',
      deletedAt: 1700000000000,
      tagIds: [recycledOnlyTag.id],
      props: { [recycledOnlyProp.ident]: 'old-val' },
    });
    db.addBlock({
      pageId: recycledPage.id,
      title: 'Recycled child block without deleted-at',
      props: { [recycledOnlyProp.ident]: 'child-val' },
    });

    const numericProp = db.addProp({
      ident: ':user.property/custom-score',
      title: 'Score',
      type: 'number',
      valueType: undefined,
    });
    db.addPage({
      title: 'Integer Collision Page',
      createdAt: cleanTag.id,
      props: { [numericProp.ident]: cleanProp.id },
    });

    db.addBlock({
      pageId: notedTag.id,
      parentId: notedTag.id,
      title: 'User note written on NotedTag page',
    });

    const customConfig: GraphSharedConfigV3 = {
      ...config,
      bindings: {
        ...config.bindings,
        props: {
          ...config.bindings.props,
          doi: {
            enabled: true,
            target: { mode: 'existing', ident: protectedProp.ident },
          },
        },
      },
    };
    db.addConfigPage(customConfig);

    const auditOutcome = await runEffect(
      auditLegacyZoteroSchema().pipe(Effect.provideService(LogseqSdk, db.createSdk())),
    );
    expect(auditOutcome.ok).toBe(true);
    if (!auditOutcome.ok) {
      throw new Error('Expected audit to succeed');
    }

    expect(auditOutcome.result.safeToDelete.map((i) => i.entityId).sort((a, b) => a - b)).toEqual(
      [cleanTag.id, cleanProp.id, recycledOnlyTag.id, recycledOnlyProp.id].sort((a, b) => a - b),
    );
    expect(
      auditOutcome.result.inUse.map((i) => ({ id: i.entityId, refCount: i.refCount })),
    ).toEqual([
      { id: notedTag.id, refCount: 1 },
      { id: propOnNotedTag.id, refCount: 1 },
    ]);
    expect(auditOutcome.result.protectedItems.map((i) => i.entityId)).toEqual([protectedProp.id]);
  });

  it('unmounts surviving tags/properties using raw entity IDs preserving third-party IDs and handles both cleanup modes', async () => {
    const db = new InMemoryLegacySchemaDb();
    const baseConfig = createDefaultGraphConfig();

    const safeProp = db.addProp({
      ident: `${LEGACY_ZOTERO_PROP_PREFIX}safe-prop`,
      title: 'safe-prop',
    });
    const inUseProp = db.addProp({
      ident: `${LEGACY_ZOTERO_PROP_PREFIX}in-use-prop`,
      title: 'in-use-prop',
    });
    const onlyMountedProp = db.addProp({
      ident: `${LEGACY_ZOTERO_PROP_PREFIX}only-mounted-prop`,
      title: 'only-mounted-prop',
    });
    const inUseTag = db.addTag(`${LEGACY_ZOTERO_TAG_PREFIX}InUseTag`, 'InUseTag');
    const protectedTag = db.addTag(`${LEGACY_ZOTERO_TAG_PREFIX}ProtectedRef`, 'ProtectedRef');

    const folioTitleProp = db.propsByIdent.get(DEFAULT_PROP_TARGETS.title.ident)!;
    const uncatalogedThirdPartyPropId = 9999;
    const uncatalogedThirdPartyTagId = 8888;

    const survivingTagWithThirdParty = db.addTag(':user.class/SurvivingTag', 'SurvivingTag', {
      propertyIds: [folioTitleProp.id, inUseProp.id, uncatalogedThirdPartyPropId],
      extendsIds: [inUseTag.id, uncatalogedThirdPartyTagId],
    });
    const survivingTagBecomingEmpty = db.addTag(':user.class/EmptyAfterUnmount', 'EmptyAfterUnmount', {
      propertyIds: [onlyMountedProp.id],
    });
    const survivingNodeProp = db.addProp({
      ident: ':user.property/related-item',
      title: 'Related Item',
      type: 'node',
      cardinality: 'many',
      classIds: [inUseTag.id, uncatalogedThirdPartyTagId],
    });

    const activeUserPage = db.addPage({
      title: 'Active Paper',
      tagIds: [inUseTag.id, protectedTag.id],
      props: { [inUseProp.ident]: 'legacy-value' },
    });

    const config: GraphSharedConfigV3 = {
      ...baseConfig,
      bindings: {
        ...baseConfig.bindings,
        tags: {
          ...baseConfig.bindings.tags,
          reference: {
            enabled: true,
            target: { mode: 'existing', ident: protectedTag.ident },
          },
        },
      },
    };
    db.addConfigPage(config);

    const sdk = db.createSdk();

    const unusedOutcome = await runEffect(
      executeLegacyZoteroSchemaCleanup({ mode: 'unused_only' }).pipe(
        Effect.provideService(LogseqSdk, sdk),
      ),
    );
    expect(unusedOutcome.kind).toBe('completed');
    if (unusedOutcome.kind !== 'completed') {
      throw new Error('Expected completed');
    }
    expect(unusedOutcome.report.status).toBe('success');
    expect(unusedOutcome.report.deletedCount).toBe(1);
    expect(unusedOutcome.report.skippedInUseCount).toBe(3);
    expect(unusedOutcome.report.preservedProtectedCount).toBe(1);
    expect(db.propsById.has(safeProp.id)).toBe(false);
    expect(db.propsById.has(inUseProp.id)).toBe(true);
    expect(db.tagsById.has(inUseTag.id)).toBe(true);
    expect(db.tagsById.has(protectedTag.id)).toBe(true);
    expect(activeUserPage.props.has(inUseProp.ident)).toBe(true);

    db.resetCounters();
    const forceOutcome = await runEffect(
      executeLegacyZoteroSchemaCleanup({ mode: 'force_all_unprotected' }).pipe(
        Effect.provideService(LogseqSdk, sdk),
      ),
    );
    expect(forceOutcome.kind).toBe('completed');
    if (forceOutcome.kind !== 'completed') {
      throw new Error('Expected completed');
    }
    expect(forceOutcome.report.status).toBe('success');
    expect(forceOutcome.report.deletedCount).toBe(3);
    expect(forceOutcome.report.skippedInUseCount).toBe(0);
    expect(forceOutcome.report.preservedProtectedCount).toBe(1);
    expect(forceOutcome.report.failures).toEqual([]);

    expect(db.propsById.has(inUseProp.id)).toBe(false);
    expect(db.propsById.has(onlyMountedProp.id)).toBe(false);
    expect(db.tagsById.has(inUseTag.id)).toBe(false);
    expect(db.tagsById.has(protectedTag.id)).toBe(true);

    expect(activeUserPage.props.has(inUseProp.ident)).toBe(false);
    expect(activeUserPage.tagIds.has(inUseTag.id)).toBe(false);
    expect(activeUserPage.tagIds.has(protectedTag.id)).toBe(true);

    expect(survivingTagWithThirdParty.propertyIds).toEqual([
      folioTitleProp.id,
      uncatalogedThirdPartyPropId,
    ]);
    expect(survivingTagWithThirdParty.extendsIds).toEqual([uncatalogedThirdPartyTagId]);
    expect(survivingTagBecomingEmpty.propertyIds).toEqual([]);
    expect(survivingNodeProp.classIds).toEqual([uncatalogedThirdPartyTagId]);

    const emptyResetCall = db.upsertCalls.find(
      (call) =>
        call.target === survivingTagBecomingEmpty.id &&
        call.key === ':logseq.property.class/properties',
    );
    expect(emptyResetCall).toEqual({
      target: survivingTagBecomingEmpty.id,
      key: ':logseq.property.class/properties',
      value: [],
      opts: { entityId: true, reset: true },
    });
  });

  it('records per-item delete/unmount failures without reporting success and converges on idempotent retry', async () => {
    const db = new InMemoryLegacySchemaDb();
    db.addConfigPage(createDefaultGraphConfig());

    const propOk = db.addProp({
      ident: `${LEGACY_ZOTERO_PROP_PREFIX}ok-prop`,
      title: 'ok-prop',
    });
    const propFail = db.addProp({
      ident: `${LEGACY_ZOTERO_PROP_PREFIX}fail-prop`,
      title: 'fail-prop',
    });
    db.failDeleteUuids.add(propFail.uuid);

    const sdk = db.createSdk();
    const first = await runEffect(
      executeLegacyZoteroSchemaCleanup({ mode: 'unused_only' }).pipe(
        Effect.provideService(LogseqSdk, sdk),
      ),
    );
    expect(first.kind).toBe('completed');
    if (first.kind !== 'completed') {
      throw new Error('Expected completed');
    }
    expect(first.report.status).toBe('partial_failure');
    expect(first.report.deletedCount).toBe(1);
    expect(first.report.failures).toHaveLength(1);
    expect(first.report.failures[0]).toMatchObject({
      entityId: propFail.id,
      ident: propFail.ident,
      shortSuffix: '/fail-prop',
      title: 'fail-prop',
      kind: 'property',
    });
    expect(db.propsById.has(propOk.id)).toBe(false);
    expect(db.propsById.has(propFail.id)).toBe(true);

    db.failDeleteUuids.clear();
    const retry = await runEffect(
      executeLegacyZoteroSchemaCleanup({ mode: 'unused_only' }).pipe(
        Effect.provideService(LogseqSdk, sdk),
      ),
    );
    expect(retry.kind).toBe('completed');
    if (retry.kind !== 'completed') {
      throw new Error('Expected completed');
    }
    expect(retry.report.status).toBe('success');
    expect(retry.report.deletedCount).toBe(1);
    expect(retry.report.failures).toEqual([]);
    expect(db.propsById.has(propFail.id)).toBe(false);
  });

  it('works via FolioController without Zotero connected, rejects invalid config, enforces WriteLane exclusivity, and refreshes schemaCatalog', async () => {
    const db = new InMemoryLegacySchemaDb();
    const config = createDefaultGraphConfig();
    db.addConfigPage(config);
    const legacyProp = db.addProp({
      ident: `${LEGACY_ZOTERO_PROP_PREFIX}unused-key`,
      title: 'unused-key',
    });

    const controller = createControllerForDb(db, { localStateConnected: false });
    await controller.boot();
    expect(controller.getSnapshot().graph.status).toBe('ready');
    expect(controller.getSnapshot().sources.zotero.status).toBe('disconnected');
    expect(controller.getSnapshot().schemaCatalog?.propertiesByIdent.has(legacyProp.ident)).toBe(
      true,
    );

    const audit = await controller.auditLegacyZoteroSchema();
    expect(audit.ok).toBe(true);
    if (!audit.ok) {
      throw new Error('Expected audit to succeed while Zotero is disconnected');
    }
    expect(audit.result.safeToDelete.map((i) => i.ident)).toEqual([legacyProp.ident]);

    const cleanup = await controller.runLegacyZoteroSchemaCleanup('unused_only');
    expect(cleanup.ok).toBe(true);
    if (!cleanup.ok) {
      throw new Error('Expected cleanup to succeed');
    }
    expect(cleanup.report.deletedCount).toBe(1);
    expect(controller.getSnapshot().legacySchemaCleanup.status).toBe('idle');
    expect(controller.getSnapshot().legacySchemaCleanup.lastReport?.runId).toBe(
      cleanup.report.runId,
    );
    expect(controller.getSnapshot().schemaCatalog?.propertiesByIdent.has(legacyProp.ident)).toBe(
      false,
    );

    await controller.dispose();
  });

  it('rejects audit and cleanup when config is invalid or another main operation holds WriteLane', async () => {
    const invalidDb = new InMemoryLegacySchemaDb();
    const baseCfg = createDefaultGraphConfig();
    invalidDb.addConfigPage({
      ...baseCfg,
      bindings: {
        ...baseCfg.bindings,
        props: {
          ...baseCfg.bindings.props,
          title: {
            enabled: true,
            target: { mode: 'existing', ident: ':user.property/does-not-exist' },
          },
        },
      },
    });

    const invalidController = createControllerForDb(invalidDb);
    await invalidController.boot();
    expect(invalidController.getSnapshot().graph.status).toBe('invalid_config');

    const invalidAudit = await invalidController.auditLegacyZoteroSchema();
    expect(invalidAudit.ok).toBe(false);
    if (!invalidAudit.ok) {
      expect(invalidAudit.error.code).toBe('INVALID_CONFIG_BINDINGS');
      expect(invalidAudit.error.descriptor.kind).toBe('config_bindings_invalid');
    }
    const invalidCleanup = await invalidController.runLegacyZoteroSchemaCleanup('unused_only');
    expect(invalidCleanup.ok).toBe(false);
    if (!invalidCleanup.ok) {
      expect(invalidCleanup.error.code).toBe('INVALID_CONFIG_BINDINGS');
    }
    expect(invalidController.getSnapshot().graph.status).toBe('invalid_config');
    await invalidController.dispose();

    const busyDb = new InMemoryLegacySchemaDb();
    busyDb.addConfigPage(createDefaultGraphConfig());
    const syncStarted = Deferred.makeUnsafe<void>();
    const releaseSync = Deferred.makeUnsafe<void>();
    const busyController = createControllerForDb(busyDb, {
      onReadwiseSyncStart: () =>
        Effect.gen(function* () {
          yield* Deferred.succeed(syncStarted, undefined);
          yield* Deferred.await(releaseSync);
        }),
    });

    await busyController.boot();
    const syncPromise = busyController.triggerSync('readwise-reader', 'manual');
    await runEffect(Deferred.await(syncStarted));

    const busyResult = await busyController.runLegacyZoteroSchemaCleanup('unused_only');
    expect(busyResult.ok).toBe(false);
    if (!busyResult.ok) {
      expect(busyResult.error.code).toBe('MAIN_OPERATION_BUSY');
      expect(busyResult.error.descriptor.kind).toBe('main_operation_busy');
    }

    Effect.runSync(Deferred.succeed(releaseSync, undefined));
    await syncPromise;
    await busyController.dispose();
  });

  it('rejects uninitialized graph with SCHEMA_NOT_INITIALIZED', async () => {
    const db = new InMemoryLegacySchemaDb();
    const controller = createControllerForDb(db);
    await controller.boot();
    expect(controller.getSnapshot().graph.status).toBe('uninitialized');

    const audit = await controller.auditLegacyZoteroSchema();
    expect(audit.ok).toBe(false);
    if (!audit.ok) {
      expect(audit.error.code).toBe(SOURCE_ERROR_CODES.schemaNotInitialized);
    }
    await controller.dispose();
  });

  it('validates shared scope only during audit/cleanup and reconciles live schema catalog after cleanup', async () => {
    const db = new InMemoryLegacySchemaDb();
    const deleteProp = (ident: string) => {
      const prop = db.propsByIdent.get(ident);
      if (prop) {
        db.propsByIdent.delete(prop.ident);
        db.propsById.delete(prop.id);
      }
    };
    deleteProp(DEFAULT_PROP_TARGETS['reader-url'].ident);
    db.addConfigPage(createDefaultGraphConfig());
    db.addProp({
      ident: `${LEGACY_ZOTERO_PROP_PREFIX}unused-temp`,
      title: 'Unused Legacy Temp',
    });

    const controller = createControllerForDb(db, { localStateConnected: true });
    try {
      await controller.boot();
      expect(controller.getSnapshot().graph.status).toBe('ready');
      expect(controller.getSnapshot().sourceSchemaReadiness['readwise-reader'].status).toBe('unready');
      expect(controller.getSnapshot().sourceSchemaReadiness.zotero.status).toBe('ready');
      expect(controller.getSnapshot().sources.zotero.status).toBe('idle');

      const auditRes = await controller.auditLegacyZoteroSchema();
      expect(auditRes.ok).toBe(true);
      if (auditRes.ok) {
        expect(auditRes.result.safeToDelete.map((item) => item.shortSuffix)).toContain(
          '/unused-temp',
        );
      }

      deleteProp(DEFAULT_PROP_TARGETS['zotero-url'].ident);
      const cleanupRes = await controller.runLegacyZoteroSchemaCleanup('unused_only');
      expect(cleanupRes.ok).toBe(true);
      expect(controller.getSnapshot().graph.status).toBe('ready');
      expect(controller.getSnapshot().sourceSchemaReadiness.zotero.status).toBe('unready');
      expect(controller.getSnapshot().sources.zotero).toMatchObject({
        status: 'disconnected',
        reason: 'schema_uninitialized',
      });
      expect(controller.getSnapshot().localState?.sources.zotero.enabled).toBe(false);
    } finally {
      await controller.dispose();
    }
  });
});
