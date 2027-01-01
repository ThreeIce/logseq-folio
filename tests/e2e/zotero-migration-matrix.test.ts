import type {
  BlockEntity,
  IBatchBlock,
  ILSPluginUser,
  PageEntity,
} from '@logseq/libs/dist/LSPlugin';
import * as Effect from 'effect/Effect';
import { describe, expect, it, vi } from 'vitest';
import { makeCatalogStorageFromPort } from '../../src/catalog/storage';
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
import {
  LEGACY_LOCATOR_PROP_IDENTS,
  LEGACY_ZOTERO_PROP_PREFIX,
  LEGACY_ZOTERO_TAG_PREFIX,
} from '../../src/migration/protected-legacy-schema';
import { parseSyncBaseline } from '../../src/reconcile/multi-value-merge';
import {
  createPluginController,
  type FolioController,
  type LocalSettingsAdapter,
} from '../../src/runtime/folio-controller';
import type { HttpRequest, HttpResponse, HttpTransportShape } from '../../src/sources/http-transport';
import { createReadwiseSourceAdapter } from '../../src/sources/readwise/adapter';
import { createReadwiseCatalogDriver } from '../../src/sources/readwise/catalog-driver';
import { makeReadwiseAuthError, type SourceError } from '../../src/sources/readwise/errors';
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

interface DeferredSignal<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function createDeferredSignal<T = void>(): DeferredSignal<T> {
  let resolveFn!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

function awaitInterruptible(promise: Promise<void>): Effect.Effect<void> {
  return Effect.callback<void>((resume) => {
    let settled = false;
    void promise.then(() => {
      if (!settled) {
        settled = true;
        resume(Effect.void);
      }
    });
    return Effect.sync(() => {
      settled = true;
    });
  });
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
  deletedAt?: number;
  classIds: number[];
}

interface StoredTag {
  id: number;
  uuid: string;
  ident: string;
  title: string;
  deletedAt?: number;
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
  journalDay?: number;
  deletedAt?: number;
  aliases: string[];
  tagIdents: Set<string>;
  refIds: Set<number>;
  viewForId?: number;
  props: Map<string, unknown>;
  childrenIds: number[];
}

const BUILTIN_REF_ATTRS = [
  ':block/page',
  ':block/parent',
  ':block/refs',
  ':block/tags',
  ':logseq.property.class/properties',
  ':logseq.property.class/extends',
  ':logseq.property/classes',
  ':logseq.property/view-for',
] as const;

class InMemoryMatrixDb {
  readonly graphKey: string;
  private nextId = 100;
  private nextRefStubId = 900000;
  private nextCreatedAt = 1000;
  readonly propsById = new Map<number, StoredProperty>();
  readonly propsByIdent = new Map<string, StoredProperty>();
  readonly tagsById = new Map<number, StoredTag>();
  readonly tagsByIdent = new Map<string, StoredTag>();
  readonly entitiesById = new Map<number, StoredEntity>();
  readonly entitiesByUuid = new Map<string, StoredEntity>();
  readonly upsertPropertyKeys: string[] = [];
  readonly upsertBlockPropCalls: Array<{
    readonly target: string | number;
    readonly key: string;
    readonly value: unknown;
    readonly opts: unknown;
  }> = [];
  readonly failDeleteUuids = new Set<string>();
  failOnWritePredicate?: (op: string, target: string | number, key?: string) => boolean;
  beforeSdkWriteGate?: (op: string, target: string | number, key?: string) => Promise<void>;
  editingBlockUuid: string | null = null;
  editingCursorPos: number | null = null;
  readonly uiMessages: Array<{ readonly content: string; readonly status?: string }> = [];

  constructor(graphKey = 'matrix-graph') {
    this.graphKey = graphKey;
  }

