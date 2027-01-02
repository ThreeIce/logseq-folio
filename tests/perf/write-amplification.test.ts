import { performance } from 'node:perf_hooks';
import type {
  BlockEntity,
  IBatchBlock,
  ILSPluginUser,
  PageEntity,
} from '@logseq/libs/dist/LSPlugin';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import { describe, expect, it } from 'vitest';
import { createDefaultGraphConfig, type GraphSharedConfigV3 } from '../../src/config/graph-config';
import type { LocalPluginSettingsV2 } from '../../src/config/local-config';
import { makeAnchorKey, makeContainerMapKey } from '../../src/domain/anchors';
import {
  BUILTIN_CLASS_IDENTS,
  DEFAULT_PROP_TARGETS,
  INTERNAL_PROPS,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  TAG_SPECS,
  createAllEnabledPropsMap,
} from '../../src/domain/schema-specs';
import type {
  AnchorKey,
  GraphSchemaCatalog,
  GraphSnapshot,
  RemoteDocBundle,
  ResolvedBindings,
  SnapshotAnchoredPage,
  SnapshotContainerBlock,
  SnapshotManagedBlock,
  SnapshotPageCandidate,
} from '../../src/domain/types';
import { LogseqSdk } from '../../src/logseq/logseq-sdk';
import { loadGraphSnapshot } from '../../src/logseq/snapshot-loader';
import { makeReadwiseAuthError, type SourceError } from '../../src/sources/readwise/errors';
import type {
  RawReaderItem,
  ReaderHttpClient,
  ReaderListPageResponse,
  ReaderListParams,
} from '../../src/sources/readwise/http-client';
import {
  computeDocFingerprint,
  computeHighlightFingerprint,
  formatPageFingerprints,
} from '../../src/reconcile/fingerprint';
import { reconcileBatch } from '../../src/reconcile/reconcile-batch';
import { makeCatalogStorageFromPort } from '../../src/catalog/storage';
import type { CatalogStoragePort } from '../../src/catalog/types';
import {
  createPluginController,
  type LocalSettingsAdapter,
} from '../../src/runtime/folio-controller';
import { createReadwiseSourceAdapter } from '../../src/sources/readwise/adapter';
import { createReadwiseCatalogDriver } from '../../src/sources/readwise/catalog-driver';
import { collectActiveBoundPropIdents } from '../../src/runtime/sync-runner';

interface StoredProperty {
  id: number;
  uuid: string;
  ident: string;
  key: string;
  title: string;
  type: string;
  cardinality: 'one' | 'many';
  valueType?: string;
  hide: boolean;
  hideEmptyValue?: boolean;
  classes: string[];
}

interface StoredTag {
  id: number;
  uuid: string;
  ident: string;
  title: string;
  extendsIdents: string[];
  propertyIdents: string[];
}

interface StoredEntity {
  id: number;
  uuid: string;
  title: string;
  createdAt: number;
  isPage: boolean;
  pageId: number;
  parentId: number | null;
  journalDay?: number;
  tagIdents: Set<string>;
  props: Map<string, unknown>;
  childrenIds: number[];
}

class BenchLogseqDb {
  readonly graphKey: string;
  private nextId = 100;
  private nextRefId = 800000;
  private nextCreatedAt = 1000;
  readonly propsByIdent = new Map<string, StoredProperty>();
  readonly tagsByIdent = new Map<string, StoredTag>();
  readonly entitiesById = new Map<number, StoredEntity>();
  readonly entitiesByUuid = new Map<string, StoredEntity>();
  writeCalls = 0;
  writeCallsByOp: Record<string, number> = {};
  datascriptQueries = 0;

  constructor(graphKey: string) {
    this.graphKey = graphKey;
  }

  resetCounters(): void {
    this.writeCalls = 0;
    this.writeCallsByOp = {};
    this.datascriptQueries = 0;
  }

  private recordWrite(op: string): void {
    this.writeCalls += 1;
    this.writeCallsByOp[op] = (this.writeCallsByOp[op] ?? 0) + 1;
  }

  private inferValueType(type: string): string | undefined {
    return type === 'json' || type === 'datetime' ? undefined : ':db.type/ref';
  }

  createUserProperty(ident: string, title: string, type = 'default'): StoredProperty {
    const id = this.nextId++;
    const prop: StoredProperty = {
      id,
      uuid: `user-prop-${id}`,
      ident,
      key: ident.split('/')[1] ?? ident,
      title,
      type,
      cardinality: 'one',
      valueType: this.inferValueType(type),
      hide: false,
      classes: [],
    };
    this.propsByIdent.set(ident, prop);
    return prop;
  }

  findByAnchor(anchor: string): StoredEntity | undefined {
    for (const entity of this.entitiesById.values()) {
      const anchors = entity.props.get(INTERNAL_PROPS.sourceAnchors.ident);
      if (Array.isArray(anchors) && anchors.includes(anchor)) {
        return entity;
      }
    }
    return undefined;
  }

  private encodePropForQ2(ident: string, rawValue: unknown, query: string): unknown {
    const prop = this.propsByIdent.get(ident);
    if (!prop) {
      return rawValue;
    }
    if (prop.type === 'node') {
      const ids = Array.isArray(rawValue) ? rawValue : [rawValue];
      const pullsUuid = query.includes(`{${ident} [:db/id :block/uuid :logseq.property/deleted-at]}`);
      return ids.map((id) => {
        const entity = typeof id === 'number' ? this.entitiesById.get(id) : undefined;
        return pullsUuid && entity ? { id, uuid: entity.uuid } : { id };
      });
    }
    if (prop.type === 'date') {
      return typeof rawValue === 'number' ? { id: rawValue } : rawValue;
    }
    if (prop.type === 'datetime' || prop.type === 'json') {
      return rawValue;
    }
    if (prop.valueType === ':db.type/ref') {
      const usesNestedPull = query.includes(`{${ident} [:db/id :block/title :block/content]}`);
      const encodeSingle = (v: unknown): Record<string, unknown> => {
        const refId = this.nextRefId++;
        return usesNestedPull ? { 'db/id': refId, 'block/title': String(v) } : { 'db/id': refId };
      };
      if (prop.cardinality === 'many') {
        const arr = Array.isArray(rawValue) ? rawValue : [rawValue];
        return arr.map(encodeSingle);
      }
      return encodeSingle(rawValue);
    }
    return rawValue;
  }

