import * as Option from 'effect/Option';
import * as Predicate from 'effect/Predicate';
import * as Schema from 'effect/Schema';
import * as SchemaGetter from 'effect/SchemaGetter';

export const DEFAULT_POLL_INTERVAL_MINUTES = 30;
export const MIN_POLL_INTERVAL_MINUTES = 5;
export const DEFAULT_STARTUP_DELAY_SECONDS = 60;

const NonEmptyTrimmedString = Schema.String.check(
  Schema.makeFilter((value) => value.trim().length > 0),
);

const PollIntervalMinutesSchema = Schema.Finite.pipe(
  Schema.decode({
    decode: SchemaGetter.transform((value) =>
      Math.max(MIN_POLL_INTERVAL_MINUTES, Math.floor(value)),
    ),
    encode: SchemaGetter.passthrough(),
  }),
);

const StartupDelaySecondsSchema = Schema.Finite.pipe(
  Schema.decode({
    decode: SchemaGetter.transform((value) => Math.max(0, Math.floor(value))),
    encode: SchemaGetter.passthrough(),
  }),
);

const DedupedNonEmptyStringsSchema = Schema.Array(Schema.Unknown).pipe(
  Schema.decodeTo(Schema.Array(NonEmptyTrimmedString), {
    decode: SchemaGetter.transform((items) => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const item of items) {
        if (typeof item === 'string' && item.trim().length > 0 && !seen.has(item)) {
          seen.add(item);
          out.push(item);
        }
      }
      return out;
    }),
    encode: SchemaGetter.passthrough(),
  }),
);

export const ReadwiseCursorStateSchema = Schema.Struct({
  lastUpdatedAfter: Schema.NullOr(NonEmptyTrimmedString),
  lastAdmissionRuleHash: Schema.NullOr(NonEmptyTrimmedString),
  pendingRetryDocIds: Schema.Array(NonEmptyTrimmedString),
  lastSuccessAt: Schema.NullOr(NonEmptyTrimmedString),
});

export interface ReadwiseCursorState {
  readonly lastUpdatedAfter: string | null;
  readonly lastAdmissionRuleHash: string | null;
  readonly pendingRetryDocIds: readonly string[];
  readonly lastSuccessAt: string | null;
}

export const PerGraphLocalStateSchema = Schema.Struct({
  readwiseAccessToken: Schema.String,
  enabled: Schema.Boolean,
  autoSyncEnabled: Schema.Boolean,
  pollIntervalMinutes: PollIntervalMinutesSchema,
  startupDelaySeconds: StartupDelaySecondsSchema,
  readwiseCursor: ReadwiseCursorStateSchema,
});

export interface PerGraphLocalState {
  readonly readwiseAccessToken: string;
  readonly enabled: boolean;
  readonly autoSyncEnabled: boolean;
  readonly pollIntervalMinutes: number;
  readonly startupDelaySeconds: number;
  readonly readwiseCursor: ReadwiseCursorState;
}

export const LocalPluginSettingsSchema = Schema.Struct({
  byGraphKey: Schema.Record(NonEmptyTrimmedString, PerGraphLocalStateSchema),
});

export interface LocalPluginSettings {
  readonly byGraphKey: Readonly<Record<string, PerGraphLocalState>>;
}

export interface GraphInfoLike {
  readonly url?: string;
  readonly path?: string;
  readonly name?: string;
}

const decodeNonEmptyStringOption = Schema.decodeUnknownOption(NonEmptyTrimmedString);
const decodeStringOption = Schema.decodeUnknownOption(Schema.String);
const decodeBooleanOption = Schema.decodeUnknownOption(Schema.Boolean);
const decodePollIntervalOption = Schema.decodeUnknownOption(PollIntervalMinutesSchema);
const decodeStartupDelayOption = Schema.decodeUnknownOption(StartupDelaySecondsSchema);
const decodeRetryIdsOption = Schema.decodeUnknownOption(DedupedNonEmptyStringsSchema);

function decodeOrDefault<T>(
  decode: (input: unknown) => Option.Option<T>,
  input: unknown,
  fallback: T,
): T {
  return Option.getOrElse(decode(input), () => fallback);
}

export function createDefaultGraphLocalState(
  mode: 'fresh_init' | 'device_join' = 'fresh_init',
): PerGraphLocalState {
  void mode;
  return {
    readwiseAccessToken: '',
    enabled: false,
    autoSyncEnabled: false,
    pollIntervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES,
    startupDelaySeconds: DEFAULT_STARTUP_DELAY_SECONDS,
    readwiseCursor: {
      lastUpdatedAfter: null,
      lastAdmissionRuleHash: null,
      pendingRetryDocIds: [],
      lastSuccessAt: null,
    },
  };
}

function parseReadwiseCursorState(raw: unknown): ReadwiseCursorState {
  if (!Predicate.isObject(raw)) {
    return createDefaultGraphLocalState('fresh_init').readwiseCursor;
  }
  return {
    lastUpdatedAfter: Option.getOrNull(decodeNonEmptyStringOption(raw.lastUpdatedAfter)),
    lastAdmissionRuleHash: Option.getOrNull(decodeNonEmptyStringOption(raw.lastAdmissionRuleHash)),
    pendingRetryDocIds: decodeOrDefault(decodeRetryIdsOption, raw.pendingRetryDocIds, []),
    lastSuccessAt: Option.getOrNull(decodeNonEmptyStringOption(raw.lastSuccessAt)),
  };
}

function parsePerGraphLocalState(raw: unknown): PerGraphLocalState | null {
  if (!Predicate.isObject(raw)) {
    return null;
  }
  const defaults = createDefaultGraphLocalState('fresh_init');
  return {
    readwiseAccessToken: decodeOrDefault(
      decodeStringOption,
      raw.readwiseAccessToken,
      defaults.readwiseAccessToken,
    ),
    enabled: decodeOrDefault(decodeBooleanOption, raw.enabled, defaults.enabled),
    autoSyncEnabled: decodeOrDefault(
      decodeBooleanOption,
      raw.autoSyncEnabled,
      defaults.autoSyncEnabled,
    ),
    pollIntervalMinutes: decodeOrDefault(
      decodePollIntervalOption,
      raw.pollIntervalMinutes,
      defaults.pollIntervalMinutes,
    ),
    startupDelaySeconds: decodeOrDefault(
      decodeStartupDelayOption,
      raw.startupDelaySeconds,
      defaults.startupDelaySeconds,
    ),
    readwiseCursor: parseReadwiseCursorState(raw.readwiseCursor),
  };
}

export function parseLocalPluginSettings(raw: unknown): LocalPluginSettings {
  if (!Predicate.isObject(raw) || !Predicate.isObject(raw.byGraphKey)) {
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
