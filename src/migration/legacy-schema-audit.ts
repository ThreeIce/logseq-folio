import type { GraphSharedConfigV3 } from '../config/graph-config';
import { NODE_PROP_SLOTS } from '../domain/schema-specs';
import type { GraphSchemaCatalog, PublicPropSlot, PublicTagSlot } from '../domain/types';
import {
  collectProtectedLegacySchema,
  isLegacyZoteroPropIdent,
  isLegacyZoteroTagIdent,
  normalizeLegacySchemaIdent,
} from './protected-legacy-schema';

export type LegacySchemaItemKind = 'property' | 'tag';

export interface LegacySchemaEntityInfo {
  readonly entityId: number;
  readonly uuid: string;
  readonly ident: string;
  readonly shortSuffix: string;
  readonly title: string;
  readonly kind: LegacySchemaItemKind;
}

export type LegacyRawReferenceOriginKind = 'ref_attr' | 'prop_usage';

export interface LegacyRawReferenceEdge {
  readonly targetEntityId: number;
  readonly sourceEntityId: number;
  readonly sourceUuid: string;
  readonly sourceTitle: string;
  readonly sourcePageTitle: string | null;
  readonly attrIdent: string;
  readonly originKind: LegacyRawReferenceOriginKind;
}

export interface LegacySchemaInUseItem extends LegacySchemaEntityInfo {
  readonly refCount: number;
}

export interface LegacySchemaProtectedItem extends LegacySchemaEntityInfo {
  readonly boundSlots: readonly (PublicPropSlot | PublicTagSlot)[];
}

export interface LegacySchemaAuditResult {
  readonly scannedAt: string;
  readonly safeToDelete: readonly LegacySchemaEntityInfo[];
  readonly inUse: readonly LegacySchemaInUseItem[];
  readonly protectedItems: readonly LegacySchemaProtectedItem[];
}

export type LegacySchemaCleanupMode = 'unused_only' | 'force_all_unprotected';

export interface LegacySchemaCleanupFailure {
  readonly entityId: number;
  readonly ident: string;
  readonly shortSuffix: string;
  readonly title: string;
  readonly kind: LegacySchemaItemKind;
  readonly reason: string;
}

export interface LegacySchemaCleanupReport {
  readonly runId: string;
  readonly mode: LegacySchemaCleanupMode;
  readonly status: 'success' | 'partial_failure' | 'failed';
  readonly finishedAt: string;
  readonly deletedCount: number;
  readonly skippedInUseCount: number;
  readonly preservedProtectedCount: number;
  readonly failures: readonly LegacySchemaCleanupFailure[];
}

export interface LegacySchemaCleanupSessionState {
  readonly status: 'idle' | 'auditing' | 'running';
  readonly lastReport: LegacySchemaCleanupReport | null;
}

export interface AuditLegacySchemaReferencesParams {
  readonly schema: GraphSchemaCatalog;
  readonly config: GraphSharedConfigV3;
  readonly rawEdges: readonly LegacyRawReferenceEdge[];
  readonly scannedAt: string;
}

const SYSTEM_IGNORED_REF_ATTRS = new Set<string>([
  ':logseq.property/view-for',
  ':logseq.property/created-from-property',
]);

export function createInitialLegacySchemaCleanupSessionState(): LegacySchemaCleanupSessionState {
  return {
    status: 'idle',
    lastReport: null,
  };
}

export function extractLegacyShortSuffix(ident: string): string {
  const normalized = normalizeLegacySchemaIdent(ident);
  const slashIndex = normalized.lastIndexOf('/');
  return slashIndex >= 0 ? normalized.slice(slashIndex) : normalized;
}

export function compareLegacySchemaItems(
  a: LegacySchemaEntityInfo,
  b: LegacySchemaEntityInfo,
): number {
  if (a.kind !== b.kind) {
    return a.kind === 'tag' ? -1 : 1;
  }
  const titleCmp = a.title.toLowerCase().localeCompare(b.title.toLowerCase());
  if (titleCmp !== 0) {
    return titleCmp;
  }
  const identCmp = a.ident.localeCompare(b.ident);
  if (identCmp !== 0) {
    return identCmp;
  }
  return a.entityId - b.entityId;
}

