import {
  isPropSlotUnconfigured,
  isSharedTagSlotUnconfigured,
  isSourceTagSlotUnconfigured,
  type GraphSharedConfigV3,
  type PropBindingTarget,
  type SourceTagBindingTarget,
  type TagBindingTarget,
  type TitleSanitizationConfig,
} from '../config/graph-config';
import {
  findPendingDefaultPropertyConflict,
  findPendingDefaultSourceTagConflict,
  findPendingDefaultTagConflict,
  resolveDefaultPropTargetIdent,
  resolveSharedTagTargetIdent,
} from '../config/validator';
import {
  BUILTIN_CLASS_IDENTS,
  DEFAULT_PROP_TARGETS,
  PROP_SPECS,
  PUBLIC_TAG_SLOTS,
  SHARED_PROP_SLOTS,
  SOURCE_TAG_SPECS,
  TAG_SPECS,
  getSourcePropSlots,
} from '../domain/schema-specs';
import type {
  GraphSchemaCatalog,
  NodePropSlot,
  PublicPropSlot,
  PublicTagSlot,
  SourceId,
} from '../domain/types';

export type TitleSanitizationField =
  | 'slashReplacement'
  | 'hashReplacement'
  | 'preserveTaxonomyHierarchy';

export type BindingChangeScope =
  | { readonly kind: 'shared' }
  | { readonly kind: 'source'; readonly sourceId: SourceId };

export interface TagSlotMarkerParams {
  readonly slot: PublicTagSlot;
  readonly draftConfig: GraphSharedConfigV3;
  readonly persistedConfig: GraphSharedConfigV3 | null;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly graphUninitialized: boolean;
}

export interface SourceTagSlotMarkerParams {
  readonly sourceId: SourceId;
  readonly slot: PublicTagSlot;
  readonly draftConfig: GraphSharedConfigV3;
  readonly persistedConfig: GraphSharedConfigV3 | null;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly graphUninitialized: boolean;
}

export interface PropSlotMarkerParams {
  readonly slot: PublicPropSlot;
  readonly draftConfig: GraphSharedConfigV3;
  readonly persistedConfig: GraphSharedConfigV3 | null;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly graphUninitialized: boolean;
}

export interface TitleSanitizationMarkerParams {
  readonly field: TitleSanitizationField;
  readonly draft: TitleSanitizationConfig;
  readonly persisted: TitleSanitizationConfig | null;
  readonly graphUninitialized: boolean;
}

export function canonicalTagKey(target: TagBindingTarget, defaultIdent: string): string {
  if (target.mode === 'existing') {
    return `existing:${target.ident}`;
  }
  return `default:${target.resolvedIdent ?? defaultIdent}`;
}

export function canonicalSourceTagKey(
  target: SourceTagBindingTarget,
  defaultIdent: string,
): string {
  if (target.mode === 'shared') {
    return 'shared';
  }
  if (target.mode === 'existing') {
    return `existing:${target.ident}`;
  }
  return `default:${target.resolvedIdent ?? defaultIdent}`;
}

export function canonicalPropKey(target: PropBindingTarget): string {
  if (target.mode === 'existing') {
    return `existing:${target.ident}`;
  }
  const defaultIdent = target.resolvedIdent ?? DEFAULT_PROP_TARGETS[target.defaultKey].ident;
  return `default:${target.defaultKey}:${defaultIdent}`;
}

function getAllowedBusinessTagIdents(classes: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const classIdent of classes) {
    if (classIdent === BUILTIN_CLASS_IDENTS.page || seen.has(classIdent)) {
      continue;
    }
    seen.add(classIdent);
    result.push(classIdent);
  }
  return result;
}

export function isTagSlotMarked(params: TagSlotMarkerParams): boolean {
  const { slot, draftConfig, persistedConfig, schemaCatalog, graphUninitialized } = params;
  const spec = TAG_SPECS[slot];
  const draftSlot = draftConfig.bindings.tags[slot];

  if (isSharedTagSlotUnconfigured(persistedConfig, slot)) {
    return true;
  }

  if (draftSlot.enabled) {
    if (graphUninitialized) {
      return true;
    }
    if (schemaCatalog !== null) {
      const targetIdent =
        draftSlot.target.mode === 'existing'
          ? draftSlot.target.ident
          : (draftSlot.target.resolvedIdent ?? spec.defaultIdent);
      if (!schemaCatalog.tagsByIdent.has(targetIdent)) {
        return true;
      }
      if (findPendingDefaultTagConflict(slot, draftConfig, schemaCatalog) !== null) {
        return true;
      }
    }
  }

  if (persistedConfig !== null) {
    const persistedSlot = persistedConfig.bindings.tags[slot];
    if (draftSlot.enabled !== persistedSlot.enabled) {
      return true;
    }
    if (
      canonicalTagKey(draftSlot.target, spec.defaultIdent) !==
      canonicalTagKey(persistedSlot.target, spec.defaultIdent)
    ) {
      return true;
    }
  }

  return false;
}

