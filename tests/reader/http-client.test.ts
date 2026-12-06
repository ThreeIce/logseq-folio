import { describe, expect, it, vi } from 'vitest';
import {
  ReaderAbortError,
  ReaderAuthError,
  ReaderHttpClient,
  ReaderTransientError,
  abortableSleep,
  buildReaderListUrl,
  createFetchTransport,
  createLogseqNetTransport,
  parseRetryAfterMs,
  type LogseqNetLike,
  type ReaderHttpRequest,
  type ReaderHttpResponse,
  type ReaderTransport,
} from '../../src/reader/http-client';

function createMockTransport(
  handler: (req: ReaderHttpRequest, callIndex: number) => Promise<ReaderHttpResponse> | ReaderHttpResponse,
): { transport: ReaderTransport; requests: ReaderHttpRequest[] } {
  const requests: ReaderHttpRequest[] = [];
  const transport: ReaderTransport = {
    async request(req: ReaderHttpRequest): Promise<ReaderHttpResponse> {
      const idx = requests.length;
      requests.push(req);
      return await handler(req, idx);
    },
  };
  return { transport, requests };
}

describe('ReaderHttpClient', () => {
  describe('verifyAuth', () => {
    it('returns true on HTTP 204 and sends Token header', async () => {
      const { transport, requests } = createMockTransport(() => ({
        status: 204,
        headers: {},
        bodyText: '',
      }));
      const client = new ReaderHttpClient({ transport });

      await expect(client.verifyAuth('rw_test_token_12345')).resolves.toBe(true);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toBe('https://readwise.io/api/v2/auth/');
      expect(requests[0]?.headers.Authorization).toBe('Token rw_test_token_12345');
    });

    it('throws ReaderAuthError on HTTP 401 and redacts token', async () => {
      const secret = 'rw_secret_auth_401_xyz';
      const { transport } = createMockTransport(() => ({
        status: 401,
        headers: {},
        bodyText: `Invalid token ${secret} in Authorization: Token ${secret}`,
      }));
      const client = new ReaderHttpClient({ transport });

      let caught: unknown;
      try {
        await client.verifyAuth(secret);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ReaderAuthError);
      expect((caught as ReaderAuthError).status).toBe(401);
      expect((caught as Error).message).not.toContain(secret);
      expect((caught as Error).message).toContain('[REDACTED]');
    });

    it('throws ReaderTransientError (never ReaderAuthError) on HTTP 403', async () => {
      const { transport } = createMockTransport(() => ({
        status: 403,
        headers: {},
        bodyText: 'Forbidden by proxy',
      }));
      const client = new ReaderHttpClient({ transport });

      let caught: unknown;
      try {
        await client.verifyAuth('rw_valid_token_999');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ReaderTransientError);
      expect(caught).not.toBeInstanceOf(ReaderAuthError);
      expect((caught as ReaderTransientError).status).toBe(403);
    });

    it('throws ReaderTransientError on HTTP 500 and network failure with redacted token', async () => {
      const secret = 'rw_secret_net_fail_abc';
      const { transport } = createMockTransport(() => {
        throw new Error(`ECONNRESET with Token ${secret}`);
      });
      const client = new ReaderHttpClient({ transport });

      let caught: unknown;
      try {
        await client.verifyAuth(secret);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ReaderTransientError);
      expect((caught as Error).message).not.toContain(secret);
    });
  });

  describe('listPage URL & withHtmlContent=false enforcement', () => {
    it('always sets withHtmlContent=false and supports all list query params', async () => {
      const { transport, requests } = createMockTransport(() => ({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ count: 0, nextPageCursor: null, results: [] }),
      }));
      const client = new ReaderHttpClient({ transport, minListIntervalMs: 0 });

      await client.listPage('rw_token', {
        updatedAfter: '2026-12-01T00:00:00.000Z',
        pageCursor: 'cur_2',
        id: 'doc_1',
        location: 'later',
        category: 'highlight',
      });

      const parsedUrl = new URL(requests[0]?.url ?? '');
      expect(parsedUrl.pathname).toBe('/api/v3/list/');
      expect(parsedUrl.searchParams.get('withHtmlContent')).toBe('false');
      expect(parsedUrl.searchParams.get('updatedAfter')).toBe('2026-12-01T00:00:00.000Z');
      expect(parsedUrl.searchParams.get('pageCursor')).toBe('cur_2');
      expect(parsedUrl.searchParams.get('id')).toBe('doc_1');
      expect(parsedUrl.searchParams.get('location')).toBe('later');
      expect(parsedUrl.searchParams.get('category')).toBe('highlight');
    });

    it('enforces withHtmlContent=false even with empty params', () => {
      const url = buildReaderListUrl('https://readwise.io', {});
      expect(url).toBe('https://readwise.io/api/v3/list/?withHtmlContent=false');
    });
  });

  describe('rate-limit throttle, 429 Retry-After, and 5xx backoff', () => {
    it('allows 18 listPage burst requests with 0 throttle sleeps and throttles the 19th until the oldest expires from the 60s window', async () => {
      let currentMs = 10_000;
      const sleeps: number[] = [];
      const waits: Array<{ reason: string; waitMs: number }> = [];
      const { transport } = createMockTransport(() => ({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ count: 0, nextPageCursor: null, results: [] }),
      }));

      const client = new ReaderHttpClient({
        transport,
        now: () => currentMs,
        sleep: async (ms) => {
          sleeps.push(ms);
          currentMs += ms;
        },
      });

      for (let i = 0; i < 18; i += 1) {
        await client.listPage('rw_token', { pageCursor: `p${i + 1}` }, undefined, {
          onWait: (info) => waits.push(info),
        });
        currentMs += 1_000;
      }

      expect(sleeps).toEqual([]);
      expect(waits).toEqual([]);

      await client.listPage('rw_token', { pageCursor: 'p19' }, undefined, {
        onWait: (info) => waits.push(info),
      });

      expect(sleeps).toEqual([42_000]);
      expect(waits).toEqual([{ reason: 'throttle', waitMs: 42_000 }]);
      expect(currentMs).toBe(70_000);

      await client.listPage('rw_token', { pageCursor: 'p20' }, undefined, {
        onWait: (info) => waits.push(info),
      });

      expect(sleeps).toEqual([42_000, 1_000]);
      expect(waits).toEqual([
        { reason: 'throttle', waitMs: 42_000 },
        { reason: 'throttle', waitMs: 1_000 },
      ]);
    });

    it('enforces explicit minListIntervalMs when configured', async () => {
      let currentMs = 10_000;
      const sleeps: number[] = [];
      const { transport } = createMockTransport(() => ({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ count: 0, nextPageCursor: null, results: [] }),
      }));

      const client = new ReaderHttpClient({
        transport,
        minListIntervalMs: 3100,
        now: () => currentMs,
        sleep: async (ms) => {
          sleeps.push(ms);
          currentMs += ms;
        },
      });

      await client.listPage('rw_token', {});
      currentMs += 500;
      await client.listPage('rw_token', { pageCursor: 'p2' });
      currentMs += 4000;
      await client.listPage('rw_token', { pageCursor: 'p3' });

      expect(sleeps).toEqual([2600]);
    });

    it('parses Retry-After as numeric seconds and HTTP-date', () => {
      const nowMs = Date.parse('2026-12-05T12:00:00.000Z');
      expect(parseRetryAfterMs('12', nowMs)).toBe(12_000);
      expect(parseRetryAfterMs('1.5', nowMs)).toBe(1500);
      expect(parseRetryAfterMs('Sat, 05 Dec 2026 12:00:07 GMT', nowMs)).toBe(7000);
      expect(parseRetryAfterMs('Sat, 05 Dec 2026 11:59:50 GMT', nowMs)).toBe(0);
      expect(parseRetryAfterMs('invalid-header', nowMs)).toBeNull();
      expect(parseRetryAfterMs(undefined, nowMs)).toBeNull();
    });

    it('retries HTTP 429 honoring both numeric seconds and HTTP-date Retry-After headers', async () => {
      const baseNow = Date.parse('2026-12-05T12:00:00.000Z');
      let nowMs = baseNow;
      const sleeps: number[] = [];
      const { transport, requests } = createMockTransport((_, idx): ReaderHttpResponse => {
        if (idx === 0) {
          return {
            status: 429,
            headers: { 'retry-after': '4' },
            bodyText: 'Too many requests',
          };
        }
        if (idx === 1) {
          return {
            status: 429,
            headers: { 'retry-after': 'Sat, 05 Dec 2026 12:00:10 GMT' },
            bodyText: 'Too many requests again',
          };
        }
        return {
          status: 200,
          headers: {},
          bodyText: JSON.stringify({ count: 1, nextPageCursor: null, results: [{ id: 'doc_1' }] }),
        };
      });

      const client = new ReaderHttpClient({
        transport,
        minListIntervalMs: 0,
        now: () => nowMs,
        sleep: async (ms) => {
          sleeps.push(ms);
          nowMs += ms;
        },
      });

      const page = await client.listPage('rw_token', {});
      expect(requests).toHaveLength(3);
      expect(sleeps).toEqual([4000, 6000]);
      expect(page.results).toHaveLength(1);
    });

    it('retries HTTP 5xx up to 3 times with exponential backoff and then throws ReaderTransientError', async () => {
      const sleeps: number[] = [];
      const secret = 'rw_secret_500_token';
      const { transport, requests } = createMockTransport(() => ({
        status: 503,
        headers: {},
        bodyText: `Upstream down for ${secret}`,
      }));

      const client = new ReaderHttpClient({
        transport,
        minListIntervalMs: 0,
        maxRetries: 3,
        baseBackoffMs: 100,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });

      let caught: unknown;
      try {
        await client.listPage(secret, {});
      } catch (err) {
        caught = err;
      }

      expect(requests).toHaveLength(4);
      expect(sleeps).toEqual([100, 200, 400]);
      expect(caught).toBeInstanceOf(ReaderTransientError);
      expect((caught as ReaderTransientError).status).toBe(503);
      expect((caught as Error).message).not.toContain(secret);
    });

    it('never retries HTTP 401 or HTTP 403 on listPage', async () => {
      const { transport: t401, requests: r401 } = createMockTransport(() => ({
        status: 401,
        headers: {},
        bodyText: 'Unauthorized',
      }));
      const c401 = new ReaderHttpClient({ transport: t401, minListIntervalMs: 0 });
      await expect(c401.listPage('rw_token', {})).rejects.toBeInstanceOf(ReaderAuthError);
      expect(r401).toHaveLength(1);

      const { transport: t403, requests: r403 } = createMockTransport(() => ({
        status: 403,
        headers: {},
        bodyText: 'Forbidden',
      }));
      const c403 = new ReaderHttpClient({ transport: t403, minListIntervalMs: 0 });
      await expect(c403.listPage('rw_token', {})).rejects.toBeInstanceOf(ReaderTransientError);
      expect(r403).toHaveLength(1);
    });

    it('throws ReaderTransientError on invalid JSON payload', async () => {
      const { transport } = createMockTransport(() => ({
        status: 200,
        headers: {},
        bodyText: 'not-json',
      }));
      const client = new ReaderHttpClient({ transport, minListIntervalMs: 0 });

      await expect(client.listPage('rw_token', {})).rejects.toThrow(ReaderTransientError);
    });
  });

  describe('AbortSignal & transports', () => {
    it('aborts immediately when signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();
      const { transport, requests } = createMockTransport(() => ({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ count: 0, nextPageCursor: null, results: [] }),
      }));
      const client = new ReaderHttpClient({ transport });

      await expect(client.listPage('rw_token', {}, controller.signal)).rejects.toBeInstanceOf(
        ReaderAbortError,
      );
      expect(requests).toHaveLength(0);
    });

    it('aborts cleanly during real abortableSleep backoff wait', async () => {
      const controller = new AbortController();
      const { transport } = createMockTransport(() => ({
        status: 429,
        headers: { 'retry-after': '30' },
        bodyText: 'Rate limited',
      }));
      const client = new ReaderHttpClient({
        transport,
        minListIntervalMs: 0,
        sleep: abortableSleep,
      });

      const promise = client.listPage('rw_token', {}, controller.signal);
      setTimeout(() => controller.abort(), 15);
      await expect(promise).rejects.toBeInstanceOf(ReaderAbortError);
    });

    it('createLogseqNetTransport adapts resolved responses and thrown HTTP status errors', async () => {
      const mockNet: LogseqNetLike = {
        request: vi
          .fn()
          .mockResolvedValueOnce({
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: '{"count":0,"nextPageCursor":null,"results":[]}',
          })
          .mockRejectedValueOnce({
            response: {
              status: 429,
              headers: { 'Retry-After': '5' },
              body: 'Slow down',
            },
          }),
      };

      const transport = createLogseqNetTransport(mockNet);
      const okRes = await transport.request({
        url: 'https://readwise.io/api/v3/list/?withHtmlContent=false',
        method: 'GET',
        headers: { Authorization: 'Token abc' },
      });
      expect(okRes.status).toBe(200);
      expect(okRes.headers['content-type']).toBe('application/json');

      const errRes = await transport.request({
        url: 'https://readwise.io/api/v3/list/?withHtmlContent=false',
        method: 'GET',
        headers: { Authorization: 'Token abc' },
      });
      expect(errRes.status).toBe(429);
      expect(errRes.headers['retry-after']).toBe('5');
      expect(errRes.bodyText).toBe('Slow down');
    });

    it('createLogseqNetTransport does not forward signal to net.request and aborts immediately on local signal', async () => {
      const requestMock = vi.fn<LogseqNetLike['request']>(() => new Promise<never>(() => undefined));
      const transport = createLogseqNetTransport({ request: requestMock });
      const abortController = new AbortController();

      const pending = transport.request({
        url: 'https://readwise.io/api/v3/list/?withHtmlContent=false',
        method: 'GET',
        headers: { Authorization: 'Token abc' },
        signal: abortController.signal,
        timeoutMs: 30_000,
      });

      expect(requestMock).toHaveBeenCalledTimes(1);
      const passedOptions = requestMock.mock.calls[0]?.[0];
      expect(passedOptions).toBeDefined();
      expect('signal' in (passedOptions ?? {})).toBe(false);

      abortController.abort();
      await expect(pending).rejects.toBeInstanceOf(ReaderAbortError);
    });

    it('createFetchTransport adapts standard fetch responses', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ count: 0, nextPageCursor: null, results: [] }), {
          status: 200,
          headers: { 'X-Test': 'ok' },
        }),
      );
      const transport = createFetchTransport(mockFetch as unknown as typeof fetch);
      const res = await transport.request({
        url: 'https://readwise.io/api/v3/list/?withHtmlContent=false',
        method: 'GET',
        headers: { Authorization: 'Token abc' },
      });
      expect(res.status).toBe(200);
      expect(res.headers['x-test']).toBe('ok');
    });
  });
});