  private resolveTag(ref: string | number): StoredTag | undefined {
    for (const tag of this.tagsByIdent.values()) {
      if (tag.uuid === ref || tag.ident === ref || tag.id === ref) {
        return tag;
      }
    }
    return undefined;
  }

  private findPropById(id: number): StoredProperty | undefined {
    for (const prop of this.propsByIdent.values()) {
      if (prop.id === id) {
        return prop;
      }
    }
    return undefined;
  }

  createSdk(): ILSPluginUser {
    return {
      App: {
        checkCurrentIsDbGraph: async () => true,
        getCurrentGraph: async () => ({
          url: this.graphKey,
          name: this.graphKey,
          path: `/graphs/${this.graphKey}`,
        }),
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
              if (entity.props.has(INTERNAL_PROPS.config.ident)) {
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
              ...Array.from(this.propsByIdent.values()).map((p) => [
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
                  ...(p.hideEmptyValue !== undefined
                    ? { ':logseq.property/hide-empty-value': p.hideEmptyValue }
                    : {}),
                  ':logseq.property/classes': p.classes.map((ident) => ({ ':db/ident': ident })),
                },
              ]),
              ...Array.from(this.tagsByIdent.values()).map((t) => [
                {
                  ':db/id': t.id,
                  ':db/ident': t.ident,
                  ':block/uuid': t.uuid,
                  ':block/title': t.title,
                  ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.tag }],
                  ':logseq.property.class/extends': t.extendsIdents.map((ident) => ({
                    ':db/ident': ident,
                  })),
                  ':logseq.property.class/properties': t.propertyIdents.map((ident) => ({
                    ':db/ident': ident,
                  })),
                },
              ]),
            ];
          }
          if (query.includes(INTERNAL_PROPS.sourceAnchors.ident)) {
            const rows: unknown[] = [];
            for (const entity of this.entitiesById.values()) {
              const isManaged =
                entity.props.has(INTERNAL_PROPS.config.ident) ||
                entity.props.has(INTERNAL_PROPS.sourceAnchors.ident) ||
                entity.props.has(INTERNAL_PROPS.containerRole.ident);
              if (!isManaged) {
                continue;
              }
              const tagRefs: Array<{ id: number }> = [];
              for (const tagIdent of entity.tagIdents) {
                const tag = this.tagsByIdent.get(tagIdent);
                if (tag) {
                  tagRefs.push({ id: tag.id });
                }
              }
              const record: Record<string, unknown> = {
                'db/id': entity.id,
                'block/uuid': entity.uuid,
                'block/title': entity.title,
                'block/created-at': entity.createdAt,
                'block/tags': tagRefs,
              };
              if (!entity.isPage) {
                record['block/page'] = { 'db/id': entity.pageId };
                if (entity.parentId !== null) {
                  record['block/parent'] = { 'db/id': entity.parentId };
                }
              }
              for (const [propIdent, rawVal] of entity.props) {
                if (!query.includes(propIdent)) {
                  continue;
                }
                const bareKey = propIdent.startsWith(':') ? propIdent.slice(1) : propIdent;
                record[bareKey] = this.encodePropForQ2(propIdent, rawVal, query);
              }
              rows.push([record]);
            }
            return rows;
          }
          if (query.includes(':block/journal-day')) {
            const rows: unknown[] = [];
            for (const entity of this.entitiesById.values()) {
              if (!entity.isPage) {
                continue;
              }
              rows.push([
                {
                  ':db/id': entity.id,
                  ':block/uuid': entity.uuid,
                  ':block/title': entity.title,
                  ...(entity.journalDay !== undefined
                    ? { ':block/journal-day': entity.journalDay }
                    : {}),
                },
              ]);
            }
            return rows;
          }
          if (query.includes('?tagIdent')) {
            const rows: unknown[] = [];
            for (const entity of this.entitiesById.values()) {
              if (!entity.isPage) {
                continue;
              }
              for (const tagIdent of entity.tagIdents) {
                rows.push([entity.id, tagIdent]);
              }
            }
            return rows;
          }
          return [];
        },
      },
      Editor: {
        getAllProperties: async () =>
          Array.from(this.propsByIdent.values()).map((p) => ({
            id: p.id,
            uuid: p.uuid,
            ident: p.ident,
            title: p.title,
            name: p.key,
            ':logseq.property/type': p.type,
            cardinality:
              p.cardinality === 'many' ? ':db.cardinality/many' : ':db.cardinality/one',
            ...(p.valueType ? { valueType: p.valueType } : {}),
            ':logseq.property/hide?': p.hide,
          })) as unknown as PageEntity[],
        getAllTags: async () =>
          Array.from(this.tagsByIdent.values()).map((t) => ({
            id: t.id,
            uuid: t.uuid,
            ident: t.ident,
            title: t.title,
            name: t.title,
          })) as unknown as PageEntity[],
        getProperty: async (key: string) => {
          for (const p of this.propsByIdent.values()) {
            if (p.key === key || p.ident === key) {
              return { id: p.id, uuid: p.uuid, ident: p.ident, title: p.title } as unknown as PageEntity;
            }
          }
          return null;
        },
        upsertProperty: async (
          key: string,
          schema: { type?: string; cardinality?: string; hide?: boolean },
        ) => {
          this.recordWrite('upsertProperty');
          const ident = `:plugin.property.logseq-folio/${key}`;
          const existing = this.propsByIdent.get(ident);
          if (existing) {
            existing.title = key;
            return {
              id: existing.id,
              uuid: existing.uuid,
              ident: existing.ident,
              title: existing.title,
            } as unknown as PageEntity;
          }
          const id = this.nextId++;
          const type = schema?.type ?? 'default';
          const prop: StoredProperty = {
            id,
            uuid: `prop-uuid-${key}-${id}`,
            ident,
            key,
            title: key,
            type,
            cardinality: schema?.cardinality === 'many' ? 'many' : 'one',
            valueType: this.inferValueType(type),
            hide: Boolean(schema?.hide),
            classes: [],
          };
          this.propsByIdent.set(ident, prop);
          return { id, uuid: prop.uuid, ident, title: key } as unknown as PageEntity;
        },
        getTag: async (identOrName: string) => {
          const found = this.resolveTag(identOrName);
          return found
            ? ({ id: found.id, uuid: found.uuid, ident: found.ident, title: found.title } as unknown as PageEntity)
            : null;
        },
        createTag: async (name: string) => {
          this.recordWrite('createTag');
          const ident = `:plugin.class.logseq-folio/${name}`;
          const existing = this.tagsByIdent.get(ident);
          if (existing) {
            return {
              id: existing.id,
              uuid: existing.uuid,
              ident: existing.ident,
              title: existing.title,
            } as unknown as PageEntity;
          }
          const id = this.nextId++;
          const tag: StoredTag = {
            id,
            uuid: `tag-uuid-${name}-${id}`,
            ident,
            title: name,
            extendsIdents: [],
            propertyIdents: [],
          };
          this.tagsByIdent.set(ident, tag);
          return { id, uuid: tag.uuid, ident, title: name } as unknown as PageEntity;
        },
        addTagExtends: async (childUuid: string, parentUuid: string) => {
          this.recordWrite('addTagExtends');
          const child = this.resolveTag(childUuid);
          const parent = this.resolveTag(parentUuid);
          if (child && parent && !child.extendsIdents.includes(parent.ident)) {
            child.extendsIdents.push(parent.ident);
          }
        },
        addTagProperty: async (tagId: number, propIdent: string) => {
          this.recordWrite('addTagProperty');
          const tag = this.resolveTag(tagId);
          if (tag && !tag.propertyIdents.includes(propIdent)) {
            tag.propertyIdents.push(propIdent);
          }
        },
        getPage: async (nameOrUuid: string) => {
          const byUuid = this.entitiesByUuid.get(nameOrUuid);
          if (byUuid && byUuid.isPage) {
            return { id: byUuid.id, uuid: byUuid.uuid, title: byUuid.title } as unknown as PageEntity;
          }
          const lower = nameOrUuid.toLowerCase();
          for (const entity of this.entitiesById.values()) {
            if (entity.isPage && entity.title.toLowerCase() === lower) {
              return { id: entity.id, uuid: entity.uuid, title: entity.title } as unknown as PageEntity;
            }
          }
          return null;
        },
        createPage: async (title: string, _props?: unknown, opts?: { customUUID?: string }) => {
          this.recordWrite('createPage');
          const lower = title.toLowerCase();
          for (const entity of this.entitiesById.values()) {
            if (entity.isPage && entity.title.toLowerCase() === lower) {
              return { id: entity.id, uuid: entity.uuid, title: entity.title } as unknown as PageEntity;
            }
          }
          const id = this.nextId++;
          const uuid = opts?.customUUID ?? `page-uuid-${id}`;
          const page: StoredEntity = {
            id,
            uuid,
            title,
            createdAt: this.nextCreatedAt++,
            isPage: true,
            pageId: id,
            parentId: null,
            tagIdents: new Set([BUILTIN_CLASS_IDENTS.page]),
            props: new Map(),
            childrenIds: [],
          };
          this.entitiesById.set(id, page);
          this.entitiesByUuid.set(uuid, page);
          return { id, uuid, title } as unknown as PageEntity;
        },
        createJournalPage: async (yyyyMmDd: string) => {
          this.recordWrite('createJournalPage');
          const journalDay = Number(yyyyMmDd.replaceAll('-', ''));
          for (const entity of this.entitiesById.values()) {
            if (entity.isPage && entity.journalDay === journalDay) {
              return { id: entity.id, uuid: entity.uuid, title: entity.title } as unknown as PageEntity;
            }
          }
          const id = this.nextId++;
          const uuid = `journal-uuid-${journalDay}`;
          const page: StoredEntity = {
            id,
            uuid,
            title: yyyyMmDd,
            createdAt: this.nextCreatedAt++,
            isPage: true,
            pageId: id,
            parentId: null,
            journalDay,
            tagIdents: new Set([BUILTIN_CLASS_IDENTS.page]),
            props: new Map(),
            childrenIds: [],
          };
          this.entitiesById.set(id, page);
          this.entitiesByUuid.set(uuid, page);
          return { id, uuid, title: yyyyMmDd } as unknown as PageEntity;
        },
        insertBlock: async (
          parentUuid: string,
          content: string,
          opts?: { customUUID?: string; sibling?: boolean; before?: boolean },
        ) => {
          this.recordWrite('insertBlock');
          const parent = this.entitiesByUuid.get(parentUuid);
          if (!parent) {
            throw new Error(`Parent ${parentUuid} not found`);
          }
          const id = this.nextId++;
          const uuid = opts?.customUUID ?? `blk-uuid-${id}`;
          const block: StoredEntity = {
            id,
            uuid,
            title: content,
            createdAt: this.nextCreatedAt++,
            isPage: false,
            pageId: parent.isPage ? parent.id : parent.pageId,
            parentId: parent.id,
            tagIdents: new Set(),
            props: new Map(),
            childrenIds: [],
          };
          this.entitiesById.set(id, block);
          this.entitiesByUuid.set(uuid, block);
          if (opts?.before === true && opts?.sibling === false) {
            parent.childrenIds.unshift(id);
          } else {
            parent.childrenIds.push(id);
          }
          return { id, uuid, title: content } as unknown as BlockEntity;
        },
        insertBatchBlock: async (parentUuid: string, batch: IBatchBlock | IBatchBlock[]) => {
          this.recordWrite('insertBatchBlock');
          const rootParent = this.entitiesByUuid.get(parentUuid);
          if (!rootParent) {
            throw new Error(`Parent ${parentUuid} not found`);
          }
          const list = Array.isArray(batch) ? batch : [batch];
          const flat: BlockEntity[] = [];
          const visit = (parent: StoredEntity, items: IBatchBlock[]): void => {
            for (const item of items) {
              const id = this.nextId++;
              const uuid = `batch-blk-${id}`;
              const block: StoredEntity = {
                id,
                uuid,
                title: item.content,
                createdAt: this.nextCreatedAt++,
                isPage: false,
                pageId: parent.isPage ? parent.id : parent.pageId,
                parentId: parent.id,
                tagIdents: new Set(),
                props: new Map(),
                childrenIds: [],
              };
              this.entitiesById.set(id, block);
              this.entitiesByUuid.set(uuid, block);
              parent.childrenIds.push(id);
              flat.push({ id, uuid, title: item.content } as unknown as BlockEntity);
              if (item.children && item.children.length > 0) {
                visit(block, item.children);
              }
            }
          };
          visit(rootParent, list);
          return flat;
        },
        updateBlock: async (target: string | number, title: string) => {
          this.recordWrite('updateBlock');
          if (typeof target === 'number') {
            const prop = this.findPropById(target);
            if (prop) {
              prop.title = title;
              return;
            }
          }
          const entity =
            typeof target === 'number'
              ? this.entitiesById.get(target)
              : this.entitiesByUuid.get(target);
          if (!entity) {
            throw new Error(`Target ${String(target)} not found`);
          }
          entity.title = title;
        },
        upsertBlockProperty: async (target: string | number, key: string, value: unknown) => {
          this.recordWrite('upsertBlockProperty');
          if (typeof target === 'number' && key === ':logseq.property/hide-empty-value') {
            const prop = this.findPropById(target);
            if (prop) {
              prop.hideEmptyValue = Boolean(value);
              return;
            }
          }
          if (typeof target === 'number' && key === ':logseq.property.class/properties') {
            const tag = this.resolveTag(target);
            if (tag && Array.isArray(value)) {
              const idents: string[] = [];
              for (const propId of value) {
                const prop = typeof propId === 'number' ? this.findPropById(propId) : undefined;
                if (prop) {
                  idents.push(prop.ident);
                }
              }
              tag.propertyIdents = idents;
              return;
            }
          }
          const entity =
            typeof target === 'number'
              ? this.entitiesById.get(target)
              : this.entitiesByUuid.get(target);
          if (!entity) {
            throw new Error(`Target ${String(target)} not found`);
          }
          entity.props.set(key, value);
        },
        removeBlockProperty: async (target: string | number, key: string) => {
          this.recordWrite('removeBlockProperty');
          const entity =
            typeof target === 'number'
              ? this.entitiesById.get(target)
              : this.entitiesByUuid.get(target);
          if (entity) {
            entity.props.delete(key);
          }
        },
        addBlockTag: async (targetUuid: string, tagId: string | number) => {
          this.recordWrite('addBlockTag');
          const entity = this.entitiesByUuid.get(targetUuid);
          const tag = this.resolveTag(tagId);
          if (entity && tag) {
            entity.tagIdents.add(tag.ident);
          }
        },
      },
    } as unknown as ILSPluginUser;
  }
}

