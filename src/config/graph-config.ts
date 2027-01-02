import * as Effect from 'effect/Effect';
import * as Predicate from 'effect/Predicate';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaGetter from 'effect/SchemaGetter';
import {
  DEFAULT_PROP_KEYS,
  DEFAULT_PROP_SLOT_OPTIONS,
  NODE_PROP_SLOTS,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  SHARED_PROP_SLOTS,
  getSourcePropSlots,
} from '../domain/schema-specs';
import {
  SOURCE_IDS,
  type DefaultPropKey,
  type NodePropSlot,
  type PropEnablementMap,
  type PropSlotOptions,
  type PublicPropSlot,
  type PublicTagSlot,
  type SourceId,
  type TagEnablementMap,
} from '../domain/types';

const NonEmptyTrimmedString = Schema.String.check(
  Schema.makeFilter((value) => value.trim().length > 0 || 'Expected a non-empty string'),
);

export const DefaultPropKeySchema = Schema.Literals(DEFAULT_PROP_KEYS);

const DefaultTagBindingTargetSchema = Schema.Struct({
  mode: Schema.Literal('default'),
  resolvedIdent: Schema.optional(NonEmptyTrimmedString),
}).pipe(
  Schema.decode({
    decode: SchemaGetter.transform((target) =>
      target.resolvedIdent !== undefined
        ? { mode: 'default' as const, resolvedIdent: target.resolvedIdent }
        : { mode: 'default' as const },
    ),
    encode: SchemaGetter.passthrough(),
  }),
);

const DefaultPropBindingTargetSchema = Schema.Struct({
  mode: Schema.Literal('default'),
  defaultKey: DefaultPropKeySchema,
  resolvedIdent: Schema.optional(NonEmptyTrimmedString),
}).pipe(
  Schema.decode({
    decode: SchemaGetter.transform((target) =>
      target.resolvedIdent !== undefined
        ? {
            mode: 'default' as const,
            defaultKey: target.defaultKey,
            resolvedIdent: target.resolvedIdent,
          }
        : { mode: 'default' as const, defaultKey: target.defaultKey },
    ),
    encode: SchemaGetter.passthrough(),
  }),
);

const SharedTagBindingTargetSchema = Schema.Struct({
  mode: Schema.Literal('shared'),
});

const ExistingBindingTargetSchema = Schema.Struct({
  mode: Schema.Literal('existing'),
  ident: NonEmptyTrimmedString,
});

export const TagBindingTargetSchema = Schema.Union([
  DefaultTagBindingTargetSchema,
  ExistingBindingTargetSchema,
]);

export type TagBindingTarget =
  | { readonly mode: 'default'; readonly resolvedIdent?: string }
  | { readonly mode: 'existing'; readonly ident: string };

export const SourceTagBindingTargetSchema = Schema.Union([
  SharedTagBindingTargetSchema,
  DefaultTagBindingTargetSchema,
  ExistingBindingTargetSchema,
]);

export type SourceTagBindingTarget =
  | { readonly mode: 'shared' }
  | { readonly mode: 'default'; readonly resolvedIdent?: string }
  | { readonly mode: 'existing'; readonly ident: string };

export const PropBindingTargetSchema = Schema.Union([
  DefaultPropBindingTargetSchema,
  ExistingBindingTargetSchema,
]);

export type PropBindingTarget =
  | {
      readonly mode: 'default';
      readonly defaultKey: DefaultPropKey;
      readonly resolvedIdent?: string;
    }
  | { readonly mode: 'existing'; readonly ident: string };

export const TagSlotBindingConfigSchema = Schema.Struct({
  enabled: Schema.Boolean,
  target: TagBindingTargetSchema,
});

export interface TagSlotBindingConfig {
  readonly enabled: boolean;
  readonly target: TagBindingTarget;
}

export const SourceTagSlotBindingConfigSchema = Schema.Struct({
  enabled: Schema.Boolean,
  target: SourceTagBindingTargetSchema,
});

export interface SourceTagSlotBindingConfig {
  readonly enabled: boolean;
  readonly target: SourceTagBindingTarget;
}

export const PropSlotBindingConfigSchema = Schema.Struct({
  enabled: Schema.Boolean,
  target: PropBindingTargetSchema,
});

export interface PropSlotBindingConfig {
  readonly enabled: boolean;
  readonly target: PropBindingTarget;
}

