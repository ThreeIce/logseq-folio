import type {
  BlockEntity,
  IBatchBlock,
  ILSPluginUser,
  PageEntity,
} from '@logseq/libs/dist/LSPlugin';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultGraphConfig, type GraphSharedConfigV3 } from '../../src/config/graph-config';
import type { LocalPluginSettingsV2 } from '../../src/config/local-config';
import { CONTAINER_ROLES, makeAnchorKey } from '../../src/domain/anchors';
import {
  BUILTIN_CLASS_IDENTS,
  DEFAULT_PROP_TARGETS,
  INTERNAL_PROPS,
  TAG_SPECS,
} from '../../src/domain/schema-specs';
import { SOURCE_ERROR_CODES } from '../../src/i18n/descriptors';
import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import { initializePlugin } from '../../src/index';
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
import { makeCatalogStorageFromPort } from '../../src/catalog/storage';
import type { CatalogStoragePort } from '../../src/catalog/types';
import {
  createPluginController,
  type FolioController,
  type LocalSettingsAdapter,
  type PluginControllerOptions,
} from '../../src/runtime/folio-controller';
import { createReadwiseSourceAdapter } from '../../src/sources/readwise/adapter';
import { createReadwiseCatalogDriver } from '../../src/sources/readwise/catalog-driver';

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

  hasActiveTimer(): boolean {
    return this.timers.some((t) => !t.cleared);
  }

  async advanceBy(ms: number): Promise<void> {
    const target = this.currentMs + ms;
    while (true) {
      const next = this.timers
        .filter((t) => !t.cleared && t.fireAt <= target)
        .sort((a, b) => a.fireAt - b.fireAt)[0];
      if (!next) {
        break;
      }
      next.cleared = true;
      this.currentMs = next.fireAt;
      next.cb();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    this.currentMs = target;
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
  editingBlockUuid: string | null = null;
  editingCursorPos: number | null = null;
  readonly uiMessages: Array<{ readonly content: string; readonly status?: string }> = [];
  readonly slashCommands = new Map<string, (e: { uuid: string }) => Promise<void> | void>();
  readonly commandPaletteCalls: Array<{
    readonly key: string;
    readonly label: string;
    readonly unregisterSpy: ReturnType<typeof vi.fn>;
  }> = [];
  onHideMainUI?: (opts?: { restoreEditingCursor?: boolean }) => void;
  onInsertAtCursor?: (text: string) => void;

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

  addLocalBlock(parentUuid: string, title: string, position: 'first' | 'last' = 'last'): StoredEntity {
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
    if (position === 'first') {
      parent.childrenIds.unshift(id);
    } else {
      parent.childrenIds.push(id);
    }
    return entity;
  }

  renameEntity(uuid: string, newTitle: string): void {
    const entity = this.entitiesByUuid.get(uuid);
    if (!entity) {
      throw new Error(`Entity ${uuid} not found`);
    }
    entity.title = newTitle;
  }

  moveBlock(blockUuid: string, newParentUuid: string, position: 'first' | 'last' = 'last'): void {
    const block = this.entitiesByUuid.get(blockUuid);
    const newParent = this.entitiesByUuid.get(newParentUuid);
    if (!block || !newParent || block.isPage) {
      throw new Error(`Invalid moveBlock(${blockUuid} -> ${newParentUuid})`);
    }
    if (block.parentId !== null) {
      const oldParent = this.entitiesById.get(block.parentId);
      if (oldParent) {
        oldParent.childrenIds = oldParent.childrenIds.filter((cid) => cid !== block.id);
      }
    }
    block.parentId = newParent.id;
    const nextPageId = newParent.isPage ? newParent.id : newParent.pageId;
    const updateSubtreePageId = (node: StoredEntity): void => {
      node.pageId = nextPageId;
      for (const childId of node.childrenIds) {
        const child = this.entitiesById.get(childId);
        if (child) {
          updateSubtreePageId(child);
        }
      }
    };
    updateSubtreePageId(block);
    if (position === 'first') {
      newParent.childrenIds.unshift(block.id);
    } else {
      newParent.childrenIds.push(block.id);
    }
  }

  deleteBlockSubtree(blockUuid: string): void {
    const block = this.entitiesByUuid.get(blockUuid);
    if (!block || block.isPage) {
      throw new Error(`Invalid deleteBlockSubtree(${blockUuid})`);
    }
    if (block.parentId !== null) {
      const parent = this.entitiesById.get(block.parentId);
      if (parent) {
        parent.childrenIds = parent.childrenIds.filter((cid) => cid !== block.id);
      }
    }
    const removeRecursive = (node: StoredEntity): void => {
      for (const childId of [...node.childrenIds]) {
        const child = this.entitiesById.get(childId);
        if (child) {
          removeRecursive(child);
        }
      }
      this.entitiesById.delete(node.id);
      this.entitiesByUuid.delete(node.uuid);
    };
    removeRecursive(block);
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

  findContainersOnPage(pageId: number, role: string): StoredEntity[] {
    const matches: StoredEntity[] = [];
    for (const entity of this.entitiesById.values()) {
      if (
        !entity.isPage &&
        entity.pageId === pageId &&
        entity.props.get(INTERNAL_PROPS.containerRole.ident) === role
      ) {
        matches.push(entity);
      }
    }
    return matches;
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

  private encodePropForQ2(
    ident: string,
    rawValue: unknown,
    query: string,
  ): unknown {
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
      hideMainUI: (opts?: { restoreEditingCursor?: boolean }) => {
        this.onHideMainUI?.(opts);
      },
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
        registerSlashCommand: (tag: string, action: (e: { uuid: string }) => Promise<void> | void) => {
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
            ? ({ id: block.id, uuid: block.uuid, content: block.title, title: block.title } as unknown as BlockEntity)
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
            ? ({ id: block.id, uuid: block.uuid, content: block.title, title: block.title } as unknown as BlockEntity)
            : null;
        },
        editBlock: async (uuid: string, opts?: { pos?: number }) => {
          this.editingBlockUuid = uuid;
          if (opts?.pos !== undefined) {
            this.editingCursorPos = opts.pos;
          }
        },
        insertAtEditingCursor: async (text: string) => {
          this.onInsertAtCursor?.(text);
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
          const found = this.resolveTagRef(identOrName);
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
        createPage: async (
          title: string,
          _props?: unknown,
          opts?: { customUUID?: string; redirect?: boolean },
        ) => {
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
        upsertBlockProperty: async (
          target: string | number,
          key: string,
          value: unknown,
        ) => {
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

class MockReaderServer implements Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> {
  readonly itemsById = new Map<string, RawReaderItem>();
  readonly validTokens = new Set<string>(['rw_valid_token']);
  readonly calls: ReaderListParams[] = [];
  onListPage?: (params: ReaderListParams, signal?: AbortSignal) => Promise<void> | void;

  upsert(item: RawReaderItem): void {
    const id = String(item.id);
    this.itemsById.set(id, item);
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
      try: async (signal) => {
        if (!this.validTokens.has(token.trim())) {
          throw makeReadwiseAuthError('Unauthorized (HTTP 401)');
        }
        if (this.onListPage) {
          await this.onListPage(params, signal);
        }
        this.calls.push(params);
        const all = Array.from(this.itemsById.values());

        if (params.id) {
          const found = this.itemsById.get(params.id);
          return {
            count: found ? 1 : 0,
            nextPageCursor: null,
            results: found ? [found] : [],
          };
        }

        let filtered = all;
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

function createInMemoryCatalogStoragePort(): CatalogStoragePort {
  const store = new Map<string, string>();
  return {
    async readText(key: string): Promise<string | null> {
      return store.get(key) ?? null;
    },
    async writeText(key: string, content: string): Promise<void> {
      store.set(key, content);
    },
    async remove(key: string): Promise<void> {
      store.delete(key);
    },
  };
}

function createReadwiseTestController(
  options: Omit<PluginControllerOptions, 'sourceAdapter' | 'sourceRegistry'> & {
    readonly readerClient: Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'>;
  },
): FolioController {
  const catalogStorage = makeCatalogStorageFromPort(
    options.catalogStorage ?? createInMemoryCatalogStoragePort(),
  );
  const catalogDriver = createReadwiseCatalogDriver(options.readerClient, catalogStorage);
  const sourceAdapter = createReadwiseSourceAdapter(options.readerClient, {
    catalog: catalogDriver,
  });
  return createPluginController({
    ...options,
    sourceAdapter,
    catalogStorageShape: catalogStorage,
  });
}

interface E2eHarness {
  readonly db: InMemoryLogseqDb;
  readonly reader: MockReaderServer;
  readonly clock: DeterministicClock;
  readonly controller: FolioController;
  readonly getSettings: () => LocalPluginSettingsV2;
  readonly switchDb: (nextDb: InMemoryLogseqDb) => void;
}

function createE2eHarness(
  initialDb: InMemoryLogseqDb,
  reader = new MockReaderServer(),
  initialSettings: LocalPluginSettingsV2 = { version: 2, byConfigPageUuid: {} },
  startIso = '2026-12-05T10:00:00.000Z',
): E2eHarness {
  let activeDb = initialDb;
  let storedSettings = initialSettings;
  const clock = new DeterministicClock(startIso);

  const delegatingSdk = new Proxy({} as ILSPluginUser, {
    get(_target, prop) {
      const sdk = activeDb.createSdk();
      return Reflect.get(sdk, prop);
    },
  });

  const settingsAdapter: LocalSettingsAdapter = {
    read: () => storedSettings,
    write: async (next) => {
      storedSettings = next;
    },
  };

  const controller = createReadwiseTestController({
    sdk: delegatingSdk,
    readerClient: reader,
    settingsAdapter,
    clock: clock.clock,
    settleInsert: async () => undefined,
    now: clock.api.now,
  });

  return {
    db: initialDb,
    reader,
    clock,
    controller,
    getSettings: () => storedSettings,
    switchDb: (nextDb) => {
      activeDb = nextDb;
    },
  };
}

async function bootAndInitDefault(
  harness: E2eHarness,
  configOverride?: (base: GraphSharedConfigV3) => GraphSharedConfigV3,
): Promise<void> {
  await harness.controller.boot();
  const base = createDefaultGraphConfig('2026-12-05T10:00:00.000Z');
  const config = configOverride ? configOverride(base) : base;
  const initRes = await harness.controller.initializeSchema(config);
  expect(initRes.ok).toBe(true);
  const srcInitRes = await harness.controller.initializeSourceSchema('readwise-reader');
  expect(srcInitRes.ok).toBe(true);
  const enableRes = await harness.controller.enableSource('readwise-reader', {
    token: 'rw_valid_token',
    pollIntervalMinutes: 30,
  });
  expect(enableRes.ok).toBe(true);
}

describe('e2e scenario matrix (INTENT.md 9 rows + rebind + pure-feed + lifecycle/isolation)', () => {
  it('Row 1 & Row 2: creates Document Note, Highlight with Highlight Note, then executes 0 writes on No-op sync', async () => {
    const db = new InMemoryLogseqDb('graph-row1-2');
    const reader = new MockReaderServer();
    reader.upsert({
      id: 'doc_1',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Distributed Systems Notes',
      author: 'Martin Kleppmann',
      source_url: 'https://example.com/ds',
      site_name: 'O Reilly',
      summary: 'Foundations of consensus',
      published_date: '2026-11-20',
      saved_at: '2026-12-05T09:00:00.000Z',
      url: 'https://read.readwise.io/read/doc_1',
      notes: 'Doc note line 1\nDoc note line 2',
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'hl_1',
      parent_id: 'doc_1',
      category: 'highlight',
      content: 'Highlight line 1\nHighlight line 2',
      notes: 'Highlight note line 1\nHighlight note line 2',
      url: 'https://read.readwise.io/read/hl_1',
      location_offset: 10,
      created_at: '2026-12-05T09:10:00.000Z',
      updated_at: '2026-12-05T10:00:00.000Z',
    });

    const harness = createE2eHarness(db, reader);
    await bootAndInitDefault(harness);

    const first = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(first?.kind).toBe('completed');
    if (first?.kind === 'completed') {
      expect(first.report.status).toBe('success');
      expect(first.report.createdPages).toBe(2);
      expect(first.report.createdBlocks).toBe(5);
    }

    const refPages = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_1'));
    expect(refPages).toHaveLength(1);
    const refPage = refPages[0]!;
    expect(refPage.title).toBe('Distributed Systems Notes');
    expect(refPage.tagIdents.has(TAG_SPECS.reference.defaultIdent)).toBe(true);
    expect(refPage.props.get(DEFAULT_PROP_TARGETS.title.ident)).toBe('Distributed Systems Notes');
    expect(refPage.props.get(DEFAULT_PROP_TARGETS.publication.ident)).toBe('O Reilly');
    expect(refPage.props.get(DEFAULT_PROP_TARGETS['reader-url'].ident)).toBe(
      'https://read.readwise.io/read/doc_1',
    );

    const docNotesContainers = db.findContainersOnPage(refPage.id, 'document-notes');
    expect(docNotesContainers).toHaveLength(1);
    const docNoteBlocks = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc-note', 'doc_1'));
    expect(docNoteBlocks).toHaveLength(1);
    const docNote = docNoteBlocks[0]!;
    expect(docNote.parentId).toBe(docNotesContainers[0]!.id);
    expect(docNote.title).toBe('Doc note line 1\nDoc note line 2');
    expect(docNote.tagIdents.has(TAG_SPECS.documentNote.defaultIdent)).toBe(true);

    const hlContainers = db.findContainersOnPage(refPage.id, 'highlights');
    expect(hlContainers).toHaveLength(1);
    const hlBlocks = db.findByAnchor(makeAnchorKey('readwise-reader', 'highlight', 'hl_1'));
    expect(hlBlocks).toHaveLength(1);
    const hl = hlBlocks[0]!;
    expect(hl.parentId).toBe(hlContainers[0]!.id);
    expect(hl.title).toBe('Highlight line 1\nHighlight line 2');
    expect(hl.tagIdents.has(TAG_SPECS.highlight.defaultIdent)).toBe(true);
    expect(hl.props.get(DEFAULT_PROP_TARGETS['reader-url'].ident)).toBe(
      'https://read.readwise.io/read/hl_1',
    );

    const hlNoteBlocks = db.findByAnchor(
      makeAnchorKey('readwise-reader', 'highlight-note', 'hl_1'),
    );
    expect(hlNoteBlocks).toHaveLength(1);
    const hlNote = hlNoteBlocks[0]!;
    expect(hlNote.parentId).toBe(hl.id);
    expect(hlNote.title).toBe('Highlight note line 1\nHighlight note line 2');
    expect(hlNote.tagIdents.size).toBe(0);

    db.resetCounters();
    const second = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(second?.kind).toBe('completed');
    if (second?.kind === 'completed') {
      expect(second.report.status).toBe('success');
      expect(second.report.admittedDocCount).toBe(1);
      expect(second.report.noOpDocs).toBe(1);
      expect(second.report.totalWriteCalls).toBe(0);
    }
    expect(db.counters.total).toBe(0);
  });

  it('Row 3: inserts new Highlight Note at position first ahead of existing user Local Block', async () => {
    const db = new InMemoryLogseqDb('graph-row3');
    const reader = new MockReaderServer();
    reader.upsert({
      id: 'doc_3',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Row 3 Doc',
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'hl_3',
      parent_id: 'doc_3',
      category: 'highlight',
      content: 'Important claim',
      notes: '',
      created_at: '2026-12-05T09:30:00.000Z',
      updated_at: '2026-12-05T10:00:00.000Z',
    });

    const harness = createE2eHarness(db, reader);
    await bootAndInitDefault(harness);
    await harness.controller.triggerSync('readwise-reader', 'manual');

    const hl = db.findByAnchor(makeAnchorKey('readwise-reader', 'highlight', 'hl_3'))[0]!;
    const localBlock = db.addLocalBlock(hl.uuid, 'My personal thought on this claim');

    reader.upsert({
      id: 'hl_3',
      parent_id: 'doc_3',
      category: 'highlight',
      content: 'Important claim',
      notes: 'Remote annotation line 1\nRemote annotation line 2',
      created_at: '2026-12-05T09:30:00.000Z',
      updated_at: '2026-12-05T10:05:00.000Z',
    });

    await harness.controller.triggerSync('readwise-reader', 'manual');

    const children = db.getChildren(hl.uuid);
    expect(children).toHaveLength(2);
    expect(children[0]!.title).toBe('Remote annotation line 1\nRemote annotation line 2');
    expect(children[0]!.tagIdents.size).toBe(0);
    expect(children[1]!.uuid).toBe(localBlock.uuid);
    expect(children[1]!.title).toBe('My personal thought on this claim');
  });

  it('Row 4 & Row 5: edits Document Note, Highlight, Highlight Note in place, then clears notes while preserving Local Blocks', async () => {
    const db = new InMemoryLogseqDb('graph-row4-5');
    const reader = new MockReaderServer();
    reader.upsert({
      id: 'doc_4',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Row 4 and 5 Doc',
      notes: 'Original doc note',
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'hl_4',
      parent_id: 'doc_4',
      category: 'highlight',
      content: 'Original highlight',
      notes: 'Original highlight note',
      created_at: '2026-12-05T09:30:00.000Z',
      updated_at: '2026-12-05T10:00:00.000Z',
    });

    const harness = createE2eHarness(db, reader);
    await bootAndInitDefault(harness);
    await harness.controller.triggerSync('readwise-reader', 'manual');

    const docNote = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc-note', 'doc_4'))[0]!;
    const hl = db.findByAnchor(makeAnchorKey('readwise-reader', 'highlight', 'hl_4'))[0]!;
    const hlNote = db.findByAnchor(
      makeAnchorKey('readwise-reader', 'highlight-note', 'hl_4'),
    )[0]!;

    const localUnderDocNote = db.addLocalBlock(docNote.uuid, 'Local thought under doc note');
    const localSiblingOfHlNote = db.addLocalBlock(hl.uuid, 'Local thought under highlight');
    const localUnderHlNote = db.addLocalBlock(hlNote.uuid, 'Local thought under highlight note');

    reader.upsert({
      id: 'doc_4',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Row 4 and 5 Doc',
      notes: 'Updated doc note\nSecond line',
      updated_at: '2026-12-05T10:05:00.000Z',
    });
    reader.upsert({
      id: 'hl_4',
      parent_id: 'doc_4',
      category: 'highlight',
      content: 'Updated highlight\nLine B',
      notes: 'Updated highlight note\nLine 2',
      created_at: '2026-12-05T09:30:00.000Z',
      updated_at: '2026-12-05T10:05:00.000Z',
    });

    await harness.controller.triggerSync('readwise-reader', 'manual');

    expect(db.findByAnchor(makeAnchorKey('readwise-reader', 'doc-note', 'doc_4'))).toHaveLength(1);
    expect(docNote.title).toBe('Updated doc note\nSecond line');
    expect(hl.title).toBe('Updated highlight\nLine B');
    expect(hlNote.title).toBe('Updated highlight note\nLine 2');
    expect(localUnderDocNote.title).toBe('Local thought under doc note');
    expect(localSiblingOfHlNote.title).toBe('Local thought under highlight');
    expect(localUnderHlNote.title).toBe('Local thought under highlight note');

    reader.upsert({
      id: 'doc_4',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Row 4 and 5 Doc',
      notes: '',
      updated_at: '2026-12-05T10:10:00.000Z',
    });
    reader.upsert({
      id: 'hl_4',
      parent_id: 'doc_4',
      category: 'highlight',
      content: 'Updated highlight\nLine B',
      notes: '',
      created_at: '2026-12-05T09:30:00.000Z',
      updated_at: '2026-12-05T10:10:00.000Z',
    });

    await harness.controller.triggerSync('readwise-reader', 'manual');

    expect(db.entitiesByUuid.has(docNote.uuid)).toBe(true);
    expect(docNote.title).toBe('');
    expect(db.getChildren(docNote.uuid).map((c) => c.uuid)).toEqual([localUnderDocNote.uuid]);

    expect(db.entitiesByUuid.has(hlNote.uuid)).toBe(true);
    expect(hlNote.title).toBe('');
    expect(db.getChildren(hlNote.uuid).map((c) => c.uuid)).toEqual([localUnderHlNote.uuid]);
    expect(db.getChildren(hl.uuid).map((c) => c.uuid)).toEqual([
      hlNote.uuid,
      localSiblingOfHlNote.uuid,
    ]);
  });

  it('Row 6: preserves user-renamed Reference page title while updating Title property', async () => {
    const db = new InMemoryLogseqDb('graph-row6');
    const reader = new MockReaderServer();
    reader.upsert({
      id: 'doc_6',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Original Remote Title',
      notes: 'Note to admit',
      updated_at: '2026-12-05T10:00:00.000Z',
    });

    const harness = createE2eHarness(db, reader);
    await bootAndInitDefault(harness);
    await harness.controller.triggerSync('readwise-reader', 'manual');

    const refPage = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_6'))[0]!;
    db.renameEntity(refPage.uuid, 'My Custom Local Page Title');

    reader.upsert({
      id: 'doc_6',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Revised Remote Title',
      notes: 'Note to admit',
      updated_at: '2026-12-05T10:05:00.000Z',
    });

    await harness.controller.triggerSync('readwise-reader', 'manual');

    expect(db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_6'))).toHaveLength(1);
    expect(refPage.title).toBe('My Custom Local Page Title');
    expect(refPage.props.get(DEFAULT_PROP_TARGETS.title.ident)).toBe('Revised Remote Title');
  });

  it('Row 7: matches Container Block by container-role after rename and in-page move', async () => {
    const db = new InMemoryLogseqDb('graph-row7');
    const reader = new MockReaderServer();
    reader.upsert({
      id: 'doc_7',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Row 7 Doc',
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'hl_7a',
      parent_id: 'doc_7',
      category: 'highlight',
      content: 'First highlight',
      created_at: '2026-12-05T09:10:00.000Z',
      updated_at: '2026-12-05T10:00:00.000Z',
    });

    const harness = createE2eHarness(db, reader);
    await bootAndInitDefault(harness);
    await harness.controller.triggerSync('readwise-reader', 'manual');

    const refPage = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_7'))[0]!;
    const container = db.findContainersOnPage(refPage.id, 'highlights')[0]!;
    const sectionBlock = db.addLocalBlock(refPage.uuid, '## Reading Excerpts');
    db.renameEntity(container.uuid, 'My Renamed Quotes');
    db.moveBlock(container.uuid, sectionBlock.uuid);

    reader.upsert({
      id: 'hl_7b',
      parent_id: 'doc_7',
      category: 'highlight',
      content: 'Second highlight',
      created_at: '2026-12-05T09:20:00.000Z',
      updated_at: '2026-12-05T10:05:00.000Z',
    });

    await harness.controller.triggerSync('readwise-reader', 'manual');

    expect(db.findContainersOnPage(refPage.id, 'highlights')).toHaveLength(1);
    expect(container.title).toBe('My Renamed Quotes');
    expect(container.parentId).toBe(sectionBlock.id);

    const secondHl = db.findByAnchor(makeAnchorKey('readwise-reader', 'highlight', 'hl_7b'))[0]!;
    expect(secondHl.parentId).toBe(container.id);
    expect(db.getChildren(container.uuid)).toHaveLength(2);
  });

  it('Row 8: updates moved Document Note and Highlight in place across pages without duplicates while placing new items in original container', async () => {
    const db = new InMemoryLogseqDb('graph-row8');
    const scratchpad = db.createUserPage('Scratchpad');
    const reader = new MockReaderServer();
    reader.upsert({
      id: 'doc_8',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Row 8 Doc',
      notes: 'Doc note v1',
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'hl_8a',
      parent_id: 'doc_8',
      category: 'highlight',
      content: 'Highlight A v1',
      notes: '',
      created_at: '2026-12-05T09:10:00.000Z',
      updated_at: '2026-12-05T10:00:00.000Z',
    });

    const harness = createE2eHarness(db, reader);
    await bootAndInitDefault(harness);
    await harness.controller.triggerSync('readwise-reader', 'manual');

    const refPage = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_8'))[0]!;
    const docNote = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc-note', 'doc_8'))[0]!;
    const hlA = db.findByAnchor(makeAnchorKey('readwise-reader', 'highlight', 'hl_8a'))[0]!;
    const hlContainer = db.findContainersOnPage(refPage.id, 'highlights')[0]!;

    db.moveBlock(docNote.uuid, scratchpad.uuid);
    db.moveBlock(hlA.uuid, scratchpad.uuid);

    reader.upsert({
      id: 'doc_8',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Row 8 Doc',
      notes: 'Doc note v2 on scratchpad',
      updated_at: '2026-12-05T10:05:00.000Z',
    });
    reader.upsert({
      id: 'hl_8a',
      parent_id: 'doc_8',
      category: 'highlight',
      content: 'Highlight A v2 on scratchpad',
      notes: 'Note added to moved highlight',
      created_at: '2026-12-05T09:10:00.000Z',
      updated_at: '2026-12-05T10:05:00.000Z',
    });
    reader.upsert({
      id: 'hl_8b',
      parent_id: 'doc_8',
      category: 'highlight',
      content: 'Brand new Highlight B',
      created_at: '2026-12-05T09:20:00.000Z',
      updated_at: '2026-12-05T10:05:00.000Z',
    });

    await harness.controller.triggerSync('readwise-reader', 'manual');

    expect(db.findByAnchor(makeAnchorKey('readwise-reader', 'doc-note', 'doc_8'))).toHaveLength(1);
    expect(docNote.pageId).toBe(scratchpad.id);
    expect(docNote.title).toBe('Doc note v2 on scratchpad');

    expect(db.findByAnchor(makeAnchorKey('readwise-reader', 'highlight', 'hl_8a'))).toHaveLength(1);
    expect(hlA.pageId).toBe(scratchpad.id);
    expect(hlA.title).toBe('Highlight A v2 on scratchpad');

    const movedHlNote = db.findByAnchor(
      makeAnchorKey('readwise-reader', 'highlight-note', 'hl_8a'),
    )[0]!;
    expect(movedHlNote.parentId).toBe(hlA.id);
    expect(movedHlNote.pageId).toBe(scratchpad.id);
    expect(movedHlNote.title).toBe('Note added to moved highlight');

    const hlB = db.findByAnchor(makeAnchorKey('readwise-reader', 'highlight', 'hl_8b'))[0]!;
    expect(hlB.pageId).toBe(refPage.id);
    expect(hlB.parentId).toBe(hlContainer.id);
  });

  it('Row 9: recreates deleted or relocated Container Block for deleted/new items while updating surviving moved items in place', async () => {
    const db = new InMemoryLogseqDb('graph-row9');
    const archivePage = db.createUserPage('Moved Archive');
    const reader = new MockReaderServer();
    reader.upsert({
      id: 'doc_9',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Row 9 Doc',
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'hl_9_moved',
      parent_id: 'doc_9',
      category: 'highlight',
      content: 'Surviving moved highlight v1',
      created_at: '2026-12-05T09:10:00.000Z',
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'hl_9_deleted',
      parent_id: 'doc_9',
      category: 'highlight',
      content: 'Deleted with container',
      created_at: '2026-12-05T09:15:00.000Z',
      updated_at: '2026-12-05T10:00:00.000Z',
    });

    const harness = createE2eHarness(db, reader);
    await bootAndInitDefault(harness);
    await harness.controller.triggerSync('readwise-reader', 'manual');

    const refPage = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_9'))[0]!;
    const originalContainer = db.findContainersOnPage(refPage.id, 'highlights')[0]!;
    const movedHl = db.findByAnchor(makeAnchorKey('readwise-reader', 'highlight', 'hl_9_moved'))[0]!;
    db.moveBlock(movedHl.uuid, archivePage.uuid);
    db.deleteBlockSubtree(originalContainer.uuid);

    expect(db.findContainersOnPage(refPage.id, 'highlights')).toHaveLength(0);
    expect(db.findByAnchor(makeAnchorKey('readwise-reader', 'highlight', 'hl_9_deleted'))).toHaveLength(0);

    reader.upsert({
      id: 'hl_9_moved',
      parent_id: 'doc_9',
      category: 'highlight',
      content: 'Surviving moved highlight v2',
      created_at: '2026-12-05T09:10:00.000Z',
      updated_at: '2026-12-05T10:05:00.000Z',
    });
    reader.upsert({
      id: 'hl_9_deleted',
      parent_id: 'doc_9',
      category: 'highlight',
      content: 'Deleted with container',
      created_at: '2026-12-05T09:15:00.000Z',
      updated_at: '2026-12-05T10:05:00.000Z',
    });

    await harness.controller.triggerSync('readwise-reader', 'manual');

    const recreatedContainers = db.findContainersOnPage(refPage.id, 'highlights');
    expect(recreatedContainers).toHaveLength(1);
    const recreatedContainer = recreatedContainers[0]!;
    expect(recreatedContainer.uuid).toBe(originalContainer.uuid);

    expect(db.findByAnchor(makeAnchorKey('readwise-reader', 'highlight', 'hl_9_moved'))).toHaveLength(1);
    expect(movedHl.pageId).toBe(archivePage.id);
    expect(movedHl.title).toBe('Surviving moved highlight v2');

    const rebuiltHl = db.findByAnchor(
      makeAnchorKey('readwise-reader', 'highlight', 'hl_9_deleted'),
    )[0]!;
    expect(rebuiltHl.pageId).toBe(refPage.id);
    expect(rebuiltHl.parentId).toBe(recreatedContainer.id);

    db.moveBlock(recreatedContainer.uuid, archivePage.uuid);
    expect(db.findContainersOnPage(refPage.id, 'highlights')).toHaveLength(0);

    reader.upsert({
      id: 'hl_9_after_move',
      parent_id: 'doc_9',
      category: 'highlight',
      content: 'Highlight after container moved away',
      created_at: '2026-12-05T09:20:00.000Z',
      updated_at: '2026-12-05T10:10:00.000Z',
    });

    await harness.controller.triggerSync('readwise-reader', 'manual');

    const containersOnRefAfterMove = db.findContainersOnPage(refPage.id, 'highlights');
    expect(containersOnRefAfterMove).toHaveLength(1);
    const newHl = db.findByAnchor(
      makeAnchorKey('readwise-reader', 'highlight', 'hl_9_after_move'),
    )[0]!;
    expect(newHl.pageId).toBe(refPage.id);
    expect(newHl.parentId).toBe(containersOnRefAfterMove[0]!.id);
  });

  it('Rebind-on-touch: avoids full-library sweep after rebind and backfills only the newly bound property on touch without deleting old property', async () => {
    const db = new InMemoryLogseqDb('graph-rebind');
    db.createUserProperty(':user.property/custom-publication', {
      title: 'Publisher',
      type: 'default',
      cardinality: 'one',
    });

    const reader = new MockReaderServer();
    reader.upsert({
      id: 'doc_untouched',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Untouched Doc',
      site_name: 'Old Journal',
      notes: 'Keep me',
      updated_at: '2026-12-05T09:50:00.000Z',
    });
    reader.upsert({
      id: 'doc_touched',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Touched Doc',
      site_name: 'Target Magazine',
      notes: 'Keep me too',
      updated_at: '2026-12-05T10:00:00.000Z',
    });

    const harness = createE2eHarness(db, reader);
    await bootAndInitDefault(harness);
    await harness.controller.triggerSync('readwise-reader', 'manual');

    const untouchedPage = db.findByAnchor(
      makeAnchorKey('readwise-reader', 'doc', 'doc_untouched'),
    )[0]!;
    const touchedPage = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_touched'))[0]!;
    const originalFingerprint = touchedPage.props.get(INTERNAL_PROPS.syncFingerprint.ident);

    const currentConfig = harness.controller.getSnapshot().graphConfig!;
    const reboundConfig: GraphSharedConfigV3 = {
      ...currentConfig,
      bindings: {
        ...currentConfig.bindings,
        props: {
          ...currentConfig.bindings.props,
          publication: {
            enabled: true,
            target: { mode: 'existing', ident: ':user.property/custom-publication' },
          },
        },
      },
    };

    const saveRes = await harness.controller.saveSchemaConfig(reboundConfig);
    expect(saveRes.ok).toBe(true);
    expect(untouchedPage.props.has(':user.property/custom-publication')).toBe(false);
    expect(touchedPage.props.has(':user.property/custom-publication')).toBe(false);

    reader.upsert({
      id: 'doc_touched',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Touched Doc',
      site_name: 'Target Magazine',
      notes: 'Keep me too',
      updated_at: '2026-12-05T10:05:00.000Z',
    });

    db.resetCounters();
    const syncOutcome = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(syncOutcome?.kind).toBe('completed');
    if (syncOutcome?.kind === 'completed') {
      expect(syncOutcome.report.fullRescan).toBe(false);
      expect(syncOutcome.report.totalWriteCalls).toBe(1);
    }

    expect(db.counters.total).toBe(1);
    expect(touchedPage.props.get(':user.property/custom-publication')).toBe('Target Magazine');
    expect(touchedPage.props.get(DEFAULT_PROP_TARGETS.publication.ident)).toBe('Target Magazine');
    expect(touchedPage.props.get(INTERNAL_PROPS.syncFingerprint.ident)).toBe(originalFingerprint);

    expect(untouchedPage.props.has(':user.property/custom-publication')).toBe(false);
    expect(untouchedPage.props.get(DEFAULT_PROP_TARGETS.publication.ident)).toBe('Old Journal');
  });

  it('Pure-feed admission: excludePureFeed blocks untagged and tagged pure feed while admitting highlighted/noted feed, and false admits tagged pure feed on full rescan', async () => {
    const db = new InMemoryLogseqDb('graph-feed');
    const reader = new MockReaderServer();

    reader.upsert({
      id: 'feed_plain',
      parent_id: null,
      category: 'rss',
      location: 'feed',
      title: 'Plain Pure Feed',
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'feed_tagged',
      parent_id: null,
      category: 'rss',
      location: 'feed',
      title: 'Tagged Pure Feed',
      tags: { 'sync-me': { name: 'sync-me' } },
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'feed_with_hl',
      parent_id: null,
      category: 'rss',
      location: 'feed',
      title: 'Feed With Highlight',
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'hl_on_feed',
      parent_id: 'feed_with_hl',
      category: 'highlight',
      content: 'Great sentence in RSS feed',
      created_at: '2026-12-05T09:50:00.000Z',
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'feed_with_note',
      parent_id: null,
      category: 'rss',
      location: 'feed',
      title: 'Feed With Doc Note',
      notes: '',
      updated_at: '2026-12-05T10:00:00.000Z',
    });

    const harness = createE2eHarness(db, reader);
    await bootAndInitDefault(harness, (base) => ({
      ...base,
      sources: {
        ...base.sources,
        'readwise-reader': {
          ...base.sources['readwise-reader'],
          admission: {
            ...base.sources['readwise-reader'].admission,
            excludePureFeed: true,
            syncTags: ['sync-me'],
          },
        },
      },
    }));

    const first = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(first?.kind).toBe('completed');
    expect(db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'feed_plain'))).toHaveLength(0);
    expect(db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'feed_tagged'))).toHaveLength(0);
    expect(db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'feed_with_hl'))).toHaveLength(1);
    expect(db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'feed_with_note'))).toHaveLength(
      0,
    );

    reader.upsert({
      id: 'feed_with_note',
      parent_id: null,
      category: 'rss',
      location: 'feed',
      title: 'Feed With Doc Note',
      notes: 'Substantial note on feed item',
      updated_at: '2026-12-05T10:05:00.000Z',
    });

    const incremental = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(incremental?.kind).toBe('completed');
    expect(db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'feed_with_note'))).toHaveLength(
      1,
    );
    expect(db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'feed_tagged'))).toHaveLength(0);

    const cfg = harness.controller.getSnapshot().graphConfig!;
    const saveRes = await harness.controller.saveSourceSettings('readwise-reader', {
      admission: {
        ...cfg.sources['readwise-reader'].admission,
        excludePureFeed: false,
      },
    });
    expect(saveRes.ok).toBe(true);

    const second = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(second?.kind).toBe('completed');
    if (second?.kind === 'completed') {
      expect(second.report.fullRescan).toBe(true);
      expect(second.report.noOpDocs).toBe(2);
    }

    expect(db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'feed_tagged'))).toHaveLength(1);
    expect(db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'feed_plain'))).toHaveLength(0);
  });

  it('Decoupled lifecycle & multi-graph / multi-device isolation', async () => {
    const dbA = new InMemoryLogseqDb('graph-A');
    const dbB = new InMemoryLogseqDb('graph-B');
    const reader = new MockReaderServer();
    reader.validTokens.add('rw_token_A');
    reader.validTokens.add('rw_token_B');
    reader.upsert({
      id: 'doc_iso',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Isolation Doc',
      notes: 'Note for isolation test',
      updated_at: '2026-12-05T10:00:00.000Z',
    });

    const harness = createE2eHarness(dbA, reader);
    await harness.controller.boot();
    const initA = await harness.controller.initializeSchema(createDefaultGraphConfig());
    expect(initA.ok).toBe(true);
    const srcInitA = await harness.controller.initializeSourceSchema('readwise-reader');
    expect(srcInitA.ok).toBe(true);
    const saveA = await harness.controller.enableSource('readwise-reader', {
      token: 'rw_token_A',
      pollIntervalMinutes: 30,
    });
    expect(saveA.ok).toBe(true);
    expect(
      harness.controller.getSnapshot().localState?.sources['readwise-reader'].autoSyncEnabled,
    ).toBe(false);
    expect(harness.clock.hasActiveTimer()).toBe(false);
    expect(reader.calls).toHaveLength(0);

    await harness.clock.advanceBy(60 * 60_000);
    expect(reader.calls).toHaveLength(0);

    const autoEnableOutcome = await harness.controller.enableAutoSync('readwise-reader');
    expect(autoEnableOutcome?.kind).toBe('completed');
    expect(
      harness.controller.getSnapshot().localState?.sources['readwise-reader'].autoSyncEnabled,
    ).toBe(true);
    expect(harness.controller.getSnapshot().graph.status).toBe('ready');
    expect(harness.controller.getSnapshot().sources['readwise-reader']).toMatchObject({
      status: 'idle',
      nextPollAt: '2026-12-05T11:30:00.000Z',
    });
    expect(dbA.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_iso'))).toHaveLength(1);
    const callsAfterEnable = reader.calls.length;

    await harness.controller.disableAutoSync('readwise-reader');
    expect(
      harness.controller.getSnapshot().localState?.sources['readwise-reader'].autoSyncEnabled,
    ).toBe(false);
    expect(harness.clock.hasActiveTimer()).toBe(false);

    await harness.clock.advanceBy(60 * 60_000);
    expect(reader.calls.length).toBe(callsAfterEnable);

    const manualAfterDisable = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(manualAfterDisable?.kind).toBe('completed');
    expect(reader.calls.length).toBeGreaterThan(callsAfterEnable);

    const configPageUuidA = initA.ok ? initA.configPageUuid : '';
    const cursorA =
      harness.getSettings().byConfigPageUuid[configPageUuidA]?.sources['readwise-reader'].cursor;
    expect(cursorA?.lastUpdatedAfter).toBe('2026-12-05T10:00:00.000Z');
    expect(harness.getSettings().byConfigPageUuid['graph-A']).toBeUndefined();

    harness.switchDb(dbB);
    const snapB = await harness.controller.boot();
    expect(snapB.graph).toEqual({
      status: 'uninitialized',
      graphKey: 'graph-B',
      lastError: null,
    });
    expect(snapB.sources['readwise-reader']).toEqual({
      status: 'disconnected',
      reason: 'schema_uninitialized',
      lastError: null,
    });
    expect(dbB.counters.total).toBe(0);
    expect(harness.getSettings().byConfigPageUuid['graph-B']).toBeUndefined();
    expect(Object.keys(harness.getSettings().byConfigPageUuid)).toEqual([configPageUuidA]);
    expect(
      harness.getSettings().byConfigPageUuid[configPageUuidA]?.sources['readwise-reader'].accessToken,
    ).toBe('rw_token_A');
    expect(
      harness.getSettings().byConfigPageUuid[configPageUuidA]?.sources['readwise-reader'].cursor,
    ).toEqual(cursorA);

    const deviceTwoController = createReadwiseTestController({
      sdk: dbA.createSdk(),
      readerClient: reader,
      settingsAdapter: {
        read: () => ({ version: 2, byConfigPageUuid: {} }),
        write: async () => undefined,
      },
      clock: harness.clock.clock,
      now: harness.clock.api.now,
    });
    dbA.resetCounters();
    const deviceTwoSnap = await deviceTwoController.boot();
    expect(deviceTwoSnap.graph).toEqual({
      status: 'ready',
      graphKey: 'graph-A',
      configPageUuid: configPageUuidA,
    });
    expect(deviceTwoSnap.sources['readwise-reader']).toEqual({
      status: 'disconnected',
      reason: 'disabled',
      lastError: null,
    });
    expect(deviceTwoSnap.graphConfig).not.toBeNull();
    expect(deviceTwoSnap.localState?.sources['readwise-reader'].accessToken).toBe('');
    expect(deviceTwoSnap.localState?.sources['readwise-reader'].autoSyncEnabled).toBe(false);
    expect(dbA.counters.total).toBe(0);
  });
});

