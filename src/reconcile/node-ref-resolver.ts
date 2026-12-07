import {
  DEFAULT_TITLE_SANITIZATION,
  type TitleSanitizationConfig,
} from '../config/graph-config';
import type {
  EntityRef,
  GraphSnapshot,
  MutationOp,
  ResolvedNodeBinding,
  SnapshotPageCandidate,
} from '../domain/types';
import { escapeNodePageTitle } from './title-resolver';

export type CreateNodePageOp = Extract<MutationOp, { kind: 'create-node-page' }>;

export interface PlannedNodePageEntry {
  readonly tempId: string;
  readonly title: string;
  readonly tagIdent: string | null;
}

export interface NodePageBatchState {
  readonly plannedByKey: Map<string, PlannedNodePageEntry>;
  nextTempSeq: number;
}

export interface NodeRefResolutionResult {
  readonly refs: readonly EntityRef[];
  readonly createOps: readonly CreateNodePageOp[];
}

export function createNodePageBatchState(): NodePageBatchState {
  return {
    plannedByKey: new Map<string, PlannedNodePageEntry>(),
    nextTempSeq: 0,
  };
}

function makeBatchKey(lowerTitle: string, tagIdent: string | null): string {
  return `${lowerTitle}::${tagIdent ?? ''}`;
}

function collapseWhitespace(raw: string): string {
  return raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function sortByEntityIdAsc(candidates: readonly SnapshotPageCandidate[]): SnapshotPageCandidate[] {
  if (candidates.length <= 1) {
    return [...candidates];
  }
  return [...candidates].sort((a, b) => a.entityId - b.entityId);
}

function collectCandidates(
  map: ReadonlyMap<string, readonly SnapshotPageCandidate[]>,
  keys: readonly string[],
): SnapshotPageCandidate[] {
  const seen = new Set<number>();
  const collected: SnapshotPageCandidate[] = [];
  for (const key of keys) {
    const list = map.get(key);
    if (!list) {
      continue;
    }
    for (const candidate of list) {
      if (seen.has(candidate.entityId)) {
        continue;
      }
      seen.add(candidate.entityId);
      collected.push(candidate);
    }
  }
  return sortByEntityIdAsc(collected);
}

function matchesAllowedTags(
  candidate: SnapshotPageCandidate,
  effectiveAllowedTagIdents: ReadonlySet<string>,
): boolean {
  for (const tagIdent of candidate.effectiveTagIdents) {
    if (effectiveAllowedTagIdents.has(tagIdent)) {
      return true;
    }
  }
  return false;
}

function refKey(ref: EntityRef): string {
  return ref.kind === 'existing' ? `e:${ref.entityId}` : `t:${ref.tempId}`;
}

export function resolveNodeRefs(
  names: readonly string[],
  nodeBinding: ResolvedNodeBinding,
  snapshot: GraphSnapshot,
  batchState: NodePageBatchState,
  sanitization: TitleSanitizationConfig = DEFAULT_TITLE_SANITIZATION,
): NodeRefResolutionResult {
  const refs: EntityRef[] = [];
  const createOps: CreateNodePageOp[] = [];
  const seenRefKeys = new Set<string>();
  const seenCreateTempIds = new Set<string>();
  const seenInputKeys = new Set<string>();

  const hasTagConstraint = nodeBinding.allowedBusinessTagIdents.length > 0;

  for (const rawName of names) {
    const escaped = escapeNodePageTitle(rawName, sanitization);
    if (escaped.length === 0) {
      continue;
    }
    const escapedLower = escaped.toLowerCase();
    const rawCollapsedLower = collapseWhitespace(rawName).toLowerCase();
    if (seenInputKeys.has(escapedLower)) {
      continue;
    }
    seenInputKeys.add(escapedLower);

    const lookupKeys =
      rawCollapsedLower === escapedLower ? [escapedLower] : [escapedLower, rawCollapsedLower];
    const titleMatches = collectCandidates(snapshot.pagesByLowerTitle, lookupKeys);
    const aliasMatches = collectCandidates(snapshot.pagesByLowerAlias, lookupKeys);

    let resolvedRef: EntityRef | null = null;

    if (hasTagConstraint) {
      const constrainedTitleMatch = titleMatches.find((c) =>
        matchesAllowedTags(c, nodeBinding.effectiveAllowedTagIdents),
      );
      if (constrainedTitleMatch) {
        resolvedRef = {
          kind: 'existing',
          entityId: constrainedTitleMatch.entityId,
          uuid: constrainedTitleMatch.uuid,
        };
      } else {
        const constrainedAliasMatch = aliasMatches.find((c) =>
          matchesAllowedTags(c, nodeBinding.effectiveAllowedTagIdents),
        );
        if (constrainedAliasMatch) {
          resolvedRef = {
            kind: 'existing',
            entityId: constrainedAliasMatch.entityId,
            uuid: constrainedAliasMatch.uuid,
          };
        } else if (titleMatches.length > 0) {
          const exactTitlePage = titleMatches[0]!;
          resolvedRef = {
            kind: 'existing',
            entityId: exactTitlePage.entityId,
            uuid: exactTitlePage.uuid,
          };
        }
      }
    } else if (titleMatches.length > 0) {
      const firstTitle = titleMatches[0]!;
      resolvedRef = {
        kind: 'existing',
        entityId: firstTitle.entityId,
        uuid: firstTitle.uuid,
      };
    } else if (aliasMatches.length > 0) {
      const firstAlias = aliasMatches[0]!;
      resolvedRef = {
        kind: 'existing',
        entityId: firstAlias.entityId,
        uuid: firstAlias.uuid,
      };
    }

    if (resolvedRef === null) {
      const targetTagIdent = hasTagConstraint ? nodeBinding.defaultNewTagIdent : null;
      const batchKey = makeBatchKey(escapedLower, targetTagIdent);
      let planned = batchState.plannedByKey.get(batchKey);
      if (!planned) {
        batchState.nextTempSeq += 1;
        const tempId = `node-page:${batchState.nextTempSeq}`;
        planned = {
          tempId,
          title: escaped,
          tagIdent: targetTagIdent,
        };
        batchState.plannedByKey.set(batchKey, planned);
      }
      if (!seenCreateTempIds.has(planned.tempId)) {
        seenCreateTempIds.add(planned.tempId);
        createOps.push({
          kind: 'create-node-page',
          tempId: planned.tempId,
          title: planned.title,
          tagIdent: planned.tagIdent,
        });
      }
      resolvedRef = { kind: 'temp', tempId: planned.tempId };
    }

    const key = refKey(resolvedRef);
    if (!seenRefKeys.has(key)) {
      seenRefKeys.add(key);
      refs.push(resolvedRef);
    }
  }

  return { refs, createOps };
}
