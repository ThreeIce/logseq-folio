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

const NonNegativeIntSchema = Schema.Finite.check(
  Schema.makeFilter((value) => Number.isInteger(value) && value >= 0),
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
  kind: Schema.Literal('readwise-reader'),
  lastUpdatedAfter: Schema.NullOr(NonEmptyTrimmedString),
  lastAdmissionRuleHash: Schema.NullOr(NonEmptyTrimmedString),
  pendingRetryDocIds: Schema.Array(NonEmptyTrimmedString),
  lastSuccessAt: Schema.NullOr(NonEmptyTrimmedString),
});

export interface ReadwiseCursorState {
  readonly kind: 'readwise-reader';
  readonly lastUpdatedAfter: string | null;
  readonly lastAdmissionRuleHash: string | null;
  readonly pendingRetryDocIds: readonly string[];
  readonly lastSuccessAt: string | null;
}

export const ZoteroCursorStateSchema = Schema.Struct({
  kind: Schema.Literal('zotero'),
  userId: Schema.NullOr(NonEmptyTrimmedString),
  lastLibraryVersion: Schema.NullOr(NonNegativeIntSchema),
  lastAdmissionRuleHash: Schema.NullOr(NonEmptyTrimmedString),
  pendingRetryDocIds: Schema.Array(NonEmptyTrimmedString),
  lastSuccessAt: Schema.NullOr(NonEmptyTrimmedString),
});

export interface ZoteroCursorState {
  readonly kind: 'zotero';
  readonly userId: string | null;
  readonly lastLibraryVersion: number | null;
  readonly lastAdmissionRuleHash: string | null;
  readonly pendingRetryDocIds: readonly string[];
  readonly lastSuccessAt: string | null;
}

export const SourceCursorSchema = Schema.Union([
  ReadwiseCursorStateSchema,
  ZoteroCursorStateSchema,
]);

export type SourceCursor = ReadwiseCursorState | ZoteroCursorState;

export const ZoteroKeyInfoSchema = Schema.Struct({
  userId: NonEmptyTrimmedString,
  username: Schema.NullOr(NonEmptyTrimmedString),
  libraryRead: Schema.Boolean,
  notesRead: Schema.Boolean,
});

export interface ZoteroKeyInfo {
  readonly userId: string;
  readonly username: string | null;
  readonly libraryRead: boolean;
  readonly notesRead: boolean;
}

export const ReadwiseLocalStateSchema = Schema.Struct({
  accessToken: Schema.String,
  connected: Schema.Boolean,
  autoSyncEnabled: Schema.Boolean,
  pollIntervalMinutes: PollIntervalMinutesSchema,
  startupDelaySeconds: StartupDelaySecondsSchema,
  cursor: ReadwiseCursorStateSchema,
});

export interface ReadwiseLocalState {
  readonly accessToken: string;
  readonly connected: boolean;
  readonly autoSyncEnabled: boolean;
  readonly pollIntervalMinutes: number;
  readonly startupDelaySeconds: number;
  readonly cursor: ReadwiseCursorState;
}

export const ZoteroLocalStateSchema = Schema.Struct({
  apiKey: Schema.String,
  keyInfo: Schema.NullOr(ZoteroKeyInfoSchema),
  connected: Schema.Boolean,
  autoSyncEnabled: Schema.Boolean,
  pollIntervalMinutes: PollIntervalMinutesSchema,
  startupDelaySeconds: StartupDelaySecondsSchema,
  cursor: ZoteroCursorStateSchema,
});

export interface ZoteroLocalState {
  readonly apiKey: string;
  readonly keyInfo: ZoteroKeyInfo | null;
  readonly connected: boolean;
  readonly autoSyncEnabled: boolean;
  readonly pollIntervalMinutes: number;
  readonly startupDelaySeconds: number;
  readonly cursor: ZoteroCursorState;
}

export const PerGraphLocalStateSchema = Schema.Struct({
  sources: Schema.Struct({
    'readwise-reader': ReadwiseLocalStateSchema,
    zotero: ZoteroLocalStateSchema,
  }),
});

export interface PerGraphLocalState {
  readonly sources: {
    readonly 'readwise-reader': ReadwiseLocalState;
    readonly zotero: ZoteroLocalState;
  };
}

export const LocalPluginSettingsV2Schema = Schema.Struct({
  version: Schema.Literal(2),
  byConfigPageUuid: Schema.Record(NonEmptyTrimmedString, PerGraphLocalStateSchema),
});

export interface LocalPluginSettingsV2 {
  readonly version: 2;
  readonly byConfigPageUuid: Readonly<Record<string, PerGraphLocalState>>;
}

export interface GraphInfoLike {
  readonly url?: string;
  readonly path?: string;
  readonly name?: string;
}

const decodeNonEmptyStringOption = Schema.decodeUnknownOption(NonEmptyTrimmedString);
const decodeNonNegativeIntOption = Schema.decodeUnknownOption(NonNegativeIntSchema);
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

export function createDefaultReadwiseCursor(): ReadwiseCursorState {
  return {
    kind: 'readwise-reader',
    lastUpdatedAfter: null,
    lastAdmissionRuleHash: null,
    pendingRetryDocIds: [],
    lastSuccessAt: null,
  };
}

export function createDefaultZoteroCursor(): ZoteroCursorState {
  return {
    kind: 'zotero',
    userId: null,
    lastLibraryVersion: null,
    lastAdmissionRuleHash: null,
    pendingRetryDocIds: [],
    lastSuccessAt: null,
  };
}

