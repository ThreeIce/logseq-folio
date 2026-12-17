import { useEffect, useState } from 'preact/hooks';
import type { ProgressDescriptor } from '../i18n/descriptors';

export function getProgressResumeAtMs(
  progress: ProgressDescriptor | null | undefined,
): number | null {
  if (!progress) {
    return null;
  }
  if (
    progress.kind === 'wait_rate_limit' ||
    progress.kind === 'wait_retry' ||
    progress.kind === 'wait_throttle'
  ) {
    return progress.resumeAtMs ?? null;
  }
  return null;
}

function getRemainingSecondBucket(resumeAtMs: number, nowMs: number): number {
  return Math.max(1, Math.ceil((resumeAtMs - nowMs) / 1000));
}

export function useCountdownNow(resumeAtMs: number | null): number | undefined {
  const [tick, setTick] = useState<{ readonly bucket: number; readonly nowMs: number } | null>(
    () => {
      if (resumeAtMs === null) {
        return null;
      }
      const nowMs = Date.now();
      return { bucket: getRemainingSecondBucket(resumeAtMs, nowMs), nowMs };
    },
  );

  useEffect(() => {
    if (resumeAtMs === null) {
      setTick(null);
      return;
    }
    const update = () => {
      const nowMs = Date.now();
      const bucket = getRemainingSecondBucket(resumeAtMs, nowMs);
      setTick((prev) => (prev !== null && prev.bucket === bucket ? prev : { bucket, nowMs }));
      return nowMs >= resumeAtMs;
    };
    if (update()) {
      return;
    }
    const timer = setInterval(() => {
      if (update()) {
        clearInterval(timer);
      }
    }, 250);
    return () => {
      clearInterval(timer);
    };
  }, [resumeAtMs]);

  return resumeAtMs === null ? undefined : (tick?.nowMs ?? Date.now());
}
