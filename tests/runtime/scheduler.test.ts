import { describe, expect, it, vi } from 'vitest';
import {
  SyncScheduler,
  type ScheduledSyncTrigger,
  type SchedulerTimerApi,
} from '../../src/runtime/scheduler';

interface FakeTimerEntry {
  readonly id: number;
  readonly fireAt: number;
  readonly cb: () => void;
  cleared: boolean;
}

class FakeClock {
  currentMs: number;
  private nextId = 1;
  readonly timers: FakeTimerEntry[] = [];
  readonly clearedIds: number[] = [];

  constructor(startIso: string) {
    this.currentMs = Date.parse(startIso);
  }

  readonly api: SchedulerTimerApi = {
    setTimeout: (cb, ms) => {
      const entry: FakeTimerEntry = {
        id: this.nextId++,
        fireAt: this.currentMs + ms,
        cb,
        cleared: false,
      };
      this.timers.push(entry);
      return entry.id;
    },
    clearTimeout: (handle) => {
      const id = handle as number;
      this.clearedIds.push(id);
      const entry = this.timers.find((t) => t.id === id);
      if (entry) {
        entry.cleared = true;
      }
    },
    now: () => this.currentMs,
  };

  async advanceBy(ms: number): Promise<void> {
    const targetMs = this.currentMs + ms;
    while (true) {
      const next = this.timers
        .filter((t) => !t.cleared && t.fireAt <= targetMs)
        .sort((a, b) => a.fireAt - b.fireAt)[0];
      if (!next) {
        break;
      }
      next.cleared = true;
      this.currentMs = next.fireAt;
      next.cb();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    }
    this.currentMs = targetMs;
  }
}

describe('runtime/scheduler', () => {
  it('scheduleAfterBootEnabled waits startupDelaySeconds then reschedules at pollIntervalMinutes', async () => {
    const clock = new FakeClock('2026-12-05T10:00:00.000Z');
    const scheduler = new SyncScheduler(clock.api);
    const fired: Array<{ trigger: ScheduledSyncTrigger; at: string }> = [];

    const firstScheduledAt = scheduler.scheduleAfterBootEnabled(60, 30, async (trigger) => {
      fired.push({ trigger, at: new Date(clock.currentMs).toISOString() });
    });

    expect(firstScheduledAt).toBe('2026-12-05T10:01:00.000Z');
    expect(scheduler.getNextPollAt()).toBe('2026-12-05T10:01:00.000Z');

    await clock.advanceBy(59_000);
    expect(fired).toHaveLength(0);

    await clock.advanceBy(1_000);
    expect(fired).toEqual([{ trigger: 'startup_delay', at: '2026-12-05T10:01:00.000Z' }]);
    expect(scheduler.getNextPollAt()).toBe('2026-12-05T10:31:00.000Z');

    await clock.advanceBy(30 * 60_000);
    expect(fired).toEqual([
      { trigger: 'startup_delay', at: '2026-12-05T10:01:00.000Z' },
      { trigger: 'poll', at: '2026-12-05T10:31:00.000Z' },
    ]);
    expect(scheduler.getNextPollAt()).toBe('2026-12-05T11:01:00.000Z');
  });

  it('scheduleAfterInit does NOT trigger startupDelaySeconds or immediate pull', async () => {
    const clock = new FakeClock('2026-12-05T10:00:00.000Z');
    const scheduler = new SyncScheduler(clock.api);
    const onFire = vi.fn();

    const scheduledAt = scheduler.scheduleAfterInit(30, onFire);
    expect(scheduledAt).toBe('2026-12-05T10:30:00.000Z');
    expect(scheduler.getNextPollAt()).toBe('2026-12-05T10:30:00.000Z');

    await clock.advanceBy(60_000);
    expect(onFire).not.toHaveBeenCalled();

    await clock.advanceBy(28 * 60_000);
    expect(onFire).not.toHaveBeenCalled();

    await clock.advanceBy(60_000);
    expect(onFire).toHaveBeenCalledTimes(1);
    expect(onFire).toHaveBeenCalledWith('poll');
    expect(scheduler.getNextPollAt()).toBe('2026-12-05T11:00:00.000Z');
  });

  it('clear() cancels pending timer and stops auto-reschedule when called inside onFire', async () => {
    const clock = new FakeClock('2026-12-05T10:00:00.000Z');
    const scheduler = new SyncScheduler(clock.api);
    const onFire = vi.fn();

    scheduler.scheduleAfterBootEnabled(60, 30, onFire);
    scheduler.clear();
    expect(scheduler.getNextPollAt()).toBeNull();
    expect(clock.clearedIds.length).toBeGreaterThan(0);

    await clock.advanceBy(60 * 60_000);
    expect(onFire).not.toHaveBeenCalled();

    const stopInsideFire = vi.fn(() => {
      scheduler.clear();
    });
    scheduler.scheduleNextPoll(10, stopInsideFire);
    await clock.advanceBy(10 * 60_000);
    expect(stopInsideFire).toHaveBeenCalledTimes(1);
    expect(scheduler.getNextPollAt()).toBeNull();

    await clock.advanceBy(60 * 60_000);
    expect(stopInsideFire).toHaveBeenCalledTimes(1);
  });

  it('enforces minimum poll interval of 5 minutes', async () => {
    const clock = new FakeClock('2026-12-05T10:00:00.000Z');
    const scheduler = new SyncScheduler(clock.api);
    const onFire = vi.fn();

    const scheduledAt = scheduler.scheduleNextPoll(1, onFire);
    expect(scheduledAt).toBe('2026-12-05T10:05:00.000Z');

    await clock.advanceBy(4 * 60_000);
    expect(onFire).not.toHaveBeenCalled();

    await clock.advanceBy(60_000);
    expect(onFire).toHaveBeenCalledTimes(1);
  });
});