export function isSourceTagSlotMarked(params: SourceTagSlotMarkerParams): boolean {
  const { sourceId, slot, draftConfig, persistedConfig, schemaCatalog, graphUninitialized } = params;
  const spec = SOURCE_TAG_SPECS[sourceId][slot];
  const draftSlot = draftConfig.bindings.sourceTags[sourceId][slot];

  if (isSourceTagSlotUnconfigured(persistedConfig, sourceId, slot)) {
    return true;
  }

  if (draftSlot.enabled) {
    if (graphUninitialized) {
      return true;
    }
    if (draftSlot.target.mode === 'shared') {
      if (!draftConfig.bindings.tags[slot].enabled) {
        return true;
      }
      if (schemaCatalog !== null) {
        const sharedIdent = resolveSharedTagTargetIdent(slot, draftConfig);
        if (!schemaCatalog.tagsByIdent.has(sharedIdent)) {
          return true;
        }
      }
    } else if (draftSlot.target.mode === 'default') {
      if (schemaCatalog !== null) {
        const targetIdent = draftSlot.target.resolvedIdent ?? spec.defaultIdent;
        if (!schemaCatalog.tagsByIdent.has(targetIdent)) {
          return true;
        }
        if (findPendingDefaultSourceTagConflict(sourceId, slot, draftConfig, schemaCatalog) !== null) {
          return true;
        }
      }
    } else if (schemaCatalog !== null && !schemaCatalog.tagsByIdent.has(draftSlot.target.ident)) {
      return true;
    }
  }

  if (persistedConfig !== null) {
    const persistedSlot = persistedConfig.bindings.sourceTags[sourceId][slot];
    if (draftSlot.enabled !== persistedSlot.enabled) {
      return true;
    }
    if (
      canonicalSourceTagKey(draftSlot.target, spec.defaultIdent) !==
      canonicalSourceTagKey(persistedSlot.target, spec.defaultIdent)
    ) {
      return true;
    }
  }

  return false;
}

export function isPropSlotMarked(params: PropSlotMarkerParams): boolean {
  const { slot, draftConfig, persistedConfig, schemaCatalog, graphUninitialized } = params;
  const spec = PROP_SPECS[slot];
  const draftSlot = draftConfig.bindings.props[slot];

  if (isPropSlotUnconfigured(persistedConfig, slot)) {
    return true;
  }

  if (draftSlot.enabled) {
    if (graphUninitialized) {
      return true;
    }
    if (draftSlot.target.mode === 'default') {
      const defaultTarget = DEFAULT_PROP_TARGETS[draftSlot.target.defaultKey];
      if (defaultTarget.type !== spec.type || defaultTarget.cardinality !== spec.cardinality) {
        return true;
      }
    }
    if (schemaCatalog !== null) {
      const targetIdent =
        draftSlot.target.mode === 'existing'
          ? draftSlot.target.ident
          : resolveDefaultPropTargetIdent(slot, draftConfig, schemaCatalog);
      const existingProp = schemaCatalog.propertiesByIdent.get(targetIdent);
      if (!existingProp) {
        return true;
      }
      if (existingProp.type !== spec.type || existingProp.cardinality !== spec.cardinality) {
        return true;
      }
      if (findPendingDefaultPropertyConflict(slot, draftConfig, schemaCatalog) !== null) {
        return true;
      }
      if (spec.type === 'node') {
        const allowedBusinessTagIdents = getAllowedBusinessTagIdents(existingProp.classes);
        if (allowedBusinessTagIdents.length >= 2) {
          const selected = draftConfig.bindings.multiClassDefaultTagIdents[slot as NodePropSlot];
          if (!selected || !allowedBusinessTagIdents.includes(selected)) {
            return true;
          }
        }
      }
    }
  }

  if (persistedConfig !== null) {
    const persistedSlot = persistedConfig.bindings.props[slot];
    if (draftSlot.enabled !== persistedSlot.enabled) {
      return true;
    }
    if (canonicalPropKey(draftSlot.target) !== canonicalPropKey(persistedSlot.target)) {
      return true;
    }
    if (spec.type === 'node') {
      const nodeSlot = slot as NodePropSlot;
      const draftDefault = draftConfig.bindings.multiClassDefaultTagIdents[nodeSlot] ?? null;
      const persistedDefault =
        persistedConfig.bindings.multiClassDefaultTagIdents[nodeSlot] ?? null;
      if (draftDefault !== persistedDefault) {
        return true;
      }
    }
    if (
      slot === 'author' &&
      draftConfig.bindings.propOptions.author.includeAllCreatorRoles !==
        persistedConfig.bindings.propOptions.author.includeAllCreatorRoles
    ) {
      return true;
    }
    if (
      slot === 'zoteroTags' &&
      draftConfig.bindings.propOptions.zoteroTags.excludeAutoTags !==
        persistedConfig.bindings.propOptions.zoteroTags.excludeAutoTags
    ) {
      return true;
    }
  }

  return false;
}

