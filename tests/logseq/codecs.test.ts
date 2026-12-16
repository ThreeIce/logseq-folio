import type { ILSPluginUser, PageEntity } from '@logseq/libs/dist/LSPlugin';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import { describe, expect, it, vi } from 'vitest';
import {
  JournalDateResolver,
  decodeDateTimeValue,
  decodeJsonPropertyValue,
  encodeDateTimeValue,
  extractEntityIds,
  extractStringArray,
  formatJournalDayToIsoDate,
} from '../../src/logseq/codecs';
import { checkDbGraph, getCurrentGraphKey, LogseqSdk } from '../../src/logseq/logseq-sdk';
import { runEffect } from '../helpers/effect-test';

function createMockSdk(overrides: Partial<{
  checkCurrentIsDbGraph: () => Promise<boolean>;
  getCurrentGraph: () => Promise<{ url?: string; path?: string; name?: string } | null>;
  createJournalPage: (date: string | Date) => Promise<PageEntity | null>;
}> = {}): ILSPluginUser {
  return {
    App: {
      checkCurrentIsDbGraph: overrides.checkCurrentIsDbGraph ?? vi.fn(async () => true),
      getCurrentGraph:
        overrides.getCurrentGraph ??
        vi.fn(async () => ({
          url: 'logseq_db_folio test',
          name: 'logseq_db_folio test',
          path: 'C:/graphs/folio test',
        })),
    },
    Editor: {
      createJournalPage:
        overrides.createJournalPage ??
        vi.fn(async (date: string | Date) => ({
          id: 500,
          uuid: `journal-${String(date)}`,
          title: String(date),
        }) as unknown as PageEntity),
    },
  } as unknown as ILSPluginUser;
}

describe('logseq-sdk', () => {
  it('checks DB graph status and derives graph key', async () => {
    const sdk = createMockSdk();
    expect(await runEffect(checkDbGraph(), LogseqSdk.layer(sdk))).toBe(true);
    expect(await runEffect(getCurrentGraphKey(), LogseqSdk.layer(sdk))).toBe(
      'logseq_db_folio test',
    );

    const nonDbSdk = createMockSdk({
      checkCurrentIsDbGraph: vi.fn(async () => false),
      getCurrentGraph: vi.fn(async () => null),
    });
    expect(await runEffect(checkDbGraph(), LogseqSdk.layer(nonDbSdk))).toBe(false);
    expect(await runEffect(getCurrentGraphKey(), LogseqSdk.layer(nonDbSdk))).toBeNull();
  });
});

