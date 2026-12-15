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

export type BindingTarget =
  | { readonly mode: 'default'; readonly resolvedIdent?: string }
  | { readonly mode: 'existing'; readonly ident: string };

export interface SlotBindingConfig {
  readonly enabled: boolean;
  readonly target: BindingTarget;
}

export interface ReadwiseAdmissionRules {
  readonly excludePureFeed: boolean;
  readonly includeWithHighlights: boolean;
  readonly includeWithDocumentNote: boolean;
  readonly syncTags: readonly string[];
}

export interface ReadwiseImportRules {
  readonly includePureFeed: boolean;
}

export interface ReadwiseSourceConfig {
  readonly admission: ReadwiseAdmissionRules;
  readonly importRules: ReadwiseImportRules;
}

export const DEFAULT_READWISE_IMPORT_RULES: ReadwiseImportRules = {
  includePureFeed: false,
};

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseBindingTarget(raw: unknown, label: string): BindingTarget | string {
  if (!isPlainObject(raw)) {
    return `Invalid binding target for ${label}`;
  }
  if (raw.mode === 'default') {
    if (raw.resolvedIdent === undefined) {
      return { mode: 'default' };
    }
    if (!isNonEmptyString(raw.resolvedIdent)) {
      return `Invalid resolvedIdent for ${label}`;
    }
    return { mode: 'default', resolvedIdent: raw.resolvedIdent };
  }
  if (raw.mode === 'existing') {
    if (!isNonEmptyString(raw.ident)) {
      return `Invalid existing ident for ${label}`;
    }
    return { mode: 'existing', ident: raw.ident };
  }
  return `Unsupported binding mode for ${label}`;
}

function sanitizeBindingTarget(target: BindingTarget): BindingTarget {
  if (target.mode === 'default') {
    return target.resolvedIdent !== undefined
      ? { mode: 'default', resolvedIdent: target.resolvedIdent }
      : { mode: 'default' };
  }
  return { mode: 'existing', ident: target.ident };
}

