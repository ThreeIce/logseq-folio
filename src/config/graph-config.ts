import {
  NODE_PROP_SLOTS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
} from '../domain/schema-specs';
import type { NodePropSlot, PublicPropSlot, PublicTagSlot } from '../domain/types';

export type BindingTarget =
  | { readonly mode: 'default'; readonly resolvedIdent?: string }
  | { readonly mode: 'existing'; readonly ident: string };

export interface ReadwiseAdmissionRules {
  readonly excludePureFeed: boolean;
  readonly includeWithHighlights: boolean;
  readonly includeWithDocumentNote: boolean;
  readonly syncTags: readonly string[];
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

export interface GraphSharedConfigV1 {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly features: {
    readonly importReaderTags: boolean;
  };
  readonly titleSanitization: TitleSanitizationConfig;
  readonly sources: {
    readonly readwiseReader: {
      readonly admission: ReadwiseAdmissionRules;
    };
  };
  readonly bindings: {
    readonly tags: Readonly<Record<PublicTagSlot, BindingTarget>>;
    readonly props: Readonly<Record<PublicPropSlot, BindingTarget>>;
    readonly multiClassDefaultTagIdents: Readonly<Partial<Record<NodePropSlot, string>>>;
  };
}

export type ParseGraphConfigResult =
  | { readonly ok: true; readonly value: GraphSharedConfigV1 }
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

export function createDefaultGraphConfig(now: string = new Date().toISOString()): GraphSharedConfigV1 {
  const tags = {} as Record<PublicTagSlot, BindingTarget>;
  for (const slot of PUBLIC_TAG_SLOTS) {
    tags[slot] = { mode: 'default' };
  }

  const props = {} as Record<PublicPropSlot, BindingTarget>;
  for (const slot of PUBLIC_PROP_SLOTS) {
    props[slot] = { mode: 'default' };
  }

  return {
    schemaVersion: 1,
    updatedAt: now,
    features: {
      importReaderTags: false,
    },
    titleSanitization: { ...DEFAULT_TITLE_SANITIZATION },
    sources: {
      readwiseReader: {
        admission: {
          excludePureFeed: true,
          includeWithHighlights: true,
          includeWithDocumentNote: true,
          syncTags: [],
        },
      },
    },
    bindings: {
      tags,
      props,
      multiClassDefaultTagIdents: {},
    },
  };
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

  if (decoded.schemaVersion !== 1) {
    return { ok: false, error: `Unsupported schemaVersion: ${String(decoded.schemaVersion)}` };
  }

  if (!isNonEmptyString(decoded.updatedAt)) {
    return { ok: false, error: 'updatedAt must be a non-empty string' };
  }

  if (!isPlainObject(decoded.features) || typeof decoded.features.importReaderTags !== 'boolean') {
    return { ok: false, error: 'features.importReaderTags must be a boolean' };
  }

  let titleSanitization: TitleSanitizationConfig;
  if (decoded.titleSanitization === undefined) {
    titleSanitization = { ...DEFAULT_TITLE_SANITIZATION };
  } else {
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
    titleSanitization = {
      slashReplacement,
      hashReplacement,
    };
  }

  if (
    !isPlainObject(decoded.sources) ||
    !isPlainObject(decoded.sources.readwiseReader) ||
    !isPlainObject(decoded.sources.readwiseReader.admission)
  ) {
    return { ok: false, error: 'sources.readwiseReader.admission must be an object' };
  }

  const rawAdmission = decoded.sources.readwiseReader.admission;
  if (
    typeof rawAdmission.includeWithHighlights !== 'boolean' ||
    typeof rawAdmission.includeWithDocumentNote !== 'boolean' ||
    !Array.isArray(rawAdmission.syncTags)
  ) {
    return { ok: false, error: 'Invalid sources.readwiseReader.admission fields' };
  }

  let excludePureFeed: boolean;
  if (rawAdmission.excludePureFeed !== undefined) {
    if (typeof rawAdmission.excludePureFeed !== 'boolean') {
      return { ok: false, error: 'admission.excludePureFeed must be a boolean' };
    }
    excludePureFeed = rawAdmission.excludePureFeed;
  } else if (rawAdmission.excludeFeed !== undefined) {
    if (typeof rawAdmission.excludeFeed !== 'boolean') {
      return { ok: false, error: 'admission.excludeFeed must be a boolean' };
    }
    excludePureFeed = rawAdmission.excludeFeed;
  } else {
    excludePureFeed = true;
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

  if (
    !isPlainObject(decoded.bindings) ||
    !isPlainObject(decoded.bindings.tags) ||
    !isPlainObject(decoded.bindings.props)
  ) {
    return { ok: false, error: 'bindings.tags and bindings.props must be objects' };
  }

  const tags = {} as Record<PublicTagSlot, BindingTarget>;
  for (const slot of PUBLIC_TAG_SLOTS) {
    const parsedTarget = parseBindingTarget(decoded.bindings.tags[slot], `bindings.tags.${slot}`);
    if (typeof parsedTarget === 'string') {
      return { ok: false, error: parsedTarget };
    }
    tags[slot] = parsedTarget;
  }

  const props = {} as Record<PublicPropSlot, BindingTarget>;
  for (const slot of PUBLIC_PROP_SLOTS) {
    const parsedTarget = parseBindingTarget(decoded.bindings.props[slot], `bindings.props.${slot}`);
    if (typeof parsedTarget === 'string') {
      return { ok: false, error: parsedTarget };
    }
    props[slot] = parsedTarget;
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
      schemaVersion: 1,
      updatedAt: decoded.updatedAt,
      features: {
        importReaderTags: decoded.features.importReaderTags,
      },
      titleSanitization,
      sources: {
        readwiseReader: {
          admission: {
            excludePureFeed,
            includeWithHighlights: rawAdmission.includeWithHighlights,
            includeWithDocumentNote: rawAdmission.includeWithDocumentNote,
            syncTags,
          },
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

export function serializeGraphSharedConfig(config: GraphSharedConfigV1): string {
  const tags = {} as Record<PublicTagSlot, BindingTarget>;
  for (const slot of PUBLIC_TAG_SLOTS) {
    tags[slot] = sanitizeBindingTarget(config.bindings.tags[slot]);
  }

  const props = {} as Record<PublicPropSlot, BindingTarget>;
  for (const slot of PUBLIC_PROP_SLOTS) {
    props[slot] = sanitizeBindingTarget(config.bindings.props[slot]);
  }

  const multiClassDefaultTagIdents: Partial<Record<NodePropSlot, string>> = {};
  for (const slot of NODE_PROP_SLOTS) {
    const value = config.bindings.multiClassDefaultTagIdents[slot];
    if (typeof value === 'string' && value.trim().length > 0) {
      multiClassDefaultTagIdents[slot] = value;
    }
  }

  const canonical: GraphSharedConfigV1 = {
    schemaVersion: 1,
    updatedAt: config.updatedAt,
    features: {
      importReaderTags: Boolean(config.features.importReaderTags),
    },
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

export function computeAdmissionRuleHash(config: GraphSharedConfigV1): string {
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
    importReaderTags: config.features.importReaderTags,
  });

  return `v1:${fnv1a64Hex(payload)}`;
}
