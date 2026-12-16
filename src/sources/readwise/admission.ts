import type { ReadwiseAdmissionRules } from '../../config/graph-config';
import type { RemoteDocBundle } from '../../domain/types';

export interface SyncScopeContext {
  readonly localHasHighlights: boolean;
}

export function hasCaseInsensitiveTagMatch(
  docTags: readonly string[],
  syncTags: readonly string[],
): boolean {
  if (docTags.length === 0 || syncTags.length === 0) {
    return false;
  }
  const normalizedTargets = new Set<string>();
  for (const tag of syncTags) {
    const lowered = tag.trim().toLowerCase();
    if (lowered.length > 0) {
      normalizedTargets.add(lowered);
    }
  }
  if (normalizedTargets.size === 0) {
    return false;
  }
  return docTags.some((tag) => normalizedTargets.has(tag.trim().toLowerCase()));
}

export function evaluateSyncScope(
  bundle: RemoteDocBundle,
  rules: ReadwiseAdmissionRules,
  localContext?: SyncScopeContext,
): boolean {
  const hasHighlight =
    bundle.highlights.length > 0 ||
    (!bundle.isCompleteChildrenSnapshot && Boolean(localContext?.localHasHighlights));
  const hasDocumentNote = bundle.documentNotes.some((note) => note.text.trim().length > 0);
  const isPureFeed = bundle.doc.location === 'feed' && !hasHighlight && !hasDocumentNote;
  if (rules.excludePureFeed && isPureFeed) {
    return false;
  }
  return (
    (rules.includeWithHighlights && hasHighlight) ||
    (rules.includeWithDocumentNote && hasDocumentNote) ||
    hasCaseInsensitiveTagMatch(bundle.doc.tags, rules.syncTags)
  );
}
