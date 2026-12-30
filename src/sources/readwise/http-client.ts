import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Ref from 'effect/Ref';
import * as Semaphore from 'effect/Semaphore';
import { redactError } from '../../dev/redact';
import {
  createDefaultHttpTransport,
  createFetchTransport,
  createLogseqNetTransport,
  HttpTransport,
  HttpTransportError,
  parseRetryAfterMs,
  type HttpRequest,
  type HttpResponse,
  type HttpTransportShape,
  type LogseqNetLike,
  type LogseqNetResponseLike,
} from '../http-transport';
import {
  buildTokenSecrets,
  makeReadwiseAuthError,
  makeReadwiseNetworkError,
  makeReadwiseRateLimitError,
  makeReadwiseTransientError,
  summarizeBody,
  type SourceError,
} from './errors';

export {
  createDefaultHttpTransport,
  createFetchTransport,
  createLogseqNetTransport,
  HttpTransport,
  HttpTransportError,
  parseRetryAfterMs,
  type HttpTransportShape,
  type LogseqNetLike,
  type LogseqNetResponseLike,
  type HttpRequest as ReaderHttpRequest,
  type HttpResponse as ReaderHttpResponse,
};

export const READWISE_API_BASE_URL = 'https://readwise.io';

export type ReaderLocationFilter = 'new' | 'later' | 'shortlist' | 'archive' | 'feed';

export interface ReaderListHooks {
  readonly onWait?: (info: {
    readonly reason: 'throttle' | 'rate_limit' | 'retry';
    readonly waitMs: number;
    readonly detail?: string;
  }) => void;
}

export interface ReaderListParams {
  readonly updatedAfter?: string;
  readonly pageCursor?: string;
  readonly id?: string;
  readonly location?: ReaderLocationFilter | (string & {});
  readonly category?: string;
}

export interface RawReaderItem {
  readonly id?: unknown;
  readonly parent_id?: unknown;
  readonly category?: unknown;
  readonly location?: unknown;
  readonly location_offset?: unknown;
  readonly title?: unknown;
  readonly author?: unknown;
  readonly source_url?: unknown;
  readonly site_name?: unknown;
  readonly summary?: unknown;
  readonly published_date?: unknown;
  readonly saved_at?: unknown;
  readonly created_at?: unknown;
  readonly updated_at?: unknown;
  readonly url?: unknown;
  readonly notes?: unknown;
  readonly tags?: unknown;
  readonly content?: unknown;
  readonly [key: string]: unknown;
}

export interface ReaderListPageResponse {
  readonly count: number;
  readonly nextPageCursor: string | null;
  readonly results: readonly RawReaderItem[];
}

export interface ReaderHttpClientOptions {
  readonly transport?: HttpTransportShape;
  readonly baseUrl?: string;
  readonly minListIntervalMs?: number;
  readonly maxListRequestsPerWindow?: number;
  readonly rateLimitWindowMs?: number;
  readonly maxRetries?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly requestTimeoutMs?: number;
}

export function buildReaderListUrl(baseUrl: string, params: ReaderListParams): string {
  const url = new URL('/api/v3/list/', baseUrl);
  if (params.updatedAfter && params.updatedAfter.trim().length > 0) {
    url.searchParams.set('updatedAfter', params.updatedAfter.trim());
  }
  if (params.pageCursor && params.pageCursor.trim().length > 0) {
    url.searchParams.set('pageCursor', params.pageCursor.trim());
  }
  if (params.id && params.id.trim().length > 0) {
    url.searchParams.set('id', params.id.trim());
  }
  if (params.location && params.location.trim().length > 0) {
    url.searchParams.set('location', params.location.trim());
  }
  if (params.category && params.category.trim().length > 0) {
    url.searchParams.set('category', params.category.trim());
  }
  url.searchParams.set('withHtmlContent', 'false');
  return url.toString();
}

interface RateLimitState {
  readonly lastRequestAtMs: number | null;
  readonly timestampsMs: readonly number[];
}

