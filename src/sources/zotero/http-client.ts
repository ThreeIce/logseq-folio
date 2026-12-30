import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Ref from 'effect/Ref';
import * as Semaphore from 'effect/Semaphore';
import type { ZoteroKeyInfo } from '../../config/local-config';
import { redactError } from '../../dev/redact';
import {
  createDefaultHttpTransport,
  parseRetryAfterMs,
  type HttpResponse,
  type HttpTransportShape,
} from '../http-transport';
import {
  buildZoteroTokenSecrets,
  makeZoteroKeyInvalidError,
  makeZoteroLibraryPermissionDeniedError,
  makeZoteroNetworkError,
  makeZoteroNotFoundError,
  makeZoteroRateLimitError,
  makeZoteroTransientError,
  summarizeZoteroBody,
  type SourceError,
} from './errors';

export const ZOTERO_API_BASE_URL = 'https://api.zotero.org';
export const ZOTERO_API_VERSION = '3';
export const ZOTERO_DEFAULT_PAGE_LIMIT = 100;
export const ZOTERO_MAX_CONCURRENCY = 4;
export const ZOTERO_DEFAULT_MAX_RETRIES = 3;
export const ZOTERO_DEFAULT_MAX_PAGE_RESTARTS = 3;

export interface RawZoteroCreator {
  readonly creatorType?: unknown;
  readonly firstName?: unknown;
  readonly lastName?: unknown;
  readonly name?: unknown;
  readonly [key: string]: unknown;
}

export interface RawZoteroTag {
  readonly tag?: unknown;
  readonly type?: unknown;
  readonly [key: string]: unknown;
}

export interface RawZoteroItemMeta {
  readonly creatorSummary?: unknown;
  readonly parsedDate?: unknown;
  readonly numChildren?: unknown;
  readonly [key: string]: unknown;
}

export interface RawZoteroItemData {
  readonly key?: unknown;
  readonly version?: unknown;
  readonly itemType?: unknown;
  readonly parentItem?: unknown;
  readonly title?: unknown;
  readonly filename?: unknown;
  readonly creators?: unknown;
  readonly abstractNote?: unknown;
  readonly date?: unknown;
  readonly url?: unknown;
  readonly DOI?: unknown;
  readonly ISBN?: unknown;
  readonly citationKey?: unknown;
  readonly publicationTitle?: unknown;
  readonly bookTitle?: unknown;
  readonly proceedingsTitle?: unknown;
  readonly websiteTitle?: unknown;
  readonly blogTitle?: unknown;
  readonly forumTitle?: unknown;
  readonly publisher?: unknown;
  readonly university?: unknown;
  readonly institution?: unknown;
  readonly dateAdded?: unknown;
  readonly dateModified?: unknown;
  readonly tags?: unknown;
  readonly collections?: unknown;
  readonly note?: unknown;
  readonly annotationType?: unknown;
  readonly annotationText?: unknown;
  readonly annotationComment?: unknown;
  readonly annotationPosition?: unknown;
  readonly annotationSortIndex?: unknown;
  readonly annotationPageLabel?: unknown;
  readonly annotationColor?: unknown;
  readonly deleted?: unknown;
  readonly [key: string]: unknown;
}

export interface RawZoteroItem {
  readonly key?: unknown;
  readonly version?: unknown;
  readonly library?: unknown;
  readonly meta?: unknown;
  readonly data?: unknown;
  readonly [key: string]: unknown;
}

export interface RawZoteroCollectionData {
  readonly key?: unknown;
  readonly version?: unknown;
  readonly name?: unknown;
  readonly parentCollection?: unknown;
  readonly deleted?: unknown;
  readonly [key: string]: unknown;
}

export interface RawZoteroCollection {
  readonly key?: unknown;
  readonly version?: unknown;
  readonly meta?: unknown;
  readonly data?: unknown;
  readonly [key: string]: unknown;
}

export interface ZoteroWaitInfo {
  readonly reason: 'rate_limit' | 'transient';
  readonly waitMs: number;
  readonly detail?: string;
}

export interface ZoteroPageInfo {
  readonly start: number;
  readonly pageSize: number;
  readonly totalResults: number | null;
  readonly fetched: number;
}

export interface ZoteroRequestHooks {
  readonly onWait?: (info: ZoteroWaitInfo) => void;
  readonly onPage?: (info: ZoteroPageInfo) => void;
}

