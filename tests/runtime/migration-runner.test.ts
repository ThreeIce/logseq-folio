import type {
  BlockEntity,
  IBatchBlock,
  ILSPluginUser,
  PageEntity,
} from '@logseq/libs/dist/LSPlugin';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import { describe, expect, it, vi } from 'vitest';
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
import type { RemoteDocBundle } from '../../src/domain/types';
import { SOURCE_ERROR_CODES } from '../../src/i18n/descriptors';
import { loadLegacyMigrationCandidates } from '../../src/logseq/legacy-zotero-repo';
import { LogseqSdk } from '../../src/logseq/logseq-sdk';
import { loadSchemaCatalog } from '../../src/logseq/snapshot-loader';
import {
  LEGACY_LOCATOR_PROP_IDENTS,
  LEGACY_ZOTERO_PROP_PREFIX,
  LEGACY_ZOTERO_TAG_PREFIX,
  collectProtectedLegacySchema,
} from '../../src/migration/protected-legacy-schema';
import {
  createPluginController,
  type LocalSettingsAdapter,
} from '../../src/runtime/folio-controller';
import {
  executeZoteroLocalMigration,
  prescanZoteroLocalMigration,
} from '../../src/runtime/migration-runner';
import { createSourceRegistry } from '../../src/sources/registry';
import {
  SourceAuthError,
  SourceNotFoundError,
  SourceRateLimitError,
  SourceTransientError,
  type SourceAdapter,
  type SourceError,
  type SourceNotFoundReason,
  type SourceSingleDocContext,
  type SourceSyncContext,
} from '../../src/sources/types';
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
  deletedAt?: number;
  tagIdents: Set<string>;
  props: Map<string, unknown>;
}

class InMemoryMigrationDb {
  private nextId = 100;
  private nextRefId = 900000;
  private nextCreatedAt = 1000;
  readonly propsByIdent = new Map<string, StoredProp>();
  readonly tagsByIdent = new Map<string, StoredTag>();
  readonly entitiesById = new Map<number, StoredEntity>();
  readonly entitiesByUuid = new Map<string, StoredEntity>();
  readonly opLog: string[] = [];
  datascriptQueries = 0;
  writeCalls = 0;
  failOnWritePredicate?: (op: string, uuid: string, key?: string) => boolean;

  constructor() {
    this.seedBaseSchema();
  }

  resetCounters(): void {
    this.datascriptQueries = 0;
    this.writeCalls = 0;
    this.opLog.length = 0;
  }

  private seedBaseSchema(): void {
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
    for (const slot of PUBLIC_PROP_SLOTS) {
      const target = DEFAULT_PROP_TARGETS[
        createDefaultGraphConfig().bindings.props[slot].target.mode === 'default'
          ? (createDefaultGraphConfig().bindings.props[slot].target as { defaultKey: keyof typeof DEFAULT_PROP_TARGETS }).defaultKey
          : 'title'
      ];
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
    this.addTag(`${LEGACY_ZOTERO_TAG_PREFIX}Zotero`, 'Zotero');
    this.addProp({
      ident: LEGACY_LOCATOR_PROP_IDENTS.zoteroCode,
      title: 'zotero-code',
      type: 'default',
      cardinality: 'one',
      hide: false,
    });
    this.addProp({
      ident: LEGACY_LOCATOR_PROP_IDENTS.key,
      title: 'key',
      type: 'default',
      cardinality: 'one',
      hide: false,
    });
    this.addProp({
      ident: LEGACY_LOCATOR_PROP_IDENTS.libraryLink,
      title: 'library-link',
      type: 'url',
      cardinality: 'one',
      hide: false,
    });
    this.addProp({
      ident: `${LEGACY_ZOTERO_PROP_PREFIX}cite-key`,
      title: 'cite-key',
      type: 'default',
      cardinality: 'one',
      hide: false,
    });
    this.addProp({
      ident: `${LEGACY_ZOTERO_PROP_PREFIX}doi`,
      title: 'doi',
      type: 'default',
      cardinality: 'one',
      hide: false,
    });
    this.addProp({
      ident: `${LEGACY_ZOTERO_PROP_PREFIX}zotero-attachment-key`,
      title: 'zotero-attachment-key',
      type: 'default',
      cardinality: 'one',
      hide: false,
    });
  }

  addProp(spec: {
    readonly ident: string;
    readonly title: string;
    readonly type: string;
    readonly cardinality: 'one' | 'many';
    readonly hide?: boolean;
    readonly classes?: string[];
  }): StoredProp {
    const id = this.nextId++;
    const prop: StoredProp = {
      id,
      uuid: `prop-uuid-${id}`,
      ident: spec.ident,
      title: spec.title,
      type: spec.type,
      cardinality: spec.cardinality,
      valueType: spec.type === 'json' || spec.type === 'datetime' ? undefined : ':db.type/ref',
      hide: spec.hide ?? false,
      classes: spec.classes ?? [],
    };
    this.propsByIdent.set(spec.ident, prop);
    return prop;
  }

  addTag(ident: string, title: string): StoredTag {
    const id = this.nextId++;
    const tag: StoredTag = {
      id,
      uuid: `tag-uuid-${id}`,
      ident,
      title,
      extendsIdents: [],
      propertyIdents: [],
    };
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
    readonly tagIdents?: readonly string[];
    readonly props?: Readonly<Record<string, unknown>>;
    readonly deletedAt?: number;
  }): StoredEntity {
    const id = this.nextId++;
    const uuid = spec.uuid ?? `page-uuid-${id}`;
    const entity: StoredEntity = {
      id,
      uuid,
      title: spec.title,
      createdAt: this.nextCreatedAt++,
      isPage: true,
      pageId: id,
      parentId: null,
      ...(spec.deletedAt !== undefined ? { deletedAt: spec.deletedAt } : {}),
      tagIdents: new Set([BUILTIN_CLASS_IDENTS.page, ...(spec.tagIdents ?? [])]),
      props: new Map(Object.entries(spec.props ?? {})),
    };
    this.entitiesById.set(id, entity);
    this.entitiesByUuid.set(uuid, entity);
    return entity;
  }

