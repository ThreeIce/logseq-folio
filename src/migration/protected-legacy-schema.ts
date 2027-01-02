import type { GraphSharedConfigV3 } from '../config/graph-config';
import {
  resolveEffectiveSourceTagIdent,
  resolveSharedTagTargetIdent,
} from '../config/validator';
import {
  DEFAULT_PROP_TARGETS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
} from '../domain/schema-specs';
import { SOURCE_IDS, type PublicPropSlot, type PublicTagSlot } from '../domain/types';

export const LEGACY_ZOTERO_PROP_PREFIX = ':plugin.property.logseq-zoterolocal-plugin/' as const;
export const LEGACY_ZOTERO_TAG_PREFIX = ':plugin.class.logseq-zoterolocal-plugin/' as const;

export const LEGACY_LOCATOR_PROP_IDENTS = {
  zoteroCode: `${LEGACY_ZOTERO_PROP_PREFIX}zotero-code`,
  key: `${LEGACY_ZOTERO_PROP_PREFIX}key`,
  libraryLink: `${LEGACY_ZOTERO_PROP_PREFIX}library-link`,
} as const;

export const LEGACY_LOCATOR_PROP_IDENT_LIST = [
  LEGACY_LOCATOR_PROP_IDENTS.zoteroCode,
  LEGACY_LOCATOR_PROP_IDENTS.key,
  LEGACY_LOCATOR_PROP_IDENTS.libraryLink,
] as const;

export const LEGACY_LOCATOR_PROP_IDENT_SET: ReadonlySet<string> = new Set(
  LEGACY_LOCATOR_PROP_IDENT_LIST,
);

export interface ProtectedLegacySchemaSet {
  readonly propIdents: ReadonlySet<string>;
  readonly tagIdents: ReadonlySet<string>;
  readonly allIdents: ReadonlySet<string>;
  readonly propSlotsByIdent: ReadonlyMap<string, readonly PublicPropSlot[]>;
  readonly tagSlotsByIdent: ReadonlyMap<string, readonly PublicTagSlot[]>;
}

export function normalizeLegacySchemaIdent(ident: string): string {
  const trimmed = ident.trim();
  if (trimmed.length === 0) {
    return '';
  }
  return trimmed.startsWith(':') ? trimmed : `:${trimmed}`;
}

export function isLegacyZoteroPropIdent(ident: string): boolean {
  return normalizeLegacySchemaIdent(ident).startsWith(LEGACY_ZOTERO_PROP_PREFIX);
}

export function isLegacyZoteroTagIdent(ident: string): boolean {
  return normalizeLegacySchemaIdent(ident).startsWith(LEGACY_ZOTERO_TAG_PREFIX);
}

export function isLegacyZoteroSchemaIdent(ident: string): boolean {
  const normalized = normalizeLegacySchemaIdent(ident);
  return (
    normalized.startsWith(LEGACY_ZOTERO_PROP_PREFIX) ||
    normalized.startsWith(LEGACY_ZOTERO_TAG_PREFIX)
  );
}

export function isProtectedLegacyProp(
  ident: string,
  protectedSet: ProtectedLegacySchemaSet,
): boolean {
  return protectedSet.propIdents.has(normalizeLegacySchemaIdent(ident));
}

export function isProtectedLegacyTag(
  ident: string,
  protectedSet: ProtectedLegacySchemaSet,
): boolean {
  return protectedSet.tagIdents.has(normalizeLegacySchemaIdent(ident));
}

export function collectProtectedLegacySchema(
  config: GraphSharedConfigV3,
): ProtectedLegacySchemaSet {
  const propIdents = new Set<string>();
  const tagIdents = new Set<string>();
  const allIdents = new Set<string>();
  const propSlotsByIdent = new Map<string, PublicPropSlot[]>();
  const tagSlotsByIdent = new Map<string, PublicTagSlot[]>();

  const addProtectedTag = (rawIdent: string, slot: PublicTagSlot): void => {
    const ident = normalizeLegacySchemaIdent(rawIdent);
    if (!ident.startsWith(LEGACY_ZOTERO_TAG_PREFIX)) {
      return;
    }
    tagIdents.add(ident);
    allIdents.add(ident);
    const existing = tagSlotsByIdent.get(ident);
    if (existing) {
      if (!existing.includes(slot)) {
        existing.push(slot);
      }
    } else {
      tagSlotsByIdent.set(ident, [slot]);
    }
  };

  for (const slot of PUBLIC_TAG_SLOTS) {
    if (!config.bindings.tags[slot].enabled) {
      continue;
    }
    addProtectedTag(resolveSharedTagTargetIdent(slot, config), slot);
  }

  for (const sourceId of SOURCE_IDS) {
    for (const slot of PUBLIC_TAG_SLOTS) {
      const effectiveIdent = resolveEffectiveSourceTagIdent(config, sourceId, slot);
      if (effectiveIdent !== null) {
        addProtectedTag(effectiveIdent, slot);
      }
    }
  }

  for (const slot of PUBLIC_PROP_SLOTS) {
    const slotCfg = config.bindings.props[slot];
    if (!slotCfg.enabled) {
      continue;
    }
    const rawIdent =
      slotCfg.target.mode === 'existing'
        ? slotCfg.target.ident
        : (slotCfg.target.resolvedIdent ?? DEFAULT_PROP_TARGETS[slotCfg.target.defaultKey].ident);
    const ident = normalizeLegacySchemaIdent(rawIdent);
    if (!ident.startsWith(LEGACY_ZOTERO_PROP_PREFIX)) {
      continue;
    }
    propIdents.add(ident);
    allIdents.add(ident);
    const existing = propSlotsByIdent.get(ident);
    if (existing) {
      existing.push(slot);
    } else {
      propSlotsByIdent.set(ident, [slot]);
    }
  }

  return {
    propIdents,
    tagIdents,
    allIdents,
    propSlotsByIdent,
    tagSlotsByIdent,
  };
}
