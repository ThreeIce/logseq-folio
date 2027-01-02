import {
  BUILTIN_CLASS_IDENTS,
  DEFAULT_PROP_TARGETS,
  INTERNAL_PROPS,
  NODE_PROP_SLOTS,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  SHARED_NODE_PROP_SLOTS,
  SHARED_PROP_SLOTS,
  SOURCE_TAG_SPECS,
  TAG_SPECS,
  type TagSpec,
  getSourceNodePropSlots,
  getSourcePropSlots,
} from '../domain/schema-specs';
import type {
  GraphLifecycleState,
  GraphSchemaCatalog,
  NodePropSlot,
  PublicPropSlot,
  PublicTagSlot,
  ResolvedBindings,
  ResolvedNodeBinding,
  ResolvedPropBinding,
  ResolvedTagBinding,
  SourceId,
  SourceLifecycleState,
  SourceStage,
} from '../domain/types';
import type {
  ValidationIssue,
  ValidationIssueCode,
  ValidationWarning,
} from '../i18n/descriptors';
import {
  hasUnconfiguredSharedSlots,
  hasUnconfiguredSourceSlots,
  isPropSlotUnconfigured,
  isSharedTagSlotUnconfigured,
  isSourceTagSlotUnconfigured,
  isValidTitleReplacement,
  type GraphSharedConfigV3,
} from './graph-config';

export type { ValidationIssue, ValidationIssueCode, ValidationWarning };

export type ConfigValidationResult =
  | {
      readonly ok: true;
      readonly resolved: ResolvedBindings;
      readonly warnings: readonly ValidationWarning[];
    }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] };

export type SchemaValidationScope =
  | { readonly kind: 'all' }
  | { readonly kind: 'shared' }
  | { readonly kind: 'source_only'; readonly sourceId: SourceId }
  | { readonly kind: 'source_effective'; readonly sourceId: SourceId };

export interface ValidateConfigOptions {
  readonly scope?: SchemaValidationScope;
  readonly allowPendingDefaults: boolean;
  readonly allowMultiClassFallback?: boolean;
  readonly allowedPendingDefaultPropSlots?: ReadonlySet<PublicPropSlot>;
  readonly allowedPendingDefaultTagSlots?: ReadonlySet<PublicTagSlot>;
  readonly ignoreUnconfiguredSlots?: boolean;
}

export interface SharedSchemaReadiness {
  readonly ready: boolean;
  readonly hasUnconfigured: boolean;
  readonly issues: readonly ValidationIssue[];
}

export type SourceSchemaReadiness =
  | { readonly status: 'unknown' }
  | { readonly status: 'ready'; readonly warnings: readonly ValidationWarning[] }
  | {
      readonly status: 'unready';
      readonly hasUnconfigured: boolean;
      readonly issues: readonly ValidationIssue[];
    };

export type SourceSchemaReadinessMap = Readonly<Record<SourceId, SourceSchemaReadiness>>;

export interface SourceStageSnapshot {
  readonly graph: GraphLifecycleState;
  readonly sources: Readonly<Record<SourceId, SourceLifecycleState>>;
  readonly sourceSchemaReadiness: SourceSchemaReadinessMap;
}

export type DefaultPropertyNameConflictIssue = Extract<
  ValidationIssue,
  { readonly code: 'DEFAULT_PROPERTY_NAME_CONFLICT' }
>;

export type DefaultTagNameConflictIssue = Extract<
  ValidationIssue,
  { readonly code: 'DEFAULT_TAG_NAME_CONFLICT' }
>;

const INTERNAL_PROP_IDENT_SET = new Set<string>(
  Object.values(INTERNAL_PROPS).map((spec) => spec.ident),
);

const BUILTIN_CLASS_IDENT_SET = new Set<string>(Object.values(BUILTIN_CLASS_IDENTS));

export function resolveSharedTagTargetIdent(
  slot: PublicTagSlot,
  config: GraphSharedConfigV3,
): string {
  const target = config.bindings.tags[slot].target;
  return target.mode === 'existing'
    ? target.ident
    : (target.resolvedIdent ?? TAG_SPECS[slot].defaultIdent);
}

