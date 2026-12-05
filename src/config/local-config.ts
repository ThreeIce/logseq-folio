export const DEFAULT_POLL_INTERVAL_MINUTES = 30;
export const MIN_POLL_INTERVAL_MINUTES = 5;
export const DEFAULT_STARTUP_DELAY_SECONDS = 60;

export interface ReadwiseCursorState {
  readonly lastUpdatedAfter: string | null;
  readonly lastAdmissionRuleHash: string | null;
  readonly pendingRetryDocIds: readonly string[];
  readonly lastSuccessAt: string | null;
}

export interface PerGraphLocalState {
  readonly readwiseAccessToken: string;
  readonly enabled: boolean;
  readonly autoSyncEnabled: boolean;
  readonly pollIntervalMinutes: number;
  readonly startupDelaySeconds: number;
  readonly knownConfigPageUuid: string | null;
  readonly readwiseCursor: ReadwiseCursorState;
}

export interface LocalPluginSettings {
  readonly byGraphKey: Readonly<Record<string, PerGraphLocalState>>;
}

export interface GraphInfoLike {
  readonly url?: string;
  readonly path?: string;
  readonly name?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asNullableNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

export function createDefaultGraphLocalState(
  mode: 'fresh_init' | 'device_join' = 'fresh_init',
): PerGraphLocalState {
  return {
    readwiseAccessToken: '',
    enabled: false,
    autoSyncEnabled: mode === 'device_join' ? false : true,
    pollIntervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES,
    startupDelaySeconds: DEFAULT_STARTUP_DELAY_SECONDS,
    knownConfigPageUuid: null,
    readwiseCursor: {
      lastUpdatedAfter: null,
      lastAdmissionRuleHash: null,
      pendingRetryDocIds: [],
      lastSuccessAt: null,
    },
  };
}

function parsePerGraphLocalState(raw: unknown): PerGraphLocalState | null {
  if (!isPlainObject(raw)) {
    return null;
  }

  const defaults = createDefaultGraphLocalState('fresh_init');

  const pollIntervalMinutes =
    typeof raw.pollIntervalMinutes === 'number' && Number.isFinite(raw.pollIntervalMinutes)
      ? Math.max(MIN_POLL_INTERVAL_MINUTES, Math.floor(raw.pollIntervalMinutes))
      : defaults.pollIntervalMinutes;

  const startupDelaySeconds =
    typeof raw.startupDelaySeconds === 'number' && Number.isFinite(raw.startupDelaySeconds)
      ? Math.max(0, Math.floor(raw.startupDelaySeconds))
      : defaults.startupDelaySeconds;

  const rawCursor = isPlainObject(raw.readwiseCursor) ? raw.readwiseCursor : null;
  const retryIds: string[] = [];
  if (rawCursor && Array.isArray(rawCursor.pendingRetryDocIds)) {
    const seen = new Set<string>();
    for (const id of rawCursor.pendingRetryDocIds) {
      if (typeof id === 'string' && id.trim().length > 0 && !seen.has(id)) {
        seen.add(id);
        retryIds.push(id);
      }
    }
  }

  return {
    readwiseAccessToken:
      typeof raw.readwiseAccessToken === 'string'
        ? raw.readwiseAccessToken
        : defaults.readwiseAccessToken,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
    autoSyncEnabled:
      typeof raw.autoSyncEnabled === 'boolean' ? raw.autoSyncEnabled : defaults.autoSyncEnabled,
    pollIntervalMinutes,
    startupDelaySeconds,
    knownConfigPageUuid: asNullableNonEmptyString(raw.knownConfigPageUuid),
    readwiseCursor: {
      lastUpdatedAfter: rawCursor ? asNullableNonEmptyString(rawCursor.lastUpdatedAfter) : null,
      lastAdmissionRuleHash: rawCursor
        ? asNullableNonEmptyString(rawCursor.lastAdmissionRuleHash)
        : null,
      pendingRetryDocIds: retryIds,
      lastSuccessAt: rawCursor ? asNullableNonEmptyString(rawCursor.lastSuccessAt) : null,
    },
  };
}

export function parseLocalPluginSettings(raw: unknown): LocalPluginSettings {
  if (!isPlainObject(raw) || !isPlainObject(raw.byGraphKey)) {
    return { byGraphKey: {} };
  }

  const byGraphKey: Record<string, PerGraphLocalState> = {};
  for (const [graphKey, entry] of Object.entries(raw.byGraphKey)) {
    if (graphKey.trim().length === 0) {
      continue;
    }
    const parsed = parsePerGraphLocalState(entry);
    if (parsed !== null) {
      byGraphKey[graphKey] = parsed;
    }
  }

  return { byGraphKey };
}

export function deriveGraphKey(graphInfo: GraphInfoLike | null | undefined): string | null {
  if (!graphInfo) {
    return null;
  }
  const candidates = [graphInfo.url, graphInfo.path, graphInfo.name];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate;
    }
  }
  return null;
}
