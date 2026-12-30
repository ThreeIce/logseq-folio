import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';

export interface HttpRequest {
  readonly url: string;
  readonly method: 'GET';
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
}

export class HttpTransportError extends Schema.TaggedError<HttpTransportError>()(
  'HttpTransportError',
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export interface HttpTransportShape {
  readonly request: (req: HttpRequest) => Effect.Effect<HttpResponse, HttpTransportError>;
}

export class HttpTransport extends Context.Service<HttpTransport, HttpTransportShape>()(
  '@logseq-folio/HttpTransport',
) {
  static readonly layer = (transport: HttpTransportShape): Layer.Layer<HttpTransport> =>
    Layer.succeed(HttpTransport, transport);

  static readonly live = (): Layer.Layer<HttpTransport> =>
    Layer.succeed(HttpTransport, createDefaultHttpTransport());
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

interface NetErrorResponseCandidate {
  readonly status?: unknown;
  readonly statusCode?: unknown;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  readonly text?: () => Promise<string>;
}

export function isRecognizedHttpErrorStatus(status: number): boolean {
  return (
    status === 304 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 412 ||
    status === 429 ||
    (status >= 500 && status <= 599)
  );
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

function toTransportError(error: unknown): HttpTransportError {
  return new HttpTransportError({
    message: error instanceof Error ? error.message : String(error),
    cause: error,
  });
}

export function createLogseqNetTransport(net: LogseqNetLike): HttpTransportShape {
  return {
    request(req: HttpRequest): Effect.Effect<HttpResponse, HttpTransportError> {
      const safetyTimeoutMs = (req.timeoutMs ?? 30_000) + 5_000;
      const rawEffect = Effect.callback<HttpResponse, HttpTransportError>(
        (resume, signal) => {
          let settled = false;
          const finish = (effect: Effect.Effect<HttpResponse, HttpTransportError>) => {
            if (settled || signal.aborted) {
              return;
            }
            settled = true;
            resume(effect);
          };

          const handleResponse = (res: LogseqNetResponseLike) => {
            void extractBodyText(res).then(
              (bodyText) => {
                finish(
                  Effect.succeed({
                    status: res.status,
                    headers: normalizeHeaders(res.headers),
                    bodyText,
                  }),
                );
              },
              (bodyError: unknown) => {
                finish(Effect.fail(toTransportError(bodyError)));
              },
            );
          };

          let netPromise: Promise<LogseqNetResponseLike>;
          try {
            netPromise = net.request({
              url: req.url,
              method: req.method,
              headers: { ...req.headers },
              responseType: 'text',
              timeout: req.timeoutMs,
              retry: 0,
              cache: false,
            });
          } catch (syncError) {
            const errRes = extractNetErrorResponse(syncError);
            if (errRes !== null) {
              handleResponse(errRes);
            } else {
              finish(Effect.fail(toTransportError(syncError)));
            }
            return;
          }

          void netPromise.then(
            (res) => {
              handleResponse(res);
            },
            (error: unknown) => {
              if (settled || signal.aborted) {
                return;
              }
              const errRes = extractNetErrorResponse(error);
              if (errRes !== null) {
                handleResponse(errRes);
                return;
              }
              finish(Effect.fail(toTransportError(error)));
            },
          );

          return Effect.sync(() => {
            settled = true;
          });
        },
      );

      return rawEffect.pipe(
        Effect.timeoutOrElse({
          duration: safetyTimeoutMs,
          orElse: () =>
            Effect.fail(
              new HttpTransportError({
                message: `Logseq Net request timed out after ${safetyTimeoutMs}ms`,
                cause: new Error(`Logseq Net request timed out after ${safetyTimeoutMs}ms`),
              }),
            ),
        }),
      );
    },
  };
}

export function createFetchTransport(
  fetchFn: typeof fetch = globalThis.fetch,
): HttpTransportShape {
  return {
    request(req: HttpRequest): Effect.Effect<HttpResponse, HttpTransportError> {
      const timeoutMs = req.timeoutMs ?? 30_000;
      const rawEffect = Effect.callback<HttpResponse, HttpTransportError>(
        (resume, signal) => {
          let settled = false;
          const finish = (effect: Effect.Effect<HttpResponse, HttpTransportError>) => {
            if (settled || signal.aborted) {
              return;
            }
            settled = true;
            resume(effect);
          };

          let fetchPromise: Promise<Response>;
          try {
            fetchPromise = fetchFn(req.url, {
              method: req.method,
              headers: { ...req.headers },
              signal,
            });
          } catch (syncError) {
            finish(Effect.fail(toTransportError(syncError)));
            return;
          }

          void fetchPromise.then(
            (res) => {
              if (settled || signal.aborted) {
                return;
              }
              const headers: Record<string, string> = {};
              res.headers.forEach((value, key) => {
                headers[key.toLowerCase()] = value;
              });
              void res.text().then(
                (bodyText) => {
                  finish(
                    Effect.succeed({
                      status: res.status,
                      headers,
                      bodyText,
                    }),
                  );
                },
                (textError: unknown) => {
                  if (settled || signal.aborted) {
                    return;
                  }
                  finish(Effect.fail(toTransportError(textError)));
                },
              );
            },
            (error: unknown) => {
              if (settled || signal.aborted) {
                return;
              }
              finish(Effect.fail(toTransportError(error)));
            },
          );

          return Effect.sync(() => {
            settled = true;
          });
        },
      );

      return rawEffect.pipe(
        Effect.timeoutOrElse({
          duration: timeoutMs,
          orElse: () =>
            Effect.fail(
              new HttpTransportError({
                message: `HTTP request timed out after ${timeoutMs}ms`,
                cause: new Error(`HTTP request timed out after ${timeoutMs}ms`),
              }),
            ),
        }),
      );
    },
  };
}

export function createDefaultHttpTransport(): HttpTransportShape {
  const host = globalThis as { logseq?: { Net?: LogseqNetLike } };
  if (host.logseq?.Net && typeof host.logseq.Net.request === 'function') {
    return createLogseqNetTransport(host.logseq.Net);
  }
  return createFetchTransport();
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