export function resolveEffectiveSourceTagIdent(
  config: GraphSharedConfigV3,
  sourceId: SourceId,
  slot: PublicTagSlot,
): string | null {
  const slotCfg = config.bindings.sourceTags[sourceId][slot];
  if (!slotCfg.enabled) {
    return null;
  }
  if (slotCfg.target.mode === 'shared') {
    if (!config.bindings.tags[slot].enabled) {
      return null;
    }
    return resolveSharedTagTargetIdent(slot, config);
  }
  if (slotCfg.target.mode === 'default') {
    return slotCfg.target.resolvedIdent ?? SOURCE_TAG_SPECS[sourceId][slot].defaultIdent;
  }
  return slotCfg.target.ident;
}

function findPendingDefaultTagConflictForSpec(
  slot: PublicTagSlot,
  spec: TagSpec,
  targetIdent: string,
  catalog: GraphSchemaCatalog,
): DefaultTagNameConflictIssue | null {
  if (catalog.tagsByIdent.has(targetIdent) || catalog.tagsByIdent.has(spec.defaultIdent)) {
    return null;
  }
  const desiredLower = spec.defaultName.trim().toLowerCase();
  let matched: { readonly entityId: number; readonly ident: string; readonly title: string } | null =
    null;
  for (const tag of catalog.tagsByIdent.values()) {
    if (tag.ident === targetIdent || tag.ident === spec.defaultIdent) {
      continue;
    }
    if (tag.builtIn === true || BUILTIN_CLASS_IDENT_SET.has(tag.ident)) {
      continue;
    }
    if (tag.title.trim().toLowerCase() !== desiredLower) {
      continue;
    }
    if (matched === null || tag.entityId < matched.entityId) {
      matched = { entityId: tag.entityId, ident: tag.ident, title: tag.title };
    }
  }
  if (matched === null) {
    return null;
  }
  return {
    code: 'DEFAULT_TAG_NAME_CONFLICT',
    slot,
    ident: targetIdent,
    displayName: spec.defaultName,
    conflictingIdent: matched.ident,
    conflictingTitle: matched.title,
  };
}

export function findPendingDefaultTagConflict(
  slot: PublicTagSlot,
  config: GraphSharedConfigV3,
  catalog: GraphSchemaCatalog,
): DefaultTagNameConflictIssue | null {
  const slotCfg = config.bindings.tags[slot];
  if (!slotCfg.enabled || slotCfg.target.mode !== 'default') {
    return null;
  }
  const spec = TAG_SPECS[slot];
  const targetIdent = slotCfg.target.resolvedIdent ?? spec.defaultIdent;
  return findPendingDefaultTagConflictForSpec(slot, spec, targetIdent, catalog);
}

export function findPendingDefaultSourceTagConflict(
  sourceId: SourceId,
  slot: PublicTagSlot,
  config: GraphSharedConfigV3,
  catalog: GraphSchemaCatalog,
): DefaultTagNameConflictIssue | null {
  const slotCfg = config.bindings.sourceTags[sourceId][slot];
  if (!slotCfg.enabled || slotCfg.target.mode !== 'default') {
    return null;
  }
  const spec = SOURCE_TAG_SPECS[sourceId][slot];
  const targetIdent = slotCfg.target.resolvedIdent ?? spec.defaultIdent;
  return findPendingDefaultTagConflictForSpec(slot, spec, targetIdent, catalog);
}