export function createDefaultReadwiseLocalState(): ReadwiseLocalState {
  return {
    accessToken: '',
    connected: false,
    autoSyncEnabled: false,
    pollIntervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES,
    startupDelaySeconds: DEFAULT_STARTUP_DELAY_SECONDS,
    cursor: createDefaultReadwiseCursor(),
  };
}

export function createDefaultZoteroLocalState(): ZoteroLocalState {
  return {
    apiKey: '',
    keyInfo: null,
    connected: false,
    autoSyncEnabled: false,
    pollIntervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES,
    startupDelaySeconds: DEFAULT_STARTUP_DELAY_SECONDS,
    cursor: createDefaultZoteroCursor(),
  };
}

export function createDefaultGraphLocalState(): PerGraphLocalState {
  return {
    sources: {
      'readwise-reader': createDefaultReadwiseLocalState(),
      zotero: createDefaultZoteroLocalState(),
    },
  };
}

function parseReadwiseCursorState(raw: unknown): ReadwiseCursorState {
  if (!Predicate.isObject(raw)) {
    return createDefaultReadwiseCursor();
  }
  return {
    kind: 'readwise-reader',
    lastUpdatedAfter: Option.getOrNull(decodeNonEmptyStringOption(raw.lastUpdatedAfter)),
    lastAdmissionRuleHash: Option.getOrNull(decodeNonEmptyStringOption(raw.lastAdmissionRuleHash)),
    pendingRetryDocIds: decodeOrDefault(decodeRetryIdsOption, raw.pendingRetryDocIds, []),
    lastSuccessAt: Option.getOrNull(decodeNonEmptyStringOption(raw.lastSuccessAt)),
  };
}

function parseZoteroCursorState(raw: unknown): ZoteroCursorState {
  if (!Predicate.isObject(raw)) {
    return createDefaultZoteroCursor();
  }
  return {
    kind: 'zotero',
    userId: Option.getOrNull(decodeNonEmptyStringOption(raw.userId)),
    lastLibraryVersion: Option.getOrNull(decodeNonNegativeIntOption(raw.lastLibraryVersion)),
    lastAdmissionRuleHash: Option.getOrNull(decodeNonEmptyStringOption(raw.lastAdmissionRuleHash)),
    pendingRetryDocIds: decodeOrDefault(decodeRetryIdsOption, raw.pendingRetryDocIds, []),
    lastSuccessAt: Option.getOrNull(decodeNonEmptyStringOption(raw.lastSuccessAt)),
  };
}

function parseZoteroKeyInfo(raw: unknown): ZoteroKeyInfo | null {
  if (!Predicate.isObject(raw)) {
    return null;
  }
  const userId = Option.getOrNull(decodeNonEmptyStringOption(raw.userId));
  if (userId === null) {
    return null;
  }
  return {
    userId,
    username: Option.getOrNull(decodeNonEmptyStringOption(raw.username)),
    libraryRead: decodeOrDefault(decodeBooleanOption, raw.libraryRead, false),
    notesRead: decodeOrDefault(decodeBooleanOption, raw.notesRead, false),
  };
}

function parseReadwiseLocalState(raw: unknown): ReadwiseLocalState {
  const defaults = createDefaultReadwiseLocalState();
  if (!Predicate.isObject(raw)) {
    return defaults;
  }
  return {
    accessToken: decodeOrDefault(decodeStringOption, raw.accessToken, defaults.accessToken),
    connected:
      typeof raw.enabled === 'boolean'
        ? raw.enabled
        : decodeOrDefault(decodeBooleanOption, raw.connected, defaults.connected),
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
    cursor: parseReadwiseCursorState(raw.cursor),
  };
}

function parseZoteroLocalState(raw: unknown): ZoteroLocalState {
  const defaults = createDefaultZoteroLocalState();
  if (!Predicate.isObject(raw)) {
    return defaults;
  }
  return {
    apiKey: decodeOrDefault(decodeStringOption, raw.apiKey, defaults.apiKey),
    keyInfo: parseZoteroKeyInfo(raw.keyInfo),
    connected:
      typeof raw.enabled === 'boolean'
        ? raw.enabled
        : decodeOrDefault(decodeBooleanOption, raw.connected, defaults.connected),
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
    cursor: parseZoteroCursorState(raw.cursor),
  };
}

function parsePerGraphLocalState(raw: unknown): PerGraphLocalState | null {
  if (!Predicate.isObject(raw)) {
    return null;
  }
  const sources = Predicate.isObject(raw.sources) ? raw.sources : {};
  return {
    sources: {
      'readwise-reader': parseReadwiseLocalState(sources['readwise-reader']),
      zotero: parseZoteroLocalState(sources.zotero),
    },
  };
}

export function parseLocalPluginSettings(raw: unknown): LocalPluginSettingsV2 {
  if (!Predicate.isObject(raw) || raw.version !== 2 || !Predicate.isObject(raw.byConfigPageUuid)) {
    return { version: 2, byConfigPageUuid: {} };
  }

  const byConfigPageUuid: Record<string, PerGraphLocalState> = {};
  for (const [configPageUuid, entry] of Object.entries(raw.byConfigPageUuid)) {
    if (configPageUuid.trim().length === 0) {
      continue;
    }
    const parsed = parsePerGraphLocalState(entry);
    if (parsed !== null) {
      byConfigPageUuid[configPageUuid] = parsed;
    }
  }

  return { version: 2, byConfigPageUuid };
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