const TrimmedNonEmptyStringsSchema = Schema.Array(Schema.String).pipe(
  Schema.decode({
    decode: SchemaGetter.transform((items) =>
      items.map((item) => item.trim()).filter((item) => item.length > 0),
    ),
    encode: SchemaGetter.transform((items) =>
      items.map((item) => item.trim()).filter((item) => item.length > 0),
    ),
  }),
);

export const ReadwiseAdmissionRulesSchema = Schema.Struct({
  excludePureFeed: Schema.Boolean,
  includeWithHighlights: Schema.Boolean,
  includeWithDocumentNote: Schema.Boolean,
  syncTags: TrimmedNonEmptyStringsSchema,
});

export interface ReadwiseAdmissionRules {
  readonly excludePureFeed: boolean;
  readonly includeWithHighlights: boolean;
  readonly includeWithDocumentNote: boolean;
  readonly syncTags: readonly string[];
}

export const ReadwiseImportRulesSchema = Schema.Struct({
  includePureFeed: Schema.Boolean,
});

export interface ReadwiseImportRules {
  readonly includePureFeed: boolean;
}

export const DEFAULT_READWISE_ADMISSION_RULES: ReadwiseAdmissionRules = {
  excludePureFeed: true,
  includeWithHighlights: true,
  includeWithDocumentNote: true,
  syncTags: [],
};

export const DEFAULT_READWISE_IMPORT_RULES: ReadwiseImportRules = {
  includePureFeed: false,
};

export const ReadwiseSourceConfigSchema = Schema.Struct({
  admission: ReadwiseAdmissionRulesSchema,
  importRules: ReadwiseImportRulesSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed({ ...DEFAULT_READWISE_IMPORT_RULES })),
  ),
});

export interface ReadwiseSourceConfig {
  readonly admission: ReadwiseAdmissionRules;
  readonly importRules: ReadwiseImportRules;
}

export const ZoteroAdmissionRulesSchema = Schema.Struct({
  includeWithHighlights: Schema.Boolean,
  includeWithDocumentNote: Schema.Boolean,
  syncTags: TrimmedNonEmptyStringsSchema,
  syncCollectionKeys: TrimmedNonEmptyStringsSchema,
});

export interface ZoteroAdmissionRules {
  readonly includeWithHighlights: boolean;
  readonly includeWithDocumentNote: boolean;
  readonly syncTags: readonly string[];
  readonly syncCollectionKeys: readonly string[];
}

export const DEFAULT_ZOTERO_ADMISSION_RULES: ZoteroAdmissionRules = {
  includeWithHighlights: true,
  includeWithDocumentNote: true,
  syncTags: [],
  syncCollectionKeys: [],
};

export const ZoteroSourceConfigSchema = Schema.Struct({
  admission: ZoteroAdmissionRulesSchema,
});

export interface ZoteroSourceConfig {
  readonly admission: ZoteroAdmissionRules;
}

export interface TitleSanitizationConfig {
  readonly slashReplacement: string;
  readonly hashReplacement: string;
  readonly preserveTaxonomyHierarchy: boolean;
}

export const DEFAULT_TITLE_SANITIZATION: TitleSanitizationConfig = {
  slashReplacement: '／',
  hashReplacement: '＃',
  preserveTaxonomyHierarchy: true,
};

export function isValidTitleReplacement(value: string): boolean {
  return !/[/#[\]\r\n]/.test(value);
}

const TitleReplacementSchema = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      isValidTitleReplacement(value) ||
      'titleSanitization replacements cannot contain /, #, [, ], or newlines',
  ),
);

export const TitleSanitizationConfigSchema = Schema.Struct({
  slashReplacement: TitleReplacementSchema,
  hashReplacement: TitleReplacementSchema,
  preserveTaxonomyHierarchy: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TITLE_SANITIZATION.preserveTaxonomyHierarchy)),
  ),
});

