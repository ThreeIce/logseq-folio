import { redactError, redactText } from '../dev/redact';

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

export interface ReaderHttpRequest {
  readonly url: string;
  readonly method: 'GET';
  readonly headers: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface ReaderHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
}

export interface ReaderTransport {
  request(req: ReaderHttpRequest): Promise<ReaderHttpResponse>;
}

export interface LogseqNetResponseLike {
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  text?: () => Promise<string>;
}

export interface LogseqNetLike {
  request(options: {
    url: string;
    method?: 'GET';
    headers?: Record<string, string>;
    responseType?: 'text';
    timeout?: number;
    retry?: number;
    cache?: boolean;
    signal?: AbortSignal;
  }): Promise<LogseqNetResponseLike>;
}

export class ReaderAuthError extends Error {
  readonly code = 'READER_AUTH_INVALID';
  readonly status = 401;

  constructor(message: string) {
    super(message);
    this.name = 'ReaderAuthError';
  }
}

export interface ReaderTransientErrorOptions {
  readonly status?: number | null;
  readonly code?: string;
  readonly retryAfterMs?: number | null;
}

export class ReaderTransientError extends Error {
  readonly code: string;
  readonly status: number | null;
  readonly retryAfterMs: number | null;

  constructor(message: string, options: ReaderTransientErrorOptions = {}) {
    super(message);
    this.name = 'ReaderTransientError';
    this.code = options.code ?? 'READER_TRANSIENT_ERROR';
    this.status = options.status ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

export class ReaderAbortError extends Error {
  readonly code = 'READER_ABORTED';

  constructor(message = 'Readwise Reader request aborted') {
    super(message);
    this.name = 'ReaderAbortError';
  }
}

export interface ReaderHttpClientOptions {
  readonly transport?: ReaderTransport;
  readonly baseUrl?: string;
  readonly minListIntervalMs?: number;
  readonly maxListRequestsPerWindow?: number;
  readonly rateLimitWindowMs?: number;
  readonly maxRetries?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly requestTimeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function normalizeHeaders(raw: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) {
    return out;
  }
  for (const [key, value] of Object.entries(raw)) {
    out[key.toLowerCase()] = value;
  }
  return out;
}

async function extractBodyText(res: LogseqNetResponseLike): Promise<string> {
  if (typeof res.body === 'string') {
    return res.body;
  }
  if (typeof res.text === 'function') {
    return await res.text();
  }
  if (res.body === null || res.body === undefined) {
    return '';
  }
  return JSON.stringify(res.body);
}

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (error instanceof ReaderAbortError) {
    return true;
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return true;
  }
  return false;
}

interface NetErrorResponseCandidate {
  readonly status?: unknown;
  readonly statusCode?: unknown;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  readonly text?: () => Promise<string>;
}

function isRecognizedHttpErrorStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 429 || (status >= 500 && status <= 599);
}

function extractStatusFromErrorMessage(
  message: string,
  headers: Record<string, string> | undefined,
): LogseqNetResponseLike | null {
  const statusMatch = /(?:status(?:\s+code)?|HTTP)\s*[:=]?\s*(\d{3})\b/i.exec(message);
  if (statusMatch) {
    const parsed = Number(statusMatch[1]);
    if (isRecognizedHttpErrorStatus(parsed)) {
      return {
        status: parsed,
        headers,
        body: message,
      };
    }
  }
  if (/too many requests/i.test(message)) {
    return {
      status: 429,
      headers,
      body: message,
    };
  }
  return null;
}