describe('v2 manual import, Sync Scope isolation, preemption, and slash command E2E matrix', () => {
  it('1. Out-of-scope manual Import -> subsequent Sync skips it -> adding a highlight brings it into Sync Scope and Sync updates it', async () => {
    const db = new InMemoryLogseqDb('graph-v2-out-of-scope');
    const notePage = db.createUserPage('Daily Reading');
    const editBlock = db.addLocalBlock(notePage.uuid, 'Reading ');
    db.editingBlockUuid = editBlock.uuid;
    db.editingCursorPos = editBlock.title.length;

    const reader = new MockReaderServer();
    reader.upsert({
      id: 'doc_plain',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Out Of Scope Article v1',
      summary: 'Initial summary',
      tags: { casual: { name: 'casual' } },
      updated_at: '2026-12-05T10:00:00.000Z',
    });

    const harness = createE2eHarness(db, reader);
    await bootAndInitDefault(harness);

    const openRes = await harness.controller.openImportPicker('readwise-reader', editBlock.uuid);
    expect(openRes.ok).toBe(true);
    const importRes = await harness.controller.confirmImport(
      'readwise-reader',
      'doc_plain',
      'Out Of Scope Article v1',
    );
    expect(importRes.ok).toBe(true);

    const importedPages = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_plain'));
    expect(importedPages).toHaveLength(1);
    const refPage = importedPages[0]!;
    expect(refPage.props.get(DEFAULT_PROP_TARGETS.title.ident)).toBe('Out Of Scope Article v1');
    expect(editBlock.title).toBe(`Reading [[${refPage.uuid}]]`);

    reader.upsert({
      id: 'doc_plain',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Out Of Scope Article v2',
      summary: 'Updated summary while still out of scope',
      tags: { casual: { name: 'casual' }, another: { name: 'another' } },
      updated_at: '2026-12-05T10:10:00.000Z',
    });

    db.resetCounters();
    const skippedSync = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(skippedSync?.kind).toBe('completed');
    if (skippedSync?.kind === 'completed') {
      expect(skippedSync.report.admittedDocCount).toBe(0);
    }
    expect(db.counters.total).toBe(0);
    expect(refPage.props.get(DEFAULT_PROP_TARGETS.title.ident)).toBe('Out Of Scope Article v1');

    reader.upsert({
      id: 'hl_plain_1',
      parent_id: 'doc_plain',
      category: 'highlight',
      content: 'Now this article has a highlight',
      created_at: '2026-12-05T10:15:00.000Z',
      updated_at: '2026-12-05T10:20:00.000Z',
    });
    reader.upsert({
      id: 'doc_plain',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Out Of Scope Article v3',
      summary: 'Updated summary with highlight',
      tags: { casual: { name: 'casual' } },
      updated_at: '2026-12-05T10:20:00.000Z',
    });

    const admittedSync = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(admittedSync?.kind).toBe('completed');
    if (admittedSync?.kind === 'completed') {
      expect(admittedSync.report.admittedDocCount).toBe(1);
    }
    expect(refPage.props.get(DEFAULT_PROP_TARGETS.title.ident)).toBe('Out Of Scope Article v3');
    expect(
      db.findByAnchor(makeAnchorKey('readwise-reader', 'highlight', 'hl_plain_1')),
    ).toHaveLength(1);
  });

  it('2. Previously synced doc clearing sole Document Note -> subsequent Sync skips it without writing', async () => {
    const db = new InMemoryLogseqDb('graph-v2-clear-note');
    const reader = new MockReaderServer();
    reader.upsert({
      id: 'doc_note_only',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Note Only Article v1',
      notes: 'Only reason this doc entered Sync Scope',
      updated_at: '2026-12-05T10:00:00.000Z',
    });

    const harness = createE2eHarness(db, reader);
    await bootAndInitDefault(harness);

    const first = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(first?.kind).toBe('completed');
    const refPage = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_note_only'))[0]!;
    expect(refPage.props.get(DEFAULT_PROP_TARGETS.title.ident)).toBe('Note Only Article v1');

    reader.upsert({
      id: 'doc_note_only',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Note Only Article v2 (note cleared)',
      notes: '',
      updated_at: '2026-12-05T10:20:00.000Z',
    });

    db.resetCounters();
    const second = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(second?.kind).toBe('completed');
    if (second?.kind === 'completed') {
      expect(second.report.admittedDocCount).toBe(0);
    }
    expect(db.counters.total).toBe(0);
    expect(refPage.props.get(DEFAULT_PROP_TARGETS.title.ident)).toBe('Note Only Article v1');
  });

  it('3. Incremental title-only update on locally highlighted doc -> Sync admits & updates it via local highlight evidence', async () => {
    const db = new InMemoryLogseqDb('graph-v2-local-hl-evidence');
    const reader = new MockReaderServer();
    reader.upsert({
      id: 'doc_hl_ev',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Original Highlighted Title',
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'hl_ev_old',
      parent_id: 'doc_hl_ev',
      category: 'highlight',
      content: 'Historical highlight from earlier session',
      created_at: '2026-12-05T08:00:00.000Z',
      updated_at: '2026-12-05T09:00:00.000Z',
    });

    const harness = createE2eHarness(db, reader);
    await bootAndInitDefault(harness);

    const first = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(first?.kind).toBe('completed');
    const refPage = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_hl_ev'))[0]!;
    expect(refPage.props.get(DEFAULT_PROP_TARGETS.title.ident)).toBe('Original Highlighted Title');

    reader.upsert({
      id: 'doc_hl_ev',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Renamed Title Without New Highlights',
      updated_at: '2026-12-05T10:20:00.000Z',
    });

    const incrementalResponses: Array<readonly RawReaderItem[]> = [];
    const origListPage = reader.listPage.bind(reader);
    reader.listPage = (token, params) =>
      Effect.tap(origListPage(token, params), (res) =>
        Effect.sync(() => {
          if (params?.updatedAfter) {
            incrementalResponses.push(res.results);
          }
        }),
      );

    const second = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(second?.kind).toBe('completed');
    if (second?.kind === 'completed') {
      expect(second.report.fullRescan).toBe(false);
      expect(second.report.admittedDocCount).toBe(1);
    }
    expect(incrementalResponses.length).toBeGreaterThan(0);
    expect(
      incrementalResponses.flat().some((item) => item.category === 'highlight'),
    ).toBe(false);
    expect(refPage.props.get(DEFAULT_PROP_TARGETS.title.ident)).toBe(
      'Renamed Title Without New Highlights',
    );
  });

  it('4. Import preempting active Sync closes picker + inserts [[<uuid>]] BEFORE Sync auto-resumes, then resumed Sync finishes with intact cursor', async () => {
    const db = new InMemoryLogseqDb('graph-v2-preempt');
    const sameNameDistractor = db.createUserPage('Urgent Paper');
    const notesPage = db.createUserPage('Workbench');
    const editBlock = db.addLocalBlock(notesPage.uuid, 'See ');
    db.editingBlockUuid = editBlock.uuid;
    db.editingCursorPos = editBlock.title.length;

    const reader = new MockReaderServer();
    reader.upsert({
      id: 'doc_sync_bg',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Background Sync Doc',
      notes: 'Sync scope note',
      updated_at: '2026-12-05T10:05:00.000Z',
    });
    reader.upsert({
      id: 'doc_urgent_import',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Urgent Paper',
      updated_at: '2026-12-05T10:06:00.000Z',
    });

    const harness = createE2eHarness(db, reader);
    await bootAndInitDefault(harness);

    const timeline: string[] = [];
    let markSyncEntered!: () => void;
    const syncEntered = new Promise<void>((resolve) => {
      markSyncEntered = resolve;
    });
    let pauseFirstSyncFetch = true;

    reader.onListPage = async (_params, signal) => {
      if (
        pauseFirstSyncFetch &&
        harness.controller.getSnapshot().sources['readwise-reader'].status === 'syncing'
      ) {
        pauseFirstSyncFetch = false;
        markSyncEntered();
        await new Promise<void>((_resolve, reject) => {
          const makeAbort = () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            return err;
          };
          if (signal?.aborted) {
            reject(makeAbort());
            return;
          }
          signal?.addEventListener(
            'abort',
            () => reject(makeAbort()),
            { once: true },
          );
        });
      }
    };

    let sawPickerClose = false;
    let sawImportStart = false;
    let sawSyncResumed = false;
    harness.controller.subscribe((snap) => {
      const rwStatus = snap.sources['readwise-reader'].status;
      if (rwStatus === 'importing') {
        sawImportStart = true;
        if (!sawPickerClose && snap.uiSurface.kind === 'closed') {
          sawPickerClose = true;
          timeline.push('picker_closed');
        }
      }
      if (sawImportStart && !sawSyncResumed && rwStatus === 'syncing') {
        sawSyncResumed = true;
        timeline.push('sync_resumed');
      }
    });

    db.onInsertAtCursor = (text) => {
      timeline.push(`ref_inserted:${text}`);
    };

    const firstSyncPromise = harness.controller.triggerSync('readwise-reader', 'manual');
    await syncEntered;
    expect(harness.controller.getSnapshot().sources['readwise-reader'].status).toBe('syncing');

    const openRes = await harness.controller.openImportPicker('readwise-reader', editBlock.uuid);
    expect(openRes.ok).toBe(true);

    const importRes = await harness.controller.confirmImport(
      'readwise-reader',
      'doc_urgent_import',
      'Urgent Paper',
    );
    expect(importRes.ok).toBe(true);

    await firstSyncPromise;

    for (let i = 0; i < 40; i += 1) {
      if (
        db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_sync_bg')).length === 1 &&
        harness.controller.getSnapshot().sources['readwise-reader'].status === 'idle'
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const urgentPage = db.findByAnchor(
      makeAnchorKey('readwise-reader', 'doc', 'doc_urgent_import'),
    )[0]!;
    expect(urgentPage.uuid).not.toBe(sameNameDistractor.uuid);
    expect(editBlock.title).toBe(`See [[${urgentPage.uuid}]]`);

    const syncBgPages = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_sync_bg'));
    expect(syncBgPages).toHaveLength(1);

    const configPageUuid = harness.controller.getSnapshot().configPageUuid!;
    expect(
      harness.getSettings().byConfigPageUuid[configPageUuid]?.sources['readwise-reader'].cursor
        ?.lastUpdatedAfter,
    ).toBe('2026-12-05T10:06:00.000Z');

    const pickerClosedIdx = timeline.indexOf('picker_closed');
    const refInsertedIdx = timeline.indexOf(`ref_inserted:[[${urgentPage.uuid}]]`);
    const syncResumedIdx = timeline.indexOf('sync_resumed');
    expect(pickerClosedIdx).toBeGreaterThanOrEqual(0);
    expect(refInsertedIdx).toBeGreaterThan(pickerClosedIdx);
    expect(syncResumedIdx).toBeGreaterThan(refInsertedIdx);
  });

  it('5. /import from readwise slash command on uninitialized graph shows guidance and opens schema settings tab', async () => {
    const dbEn = new InMemoryLogseqDb('graph-v2-slash-uninit-en');
    const sdkEn = dbEn.createSdk();

    const initEn = await initializePlugin(sdkEn);
    try {
      expect(initEn.snapshot.locale).toBe('en');
      expect(initEn.snapshot.graph).toEqual({
        status: 'uninitialized',
        graphKey: 'graph-v2-slash-uninit-en',
        lastError: null,
      });
      expect(initEn.snapshot.sources['readwise-reader']).toEqual({
        status: 'disconnected',
        reason: 'schema_uninitialized',
        lastError: null,
      });
      expect(dbEn.commandPaletteCalls.map((c) => `${c.key}=${c.label}`)).toEqual([
        'logseq-folio-open-panel=Logseq Folio: Open Panel',
        'logseq-folio-sync-now=Logseq Folio: Sync Now',
        'logseq-folio-dev-smoke-probe=Logseq Folio [Dev]: Run Phase-0 Smoke Probe',
        'logseq-folio-dev-v2-probe=Logseq Folio [Dev]: Run v2 Import Contract Probe',
        'logseq-folio-dev-v4-namespace-probe=Logseq Folio [Dev]: Run v4 Namespace Probe',
      ]);

      expect(dbEn.slashCommands.get('import from readwise')).toBeUndefined();
      expect(dbEn.slashCommands.get('import from zotero')).toBeUndefined();

      const resultEn = await initEn.controller.openImportPicker(
        'readwise-reader',
        'some-block-uuid',
      );
      expect(resultEn.ok).toBe(false);
      if (!resultEn.ok) {
        expect(resultEn.reason).toBe('not_initialized');
        expect(resultEn.message).toContain('initialize');
      }

      sdkEn.App.getUserConfigs = async () => ({ preferredLanguage: 'zh-CN' }) as never;
      await initEn.controller.refreshLocale();
      const resultZhAfterSwitch = await initEn.controller.openImportPicker(
        'readwise-reader',
        'some-block-uuid',
      );
      expect(resultZhAfterSwitch.ok).toBe(false);
      if (!resultZhAfterSwitch.ok) {
        expect(resultZhAfterSwitch.reason).toBe('not_initialized');
        expect(resultZhAfterSwitch.message).toContain('初始化');
      }
      expect(dbEn.commandPaletteCalls[0]?.unregisterSpy).toHaveBeenCalledTimes(1);
      expect(dbEn.commandPaletteCalls[1]?.unregisterSpy).toHaveBeenCalledTimes(1);
      expect(dbEn.commandPaletteCalls.slice(5).map((c) => `${c.key}=${c.label}`)).toEqual([
        'logseq-folio-open-panel=Logseq Folio: 打开面板',
        'logseq-folio-sync-now=Logseq Folio: 立即同步',
      ]);
    } finally {
      await initEn.controller.dispose();
    }

    const dbZh = new InMemoryLogseqDb('graph-v2-slash-uninit-zh');
    const sdkZh = dbZh.createSdk();
    sdkZh.App.getUserConfigs = async () => ({ preferredLanguage: 'zh-CN' }) as never;

    const initZh = await initializePlugin(sdkZh);
    try {
      expect(initZh.snapshot.locale).toBe('zh-CN');
      expect(dbZh.commandPaletteCalls.map((c) => `${c.key}=${c.label}`)).toEqual([
        'logseq-folio-open-panel=Logseq Folio: Open Panel',
        'logseq-folio-sync-now=Logseq Folio: Sync Now',
        'logseq-folio-dev-smoke-probe=Logseq Folio [Dev]: Run Phase-0 Smoke Probe',
        'logseq-folio-dev-v2-probe=Logseq Folio [Dev]: Run v2 Import Contract Probe',
        'logseq-folio-dev-v4-namespace-probe=Logseq Folio [Dev]: Run v4 Namespace Probe',
        'logseq-folio-open-panel=Logseq Folio: 打开面板',
        'logseq-folio-sync-now=Logseq Folio: 立即同步',
      ]);
      expect(dbZh.commandPaletteCalls[0]?.unregisterSpy).toHaveBeenCalledTimes(1);
      expect(dbZh.commandPaletteCalls[1]?.unregisterSpy).toHaveBeenCalledTimes(1);
      expect(dbZh.slashCommands.get('import from readwise')).toBeUndefined();
      expect(dbZh.slashCommands.get('import from zotero')).toBeUndefined();
      const resultZh = await initZh.controller.openImportPicker(
        'readwise-reader',
        'some-block-uuid',
      );
      expect(resultZh.ok).toBe(false);
      if (!resultZh.ok) {
        expect(resultZh.reason).toBe('not_initialized');
        expect(resultZh.message).toContain('初始化');
      }
    } finally {
      await initZh.controller.dispose();
    }
  });

  it('6. Disabling tags and properties applies across both Sync and Import without full rescan, and re-enabling backfills on touch', async () => {
    const db = new InMemoryLogseqDb('graph-v2-schema-toggle');
    const reader = new MockReaderServer();
    reader.upsert({
      id: 'doc_sync_toggle',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Sync Toggle Article',
      summary: 'Initial summary',
      notes: 'Note body',
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'hl_sync_toggle',
      parent_id: 'doc_sync_toggle',
      category: 'highlight',
      content: 'Highlight quote',
      url: 'https://read.readwise.io/read/hl_sync_toggle',
      location_offset: 10,
      created_at: '2026-12-05T09:00:00.000Z',
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'doc_import_toggle',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Import Toggle Article',
      summary: 'Import summary',
      updated_at: '2026-12-05T10:00:00.000Z',
    });

    const harness = createE2eHarness(db, reader);
    await bootAndInitDefault(harness, (base) => ({
      ...base,
      bindings: {
        ...base.bindings,
        tags: {
          ...base.bindings.tags,
          reference: { enabled: false, target: { mode: 'default' } },
          highlight: { enabled: false, target: { mode: 'default' } },
        },
        sourceTags: {
          ...base.bindings.sourceTags,
          'readwise-reader': {
            ...base.bindings.sourceTags['readwise-reader'],
            reference: { enabled: false, target: { mode: 'shared' } },
            highlight: { enabled: false, target: { mode: 'shared' } },
          },
        },
        props: {
          ...base.bindings.props,
          summary: { enabled: false, target: { mode: 'default', defaultKey: 'summary' } },
          readerUrl: { enabled: false, target: { mode: 'default', defaultKey: 'reader-url' } },
        },
      },
    }));

    expect(db.tagsByIdent.has(TAG_SPECS.reference.defaultIdent)).toBe(false);
    expect(db.tagsByIdent.has(TAG_SPECS.highlight.defaultIdent)).toBe(false);
    expect(db.tagsByIdent.has(TAG_SPECS.documentNote.defaultIdent)).toBe(true);
    expect(db.propsByIdent.has(DEFAULT_PROP_TARGETS.summary.ident)).toBe(false);
    expect(db.propsByIdent.has(DEFAULT_PROP_TARGETS['reader-url'].ident)).toBe(false);

    await harness.controller.triggerSync('readwise-reader', 'manual');
    const syncRefPage = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_sync_toggle'))[0]!;
    const syncHl = db.findByAnchor(makeAnchorKey('readwise-reader', 'highlight', 'hl_sync_toggle'))[0]!;
    expect(syncRefPage.tagIdents.has(TAG_SPECS.reference.defaultIdent)).toBe(false);
    expect(syncRefPage.props.get(DEFAULT_PROP_TARGETS.title.ident)).toBe('Sync Toggle Article');
    expect(syncRefPage.props.has(DEFAULT_PROP_TARGETS.summary.ident)).toBe(false);
    expect(syncHl.tagIdents.has(TAG_SPECS.highlight.defaultIdent)).toBe(false);
    expect(syncHl.props.has(DEFAULT_PROP_TARGETS['reader-url'].ident)).toBe(false);

    const importRes = await harness.controller.confirmImport('readwise-reader', 'doc_import_toggle');
    expect(importRes.ok).toBe(true);
    const importRefPage = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_import_toggle'))[0]!;
    expect(importRefPage.tagIdents.has(TAG_SPECS.reference.defaultIdent)).toBe(false);
    expect(importRefPage.props.get(DEFAULT_PROP_TARGETS.title.ident)).toBe('Import Toggle Article');
    expect(importRefPage.props.has(DEFAULT_PROP_TARGETS.summary.ident)).toBe(false);

    reader.upsert({
      id: 'doc_sync_toggle',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Sync Toggle Article',
      summary: 'Changed disabled summary on remote',
      notes: 'Note body',
      updated_at: '2026-12-05T10:05:00.000Z',
    });
    db.resetCounters();
    const noopSync = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(noopSync?.kind).toBe('completed');
    if (noopSync?.kind === 'completed') {
      expect(noopSync.report.noOpDocs).toBe(1);
      expect(noopSync.report.totalWriteCalls).toBe(0);
    }
    expect(db.counters.total).toBe(0);

    const currentCfg = harness.controller.getSnapshot().graphConfig!;
    const reenabledRes = await harness.controller.saveSchemaConfig({
      ...currentCfg,
      bindings: {
        ...currentCfg.bindings,
        tags: {
          ...currentCfg.bindings.tags,
          reference: { enabled: true, target: { mode: 'default' } },
          highlight: { enabled: true, target: { mode: 'default' } },
        },
        props: {
          ...currentCfg.bindings.props,
          summary: { enabled: true, target: { mode: 'default', defaultKey: 'summary' } },
        },
      },
    });
    expect(reenabledRes.ok).toBe(true);
    const reenabledSourceRes = await harness.controller.saveSourceSettings('readwise-reader', {
      schema: {
        tags: {
          reference: { enabled: true, target: { mode: 'shared' } },
          highlight: { enabled: true, target: { mode: 'shared' } },
        },
        props: {
          readerUrl: { enabled: true, target: { mode: 'default', defaultKey: 'reader-url' } },
        },
      },
    });
    expect(reenabledSourceRes.ok).toBe(true);
    expect(db.tagsByIdent.has(TAG_SPECS.reference.defaultIdent)).toBe(true);
    expect(db.tagsByIdent.has(TAG_SPECS.highlight.defaultIdent)).toBe(true);
    expect(db.propsByIdent.has(DEFAULT_PROP_TARGETS.summary.ident)).toBe(true);
    expect(db.propsByIdent.has(DEFAULT_PROP_TARGETS['reader-url'].ident)).toBe(true);

    reader.upsert({
      id: 'doc_sync_toggle',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Sync Toggle Article',
      summary: 'Changed disabled summary on remote',
      notes: 'Note body',
      updated_at: '2026-12-05T10:10:00.000Z',
    });
    reader.upsert({
      id: 'hl_sync_toggle',
      parent_id: 'doc_sync_toggle',
      category: 'highlight',
      content: 'Highlight quote',
      url: 'https://read.readwise.io/read/hl_sync_toggle',
      location_offset: 10,
      created_at: '2026-12-05T09:00:00.000Z',
      updated_at: '2026-12-05T10:10:00.000Z',
    });

    const backfillSync = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(backfillSync?.kind).toBe('completed');
    if (backfillSync?.kind === 'completed') {
      expect(backfillSync.report.fullRescan).toBe(false);
    }
    expect(syncRefPage.tagIdents.has(TAG_SPECS.reference.defaultIdent)).toBe(true);
    expect(syncRefPage.props.get(DEFAULT_PROP_TARGETS.summary.ident)).toBe(
      'Changed disabled summary on remote',
    );
    expect(syncHl.tagIdents.has(TAG_SPECS.highlight.defaultIdent)).toBe(true);
    expect(syncHl.props.get(DEFAULT_PROP_TARGETS['reader-url'].ident)).toBe(
      'https://read.readwise.io/read/hl_sync_toggle',
    );
  });

  it('7. Duplicate anchor protection across Sync & Import: isolates failures, notifies closed panel, and self-heals after deleting extra copy', async () => {
    const db = new InMemoryLogseqDb('graph-v2-dup-anchors');
    const reader = new MockReaderServer();
    reader.upsert({
      id: 'doc_dup_target',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Duplicate Target Article',
      summary: 'Summary v1',
      notes: 'Note v1',
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'hl_dup_target',
      parent_id: 'doc_dup_target',
      category: 'highlight',
      content: 'Highlight v1',
      notes: '',
      url: 'https://read.readwise.io/read/hl_dup_target',
      location_offset: 10,
      created_at: '2026-12-05T09:00:00.000Z',
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'hl_healthy',
      parent_id: 'doc_dup_target',
      category: 'highlight',
      content: 'Healthy Highlight v1',
      notes: '',
      url: 'https://read.readwise.io/read/hl_healthy',
      location_offset: 20,
      created_at: '2026-12-05T09:01:00.000Z',
      updated_at: '2026-12-05T10:00:00.000Z',
    });
    reader.upsert({
      id: 'doc_other_healthy',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Other Healthy Article',
      summary: 'Other v1',
      notes: 'Other note',
      updated_at: '2026-12-05T10:00:00.000Z',
    });

    const harness = createE2eHarness(db, reader);
    await bootAndInitDefault(harness);
    await harness.controller.triggerSync('readwise-reader', 'manual');

    const docAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc_dup_target');
    const hlAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl_dup_target');
    const okHlAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl_healthy');
    const originalPage = db.findByAnchor(docAnchor)[0]!;
    const duplicatePage = db.createUserPage('Duplicate Target Article (Copy)', {
      tagIdents: [TAG_SPECS.reference.defaultIdent],
    });
    duplicatePage.props.set(INTERNAL_PROPS.sourceAnchors.ident, [docAnchor]);

    reader.upsert({
      id: 'doc_dup_target',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Duplicate Target Article',
      summary: 'Summary v2',
      notes: 'Note v1',
      updated_at: '2026-12-05T10:05:00.000Z',
    });
    reader.upsert({
      id: 'doc_other_healthy',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Other Healthy Article',
      summary: 'Other v2',
      notes: 'Other note',
      updated_at: '2026-12-05T10:05:00.000Z',
    });

    db.uiMessages.length = 0;
    const dupPageSync = await harness.controller.triggerSync('readwise-reader', 'poll');
    expect(dupPageSync?.kind).toBe('completed');
    if (dupPageSync?.kind === 'completed' && dupPageSync.nextCursor.kind === 'readwise-reader') {
      expect(dupPageSync.report.status).toBe('partial_failure');
      expect(dupPageSync.report.docErrors).toHaveLength(1);
      expect(dupPageSync.report.docErrors[0]?.code).toBe(SOURCE_ERROR_CODES.duplicateSourceAnchor);
      expect(dupPageSync.report.duplicateConflicts?.map((c) => c.key)).toEqual([docAnchor]);
      expect(dupPageSync.nextCursor.pendingRetryDocIds).toEqual(['doc_dup_target']);
    }
    expect(originalPage.props.get(DEFAULT_PROP_TARGETS.summary.ident)).toBe('Summary v1');
    expect(duplicatePage.props.has(DEFAULT_PROP_TARGETS.summary.ident)).toBe(false);
    expect(
      db
        .findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_other_healthy'))[0]
        ?.props.get(DEFAULT_PROP_TARGETS.summary.ident),
    ).toBe('Other v2');
    expect(db.uiMessages).toHaveLength(1);
    expect(db.uiMessages[0]?.status).toBe('error');

    const editorPage = db.createUserPage('Daily Notes');
    const editorBlock = db.addLocalBlock(editorPage.uuid, 'Reading ');
    db.editingBlockUuid = editorBlock.uuid;
    db.editingCursorPos = editorBlock.title.length;

    expect((await harness.controller.openImportPicker('readwise-reader')).ok).toBe(true);
    db.resetCounters();
    const dupPageImport = await harness.controller.confirmImport(
      'readwise-reader',
      'doc_dup_target',
    );
    expect(dupPageImport.ok).toBe(false);
    if (!dupPageImport.ok) {
      expect(dupPageImport.kind).toBe('duplicate_page');
      expect(dupPageImport.descriptor.kind).toBe('import_duplicate_page');
    }
    expect(db.counters.total).toBe(0);
    expect(harness.controller.getSnapshot().uiSurface.kind).toBe('import_picker');
    expect(db.uiMessages).toHaveLength(1);

    db.entitiesById.delete(duplicatePage.id);
    db.entitiesByUuid.delete(duplicatePage.uuid);

    const healSync = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(healSync?.kind).toBe('completed');
    if (healSync?.kind === 'completed' && healSync.nextCursor.kind === 'readwise-reader') {
      expect(healSync.report.status).toBe('success');
      expect(healSync.report.duplicateConflicts).toBeUndefined();
      expect(healSync.nextCursor.pendingRetryDocIds).toEqual([]);
    }
    expect(originalPage.props.get(DEFAULT_PROP_TARGETS.summary.ident)).toBe('Summary v2');

    const hlContainer = db.findContainersOnPage(originalPage.id, CONTAINER_ROLES.highlights)[0]!;
    const dupHlCopy = db.addLocalBlock(hlContainer.uuid, 'Highlight v1 copy');
    dupHlCopy.props.set(INTERNAL_PROPS.sourceAnchors.ident, [hlAnchor]);

    reader.upsert({
      id: 'hl_dup_target',
      parent_id: 'doc_dup_target',
      category: 'highlight',
      content: 'Highlight v2',
      notes: '',
      url: 'https://read.readwise.io/read/hl_dup_target',
      location_offset: 10,
      created_at: '2026-12-05T09:00:00.000Z',
      updated_at: '2026-12-05T10:10:00.000Z',
    });
    reader.upsert({
      id: 'hl_healthy',
      parent_id: 'doc_dup_target',
      category: 'highlight',
      content: 'Healthy Highlight v2',
      notes: '',
      url: 'https://read.readwise.io/read/hl_healthy',
      location_offset: 20,
      created_at: '2026-12-05T09:01:00.000Z',
      updated_at: '2026-12-05T10:10:00.000Z',
    });

    db.uiMessages.length = 0;
    expect((await harness.controller.openImportPicker('readwise-reader')).ok).toBe(true);
    const blockDupImport = await harness.controller.confirmImport(
      'readwise-reader',
      'doc_dup_target',
    );
    expect(blockDupImport.ok).toBe(true);
    if (blockDupImport.ok) {
      expect(blockDupImport.duplicateConflicts?.map((c) => c.key)).toEqual([hlAnchor]);
    }
    expect(harness.controller.getSnapshot().uiSurface).toEqual({ kind: 'closed' });
    expect(editorBlock.title).toContain(`[[${originalPage.uuid}]]`);
    expect(db.findByAnchor(okHlAnchor)[0]?.title).toBe('Healthy Highlight v2');
    expect(db.findByAnchor(hlAnchor).map((b) => b.title)).toEqual([
      'Highlight v1',
      'Highlight v1 copy',
    ]);
    expect(db.uiMessages).toHaveLength(1);
    expect(db.uiMessages[0]?.status).toBe('warning');

    db.deleteBlockSubtree(dupHlCopy.uuid);
    const finalSync = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(finalSync?.kind).toBe('completed');
    if (finalSync?.kind === 'completed') {
      expect(finalSync.report.status).toBe('success');
      expect(finalSync.report.duplicateConflicts).toBeUndefined();
    }
    const finalSource = harness.controller.getSnapshot().sources['readwise-reader'];
    if (finalSource.status === 'idle') {
      expect(finalSource.importDuplicateConflicts).toBeUndefined();
    }
    await harness.controller.dispose();
  });

  it('Multi-value merged incremental sync: preserves manual additions, recovers local deletions, syncs remote removals, keeps manual on remote clear, and lazily provisions sync-baseline', async () => {
    const db = new InMemoryLogseqDb('graph-multi-value-merge');
    db.createUserProperty(':user.property/topic', {
      title: 'Topic',
      type: 'node',
      cardinality: 'many',
    });
    const manualTopic = db.createUserPage('ManualTopic');

    const reader = new MockReaderServer();
    reader.upsert({
      id: 'doc_mv_1',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Multi Value Paper',
      author: 'Author MV',
      notes: 'Doc note for admission',
      tags: { tag_a: { name: 'TagA' }, tag_b: { name: 'TagB' } },
      updated_at: '2026-12-05T10:00:00.000Z',
    });

    const harness = createE2eHarness(db, reader);
    await bootAndInitDefault(harness, (base) => ({
      ...base,
      bindings: {
        ...base.bindings,
        props: {
          ...base.bindings.props,
          readwiseTags: {
            enabled: true,
            target: { mode: 'existing', ident: ':user.property/topic' },
          },
        },
      },
    }));

    db.propsByIdent.delete(INTERNAL_PROPS.syncBaseline.ident);

    const first = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(first?.kind).toBe('completed');
    expect(db.propsByIdent.has(INTERNAL_PROPS.syncBaseline.ident)).toBe(true);

    const refPage = db.findByAnchor(makeAnchorKey('readwise-reader', 'doc', 'doc_mv_1'))[0]!;
    const initialTopicIds = refPage.props.get(':user.property/topic') as number[];
    expect(initialTopicIds).toHaveLength(2);
    const topicTitleById = (ids: number[]) =>
      ids.map((id) => db.entitiesById.get(id)?.title).sort();
    expect(topicTitleById(initialTopicIds)).toEqual(['TagA', 'TagB']);

    const tagBId = initialTopicIds.find((id) => db.entitiesById.get(id)?.title === 'TagB')!;
    refPage.props.set(':user.property/topic', [tagBId, manualTopic.id]);

    db.resetCounters();
    const recover = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(recover?.kind).toBe('completed');
    expect(topicTitleById(refPage.props.get(':user.property/topic') as number[])).toEqual([
      'ManualTopic',
      'TagA',
      'TagB',
    ]);

    db.resetCounters();
    const noop = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(noop?.kind).toBe('completed');
    expect(db.counters.total).toBe(0);

    reader.upsert({
      id: 'doc_mv_1',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Multi Value Paper',
      author: 'Author MV',
      notes: 'Doc note for admission',
      tags: { tag_b: { name: 'TagB' } },
      updated_at: '2026-12-05T10:05:00.000Z',
    });

    const removeOne = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(removeOne?.kind).toBe('completed');
    expect(topicTitleById(refPage.props.get(':user.property/topic') as number[])).toEqual([
      'ManualTopic',
      'TagB',
    ]);

    reader.upsert({
      id: 'doc_mv_1',
      parent_id: null,
      category: 'article',
      location: 'later',
      title: 'Multi Value Paper',
      author: 'Author MV',
      notes: 'Doc note for admission',
      tags: {},
      updated_at: '2026-12-05T10:10:00.000Z',
    });

    const clearRemote = await harness.controller.triggerSync('readwise-reader', 'manual');
    expect(clearRemote?.kind).toBe('completed');
    expect(refPage.props.has(':user.property/topic')).toBe(true);
    expect(topicTitleById(refPage.props.get(':user.property/topic') as number[])).toEqual([
      'ManualTopic',
    ]);

    await harness.controller.dispose();
  });
});