export const PropSlotOptionsSchema = Schema.Struct({
  author: Schema.Struct({
    includeAllCreatorRoles: Schema.Boolean.pipe(
      Schema.withDecodingDefault(
        Effect.succeed(DEFAULT_PROP_SLOT_OPTIONS.author.includeAllCreatorRoles),
      ),
    ),
  }).pipe(
    Schema.withDecodingDefault(Effect.sync(() => ({ ...DEFAULT_PROP_SLOT_OPTIONS.author }))),
  ),
  zoteroTags: Schema.Struct({
    excludeAutoTags: Schema.Boolean.pipe(
      Schema.withDecodingDefault(
        Effect.succeed(DEFAULT_PROP_SLOT_OPTIONS.zoteroTags.excludeAutoTags),
      ),
    ),
  }).pipe(
    Schema.withDecodingDefault(Effect.sync(() => ({ ...DEFAULT_PROP_SLOT_OPTIONS.zoteroTags }))),
  ),
});

function withDefaultTagSlotBinding() {
  return TagSlotBindingConfigSchema.pipe(
    Schema.withDecodingDefault(
      Effect.sync(() => ({
        enabled: true,
        target: { mode: 'default' as const },
      })),
    ),
  );
}

function withDefaultPropSlotBinding(slot: PublicPropSlot) {
  const defaultKey = PROP_SPECS[slot].defaultKey;
  return PropSlotBindingConfigSchema.pipe(
    Schema.withDecodingDefault(
      Effect.sync(() => ({
        enabled: true,
        target: { mode: 'default' as const, defaultKey },
      })),
    ),
  );
}

function buildTagBindingsFields(): Record<
  PublicTagSlot,
  ReturnType<typeof withDefaultTagSlotBinding>
> {
  const fields = {} as Record<PublicTagSlot, ReturnType<typeof withDefaultTagSlotBinding>>;
  for (const slot of PUBLIC_TAG_SLOTS) {
    fields[slot] = withDefaultTagSlotBinding();
  }
  return fields;
}

function buildPropBindingsFields(): Record<
  PublicPropSlot,
  ReturnType<typeof withDefaultPropSlotBinding>
> {
  const fields = {} as Record<PublicPropSlot, ReturnType<typeof withDefaultPropSlotBinding>>;
  for (const slot of PUBLIC_PROP_SLOTS) {
    fields[slot] = withDefaultPropSlotBinding(slot);
  }
  return fields;
}

function createDefaultSourceTagSlotBinding(): SourceTagSlotBindingConfig {
  return {
    enabled: true,
    target: { mode: 'shared' },
  };
}

function createDefaultSourceTagBindingsForSource(): Record<
  PublicTagSlot,
  SourceTagSlotBindingConfig
> {
  const slots = {} as Record<PublicTagSlot, SourceTagSlotBindingConfig>;
  for (const slot of PUBLIC_TAG_SLOTS) {
    slots[slot] = createDefaultSourceTagSlotBinding();
  }
  return slots;
}

function createDefaultSourceTagBindings(): Record<
  SourceId,
  Record<PublicTagSlot, SourceTagSlotBindingConfig>
> {
  const bySource = {} as Record<SourceId, Record<PublicTagSlot, SourceTagSlotBindingConfig>>;
  for (const sourceId of SOURCE_IDS) {
    bySource[sourceId] = createDefaultSourceTagBindingsForSource();
  }
  return bySource;
}

function withDefaultSourceTagSlotBinding() {
  return SourceTagSlotBindingConfigSchema.pipe(
    Schema.withDecodingDefault(Effect.sync(() => createDefaultSourceTagSlotBinding())),
  );
}

function buildSourceTagSlotsFields(): Record<
  PublicTagSlot,
  ReturnType<typeof withDefaultSourceTagSlotBinding>
> {
  const fields = {} as Record<PublicTagSlot, ReturnType<typeof withDefaultSourceTagSlotBinding>>;
  for (const slot of PUBLIC_TAG_SLOTS) {
    fields[slot] = withDefaultSourceTagSlotBinding();
  }
  return fields;
}

const SourceTagSlotsSchema = Schema.Struct(buildSourceTagSlotsFields());

function withDefaultSourceTagSlots() {
  return SourceTagSlotsSchema.pipe(
    Schema.withDecodingDefault(Effect.sync(() => createDefaultSourceTagBindingsForSource())),
  );
}

function buildSourceTagBindingsBySourceFields(): Record<
  SourceId,
  ReturnType<typeof withDefaultSourceTagSlots>
> {
  const fields = {} as Record<SourceId, ReturnType<typeof withDefaultSourceTagSlots>>;
  for (const sourceId of SOURCE_IDS) {
    fields[sourceId] = withDefaultSourceTagSlots();
  }
  return fields;
}