function extractNetErrorResponse(error: unknown): LogseqNetResponseLike | null {
  if (typeof error === 'string') {
    return extractStatusFromErrorMessage(error, undefined);
  }
  if (error === null || typeof error !== 'object') {
    return null;
  }
  const candidate = error as {
    response?: NetErrorResponseCandidate;
    status?: unknown;
    statusCode?: unknown;
    headers?: Record<string, string>;
    body?: unknown;
    message?: unknown;
  };
  if (candidate.response && typeof candidate.response === 'object') {
    const responseStatus =
      typeof candidate.response.status === 'number' && Number.isFinite(candidate.response.status)
        ? candidate.response.status
        : typeof candidate.response.statusCode === 'number' &&
            Number.isFinite(candidate.response.statusCode)
          ? candidate.response.statusCode
          : null;
    if (responseStatus !== null) {
      return {
        status: responseStatus,
        headers: candidate.response.headers,
        body: candidate.response.body,
        text: candidate.response.text,
      };
    }
  }
  const directStatus =
    typeof candidate.status === 'number' && Number.isFinite(candidate.status)
      ? candidate.status
      : typeof candidate.statusCode === 'number' && Number.isFinite(candidate.statusCode)
        ? candidate.statusCode
        : null;
  if (directStatus !== null) {
    return {
      status: directStatus,
      headers: candidate.headers,
      body: candidate.body,
    };
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof candidate.message === 'string'
        ? candidate.message
        : null;
  if (message !== null) {
    return extractStatusFromErrorMessage(message, candidate.headers ?? candidate.response?.headers);
  }
  return null;
}

export function createLogseqNetTransport(net: LogseqNetLike): ReaderTransport {
  return {
    async request(req: ReaderHttpRequest): Promise<ReaderHttpResponse> {
      if (req.signal?.aborted) {
        throw new ReaderAbortError();
      }
      const safetyTimeoutMs = (req.timeoutMs ?? 30_000) + 5_000;
      let timerId: ReturnType<typeof setTimeout> | null = null;
      let onAbort: (() => void) | null = null;

      try {
        const netPromise = net.request({
          url: req.url,
          method: req.method,
          headers: { ...req.headers },
          responseType: 'text',
          timeout: req.timeoutMs,
          retry: 0,
          cache: false,
        });

        const guardPromise = new Promise<never>((_resolve, reject) => {
          onAbort = () => {
            reject(new ReaderAbortError());
          };
          req.signal?.addEventListener('abort', onAbort, { once: true });
          timerId = setTimeout(() => {
            reject(new Error(`Logseq Net request timed out after ${safetyTimeoutMs}ms`));
          }, safetyTimeoutMs);
        });

        void netPromise.catch(() => undefined);
        const res = await Promise.race([netPromise, guardPromise]);
        return {
          status: res.status,
          headers: normalizeHeaders(res.headers),
          bodyText: await extractBodyText(res),
        };
      } catch (error) {
        if (isAbortLikeError(error, req.signal)) {
          throw new ReaderAbortError();
        }
        const errRes = extractNetErrorResponse(error);
        if (errRes !== null) {
          return {
            status: errRes.status,
            headers: normalizeHeaders(errRes.headers),
            bodyText: await extractBodyText(errRes),
          };
        }
        throw error;
      } finally {
        if (timerId !== null) {
          clearTimeout(timerId);
        }
        if (onAbort !== null) {
          req.signal?.removeEventListener('abort', onAbort);
        }
      }
    },
  };
}

export function createFetchTransport(fetchFn: typeof fetch = globalThis.fetch): ReaderTransport {
  return {
    async request(req: ReaderHttpRequest): Promise<ReaderHttpResponse> {
      if (req.signal?.aborted) {
        throw new ReaderAbortError();
      }
      try {
        const res = await fetchFn(req.url, {
          method: req.method,
          headers: { ...req.headers },
          signal: req.signal,
        });
        const headers: Record<string, string> = {};
        res.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        const bodyText = await res.text();
        return {
          status: res.status,
          headers,
          bodyText,
        };
      } catch (error) {
        if (isAbortLikeError(error, req.signal)) {
          throw new ReaderAbortError();
        }
        throw error;
      }
    },
  };
}

export function createDefaultReaderTransport(): ReaderTransport {
  const host = globalThis as { logseq?: { Net?: LogseqNetLike } };
  if (host.logseq?.Net && typeof host.logseq.Net.request === 'function') {
    return createLogseqNetTransport(host.logseq.Net);
  }
  return createFetchTransport();
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new ReaderAbortError());
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ReaderAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function parseRetryAfterMs(headerValue: string | undefined, nowMs: number): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? Math.max(0, Math.ceil(seconds * 1000)) : null;
  }
  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedDateMs)) {
    return Math.max(0, parsedDateMs - nowMs);
  }
  return null;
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

function buildSecrets(token: string): readonly string[] {
  const trimmed = token.trim();
  const secrets: string[] = [];
  if (token.length > 0) {
    secrets.push(token);
  }
  if (trimmed.length > 0 && trimmed !== token) {
    secrets.push(trimmed);
  }
  return secrets;
}

function summarizeBody(bodyText: string, secrets: readonly string[]): string {
  const snippet = bodyText.trim().slice(0, 240);
  if (snippet.length === 0) {
    return '';
  }
  return `: ${redactText(snippet, secrets)}`;
}

export class ReaderHttpClient {
  private readonly transport: ReaderTransport;
  private readonly baseUrl: string;
  private readonly minListIntervalMs: number;
  private readonly maxListRequestsPerWindow: number;
  private readonly rateLimitWindowMs: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly requestTimeoutMs: number;
  private readonly now: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private lastListRequestAtMs: number | null = null;
  private readonly listRequestTimestampsMs: number[] = [];