export function resolveDefaultPropTargetIdent(
  slot: PublicPropSlot,
  config: GraphSharedConfigV3,
  catalog: GraphSchemaCatalog,
): string {
  const slotCfg = config.bindings.props[slot];
  if (slotCfg.target.mode !== 'default') {
    return slotCfg.target.ident;
  }
  const { defaultKey, resolvedIdent } = slotCfg.target;
  if (resolvedIdent !== undefined && catalog.propertiesByIdent.has(resolvedIdent)) {
    return resolvedIdent;
  }
  for (const siblingSlot of PUBLIC_PROP_SLOTS) {
    if (siblingSlot === slot) {
      continue;
    }
    const siblingCfg = config.bindings.props[siblingSlot];
    if (
      siblingCfg.target.mode === 'default' &&
      siblingCfg.target.defaultKey === defaultKey &&
      siblingCfg.target.resolvedIdent !== undefined &&
      catalog.propertiesByIdent.has(siblingCfg.target.resolvedIdent)
    ) {
      return siblingCfg.target.resolvedIdent;
    }
  }
  return DEFAULT_PROP_TARGETS[defaultKey].ident;
}

export function findPendingDefaultPropertyConflict(
  slot: PublicPropSlot,
  config: GraphSharedConfigV3,
  catalog: GraphSchemaCatalog,
): DefaultPropertyNameConflictIssue | null {
  const slotCfg = config.bindings.props[slot];
  if (!slotCfg.enabled || slotCfg.target.mode !== 'default') {
    return null;
  }
  const spec = PROP_SPECS[slot];
  const defaultKey = slotCfg.target.defaultKey;
  const defaultTarget = DEFAULT_PROP_TARGETS[defaultKey];
  const targetIdent = resolveDefaultPropTargetIdent(slot, config, catalog);
  if (
    catalog.propertiesByIdent.has(targetIdent) ||
    catalog.propertiesByIdent.has(defaultTarget.ident)
  ) {
    return null;
  }
  const displayLower = defaultTarget.displayName.trim().toLowerCase();
  const keyLower = defaultTarget.key.trim().toLowerCase();
  let matched: {
    readonly entityId: number;
    readonly ident: string;
    readonly title: string;
    readonly type: string;
    readonly cardinality: 'one' | 'many';
    readonly compatible: boolean;
  } | null = null;
  for (const prop of catalog.propertiesByIdent.values()) {
    if (prop.ident === targetIdent || prop.ident === defaultTarget.ident) {
      continue;
    }
    if (prop.builtIn === true) {
      continue;
    }
    const titleLower = prop.title.trim().toLowerCase();
    if (titleLower !== displayLower && titleLower !== keyLower) {
      continue;
    }
    const compatible =
      !INTERNAL_PROP_IDENT_SET.has(prop.ident) &&
      prop.type === spec.type &&
      prop.cardinality === spec.cardinality;
    if (
      matched === null ||
      (compatible && !matched.compatible) ||
      (compatible === matched.compatible && prop.entityId < matched.entityId)
    ) {
      matched = {
        entityId: prop.entityId,
        ident: prop.ident,
        title: prop.title,
        type: prop.type,
        cardinality: prop.cardinality,
        compatible,
      };
    }
  }
  if (matched === null) {
    return null;
  }
  return {
    code: 'DEFAULT_PROPERTY_NAME_CONFLICT',
    slot,
    ident: targetIdent,
    displayName: defaultTarget.displayName,
    conflictingIdent: matched.ident,
    conflictingTitle: matched.title,
    compatible: matched.compatible,
    actualType: matched.type,
    actualCardinality: matched.cardinality,
    expectedType: spec.type,
    expectedCardinality: spec.cardinality,
  };
}

function buildSubclassesIndex(catalog: GraphSchemaCatalog): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const tag of catalog.tagsByIdent.values()) {
    for (const parentIdent of tag.extendsIdents) {
      let list = index.get(parentIdent);
      if (!list) {
        list = [];
        index.set(parentIdent, list);
      }
      list.push(tag.ident);
    }
  }
  return index;
}