function parseSlotBindingConfig(raw: unknown, label: string): SlotBindingConfig | string {
  if (!isPlainObject(raw)) {
    return `Invalid slot binding for ${label}`;
  }
  if (typeof raw.enabled !== 'boolean') {
    return `Invalid enabled flag for ${label}`;
  }
  const target = parseBindingTarget(raw.target, label);
  if (typeof target === 'string') {
    return target;
  }
  return {
    enabled: raw.enabled,
    target,
  };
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

  if (!isPlainObject(decoded)) {
    return { ok: false, error: 'Graph config must be an object' };
  }

  if (decoded.schemaVersion !== 2) {
    return { ok: false, error: `Unsupported schemaVersion: ${String(decoded.schemaVersion)}` };
  }

  if (!isNonEmptyString(decoded.updatedAt)) {
    return { ok: false, error: 'updatedAt must be a non-empty string' };
  }

  if (!isPlainObject(decoded.titleSanitization)) {
    return { ok: false, error: 'titleSanitization must be an object' };
  }
  const { slashReplacement, hashReplacement } = decoded.titleSanitization;
  if (typeof slashReplacement !== 'string' || typeof hashReplacement !== 'string') {
    return {
      ok: false,
      error: 'titleSanitization.slashReplacement and hashReplacement must be strings',
    };
  }
  if (!isValidTitleReplacement(slashReplacement) || !isValidTitleReplacement(hashReplacement)) {
    return {
      ok: false,
      error: 'titleSanitization replacements cannot contain /, #, [, ], or newlines',
    };
  }
  const titleSanitization: TitleSanitizationConfig = {
    slashReplacement,
    hashReplacement,
  };

  if (
    !isPlainObject(decoded.sources) ||
    !isPlainObject(decoded.sources.readwiseReader) ||
    !isPlainObject(decoded.sources.readwiseReader.admission)
  ) {
    return { ok: false, error: 'sources.readwiseReader.admission must be an object' };
  }

  const rawAdmission = decoded.sources.readwiseReader.admission;
  if (
    typeof rawAdmission.excludePureFeed !== 'boolean' ||
    typeof rawAdmission.includeWithHighlights !== 'boolean' ||
    typeof rawAdmission.includeWithDocumentNote !== 'boolean' ||
    !Array.isArray(rawAdmission.syncTags)
  ) {
    return { ok: false, error: 'Invalid sources.readwiseReader.admission fields' };
  }

  const syncTags: string[] = [];
  for (const tag of rawAdmission.syncTags) {
    if (typeof tag !== 'string') {
      return { ok: false, error: 'admission.syncTags entries must be strings' };
    }
    const trimmed = tag.trim();
    if (trimmed.length > 0) {
      syncTags.push(trimmed);
    }
  }

  const rawImportRules = decoded.sources.readwiseReader.importRules;
  let importRules: ReadwiseImportRules = { ...DEFAULT_READWISE_IMPORT_RULES };
  if (rawImportRules !== undefined) {
    if (!isPlainObject(rawImportRules)) {
      return { ok: false, error: 'sources.readwiseReader.importRules must be an object' };
    }
    if (typeof rawImportRules.includePureFeed !== 'boolean') {
      return {
        ok: false,
        error: 'sources.readwiseReader.importRules.includePureFeed must be a boolean',
      };
    }
    importRules = {
      includePureFeed: rawImportRules.includePureFeed,
    };
  }

  if (
    !isPlainObject(decoded.bindings) ||
    !isPlainObject(decoded.bindings.tags) ||
    !isPlainObject(decoded.bindings.props)
  ) {
    return { ok: false, error: 'bindings.tags and bindings.props must be objects' };
  }

  const tags = {} as Record<PublicTagSlot, SlotBindingConfig>;
  for (const slot of PUBLIC_TAG_SLOTS) {
    const parsedSlot = parseSlotBindingConfig(decoded.bindings.tags[slot], `bindings.tags.${slot}`);
    if (typeof parsedSlot === 'string') {
      return { ok: false, error: parsedSlot };
    }
    tags[slot] = parsedSlot;
  }

  const props = {} as Record<PublicPropSlot, SlotBindingConfig>;
  for (const slot of PUBLIC_PROP_SLOTS) {
    const parsedSlot = parseSlotBindingConfig(decoded.bindings.props[slot], `bindings.props.${slot}`);
    if (typeof parsedSlot === 'string') {
      return { ok: false, error: parsedSlot };
    }
    props[slot] = parsedSlot;
  }

  const multiClassDefaultTagIdents: Partial<Record<NodePropSlot, string>> = {};
  const rawMulti = decoded.bindings.multiClassDefaultTagIdents;
  if (rawMulti !== undefined) {
    if (!isPlainObject(rawMulti)) {
      return { ok: false, error: 'bindings.multiClassDefaultTagIdents must be an object' };
    }
    for (const slot of NODE_PROP_SLOTS) {
      const value = rawMulti[slot];
      if (value === undefined) {
        continue;
      }
      if (!isNonEmptyString(value)) {
        return {
          ok: false,
          error: `bindings.multiClassDefaultTagIdents.${slot} must be a non-empty string`,
        };
      }
      multiClassDefaultTagIdents[slot] = value;
    }
  }

  return {
    ok: true,
    value: {
      schemaVersion: 2,
      updatedAt: decoded.updatedAt,
      titleSanitization,
      sources: {
        readwiseReader: {
          admission: {
            excludePureFeed: rawAdmission.excludePureFeed,
            includeWithHighlights: rawAdmission.includeWithHighlights,
            includeWithDocumentNote: rawAdmission.includeWithDocumentNote,
            syncTags,
          },
          importRules,
        },
      },
      bindings: {
        tags,
        props,
        multiClassDefaultTagIdents,
      },
    },
  };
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