export function collectLegacySchemaEntities(
  schema: GraphSchemaCatalog,
): readonly LegacySchemaEntityInfo[] {
  const byEntityId = new Map<number, LegacySchemaEntityInfo>();

  for (const tag of schema.tagsByIdent.values()) {
    const ident = normalizeLegacySchemaIdent(tag.ident);
    if (!isLegacyZoteroTagIdent(ident) || !Number.isInteger(tag.entityId) || tag.entityId <= 0) {
      continue;
    }
    if (byEntityId.has(tag.entityId)) {
      continue;
    }
    const shortSuffix = extractLegacyShortSuffix(ident);
    const title = tag.title.trim().length > 0 ? tag.title : shortSuffix.replace(/^\//, '');
    byEntityId.set(tag.entityId, {
      entityId: tag.entityId,
      uuid: tag.uuid,
      ident,
      shortSuffix,
      title,
      kind: 'tag',
    });
  }

  for (const prop of schema.propertiesByIdent.values()) {
    const ident = normalizeLegacySchemaIdent(prop.ident);
    if (!isLegacyZoteroPropIdent(ident) || !Number.isInteger(prop.entityId) || prop.entityId <= 0) {
      continue;
    }
    if (byEntityId.has(prop.entityId)) {
      continue;
    }
    const shortSuffix = extractLegacyShortSuffix(ident);
    const title = prop.title.trim().length > 0 ? prop.title : shortSuffix.replace(/^\//, '');
    byEntityId.set(prop.entityId, {
      entityId: prop.entityId,
      uuid: prop.uuid,
      ident,
      shortSuffix,
      title,
      kind: 'property',
    });
  }

  return Array.from(byEntityId.values()).sort(compareLegacySchemaItems);
}

const SYSTEM_VIEWS_PAGE_TITLE = '$$$views';

export function isIgnoredLegacyReferenceEdge(edge: LegacyRawReferenceEdge): boolean {
  if (edge.sourceEntityId === edge.targetEntityId) {
    return true;
  }
  if (
    edge.sourcePageTitle === SYSTEM_VIEWS_PAGE_TITLE ||
    edge.sourceTitle === SYSTEM_VIEWS_PAGE_TITLE
  ) {
    return true;
  }
  return SYSTEM_IGNORED_REF_ATTRS.has(normalizeLegacySchemaIdent(edge.attrIdent));
}

interface NormalizedEdge {
  readonly targetEntityId: number;
  readonly sourceEntityId: number | null;
  readonly sourceKey: string;
}

export function auditLegacySchemaReferences(
  params: AuditLegacySchemaReferencesParams,
): LegacySchemaAuditResult {
  const allLegacyEntities = collectLegacySchemaEntities(params.schema);
  const protectedSet = collectProtectedLegacySchema(params.config);

  const protectedItems: LegacySchemaProtectedItem[] = [];
  const candidateById = new Map<number, LegacySchemaEntityInfo>();
  const candidateTagByIdent = new Map<string, LegacySchemaEntityInfo>();

  for (const entity of allLegacyEntities) {
    if (entity.kind === 'tag' && protectedSet.tagIdents.has(entity.ident)) {
      protectedItems.push({
        ...entity,
        boundSlots: [...(protectedSet.tagSlotsByIdent.get(entity.ident) ?? [])],
      });
      continue;
    }
    if (entity.kind === 'property' && protectedSet.propIdents.has(entity.ident)) {
      protectedItems.push({
        ...entity,
        boundSlots: [...(protectedSet.propSlotsByIdent.get(entity.ident) ?? [])],
      });
      continue;
    }
    candidateById.set(entity.entityId, entity);
    if (entity.kind === 'tag') {
      candidateTagByIdent.set(entity.ident, entity);
    }
  }

  const incomingByTarget = new Map<number, NormalizedEdge[]>();
  const internalEdgesBySource = new Map<number, number[]>();

  const pushEdge = (edge: NormalizedEdge): void => {
    const incoming = incomingByTarget.get(edge.targetEntityId);
    if (incoming) {
      incoming.push(edge);
    } else {
      incomingByTarget.set(edge.targetEntityId, [edge]);
    }
    if (edge.sourceEntityId !== null && candidateById.has(edge.sourceEntityId)) {
      const targets = internalEdgesBySource.get(edge.sourceEntityId);
      if (targets) {
        targets.push(edge.targetEntityId);
      } else {
        internalEdgesBySource.set(edge.sourceEntityId, [edge.targetEntityId]);
      }
    }
  };

  for (const rawEdge of params.rawEdges) {
    if (!candidateById.has(rawEdge.targetEntityId)) {
      continue;
    }
    if (isIgnoredLegacyReferenceEdge(rawEdge)) {
      continue;
    }
    pushEdge({
      targetEntityId: rawEdge.targetEntityId,
      sourceEntityId: rawEdge.sourceEntityId,
      sourceKey: `eid:${rawEdge.sourceEntityId}`,
    });
  }

  const multiClassDefaults = params.config.bindings.multiClassDefaultTagIdents;
  for (const slot of NODE_PROP_SLOTS) {
    const rawTagIdent = multiClassDefaults[slot];
    if (typeof rawTagIdent !== 'string' || rawTagIdent.trim().length === 0) {
      continue;
    }
    const normalizedTagIdent = normalizeLegacySchemaIdent(rawTagIdent);
    const candidateTag = candidateTagByIdent.get(normalizedTagIdent);
    if (!candidateTag) {
      continue;
    }
    pushEdge({
      targetEntityId: candidateTag.entityId,
      sourceEntityId: null,
      sourceKey: `config:multiClassDefaultTagIdents:${slot}`,
    });
  }

  const inUseSet = new Set<number>();
  const queue: number[] = [];

  for (const [targetEntityId, edges] of incomingByTarget.entries()) {
    const hasExternalSource = edges.some(
      (edge) => edge.sourceEntityId === null || !candidateById.has(edge.sourceEntityId),
    );
    if (hasExternalSource && !inUseSet.has(targetEntityId)) {
      inUseSet.add(targetEntityId);
      queue.push(targetEntityId);
    }
  }

  while (queue.length > 0) {
    const sourceId = queue.shift()!;
    const targets = internalEdgesBySource.get(sourceId);
    if (!targets) {
      continue;
    }
    for (const targetId of targets) {
      if (!inUseSet.has(targetId)) {
        inUseSet.add(targetId);
        queue.push(targetId);
      }
    }
  }

  const safeToDelete: LegacySchemaEntityInfo[] = [];
  const inUse: LegacySchemaInUseItem[] = [];

  for (const entity of candidateById.values()) {
    if (!inUseSet.has(entity.entityId)) {
      safeToDelete.push(entity);
      continue;
    }
    const edges = incomingByTarget.get(entity.entityId) ?? [];
    const distinctActiveSources = new Set<string>();
    for (const edge of edges) {
      const isExternal = edge.sourceEntityId === null || !candidateById.has(edge.sourceEntityId);
      const isInUseCandidate = edge.sourceEntityId !== null && inUseSet.has(edge.sourceEntityId);
      if (isExternal || isInUseCandidate) {
        distinctActiveSources.add(edge.sourceKey);
      }
    }
    inUse.push({
      ...entity,
      refCount: Math.max(1, distinctActiveSources.size),
    });
  }

  safeToDelete.sort(compareLegacySchemaItems);
  inUse.sort(compareLegacySchemaItems);
  protectedItems.sort(compareLegacySchemaItems);

  return {
    scannedAt: params.scannedAt,
    safeToDelete,
    inUse,
    protectedItems,
  };
}
