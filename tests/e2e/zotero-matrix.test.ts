import type {
  BlockEntity,
  IBatchBlock,
  ILSPluginUser,
  PageEntity,
} from '@logseq/libs/dist/LSPlugin';
import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import { describe, expect, it, vi } from 'vitest';
import { filterAndRankCatalog } from '../../src/catalog/search';
import { catalogDocsFileKey, makeCatalogStorageFromPort } from '../../src/catalog/storage';
import type { CatalogStoragePort } from '../../src/catalog/types';
import { createDefaultGraphConfig, type GraphSharedConfigV3 } from '../../src/config/graph-config';
import type { LocalPluginSettingsV2 } from '../../src/config/local-config';
import { makeAnchorKey } from '../../src/domain/anchors';
import {
  BUILTIN_CLASS_IDENTS,
  DEFAULT_PROP_TARGETS,
  INTERNAL_PROPS,
  TAG_SPECS,
} from '../../src/domain/schema-specs';
import { initializePlugin } from '../../src/index';
import {
  createPluginController,
  type FolioController,
  type LocalSettingsAdapter,
  type PluginControllerOptions,
} from '../../src/runtime/folio-controller';
import type { HttpRequest, HttpResponse, HttpTransportShape } from '../../src/sources/http-transport';
import { createReadwiseSourceAdapter } from '../../src/sources/readwise/adapter';
import { createReadwiseCatalogDriver } from '../../src/sources/readwise/catalog-driver';
import {
  makeReadwiseAuthError,
  makeReadwiseTransientError,
  type SourceError,
} from '../../src/sources/readwise/errors';
import type {
  RawReaderItem,
  ReaderHttpClient,
  ReaderListPageResponse,
  ReaderListParams,
} from '../../src/sources/readwise/http-client';
import { createSourceRegistry } from '../../src/sources/registry';
import { createZoteroSourceAdapter } from '../../src/sources/zotero/adapter';
import { createZoteroCatalogDriver } from '../../src/sources/zotero/catalog-driver';
import {
  ZoteroHttpClient,
  type RawZoteroCollection,
  type RawZoteroItem,
} from '../../src/sources/zotero/http-client';

vi.mock('@logseq/libs', () => ({}));

interface FakeTimer {
  id: number;
  fireAt: number;
  cb: () => void;
  cleared: boolean;
}

class DeterministicClock {
  currentMs: number;
  private nextId = 1;
  readonly timers: FakeTimer[] = [];

  constructor(startIso: string) {
    this.currentMs = Date.parse(startIso);
  }

  readonly api = {
    now: () => this.currentMs,
  };

  readonly clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => this.currentMs,
    currentTimeMillis: Effect.sync(() => this.currentMs),
    monotonicTimeNanosUnsafe: () => BigInt(Math.floor(this.currentMs)) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(Math.floor(this.currentMs)) * 1_000_000n),
    currentTimeNanosUnsafe: () => BigInt(Math.floor(this.currentMs)) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(Math.floor(this.currentMs)) * 1_000_000n),
    sleep: (duration) =>
      Effect.callback<void>((resume) => {
        const ms = Math.max(0, Duration.toMillis(duration));
        const entry: FakeTimer = {
          id: this.nextId++,
          fireAt: this.currentMs + ms,
          cb: () => resume(Effect.void),
          cleared: false,
        };
        this.timers.push(entry);
        return Effect.sync(() => {
          entry.cleared = true;
        });
      }),
  };

  advanceMs(ms: number): void {
    this.currentMs += ms;
  }
}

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
  aliases: string[];
  tagIdents: Set<string>;
  props: Map<string, unknown>;
  childrenIds: number[];
}

interface WriteCounter {
  total: number;
  byOp: Record<string, number>;
  datascriptQueries: number;
}

class InMemoryLogseqDb {
  readonly graphKey: string;
  readonly isDbGraph: boolean;
  private nextId = 100;
  private nextRefStubId = 900000;
  private nextCreatedAt = 1000;
  readonly propsByIdent = new Map<string, StoredProperty>();
  readonly tagsByIdent = new Map<string, StoredTag>();
  readonly entitiesById = new Map<number, StoredEntity>();
  readonly entitiesByUuid = new Map<string, StoredEntity>();
  readonly counters: WriteCounter = { total: 0, byOp: {}, datascriptQueries: 0 };
  readonly upsertPropertyKeys: string[] = [];
  editingBlockUuid: string | null = null;
  editingCursorPos: number | null = null;
  readonly uiMessages: Array<{ readonly content: string; readonly status?: string }> = [];
  readonly slashCommands = new Map<string, (e: { uuid: string }) => Promise<void> | void>();
  readonly commandPaletteCalls: Array<{
    readonly key: string;
    readonly label: string;
    readonly unregisterSpy: ReturnType<typeof vi.fn>;
  }> = [];

  constructor(graphKey: string, isDbGraph = true) {
    this.graphKey = graphKey;
    this.isDbGraph = isDbGraph;
  }

  resetCounters(): void {
    this.counters.total = 0;
    this.counters.byOp = {};
    this.counters.datascriptQueries = 0;
  }

  private recordWrite(op: string): void {
    this.counters.total += 1;
    this.counters.byOp[op] = (this.counters.byOp[op] ?? 0) + 1;
  }

  private inferValueType(type: string): string | undefined {
    if (type === 'json' || type === 'datetime') {
      return undefined;
    }
    return ':db.type/ref';
  }

  createUserTag(ident: string, title: string): StoredTag {
    const id = this.nextId++;
    const tag: StoredTag = {
      id,
      uuid: `user-tag-uuid-${id}`,
      ident,
      title,
      extendsIdents: [],
      propertyIdents: [],
    };
    this.tagsByIdent.set(ident, tag);
    return tag;
  }

  createUserProperty(
    ident: string,
    options: {
      title: string;
      type?: string;
      cardinality?: 'one' | 'many';
      classes?: string[];
      hideEmptyValue?: boolean;
    },
  ): StoredProperty {
    const id = this.nextId++;
    const type = options.type ?? 'default';
    const prop: StoredProperty = {
      id,
      uuid: `user-prop-uuid-${id}`,
      ident,
      key: ident.split('/')[1] ?? ident,
      title: options.title,
      type,
      cardinality: options.cardinality ?? 'one',
      valueType: this.inferValueType(type),
      hide: false,
      ...(options.hideEmptyValue !== undefined ? { hideEmptyValue: options.hideEmptyValue } : {}),
      classes: [...(options.classes ?? [])],
    };
    this.propsByIdent.set(ident, prop);
    return prop;
  }

  createUserPage(
    title: string,
    options: { tagIdents?: readonly string[]; aliases?: readonly string[] } = {},
  ): StoredEntity {
    const id = this.nextId++;
    const uuid = `user-page-uuid-${id}`;
    const entity: StoredEntity = {
      id,
      uuid,
      title,
      createdAt: this.nextCreatedAt++,
      isPage: true,
      pageId: id,
      parentId: null,
      aliases: [...(options.aliases ?? [])],
      tagIdents: new Set([BUILTIN_CLASS_IDENTS.page, ...(options.tagIdents ?? [])]),
      props: new Map(),
      childrenIds: [],
    };
    this.entitiesById.set(id, entity);
    this.entitiesByUuid.set(uuid, entity);
    return entity;
  }

  addLocalBlock(parentUuid: string, title: string): StoredEntity {
    const parent = this.entitiesByUuid.get(parentUuid);
    if (!parent) {
      throw new Error(`Parent ${parentUuid} not found`);
    }
    const id = this.nextId++;
    const uuid = `local-blk-uuid-${id}`;
    const entity: StoredEntity = {
      id,
      uuid,
      title,
      createdAt: this.nextCreatedAt++,
      isPage: false,
      pageId: parent.isPage ? parent.id : parent.pageId,
      parentId: parent.id,
      aliases: [],
      tagIdents: new Set(),
      props: new Map(),
      childrenIds: [],
    };
    this.entitiesById.set(id, entity);
    this.entitiesByUuid.set(uuid, entity);
    parent.childrenIds.push(id);
    return entity;
  }

  findByAnchor(anchor: string): StoredEntity[] {
    const matches: StoredEntity[] = [];
    for (const entity of this.entitiesById.values()) {
      const anchors = entity.props.get(INTERNAL_PROPS.sourceAnchors.ident);
      if (Array.isArray(anchors) && anchors.includes(anchor)) {
        matches.push(entity);
      }
    }
    return matches;
  }

  findPageByTitle(title: string): StoredEntity | undefined {
    const lower = title.toLowerCase();
    for (const entity of this.entitiesById.values()) {
      if (entity.isPage && entity.title.toLowerCase() === lower) {
        return entity;
      }
    }
    return undefined;
  }

  getNodePropEntities(entity: StoredEntity, propIdent: string): StoredEntity[] {
    const raw = entity.props.get(propIdent);
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw
      .map((id) => (typeof id === 'number' ? this.entitiesById.get(id) : undefined))
      .filter((item): item is StoredEntity => item !== undefined);
  }

  getNodePropTitles(entity: StoredEntity, propIdent: string): string[] {
    return this.getNodePropEntities(entity, propIdent).map((item) => item.title);
  }

  getChildren(parentUuid: string): StoredEntity[] {
    const parent = this.entitiesByUuid.get(parentUuid);
    if (!parent) {
      return [];
    }
    return parent.childrenIds
      .map((cid) => this.entitiesById.get(cid))
      .filter((e): e is StoredEntity => e !== undefined);
  }

