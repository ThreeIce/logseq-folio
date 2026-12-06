import {
  BUILTIN_CLASS_IDENTS,
  NODE_PROP_SLOTS,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  TAG_SPECS,
  isPropSpecActive,
} from '../domain/schema-specs';
import type {
  GraphSchemaCatalog,
  NodePropSlot,
  PublicPropSlot,
  PublicTagSlot,
  ResolvedBindings,
  ResolvedNodeBinding,
  ResolvedPropBinding,
  ResolvedTagBinding,
} from '../domain/types';
import { isValidTitleReplacement, type GraphSharedConfigV1 } from './graph-config';

export type ValidationIssueCode =
  | 'MISSING_TAG'
  | 'MISSING_PROPERTY'
  | 'INCOMPATIBLE_PROPERTY_TYPE'
  | 'INCOMPATIBLE_PROPERTY_CARDINALITY'
  | 'TAG_EXTENDS_CYCLE'
  | 'MISSING_MULTI_CLASS_DEFAULT'
  | 'INVALID_MULTI_CLASS_DEFAULT'
  | 'INVALID_TITLE_SANITIZATION';

export interface ValidationIssue {
  readonly code: ValidationIssueCode;
  readonly slot: PublicTagSlot | PublicPropSlot | 'titleSanitization';
  readonly ident: string;
  readonly message: string;
}

export type ConfigValidationResult =
  | { readonly ok: true; readonly resolved: ResolvedBindings; readonly warnings: readonly string[] }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] };

