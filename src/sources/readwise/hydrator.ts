import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import type { ReadwiseAdmissionRules } from '../../config/graph-config';
import type { RemoteDocBundle } from '../../domain/types';
import type { ProgressDescriptor } from '../../i18n/descriptors';
import { evaluateSyncScope } from './admission';
import type { SourceError } from './errors';
import type { RawReaderItem, ReaderHttpClient, ReaderListHooks } from './http-client';
import {
  FULL_SCAN_NON_FEED_LOCATIONS,
  createWaitHooks,
  fetchAllListPages,
  fetchItemById,
  subtractSeconds,
} from './list-pager';
import {
  assembleDocumentBundles,
  classifyRawItem,
  normalizeIsoTimestamp,
  readNonEmptyString,
} from './parser';

export { subtractSeconds };

const DEFAULT_OVERLAP_SECONDS = 60;

export type SyncCatalogCoverage =
  | 'full_all'
  | 'full_non_feed_and_annotated'
  | 'partial_highlights_only'
  | 'incremental';

export interface HydrateReaderBundlesParams {
  readonly client: Pick<ReaderHttpClient, 'listPage'>;
  readonly token: string;
  readonly updatedAfter: string | null;
  readonly rules: ReadwiseAdmissionRules;
  readonly anchoredDocIds: ReadonlySet<string>;
  readonly anchoredHighlightDocIds: ReadonlySet<string>;
  readonly pendingRetryDocIds?: readonly string[];
  readonly overlapSeconds?: number;
  readonly now?: () => number;
  readonly onPhaseChange?: (phase: 'fetching_remote' | 'hydrating_remote') => void;
  readonly onProgress?: (progress: ProgressDescriptor) => void;
}

export interface HydrateReaderBundlesResult {
  readonly bundles: readonly RemoteDocBundle[];
  readonly rawItems: readonly RawReaderItem[];
  readonly scanStartedAt: string;
  readonly catalogCoverage: SyncCatalogCoverage;
  readonly maxRemoteUpdatedAt: string | null;
  readonly fetchedItemCount: number;
  readonly hydratedParentCount: number;
  readonly skippedByAdmissionCount: number;
  readonly clearedRetryDocIds: readonly string[];
  readonly isFullScan: boolean;
}

export type HydratedBatchResult = HydrateReaderBundlesResult;

function getRawItemUpdatedAt(raw: RawReaderItem): string | null {
  return (
    normalizeIsoTimestamp(raw.updated_at) ??
    normalizeIsoTimestamp(raw.saved_at) ??
    normalizeIsoTimestamp(raw.created_at)
  );
}

interface CollectorState {
  readonly itemsById: Map<string, RawReaderItem>;
  readonly fetchedById: Set<string>;
  maxRemoteUpdatedAt: string | null;
  fetchedItemCount: number;
  hydratedParentCount: number;
}

function ingestItems(
  state: CollectorState,
  items: readonly RawReaderItem[],
  updateMaxUpdatedAt = true,
): void {
  state.fetchedItemCount += items.length;
  for (const item of items) {
    const updatedAt = getRawItemUpdatedAt(item);
    if (
      updateMaxUpdatedAt &&
      updatedAt !== null &&
      (state.maxRemoteUpdatedAt === null || updatedAt > state.maxRemoteUpdatedAt)
    ) {
      state.maxRemoteUpdatedAt = updatedAt;
    }

    const id = readNonEmptyString(item.id);
    if (id === null) {
      continue;
    }
    const existing = state.itemsById.get(id);
    if (!existing) {
      state.itemsById.set(id, item);
      continue;
    }
    const existingUpdatedAt = getRawItemUpdatedAt(existing);
    if (updatedAt !== null && (existingUpdatedAt === null || updatedAt >= existingUpdatedAt)) {
      state.itemsById.set(id, item);
    }
  }
}

function fetchMissingById(
  state: CollectorState,
  client: Pick<ReaderHttpClient, 'listPage'>,
  token: string,
  id: string,
  countAsHydratedParent: boolean,
  hooks?: ReaderListHooks,
): Effect.Effect<void, SourceError> {
  return Effect.gen(function* () {
    if (state.fetchedById.has(id)) {
      return;
    }
    state.fetchedById.add(id);
    const results = yield* fetchItemById({
      client,
      token,
      id,
      hooks,
    });
    ingestItems(state, results, countAsHydratedParent);
    if (countAsHydratedParent) {
      state.hydratedParentCount += 1;
    }
  });
}