  private encodePropForQ2(ident: string, rawValue: unknown, query: string): unknown {
    const prop = this.propsByIdent.get(ident);
    if (!prop) {
      return rawValue;
    }
    if (prop.type === 'node') {
      const ids = Array.isArray(rawValue) ? rawValue : [rawValue];
      return ids.map((id) => ({ id }));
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
        const refId = this.nextRefStubId++;
        if (usesNestedPull) {
          return { 'db/id': refId, 'block/title': String(v) };
        }
        return { 'db/id': refId };
      };
      if (prop.cardinality === 'many') {
        const arr = Array.isArray(rawValue) ? rawValue : [rawValue];
        return arr.map(encodeSingle);
      }
      return encodeSingle(rawValue);
    }
    return rawValue;
  }

  private resolveTagRef(tagIdOrUuidOrIdent: string | number): StoredTag | undefined {
    for (const tag of this.tagsByIdent.values()) {
      if (
        tag.uuid === tagIdOrUuidOrIdent ||
        tag.ident === tagIdOrUuidOrIdent ||
        tag.id === tagIdOrUuidOrIdent
      ) {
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

  private findEntityByTarget(target: string | number): StoredEntity | undefined {
    if (typeof target === 'number') {
      return this.entitiesById.get(target);
    }
    return this.entitiesByUuid.get(target);
  }

  handleDatascriptQuery(query: string): unknown[] {
    this.counters.datascriptQueries += 1;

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
      const onlyPages = query.includes(BUILTIN_CLASS_IDENTS.page);
      const rows: unknown[] = [];
      for (const entity of this.entitiesById.values()) {
        if (onlyPages && !entity.isPage) {
          continue;
        }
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
            ...(entity.journalDay !== undefined ? { ':block/journal-day': entity.journalDay } : {}),
            ...(entity.aliases.length > 0 ? { ':logseq.property/alias': entity.aliases } : {}),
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
  }

  createSdk(): ILSPluginUser {
    return {
      settings: {},
      updateSettings: async () => undefined,
      showMainUI: () => undefined,
      hideMainUI: () => undefined,
      beforeunload: () => undefined,
      UI: {
        showMsg: async (content: string, status?: string) => {
          this.uiMessages.push({ content, status });
          return '';
        },
      },
      App: {
        checkCurrentIsDbGraph: async () => this.isDbGraph,
        getCurrentGraph: async () => ({
          url: this.graphKey,
          name: this.graphKey,
          path: `/graphs/${this.graphKey}`,
        }),
        registerCommandPalette: (opts: { key: string; label: string }) => {
          const unregisterSpy = vi.fn();
          this.commandPaletteCalls.push({ key: opts.key, label: opts.label, unregisterSpy });
          return unregisterSpy;
        },
        onCurrentGraphChanged: () => () => undefined,
      },
      DB: {
        datascriptQuery: async (query: string) => this.handleDatascriptQuery(query),
      },
      Editor: {
        registerSlashCommand: (
          tag: string,
          action: (e: { uuid: string }) => Promise<void> | void,
        ) => {
          this.slashCommands.set(tag, action);
          return () => {
            this.slashCommands.delete(tag);
          };
        },
        getCurrentBlock: async () => {
          if (!this.editingBlockUuid) {
            return null;
          }
          const block = this.entitiesByUuid.get(this.editingBlockUuid);
          return block
            ? ({
                id: block.id,
                uuid: block.uuid,
                content: block.title,
                title: block.title,
              } as unknown as BlockEntity)
            : null;
        },
        getEditingCursorPosition: async () =>
          this.editingCursorPos !== null ? { pos: this.editingCursorPos } : null,
        getEditingBlockContent: async () => {
          if (!this.editingBlockUuid) {
            return null;
          }
          return this.entitiesByUuid.get(this.editingBlockUuid)?.title ?? null;
        },
        getBlock: async (uuid: string) => {
          const block = this.entitiesByUuid.get(uuid);
          return block
            ? ({
                id: block.id,
                uuid: block.uuid,
                content: block.title,
                title: block.title,
              } as unknown as BlockEntity)
            : null;
        },
        editBlock: async (uuid: string, opts?: { pos?: number }) => {
          this.editingBlockUuid = uuid;
          if (opts?.pos !== undefined) {
            this.editingCursorPos = opts.pos;
          }
        },
        insertAtEditingCursor: async (text: string) => {
          if (!this.editingBlockUuid) {
            throw new Error('No active editing block');
          }
          const block = this.entitiesByUuid.get(this.editingBlockUuid);
          if (!block) {
            throw new Error(`Editing block ${this.editingBlockUuid} not found`);
          }
          const pos =
            this.editingCursorPos !== null
              ? Math.max(0, Math.min(block.title.length, this.editingCursorPos))
              : block.title.length;
          block.title = `${block.title.slice(0, pos)}${text}${block.title.slice(pos)}`;
          this.editingCursorPos = pos + text.length;
        },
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
              return {
                id: p.id,
                uuid: p.uuid,
                ident: p.ident,
                title: p.title,
              } as unknown as PageEntity;
            }
          }
          return null;
        },
        upsertProperty: async (
          key: string,
          schema: { type?: string; cardinality?: string; hide?: boolean },
        ) => {
          this.recordWrite('upsertProperty');
          this.upsertPropertyKeys.push(key);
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
          const found = this.resolveTagRef(identOrName);
          return found
            ? ({
                id: found.id,
                uuid: found.uuid,
                ident: found.ident,
                title: found.title,
              } as unknown as PageEntity)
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
          const child = this.resolveTagRef(childUuid);
          const parent = this.resolveTagRef(parentUuid);
          if (child && parent && !child.extendsIdents.includes(parent.ident)) {
            child.extendsIdents.push(parent.ident);
          }
        },
        addTagProperty: async (tagId: number, propIdent: string) => {
          this.recordWrite('addTagProperty');
          const tag = this.resolveTagRef(tagId);
          if (tag && !tag.propertyIdents.includes(propIdent)) {
            tag.propertyIdents.push(propIdent);
          }
        },
        getPage: async (nameOrUuid: string) => {
          const byUuid = this.entitiesByUuid.get(nameOrUuid);
          if (byUuid && byUuid.isPage) {
            return {
              id: byUuid.id,
              uuid: byUuid.uuid,
              title: byUuid.title,
            } as unknown as PageEntity;
          }
          const lower = nameOrUuid.toLowerCase();
          for (const entity of this.entitiesById.values()) {
            if (entity.isPage && entity.title.toLowerCase() === lower) {
              return {
                id: entity.id,
                uuid: entity.uuid,
                title: entity.title,
              } as unknown as PageEntity;
            }
          }
          return null;
        },
        createPage: async (title: string, _props?: unknown, opts?: { customUUID?: string }) => {
          this.recordWrite('createPage');
          const lower = title.toLowerCase();
          for (const entity of this.entitiesById.values()) {
            if (entity.isPage && entity.title.toLowerCase() === lower) {
              return {
                id: entity.id,
                uuid: entity.uuid,
                title: entity.title,
              } as unknown as PageEntity;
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
            aliases: [],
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
              return {
                id: entity.id,
                uuid: entity.uuid,
                title: entity.title,
              } as unknown as PageEntity;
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
            aliases: [],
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
            throw new Error(`insertBlock: parent ${parentUuid} not found`);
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
            aliases: [],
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
            throw new Error(`insertBatchBlock: parent ${parentUuid} not found`);
          }
          const list = Array.isArray(batch) ? batch : [batch];
          const flat: BlockEntity[] = [];
          const visit = (parent: StoredEntity, items: IBatchBlock[]): void => {
            for (const item of items) {
              const id = this.nextId++;
              const uuid = `batch-blk-uuid-${id}`;
              const block: StoredEntity = {
                id,
                uuid,
                title: item.content,
                createdAt: this.nextCreatedAt++,
                isPage: false,
                pageId: parent.isPage ? parent.id : parent.pageId,
                parentId: parent.id,
                aliases: [],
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
          const entity = this.findEntityByTarget(target);
          if (!entity) {
            throw new Error(`updateBlock: target ${String(target)} not found`);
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
            const tag = this.resolveTagRef(target);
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
          const entity = this.findEntityByTarget(target);
          if (!entity) {
            throw new Error(`upsertBlockProperty: target ${String(target)} not found`);
          }
          entity.props.set(key, value);
        },
        removeBlockProperty: async (target: string | number, key: string) => {
          this.recordWrite('removeBlockProperty');
          const entity = this.findEntityByTarget(target);
          if (!entity) {
            throw new Error(`removeBlockProperty: target ${String(target)} not found`);
          }
          entity.props.delete(key);
        },
        addBlockTag: async (targetUuid: string, tagId: string | number) => {
          this.recordWrite('addBlockTag');
          const entity = this.entitiesByUuid.get(targetUuid);
          const tag = this.resolveTagRef(tagId);
          if (!entity || !tag) {
            throw new Error(`addBlockTag: target=${targetUuid} tag=${String(tagId)} not found`);
          }
          entity.tagIdents.add(tag.ident);
        },
      },
    } as unknown as ILSPluginUser;
  }
}

interface MockZoteroItemRecord {
  readonly key: string;
  version: number;
  raw: RawZoteroItem;
}

interface MockZoteroCollectionRecord {
  readonly key: string;
  version: number;
  raw: RawZoteroCollection;
}

interface MockZoteroAccount {
  readonly apiKey: string;
  readonly userId: string;
  readonly username: string | null;
  readonly libraryRead: boolean;
  readonly notesRead: boolean;
  libraryVersion: number;
  readonly items: Map<string, MockZoteroItemRecord>;
  readonly collections: Map<string, MockZoteroCollectionRecord>;
  readonly deletedItems: Array<{ readonly key: string; readonly version: number }>;
  readonly deletedCollections: Array<{ readonly key: string; readonly version: number }>;
  revokedStatus: 401 | 403 | null;
  next412OnStart: { readonly start: number; readonly bumpVersionTo: number } | null;
}

interface RecordedZoteroRequest {
  readonly url: string;
  readonly pathname: string;
  readonly searchParams: URLSearchParams;
  readonly headers: Readonly<Record<string, string>>;
  readonly status: number;
}

function readHeaderCI(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

function parseOptionalInt(value: string | null | undefined): number | null {
  if (!value || !/^\d+$/.test(value.trim())) {
    return null;
  }
  return Number(value.trim());
}

class MockZoteroServer {
  private readonly accountsByKey = new Map<string, MockZoteroAccount>();
  readonly requests: RecordedZoteroRequest[] = [];

  addAccount(config: {
    readonly apiKey: string;
    readonly userId: string;
    readonly username: string | null;
    readonly libraryRead?: boolean;
    readonly notesRead?: boolean;
    readonly libraryVersion?: number;
  }): MockZoteroAccount {
    const account: MockZoteroAccount = {
      apiKey: config.apiKey,
      userId: config.userId,
      username: config.username,
      libraryRead: config.libraryRead ?? true,
      notesRead: config.notesRead ?? true,
      libraryVersion: config.libraryVersion ?? 1,
      items: new Map(),
      collections: new Map(),
      deletedItems: [],
      deletedCollections: [],
      revokedStatus: null,
      next412OnStart: null,
    };
    this.accountsByKey.set(config.apiKey, account);
    return account;
  }

  getAccount(apiKey: string): MockZoteroAccount {
    const account = this.accountsByKey.get(apiKey);
    if (!account) {
      throw new Error(`Unknown mock Zotero account key: ${apiKey}`);
    }
    return account;
  }

  upsertCollection(
    apiKey: string,
    data: {
      readonly key: string;
      readonly name: string;
      readonly parentCollection?: string | false;
    },
    version?: number,
  ): void {
    const account = this.getAccount(apiKey);
    const ver = version ?? account.libraryVersion;
    account.libraryVersion = Math.max(account.libraryVersion, ver);
    account.collections.set(data.key, {
      key: data.key,
      version: ver,
      raw: {
        key: data.key,
        version: ver,
        data: {
          key: data.key,
          version: ver,
          name: data.name,
          parentCollection: data.parentCollection ?? false,
        },
      },
    });
  }

  upsertItem(
    apiKey: string,
    data: Record<string, unknown> & { readonly key: string; readonly itemType: string },
    options?: { readonly version?: number; readonly meta?: Record<string, unknown> },
  ): void {
    const account = this.getAccount(apiKey);
    const ver = options?.version ?? account.libraryVersion;
    account.libraryVersion = Math.max(account.libraryVersion, ver);
    const raw: RawZoteroItem = {
      key: data.key,
      version: ver,
      ...(options?.meta ? { meta: options.meta } : {}),
      data: {
        ...data,
        version: ver,
      },
    };
    account.items.set(data.key, { key: data.key, version: ver, raw });
  }

  trashItem(apiKey: string, key: string, version: number): void {
    const account = this.getAccount(apiKey);
    const record = account.items.get(key);
    if (!record) {
      throw new Error(`Item ${key} not found`);
    }
    account.libraryVersion = Math.max(account.libraryVersion, version);
    const prevData = (record.raw.data ?? {}) as Record<string, unknown>;
    record.version = version;
    record.raw = {
      ...record.raw,
      version,
      data: {
        ...prevData,
        version,
        deleted: 1,
      },
    };
  }

  deleteItem(apiKey: string, key: string, version: number): void {
    const account = this.getAccount(apiKey);
    account.libraryVersion = Math.max(account.libraryVersion, version);
    account.items.delete(key);
    account.deletedItems.push({ key, version });
  }

  clearRequests(): void {
    this.requests.length = 0;
  }

  private recordAndRespond(
    req: HttpRequest,
    url: URL,
    status: number,
    headers: Record<string, string>,
    bodyText: string,
  ): HttpResponse {
    this.requests.push({
      url: req.url,
      pathname: url.pathname,
      searchParams: url.searchParams,
      headers: req.headers,
      status,
    });
    return { status, headers, bodyText };
  }

  private isTrashed(raw: RawZoteroItem): boolean {
    const data = raw.data as Record<string, unknown> | undefined;
    return data?.deleted === 1 || data?.deleted === true;
  }

  readonly transport: HttpTransportShape = {
    request: (req: HttpRequest) =>
      Effect.sync(() => {
        const url = new URL(req.url);
        const apiKey = readHeaderCI(req.headers, 'Zotero-API-Key')?.trim() ?? '';
        const account = this.accountsByKey.get(apiKey);
        if (!account) {
          return this.recordAndRespond(req, url, 403, {}, 'Invalid key');
        }
        if (account.revokedStatus !== null) {
          return this.recordAndRespond(req, url, account.revokedStatus, {}, 'Forbidden');
        }

        const versionHeader = String(account.libraryVersion);
        const ifModifiedSince = parseOptionalInt(
          readHeaderCI(req.headers, 'If-Modified-Since-Version'),
        );
        const ifUnmodifiedSince = parseOptionalInt(
          readHeaderCI(req.headers, 'If-Unmodified-Since-Version'),
        );
        const start = parseOptionalInt(url.searchParams.get('start')) ?? 0;
        const limit = parseOptionalInt(url.searchParams.get('limit')) ?? 100;
        const since = parseOptionalInt(url.searchParams.get('since'));
        const includeTrashed = url.searchParams.get('includeTrashed') === '1';

        if (url.pathname === '/keys/current') {
          return this.recordAndRespond(
            req,
            url,
            200,
            { 'last-modified-version': versionHeader },
            JSON.stringify({
              userID: Number(account.userId),
              username: account.username,
              access: {
                user: {
                  library: account.libraryRead,
                  notes: account.notesRead,
                },
              },
            }),
          );
        }

        const userPrefix = `/users/${account.userId}`;
        if (!url.pathname.startsWith(`${userPrefix}/`)) {
          return this.recordAndRespond(req, url, 403, {}, 'Wrong user');
        }
        const subPath = url.pathname.slice(userPrefix.length);

        if (subPath === '/collections') {
          if (start === 0 && ifModifiedSince !== null && ifModifiedSince >= account.libraryVersion) {
            return this.recordAndRespond(req, url, 304, { 'last-modified-version': versionHeader }, '');
          }
          let list = Array.from(account.collections.values());
          if (since !== null) {
            list = list.filter((entry) => entry.version > since);
          }
          const page = list.slice(start, start + limit).map((entry) => entry.raw);
          return this.recordAndRespond(
            req,
            url,
            200,
            {
              'last-modified-version': versionHeader,
              'total-results': String(list.length),
            },
            JSON.stringify(page),
          );
        }

        if (subPath === '/deleted') {
          if (ifModifiedSince !== null && ifModifiedSince >= account.libraryVersion) {
            return this.recordAndRespond(req, url, 304, { 'last-modified-version': versionHeader }, '');
          }
          const threshold = since ?? 0;
          const items = account.deletedItems
            .filter((entry) => entry.version > threshold)
            .map((entry) => entry.key);
          const collections = account.deletedCollections
            .filter((entry) => entry.version > threshold)
            .map((entry) => entry.key);
          return this.recordAndRespond(
            req,
            url,
            200,
            { 'last-modified-version': versionHeader },
            JSON.stringify({
              collections,
              items,
              searches: [],
              tags: [],
              settings: [],
            }),
          );
        }

        if (subPath === '/items/top') {
          if (start === 0 && ifModifiedSince !== null && ifModifiedSince >= account.libraryVersion) {
            return this.recordAndRespond(req, url, 304, { 'last-modified-version': versionHeader }, '');
          }
          if (start > 0 && ifUnmodifiedSince !== null && ifUnmodifiedSince < account.libraryVersion) {
            return this.recordAndRespond(req, url, 412, { 'last-modified-version': versionHeader }, '');
          }
          const itemType = url.searchParams.get('itemType');
          const list = Array.from(account.items.values()).filter((entry) => {
            const data = entry.raw.data as Record<string, unknown> | undefined;
            if (typeof data?.parentItem === 'string' && data.parentItem.length > 0) {
              return false;
            }
            if (!includeTrashed && this.isTrashed(entry.raw)) {
              return false;
            }
            if (itemType === '-note' && data?.itemType === 'note') {
              return false;
            }
            if (since !== null && entry.version <= since) {
              return false;
            }
            return true;
          });
          const page = list.slice(start, start + limit).map((entry) => entry.raw);
          return this.recordAndRespond(
            req,
            url,
            200,
            {
              'last-modified-version': versionHeader,
              'total-results': String(list.length),
            },
            JSON.stringify(page),
          );
        }

        if (subPath === '/items') {
          if (
            account.next412OnStart !== null &&
            start === account.next412OnStart.start &&
            ifUnmodifiedSince !== null
          ) {
            const bumped = account.next412OnStart.bumpVersionTo;
            account.next412OnStart = null;
            account.libraryVersion = bumped;
            return this.recordAndRespond(req, url, 412, { 'last-modified-version': String(bumped) }, '');
          }
          if (start > 0 && ifUnmodifiedSince !== null && ifUnmodifiedSince < account.libraryVersion) {
            return this.recordAndRespond(req, url, 412, { 'last-modified-version': versionHeader }, '');
          }
          if (start === 0 && ifModifiedSince !== null && ifModifiedSince >= account.libraryVersion) {
            return this.recordAndRespond(req, url, 304, { 'last-modified-version': versionHeader }, '');
          }
          const itemKeyParam = url.searchParams.get('itemKey');
          let list: MockZoteroItemRecord[];
          if (itemKeyParam) {
            const requested = new Set(itemKeyParam.split(',').map((k) => k.trim()));
            list = Array.from(account.items.values()).filter(
              (entry) =>
                requested.has(entry.key) && (includeTrashed || !this.isTrashed(entry.raw)),
            );
          } else {
            list = Array.from(account.items.values()).filter((entry) => {
              if (!includeTrashed && this.isTrashed(entry.raw)) {
                return false;
              }
              if (since !== null && entry.version <= since) {
                return false;
              }
              return true;
            });
          }
          const page = list.slice(start, start + limit).map((entry) => entry.raw);
          return this.recordAndRespond(
            req,
            url,
            200,
            {
              'last-modified-version': versionHeader,
              'total-results': String(list.length),
            },
            JSON.stringify(page),
          );
        }

        const childrenMatch = /^\/items\/([^/]+)\/children$/.exec(subPath);
        if (childrenMatch) {
          const parentKey = decodeURIComponent(childrenMatch[1]!);
          if (!account.items.has(parentKey)) {
            return this.recordAndRespond(req, url, 404, { 'last-modified-version': versionHeader }, '');
          }
          const list = Array.from(account.items.values()).filter((entry) => {
            const data = entry.raw.data as Record<string, unknown> | undefined;
            if (data?.parentItem !== parentKey) {
              return false;
            }
            if (!includeTrashed && this.isTrashed(entry.raw)) {
              return false;
            }
            if (since !== null && entry.version <= since) {
              return false;
            }
            return true;
          });
          const page = list.slice(start, start + limit).map((entry) => entry.raw);
          return this.recordAndRespond(
            req,
            url,
            200,
            {
              'last-modified-version': versionHeader,
              'total-results': String(list.length),
            },
            JSON.stringify(page),
          );
        }

        const singleMatch = /^\/items\/([^/]+)$/.exec(subPath);
        if (singleMatch) {
          const key = decodeURIComponent(singleMatch[1]!);
          const record = account.items.get(key);
          if (!record) {
            return this.recordAndRespond(req, url, 404, { 'last-modified-version': versionHeader }, '');
          }
          return this.recordAndRespond(
            req,
            url,
            200,
            { 'last-modified-version': versionHeader },
            JSON.stringify(record.raw),
          );
        }

        return this.recordAndRespond(req, url, 404, {}, 'Not found');
      }),
  };
}

class MockReaderServer implements Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> {
  readonly itemsById = new Map<string, RawReaderItem>();
  readonly validTokens = new Set<string>(['rw_valid_token']);

  upsert(item: RawReaderItem): void {
    this.itemsById.set(String(item.id), item);
  }

  verifyAuth(token: string): Effect.Effect<boolean, SourceError> {
    if (!this.validTokens.has(token.trim())) {
      return Effect.fail(makeReadwiseAuthError('Unauthorized (HTTP 401)'));
    }
    return Effect.succeed(true);
  }

  listPage(
    token: string,
    params: ReaderListParams = {},
  ): Effect.Effect<ReaderListPageResponse, SourceError> {
    return Effect.tryPromise({
      try: async () => {
        if (!this.validTokens.has(token.trim())) {
          throw makeReadwiseAuthError('Unauthorized (HTTP 401)');
        }
        if (params.id) {
          const found = this.itemsById.get(params.id);
          return {
            count: found ? 1 : 0,
            nextPageCursor: null,
            results: found ? [found] : [],
          };
        }
        let filtered = Array.from(this.itemsById.values());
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
        return {
          count: filtered.length,
          nextPageCursor: null,
          results: filtered,
        };
      },
      catch: (error): SourceError =>
        error && typeof error === 'object' && '_tag' in error
          ? (error as SourceError)
          : makeReadwiseTransientError(error instanceof Error ? error.message : String(error)),
    });
  }
}

interface InMemoryCatalogStore {
  readonly port: CatalogStoragePort;
  readonly raw: Map<string, string>;
}

function createInMemoryCatalogStore(): InMemoryCatalogStore {
  const raw = new Map<string, string>();
  return {
    raw,
    port: {
      async readText(key: string): Promise<string | null> {
        return raw.get(key) ?? null;
      },
      async writeText(key: string, content: string): Promise<void> {
        raw.set(key, content);
      },
      async remove(key: string): Promise<void> {
        raw.delete(key);
      },
    },
  };
}

interface ZoteroMatrixHarness {
  readonly db: InMemoryLogseqDb;
  readonly zotero: MockZoteroServer;
  readonly reader: MockReaderServer;
  readonly clock: DeterministicClock;
  readonly controller: FolioController;
  readonly catalogStore: InMemoryCatalogStore;
  readonly getSettings: () => LocalPluginSettingsV2;
}

function createHarness(graphKey: string): ZoteroMatrixHarness {
  const db = new InMemoryLogseqDb(graphKey);
  const zotero = new MockZoteroServer();
  const reader = new MockReaderServer();
  const clock = new DeterministicClock('2026-12-18T10:00:00.000Z');
  const catalogStore = createInMemoryCatalogStore();
  const catalogStorage = makeCatalogStorageFromPort(catalogStore.port);

  const readerCatalogDriver = createReadwiseCatalogDriver(reader, catalogStorage);
  const readwiseAdapter = createReadwiseSourceAdapter(reader, { catalog: readerCatalogDriver });

  const zoteroClient = new ZoteroHttpClient({
    transport: zotero.transport,
    baseUrl: 'https://zotero.test',
    baseBackoffMs: 1,
    maxBackoffMs: 5,
  });
  const zoteroCatalogDriver = createZoteroCatalogDriver(zoteroClient, catalogStorage);
  const zoteroAdapter = createZoteroSourceAdapter(zoteroClient, { catalog: zoteroCatalogDriver });

  const sourceRegistry = createSourceRegistry([readwiseAdapter, zoteroAdapter]);

  let storedSettings: LocalPluginSettingsV2 = { version: 2, byConfigPageUuid: {} };
  const settingsAdapter: LocalSettingsAdapter = {
    read: () => storedSettings,
    write: async (next) => {
      storedSettings = next;
    },
  };

  const options: PluginControllerOptions = {
    sdk: db.createSdk(),
    sourceRegistry,
    settingsAdapter,
    catalogStorageShape: catalogStorage,
    clock: clock.clock,
    settleInsert: async () => undefined,
    now: clock.api.now,
  };

  const controller = createPluginController(options);
  return {
    db,
    zotero,
    reader,
    clock,
    controller,
    catalogStore,
    getSettings: () => storedSettings,
  };
}

function makeDefaultDraft(updatedAt = '2026-12-18T10:00:00.000Z'): GraphSharedConfigV3 {
  return createDefaultGraphConfig(updatedAt);
}

describe('Zotero integration matrix', () => {
  it('1. initializes decoupled Schema without credentials when zoteroCollections shares default tags', async () => {
    const harness = createHarness('graph-zotero-1');
    try {
      const booted = await harness.controller.boot();
      expect(booted.graph.status).toBe('uninitialized');

      const base = makeDefaultDraft();
      const draft: GraphSharedConfigV3 = {
        ...base,
        bindings: {
          ...base.bindings,
          props: {
            ...base.bindings.props,
            zoteroCollections: {
              enabled: true,
              target: { mode: 'default', defaultKey: 'tags' },
            },
          },
        },
      };

      const initResult = await harness.controller.initializeSchema(draft);
      expect(initResult.ok).toBe(true);
      if (!initResult.ok) {
        return;
      }

      const configPage = harness.db.entitiesByUuid.get(initResult.configPageUuid);
      expect(configPage).toBeDefined();
      expect(configPage?.props.has(INTERNAL_PROPS.config.ident)).toBe(true);
      expect(harness.db.propsByIdent.has(DEFAULT_PROP_TARGETS.tags.ident)).toBe(false);
      expect(harness.db.propsByIdent.has(DEFAULT_PROP_TARGETS['zotero-url'].ident)).toBe(false);

      const zoteroInitRes = await harness.controller.initializeSourceSchema('zotero');
      expect(zoteroInitRes.ok).toBe(true);

      const refTag = harness.db.tagsByIdent.get(TAG_SPECS.reference.defaultIdent);
      const noteTag = harness.db.tagsByIdent.get(TAG_SPECS.documentNote.defaultIdent);
      const hlTag = harness.db.tagsByIdent.get(TAG_SPECS.highlight.defaultIdent);
      expect(refTag).toBeDefined();
      expect(noteTag).toBeDefined();
      expect(hlTag).toBeDefined();

      const tagsUpserts = harness.db.upsertPropertyKeys.filter(
        (key) => key === DEFAULT_PROP_TARGETS.tags.key,
      );
      expect(tagsUpserts).toHaveLength(1);
      const tagsProp = harness.db.propsByIdent.get(DEFAULT_PROP_TARGETS.tags.ident);
      expect(tagsProp?.hideEmptyValue).toBe(true);
      expect(harness.db.propsByIdent.has(DEFAULT_PROP_TARGETS.collections.ident)).toBe(false);

      const zoteroUrlIdent = DEFAULT_PROP_TARGETS['zotero-url'].ident;
      expect(refTag?.propertyIdents).toContain(zoteroUrlIdent);
      expect(noteTag?.propertyIdents).toContain(zoteroUrlIdent);
      expect(hlTag?.propertyIdents).toContain(zoteroUrlIdent);

      const snap = harness.controller.getSnapshot();
      expect(snap.sources.zotero.status).toBe('disconnected');
      expect(snap.sources['readwise-reader'].status).toBe('disconnected');
    } finally {
      await harness.controller.dispose();
    }
  });

  it('2. runs Zotero-only sync with Readwise unconfigured and maps entities, options, and hierarchy', async () => {
    const harness = createHarness('graph-zotero-2');
    const apiKey = 'zot_alice_key';
    harness.zotero.addAccount({
      apiKey,
      userId: '1001',
      username: 'alice',
      libraryRead: true,
      notesRead: true,
      libraryVersion: 1,
    });
    harness.zotero.upsertCollection(apiKey, { key: 'COL_DESIGN', name: 'Design' }, 1);
    harness.zotero.upsertCollection(
      apiKey,
      { key: 'COL_UIUX', name: 'UI/UX', parentCollection: 'COL_DESIGN' },
      1,
    );
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'DOC_MAIN',
        itemType: 'journalArticle',
        title: 'Deep Research Paper',
        DOI: '10.1000/xyz123',
        ISBN: '978-0-13-110362-7',
        citationKey: 'ada2018deep',
        url: '',
        date: '2018',
        dateAdded: '2026-12-01T10:00:00Z',
        dateModified: '2026-12-01T10:00:00Z',
        creators: [
          { creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' },
          { creatorType: 'editor', firstName: 'Grace', lastName: 'Hopper' },
          { creatorType: 'translator', firstName: 'Alan', lastName: 'Turing' },
        ],
        tags: [
          { tag: 'manual-tag', type: 0 },
          { tag: 'auto-tag', type: 1 },
        ],
        collections: ['COL_UIUX'],
      },
      { version: 1, meta: { parsedDate: '2018' } },
    );
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'NOTE_HTML',
        itemType: 'note',
        parentItem: 'DOC_MAIN',
        note: '<p>Key insight</p><img src="data:image/png;base64,AAA" /><p>Second line</p>',
        dateAdded: '2026-12-01T10:01:00Z',
        dateModified: '2026-12-01T10:01:00Z',
      },
      { version: 1 },
    );
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'ATT_PDF',
        itemType: 'attachment',
        parentItem: 'DOC_MAIN',
        filename: 'paper.pdf',
        title: 'paper.pdf',
      },
      { version: 1, meta: { numChildren: 4 } },
    );
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'ANN_STICKY',
        itemType: 'annotation',
        parentItem: 'ATT_PDF',
        annotationType: 'note',
        annotationComment: 'Sticky thought',
        annotationPosition: JSON.stringify({ pageIndex: 5 }),
        annotationSortIndex: '00005|000001|00000',
        dateAdded: '2026-12-01T10:02:00Z',
        dateModified: '2026-12-01T10:02:00Z',
      },
      { version: 1 },
    );
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'ANN_HL',
        itemType: 'annotation',
        parentItem: 'ATT_PDF',
        annotationType: 'highlight',
        annotationText: 'Important quote',
        annotationComment: 'My highlight comment',
        annotationPosition: JSON.stringify({ pageIndex: 2 }),
        annotationSortIndex: '00002|000001|00000',
        dateAdded: '2026-12-01T10:03:00Z',
        dateModified: '2026-12-01T10:03:00Z',
      },
      { version: 1 },
    );
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'ANN_IMG',
        itemType: 'annotation',
        parentItem: 'ATT_PDF',
        annotationType: 'image',
        annotationComment: 'Figure overview',
        annotationPosition: JSON.stringify({ pageIndex: 4 }),
        annotationSortIndex: '00004|000001|00000',
        dateAdded: '2026-12-01T10:04:00Z',
        dateModified: '2026-12-01T10:04:00Z',
      },
      { version: 1 },
    );
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'ANN_INK',
        itemType: 'annotation',
        parentItem: 'ATT_PDF',
        annotationType: 'ink',
        annotationComment: '',
        annotationPosition: JSON.stringify({ pageIndex: 4 }),
        annotationSortIndex: '00004|000002|00000',
        dateAdded: '2026-12-01T10:05:00Z',
        dateModified: '2026-12-01T10:05:00Z',
      },
      { version: 1 },
    );
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'ATT_STANDALONE',
        itemType: 'attachment',
        filename: 'slides-deck.pdf',
        title: 'Ignored Attachment Title',
        dateAdded: '2026-12-01T10:06:00Z',
        dateModified: '2026-12-01T10:06:00Z',
      },
      { version: 1, meta: { numChildren: 1 } },
    );
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'ANN_STANDALONE',
        itemType: 'annotation',
        parentItem: 'ATT_STANDALONE',
        annotationType: 'highlight',
        annotationText: 'Slide highlight',
        annotationPosition: JSON.stringify({ pageIndex: 0 }),
        dateAdded: '2026-12-01T10:07:00Z',
        dateModified: '2026-12-01T10:07:00Z',
      },
      { version: 1 },
    );
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'NOTE_STANDALONE',
        itemType: 'note',
        note: '<p>Orphan standalone note</p>',
        dateAdded: '2026-12-01T10:08:00Z',
        dateModified: '2026-12-01T10:08:00Z',
      },
      { version: 1 },
    );

    try {
      await harness.controller.boot();
      const initRes = await harness.controller.initializeSchema(makeDefaultDraft());
      expect(initRes.ok).toBe(true);
      const zInitRes = await harness.controller.initializeSourceSchema('zotero');
      expect(zInitRes.ok).toBe(true);

      const saveRes = await harness.controller.enableSource('zotero', { token: apiKey });
      expect(saveRes.ok).toBe(true);
      if (!saveRes.ok) {
        return;
      }

      expect(saveRes.localState.sources.zotero.keyInfo).toEqual({
        userId: '1001',
        username: 'alice',
        libraryRead: true,
        notesRead: true,
      });
      expect(harness.controller.getSnapshot().sources['readwise-reader']).toEqual({
        status: 'disconnected',
        reason: 'schema_uninitialized',
        lastError: null,
      });

      const outcome = await harness.controller.triggerSync('zotero', 'manual');
      expect(outcome?.kind).toBe('completed');

      const docMatches = harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'DOC_MAIN'));
      expect(docMatches).toHaveLength(1);
      const docPage = docMatches[0]!;
      expect(docPage.tagIdents.has(TAG_SPECS.reference.defaultIdent)).toBe(true);
      expect(docPage.props.get(DEFAULT_PROP_TARGETS.doi.ident)).toBe('10.1000/xyz123');
      expect(docPage.props.get(DEFAULT_PROP_TARGETS.isbn.ident)).toBe('978-0-13-110362-7');
      expect(docPage.props.get(DEFAULT_PROP_TARGETS['citation-key'].ident)).toBe('ada2018deep');
      expect(docPage.props.get(DEFAULT_PROP_TARGETS['source-url'].ident)).toBe(
        'https://doi.org/10.1000/xyz123',
      );
      expect(docPage.props.has(DEFAULT_PROP_TARGETS['published-date'].ident)).toBe(false);
      expect(docPage.props.get(DEFAULT_PROP_TARGETS['zotero-url'].ident)).toBe(
        'zotero://select/library/items/DOC_MAIN',
      );
      expect(harness.db.getNodePropTitles(docPage, DEFAULT_PROP_TARGETS.author.ident)).toEqual([
        'Ada Lovelace',
      ]);
      expect(harness.db.getNodePropTitles(docPage, DEFAULT_PROP_TARGETS.tags.ident)).toEqual([
        'manual-tag',
      ]);
      expect(
        harness.db.getNodePropTitles(docPage, DEFAULT_PROP_TARGETS.collections.ident),
      ).toEqual(['Design/UI／UX']);

      const htmlNote = harness.db.findByAnchor(makeAnchorKey('zotero', 'doc-note', 'NOTE_HTML'))[0];
      expect(htmlNote).toBeDefined();
      expect(htmlNote?.tagIdents.has(TAG_SPECS.documentNote.defaultIdent)).toBe(true);
      expect(htmlNote?.title).toContain('Key insight');
      expect(htmlNote?.title).toContain('Second line');
      expect(htmlNote?.title).not.toContain('data:image');
      expect(htmlNote?.title).not.toContain('<img');
      expect(htmlNote?.props.get(DEFAULT_PROP_TARGETS['zotero-url'].ident)).toBe(
        'zotero://select/library/items/NOTE_HTML',
      );

      const stickyNote = harness.db.findByAnchor(
        makeAnchorKey('zotero', 'doc-note', 'ANN_STICKY'),
      )[0];
      expect(stickyNote).toBeDefined();
      expect(stickyNote?.tagIdents.has(TAG_SPECS.documentNote.defaultIdent)).toBe(true);
      expect(stickyNote?.title).toBe('Sticky thought');
      expect(stickyNote?.props.get(DEFAULT_PROP_TARGETS['zotero-url'].ident)).toBe(
        'zotero://open-pdf/library/items/ATT_PDF?page=6&annotation=ANN_STICKY',
      );

      const hlBlock = harness.db.findByAnchor(makeAnchorKey('zotero', 'highlight', 'ANN_HL'))[0];
      expect(hlBlock).toBeDefined();
      expect(hlBlock?.tagIdents.has(TAG_SPECS.highlight.defaultIdent)).toBe(true);
      expect(hlBlock?.title).toBe('Important quote');
      const hlNote = harness.db.findByAnchor(
        makeAnchorKey('zotero', 'highlight-note', 'ANN_HL'),
      )[0];
      expect(hlNote).toBeDefined();
      expect(hlNote?.parentId).toBe(hlBlock?.id);
      expect(hlNote?.title).toBe('My highlight comment');

      const imgBlock = harness.db.findByAnchor(makeAnchorKey('zotero', 'highlight', 'ANN_IMG'))[0];
      expect(imgBlock).toBeDefined();
      expect(imgBlock?.tagIdents.has(TAG_SPECS.highlight.defaultIdent)).toBe(true);
      expect(imgBlock?.title).toBe('[Image]');
      const imgNote = harness.db.findByAnchor(
        makeAnchorKey('zotero', 'highlight-note', 'ANN_IMG'),
      )[0];
      expect(imgNote?.parentId).toBe(imgBlock?.id);
      expect(imgNote?.title).toBe('Figure overview');

      expect(harness.db.findByAnchor(makeAnchorKey('zotero', 'highlight', 'ANN_INK'))).toHaveLength(
        0,
      );

      const standaloneDoc = harness.db.findByAnchor(
        makeAnchorKey('zotero', 'doc', 'ATT_STANDALONE'),
      )[0];
      expect(standaloneDoc).toBeDefined();
      expect(standaloneDoc?.tagIdents.has(TAG_SPECS.reference.defaultIdent)).toBe(true);
      expect(standaloneDoc?.title).toBe('slides-deck.pdf');
      expect(standaloneDoc?.props.get(DEFAULT_PROP_TARGETS['zotero-url'].ident)).toBe(
        'zotero://select/library/items/ATT_STANDALONE',
      );

      expect(
        harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'NOTE_STANDALONE')),
      ).toHaveLength(0);
      expect(
        harness.db.findByAnchor(makeAnchorKey('zotero', 'doc-note', 'NOTE_STANDALONE')),
      ).toHaveLength(0);

      const currentConfig = harness.controller.getSnapshot().graphConfig!;
      const updatedConfig: GraphSharedConfigV3 = {
        ...currentConfig,
        titleSanitization: {
          ...currentConfig.titleSanitization,
          preserveTaxonomyHierarchy: false,
        },
        bindings: {
          ...currentConfig.bindings,
          propOptions: {
            author: { includeAllCreatorRoles: true },
            zoteroTags: { excludeAutoTags: false },
          },
        },
      };
      const saveCfgRes = await harness.controller.saveSchemaConfig(updatedConfig);
      expect(saveCfgRes.ok).toBe(true);
      const saveZoteroOptRes = await harness.controller.saveSourceSettings('zotero', {
        schema: {
          propOptions: {
            zoteroTags: { excludeAutoTags: false },
          },
        },
      });
      expect(saveZoteroOptRes.ok).toBe(true);

      const prevRaw = harness.zotero.getAccount(apiKey).items.get('DOC_MAIN')!.raw.data as Record<
        string,
        unknown
      >;
      harness.zotero.upsertItem(
        apiKey,
        {
          ...prevRaw,
          key: 'DOC_MAIN',
          itemType: 'journalArticle',
          dateModified: '2026-12-02T10:00:00Z',
        },
        { version: 2, meta: { parsedDate: '2018' } },
      );

      const secondOutcome = await harness.controller.triggerSync('zotero', 'manual');
      expect(secondOutcome?.kind).toBe('completed');

      expect(
        new Set(harness.db.getNodePropTitles(docPage, DEFAULT_PROP_TARGETS.author.ident)),
      ).toEqual(new Set(['Ada Lovelace', 'Grace Hopper', 'Alan Turing']));
      expect(
        new Set(harness.db.getNodePropTitles(docPage, DEFAULT_PROP_TARGETS.tags.ident)),
      ).toEqual(new Set(['manual-tag', 'auto-tag']));
      expect(
        harness.db.getNodePropTitles(docPage, DEFAULT_PROP_TARGETS.collections.ident),
      ).toEqual(['Design／UI／UX']);
    } finally {
      await harness.controller.dispose();
    }
  });

  it('3. second sync returns 304 and performs 0 DB write calls', async () => {
    const harness = createHarness('graph-zotero-3');
    const apiKey = 'zot_noop_key';
    harness.zotero.addAccount({ apiKey, userId: '1003', username: 'noop', libraryVersion: 5 });
    harness.zotero.upsertItem(apiKey, {
      key: 'DOC_1',
      itemType: 'journalArticle',
      title: 'Stable Paper',
      dateAdded: '2026-12-01T00:00:00Z',
    });
    harness.zotero.upsertItem(apiKey, {
      key: 'NOTE_1',
      itemType: 'note',
      parentItem: 'DOC_1',
      note: '<p>Memo</p>',
      dateAdded: '2026-12-01T00:01:00Z',
    });

    try {
      await harness.controller.boot();
      await harness.controller.initializeSchema(makeDefaultDraft());
      await harness.controller.initializeSourceSchema('zotero');
      await harness.controller.enableSource('zotero', { token: apiKey });
      const first = await harness.controller.triggerSync('zotero', 'manual');
      expect(first?.kind).toBe('completed');

      harness.db.resetCounters();
      harness.zotero.clearRequests();

      const second = await harness.controller.triggerSync('zotero', 'manual');
      expect(second?.kind).toBe('completed');
      expect(harness.zotero.requests.some((req) => req.status === 304)).toBe(true);
      expect(harness.db.counters.total).toBe(0);
    } finally {
      await harness.controller.dispose();
    }
  });

  it('4. unions same-source multi-slot taxonomy targets and preserves independent default Tags', async () => {
    const harness = createHarness('graph-zotero-4');
    const apiKey = 'zot_union_key';
    const tagFromTag = harness.db.createUserTag(':user.class/LabelTag', 'LabelTag');
    const tagFromCol = harness.db.createUserTag(':user.class/FolderTag', 'FolderTag');
    const sharedTopic = harness.db.createUserProperty(':user.property/topic', {
      title: 'Topic',
      type: 'node',
      cardinality: 'many',
      classes: [tagFromTag.ident, tagFromCol.ident],
    });

    harness.zotero.addAccount({ apiKey, userId: '1004', username: 'union', libraryVersion: 1 });
    harness.zotero.upsertCollection(apiKey, { key: 'COL_SHARED', name: 'Shared' }, 1);
    harness.zotero.upsertCollection(apiKey, { key: 'COL_ONLY', name: 'OnlyCol' }, 1);
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'DOC_U',
        itemType: 'journalArticle',
        title: 'Union Paper',
        tags: [
          { tag: 'Shared', type: 0 },
          { tag: 'OnlyTag', type: 0 },
        ],
        collections: ['COL_SHARED', 'COL_ONLY'],
        dateAdded: '2026-12-01T00:00:00Z',
      },
      { version: 1 },
    );
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'NOTE_U',
        itemType: 'note',
        parentItem: 'DOC_U',
        note: '<p>Admit</p>',
      },
      { version: 1 },
    );

    try {
      await harness.controller.boot();
      const base = makeDefaultDraft();
      const draft: GraphSharedConfigV3 = {
        ...base,
        bindings: {
          ...base.bindings,
          props: {
            ...base.bindings.props,
            zoteroTags: { enabled: true, target: { mode: 'existing', ident: sharedTopic.ident } },
            zoteroCollections: {
              enabled: true,
              target: { mode: 'existing', ident: sharedTopic.ident },
            },
          },
          multiClassDefaultTagIdents: {
            zoteroTags: tagFromTag.ident,
            zoteroCollections: tagFromCol.ident,
          },
        },
      };
      const initRes = await harness.controller.initializeSchema(draft);
      expect(initRes.ok).toBe(true);
      const zInitRes = await harness.controller.initializeSourceSchema('zotero');
      expect(zInitRes.ok).toBe(true);
      const enableRes = await harness.controller.enableSource('zotero', { token: apiKey });
      expect(enableRes.ok).toBe(true);

      const first = await harness.controller.triggerSync('zotero', 'manual');
      expect(first?.kind).toBe('completed');

      const docPage = harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'DOC_U'))[0]!;
      const topicTitles = harness.db.getNodePropTitles(docPage, sharedTopic.ident);
      expect(topicTitles).toHaveLength(3);
      expect(new Set(topicTitles)).toEqual(new Set(['Shared', 'OnlyTag', 'OnlyCol']));

      const onlyTagPage = harness.db.findPageByTitle('OnlyTag')!;
      const onlyColPage = harness.db.findPageByTitle('OnlyCol')!;
      const sharedPage = harness.db.findPageByTitle('Shared')!;
      expect(onlyTagPage.tagIdents.has(tagFromTag.ident)).toBe(true);
      expect(onlyTagPage.tagIdents.has(tagFromCol.ident)).toBe(false);
      expect(onlyColPage.tagIdents.has(tagFromCol.ident)).toBe(true);
      expect(onlyColPage.tagIdents.has(tagFromTag.ident)).toBe(false);
      expect(sharedPage.tagIdents.has(tagFromTag.ident)).toBe(true);
      expect(sharedPage.tagIdents.has(tagFromCol.ident)).toBe(true);

      harness.zotero.upsertItem(
        apiKey,
        {
          key: 'DOC_U',
          itemType: 'journalArticle',
          title: 'Union Paper',
          tags: [{ tag: 'OnlyTag', type: 0 }],
          collections: ['COL_SHARED', 'COL_ONLY'],
          dateAdded: '2026-12-01T00:00:00Z',
          dateModified: '2026-12-02T00:00:00Z',
        },
        { version: 2 },
      );

      const second = await harness.controller.triggerSync('zotero', 'manual');
      expect(second?.kind).toBe('completed');
      expect(new Set(harness.db.getNodePropTitles(docPage, sharedTopic.ident))).toEqual(
        new Set(['Shared', 'OnlyTag', 'OnlyCol']),
      );
    } finally {
      await harness.controller.dispose();
    }
  });

  it('5. enforces Sync Scope with unset rules, case-sensitive auto syncTags, and recursive syncCollectionKeys', async () => {
    const harness = createHarness('graph-zotero-5');
    const apiKey = 'zot_scope_key';
    harness.zotero.addAccount({ apiKey, userId: '1005', username: 'scope', libraryVersion: 1 });
    harness.zotero.upsertCollection(apiKey, { key: 'COL_PARENT', name: 'Parent' }, 1);
    harness.zotero.upsertCollection(
      apiKey,
      { key: 'COL_CHILD', name: 'Child', parentCollection: 'COL_PARENT' },
      1,
    );
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'DOC_BARE',
        itemType: 'journalArticle',
        title: 'Bare Paper',
        tags: [],
        collections: [],
      },
      { version: 1 },
    );
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'DOC_AUTOTAG',
        itemType: 'journalArticle',
        title: 'AutoTag Paper',
        tags: [{ tag: 'ReadNow', type: 1 }],
        collections: [],
      },
      { version: 1 },
    );
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'DOC_WRONGCASE',
        itemType: 'journalArticle',
        title: 'WrongCase Paper',
        tags: [{ tag: 'readnow', type: 1 }],
        collections: [],
      },
      { version: 1 },
    );
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'DOC_CHILD_COL',
        itemType: 'journalArticle',
        title: 'Child Collection Paper',
        tags: [],
        collections: ['COL_CHILD'],
      },
      { version: 1 },
    );

    try {
      await harness.controller.boot();
      await harness.controller.initializeSchema(makeDefaultDraft());
      await harness.controller.initializeSourceSchema('zotero');
      await harness.controller.enableSource('zotero', { token: apiKey });

      await harness.controller.triggerSync('zotero', 'manual');
      expect(harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'DOC_BARE'))).toHaveLength(0);
      expect(harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'DOC_AUTOTAG'))).toHaveLength(
        0,
      );
      expect(harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'DOC_WRONGCASE'))).toHaveLength(
        0,
      );
      expect(harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'DOC_CHILD_COL'))).toHaveLength(
        0,
      );

      const updateRes = await harness.controller.saveSourceSettings('zotero', {
        admission: {
          includeWithHighlights: true,
          includeWithDocumentNote: true,
          syncTags: ['ReadNow'],
          syncCollectionKeys: ['COL_PARENT'],
        },
      });
      expect(updateRes.ok).toBe(true);

      await harness.controller.triggerSync('zotero', 'manual');
      expect(harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'DOC_BARE'))).toHaveLength(0);
      expect(harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'DOC_WRONGCASE'))).toHaveLength(
        0,
      );
      expect(harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'DOC_AUTOTAG'))).toHaveLength(
        1,
      );
      expect(harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'DOC_CHILD_COL'))).toHaveLength(
        1,
      );
    } finally {
      await harness.controller.dispose();
    }
  });

  it('6. evicts trashed and deleted items from Catalog Cache while preserving local pages and Local Blocks', async () => {
    const harness = createHarness('graph-zotero-6');
    const apiKey = 'zot_trash_key';
    harness.zotero.addAccount({ apiKey, userId: '1006', username: 'trash', libraryVersion: 1 });
    harness.zotero.upsertItem(
      apiKey,
      { key: 'DOC_TRASH', itemType: 'journalArticle', title: 'To Be Trashed' },
      { version: 1 },
    );
    harness.zotero.upsertItem(
      apiKey,
      { key: 'NOTE_TRASH', itemType: 'note', parentItem: 'DOC_TRASH', note: '<p>Note A</p>' },
      { version: 1 },
    );
    harness.zotero.upsertItem(
      apiKey,
      { key: 'DOC_DEL', itemType: 'journalArticle', title: 'To Be Deleted' },
      { version: 1 },
    );
    harness.zotero.upsertItem(
      apiKey,
      { key: 'NOTE_DEL', itemType: 'note', parentItem: 'DOC_DEL', note: '<p>Note B</p>' },
      { version: 1 },
    );
    harness.zotero.upsertItem(
      apiKey,
      { key: 'DOC_KEEP', itemType: 'journalArticle', title: 'Still Active' },
      { version: 1 },
    );
    harness.zotero.upsertItem(
      apiKey,
      { key: 'NOTE_KEEP', itemType: 'note', parentItem: 'DOC_KEEP', note: '<p>Note C</p>' },
      { version: 1 },
    );

    try {
      await harness.controller.boot();
      const initRes = await harness.controller.initializeSchema(makeDefaultDraft());
      expect(initRes.ok).toBe(true);
      if (!initRes.ok) {
        return;
      }
      await harness.controller.initializeSourceSchema('zotero');
      await harness.controller.enableSource('zotero', { token: apiKey });
      await harness.controller.triggerSync('zotero', 'manual');

      const trashPage = harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'DOC_TRASH'))[0]!;
      const delPage = harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'DOC_DEL'))[0]!;
      const localTrashBlock = harness.db.addLocalBlock(trashPage.uuid, 'Local block on trashed');
      const localDelBlock = harness.db.addLocalBlock(delPage.uuid, 'Local block on deleted');

      expect(
        harness.controller.getSnapshot().catalogs.zotero.entries.map((e) => e.remoteDocId),
      ).toEqual(expect.arrayContaining(['DOC_TRASH', 'DOC_DEL', 'DOC_KEEP']));

      harness.zotero.trashItem(apiKey, 'DOC_TRASH', 2);
      harness.zotero.deleteItem(apiKey, 'DOC_DEL', 2);
      harness.zotero.clearRequests();

      const incOutcome = await harness.controller.triggerSync('zotero', 'manual');
      expect(incOutcome?.kind).toBe('completed');

      expect(
        harness.zotero.requests.some(
          (req) =>
            req.pathname === '/users/1006/items' &&
            req.searchParams.get('includeTrashed') === '1',
        ),
      ).toBe(true);
      expect(
        harness.zotero.requests.some((req) => req.pathname === '/users/1006/deleted'),
      ).toBe(true);

      const remainingIds = harness.controller
        .getSnapshot()
        .catalogs.zotero.entries.map((e) => e.remoteDocId);
      expect(remainingIds).toEqual(['DOC_KEEP']);

      const persistedRaw = harness.catalogStore.raw.get(
        catalogDocsFileKey(initRes.configPageUuid, 'zotero'),
      );
      expect(persistedRaw).toBeDefined();
      const persisted = JSON.parse(persistedRaw!) as {
        entries: Array<{ remoteDocId: string }>;
      };
      expect(persisted.entries.map((e) => e.remoteDocId)).toEqual(['DOC_KEEP']);

      expect(harness.db.entitiesByUuid.get(trashPage.uuid)).toBeDefined();
      expect(harness.db.entitiesByUuid.get(delPage.uuid)).toBeDefined();
      expect(harness.db.entitiesByUuid.get(localTrashBlock.uuid)?.title).toBe(
        'Local block on trashed',
      );
      expect(harness.db.entitiesByUuid.get(localDelBlock.uuid)?.title).toBe(
        'Local block on deleted',
      );
    } finally {
      await harness.controller.dispose();
    }
  });

  it('7. isolates dual-source auth expiry (403) and keeps duplicate titles as independent pages', async () => {
    const harness = createHarness('graph-zotero-7');
    const zoteroKey = 'zot_dual_key';
    const readwiseKey = 'rw_valid_token';

    harness.zotero.addAccount({
      apiKey: zoteroKey,
      userId: '1007',
      username: 'dual',
      libraryVersion: 1,
    });
    harness.zotero.upsertItem(
      zoteroKey,
      { key: 'Z_DUP', itemType: 'journalArticle', title: 'Shared Title Article' },
      { version: 1 },
    );
    harness.zotero.upsertItem(
      zoteroKey,
      { key: 'Z_NOTE', itemType: 'note', parentItem: 'Z_DUP', note: '<p>From Zotero</p>' },
      { version: 1 },
    );

    harness.reader.upsert({
      id: 'rw_dup',
      title: 'Shared Title Article',
      category: 'article',
      location: 'library',
      url: 'https://readwise.io/reader/shared/rw_dup',
      source_url: 'https://example.com/shared',
      saved_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
      notes: 'From Readwise',
    });

    try {
      await harness.controller.boot();
      await harness.controller.initializeSchema(makeDefaultDraft());
      expect((await harness.controller.initializeSourceSchema('readwise-reader')).ok).toBe(true);
      expect(
        (await harness.controller.enableSource('readwise-reader', { token: readwiseKey })).ok,
      ).toBe(true);
      expect((await harness.controller.initializeSourceSchema('zotero')).ok).toBe(true);
      expect(
        (await harness.controller.enableSource('zotero', { token: zoteroKey })).ok,
      ).toBe(true);

      await harness.controller.triggerSync('readwise-reader', 'manual');
      await harness.controller.triggerSync('zotero', 'manual');

      const rwPages = harness.db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'rw_dup'));
      const zPages = harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'Z_DUP'));
      expect(rwPages).toHaveLength(1);
      expect(zPages).toHaveLength(1);
      expect(rwPages[0]!.uuid).not.toBe(zPages[0]!.uuid);

      harness.zotero.getAccount(zoteroKey).revokedStatus = 403;
      const zOutcome = await harness.controller.triggerSync('zotero', 'manual');
      expect(zOutcome?.kind).not.toBe('completed');

      const snap = harness.controller.getSnapshot();
      expect(snap.sources.zotero.status).toBe('disconnected');
      if (snap.sources.zotero.status === 'disconnected') {
        expect(snap.sources.zotero.reason).toBe('token_invalidated');
      }
      expect(snap.sources['readwise-reader'].status).toBe('idle');

      harness.clock.advanceMs(60_000);
      harness.reader.upsert({
        id: 'rw_new',
        title: 'Still Syncing Readwise',
        category: 'article',
        location: 'library',
        url: 'https://readwise.io/reader/shared/rw_new',
        source_url: 'https://example.com/new',
        saved_at: '2026-12-18T10:01:00Z',
        updated_at: '2026-12-18T10:01:00Z',
        notes: 'Readwise note',
      });
      const rwOutcome = await harness.controller.triggerSync('readwise-reader', 'manual');
      expect(rwOutcome?.kind).toBe('completed');
      expect(
        harness.db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'rw_new')),
      ).toHaveLength(1);
    } finally {
      await harness.controller.dispose();
    }
  });

  it('8. searches catalog by DOI, hyphenless ISBN, Citation Key, Collections and imports excluded doc at cursor', async () => {
    const harness = createHarness('graph-zotero-8');
    const apiKey = 'zot_import_key';
    harness.zotero.addAccount({ apiKey, userId: '1008', username: 'importer', libraryVersion: 1 });
    harness.zotero.upsertCollection(apiKey, { key: 'COL_ARCH', name: 'Architecture' }, 1);
    harness.zotero.upsertItem(
      apiKey,
      {
        key: 'DOC_EXCLUDED',
        itemType: 'book',
        title: 'Systems Craft',
        DOI: '10.5555/987654',
        ISBN: '978-1-491-95035-7',
        citationKey: 'kleppmann2017ddia',
        collections: ['COL_ARCH'],
        dateAdded: '2026-12-01T00:00:00Z',
        dateModified: '2026-12-01T00:00:00Z',
      },
      { version: 1 },
    );

    const hostPage = harness.db.createUserPage('Reading List');
    const cursorBlock = harness.db.addLocalBlock(hostPage.uuid, 'See ');
    harness.db.editingBlockUuid = cursorBlock.uuid;
    harness.db.editingCursorPos = 4;

    try {
      await harness.controller.boot();
      await harness.controller.initializeSchema(makeDefaultDraft());
      await harness.controller.initializeSourceSchema('zotero');
      await harness.controller.enableSource('zotero', { token: apiKey });
      await harness.controller.triggerSync('zotero', 'manual');

      expect(harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'DOC_EXCLUDED'))).toHaveLength(
        0,
      );

      const openRes = await harness.controller.openImportPicker('zotero', cursorBlock.uuid);
      expect(openRes).toEqual({ ok: true });

      const entries = harness.controller.getSnapshot().catalogs.zotero.entries;
      const emptyLocal = new Map();
      expect(
        filterAndRankCatalog(entries, emptyLocal, '10.5555/987654').map((r) => r.entry.remoteDocId),
      ).toEqual(['DOC_EXCLUDED']);
      expect(
        filterAndRankCatalog(entries, emptyLocal, '9781491950357').map((r) => r.entry.remoteDocId),
      ).toEqual(['DOC_EXCLUDED']);
      expect(
        filterAndRankCatalog(entries, emptyLocal, 'kleppmann2017ddia').map(
          (r) => r.entry.remoteDocId,
        ),
      ).toEqual(['DOC_EXCLUDED']);
      expect(
        filterAndRankCatalog(entries, emptyLocal, 'Architecture').map((r) => r.entry.remoteDocId),
      ).toEqual(['DOC_EXCLUDED']);

      const confirmRes = await harness.controller.confirmImport(
        'zotero',
        'DOC_EXCLUDED',
        'Systems Craft',
      );
      expect(confirmRes.ok).toBe(true);
      const importedPages = harness.db.findByAnchor(
        makeAnchorKey('zotero', 'doc', 'DOC_EXCLUDED'),
      );
      expect(importedPages).toHaveLength(1);
      expect(importedPages[0]!.title).toBe('Systems Craft');
      expect(harness.db.entitiesByUuid.get(cursorBlock.uuid)?.title).toBe(
        `See [[${importedPages[0]!.uuid}]]`,
      );
    } finally {
      await harness.controller.dispose();
    }

    const slashDb = new InMemoryLogseqDb('graph-zotero-8-slash');
    const init = await initializePlugin(slashDb.createSdk());
    try {
      expect(slashDb.slashCommands.get('import from zotero')).toBeUndefined();
      const uninitResult = await init.controller.openImportPicker('zotero', 'blk-1');
      expect(uninitResult.ok).toBe(false);
      if (!uninitResult.ok) {
        expect(uninitResult.reason).toBe('not_initialized');
      }

      await init.controller.initializeSchema(makeDefaultDraft());
      expect(slashDb.slashCommands.get('import from zotero')).toBeUndefined();
      const unconfiguredResult = await init.controller.openImportPicker('zotero', 'blk-2');
      expect(unconfiguredResult.ok).toBe(false);
      if (!unconfiguredResult.ok) {
        expect(unconfiguredResult.reason).toBe('source_schema_invalid');
      }
    } finally {
      await init.controller.dispose();
    }
  });

  it('9. restarts scan on D1 mid-scan drift (412) with If-Unmodified-Since-Version and syncs all items', async () => {
    const harness = createHarness('graph-zotero-9');
    const apiKey = 'zot_drift_key';
    const account = harness.zotero.addAccount({
      apiKey,
      userId: '1009',
      username: 'drift',
      libraryVersion: 10,
    });
    harness.zotero.upsertItem(
      apiKey,
      { key: 'DOC_P1', itemType: 'journalArticle', title: 'Page One Paper' },
      { version: 10 },
    );
    harness.zotero.upsertItem(
      apiKey,
      { key: 'NOTE_P1', itemType: 'note', parentItem: 'DOC_P1', note: '<p>P1</p>' },
      { version: 10 },
    );
    for (let i = 0; i < 98; i += 1) {
      harness.zotero.upsertItem(
        apiKey,
        { key: `FILLER_${i}`, itemType: 'note', note: '<p>filler</p>' },
        { version: 10 },
      );
    }
    harness.zotero.upsertItem(
      apiKey,
      { key: 'DOC_P2', itemType: 'journalArticle', title: 'Page Two Paper' },
      { version: 10 },
    );
    harness.zotero.upsertItem(
      apiKey,
      { key: 'NOTE_P2', itemType: 'note', parentItem: 'DOC_P2', note: '<p>P2</p>' },
      { version: 10 },
    );
    account.next412OnStart = { start: 100, bumpVersionTo: 11 };

    try {
      await harness.controller.boot();
      await harness.controller.initializeSchema(makeDefaultDraft());
      await harness.controller.initializeSourceSchema('zotero');
      await harness.controller.enableSource('zotero', { token: apiKey });

      harness.zotero.clearRequests();
      const outcome = await harness.controller.triggerSync('zotero', 'manual');
      expect(outcome?.kind).toBe('completed');

      const conflictReq = harness.zotero.requests.find((req) => req.status === 412);
      expect(conflictReq).toBeDefined();
      expect(readHeaderCI(conflictReq!.headers, 'If-Unmodified-Since-Version')).toBe('10');

      const page0Calls = harness.zotero.requests.filter(
        (req) => req.pathname === '/users/1009/items' && req.searchParams.get('start') === '0',
      );
      expect(page0Calls.length).toBeGreaterThanOrEqual(2);

      expect(harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'DOC_P1'))).toHaveLength(1);
      expect(harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'DOC_P2'))).toHaveLength(1);
    } finally {
      await harness.controller.dispose();
    }
  });

  it('10. resets lastLibraryVersion and runs full rescan on D2 account switch', async () => {
    const harness = createHarness('graph-zotero-10');
    const keyA = 'zot_user_a';
    const keyB = 'zot_user_b';

    harness.zotero.addAccount({ apiKey: keyA, userId: '2001', username: 'userA', libraryVersion: 50 });
    harness.zotero.upsertItem(
      keyA,
      { key: 'DOC_A', itemType: 'journalArticle', title: 'Account A Paper' },
      { version: 50 },
    );
    harness.zotero.upsertItem(
      keyA,
      { key: 'NOTE_A', itemType: 'note', parentItem: 'DOC_A', note: '<p>A</p>' },
      { version: 50 },
    );

    harness.zotero.addAccount({ apiKey: keyB, userId: '2002', username: 'userB', libraryVersion: 3 });
    harness.zotero.upsertItem(
      keyB,
      { key: 'DOC_B', itemType: 'journalArticle', title: 'Account B Paper' },
      { version: 3 },
    );
    harness.zotero.upsertItem(
      keyB,
      { key: 'NOTE_B', itemType: 'note', parentItem: 'DOC_B', note: '<p>B</p>' },
      { version: 3 },
    );

    try {
      await harness.controller.boot();
      await harness.controller.initializeSchema(makeDefaultDraft());
      await harness.controller.initializeSourceSchema('zotero');
      await harness.controller.enableSource('zotero', { token: keyA });
      await harness.controller.triggerSync('zotero', 'manual');

      const cursorBefore = harness.controller.getSnapshot().localState?.sources.zotero.cursor;
      expect(cursorBefore?.userId).toBe('2001');
      expect(cursorBefore?.lastLibraryVersion).toBe(50);

      harness.zotero.clearRequests();
      const switchRes = await harness.controller.saveSourceSettings('zotero', { token: keyB });
      expect(switchRes.ok).toBe(true);

      const cursorAfterSwitch = harness.controller.getSnapshot().localState?.sources.zotero.cursor;
      expect(cursorAfterSwitch?.lastLibraryVersion).toBeNull();
      expect(harness.controller.getSnapshot().localState?.sources.zotero.keyInfo?.userId).toBe(
        '2002',
      );

      const outcomeB = await harness.controller.triggerSync('zotero', 'manual');
      expect(outcomeB?.kind).toBe('completed');

      const fullScanReq = harness.zotero.requests.find(
        (req) => req.pathname === '/users/2002/items' && req.searchParams.get('start') === '0',
      );
      expect(fullScanReq).toBeDefined();
      expect(fullScanReq?.searchParams.has('since')).toBe(false);

      expect(harness.db.findByAnchor(makeAnchorKey('zotero', 'doc', 'DOC_B'))).toHaveLength(1);
      expect(
        harness.controller.getSnapshot().catalogs.zotero.entries.map((e) => e.remoteDocId),
      ).toEqual(['DOC_B']);
      expect(
        harness.controller.getSnapshot().localState?.sources.zotero.cursor.lastLibraryVersion,
      ).toBe(3);
    } finally {
      await harness.controller.dispose();
    }
  });
});
