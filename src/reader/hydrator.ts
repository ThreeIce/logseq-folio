import type { ReadwiseAdmissionRules } from '../config/graph-config';
import type { RemoteDocBundle } from '../domain/types';
import { evaluateDocumentAdmission } from './admission';
import type {
  RawReaderItem,
  ReaderHttpClient,
  ReaderListParams,
  ReaderLocationFilter,
} from './http-client';
import {
  assembleDocumentBundles,
  classifyRawItem,
  normalizeIsoTimestamp,
} from './parser';

const DEFAULT_OVERLAP_SECONDS = 60;

const FULL_SCAN_NON_FEED_LOCATIONS: readonly ReaderLocationFilter[] = [
  'new',
  'later',
  'shortlist',
  'archive',
];

export interface HydrateReaderBundlesParams {
  readonly client: Pick<ReaderHttpClient, 'listPage'>;
  readonly token: string;
  readonly updatedAfter: string | null;
  readonly rules: ReadwiseAdmissionRules;
  readonly anchoredDocIds: ReadonlySet<string>;
  readonly pendingRetryDocIds?: readonly string[];
  readonly overlapSeconds?: number;
  readonly signal?: AbortSignal;
  readonly onPhaseChange?: (phase: 'fetching_remote' | 'hydrating_remote') => void;
}

export interface HydrateReaderBundlesResult {
  readonly bundles: readonly RemoteDocBundle[];
  readonly maxRemoteUpdatedAt: string | null;
  readonly fetchedItemCount: number;
  readonly hydratedParentCount: number;
  readonly skippedByAdmissionCount: number;
  readonly isFullScan: boolean;
}

export function subtractSeconds(isoTimestamp: string, seconds: number): string {
  const parsedMs = Date.parse(isoTimestamp);
  if (Number.isNaN(parsedMs)) {
    return isoTimestamp;
  }
  return new Date(parsedMs - seconds * 1000).toISOString();
}

