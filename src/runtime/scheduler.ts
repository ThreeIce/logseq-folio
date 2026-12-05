import { MIN_POLL_INTERVAL_MINUTES } from '../config/local-config';

export type ScheduledSyncTrigger = 'startup_delay' | 'poll';

export type SchedulerFireHandler = (trigger: ScheduledSyncTrigger) => void | Promise<void>;

export interface SchedulerTimerApi {
  readonly setTimeout: (cb: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
  readonly now: () => number;
}

const DEFAULT_TIMER_API: SchedulerTimerApi = {
  setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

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

export class SyncScheduler {
  private readonly timer: SchedulerTimerApi;
  private activeHandle: unknown = null;
  private hasActiveTimer = false;
  private nextPollAt: string | null = null;
  private generation = 0;

  constructor(timer: Partial<SchedulerTimerApi> = {}) {
    this.timer = {
      setTimeout: timer.setTimeout ?? DEFAULT_TIMER_API.setTimeout,
      clearTimeout: timer.clearTimeout ?? DEFAULT_TIMER_API.clearTimeout,
      now: timer.now ?? DEFAULT_TIMER_API.now,
    };
  }

  scheduleAfterBootEnabled(
    startupDelaySeconds: number,
    pollIntervalMinutes: number,
    onFire: SchedulerFireHandler,
  ): string {
    const delayMs = normalizeStartupDelaySeconds(startupDelaySeconds) * 1000;
    const clampedPollMinutes = normalizePollIntervalMinutes(pollIntervalMinutes);
    return this.scheduleInternal(delayMs, 'startup_delay', clampedPollMinutes, onFire);
  }

  scheduleAfterInit(pollIntervalMinutes: number, onFire: SchedulerFireHandler): string {
    return this.scheduleNextPoll(pollIntervalMinutes, onFire);
  }

  scheduleNextPoll(pollIntervalMinutes: number, onFire: SchedulerFireHandler): string {
    const clampedPollMinutes = normalizePollIntervalMinutes(pollIntervalMinutes);
    const delayMs = clampedPollMinutes * 60_000;
    return this.scheduleInternal(delayMs, 'poll', clampedPollMinutes, onFire);
  }

  clear(): void {
    this.generation += 1;
    if (this.hasActiveTimer) {
      this.timer.clearTimeout(this.activeHandle);
      this.activeHandle = null;
      this.hasActiveTimer = false;
    }
    this.nextPollAt = null;
  }

  getNextPollAt(): string | null {
    return this.nextPollAt;
  }

  private scheduleInternal(
    delayMs: number,
    trigger: ScheduledSyncTrigger,
    nextPollMinutes: number,
    onFire: SchedulerFireHandler,
  ): string {
    this.clear();
    const gen = this.generation;
    const clampedDelayMs = Math.max(0, delayMs);
    const scheduledAt = new Date(this.timer.now() + clampedDelayMs).toISOString();
    this.nextPollAt = scheduledAt;
    this.hasActiveTimer = true;

    this.activeHandle = this.timer.setTimeout(() => {
      if (this.generation !== gen) {
        return;
      }
      this.activeHandle = null;
      this.hasActiveTimer = false;
      this.nextPollAt = null;

      const onSettled = (): void => {
        if (this.generation === gen) {
          this.scheduleNextPoll(nextPollMinutes, onFire);
        }
      };

      try {
        void Promise.resolve(onFire(trigger)).then(onSettled, onSettled);
      } catch {
        onSettled();
      }
    }, clampedDelayMs);

    return scheduledAt;
  }
}
