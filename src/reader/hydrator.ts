import type { ReadwiseAdmissionRules } from '../config/graph-config';
import type { RemoteDocBundle } from '../domain/types';
import { evaluateDocumentAdmission } from './admission';
import type {
  RawReaderItem,
  ReaderHttpClient,
  ReaderListHooks,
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
  readonly onProgress?: (detail: string) => void;
}

export interface HydrateReaderBundlesResult {
  readonly bundles: readonly RemoteDocBundle[];
  readonly maxRemoteUpdatedAt: string | null;
  readonly fetchedItemCount: number;
  readonly hydratedParentCount: number;
  readonly skippedByAdmissionCount: number;
  readonly clearedRetryDocIds: readonly string[];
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

function describeListScope(params: ReaderListParams): string {
  if (params.location) {
    return `location=${params.location}`;
  }
  if (params.category) {
    return `category=${params.category}`;
  }
  if (params.updatedAfter) {
    return '增量列表';
  }
  return '全量列表';
}

function createWaitHooks(
  scopeLabel: string,
  onProgress?: (detail: string) => void,
): ReaderListHooks | undefined {
  if (!onProgress) {
    return undefined;
  }
  return {
    onWait: ({ reason, waitMs, detail }) => {
      const secs = Math.max(1, Math.ceil(waitMs / 1000));
      if (reason === 'rate_limit') {
        onProgress(`${scopeLabel} 触发 Readwise 429 限流，等待 ${secs} 秒后重试...`);
      } else if (reason === 'retry') {
        const trimmedDetail = detail?.trim();
        if (trimmedDetail) {
          onProgress(
            `${scopeLabel} 请求异常（${trimmedDetail.slice(0, 80)}），等待 ${secs} 秒后重试...`,
          );
        } else {
          onProgress(`${scopeLabel} 请求异常，等待 ${secs} 秒后重试...`);
        }
      } else {
        onProgress(`${scopeLabel} 遵循速率限制，等待 ${secs} 秒后继续...`);
      }
    },
  };
}

async function fetchAllPages(
  client: Pick<ReaderHttpClient, 'listPage'>,
  token: string,
  baseParams: ReaderListParams,
  signal: AbortSignal | undefined,
  onItems: (items: readonly RawReaderItem[]) => void,
  onProgress?: (detail: string) => void,
  getTotalFetched?: () => number,
): Promise<void> {
  let cursor: string | undefined = baseParams.pageCursor;
  const seenCursors = new Set<string>();
  const scopeLabel = describeListScope(baseParams);
  const hooks = createWaitHooks(scopeLabel, onProgress);
  let pageNumber = 0;

  while (true) {
    pageNumber += 1;
    onProgress?.(
      `正在拉取 ${scopeLabel} 第 ${pageNumber} 页（累计 ${getTotalFetched?.() ?? 0} 条）...`,
    );
    const page = await client.listPage(
      token,
      cursor ? { ...baseParams, pageCursor: cursor } : baseParams,
      signal,
      hooks,
    );
    onItems(page.results);
    onProgress?.(
      `已拉取 ${scopeLabel} 第 ${pageNumber} 页（本页 ${page.results.length} 条，累计 ${getTotalFetched?.() ?? 0} 条）`,
    );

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
  hooks?: ReaderListHooks,
): Promise<void> {
  if (state.fetchedById.has(id)) {
    return;
  }
  state.fetchedById.add(id);
  const page = await client.listPage(token, { id }, signal, hooks);
  ingestItems(state, page.results, countAsHydratedParent);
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
    onProgress,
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

  const getTotalFetched = () => state.fetchedItemCount;

  if (isFullScan) {
    if (rules.excludePureFeed) {
      if (rules.includeWithDocumentNote || rules.syncTags.length > 0) {
        for (const location of FULL_SCAN_NON_FEED_LOCATIONS) {
          await fetchAllPages(
            client,
            token,
            { location },
            signal,
            (items) => ingestItems(state, items),
            onProgress,
            getTotalFetched,
          );
        }
      }
      await fetchAllPages(
        client,
        token,
        { category: 'highlight' },
        signal,
        (items) => ingestItems(state, items),
        onProgress,
        getTotalFetched,
      );
      if (rules.includeWithDocumentNote) {
        await fetchAllPages(
          client,
          token,
          { category: 'note' },
          signal,
          (items) => ingestItems(state, items),
          onProgress,
          getTotalFetched,
        );
      }
    } else {
      await fetchAllPages(
        client,
        token,
        {},
        signal,
        (items) => ingestItems(state, items),
        onProgress,
        getTotalFetched,
      );
    }
  } else {
    const effectiveUpdatedAfter = subtractSeconds(updatedAfter, overlapSeconds);
    await fetchAllPages(
      client,
      token,
      { updatedAfter: effectiveUpdatedAfter },
      signal,
      (items) => ingestItems(state, items),
      onProgress,
      getTotalFetched,
    );
  }

  onPhaseChange?.('hydrating_remote');
  const hydrateHooks = createWaitHooks('补全父实体', onProgress);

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
    onProgress?.(`正在重试拉取文档 ${retryDocId}...`);
    await fetchMissingById(state, client, token, retryDocId, signal, false, hydrateHooks);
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

  let hop1Index = 0;
  for (const parentId of hop1MissingParentIds) {
    hop1Index += 1;
    onProgress?.(`正在补全孤儿批注父实体（${hop1Index} / ${hop1MissingParentIds.size}）...`);
    await fetchMissingById(state, client, token, parentId, signal, true, hydrateHooks);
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

  let hop2Index = 0;
  for (const docId of hop2MissingDocIds) {
    hop2Index += 1;
    onProgress?.(`正在补全孤儿高亮父文档（${hop2Index} / ${hop2MissingDocIds.size}）...`);
    await fetchMissingById(state, client, token, docId, signal, true, hydrateHooks);
  }

  let bundles = assembleDocumentBundles({
    items: Array.from(state.itemsById.values()),
    isCompleteChildrenSnapshot: isFullScan,
  });

  if (!isFullScan) {
    const backfillDocIds = new Set<string>();
    for (const bundle of bundles) {
      const isAnchored = anchoredDocIds.has(bundle.doc.remoteDocId);
      const isPendingRetry = retryDocIdSet.has(bundle.doc.remoteDocId);
      if (isAnchored && !isPendingRetry) {
        continue;
      }
      if (
        (isPendingRetry && (isAnchored || rules.includeWithHighlights)) ||
        evaluateDocumentAdmission(bundle, rules, isAnchored)
      ) {
        backfillDocIds.add(bundle.doc.remoteDocId);
      }
    }

    if (backfillDocIds.size > 0) {
      const matchedHistoricalHighlights: RawReaderItem[] = [];
      await fetchAllPages(
        client,
        token,
        { category: 'highlight' },
        signal,
        (items) => {
          state.fetchedItemCount += items.length;
          for (const item of items) {
            const parentId = getTrimmedString(item.parent_id);
            if (parentId !== null && backfillDocIds.has(parentId)) {
              matchedHistoricalHighlights.push(item);
            }
          }
        },
        onProgress,
        getTotalFetched,
      );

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
  const admittedDocIds = new Set<string>();
  let skippedByAdmissionCount = 0;

  for (const bundle of bundles) {
    const isAnchored = anchoredDocIds.has(bundle.doc.remoteDocId);
    if (evaluateDocumentAdmission(bundle, rules, isAnchored)) {
      admittedBundles.push(bundle);
      admittedDocIds.add(bundle.doc.remoteDocId);
    } else {
      skippedByAdmissionCount += 1;
    }
  }

  const clearedRetryDocIds = normalizedRetryDocIds.filter((id) => !admittedDocIds.has(id));

  return {
    bundles: admittedBundles,
    maxRemoteUpdatedAt: state.maxRemoteUpdatedAt,
    fetchedItemCount: state.fetchedItemCount,
    hydratedParentCount: state.hydratedParentCount,
    skippedByAdmissionCount,
    clearedRetryDocIds,
    isFullScan,
  };
}