class BenchReaderServer implements Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> {
  readonly itemsById = new Map<string, RawReaderItem>();

  upsert(item: RawReaderItem): void {
    this.itemsById.set(String(item.id), item);
  }

  verifyAuth(token: string): Effect.Effect<boolean, SourceError> {
    if (token.trim() !== 'rw_bench_token') {
      return Effect.fail(makeReadwiseAuthError('Unauthorized'));
    }
    return Effect.succeed(true);
  }

  listPage(
    token: string,
    params: ReaderListParams = {},
  ): Effect.Effect<ReaderListPageResponse, SourceError> {
    return Effect.suspend(() => {
      if (token.trim() !== 'rw_bench_token') {
        return Effect.fail(makeReadwiseAuthError('Unauthorized'));
      }
      if (params.id) {
        const found = this.itemsById.get(params.id);
        return Effect.succeed({
          count: found ? 1 : 0,
          nextPageCursor: null,
          results: found ? [found] : [],
        });
      }
      let filtered = Array.from(this.itemsById.values());
      if (params.location) {
        filtered = filtered.filter(
          (item) =>
            item.category !== 'highlight' &&
            item.category !== 'note' &&
            item.location === params.location,
        );
      }
      if (params.category) {
        filtered = filtered.filter((item) => item.category === params.category);
      }
      if (params.updatedAfter) {
        const threshold = Date.parse(params.updatedAfter);
        filtered = filtered.filter((item) => {
          const rawTs = item.updated_at ?? item.saved_at ?? item.created_at;
          return typeof rawTs === 'string' && Date.parse(rawTs) >= threshold;
        });
      }
      return Effect.succeed({ count: filtered.length, nextPageCursor: null, results: filtered });
    });
  }
}