  private makeUuid(id: number): string {
    return `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
  }

  private inferValueType(type: string): string | undefined {
    if (type === 'json' || type === 'datetime' || type === 'number') {
      return undefined;
    }
    return ':db.type/ref';
  }

  private isActiveEntity(entity: StoredEntity): boolean {
    if (entity.deletedAt !== undefined) {
      return false;
    }
    if (!entity.isPage) {
      const page = this.entitiesById.get(entity.pageId);
      if (page && page.deletedAt !== undefined) {
        return false;
      }
    }
    return true;
  }

  addTag(
    ident: string,
    title: string,
    options?: {
      readonly extendsIds?: readonly number[];
      readonly propertyIds?: readonly number[];
      readonly deletedAt?: number;
    },
  ): StoredTag {
    const existing = this.tagsByIdent.get(ident);
    if (existing) {
      return existing;
    }
    const id = this.nextId++;
    const tag: StoredTag = {
      id,
      uuid: this.makeUuid(id),
      ident,
      title,
      ...(options?.deletedAt !== undefined ? { deletedAt: options.deletedAt } : {}),
      extendsIds: [...(options?.extendsIds ?? [])],
      propertyIds: [...(options?.propertyIds ?? [])],
    };
    this.tagsById.set(id, tag);
    this.tagsByIdent.set(ident, tag);
    return tag;
  }

  addProperty(spec: {
    readonly ident: string;
    readonly title: string;
    readonly type?: string;
    readonly cardinality?: 'one' | 'many';
    readonly valueType?: string;
    readonly hide?: boolean;
    readonly classIds?: readonly number[];
    readonly deletedAt?: number;
  }): StoredProperty {
    const existing = this.propsByIdent.get(spec.ident);
    if (existing) {
      return existing;
    }
    const id = this.nextId++;
    const type = spec.type ?? 'default';
    const prop: StoredProperty = {
      id,
      uuid: this.makeUuid(id),
      ident: spec.ident,
      key: spec.ident.split('/')[1] ?? spec.ident,
      title: spec.title,
      type,
      cardinality: spec.cardinality ?? 'one',
      valueType: spec.valueType ?? this.inferValueType(type),
      hide: spec.hide ?? false,
      ...(spec.deletedAt !== undefined ? { deletedAt: spec.deletedAt } : {}),
      classIds: [...(spec.classIds ?? [])],
    };
    this.propsById.set(id, prop);
    this.propsByIdent.set(prop.ident, prop);
    return prop;
  }

  seedLegacyZoteroPluginSchema(options?: { readonly includeDoiAndIsbn?: boolean }): {
    readonly zoteroTag: StoredTag;
    readonly zoteroCodeProp: StoredProperty;
    readonly keyProp: StoredProperty;
    readonly libraryLinkProp: StoredProperty;
    readonly citeKeyProp: StoredProperty;
    readonly doiProp?: StoredProperty;
    readonly isbnProp?: StoredProperty;
    readonly attachmentKeyProp: StoredProperty;
  } {
    const zoteroCodeProp = this.addProperty({
      ident: LEGACY_LOCATOR_PROP_IDENTS.zoteroCode,
      title: 'zotero-code',
      type: 'default',
      cardinality: 'one',
    });
    const keyProp = this.addProperty({
      ident: LEGACY_LOCATOR_PROP_IDENTS.key,
      title: 'key',
      type: 'default',
      cardinality: 'one',
    });
    const libraryLinkProp = this.addProperty({
      ident: LEGACY_LOCATOR_PROP_IDENTS.libraryLink,
      title: 'library-link',
      type: 'url',
      cardinality: 'one',
    });
    const citeKeyProp = this.addProperty({
      ident: `${LEGACY_ZOTERO_PROP_PREFIX}cite-key`,
      title: 'cite-key',
      type: 'default',
      cardinality: 'one',
    });
    const doiProp = options?.includeDoiAndIsbn
      ? this.addProperty({
          ident: `${LEGACY_ZOTERO_PROP_PREFIX}doi`,
          title: 'doi',
          type: 'default',
          cardinality: 'one',
        })
      : undefined;
    const isbnProp = options?.includeDoiAndIsbn
      ? this.addProperty({
          ident: `${LEGACY_ZOTERO_PROP_PREFIX}isbn`,
          title: 'isbn',
          type: 'default',
          cardinality: 'one',
        })
      : undefined;
    const attachmentKeyProp = this.addProperty({
      ident: `${LEGACY_ZOTERO_PROP_PREFIX}zotero-attachment-key`,
      title: 'zotero-attachment-key',
      type: 'default',
      cardinality: 'one',
    });
    const tagPropIds = [zoteroCodeProp.id, citeKeyProp.id, ...(doiProp ? [doiProp.id] : [])];
    const zoteroTag = this.addTag(`${LEGACY_ZOTERO_TAG_PREFIX}Zotero`, 'Zotero', {
      propertyIds: tagPropIds,
    });
    return {
      zoteroTag,
      zoteroCodeProp,
      keyProp,
      libraryLinkProp,
      citeKeyProp,
      ...(doiProp ? { doiProp } : {}),
      ...(isbnProp ? { isbnProp } : {}),
      attachmentKeyProp,
    };
  }

  createPageEntity(spec: {
    readonly title: string;
    readonly uuid?: string;
    readonly tagIdents?: readonly string[];
    readonly refIds?: readonly number[];
    readonly aliases?: readonly string[];
    readonly props?: Readonly<Record<string, unknown>>;
    readonly deletedAt?: number;
  }): StoredEntity {
    const id = this.nextId++;
    const uuid = spec.uuid ?? this.makeUuid(id);
    const entity: StoredEntity = {
      id,
      uuid,
      title: spec.title,
      createdAt: this.nextCreatedAt++,
      isPage: true,
      pageId: id,
      parentId: null,
      ...(spec.deletedAt !== undefined ? { deletedAt: spec.deletedAt } : {}),
      aliases: [...(spec.aliases ?? [])],
      tagIdents: new Set([BUILTIN_CLASS_IDENTS.page, ...(spec.tagIdents ?? [])]),
      refIds: new Set(spec.refIds ?? []),
      props: new Map(Object.entries(spec.props ?? {})),
      childrenIds: [],
    };
    this.entitiesById.set(id, entity);
    this.entitiesByUuid.set(uuid, entity);
    return entity;
  }

  addChildBlock(
    parentUuid: string,
    title: string,
    options?: {
      readonly uuid?: string;
      readonly tagIdents?: readonly string[];
      readonly refIds?: readonly number[];
      readonly viewForId?: number;
      readonly props?: Readonly<Record<string, unknown>>;
      readonly deletedAt?: number;
    },
  ): StoredEntity {
    const parent = this.entitiesByUuid.get(parentUuid);
    if (!parent) {
      throw new Error(`Parent ${parentUuid} not found`);
    }
    const id = this.nextId++;
    const uuid = options?.uuid ?? this.makeUuid(id);
    const block: StoredEntity = {
      id,
      uuid,
      title,
      createdAt: this.nextCreatedAt++,
      isPage: false,
      pageId: parent.isPage ? parent.id : parent.pageId,
      parentId: parent.id,
      ...(options?.deletedAt !== undefined ? { deletedAt: options.deletedAt } : {}),
      aliases: [],
      tagIdents: new Set(options?.tagIdents ?? []),
      refIds: new Set(options?.refIds ?? []),
      ...(options?.viewForId !== undefined ? { viewForId: options.viewForId } : {}),
      props: new Map(Object.entries(options?.props ?? {})),
      childrenIds: [],
    };
    this.entitiesById.set(id, block);
    this.entitiesByUuid.set(uuid, block);
    parent.childrenIds.push(id);
    return block;
  }

  addBlockOnSchemaPage(
    schemaEntityId: number,
    title: string,
    options?: { readonly refIds?: readonly number[]; readonly deletedAt?: number },
  ): StoredEntity {
    const id = this.nextId++;
    const uuid = this.makeUuid(id);
    const block: StoredEntity = {
      id,
      uuid,
      title,
      createdAt: this.nextCreatedAt++,
      isPage: false,
      pageId: schemaEntityId,
      parentId: schemaEntityId,
      ...(options?.deletedAt !== undefined ? { deletedAt: options.deletedAt } : {}),
      aliases: [],
      tagIdents: new Set(),
      refIds: new Set(options?.refIds ?? []),
      props: new Map(),
      childrenIds: [],
    };
    this.entitiesById.set(id, block);
    this.entitiesByUuid.set(uuid, block);
    return block;
  }

  softDeletePage(uuid: string, deletedAt = 1767225600000): void {
    const entity = this.entitiesByUuid.get(uuid);
    if (!entity) {
      throw new Error(`Page ${uuid} not found`);
    }
    entity.deletedAt = deletedAt;
  }

  findActiveByAnchor(anchor: string): StoredEntity[] {
    const result: StoredEntity[] = [];
    for (const entity of this.entitiesById.values()) {
      if (!this.isActiveEntity(entity)) {
        continue;
      }
      const anchors = entity.props.get(INTERNAL_PROPS.sourceAnchors.ident);
      if (Array.isArray(anchors) && anchors.includes(anchor)) {
        result.push(entity);
      }
    }
    return result;
  }

  findActivePagesByTitle(title: string): StoredEntity[] {
    const lower = title.toLowerCase();
    return Array.from(this.entitiesById.values()).filter(
      (e) => e.isPage && this.isActiveEntity(e) && e.title.toLowerCase() === lower,
    );
  }

  getNodePropEntities(entity: StoredEntity, propIdent: string): StoredEntity[] {
    const raw = entity.props.get(propIdent);
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw
      .map((id) => (typeof id === 'number' ? this.entitiesById.get(id) : undefined))
      .filter((e): e is StoredEntity => e !== undefined);
  }

  getNodePropTitles(entity: StoredEntity, propIdent: string): string[] {
    return this.getNodePropEntities(entity, propIdent).map((e) => e.title);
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

  private resolveTagRef(ref: string | number): StoredTag | undefined {
    if (typeof ref === 'number') {
      return this.tagsById.get(ref);
    }
    const direct = this.tagsByIdent.get(ref);
    if (direct) {
      return direct;
    }
    for (const tag of this.tagsById.values()) {
      if (tag.uuid === ref || tag.ident === ref || tag.title === ref) {
        return tag;
      }
    }
    return undefined;
  }

  private encodePropForPull(ident: string, rawValue: unknown, query: string): unknown {
    const prop = this.propsByIdent.get(ident);
    if (!prop) {
      return rawValue;
    }
    if (prop.type === 'node') {
      const ids = Array.isArray(rawValue) ? rawValue : [rawValue];
      const pullsUuid = query.includes(`{${ident} [:db/id :block/uuid :logseq.property/deleted-at]}`);
      return ids.map((id) => {
        const entity = typeof id === 'number' ? this.entitiesById.get(id) : undefined;
        if (!pullsUuid || !entity) {
          return { 'db/id': id };
        }
        return {
          'db/id': entity.id,
          'block/uuid': entity.uuid,
          ...(entity.deletedAt !== undefined
            ? { 'logseq.property/deleted-at': entity.deletedAt }
            : {}),
        };
      });
    }
    if (prop.type === 'date') {
      return typeof rawValue === 'number' ? { 'db/id': rawValue } : rawValue;
    }
    if (prop.type === 'datetime' || prop.type === 'json' || prop.type === 'number') {
      return rawValue;
    }
    if (prop.valueType === ':db.type/ref') {
      const usesNestedPull = query.includes(`{${ident} [:db/id :block/title :block/content]}`);
      const encodeSingle = (v: unknown): Record<string, unknown> => {
        const refId = this.nextRefStubId++;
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

  private buildPulledSchemaSourceRecord(source: StoredTag | StoredProperty): Record<string, unknown> {
    if ('propertyIds' in source) {
      return {
        ':db/id': source.id,
        ':db/ident': source.ident,
        ':block/uuid': source.uuid,
        ':block/title': source.title,
        ':logseq.property.class/properties': source.propertyIds.map((id) => ({ ':db/id': id })),
        ':logseq.property.class/extends': source.extendsIds.map((id) => ({ ':db/id': id })),
      };
    }
    return {
      ':db/id': source.id,
      ':db/ident': source.ident,
      ':block/uuid': source.uuid,
      ':block/title': source.title,
      ':logseq.property/classes': source.classIds.map((id) => ({ ':db/id': id })),
    };
  }

  private buildPulledEntitySourceRecord(entity: StoredEntity): Record<string, unknown> {
    const page = this.entitiesById.get(entity.pageId);
    const schemaTag = this.tagsById.get(entity.pageId);
    const schemaProp = this.propsById.get(entity.pageId);
    const pageTitle = page?.title ?? schemaTag?.title ?? schemaProp?.title ?? '';
    return {
      ':db/id': entity.id,
      ':block/uuid': entity.uuid,
      ':block/title': entity.title,
      ...(entity.deletedAt !== undefined ? { ':logseq.property/deleted-at': entity.deletedAt } : {}),
      ...(!entity.isPage
        ? {
            ':block/page': {
              ':db/id': entity.pageId,
              ':block/title': pageTitle,
              ...(page?.deletedAt !== undefined
                ? { ':logseq.property/deleted-at': page.deletedAt }
                : {}),
            },
          }
        : {}),
    };
  }

  handleDatascriptQuery(query: string): unknown[] {
    if (query.includes('[?e :block/uuid #uuid "')) {
      const requested = new Set<string>();
      const re = /#uuid\s+"([^"]+)"/gi;
      let m = re.exec(query);
      while (m !== null) {
        if (m[1]) {
          requested.add(m[1].toLowerCase());
        }
        m = re.exec(query);
      }
      const rows: unknown[] = [];
      for (const entity of this.entitiesByUuid.values()) {
        if (requested.has(entity.uuid.toLowerCase())) {
          rows.push([entity.uuid]);
        }
      }
      return rows;
    }

    if (query.includes(':block/name ?name') && query.includes(':logseq.property/deleted-at _')) {
      const requested = new Set<string>();
      const re = /\[\(=\s+\?name\s+"((?:[^"\\]|\\.)*)"\)\]/g;
      let m = re.exec(query);
      while (m !== null) {
        if (m[1] !== undefined) {
          requested.add((JSON.parse(`"${m[1]}"`) as string).toLowerCase());
        }
        m = re.exec(query);
      }
      const rows: unknown[] = [];
      for (const entity of this.entitiesById.values()) {
        if (entity.isPage && entity.deletedAt !== undefined) {
          const lower = entity.title.trim().toLowerCase();
          if (requested.has(lower)) {
            rows.push([lower]);
          }
        }
      }
      return rows;
    }

    if (query.includes(':db/valueType :db.type/ref') && query.includes(':db/ident ?ident')) {
      const idents = new Set<string>(BUILTIN_REF_ATTRS);
      for (const prop of this.propsById.values()) {
        if (prop.deletedAt === undefined && prop.valueType === ':db.type/ref') {
          idents.add(prop.ident);
        }
      }
      return Array.from(idents).map((ident) => [ident]);
    }

    if (query.includes('?target ?a (pull ?e')) {
      const targetIds = new Set<number>();
      const re = /\[\(ground\s+(\d+)\)\s+\?target\]/g;
      let m = re.exec(query);
      while (m !== null) {
        targetIds.add(Number(m[1]));
        m = re.exec(query);
      }
      const rows: unknown[] = [];
      const emit = (targetId: number, attrIdent: string, pulled: Record<string, unknown>) => {
        if (targetIds.has(targetId)) {
          rows.push([targetId, attrIdent, pulled]);
        }
      };

      for (const tag of this.tagsById.values()) {
        if (tag.deletedAt !== undefined) {
          continue;
        }
        const pulled = this.buildPulledSchemaSourceRecord(tag);
        for (const propId of tag.propertyIds) {
          emit(propId, ':logseq.property.class/properties', pulled);
        }
        for (const extId of tag.extendsIds) {
          emit(extId, ':logseq.property.class/extends', pulled);
        }
      }

      for (const prop of this.propsById.values()) {
        if (prop.deletedAt !== undefined) {
          continue;
        }
        const pulled = this.buildPulledSchemaSourceRecord(prop);
        for (const classId of prop.classIds) {
          emit(classId, ':logseq.property/classes', pulled);
        }
      }

      for (const entity of this.entitiesById.values()) {
        if (!this.isActiveEntity(entity)) {
          continue;
        }
        const pulled = this.buildPulledEntitySourceRecord(entity);
        if (!entity.isPage) {
          emit(entity.pageId, ':block/page', pulled);
          if (entity.parentId !== null) {
            emit(entity.parentId, ':block/parent', pulled);
          }
        }
        for (const tagIdent of entity.tagIdents) {
          const tag = this.tagsByIdent.get(tagIdent);
          if (tag) {
            emit(tag.id, ':block/tags', pulled);
          }
        }
        for (const refId of entity.refIds) {
          emit(refId, ':block/refs', pulled);
        }
        if (entity.viewForId !== undefined) {
          emit(entity.viewForId, ':logseq.property/view-for', pulled);
        }
        for (const [propIdent, rawVal] of entity.props) {
          const prop = this.propsByIdent.get(propIdent);
          if (!prop || prop.type !== 'node') {
            continue;
          }
          const ids = Array.isArray(rawVal) ? rawVal : [rawVal];
          for (const id of ids) {
            if (typeof id === 'number') {
              emit(id, propIdent, pulled);
            }
          }
        }
      }
      return rows;
    }

    if (
      query.includes(INTERNAL_PROPS.config.ident) &&
      !query.includes(INTERNAL_PROPS.sourceAnchors.ident)
    ) {
      const rows: unknown[] = [];
      for (const entity of this.entitiesById.values()) {
        if (!this.isActiveEntity(entity)) {
          continue;
        }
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
        ...Array.from(this.propsById.values())
          .filter((p) => p.deletedAt === undefined)
          .map((p) => [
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
              ':logseq.property/classes': p.classIds
                .map((id) => this.tagsById.get(id))
                .filter((t): t is StoredTag => t !== undefined && t.deletedAt === undefined)
                .map((t) => ({ ':db/ident': t.ident })),
            },
          ]),
        ...Array.from(this.tagsById.values())
          .filter((t) => t.deletedAt === undefined)
          .map((t) => [
            {
              ':db/id': t.id,
              ':db/ident': t.ident,
              ':block/uuid': t.uuid,
              ':block/title': t.title,
              ':block/tags': [{ ':db/ident': BUILTIN_CLASS_IDENTS.tag }],
              ':logseq.property.class/extends': t.extendsIds
                .map((id) => this.tagsById.get(id))
                .filter((x): x is StoredTag => x !== undefined && x.deletedAt === undefined)
                .map((x) => ({ ':db/ident': x.ident })),
              ':logseq.property.class/properties': t.propertyIds
                .map((id) => this.propsById.get(id))
                .filter((x): x is StoredProperty => x !== undefined && x.deletedAt === undefined)
                .map((x) => ({ ':db/ident': x.ident })),
            },
          ]),
      ];
    }

    if (query.includes('[:find (pull ?p') && query.includes(LEGACY_ZOTERO_PROP_PREFIX)) {
      const locatorIdents: string[] = [];
      const re = /\[\?p\s+(:plugin\.property\.logseq-zoterolocal-plugin\/[^\s\]]+)\s+_\]/g;
      let m = re.exec(query);
      while (m !== null) {
        if (m[1]) {
          locatorIdents.push(m[1]);
        }
        m = re.exec(query);
      }
      const rows: unknown[] = [];
      for (const entity of this.entitiesById.values()) {
        if (!entity.isPage || !this.isActiveEntity(entity)) {
          continue;
        }
        if (!locatorIdents.some((ident) => entity.props.has(ident))) {
          continue;
        }
        const tagRefs: Array<{ ':db/id': number; ':db/ident': string }> = [];
        for (const tagIdent of entity.tagIdents) {
          const tag = this.tagsByIdent.get(tagIdent);
          if (tag && tag.deletedAt === undefined) {
            tagRefs.push({ ':db/id': tag.id, ':db/ident': tag.ident });
          }
        }
        const record: Record<string, unknown> = {
          ':db/id': entity.id,
          ':block/uuid': entity.uuid,
          ':block/title': entity.title,
          ':block/created-at': entity.createdAt,
          ':block/tags': tagRefs,
        };
        for (const [propIdent, rawVal] of entity.props) {
          if (!query.includes(propIdent)) {
            continue;
          }
          record[propIdent] = this.encodePropForPull(propIdent, rawVal, query);
        }
        rows.push([record]);
      }
      return rows;
    }

    if (query.includes('[:find (pull ?b') && query.includes('[?b :block/page ?p]')) {
      const propIdents: string[] = [];
      const re = /\[\?b\s+(:[^\s\]]+)\s+_\]/g;
      let m = re.exec(query);
      while (m !== null) {
        if (m[1] && m[1] !== ':block/page') {
          propIdents.push(m[1]);
        }
        m = re.exec(query);
      }
      const rows: unknown[] = [];
      for (const entity of this.entitiesById.values()) {
        if (entity.isPage || !this.isActiveEntity(entity)) {
          continue;
        }
        if (!propIdents.some((ident) => entity.props.has(ident))) {
          continue;
        }
        const page = this.entitiesById.get(entity.pageId);
        const record: Record<string, unknown> = {
          ':db/id': entity.id,
          ':block/uuid': entity.uuid,
          ':block/page': {
            ':db/id': entity.pageId,
            ...(page?.deletedAt !== undefined
              ? { ':logseq.property/deleted-at': page.deletedAt }
              : {}),
          },
        };
        for (const ident of propIdents) {
          if (entity.props.has(ident)) {
            record[ident] = entity.props.get(ident);
          }
        }
        rows.push([record]);
      }
      return rows;
    }

    if (
      query.includes('[:find (pull ?e') &&
      !query.includes(INTERNAL_PROPS.sourceAnchors.ident) &&
      query.includes(LEGACY_ZOTERO_PROP_PREFIX)
    ) {
      const propIdents: string[] = [];
      const re = /\[\?e\s+(:plugin\.property\.logseq-zoterolocal-plugin\/[^\s\]]+)\s+_\]/g;
      let m = re.exec(query);
      while (m !== null) {
        if (m[1]) {
          propIdents.push(m[1]);
        }
        m = re.exec(query);
      }
      const rows: unknown[] = [];
      for (const entity of this.entitiesById.values()) {
        if (!this.isActiveEntity(entity)) {
          continue;
        }
        if (!propIdents.some((ident) => entity.props.has(ident))) {
          continue;
        }
        const record = this.buildPulledEntitySourceRecord(entity);
        for (const ident of propIdents) {
          if (entity.props.has(ident)) {
            record[ident] = entity.props.get(ident);
          }
        }
        rows.push([record]);
      }
      return rows;
    }

    if (query.includes(INTERNAL_PROPS.sourceAnchors.ident)) {
      const onlyPages = query.includes(BUILTIN_CLASS_IDENTS.page);
      const rows: unknown[] = [];
      for (const entity of this.entitiesById.values()) {
        if (!this.isActiveEntity(entity)) {
          continue;
        }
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
          if (tag && tag.deletedAt === undefined) {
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
          record[bareKey] = this.encodePropForPull(propIdent, rawVal, query);
        }
        rows.push([record]);
      }
      return rows;
    }

    if (query.includes(':block/journal-day')) {
      const rows: unknown[] = [];
      for (const entity of this.entitiesById.values()) {
        if (!entity.isPage || !this.isActiveEntity(entity)) {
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
        if (!entity.isPage || !this.isActiveEntity(entity)) {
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
        checkCurrentIsDbGraph: async () => true,
        getCurrentGraph: async () => ({
          url: this.graphKey,
          name: this.graphKey,
          path: `/graphs/${this.graphKey}`,
        }),
        registerCommandPalette: () => () => undefined,
        onCurrentGraphChanged: () => () => undefined,
      },
      DB: {
        datascriptQuery: async (query: string) => this.handleDatascriptQuery(query),
      },
      Editor: {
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
        getEditingBlockContent: async () =>
          this.editingBlockUuid ? (this.entitiesByUuid.get(this.editingBlockUuid)?.title ?? null) : null,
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
            throw new Error('Editing block not found');
          }
          const pos =
            this.editingCursorPos !== null
              ? Math.max(0, Math.min(block.title.length, this.editingCursorPos))
              : block.title.length;
          block.title = `${block.title.slice(0, pos)}${text}${block.title.slice(pos)}`;
          this.editingCursorPos = pos + text.length;
        },
        getAllProperties: async () =>
          Array.from(this.propsById.values()).map((p) => ({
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
            ...(p.deletedAt !== undefined ? { ':logseq.property/deleted-at': p.deletedAt } : {}),
          })) as unknown as PageEntity[],
        getAllTags: async () =>
          Array.from(this.tagsById.values()).map((t) => ({
            id: t.id,
            uuid: t.uuid,
            ident: t.ident,
            title: t.title,
            name: t.title,
            ...(t.deletedAt !== undefined ? { ':logseq.property/deleted-at': t.deletedAt } : {}),
          })) as unknown as PageEntity[],
        getProperty: async (key: string) => {
          for (const p of this.propsById.values()) {
            if (p.key === key || p.ident === key) {
              return {
                id: p.id,
                uuid: p.uuid,
                ident: p.ident,
                title: p.title,
                ...(p.deletedAt !== undefined ? { ':logseq.property/deleted-at': p.deletedAt } : {}),
              } as unknown as PageEntity;
            }
          }
          return null;
        },
        upsertProperty: async (
          key: string,
          schema: { type?: string; cardinality?: string; hide?: boolean },
        ) => {
          await this.beforeSdkWriteGate?.('upsertProperty', key);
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
          const created = this.addProperty({
            ident,
            title: key,
            type: schema?.type ?? 'default',
            cardinality: schema?.cardinality === 'many' ? 'many' : 'one',
            hide: Boolean(schema?.hide),
          });
          return {
            id: created.id,
            uuid: created.uuid,
            ident: created.ident,
            title: created.title,
          } as unknown as PageEntity;
        },
        getTag: async (identOrName: string) => {
          const found = this.resolveTagRef(identOrName);
          return found
            ? ({
                id: found.id,
                uuid: found.uuid,
                ident: found.ident,
                title: found.title,
                ...(found.deletedAt !== undefined
                  ? { ':logseq.property/deleted-at': found.deletedAt }
                  : {}),
              } as unknown as PageEntity)
            : null;
        },
        createTag: async (name: string) => {
          await this.beforeSdkWriteGate?.('createTag', name);
          const ident = `:plugin.class.logseq-folio/${name}`;
          const created = this.addTag(ident, name);
          return {
            id: created.id,
            uuid: created.uuid,
            ident: created.ident,
            title: created.title,
          } as unknown as PageEntity;
        },
        addTagExtends: async (childUuid: string, parentUuid: string) => {
          const child = this.resolveTagRef(childUuid);
          const parent = this.resolveTagRef(parentUuid);
          if (child && parent && !child.extendsIds.includes(parent.id)) {
            child.extendsIds.push(parent.id);
          }
        },
        addTagProperty: async (tagId: number, propIdent: string) => {
          const tag = this.resolveTagRef(tagId);
          const prop = this.propsByIdent.get(propIdent);
          if (tag && prop && !tag.propertyIds.includes(prop.id)) {
            tag.propertyIds.push(prop.id);
          }
        },
        getPage: async (nameOrUuid: string) => {
          const byUuid = this.entitiesByUuid.get(nameOrUuid);
          if (byUuid && byUuid.isPage) {
            return {
              id: byUuid.id,
              uuid: byUuid.uuid,
              title: byUuid.title,
              ...(byUuid.deletedAt !== undefined
                ? { ':logseq.property/deleted-at': byUuid.deletedAt }
                : {}),
            } as unknown as PageEntity;
          }
          const lower = nameOrUuid.toLowerCase();
          for (const entity of this.entitiesById.values()) {
            if (entity.isPage && entity.title.toLowerCase() === lower) {
              return {
                id: entity.id,
                uuid: entity.uuid,
                title: entity.title,
                ...(entity.deletedAt !== undefined
                  ? { ':logseq.property/deleted-at': entity.deletedAt }
                  : {}),
              } as unknown as PageEntity;
            }
          }
          return null;
        },
        createPage: async (title: string, _props?: unknown, opts?: { customUUID?: string }) => {
          await this.beforeSdkWriteGate?.('createPage', title);
          if (opts?.customUUID && this.entitiesByUuid.has(opts.customUUID)) {
            throw new Error('Custom block UUID already exists');
          }
          const lower = title.trim().toLowerCase();
          for (const entity of this.entitiesById.values()) {
            if (entity.isPage && entity.title.trim().toLowerCase() === lower) {
              return {
                id: entity.id,
                uuid: entity.uuid,
                title: entity.title,
                ...(entity.deletedAt !== undefined
                  ? { ':logseq.property/deleted-at': entity.deletedAt }
                  : {}),
              } as unknown as PageEntity;
            }
          }
          const created = this.createPageEntity({
            title,
            ...(opts?.customUUID ? { uuid: opts.customUUID } : {}),
          });
          return {
            id: created.id,
            uuid: created.uuid,
            title: created.title,
          } as unknown as PageEntity;
        },
        createJournalPage: async (yyyyMmDd: string) => {
          const journalDay = Number(yyyyMmDd.replaceAll('-', ''));
          for (const entity of this.entitiesById.values()) {
            if (entity.isPage && this.isActiveEntity(entity) && entity.journalDay === journalDay) {
              return {
                id: entity.id,
                uuid: entity.uuid,
                title: entity.title,
              } as unknown as PageEntity;
            }
          }
          const created = this.createPageEntity({ title: yyyyMmDd });
          created.journalDay = journalDay;
          return { id: created.id, uuid: created.uuid, title: yyyyMmDd } as unknown as PageEntity;
        },
        insertBlock: async (
          parentUuid: string,
          content: string,
          opts?: { customUUID?: string; sibling?: boolean; before?: boolean },
        ) => {
          await this.beforeSdkWriteGate?.('insertBlock', parentUuid);
          if (opts?.customUUID && this.entitiesByUuid.has(opts.customUUID)) {
            throw new Error('Custom block UUID already exists');
          }
          const parent = this.entitiesByUuid.get(parentUuid);
          if (!parent) {
            throw new Error(`insertBlock: parent ${parentUuid} not found`);
          }
          const id = this.nextId++;
          const uuid = opts?.customUUID ?? this.makeUuid(id);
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
            refIds: new Set(),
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
          const rootParent = this.entitiesByUuid.get(parentUuid);
          if (!rootParent) {
            throw new Error(`insertBatchBlock: parent ${parentUuid} not found`);
          }
          const list = Array.isArray(batch) ? batch : [batch];
          const flat: BlockEntity[] = [];
          const visit = (parent: StoredEntity, items: IBatchBlock[]): void => {
            for (const item of items) {
              const block = this.addChildBlock(parent.uuid, item.content);
              flat.push({ id: block.id, uuid: block.uuid, title: block.title } as unknown as BlockEntity);
              if (item.children && item.children.length > 0) {
                visit(block, item.children);
              }
            }
          };
          visit(rootParent, list);
          return flat;
        },
        updateBlock: async (target: string | number, title: string) => {
          await this.beforeSdkWriteGate?.('updateBlock', target);
          if (this.failOnWritePredicate?.('updateBlock', target)) {
            throw new Error(`Injected updateBlock failure on ${String(target)}`);
          }
          if (typeof target === 'number') {
            const prop = this.propsById.get(target);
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
            throw new Error(`updateBlock: target ${String(target)} not found`);
          }
          entity.title = title;
        },
        upsertBlockProperty: async (
          target: string | number,
          key: string,
          value: unknown,
          opts?: unknown,
        ) => {
          await this.beforeSdkWriteGate?.('upsertBlockProperty', target, key);
          if (this.failOnWritePredicate?.('upsertBlockProperty', target, key)) {
            throw new Error(`Injected upsertBlockProperty failure on ${String(target)} ${key}`);
          }
          this.upsertBlockPropCalls.push({ target, key, value, opts });
          if (typeof target === 'number') {
            if (key === ':logseq.property/hide-empty-value') {
              const prop = this.propsById.get(target);
              if (prop) {
                prop.hideEmptyValue = Boolean(value);
                return;
              }
            }
            if (key === ':logseq.property.class/properties') {
              const tag = this.tagsById.get(target);
              if (tag && Array.isArray(value)) {
                tag.propertyIds = (value as number[]).filter((id) => typeof id === 'number');
                return;
              }
            }
            if (key === ':logseq.property.class/extends') {
              const tag = this.tagsById.get(target);
              if (tag && Array.isArray(value)) {
                tag.extendsIds = (value as number[]).filter((id) => typeof id === 'number');
                return;
              }
            }
            if (key === ':logseq.property/classes') {
              const prop = this.propsById.get(target);
              if (prop && Array.isArray(value)) {
                prop.classIds = (value as number[]).filter((id) => typeof id === 'number');
                return;
              }
            }
          }
          const entity =
            typeof target === 'number'
              ? this.entitiesById.get(target)
              : this.entitiesByUuid.get(target);
          if (!entity) {
            throw new Error(`upsertBlockProperty: target ${String(target)} not found`);
          }
          entity.props.set(key, value);
        },
        removeBlockProperty: async (target: string | number, key: string) => {
          await this.beforeSdkWriteGate?.('removeBlockProperty', target, key);
          if (this.failOnWritePredicate?.('removeBlockProperty', target, key)) {
            throw new Error(`Injected removeBlockProperty failure on ${String(target)} ${key}`);
          }
          const entity =
            typeof target === 'number'
              ? this.entitiesById.get(target)
              : this.entitiesByUuid.get(target);
          if (!entity) {
            throw new Error(`removeBlockProperty: target ${String(target)} not found`);
          }
          entity.props.delete(key);
        },
        addBlockTag: async (targetUuid: string, tagId: string | number) => {
          await this.beforeSdkWriteGate?.('addBlockTag', targetUuid, String(tagId));
          const entity = this.entitiesByUuid.get(targetUuid);
          const tag = this.resolveTagRef(tagId);
          if (!entity || !tag) {
            throw new Error(`addBlockTag: target=${targetUuid} tag=${String(tagId)} not found`);
          }
          entity.tagIdents.add(tag.ident);
        },
        removeBlockTag: async (targetUuid: string, tagId: string | number) => {
          await this.beforeSdkWriteGate?.('removeBlockTag', targetUuid, String(tagId));
          if (this.failOnWritePredicate?.('removeBlockTag', targetUuid, String(tagId))) {
            throw new Error(`Injected removeBlockTag failure on ${targetUuid}`);
          }
          const entity = this.entitiesByUuid.get(targetUuid);
          const tag = this.resolveTagRef(tagId);
          if (!entity) {
            throw new Error(`removeBlockTag: target=${targetUuid} not found`);
          }
          if (tag) {
            entity.tagIdents.delete(tag.ident);
          } else if (typeof tagId === 'string') {
            entity.tagIdents.delete(tagId);
          }
        },
        deletePage: async (uuidOrName: string) => {
          await this.beforeSdkWriteGate?.('deletePage', uuidOrName);
          if (this.failDeleteUuids.has(uuidOrName)) {
            throw new Error(`Injected deletePage failure for ${uuidOrName}`);
          }
          for (const [id, prop] of this.propsById.entries()) {
            if (prop.uuid === uuidOrName || prop.ident === uuidOrName) {
              this.propsById.delete(id);
              this.propsByIdent.delete(prop.ident);
              for (const entity of this.entitiesById.values()) {
                entity.props.delete(prop.ident);
              }
              return;
            }
          }
          for (const [id, tag] of this.tagsById.entries()) {
            if (tag.uuid === uuidOrName || tag.ident === uuidOrName) {
              this.tagsById.delete(id);
              this.tagsByIdent.delete(tag.ident);
              for (const entity of this.entitiesById.values()) {
                entity.tagIdents.delete(tag.ident);
              }
              return;
            }
          }
          const entity = this.entitiesByUuid.get(uuidOrName);
          if (entity) {
            this.entitiesByUuid.delete(entity.uuid);
            this.entitiesById.delete(entity.id);
          }
        },
      },
    } as unknown as ILSPluginUser;
  }
}

class MockReadwiseServer implements Pick<ReaderHttpClient, 'verifyAuth' | 'listPage'> {
  readonly items = new Map<string, RawReaderItem>();
  readonly validToken: string;
  beforeListGate?: () => Promise<void>;

  constructor(validToken = 'rw-matrix-token') {
    this.validToken = validToken;
  }

  upsert(item: RawReaderItem): void {
    this.items.set(String(item.id), item);
  }

  verifyAuth(token: string): Effect.Effect<boolean, SourceError> {
    return token.trim() === this.validToken
      ? Effect.succeed(true)
      : Effect.fail(makeReadwiseAuthError('Unauthorized'));
  }

  listPage(
    token: string,
    params: ReaderListParams = {},
  ): Effect.Effect<ReaderListPageResponse, SourceError> {
    return Effect.suspend(() => {
      if (token.trim() !== this.validToken) {
        return Effect.fail(makeReadwiseAuthError('Unauthorized'));
      }
      const gateEffect = this.beforeListGate
        ? awaitInterruptible(this.beforeListGate())
        : Effect.void;
      return Effect.map(gateEffect, () => {
        if (params.id) {
          const found = this.items.get(params.id);
          return {
            count: found ? 1 : 0,
            nextPageCursor: null,
            results: found ? [found] : [],
          };
        }
        let results = Array.from(this.items.values());
        if (params.location) {
          results = results.filter(
            (item) =>
              item.category !== 'highlight' &&
              item.category !== 'note' &&
              item.location === params.location,
          );
        }
        if (params.category) {
          results = results.filter((item) => item.category === params.category);
        }
        if (params.updatedAfter) {
          const threshold = Date.parse(params.updatedAfter);
          results = results.filter((item) => {
            const ts = item.updated_at ?? item.saved_at ?? item.created_at;
            return typeof ts === 'string' && Date.parse(ts) >= threshold;
          });
        }
        return { count: results.length, nextPageCursor: null, results };
      });
    });
  }
}

class MockZoteroServer {
  readonly apiKey: string;
  readonly userId: string;
  readonly username: string;
  libraryVersion = 10;
  revokedStatus: 401 | 403 | null = null;
  rateLimitAll = false;
  beforeRequestGate?: (req: HttpRequest, url: URL) => Promise<void>;
  readonly collections = new Map<string, RawZoteroCollection>();
  readonly items = new Map<
    string,
    { readonly key: string; readonly version: number; readonly raw: RawZoteroItem }
  >();
  readonly requests: Array<{ readonly pathname: string; readonly status: number }> = [];

  constructor(options?: { readonly apiKey?: string; readonly userId?: string }) {
    this.apiKey = options?.apiKey ?? 'zotero-matrix-key';
    this.userId = options?.userId ?? '12345';
    this.username = 'matrix-user';
  }

  upsertCollection(spec: {
    readonly key: string;
    readonly name: string;
    readonly parentCollection?: string | false;
  }): void {
    this.libraryVersion += 1;
    this.collections.set(spec.key, {
      key: spec.key,
      version: this.libraryVersion,
      data: {
        key: spec.key,
        version: this.libraryVersion,
        name: spec.name,
        parentCollection: spec.parentCollection ?? false,
      },
    });
  }

  upsertItem(
    data: Record<string, unknown> & { readonly key: string; readonly itemType: string },
    options?: { readonly meta?: Record<string, unknown>; readonly version?: number },
  ): void {
    const version = options?.version ?? ++this.libraryVersion;
    this.libraryVersion = Math.max(this.libraryVersion, version);
    this.items.set(data.key, {
      key: data.key,
      version,
      raw: {
        key: data.key,
        version,
        ...(options?.meta ? { meta: options.meta } : {}),
        data: {
          ...data,
          version,
        },
      },
    });
  }

  private respond(
    pathname: string,
    status: number,
    headers: Record<string, string>,
    bodyText: string,
  ): HttpResponse {
    this.requests.push({ pathname, status });
    return { status, headers, bodyText };
  }

  readonly transport: HttpTransportShape = {
    request: (req: HttpRequest) =>
      Effect.suspend(() => {
        const url = new URL(req.url);
        const gateEffect = this.beforeRequestGate
          ? awaitInterruptible(this.beforeRequestGate(req, url))
          : Effect.void;
        return Effect.map(gateEffect, () => {
          const keyHeader = Object.entries(req.headers).find(
            ([k]) => k.toLowerCase() === 'zotero-api-key',
          )?.[1];
          if (!keyHeader || keyHeader.trim() !== this.apiKey) {
            return this.respond(url.pathname, 403, {}, 'Invalid key');
          }
          if (this.revokedStatus !== null) {
            return this.respond(url.pathname, this.revokedStatus, {}, 'Auth revoked');
          }
          if (this.rateLimitAll && url.pathname !== '/keys/current') {
            return this.respond(url.pathname, 429, { 'Retry-After': '0' }, 'Rate limit');
          }

          const versionHeader = String(this.libraryVersion);
          if (url.pathname === '/keys/current') {
            return this.respond(
              url.pathname,
              200,
              { 'last-modified-version': versionHeader },
              JSON.stringify({
                userID: Number(this.userId),
                username: this.username,
                access: { user: { library: true, notes: true } },
              }),
            );
          }

          const prefix = `/users/${this.userId}`;
          if (!url.pathname.startsWith(`${prefix}/`)) {
            return this.respond(url.pathname, 403, {}, 'Wrong user');
          }
          const subPath = url.pathname.slice(prefix.length);

          if (subPath === '/collections') {
            const list = Array.from(this.collections.values());
            return this.respond(
              url.pathname,
              200,
              { 'last-modified-version': versionHeader, 'total-results': String(list.length) },
              JSON.stringify(list),
            );
          }

          if (subPath === '/deleted') {
            return this.respond(
              url.pathname,
              200,
              { 'last-modified-version': versionHeader },
              JSON.stringify({ collections: [], items: [], searches: [], tags: [], settings: [] }),
            );
          }

          if (subPath === '/items/top' || subPath === '/items') {
            const includeTrashed = url.searchParams.get('includeTrashed') === '1';
            const itemKeyParam = url.searchParams.get('itemKey');
            const sinceRaw = url.searchParams.get('since');
            const since = sinceRaw && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : null;
            let list = Array.from(this.items.values());
            if (subPath === '/items/top') {
              list = list.filter((entry) => {
                const data = entry.raw.data as Record<string, unknown> | undefined;
                return !(typeof data?.parentItem === 'string' && data.parentItem.length > 0);
              });
            }
            if (itemKeyParam) {
              const keys = new Set(itemKeyParam.split(',').map((k) => k.trim()));
              list = list.filter((entry) => keys.has(entry.key));
            }
            if (!includeTrashed) {
              list = list.filter((entry) => {
                const data = entry.raw.data as Record<string, unknown> | undefined;
                return data?.deleted !== 1 && data?.deleted !== true;
              });
            }
            if (since !== null) {
              list = list.filter((entry) => entry.version > since);
            }
            return this.respond(
              url.pathname,
              200,
              { 'last-modified-version': versionHeader, 'total-results': String(list.length) },
              JSON.stringify(list.map((entry) => entry.raw)),
            );
          }

          const childrenMatch = /^\/items\/([^/]+)\/children$/.exec(subPath);
          if (childrenMatch) {
            const parentKey = decodeURIComponent(childrenMatch[1]!);
            if (!this.items.has(parentKey)) {
              return this.respond(url.pathname, 404, { 'last-modified-version': versionHeader }, '');
            }
            const children = Array.from(this.items.values())
              .filter((entry) => {
                const data = entry.raw.data as Record<string, unknown> | undefined;
                return data?.parentItem === parentKey && data?.deleted !== 1;
              })
              .map((entry) => entry.raw);
            return this.respond(
              url.pathname,
              200,
              { 'last-modified-version': versionHeader, 'total-results': String(children.length) },
              JSON.stringify(children),
            );
          }

          const singleMatch = /^\/items\/([^/]+)$/.exec(subPath);
          if (singleMatch) {
            const key = decodeURIComponent(singleMatch[1]!);
            const found = this.items.get(key);
            if (!found) {
              return this.respond(url.pathname, 404, { 'last-modified-version': versionHeader }, '');
            }
            return this.respond(
              url.pathname,
              200,
              { 'last-modified-version': versionHeader },
              JSON.stringify(found.raw),
            );
          }

          return this.respond(url.pathname, 404, {}, 'Not Found');
        });
      }),
  };
}

interface MatrixHarness {
  readonly db: InMemoryMatrixDb;
  readonly readwise: MockReadwiseServer;
  readonly zotero: MockZoteroServer;
  readonly controller: FolioController;
  readonly getLocalSettings: () => LocalPluginSettingsV2;
}

async function createMatrixHarness(options?: {
  readonly graphKey?: string;
  readonly connectReadwise?: boolean;
  readonly connectZotero?: boolean;
  readonly beforeInit?: (db: InMemoryMatrixDb) => void;
  readonly customizeConfig?: (base: GraphSharedConfigV3, db: InMemoryMatrixDb) => GraphSharedConfigV3;
}): Promise<MatrixHarness> {
  const db = new InMemoryMatrixDb(options?.graphKey ?? 'matrix-graph');
  options?.beforeInit?.(db);

  const readwise = new MockReadwiseServer();
  const zotero = new MockZoteroServer();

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

  const rwCatalog = createReadwiseCatalogDriver(readwise, catalogStorage);
  const rwAdapter = createReadwiseSourceAdapter(readwise, { catalog: rwCatalog });

  const zoteroClient = new ZoteroHttpClient({
    transport: zotero.transport,
    maxRetries: 1,
    baseBackoffMs: 1,
    maxBackoffMs: 2,
  });
  const zoteroCatalog = createZoteroCatalogDriver(zoteroClient, catalogStorage);
  const zoteroAdapter = createZoteroSourceAdapter(zoteroClient, { catalog: zoteroCatalog });

  const sourceRegistry = createSourceRegistry([rwAdapter, zoteroAdapter]);

  let storedSettings: LocalPluginSettingsV2 = { version: 2, byConfigPageUuid: {} };
  const settingsAdapter: LocalSettingsAdapter = {
    read: () => storedSettings,
    write: async (next) => {
      storedSettings = next;
    },
  };

  let nowMs = Date.parse('2026-12-31T10:00:00.000Z');
  const controller = createPluginController({
    sdk: db.createSdk(),
    sourceRegistry,
    catalogStorageShape: catalogStorage,
    settingsAdapter,
    now: () => {
      nowMs += 10;
      return nowMs;
    },
  });

  await controller.boot();
  const baseConfig = createDefaultGraphConfig('2026-12-31T10:00:00.000Z');
  const initConfig = options?.customizeConfig ? options.customizeConfig(baseConfig, db) : baseConfig;
  const initRes = await controller.initializeSchema(initConfig);
  expect(initRes.ok).toBe(true);

  if (options?.connectReadwise ?? true) {
    const rwInitRes = await controller.initializeSourceSchema('readwise-reader');
    expect(rwInitRes.ok).toBe(true);
    const rwRes = await controller.enableSource('readwise-reader', {
      token: readwise.validToken,
      pollIntervalMinutes: 30,
    });
    expect(rwRes.ok).toBe(true);
  }
  if (options?.connectZotero ?? true) {
    const zInitRes = await controller.initializeSourceSchema('zotero');
    expect(zInitRes.ok).toBe(true);
    const zRes = await controller.enableSource('zotero', {
      token: zotero.apiKey,
      pollIntervalMinutes: 30,
    });
    expect(zRes.ok).toBe(true);
  }

  return {
    db,
    readwise,
    zotero,
    controller,
    getLocalSettings: () => storedSettings,
  };
}

describe('Zotero Local migration, multi-value merge, Recycle Bin, WriteLane & legacy schema E2E matrix', () => {
  describe('a) Multi-value 3-way merged incremental sync across Readwise & Zotero', () => {
    it('writes sync-baseline on first-create, merges cold-start manual values, handles remote add/remove, restores local manual deletions on fingerprint match, preserves manual values on remote-empty, keeps single-value overwrite, isolates multi-source removals, and lazily creates sync-baseline', async () => {
      const topicIdent = ':user.property/topic';
      const harness = await createMatrixHarness({
        beforeInit: (db) => {
          db.addProperty({
            ident: topicIdent,
            title: 'Topic',
            type: 'node',
            cardinality: 'many',
          });
        },
        customizeConfig: (base) => ({
          ...base,
          bindings: {
            ...base.bindings,
            props: {
              ...base.bindings.props,
              readwiseTags: {
                enabled: true,
                target: { mode: 'existing', ident: topicIdent },
              },
              zoteroTags: {
                enabled: true,
                target: { mode: 'existing', ident: topicIdent },
              },
            },
          },
        }),
      });

      const { db, readwise, zotero, controller } = harness;

      readwise.upsert({
        id: 'rw_mv_1',
        parent_id: null,
        category: 'article',
        location: 'later',
        title: 'Multi-Value Sync Study',
        author: 'Jane Author',
        site_name: 'Initial Press',
        notes: 'Doc note for admission',
        tags: {
          alpha: { name: 'Alpha' },
          beta: { name: 'Beta' },
        },
        updated_at: '2026-12-31T10:00:00.000Z',
      });
      readwise.upsert({
        id: 'rw_mv_empty_only',
        parent_id: null,
        category: 'article',
        location: 'later',
        title: 'Remote Empty Removes Property',
        author: 'Solo Author',
        notes: 'Doc note',
        tags: {
          ephemeral: { name: 'Ephemeral' },
        },
        updated_at: '2026-12-31T10:00:00.000Z',
      });

      zotero.upsertCollection({ key: 'COL1', name: 'Research' });
      zotero.upsertItem({
        key: 'ZMV00001',
        itemType: 'journalArticle',
        title: 'Zotero First Create Paper',
        creators: [{ creatorType: 'author', firstName: 'Alan', lastName: 'Turing' }],
        publicationTitle: 'Journal One',
        tags: [{ tag: 'ZAlpha', type: 0 }],
        collections: ['COL1'],
        dateAdded: '2026-12-30T00:00:00Z',
        dateModified: '2026-12-31T10:00:00Z',
      });
      zotero.upsertItem({
        key: 'ZMVN0001',
        itemType: 'note',
        parentItem: 'ZMV00001',
        note: '<p>Admit Zotero item</p>',
        dateAdded: '2026-12-30T00:01:00Z',
        dateModified: '2026-12-31T10:00:00Z',
      });

      const firstRw = await controller.triggerSync('readwise-reader', 'manual');
      expect(firstRw?.kind).toBe('completed');
      const firstZ = await controller.triggerSync('zotero', 'manual');
      expect(firstZ?.kind).toBe('completed');

      const rwPage = db.findActiveByAnchor(makeAnchorKey('readwise-reader', 'doc', 'rw_mv_1'))[0]!;
      const emptyOnlyPage = db.findActiveByAnchor(
        makeAnchorKey('readwise-reader', 'doc', 'rw_mv_empty_only'),
      )[0]!;
      const zPage = db.findActiveByAnchor(makeAnchorKey('zotero', 'doc', 'ZMV00001'))[0]!;

      expect(db.getNodePropTitles(rwPage, topicIdent)).toEqual(['Alpha', 'Beta']);
      const rwBaseline1 = parseSyncBaseline(rwPage.props.get(INTERNAL_PROPS.syncBaseline.ident));
      expect(rwBaseline1?.sources['readwise-reader']?.[topicIdent]).toHaveLength(2);

      expect(db.getNodePropTitles(zPage, topicIdent)).toEqual(['ZAlpha']);
      const zBaseline1 = parseSyncBaseline(zPage.props.get(INTERNAL_PROPS.syncBaseline.ident));
      expect(zBaseline1?.sources.zotero?.[topicIdent]).toHaveLength(1);
      expect(
        zBaseline1?.sources.zotero?.[DEFAULT_PROP_TARGETS.collections.ident],
      ).toHaveLength(1);

      const manualTopic = db.createPageEntity({ title: 'ManualTopic' });
      const alphaEntity = db.findActivePagesByTitle('Alpha')[0]!;
      const betaEntity = db.findActivePagesByTitle('Beta')[0]!;

      rwPage.props.delete(INTERNAL_PROPS.syncBaseline.ident);
      rwPage.props.set(topicIdent, [manualTopic.id, alphaEntity.id]);

      const coldStartSync = await controller.triggerSync('readwise-reader', 'manual');
      expect(coldStartSync?.kind).toBe('completed');
      expect(db.getNodePropTitles(rwPage, topicIdent)).toEqual(['ManualTopic', 'Alpha', 'Beta']);
      const coldBaseline = parseSyncBaseline(rwPage.props.get(INTERNAL_PROPS.syncBaseline.ident));
      expect(coldBaseline?.sources['readwise-reader']?.[topicIdent]).toEqual(
        [alphaEntity.uuid.toLowerCase(), betaEntity.uuid.toLowerCase()].sort(),
      );

      rwPage.props.set(DEFAULT_PROP_TARGETS.publication.ident, 'Local Publication Edit');
      readwise.upsert({
        id: 'rw_mv_1',
        parent_id: null,
        category: 'article',
        location: 'later',
        title: 'Multi-Value Sync Study',
        author: 'Jane Author',
        site_name: 'Updated Press',
        notes: 'Doc note for admission',
        tags: {
          beta: { name: 'Beta' },
          gamma: { name: 'Gamma' },
        },
        updated_at: '2026-12-31T10:10:00.000Z',
      });

      const addRemoveSync = await controller.triggerSync('readwise-reader', 'manual');
      expect(addRemoveSync?.kind).toBe('completed');
      expect(db.getNodePropTitles(rwPage, topicIdent)).toEqual(['ManualTopic', 'Beta', 'Gamma']);
      expect(rwPage.props.get(DEFAULT_PROP_TARGETS.publication.ident)).toBe('Updated Press');

      rwPage.props.set(topicIdent, [manualTopic.id]);
      const fpBeforeRestore = rwPage.props.get(INTERNAL_PROPS.syncFingerprint.ident);
      const restoreSync = await controller.triggerSync('readwise-reader', 'manual');
      expect(restoreSync?.kind).toBe('completed');
      expect(db.getNodePropTitles(rwPage, topicIdent)).toEqual(['ManualTopic', 'Beta', 'Gamma']);
      expect(rwPage.props.get(INTERNAL_PROPS.syncFingerprint.ident)).toBe(fpBeforeRestore);

      readwise.upsert({
        id: 'rw_mv_1',
        parent_id: null,
        category: 'article',
        location: 'later',
        title: 'Multi-Value Sync Study',
        author: 'Jane Author',
        site_name: 'Updated Press',
        notes: 'Doc note for admission',
        tags: {},
        updated_at: '2026-12-31T10:20:00.000Z',
      });
      readwise.upsert({
        id: 'rw_mv_empty_only',
        parent_id: null,
        category: 'article',
        location: 'later',
        title: 'Remote Empty Removes Property',
        author: 'Solo Author',
        notes: 'Doc note',
        tags: {},
        updated_at: '2026-12-31T10:20:00.000Z',
      });

      const remoteEmptySync = await controller.triggerSync('readwise-reader', 'manual');
      expect(remoteEmptySync?.kind).toBe('completed');
      expect(db.getNodePropTitles(rwPage, topicIdent)).toEqual(['ManualTopic']);
      expect(
        parseSyncBaseline(rwPage.props.get(INTERNAL_PROPS.syncBaseline.ident))?.sources[
          'readwise-reader'
        ]?.[topicIdent],
      ).toBeUndefined();
      expect(emptyOnlyPage.props.has(topicIdent)).toBe(false);

      const sharedTopicPage = db.createPageEntity({ title: 'SharedAcrossSources' });
      const dualAnchorPage = db.createPageEntity({
        title: 'Dual Source Reference',
        tagIdents: [TAG_SPECS.reference.defaultIdent],
        props: {
          [INTERNAL_PROPS.sourceAnchors.ident]: [
            makeAnchorKey('readwise-reader', 'doc', 'rw_dual_1'),
            makeAnchorKey('zotero', 'doc', 'ZDUAL001'),
          ],
          [topicIdent]: [manualTopic.id, sharedTopicPage.id],
          [INTERNAL_PROPS.syncBaseline.ident]: JSON.stringify({
            v: 1,
            sources: {
              'readwise-reader': {
                [topicIdent]: [sharedTopicPage.uuid.toLowerCase()],
              },
              zotero: {
                [topicIdent]: [sharedTopicPage.uuid.toLowerCase()],
              },
            },
          }),
        },
      });
      readwise.upsert({
        id: 'rw_dual_1',
        parent_id: null,
        category: 'article',
        location: 'later',
        title: 'Dual Source Reference',
        notes: 'Dual note',
        tags: {},
        updated_at: '2026-12-31T10:30:00.000Z',
      });
      zotero.upsertItem({
        key: 'ZDUAL001',
        itemType: 'journalArticle',
        title: 'Dual Source Reference',
        tags: [{ tag: 'SharedAcrossSources', type: 0 }],
        collections: [],
        dateAdded: '2026-12-30T00:00:00Z',
        dateModified: '2026-12-31T10:30:00Z',
      });
      zotero.upsertItem({
        key: 'ZDUALN01',
        itemType: 'note',
        parentItem: 'ZDUAL001',
        note: '<p>Dual zotero note</p>',
        dateAdded: '2026-12-30T00:01:00Z',
        dateModified: '2026-12-31T10:30:00Z',
      });

      const rwRemovesDual = await controller.triggerSync('readwise-reader', 'manual');
      expect(rwRemovesDual?.kind).toBe('completed');
      expect(db.getNodePropTitles(dualAnchorPage, topicIdent)).toEqual([
        'ManualTopic',
        'SharedAcrossSources',
      ]);
      const baselineAfterRwDrop = parseSyncBaseline(
        dualAnchorPage.props.get(INTERNAL_PROPS.syncBaseline.ident),
      );
      expect(baselineAfterRwDrop?.sources['readwise-reader']?.[topicIdent]).toBeUndefined();
      expect(baselineAfterRwDrop?.sources.zotero?.[topicIdent]).toEqual([
        sharedTopicPage.uuid.toLowerCase(),
      ]);

      zotero.upsertItem({
        key: 'ZDUAL001',
        itemType: 'journalArticle',
        title: 'Dual Source Reference',
        tags: [],
        collections: [],
        dateAdded: '2026-12-30T00:00:00Z',
        dateModified: '2026-12-31T10:40:00Z',
      });
      const zRemovesDual = await controller.triggerSync('zotero', 'manual');
      expect(zRemovesDual?.kind).toBe('completed');
      expect(db.getNodePropTitles(dualAnchorPage, topicIdent)).toEqual(['ManualTopic']);

      const baselineProp = db.propsByIdent.get(INTERNAL_PROPS.syncBaseline.ident)!;
      db.propsByIdent.delete(INTERNAL_PROPS.syncBaseline.ident);
      db.propsById.delete(baselineProp.id);
      db.upsertPropertyKeys.length = 0;

      const lazyUpgradeSync = await controller.triggerSync('readwise-reader', 'manual');
      expect(lazyUpgradeSync?.kind).toBe('completed');
      expect(db.propsByIdent.has(INTERNAL_PROPS.syncBaseline.ident)).toBe(true);
      expect(db.upsertPropertyKeys).toEqual([INTERNAL_PROPS.syncBaseline.key]);

      db.upsertPropertyKeys.length = 0;
      const steadySync = await controller.triggerSync('readwise-reader', 'manual');
      expect(steadySync?.kind).toBe('completed');
      expect(db.upsertPropertyKeys).toEqual([]);

      await controller.dispose();
    });
  });

  describe('b) Active-graph Recycle Bin boundary', () => {
    it('ignores soft-deleted pages and child blocks during sync, duplicate conflict detection, candidate scan, and legacy schema audit, and recreates soft-deleted #Reference pages without customUUID or recycled :block/name collisions', async () => {
      const harness = await createMatrixHarness({
        beforeInit: (db) => {
          db.seedLegacyZoteroPluginSchema();
        },
      });
      const { db, readwise, zotero, controller } = harness;

      readwise.upsert({
        id: 'rw_rec_1',
        parent_id: null,
        category: 'article',
        location: 'later',
        title: 'Recycled Paper Study',
        author: 'Ada Lovelace',
        notes: 'Initial note',
        updated_at: '2026-12-31T10:00:00.000Z',
      });
      readwise.upsert({
        id: 'hl_rec_1',
        parent_id: 'rw_rec_1',
        category: 'highlight',
        content: 'Recycle bin collision test highlight',
        notes: '',
        location_offset: 10,
        created_at: '2026-12-31T09:50:00.000Z',
        updated_at: '2026-12-31T10:00:00.000Z',
      });
      readwise.upsert({
        id: 'rw_dup_test',
        parent_id: null,
        category: 'article',
        location: 'later',
        title: 'Active Duplicate Check',
        notes: 'Active doc note',
        updated_at: '2026-12-31T10:00:00.000Z',
      });

      const sync1 = await controller.triggerSync('readwise-reader', 'manual');
      expect(sync1?.kind).toBe('completed');

      const originalRecPage = db.findActiveByAnchor(
        makeAnchorKey('readwise-reader', 'doc', 'rw_rec_1'),
      )[0]!;
      const originalHlBlock = db.findActiveByAnchor(
        makeAnchorKey('readwise-reader', 'highlight', 'hl_rec_1'),
      )[0]!;
      db.softDeletePage(originalRecPage.uuid);

      const recycledDupPage = db.createPageEntity({
        title: 'Soft Deleted Duplicate Copy',
        tagIdents: [TAG_SPECS.reference.defaultIdent],
        props: {
          [INTERNAL_PROPS.sourceAnchors.ident]: [
            makeAnchorKey('readwise-reader', 'doc', 'rw_dup_test'),
          ],
        },
        deletedAt: 1767225600000,
      });
      db.addChildBlock(recycledDupPage.uuid, 'Soft deleted duplicate child', {
        props: {
          [INTERNAL_PROPS.containerRole.ident]: 'highlights',
        },
      });

      const recycledOnlyPropIdent = `${LEGACY_ZOTERO_PROP_PREFIX}recycled-only-prop`;
      const recycledOnlyTagIdent = `${LEGACY_ZOTERO_TAG_PREFIX}RecycledOnlyTag`;
      db.addProperty({
        ident: recycledOnlyPropIdent,
        title: 'recycled-only-prop',
        type: 'default',
        cardinality: 'one',
      });
      db.addTag(recycledOnlyTagIdent, 'RecycledOnlyTag');

      const activeLegacyPage = db.createPageEntity({
        title: 'Active Legacy Candidate',
        tagIdents: [`${LEGACY_ZOTERO_TAG_PREFIX}Zotero`],
        props: {
          [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'RECMIG01',
        },
      });
      const recycledLegacyPage = db.createPageEntity({
        title: 'Recycled Legacy Candidate',
        tagIdents: [`${LEGACY_ZOTERO_TAG_PREFIX}Zotero`, recycledOnlyTagIdent],
        props: {
          [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'RECMIG01',
          [recycledOnlyPropIdent]: 'recycledCite',
        },
        deletedAt: 1767225600000,
      });
      db.addChildBlock(recycledLegacyPage.uuid, 'Recycled legacy attachment block', {
        props: {
          [`${LEGACY_ZOTERO_PROP_PREFIX}zotero-attachment-key`]: 'RECATT01',
        },
      });

      zotero.upsertItem({
        key: 'RECMIG01',
        itemType: 'journalArticle',
        title: 'Active Legacy Paper',
        dateAdded: '2026-12-30T00:00:00Z',
        dateModified: '2026-12-31T10:00:00Z',
      });

      const prescan = await controller.prescanZoteroLocalMigration();
      expect(prescan.ok).toBe(true);
      if (prescan.ok) {
        expect(prescan.result.totalCandidatePages).toBe(1);
        expect(prescan.result.runnableCount).toBe(1);
        expect(prescan.result.preflightFailureCount).toBe(0);
      }

      const audit = await controller.auditLegacyZoteroSchema();
      expect(audit.ok).toBe(true);
      if (audit.ok) {
        const safeIdents = audit.result.safeToDelete.map((i) => i.ident);
        expect(safeIdents).toContain(recycledOnlyPropIdent);
        expect(safeIdents).toContain(recycledOnlyTagIdent);
        expect(safeIdents).toContain(`${LEGACY_ZOTERO_PROP_PREFIX}zotero-attachment-key`);
        expect(audit.result.inUse.map((i) => i.ident)).toContain(
          LEGACY_LOCATOR_PROP_IDENTS.zoteroCode,
        );
      }
      expect(activeLegacyPage.uuid).toBeTruthy();

      readwise.upsert({
        id: 'rw_rec_1',
        parent_id: null,
        category: 'article',
        location: 'later',
        title: 'Recycled Paper Study',
        author: 'Ada Lovelace',
        notes: 'Recreated note',
        updated_at: '2026-12-31T10:15:00.000Z',
      });
      readwise.upsert({
        id: 'hl_rec_1',
        parent_id: 'rw_rec_1',
        category: 'highlight',
        content: 'Recycle bin collision test highlight',
        notes: '',
        location_offset: 10,
        created_at: '2026-12-31T09:50:00.000Z',
        updated_at: '2026-12-31T10:15:00.000Z',
      });
      readwise.upsert({
        id: 'rw_dup_test',
        parent_id: null,
        category: 'article',
        location: 'later',
        title: 'Active Duplicate Check',
        notes: 'Active doc note revised',
        updated_at: '2026-12-31T10:15:00.000Z',
      });

      const sync2 = await controller.triggerSync('readwise-reader', 'manual');
      expect(sync2?.kind).toBe('completed');
      if (sync2?.kind === 'completed') {
        expect(sync2.report.status).toBe('success');
        expect(sync2.report.duplicateConflicts ?? []).toHaveLength(0);
        expect(sync2.report.docErrors).toHaveLength(0);
      }

      const recreatedPages = db.findActiveByAnchor(
        makeAnchorKey('readwise-reader', 'doc', 'rw_rec_1'),
      );
      expect(recreatedPages).toHaveLength(1);
      const recreatedPage = recreatedPages[0]!;
      expect(recreatedPage.uuid).not.toBe(originalRecPage.uuid);
      expect(recreatedPage.title.toLowerCase()).not.toBe(originalRecPage.title.toLowerCase());
      expect(recreatedPage.title).toContain('Recycled Paper Study');
      expect(originalRecPage.deletedAt).toBeDefined();

      const recreatedHl = db.findActiveByAnchor(
        makeAnchorKey('readwise-reader', 'highlight', 'hl_rec_1'),
      )[0]!;
      expect(recreatedHl.uuid).not.toBe(originalHlBlock.uuid);
      expect(recreatedHl.pageId).toBe(recreatedPage.id);

      await controller.dispose();
    });
  });

  describe('c) Global single main-operation exclusivity (WriteLane)', () => {
    it('defers background and manual Sync during migration, legacy_schema_cleanup, and schema_save and auto-resumes afterward', async () => {
      const harness = await createMatrixHarness({
        beforeInit: (db) => {
          db.seedLegacyZoteroPluginSchema();
        },
      });
      const { db, readwise, zotero, controller } = harness;

      readwise.upsert({
        id: 'rw_wl_1',
        parent_id: null,
        category: 'article',
        location: 'later',
        title: 'WriteLane Readwise Doc',
        notes: 'Sync note',
        updated_at: '2026-12-31T10:00:00.000Z',
      });
      zotero.upsertItem({
        key: 'WLMIG001',
        itemType: 'journalArticle',
        title: 'WriteLane Migration Paper',
        dateAdded: '2026-12-30T00:00:00Z',
        dateModified: '2026-12-31T10:00:00Z',
      });
      db.createPageEntity({
        title: 'Legacy WriteLane Page',
        tagIdents: [`${LEGACY_ZOTERO_TAG_PREFIX}Zotero`],
        props: {
          [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'WLMIG001',
        },
      });

      const migStarted = createDeferredSignal();
      const migRelease = createDeferredSignal();
      zotero.beforeRequestGate = async (_req, url) => {
        if (
          url.pathname.endsWith('/items/WLMIG001') ||
          (url.searchParams.get('itemKey') ?? '').includes('WLMIG001')
        ) {
          migStarted.resolve();
          await migRelease.promise;
        }
      };

      const migPromise = controller.startZoteroLocalMigration();
      await migStarted.promise;
      expect(controller.getSnapshot().activeMainOp?.kind).toBe('migration');

      let rwSyncCount = 0;
      readwise.beforeListGate = async () => {
        rwSyncCount += 1;
      };
      const rwResumedDone = createDeferredSignal();
      const unsubResume = controller.subscribe((snap) => {
        if (snap.activeMainOp === null && rwSyncCount >= 1) {
          rwResumedDone.resolve();
        }
      });

      const deferredSyncPromise = controller.triggerSync('readwise-reader', 'manual');
      await Promise.resolve();
      await Promise.resolve();
      expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('queued');
      expect(rwSyncCount).toBe(0);

      zotero.beforeRequestGate = undefined;
      migRelease.resolve();
      const migResult = await migPromise;
      expect(migResult.ok).toBe(true);
      await deferredSyncPromise;
      if (controller.getSnapshot().activeMainOp !== null || rwSyncCount < 1) {
        await rwResumedDone.promise;
      }
      unsubResume();
      expect(rwSyncCount).toBeGreaterThanOrEqual(1);
      expect(
        db.findActiveByAnchor(makeAnchorKey('readwise-reader', 'doc', 'rw_wl_1')),
      ).toHaveLength(1);

      const cleanupStarted = createDeferredSignal();
      const cleanupRelease = createDeferredSignal();
      db.beforeSdkWriteGate = async (op) => {
        if (op === 'deletePage') {
          db.beforeSdkWriteGate = undefined;
          cleanupStarted.resolve();
          await cleanupRelease.promise;
        }
      };

      const cleanupPromise = controller.runLegacyZoteroSchemaCleanup('unused_only');
      await cleanupStarted.promise;
      expect(controller.getSnapshot().activeMainOp?.kind).toBe('legacy_schema_cleanup');

      const rwCountBeforeCleanup = rwSyncCount;
      const cleanupSyncDone = createDeferredSignal();
      const unsubCleanupSync = controller.subscribe((snap) => {
        if (snap.activeMainOp === null && rwSyncCount > rwCountBeforeCleanup) {
          cleanupSyncDone.resolve();
        }
      });
      const deferredPollDuringCleanup = controller.triggerSync('readwise-reader', 'poll');
      await Promise.resolve();
      expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('queued');

      cleanupRelease.resolve();
      const cleanupResult = await cleanupPromise;
      expect(cleanupResult.ok).toBe(true);
      await deferredPollDuringCleanup;
      if (controller.getSnapshot().activeMainOp !== null || rwSyncCount <= rwCountBeforeCleanup) {
        await cleanupSyncDone.promise;
      }
      unsubCleanupSync();
      expect(rwSyncCount).toBeGreaterThan(rwCountBeforeCleanup);

      const schemaStarted = createDeferredSignal();
      const schemaRelease = createDeferredSignal();
      db.beforeSdkWriteGate = async (op, _target, key) => {
        if (op === 'upsertBlockProperty' && key === INTERNAL_PROPS.config.ident) {
          db.beforeSdkWriteGate = undefined;
          schemaStarted.resolve();
          await schemaRelease.promise;
        }
      };

      const schemaSavePromise = controller.saveSchemaConfig({
        ...controller.getSnapshot().graphConfig!,
        updatedAt: '2026-12-31T10:05:00.000Z',
      });
      await schemaStarted.promise;
      expect(controller.getSnapshot().activeMainOp?.kind).toBe('schema_save');

      const rwCountBeforeSchema = rwSyncCount;
      const schemaSyncDone = createDeferredSignal();
      const unsubSchemaSync = controller.subscribe((snap) => {
        if (snap.activeMainOp === null && rwSyncCount > rwCountBeforeSchema) {
          schemaSyncDone.resolve();
        }
      });
      const deferredDuringSchema = controller.triggerSync('readwise-reader', 'manual');
      await Promise.resolve();
      expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('queued');

      schemaRelease.resolve();
      const schemaSaveResult = await schemaSavePromise;
      expect(schemaSaveResult.ok).toBe(true);
      await deferredDuringSchema;
      if (controller.getSnapshot().activeMainOp !== null || rwSyncCount <= rwCountBeforeSchema) {
        await schemaSyncDone.promise;
      }
      unsubSchemaSync();
      expect(rwSyncCount).toBeGreaterThan(rwCountBeforeSchema);

      await controller.dispose();
    });

    it('rejects concurrent foreground main operations with MAIN_OPERATION_BUSY and rejects /import during exclusive operations', async () => {
      const harness = await createMatrixHarness({
        beforeInit: (db) => {
          db.seedLegacyZoteroPluginSchema();
        },
      });
      const { db, zotero, controller } = harness;

      zotero.upsertItem({
        key: 'WLBUSY01',
        itemType: 'journalArticle',
        title: 'Busy Check Paper',
        dateAdded: '2026-12-30T00:00:00Z',
        dateModified: '2026-12-31T10:00:00Z',
      });
      db.createPageEntity({
        title: 'Busy Legacy Page',
        props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'WLBUSY01' },
      });

      const migStarted = createDeferredSignal();
      const migRelease = createDeferredSignal();
      zotero.beforeRequestGate = async (_req, url) => {
        if (
          url.pathname.endsWith('/items/WLBUSY01') ||
          (url.searchParams.get('itemKey') ?? '').includes('WLBUSY01')
        ) {
          migStarted.resolve();
          await migRelease.promise;
        }
      };

      const migPromise = controller.startZoteroLocalMigration();
      await migStarted.promise;

      const busySchema = await controller.saveSchemaConfig(controller.getSnapshot().graphConfig!);
      expect(busySchema.ok).toBe(false);
      if (!busySchema.ok) {
        expect(busySchema.error.code).toBe('MAIN_OPERATION_BUSY');
      }

      const busyCleanup = await controller.runLegacyZoteroSchemaCleanup('unused_only');
      expect(busyCleanup.ok).toBe(false);
      if (!busyCleanup.ok) {
        expect(busyCleanup.error.code).toBe('MAIN_OPERATION_BUSY');
      }

      const busyMig2 = await controller.startZoteroLocalMigration();
      expect(busyMig2.ok).toBe(false);
      if (!busyMig2.ok) {
        expect(busyMig2.error.code).toBe('MAIN_OPERATION_BUSY');
      }

      const busyPicker = await controller.openImportPicker('readwise-reader');
      expect(busyPicker.ok).toBe(false);
      if (!busyPicker.ok) {
        expect(busyPicker.reason).toBe('busy_importing');
        expect(busyPicker.descriptor.kind).toBe('main_operation_busy');
      }

      const busyConfirm = await controller.confirmImport('readwise-reader', 'rw_wl_imp');
      expect(busyConfirm.ok).toBe(false);
      if (!busyConfirm.ok) {
        expect(busyConfirm.kind).toBe('unavailable');
        expect(busyConfirm.descriptor.kind).toBe('main_operation_busy');
      }

      zotero.beforeRequestGate = undefined;
      migRelease.resolve();
      const migResult = await migPromise;
      expect(migResult.ok).toBe(true);

      await controller.dispose();
    });

    it('allows /import to preempt active Sync while rejecting exclusive foreground ops during active Sync', async () => {
      const harness = await createMatrixHarness();
      const { db, readwise, controller } = harness;

      readwise.upsert({
        id: 'rw_preempt_1',
        parent_id: null,
        category: 'article',
        location: 'later',
        title: 'Sync Doc Preempted',
        notes: 'Sync note',
        updated_at: '2026-12-31T10:00:00.000Z',
      });
      readwise.upsert({
        id: 'rw_preempt_imp',
        parent_id: null,
        category: 'article',
        location: 'later',
        title: 'Imported Doc Preempting Sync',
        notes: 'Import note',
        updated_at: '2026-12-31T10:00:00.000Z',
      });

      const syncInFlight = createDeferredSignal();
      const syncRelease = createDeferredSignal();
      let listCalls = 0;
      let gatedOnce = false;
      readwise.beforeListGate = async () => {
        listCalls += 1;
        if (!gatedOnce) {
          gatedOnce = true;
          syncInFlight.resolve();
          await syncRelease.promise;
        }
      };

      const activeSyncPromise = controller.triggerSync('readwise-reader', 'manual');
      await syncInFlight.promise;
      expect(controller.getSnapshot().activeMainOp?.kind).toBe('sync');

      const migDuringSync = await controller.startZoteroLocalMigration();
      expect(migDuringSync.ok).toBe(false);
      if (!migDuringSync.ok) {
        expect(migDuringSync.error.code).toBe('MAIN_OPERATION_BUSY');
      }

      const cleanupDuringSync = await controller.runLegacyZoteroSchemaCleanup('unused_only');
      expect(cleanupDuringSync.ok).toBe(false);
      if (!cleanupDuringSync.ok) {
        expect(cleanupDuringSync.error.code).toBe('MAIN_OPERATION_BUSY');
      }

      const pickerDuringSync = await controller.openImportPicker('readwise-reader');
      expect(pickerDuringSync.ok).toBe(true);

      const journalPage = db.createPageEntity({ title: 'Journal Page' });
      const editChild = db.addChildBlock(journalPage.uuid, 'See ');
      db.editingBlockUuid = editChild.uuid;
      db.editingCursorPos = editChild.title.length;

      const isRwSyncSuccess = () => {
        const s = controller.getSnapshot().sources['readwise-reader'];
        return s.status !== 'disconnected' && s.lastReport?.status === 'success';
      };

      const resumedSyncDone = createDeferredSignal();
      const unsubResumed = controller.subscribe((snap) => {
        const s = snap.sources['readwise-reader'];
        if (
          snap.activeMainOp === null &&
          s.status !== 'disconnected' &&
          s.lastReport?.status === 'success'
        ) {
          resumedSyncDone.resolve();
        }
      });

      const importRes = await controller.confirmImport('readwise-reader', 'rw_preempt_imp');
      syncRelease.resolve();
      expect(importRes.ok).toBe(true);
      await activeSyncPromise;
      if (controller.getSnapshot().activeMainOp !== null || !isRwSyncSuccess()) {
        await resumedSyncDone.promise;
      }
      unsubResumed();

      expect(listCalls).toBeGreaterThanOrEqual(2);
      expect(
        db.findActiveByAnchor(makeAnchorKey('readwise-reader', 'doc', 'rw_preempt_imp')),
      ).toHaveLength(1);
      expect(
        db.findActiveByAnchor(makeAnchorKey('readwise-reader', 'doc', 'rw_preempt_1')),
      ).toHaveLength(1);

      await controller.dispose();
    });

    it('aborts active exclusive op and clears deferred syncs on graph_changed', async () => {
      const harness = await createMatrixHarness({
        beforeInit: (db) => {
          db.seedLegacyZoteroPluginSchema();
        },
      });
      const { db, readwise, zotero, controller } = harness;

      zotero.upsertItem({
        key: 'WLGC0001',
        itemType: 'journalArticle',
        title: 'Graph Change Abort Paper',
        dateAdded: '2026-12-30T00:00:00Z',
        dateModified: '2026-12-31T10:00:00Z',
      });
      db.createPageEntity({
        title: 'Legacy Graph Change Page',
        props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'WLGC0001' },
      });

      let rwSyncCount = 0;
      readwise.beforeListGate = async () => {
        rwSyncCount += 1;
      };

      const gcMigStarted = createDeferredSignal();
      const gcMigRelease = createDeferredSignal();
      zotero.beforeRequestGate = async (_req, url) => {
        if (
          url.pathname.endsWith('/items/WLGC0001') ||
          (url.searchParams.get('itemKey') ?? '').includes('WLGC0001')
        ) {
          gcMigStarted.resolve();
          await gcMigRelease.promise;
        }
      };

      const gcMigPromise = controller.startZoteroLocalMigration();
      await gcMigStarted.promise;
      void controller.triggerSync('readwise-reader', 'manual');
      await Promise.resolve();
      expect(controller.getSnapshot().sources['readwise-reader'].status).toBe('queued');

      const changedSnap = await controller.handleGraphChanged();
      gcMigRelease.resolve();
      await gcMigPromise;

      expect(changedSnap.activeMainOp).toBeNull();
      expect(changedSnap.zoteroMigration.status).toBe('idle');
      expect(rwSyncCount).toBe(0);

      await controller.dispose();
    });
  });

  describe('d) Zotero Local in-place migration', () => {
    it('executes happy path preserving page UUID, body blocks, manual multi-value Topic values, and protected enabled slot bindings while clearing unprotected legacy page/child fields and deduplicating shared node pages across the batch', async () => {
      const topicIdent = ':user.property/topic';
      const protectedDoiIdent = `${LEGACY_ZOTERO_PROP_PREFIX}doi`;
      const disabledIsbnIdent = `${LEGACY_ZOTERO_PROP_PREFIX}isbn`;

      const harness = await createMatrixHarness({
        beforeInit: (db) => {
          db.seedLegacyZoteroPluginSchema({ includeDoiAndIsbn: true });
          db.addProperty({
            ident: topicIdent,
            title: 'Topic',
            type: 'node',
            cardinality: 'many',
          });
        },
        customizeConfig: (base) => ({
          ...base,
          bindings: {
            ...base.bindings,
            props: {
              ...base.bindings.props,
              zoteroTags: {
                enabled: true,
                target: { mode: 'existing', ident: topicIdent },
              },
              doi: {
                enabled: true,
                target: { mode: 'existing', ident: protectedDoiIdent },
              },
              isbn: {
                enabled: false,
                target: { mode: 'existing', ident: disabledIsbnIdent },
              },
            },
          },
        }),
      });

      const { db, zotero, controller } = harness;
      zotero.upsertCollection({ key: 'COL_AI', name: 'AI' });
      zotero.upsertItem({
        key: 'MIGDOC01',
        itemType: 'journalArticle',
        title: 'Migration Target Paper One',
        creators: [
          { creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' },
          { creatorType: 'author', firstName: 'Alan', lastName: 'Turing' },
        ],
        DOI: '10.1000/migdoc01',
        tags: [
          { tag: 'ZoteroTagA', type: 0 },
          { tag: 'SharedTopic', type: 0 },
          { tag: 'auto-tag', type: 1 },
        ],
        collections: ['COL_AI'],
        dateAdded: '2026-12-01T10:00:00Z',
        dateModified: '2026-12-15T10:00:00Z',
      });
      zotero.upsertItem({
        key: 'MIGNOT01',
        itemType: 'note',
        parentItem: 'MIGDOC01',
        note: '<p>Migrated child note for MIGDOC01.</p>',
        dateAdded: '2026-12-01T10:05:00Z',
        dateModified: '2026-12-15T10:05:00Z',
      });
      zotero.upsertItem({
        key: 'MIGATT01',
        itemType: 'attachment',
        parentItem: 'MIGDOC01',
        contentType: 'application/pdf',
        filename: 'migdoc01.pdf',
        title: 'migdoc01.pdf',
        dateAdded: '2026-12-01T10:01:00Z',
        dateModified: '2026-12-15T10:01:00Z',
      });
      zotero.upsertItem({
        key: 'MIGHLT01',
        itemType: 'annotation',
        parentItem: 'MIGATT01',
        annotationType: 'highlight',
        annotationText: 'In-place migration preserves original page UUID and local blocks.',
        annotationComment: 'Migration highlight note',
        annotationPosition: JSON.stringify({ pageIndex: 1 }),
        annotationSortIndex: '00001|000000|00001',
        dateAdded: '2026-12-01T10:10:00Z',
        dateModified: '2026-12-15T10:10:00Z',
      });
      zotero.upsertItem({
        key: 'MIGDOC02',
        itemType: 'book',
        title: 'Migration Target Book Two',
        creators: [{ creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' }],
        tags: [{ tag: 'SharedTopic', type: 0 }],
        collections: ['COL_AI'],
        dateAdded: '2026-12-02T10:00:00Z',
        dateModified: '2026-12-15T11:00:00Z',
      });

      const manualTopic = db.createPageEntity({ title: 'MyManualTopic' });
      const legacyPage1Uuid = '11111111-1111-4111-8111-111111111111';
      const legacyPage1 = db.createPageEntity({
        title: 'Old Zotero Local Title 1',
        uuid: legacyPage1Uuid,
        tagIdents: [`${LEGACY_ZOTERO_TAG_PREFIX}Zotero`],
        props: {
          [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGDOC01',
          [`${LEGACY_ZOTERO_PROP_PREFIX}cite-key`]: 'oldCiteKey',
          [protectedDoiIdent]: '10.1000/old-doi',
          [disabledIsbnIdent]: '978-old-isbn',
          [topicIdent]: [manualTopic.id],
        },
      });
      const localBodyBlock = db.addChildBlock(legacyPage1.uuid, 'User handwritten thoughts');
      const attachmentChild = db.addChildBlock(legacyPage1.uuid, 'Old PDF attachment block', {
        props: {
          [`${LEGACY_ZOTERO_PROP_PREFIX}zotero-attachment-key`]: 'MIGATT01',
        },
      });

      const legacyPage2Uuid = '22222222-2222-4222-8222-222222222222';
      const legacyPage2 = db.createPageEntity({
        title: 'Old Zotero Local Title 2',
        uuid: legacyPage2Uuid,
        tagIdents: [`${LEGACY_ZOTERO_TAG_PREFIX}Zotero`],
        props: {
          [LEGACY_LOCATOR_PROP_IDENTS.libraryLink]: 'zotero://select/library/items/MIGDOC02',
        },
      });

      const prescan = await controller.prescanZoteroLocalMigration();
      expect(prescan.ok).toBe(true);
      if (prescan.ok) {
        expect(prescan.result.totalCandidatePages).toBe(2);
        expect(prescan.result.runnableCount).toBe(2);
        expect(prescan.result.protectedPropCount).toBe(1);
      }

      const migRes = await controller.startZoteroLocalMigration();
      expect(migRes.ok).toBe(true);
      if (migRes.ok) {
        expect(migRes.report.status).toBe('success');
        expect(migRes.report.succeededCount).toBe(2);
        expect(migRes.report.failedCount).toBe(0);
        expect(migRes.report.unprocessedCount).toBe(0);
      }

      expect(legacyPage1.uuid).toBe(legacyPage1Uuid);
      expect(legacyPage2.uuid).toBe(legacyPage2Uuid);
      expect(legacyPage1.props.get(INTERNAL_PROPS.sourceAnchors.ident)).toEqual([
        makeAnchorKey('zotero', 'doc', 'MIGDOC01'),
      ]);
      expect(legacyPage1.tagIdents.has(TAG_SPECS.reference.defaultIdent)).toBe(true);
      expect(legacyPage1.tagIdents.has(`${LEGACY_ZOTERO_TAG_PREFIX}Zotero`)).toBe(false);

      expect(legacyPage1.props.has(LEGACY_LOCATOR_PROP_IDENTS.zoteroCode)).toBe(false);
      expect(legacyPage1.props.has(`${LEGACY_ZOTERO_PROP_PREFIX}cite-key`)).toBe(false);
      expect(legacyPage1.props.has(disabledIsbnIdent)).toBe(false);
      expect(legacyPage1.props.get(protectedDoiIdent)).toBe('10.1000/migdoc01');

      expect(db.getNodePropTitles(legacyPage1, topicIdent)).toEqual([
        'MyManualTopic',
        'ZoteroTagA',
        'SharedTopic',
      ]);
      expect(parseSyncBaseline(legacyPage1.props.get(INTERNAL_PROPS.syncBaseline.ident))?.sources.zotero?.[topicIdent]).toHaveLength(2);

      expect(localBodyBlock.title).toBe('User handwritten thoughts');
      expect(attachmentChild.title).toBe('Old PDF attachment block');
      expect(attachmentChild.props.has(`${LEGACY_ZOTERO_PROP_PREFIX}zotero-attachment-key`)).toBe(
        false,
      );

      expect(db.findActivePagesByTitle('Ada Lovelace')).toHaveLength(1);
      expect(db.findActivePagesByTitle('SharedTopic')).toHaveLength(1);

      const postPrescan = await controller.prescanZoteroLocalMigration();
      expect(postPrescan.ok).toBe(true);
      if (postPrescan.ok) {
        expect(postPrescan.result.totalCandidatePages).toBe(0);
      }

      await controller.dispose();
    });

    it('classifies all 6 failure categories and resumed duplicate block conflict while keeping legacy fields intact', async () => {
      const harness = await createMatrixHarness({
        beforeInit: (db) => {
          db.seedLegacyZoteroPluginSchema();
        },
      });
      const { db, zotero, controller } = harness;

      zotero.upsertItem({
        key: 'MIGDOC01',
        itemType: 'journalArticle',
        title: 'Parent Paper',
        dateAdded: '2026-12-01T10:00:00Z',
        dateModified: '2026-12-15T10:00:00Z',
      });
      zotero.upsertItem({
        key: 'MIGATT01',
        itemType: 'attachment',
        parentItem: 'MIGDOC01',
        contentType: 'application/pdf',
        filename: 'child.pdf',
        dateAdded: '2026-12-01T10:01:00Z',
        dateModified: '2026-12-15T10:01:00Z',
      });
      zotero.upsertItem({
        key: 'MIGTRASH',
        itemType: 'journalArticle',
        title: 'Trashed Paper',
        deleted: 1,
        dateAdded: '2026-12-01T10:00:00Z',
        dateModified: '2026-12-15T10:00:00Z',
      });
      zotero.upsertItem({
        key: 'MIGNOTE1',
        itemType: 'note',
        note: '<p>Standalone note</p>',
        dateAdded: '2026-12-01T10:00:00Z',
        dateModified: '2026-12-15T10:00:00Z',
      });
      zotero.upsertItem({
        key: 'RESDUP01',
        itemType: 'journalArticle',
        title: 'Resumed Duplicate Block Paper',
        dateAdded: '2026-12-01T10:00:00Z',
        dateModified: '2026-12-15T10:00:00Z',
      });
      zotero.upsertItem({
        key: 'RESNOT01',
        itemType: 'note',
        parentItem: 'RESDUP01',
        note: '<p>Note body</p>',
        dateAdded: '2026-12-01T10:05:00Z',
        dateModified: '2026-12-15T10:05:00Z',
      });

      const existingFolioPage = db.createPageEntity({
        title: 'Existing Folio Page',
        tagIdents: [TAG_SPECS.reference.defaultIdent],
        props: {
          [INTERNAL_PROPS.sourceAnchors.ident]: [makeAnchorKey('zotero', 'doc', 'DUPFOL01')],
        },
      });
      const dupFolioLegacy = db.createPageEntity({
        title: 'Legacy Duplicate Folio',
        props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'DUPFOL01' },
      });

      const dupLegA = db.createPageEntity({
        title: 'Legacy Dup A',
        props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'DUPLEG01' },
      });
      const dupLegB = db.createPageEntity({
        title: 'Legacy Dup B',
        props: { [LEGACY_LOCATOR_PROP_IDENTS.key]: 'DUPLEG01' },
      });

      const keyConflictPage = db.createPageEntity({
        title: 'Same Page Key Conflict',
        props: {
          [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'KEYAAA01',
          [LEGACY_LOCATOR_PROP_IDENTS.key]: 'KEYBBB02',
        },
      });

      const anchorConflictPage = db.createPageEntity({
        title: 'Same Page Anchor Conflict',
        props: {
          [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'KEYCCC03',
          [INTERNAL_PROPS.sourceAnchors.ident]: [makeAnchorKey('zotero', 'doc', 'OTHER009')],
        },
      });

      const invalidKeyPage = db.createPageEntity({
        title: 'Invalid Key Format',
        props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'BAD' },
      });
      const groupLinkPage = db.createPageEntity({
        title: 'Group Library Link',
        props: {
          [LEGACY_LOCATOR_PROP_IDENTS.libraryLink]: 'zotero://select/groups/999/items/GRPITM01',
        },
      });
      const childItemPage = db.createPageEntity({
        title: 'Child Attachment Locator',
        props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGATT01' },
      });

      const missingRemotePage = db.createPageEntity({
        title: 'Missing Remote 404',
        props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MISSING1' },
      });
      const trashedRemotePage = db.createPageEntity({
        title: 'Trashed Remote Item',
        props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGTRASH' },
      });
      const unsupportedTypePage = db.createPageEntity({
        title: 'Unsupported Note Item',
        props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MIGNOTE1' },
      });

      const resumedDupPage = db.createPageEntity({
        title: 'Resumed Duplicate Block Page',
        tagIdents: [TAG_SPECS.reference.defaultIdent, `${LEGACY_ZOTERO_TAG_PREFIX}Zotero`],
        props: {
          [INTERNAL_PROPS.sourceAnchors.ident]: [makeAnchorKey('zotero', 'doc', 'RESDUP01')],
          [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'RESDUP01',
        },
      });
      db.addChildBlock(resumedDupPage.uuid, 'Document Notes', {
        props: { [INTERNAL_PROPS.containerRole.ident]: 'document-notes' },
      });
      db.addChildBlock(resumedDupPage.uuid, 'Document Notes Duplicate', {
        props: { [INTERNAL_PROPS.containerRole.ident]: 'document-notes' },
      });

      const res = await controller.startZoteroLocalMigration();
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.report.status).toBe('failed');
        expect(res.report.succeededCount).toBe(0);
        expect(res.report.suspectedAccountMismatch).toBe(true);

        const byUuid = new Map(res.report.failures.map((f) => [f.pageUuid, f]));

        expect(byUuid.get(dupFolioLegacy.uuid)?.reason).toBe('duplicate_folio_page');
        expect(byUuid.get(dupFolioLegacy.uuid)?.relatedNodes.map((n) => n.uuid)).toEqual([
          existingFolioPage.uuid,
        ]);

        expect(byUuid.get(dupLegA.uuid)?.reason).toBe('duplicate_legacy_pages');
        expect(byUuid.get(dupLegA.uuid)?.relatedNodes.map((n) => n.uuid)).toEqual([dupLegB.uuid]);
        expect(byUuid.get(dupLegB.uuid)?.reason).toBe('duplicate_legacy_pages');
        expect(byUuid.get(dupLegB.uuid)?.relatedNodes.map((n) => n.uuid)).toEqual([dupLegA.uuid]);

        expect(byUuid.get(keyConflictPage.uuid)?.reason).toBe('same_page_key_conflict');
        expect(byUuid.get(anchorConflictPage.uuid)?.reason).toBe('same_page_anchor_conflict');

        expect(byUuid.get(invalidKeyPage.uuid)?.reason).toBe('invalid_or_unsupported');
        expect(byUuid.get(invalidKeyPage.uuid)?.subReason).toBe('invalid_key_format');

        expect(byUuid.get(groupLinkPage.uuid)?.reason).toBe('invalid_or_unsupported');
        expect(byUuid.get(groupLinkPage.uuid)?.subReason).toBe('group_library');

        expect(byUuid.get(childItemPage.uuid)?.reason).toBe('invalid_or_unsupported');
        expect(byUuid.get(childItemPage.uuid)?.subReason).toBe('child_item');

        expect(byUuid.get(missingRemotePage.uuid)?.reason).toBe('not_found_remote');
        expect(byUuid.get(missingRemotePage.uuid)?.subReason).toBe('not_found');

        expect(byUuid.get(trashedRemotePage.uuid)?.reason).toBe('not_found_remote');
        expect(byUuid.get(trashedRemotePage.uuid)?.subReason).toBe('trashed');

        expect(byUuid.get(unsupportedTypePage.uuid)?.reason).toBe('not_found_remote');
        expect(byUuid.get(unsupportedTypePage.uuid)?.subReason).toBe('unsupported_item_type');

        const resumedFailure = byUuid.get(resumedDupPage.uuid);
        expect(resumedFailure?.reason).toBe('resumed_duplicate_conflict');
        expect((resumedFailure?.duplicateConflicts ?? []).length).toBeGreaterThan(0);
      }

      expect(resumedDupPage.props.get(LEGACY_LOCATOR_PROP_IDENTS.zoteroCode)).toBe('RESDUP01');
      expect(resumedDupPage.tagIdents.has(`${LEGACY_ZOTERO_TAG_PREFIX}Zotero`)).toBe(true);
      expect(missingRemotePage.props.get(LEGACY_LOCATOR_PROP_IDENTS.zoteroCode)).toBe('MISSING1');
      expect(missingRemotePage.props.has(INTERNAL_PROPS.sourceAnchors.ident)).toBe(false);

      await controller.dispose();
    });

    it('supports crash/retry idempotent convergence, page-boundary cancel, 401/403 auth abort, 429 rate-limit abort, and suspectedAccountMismatch thresholds', async () => {
      const harness = await createMatrixHarness({
        beforeInit: (db) => {
          db.seedLegacyZoteroPluginSchema();
        },
      });
      const { db, zotero, controller } = harness;

      zotero.upsertItem({
        key: 'CRASH001',
        itemType: 'journalArticle',
        title: 'Crash Retry Paper',
        dateAdded: '2026-12-01T10:00:00Z',
        dateModified: '2026-12-15T10:00:00Z',
      });
      zotero.upsertItem({
        key: 'CRSHNT01',
        itemType: 'note',
        parentItem: 'CRASH001',
        note: '<p>Crash note</p>',
        dateAdded: '2026-12-01T10:05:00Z',
        dateModified: '2026-12-15T10:05:00Z',
      });
      const crashPage = db.createPageEntity({
        title: 'Crash Target Page',
        tagIdents: [`${LEGACY_ZOTERO_TAG_PREFIX}Zotero`],
        props: {
          [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'CRASH001',
          [`${LEGACY_ZOTERO_PROP_PREFIX}cite-key`]: 'crashCite',
        },
      });

      db.failOnWritePredicate = (op, _target, key) =>
        op === 'upsertBlockProperty' && key === INTERNAL_PROPS.syncFingerprint.ident;

      const crashRun = await controller.startZoteroLocalMigration();
      expect(crashRun.ok).toBe(true);
      if (crashRun.ok) {
        expect(crashRun.report.status).toBe('failed');
        expect(crashRun.report.failures[0]?.reason).toBe('fetch_or_write_error');
      }
      expect(crashPage.props.get(INTERNAL_PROPS.sourceAnchors.ident)).toEqual([
        makeAnchorKey('zotero', 'doc', 'CRASH001'),
      ]);
      expect(crashPage.props.get(LEGACY_LOCATOR_PROP_IDENTS.zoteroCode)).toBe('CRASH001');

      db.failOnWritePredicate = undefined;
      const retryPrescan = await controller.prescanZoteroLocalMigration();
      expect(retryPrescan.ok).toBe(true);
      if (retryPrescan.ok) {
        expect(retryPrescan.result.resumedCount).toBe(1);
      }

      const retryRun = await controller.startZoteroLocalMigration();
      expect(retryRun.ok).toBe(true);
      if (retryRun.ok) {
        expect(retryRun.report.status).toBe('success');
        expect(retryRun.report.succeededCount).toBe(1);
      }
      expect(crashPage.props.has(LEGACY_LOCATOR_PROP_IDENTS.zoteroCode)).toBe(false);
      expect(crashPage.props.has(`${LEGACY_ZOTERO_PROP_PREFIX}cite-key`)).toBe(false);
      expect(
        db.getChildren(crashPage.uuid).filter((b) => b.props.has(INTERNAL_PROPS.containerRole.ident)),
      ).toHaveLength(1);

      zotero.upsertItem({
        key: 'CANC0001',
        itemType: 'journalArticle',
        title: 'Cancel Page One',
        dateAdded: '2026-12-01T10:00:00Z',
        dateModified: '2026-12-15T10:00:00Z',
      });
      zotero.upsertItem({
        key: 'CANC0002',
        itemType: 'journalArticle',
        title: 'Cancel Page Two',
        dateAdded: '2026-12-02T10:00:00Z',
        dateModified: '2026-12-15T10:00:00Z',
      });
      db.createPageEntity({
        title: 'Cancel Legacy 1',
        props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'CANC0001' },
      });
      const cancelPage2 = db.createPageEntity({
        title: 'Cancel Legacy 2',
        props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'CANC0002' },
      });

      const firstDoneGate = createDeferredSignal();
      const allowSecondGate = createDeferredSignal();
      zotero.beforeRequestGate = async (_req, url) => {
        if (
          url.pathname.endsWith('/items/CANC0001') ||
          (url.searchParams.get('itemKey') ?? '').includes('CANC0001')
        ) {
          firstDoneGate.resolve();
          await allowSecondGate.promise;
        }
      };

      const cancelRunPromise = controller.startZoteroLocalMigration();
      await firstDoneGate.promise;
      expect(controller.cancelZoteroLocalMigration()).toBe(true);
      zotero.beforeRequestGate = undefined;
      allowSecondGate.resolve();

      const cancelRun = await cancelRunPromise;
      expect(cancelRun.ok).toBe(true);
      if (cancelRun.ok) {
        expect(cancelRun.report.status).toBe('cancelled');
        expect(cancelRun.report.unprocessedCount).toBeGreaterThanOrEqual(1);
      }
      expect(cancelPage2.props.get(LEGACY_LOCATOR_PROP_IDENTS.zoteroCode)).toBe('CANC0002');

      zotero.rateLimitAll = true;
      const rlRun = await controller.startZoteroLocalMigration();
      expect(rlRun.ok).toBe(true);
      if (rlRun.ok) {
        expect(rlRun.report.status).toBe('aborted_rate_limit');
        expect(rlRun.report.unprocessedCount).toBeGreaterThanOrEqual(1);
        expect(rlRun.report.failures.filter((f) => f.reason === 'not_found_remote')).toHaveLength(0);
      }
      zotero.rateLimitAll = false;

      zotero.revokedStatus = 401;
      const auth401Run = await controller.startZoteroLocalMigration();
      expect(auth401Run.ok).toBe(false);
      if (!auth401Run.ok) {
        expect(auth401Run.report?.status).toBe('aborted_auth');
        expect(auth401Run.report?.unprocessedCount).toBeGreaterThanOrEqual(1);
      }
      expect(controller.getSnapshot().sources.zotero.status).toBe('disconnected');

      zotero.revokedStatus = null;
      const reconnectRes = await controller.enableSource('zotero', {
        token: zotero.apiKey,
      });
      expect(reconnectRes.ok).toBe(true);

      zotero.revokedStatus = 403;
      const auth403Run = await controller.startZoteroLocalMigration();
      expect(auth403Run.ok).toBe(false);
      if (!auth403Run.ok) {
        expect(auth403Run.report?.status).toBe('aborted_auth');
      }
      expect(controller.getSnapshot().sources.zotero.status).toBe('disconnected');

      zotero.revokedStatus = null;
      expect((await controller.enableSource('zotero', { token: zotero.apiKey })).ok).toBe(
        true,
      );

      db.createPageEntity({
        title: 'Mismatch Check Missing A',
        props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MISS000A' },
      });
      db.createPageEntity({
        title: 'Mismatch Check Missing B',
        props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MISS000B' },
      });
      db.createPageEntity({
        title: 'Mismatch Check Missing C',
        props: { [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode]: 'MISS000C' },
      });

      const mismatchRun = await controller.startZoteroLocalMigration();
      expect(mismatchRun.ok).toBe(true);
      if (mismatchRun.ok) {
        expect(mismatchRun.report.status).toBe('partial_failure');
        expect(mismatchRun.report.succeededCount).toBeGreaterThanOrEqual(1);
        expect(mismatchRun.report.suspectedAccountMismatch).toBe(true);
      }

      await controller.dispose();
    });
  });

  describe('e) Legacy Schema active reference audit & dual-mode cleanup', () => {
    it('runs candidate-set fixpoint & cascading liveness, deduplicates refCount, excludes $$$views/view-for and Recycle Bin, separates inUse vs protectedItems, preserves raw third-party entity IDs during unmount, runs unused_only vs force_all_unprotected, and reports partial failures honestly with idempotent retry', async () => {
      const protectedPropIdent = `${LEGACY_ZOTERO_PROP_PREFIX}protected-doi`;
      const protectedTagIdent = `${LEGACY_ZOTERO_TAG_PREFIX}ProtectedDocNote`;
      const disabledPropIdent = `${LEGACY_ZOTERO_PROP_PREFIX}disabled-isbn`;
      const multiClassDefaultTagIdent = `${LEGACY_ZOTERO_TAG_PREFIX}MultiClassDefaultTag`;
      const propClassTagIdent = `${LEGACY_ZOTERO_TAG_PREFIX}PropClassTag`;
      const extendsBaseTagIdent = `${LEGACY_ZOTERO_TAG_PREFIX}ExtendsBaseTag`;
      const cleanPropIdent = `${LEGACY_ZOTERO_PROP_PREFIX}clean-prop`;
      const cleanTagIdent = `${LEGACY_ZOTERO_TAG_PREFIX}CleanTag`;
      const cleanFailPropIdent = `${LEGACY_ZOTERO_PROP_PREFIX}clean-fail-prop`;
      const liveTagIdent = `${LEGACY_ZOTERO_TAG_PREFIX}LiveTag`;
      const cascadeParentTagIdent = `${LEGACY_ZOTERO_TAG_PREFIX}CascadeParentTag`;
      const cascadePropIdent = `${LEGACY_ZOTERO_PROP_PREFIX}cascade-prop`;
      const dedupTagIdent = `${LEGACY_ZOTERO_TAG_PREFIX}DedupTag`;
      const authorSharedPropIdent = ':user.property/multi-author';

      const THIRD_PARTY_PROP_ID = 999001;
      const THIRD_PARTY_EXTENDS_ID = 999002;
      const THIRD_PARTY_CLASS_ID = 999003;

      let cleanPropId = 0;
      let cleanFailPropUuid = '';
      let cleanTagId = 0;
      let propClassTagId = 0;
      let extendsBaseTagId = 0;
      let cascadePropId = 0;
      let survivingUserTagId = 0;
      let survivingUserPropId = 0;

      const harness = await createMatrixHarness({
        connectReadwise: false,
        connectZotero: false,
        beforeInit: (db) => {
          db.addProperty({
            ident: protectedPropIdent,
            title: 'protected-doi',
            type: 'default',
            cardinality: 'one',
          });
          db.addTag(protectedTagIdent, 'ProtectedDocNote');
          db.addProperty({
            ident: disabledPropIdent,
            title: 'disabled-isbn',
            type: 'default',
            cardinality: 'one',
          });

          const multiClassDefaultTag = db.addTag(multiClassDefaultTagIdent, 'MultiClassDefaultTag');
          const otherAuthorTag = db.addTag(':user.class/Person', 'Person');
          db.addProperty({
            ident: authorSharedPropIdent,
            title: 'MultiAuthor',
            type: 'node',
            cardinality: 'many',
            classIds: [multiClassDefaultTag.id, otherAuthorTag.id],
          });

          const propClassTag = db.addTag(propClassTagIdent, 'PropClassTag');
          propClassTagId = propClassTag.id;
          const extendsBaseTag = db.addTag(extendsBaseTagIdent, 'ExtendsBaseTag');
          extendsBaseTagId = extendsBaseTag.id;

          const cleanProp = db.addProperty({
            ident: cleanPropIdent,
            title: 'clean-prop',
            type: 'default',
            cardinality: 'one',
          });
          cleanPropId = cleanProp.id;
          const cleanFailProp = db.addProperty({
            ident: cleanFailPropIdent,
            title: 'clean-fail-prop',
            type: 'default',
            cardinality: 'one',
          });
          cleanFailPropUuid = cleanFailProp.uuid;
          const cleanTag = db.addTag(cleanTagIdent, 'CleanTag', {
            propertyIds: [cleanProp.id],
          });
          cleanTagId = cleanTag.id;

          const cascadeProp = db.addProperty({
            ident: cascadePropIdent,
            title: 'cascade-prop',
            type: 'default',
            cardinality: 'one',
          });
          cascadePropId = cascadeProp.id;
          const cascadeParentTag = db.addTag(cascadeParentTagIdent, 'CascadeParentTag', {
            propertyIds: [cascadeProp.id],
          });
          const liveTag = db.addTag(liveTagIdent, 'LiveTag', {
            extendsIds: [cascadeParentTag.id],
          });
          db.addBlockOnSchemaPage(liveTag.id, 'User documentation block inside LiveTag page');

          const dedupTag = db.addTag(dedupTagIdent, 'DedupTag');
          db.createPageEntity({
            title: 'Single Source Double Edge Page',
            tagIdents: [dedupTag.ident],
            refIds: [dedupTag.id],
          });

          const viewsPage = db.createPageEntity({ title: '$$$views' });
          db.addChildBlock(viewsPage.uuid, 'View config block', {
            refIds: [cleanTag.id],
          });
          const normalPage = db.createPageEntity({ title: 'Page With View For' });
          db.addChildBlock(normalPage.uuid, 'ViewFor block', {
            viewForId: cleanTag.id,
          });

          const recycledPage = db.createPageEntity({
            title: 'Recycled Legacy Schema Holder',
            tagIdents: [cleanTag.ident],
            props: { [cleanProp.ident]: 'recycled-val' },
            deletedAt: 1767225600000,
          });
          db.addChildBlock(recycledPage.uuid, 'Recycled child block', {
            props: { [disabledPropIdent]: 'recycled-child-val' },
          });

          const survivingUserTag = db.addTag(':user.class/SurvivingTag', 'SurvivingTag', {
            propertyIds: [cascadeProp.id, THIRD_PARTY_PROP_ID],
            extendsIds: [extendsBaseTag.id, THIRD_PARTY_EXTENDS_ID],
          });
          survivingUserTagId = survivingUserTag.id;

          const survivingUserProp = db.addProperty({
            ident: ':user.property/surviving-prop',
            title: 'SurvivingProp',
            type: 'node',
            cardinality: 'many',
            classIds: [propClassTag.id, THIRD_PARTY_CLASS_ID],
          });
          survivingUserPropId = survivingUserProp.id;
        },
        customizeConfig: (base) => ({
          ...base,
          bindings: {
            ...base.bindings,
            tags: {
              ...base.bindings.tags,
              documentNote: {
                enabled: true,
                target: { mode: 'existing', ident: protectedTagIdent },
              },
            },
            props: {
              ...base.bindings.props,
              doi: {
                enabled: true,
                target: { mode: 'existing', ident: protectedPropIdent },
              },
              isbn: {
                enabled: false,
                target: { mode: 'existing', ident: disabledPropIdent },
              },
              author: {
                enabled: true,
                target: { mode: 'existing', ident: authorSharedPropIdent },
              },
            },
            multiClassDefaultTagIdents: {
              ...base.bindings.multiClassDefaultTagIdents,
              author: multiClassDefaultTagIdent,
            },
          },
        }),
      });

      const { db, controller } = harness;
      expect(cleanPropId).toBeGreaterThan(0);
      expect(cleanTagId).toBeGreaterThan(0);
      expect(propClassTagId).toBeGreaterThan(0);
      expect(extendsBaseTagId).toBeGreaterThan(0);
      expect(cascadePropId).toBeGreaterThan(0);

      const auditRes = await controller.auditLegacyZoteroSchema();
      expect(auditRes.ok).toBe(true);
      if (!auditRes.ok) {
        return;
      }

      const safeIdents = auditRes.result.safeToDelete.map((i) => i.ident);
      const inUseByIdent = new Map(auditRes.result.inUse.map((i) => [i.ident, i]));
      const protectedByIdent = new Map(auditRes.result.protectedItems.map((i) => [i.ident, i]));

      expect(safeIdents).toEqual(
        expect.arrayContaining([cleanTagIdent, cleanPropIdent, cleanFailPropIdent, disabledPropIdent]),
      );
      expect(safeIdents).toHaveLength(4);

      expect(protectedByIdent.get(protectedPropIdent)?.boundSlots).toEqual(['doi']);
      expect(protectedByIdent.get(protectedTagIdent)?.boundSlots).toEqual(['documentNote']);
      expect(protectedByIdent.size).toBe(2);

      expect(inUseByIdent.has(liveTagIdent)).toBe(true);
      expect(inUseByIdent.has(cascadeParentTagIdent)).toBe(true);
      expect(inUseByIdent.has(cascadePropIdent)).toBe(true);
      expect(inUseByIdent.get(dedupTagIdent)?.refCount).toBe(1);
      expect(inUseByIdent.has(multiClassDefaultTagIdent)).toBe(true);
      expect(inUseByIdent.has(propClassTagIdent)).toBe(true);
      expect(inUseByIdent.has(extendsBaseTagIdent)).toBe(true);

      db.failDeleteUuids.add(cleanFailPropUuid);
      const partialCleanup = await controller.runLegacyZoteroSchemaCleanup('unused_only');
      expect(partialCleanup.ok).toBe(true);
      if (partialCleanup.ok) {
        expect(partialCleanup.report.status).toBe('partial_failure');
        expect(partialCleanup.report.deletedCount).toBe(3);
        expect(partialCleanup.report.skippedInUseCount).toBe(auditRes.result.inUse.length);
        expect(partialCleanup.report.preservedProtectedCount).toBe(2);
        expect(partialCleanup.report.failures.map((f) => f.ident)).toEqual([cleanFailPropIdent]);
      }
      expect(db.propsByIdent.has(cleanFailPropIdent)).toBe(true);
      expect(db.propsByIdent.has(cleanPropIdent)).toBe(false);
      expect(db.tagsByIdent.has(cleanTagIdent)).toBe(false);
      expect(db.propsByIdent.has(disabledPropIdent)).toBe(false);
      expect(db.tagsByIdent.has(liveTagIdent)).toBe(true);

      db.failDeleteUuids.delete(cleanFailPropUuid);
      const retryUnusedCleanup = await controller.runLegacyZoteroSchemaCleanup('unused_only');
      expect(retryUnusedCleanup.ok).toBe(true);
      if (retryUnusedCleanup.ok) {
        expect(retryUnusedCleanup.report.status).toBe('success');
        expect(retryUnusedCleanup.report.deletedCount).toBe(1);
        expect(retryUnusedCleanup.report.failures).toHaveLength(0);
      }
      expect(db.propsByIdent.has(cleanFailPropIdent)).toBe(false);

      db.upsertBlockPropCalls.length = 0;
      const forceCleanup = await controller.runLegacyZoteroSchemaCleanup('force_all_unprotected');
      expect(forceCleanup.ok).toBe(true);
      if (forceCleanup.ok) {
        expect(forceCleanup.report.status).toBe('success');
        expect(forceCleanup.report.deletedCount).toBe(auditRes.result.inUse.length);
        expect(forceCleanup.report.skippedInUseCount).toBe(0);
        expect(forceCleanup.report.preservedProtectedCount).toBe(2);
      }

      expect(db.propsByIdent.has(protectedPropIdent)).toBe(true);
      expect(db.tagsByIdent.has(protectedTagIdent)).toBe(true);
      expect(db.tagsByIdent.has(liveTagIdent)).toBe(false);
      expect(db.tagsByIdent.has(cascadeParentTagIdent)).toBe(false);
      expect(db.propsByIdent.has(cascadePropIdent)).toBe(false);
      expect(db.tagsByIdent.has(dedupTagIdent)).toBe(false);

      expect(db.tagsById.get(survivingUserTagId)?.propertyIds).toEqual([THIRD_PARTY_PROP_ID]);
      expect(db.tagsById.get(survivingUserTagId)?.extendsIds).toEqual([THIRD_PARTY_EXTENDS_ID]);
      expect(db.propsById.get(survivingUserPropId)?.classIds).toEqual([THIRD_PARTY_CLASS_ID]);

      const unmountPropCall = db.upsertBlockPropCalls.find(
        (c) => c.target === survivingUserTagId && c.key === ':logseq.property.class/properties',
      );
      expect(unmountPropCall?.value).toEqual([THIRD_PARTY_PROP_ID]);
      expect(unmountPropCall?.opts).toEqual({ entityId: true, reset: true });

      const unmountExtendsCall = db.upsertBlockPropCalls.find(
        (c) => c.target === survivingUserTagId && c.key === ':logseq.property.class/extends',
      );
      expect(unmountExtendsCall?.value).toEqual([THIRD_PARTY_EXTENDS_ID]);
      expect(unmountExtendsCall?.opts).toEqual({ entityId: true, reset: true });

      const unmountClassesCall = db.upsertBlockPropCalls.find(
        (c) => c.target === survivingUserPropId && c.key === ':logseq.property/classes',
      );
      expect(unmountClassesCall?.value).toEqual([THIRD_PARTY_CLASS_ID]);
      expect(unmountClassesCall?.opts).toEqual({ entityId: true, reset: true });

      await controller.dispose();
    });
  });
});