function resolveCatalogCoverage(
  isFullScan: boolean,
  rules: ReadwiseAdmissionRules,
): SyncCatalogCoverage {
  if (!isFullScan) {
    return 'incremental';
  }
  if (!rules.excludePureFeed) {
    return 'full_all';
  }
  if (rules.includeWithDocumentNote) {
    return 'full_non_feed_and_annotated';
  }
  return 'partial_highlights_only';
}

export function fetchAndHydrateReaderBundles(
  params: HydrateReaderBundlesParams,
): Effect.Effect<HydrateReaderBundlesResult, SourceError> {
  return Effect.gen(function* () {
    const {
      client,
      token,
      updatedAfter,
      rules,
      anchoredDocIds,
      anchoredHighlightDocIds,
      pendingRetryDocIds = [],
      overlapSeconds = DEFAULT_OVERLAP_SECONDS,
      now,
      onPhaseChange,
      onProgress,
    } = params;

    const isFullScan = updatedAfter === null || updatedAfter.trim().length === 0;
    const catalogCoverage = resolveCatalogCoverage(isFullScan, rules);
    const startedMs = now ? now() : yield* Clock.currentTimeMillis;
    const scanStartedAt = new Date(startedMs).toISOString();

    const state: CollectorState = {
      itemsById: new Map<string, RawReaderItem>(),
      fetchedById: new Set<string>(),
      maxRemoteUpdatedAt: null,
      fetchedItemCount: 0,
      hydratedParentCount: 0,
    };

    onPhaseChange?.('fetching_remote');

    const getTotalFetched = () => state.fetchedItemCount;

    if (isFullScan) {
      if (rules.excludePureFeed) {
        if (rules.includeWithDocumentNote || rules.syncTags.length > 0) {
          for (const location of FULL_SCAN_NON_FEED_LOCATIONS) {
            yield* fetchAllListPages({
              client,
              token,
              baseParams: { location },
              onPage: (items) => ingestItems(state, items),
              onProgress,
              getTotalFetched,
            });
          }
        }
        yield* fetchAllListPages({
          client,
          token,
          baseParams: { category: 'highlight' },
          onPage: (items) => ingestItems(state, items),
          onProgress,
          getTotalFetched,
        });
        if (rules.includeWithDocumentNote) {
          yield* fetchAllListPages({
            client,
            token,
            baseParams: { category: 'note' },
            onPage: (items) => ingestItems(state, items),
            onProgress,
            getTotalFetched,
          });
        }
      } else {
        yield* fetchAllListPages({
          client,
          token,
          baseParams: {},
          onPage: (items) => ingestItems(state, items),
          onProgress,
          getTotalFetched,
        });
      }
    } else {
      const effectiveUpdatedAfter = subtractSeconds(updatedAfter, overlapSeconds);
      yield* fetchAllListPages({
        client,
        token,
        baseParams: { updatedAfter: effectiveUpdatedAfter },
        onPage: (items) => ingestItems(state, items),
        onProgress,
        getTotalFetched,
      });
    }

    onPhaseChange?.('hydrating_remote');
    const hydrateHooks = createWaitHooks({ kind: 'hydrate_parents' }, onProgress);

    const normalizedRetryDocIds: string[] = [];
    const retryDocIdSet = new Set<string>();
    for (const rawRetryId of pendingRetryDocIds) {
      const retryDocId = rawRetryId.trim();
      if (retryDocId.length > 0 && !retryDocIdSet.has(retryDocId)) {
        retryDocIdSet.add(retryDocId);
        normalizedRetryDocIds.push(retryDocId);
      }
    }

    for (const retryDocId of normalizedRetryDocIds) {
      if (state.itemsById.has(retryDocId)) {
        continue;
      }
      onProgress?.({ kind: 'retrying_doc', remoteDocId: retryDocId });
      yield* fetchMissingById(state, client, token, retryDocId, false, hydrateHooks);
    }

    const hop1MissingParentIds = new Set<string>();
    for (const item of state.itemsById.values()) {
      if (classifyRawItem(item) !== 'note') {
        continue;
      }
      const parentId = readNonEmptyString(item.parent_id);
      if (parentId !== null && !state.itemsById.has(parentId) && !state.fetchedById.has(parentId)) {
        hop1MissingParentIds.add(parentId);
      }
    }

    let hop1Index = 0;
    for (const parentId of hop1MissingParentIds) {
      hop1Index += 1;
      onProgress?.({
        kind: 'hydrating_annotation_parents',
        current: hop1Index,
        total: hop1MissingParentIds.size,
      });
      yield* fetchMissingById(state, client, token, parentId, true, hydrateHooks);
    }

    const hop2MissingDocIds = new Set<string>();
    for (const item of state.itemsById.values()) {
      if (classifyRawItem(item) !== 'highlight') {
        continue;
      }
      const parentId = readNonEmptyString(item.parent_id);
      if (parentId !== null && !state.itemsById.has(parentId) && !state.fetchedById.has(parentId)) {
        hop2MissingDocIds.add(parentId);
      }
    }

    let hop2Index = 0;
    for (const docId of hop2MissingDocIds) {
      hop2Index += 1;
      onProgress?.({
        kind: 'hydrating_highlight_parents',
        current: hop2Index,
        total: hop2MissingDocIds.size,
      });
      yield* fetchMissingById(state, client, token, docId, true, hydrateHooks);
    }

    let bundles = assembleDocumentBundles({
      items: Array.from(state.itemsById.values()),
      isCompleteChildrenSnapshot: isFullScan,
    });

    if (!isFullScan) {
      const backfillDocIds = new Set<string>();
      for (const bundle of bundles) {
        const docId = bundle.doc.remoteDocId;
        const isAnchored = anchoredDocIds.has(docId);
        const localHasHighlights = anchoredHighlightDocIds.has(docId);
        const isPendingRetry = retryDocIdSet.has(docId);
        if (isAnchored && !isPendingRetry) {
          continue;
        }
        if (
          (isPendingRetry && rules.includeWithHighlights) ||
          evaluateSyncScope(bundle, rules, { localHasHighlights })
        ) {
          backfillDocIds.add(docId);
        }
      }

      if (backfillDocIds.size > 0) {
        const matchedHistoricalHighlights: RawReaderItem[] = [];
        yield* fetchAllListPages({
          client,
          token,
          baseParams: { category: 'highlight' },
          onPage: (items) => {
            state.fetchedItemCount += items.length;
            for (const item of items) {
              const parentId = readNonEmptyString(item.parent_id);
              if (parentId !== null && backfillDocIds.has(parentId)) {
                matchedHistoricalHighlights.push(item);
              }
            }
          },
          onProgress,
          getTotalFetched,
        });

        if (matchedHistoricalHighlights.length > 0) {
          for (const highlight of matchedHistoricalHighlights) {
            const id = readNonEmptyString(highlight.id);
            if (id === null || state.itemsById.has(id)) {
              continue;
            }
            state.itemsById.set(id, highlight);
          }
        }

        bundles = assembleDocumentBundles({
          items: Array.from(state.itemsById.values()),
          completeChildrenDocIds: backfillDocIds,
        });
      }
    }

    const admittedBundles: RemoteDocBundle[] = [];
    const admittedDocIds = new Set<string>();
    let skippedByAdmissionCount = 0;

    for (const bundle of bundles) {
      const localHasHighlights = anchoredHighlightDocIds.has(bundle.doc.remoteDocId);
      if (evaluateSyncScope(bundle, rules, { localHasHighlights })) {
        admittedBundles.push(bundle);
        admittedDocIds.add(bundle.doc.remoteDocId);
      } else {
        skippedByAdmissionCount += 1;
      }
    }

    const clearedRetryDocIds = normalizedRetryDocIds.filter((id) => !admittedDocIds.has(id));

    return {
      bundles: admittedBundles,
      rawItems: Array.from(state.itemsById.values()),
      scanStartedAt,
      catalogCoverage,
      maxRemoteUpdatedAt: state.maxRemoteUpdatedAt,
      fetchedItemCount: state.fetchedItemCount,
      hydratedParentCount: state.hydratedParentCount,
      skippedByAdmissionCount,
      clearedRetryDocIds,
      isFullScan,
    };
  });
}