export interface ZoteroHttpClientOptions {
  readonly transport?: HttpTransportShape;
  readonly baseUrl?: string;
  readonly maxRetries?: number;
  readonly maxPageRestarts?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly requestTimeoutMs?: number;
}

export interface ZoteroListCollectionsParams {
  readonly since?: number | null;
  readonly limit?: number;
}

export interface ZoteroListItemsParams {
  readonly since?: number | null;
  readonly includeTrashed?: boolean;
  readonly itemKey?: readonly string[];
  readonly itemType?: string;
  readonly limit?: number;
}

export interface ZoteroListItemChildrenParams {
  readonly since?: number | null;
  readonly includeTrashed?: boolean;
  readonly limit?: number;
}

export interface ZoteroFetchAllPagesParams {
  readonly apiKey: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, string | undefined>>;
  readonly sinceVersion?: number | null;
  readonly limit?: number;
  readonly hooks?: ZoteroRequestHooks;
}

export interface ZoteroPaginatedResult<T> {
  readonly notModified: boolean;
  readonly items: readonly T[];
  readonly libraryVersion: number | null;
  readonly totalResults: number;
}

export interface ZoteroDeletedResult {
  readonly notModified: boolean;
  readonly collections: readonly string[];
  readonly items: readonly string[];
  readonly searches: readonly string[];
  readonly tags: readonly string[];
  readonly settings: readonly string[];
  readonly libraryVersion: number | null;
}

interface ParsedZoteroResponse {
  readonly status: number;
  readonly bodyText: string;
  readonly lastModifiedVersion: number | null;
  readonly totalResults: number | null;
  readonly headers: Readonly<Record<string, string>>;
}

interface RawRequestOptions {
  readonly apiKey: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, string | undefined>>;
  readonly ifModifiedSinceVersion?: number | null;
  readonly ifUnmodifiedSinceVersion?: number | null;
  readonly allowPreconditionFailed?: boolean;
  readonly treat404AsAuthInvalid?: boolean;
  readonly notFoundId?: string;
  readonly hooks?: ZoteroRequestHooks;
}

type RemainingPageOutcome<T> =
  | { readonly kind: 'ok'; readonly items: readonly T[]; readonly start: number }
  | { readonly kind: 'conflict' };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getHeader(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const direct = headers[name];
  if (direct !== undefined) {
    return direct;
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

export function parseNonNegativeIntHeader(value: string | undefined): number | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export function parseBackoffMs(value: string | undefined): number | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    return null;
  }
  const seconds = Number(trimmed);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : null;
}

function buildZoteroUrl(
  baseUrl: string,
  path: string,
  query?: Readonly<Record<string, string | undefined>>,
): string {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const normalizedPath = path.startsWith('/') ? path.slice(1) : path;
  const url = new URL(normalizedPath, normalizedBase);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) {
        url.searchParams.set(key, value);
      }
    }
  }
  return url.toString();
}

function toParsedResponse(response: HttpResponse): ParsedZoteroResponse {
  return {
    status: response.status,
    bodyText: response.bodyText,
    lastModifiedVersion: parseNonNegativeIntHeader(
      getHeader(response.headers, 'last-modified-version'),
    ),
    totalResults: parseNonNegativeIntHeader(getHeader(response.headers, 'total-results')),
    headers: response.headers,
  };
}

function parseJsonBody(
  bodyText: string,
  status: number,
  secrets: readonly string[],
): Effect.Effect<unknown, SourceError> {
  return Effect.try({
    try: () => JSON.parse(bodyText) as unknown,
    catch: (error) =>
      makeZoteroTransientError(
        `Zotero API returned invalid JSON: ${redactError(error, secrets)}`,
        { status, code: 'ZOTERO_INVALID_JSON' },
        secrets,
      ),
  });
}

function readStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (trimmed.length > 0) {
        result.push(trimmed);
      }
    }
  }
  return result;
}

function buildItemListQuery(
  params: ZoteroListItemsParams,
): Record<string, string | undefined> {
  const query: Record<string, string | undefined> = { format: 'json' };
  if (params.since !== undefined && params.since !== null) {
    query.since = String(params.since);
  }
  if (params.includeTrashed) {
    query.includeTrashed = '1';
  }
  if (params.itemKey && params.itemKey.length > 0) {
    query.itemKey = params.itemKey.join(',');
  }
  if (params.itemType && params.itemType.trim().length > 0) {
    query.itemType = params.itemType.trim();
  }
  return query;
}