export const SourceTagBindingsBySourceSchema = Schema.Struct(
  buildSourceTagBindingsBySourceFields(),
);

const TagBindingsSchema = Schema.Struct(buildTagBindingsFields());
const PropBindingsSchema = Schema.Struct(buildPropBindingsFields());

const multiClassFields = {} as Record<
  NodePropSlot,
  Schema.optional<typeof NonEmptyTrimmedString>
>;
for (const slot of NODE_PROP_SLOTS) {
  multiClassFields[slot] = Schema.optional(NonEmptyTrimmedString);
}

const MultiClassDefaultTagIdentsSchema = Schema.Struct(multiClassFields).pipe(
  Schema.decode({
    decode: SchemaGetter.transform((record) => {
      const cleaned: Partial<Record<NodePropSlot, string>> = {};
      for (const slot of NODE_PROP_SLOTS) {
        const value = record[slot];
        if (value !== undefined) {
          cleaned[slot] = value;
        }
      }
      return cleaned;
    }),
    encode: SchemaGetter.passthrough(),
  }),
);

export const GraphSharedConfigV3Schema = Schema.Struct({
  schemaVersion: Schema.Literal(3),
  updatedAt: NonEmptyTrimmedString,
  titleSanitization: TitleSanitizationConfigSchema,
  sources: Schema.Struct({
    'readwise-reader': ReadwiseSourceConfigSchema.pipe(
      Schema.withDecodingDefault(
        Effect.sync(() => ({
          admission: {
            ...DEFAULT_READWISE_ADMISSION_RULES,
            syncTags: [],
          },
          importRules: { ...DEFAULT_READWISE_IMPORT_RULES },
        })),
      ),
    ),
    zotero: ZoteroSourceConfigSchema.pipe(
      Schema.withDecodingDefault(
        Effect.sync(() => ({
          admission: {
            ...DEFAULT_ZOTERO_ADMISSION_RULES,
            syncTags: [],
            syncCollectionKeys: [],
          },
        })),
      ),
    ),
  }),
  bindings: Schema.Struct({
    tags: TagBindingsSchema,
    sourceTags: SourceTagBindingsBySourceSchema.pipe(
      Schema.withDecodingDefault(Effect.sync(() => createDefaultSourceTagBindings())),
    ),
    props: PropBindingsSchema,
    multiClassDefaultTagIdents: MultiClassDefaultTagIdentsSchema.pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),
    propOptions: PropSlotOptionsSchema.pipe(
      Schema.withDecodingDefault(
        Effect.succeed({
          author: { ...DEFAULT_PROP_SLOT_OPTIONS.author },
          zoteroTags: { ...DEFAULT_PROP_SLOT_OPTIONS.zoteroTags },
        }),
      ),
    ),
  }),
});

export interface UnconfiguredSchemaSlots {
  readonly tags: readonly PublicTagSlot[];
  readonly props: readonly PublicPropSlot[];
  readonly sourceTags: Readonly<Record<SourceId, readonly PublicTagSlot[]>>;
}

export interface GraphSharedConfigV3 {
  readonly schemaVersion: 3;
  readonly updatedAt: string;
  readonly titleSanitization: TitleSanitizationConfig;
  readonly sources: {
    readonly 'readwise-reader': ReadwiseSourceConfig;
    readonly zotero: ZoteroSourceConfig;
  };
  readonly bindings: {
    readonly tags: Readonly<Record<PublicTagSlot, TagSlotBindingConfig>>;
    readonly sourceTags: Readonly<
      Record<SourceId, Readonly<Record<PublicTagSlot, SourceTagSlotBindingConfig>>>
    >;
    readonly props: Readonly<Record<PublicPropSlot, PropSlotBindingConfig>>;
    readonly multiClassDefaultTagIdents: Readonly<Partial<Record<NodePropSlot, string>>>;
    readonly propOptions: PropSlotOptions;
  };
  readonly unconfiguredSlots?: UnconfiguredSchemaSlots;
}

const SHARED_PROP_SLOT_SET = new Set<PublicPropSlot>(SHARED_PROP_SLOTS);