  constructor(options: ReaderHttpClientOptions = {}) {
    this.transport = options.transport ?? createDefaultReaderTransport();
    this.baseUrl = options.baseUrl ?? READWISE_API_BASE_URL;
    this.minListIntervalMs = options.minListIntervalMs ?? 350;
    this.maxListRequestsPerWindow = options.maxListRequestsPerWindow ?? 18;
    this.rateLimitWindowMs = options.rateLimitWindowMs ?? 60_000;
    this.maxRetries = options.maxRetries ?? 3;
    this.baseBackoffMs = options.baseBackoffMs ?? 1000;
    this.maxBackoffMs = options.maxBackoffMs ?? 60000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30000;
    this.now = options.now ?? (() => Date.now());
    this.sleepFn = options.sleep ?? abortableSleep;
  }

  private pruneListRequestTimestamps(nowMs: number): void {
    const cutoff = nowMs - this.rateLimitWindowMs;
    while (this.listRequestTimestampsMs.length > 0 && this.listRequestTimestampsMs[0]! <= cutoff) {
      this.listRequestTimestampsMs.shift();
    }
  }

  private async wait(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new ReaderAbortError();
    }
    if (ms <= 0) {
      return;
    }
    await this.sleepFn(ms, signal);
    if (signal?.aborted) {
      throw new ReaderAbortError();
    }
  }

  private computeBackoffMs(attempt: number): number {
    return Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** attempt);
  }

  async verifyAuth(token: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) {
      throw new ReaderAbortError();
    }
    const secrets = buildSecrets(token);
    const trimmedToken = token.trim();
    if (trimmedToken.length === 0) {
      throw new ReaderAuthError('Readwise access token is missing');
    }

    const url = new URL('/api/v2/auth/', this.baseUrl).toString();
    let response: ReaderHttpResponse;
    try {
      response = await this.transport.request({
        url,
        method: 'GET',
        headers: {
          Authorization: `Token ${trimmedToken}`,
        },
        signal,
        timeoutMs: this.requestTimeoutMs,
      });
    } catch (error) {
      if (isAbortLikeError(error, signal)) {
        throw new ReaderAbortError();
      }
      throw new ReaderTransientError(
        `Readwise auth network error: ${redactError(error, secrets)}`,
        { status: null, code: 'READER_NETWORK_ERROR' },
      );
    }

    if (response.status === 204) {
      return true;
    }
    if (response.status === 401) {
      throw new ReaderAuthError(
        redactText(
          `Readwise access token rejected (HTTP 401)${summarizeBody(response.bodyText, secrets)}`,
          secrets,
        ),
      );
    }
    if (response.status === 403) {
      throw new ReaderTransientError(
        redactText(
          `Readwise auth request forbidden (HTTP 403)${summarizeBody(response.bodyText, secrets)}`,
          secrets,
        ),
        { status: 403, code: 'READER_HTTP_403' },
      );
    }
    throw new ReaderTransientError(
      redactText(
        `Unexpected Readwise auth status (HTTP ${response.status})${summarizeBody(response.bodyText, secrets)}`,
        secrets,
      ),
      {
        status: response.status,
        code: response.status >= 500 ? 'READER_HTTP_5XX' : 'READER_HTTP_ERROR',
        retryAfterMs:
          response.status === 429
            ? parseRetryAfterMs(response.headers['retry-after'], this.now())
            : null,
      },
    );
  }

  async listPage(
    token: string,
    params: ReaderListParams = {},
    signal?: AbortSignal,
    hooks?: ReaderListHooks,
  ): Promise<ReaderListPageResponse> {
    if (signal?.aborted) {
      throw new ReaderAbortError();
    }
    const secrets = buildSecrets(token);
    const trimmedToken = token.trim();
    if (trimmedToken.length === 0) {
      throw new ReaderAuthError('Readwise access token is missing');
    }

    const url = buildReaderListUrl(this.baseUrl, params);

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (signal?.aborted) {
        throw new ReaderAbortError();
      }

      if (attempt === 0) {
        if (this.maxListRequestsPerWindow > 0 && this.rateLimitWindowMs > 0) {
          let now = this.now();
          this.pruneListRequestTimestamps(now);
          while (this.listRequestTimestampsMs.length >= this.maxListRequestsPerWindow) {
            const waitMs = Math.max(
              1,
              this.listRequestTimestampsMs[0]! + this.rateLimitWindowMs - now,
            );
            if (waitMs >= 1000) {
              hooks?.onWait?.({ reason: 'throttle', waitMs });
            }
            await this.wait(waitMs, signal);
            now = this.now();
            this.pruneListRequestTimestamps(now);
          }
        }
        if (this.lastListRequestAtMs !== null && this.minListIntervalMs > 0) {
          const elapsed = this.now() - this.lastListRequestAtMs;
          if (elapsed < this.minListIntervalMs) {
            const waitMs = this.minListIntervalMs - elapsed;
            if (waitMs >= 1000) {
              hooks?.onWait?.({ reason: 'throttle', waitMs });
            }
            await this.wait(waitMs, signal);
          }
        }
      }

      const requestSentAtMs = this.now();
      this.lastListRequestAtMs = requestSentAtMs;
      if (this.maxListRequestsPerWindow > 0 && this.rateLimitWindowMs > 0) {
        this.pruneListRequestTimestamps(requestSentAtMs);
        this.listRequestTimestampsMs.push(requestSentAtMs);
      }

      let response: ReaderHttpResponse;
      try {
        response = await this.transport.request({
          url,
          method: 'GET',
          headers: {
            Authorization: `Token ${trimmedToken}`,
            Accept: 'application/json',
          },
          signal,
          timeoutMs: this.requestTimeoutMs,
        });
      } catch (error) {
        if (isAbortLikeError(error, signal)) {
          throw new ReaderAbortError();
        }
        const detail = redactError(error, secrets);
        if (attempt < this.maxRetries) {
          const waitMs = this.computeBackoffMs(attempt);
          hooks?.onWait?.({ reason: 'retry', waitMs, detail });
          await this.wait(waitMs, signal);
          continue;
        }
        throw new ReaderTransientError(
          `Readwise Reader list network error: ${detail}`,
          { status: null, code: 'READER_NETWORK_ERROR' },
        );
      }

      if (response.status === 401) {
        throw new ReaderAuthError(
          redactText(
            `Readwise access token rejected (HTTP 401)${summarizeBody(response.bodyText, secrets)}`,
            secrets,
          ),
        );
      }

      if (response.status === 403) {
        throw new ReaderTransientError(
          redactText(
            `Readwise Reader request forbidden (HTTP 403)${summarizeBody(response.bodyText, secrets)}`,
            secrets,
          ),
          { status: 403, code: 'READER_HTTP_403' },
        );
      }

      if (response.status === 429) {
        const retryAfterMs =
          parseRetryAfterMs(response.headers['retry-after'], this.now()) ??
          Math.max(5000, this.computeBackoffMs(attempt));
        if (attempt < this.maxRetries) {
          hooks?.onWait?.({ reason: 'rate_limit', waitMs: retryAfterMs, detail: 'HTTP 429' });
          await this.wait(retryAfterMs, signal);
          continue;
        }
        throw new ReaderTransientError(
          redactText(
            `Readwise Reader rate limited (HTTP 429)${summarizeBody(response.bodyText, secrets)}`,
            secrets,
          ),
          { status: 429, code: 'READER_RATE_LIMITED', retryAfterMs },
        );
      }

      if (response.status >= 500 && response.status < 600) {
        if (attempt < this.maxRetries) {
          const waitMs = this.computeBackoffMs(attempt);
          hooks?.onWait?.({ reason: 'retry', waitMs, detail: `HTTP ${response.status}` });
          await this.wait(waitMs, signal);
          continue;
        }
        throw new ReaderTransientError(
          redactText(
            `Readwise Reader server error (HTTP ${response.status})${summarizeBody(response.bodyText, secrets)}`,
            secrets,
          ),
          { status: response.status, code: 'READER_HTTP_5XX' },
        );
      }

      if (response.status < 200 || response.status >= 300) {
        throw new ReaderTransientError(
          redactText(
            `Readwise Reader request failed (HTTP ${response.status})${summarizeBody(response.bodyText, secrets)}`,
            secrets,
          ),
          { status: response.status, code: 'READER_HTTP_ERROR' },
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(response.bodyText);
      } catch (error) {
        throw new ReaderTransientError(
          `Readwise Reader returned invalid JSON: ${redactError(error, secrets)}`,
          { status: response.status, code: 'READER_INVALID_JSON' },
        );
      }

      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ReaderTransientError(
          'Readwise Reader response payload must be a JSON object',
          { status: response.status, code: 'READER_INVALID_JSON' },
        );
      }

      const payload = parsed as {
        count?: unknown;
        nextPageCursor?: unknown;
        results?: unknown;
      };

      if (!Array.isArray(payload.results)) {
        throw new ReaderTransientError(
          'Readwise Reader response missing results array',
          { status: response.status, code: 'READER_INVALID_JSON' },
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

    throw new ReaderTransientError('Readwise Reader request exhausted retries', {
      status: null,
      code: 'READER_RETRY_EXHAUSTED',
    });
  }
}