export class ZoteroHttpClient {
  private readonly transport: HttpTransportShape;
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly maxPageRestarts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly requestTimeoutMs: number;
  private readonly semaphore = Semaphore.makeUnsafe(ZOTERO_MAX_CONCURRENCY);
  private readonly cooldownUntilRef = Ref.makeUnsafe(0);

  constructor(options: ZoteroHttpClientOptions = {}) {
    this.transport = options.transport ?? createDefaultHttpTransport();
    this.baseUrl = options.baseUrl ?? ZOTERO_API_BASE_URL;
    this.maxRetries = options.maxRetries ?? ZOTERO_DEFAULT_MAX_RETRIES;
    this.maxPageRestarts = options.maxPageRestarts ?? ZOTERO_DEFAULT_MAX_PAGE_RESTARTS;
    this.baseBackoffMs = options.baseBackoffMs ?? 1000;
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  private computeBackoffMs(attempt: number): number {
    return Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** attempt);
  }

  private waitForCooldown(hooks?: ZoteroRequestHooks): Effect.Effect<void> {
    const cooldownUntilRef = this.cooldownUntilRef;
    return Effect.gen(function* () {
      while (true) {
        const nowMs = yield* Clock.currentTimeMillis;
        const untilMs = yield* Ref.get(cooldownUntilRef);
        if (untilMs <= nowMs) {
          return;
        }
        const waitMs = untilMs - nowMs;
        hooks?.onWait?.({ reason: 'rate_limit', waitMs, detail: 'Backoff cooldown' });
        yield* Effect.sleep(waitMs);
      }
    });
  }