function createSlidingWindowRateLimiter(config: {
  readonly minIntervalMs: number;
  readonly maxRequestsPerWindow: number;
  readonly windowMs: number;
}) {
  const stateRef = Ref.makeUnsafe<RateLimitState>({
    lastRequestAtMs: null,
    timestampsMs: [],
  });
  const sem = Semaphore.makeUnsafe(1);

  const prune = (timestampsMs: readonly number[], nowMs: number): readonly number[] => {
    if (config.maxRequestsPerWindow <= 0 || config.windowMs <= 0) {
      return [];
    }
    const cutoff = nowMs - config.windowMs;
    let firstValid = 0;
    while (firstValid < timestampsMs.length && timestampsMs[firstValid]! <= cutoff) {
      firstValid += 1;
    }
    return firstValid === 0 ? timestampsMs : timestampsMs.slice(firstValid);
  };

  const acquireSlot = (hooks?: ReaderListHooks): Effect.Effect<void> =>
    sem.withPermit(
      Effect.gen(function* () {
        while (true) {
          const nowMs = yield* Clock.currentTimeMillis;
          const current = yield* Ref.get(stateRef);
          const pruned = prune(current.timestampsMs, nowMs);

          if (
            config.maxRequestsPerWindow > 0 &&
            config.windowMs > 0 &&
            pruned.length >= config.maxRequestsPerWindow
          ) {
            const waitMs = Math.max(1, pruned[0]! + config.windowMs - nowMs);
            if (waitMs >= 1000) {
              hooks?.onWait?.({ reason: 'throttle', waitMs });
            }
            yield* Effect.sleep(waitMs);
            continue;
          }

          if (current.lastRequestAtMs !== null && config.minIntervalMs > 0) {
            const elapsed = nowMs - current.lastRequestAtMs;
            if (elapsed < config.minIntervalMs) {
              const waitMs = config.minIntervalMs - elapsed;
              if (waitMs >= 1000) {
                hooks?.onWait?.({ reason: 'throttle', waitMs });
              }
              yield* Effect.sleep(waitMs);
              continue;
            }
          }

          const nextTimestamps =
            config.maxRequestsPerWindow > 0 && config.windowMs > 0
              ? [...pruned, nowMs]
              : pruned;
          yield* Ref.set(stateRef, {
            lastRequestAtMs: nowMs,
            timestampsMs: nextTimestamps,
          });
          return;
        }
      }),
    );

  const recordRetryRequest = (): Effect.Effect<void> =>
    sem.withPermit(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const current = yield* Ref.get(stateRef);
        const pruned = prune(current.timestampsMs, nowMs);
        const nextTimestamps =
          config.maxRequestsPerWindow > 0 && config.windowMs > 0
            ? [...pruned, nowMs]
            : pruned;
        yield* Ref.set(stateRef, {
          lastRequestAtMs: nowMs,
          timestampsMs: nextTimestamps,
        });
      }),
    );

  return { acquireSlot, recordRetryRequest };
}

export class ReaderHttpClient {
  private readonly transport: HttpTransportShape;
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly requestTimeoutMs: number;
  private readonly rateLimiter: ReturnType<typeof createSlidingWindowRateLimiter>;

  constructor(options: ReaderHttpClientOptions = {}) {
    this.transport = options.transport ?? createDefaultHttpTransport();
    this.baseUrl = options.baseUrl ?? READWISE_API_BASE_URL;
    this.maxRetries = options.maxRetries ?? 3;
    this.baseBackoffMs = options.baseBackoffMs ?? 1000;
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.rateLimiter = createSlidingWindowRateLimiter({
      minIntervalMs: options.minListIntervalMs ?? 350,
      maxRequestsPerWindow: options.maxListRequestsPerWindow ?? 18,
      windowMs: options.rateLimitWindowMs ?? 60_000,
    });
  }

