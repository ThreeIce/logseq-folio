import type { ReadwiseAdmissionRules } from '../config/graph-config';
import type { RemoteDocBundle } from '../domain/types';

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

export function evaluateDocumentAdmission(
  bundle: RemoteDocBundle,
  rules: ReadwiseAdmissionRules,
  isAlreadyAnchored: boolean,
): boolean {
  if (isAlreadyAnchored) {
    return true;
  }
  if (rules.excludeFeed && bundle.doc.location === 'feed') {
    return false;
  }
  if (rules.includeWithHighlights && bundle.highlights.length > 0) {
    return true;
  }
  if (
    rules.includeWithDocumentNote &&
    bundle.documentNotes.some((note) => note.text.trim().length > 0)
  ) {
    return true;
  }
  if (rules.syncTags.length > 0 && hasCaseInsensitiveTagMatch(bundle.doc.tags, rules.syncTags)) {
    return true;
  }
  return false;
}
