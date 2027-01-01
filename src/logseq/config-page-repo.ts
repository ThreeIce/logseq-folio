import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import {
  parseGraphSharedConfig,
  serializeGraphSharedConfig,
  type GraphSharedConfigV3,
} from '../config/graph-config';
import { INTERNAL_PROPS } from '../domain/schema-specs';
import { getMessages } from '../i18n/dictionary';
import { DEFAULT_LOCALE, type SupportedLocale } from '../i18n/locale';
import {
  buildActivePageQuery,
  getActivePage,
  hasAnyPageTitleIncludingRecycled,
  isRecycledRecord,
  runActiveDatascriptQuery,
} from './active-graph';
import { decodeJsonPropertyValue } from './codecs';
import { LogseqSdk, type LogseqSdkError, trySdkPromise } from './logseq-sdk';
import { ensureInternalProperty } from './schema-manager';

export const DEFAULT_CONFIG_PAGE_TITLE = 'Logseq Folio Config';

const FIND_CONFIG_PAGE_ACTIVE_QUERY = buildActivePageQuery({
  findClause: `(pull ?p [:db/id :block/uuid :block/title :block/created-at :logseq.property/created-at :logseq.property/deleted-at ${INTERNAL_PROPS.config.ident}])`,
  pageVar: '?p',
  whereBody: `[?p ${INTERNAL_PROPS.config.ident} _]`,
});

export class ConfigPageRepoError extends Schema.TaggedError<ConfigPageRepoError>()(
  'ConfigPageRepoError',
  {
    operation: Schema.String,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ConfigPageRecord {
  readonly pageUuid: string;
  readonly pageEntityId: number;
  readonly title: string;
  readonly rawConfig: unknown;
}

export type LoadSharedConfigResult =
  | null
  | {
      readonly pageUuid: string;
      readonly pageEntityId: number;
      readonly title: string;
      readonly config: GraphSharedConfigV3;
      readonly error?: undefined;
      readonly errorKind?: undefined;
    }
  | {
      readonly pageUuid: string;
      readonly pageEntityId: number;
      readonly title: string;
      readonly config?: undefined;
      readonly error: string;
      readonly errorKind: 'json_decode' | 'schema_parse';
    };

export interface SaveSharedConfigOptions {
  readonly locale?: SupportedLocale;
  readonly noticeText?: string;
}

export interface SaveSharedConfigResult {
  readonly pageUuid: string;
  readonly pageEntityId: number;
  readonly title: string;
  readonly created: boolean;
  readonly writeCalls: number;
}

type RawRecord = Record<string, unknown>;

function isPlainRecord(value: unknown): value is RawRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readAttr(record: RawRecord, ...keys: readonly string[]): unknown {
  for (const key of keys) {
    if (key in record && record[key] !== undefined) {
      return record[key];
    }
    const bare = key.startsWith(':') ? key.slice(1) : key;
    if (bare in record && record[bare] !== undefined) {
      return record[bare];
    }
  }
  return undefined;
}

function readUuid(record: RawRecord): string {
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

export function findConfigPage(): Effect.Effect<ConfigPageRecord | null, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const rows = yield* runActiveDatascriptQuery<unknown>(
      'DB.datascriptQuery(findConfigPage)',
      FIND_CONFIG_PAGE_ACTIVE_QUERY,
    );
    if (!Array.isArray(rows) || rows.length === 0) {
      return null;
    }

    interface Candidate {
      readonly pageEntityId: number;
      readonly pageUuid: string;
      readonly title: string;
      readonly createdAt: number;
      readonly rawConfig: unknown;
    }

    const candidates: Candidate[] = [];
    for (const row of rows) {
      const record = Array.isArray(row) ? row[0] : row;
      if (!isPlainRecord(record) || isRecycledRecord(record)) {
        continue;
      }
      const rawId = readAttr(record, ':db/id', 'id');
      const entityId = typeof rawId === 'number' && Number.isInteger(rawId) ? rawId : null;
      const uuid = readUuid(record);
      if (entityId === null || uuid.length === 0) {
        continue;
      }
      const rawTitle = readAttr(record, ':block/title', 'title');
      const title = typeof rawTitle === 'string' ? rawTitle : '';
      const rawCreated = readAttr(
        record,
        ':logseq.property/created-at',
        ':block/created-at',
        'created-at',
        'createdAt',
      );
      const createdAt =
        typeof rawCreated === 'number' && Number.isFinite(rawCreated)
          ? rawCreated
          : Number.POSITIVE_INFINITY;
      const rawConfig = readAttr(record, INTERNAL_PROPS.config.ident);

      candidates.push({
        pageEntityId: entityId,
        pageUuid: uuid,
        title,
        createdAt,
        rawConfig,
      });
    }

    if (candidates.length === 0) {
      return null;
    }

    candidates.sort((a, b) => {
      if (a.createdAt !== b.createdAt) {
        return a.createdAt - b.createdAt;
      }
      return a.pageEntityId - b.pageEntityId;
    });

    const winner = candidates[0];
    if (!winner) {
      return null;
    }

    return {
      pageUuid: winner.pageUuid,
      pageEntityId: winner.pageEntityId,
      title: winner.title,
      rawConfig: winner.rawConfig,
    };
  });
}

