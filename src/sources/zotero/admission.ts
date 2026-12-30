import type { ZoteroAdmissionRules } from '../../config/graph-config';
import type { RemoteDocBundle } from '../../domain/types';

export interface EvaluateZoteroSyncScopeParams {
  readonly bundle: RemoteDocBundle;
  readonly rules: ZoteroAdmissionRules;
  readonly isAnchored?: boolean;
  readonly localHasHighlights?: boolean;
  readonly rawCollectionKeys?: readonly string[];
  readonly expandedSyncCollectionKeys?: ReadonlySet<string>;
  readonly syncTagSet?: ReadonlySet<string>;
}

export function buildSyncTagSet(syncTags: readonly string[]): ReadonlySet<string> {
  const set = new Set<string>();
  for (const tag of syncTags) {
    const trimmed = tag.trim();
    if (trimmed.length > 0) {
      set.add(trimmed);
    }
  }
  return set;
}

export function evaluateZoteroSyncScope(params: EvaluateZoteroSyncScopeParams): boolean {
  if (params.isAnchored) {
    return true;
  }

  const { bundle, rules } = params;
  const hasHighlights =
    bundle.highlights.length > 0 ||
    (!bundle.isCompleteChildrenSnapshot && Boolean(params.localHasHighlights));
  if (rules.includeWithHighlights && hasHighlights) {
    return true;
  }

  if (
    rules.includeWithDocumentNote &&
    bundle.documentNotes.some((note) => note.text.trim().length > 0)
  ) {
    return true;
  }

  if (rules.syncTags.length > 0) {
    const tagSet = params.syncTagSet ?? buildSyncTagSet(rules.syncTags);
    if (tagSet.size > 0 && bundle.doc.tags.some((tag) => tagSet.has(tag))) {
      return true;
    }
  }

  const expanded =
    params.expandedSyncCollectionKeys ??
    (rules.syncCollectionKeys.length > 0 ? new Set(rules.syncCollectionKeys) : undefined);
  if (expanded && expanded.size > 0 && params.rawCollectionKeys) {
    if (params.rawCollectionKeys.some((key) => expanded.has(key))) {
      return true;
    }
  }

  return false;
}