  private computeBackoffMs(attempt: number): number {
    return Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** attempt);
  }

  verifyAuth(token: string): Effect.Effect<boolean, SourceError> {
    const { transport, baseUrl, requestTimeoutMs } = this;
    return Effect.gen(function* () {
      const secrets = buildTokenSecrets(token);
      const trimmedToken = token.trim();
      if (trimmedToken.length === 0) {
        return yield* Effect.fail(makeReadwiseAuthError('Readwise access token is missing'));
      }

      const url = new URL('/api/v2/auth/', baseUrl).toString();
      const response = yield* transport
        .request({
          url,
          method: 'GET',
          headers: {
            Authorization: `Token ${trimmedToken}`,
          },
          timeoutMs: requestTimeoutMs,
        })
        .pipe(
          Effect.mapError((error) =>
            makeReadwiseNetworkError('Readwise auth network error', error.cause, secrets),
          ),
        );

      if (response.status === 204) {
        return true;
      }
      if (response.status === 401) {
        return yield* Effect.fail(
          makeReadwiseAuthError(
            `Readwise access token rejected (HTTP 401)${summarizeBody(response.bodyText, secrets)}`,
            secrets,
          ),
        );
      }
      if (response.status === 403) {
        return yield* Effect.fail(
          makeReadwiseTransientError(
            `Readwise auth request forbidden (HTTP 403)${summarizeBody(response.bodyText, secrets)}`,
            { status: 403, code: 'READER_HTTP_403' },
            secrets,
          ),
        );
      }
      if (response.status === 429) {
        const nowMs = yield* Clock.currentTimeMillis;
        const retryAfterMs = parseRetryAfterMs(response.headers['retry-after'], nowMs);
        return yield* Effect.fail(
          makeReadwiseRateLimitError(
            `Unexpected Readwise auth status (HTTP 429)${summarizeBody(response.bodyText, secrets)}`,
            retryAfterMs,
            secrets,
          ),
        );
      }
      return yield* Effect.fail(
        makeReadwiseTransientError(
          `Unexpected Readwise auth status (HTTP ${response.status})${summarizeBody(response.bodyText, secrets)}`,
          {
            status: response.status,
            code: response.status >= 500 ? 'READER_HTTP_5XX' : 'READER_HTTP_ERROR',
          },
          secrets,
        ),
      );
    });
  }

  listPage(
    token: string,
    params: ReaderListParams = {},
    hooks?: ReaderListHooks,
  ): Effect.Effect<ReaderListPageResponse, SourceError> {
    const {
      transport,
      baseUrl,
      maxRetries,
      requestTimeoutMs,
      rateLimiter,
    } = this;
    const computeBackoffMs = (attempt: number) => this.computeBackoffMs(attempt);
    return Effect.gen(function* () {
      const secrets = buildTokenSecrets(token);
      const trimmedToken = token.trim();
      if (trimmedToken.length === 0) {
        return yield* Effect.fail(makeReadwiseAuthError('Readwise access token is missing'));
      }

      const url = buildReaderListUrl(baseUrl, params);

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        if (attempt === 0) {
          yield* rateLimiter.acquireSlot(hooks);
        } else {
          yield* rateLimiter.recordRetryRequest();
        }

        const transportResult = yield* Effect.result(
          transport.request({
            url,
            method: 'GET',
            headers: {
              Authorization: `Token ${trimmedToken}`,
              Accept: 'application/json',
            },
            timeoutMs: requestTimeoutMs,
          }),
        );

        if (transportResult._tag === 'Failure') {
          const detail = redactError(transportResult.failure.cause, secrets);
          if (attempt < maxRetries) {
            const waitMs = computeBackoffMs(attempt);
            hooks?.onWait?.({ reason: 'retry', waitMs, detail });
            yield* Effect.sleep(waitMs);
            continue;
          }
          return yield* Effect.fail(
            makeReadwiseNetworkError(
              'Readwise Reader list network error',
              transportResult.failure.cause,
              secrets,
            ),
          );
        }

        const response = transportResult.success;

        if (response.status === 401) {
          return yield* Effect.fail(
            makeReadwiseAuthError(
              `Readwise access token rejected (HTTP 401)${summarizeBody(response.bodyText, secrets)}`,
              secrets,
            ),
          );
        }

        if (response.status === 403) {
          return yield* Effect.fail(
            makeReadwiseTransientError(
              `Readwise Reader request forbidden (HTTP 403)${summarizeBody(response.bodyText, secrets)}`,
              { status: 403, code: 'READER_HTTP_403' },
              secrets,
            ),
          );
        }

        if (response.status === 429) {
          const nowMs = yield* Clock.currentTimeMillis;
          const retryAfterMs =
            parseRetryAfterMs(response.headers['retry-after'], nowMs) ??
            Math.max(5000, computeBackoffMs(attempt));
          if (attempt < maxRetries) {
            hooks?.onWait?.({ reason: 'rate_limit', waitMs: retryAfterMs, detail: 'HTTP 429' });
            yield* Effect.sleep(retryAfterMs);
            continue;
          }
          return yield* Effect.fail(
            makeReadwiseRateLimitError(
              `Readwise Reader rate limited (HTTP 429)${summarizeBody(response.bodyText, secrets)}`,
              retryAfterMs,
              secrets,
            ),
          );
        }

        if (response.status >= 500 && response.status < 600) {
          if (attempt < maxRetries) {
            const waitMs = computeBackoffMs(attempt);
            hooks?.onWait?.({ reason: 'retry', waitMs, detail: `HTTP ${response.status}` });
            yield* Effect.sleep(waitMs);
            continue;
          }
          return yield* Effect.fail(
            makeReadwiseTransientError(
              `Readwise Reader server error (HTTP ${response.status})${summarizeBody(response.bodyText, secrets)}`,
              { status: response.status, code: 'READER_HTTP_5XX' },
              secrets,
            ),
          );
        }

        if (response.status < 200 || response.status >= 300) {
          return yield* Effect.fail(
            makeReadwiseTransientError(
              `Readwise Reader request failed (HTTP ${response.status})${summarizeBody(response.bodyText, secrets)}`,
              { status: response.status, code: 'READER_HTTP_ERROR' },
              secrets,
            ),
          );
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(response.bodyText);
        } catch (error) {
          return yield* Effect.fail(
            makeReadwiseTransientError(
              `Readwise Reader returned invalid JSON: ${redactError(error, secrets)}`,
              { status: response.status, code: 'READER_INVALID_JSON' },
              secrets,
            ),
          );
        }

        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return yield* Effect.fail(
            makeReadwiseTransientError(
              'Readwise Reader response payload must be a JSON object',
              { status: response.status, code: 'READER_INVALID_JSON' },
              secrets,
            ),
          );
        }

        const payload = parsed as {
          count?: unknown;
          nextPageCursor?: unknown;
          results?: unknown;
        };

        if (!Array.isArray(payload.results)) {
          return yield* Effect.fail(
            makeReadwiseTransientError(
              'Readwise Reader response missing results array',
              { status: response.status, code: 'READER_INVALID_JSON' },
              secrets,
            ),
          );
        }

        const nextPageCursor =
          typeof payload.nextPageCursor === 'string' && payload.nextPageCursor.length > 0
            ? payload.nextPageCursor
            : null;
        const count = typeof payload.count === 'number' ? payload.count : payload.results.length;

        return {
          count,
          nextPageCursor,
          results: payload.results as RawReaderItem[],
        };
      }

      return yield* Effect.fail(
        makeReadwiseTransientError('Readwise Reader request exhausted retries', {
          status: null,
          code: 'READER_RETRY_EXHAUSTED',
        }),
      );
    });
  }
}

export function makeReaderHttpClient(
  options: Omit<ReaderHttpClientOptions, 'transport'> = {},
): Effect.Effect<ReaderHttpClient, never, HttpTransport> {
  return Effect.gen(function* () {
    const transport = yield* HttpTransport;
    return new ReaderHttpClient({ ...options, transport });
  });
}
