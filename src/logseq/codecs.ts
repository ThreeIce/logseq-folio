import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';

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

export class JournalDateResolver {
  private readonly sdk: ILSPluginUser;
  private readonly resolvedCache = new Map<string, ResolvedJournalDate | null>();
  private readonly inflight = new Map<string, Promise<ResolvedJournalDate | null>>();
  private _sdkCalls = 0;

  constructor(sdk: ILSPluginUser, initialByIsoDate?: ReadonlyMap<string, number>) {
    this.sdk = sdk;
    if (initialByIsoDate) {
      for (const [isoDate, entityId] of initialByIsoDate) {
        if (Number.isInteger(entityId)) {
          this.resolvedCache.set(isoDate, { entityId });
        }
      }
    }
  }

  get sdkCalls(): number {
    return this._sdkCalls;
  }

  async resolve(yyyyMmDd: string): Promise<ResolvedJournalDate | null> {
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

    if (this.resolvedCache.has(trimmed)) {
      return this.resolvedCache.get(trimmed) ?? null;
    }

    const existingPromise = this.inflight.get(trimmed);
    if (existingPromise) {
      return existingPromise;
    }

    const promise = (async (): Promise<ResolvedJournalDate | null> => {
      this._sdkCalls += 1;
      const page = await this.sdk.Editor.createJournalPage(trimmed);
      if (page && typeof page.id === 'number' && Number.isInteger(page.id)) {
        const resolved: ResolvedJournalDate = { entityId: page.id };
        this.resolvedCache.set(trimmed, resolved);
        return resolved;
      }
      this.resolvedCache.set(trimmed, null);
      return null;
    })();

    this.inflight.set(trimmed, promise);
    try {
      return await promise;
    } finally {
      this.inflight.delete(trimmed);
    }
  }
}