function expandFromIndex(
  targetTagIdents: readonly string[],
  subclassesIndex: ReadonlyMap<string, readonly string[]>,
): ReadonlySet<string> {
  const expanded = new Set<string>();
  const queue: string[] = [];

  for (const ident of targetTagIdents) {
    if (!expanded.has(ident)) {
      expanded.add(ident);
      queue.push(ident);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (current === undefined) {
      continue;
    }
    const subclasses = subclassesIndex.get(current);
    if (!subclasses) {
      continue;
    }
    for (const sub of subclasses) {
      if (!expanded.has(sub)) {
        expanded.add(sub);
        queue.push(sub);
      }
    }
  }

  return expanded;
}

export function expandTagSubclasses(
  targetTagIdents: readonly string[],
  catalog: GraphSchemaCatalog,
): ReadonlySet<string> {
  if (targetTagIdents.length === 0) {
    return new Set<string>();
  }
  const subclassesIndex = buildSubclassesIndex(catalog);
  return expandFromIndex(targetTagIdents, subclassesIndex);
}

function getScopedPropSlots(scope: SchemaValidationScope): ReadonlySet<PublicPropSlot> {
  switch (scope.kind) {
    case 'all':
      return new Set(PUBLIC_PROP_SLOTS);
    case 'shared':
      return new Set(SHARED_PROP_SLOTS);
    case 'source_only':
      return new Set(getSourcePropSlots(scope.sourceId));
    case 'source_effective':
      return new Set([...SHARED_PROP_SLOTS, ...getSourcePropSlots(scope.sourceId)]);
  }
}

function getScopedNodePropSlots(scope: SchemaValidationScope): readonly NodePropSlot[] {
  switch (scope.kind) {
    case 'all':
      return NODE_PROP_SLOTS;
    case 'shared':
      return SHARED_NODE_PROP_SLOTS;
    case 'source_only':
      return getSourceNodePropSlots(scope.sourceId);
    case 'source_effective':
      return [...SHARED_NODE_PROP_SLOTS, ...getSourceNodePropSlots(scope.sourceId)];
  }
}

export function validateAndResolveConfig(
  config: GraphSharedConfigV3,
  catalog: GraphSchemaCatalog,
  opts: ValidateConfigOptions,
): ConfigValidationResult {
  const scope: SchemaValidationScope = opts.scope ?? { kind: 'all' };
  const includeShared = scope.kind !== 'source_only';
  const activePropSlots = getScopedPropSlots(scope);
  const activeNodePropSlots = getScopedNodePropSlots(scope);

  const issues: ValidationIssue[] = [];
  const warnings: ValidationWarning[] = [];

  if (
    includeShared &&
    (!isValidTitleReplacement(config.titleSanitization.slashReplacement) ||
      !isValidTitleReplacement(config.titleSanitization.hashReplacement))
  ) {
    issues.push({
      code: 'INVALID_TITLE_SANITIZATION',
      slot: 'titleSanitization',
      ident: 'titleSanitization',
    });
  }

  const resolvedTags = {} as Record<PublicTagSlot, ResolvedTagBinding>;

  const resolveTagInCatalog = (params: {
    readonly slot: PublicTagSlot;
    readonly ident: string;
    readonly mode: 'shared' | 'default' | 'existing';
    readonly allowPending?: {
      readonly defaultName: string;
      readonly findConflict: () => DefaultTagNameConflictIssue | null;
    };
  }): void => {
    const existingTag = catalog.tagsByIdent.get(params.ident);
    if (existingTag) {
      resolvedTags[params.slot] = {
        slot: params.slot,
        enabled: true,
        ident: existingTag.ident,
        mode: params.mode,
        existsInGraph: true,
        entityId: existingTag.entityId,
        uuid: existingTag.uuid,
        displayName: existingTag.title,
      };
      return;
    }
    if (params.allowPending) {
      const conflict = params.allowPending.findConflict();
      if (conflict !== null) {
        issues.push(conflict);
      }
      resolvedTags[params.slot] = {
        slot: params.slot,
        enabled: true,
        ident: params.ident,
        mode: params.mode,
        existsInGraph: false,
        entityId: null,
        uuid: null,
        displayName: params.allowPending.defaultName,
      };
      return;
    }
    issues.push({
      code: 'MISSING_TAG',
      slot: params.slot,
      ident: params.ident,
    });
  };

  if (scope.kind === 'source_only' || scope.kind === 'source_effective') {
    const sourceTagBindings = config.bindings.sourceTags[scope.sourceId];
    for (const slot of PUBLIC_TAG_SLOTS) {
      if (
        opts.ignoreUnconfiguredSlots &&
        isSourceTagSlotUnconfigured(config, scope.sourceId, slot)
      ) {
        resolvedTags[slot] = {
          slot,
          enabled: false,
        };
        continue;
      }
      const slotCfg = sourceTagBindings[slot];
      if (!slotCfg.enabled) {
        resolvedTags[slot] = {
          slot,
          enabled: false,
        };
        continue;
      }

      const target = slotCfg.target;
      if (target.mode === 'shared') {
        const sharedSlotCfg = config.bindings.tags[slot];
        const sharedIdent = resolveSharedTagTargetIdent(slot, config);
        if (!sharedSlotCfg.enabled) {
          issues.push({
            code: 'SHARED_TAG_DISABLED',
            slot,
            ident: sharedIdent,
          });
          continue;
        }
        resolveTagInCatalog({ slot, ident: sharedIdent, mode: 'shared' });
      } else if (target.mode === 'default') {
        const spec = SOURCE_TAG_SPECS[scope.sourceId][slot];
        const targetIdent = target.resolvedIdent ?? spec.defaultIdent;
        const allowPendingTag =
          opts.allowPendingDefaults &&
          (opts.allowedPendingDefaultTagSlots === undefined ||
            opts.allowedPendingDefaultTagSlots.has(slot));
        resolveTagInCatalog({
          slot,
          ident: targetIdent,
          mode: 'default',
          ...(allowPendingTag
            ? {
                allowPending: {
                  defaultName: spec.defaultName,
                  findConflict: () =>
                    findPendingDefaultSourceTagConflict(scope.sourceId, slot, config, catalog),
                },
              }
            : {}),
        });
      } else {
        resolveTagInCatalog({ slot, ident: target.ident, mode: 'existing' });
      }
    }
  } else {
    for (const slot of PUBLIC_TAG_SLOTS) {
      if (opts.ignoreUnconfiguredSlots && isSharedTagSlotUnconfigured(config, slot)) {
        resolvedTags[slot] = {
          slot,
          enabled: false,
        };
        continue;
      }
      const slotCfg = config.bindings.tags[slot];
      if (!slotCfg.enabled) {
        resolvedTags[slot] = {
          slot,
          enabled: false,
        };
        continue;
      }

      const spec = TAG_SPECS[slot];
      const target = slotCfg.target;
      const targetIdent = resolveSharedTagTargetIdent(slot, config);
      resolveTagInCatalog({
        slot,
        ident: targetIdent,
        mode: target.mode,
        ...(target.mode === 'default' && opts.allowPendingDefaults
          ? {
              allowPending: {
                defaultName: spec.defaultName,
                findConflict: () => findPendingDefaultTagConflict(slot, config, catalog),
              },
            }
          : {}),
      });
    }
  }

  const resolvedProps = {} as Record<PublicPropSlot, ResolvedPropBinding>;

  for (const slot of PUBLIC_PROP_SLOTS) {
    if (
      !activePropSlots.has(slot) ||
      (opts.ignoreUnconfiguredSlots && isPropSlotUnconfigured(config, slot))
    ) {
      resolvedProps[slot] = {
        slot,
        enabled: false,
      };
      continue;
    }

    const slotCfg = config.bindings.props[slot];
    if (!slotCfg.enabled) {
      resolvedProps[slot] = {
        slot,
        enabled: false,
      };
      continue;
    }

    const spec = PROP_SPECS[slot];
    const target = slotCfg.target;
    const defaultTarget =
      target.mode === 'default' ? DEFAULT_PROP_TARGETS[target.defaultKey] : null;

    if (defaultTarget !== null) {
      let defaultCompatible = true;
      if (defaultTarget.type !== spec.type) {
        issues.push({
          code: 'INCOMPATIBLE_PROPERTY_TYPE',
          slot,
          ident: defaultTarget.ident,
          actualType: defaultTarget.type,
          expectedType: spec.type,
        });
        defaultCompatible = false;
      }
      if (defaultTarget.cardinality !== spec.cardinality) {
        issues.push({
          code: 'INCOMPATIBLE_PROPERTY_CARDINALITY',
          slot,
          ident: defaultTarget.ident,
          actualCardinality: defaultTarget.cardinality,
          expectedCardinality: spec.cardinality,
        });
        defaultCompatible = false;
      }
      if (!defaultCompatible) {
        continue;
      }
    }

    const targetIdent =
      target.mode === 'existing'
        ? target.ident
        : resolveDefaultPropTargetIdent(slot, config, catalog);
    const existingProp = catalog.propertiesByIdent.get(targetIdent);
    const allowPendingProp =
      opts.allowPendingDefaults &&
      (opts.allowedPendingDefaultPropSlots === undefined ||
        opts.allowedPendingDefaultPropSlots.has(slot));

    if (existingProp) {
      if (existingProp.type !== spec.type) {
        issues.push({
          code: 'INCOMPATIBLE_PROPERTY_TYPE',
          slot,
          ident: existingProp.ident,
          actualType: existingProp.type,
          expectedType: spec.type,
        });
      }
      if (existingProp.cardinality !== spec.cardinality) {
        issues.push({
          code: 'INCOMPATIBLE_PROPERTY_CARDINALITY',
          slot,
          ident: existingProp.ident,
          actualCardinality: existingProp.cardinality,
          expectedCardinality: spec.cardinality,
        });
      }
      resolvedProps[slot] =
        target.mode === 'default'
          ? {
              slot,
              enabled: true,
              ident: existingProp.ident,
              mode: 'default',
              defaultKey: target.defaultKey,
              existsInGraph: true,
              entityId: existingProp.entityId,
              uuid: existingProp.uuid,
              displayName: existingProp.title,
              type: spec.type,
              cardinality: spec.cardinality,
            }
          : {
              slot,
              enabled: true,
              ident: existingProp.ident,
              mode: 'existing',
              existsInGraph: true,
              entityId: existingProp.entityId,
              uuid: existingProp.uuid,
              displayName: existingProp.title,
              type: spec.type,
              cardinality: spec.cardinality,
            };
    } else if (target.mode === 'default' && allowPendingProp && defaultTarget !== null) {
      const propConflict = findPendingDefaultPropertyConflict(slot, config, catalog);
      if (propConflict !== null) {
        issues.push(propConflict);
      }
      resolvedProps[slot] = {
        slot,
        enabled: true,
        ident: targetIdent,
        mode: 'default',
        defaultKey: target.defaultKey,
        existsInGraph: false,
        entityId: null,
        uuid: null,
        displayName: defaultTarget.displayName,
        type: spec.type,
        cardinality: spec.cardinality,
      };
    } else {
      issues.push({
        code: 'MISSING_PROPERTY',
        slot,
        ident: targetIdent,
      });
    }
  }

  const nodeBindings: Partial<Record<NodePropSlot, ResolvedNodeBinding>> = {};
  let subclassesIndex: Map<string, string[]> | null = null;

  for (const slot of activeNodePropSlots) {
    const resolvedProp = resolvedProps[slot];
    if (!resolvedProp || !resolvedProp.enabled) {
      continue;
    }

    const existingProp = catalog.propertiesByIdent.get(resolvedProp.ident);
    const allowedBusinessTagIdents: string[] = [];
    if (existingProp) {
      const seen = new Set<string>();
      for (const classIdent of existingProp.classes) {
        if (classIdent === BUILTIN_CLASS_IDENTS.page || seen.has(classIdent)) {
          continue;
        }
        seen.add(classIdent);
        allowedBusinessTagIdents.push(classIdent);
      }
    }

    let defaultNewTagIdent: string | null = null;
    if (allowedBusinessTagIdents.length === 1) {
      defaultNewTagIdent = allowedBusinessTagIdents[0] ?? null;
    } else if (allowedBusinessTagIdents.length >= 2) {
      const configuredDefault = config.bindings.multiClassDefaultTagIdents[slot];
      if (!configuredDefault) {
        if (opts.allowMultiClassFallback) {
          const fallbackTagIdent = allowedBusinessTagIdents[0] ?? null;
          defaultNewTagIdent = fallbackTagIdent;
          if (fallbackTagIdent !== null) {
            warnings.push({
              code: 'MULTI_CLASS_DEFAULT_FALLBACK',
              slot,
              propIdent: resolvedProp.ident,
              fallbackTagIdent,
            });
          }
        } else {
          issues.push({
            code: 'MISSING_MULTI_CLASS_DEFAULT',
            slot,
            ident: resolvedProp.ident,
          });
        }
      } else if (!allowedBusinessTagIdents.includes(configuredDefault)) {
        if (opts.allowMultiClassFallback) {
          const fallbackTagIdent = allowedBusinessTagIdents[0] ?? null;
          defaultNewTagIdent = fallbackTagIdent;
          if (fallbackTagIdent !== null) {
            warnings.push({
              code: 'INVALID_MULTI_CLASS_DEFAULT_FALLBACK',
              slot,
              configuredDefault,
              fallbackTagIdent,
            });
          }
        } else {
          issues.push({
            code: 'INVALID_MULTI_CLASS_DEFAULT',
            slot,
            ident: resolvedProp.ident,
            configuredDefault,
            allowedClasses: [...allowedBusinessTagIdents],
          });
        }
      } else {
        defaultNewTagIdent = configuredDefault;
      }
    }

    let effectiveAllowedTagIdents: ReadonlySet<string>;
    if (allowedBusinessTagIdents.length === 0) {
      effectiveAllowedTagIdents = new Set<string>();
    } else {
      if (subclassesIndex === null) {
        subclassesIndex = buildSubclassesIndex(catalog);
      }
      effectiveAllowedTagIdents = expandFromIndex(allowedBusinessTagIdents, subclassesIndex);
    }

    nodeBindings[slot] = {
      slot,
      propIdent: resolvedProp.ident,
      allowedBusinessTagIdents,
      effectiveAllowedTagIdents,
      defaultNewTagIdent,
    };
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    resolved: {
      tags: resolvedTags,
      props: resolvedProps,
      nodeBindings,
    },
    warnings,
  };
}

export function evaluateSharedSchemaReadiness(
  config: GraphSharedConfigV3,
  catalog: GraphSchemaCatalog,
): SharedSchemaReadiness {
  const hasUnconfigured = hasUnconfiguredSharedSlots(config);
  const result = validateAndResolveConfig(config, catalog, {
    scope: { kind: 'shared' },
    allowPendingDefaults: false,
    allowMultiClassFallback: true,
    ignoreUnconfiguredSlots: true,
  });
  const issues = result.ok ? [] : result.issues;
  return {
    ready: !hasUnconfigured && issues.length === 0,
    hasUnconfigured,
    issues,
  };
}

export function evaluateSourceSchemaReadiness(
  sourceId: SourceId,
  config: GraphSharedConfigV3 | null,
  catalog: GraphSchemaCatalog | null,
): SourceSchemaReadiness {
  if (config === null || catalog === null) {
    return { status: 'unknown' };
  }
  const hasUnconfigured = hasUnconfiguredSourceSlots(config, sourceId);
  const result = validateAndResolveConfig(config, catalog, {
    scope: { kind: 'source_only', sourceId },
    allowPendingDefaults: false,
    allowMultiClassFallback: true,
    ignoreUnconfiguredSlots: true,
  });
  const issues = result.ok ? [] : result.issues;
  if (!hasUnconfigured && result.ok) {
    return { status: 'ready', warnings: result.warnings };
  }
  return { status: 'unready', hasUnconfigured, issues };
}

export function deriveSourceStage(
  snapshot: SourceStageSnapshot,
  sourceId: SourceId,
): SourceStage {
  if (snapshot.sourceSchemaReadiness[sourceId].status !== 'ready') {
    return 'uninitialized';
  }
  if (
    snapshot.graph.status === 'ready' &&
    snapshot.sources[sourceId].status !== 'disconnected'
  ) {
    return 'active';
  }
  return 'disabled';
}
