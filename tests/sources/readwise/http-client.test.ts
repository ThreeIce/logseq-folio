import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import { TestClock } from 'effect/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  SourceAuthError,
  SourceNotFoundError,
  SourceRateLimitError,
  SourceTransientError,
} from '../../../src/sources/readwise/errors';
import {
  HttpTransportError,
  ReaderHttpClient,
  buildReaderListUrl,
  createFetchTransport,
  createLogseqNetTransport,
  parseRetryAfterMs,
  type HttpTransportShape,
  type LogseqNetLike,
  type ReaderHttpRequest,
  type ReaderHttpResponse,
} from '../../../src/sources/readwise/http-client';
import { createReadwiseSourceAdapter } from '../../../src/sources/readwise/adapter';
import { fetchAllListPages } from '../../../src/sources/readwise/list-pager';
import { SourceRegistry } from '../../../src/sources/registry';
import { runEffect, runWithTestClock } from '../../helpers/effect-test';

function createMockTransport(
  handler: (req: ReaderHttpRequest, callIndex: number) => ReaderHttpResponse,
): { transport: HttpTransportShape; requests: ReaderHttpRequest[] } {
  const requests: ReaderHttpRequest[] = [];
  const transport: HttpTransportShape = {
    request(req: ReaderHttpRequest) {
      return Effect.try({
        try: () => {
          const idx = requests.length;
          requests.push(req);
          return handler(req, idx);
        },
        catch: (cause) =>
          new HttpTransportError({
            message: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
      });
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

      const ok = await runEffect(client.verifyAuth('rw_test_token_12345'));
      expect(ok).toBe(true);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toBe('https://readwise.io/api/v2/auth/');
      expect(requests[0]?.headers.Authorization).toBe('Token rw_test_token_12345');
    });

    it('fails with SourceAuthError on HTTP 401 and redacts token', async () => {
      const secret = 'rw_secret_auth_401_xyz';
      const { transport } = createMockTransport(() => ({
        status: 401,
        headers: {},
        bodyText: `Invalid token ${secret} in Authorization: Token ${secret}`,
      }));
      const client = new ReaderHttpClient({ transport });

      const exit = await runEffect(Effect.exit(client.verifyAuth(secret)));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause);
        expect(err).toBeInstanceOf(SourceAuthError);
        expect((err as SourceAuthError).status).toBe(401);
        expect((err as SourceAuthError).message).not.toContain(secret);
        expect((err as SourceAuthError).message).toContain('[REDACTED]');
      }
    });

    it('fails with SourceTransientError (never SourceAuthError) on HTTP 403', async () => {
      const { transport } = createMockTransport(() => ({
        status: 403,
        headers: {},
        bodyText: 'Forbidden by proxy',
      }));
      const client = new ReaderHttpClient({ transport });

      const exit = await runEffect(Effect.exit(client.verifyAuth('rw_valid_token_999')));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause);
        expect(err).toBeInstanceOf(SourceTransientError);
        expect(err).not.toBeInstanceOf(SourceAuthError);
        expect((err as SourceTransientError).status).toBe(403);
      }
    });

    it('fails with SourceTransientError on network failure with redacted token', async () => {
      const secret = 'rw_secret_net_fail_abc';
      const { transport } = createMockTransport(() => {
        throw new Error(`ECONNRESET with Token ${secret}`);
      });
      const client = new ReaderHttpClient({ transport });

      const exit = await runEffect(Effect.exit(client.verifyAuth(secret)));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause);
        expect(err).toBeInstanceOf(SourceTransientError);
        expect((err as SourceTransientError).message).not.toContain(secret);
      }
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

      await runEffect(
        client.listPage('rw_token', {
          updatedAfter: '2026-12-01T00:00:00.000Z',
          pageCursor: 'cur_2',
          id: 'doc_1',
          location: 'later',
          category: 'highlight',
        }),
      );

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

  describe('rate-limit throttle, 429 Retry-After, and 5xx backoff (TestClock)', () => {
    it('paces back-to-back requests by 350ms by default without emitting throttle onWait below 1000ms', async () => {
      const waits: Array<{ reason: string; waitMs: number; detail?: string }> = [];
      const { transport, requests } = createMockTransport(() => ({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ count: 0, nextPageCursor: null, results: [] }),
      }));
      const client = new ReaderHttpClient({ transport });

      const timestamps = await runWithTestClock(
        Effect.gen(function* () {
          yield* TestClock.setTime(10_000);
          const times: number[] = [];

          yield* client.listPage('rw_token', { id: 'doc_1' }, { onWait: (info) => waits.push(info) });
          times.push(yield* Clock.currentTimeMillis);

          const f2 = yield* Effect.forkChild(
            client.listPage('rw_token', { id: 'doc_2' }, { onWait: (info) => waits.push(info) }),
          );
          yield* TestClock.adjust(350);
          yield* Fiber.join(f2);
          times.push(yield* Clock.currentTimeMillis);

          yield* TestClock.adjust(100);
          const f3 = yield* Effect.forkChild(
            client.listPage('rw_token', { id: 'doc_3' }, { onWait: (info) => waits.push(info) }),
          );
          yield* TestClock.adjust(250);
          yield* Fiber.join(f3);
          times.push(yield* Clock.currentTimeMillis);

          return times;
        }),
      );

      expect(requests).toHaveLength(3);
      expect(timestamps).toEqual([10_000, 10_350, 10_700]);
      expect(waits).toEqual([]);
    });

    it('allows 18 burst requests and throttles the 19th until the oldest expires from the 60s window', async () => {
      const waits: Array<{ reason: string; waitMs: number; detail?: string }> = [];
      const { transport } = createMockTransport(() => ({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ count: 0, nextPageCursor: null, results: [] }),
      }));
      const client = new ReaderHttpClient({ transport, minListIntervalMs: 0 });

      const finalTime = await runWithTestClock(
        Effect.gen(function* () {
          yield* TestClock.setTime(10_000);

          for (let i = 0; i < 18; i += 1) {
            yield* client.listPage(
              'rw_token',
              { pageCursor: `p${i + 1}` },
              { onWait: (info) => waits.push(info) },
            );
            yield* TestClock.adjust(1_000);
          }

          expect(waits).toEqual([]);

          const f19 = yield* Effect.forkChild(
            client.listPage('rw_token', { pageCursor: 'p19' }, { onWait: (info) => waits.push(info) }),
          );
          yield* TestClock.adjust(42_000);
          yield* Fiber.join(f19);

          const tAfter19 = yield* Clock.currentTimeMillis;
          expect(tAfter19).toBe(70_000);

          const f20 = yield* Effect.forkChild(
            client.listPage('rw_token', { pageCursor: 'p20' }, { onWait: (info) => waits.push(info) }),
          );
          yield* TestClock.adjust(1_000);
          yield* Fiber.join(f20);

          return yield* Clock.currentTimeMillis;
        }),
      );

      expect(finalTime).toBe(71_000);
      expect(waits).toEqual([
        { reason: 'throttle', waitMs: 42_000 },
        { reason: 'throttle', waitMs: 1_000 },
      ]);
    });

    it('enforces explicit minListIntervalMs when configured', async () => {
      const { transport } = createMockTransport(() => ({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ count: 0, nextPageCursor: null, results: [] }),
      }));
      const client = new ReaderHttpClient({ transport, minListIntervalMs: 3100 });

      const times = await runWithTestClock(
        Effect.gen(function* () {
          yield* TestClock.setTime(10_000);
          const recorded: number[] = [];

          yield* client.listPage('rw_token', {});
          recorded.push(yield* Clock.currentTimeMillis);

          yield* TestClock.adjust(500);
          const f2 = yield* Effect.forkChild(client.listPage('rw_token', { pageCursor: 'p2' }));
          yield* TestClock.adjust(2600);
          yield* Fiber.join(f2);
          recorded.push(yield* Clock.currentTimeMillis);

          yield* TestClock.adjust(4000);
          yield* client.listPage('rw_token', { pageCursor: 'p3' });
          recorded.push(yield* Clock.currentTimeMillis);

          return recorded;
        }),
      );

      expect(times).toEqual([10_000, 13_100, 17_100]);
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

      const client = new ReaderHttpClient({ transport, minListIntervalMs: 0 });

      const { page, elapsedMs } = await runWithTestClock(
        Effect.gen(function* () {
          yield* TestClock.setTime(baseNow);
          const fiber = yield* Effect.forkChild(client.listPage('rw_token', {}));
          yield* TestClock.adjust(4000);
          yield* TestClock.adjust(6000);
          const res = yield* Fiber.join(fiber);
          const endMs = yield* Clock.currentTimeMillis;
          return { page: res, elapsedMs: endMs - baseNow };
        }),
      );

      expect(requests).toHaveLength(3);
      expect(elapsedMs).toBe(10_000);
      expect(page.results).toHaveLength(1);
    });

    it('retries HTTP 5xx up to 3 times with exponential backoff, reports HTTP status detail, and fails with SourceTransientError', async () => {
      const waits: Array<{ reason: string; waitMs: number; detail?: string }> = [];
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
      });

      const exit = await runWithTestClock(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            client.listPage(secret, {}, { onWait: (info) => waits.push(info) }),
          );
          yield* TestClock.adjust(100);
          yield* TestClock.adjust(200);
          yield* TestClock.adjust(400);
          return yield* Fiber.await(fiber);
        }),
      );

      expect(requests).toHaveLength(4);
      expect(waits).toEqual([
        { reason: 'retry', waitMs: 100, detail: 'HTTP 503' },
        { reason: 'retry', waitMs: 200, detail: 'HTTP 503' },
        { reason: 'retry', waitMs: 400, detail: 'HTTP 503' },
      ]);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause);
        expect(err).toBeInstanceOf(SourceTransientError);
        expect((err as SourceTransientError).status).toBe(503);
        expect((err as SourceTransientError).message).not.toContain(secret);
      }
    });

    it('passes redacted detail in onWait when retrying thrown network errors', async () => {
      const secret = 'rw_super_secret_retry_token';
      const waits: Array<{ reason: string; waitMs: number; detail?: string }> = [];
      const { transport } = createMockTransport((_, idx): ReaderHttpResponse => {
        if (idx === 0) {
          throw new Error(`ECONNRESET Authorization: Token ${secret} leaked=${secret}`);
        }
        return {
          status: 200,
          headers: {},
          bodyText: JSON.stringify({ count: 0, nextPageCursor: null, results: [] }),
        };
      });

      const client = new ReaderHttpClient({
        transport,
        minListIntervalMs: 0,
        baseBackoffMs: 250,
      });

      await runWithTestClock(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            client.listPage(secret, {}, { onWait: (info) => waits.push(info) }),
          );
          yield* TestClock.adjust(250);
          return yield* Fiber.join(fiber);
        }),
      );

      expect(waits).toHaveLength(1);
      expect(waits[0]?.reason).toBe('retry');
      expect(waits[0]?.waitMs).toBe(250);
      expect(waits[0]?.detail).toContain('ECONNRESET');
      expect(waits[0]?.detail).not.toContain(secret);
      expect(waits[0]?.detail).toContain('[REDACTED]');
    });

    it('backs off at least 5000ms on HTTP 429 without Retry-After and passes HTTP 429 detail', async () => {
      const waits: Array<{ reason: string; waitMs: number; detail?: string }> = [];
      const { transport } = createMockTransport((_, idx): ReaderHttpResponse => {
        if (idx === 0) {
          return {
            status: 429,
            headers: {},
            bodyText: 'Too Many Requests',
          };
        }
        return {
          status: 200,
          headers: {},
          bodyText: JSON.stringify({ count: 0, nextPageCursor: null, results: [] }),
        };
      });

      const client = new ReaderHttpClient({
        transport,
        minListIntervalMs: 0,
        baseBackoffMs: 1000,
      });

      await runWithTestClock(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            client.listPage('rw_token', {}, { onWait: (info) => waits.push(info) }),
          );
          yield* TestClock.adjust(5000);
          return yield* Fiber.join(fiber);
        }),
      );

      expect(waits).toEqual([{ reason: 'rate_limit', waitMs: 5000, detail: 'HTTP 429' }]);
    });

    it('fails with SourceRateLimitError when HTTP 429 exhausts retries', async () => {
      const { transport } = createMockTransport(() => ({
        status: 429,
        headers: { 'retry-after': '2' },
        bodyText: 'Still limited',
      }));

      const client = new ReaderHttpClient({
        transport,
        minListIntervalMs: 0,
        maxRetries: 1,
      });

      const exit = await runWithTestClock(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(client.listPage('rw_token', {}));
          yield* TestClock.adjust(2000);
          return yield* Fiber.await(fiber);
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause);
        expect(err).toBeInstanceOf(SourceRateLimitError);
        expect((err as SourceRateLimitError).status).toBe(429);
        expect((err as SourceRateLimitError).retryAfterMs).toBe(2000);
      }
    });

    it('never retries HTTP 401 or HTTP 403 on listPage', async () => {
      const { transport: t401, requests: r401 } = createMockTransport(() => ({
        status: 401,
        headers: {},
        bodyText: 'Unauthorized',
      }));
      const c401 = new ReaderHttpClient({ transport: t401, minListIntervalMs: 0 });
      const exit401 = await runEffect(Effect.exit(c401.listPage('rw_token', {})));
      expect(Exit.isFailure(exit401)).toBe(true);
      if (Exit.isFailure(exit401)) {
        expect(Cause.squash(exit401.cause)).toBeInstanceOf(SourceAuthError);
      }
      expect(r401).toHaveLength(1);

      const { transport: t403, requests: r403 } = createMockTransport(() => ({
        status: 403,
        headers: {},
        bodyText: 'Forbidden',
      }));
      const c403 = new ReaderHttpClient({ transport: t403, minListIntervalMs: 0 });
      const exit403 = await runEffect(Effect.exit(c403.listPage('rw_token', {})));
      expect(Exit.isFailure(exit403)).toBe(true);
      if (Exit.isFailure(exit403)) {
        expect(Cause.squash(exit403.cause)).toBeInstanceOf(SourceTransientError);
      }
      expect(r403).toHaveLength(1);
    });

    it('fails with SourceTransientError on invalid JSON payload', async () => {
      const { transport } = createMockTransport(() => ({
        status: 200,
        headers: {},
        bodyText: 'not-json',
      }));
      const client = new ReaderHttpClient({ transport, minListIntervalMs: 0 });

      const exit = await runEffect(Effect.exit(client.listPage('rw_token', {})));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toBeInstanceOf(SourceTransientError);
      }
    });
  });

  describe('Fiber interruption & transports', () => {
    it('interrupts cleanly during 429 backoff sleep without leaking unhandled rejections', async () => {
      const { transport } = createMockTransport(() => ({
        status: 429,
        headers: { 'retry-after': '30' },
        bodyText: 'Rate limited',
      }));
      const client = new ReaderHttpClient({ transport, minListIntervalMs: 0 });

      const exit = await runWithTestClock(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(client.listPage('rw_token', {}));
          yield* TestClock.adjust(10);
          yield* Fiber.interrupt(fiber);
          return yield* Fiber.await(fiber);
        }),
      );

      expect(Exit.hasInterrupts(exit)).toBe(true);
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
      const okRes = await runEffect(
        transport.request({
          url: 'https://readwise.io/api/v3/list/?withHtmlContent=false',
          method: 'GET',
          headers: { Authorization: 'Token abc' },
        }),
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers['content-type']).toBe('application/json');

      const errRes = await runEffect(
        transport.request({
          url: 'https://readwise.io/api/v3/list/?withHtmlContent=false',
          method: 'GET',
          headers: { Authorization: 'Token abc' },
        }),
      );
      expect(errRes.status).toBe(429);
      expect(errRes.headers['retry-after']).toBe('5');
      expect(errRes.bodyText).toBe('Slow down');
    });

    it('createLogseqNetTransport extracts statusCode, response.statusCode, and message-embedded 429 as rate_limit with >=5000ms fallback backoff', async () => {
      const mockNet: LogseqNetLike = {
        request: vi
          .fn()
          .mockRejectedValueOnce({ statusCode: 429, body: 'rate limited' })
          .mockRejectedValueOnce(new Error('Request failed with status code 429'))
          .mockRejectedValueOnce({ response: { statusCode: 429, body: 'nested statusCode' } })
          .mockResolvedValueOnce({
            status: 200,
            headers: {},
            body: JSON.stringify({ count: 1, nextPageCursor: null, results: [{ id: 'doc_ok' }] }),
          }),
      };

      const transport = createLogseqNetTransport(mockNet);
      const waits: Array<{ reason: string; waitMs: number; detail?: string }> = [];
      const client = new ReaderHttpClient({
        transport,
        minListIntervalMs: 0,
        baseBackoffMs: 1000,
        maxRetries: 3,
      });

      const page = await runWithTestClock(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            client.listPage('rw_token', { id: 'doc_ok' }, { onWait: (info) => waits.push(info) }),
          );
          yield* TestClock.adjust(5000);
          yield* TestClock.adjust(5000);
          yield* TestClock.adjust(5000);
          return yield* Fiber.join(fiber);
        }),
      );

      expect(page.results).toHaveLength(1);
      expect(waits).toEqual([
        { reason: 'rate_limit', waitMs: 5000, detail: 'HTTP 429' },
        { reason: 'rate_limit', waitMs: 5000, detail: 'HTTP 429' },
        { reason: 'rate_limit', waitMs: 5000, detail: 'HTTP 429' },
      ]);
    });

    it('createLogseqNetTransport recognizes 304, 404, and 412 statuses from thrown error messages', async () => {
      const mockNet: LogseqNetLike = {
        request: vi
          .fn()
          .mockRejectedValueOnce(new Error('Request failed with status code 304'))
          .mockRejectedValueOnce(new Error('HTTP 404'))
          .mockRejectedValueOnce(new Error('Request failed with status: 412')),
      };

      const transport = createLogseqNetTransport(mockNet);
      const req: ReaderHttpRequest = {
        url: 'https://api.zotero.org/users/1/items',
        method: 'GET',
        headers: {},
      };

      const res304 = await runEffect(transport.request(req));
      const res404 = await runEffect(transport.request(req));
      const res412 = await runEffect(transport.request(req));

      expect(res304.status).toBe(304);
      expect(res404.status).toBe(404);
      expect(res412.status).toBe(412);
    });

    it('createLogseqNetTransport does not forward signal, enforces safety timeout via TestClock, and swallows late rejections after fiber interruption', async () => {
      let rejectPending!: (err: unknown) => void;
      const requestMock = vi.fn<LogseqNetLike['request']>(
        () =>
          new Promise((_resolve, reject) => {
            rejectPending = reject;
          }),
      );
      const transport = createLogseqNetTransport({ request: requestMock });

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);

      try {
        const exit = await runWithTestClock(
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(
              transport.request({
                url: 'https://readwise.io/api/v3/list/?withHtmlContent=false',
                method: 'GET',
                headers: { Authorization: 'Token abc' },
                timeoutMs: 30_000,
              }),
            );
            yield* TestClock.adjust(0);
            expect(requestMock).toHaveBeenCalledTimes(1);
            const passedOptions = requestMock.mock.calls[0]?.[0];
            expect(passedOptions).toBeDefined();
            expect('signal' in (passedOptions ?? {})).toBe(false);

            yield* Fiber.interrupt(fiber);
            return yield* Fiber.await(fiber);
          }),
        );

        expect(Exit.hasInterrupts(exit)).toBe(true);
        rejectPending(new Error('late rejection after interrupt'));
        await Promise.resolve();
        expect(unhandled).toEqual([]);

        const timeoutExit = await runWithTestClock(
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(
              transport.request({
                url: 'https://readwise.io/api/v3/list/?withHtmlContent=false',
                method: 'GET',
                headers: { Authorization: 'Token abc' },
                timeoutMs: 1_000,
              }),
            );
            yield* TestClock.adjust(6_000);
            return yield* Fiber.await(fiber);
          }),
        );

        expect(Exit.isFailure(timeoutExit)).toBe(true);
        if (Exit.isFailure(timeoutExit)) {
          const err = Cause.squash(timeoutExit.cause);
          expect(err).toBeInstanceOf(HttpTransportError);
          expect((err as HttpTransportError).message).toContain('timed out after 6000ms');
        }
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('createFetchTransport adapts standard fetch responses', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ count: 0, nextPageCursor: null, results: [] }), {
          status: 200,
          headers: { 'X-Test': 'ok' },
        }),
      );
      const transport = createFetchTransport(mockFetch as unknown as typeof fetch);
      const res = await runEffect(
        transport.request({
          url: 'https://readwise.io/api/v3/list/?withHtmlContent=false',
          method: 'GET',
          headers: { Authorization: 'Token abc' },
        }),
      );
      expect(res.status).toBe(200);
      expect(res.headers['x-test']).toBe('ok');
    });
  });

  describe('ReadwiseSourceAdapter & SourceRegistry', () => {
    it('resolves registered adapter and supports verifyCredentials and fetchSingleDoc', async () => {
      const { transport } = createMockTransport((req) => {
        if (req.url.includes('/api/v2/auth/')) {
          return { status: 204, headers: {}, bodyText: '' };
        }
        if (req.url.includes('id=doc_missing')) {
          return {
            status: 200,
            headers: {},
            bodyText: JSON.stringify({ count: 0, nextPageCursor: null, results: [] }),
          };
        }
        return {
          status: 200,
          headers: {},
          bodyText: JSON.stringify({
            count: 1,
            nextPageCursor: null,
            results: [
              {
                id: 'doc_1',
                parent_id: null,
                category: 'article',
                title: 'Loopback Article',
                updated_at: '2026-12-05T10:00:00Z',
              },
            ],
          }),
        };
      });

      const adapter = createReadwiseSourceAdapter(
        new ReaderHttpClient({ transport, minListIntervalMs: 0 }),
      );

      const { verified, bundle, missingExit } = await runEffect(
        Effect.gen(function* () {
          const registry = yield* SourceRegistry;
          const resolved = yield* registry.require('readwise-reader');
          const ok = yield* resolved.verifyCredentials({ token: 'rw_token' });
          const docBundle = yield* resolved.fetchSingleDoc({
            credentials: { token: 'rw_token' },
            remoteDocId: 'doc_1',
          });
          const notFoundExit = yield* Effect.exit(
            resolved.fetchSingleDoc({
              credentials: { token: 'rw_token' },
              remoteDocId: 'doc_missing',
            }),
          );
          return { verified: ok, bundle: docBundle, missingExit: notFoundExit };
        }),
        SourceRegistry.layer([adapter]),
      );

      expect(verified).toEqual({ ok: true });
      expect(bundle.doc.remoteDocId).toBe('doc_1');
      expect(bundle.doc.title).toBe('Loopback Article');
      expect(Exit.isFailure(missingExit)).toBe(true);
      if (Exit.isFailure(missingExit)) {
        expect(Cause.squash(missingExit.cause)).toBeInstanceOf(SourceNotFoundError);
      }
    });
  });

  describe('real node:http local loopback integration (zero mocks)', () => {
    let server: http.Server;
    let baseUrl: string;
    let rateLimitHits = 0;
    let hangingSocketClosed = false;

    beforeAll(async () => {
      server = http.createServer((req, res) => {
        const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (parsed.pathname === '/api/v3/list/') {
          const cursor = parsed.searchParams.get('pageCursor');
          const id = parsed.searchParams.get('id');

          if (id === 'rate_limit_once') {
            rateLimitHits += 1;
            if (rateLimitHits === 1) {
              res.writeHead(429, {
                'Content-Type': 'text/plain',
                'Retry-After': '0.02',
              });
              res.end('Slow down');
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                count: 1,
                nextPageCursor: null,
                results: [{ id: 'rate_limit_once', title: 'Recovered' }],
              }),
            );
            return;
          }

          if (id === 'hang') {
            req.on('close', () => {
              hangingSocketClosed = true;
            });
            return;
          }

          if (!cursor) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                count: 2,
                nextPageCursor: 'page_2',
                results: [{ id: 'doc_p1', title: 'Page 1' }],
              }),
            );
            return;
          }

          if (cursor === 'page_2') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                count: 2,
                nextPageCursor: null,
                results: [{ id: 'doc_p2', title: 'Page 2' }],
              }),
            );
            return;
          }
        }

        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
      });

      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve());
      });
      const address = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${address.port}`;
    });

    afterAll(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });

    it('paginates HTTP 200 responses, honors 429 Retry-After, enforces timeout, and aborts cleanly on Fiber interruption', async () => {
      const client = new ReaderHttpClient({
        transport: createFetchTransport(),
        baseUrl,
        minListIntervalMs: 0,
        maxRetries: 1,
        requestTimeoutMs: 80,
      });

      const paginated = await runEffect(
        fetchAllListPages({
          client,
          token: 'rw_loopback_token',
          baseParams: {},
        }),
      );
      expect(paginated.pageCount).toBe(2);
      expect(paginated.items.map((item) => item.id)).toEqual(['doc_p1', 'doc_p2']);

      rateLimitHits = 0;
      const recovered = await runEffect(
        client.listPage('rw_loopback_token', { id: 'rate_limit_once' }),
      );
      expect(rateLimitHits).toBe(2);
      expect(recovered.results[0]?.id).toBe('rate_limit_once');

      const timeoutClient = new ReaderHttpClient({
        transport: createFetchTransport(),
        baseUrl,
        minListIntervalMs: 0,
        maxRetries: 0,
        requestTimeoutMs: 60,
      });
      const timeoutExit = await runEffect(
        Effect.exit(timeoutClient.listPage('rw_loopback_token', { id: 'hang' })),
      );
      expect(Exit.isFailure(timeoutExit)).toBe(true);
      if (Exit.isFailure(timeoutExit)) {
        const err = Cause.squash(timeoutExit.cause);
        expect(err).toBeInstanceOf(SourceTransientError);
        expect((err as SourceTransientError).message).toContain('timed out');
      }

      hangingSocketClosed = false;
      const interruptClient = new ReaderHttpClient({
        transport: createFetchTransport(),
        baseUrl,
        minListIntervalMs: 0,
        maxRetries: 0,
        requestTimeoutMs: 5_000,
      });
      const interruptExit = await runEffect(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            interruptClient.listPage('rw_loopback_token', { id: 'hang' }),
          );
          yield* Effect.sleep(20);
          yield* Fiber.interrupt(fiber);
          return yield* Fiber.await(fiber);
        }),
      );
      expect(Exit.hasInterrupts(interruptExit)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(hangingSocketClosed).toBe(true);
    });
  });
});
