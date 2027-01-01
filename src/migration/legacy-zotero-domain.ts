import { makeAnchorKey, parseAnchorKey } from '../domain/anchors';
import type {
  AnchorKey,
  DuplicateAnchorConflict,
  GraphSnapshot,
  SnapshotAnchoredPage,
  SyncBaselineV1,
  UserFacingError,
} from '../domain/types';
import {
  LEGACY_LOCATOR_PROP_IDENTS,
  isProtectedLegacyProp,
  normalizeLegacySchemaIdent,
  type ProtectedLegacySchemaSet,
} from './protected-legacy-schema';

const ZOTERO_ITEM_KEY_PATTERN = /^[A-Za-z0-9]{8}$/;
const ZOTERO_GROUP_URL_PATTERN = /(?:^|\/)groups(?:\/|$)/i;
const ZOTERO_LIBRARY_SELECT_PATTERN =
  /^zotero:\/\/select\/library\/items\/([A-Za-z0-9]+)(?:[/?#].*)?$/i;
const ZOTERO_USER_SELECT_PATTERN =
  /^zotero:\/\/select\/users\/[^/?#]+\/items\/([A-Za-z0-9]+)(?:[/?#].*)?$/i;
const ZOTERO_USER_WEB_PATTERN =
  /^https:\/\/(?:www\.)?zotero\.org\/users\/[^/?#]+\/items\/([A-Za-z0-9]+)(?:[/?#].*)?$/i;

export type LegacyLocatorSource = 'zotero-code' | 'key' | 'library-link';

export type MigrationFailureReason =
  | 'duplicate_folio_page'
  | 'duplicate_legacy_pages'
  | 'same_page_key_conflict'
  | 'same_page_anchor_conflict'
  | 'invalid_or_unsupported'
  | 'not_found_remote'
  | 'resumed_duplicate_conflict'
  | 'fetch_or_write_error';

export type MigrationFailureSubReason =
  | 'invalid_key_format'
  | 'group_library'
  | 'child_item'
  | 'not_found'
  | 'trashed'
  | 'unsupported_item_type';

export interface MigrationRelatedNodeRef {
  readonly entityId: number;
  readonly uuid: string;
  readonly title: string;
  readonly isPage: boolean;
}

export interface MigrationPageFailure {
  readonly pageEntityId: number;
  readonly pageUuid: string;
  readonly pageTitle: string;
  readonly zoteroKey: string | null;
  readonly reason: MigrationFailureReason;
  readonly subReason?: MigrationFailureSubReason;
  readonly detail?: string;
  readonly relatedNodes: readonly MigrationRelatedNodeRef[];
  readonly duplicateConflicts?: readonly DuplicateAnchorConflict[];
}

export interface LegacyChildBlockResidue {
  readonly blockEntityId: number;
  readonly blockUuid: string;
  readonly pageEntityId: number;
  readonly legacyPropIdents: readonly string[];
}

export interface LegacyLocatorRawValues {
  readonly zoteroCode?: readonly string[];
  readonly key?: readonly string[];
  readonly libraryLink?: readonly string[];
}

export interface LegacyZoteroCandidatePage {
  readonly entityId: number;
  readonly uuid: string;
  readonly title: string;
  readonly createdAt?: number;
  readonly tagIdents: readonly string[];
  readonly legacyTagIdents: readonly string[];
  readonly legacyPropIdents: readonly string[];
  readonly locatorRawValues: LegacyLocatorRawValues;
  readonly sourceAnchors: readonly AnchorKey[];
  readonly syncFingerprint: string | null;
  readonly syncBaseline: SyncBaselineV1 | null;
  readonly publicProps: ReadonlyMap<string, unknown>;
  readonly childBlockResidues: readonly LegacyChildBlockResidue[];
}

export type LegacyLocatorParseResult =
  | {
      readonly ok: true;
      readonly zoteroKey: string;
      readonly source: LegacyLocatorSource;
    }
  | {
      readonly ok: false;
      readonly reason: 'same_page_key_conflict' | 'invalid_or_unsupported';
      readonly subReason?: 'invalid_key_format' | 'group_library';
      readonly detail: string;
    };

export interface ClassifiedRunnableCandidate {
  readonly candidate: LegacyZoteroCandidatePage;
  readonly zoteroKey: string;
  readonly docAnchor: AnchorKey;
  readonly isResume: boolean;
  readonly unprotectedLegacyPropIdents: readonly string[];
  readonly unprotectedLegacyTagIdents: readonly string[];
  readonly unprotectedChildResidues: readonly LegacyChildBlockResidue[];
}

export interface MigrationClassificationResult {
  readonly runnable: readonly ClassifiedRunnableCandidate[];
  readonly preflightFailures: readonly MigrationPageFailure[];
  readonly skippedCompletedCount: number;
}

export interface MigrationPrescanResult {
  readonly totalCandidatePages: number;
  readonly runnableCount: number;
  readonly preflightFailureCount: number;
  readonly preflightFailures: readonly MigrationPageFailure[];
  readonly skippedCompletedCount: number;
  readonly resumedCount: number;
  readonly protectedPropCount: number;
  readonly protectedTagCount: number;
}

export interface MigrationProgress {
  readonly totalPages: number;
  readonly processedPages: number;
  readonly succeededCount: number;
  readonly failedCount: number;
  readonly currentPageTitle: string | null;
  readonly currentZoteroKey: string | null;
}

export type MigrationReportStatus =
  | 'success'
  | 'partial_failure'
  | 'failed'
  | 'cancelled'
  | 'aborted_auth'
  | 'aborted_rate_limit';

export interface MigrationReport {
  readonly runId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly status: MigrationReportStatus;
  readonly totalCandidates: number;
  readonly succeededCount: number;
  readonly failedCount: number;
  readonly unprocessedCount: number;
  readonly skippedCompletedCount: number;
  readonly suspectedAccountMismatch: boolean;
  readonly failures: readonly MigrationPageFailure[];
  readonly fatalError: UserFacingError | null;
}

export interface ZoteroMigrationSessionState {
  readonly status: 'idle' | 'running';
  readonly progress: MigrationProgress | null;
  readonly lastReport: MigrationReport | null;
}

export function createInitialZoteroMigrationSessionState(): ZoteroMigrationSessionState {
  return {
    status: 'idle',
    progress: null,
    lastReport: null,
  };
}

export function computeSuspectedAccountMismatch(
  attemptedRemoteCount: number,
  notFoundRemoteCount: number,
): boolean {
  if (attemptedRemoteCount <= 0) {
    return false;
  }
  if (notFoundRemoteCount === attemptedRemoteCount) {
    return true;
  }
  return attemptedRemoteCount >= 3 && notFoundRemoteCount / attemptedRemoteCount >= 0.5;
}

export function normalizeZoteroItemKey(raw: string): string | null {
  const trimmed = raw.trim();
  if (!ZOTERO_ITEM_KEY_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed.toUpperCase();
}

export type ParsedLibraryLink =
  | { readonly kind: 'valid'; readonly key: string }
  | { readonly kind: 'group_library'; readonly raw: string }
  | { readonly kind: 'invalid'; readonly raw: string };

export function parseLegacyLibraryLink(raw: string): ParsedLibraryLink {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { kind: 'invalid', raw: trimmed };
  }
  if (ZOTERO_GROUP_URL_PATTERN.test(trimmed)) {
    return { kind: 'group_library', raw: trimmed };
  }
  const match =
    ZOTERO_LIBRARY_SELECT_PATTERN.exec(trimmed) ??
    ZOTERO_USER_SELECT_PATTERN.exec(trimmed) ??
    ZOTERO_USER_WEB_PATTERN.exec(trimmed);
  if (!match || !match[1]) {
    return { kind: 'invalid', raw: trimmed };
  }
  const normalized = normalizeZoteroItemKey(match[1]);
  if (normalized === null) {
    return { kind: 'invalid', raw: trimmed };
  }
  return { kind: 'valid', key: normalized };
}

function collectNonEmptyStrings(values: readonly string[] | undefined): readonly string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const result: string[] = [];
  for (const item of values) {
    const trimmed = item.trim();
    if (trimmed.length > 0) {
      result.push(trimmed);
    }
  }
  return result;
}

export function parseLegacyPageLocators(
  locatorRawValues: LegacyLocatorRawValues,
  protectedSet: ProtectedLegacySchemaSet,
): LegacyLocatorParseResult {
  const zoteroCodeValues = isProtectedLegacyProp(
    LEGACY_LOCATOR_PROP_IDENTS.zoteroCode,
    protectedSet,
  )
    ? []
    : collectNonEmptyStrings(locatorRawValues.zoteroCode);
  const keyValues = isProtectedLegacyProp(LEGACY_LOCATOR_PROP_IDENTS.key, protectedSet)
    ? []
    : collectNonEmptyStrings(locatorRawValues.key);
  const libraryLinkValues = isProtectedLegacyProp(
    LEGACY_LOCATOR_PROP_IDENTS.libraryLink,
    protectedSet,
  )
    ? []
    : collectNonEmptyStrings(locatorRawValues.libraryLink);

  const validKeys = new Set<string>();
  const keyByPriority: { source: LegacyLocatorSource; key: string }[] = [];
  const invalidSamples: string[] = [];

  for (const rawLink of libraryLinkValues) {
    const parsed = parseLegacyLibraryLink(rawLink);
    if (parsed.kind === 'group_library') {
      return {
        ok: false,
        reason: 'invalid_or_unsupported',
        subReason: 'group_library',
        detail: rawLink,
      };
    }
    if (parsed.kind === 'valid') {
      validKeys.add(parsed.key);
      keyByPriority.push({ source: 'library-link', key: parsed.key });
    } else {
      invalidSamples.push(rawLink);
    }
  }

  for (const rawKey of keyValues) {
    const normalized = normalizeZoteroItemKey(rawKey);
    if (normalized !== null) {
      validKeys.add(normalized);
      keyByPriority.push({ source: 'key', key: normalized });
    } else {
      invalidSamples.push(rawKey);
    }
  }

  for (const rawCode of zoteroCodeValues) {
    const normalized = normalizeZoteroItemKey(rawCode);
    if (normalized !== null) {
      validKeys.add(normalized);
      keyByPriority.push({ source: 'zotero-code', key: normalized });
    } else {
      invalidSamples.push(rawCode);
    }
  }

  if (validKeys.size > 1) {
    return {
      ok: false,
      reason: 'same_page_key_conflict',
      detail: Array.from(validKeys).sort().join(', '),
    };
  }

  if (validKeys.size === 1) {
    const resolvedKey = Array.from(validKeys)[0]!;
    const sourcePriority: readonly LegacyLocatorSource[] = [
      'zotero-code',
      'key',
      'library-link',
    ];
    for (const source of sourcePriority) {
      if (keyByPriority.some((entry) => entry.source === source && entry.key === resolvedKey)) {
        return {
          ok: true,
          zoteroKey: resolvedKey,
          source,
        };
      }
    }
    return {
      ok: true,
      zoteroKey: resolvedKey,
      source: keyByPriority[0]!.source,
    };
  }

  return {
    ok: false,
    reason: 'invalid_or_unsupported',
    subReason: 'invalid_key_format',
    detail: invalidSamples.join(', ') || 'missing_locator_value',
  };
}

function collectUnprotectedResidues(
  candidate: LegacyZoteroCandidatePage,
  protectedSet: ProtectedLegacySchemaSet,
): {
  readonly unprotectedLegacyPropIdents: readonly string[];
  readonly unprotectedLegacyTagIdents: readonly string[];
  readonly unprotectedChildResidues: readonly LegacyChildBlockResidue[];
} {
  const unprotectedLegacyPropIdents = Array.from(
    new Set(
      candidate.legacyPropIdents
        .map(normalizeLegacySchemaIdent)
        .filter((ident) => ident.length > 0 && !protectedSet.propIdents.has(ident)),
    ),
  );
  const unprotectedLegacyTagIdents = Array.from(
    new Set(
      candidate.legacyTagIdents
        .map(normalizeLegacySchemaIdent)
        .filter((ident) => ident.length > 0 && !protectedSet.tagIdents.has(ident)),
    ),
  );
  const unprotectedChildResidues: LegacyChildBlockResidue[] = [];
  for (const child of candidate.childBlockResidues) {
    const props = Array.from(
      new Set(
        child.legacyPropIdents
          .map(normalizeLegacySchemaIdent)
          .filter((ident) => ident.length > 0 && !protectedSet.propIdents.has(ident)),
      ),
    );
    if (props.length > 0) {
      unprotectedChildResidues.push({
        blockEntityId: child.blockEntityId,
        blockUuid: child.blockUuid,
        pageEntityId: child.pageEntityId,
        legacyPropIdents: props,
      });
    }
  }
  return {
    unprotectedLegacyPropIdents,
    unprotectedLegacyTagIdents,
    unprotectedChildResidues,
  };
}

function collectConflictingFolioPages(
  snapshot: Pick<GraphSnapshot, 'pagesBySourceAnchor' | 'duplicatePagesByAnchor'>,
  docAnchor: AnchorKey,
  selfEntityId: number,
): readonly MigrationRelatedNodeRef[] {
  const byId = new Map<number, SnapshotAnchoredPage>();
  const single = snapshot.pagesBySourceAnchor.get(docAnchor);
  if (single && single.entityId !== selfEntityId) {
    byId.set(single.entityId, single);
  }
  const dups = snapshot.duplicatePagesByAnchor?.get(docAnchor);
  if (dups) {
    for (const page of dups) {
      if (page.entityId !== selfEntityId && !byId.has(page.entityId)) {
        byId.set(page.entityId, page);
      }
    }
  }
  return Array.from(byId.values()).map((page) => ({
    entityId: page.entityId,
    uuid: page.uuid,
    title: page.title,
    isPage: true,
  }));
}

function makeFailure(
  candidate: LegacyZoteroCandidatePage,
  zoteroKey: string | null,
  reason: MigrationFailureReason,
  options?: {
    readonly subReason?: MigrationFailureSubReason;
    readonly detail?: string;
    readonly relatedNodes?: readonly MigrationRelatedNodeRef[];
    readonly duplicateConflicts?: readonly DuplicateAnchorConflict[];
  },
): MigrationPageFailure {
  return {
    pageEntityId: candidate.entityId,
    pageUuid: candidate.uuid,
    pageTitle: candidate.title,
    zoteroKey,
    reason,
    ...(options?.subReason !== undefined ? { subReason: options.subReason } : {}),
    ...(options?.detail !== undefined ? { detail: options.detail } : {}),
    relatedNodes: options?.relatedNodes ?? [],
    ...(options?.duplicateConflicts !== undefined
      ? { duplicateConflicts: options.duplicateConflicts }
      : {}),
  };
}

interface ParsedPendingCandidate {
  readonly candidate: LegacyZoteroCandidatePage;
  readonly zoteroKey: string;
  readonly docAnchor: AnchorKey;
  readonly isResume: boolean;
  readonly unprotectedLegacyPropIdents: readonly string[];
  readonly unprotectedLegacyTagIdents: readonly string[];
  readonly unprotectedChildResidues: readonly LegacyChildBlockResidue[];
}

export function classifyMigrationCandidates(
  candidates: readonly LegacyZoteroCandidatePage[],
  snapshot: Pick<GraphSnapshot, 'pagesBySourceAnchor' | 'duplicatePagesByAnchor'>,
  protectedSet: ProtectedLegacySchemaSet,
): MigrationClassificationResult {
  const preflightFailures: MigrationPageFailure[] = [];
  const pendingByKey = new Map<string, ParsedPendingCandidate[]>();
  const pendingOrdered: ParsedPendingCandidate[] = [];
  let skippedCompletedCount = 0;

  for (const candidate of candidates) {
    const residues = collectUnprotectedResidues(candidate, protectedSet);
    const hasUnprotectedResidue =
      residues.unprotectedLegacyPropIdents.length > 0 ||
      residues.unprotectedLegacyTagIdents.length > 0 ||
      residues.unprotectedChildResidues.length > 0;

    const locator = parseLegacyPageLocators(candidate.locatorRawValues, protectedSet);
    if (!locator.ok) {
      preflightFailures.push(
        makeFailure(candidate, null, locator.reason, {
          ...(locator.subReason !== undefined ? { subReason: locator.subReason } : {}),
          detail: locator.detail,
        }),
      );
      continue;
    }

    const zoteroKey = locator.zoteroKey;
    const docAnchor = makeAnchorKey('zotero', 'doc', zoteroKey);
    const existingZoteroDocKeys = new Set<string>();
    for (const anchor of candidate.sourceAnchors) {
      const parsed = parseAnchorKey(anchor);
      if (parsed !== null && parsed.source === 'zotero' && parsed.kind === 'doc') {
        existingZoteroDocKeys.add(parsed.remoteId.toUpperCase());
      }
    }

    const conflictingKeys = Array.from(existingZoteroDocKeys).filter((key) => key !== zoteroKey);
    if (conflictingKeys.length > 0) {
      preflightFailures.push(
        makeFailure(candidate, zoteroKey, 'same_page_anchor_conflict', {
          detail: conflictingKeys.sort().join(', '),
        }),
      );
      continue;
    }

    const hasMatchingAnchor = existingZoteroDocKeys.has(zoteroKey);
    if (hasMatchingAnchor && !hasUnprotectedResidue) {
      skippedCompletedCount += 1;
      continue;
    }

    const entry: ParsedPendingCandidate = {
      candidate,
      zoteroKey,
      docAnchor,
      isResume: hasMatchingAnchor,
      ...residues,
    };
    pendingOrdered.push(entry);
    const group = pendingByKey.get(zoteroKey);
    if (group) {
      group.push(entry);
    } else {
      pendingByKey.set(zoteroKey, [entry]);
    }
  }

  const runnable: ClassifiedRunnableCandidate[] = [];

  for (const entry of pendingOrdered) {
    const conflictingFolioPages = collectConflictingFolioPages(
      snapshot,
      entry.docAnchor,
      entry.candidate.entityId,
    );
    if (conflictingFolioPages.length > 0) {
      preflightFailures.push(
        makeFailure(entry.candidate, entry.zoteroKey, 'duplicate_folio_page', {
          relatedNodes: conflictingFolioPages,
        }),
      );
      continue;
    }

    const group = pendingByKey.get(entry.zoteroKey) ?? [];
    if (group.length >= 2) {
      const relatedNodes: MigrationRelatedNodeRef[] = group
        .filter((other) => other.candidate.entityId !== entry.candidate.entityId)
        .map((other) => ({
          entityId: other.candidate.entityId,
          uuid: other.candidate.uuid,
          title: other.candidate.title,
          isPage: true,
        }));
      preflightFailures.push(
        makeFailure(entry.candidate, entry.zoteroKey, 'duplicate_legacy_pages', {
          relatedNodes,
        }),
      );
      continue;
    }

    runnable.push({
      candidate: entry.candidate,
      zoteroKey: entry.zoteroKey,
      docAnchor: entry.docAnchor,
      isResume: entry.isResume,
      unprotectedLegacyPropIdents: entry.unprotectedLegacyPropIdents,
      unprotectedLegacyTagIdents: entry.unprotectedLegacyTagIdents,
      unprotectedChildResidues: entry.unprotectedChildResidues,
    });
  }

  return {
    runnable,
    preflightFailures,
    skippedCompletedCount,
  };
}

export function buildMigrationPrescanResult(
  classification: MigrationClassificationResult,
  protectedSet: ProtectedLegacySchemaSet,
): MigrationPrescanResult {
  const runnableCount = classification.runnable.length;
  const preflightFailureCount = classification.preflightFailures.length;
  const resumedCount = classification.runnable.filter((item) => item.isResume).length;
  return {
    totalCandidatePages: runnableCount + preflightFailureCount,
    runnableCount,
    preflightFailureCount,
    preflightFailures: classification.preflightFailures,
    skippedCompletedCount: classification.skippedCompletedCount,
    resumedCount,
    protectedPropCount: protectedSet.propIdents.size,
    protectedTagCount: protectedSet.tagIdents.size,
  };
}
