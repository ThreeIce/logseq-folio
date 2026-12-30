import {
  DEFAULT_TITLE_SANITIZATION,
  type TitleSanitizationConfig,
} from '../config/graph-config';
import type { SnapshotPageCandidate, TaxonomyTerm } from '../domain/types';

export const UNTITLED_REFERENCE_FALLBACK = 'Untitled Reference';

export function escapePageTitle(
  rawTitle: string,
  sanitization: TitleSanitizationConfig = DEFAULT_TITLE_SANITIZATION,
): string {
  return rawTitle
    .replace(/\//g, () => sanitization.slashReplacement)
    .replace(/#/g, () => sanitization.hashReplacement)
    .replace(/\[/g, '［')
    .replace(/\]/g, '］')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function escapeNodePageTitle(
  rawName: string,
  sanitization: TitleSanitizationConfig = DEFAULT_TITLE_SANITIZATION,
): string {
  return escapePageTitle(rawName, sanitization);
}

export function formatTaxonomyPageTitle(
  term: TaxonomyTerm,
  sanitization: TitleSanitizationConfig = DEFAULT_TITLE_SANITIZATION,
): string {
  const escapedSegments = term.segments
    .map((segment) => escapePageTitle(segment, sanitization))
    .filter((segment) => segment.length > 0);
  if (escapedSegments.length === 0) {
    return '';
  }
  const separator = sanitization.preserveTaxonomyHierarchy ? '/' : sanitization.slashReplacement;
  return escapedSegments.join(separator);
}

function isTitleTaken(
  candidateTitle: string,
  existingPagesByLowerTitle: ReadonlyMap<string, readonly SnapshotPageCandidate[]>,
  batchReservedLowerTitles: ReadonlySet<string>,
): boolean {
  const lower = candidateTitle.toLowerCase();
  if (batchReservedLowerTitles.has(lower)) {
    return true;
  }
  const existing = existingPagesByLowerTitle.get(lower);
  return existing !== undefined && existing.length > 0;
}

export function resolveNewReferencePageTitle(
  rawTitle: string,
  remoteDocId: string,
  existingPagesByLowerTitle: ReadonlyMap<string, readonly SnapshotPageCandidate[]>,
  batchReservedLowerTitles: Set<string>,
  sanitization: TitleSanitizationConfig = DEFAULT_TITLE_SANITIZATION,
): string {
  const escaped = escapePageTitle(rawTitle, sanitization);
  const baseTitle = escaped.length > 0 ? escaped : UNTITLED_REFERENCE_FALLBACK;

  if (!isTitleTaken(baseTitle, existingPagesByLowerTitle, batchReservedLowerTitles)) {
    batchReservedLowerTitles.add(baseTitle.toLowerCase());
    return baseTitle;
  }

  const rawSuffix = escapePageTitle(remoteDocId.slice(-6), sanitization);
  const suffix = rawSuffix.length > 0 ? rawSuffix : 'ref';
  const primaryCandidate = `${baseTitle} (${suffix})`;
  if (!isTitleTaken(primaryCandidate, existingPagesByLowerTitle, batchReservedLowerTitles)) {
    batchReservedLowerTitles.add(primaryCandidate.toLowerCase());
    return primaryCandidate;
  }

  let attempt = 2;
  while (true) {
    const candidate = `${baseTitle} (${suffix}-${attempt})`;
    if (!isTitleTaken(candidate, existingPagesByLowerTitle, batchReservedLowerTitles)) {
      batchReservedLowerTitles.add(candidate.toLowerCase());
      return candidate;
    }
    attempt += 1;
  }
}