function normalizeUnconfiguredSlots(
  raw: UnconfiguredSchemaSlots | undefined,
): UnconfiguredSchemaSlots | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const tagSet = new Set<PublicTagSlot>(raw.tags);
  const propSet = new Set<PublicPropSlot>(raw.props);
  const tags = PUBLIC_TAG_SLOTS.filter((slot) => tagSet.has(slot));
  const props = PUBLIC_PROP_SLOTS.filter((slot) => propSet.has(slot));
  const sourceTags = {} as Record<SourceId, readonly PublicTagSlot[]>;
  let hasAnySourceTag = false;
  for (const sourceId of SOURCE_IDS) {
    const slotSet = new Set<PublicTagSlot>(raw.sourceTags[sourceId] ?? []);
    const missing = PUBLIC_TAG_SLOTS.filter((slot) => slotSet.has(slot));
    sourceTags[sourceId] = missing;
    if (missing.length > 0) {
      hasAnySourceTag = true;
    }
  }
  if (tags.length === 0 && props.length === 0 && !hasAnySourceTag) {
    return undefined;
  }
  return { tags, props, sourceTags };
}

function attachUnconfiguredSlots(
  config: GraphSharedConfigV3,
  unconfiguredSlots: UnconfiguredSchemaSlots | undefined,
): GraphSharedConfigV3 {
  const normalized = normalizeUnconfiguredSlots(unconfiguredSlots);
  if (normalized === undefined) {
    if (config.unconfiguredSlots === undefined) {
      return config;
    }
    return {
      schemaVersion: config.schemaVersion,
      updatedAt: config.updatedAt,
      titleSanitization: config.titleSanitization,
      sources: config.sources,
      bindings: config.bindings,
    };
  }
  return {
    ...config,
    unconfiguredSlots: normalized,
  };
}

export function isSharedTagSlotUnconfigured(
  config: GraphSharedConfigV3 | null,
  slot: PublicTagSlot,
): boolean {
  return config?.unconfiguredSlots?.tags.includes(slot) ?? false;
}

export function isPropSlotUnconfigured(
  config: GraphSharedConfigV3 | null,
  slot: PublicPropSlot,
): boolean {
  return config?.unconfiguredSlots?.props.includes(slot) ?? false;
}

export function isSourceTagSlotUnconfigured(
  config: GraphSharedConfigV3 | null,
  sourceId: SourceId,
  slot: PublicTagSlot,
): boolean {
  return config?.unconfiguredSlots?.sourceTags[sourceId].includes(slot) ?? false;
}

export function hasUnconfiguredSharedSlots(config: GraphSharedConfigV3 | null): boolean {
  const unconfigured = config?.unconfiguredSlots;
  if (unconfigured === undefined) {
    return false;
  }
  if (unconfigured.tags.length > 0) {
    return true;
  }
  return unconfigured.props.some((slot) => SHARED_PROP_SLOT_SET.has(slot));
}

export function hasUnconfiguredSourceSlots(
  config: GraphSharedConfigV3 | null,
  sourceId: SourceId,
): boolean {
  const unconfigured = config?.unconfiguredSlots;
  if (unconfigured === undefined) {
    return false;
  }
  if (unconfigured.sourceTags[sourceId].length > 0) {
    return true;
  }
  const sourcePropSet = new Set<PublicPropSlot>(getSourcePropSlots(sourceId));
  return unconfigured.props.some((slot) => sourcePropSet.has(slot));
}

export function withUnconfiguredSourceScopes(config: GraphSharedConfigV3): GraphSharedConfigV3 {
  const existing = config.unconfiguredSlots;
  const props = new Set<PublicPropSlot>(existing?.props ?? []);
  const sourceTags = {} as Record<SourceId, readonly PublicTagSlot[]>;
  for (const sourceId of SOURCE_IDS) {
    sourceTags[sourceId] = [...PUBLIC_TAG_SLOTS];
    for (const slot of getSourcePropSlots(sourceId)) {
      props.add(slot);
    }
  }
  return attachUnconfiguredSlots(config, {
    tags: existing?.tags ?? [],
    props: [...props],
    sourceTags,
  });
}

export function markSharedScopeConfigured(config: GraphSharedConfigV3): GraphSharedConfigV3 {
  const existing = config.unconfiguredSlots;
  if (existing === undefined) {
    return config;
  }
  return attachUnconfiguredSlots(config, {
    tags: [],
    props: existing.props.filter((slot) => !SHARED_PROP_SLOT_SET.has(slot)),
    sourceTags: existing.sourceTags,
  });
}

