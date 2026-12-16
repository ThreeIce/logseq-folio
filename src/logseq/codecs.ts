import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Ref from 'effect/Ref';
import { LogseqSdk, type LogseqSdkError, trySdkPromise } from './logseq-sdk';

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export function decodeJsonPropertyValue(raw: unknown): unknown {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return null;
    }
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object') {
    return raw;
  }
  return null;
}

export function encodeDateTimeValue(isoString: string | null | undefined): number | null {
  if (typeof isoString !== 'string') {
    return null;
  }
  const trimmed = isoString.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function decodeDateTimeValue(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  return null;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function formatJournalDayToIsoDate(journalDay: number): string | null {
  if (!Number.isInteger(journalDay) || journalDay < 10000101 || journalDay > 99991231) {
    return null;
  }
  const year = Math.floor(journalDay / 10000);
  const month = Math.floor((journalDay % 10000) / 100);
  const day = journalDay % 100;
  if (!isValidCalendarDate(year, month, day)) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function extractSingleEntityId(item: unknown): number | null {
  if (typeof item === 'number' && Number.isInteger(item)) {
    return item;
  }
  if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
    const record = item as Record<string, unknown>;
    const candidate = record['id'] ?? record[':db/id'] ?? record['db/id'];
    if (typeof candidate === 'number' && Number.isInteger(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function extractEntityIds(raw: unknown): readonly number[] {
  if (raw === null || raw === undefined) {
    return [];
  }
  const items = Array.isArray(raw) ? raw : [raw];
  const seen = new Set<number>();
  const result: number[] = [];
  for (const item of items) {
    const id = extractSingleEntityId(item);
    if (id !== null && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

export function extractStringValue(raw: unknown): string | null {
  if (typeof raw === 'string') {
    return raw;
  }
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const candidate =
      record[':block/title'] ??
      record['block/title'] ??
      record['title'] ??
      record[':block/content'] ??
      record['block/content'] ??
      record['content'];
    if (typeof candidate === 'string') {
      return candidate;
    }
  }
  return null;
}

export function extractStringArray(raw: unknown): readonly string[] {
  if (raw === null || raw === undefined) {
    return [];
  }
  const items = Array.isArray(raw) ? raw : [raw];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const extracted = extractStringValue(item);
    if (extracted !== null && extracted.length > 0 && !seen.has(extracted)) {
      seen.add(extracted);
      result.push(extracted);
    }
  }
  return result;
}

export interface ResolvedJournalDate {
  readonly entityId: number;
}

type InflightJournalDeferred = Deferred.Deferred<ResolvedJournalDate | null, LogseqSdkError>;

interface JournalDateResolverState {
  readonly resolved: ReadonlyMap<string, ResolvedJournalDate | null>;
  readonly inflight: ReadonlyMap<string, InflightJournalDeferred>;
  readonly sdkCalls: number;
}

type ResolveSlotAction =
  | { readonly kind: 'cached'; readonly value: ResolvedJournalDate | null }
  | { readonly kind: 'inflight'; readonly deferred: InflightJournalDeferred }
  | { readonly kind: 'fetch'; readonly deferred: InflightJournalDeferred };

export class JournalDateResolver {
  private readonly stateRef: Ref.Ref<JournalDateResolverState>;

  constructor(initialByIsoDate?: ReadonlyMap<string, number>) {
    const resolved = new Map<string, ResolvedJournalDate | null>();
    if (initialByIsoDate) {
      for (const [isoDate, entityId] of initialByIsoDate) {
        if (Number.isInteger(entityId)) {
          resolved.set(isoDate, { entityId });
        }
      }
    }
    this.stateRef = Ref.makeUnsafe<JournalDateResolverState>({
      resolved,
      inflight: new Map(),
      sdkCalls: 0,
    });
  }

  get sdkCalls(): number {
    return Ref.getUnsafe(this.stateRef).sdkCalls;
  }

  resolve(
    yyyyMmDd: string,
  ): Effect.Effect<ResolvedJournalDate | null, LogseqSdkError, LogseqSdk> {
    const stateRef = this.stateRef;
    return Effect.gen(function* () {
      const trimmed = yyyyMmDd.trim();
      const match = ISO_DATE_PATTERN.exec(trimmed);
      if (!match) {
        return null;
      }
      const year = Number.parseInt(match[1] ?? '', 10);
      const month = Number.parseInt(match[2] ?? '', 10);
      const day = Number.parseInt(match[3] ?? '', 10);
      if (!isValidCalendarDate(year, month, day)) {
        return null;
      }

      const sdk = yield* LogseqSdk;
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const action = yield* Ref.modify(
            stateRef,
            (state): readonly [ResolveSlotAction, JournalDateResolverState] => {
              if (state.resolved.has(trimmed)) {
                return [{ kind: 'cached', value: state.resolved.get(trimmed) ?? null }, state];
              }
              const existing = state.inflight.get(trimmed);
              if (existing) {
                return [{ kind: 'inflight', deferred: existing }, state];
              }
              const deferred = Deferred.makeUnsafe<ResolvedJournalDate | null, LogseqSdkError>();
              const nextInflight = new Map(state.inflight);
              nextInflight.set(trimmed, deferred);
              return [
                { kind: 'fetch', deferred },
                {
                  resolved: state.resolved,
                  inflight: nextInflight,
                  sdkCalls: state.sdkCalls + 1,
                },
              ];
            },
          );

          if (action.kind === 'cached') {
            return action.value;
          }
          if (action.kind === 'inflight') {
            return yield* restore(Deferred.await(action.deferred));
          }

          return yield* restore(
            trySdkPromise('Editor.createJournalPage', () =>
              sdk.Editor.createJournalPage(trimmed),
            ).pipe(
              Effect.map((page): ResolvedJournalDate | null =>
                page && typeof page.id === 'number' && Number.isInteger(page.id)
                  ? { entityId: page.id }
                  : null,
              ),
            ),
          ).pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                yield* Ref.update(stateRef, (state) => {
                  const nextInflight = new Map(state.inflight);
                  nextInflight.delete(trimmed);
                  if (Exit.isSuccess(exit)) {
                    const nextResolved = new Map(state.resolved);
                    nextResolved.set(trimmed, exit.value);
                    return {
                      resolved: nextResolved,
                      inflight: nextInflight,
                      sdkCalls: state.sdkCalls,
                    };
                  }
                  return {
                    resolved: state.resolved,
                    inflight: nextInflight,
                    sdkCalls: state.sdkCalls,
                  };
                });
                yield* Deferred.done(action.deferred, exit);
              }),
            ),
          );
        }),
      );
    });
  }
}