function createNoopClock(nowMs: number): Clock.Clock {
  return {
    currentTimeMillisUnsafe: () => nowMs,
    currentTimeMillis: Effect.succeed(nowMs),
    monotonicTimeNanosUnsafe: () => BigInt(Math.floor(nowMs)) * 1_000_000n,
    monotonicTimeNanos: Effect.succeed(BigInt(Math.floor(nowMs)) * 1_000_000n),
    currentTimeNanosUnsafe: () => BigInt(Math.floor(nowMs)) * 1_000_000n,
    currentTimeNanos: Effect.succeed(BigInt(Math.floor(nowMs)) * 1_000_000n),
    sleep: () => Effect.never,
  };
}

async function setupControllerWithDocs(
  docCount: number,
  highlightsPerDoc: number,
  updatedAtForDoc?: (index: number) => string,
) {
  const db = new BenchLogseqDb(`bench-graph-${docCount}`);
  const reader = new BenchReaderServer();
  const baseTs = '2026-12-05T10:00:00.000Z';

  for (let d = 0; d < docCount; d += 1) {
    const docId = `doc_${String(d).padStart(3, '0')}`;
    const docTs = updatedAtForDoc ? updatedAtForDoc(d) : baseTs;
    reader.upsert({
      id: docId,
      parent_id: null,
      category: 'article',
      location: 'later',
      title: `Benchmark Article ${d}`,
      author: `Author ${d % 10}`,
      source_url: `https://example.com/articles/${d}`,
      site_name: `Journal ${d % 5}`,
      summary: `Summary for benchmark article ${d}`,
      published_date: '2026-11-15',
      saved_at: '2026-12-05T08:00:00.000Z',
      url: `https://read.readwise.io/read/${docId}`,
      notes: `Document note for article ${d}`,
      updated_at: docTs,
    });
    for (let h = 0; h < highlightsPerDoc; h += 1) {
      const hlId = `hl_${docId}_${h}`;
      reader.upsert({
        id: hlId,
        parent_id: docId,
        category: 'highlight',
        content: `Highlight ${h} of article ${d}`,
        notes: h === 0 ? `Note on highlight ${h}` : '',
        url: `https://read.readwise.io/read/${hlId}`,
        location_offset: (h + 1) * 100,
        created_at: '2026-12-05T09:00:00.000Z',
        updated_at: docTs,
      });
    }
  }

  let storedSettings: LocalPluginSettingsV2 = { version: 2, byConfigPageUuid: {} };
  const settingsAdapter: LocalSettingsAdapter = {
    read: () => storedSettings,
    write: async (next) => {
      storedSettings = next;
    },
  };
  const nowMs = Date.parse(baseTs);
  const memStore = new Map<string, string>();
  const port: CatalogStoragePort = {
    async readText(key: string) {
      return memStore.get(key) ?? null;
    },
    async writeText(key: string, content: string) {
      memStore.set(key, content);
    },
    async remove(key: string) {
      memStore.delete(key);
    },
  };
  const catalogStorage = makeCatalogStorageFromPort(port);
  const catalogDriver = createReadwiseCatalogDriver(reader, catalogStorage);
  const sourceAdapter = createReadwiseSourceAdapter(reader, { catalog: catalogDriver });
  const controller = createPluginController({
    sdk: db.createSdk(),
    sourceAdapter,
    catalogStorageShape: catalogStorage,
    settingsAdapter,
    clock: createNoopClock(nowMs),
    now: () => nowMs,
  });

  await controller.boot();
  const initRes = await controller.initializeSchema(createDefaultGraphConfig(baseTs));
  expect(initRes.ok).toBe(true);
  const srcInitRes = await controller.initializeSourceSchema('readwise-reader');
  expect(srcInitRes.ok).toBe(true);
  const saveRes = await controller.enableSource('readwise-reader', {
    token: 'rw_bench_token',
    pollIntervalMinutes: 30,
  });
  expect(saveRes.ok).toBe(true);
  const initialSync = await controller.triggerSync('readwise-reader', 'manual');
  expect(initialSync?.kind).toBe('completed');
  return { db, reader, controller };
}