export function markSourceScopeConfigured(
  config: GraphSharedConfigV3,
  sourceId: SourceId,
): GraphSharedConfigV3 {
  const existing = config.unconfiguredSlots;
  if (existing === undefined) {
    return config;
  }
  const sourcePropSet = new Set<PublicPropSlot>(getSourcePropSlots(sourceId));
  return attachUnconfiguredSlots(config, {
    tags: existing.tags,
    props: existing.props.filter((slot) => !sourcePropSet.has(slot)),
    sourceTags: {
      ...existing.sourceTags,
      [sourceId]: [],
    },
  });
}

function detectUnconfiguredSlotsFromRaw(
  decoded: Record<string, unknown>,
): UnconfiguredSchemaSlots | undefined {
  const rawBindings = Predicate.isObject(decoded.bindings)
    ? (decoded.bindings as Record<string, unknown>)
    : null;
  const rawTags =
    rawBindings !== null && Predicate.isObject(rawBindings.tags)
      ? (rawBindings.tags as Record<string, unknown>)
      : null;
  const rawProps =
    rawBindings !== null && Predicate.isObject(rawBindings.props)
      ? (rawBindings.props as Record<string, unknown>)
      : null;
  const rawSourceTags =
    rawBindings !== null && Predicate.isObject(rawBindings.sourceTags)
      ? (rawBindings.sourceTags as Record<string, unknown>)
      : null;

  const missingTags = PUBLIC_TAG_SLOTS.filter(
    (slot) => rawTags === null || rawTags[slot] === undefined,
  );
  const missingProps = PUBLIC_PROP_SLOTS.filter(
    (slot) => rawProps === null || rawProps[slot] === undefined,
  );
  const missingSourceTags = {} as Record<SourceId, readonly PublicTagSlot[]>;
  for (const sourceId of SOURCE_IDS) {
    const rawForSource =
      rawSourceTags !== null && Predicate.isObject(rawSourceTags[sourceId])
        ? (rawSourceTags[sourceId] as Record<string, unknown>)
        : null;
    missingSourceTags[sourceId] = PUBLIC_TAG_SLOTS.filter(
      (slot) => rawForSource === null || rawForSource[slot] === undefined,
    );
  }

  return normalizeUnconfiguredSlots({
    tags: missingTags,
    props: missingProps,
    sourceTags: missingSourceTags,
  });
}

export type ParseGraphConfigResult =
  | { readonly ok: true; readonly value: GraphSharedConfigV3 }
  | { readonly ok: false; readonly error: string };

const decodeGraphSharedConfig = Schema.decodeUnknownResult(GraphSharedConfigV3Schema);

function sanitizeTagBindingTarget(target: TagBindingTarget): TagBindingTarget {
  if (target.mode === 'default') {
    return target.resolvedIdent !== undefined
      ? { mode: 'default', resolvedIdent: target.resolvedIdent }
      : { mode: 'default' };
  }
  return { mode: 'existing', ident: target.ident };
}

function sanitizeSourceTagBindingTarget(target: SourceTagBindingTarget): SourceTagBindingTarget {
  if (target.mode === 'shared') {
    return { mode: 'shared' };
  }
  return sanitizeTagBindingTarget(target);
}

function sanitizePropBindingTarget(target: PropBindingTarget): PropBindingTarget {
  if (target.mode === 'default') {
    return target.resolvedIdent !== undefined
      ? { mode: 'default', defaultKey: target.defaultKey, resolvedIdent: target.resolvedIdent }
      : { mode: 'default', defaultKey: target.defaultKey };
  }
  return { mode: 'existing', ident: target.ident };
}

function trimNonEmptyStrings(items: readonly string[]): string[] {
  return items.map((item) => item.trim()).filter((item) => item.length > 0);
}