export function isTitleSanitizationFieldMarked(params: TitleSanitizationMarkerParams): boolean {
  const { field, draft, persisted, graphUninitialized } = params;
  if (graphUninitialized) {
    return true;
  }
  if (persisted === null) {
    return false;
  }
  return draft[field] !== persisted[field];
}

export function hasScopedBindingChanges(
  baseline: GraphSharedConfigV3 | null,
  draft: GraphSharedConfigV3,
  scope: BindingChangeScope,
): boolean {
  if (baseline === null) {
    return false;
  }
  if (scope.kind === 'shared') {
    for (const slot of PUBLIC_TAG_SLOTS) {
      const baseSlot = baseline.bindings.tags[slot];
      const draftSlot = draft.bindings.tags[slot];
      const defaultIdent = TAG_SPECS[slot].defaultIdent;
      if (
        baseSlot.enabled !== draftSlot.enabled ||
        canonicalTagKey(baseSlot.target, defaultIdent) !==
          canonicalTagKey(draftSlot.target, defaultIdent)
      ) {
        return true;
      }
    }
    for (const slot of SHARED_PROP_SLOTS) {
      const baseSlot = baseline.bindings.props[slot];
      const draftSlot = draft.bindings.props[slot];
      if (
        baseSlot.enabled !== draftSlot.enabled ||
        canonicalPropKey(baseSlot.target) !== canonicalPropKey(draftSlot.target)
      ) {
        return true;
      }
    }
    return false;
  }

  for (const slot of PUBLIC_TAG_SLOTS) {
    const baseSlot = baseline.bindings.sourceTags[scope.sourceId][slot];
    const draftSlot = draft.bindings.sourceTags[scope.sourceId][slot];
    const defaultIdent = SOURCE_TAG_SPECS[scope.sourceId][slot].defaultIdent;
    if (
      baseSlot.enabled !== draftSlot.enabled ||
      canonicalSourceTagKey(baseSlot.target, defaultIdent) !==
        canonicalSourceTagKey(draftSlot.target, defaultIdent)
    ) {
      return true;
    }
  }

  for (const slot of getSourcePropSlots(scope.sourceId)) {
    const baseSlot = baseline.bindings.props[slot];
    const draftSlot = draft.bindings.props[slot];
    if (
      baseSlot.enabled !== draftSlot.enabled ||
      canonicalPropKey(baseSlot.target) !== canonicalPropKey(draftSlot.target)
    ) {
      return true;
    }
  }
  return false;
}

export function countPendingMultiClassSlots(
  config: GraphSharedConfigV3,
  schemaCatalog: GraphSchemaCatalog | null,
  slots: readonly NodePropSlot[],
): number {
  if (!schemaCatalog) {
    return 0;
  }
  let count = 0;
  for (const slot of slots) {
    const slotCfg = config.bindings.props[slot];
    if (!slotCfg.enabled) {
      continue;
    }
    const targetIdent =
      slotCfg.target.mode === 'existing'
        ? slotCfg.target.ident
        : resolveDefaultPropTargetIdent(slot, config, schemaCatalog);
    const schemaProp = schemaCatalog.propertiesByIdent.get(targetIdent);
    if (!schemaProp) {
      continue;
    }
    const allowedBusinessTagIdents = getAllowedBusinessTagIdents(schemaProp.classes);
    if (allowedBusinessTagIdents.length < 2) {
      continue;
    }
    const selected = config.bindings.multiClassDefaultTagIdents[slot];
    if (!selected || !allowedBusinessTagIdents.includes(selected)) {
      count += 1;
    }
  }
  return count;
}