describe('codecs (A3, A4, A5)', () => {
  it('decodes A3 json property values from string or object', () => {
    expect(decodeJsonPropertyValue('{"schemaVersion":1,"ok":true}')).toEqual({
      schemaVersion: 1,
      ok: true,
    });
    const obj = { schemaVersion: 1 };
    expect(decodeJsonPropertyValue(obj)).toBe(obj);
    expect(decodeJsonPropertyValue('{bad json')).toBeNull();
    expect(decodeJsonPropertyValue('')).toBeNull();
    expect(decodeJsonPropertyValue(null)).toBeNull();
    expect(decodeJsonPropertyValue(undefined)).toBeNull();
  });

  it('encodes and decodes A4 datetime values as epoch milliseconds', () => {
    const iso = '2026-12-05T10:20:30.000Z';
    const expected = Date.parse(iso);
    expect(encodeDateTimeValue(iso)).toBe(expected);
    expect(encodeDateTimeValue('not-a-date')).toBeNull();
    expect(encodeDateTimeValue('')).toBeNull();
    expect(encodeDateTimeValue(null)).toBeNull();

    expect(decodeDateTimeValue(expected)).toBe(expected);
    expect(decodeDateTimeValue(Number.NaN)).toBeNull();
    expect(decodeDateTimeValue(Number.POSITIVE_INFINITY)).toBeNull();
    expect(decodeDateTimeValue('2026-12-05')).toBeNull();
    expect(decodeDateTimeValue(null)).toBeNull();
  });

  it('formats journal-day integers to ISO YYYY-MM-DD', () => {
    expect(formatJournalDayToIsoDate(20261205)).toBe('2026-12-05');
    expect(formatJournalDayToIsoDate(20240229)).toBe('2024-02-29');
    expect(formatJournalDayToIsoDate(20260229)).toBeNull();
    expect(formatJournalDayToIsoDate(20261301)).toBeNull();
    expect(formatJournalDayToIsoDate(12345)).toBeNull();
    expect(formatJournalDayToIsoDate(20261205.5)).toBeNull();
  });

  it('extracts A5 entity IDs from ref objects, numbers, and arrays', () => {
    expect(extractEntityIds(42)).toEqual([42]);
    expect(extractEntityIds({ id: 7 })).toEqual([7]);
    expect(extractEntityIds({ ':db/id': 9 })).toEqual([9]);
    expect(extractEntityIds([{ id: 10 }, { id: 20 }, { id: 10 }, { ':db/id': 30 }])).toEqual([
      10, 20, 30,
    ]);
    expect(extractEntityIds([1, 2, 'bad', null, 2])).toEqual([1, 2]);
    expect(extractEntityIds(null)).toEqual([]);
  });

  it('extracts string arrays cleanly from string or array inputs', () => {
    expect(extractStringArray('readwise-reader:doc:1')).toEqual(['readwise-reader:doc:1']);
    expect(extractStringArray(['a', 'b', 'a', '', 123])).toEqual(['a', 'b']);
    expect(extractStringArray('')).toEqual([]);
    expect(extractStringArray(undefined)).toEqual([]);
  });

  it('caches createJournalPage calls per unique YYYY-MM-DD in JournalDateResolver', async () => {
    let nextId = 900;
    const createJournalPage = vi.fn(async (date: string | Date) => {
      nextId += 1;
      return { id: nextId, uuid: `j-${String(date)}`, title: String(date) } as unknown as PageEntity;
    });
    const sdk = createMockSdk({ createJournalPage });
    const resolver = new JournalDateResolver();

    const [r1, r2, r3, r4, rInvalid] = await runEffect(
      Effect.gen(function* () {
        const [a, b] = yield* Effect.all(
          [resolver.resolve('2026-12-05'), resolver.resolve('2026-12-05')],
          { concurrency: 'unbounded' },
        );
        const c = yield* resolver.resolve('2026-12-05');
        const d = yield* resolver.resolve('2026-12-06');
        const inv = yield* resolver.resolve('2026-02-30');
        return [a, b, c, d, inv] as const;
      }),
      LogseqSdk.layer(sdk),
    );

    expect(r1).toEqual({ entityId: 901 });
    expect(r2).toEqual({ entityId: 901 });
    expect(r3).toEqual({ entityId: 901 });
    expect(r4).toEqual({ entityId: 902 });
    expect(rInvalid).toBeNull();
    expect(createJournalPage).toHaveBeenCalledTimes(2);
    expect(createJournalPage).toHaveBeenNthCalledWith(1, '2026-12-05');
    expect(createJournalPage).toHaveBeenNthCalledWith(2, '2026-12-06');
    expect(resolver.sdkCalls).toBe(2);
  });

  it('uses pre-seeded journal dates without calling createJournalPage', async () => {
    const createJournalPage = vi.fn(async () => null);
    const sdk = createMockSdk({ createJournalPage });
    const resolver = new JournalDateResolver(new Map([['2026-12-05', 777]]));

    expect(await runEffect(resolver.resolve('2026-12-05'), LogseqSdk.layer(sdk))).toEqual({
      entityId: 777,
    });
    expect(createJournalPage).not.toHaveBeenCalled();
    expect(resolver.sdkCalls).toBe(0);
  });

  it('recovers cleanly after SDK failure and owner fiber interruption', async () => {
    let attempt = 0;
    let releaseFirstCall: (() => void) | null = null;
    const createJournalPage = vi.fn(async (date: string | Date) => {
      attempt += 1;
      if (attempt === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstCall = resolve;
        });
        return { id: 901, uuid: `j-${String(date)}`, title: String(date) } as unknown as PageEntity;
      }
      if (attempt === 2) {
        throw new Error('transient journal failure');
      }
      return { id: 903, uuid: `j-${String(date)}`, title: String(date) } as unknown as PageEntity;
    });
    const sdk = createMockSdk({ createJournalPage });
    const resolver = new JournalDateResolver();

    const recovered = await runEffect(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(resolver.resolve('2026-12-07'));
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        const interruptExit = yield* Fiber.await(fiber);
        expect(Exit.hasInterrupts(interruptExit)).toBe(true);
        releaseFirstCall?.();

        const failExit = yield* Effect.exit(resolver.resolve('2026-12-07'));
        expect(Exit.isFailure(failExit)).toBe(true);

        return yield* resolver.resolve('2026-12-07');
      }),
      LogseqSdk.layer(sdk),
    );

    expect(recovered).toEqual({ entityId: 903 });
    expect(createJournalPage).toHaveBeenCalledTimes(3);
    expect(resolver.sdkCalls).toBe(3);
  });
});