function buildScaleFixture(docCount: number, highlightsPerDoc: number): {
  readonly bundles: readonly RemoteDocBundle[];
  readonly snapshot: GraphSnapshot;
  readonly bindings: ResolvedBindings;
} {
  const enabledProps = { ...createAllEnabledPropsMap(), readwiseTags: false };
  const propertiesByIdent = new Map<string, GraphSchemaCatalog['propertiesByIdent'] extends ReadonlyMap<string, infer V> ? V : never>();
  const tagsByIdent = new Map<string, GraphSchemaCatalog['tagsByIdent'] extends ReadonlyMap<string, infer V> ? V : never>();

  let nextId = 10;
  const boundProps = {} as Record<(typeof PUBLIC_PROP_SLOTS)[number], ResolvedBindings['props'][keyof ResolvedBindings['props']]>;
  for (const slot of PUBLIC_PROP_SLOTS) {
    const spec = PROP_SPECS[slot];
    const targetSpec = DEFAULT_PROP_TARGETS[spec.defaultKey];
    if (!enabledProps[slot]) {
      boundProps[slot] = { slot, enabled: false };
      continue;
    }
    if (!propertiesByIdent.has(targetSpec.ident)) {
      const entityId = nextId++;
      propertiesByIdent.set(targetSpec.ident, {
        entityId,
        uuid: `prop-${targetSpec.key}`,
        ident: targetSpec.ident,
        title: targetSpec.displayName,
        type: spec.type,
        cardinality: spec.cardinality,
        classes: [],
      });
    }
    const prop = propertiesByIdent.get(targetSpec.ident)!;
    boundProps[slot] = {
      slot,
      enabled: true,
      ident: prop.ident,
      mode: 'default',
      defaultKey: spec.defaultKey,
      existsInGraph: true,
      entityId: prop.entityId,
      uuid: prop.uuid,
      displayName: prop.title,
      type: spec.type,
      cardinality: spec.cardinality,
    };
  }

  const boundTags = {} as Record<(typeof PUBLIC_TAG_SLOTS)[number], ResolvedBindings['tags'][keyof ResolvedBindings['tags']]>;
  for (const slot of PUBLIC_TAG_SLOTS) {
    const spec = TAG_SPECS[slot];
    const entityId = nextId++;
    tagsByIdent.set(spec.defaultIdent, {
      entityId,
      uuid: `tag-${slot}`,
      ident: spec.defaultIdent,
      title: spec.defaultName,
      extendsIdents: [],
      propertyIdents: [],
    });
    boundTags[slot] = {
      slot,
      enabled: true,
      ident: spec.defaultIdent,
      mode: 'default',
      existsInGraph: true,
      entityId,
      uuid: `tag-${slot}`,
      displayName: spec.defaultName,
    };
  }

  const bindings: ResolvedBindings = {
    tags: boundTags,
    props: boundProps,
    nodeBindings: {
      author: {
        slot: 'author',
        propIdent: DEFAULT_PROP_TARGETS.author.ident,
        allowedBusinessTagIdents: [],
        effectiveAllowedTagIdents: new Set(),
        defaultNewTagIdent: null,
      },
    },
  };

  const authorPageId = nextId++;
  const authorCandidate: SnapshotPageCandidate = {
    entityId: authorPageId,
    uuid: 'author-shared-uuid',
    title: 'Shared Author',
    aliases: [],
    tagIdents: [BUILTIN_CLASS_IDENTS.page],
    effectiveTagIdents: new Set([BUILTIN_CLASS_IDENTS.page]),
  };

  const allPages: SnapshotPageCandidate[] = [authorCandidate];
  const pagesByLowerTitle = new Map<string, SnapshotPageCandidate[]>([
    ['shared author', [authorCandidate]],
  ]);
  const pagesBySourceAnchor = new Map<AnchorKey, SnapshotAnchoredPage>();
  const managedBlocksBySourceAnchor = new Map<AnchorKey, SnapshotManagedBlock>();
  const containersByPageAndRole = new Map<string, SnapshotContainerBlock>();
  const bundles: RemoteDocBundle[] = [];

  for (let d = 0; d < docCount; d += 1) {
    const docId = `scale_doc_${d}`;
    const docAnchor = makeAnchorKey('readwise-reader', 'doc', docId);
    const pageEntityId = nextId++;
    const pageUuid = `scale-page-${d}`;
    const savedAt = '2026-12-05T08:00:00.000Z';
    const docMeta = {
      sourceId: 'readwise-reader' as const,
      remoteDocId: docId,
      title: `Scale Document ${d}`,
      authors: ['Shared Author'],
      sourceUrl: `https://example.com/scale/${d}`,
      publication: 'Scale Press',
      summary: `Summary ${d}`,
      publishedDate: '2026-11-10',
      savedAt,
      tags: [] as readonly string[],
      sourceItemUrl: `https://read.readwise.io/read/${docId}`,
      location: 'later',
      category: 'article',
      updatedAt: '2026-12-05T10:00:00.000Z',
    };

    const docFp = formatPageFingerprints(
      new Map([['readwise-reader', computeDocFingerprint(docMeta, enabledProps)]]),
    );
    const publicProps = new Map<string, unknown>([
      [DEFAULT_PROP_TARGETS.title.ident, docMeta.title],
      [DEFAULT_PROP_TARGETS.author.ident, [authorPageId]],
      [DEFAULT_PROP_TARGETS['source-url'].ident, docMeta.sourceUrl],
      [DEFAULT_PROP_TARGETS.publication.ident, docMeta.publication],
      [DEFAULT_PROP_TARGETS.summary.ident, docMeta.summary],
      [DEFAULT_PROP_TARGETS['published-date'].ident, docMeta.publishedDate],
      [DEFAULT_PROP_TARGETS['saved-at'].ident, Date.parse(savedAt)],
      [DEFAULT_PROP_TARGETS['folio-sources'].ident, ['Readwise']],
      [DEFAULT_PROP_TARGETS['reader-url'].ident, docMeta.sourceItemUrl],
    ]);

    pagesBySourceAnchor.set(docAnchor, {
      entityId: pageEntityId,
      uuid: pageUuid,
      title: docMeta.title,
      sourceAnchors: [docAnchor],
      tagIdents: [BUILTIN_CLASS_IDENTS.page, TAG_SPECS.reference.defaultIdent],
      syncFingerprint: docFp,
      syncBaseline: {
        v: 1,
        sources: {
          'readwise-reader': {
            [DEFAULT_PROP_TARGETS.author.ident]: ['author-shared-uuid'],
            [DEFAULT_PROP_TARGETS['folio-sources'].ident]: ['Readwise'],
          },
        },
      },
      publicProps,
    });

    const pageCandidate: SnapshotPageCandidate = {
      entityId: pageEntityId,
      uuid: pageUuid,
      title: docMeta.title,
      aliases: [],
      tagIdents: [BUILTIN_CLASS_IDENTS.page, TAG_SPECS.reference.defaultIdent],
      effectiveTagIdents: new Set([BUILTIN_CLASS_IDENTS.page, TAG_SPECS.reference.defaultIdent]),
    };
    allPages.push(pageCandidate);
    pagesByLowerTitle.set(docMeta.title.toLowerCase(), [pageCandidate]);

    const containerId = nextId++;
    containersByPageAndRole.set(makeContainerMapKey(pageEntityId, 'highlights'), {
      entityId: containerId,
      uuid: `scale-container-${d}`,
      pageEntityId,
      parentEntityId: pageEntityId,
      role: 'highlights',
      title: 'Highlights',
    });

    const highlights = [];
    for (let h = 0; h < highlightsPerDoc; h += 1) {
      const hlId = `scale_hl_${d}_${h}`;
      const hlAnchor = makeAnchorKey('readwise-reader', 'highlight', hlId);
      const hl = {
        sourceId: 'readwise-reader' as const,
        remoteHighlightId: hlId,
        text: `Highlight ${h} on document ${d}`,
        note: '',
        tags: [] as readonly string[],
        sourceItemUrl: `https://read.readwise.io/read/${hlId}`,
        sortOrder: {
          locationOffset: h * 10,
          createdAt: '2026-12-05T09:00:00.000Z',
          remoteHighlightId: hlId,
        },
        updatedAt: '2026-12-05T10:00:00.000Z',
      };
      highlights.push(hl);

      managedBlocksBySourceAnchor.set(hlAnchor, {
        entityId: nextId++,
        uuid: `scale-hl-uuid-${d}-${h}`,
        pageEntityId,
        parentEntityId: containerId,
        title: hl.text,
        sourceAnchors: [hlAnchor],
        tagIdents: [TAG_SPECS.highlight.defaultIdent],
        syncFingerprint: computeHighlightFingerprint(hl, enabledProps),
        publicProps: new Map<string, unknown>([
          [DEFAULT_PROP_TARGETS['reader-url'].ident, hl.sourceItemUrl],
        ]),
      });
    }

    bundles.push({
      doc: docMeta,
      documentNotes: [],
      highlights,
      isCompleteChildrenSnapshot: true,
    });
  }

  return {
    bundles,
    bindings,
    snapshot: {
      schema: { propertiesByIdent, tagsByIdent },
      configPage: null,
      pagesBySourceAnchor,
      managedBlocksBySourceAnchor,
      containersByPageAndRole,
      allPages,
      pagesByLowerTitle,
      pagesByLowerAlias: new Map(),
    },
  };
}