  private extendCooldown(waitMs: number): Effect.Effect<void> {
    if (waitMs <= 0) {
      return Effect.void;
    }
    const cooldownUntilRef = this.cooldownUntilRef;
    return Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const targetMs = nowMs + waitMs;
      yield* Ref.update(cooldownUntilRef, (prev) => Math.max(prev, targetMs));
    });
  }

  private requestRaw(
    options: RawRequestOptions,
  ): Effect.Effect<ParsedZoteroResponse, SourceError> {
    const { transport, baseUrl, maxRetries, requestTimeoutMs, semaphore } = this;
    const computeBackoffMs = (attempt: number) => this.computeBackoffMs(attempt);
    const waitForCooldown = () => this.waitForCooldown(options.hooks);
    const extendCooldown = (waitMs: number) => this.extendCooldown(waitMs);
    return Effect.gen(function* () {
      const secrets = buildZoteroTokenSecrets(options.apiKey);
      const trimmedKey = options.apiKey.trim();
      if (trimmedKey.length === 0) {
        return yield* Effect.fail(makeZoteroKeyInvalidError('Zotero API key is missing', 401));
      }

      const url = buildZoteroUrl(baseUrl, options.path, options.query);
      const headers: Record<string, string> = {
        'Zotero-API-Version': ZOTERO_API_VERSION,
        'Zotero-API-Key': trimmedKey,
        Accept: 'application/json',
      };
      if (
        options.ifModifiedSinceVersion !== undefined &&
        options.ifModifiedSinceVersion !== null
      ) {
        headers['If-Modified-Since-Version'] = String(options.ifModifiedSinceVersion);
      }
      if (
        options.ifUnmodifiedSinceVersion !== undefined &&
        options.ifUnmodifiedSinceVersion !== null
      ) {
        headers['If-Unmodified-Since-Version'] = String(options.ifUnmodifiedSinceVersion);
      }

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        yield* waitForCooldown();
        const transportResult = yield* semaphore.withPermit(
          Effect.gen(function* () {
            yield* waitForCooldown();
            return yield* Effect.result(
              transport.request({
                url,
                method: 'GET',
                headers,
                timeoutMs: requestTimeoutMs,
              }),
            );
          }),
        );

        if (transportResult._tag === 'Failure') {
          const detail = redactError(transportResult.failure.cause, secrets);
          if (attempt < maxRetries) {
            const waitMs = computeBackoffMs(attempt);
            options.hooks?.onWait?.({ reason: 'transient', waitMs, detail });
            yield* Effect.sleep(waitMs);
            continue;
          }
          return yield* Effect.fail(
            makeZoteroNetworkError(
              'Zotero API network error',
              transportResult.failure.cause,
              secrets,
            ),
          );
        }

        const response = transportResult.success;

        if (response.status === 200 || response.status === 304) {
          const backoffMs = parseBackoffMs(getHeader(response.headers, 'backoff'));
          if (backoffMs !== null && backoffMs > 0) {
            yield* extendCooldown(backoffMs);
          }
          return toParsedResponse(response);
        }

        if (response.status === 412 && options.allowPreconditionFailed) {
          const backoffMs = parseBackoffMs(getHeader(response.headers, 'backoff'));
          if (backoffMs !== null && backoffMs > 0) {
            yield* extendCooldown(backoffMs);
          }
          return toParsedResponse(response);
        }

        if (response.status === 401 || response.status === 403) {
          return yield* Effect.fail(
            makeZoteroKeyInvalidError(
              `Zotero API key rejected (HTTP ${response.status})${summarizeZoteroBody(response.bodyText, secrets)}`,
              response.status,
              secrets,
            ),
          );
        }

        if (response.status === 404) {
          if (options.treat404AsAuthInvalid) {
            return yield* Effect.fail(
              makeZoteroKeyInvalidError(
                `Zotero API key not found (HTTP 404)${summarizeZoteroBody(response.bodyText, secrets)}`,
                404,
                secrets,
              ),
            );
          }
          return yield* Effect.fail(
            makeZoteroNotFoundError(
              options.notFoundId ?? options.path,
              `Zotero resource not found (HTTP 404)${summarizeZoteroBody(response.bodyText, secrets)}`,
              secrets,
            ),
          );
        }

        if (response.status === 429 || response.status === 503) {
          const nowMs = yield* Clock.currentTimeMillis;
          const retryAfterMs = parseRetryAfterMs(getHeader(response.headers, 'retry-after'), nowMs);
          const backoffMs = parseBackoffMs(getHeader(response.headers, 'backoff'));
          const waitMs = Math.max(retryAfterMs ?? computeBackoffMs(attempt), backoffMs ?? 0);
          yield* extendCooldown(waitMs);
          const reason = response.status === 429 ? 'rate_limit' : 'transient';
          if (attempt < maxRetries) {
            options.hooks?.onWait?.({ reason, waitMs, detail: `HTTP ${response.status}` });
            yield* Effect.sleep(waitMs);
            continue;
          }
          if (response.status === 429) {
            return yield* Effect.fail(
              makeZoteroRateLimitError(
                `Zotero API rate limited (HTTP 429)${summarizeZoteroBody(response.bodyText, secrets)}`,
                waitMs,
                secrets,
              ),
            );
          }
          return yield* Effect.fail(
            makeZoteroTransientError(
              `Zotero API temporarily unavailable (HTTP 503)${summarizeZoteroBody(response.bodyText, secrets)}`,
              { status: 503, code: 'ZOTERO_HTTP_503', retryAfterMs: waitMs },
              secrets,
            ),
          );
        }

        if (response.status >= 500 && response.status < 600) {
          if (attempt < maxRetries) {
            const waitMs = computeBackoffMs(attempt);
            options.hooks?.onWait?.({ reason: 'transient', waitMs, detail: `HTTP ${response.status}` });
            yield* Effect.sleep(waitMs);
            continue;
          }
          return yield* Effect.fail(
            makeZoteroTransientError(
              `Zotero API server error (HTTP ${response.status})${summarizeZoteroBody(response.bodyText, secrets)}`,
              { status: response.status, code: 'ZOTERO_HTTP_5XX' },
              secrets,
            ),
          );
        }

        return yield* Effect.fail(
          makeZoteroTransientError(
            `Zotero API request failed (HTTP ${response.status})${summarizeZoteroBody(response.bodyText, secrets)}`,
            { status: response.status, code: 'ZOTERO_HTTP_ERROR' },
            secrets,
          ),
        );
      }

      return yield* Effect.fail(
        makeZoteroTransientError('Zotero API request exhausted retries', {
          status: null,
          code: 'ZOTERO_RETRY_EXHAUSTED',
        }),
      );
    });
  }

  getCurrentKey(apiKey: string, hooks?: ZoteroRequestHooks): Effect.Effect<ZoteroKeyInfo, SourceError> {
    const requestRaw = (opts: RawRequestOptions) => this.requestRaw(opts);
    return Effect.gen(function* () {
      const secrets = buildZoteroTokenSecrets(apiKey);
      const response = yield* requestRaw({
        apiKey,
        path: '/keys/current',
        treat404AsAuthInvalid: true,
        hooks,
      });
      const parsed = yield* parseJsonBody(response.bodyText, response.status, secrets);
      if (!isPlainObject(parsed)) {
        return yield* Effect.fail(
          makeZoteroTransientError(
            'Zotero /keys/current payload must be a JSON object',
            { status: response.status, code: 'ZOTERO_INVALID_JSON' },
            secrets,
          ),
        );
      }

      const rawUserId = parsed.userID;
      const userId =
        typeof rawUserId === 'number' && Number.isFinite(rawUserId)
          ? String(rawUserId)
          : typeof rawUserId === 'string' && rawUserId.trim().length > 0
            ? rawUserId.trim()
            : null;
      if (userId === null) {
        return yield* Effect.fail(
          makeZoteroTransientError(
            'Zotero /keys/current payload missing userID',
            { status: response.status, code: 'ZOTERO_INVALID_JSON' },
            secrets,
          ),
        );
      }

      const username =
        typeof parsed.username === 'string' && parsed.username.trim().length > 0
          ? parsed.username.trim()
          : null;
      const access = isPlainObject(parsed.access) ? parsed.access : undefined;
      const userAccess = access && isPlainObject(access.user) ? access.user : undefined;
      const libraryRead = userAccess?.library === true;
      const notesRead = userAccess?.notes === true;

      if (!libraryRead) {
        return yield* Effect.fail(
          makeZoteroLibraryPermissionDeniedError(
            'Zotero API key does not allow library read access',
            secrets,
          ),
        );
      }

      return { userId, username, libraryRead, notesRead };
    });
  }

  fetchAllPages<T>(
    params: ZoteroFetchAllPagesParams,
  ): Effect.Effect<ZoteroPaginatedResult<T>, SourceError> {
    const { maxPageRestarts } = this;
    const requestRaw = (opts: RawRequestOptions) => this.requestRaw(opts);
    const limit = params.limit ?? ZOTERO_DEFAULT_PAGE_LIMIT;
    const sinceVersion = params.sinceVersion ?? null;
    const secrets = buildZoteroTokenSecrets(params.apiKey);

    return Effect.gen(function* () {
      for (let restart = 0; restart <= maxPageRestarts; restart += 1) {
        const page0 = yield* requestRaw({
          apiKey: params.apiKey,
          path: params.path,
          query: {
            ...params.query,
            limit: String(limit),
            start: '0',
          },
          ifModifiedSinceVersion: sinceVersion,
          hooks: params.hooks,
        });

        if (page0.status === 304) {
          return {
            notModified: true,
            items: [],
            libraryVersion: sinceVersion,
            totalResults: 0,
          };
        }

        const page0Json = yield* parseJsonBody(page0.bodyText, page0.status, secrets);
        if (!Array.isArray(page0Json)) {
          return yield* Effect.fail(
            makeZoteroTransientError(
              `Zotero ${params.path} payload must be a JSON array`,
              { status: page0.status, code: 'ZOTERO_INVALID_JSON' },
              secrets,
            ),
          );
        }
        const page0Items = page0Json as T[];
        const page0Version = page0.lastModifiedVersion;
        const totalResults = page0.totalResults;

        params.hooks?.onPage?.({
          start: 0,
          pageSize: page0Items.length,
          totalResults,
          fetched: page0Items.length,
        });

        const offsets: number[] = [];
        if (totalResults !== null) {
          for (let start = limit; start < totalResults; start += limit) {
            offsets.push(start);
          }
          if (offsets.length === 0) {
            return {
              notModified: false,
              items: page0Items,
              libraryVersion: page0Version,
              totalResults,
            };
          }

          let fetchedCount = page0Items.length;
          let pageConflicted = false;
          const outcomes = yield* Effect.forEach(
            offsets,
            (start): Effect.Effect<RemainingPageOutcome<T>, SourceError> =>
              Effect.gen(function* () {
                if (pageConflicted) {
                  return { kind: 'conflict' };
                }
                const page = yield* requestRaw({
                  apiKey: params.apiKey,
                  path: params.path,
                  query: {
                    ...params.query,
                    limit: String(limit),
                    start: String(start),
                  },
                  ifUnmodifiedSinceVersion: page0Version,
                  allowPreconditionFailed: true,
                  hooks: params.hooks,
                });

                if (page.status === 412 || page.lastModifiedVersion !== page0Version) {
                  pageConflicted = true;
                  return { kind: 'conflict' };
                }

                const pageJson = yield* parseJsonBody(page.bodyText, page.status, secrets);
                if (!Array.isArray(pageJson)) {
                  return yield* Effect.fail(
                    makeZoteroTransientError(
                      `Zotero ${params.path} payload must be a JSON array`,
                      { status: page.status, code: 'ZOTERO_INVALID_JSON' },
                      secrets,
                    ),
                  );
                }

                const pageItems = pageJson as T[];
                fetchedCount += pageItems.length;
                params.hooks?.onPage?.({
                  start,
                  pageSize: pageItems.length,
                  totalResults,
                  fetched: fetchedCount,
                });
                return { kind: 'ok', items: pageItems, start };
              }),
            { concurrency: ZOTERO_MAX_CONCURRENCY },
          );

          if (outcomes.some((outcome) => outcome.kind === 'conflict')) {
            continue;
          }

          const allItems: T[] = [...page0Items];
          for (const outcome of outcomes) {
            if (outcome.kind === 'ok') {
              allItems.push(...outcome.items);
            }
          }
          return {
            notModified: false,
            items: allItems,
            libraryVersion: page0Version,
            totalResults,
          };
        }

        const allItems: T[] = [...page0Items];
        if (page0Items.length < limit) {
          return {
            notModified: false,
            items: allItems,
            libraryVersion: page0Version,
            totalResults: allItems.length,
          };
        }

        let conflicted = false;
        for (let start = limit; ; start += limit) {
          const page = yield* requestRaw({
            apiKey: params.apiKey,
            path: params.path,
            query: {
              ...params.query,
              limit: String(limit),
              start: String(start),
            },
            ifUnmodifiedSinceVersion: page0Version,
            allowPreconditionFailed: true,
            hooks: params.hooks,
          });
          if (page.status === 412 || page.lastModifiedVersion !== page0Version) {
            conflicted = true;
            break;
          }
          const pageJson = yield* parseJsonBody(page.bodyText, page.status, secrets);
          if (!Array.isArray(pageJson)) {
            return yield* Effect.fail(
              makeZoteroTransientError(
                `Zotero ${params.path} payload must be a JSON array`,
                { status: page.status, code: 'ZOTERO_INVALID_JSON' },
                secrets,
              ),
            );
          }
          const pageItems = pageJson as T[];
          allItems.push(...pageItems);
          params.hooks?.onPage?.({
            start,
            pageSize: pageItems.length,
            totalResults: null,
            fetched: allItems.length,
          });
          if (pageItems.length < limit) {
            break;
          }
        }

        if (conflicted) {
          continue;
        }

        return {
          notModified: false,
          items: allItems,
          libraryVersion: page0Version,
          totalResults: allItems.length,
        };
      }

      return yield* Effect.fail(
        makeZoteroTransientError(
          `Zotero library version changed during pagination for ${params.path} after ${maxPageRestarts} restarts`,
          { status: 412, code: 'ZOTERO_PAGINATION_VERSION_CONFLICT' },
          secrets,
        ),
      );
    });
  }

  listCollections(
    apiKey: string,
    userId: string,
    params: ZoteroListCollectionsParams = {},
    hooks?: ZoteroRequestHooks,
  ): Effect.Effect<ZoteroPaginatedResult<RawZoteroCollection>, SourceError> {
    const query: Record<string, string | undefined> = { format: 'json' };
    if (params.since !== undefined && params.since !== null) {
      query.since = String(params.since);
    }
    return this.fetchAllPages<RawZoteroCollection>({
      apiKey,
      path: `/users/${encodeURIComponent(userId)}/collections`,
      query,
      sinceVersion: params.since ?? null,
      limit: params.limit,
      hooks,
    });
  }

  listItems(
    apiKey: string,
    userId: string,
    params: ZoteroListItemsParams = {},
    hooks?: ZoteroRequestHooks,
  ): Effect.Effect<ZoteroPaginatedResult<RawZoteroItem>, SourceError> {
    return this.fetchAllPages<RawZoteroItem>({
      apiKey,
      path: `/users/${encodeURIComponent(userId)}/items`,
      query: buildItemListQuery(params),
      sinceVersion: params.since ?? null,
      limit: params.limit,
      hooks,
    });
  }

  listTopItems(
    apiKey: string,
    userId: string,
    params: ZoteroListItemsParams = {},
    hooks?: ZoteroRequestHooks,
  ): Effect.Effect<ZoteroPaginatedResult<RawZoteroItem>, SourceError> {
    return this.fetchAllPages<RawZoteroItem>({
      apiKey,
      path: `/users/${encodeURIComponent(userId)}/items/top`,
      query: buildItemListQuery(params),
      sinceVersion: params.since ?? null,
      limit: params.limit,
      hooks,
    });
  }

  listCollectionTopItems(
    apiKey: string,
    userId: string,
    collectionKey: string,
    params: ZoteroListItemsParams = {},
    hooks?: ZoteroRequestHooks,
  ): Effect.Effect<ZoteroPaginatedResult<RawZoteroItem>, SourceError> {
    return this.fetchAllPages<RawZoteroItem>({
      apiKey,
      path: `/users/${encodeURIComponent(userId)}/collections/${encodeURIComponent(collectionKey)}/items/top`,
      query: buildItemListQuery(params),
      sinceVersion: params.since ?? null,
      limit: params.limit,
      hooks,
    });
  }

  getItem(
    apiKey: string,
    userId: string,
    itemKey: string,
    hooks?: ZoteroRequestHooks,
  ): Effect.Effect<RawZoteroItem, SourceError> {
    const requestRaw = (opts: RawRequestOptions) => this.requestRaw(opts);
    return Effect.gen(function* () {
      const secrets = buildZoteroTokenSecrets(apiKey);
      const response = yield* requestRaw({
        apiKey,
        path: `/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(itemKey)}`,
        query: { format: 'json' },
        notFoundId: itemKey,
        hooks,
      });
      const parsed = yield* parseJsonBody(response.bodyText, response.status, secrets);
      if (!isPlainObject(parsed)) {
        return yield* Effect.fail(
          makeZoteroTransientError(
            `Zotero item ${itemKey} payload must be a JSON object`,
            { status: response.status, code: 'ZOTERO_INVALID_JSON' },
            secrets,
          ),
        );
      }
      return parsed as RawZoteroItem;
    });
  }

  listItemChildren(
    apiKey: string,
    userId: string,
    itemKey: string,
    params: ZoteroListItemChildrenParams = {},
    hooks?: ZoteroRequestHooks,
  ): Effect.Effect<ZoteroPaginatedResult<RawZoteroItem>, SourceError> {
    const query: Record<string, string | undefined> = { format: 'json' };
    if (params.since !== undefined && params.since !== null) {
      query.since = String(params.since);
    }
    if (params.includeTrashed) {
      query.includeTrashed = '1';
    }
    return this.fetchAllPages<RawZoteroItem>({
      apiKey,
      path: `/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(itemKey)}/children`,
      query,
      sinceVersion: params.since ?? null,
      limit: params.limit,
      hooks,
    });
  }

  getDeleted(
    apiKey: string,
    userId: string,
    since: number,
    hooks?: ZoteroRequestHooks,
  ): Effect.Effect<ZoteroDeletedResult, SourceError> {
    const requestRaw = (opts: RawRequestOptions) => this.requestRaw(opts);
    return Effect.gen(function* () {
      const secrets = buildZoteroTokenSecrets(apiKey);
      const response = yield* requestRaw({
        apiKey,
        path: `/users/${encodeURIComponent(userId)}/deleted`,
        query: { since: String(since) },
        ifModifiedSinceVersion: since,
        hooks,
      });
      if (response.status === 304) {
        return {
          notModified: true,
          collections: [],
          items: [],
          searches: [],
          tags: [],
          settings: [],
          libraryVersion: since,
        };
      }
      const parsed = yield* parseJsonBody(response.bodyText, response.status, secrets);
      if (!isPlainObject(parsed)) {
        return yield* Effect.fail(
          makeZoteroTransientError(
            'Zotero /deleted payload must be a JSON object',
            { status: response.status, code: 'ZOTERO_INVALID_JSON' },
            secrets,
          ),
        );
      }
      return {
        notModified: false,
        collections: readStringArray(parsed.collections),
        items: readStringArray(parsed.items),
        searches: readStringArray(parsed.searches),
        tags: readStringArray(parsed.tags),
        settings: readStringArray(parsed.settings),
        libraryVersion: response.lastModifiedVersion,
      };
    });
  }
}