function getTrimmedString(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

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

function ingestItems(state: CollectorState, items: readonly RawReaderItem[]): void {
  state.fetchedItemCount += items.length;
  for (const item of items) {
    const updatedAt = getRawItemUpdatedAt(item);
    if (
      updatedAt !== null &&
      (state.maxRemoteUpdatedAt === null || updatedAt > state.maxRemoteUpdatedAt)
    ) {
      state.maxRemoteUpdatedAt = updatedAt;
    }

    const id = getTrimmedString(item.id);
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

async function fetchAllPages(
  client: Pick<ReaderHttpClient, 'listPage'>,
  token: string,
  baseParams: ReaderListParams,
  signal: AbortSignal | undefined,
  onItems: (items: readonly RawReaderItem[]) => void,
): Promise<void> {
  let cursor: string | undefined = baseParams.pageCursor;
  const seenCursors = new Set<string>();

  while (true) {
    const page = await client.listPage(
      token,
      cursor ? { ...baseParams, pageCursor: cursor } : baseParams,
      signal,
    );
    onItems(page.results);

    if (!page.nextPageCursor || seenCursors.has(page.nextPageCursor)) {
      break;
    }
    seenCursors.add(page.nextPageCursor);
    cursor = page.nextPageCursor;
  }
}

async function fetchMissingById(
  state: CollectorState,
  client: Pick<ReaderHttpClient, 'listPage'>,
  token: string,
  id: string,
  signal: AbortSignal | undefined,
  countAsHydratedParent: boolean,
): Promise<void> {
  if (state.fetchedById.has(id)) {
    return;
  }
  state.fetchedById.add(id);
  const page = await client.listPage(token, { id }, signal);
  ingestItems(state, page.results);
  if (countAsHydratedParent) {
    state.hydratedParentCount += 1;
  }
}

export async function fetchAndHydrateReaderBundles(
  params: HydrateReaderBundlesParams,
): Promise<HydrateReaderBundlesResult> {
  const {
    client,
    token,
    updatedAfter,
    rules,
    anchoredDocIds,
    pendingRetryDocIds = [],
    overlapSeconds = DEFAULT_OVERLAP_SECONDS,
    signal,
    onPhaseChange,
  } = params;

  const isFullScan = updatedAfter === null || updatedAfter.trim().length === 0;
  const state: CollectorState = {
    itemsById: new Map<string, RawReaderItem>(),
    fetchedById: new Set<string>(),
    maxRemoteUpdatedAt: null,
    fetchedItemCount: 0,
    hydratedParentCount: 0,
  };

  onPhaseChange?.('fetching_remote');

  if (isFullScan) {
    if (rules.excludeFeed) {
      for (const location of FULL_SCAN_NON_FEED_LOCATIONS) {
        await fetchAllPages(client, token, { location }, signal, (items) =>
          ingestItems(state, items),
        );
      }
      await fetchAllPages(client, token, { category: 'highlight' }, signal, (items) =>
        ingestItems(state, items),
      );
      await fetchAllPages(client, token, { category: 'note' }, signal, (items) =>
        ingestItems(state, items),
      );
    } else {
      await fetchAllPages(client, token, {}, signal, (items) => ingestItems(state, items));
    }
  } else {
    const effectiveUpdatedAfter = subtractSeconds(updatedAfter, overlapSeconds);
    await fetchAllPages(
      client,
      token,
      { updatedAfter: effectiveUpdatedAfter },
      signal,
      (items) => ingestItems(state, items),
    );
  }

  onPhaseChange?.('hydrating_remote');

  for (const rawRetryId of pendingRetryDocIds) {
    const retryDocId = rawRetryId.trim();
    if (retryDocId.length === 0 || state.itemsById.has(retryDocId)) {
      continue;
    }
    await fetchMissingById(state, client, token, retryDocId, signal, false);
  }

  const hop1MissingParentIds = new Set<string>();
  for (const item of state.itemsById.values()) {
    if (classifyRawItem(item) !== 'note') {
      continue;
    }
    const parentId = getTrimmedString(item.parent_id);
    if (parentId !== null && !state.itemsById.has(parentId) && !state.fetchedById.has(parentId)) {
      hop1MissingParentIds.add(parentId);
    }
  }

  for (const parentId of hop1MissingParentIds) {
    await fetchMissingById(state, client, token, parentId, signal, true);
  }

  const hop2MissingDocIds = new Set<string>();
  for (const item of state.itemsById.values()) {
    if (classifyRawItem(item) !== 'highlight') {
      continue;
    }
    const parentId = getTrimmedString(item.parent_id);
    if (parentId !== null && !state.itemsById.has(parentId) && !state.fetchedById.has(parentId)) {
      hop2MissingDocIds.add(parentId);
    }
  }

  for (const docId of hop2MissingDocIds) {
    await fetchMissingById(state, client, token, docId, signal, true);
  }

  let bundles = assembleDocumentBundles({
    items: Array.from(state.itemsById.values()),
    isCompleteChildrenSnapshot: isFullScan,
  });

  if (!isFullScan) {
    const backfillDocIds = new Set<string>();
    for (const bundle of bundles) {
      const isAnchored = anchoredDocIds.has(bundle.doc.remoteDocId);
      if (isAnchored) {
        continue;
      }
      if (evaluateDocumentAdmission(bundle, rules, false)) {
        backfillDocIds.add(bundle.doc.remoteDocId);
      }
    }

    if (backfillDocIds.size > 0) {
      const matchedHistoricalHighlights: RawReaderItem[] = [];
      await fetchAllPages(client, token, { category: 'highlight' }, signal, (items) => {
        state.fetchedItemCount += items.length;
        for (const item of items) {
          const parentId = getTrimmedString(item.parent_id);
          if (parentId !== null && backfillDocIds.has(parentId)) {
            matchedHistoricalHighlights.push(item);
          }
        }
      });

      if (matchedHistoricalHighlights.length > 0) {
        for (const highlight of matchedHistoricalHighlights) {
          const id = getTrimmedString(highlight.id);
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
  let skippedByAdmissionCount = 0;

  for (const bundle of bundles) {
    const isAnchored = anchoredDocIds.has(bundle.doc.remoteDocId);
    if (evaluateDocumentAdmission(bundle, rules, isAnchored)) {
      admittedBundles.push(bundle);
    } else {
      skippedByAdmissionCount += 1;
    }
  }

  return {
    bundles: admittedBundles,
    maxRemoteUpdatedAt: state.maxRemoteUpdatedAt,
    fetchedItemCount: state.fetchedItemCount,
    hydratedParentCount: state.hydratedParentCount,
    skippedByAdmissionCount,
    isFullScan,
  };
}