describe('write-amplification and scale regression suite', () => {
  it('enforces strictly 0 DB write calls on full No-op sync over 20 already-synced docs', async () => {
    const { db, controller } = await setupControllerWithDocs(20, 3);
    db.resetCounters();

    const start = performance.now();
    const outcome = await controller.triggerSync('readwise-reader', 'manual');
    const elapsedMs = performance.now() - start;

    expect(outcome?.kind).toBe('completed');
    if (outcome?.kind === 'completed') {
      expect(outcome.report.status).toBe('success');
      expect(outcome.report.admittedDocCount).toBe(20);
      expect(outcome.report.noOpDocs).toBe(20);
      expect(outcome.report.totalWriteCalls).toBe(0);
    }
    expect(db.writeCalls).toBe(0);

    console.info(
      `[perf] full-noop-20-docs: totalWriteCalls=${db.writeCalls}, datascriptQueries=${db.datascriptQueries}, elapsed=${elapsedMs.toFixed(2)}ms`,
    );
  });

  it('enforces <= 2 DB write calls on single highlight text edit in a multi-highlight doc', async () => {
    const { db, reader, controller } = await setupControllerWithDocs(1, 5);

    reader.upsert({
      id: 'hl_doc_000_2',
      parent_id: 'doc_000',
      category: 'highlight',
      content: 'Edited highlight 2 text',
      notes: '',
      url: 'https://read.readwise.io/read/hl_doc_000_2',
      location_offset: 300,
      created_at: '2026-12-05T09:00:00.000Z',
      updated_at: '2026-12-05T10:05:00.000Z',
    });

    db.resetCounters();
    const outcome = await controller.triggerSync('readwise-reader', 'manual');

    expect(outcome?.kind).toBe('completed');
    if (outcome?.kind === 'completed') {
      expect(outcome.report.status).toBe('success');
      expect(outcome.report.totalWriteCalls).toBeLessThanOrEqual(2);
      expect(outcome.report.totalWriteCalls).toBe(2);
    }
    expect(db.writeCalls).toBeLessThanOrEqual(2);
    expect(db.writeCallsByOp).toEqual({
      updateBlock: 1,
      upsertBlockProperty: 1,
    });

    console.info(
      `[perf] single-highlight-edit: totalWriteCalls=${db.writeCalls}, ops=${JSON.stringify(db.writeCallsByOp)}`,
    );
  });

  it('enforces <= 1 property write call on rebind single-field backfill without rewriting fingerprint', async () => {
    const { db, reader, controller } = await setupControllerWithDocs(3, 2, (idx) =>
      idx === 1 ? '2026-12-05T10:00:00.000Z' : '2026-12-05T09:50:00.000Z',
    );
    db.createUserProperty(':user.property/custom-publication', 'Custom Publication', 'default');

    const cfg = controller.getSnapshot().graphConfig!;
    const reboundConfig: GraphSharedConfigV3 = {
      ...cfg,
      bindings: {
        ...cfg.bindings,
        props: {
          ...cfg.bindings.props,
          publication: {
            enabled: true,
            target: { mode: 'existing', ident: ':user.property/custom-publication' },
          },
        },
      },
    };
    const saveRes = await controller.saveSchemaConfig(reboundConfig);
    expect(saveRes.ok).toBe(true);

    const targetPage = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_001'))!;
    const fpBefore = targetPage.props.get(INTERNAL_PROPS.syncFingerprint.ident);

    reader.upsert({
      id: 'doc_001',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Benchmark Article 1',
      author: 'Author 1',
      source_url: 'https://example.com/articles/1',
      site_name: 'Journal 1',
      summary: 'Summary for benchmark article 1',
      published_date: '2026-11-15',
      saved_at: '2026-12-05T08:00:00.000Z',
      url: 'https://read.readwise.io/read/doc_001',
      notes: 'Document note for article 1',
      updated_at: '2026-12-05T10:05:00.000Z',
    });

    db.resetCounters();
    const outcome = await controller.triggerSync('readwise-reader', 'manual');

    expect(outcome?.kind).toBe('completed');
    if (outcome?.kind === 'completed') {
      expect(outcome.report.status).toBe('success');
      expect(outcome.report.totalWriteCalls).toBe(1);
    }
    expect(db.writeCalls).toBe(1);
    expect(db.writeCallsByOp).toEqual({ upsertBlockProperty: 1 });
    expect(targetPage.props.get(':user.property/custom-publication')).toBe('Journal 1');
    expect(targetPage.props.get(INTERNAL_PROPS.syncFingerprint.ident)).toBe(fpBefore);

    console.info(
      `[perf] rebind-single-field-backfill: totalWriteCalls=${db.writeCalls}, ops=${JSON.stringify(db.writeCallsByOp)}`,
    );
  });

  it('enforces strictly <= 4 datascriptQuery calls for bulk snapshot loading across 5 vs 60 synced docs', async () => {
    const small = await setupControllerWithDocs(5, 3);
    const large = await setupControllerWithDocs(60, 5);

    const smallActiveProps = collectActiveBoundPropIdents(small.controller.getSnapshot().graphConfig!);
    small.db.resetCounters();
    const smallSnap = await Effect.runPromise(
      loadGraphSnapshot(smallActiveProps).pipe(Effect.provide(LogseqSdk.layer(small.db.createSdk()))),
    );
    const smallQueries = small.db.datascriptQueries;

    const largeActiveProps = collectActiveBoundPropIdents(large.controller.getSnapshot().graphConfig!);
    large.db.resetCounters();
    const start = performance.now();
    const largeSnap = await Effect.runPromise(
      loadGraphSnapshot(largeActiveProps).pipe(Effect.provide(LogseqSdk.layer(large.db.createSdk()))),
    );
    const elapsedMs = performance.now() - start;
    const largeQueries = large.db.datascriptQueries;

    expect(smallSnap.pagesBySourceAnchor.size).toBe(5);
    expect(largeSnap.pagesBySourceAnchor.size).toBe(60);
    expect(largeSnap.managedBlocksBySourceAnchor.size).toBe(420);
    expect(smallQueries).toBeLessThanOrEqual(4);
    expect(largeQueries).toBeLessThanOrEqual(4);
    expect(largeQueries).toBe(smallQueries);

    console.info(
      `[perf] bulk-snapshot-loader: 5-doc queries=${smallQueries}, 60-doc(300hl) queries=${largeQueries}, loadElapsed=${elapsedMs.toFixed(2)}ms`,
    );
  });

  it('reconciles 500 synced docs + 2,500 highlights as 0 MutationOps in < 150ms', async () => {
    const { bundles, snapshot, bindings } = buildScaleFixture(500, 5);

    const start = performance.now();
    const result = await reconcileBatch(bundles, {
      snapshot,
      bindings,
    });
    const elapsedMs = performance.now() - start;

    const totalOps = result.plans.reduce((sum, plan) => sum + plan.ops.length, 0);
    expect(result.plans).toHaveLength(500);
    expect(result.nodePageOps).toHaveLength(0);
    expect(totalOps).toBe(0);
    expect(result.plans.every((plan) => plan.isNoOp)).toBe(true);
    expect(elapsedMs).toBeLessThan(150);

    console.info(
      `[perf] reconcile-scale-500x2500: plans=${result.plans.length}, totalOps=${totalOps}, elapsed=${elapsedMs.toFixed(2)}ms`,
    );
  });

  it('performs one-time upgrade sync-baseline backfill at <= 1 write per upgraded page and 0 writes on next sync', async () => {
    const { db, controller } = await setupControllerWithDocs(5, 2);

    for (let d = 0; d < 5; d += 1) {
      const docId = `doc_${String(d).padStart(3, '0')}`;
      const page = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', docId))!;
      page.props.delete(INTERNAL_PROPS.syncBaseline.ident);
    }

    db.resetCounters();
    const upgradeSync = await controller.triggerSync('readwise-reader', 'manual');
    expect(upgradeSync?.kind).toBe('completed');
    if (upgradeSync?.kind === 'completed') {
      expect(upgradeSync.report.status).toBe('success');
      expect(upgradeSync.report.totalWriteCalls).toBeLessThanOrEqual(5);
      expect(upgradeSync.report.totalWriteCalls).toBe(5);
    }
    expect(db.writeCalls).toBe(5);
    expect(db.writeCallsByOp).toEqual({ upsertBlockProperty: 5 });

    db.resetCounters();
    const followUpSync = await controller.triggerSync('readwise-reader', 'manual');
    expect(followUpSync?.kind).toBe('completed');
    if (followUpSync?.kind === 'completed') {
      expect(followUpSync.report.status).toBe('success');
      expect(followUpSync.report.noOpDocs).toBe(5);
      expect(followUpSync.report.totalWriteCalls).toBe(0);
    }
    expect(db.writeCalls).toBe(0);

    console.info(
      `[perf] upgrade-baseline-backfill-5-docs: upgradeWrites=5, nextSyncWrites=${db.writeCalls}`,
    );
  });
});