  addChildBlock(spec: {
    readonly pageId: number;
    readonly parentId?: number;
    readonly title: string;
    readonly uuid?: string;
    readonly tagIdents?: readonly string[];
    readonly props?: Readonly<Record<string, unknown>>;
    readonly deletedAt?: number;
  }): StoredEntity {
    const id = this.nextId++;
    const uuid = spec.uuid ?? `block-uuid-${id}`;
    const entity: StoredEntity = {
      id,
      uuid,
      title: spec.title,
      createdAt: this.nextCreatedAt++,
      isPage: false,
      pageId: spec.pageId,
      parentId: spec.parentId ?? spec.pageId,
      ...(spec.deletedAt !== undefined ? { deletedAt: spec.deletedAt } : {}),
      tagIdents: new Set(spec.tagIdents ?? []),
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
      const page = this.entitiesById.get(entity.pageId);
      if (page?.deletedAt !== undefined) {
        return true;
      }
    }
    return false;
  }

  private encodePropForPull(ident: string, rawValue: unknown, query: string): unknown {
    const prop = this.propsByIdent.get(ident);
    if (!prop) {
      return rawValue;
    }
    if (prop.type === 'node') {
      const ids = Array.isArray(rawValue) ? rawValue : [rawValue];
      const pullsUuid = query.includes(
        `{${ident} [:db/id :block/uuid :logseq.property/deleted-at]}`,
      );
      return ids.map((id) => {
        const entity = typeof id === 'number' ? this.entitiesById.get(id) : undefined;
        return pullsUuid && entity
          ? {
              ':db/id': id,
              ':block/uuid': entity.uuid,
              ...(entity.deletedAt !== undefined
                ? { ':logseq.property/deleted-at': entity.deletedAt }
                : {}),
            }
          : { ':db/id': id };
      });
    }
    if (prop.type === 'json' || prop.type === 'datetime' || prop.type === 'date') {
      return rawValue;
    }
    if (prop.valueType === ':db.type/ref') {
      const nested = query.includes(`{${ident} [:db/id :block/title :block/content]}`);
      const encodeSingle = (v: unknown) =>
        nested
          ? { ':db/id': this.nextRefId++, ':block/title': String(v) }
          : { ':db/id': this.nextRefId++ };
      if (prop.cardinality === 'many' || Array.isArray(rawValue)) {
        const arr = Array.isArray(rawValue) ? rawValue : [rawValue];
        return arr.map(encodeSingle);
      }
      return encodeSingle(rawValue);
    }
    return rawValue;
  }

  private resolveTagRef(tagIdOrIdent: string): StoredTag | undefined {
    for (const tag of this.tagsByIdent.values()) {
      if (tag.uuid === tagIdOrIdent || tag.ident === tagIdOrIdent) {
        return tag;
      }
    }
    return undefined;
  }

  private checkWriteFail(op: string, uuid: string, key?: string): void {
    if (this.failOnWritePredicate?.(op, uuid, key)) {
      throw new Error(`Injected write failure on ${op}(${uuid}, ${key ?? ''})`);
    }
  }