export interface ValidateConfigOptions {
  readonly allowPendingDefaults: boolean;
  readonly allowMultiClassFallback?: boolean;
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

function detectTagExtendsCycles(
  resolvedTagIdents: Readonly<Record<PublicTagSlot, string>>,
  catalog: GraphSchemaCatalog,
  issues: ValidationIssue[],
): void {
  const extraParents = new Map<string, Set<string>>();
  const cycleReportedSlots = new Set<PublicTagSlot>();

  for (const slot of PUBLIC_TAG_SLOTS) {
    const spec = TAG_SPECS[slot];
    if (spec.extendsSlot === null) {
      continue;
    }
    const childIdent = resolvedTagIdents[slot];
    const parentIdent = resolvedTagIdents[spec.extendsSlot];

    if (childIdent === parentIdent) {
      issues.push({
        code: 'TAG_EXTENDS_CYCLE',
        slot,
        ident: childIdent,
        message: `Tag slot "${slot}" cannot bind to the same tag "${childIdent}" as its parent slot "${spec.extendsSlot}"`,
      });
      cycleReportedSlots.add(slot);
      continue;
    }

    let parents = extraParents.get(childIdent);
    if (!parents) {
      parents = new Set<string>();
      extraParents.set(childIdent, parents);
    }
    parents.add(parentIdent);
  }

  const getParents = (ident: string): readonly string[] => {
    const catalogParents = catalog.tagsByIdent.get(ident)?.extendsIdents ?? [];
    const added = extraParents.get(ident);
    if (!added || added.size === 0) {
      return catalogParents;
    }
    if (catalogParents.length === 0) {
      return Array.from(added);
    }
    const merged = new Set<string>(catalogParents);
    for (const p of added) {
      merged.add(p);
    }
    return Array.from(merged);
  };

  const hasCycleFrom = (startIdent: string): boolean => {
    const state = new Map<string, 1 | 2>();
    const dfs = (node: string): boolean => {
      const current = state.get(node);
      if (current === 1) {
        return true;
      }
      if (current === 2) {
        return false;
      }
      state.set(node, 1);
      for (const parent of getParents(node)) {
        if (dfs(parent)) {
          return true;
        }
      }
      state.set(node, 2);
      return false;
    };
    return dfs(startIdent);
  };

  for (const slot of PUBLIC_TAG_SLOTS) {
    if (cycleReportedSlots.has(slot)) {
      continue;
    }
    const ident = resolvedTagIdents[slot];
    if (hasCycleFrom(ident)) {
      issues.push({
        code: 'TAG_EXTENDS_CYCLE',
        slot,
        ident,
        message: `Tag inheritance cycle detected involving slot "${slot}" (${ident})`,
      });
    }
  }
}

export function validateAndResolveConfig(
  config: GraphSharedConfigV1,
  catalog: GraphSchemaCatalog,
  opts: ValidateConfigOptions,
): ConfigValidationResult {
  const issues: ValidationIssue[] = [];
  const warnings: string[] = [];

  if (
    !isValidTitleReplacement(config.titleSanitization.slashReplacement) ||
    !isValidTitleReplacement(config.titleSanitization.hashReplacement)
  ) {
    issues.push({
      code: 'INVALID_TITLE_SANITIZATION',
      slot: 'titleSanitization',
      ident: 'titleSanitization',
      message: '页面标题替代符不能包含 /、#、[、] 或换行符',
    });
  }

  const resolvedTags = {} as Record<PublicTagSlot, ResolvedTagBinding>;
  const resolvedTagIdents = {} as Record<PublicTagSlot, string>;

  for (const slot of PUBLIC_TAG_SLOTS) {
    const spec = TAG_SPECS[slot];
    const binding = config.bindings.tags[slot];
    const targetIdent =
      binding.mode === 'existing' ? binding.ident : (binding.resolvedIdent ?? spec.defaultIdent);
    resolvedTagIdents[slot] = targetIdent;

    const existingTag = catalog.tagsByIdent.get(targetIdent);
    if (existingTag) {
      resolvedTags[slot] = {
        slot,
        ident: existingTag.ident,
        mode: binding.mode,
        existsInGraph: true,
        entityId: existingTag.entityId,
        uuid: existingTag.uuid,
        displayName: existingTag.title,
        extendsSlot: spec.extendsSlot,
      };
    } else if (binding.mode === 'default' && opts.allowPendingDefaults) {
      resolvedTags[slot] = {
        slot,
        ident: targetIdent,
        mode: 'default',
        existsInGraph: false,
        entityId: null,
        uuid: null,
        displayName: spec.defaultName,
        extendsSlot: spec.extendsSlot,
      };
    } else {
      issues.push({
        code: 'MISSING_TAG',
        slot,
        ident: targetIdent,
        message: `Bound tag "${targetIdent}" for slot "${slot}" does not exist in graph`,
      });
    }
  }

  detectTagExtendsCycles(resolvedTagIdents, catalog, issues);

  const resolvedProps = {} as Record<PublicPropSlot, ResolvedPropBinding>;

  for (const slot of PUBLIC_PROP_SLOTS) {
    const spec = PROP_SPECS[slot];
    const active = isPropSpecActive(spec, config.features);
    const binding = config.bindings.props[slot];
    const targetIdent =
      binding.mode === 'existing' ? binding.ident : (binding.resolvedIdent ?? spec.defaultIdent);
    const existingProp = catalog.propertiesByIdent.get(targetIdent);

    if (!active) {
      resolvedProps[slot] = {
        slot,
        ident: targetIdent,
        mode: binding.mode,
        active: false,
        existsInGraph: Boolean(existingProp),
        entityId: existingProp?.entityId ?? null,
        uuid: existingProp?.uuid ?? null,
        displayName: existingProp?.title ?? spec.defaultDisplayName,
        type: spec.type,
        cardinality: spec.cardinality,
      };
      continue;
    }

    if (existingProp) {
      if (existingProp.type !== spec.type) {
        issues.push({
          code: 'INCOMPATIBLE_PROPERTY_TYPE',
          slot,
          ident: existingProp.ident,
          message: `Property "${existingProp.ident}" for slot "${slot}" has type "${existingProp.type}", expected "${spec.type}"`,
        });
      }
      if (existingProp.cardinality !== spec.cardinality) {
        issues.push({
          code: 'INCOMPATIBLE_PROPERTY_CARDINALITY',
          slot,
          ident: existingProp.ident,
          message: `Property "${existingProp.ident}" for slot "${slot}" has cardinality "${existingProp.cardinality}", expected "${spec.cardinality}"`,
        });
      }
      resolvedProps[slot] = {
        slot,
        ident: existingProp.ident,
        mode: binding.mode,
        active: true,
        existsInGraph: true,
        entityId: existingProp.entityId,
        uuid: existingProp.uuid,
        displayName: existingProp.title,
        type: spec.type,
        cardinality: spec.cardinality,
      };
    } else if (binding.mode === 'default' && opts.allowPendingDefaults) {
      resolvedProps[slot] = {
        slot,
        ident: targetIdent,
        mode: 'default',
        active: true,
        existsInGraph: false,
        entityId: null,
        uuid: null,
        displayName: spec.defaultDisplayName,
        type: spec.type,
        cardinality: spec.cardinality,
      };
    } else {
      issues.push({
        code: 'MISSING_PROPERTY',
        slot,
        ident: targetIdent,
        message: `Bound property "${targetIdent}" for slot "${slot}" does not exist in graph`,
      });
    }
  }

  const nodeBindings: Partial<Record<NodePropSlot, ResolvedNodeBinding>> = {};
  let subclassesIndex: Map<string, string[]> | null = null;

  for (const slot of NODE_PROP_SLOTS) {
    const resolvedProp = resolvedProps[slot];
    if (!resolvedProp || !resolvedProp.active) {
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
          defaultNewTagIdent = allowedBusinessTagIdents[0] ?? null;
          warnings.push(
            `Node property "${resolvedProp.ident}" for slot "${slot}" has multiple allowed classes; falling back to "${defaultNewTagIdent}" until a default tag is selected in settings`,
          );
        } else {
          issues.push({
            code: 'MISSING_MULTI_CLASS_DEFAULT',
            slot,
            ident: resolvedProp.ident,
            message: `Node property "${resolvedProp.ident}" for slot "${slot}" restricts multiple tags and requires a default tag selection`,
          });
        }
      } else if (!allowedBusinessTagIdents.includes(configuredDefault)) {
        if (opts.allowMultiClassFallback) {
          defaultNewTagIdent = allowedBusinessTagIdents[0] ?? null;
          warnings.push(
            `Configured default tag "${configuredDefault}" for slot "${slot}" is no longer allowed; falling back to "${defaultNewTagIdent}"`,
          );
        } else {
          issues.push({
            code: 'INVALID_MULTI_CLASS_DEFAULT',
            slot,
            ident: resolvedProp.ident,
            message: `Configured default tag "${configuredDefault}" for slot "${slot}" is not in allowed classes [${allowedBusinessTagIdents.join(', ')}]`,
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