export function createDefaultGraphConfig(
  now: string = new Date().toISOString(),
): GraphSharedConfigV3 {
  const tags = {} as Record<PublicTagSlot, TagSlotBindingConfig>;
  for (const slot of PUBLIC_TAG_SLOTS) {
    tags[slot] = { enabled: true, target: { mode: 'default' } };
  }

  const props = {} as Record<PublicPropSlot, PropSlotBindingConfig>;
  for (const slot of PUBLIC_PROP_SLOTS) {
    props[slot] = {
      enabled: true,
      target: { mode: 'default', defaultKey: PROP_SPECS[slot].defaultKey },
    };
  }

  return {
    schemaVersion: 3,
    updatedAt: now,
    titleSanitization: { ...DEFAULT_TITLE_SANITIZATION },
    sources: {
      'readwise-reader': {
        admission: {
          ...DEFAULT_READWISE_ADMISSION_RULES,
          syncTags: [],
        },
        importRules: { ...DEFAULT_READWISE_IMPORT_RULES },
      },
      zotero: {
        admission: {
          includeWithHighlights: DEFAULT_ZOTERO_ADMISSION_RULES.includeWithHighlights,
          includeWithDocumentNote: DEFAULT_ZOTERO_ADMISSION_RULES.includeWithDocumentNote,
          syncTags: [],
          syncCollectionKeys: [],
        },
      },
    },
    bindings: {
      tags,
      sourceTags: createDefaultSourceTagBindings(),
      props,
      multiClassDefaultTagIdents: {},
      propOptions: {
        author: { ...DEFAULT_PROP_SLOT_OPTIONS.author },
        zoteroTags: { ...DEFAULT_PROP_SLOT_OPTIONS.zoteroTags },
      },
    },
  };
}

export function extractTagEnablement(config: GraphSharedConfigV3): TagEnablementMap {
  const enabled = {} as Record<PublicTagSlot, boolean>;
  for (const slot of PUBLIC_TAG_SLOTS) {
    enabled[slot] = config.bindings.tags[slot].enabled;
  }
  return enabled;
}

export function extractPropEnablement(config: GraphSharedConfigV3): PropEnablementMap {
  const enabled = {} as Record<PublicPropSlot, boolean>;
  for (const slot of PUBLIC_PROP_SLOTS) {
    enabled[slot] = config.bindings.props[slot].enabled;
  }
  return enabled;
}

export function parseGraphSharedConfig(raw: unknown): ParseGraphConfigResult {
  let decoded: unknown = raw;
  if (typeof raw === 'string') {
    try {
      decoded = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'Failed to parse graph config JSON string' };
    }
  }

  if (!Predicate.isObject(decoded)) {
    return { ok: false, error: 'Graph config must be an object' };
  }

  if (decoded.schemaVersion !== 3) {
    return { ok: false, error: `Unsupported schemaVersion: ${String(decoded.schemaVersion)}` };
  }

  const result = decodeGraphSharedConfig(decoded);
  if (Result.isSuccess(result)) {
    const unconfiguredSlots = detectUnconfiguredSlotsFromRaw(decoded as Record<string, unknown>);
    return {
      ok: true,
      value: attachUnconfiguredSlots(result.success, unconfiguredSlots),
    };
  }
  return { ok: false, error: result.failure.message };
}

