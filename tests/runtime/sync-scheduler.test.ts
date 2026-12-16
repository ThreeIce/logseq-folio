import * as Clock from 'effect/Clock';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Scope from 'effect/Scope';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import {
  makeSyncScheduler,
  type ScheduledSyncTrigger,
} from '../../src/runtime/sync-scheduler';
import { runWithTestClock } from '../helpers/effect-test';

const START_TIME_MS = Date.parse('2026-12-05T10:00:00.000Z');

describe('runtime/sync-scheduler', () => {
  it('scheduleAfterBootEnabled waits startupDelaySeconds then reschedules at pollIntervalMinutes', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME_MS);
        const scheduler = yield* makeSyncScheduler();
        const fired: Array<{ trigger: ScheduledSyncTrigger; at: string }> = [];

        const firstScheduledAt = yield* scheduler.scheduleAfterBootEnabled(60, 30, (trigger) =>
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis;
            fired.push({ trigger, at: new Date(nowMs).toISOString() });
          }),
        );

        expect(firstScheduledAt).toBe('2026-12-05T10:01:00.000Z');
        expect(scheduler.getNextPollAt()).toBe('2026-12-05T10:01:00.000Z');

        yield* TestClock.adjust('59 seconds');
        expect(fired).toHaveLength(0);

        yield* TestClock.adjust('1 second');
        expect(fired).toEqual([{ trigger: 'startup_delay', at: '2026-12-05T10:01:00.000Z' }]);
        expect(scheduler.getNextPollAt()).toBe('2026-12-05T10:31:00.000Z');

        yield* TestClock.adjust('30 minutes');
        expect(fired).toEqual([
          { trigger: 'startup_delay', at: '2026-12-05T10:01:00.000Z' },
          { trigger: 'poll', at: '2026-12-05T10:31:00.000Z' },
        ]);
        expect(scheduler.getNextPollAt()).toBe('2026-12-05T11:01:00.000Z');
      }),
    );
  });

  it('scheduleAfterInit does NOT trigger startupDelaySeconds or immediate pull', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME_MS);
        const scheduler = yield* makeSyncScheduler();
        const fired: ScheduledSyncTrigger[] = [];

        const scheduledAt = yield* scheduler.scheduleAfterInit(30, (trigger) =>
          Effect.sync(() => {
            fired.push(trigger);
          }),
        );

        expect(scheduledAt).toBe('2026-12-05T10:30:00.000Z');
        expect(scheduler.getNextPollAt()).toBe('2026-12-05T10:30:00.000Z');

        yield* TestClock.adjust('1 minute');
        expect(fired).toHaveLength(0);

        yield* TestClock.adjust('28 minutes');
        expect(fired).toHaveLength(0);

        yield* TestClock.adjust('1 minute');
        expect(fired).toEqual(['poll']);
        expect(scheduler.getNextPollAt()).toBe('2026-12-05T11:00:00.000Z');
      }),
    );
  });

  it('clear() cancels pending timer and stops auto-reschedule when called inside onFire', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME_MS);
        const scheduler = yield* makeSyncScheduler();
        const fired: ScheduledSyncTrigger[] = [];

        yield* scheduler.scheduleAfterBootEnabled(60, 30, (trigger) =>
          Effect.sync(() => {
            fired.push(trigger);
          }),
        );
        yield* scheduler.clear();
        expect(scheduler.getNextPollAt()).toBeNull();

        yield* TestClock.adjust('60 minutes');
        expect(fired).toHaveLength(0);

        let insideFireCount = 0;
        yield* scheduler.scheduleNextPoll(10, () =>
          Effect.gen(function* () {
            insideFireCount += 1;
            yield* scheduler.clear();
          }),
        );

        yield* TestClock.adjust('10 minutes');
        expect(insideFireCount).toBe(1);
        expect(scheduler.getNextPollAt()).toBeNull();

        yield* TestClock.adjust('60 minutes');
        expect(insideFireCount).toBe(1);
      }),
    );
  });

  it('enforces minimum poll interval of 5 minutes', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME_MS);
        const scheduler = yield* makeSyncScheduler();
        let fires = 0;

        const scheduledAt = yield* scheduler.scheduleNextPoll(1, () =>
          Effect.sync(() => {
            fires += 1;
          }),
        );

        expect(scheduledAt).toBe('2026-12-05T10:05:00.000Z');

        yield* TestClock.adjust('4 minutes');
        expect(fires).toBe(0);

        yield* TestClock.adjust('1 minute');
        expect(fires).toBe(1);
      }),
    );
  });

  it('cancels pending timers and clears nextPollAt when Scope closes', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME_MS);
        const childScope = yield* Scope.make();
        const scheduler = yield* makeSyncScheduler().pipe(Scope.provide(childScope));
        let fires = 0;

        yield* scheduler.scheduleNextPoll(5, () =>
          Effect.sync(() => {
            fires += 1;
          }),
        );
        expect(scheduler.getNextPollAt()).toBe('2026-12-05T10:05:00.000Z');

        yield* Scope.close(childScope, Exit.void);
        expect(scheduler.getNextPollAt()).toBeNull();

        yield* TestClock.adjust('60 minutes');
        expect(fires).toBe(0);
      }),
    );
  });

  it('leaves nextPollAt null when Scope closes while onFire is in flight', async () => {
    await runWithTestClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME_MS);
        const childScope = yield* Scope.make();
        const scheduler = yield* makeSyncScheduler().pipe(Scope.provide(childScope));
        const fireStarted = yield* Deferred.make<void>();

        yield* scheduler.scheduleNextPoll(5, () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(fireStarted, undefined);
            return yield* Effect.never;
          }),
        );

        const adjustFiber = yield* Effect.forkChild(TestClock.adjust('5 minutes'));
        yield* Deferred.await(fireStarted);
        expect(scheduler.getNextPollAt()).toBeNull();

        yield* Scope.close(childScope, Exit.void);
        yield* Fiber.await(adjustFiber);
        expect(scheduler.getNextPollAt()).toBeNull();
      }),
    );
  });
});