  createSdk(): ILSPluginUser {
    return {
      App: {
        checkCurrentIsDbGraph: async () => true,
        getCurrentGraph: async () => ({
          url: 'logseq_db_migration_test',
          name: 'logseq_db_migration_test',
          path: '/graphs/logseq_db_migration_test',
        }),
        getUserConfigs: async () => ({ preferredLanguage: 'en' }),
      },
      UI: {
        showMsg: async () => '',
      },
      DB: {
        datascriptQuery: async (query: string) => {
          this.datascriptQueries += 1;

          if (query.includes(':block/uuid #uuid')) {
            const existing: Array<[string]> = [];
            for (const entity of this.entitiesById.values()) {
              if (query.includes(`"${entity.uuid.toLowerCase()}"`)) {
                existing.push([entity.uuid]);
              }
            }
            return existing;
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

          if (
            query.includes(INTERNAL_PROPS.config.ident) &&
            !query.includes(INTERNAL_PROPS.sourceAnchors.ident)
          ) {
            const rows: unknown[] = [];
            for (const entity of this.entitiesById.values()) {
              if (this.isEntityRecycled(entity)) continue;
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

          if (query.includes('?p ?tagIdent')) {
            const rows: Array<[number, string]> = [];
            for (const entity of this.entitiesById.values()) {
              if (!entity.isPage || this.isEntityRecycled(entity)) continue;
              for (const tagIdent of entity.tagIdents) {
                rows.push([entity.id, tagIdent]);
              }
            }
            return rows;
          }

          if (query.includes(':block/journal-day')) {
            const rows: unknown[] = [];
            for (const entity of this.entitiesById.values()) {
              if (!entity.isPage || this.isEntityRecycled(entity)) continue;
              rows.push([
                {
                  ':db/id': entity.id,
                  ':block/uuid': entity.uuid,
                  ':block/title': entity.title,
                },
              ]);
            }
            return rows;
          }

          if (query.includes('(pull ?b [')) {
            const rows: unknown[] = [];
            for (const entity of this.entitiesById.values()) {
              if (entity.isPage || this.isEntityRecycled(entity)) continue;
              let matched = false;
              const record: Record<string, unknown> = {
                ':db/id': entity.id,
                ':block/uuid': entity.uuid,
                ':block/page': { ':db/id': entity.pageId },
              };
              for (const [k, v] of entity.props.entries()) {
                if (k.startsWith(LEGACY_ZOTERO_PROP_PREFIX) && query.includes(`[?b ${k} _]`)) {
                  matched = true;
                }
                if (query.includes(k)) {
                  record[k] = this.encodePropForPull(k, v, query);
                }
              }
              if (matched) {
                rows.push([record]);
              }
            }
            return rows;
          }

          if (query.includes('(pull ?p [') && query.includes(LEGACY_ZOTERO_PROP_PREFIX)) {
            const rows: unknown[] = [];
            for (const entity of this.entitiesById.values()) {
              if (!entity.isPage || this.isEntityRecycled(entity)) continue;
              let matched = false;
              for (const locIdent of Object.values(LEGACY_LOCATOR_PROP_IDENTS)) {
                if (query.includes(`[?p ${locIdent} _]`) && entity.props.has(locIdent)) {
                  matched = true;
                }
              }
              if (!matched) continue;
              const record: Record<string, unknown> = {
                ':db/id': entity.id,
                ':block/uuid': entity.uuid,
                ':block/title': entity.title,
                ':block/created-at': entity.createdAt,
                ':block/tags': Array.from(entity.tagIdents).map((ident) => ({ ':db/ident': ident })),
              };
              for (const [k, v] of entity.props.entries()) {
                if (query.includes(k)) {
                  record[k] = this.encodePropForPull(k, v, query);
                }
              }
              rows.push([record]);
            }
            return rows;
          }

          if (query.includes(INTERNAL_PROPS.sourceAnchors.ident)) {
            const rows: unknown[] = [];
            for (const entity of this.entitiesById.values()) {
              if (this.isEntityRecycled(entity)) continue;
              const isManaged =
                entity.props.has(INTERNAL_PROPS.config.ident) ||
                entity.props.has(INTERNAL_PROPS.sourceAnchors.ident) ||
                entity.props.has(INTERNAL_PROPS.containerRole.ident);
              if (!isManaged) continue;
              const record: Record<string, unknown> = {
                ':db/id': entity.id,
                ':block/uuid': entity.uuid,
                ':block/title': entity.title,
                ':block/created-at': entity.createdAt,
                ':block/page': { ':db/id': entity.pageId },
                ...(entity.parentId !== null ? { ':block/parent': { ':db/id': entity.parentId } } : {}),
                ':block/tags': Array.from(entity.tagIdents).map((ident) => {
                  const tag = this.tagsByIdent.get(ident);
                  return tag ? { ':db/id': tag.id, ':db/ident': ident } : { ':db/ident': ident };
                }),
              };
              for (const [k, v] of entity.props.entries()) {
                if (query.includes(k)) {
                  record[k] = this.encodePropForPull(k, v, query);
                }
              }
              rows.push([record]);
            }
            return rows;
          }

          return [];
        },
      },
      Editor: {
        getAllProperties: async () =>
          Array.from(this.propsByIdent.values()).map(
            (p) =>
              ({
                id: p.id,
                uuid: p.uuid,
                ident: p.ident,
                title: p.title,
                type: p.type,
                cardinality: p.cardinality,
              }) as unknown as PageEntity,
          ),
        getAllTags: async () =>
          Array.from(this.tagsByIdent.values()).map(
            (t) =>
              ({
                id: t.id,
                uuid: t.uuid,
                ident: t.ident,
                title: t.title,
              }) as unknown as PageEntity,
          ),
        getProperty: async (key: string) => {
          const found = this.propsByIdent.get(key);
          return found ? ({ id: found.id, uuid: found.uuid, ident: found.ident } as unknown as BlockEntity) : null;
        },
        upsertProperty: async (key: string) => {
          this.writeCalls += 1;
          this.opLog.push(`upsertProperty:${key}`);
          return { id: 1, uuid: `up-${key}` } as unknown as BlockEntity;
        },
        createPage: async (
          title: string,
          _props?: Record<string, unknown>,
          opts?: { customUUID?: string },
        ) => {
          this.writeCalls += 1;
          this.opLog.push(`createPage:${title}`);
          const page = this.addPage({ title, ...(opts?.customUUID ? { uuid: opts.customUUID } : {}) });
          return { id: page.id, uuid: page.uuid, title: page.title } as unknown as PageEntity;
        },
        addBlockTag: async (blockUuid: string, tagIdOrIdent: string) => {
          this.checkWriteFail('addBlockTag', blockUuid, tagIdOrIdent);
          this.writeCalls += 1;
          const tag = this.resolveTagRef(tagIdOrIdent);
          const ident = tag?.ident ?? tagIdOrIdent;
          this.opLog.push(`addBlockTag:${blockUuid}:${ident}`);
          const entity = this.entitiesByUuid.get(blockUuid);
          if (entity) {
            entity.tagIdents.add(ident);
          }
        },
        removeBlockTag: async (blockUuid: string, tagIdOrIdent: string) => {
          this.checkWriteFail('removeBlockTag', blockUuid, tagIdOrIdent);
          this.writeCalls += 1;
          const tag = this.resolveTagRef(tagIdOrIdent);
          const ident = tag?.ident ?? tagIdOrIdent;
          this.opLog.push(`removeBlockTag:${blockUuid}:${ident}`);
          const entity = this.entitiesByUuid.get(blockUuid);
          if (entity) {
            entity.tagIdents.delete(ident);
          }
        },
        upsertBlockProperty: async (blockId: string | number, key: string, value: unknown) => {
          const uuid =
            typeof blockId === 'string'
              ? blockId
              : (this.entitiesById.get(blockId)?.uuid ?? String(blockId));
          this.checkWriteFail('upsertBlockProperty', uuid, key);
          this.writeCalls += 1;
          this.opLog.push(`upsertBlockProperty:${uuid}:${key}`);
          const entity =
            typeof blockId === 'string'
              ? this.entitiesByUuid.get(blockId)
              : this.entitiesById.get(blockId);
          if (entity) {
            entity.props.set(key, value);
          }
        },
        removeBlockProperty: async (blockId: string | number, key: string) => {
          const uuid =
            typeof blockId === 'string'
              ? blockId
              : (this.entitiesById.get(blockId)?.uuid ?? String(blockId));
          this.checkWriteFail('removeBlockProperty', uuid, key);
          this.writeCalls += 1;
          this.opLog.push(`removeBlockProperty:${uuid}:${key}`);
          const entity =
            typeof blockId === 'string'
              ? this.entitiesByUuid.get(blockId)
              : this.entitiesById.get(blockId);
          if (entity) {
            entity.props.delete(key);
          }
        },
        updateBlock: async (uuid: string, content: string) => {
          this.checkWriteFail('updateBlock', uuid);
          this.writeCalls += 1;
          this.opLog.push(`updateBlock:${uuid}`);
          const entity = this.entitiesByUuid.get(uuid);
          if (entity) {
            entity.title = content;
          }
        },
        insertBlock: async (
          parentUuid: string,
          content: string,
          opts?: { customUUID?: string },
        ) => {
          this.checkWriteFail('insertBlock', parentUuid);
          this.writeCalls += 1;
          this.opLog.push(`insertBlock:${parentUuid}`);
          const parent = this.entitiesByUuid.get(parentUuid);
          const block = this.addChildBlock({
            pageId: parent ? parent.pageId : 1,
            parentId: parent ? parent.id : 1,
            title: content,
            ...(opts?.customUUID ? { uuid: opts.customUUID } : {}),
          });
          return { id: block.id, uuid: block.uuid, content } as unknown as BlockEntity;
        },
        insertBatchBlock: async (parentUuid: string, batch: IBatchBlock | IBatchBlock[]) => {
          this.checkWriteFail('insertBatchBlock', parentUuid);
          this.writeCalls += 1;
          this.opLog.push(`insertBatchBlock:${parentUuid}`);
          const parent = this.entitiesByUuid.get(parentUuid);
          const list = Array.isArray(batch) ? batch : [batch];
          const created: BlockEntity[] = [];
          const insertRec = (nodes: readonly IBatchBlock[], pId: number): void => {
            for (const node of nodes) {
              const b = this.addChildBlock({
                pageId: parent ? parent.pageId : 1,
                parentId: pId,
                title: node.content,
              });
              created.push({ id: b.id, uuid: b.uuid, content: b.title } as unknown as BlockEntity);
              if (node.children && node.children.length > 0) {
                insertRec(node.children, b.id);
              }
            }
          };
          insertRec(list, parent ? parent.id : 1);
          return created;
        },
        createJournalPage: async (date: string) => {
          const existing = Array.from(this.entitiesById.values()).find(
            (e) => e.isPage && e.title === date,
          );
          if (existing) {
            return { id: existing.id, uuid: existing.uuid, title: existing.title } as unknown as PageEntity;
          }
          const page = this.addPage({ title: date });
          return { id: page.id, uuid: page.uuid, title: page.title } as unknown as PageEntity;
        },
      },
    } as unknown as ILSPluginUser;
  }
}

function makeZoteroBundle(
  key: string,
  overrides: Partial<RemoteDocBundle['doc']> = {},
): RemoteDocBundle {
  return {
    doc: {
      sourceId: 'zotero',
      remoteDocId: key,
      title: `Zotero Paper ${key}`,
      authors: ['Ada Lovelace'],
      allAuthors: ['Ada Lovelace'],
      sourceUrl: `https://example.org/${key}`,
      publication: 'Journal of Migration',
      summary: `Summary for ${key}`,
      publishedDate: '2024-03-15',
      savedAt: '2026-12-01T10:00:00Z',
      doi: `10.1000/${key}`,
      isbn: null,
      citationKey: `key_${key}`,
      tags: ['ZoteroTag'],
      manualTags: ['ZoteroTag'],
      collections: [{ segments: ['Research', 'AI'] }],
      sourceItemUrl: `zotero://select/library/items/${key}`,
      location: null,
      category: 'journalArticle',
      updatedAt: '2026-12-15T10:00:00Z',
      ...overrides,
    },
    documentNotes: [],
    highlights: [],
    isCompleteChildrenSnapshot: true,
  };
}

function makeZoteroAdapterStub(
  fetchSingleDoc: (ctx: SourceSingleDocContext) => Effect.Effect<RemoteDocBundle, SourceError>,
  fetchSyncBatch?: (ctx: SourceSyncContext) => Effect.Effect<never, SourceError>,
): SourceAdapter {
  return {
    sourceId: 'zotero',
    verifyCredentials: () =>
      Effect.succeed({
        ok: true as const,
        userId: '12345',
        username: 'tester',
        permissions: { library: true, notes: true },
      }),
    fetchSyncBatch:
      fetchSyncBatch ??
      (() =>
        Effect.succeed({
          bundles: [],
          scanStartedAt: '2026-12-31T00:00:00.000Z',
          watermark: { kind: 'zotero' as const, libraryVersion: 1, userId: '12345' },
          fetchedItemCount: 0,
          hydratedParentCount: 0,
          skippedByAdmissionCount: 0,
          clearedRetryDocIds: [],
          isFullScan: false,
        })),
    fetchSingleDoc,
    advanceCursor: ({ prev }) => prev,
  };
}

function makeSettingsAdapter(configPageUuid: string): LocalSettingsAdapter {
  const local = createDefaultGraphLocalState();
  let state: LocalPluginSettingsV2 = {
    version: 2,
    byConfigPageUuid: {
      [configPageUuid]: {
        sources: {
          ...local.sources,
          zotero: {
            ...local.sources.zotero,
            apiKey: 'secret-zotero-key',
            enabled: true,
            keyInfo: {
              userId: '12345',
              username: 'tester',
              libraryRead: true,
              notesRead: true,
            },
          },
        },
      },
    },
  };
  return {
    read: () => state,
    write: async (next) => {
      state = next;
    },
  };
}

describe('loadLegacyMigrationCandidates query scalability', () => {
  it.each([5, 50])('uses at most 2 DataScript queries for %i candidate pages', async (pageCount) => {
    const db = new InMemoryMigrationDb();
    const config = createDefaultGraphConfig('2026-12-31T00:00:00.000Z');
    db.addConfigPage(config);

    for (let i = 0; i < pageCount; i += 1) {
      const key = `MIG${String(i).padStart(5, '0')}`;
      const page = db.addPage({
        title: `Legacy Paper ${i}`,
        tagIdents: [`${LEGACY_ZOTERO_TAG_PREFIX}Zotero`],
        props: {
          [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: key,
          [`${LEGACY_ZOTERO_PROP_PREFIX}cite-key`]: `cite-${i}`,
        },
      });
      db.addChildBlock({
        pageId: page.id,
        title: 'attachment.pdf',
        props: {
          [`${LEGACY_ZOTERO_PROP_PREFIX}zotero-attachment-key`]: `ATT${String(i).padStart(5, '0')}`,
        },
      });
    }

    const sdk = db.createSdk();
    const schema = await runEffect(
      Effect.provideService(loadSchemaCatalog(), LogseqSdk, sdk),
    );
    db.resetCounters();

    const protectedSet = collectProtectedLegacySchema(config);
    const candidates = await runEffect(
      Effect.provideService(
        loadLegacyMigrationCandidates(schema, [], protectedSet),
        LogseqSdk,
        sdk,
      ),
    );

    expect(candidates).toHaveLength(pageCount);
    expect(candidates.every((c) => c.childBlockResidues.length === 1)).toBe(true);
    expect(db.datascriptQueries).toBeLessThanOrEqual(2);
  });
});

describe('prescanZoteroLocalMigration & executeZoteroLocalMigration', () => {
  it('prescans read-only without SDK writes or Zotero HTTP calls and ignores recycled legacy pages', async () => {
    const db = new InMemoryMigrationDb();
    const config = createDefaultGraphConfig('2026-12-31T00:00:00.000Z');
    db.addConfigPage(config);

    db.addPage({
      title: 'Active Legacy Paper',
      props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDOC01' },
    });
    db.addPage({
      title: 'Recycled Same Key Paper',
      deletedAt: 1700000000000,
      props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDOC01' },
    });
    db.addPage({
      title: 'Group Library Paper',
      props: {
        [LEGACY_LOCATOR_PROP_IDENTS.libraryLink]: 'zotero://select/groups/99/items/MIGGRP01',
      },
    });

    const sdk = db.createSdk();
    db.resetCounters();

    const prescan = await runEffect(
      Effect.provideService(prescanZoteroLocalMigration({ token: 'secret-key' }), LogseqSdk, sdk),
    );

    expect(prescan.ok).toBe(true);
    if (!prescan.ok) throw new Error('Expected ok prescan');
    expect(prescan.result).toEqual({
      totalCandidatePages: 2,
      runnableCount: 1,
      preflightFailureCount: 1,
      preflightFailures: [
        expect.objectContaining({
          pageTitle: 'Group Library Paper',
          zoteroKey: null,
          reason: 'invalid_or_unsupported',
          subReason: 'group_library',
        }),
      ],
      skippedCompletedCount: 0,
      resumedCount: 0,
      protectedPropCount: 0,
      protectedTagCount: 0,
    });
    expect(db.writeCalls).toBe(0);
  });

  it('migrates in-place preserving UUID, local blocks, existing shared multi-value prop values, protected legacy schema, and strict reverse cleanup order', async () => {
    const db = new InMemoryMigrationDb();
    const topicProp = db.addProp({
      ident: ':user.property/topic',
      title: 'Topic',
      type: 'node',
      cardinality: 'many',
    });
    const manualTopicPage = db.addPage({ title: 'ManualTopic', uuid: 'manual-topic-uuid' });

    const base = createDefaultGraphConfig('2026-12-31T00:00:00.000Z');
    const config: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        props: {
          ...base.bindings.props,
          zoteroTags: {
            enabled: true,
            target: { mode: 'existing', ident: topicProp.ident },
          },
          doi: {
            enabled: true,
            target: { mode: 'existing', ident: `${LEGACY_ZOTERO_PROP_PREFIX}doi` },
          },
        },
      },
    };
    db.addConfigPage(config);

    const legacyPage = db.addPage({
      title: 'Old Legacy Paper',
      uuid: 'orig-legacy-uuid',
      tagIdents: [`${LEGACY_ZOTERO_TAG_PREFIX}Zotero`],
      props: {
        [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDOC01',
        [`${LEGACY_ZOTERO_PROP_PREFIX}cite-key`]: 'old-cite',
        [`${LEGACY_ZOTERO_PROP_PREFIX}doi`]: '10.1000/old',
        [topicProp.ident]: [manualTopicPage.id],
      },
    });
    const localBodyBlock = db.addChildBlock({
      pageId: legacyPage.id,
      title: 'User local reading note must survive',
      uuid: 'local-body-uuid',
    });
    const attChildBlock = db.addChildBlock({
      pageId: legacyPage.id,
      title: 'local-attachment.pdf',
      uuid: 'att-child-uuid',
      props: {
        [`${LEGACY_ZOTERO_PROP_PREFIX}zotero-attachment-key`]: 'MIGATT01',
      },
    });

    const beforeCommitSpy = vi.fn();
    const adapter = makeZoteroAdapterStub((ctx) =>
      Effect.gen(function* () {
        if (ctx.beforeCommit) {
          beforeCommitSpy(yield* ctx.beforeCommit);
        }
        return makeZoteroBundle(ctx.remoteDocId, { tags: ['ZoteroTag'], manualTags: ['ZoteroTag'] });
      }),
    );

    const sdk = db.createSdk();
    db.resetCounters();

    const outcome = await runEffect(
      Effect.provideService(
        executeZoteroLocalMigration({
          zoteroAdapter: adapter,
          token: 'secret-zotero-key',
          userId: '12345',
        }),
        LogseqSdk,
        sdk,
      ),
    );

    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed') throw new Error('Expected completed outcome');
    expect(outcome.report.status).toBe('success');
    expect(outcome.report.succeededCount).toBe(1);
    expect(outcome.report.failedCount).toBe(0);
    expect(beforeCommitSpy).toHaveBeenCalledWith({ commit: false });

    expect(legacyPage.uuid).toBe('orig-legacy-uuid');
    expect(localBodyBlock.title).toBe('User local reading note must survive');
    expect(attChildBlock.title).toBe('local-attachment.pdf');
    expect(attChildBlock.props.has(`${LEGACY_ZOTERO_PROP_PREFIX}zotero-attachment-key`)).toBe(false);

    expect(legacyPage.props.get(INTERNAL_PROPS.sourceAnchors.ident)).toEqual([
      'zotero:doc:MIGDOC01',
    ]);
    expect(legacyPage.tagIdents.has(`${LEGACY_ZOTERO_TAG_PREFIX}Zotero`)).toBe(false);
    expect(legacyPage.tagIdents.has(TAG_SPECS.reference.defaultIdent)).toBe(true);
    expect(legacyPage.props.has(LEGACY_LOCATOR_PROP_IDENTS.zoteroCode)).toBe(false);
    expect(legacyPage.props.has(`${LEGACY_ZOTERO_PROP_PREFIX}cite-key`)).toBe(false);
    expect(legacyPage.props.get(`${LEGACY_ZOTERO_PROP_PREFIX}doi`)).toBe('10.1000/MIGDOC01');

    const mergedTopics = legacyPage.props.get(topicProp.ident) as number[];
    const zoteroTagPage = Array.from(db.entitiesById.values()).find(
      (e) => e.isPage && e.title === 'ZoteroTag',
    );
    expect(zoteroTagPage).toBeDefined();
    expect(mergedTopics).toContain(manualTopicPage.id);
    expect(mergedTopics).toContain(zoteroTagPage!.id);

    const anchorIdx = db.opLog.indexOf(
      `upsertBlockProperty:orig-legacy-uuid:${INTERNAL_PROPS.sourceAnchors.ident}`,
    );
    const childCleanupIdx = db.opLog.indexOf(
      `removeBlockProperty:att-child-uuid:${LEGACY_ZOTERO_PROP_PREFIX}zotero-attachment-key`,
    );
    const tagCleanupIdx = db.opLog.indexOf(
      `removeBlockTag:orig-legacy-uuid:${LEGACY_ZOTERO_TAG_PREFIX}Zotero`,
    );
    const nonLocatorCleanupIdx = db.opLog.indexOf(
      `removeBlockProperty:orig-legacy-uuid:${LEGACY_ZOTERO_PROP_PREFIX}cite-key`,
    );
    const locatorCleanupIdx = db.opLog.indexOf(
      `removeBlockProperty:orig-legacy-uuid:${LEGACY_LOCATOR_PROP_IDENTS.zoteroCode}`,
    );

    expect(anchorIdx).toBeGreaterThanOrEqual(0);
    expect(childCleanupIdx).toBeGreaterThan(anchorIdx);
    expect(tagCleanupIdx).toBeGreaterThan(childCleanupIdx);
    expect(nonLocatorCleanupIdx).toBeGreaterThan(tagCleanupIdx);
    expect(locatorCleanupIdx).toBeGreaterThan(nonLocatorCleanupIdx);
  });

  it('shares newly created node pages across multiple legacy pages in the same batch without duplicate creation', async () => {
    const db = new InMemoryMigrationDb();
    const config = createDefaultGraphConfig('2026-12-31T00:00:00.000Z');
    db.addConfigPage(config);

    db.addPage({
      title: 'Paper One',
      props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDOC01' },
    });
    db.addPage({
      title: 'Paper Two',
      props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDOC02' },
    });

    const adapter = makeZoteroAdapterStub((ctx) =>
      Effect.succeed(
        makeZoteroBundle(ctx.remoteDocId, {
          authors: ['Ada Lovelace'],
          tags: ['SharedTag'],
          manualTags: ['SharedTag'],
        }),
      ),
    );

    const sdk = db.createSdk();
    db.resetCounters();

    const outcome = await runEffect(
      Effect.provideService(
        executeZoteroLocalMigration({ zoteroAdapter: adapter, token: 'tok', userId: '12345' }),
        LogseqSdk,
        sdk,
      ),
    );

    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed') throw new Error('Expected completed');
    expect(outcome.report.succeededCount).toBe(2);

    const adaCreateCalls = db.opLog.filter((op) => op === 'createPage:Ada Lovelace');
    const tagCreateCalls = db.opLog.filter((op) => op === 'createPage:SharedTag');
    expect(adaCreateCalls).toHaveLength(1);
    expect(tagCreateCalls).toHaveLength(1);
  });

  it('classifies child_item, trashed, 404, suspectedAccountMismatch, and preserves legacy fields on resumed duplicate conflict or write error until retry converges', async () => {
    const db = new InMemoryMigrationDb();
    const config = createDefaultGraphConfig('2026-12-31T00:00:00.000Z');
    db.addConfigPage(config);

    db.addPage({
      title: 'Child Item Ref',
      props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGATT01' },
    });
    db.addPage({
      title: 'Missing One',
      props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIG40401' },
    });
    db.addPage({
      title: 'Trashed One',
      props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGTRASH' },
    });
    db.addPage({
      title: 'Missing Two',
      props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIG40402' },
    });

    const resumedConflictPage = db.addPage({
      title: 'Resumed Duplicate Container Page',
      uuid: 'resumed-dup-uuid',
      props: {
        [INTERNAL_PROPS.sourceAnchors.ident]: ['zotero:doc:MIGDUP01'],
        [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDUP01',
      },
    });
    db.addChildBlock({
      pageId: resumedConflictPage.id,
      title: 'Document Notes',
      props: { [INTERNAL_PROPS.containerRole.ident]: 'document-notes' },
    });
    db.addChildBlock({
      pageId: resumedConflictPage.id,
      title: 'Document Notes Copy',
      props: { [INTERNAL_PROPS.containerRole.ident]: 'document-notes' },
    });

    const retryPage = db.addPage({
      title: 'Flaky Write Page',
      uuid: 'retry-page-uuid',
      props: {
        [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGRTRY1',
      },
    });

    const notFound = (id: string, reason: SourceNotFoundReason) =>
      Effect.fail(
        new SourceNotFoundError({
          sourceId: 'zotero',
          remoteDocId: id,
          message: `Reason ${reason}`,
          reason,
        }),
      );

    const adapter = makeZoteroAdapterStub((ctx) => {
      if (ctx.remoteDocId === 'MIGATT01') return notFound('MIGATT01', 'child_item');
      if (ctx.remoteDocId === 'MIGTRASH') return notFound('MIGTRASH', 'trashed');
      if (ctx.remoteDocId === 'MIG40401' || ctx.remoteDocId === 'MIG40402') {
        return notFound(ctx.remoteDocId, 'not_found');
      }
      if (ctx.remoteDocId === 'MIGDUP01') {
        return Effect.succeed({
          ...makeZoteroBundle('MIGDUP01'),
          documentNotes: [
            {
              sourceId: 'zotero',
              remoteNoteId: 'N1',
              text: 'A note',
              updatedAt: '2026-12-15T10:00:00Z',
            },
          ],
        });
      }
      return Effect.succeed(makeZoteroBundle(ctx.remoteDocId));
    });

    db.failOnWritePredicate = (op, uuid, key) =>
      op === 'upsertBlockProperty' && uuid === 'retry-page-uuid' && key === INTERNAL_PROPS.syncFingerprint.ident;

    const sdk = db.createSdk();
    const first = await runEffect(
      Effect.provideService(
        executeZoteroLocalMigration({ zoteroAdapter: adapter, token: 'tok', userId: '12345' }),
        LogseqSdk,
        sdk,
      ),
    );

    expect(first.kind).toBe('completed');
    if (first.kind !== 'completed') throw new Error('Expected completed');
    expect(first.report.status).toBe('failed');
    expect(first.report.suspectedAccountMismatch).toBe(true);

    const byKey = new Map(first.report.failures.map((f) => [f.zoteroKey, f]));
    expect(byKey.get('MIGATT01')).toMatchObject({
      reason: 'invalid_or_unsupported',
      subReason: 'child_item',
    });
    expect(byKey.get('MIGTRASH')).toMatchObject({
      reason: 'not_found_remote',
      subReason: 'trashed',
    });
    expect(byKey.get('MIG40401')).toMatchObject({
      reason: 'not_found_remote',
      subReason: 'not_found',
    });
    expect(byKey.get('MIGDUP01')?.reason).toBe('resumed_duplicate_conflict');
    expect(byKey.get('MIGDUP01')?.duplicateConflicts?.length).toBeGreaterThan(0);
    expect(resumedConflictPage.props.has(LEGACY_LOCATOR_PROP_IDENTS.zoteroCode)).toBe(true);

    expect(byKey.get('MIGRTRY1')?.reason).toBe('fetch_or_write_error');
    expect(retryPage.props.has(LEGACY_LOCATOR_PROP_IDENTS.zoteroCode)).toBe(true);
    expect(retryPage.props.get(INTERNAL_PROPS.sourceAnchors.ident)).toEqual(['zotero:doc:MIGRTRY1']);

    db.failOnWritePredicate = undefined;
    const second = await runEffect(
      Effect.provideService(
        executeZoteroLocalMigration({ zoteroAdapter: adapter, token: 'tok', userId: '12345' }),
        LogseqSdk,
        sdk,
      ),
    );

    expect(second.kind).toBe('completed');
    if (second.kind !== 'completed') throw new Error('Expected completed');
    expect(second.report.succeededCount).toBe(1);
    expect(retryPage.props.has(LEGACY_LOCATOR_PROP_IDENTS.zoteroCode)).toBe(false);
    expect(retryPage.props.get(INTERNAL_PROPS.sourceAnchors.ident)).toEqual(['zotero:doc:MIGRTRY1']);
  });

  it('aborts batch on 429 rate limit without misclassifying as not_found_remote', async () => {
    const db = new InMemoryMigrationDb();
    db.addConfigPage(createDefaultGraphConfig('2026-12-31T00:00:00.000Z'));
    db.addPage({ title: 'P1', props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDOC01' } });
    db.addPage({ title: 'P2', props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDOC02' } });
    db.addPage({ title: 'P3', props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDOC03' } });

    const adapter = makeZoteroAdapterStub((ctx) => {
      if (ctx.remoteDocId === 'MIGDOC02') {
        return Effect.fail(
          new SourceRateLimitError({
            sourceId: 'zotero',
            code: 'ZOTERO_RATE_LIMITED',
            status: 429,
            message: 'Too many requests',
            retryAfterMs: 5000,
          }),
        );
      }
      return Effect.succeed(makeZoteroBundle(ctx.remoteDocId));
    });

    const outcome = await runEffect(
      Effect.provideService(
        executeZoteroLocalMigration({ zoteroAdapter: adapter, token: 'tok', userId: '12345' }),
        LogseqSdk,
        db.createSdk(),
      ),
    );

    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed') throw new Error('Expected completed');
    expect(outcome.report.status).toBe('aborted_rate_limit');
    expect(outcome.report.succeededCount).toBe(1);
    expect(outcome.report.unprocessedCount).toBe(2);
    expect(outcome.report.failures).toEqual([]);
    expect(outcome.report.fatalError?.code).toBe(SOURCE_ERROR_CODES.migrationRateLimited);
  });

  it('continues past transient errors on individual pages without aborting the batch', async () => {
    const db = new InMemoryMigrationDb();
    db.addConfigPage(createDefaultGraphConfig('2026-12-31T00:00:00.000Z'));
    db.addPage({ title: 'P1', props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDOC01' } });
    db.addPage({ title: 'P2', props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDOC02' } });

    const adapter = makeZoteroAdapterStub((ctx) => {
      if (ctx.remoteDocId === 'MIGDOC01') {
        return Effect.fail(
          new SourceTransientError({
            sourceId: 'zotero',
            code: 'ZOTERO_NETWORK_ERROR',
            status: 503,
            message: 'Temporary outage',
            retryAfterMs: null,
          }),
        );
      }
      return Effect.succeed(makeZoteroBundle(ctx.remoteDocId));
    });

    const outcome = await runEffect(
      Effect.provideService(
        executeZoteroLocalMigration({ zoteroAdapter: adapter, token: 'tok', userId: '12345' }),
        LogseqSdk,
        db.createSdk(),
      ),
    );

    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed') throw new Error('Expected completed');
    expect(outcome.report.status).toBe('partial_failure');
    expect(outcome.report.succeededCount).toBe(1);
    expect(outcome.report.failedCount).toBe(1);
    expect(outcome.report.failures[0]?.reason).toBe('fetch_or_write_error');
  });
});

describe('FolioController Zotero Local migration lifecycle', () => {
  it('aborts on 403 auth error, triggers token_invalidated, and preserves lastReport across panel close/reopen until graph change', async () => {
    const db = new InMemoryMigrationDb();
    const cfg = db.addConfigPage(createDefaultGraphConfig('2026-12-31T00:00:00.000Z'));
    db.addPage({ title: 'P1', props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDOC01' } });
    db.addPage({ title: 'P2', props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDOC02' } });

    const adapter = makeZoteroAdapterStub((ctx) => {
      if (ctx.remoteDocId === 'MIGDOC02') {
        return Effect.fail(
          new SourceAuthError({
            sourceId: 'zotero',
            code: SOURCE_ERROR_CODES.zoteroKeyInvalid,
            status: 403,
            message: 'Key revoked',
          }),
        );
      }
      return Effect.succeed(makeZoteroBundle(ctx.remoteDocId));
    });

    const controller = createPluginController({
      sdk: db.createSdk(),
      sourceRegistry: createSourceRegistry([adapter]),
      settingsAdapter: makeSettingsAdapter(cfg.uuid),
    });

    try {
      await controller.boot();
      controller.openSettingsPanel('zotero');

      const result = await controller.startZoteroLocalMigration();
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('Expected failure');
      expect(result.report?.status).toBe('aborted_auth');
      expect(result.report?.succeededCount).toBe(1);
      expect(result.report?.unprocessedCount).toBe(1);

      expect(controller.getSnapshot().sources.zotero.status).toBe('disconnected');
      expect(controller.getSnapshot().zoteroMigration.lastReport?.status).toBe('aborted_auth');

      controller.closeUiSurface();
      controller.openSettingsPanel('zotero');
      expect(controller.getSnapshot().zoteroMigration.lastReport?.status).toBe('aborted_auth');

      await controller.handleGraphChanged();
      expect(controller.getSnapshot().zoteroMigration).toEqual({
        status: 'idle',
        progress: null,
        lastReport: null,
      });
    } finally {
      await controller.dispose();
    }
  });

  it('supports page-boundary cancel, keeps panel close non-interrupting, and defers concurrent sync', async () => {
    const db = new InMemoryMigrationDb();
    const cfg = db.addConfigPage(createDefaultGraphConfig('2026-12-31T00:00:00.000Z'));
    db.addPage({ title: 'P1', props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDOC01' } });
    db.addPage({ title: 'P2', props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDOC02' } });
    db.addPage({ title: 'P3', props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDOC03' } });

    const page2Started = Deferred.makeUnsafe<void>();
    const allowPage2Finish = Deferred.makeUnsafe<void>();
    let syncRanAfterMigration = false;

    const adapter = makeZoteroAdapterStub(
      (ctx) => {
        if (ctx.remoteDocId === 'MIGDOC02') {
          return Effect.gen(function* () {
            yield* Deferred.succeed(page2Started, undefined);
            yield* Deferred.await(allowPage2Finish);
            return makeZoteroBundle(ctx.remoteDocId);
          });
        }
        return Effect.succeed(makeZoteroBundle(ctx.remoteDocId));
      },
      () =>
        Effect.sync(() => {
          syncRanAfterMigration = true;
          return {
            bundles: [],
            scanStartedAt: '2026-12-31T00:00:00.000Z',
            watermark: { kind: 'zotero' as const, libraryVersion: 1, userId: '12345' },
            fetchedItemCount: 0,
            hydratedParentCount: 0,
            skippedByAdmissionCount: 0,
            clearedRetryDocIds: [],
            isFullScan: false,
          };
        }) as unknown as Effect.Effect<never, SourceError>,
    );

    const controller = createPluginController({
      sdk: db.createSdk(),
      sourceRegistry: createSourceRegistry([adapter]),
      settingsAdapter: makeSettingsAdapter(cfg.uuid),
    });

    try {
      await controller.boot();
      controller.openSettingsPanel('zotero');

      const migrationPromise = controller.startZoteroLocalMigration();
      await runEffect(Deferred.await(page2Started));

      controller.closeUiSurface();
      expect(controller.getSnapshot().zoteroMigration.status).toBe('running');
      expect(controller.getSnapshot().activeMainOp?.kind).toBe('migration');

      const busySecondStart = await controller.startZoteroLocalMigration();
      expect(busySecondStart.ok).toBe(false);
      if (!busySecondStart.ok) {
        expect(busySecondStart.error.code).toBe('MAIN_OPERATION_BUSY');
      }

      const deferredSyncPromise = controller.triggerSync('zotero', 'manual');

      expect(controller.cancelZoteroLocalMigration()).toBe(true);
      const migrationRes = await migrationPromise;
      expect(migrationRes.ok).toBe(true);
      if (migrationRes.ok) {
        expect(migrationRes.report.status).toBe('cancelled');
        expect(migrationRes.report.succeededCount).toBe(1);
        expect(migrationRes.report.unprocessedCount).toBe(2);
      }

      await deferredSyncPromise;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(syncRanAfterMigration).toBe(true);
    } finally {
      await controller.dispose();
    }
  });

  it('scopes prescan and execution to shared + zotero so missing Readwise props do not block Zotero migration, while missing Zotero props fail with source_schema_invalid', async () => {
    const dbRwMissing = new InMemoryMigrationDb();
    dbRwMissing.propsByIdent.delete(DEFAULT_PROP_TARGETS['reader-url'].ident);
    const cfg = dbRwMissing.addConfigPage(createDefaultGraphConfig('2026-12-31T00:00:00.000Z'));
    dbRwMissing.addPage({
      title: 'Zotero Only Mig',
      props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'ZISO0001' },
    });

    const prescanOk = await runEffect(
      prescanZoteroLocalMigration({ token: 'secret-zotero-key' }),
      LogseqSdk.layer(dbRwMissing.createSdk()),
    );
    expect(prescanOk.ok).toBe(true);
    if (prescanOk.ok) {
      expect(prescanOk.result.runnableCount).toBe(1);
    }

    const execOk = await runEffect(
      executeZoteroLocalMigration({
        zoteroAdapter: makeZoteroAdapterStub((ctx) => Effect.succeed(makeZoteroBundle(ctx.remoteDocId))),
        token: 'secret-zotero-key',
      }),
      LogseqSdk.layer(dbRwMissing.createSdk()),
    );
    expect(execOk.kind).toBe('completed');
    if (execOk.kind === 'completed') {
      expect(execOk.report.succeededCount).toBe(1);
    }

    const dbZoteroMissing = new InMemoryMigrationDb();
    dbZoteroMissing.propsByIdent.delete(DEFAULT_PROP_TARGETS['zotero-url'].ident);
    dbZoteroMissing.addConfigPage(createDefaultGraphConfig('2026-12-31T00:00:00.000Z'));

    const prescanZFail = await runEffect(
      prescanZoteroLocalMigration({ token: 'secret-zotero-key' }),
      LogseqSdk.layer(dbZoteroMissing.createSdk()),
    );
    expect(prescanZFail.ok).toBe(false);
    if (!prescanZFail.ok && 'failure' in prescanZFail) {
      expect(prescanZFail.failure.kind).toBe('source_schema_invalid');
      if (prescanZFail.failure.kind === 'source_schema_invalid') {
        expect(prescanZFail.failure.sourceId).toBe('zotero');
      }
    }

    const execZFail = await runEffect(
      executeZoteroLocalMigration({
        zoteroAdapter: makeZoteroAdapterStub((ctx) => Effect.succeed(makeZoteroBundle(ctx.remoteDocId))),
        token: 'secret-zotero-key',
      }),
      LogseqSdk.layer(dbZoteroMissing.createSdk()),
    );
    expect(execZFail.kind).toBe('source_schema_invalid');
    if (execZFail.kind === 'source_schema_invalid') {
      expect(execZFail.sourceId).toBe('zotero');
    }

    const controller = createPluginController({
      sdk: dbRwMissing.createSdk(),
      sourceRegistry: createSourceRegistry([
        makeZoteroAdapterStub((ctx) => Effect.succeed(makeZoteroBundle(ctx.remoteDocId))),
      ]),
      settingsAdapter: makeSettingsAdapter(cfg.uuid),
    });
    try {
      await controller.boot();
      expect(controller.getSnapshot().graph.status).toBe('ready');
      expect(controller.getSnapshot().sourceSchemaReadiness['readwise-reader'].status).toBe('unready');
      expect(controller.getSnapshot().sourceSchemaReadiness.zotero.status).toBe('ready');
      const ctrlPrescan = await controller.prescanZoteroLocalMigration();
      expect(ctrlPrescan.ok).toBe(true);
    } finally {
      await controller.dispose();
    }
  });
});