export function serializeGraphSharedConfig(config: GraphSharedConfigV3): string {
  const unconfigured = config.unconfiguredSlots;
  const unconfiguredTags = new Set<PublicTagSlot>(unconfigured?.tags ?? []);
  const unconfiguredProps = new Set<PublicPropSlot>(unconfigured?.props ?? []);

  const tags: Partial<Record<PublicTagSlot, TagSlotBindingConfig>> = {};
  for (const slot of PUBLIC_TAG_SLOTS) {
    if (unconfiguredTags.has(slot)) {
      continue;
    }
    const slotCfg = config.bindings.tags[slot];
    tags[slot] = {
      enabled: Boolean(slotCfg.enabled),
      target: sanitizeTagBindingTarget(slotCfg.target),
    };
  }

  const sourceTags: Partial<
    Record<SourceId, Partial<Record<PublicTagSlot, SourceTagSlotBindingConfig>>>
  > = {};
  let hasAnyConfiguredSourceTag = false;
  for (const sourceId of SOURCE_IDS) {
    const unconfiguredForSource = new Set<PublicTagSlot>(
      unconfigured?.sourceTags[sourceId] ?? [],
    );
    const sourceCfg = config.bindings.sourceTags[sourceId];
    const slots: Partial<Record<PublicTagSlot, SourceTagSlotBindingConfig>> = {};
    let hasConfiguredForSource = false;
    for (const slot of PUBLIC_TAG_SLOTS) {
      if (unconfiguredForSource.has(slot)) {
        continue;
      }
      const slotCfg = sourceCfg[slot];
      slots[slot] = {
        enabled: Boolean(slotCfg.enabled),
        target: sanitizeSourceTagBindingTarget(slotCfg.target),
      };
      hasConfiguredForSource = true;
    }
    if (hasConfiguredForSource) {
      sourceTags[sourceId] = slots;
      hasAnyConfiguredSourceTag = true;
    }
  }

  const props: Partial<Record<PublicPropSlot, PropSlotBindingConfig>> = {};
  for (const slot of PUBLIC_PROP_SLOTS) {
    if (unconfiguredProps.has(slot)) {
      continue;
    }
    const slotCfg = config.bindings.props[slot];
    props[slot] = {
      enabled: Boolean(slotCfg.enabled),
      target: sanitizePropBindingTarget(slotCfg.target),
    };
  }

  const multiClassDefaultTagIdents: Partial<Record<NodePropSlot, string>> = {};
  for (const slot of NODE_PROP_SLOTS) {
    const value = config.bindings.multiClassDefaultTagIdents[slot];
    if (typeof value === 'string' && value.trim().length > 0) {
      multiClassDefaultTagIdents[slot] = value;
    }
  }

  const readwise = config.sources['readwise-reader'];
  const zotero = config.sources.zotero;

  const canonical = {
    schemaVersion: 3 as const,
    updatedAt: config.updatedAt,
    titleSanitization: {
      slashReplacement: config.titleSanitization.slashReplacement,
      hashReplacement: config.titleSanitization.hashReplacement,
      preserveTaxonomyHierarchy: Boolean(config.titleSanitization.preserveTaxonomyHierarchy),
    },
    sources: {
      'readwise-reader': {
        admission: {
          excludePureFeed: Boolean(readwise.admission.excludePureFeed),
          includeWithHighlights: Boolean(readwise.admission.includeWithHighlights),
          includeWithDocumentNote: Boolean(readwise.admission.includeWithDocumentNote),
          syncTags: trimNonEmptyStrings(readwise.admission.syncTags),
        },
        importRules: {
          includePureFeed: Boolean(readwise.importRules?.includePureFeed),
        },
      },
      zotero: {
        admission: {
          includeWithHighlights: Boolean(zotero.admission.includeWithHighlights),
          includeWithDocumentNote: Boolean(zotero.admission.includeWithDocumentNote),
          syncTags: trimNonEmptyStrings(zotero.admission.syncTags),
          syncCollectionKeys: trimNonEmptyStrings(zotero.admission.syncCollectionKeys),
        },
      },
    },
    bindings: {
      tags,
      ...(hasAnyConfiguredSourceTag ? { sourceTags } : {}),
      props,
      multiClassDefaultTagIdents,
      propOptions: {
        author: {
          includeAllCreatorRoles: Boolean(config.bindings.propOptions.author.includeAllCreatorRoles),
        },
        zoteroTags: {
          excludeAutoTags: Boolean(config.bindings.propOptions.zoteroTags.excludeAutoTags),
        },
      },
    },
  };

  return JSON.stringify(canonical);
}

function fnv1a64Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

function dedupeSorted(items: readonly string[]): string[] {
  return Array.from(new Set(items)).sort();
}

export function computeAdmissionRuleHash(
  sourceId: SourceId,
  config: GraphSharedConfigV3,
): string {
  if (sourceId === 'readwise-reader') {
    const admission = config.sources['readwise-reader'].admission;
    const normalizedTags = dedupeSorted(
      admission.syncTags
        .map((tag) => tag.trim().toLowerCase())
        .filter((tag) => tag.length > 0),
    );
    const payload = JSON.stringify({
      excludePureFeed: admission.excludePureFeed,
      includeWithHighlights: admission.includeWithHighlights,
      includeWithDocumentNote: admission.includeWithDocumentNote,
      syncTags: normalizedTags,
    });
    return `v1:${fnv1a64Hex(payload)}`;
  }

  const admission = config.sources.zotero.admission;
  const normalizedTags = dedupeSorted(trimNonEmptyStrings(admission.syncTags));
  const normalizedCollectionKeys = dedupeSorted(trimNonEmptyStrings(admission.syncCollectionKeys));
  const payload = JSON.stringify({
    sourceId: 'zotero',
    includeWithHighlights: admission.includeWithHighlights,
    includeWithDocumentNote: admission.includeWithDocumentNote,
    syncTags: normalizedTags,
    syncCollectionKeys: normalizedCollectionKeys,
  });
  return `v1:${fnv1a64Hex(payload)}`;
}
