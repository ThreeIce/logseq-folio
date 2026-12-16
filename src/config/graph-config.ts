import * as Effect from 'effect/Effect';
import * as Predicate from 'effect/Predicate';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaGetter from 'effect/SchemaGetter';
import {
  NODE_PROP_SLOTS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
} from '../domain/schema-specs';
import type {
  NodePropSlot,
  PropEnablementMap,
  PublicPropSlot,
  PublicTagSlot,
} from '../domain/types';

const NonEmptyTrimmedString = Schema.String.check(
  Schema.makeFilter((value) => value.trim().length > 0 || 'Expected a non-empty string'),
);

const DefaultBindingTargetSchema = Schema.Struct({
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

const ExistingBindingTargetSchema = Schema.Struct({
  mode: Schema.Literal('existing'),
  ident: NonEmptyTrimmedString,
});

export const BindingTargetSchema = Schema.Union([
  DefaultBindingTargetSchema,
  ExistingBindingTargetSchema,
]);

export type BindingTarget =
  | { readonly mode: 'default'; readonly resolvedIdent?: string }
  | { readonly mode: 'existing'; readonly ident: string };

export const SlotBindingConfigSchema = Schema.Struct({
  enabled: Schema.Boolean,
  target: BindingTargetSchema,
});

export interface SlotBindingConfig {
  readonly enabled: boolean;
  readonly target: BindingTarget;
}

const SyncTagsSchema = Schema.Array(Schema.String).pipe(
  Schema.decode({
    decode: SchemaGetter.transform((tags) =>
      tags.map((t) => t.trim()).filter((t) => t.length > 0),
    ),
    encode: SchemaGetter.transform((tags) =>
      tags.map((t) => t.trim()).filter((t) => t.length > 0),
    ),
  }),
);

export const ReadwiseAdmissionRulesSchema = Schema.Struct({
  excludePureFeed: Schema.Boolean,
  includeWithHighlights: Schema.Boolean,
  includeWithDocumentNote: Schema.Boolean,
  syncTags: SyncTagsSchema,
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

export interface TitleSanitizationConfig {
  readonly slashReplacement: string;
  readonly hashReplacement: string;
}

export const DEFAULT_TITLE_SANITIZATION: TitleSanitizationConfig = {
  slashReplacement: '／',
  hashReplacement: '＃',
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
});

function buildSlotBindingsFields<const Slots extends readonly string[]>(
  slots: Slots,
): Record<Slots[number], typeof SlotBindingConfigSchema> {
  const fields = {} as Record<Slots[number], typeof SlotBindingConfigSchema>;
  for (const slot of slots) {
    fields[slot as Slots[number]] = SlotBindingConfigSchema;
  }
  return fields;
}

const TagBindingsSchema = Schema.Struct(buildSlotBindingsFields(PUBLIC_TAG_SLOTS));
const PropBindingsSchema = Schema.Struct(buildSlotBindingsFields(PUBLIC_PROP_SLOTS));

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

export const GraphSharedConfigV2Schema = Schema.Struct({
  schemaVersion: Schema.Literal(2),
  updatedAt: NonEmptyTrimmedString,
  titleSanitization: TitleSanitizationConfigSchema,
  sources: Schema.Struct({
    readwiseReader: ReadwiseSourceConfigSchema,
  }),
  bindings: Schema.Struct({
    tags: TagBindingsSchema,
    props: PropBindingsSchema,
    multiClassDefaultTagIdents: MultiClassDefaultTagIdentsSchema.pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),
  }),
});

export interface GraphSharedConfigV2 {
  readonly schemaVersion: 2;
  readonly updatedAt: string;
  readonly titleSanitization: TitleSanitizationConfig;
  readonly sources: {
    readonly readwiseReader: ReadwiseSourceConfig;
  };
  readonly bindings: {
    readonly tags: Readonly<Record<PublicTagSlot, SlotBindingConfig>>;
    readonly props: Readonly<Record<PublicPropSlot, SlotBindingConfig>>;
    readonly multiClassDefaultTagIdents: Readonly<Partial<Record<NodePropSlot, string>>>;
  };
}

export type ParseGraphConfigResult =
  | { readonly ok: true; readonly value: GraphSharedConfigV2 }
  | { readonly ok: false; readonly error: string };

const decodeGraphSharedConfig = Schema.decodeUnknownResult(GraphSharedConfigV2Schema);

function sanitizeBindingTarget(target: BindingTarget): BindingTarget {
  if (target.mode === 'default') {
    return target.resolvedIdent !== undefined
      ? { mode: 'default', resolvedIdent: target.resolvedIdent }
      : { mode: 'default' };
  }
  return { mode: 'existing', ident: target.ident };
}

function sanitizeSlotBindingConfig(slotCfg: SlotBindingConfig): SlotBindingConfig {
  return {
    enabled: Boolean(slotCfg.enabled),
    target: sanitizeBindingTarget(slotCfg.target),
  };
}

export function createDefaultGraphConfig(now: string = new Date().toISOString()): GraphSharedConfigV2 {
  const tags = {} as Record<PublicTagSlot, SlotBindingConfig>;
  for (const slot of PUBLIC_TAG_SLOTS) {
    tags[slot] = { enabled: true, target: { mode: 'default' } };
  }

  const props = {} as Record<PublicPropSlot, SlotBindingConfig>;
  for (const slot of PUBLIC_PROP_SLOTS) {
    props[slot] = { enabled: true, target: { mode: 'default' } };
  }

  return {
    schemaVersion: 2,
    updatedAt: now,
    titleSanitization: { ...DEFAULT_TITLE_SANITIZATION },
    sources: {
      readwiseReader: {
        admission: {
          excludePureFeed: true,
          includeWithHighlights: true,
          includeWithDocumentNote: true,
          syncTags: [],
        },
        importRules: { ...DEFAULT_READWISE_IMPORT_RULES },
      },
    },
    bindings: {
      tags,
      props,
      multiClassDefaultTagIdents: {},
    },
  };
}

export function extractPropEnablement(config: GraphSharedConfigV2): PropEnablementMap {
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

  if (decoded.schemaVersion !== 2) {
    return { ok: false, error: `Unsupported schemaVersion: ${String(decoded.schemaVersion)}` };
  }

  const result = decodeGraphSharedConfig(decoded);
  if (Result.isSuccess(result)) {
    return { ok: true, value: result.success };
  }
  return { ok: false, error: result.failure.message };
}

export function serializeGraphSharedConfig(config: GraphSharedConfigV2): string {
  const tags = {} as Record<PublicTagSlot, SlotBindingConfig>;
  for (const slot of PUBLIC_TAG_SLOTS) {
    tags[slot] = sanitizeSlotBindingConfig(config.bindings.tags[slot]);
  }

  const props = {} as Record<PublicPropSlot, SlotBindingConfig>;
  for (const slot of PUBLIC_PROP_SLOTS) {
    props[slot] = sanitizeSlotBindingConfig(config.bindings.props[slot]);
  }

  const multiClassDefaultTagIdents: Partial<Record<NodePropSlot, string>> = {};
  for (const slot of NODE_PROP_SLOTS) {
    const value = config.bindings.multiClassDefaultTagIdents[slot];
    if (typeof value === 'string' && value.trim().length > 0) {
      multiClassDefaultTagIdents[slot] = value;
    }
  }

  const canonical: GraphSharedConfigV2 = {
    schemaVersion: 2,
    updatedAt: config.updatedAt,
    titleSanitization: {
      slashReplacement: config.titleSanitization.slashReplacement,
      hashReplacement: config.titleSanitization.hashReplacement,
    },
    sources: {
      readwiseReader: {
        admission: {
          excludePureFeed: Boolean(
            config.sources.readwiseReader.admission.excludePureFeed,
          ),
          includeWithHighlights: Boolean(
            config.sources.readwiseReader.admission.includeWithHighlights,
          ),
          includeWithDocumentNote: Boolean(
            config.sources.readwiseReader.admission.includeWithDocumentNote,
          ),
          syncTags: config.sources.readwiseReader.admission.syncTags
            .map((t) => t.trim())
            .filter((t) => t.length > 0),
        },
        importRules: {
          includePureFeed: Boolean(config.sources.readwiseReader.importRules?.includePureFeed),
        },
      },
    },
    bindings: {
      tags,
      props,
      multiClassDefaultTagIdents,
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

export function computeAdmissionRuleHash(config: GraphSharedConfigV2): string {
  const admission = config.sources.readwiseReader.admission;
  const normalizedTags = Array.from(
    new Set(
      admission.syncTags
        .map((tag) => tag.trim().toLowerCase())
        .filter((tag) => tag.length > 0),
    ),
  ).sort();

  const payload = JSON.stringify({
    excludePureFeed: admission.excludePureFeed,
    includeWithHighlights: admission.includeWithHighlights,
    includeWithDocumentNote: admission.includeWithDocumentNote,
    syncTags: normalizedTags,
  });

  return `v1:${fnv1a64Hex(payload)}`;
}
