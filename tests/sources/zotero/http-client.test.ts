import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import {
  HttpTransportError,
  type HttpRequest,
  type HttpResponse,
  type HttpTransportShape,
} from '../../../src/sources/http-transport';
import {
  SourceAuthError,
  SourceNotFoundError,
  SourceRateLimitError,
  SourceTransientError,
} from '../../../src/sources/types';
import {
  ZOTERO_API_BASE_URL,
  ZoteroHttpClient,
  type ZoteroWaitInfo,
} from '../../../src/sources/zotero/http-client';
import { runEffect, runWithTestClock } from '../../helpers/effect-test';

function createMockTransport(
  handler: (req: HttpRequest, callIndex: number) => HttpResponse,
): { transport: HttpTransportShape; requests: HttpRequest[] } {
  const requests: HttpRequest[] = [];
  const transport: HttpTransportShape = {
    request(req: HttpRequest) {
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

function createEffectTransport(
  handler: (req: HttpRequest, callIndex: number) => Effect.Effect<HttpResponse, HttpTransportError>,
): { transport: HttpTransportShape; requests: HttpRequest[] } {
  const requests: HttpRequest[] = [];
  const transport: HttpTransportShape = {
    request(req: HttpRequest) {
      const idx = requests.length;
      requests.push(req);
      return handler(req, idx);
    },
  };
  return { transport, requests };
}

function unwrapFailure<A, E>(exit: Exit.Exit<A, E>): E {
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isSuccess(exit)) {
    throw new Error('Expected failure');
  }
  const err = Cause.squash(exit.cause);
  return err as E;
}

describe('ZoteroHttpClient', () => {
  describe('headers and baseUrl', () => {
    it('sends Zotero-API-Version, Zotero-API-Key, and Accept headers on every request', async () => {
      const { transport, requests } = createMockTransport(() => ({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({
          userID: 12345,
          username: 'alice',
          access: { user: { library: true, notes: true } },
        }),
      }));
      const client = new ZoteroHttpClient({ transport });
      const info = await runEffect(client.getCurrentKey('zot_secret_key'));
      expect(info).toEqual({
        userId: '12345',
        username: 'alice',
        libraryRead: true,
        notesRead: true,
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toBe(`${ZOTERO_API_BASE_URL}/keys/current`);
      expect(requests[0]?.headers).toEqual({
        'Zotero-API-Version': '3',
        'Zotero-API-Key': 'zot_secret_key',
        Accept: 'application/json',
      });
    });

    it('supports a custom baseUrl', async () => {
      const { transport, requests } = createMockTransport(() => ({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ key: 'ITEM1', data: { key: 'ITEM1' } }),
      }));
      const client = new ZoteroHttpClient({ transport, baseUrl: 'http://127.0.0.1:4123' });
      const item = await runEffect(client.getItem('k', '42', 'ITEM1'));
      expect(item.key).toBe('ITEM1');
      expect(requests[0]?.url).toBe('http://127.0.0.1:4123/users/42/items/ITEM1?format=json');
    });
  });

  describe('getCurrentKey', () => {
    it('allows notes: false when library: true', async () => {
      const { transport } = createMockTransport(() => ({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({
          userID: '99',
          username: 'bob',
          access: { user: { library: true, notes: false } },
        }),
      }));
      const client = new ZoteroHttpClient({ transport });
      const info = await runEffect(client.getCurrentKey('k'));
      expect(info).toEqual({
        userId: '99',
        username: 'bob',
        libraryRead: true,
        notesRead: false,
      });
    });

    it('rejects library: false with SourceAuthError ZOTERO_PERMISSION_LIBRARY_DENIED', async () => {
      const { transport } = createMockTransport(() => ({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({
          userID: 99,
          username: 'bob',
          access: { user: { library: false, notes: true } },
        }),
      }));
      const client = new ZoteroHttpClient({ transport });
      const exit = await runEffect(Effect.exit(client.getCurrentKey('k')));
      const err = unwrapFailure(exit);
      expect(err).toBeInstanceOf(SourceAuthError);
      expect((err as SourceAuthError).code).toBe('ZOTERO_PERMISSION_LIBRARY_DENIED');
      expect((err as SourceAuthError).sourceId).toBe('zotero');
    });

    it.each([401, 403, 404])(
      'maps HTTP %i on /keys/current to SourceAuthError ZOTERO_KEY_INVALID and redacts secret',
      async (status) => {
        const secret = 'zot_top_secret_987654';
        const { transport } = createMockTransport(() => ({
          status,
          headers: {},
          bodyText: `Denied for ${secret}`,
        }));
        const client = new ZoteroHttpClient({ transport });
        const exit = await runEffect(Effect.exit(client.getCurrentKey(secret)));
        const err = unwrapFailure(exit);
        expect(err).toBeInstanceOf(SourceAuthError);
        expect((err as SourceAuthError).code).toBe('ZOTERO_KEY_INVALID');
        expect((err as SourceAuthError).status).toBe(status);
        expect((err as SourceAuthError).message).not.toContain(secret);
      },
    );

    it('maps HTTP 404 on getItem to SourceNotFoundError', async () => {
      const { transport } = createMockTransport(() => ({
        status: 404,
        headers: {},
        bodyText: 'Not found',
      }));
      const client = new ZoteroHttpClient({ transport });
      const exit = await runEffect(Effect.exit(client.getItem('k', '42', 'MISSING1')));
      const err = unwrapFailure(exit);
      expect(err).toBeInstanceOf(SourceNotFoundError);
      expect((err as SourceNotFoundError).remoteDocId).toBe('MISSING1');
    });
  });

  describe('concurrency, Backoff, and retries', () => {
    it('caps peak in-flight concurrency at 4', async () => {
      let inFlight = 0;
      let peak = 0;
      const { transport } = createEffectTransport((req) =>
        Effect.gen(function* () {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          yield* Effect.sleep(50);
          inFlight -= 1;
          const url = new URL(req.url);
          const start = Number(url.searchParams.get('start') ?? '0');
          return {
            status: 200,
            headers: {
              'Last-Modified-Version': '10',
              'Total-Results': '1000',
            },
            bodyText: JSON.stringify([{ start }]),
          };
        }),
      );
      const client = new ZoteroHttpClient({ transport });
      const result = await runWithTestClock(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(client.listItems('k', '1'));
          for (let i = 0; i < 20; i += 1) {
            yield* TestClock.adjust(50);
          }
          return yield* Fiber.join(fiber);
        }),
      );
      expect(peak).toBe(4);
      expect(result.items).toHaveLength(10);
    });

    it('honors Backoff header on 200 OK before issuing the next request', async () => {
      const timestamps: number[] = [];
      const { transport } = createEffectTransport((_, idx) =>
        Effect.gen(function* () {
          timestamps.push(yield* Clock.currentTimeMillis);
          const headers: Record<string, string> = idx === 0 ? { Backoff: '5' } : {};
          return {
            status: 200,
            headers,
            bodyText: JSON.stringify({ key: `K${idx}` }),
          };
        }),
      );
      const client = new ZoteroHttpClient({ transport });
      await runWithTestClock(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            Effect.gen(function* () {
              yield* client.getItem('k', '1', 'K0');
              yield* client.getItem('k', '1', 'K1');
            }),
          );
          yield* TestClock.adjust(1000);
          yield* TestClock.adjust(4000);
          yield* Fiber.join(fiber);
        }),
      );
      expect(timestamps).toEqual([0, 5000]);
    });

    it('retries 429 using Retry-After and notifies onWait', async () => {
      const waits: ZoteroWaitInfo[] = [];
      const { transport } = createMockTransport((_, idx): HttpResponse => {
        if (idx === 0) {
          return { status: 429, headers: { 'Retry-After': '3' }, bodyText: 'slow down' };
        }
        return { status: 200, headers: {}, bodyText: JSON.stringify({ key: 'OK' }) };
      });
      const client = new ZoteroHttpClient({ transport });
      const item = await runWithTestClock(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            client.getItem('k', '1', 'OK', { onWait: (info) => waits.push(info) }),
          );
          yield* TestClock.adjust(3000);
          return yield* Fiber.join(fiber);
        }),
      );
      expect(item.key).toBe('OK');
      expect(waits).toEqual([{ reason: 'rate_limit', waitMs: 3000, detail: 'HTTP 429' }]);
    });

    it('retries 503 with exponential backoff and fails with SourceTransientError when exhausted', async () => {
      const waits: ZoteroWaitInfo[] = [];
      const { transport } = createMockTransport(() => ({
        status: 503,
        headers: {},
        bodyText: 'unavailable',
      }));
      const client = new ZoteroHttpClient({ transport });
      const exit = await runWithTestClock(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            Effect.exit(client.getItem('k', '1', 'X', { onWait: (info) => waits.push(info) })),
          );
          yield* TestClock.adjust(1000);
          yield* TestClock.adjust(2000);
          yield* TestClock.adjust(4000);
          return yield* Fiber.join(fiber);
        }),
      );
      const err = unwrapFailure(exit);
      expect(err).toBeInstanceOf(SourceTransientError);
      expect((err as SourceTransientError).status).toBe(503);
      expect(waits.map((w) => [w.reason, w.waitMs])).toEqual([
        ['transient', 1000],
        ['transient', 2000],
        ['transient', 4000],
      ]);
    });

    it('fails with SourceRateLimitError when 429 retries are exhausted', async () => {
      const { transport } = createMockTransport(() => ({
        status: 429,
        headers: { 'Retry-After': '1' },
        bodyText: 'limit',
      }));
      const client = new ZoteroHttpClient({ transport });
      const exit = await runWithTestClock(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(Effect.exit(client.getItem('k', '1', 'X')));
          yield* TestClock.adjust(1000);
          yield* TestClock.adjust(1000);
          yield* TestClock.adjust(1000);
          return yield* Fiber.join(fiber);
        }),
      );
      const err = unwrapFailure(exit);
      expect(err).toBeInstanceOf(SourceRateLimitError);
      expect((err as SourceRateLimitError).retryAfterMs).toBe(1000);
    });

    it('retries transient network errors and 500 responses', async () => {
      const { transport } = createMockTransport((_, idx): HttpResponse => {
        if (idx === 0) {
          throw new Error('ECONNRESET');
        }
        if (idx === 1) {
          return { status: 500, headers: {}, bodyText: 'boom' };
        }
        return { status: 200, headers: {}, bodyText: JSON.stringify({ key: 'RECOVERED' }) };
      });
      const client = new ZoteroHttpClient({ transport });
      const item = await runWithTestClock(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(client.getItem('k', '1', 'RECOVERED'));
          yield* TestClock.adjust(1000);
          yield* TestClock.adjust(2000);
          return yield* Fiber.join(fiber);
        }),
      );
      expect(item.key).toBe('RECOVERED');
    });
  });

  describe('pagination and D1 restart semantics', () => {
    it('returns notModified on 304 for page 0 with If-Modified-Since-Version', async () => {
      const { transport, requests } = createMockTransport(() => ({
        status: 304,
        headers: { Backoff: '2' },
        bodyText: '',
      }));
      const client = new ZoteroHttpClient({ transport });
      const res = await runEffect(client.listItems('k', '7', { since: 42, includeTrashed: true }));
      expect(res).toEqual({
        notModified: true,
        items: [],
        libraryVersion: 42,
        totalResults: 0,
      });
      expect(requests[0]?.headers['If-Modified-Since-Version']).toBe('42');
      expect(requests[0]?.headers['If-Unmodified-Since-Version']).toBeUndefined();
      expect(requests[0]?.url).toContain('since=42');
      expect(requests[0]?.url).toContain('includeTrashed=1');
    });

    it('sends If-Unmodified-Since-Version only on subsequent pages and omits If-Modified-Since-Version', async () => {
      const { transport, requests } = createMockTransport((req): HttpResponse => {
        const start = Number(new URL(req.url).searchParams.get('start'));
        return {
          status: 200,
          headers: {
            'Last-Modified-Version': '100',
            'Total-Results': '250',
          },
          bodyText: JSON.stringify([{ key: `P_${start}` }]),
        };
      });
      const client = new ZoteroHttpClient({ transport });
      const res = await runEffect(client.listItems('k', '7', { since: 50 }));
      expect(res.notModified).toBe(false);
      expect(res.libraryVersion).toBe(100);
      expect(res.items.map((item) => item.key)).toEqual(['P_0', 'P_100', 'P_200']);
      expect(requests).toHaveLength(3);
      expect(requests[0]?.headers['If-Modified-Since-Version']).toBe('50');
      expect(requests[0]?.headers['If-Unmodified-Since-Version']).toBeUndefined();
      for (const req of requests.slice(1)) {
        expect(req.headers['If-Modified-Since-Version']).toBeUndefined();
        expect(req.headers['If-Unmodified-Since-Version']).toBe('100');
      }
    });

    it('restarts full pagination from start=0 when a subsequent page returns 412', async () => {
      let failedOnce = false;
      const starts: number[] = [];
      const { transport } = createMockTransport((req): HttpResponse => {
        const start = Number(new URL(req.url).searchParams.get('start'));
        starts.push(start);
        if (start === 100 && !failedOnce) {
          failedOnce = true;
          return { status: 412, headers: { 'Last-Modified-Version': '101' }, bodyText: '' };
        }
        const version = failedOnce ? '101' : '100';
        return {
          status: 200,
          headers: {
            'Last-Modified-Version': version,
            'Total-Results': '150',
          },
          bodyText: JSON.stringify([{ key: `V${version}_${start}` }]),
        };
      });
      const client = new ZoteroHttpClient({ transport });
      const res = await runEffect(client.listItems('k', '7'));
      expect(starts).toEqual([0, 100, 0, 100]);
      expect(res.libraryVersion).toBe(101);
      expect(res.items.map((item) => item.key)).toEqual(['V101_0', 'V101_100']);
    });

    it('restarts when Last-Modified-Version drifts across pages and fails after 3 restarts', async () => {
      let version = 10;
      const { transport, requests } = createMockTransport((req): HttpResponse => {
        const start = Number(new URL(req.url).searchParams.get('start'));
        if (start === 0) {
          version += 1;
        }
        return {
          status: 200,
          headers: {
            'Last-Modified-Version': String(start === 0 ? version : version + 1),
            'Total-Results': '150',
          },
          bodyText: JSON.stringify([{ key: `K_${start}` }]),
        };
      });
      const client = new ZoteroHttpClient({ transport });
      const exit = await runEffect(Effect.exit(client.listItems('k', '7')));
      const err = unwrapFailure(exit);
      expect(err).toBeInstanceOf(SourceTransientError);
      expect((err as SourceTransientError).code).toBe('ZOTERO_PAGINATION_VERSION_CONFLICT');
      expect(requests).toHaveLength(8);
    });
  });

  describe('endpoint helpers', () => {
    it('supports listCollections, listTopItems, listItemChildren, and getDeleted', async () => {
      const { transport, requests } = createMockTransport((req): HttpResponse => {
        const pathname = new URL(req.url).pathname;
        if (pathname.endsWith('/deleted')) {
          return {
            status: 200,
            headers: { 'Last-Modified-Version': '88' },
            bodyText: JSON.stringify({ collections: ['C1'], items: ['I1', 'I2'] }),
          };
        }
        return {
          status: 200,
          headers: { 'Last-Modified-Version': '88', 'Total-Results': '1' },
          bodyText: JSON.stringify([{ key: 'X' }]),
        };
      });
      const client = new ZoteroHttpClient({ transport });
      await runEffect(client.listCollections('k', '5'));
      await runEffect(client.listTopItems('k', '5', { itemType: '-note', itemKey: ['A', 'B'] }));
      await runEffect(client.listCollectionTopItems('k', '5', 'COL1', { itemType: '-note' }));
      await runEffect(client.listItemChildren('k', '5', 'PARENT1'));
      const deleted = await runEffect(client.getDeleted('k', '5', 80));

      expect(requests[0]?.url).toContain('/users/5/collections');
      expect(requests[1]?.url).toContain('/users/5/items/top');
      expect(requests[1]?.url).toContain('itemType=-note');
      expect(requests[1]?.url).toContain('itemKey=A%2CB');
      expect(requests[2]?.url).toContain('/users/5/collections/COL1/items/top');
      expect(requests[3]?.url).toContain('/users/5/items/PARENT1/children');
      expect(deleted).toEqual({
        notModified: false,
        collections: ['C1'],
        items: ['I1', 'I2'],
        searches: [],
        tags: [],
        settings: [],
        libraryVersion: 88,
      });
    });

    it('returns notModified on 304 for getDeleted', async () => {
      const { transport } = createMockTransport(() => ({
        status: 304,
        headers: {},
        bodyText: '',
      }));
      const client = new ZoteroHttpClient({ transport });
      const deleted = await runEffect(client.getDeleted('k', '5', 80));
      expect(deleted.notModified).toBe(true);
      expect(deleted.libraryVersion).toBe(80);
      expect(deleted.items).toEqual([]);
    });

    it('short-circuits remaining pages on 412 conflict and restarts', async () => {
      let round = 0;
      const seenStartsRound1: string[] = [];
      const { transport } = createMockTransport((req): HttpResponse => {
        const start = new URL(req.url).searchParams.get('start') ?? '0';
        if (start === '0') {
          round += 1;
          return {
            status: 200,
            headers: { 'Last-Modified-Version': String(round === 1 ? 10 : 11), 'Total-Results': '10' },
            bodyText: JSON.stringify([{ key: 'A' }]),
          };
        }
        if (round === 1) {
          seenStartsRound1.push(start);
          return { status: 412, headers: {}, bodyText: '' };
        }
        return {
          status: 200,
          headers: { 'Last-Modified-Version': '11', 'Total-Results': '10' },
          bodyText: JSON.stringify([{ key: `P${start}` }]),
        };
      });
      const client = new ZoteroHttpClient({ transport, maxPageRestarts: 2 });
      const res = await runEffect(client.listItems('k', '5', { limit: 1 }));
      expect(res.libraryVersion).toBe(11);
      expect(res.items).toHaveLength(10);
      expect(seenStartsRound1.length).toBeLessThan(9);
    });
  });
});
