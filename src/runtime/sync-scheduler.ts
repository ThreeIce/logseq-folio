import * as Clock from 'effect/Clock';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as FiberHandle from 'effect/FiberHandle';
import * as FiberSet from 'effect/FiberSet';
import * as Layer from 'effect/Layer';
import * as Scope from 'effect/Scope';
import { MIN_POLL_INTERVAL_MINUTES } from '../config/local-config';

export type ScheduledSyncTrigger = 'startup_delay' | 'poll';

export type SchedulerFireHandler = (trigger: ScheduledSyncTrigger) => Effect.Effect<void>;

export interface SyncSchedulerShape {
  readonly scheduleAfterBootEnabled: (
    startupDelaySeconds: number,
    pollIntervalMinutes: number,
    onFire: SchedulerFireHandler,
  ) => Effect.Effect<string>;
  readonly scheduleAfterInit: (
    pollIntervalMinutes: number,
    onFire: SchedulerFireHandler,
  ) => Effect.Effect<string>;
  readonly scheduleNextPoll: (
    pollIntervalMinutes: number,
    onFire: SchedulerFireHandler,
  ) => Effect.Effect<string>;
  readonly clear: () => Effect.Effect<void>;
  readonly getNextPollAt: () => string | null;
}

export class SyncScheduler extends Context.Service<SyncScheduler, SyncSchedulerShape>()(
  'SyncScheduler',
) {
  static readonly layer: Layer.Layer<SyncScheduler> = Layer.effect(
    SyncScheduler,
    makeSyncScheduler(),
  );
}

function normalizePollIntervalMinutes(minutes: number): number {
  if (!Number.isFinite(minutes)) {
    return MIN_POLL_INTERVAL_MINUTES;
  }
  return Math.max(MIN_POLL_INTERVAL_MINUTES, Math.floor(minutes));
}

function normalizeStartupDelaySeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) {
    return 0;
  }
  return Math.max(0, Math.floor(seconds));
}

export function makeSyncScheduler(): Effect.Effect<SyncSchedulerShape, never, Scope.Scope> {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const fireFibers = yield* FiberSet.make<void, never>();
    const timerHandle = yield* FiberHandle.make<void, never>();
    let nextPollAt: string | null = null;
    let closed = false;

    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        closed = true;
        nextPollAt = null;
      }),
    );

    const clear = (): Effect.Effect<void> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          nextPollAt = null;
          yield* FiberHandle.clear(timerHandle);
        }),
      );

    const scheduleInternal = (
      delayMs: number,
      initialTrigger: ScheduledSyncTrigger,
      pollMinutes: number,
      onFire: SchedulerFireHandler,
    ): Effect.Effect<string> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (closed) {
            return yield* Effect.interrupt;
          }
          yield* FiberHandle.clear(timerHandle);

          const clampedDelayMs = Math.max(0, delayMs);
          const nowMs = yield* Clock.currentTimeMillis;
          const scheduledAt = new Date(nowMs + clampedDelayMs).toISOString();
          nextPollAt = scheduledAt;

          const loop = Effect.gen(function* () {
            let currentDelayMs = clampedDelayMs;
            let currentTrigger: ScheduledSyncTrigger = initialTrigger;

            while (true) {
              yield* Effect.sleep(currentDelayMs);
              if (closed) {
                return;
              }
              nextPollAt = null;

              const fireFiber = yield* FiberSet.run(
                fireFibers,
                Effect.interruptible(Effect.suspend(() => onFire(currentTrigger))).pipe(
                  Effect.catchCause(() => Effect.void),
                ),
              );
              yield* Fiber.await(fireFiber);
              if (closed) {
                return;
              }

              const pollDelayMs = pollMinutes * 60_000;
              const nowAfter = yield* Clock.currentTimeMillis;
              nextPollAt = new Date(nowAfter + pollDelayMs).toISOString();
              currentDelayMs = pollDelayMs;
              currentTrigger = 'poll';
            }
          });

          yield* FiberHandle.run(timerHandle, Effect.interruptible(loop));
          return scheduledAt;
        }),
      );

    const scheduleAfterBootEnabled = (
      startupDelaySeconds: number,
      pollIntervalMinutes: number,
      onFire: SchedulerFireHandler,
    ): Effect.Effect<string> => {
      const delayMs = normalizeStartupDelaySeconds(startupDelaySeconds) * 1000;
      const clampedPollMinutes = normalizePollIntervalMinutes(pollIntervalMinutes);
      return scheduleInternal(delayMs, 'startup_delay', clampedPollMinutes, onFire);
    };

    const scheduleNextPoll = (
      pollIntervalMinutes: number,
      onFire: SchedulerFireHandler,
    ): Effect.Effect<string> => {
      const clampedPollMinutes = normalizePollIntervalMinutes(pollIntervalMinutes);
      const delayMs = clampedPollMinutes * 60_000;
      return scheduleInternal(delayMs, 'poll', clampedPollMinutes, onFire);
    };

    const scheduleAfterInit = (
      pollIntervalMinutes: number,
      onFire: SchedulerFireHandler,
    ): Effect.Effect<string> => scheduleNextPoll(pollIntervalMinutes, onFire);

    const getNextPollAt = (): string | null => nextPollAt;

    return {
      scheduleAfterBootEnabled,
      scheduleAfterInit,
      scheduleNextPoll,
      clear,
      getNextPollAt,
    };
  });
}