export function loadSharedConfig(): Effect.Effect<
  LoadSharedConfigResult,
  LogseqSdkError,
  LogseqSdk
> {
  return Effect.gen(function* () {
    const found = yield* findConfigPage();
    if (!found) {
      return null;
    }

    const decoded =
      typeof found.rawConfig === 'string'
        ? decodeJsonPropertyValue(found.rawConfig)
        : found.rawConfig;
    if (decoded === null) {
      return {
        pageUuid: found.pageUuid,
        pageEntityId: found.pageEntityId,
        title: found.title,
        error: 'Failed to decode graph shared config JSON value',
        errorKind: 'json_decode',
      };
    }

    const parsed = parseGraphSharedConfig(decoded);
    if (!parsed.ok) {
      return {
        pageUuid: found.pageUuid,
        pageEntityId: found.pageEntityId,
        title: found.title,
        error: parsed.error,
        errorKind: 'schema_parse',
      };
    }

    return {
      pageUuid: found.pageUuid,
      pageEntityId: found.pageEntityId,
      title: found.title,
      config: parsed.value,
    };
  });
}

function resolveAvailableConfigPageTitle(): Effect.Effect<string, LogseqSdkError, LogseqSdk> {
  return Effect.gen(function* () {
    const baseExists = yield* hasAnyPageTitleIncludingRecycled(DEFAULT_CONFIG_PAGE_TITLE);
    if (!baseExists) {
      return DEFAULT_CONFIG_PAGE_TITLE;
    }
    for (let i = 1; i <= 50; i += 1) {
      const candidate = `${DEFAULT_CONFIG_PAGE_TITLE} (${i})`;
      const exists = yield* hasAnyPageTitleIncludingRecycled(candidate);
      if (!exists) {
        return candidate;
      }
    }
    return `${DEFAULT_CONFIG_PAGE_TITLE} (${Date.now().toString(36)})`;
  });
}

export function saveSharedConfig(
  config: GraphSharedConfigV3,
  existingPageUuid?: string,
  options?: SaveSharedConfigOptions,
): Effect.Effect<SaveSharedConfigResult, LogseqSdkError | ConfigPageRepoError, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    let writeCalls = 0;

    const propResult = yield* ensureInternalProperty(INTERNAL_PROPS.config);
    writeCalls += propResult.writeCalls;

    let targetPageUuid: string | null = null;
    let targetPageEntityId = 0;
    let targetTitle = DEFAULT_CONFIG_PAGE_TITLE;
    let created = false;

    if (existingPageUuid) {
      const existingPage = yield* getActivePage(existingPageUuid);
      if (existingPage) {
        targetPageUuid = existingPage.uuid;
        targetPageEntityId = existingPage.id;
        targetTitle = existingPage.title ?? existingPage.name ?? DEFAULT_CONFIG_PAGE_TITLE;
      }
    }

    if (targetPageUuid === null) {
      const found = yield* findConfigPage();
      if (found) {
        targetPageUuid = found.pageUuid;
        targetPageEntityId = found.pageEntityId;
        targetTitle = found.title;
      }
    }

    if (targetPageUuid === null) {
      const title = yield* resolveAvailableConfigPageTitle();
      const createdPage = yield* trySdkPromise('Editor.createPage', () =>
        sdk.Editor.createPage(title, undefined, { redirect: false }),
      );
      if (!createdPage) {
        return yield* Effect.fail(
          new ConfigPageRepoError({
            operation: 'Editor.createPage',
            message: `Failed to create config page "${title}"`,
          }),
        );
      }
      writeCalls += 1;
      created = true;
      targetPageUuid = createdPage.uuid;
      targetPageEntityId = createdPage.id;
      targetTitle = createdPage.title ?? title;

      const noticeText =
        options?.noticeText ??
        getMessages(options?.locale ?? DEFAULT_LOCALE).configPage.noticeText;
      const pageUuidForNotice = targetPageUuid;
      yield* trySdkPromise('Editor.insertBlock', () =>
        sdk.Editor.insertBlock(pageUuidForNotice, noticeText, { sibling: false }),
      );
      writeCalls += 1;
    }

    const serialized = serializeGraphSharedConfig(config);
    const finalPageUuid = targetPageUuid;
    yield* trySdkPromise('Editor.upsertBlockProperty', () =>
      sdk.Editor.upsertBlockProperty(finalPageUuid, INTERNAL_PROPS.config.ident, serialized),
    );
    writeCalls += 1;

    return {
      pageUuid: finalPageUuid,
      pageEntityId: targetPageEntityId,
      title: targetTitle,
      created,
      writeCalls,
    };
  });
}
